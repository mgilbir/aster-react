// @vitest-environment node
/**
 * `compileAgain` (what `@aster-charts/react/vl` registers): a spec that is one it compiled before again - the same structure, other
 * objects, other rows - gets what `compile` gives it, without compiling. A chart whose first render waits for a part of the engine is
 * rendered anew once it is loaded, and its spec, made in the tree that waited, is made anew: compiling it a second time was most of what
 * the second render cost a Vega-Lite chart (the chart-bench survival chart: 9.7 of 231 ms at 4x CPU).
 *
 * What must hold: the result is `compile`'s, to the last property and with the spec's own rows (in a private top-level copy, as compile
 * gives them), whatever was compiled before; and the second compile is not made.
 */
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { compile } from '../src/index.js'
import { compileAgain } from '../src/compile.js'
import { installVlCheck, vlCheck, withdrawVlCheck } from '../src/check-slot.js'
import type { VLSpec } from '../src/index.js'

const CONFORMANCE = join(__dirname, '..', '..', 'conformance')
const corpus: Array<[string, unknown]> = []
for (const dir of ['corpus', 'corpus-vega-only']) {
  const d = join(CONFORMANCE, dir)
  if (!existsSync(d)) continue
  for (const f of readdirSync(d).filter((x) => x.endsWith('.vl.json')).sort()) {
    const doc = JSON.parse(readFileSync(join(d, f), 'utf8'))
    corpus.push([f.replace('.vl.json', ''), doc.$schema ? doc : (doc.spec ?? doc)])
  }
}

/** How many specs the check validated while `f` ran: one per compile pass, none for a compile given again. */
function checked<T>(f: () => T): { value: T; checks: number } {
  const check = vlCheck()
  let checks = 0
  installVlCheck({ ...check, validateSpec: (spec) => { checks++; return check.validateSpec(spec) } })
  try {
    return { value: f(), checks }
  } finally {
    installVlCheck(check)
  }
}

const isPayload = (parentKey: string, key: string): boolean => (parentKey === 'data' && key === 'values') || parentKey === 'datasets'
/** A copy of the spec: new objects throughout, the rows included (what a component that makes its spec in a memo makes again). */
const fresh = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T
/** The row objects of a spec's payloads. */
function rowsOf(v: unknown, parentKey = '', key = '', out = new Set<object>()): Set<object> {
  if (v === null || typeof v !== 'object') return out
  if (isPayload(parentKey, key)) {
    if (Array.isArray(v)) for (const r of v) if (r !== null && typeof r === 'object') out.add(r)
    return out
  }
  for (const [k, x] of Object.entries(v)) rowsOf(x, key, Array.isArray(v) ? '' : k, out)
  return out
}
/** The payloads of a spec (its own arrays of rows). */
function payloadsOf(v: unknown, parentKey = '', key = '', out = new Set<object>()): Set<object> {
  if (v === null || typeof v !== 'object') return out
  if (isPayload(parentKey, key)) return out.add(v)
  for (const [k, x] of Object.entries(v)) payloadsOf(x, key, Array.isArray(v) ? '' : k, out)
  return out
}
/** Every object a compiled spec holds where its rows are, and the arrays that hold them. */
function heldRows(v: unknown, rows: Set<object>, seen = new Set<object>(), found = { rows: new Set<object>(), arrays: new Set<object>() }): typeof found {
  if (v === null || typeof v !== 'object' || seen.has(v)) return found
  seen.add(v)
  if (rows.has(v)) {
    found.rows.add(v)
    return found
  }
  for (const x of Object.values(v)) {
    if (x !== null && typeof x === 'object' && rows.has(x)) found.arrays.add(v)
    heldRows(x, rows, seen, found)
  }
  return found
}

