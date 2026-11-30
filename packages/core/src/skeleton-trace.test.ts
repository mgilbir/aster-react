// @vitest-environment node
/**
 * A session evaluating the same spec object again walks it again (its depth and size bounds run every time) and, while the walk reads
 * what it read before, keeps the skeleton text made then instead of writing it again (session.ts `skeletonOf`, limits.ts
 * `assertSpecDepthIsPlain`'s trace). What is pinned here:
 * - the text is not written again while nothing changed (the cost this removes, counted);
 * - every change in place that changes the text JSON writes of the spec makes the session write it again, whatever kind of change
 *   it is (a value, a key added, deleted or reordered, an entry of a list, a hole, a NaN, a key moved to a prototype or onto the plain
 *   object prototype, a hidden `toJSON`, a Date, a boxed value, a typed array, a getter, a Proxy), and the session then draws what a
 *   fresh session draws;
 * - a change JSON does not write (a symbol key, a non-enumerable key, a getter of the same value, a row of the inline data edited in
 *   place, another array of rows) may keep the text: it is the same text;
 * - a spec deepened in place past the ceiling is refused on the evaluation that sees it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderSceneToSvg } from './index.js'
import { createChartSession } from './addon-dom.js'
import { skeletonOf } from './session.js'
import type { VgSpec } from './types.js'

afterEach(() => {
  vi.restoreAllMocks()
})

type Spec = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const scatter = (): Spec => ({
  width: 300, height: 200, padding: 5, autosize: 'pad',
  signals: [{ name: 'sz', value: 30 }, { name: 'k', value: 2 }],
  data: [{ name: 't', values: Array.from({ length: 12 }, (_, i) => ({ x: (i * 7) % 100, y: (i * 13) % 50, c: i % 3 })) }],
  scales: [
    { name: 'x', type: 'linear', domain: [0, 100], range: 'width' },
    { name: 'y', type: 'linear', domain: [0, 50], range: 'height' },
    { name: 'c', type: 'ordinal', domain: [0, 1, 2], range: 'category' },
  ],
  axes: [{ orient: 'bottom', scale: 'x' }, { orient: 'left', scale: 'y' }],
  marks: [{ type: 'symbol', from: { data: 't' }, encode: { update: { x: { scale: 'x', field: 'x' }, y: { scale: 'y', field: 'y' }, fill: { scale: 'c', field: 'c' }, size: { signal: 'sz' } } } }],
  usermeta: { a: 1, b: 1 },
  more: { list: [1, 2, 3] },
})

/** How many times `run` writes the text of a spec (JSON over the spec with its rows left out: what `skeletonOf` writes). */
function skeletonWrites(run: () => void): number {
  let n = 0
  const real = JSON.stringify
  const spy = vi.spyOn(JSON, 'stringify').mockImplementation(function (this: unknown, ...args: Parameters<typeof JSON.stringify>) {
    const v = args[0] as unknown
    if (v !== null && typeof v === 'object' && 'width' in v && 'data' in v) n++
    return real.apply(JSON, args)
  } as typeof JSON.stringify)
  try { run() } finally { spy.mockRestore() }
  return n
}

const update = (s: Spec): Spec => s.marks[0].encode.update

/** [what, the change in place] */
const CHANGES: Array<[string, (s: Spec) => void]> = [
  ['a value', (s) => { s.width = 240 }],
  ['a key added', (s) => { update(s).opacity = { value: 0.25 } }],
  ['a key deleted', (s) => { delete update(s).fill }],
  ['a key deleted where the walk ends', (s) => { delete s.signals[0].value }],
  ['a key put back', (s) => { s.signals[0].value = 30 }],
  ['keys reordered', (s) => { const a = s.usermeta.a; delete s.usermeta.a; s.usermeta.a = a }],
  ['a sub-object replaced by an equal one', (s) => { s.scales[0] = { ...s.scales[0] } }],
  ['an entry of a list', (s) => { s.scales[2].domain[1] = 7 }],
  ['a list grown', (s) => { s.more.list.push(4) }],
  ['a hole in a list', (s) => { delete s.more.list[1] }],
  ['the hole filled', (s) => { s.more.list[1] = 2 }],
  ['a value JSON writes as another (NaN)', (s) => { s.signals[1].value = Number.NaN }],
  ['the value back', (s) => { s.signals[1].value = 2 }],
  ['-0', (s) => { s.signals[1].value = -0 }],
  ['0', (s) => { s.signals[1].value = 0 }],
  ['a key moved to its prototype', (s) => { const u = update(s); const size = u.size; delete u.size; Object.setPrototypeOf(u, { size }) }],
  ['the key moved back', (s) => { const u = update(s); const size = u.size; Object.setPrototypeOf(u, Object.prototype); u.size = size }],
  ['a hidden toJSON', (s) => { Object.defineProperty(s.axes[0], 'toJSON', { value: () => ({ orient: 'top', scale: 'x' }), configurable: true }) }],
  ['the hidden toJSON gone', (s) => { delete s.axes[0].toJSON }],
  ['a Date', (s) => { s.usermeta.when = new Date(0) }],
  ['the Date gone', (s) => { delete s.usermeta.when }],
  ['a boxed value', (s) => { s.usermeta.boxed = Object(5) }],
  ['the boxed value gone', (s) => { delete s.usermeta.boxed }],
  ['a typed array', (s) => { s.usermeta.typed = new Float64Array([1, 2]) }],
  ['the typed array gone', (s) => { delete s.usermeta.typed }],
  ['a getter of another value', (s) => { Object.defineProperty(s, 'height', { get: () => 160, enumerable: true, configurable: true }) }],
  ['a getter of the same value', (s) => { Object.defineProperty(s, 'height', { get: () => 160, enumerable: true, configurable: true }) }],
  ['the getter gone', (s) => { Object.defineProperty(s, 'height', { value: 200, enumerable: true, writable: true, configurable: true }) }],
  ['a Proxy', (s) => { s.usermeta.p = new Proxy({ q: 1 }, {}) }],
  ['the Proxy gone', (s) => { delete s.usermeta.p }],
  ['a symbol key', (s) => { s.usermeta[Symbol('z')] = 1 }],
  ['a non-enumerable key', (s) => { Object.defineProperty(s.usermeta, 'hidden', { value: 1, enumerable: false, configurable: true }) }],
  ['a row of the inline data edited in place', (s) => { s.data[0].values[0].x = 55 }],
  ['another array of rows', (s) => { s.data[0].values = s.data[0].values.slice() }],
  ['a key moved onto the plain object prototype', (s) => { const b = s.usermeta.b; delete s.usermeta.b; (Object.prototype as Spec).b = b }],
]

