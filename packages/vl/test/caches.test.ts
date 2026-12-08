// @vitest-environment node
/**
 * Every cache the compiler keeps across compiles is bounded, in entries and in what the entries hold together: a spec - a hostile one, or
 * a long-running process compiling ever new specs - never leaves an unbounded amount behind in a module global. Each test fills one
 * cache past its bound and checks that it started again, or that what was too large was never kept (docs/PERFORMANCE.md).
 */
import { describe, expect, it } from 'vitest'
// (the check's modules are bound to the compiler's when it is installed: check-impl.ts)
import '../src/part-check.js'
import { checkSchema, planTries } from '../src/schema.js'
import { tokenize } from '../src/expr-tokens.js'
import { namesReadCount, refuseUndeclaredNames } from '../src/declared.js'
import { arm, withConsumption } from '../src/consume.js'
import { dict } from '../src/names.js'

const outcome = (f: () => unknown): string => {
  try {
    f()
    return 'accepted'
  } catch (e) {
    return `${(e as Error).constructor.name}: ${(e as Error).message}`
  }
}

describe('the schema check keeps a bounded plan trie per type', () => {
  // (encoding.x is a union of field, datum and value definitions: an object there is weighed against the alternatives by its keys)
  const wide = (n: number, extra: Record<string, unknown> = {}): Record<string, unknown> => {
    const x: Record<string, unknown> = { field: 'a', type: 'quantitative', ...extra }
    for (let i = 0; i < n; i++) x[`k${i}`] = 1
    return { data: { values: [] }, mark: 'point', encoding: { x } }
  }
  it('an object with 10 000 keys in a union position adds nothing to the trie, and is accepted or refused as before', () => {
    const before = planTries().nodes
    expect(outcome(() => checkSchema(wide(10_000)))).toBe('accepted')
    expect(outcome(() => checkSchema(wide(10_000, { type: 7 })))).toBe('VLCompileError: [aster/vl] encoding.x.type: must be one of "quantitative", "ordinal", "temporal", "nominal", got 7 (Vega-Lite 6.4.3 schema)')
    expect(planTries().nodes).toBeLessThanOrEqual(Math.max(before, 128))
    expect(planTries().nodes).toBeLessThanOrEqual(128)
  })
  it('ever new lists of keys never take a trie past its bound', () => {
    let most = 0
    for (let i = 0; i < 60; i++) {
      const extra: Record<string, unknown> = {}
      for (let k = 0; k < 10; k++) extra[`p${i}_${k}`] = 1
      checkSchema(wide(0, extra))
      most = Math.max(most, planTries().nodes)
    }
    expect(most).toBeLessThanOrEqual(128)
  })
  it('a long key is never kept', () => {
    checkSchema(wide(0, { ['z'.repeat(100_000)]: 1 }))
    expect(planTries().keyLength).toBeLessThanOrEqual(64)
  })
})

describe('the tokens of expressions are kept bounded in what the texts hold together', () => {
  const text = (i: number): string => `datum.a + ${i} + '${'x'.repeat(1000)}'`
  it('a text is kept until the texts kept hold too much, then the cache starts again', () => {
    const first = tokenize(text(0))
    expect(tokenize(text(0))).toBe(first)
    for (let i = 1; i <= 70; i++) tokenize(text(i))
    // (70 texts of about a thousand characters: far fewer entries than the cache allows, more characters than it keeps)
    expect(tokenize(text(0))).not.toBe(first)
  })
})

describe('the names read by expressions are kept bounded in what the texts hold together', () => {
  const spec = (expr: string): Record<string, unknown> => ({ signals: [{ name: 's', value: 1 }], data: [{ name: 'a', transform: [{ type: 'filter', expr }] }] })
  const expr = (i: number): string => `s > ${i} || '${'y'.repeat(1000)}' == ''`
  it('a text is read once while it is kept, and again once the cache has started again', () => {
    refuseUndeclaredNames(spec(expr(0)))
    const n = namesReadCount()
    refuseUndeclaredNames(spec(expr(0)))
    expect(namesReadCount()).toBe(n)
    for (let i = 1; i <= 70; i++) refuseUndeclaredNames(spec(expr(i)))
    const m = namesReadCount()
    refuseUndeclaredNames(spec(expr(0)))
    expect(namesReadCount()).toBe(m + 1)
  })
})

describe('the consumption check keeps a bounded table of accessors', () => {
  const getter = (key: string): unknown => withConsumption(() => {
    const o = dict()
    o[key] = 1
    return Object.getOwnPropertyDescriptor(arm(o, () => false), key)!.get
  })
  it('one accessor per key name is shared, until the table has more names than it keeps', () => {
    const g = getter('kept')
    expect(getter('kept')).toBe(g)
    for (let i = 0; i < 1100; i++) getter(`name${i}`)
    expect(getter('kept')).not.toBe(g)
  })
  it('the names kept never hold more than 65536 characters together: long names are let go after a few', () => {
    const long = (i: number): string => `${i}`.padEnd(10_000, 'w')
    const g = getter(long(0))
    expect(getter(long(0))).toBe(g)
    for (let i = 1; i <= 7; i++) getter(long(i))
    expect(getter(long(0))).not.toBe(g)
    // (and one name longer than the whole table holds is never kept)
    const huge = 'h'.repeat(100_000)
    expect(getter(huge)).not.toBe(getter(huge))
  })
})