describe('compileAgain', () => {
  it('found the corpus', () => {
    expect(corpus.length).toBeGreaterThan(500)
  })

  let given = 0
  for (const [name, spec] of corpus) {
    it(`corpus ${name}: a spec made again of other objects and other rows gets compile's own result, with its rows`, () => {
      let first: unknown
      try {
        first = compileAgain(fresh(spec) as VLSpec)
      } catch (e) {
        // (a refusal is the same refusal again: compile throws it)
        const again = fresh(spec) as VLSpec
        expect(() => compileAgain(again)).toThrow((e as Error).message)
        return
      }
      expect(first).toBeDefined()
      const b = fresh(spec) as VLSpec
      const { value: out, checks } = checked(() => compileAgain(b))
      expect(JSON.stringify(out)).toBe(JSON.stringify(compile(fresh(spec) as VLSpec)))
      const rows = rowsOf(b)
      const held = heldRows(out, rows)
      // (the spec's own rows, every one compile holds; none of the spec compiled before)
      expect(held.rows.size).toBe(heldRows(compile(b), rows).rows.size)
      expect([...heldRows(out, rowsOf(first)).rows]).toEqual([])
      // (each in a top-level array of the compile's own, never the spec's)
      const own = payloadsOf(b)
      for (const a of held.arrays) expect(own.has(a)).toBe(false)
      if (checks === 0) given++
    })
  }
  it('gave most of the corpus again without compiling it (a spec whose compile reads its rows is compiled)', () => {
    expect(given).toBeGreaterThan(400)
  })

  it('a spec of another structure is compiled: other values, keys in another order, other sharing, an edit in place', () => {
    const rows = () => [{ a: 1, b: 2 }, { a: 2, b: 5 }]
    const enc = () => ({ x: { field: 'a', type: 'quantitative' }, y: { field: 'b', type: 'quantitative' } })
    const base = (): Record<string, unknown> => ({ data: { values: rows() }, mark: 'point', encoding: enc() })
    compileAgain(base() as VLSpec)
    const variants: Array<[string, Record<string, unknown>]> = [
      ['another value', { ...base(), mark: 'tick' }],
      ['keys in another order', { encoding: enc(), mark: 'point', data: { values: rows() } }],
      ['another structure', { data: { values: rows() }, layer: [{ mark: 'point', encoding: enc() }, { mark: 'rule', encoding: { y: { field: 'b', type: 'quantitative' } } }] }],
    ]
    for (const [what, spec] of variants) {
      const { value, checks } = checked(() => compileAgain(spec as VLSpec))
      expect(JSON.stringify(value), what).toBe(JSON.stringify(compile(fresh(spec) as VLSpec)))
      expect(checks, what).toBeGreaterThan(0)
    }
    // (one encoding object for two layers, which the compile's copy shares, against two equal ones)
    const shared = { field: 'b', type: 'quantitative' }
    const sharing = { data: { values: rows() }, layer: [{ mark: 'line', encoding: { y: shared } }, { mark: 'point', encoding: { y: shared } }] }
    compileAgain(sharing as VLSpec)
    const apart = fresh(sharing)
    const { value, checks } = checked(() => compileAgain(apart as VLSpec))
    expect(JSON.stringify(value)).toBe(JSON.stringify(compile(fresh(apart) as VLSpec)))
    expect(checks).toBeGreaterThan(0)
    // (the same object, edited in place since it was compiled)
    const edited = base()
    compileAgain(edited as VLSpec)
    ;(edited.encoding as Record<string, Record<string, unknown>>).x!.type = 'ordinal'
    expect(JSON.stringify(compileAgain(edited as VLSpec))).toBe(JSON.stringify(compile(fresh(edited) as VLSpec)))
  })

  it('a spec whose compile reads its rows is compiled again (two views of equal rows are one dataset only if they are equal)', () => {
    const view = (rows: unknown[]) => ({ data: { values: rows }, mark: 'point', encoding: { x: { field: 'a', type: 'quantitative' } } })
    const spec = (r1: unknown[], r2: unknown[]) => ({ hconcat: [view(r1), view(r2)] })
    compileAgain(spec([{ a: 1 }], [{ a: 1 }]) as VLSpec)
    const other = spec([{ a: 1 }], [{ a: 2 }])
    const { value, checks } = checked(() => compileAgain(other as VLSpec))
    expect(JSON.stringify(value)).toBe(JSON.stringify(compile(fresh(other) as VLSpec)))
    expect(checks).toBeGreaterThan(0)
  })

  it('with the check withdrawn, a spec compiled before is refused as compile refuses it', () => {
    const spec = { data: { values: [{ a: 1 }] }, mark: 'point', encoding: { x: { field: 'a', type: 'quantitative' } } }
    compileAgain(fresh(spec) as VLSpec)
    const restore = withdrawVlCheck()
    try {
      expect(() => compileAgain(fresh(spec) as VLSpec)).toThrow(/the Vega-Lite check is not loaded/)
    } finally {
      restore()
    }
  })
})