describe('a session evaluating the same spec object again', () => {
  it('does not write its skeleton again while the walk reads what it read', () => {
    const session = createChartSession()
    const spec = scatter() as unknown as VgSpec
    session.evaluate(spec)
    session.evaluate(spec)
    expect(skeletonWrites(() => { session.evaluate(spec); session.evaluate(spec, { signals: { sz: 31 } }) })).toBe(0)
  })

  it('writes it again for every change in place that changes its text, and draws what a fresh session draws', () => {
    const session = createChartSession()
    const spec = scatter()
    const draw = (s: ReturnType<typeof createChartSession>): string => renderSceneToSvg(s.evaluate(spec as VgSpec))
    try {
      for (const [what, change] of CHANGES) {
        draw(session)
        draw(session)
        const before = skeletonOf(spec as VgSpec)
        change(spec)
        const after = skeletonOf(spec as VgSpec)
        const writes = skeletonWrites(() => draw(session))
        // (a text kept is the text the spec has: kept only when JSON writes the same)
        if (writes === 0) expect(after, what).toBe(before)
        if (after !== before) expect(writes, what).toBe(1)
        // (rows edited in place are the host's to describe: a session compares them by identity, and a row object handed back in a
        // new array by its content against itself, as it always has -- the development row watch warns about both)
        if (!/rows?\b/.test(what)) expect(draw(session), what).toBe(draw(createChartSession()))
      }
    } finally {
      delete (Object.prototype as Spec).b
    }
  })

  it('keeps the text through changes JSON does not write', () => {
    const session = createChartSession()
    const spec = scatter()
    const kept = (change: (s: Spec) => void): number => {
      session.evaluate(spec as VgSpec)
      session.evaluate(spec as VgSpec)
      change(spec)
      session.evaluate(spec as VgSpec)
      return skeletonWrites(() => session.evaluate(spec as VgSpec))
    }
    // (the change is seen by the walk once -- another trace -- and from then on the text is kept)
    for (const [what, change] of CHANGES.filter(([w]) => /symbol key|non-enumerable|row of|another array|same value/.test(w))) {
      expect(kept(change), what).toBe(0)
    }
  })

  it('writes it again when a key moves onto the plain object prototype, which every for-in reads', () => {
    // (a spec of one plain object, the key its last: no other object's keys, nor their order, tell the walk that the prototype gained it)
    const spec: Spec = { width: 10, height: 10, list: [1, 2], probe: 1 }
    const session = createChartSession()
    try {
      session.evaluate(spec as VgSpec)
      session.evaluate(spec as VgSpec)
      const before = skeletonOf(spec as VgSpec)
      delete spec.probe
      ;(Object.prototype as Spec).probe = 1
      expect(skeletonOf(spec as VgSpec)).not.toBe(before)
      expect(skeletonWrites(() => session.evaluate(spec as VgSpec))).toBe(1)
    } finally {
      delete (Object.prototype as Spec).probe
    }
  })

  it('still refuses a spec deepened in place past the ceiling', () => {
    const session = createChartSession()
    const spec = scatter()
    session.evaluate(spec as VgSpec)
    session.evaluate(spec as VgSpec)
    session.evaluate(spec as VgSpec)
    let at = (spec.usermeta.deep = {}) as Spec
    for (let i = 0; i < 1100; i++) at = (at.n = {})
    expect(() => session.evaluate(spec as VgSpec)).toThrow(/maxDepth/)
    // (and once the deep part is gone, what the session draws is what a fresh one draws)
    delete spec.usermeta.deep
    expect(renderSceneToSvg(session.evaluate(spec as VgSpec))).toBe(renderSceneToSvg(createChartSession().evaluate(spec as VgSpec)))
    expect(skeletonWrites(() => session.evaluate(spec as VgSpec))).toBe(0)
  })
})
