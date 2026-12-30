// @vitest-environment node
/**
 * A transform output named `__proto__` (C546). Since vega 6.4.4 a name written in `as` that is a member of Object.prototype (or
 * `__proto__`, `then`, `toJSON`) is refused as the spec is parsed (`Illegal property: __proto__`), and Aster refuses it with the same
 * message. A row can still carry an own `__proto__` key (JSON data), and a transform that writes a field of that name from the rows
 * (a group's key, an imputed field) writes it as vega does: what is compared is the datasets (own keys, then a field read through
 * the prototype), or the refusal, and Object.prototype afterwards.
 */
import { describe, expect, it } from 'vitest'
import * as vega from 'vega'
import { compileChart, datasetsOfScene, evaluateChart } from '@aster-charts/core'
import '@aster-charts/core/transforms'

type Obj = Record<string, unknown>
const ROWS = [{ k: 'x', v: 1, t: 1e12 }, { k: 'y', v: 2, t: 2e12 }, { k: 'x', v: 3, t: 3e12 }]
const P = '__proto__'
/** Rows that hold an own `__proto__` key, as JSON parsing makes them. */
const PROTO_ROWS = JSON.parse('[{"__proto__": "x", "k": "a", "v": 1}, {"__proto__": "y", "k": "a", "v": 2}, {"__proto__": "x", "k": "b", "v": 3}]') as Obj[]
const FROM_ROWS: Record<string, Obj[]> = {
  'grouped by a key named __proto__': [{ type: 'aggregate', groupby: [P], fields: ['v'], ops: ['sum'], as: ['s'] }],
  'a window over a partition by __proto__': [{ type: 'window', groupby: [P], ops: ['row_number'], as: ['n'] }],
  'imputed by a key named __proto__': [{ type: 'impute', field: 'v', key: P, groupby: ['k'] }],
  // (by a key the expression computes: vega's parser reads a string literal that names a member of Object.prototype, `"__proto__"`
  // among them, as an identifier -- its `legalKeywords` lookup -- so `datum["__proto__"]` reads another key there)
  'a key of __proto__ read by a formula': [{ type: 'formula', expr: "datum['__pro' + 'to__']", as: 'got' }],
}
const PIPES: Record<string, Obj[]> = {
  'formula of a string, then grouped by it': [{ type: 'formula', expr: 'datum.k', as: P }, { type: 'aggregate', groupby: [P], fields: ['v'], ops: ['sum'], as: ['s'] }],
  'formula of an object, then a field read through it': [{ type: 'formula', expr: '{w: datum.v * 10}', as: P }, { type: 'formula', expr: 'datum.w', as: 'got' }],
  'fold': [{ type: 'fold', fields: ['v'], as: [P, 'value'] }],
  'project': [{ type: 'project', fields: ['k', 'v'], as: [P, 'v'] }],
  'window': [{ type: 'window', ops: ['row_number'], as: [P] }],
  'joinaggregate': [{ type: 'joinaggregate', ops: ['count'], as: [P] }],
  'aggregate as': [{ type: 'aggregate', groupby: ['k'], ops: ['count'], as: [P] }],
  'bin': [{ type: 'bin', field: 'v', extent: [0, 4], as: [P, 'b1'] }],
  'timeunit': [{ type: 'timeunit', field: 't', units: ['year'], as: [P, 'u1'] }],
  'stack': [{ type: 'stack', field: 'v', as: [P, 'y1'] }],
  'identifier': [{ type: 'identifier', as: P }],
  'regression': [{ type: 'regression', x: 'v', y: 'v', as: [P, 'y'] }],
}

/** Each row's own keys and values, and what its prototype is (a Date, a plain object, Object.prototype). */
const own = (rows: unknown): string => JSON.stringify((rows as Obj[]).map((r) => {
  const proto = Object.getPrototypeOf(r)
  const kind = proto === Object.prototype ? 'Object.prototype' : proto instanceof Date || Object.prototype.toString.call(proto) === '[object Date]' ? 'a Date' : JSON.stringify(Object.entries(proto ?? {}))
  return [Object.entries(r), kind]
}))
/** The rows vega's view holds, or the message it refuses the spec with. */
async function viaVega(spec: Obj): Promise<string> {
  let view: { runAsync(): Promise<unknown>; data(name: string): unknown; finalize(): void }
  try {
    view = new vega.View(vega.parse(structuredClone(spec) as never), { renderer: 'none', logLevel: vega.None }) as never
  } catch (e) {
    return 'refused: ' + (e as Error).message
  }
  await view.runAsync()
  const rows = view.data('src')
  view.finalize()
  return own(rows)
}
/** The rows Aster's evaluation holds, or the message it refuses the spec with. */
function viaAster(spec: Obj): string {
  let chart
  try {
    chart = compileChart(structuredClone(spec) as never)
  } catch (e) {
    return 'refused: ' + (e as Error).message
  }
  return own(datasetsOfScene(evaluateChart(chart, {})).get('src'))
}

describe('an output named __proto__ is refused as vega refuses it', () => {
  for (const [name, transform] of Object.entries(PIPES)) {
    it(name, async () => {
      const spec = { data: [{ name: 'src', values: ROWS, transform }] }
      const want = await viaVega(spec)
      // (not vacuous: vega refuses the name as the spec is read)
      expect(want).toBe('refused: Illegal property: __proto__')
      expect(viaAster(spec)).toBe(want)
      expect(Object.keys(Object.prototype)).toEqual([])
      expect(({} as Obj).w).toBeUndefined()
    })
  }
})

describe('a field named __proto__ that the rows hold is written as vega writes it', () => {
  for (const [name, transform] of Object.entries(FROM_ROWS)) {
    it(name, async () => {
      const spec = { data: [{ name: 'src', values: PROTO_ROWS, transform }] }
      const want = await viaVega(spec)
      expect(want.startsWith('refused')).toBe(false)
      expect(viaAster(spec)).toBe(want)
      expect(Object.keys(Object.prototype)).toEqual([])
      expect(({} as Obj).x).toBeUndefined()
    })
  }
})
