// @vitest-environment node
/**
 * The checks of a compile walk the spec, and the compiled Vega, once each: the views of the spec in one walk (the parameters, the field
 * channels, the root-only properties, the prototype names, the root's name), the compiled spec in one walk (the names each scope declares
 * and the names the expressions read). A test here fails when a check gets a walk of its own again, or when a refusal that comes later
 * in that one walk wins over one that came first before the walks were merged (docs/PERFORMANCE.md). Counts and structure, not timings.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

const hooks = vi.hoisted(() => ({ withholdScope: false, ignoreStacks: [] as string[], peeks: 0 }))
vi.mock('../src/declared.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/declared.js')>()
  return { ...real, refuseUndeclaredNames: (out: Record<string, unknown>, scope?: (node: Record<string, unknown>, where: string) => void) => real.refuseUndeclaredNames(out, hooks.withholdScope ? undefined : scope) }
})
vi.mock('../src/consume.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/consume.js')>()
  return { ...real, ignore: (obj: Record<string, unknown>, key: string, why: string) => { if (key === 'background') hooks.ignoreStacks.push(new Error().stack ?? ''); real.ignore(obj, key, why) }, peek: <T>(f: () => T): T => { hooks.peeks++; return real.peek(f) } }
})

const { compile } = await import('../src/index.js')
const { validateSpec } = await import('../src/validate.js')
const { checkSchema } = await import('../src/schema.js')
const { optimizeData } = await import('../src/optimize.js')
const { refuseUndeclaredNames } = await import('../src/declared.js')
const { cloneSpecStructure } = await import('../src/rows.js')

afterEach(() => {
  hooks.withholdScope = false
  hooks.ignoreStacks.length = 0
})

const data = { values: [{ a: 'x', b: 1, c: 2 }] }
const q = (field: string) => ({ field, type: 'quantitative' })
const n = (field: string) => ({ field, type: 'nominal' })
const unit = (extra: Record<string, unknown> = {}) => ({ mark: 'point', encoding: { x: q('b'), y: q('c') }, ...extra })
const message = (f: () => unknown): string => {
  try {
    f()
  } catch (e) {
    return (e as Error).message
  }
  return 'compiled'
}

describe('the compiled spec is walked once by its checks', () => {
  // (a parameter named as a signal the compiler makes: the compiled spec declares `x_step` twice)
  const twice = { data, mark: 'bar', encoding: { x: n('a'), y: q('b') }, params: [{ name: 'x_step', value: 1 }] }
  it('the names each scope declares are checked inside the walk of the expressions, and nowhere else', () => {
    expect(message(() => compile(twice))).toMatch(/declares the Vega signal "x_step" twice/)
    // (without the walk's scopes, nothing else notices: the duplicate-name check has no walk of its own)
    hooks.withholdScope = true
    expect(message(() => compile(twice))).toBe('compiled')
  })
  it('a name declared twice still wins over an expression that reads an undeclared name, wherever each is', () => {
    const both = { ...twice, transform: [{ filter: 'datum.b > nope' }] }
    expect(message(() => compile(both))).toMatch(/declares the Vega signal "x_step" twice/)
    // (a group's names, met in the walk after the root's expressions)
    const nested = { data, transform: [{ filter: 'datum.b > nope' }], hconcat: [{ layer: [unit({ name: 'v' }), unit({ name: 'v' })] }, unit()] }
    expect(message(() => compile(nested))).toMatch(/the compiled group "concat_0_group" declares the Vega dataset "v_marks" twice/)
    hooks.withholdScope = true
    expect(message(() => compile(nested))).toMatch(/reads "nope", which no parameter or signal declares/)
  })
  it('the walk lists each object once, and reads no key list of its own (Object.keys) per object', () => {
    const out = compile({ data, hconcat: [unit(), unit({ mark: 'bar' })] })
    const keys = vi.spyOn(Object, 'keys')
    try {
      refuseUndeclaredNames(out, () => {})
      // (one: whether Object.prototype holds enumerable keys, which for-in would list too)
      expect(keys).toHaveBeenCalledTimes(1)
    } finally {
      keys.mockRestore()
    }
  })
  it('with enumerable keys on Object.prototype, the walk reads only own keys, as before', () => {
    const out = { signals: [{ name: 's', value: 1 }], data: [{ name: 'a', transform: [{ type: 'filter', expr: 's > 0' }, { type: 'filter', expr: 's + nope > 0' }] }] }
    const want = message(() => refuseUndeclaredNames(out))
    expect(want).toContain('data[0].transform[1].expr')
    const proto = Object.prototype as Record<string, unknown>
    proto.expr = 'polluted + 1'
    try {
      expect(message(() => refuseUndeclaredNames(out))).toBe(want)
      expect(message(() => refuseUndeclaredNames({ signals: [{ name: 's' }], marks: [{ encode: { update: { x: { signal: 's' } } } }] }))).toBe('compiled')
    } finally {
      delete proto.expr
    }
  })
})

describe('the views of the spec are walked once by the checks that need all of them', () => {
  /** Counting proxies over the views of a spec: how many times validating reads each view's `spec` (every walk of the views reads it to go down a facet's or a repeat's cell). */
  const counted = () => {
    const reads = new Map<object, number>()
    const view = <T extends Record<string, unknown>>(o: T): T => {
      const p = new Proxy(o, { get: (t, k, r) => { if (k === 'spec') reads.set(p, (reads.get(p) ?? 0) + 1); return Reflect.get(t, k, r) } })
      reads.set(p, 0)
      return p
    }
    return { reads, view }
  }
  it('validating reads the `spec` of each view once (validateView reads a facet\'s own, to check its cell)', () => {
    const { reads, view } = counted()
    const facet = view({ facet: { column: n('a') }, spec: view(unit()) })
    const spec = view({ data, hconcat: [view(unit()), view({ layer: [view(unit()), view(unit({ mark: 'line' }))] }), facet] })
    validateSpec(spec)
    reads.delete(facet)
    expect([...reads.values()]).toEqual(new Array(reads.size).fill(1))
  })
  it('what vega-lite reads at the root only is consumed in the walk of validation, not in a walk of the compile', () => {
    compile({ data, hconcat: [unit({ background: 'red' }), unit()] })
    // (once for each nested view)
    expect(hooks.ignoreStacks.length).toBe(2)
    for (const stack of hooks.ignoreStacks) {
      expect(stack).toMatch(/walkViews/)
      expect(stack).not.toMatch(/compileValidated/)
    }
  })
  it('a view named as the root is refused by validation, after the schema and before the compile', () => {
    let stack = ''
    try {
      compile({ data, name: 'r', hconcat: [unit({ name: 'r' }), unit()] })
    } catch (e) {
      stack = (e as Error).stack ?? ''
      expect((e as Error).message).toBe('[aster/vl] hconcat[0].name: a view named as the root view ("r") is not supported: vega-lite 6.4.3 sizes it by the root\'s width and height, not its own; rename one of them')
    }
    expect(stack).toMatch(/validateSpec/)
    expect(stack).not.toMatch(/compileValidated/)
  })
})

