import { afterEach, describe, expect, it, vi } from 'vitest'
import { compileChart, tupleFactWork } from './compiler.js'
import { skeletonOf } from './session.js'
import type { VgSpec } from './types.js'

// What a compile (and a session's skeleton of a spec) does, counted rather than timed: each guard below fails when a cost that was
// removed comes back (a whole-spec walk of its own, a walk of the default config per compile, an expression looked into again, a
// skeleton written through a replacer when JSON writes it alike).

type Counts = Map<string, number>

/** `spec` with every object and array of it behind a proxy that counts, per path, its key enumerations and the reads of `keys`. */
function counted(spec: unknown, keys: ReadonlySet<string> = new Set()): { spec: VgSpec; enumerations: Counts; reads: Counts } {
  const enumerations: Counts = new Map()
  const reads: Counts = new Map()
  const bump = (m: Counts, k: string): void => { m.set(k, (m.get(k) ?? 0) + 1) }
  const wrap = (v: unknown, path: string): unknown => {
    if (v === null || typeof v !== 'object') return v
    const target = Array.isArray(v) ? v.map((x, i) => wrap(x, `${path}/${i}`)) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, wrap(x, `${path}/${k}`)]))
    return new Proxy(target, {
      ownKeys(o) { bump(enumerations, path || '/'); return Reflect.ownKeys(o) },
      get(o, k, r) { if (typeof k === 'string' && keys.has(k)) bump(reads, `${path}.${k}`); return Reflect.get(o, k, r) },
    })
  }
  return { spec: wrap(spec, '') as VgSpec, enumerations, reads }
}

const spec = {
  width: 300, height: 200,
  signals: [{ name: 'h', value: null }],
  data: [{ name: 't', values: [{ x: 1, y: 2 }] }],
  scales: [{ name: 'x', type: 'linear', domain: [0, 1], range: 'width' }],
  axes: [{ orient: 'bottom', scale: 'x' }],
  marks: [{ type: 'symbol', from: { data: 't' }, encode: { update: { x: { scale: 'x', field: 'x' }, fill: { signal: 'datum === h ? "red" : "blue"' } } } }],
}

describe('the work of a compile', () => {
  it('enumerates each object of the spec a bounded number of times (one walk finds the tuple facts)', () => {
    const { spec: s, enumerations } = counted(spec)
    const chart = compileChart(s)
    expect(chart.comparesTuples).toBe(true)
    // (the depth ceiling, the expression check, the compile itself and the one walk of the tuple facts; each walk that comes back
    // adds one to every line)
    const most: Record<string, number> = {
      '/marks/0': 3, '/marks/0/encode': 4, '/marks/0/encode/update': 4, '/marks/0/encode/update/x': 3, '/marks/0/encode/update/fill': 2,
      '/marks/0/from': 2, '/axes/0': 5, '/scales/0': 4, '/data/0': 3, '/signals/0': 2,
    }
    for (const [path, n] of Object.entries(most)) expect(enumerations.get(path) ?? 0, path).toBeLessThanOrEqual(n)
  })

  it('reads the guide properties the config may give only when the config can give one', () => {
    const keys = new Set(['labelBound', 'labelOverlap', 'labelSeparation', 'tickExtra', 'symbolLimit'])
    const guides = {
      scales: [{ name: 'x', type: 'linear', domain: [0, 1] }, { name: 'c', type: 'ordinal', domain: ['a'] }],
      axes: [{ orient: 'bottom', scale: 'x', title: { signal: '"t"' } }], legends: [{ fill: 'c', title: { signal: '"t"' } }], marks: [],
    }
    const plain = counted(guides, keys)
    compileChart(plain.spec)
    expect([...plain.reads]).toEqual([])
    // a config that gives the axis a signal for one of them: the axis's own values are read, and the signal is checked
    const given = counted({ ...guides, config: { axis: { labelBound: { signal: 'nope' } } } }, keys)
    expect(() => compileChart(given.spec)).toThrow('Unrecognized signal name: "nope"')
    expect(given.reads.get('/axes/0.labelBound')).toBeGreaterThan(0)
  })

  it('walks the default config once per process, and a config of the spec once per compile', () => {
    compileChart({ marks: [] } as VgSpec)
    const before = tupleFactWork.configWalks
    compileChart(spec as VgSpec)
    compileChart({ ...spec, width: 10 } as VgSpec)
    expect(tupleFactWork.configWalks).toBe(before)
    compileChart({ ...spec, config: { mark: { fill: 'red' } } } as VgSpec)
    expect(tupleFactWork.configWalks).toBe(before + 1)
    expect(tupleFactWork.walks).toBeGreaterThan(0)
  })

  it('looks into an expression text once, and only into texts that can ask isTuple or compare', () => {
    const own = { ...spec, marks: [{ type: 'symbol', from: { data: 't' }, encode: { update: { x: { signal: 'datum.x * 2' }, fill: { signal: 'datum !== h ? "compile-work" : "b"' } } } }] }
    const t0 = tupleFactWork.texts
    const chart = compileChart(own as VgSpec)
    expect(chart.comparesTuples).toBe(true)
    // one text has `!=` in it (the others -- names, `datum.x * 2`, types -- have neither `isTuple` nor `==` / `!=`)
    expect(tupleFactWork.texts).toBe(t0 + 1)
    compileChart(own as VgSpec)
    expect(tupleFactWork.texts).toBe(t0 + 1)
  })
})

describe('the work of a skeleton', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('is written by JSON alone when the replacer would leave every value as it is, and is then the replacer\'s text', () => {
    const stringify = vi.spyOn(JSON, 'stringify')
    const text = skeletonOf(spec as VgSpec)
    expect(stringify.mock.calls.map((c) => c.length === 1 || c[1] === undefined)).toEqual([true])
    // the same content, made to take the replacer's path (an inherited `toJSON` returning the object: what JSON writes is the same)
    const viaReplacer = Object.assign(Object.create({ toJSON(this: unknown) { return this } }) as object, spec)
    stringify.mockClear()
    expect(skeletonOf(viaReplacer as VgSpec)).toBe(text)
    expect(stringify.mock.calls.map((c) => typeof c[1])).toEqual(['function'])
  })

  it('takes the replacer for a value JSON writes like another, and for nested rows', () => {
    const stringify = vi.spyOn(JSON, 'stringify')
    for (const s of [
      { ...spec, signals: [{ name: 'h', value: Number.NaN }] },
      { ...spec, padding: -0 },
      { ...spec, description: '\u0000x' },
      { ...spec, marks: [undefined] },
      { ...spec, marks: [{ type: 'group', data: [{ name: 'n', values: [{ a: 1 }] }] }] },
    ]) {
      stringify.mockClear()
      skeletonOf(s as unknown as VgSpec)
      expect(stringify.mock.calls.map((c) => typeof c[1])).toEqual(['function'])
    }
    expect(skeletonOf({ ...spec, signals: [{ name: 'h', value: Number.NaN }] } as unknown as VgSpec)).not.toBe(skeletonOf({ ...spec, signals: [{ name: 'h', value: null }] } as unknown as VgSpec))
  })
})