describe('a spec that breaks several rules gets the refusal it got when each rule had its own walk', () => {
  it('a validation refusal in a later view wins over a prototype name in an earlier one', () => {
    const spec = { data, hconcat: [unit({ encoding: { x: q('constructor') } }), unit({ mark: 'nomark' })] }
    expect(message(() => compile(spec))).toMatch(/^\[aster\/vl\] hconcat\[1\]\.mark/)
  })
  it('a prototype name wins over what the schema refuses, and the schema over a view named as the root', () => {
    expect(message(() => compile({ data, hconcat: [unit({ title: { text: 'T', fontSize: 'big' } }), unit({ encoding: { x: q('toString') } })] }))).toMatch(/hconcat\[1\]\.encoding\.x\.field: a field named "toString"/)
    expect(message(() => compile({ data, name: 'r', hconcat: [unit({ name: 'r' }), unit({ title: { text: 'T', fontSize: 'big' } })] }))).toMatch(/hconcat\[1\]\.title\.fontSize: .*schema\)$/)
  })
  it('the first prototype name, in the order of the views, is the one refused', () => {
    const spec = { data, hconcat: [unit({ encoding: { x: q('valueOf') } }), unit({ encoding: { x: q('toString') } })] }
    expect(message(() => compile(spec))).toMatch(/hconcat\[0\]\.encoding\.x\.field: a field named "valueOf"/)
  })
  it('a parameter declared in a list nested in a view list still counts for a reference before it (the list itself is refused after)', () => {
    const spec = { data, layer: [unit({ encoding: { x: q('b'), color: { condition: { param: 'p', value: 'red' }, value: 'blue' } } }), [unit({ params: [{ name: 'p', select: 'point' }] })]] }
    expect(message(() => compile(spec))).toMatch(/^\[aster\/vl\] layer\[1\]: must be an object/)
  })
  it('a view shared by two places is walked once and refused at its first place', () => {
    const shared = unit({ encoding: { x: q('hasOwnProperty') } })
    expect(message(() => compile({ data, vconcat: [unit(), shared, shared] }))).toMatch(/vconcat\[1\]\.encoding\.x\.field: a field named "hasOwnProperty"/)
  })
})

describe('the checks pay for each object once', () => {
  it('a compile looks up field definitions by channel through a few shared functions, not one closure per call site', () => {
    const specs = [
      { data, layer: [unit({ mark: 'line' }), unit()] },
      { data, mark: 'bar', encoding: { x: n('a'), y: { aggregate: 'mean', field: 'b', type: 'quantitative' }, color: n('a') } },
      { data, facet: { column: n('a') }, spec: unit() },
      { data, hconcat: [unit(), unit({ mark: 'bar', encoding: { x: { bin: true, field: 'b' }, y: { aggregate: 'count' } } })] },
      { data, params: [{ name: 'p', select: 'interval' }], ...unit() },
    ]
    const seen = new Set<string>()
    const find = vi.spyOn(Array.prototype, 'find')
    const some = vi.spyOn(Array.prototype, 'some')
    try {
      for (const spec of specs) compile(spec)
      // (read before the spies are restored: restoring clears what they recorded)
      for (const [f] of [...find.mock.calls, ...some.mock.calls]) if (typeof f === 'function' && /\.channel ===/.test(String(f))) seen.add(String(f))
    } finally {
      find.mockRestore()
      some.mockRestore()
    }
    // (each distinct function is compiled, and warmed up, on its own: 47 of them here before the lookups were shared)
    expect(seen.size).toBeGreaterThan(0)
    expect(seen.size).toBeLessThanOrEqual(24)
  })
  it('a compile reads one property without consuming it with no closure (peekKey): a layered chart makes few peeks', () => {
    const layered = { data, layer: [unit({ mark: 'line' }), unit()] }
    compile(layered)
    const before = hooks.peeks
    compile(layered)
    // (each `peek(() => ...)` is a closure made and called per read: the single reads of compile.ts no longer make one)
    expect(hooks.peeks - before).toBeLessThanOrEqual(40)
  })
  it('a spec checked against the schema again weighs no alternatives of a union type again; weighing makes no map and sorts nothing', () => {
    const copy = cloneSpecStructure({ data, hconcat: [unit({ encoding: { x: q('b'), y: { aggregate: 'count' }, color: n('a') } }), { layer: [unit(), unit()] }] }, new Set())
    checkSchema(copy)
    const RealMap = globalThis.Map
    const sort = vi.spyOn(Array.prototype, 'sort')
    // (weighing asks each alternative's properties whether they have each key)
    const has = vi.spyOn(Map.prototype, 'has')
    let maps = 0
    let sorts = -1
    let weighed = -1
    globalThis.Map = class extends RealMap<unknown, unknown> { constructor(e?: Iterable<readonly [unknown, unknown]> | null) { super(e); maps++ } } as MapConstructor
    try {
      checkSchema(copy)
      sorts = sort.mock.calls.length
      weighed = has.mock.calls.length
    } finally {
      globalThis.Map = RealMap
      sort.mockRestore()
      has.mockRestore()
    }
    expect(maps).toBe(0)
    expect(sorts).toBe(0)
    expect(weighed).toBe(0)
  })
  it('a compiled spec with no backslash in its text is not walked for the names its expressions spell with escapes', () => {
    const out = {
      signals: [{ name: 'w', value: 1 }],
      data: [{ name: 'source_0', values: [{ a: 1 }] }, { name: 'data_1', source: 'source_0', transform: [{ type: 'filter', expr: 'datum["a"] > w' }] }, { name: 'column_domain', source: 'data_1', transform: [{ type: 'aggregate', groupby: ['a'] }] }],
      marks: [{ type: 'symbol', from: { data: 'data_1' }, encode: { update: { x: { field: 'a' }, tooltip: { signal: '{"a": datum["a"]}' } } } }],
    }
    const entries = vi.spyOn(Object, 'entries')
    let calls = -1
    try {
      optimizeData(out, (name) => name.startsWith('data_') || name.endsWith('_domain'))
      calls = entries.mock.calls.length
    } finally {
      entries.mockRestore()
    }
    expect((out.data as Array<{ name: string }>).map((d) => d.name)).toEqual(['source_0', 'data_1'])
    expect(calls).toBe(0)
  })
})
