// @vitest-environment node
/**
 * What an evaluation, a stream's flush and a signal write pay for, counted (not timed): each of these was paid more than once per
 * evaluation, or once per item, or again for something that cannot have changed, and each count below fails if it comes back.
 *
 * - the skeleton of a spec that holds nothing JSON writes alike is written without a replacer (a function call per value);
 * - one evaluation reads the host's time zone once, however many keys it makes, and makes the session's meta key once;
 * - a session that is no running view does not key the size only a running view reads;
 * - a dataset pass that writes no signal keeps the fingerprint of the signals made before it;
 * - a stream hands its session one record of its rows while no dataset names another array, and a flush reads the build once;
 * - the development row watch reads a row that was frozen when it sampled it once;
 * - a channel re-encoded on every item by a signal write looks its expression up once for the pass;
 * - what a compiled mark says of itself is read once; a scene is written into one weak table once.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createChartStream } from './index.js'
import { createChartSession } from './addon-dom.js'
import { skeletonOf } from './session.js'
import { compileChart } from './compiler.js'
import { evaluateChart } from './evaluate.js'
import type { SceneRoot, VgSpec } from './types.js'

// (counters on two modules every evaluation reads, wrapping the real functions: the values are the real ones)
const counts = vi.hoisted(() => ({ provider: 0, valueKeyOf: new Map<unknown, number>() }))
vi.mock('./text-metrics.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./text-metrics.js')>()
  return { ...real, getTextMetricsProvider: () => { counts.provider++; return real.getTextMetricsProvider() } }
})
vi.mock('./fingerprint.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./fingerprint.js')>()
  return { ...real, valueKey: (v: unknown) => { counts.valueKeyOf.set(v, (counts.valueKeyOf.get(v) ?? 0) + 1); return real.valueKey(v) } }
})

afterEach(() => {
  vi.restoreAllMocks()
})

const rowsOf = (n: number, from = 0): Array<{ x: number; y: number; c: number }> =>
  Array.from({ length: n }, (_, i) => ({ x: ((from + i) * 7) % 100, y: ((from + i) * 13) % 50, c: (from + i) % 3 }))

/** A scatter whose size is a signal, with axes and a legend (what the stream and signal-write benchmarks draw). */
const scatter = (values?: unknown[]): VgSpec => ({
  width: 300, height: 200, padding: 5, autosize: 'pad',
  signals: [{ name: 'sz', value: 30 }],
  data: [{ name: 't', ...(values ? { values } : {}) }],
  scales: [
    { name: 'x', type: 'linear', domain: [0, 100], range: 'width' },
    { name: 'y', type: 'linear', domain: [0, 50], range: 'height' },
    { name: 'c', type: 'ordinal', domain: [0, 1, 2], range: 'category' },
  ],
  axes: [{ orient: 'bottom', scale: 'x' }, { orient: 'left', scale: 'y' }],
  legends: [{ fill: 'c' }],
  marks: [{ type: 'symbol', from: { data: 't' }, encode: { update: { x: { scale: 'x', field: 'x' }, y: { scale: 'y', field: 'y' }, fill: { scale: 'c', field: 'c' }, size: { signal: 'sz' } } } }],
}) as unknown as VgSpec

/** Calls of `fn` while `run` runs, counted by `pick` (true counts). */
function countCalls<T extends object, K extends keyof T>(target: T, key: K, pick: (...args: never[]) => boolean, run: () => void): number {
  let n = 0
  const real = target[key] as unknown as (...args: unknown[]) => unknown
  const spy = vi.spyOn(target, key as never).mockImplementation(function (this: unknown, ...args: unknown[]) {
    if ((pick as (...a: unknown[]) => boolean)(...args)) n++
    return real.apply(this, args)
  } as never)
  try { run() } finally { spy.mockRestore() }
  return n
}

describe('the session keys its inputs once per evaluation', () => {
  it('writes the skeleton of a spec that holds nothing JSON writes alike without a replacer', () => {
    const session = createChartSession()
    const spec = scatter(rowsOf(10))
    session.evaluate(spec, { signals: { sz: 30 } })
    // (a spec that is not deep-frozen is written again at each evaluation: once, plainly)
    expect(countCalls(JSON, 'stringify', (_v: unknown, replacer?: unknown) => typeof replacer === 'function', () => session.evaluate(spec, { signals: { sz: 30 } }))).toBe(0)
    // (one that holds a value JSON writes as another -- NaN as null -- is written with the replacer, which tells them apart)
    const withNaN = { ...scatter(rowsOf(10)), signals: [{ name: 'sz', value: 30 }, { name: 'n', value: Number.NaN }] } as unknown as VgSpec
    expect(countCalls(JSON, 'stringify', (_v: unknown, replacer?: unknown) => typeof replacer === 'function', () => session.evaluate(withNaN, { signals: { sz: 30 } }))).toBeGreaterThan(0)
  })

  it('writes a skeleton plainly as the replacer writes it', () => {
    // (the text the skeleton was always made of: every value through the replacer, the inline rows of a top-level dataset a marker)
    const tag = (v: unknown, inList: boolean): unknown => {
      if (typeof v === 'number') return Number.isFinite(v) && !Object.is(v, -0) ? v : `\u0000n${Object.is(v, -0) ? '-0' : String(v)}`
      if (typeof v === 'string') return v.charCodeAt(0) === 0 ? `\u0000s${v}` : v
      return v === undefined && inList ? '\u0000u' : v
    }
    const reference = (spec: Record<string, unknown>): string => {
      const data = spec.data as Array<Record<string, unknown>> | undefined
      const copy = { ...spec, data: data?.map((d) => (d.values ? { ...d, values: '\u0000rows' } : d)) }
      return JSON.stringify(copy, function (this: unknown, _k: string, v: unknown) { return tag(v, Array.isArray(this)) })
    }
    const specs: Array<Record<string, unknown>> = [
      scatter(rowsOf(10)) as unknown as Record<string, unknown>,
      scatter() as unknown as Record<string, unknown>,
      { ...scatter(rowsOf(3)), title: 'a "quoted" title \u2028 with text', config: { axis: { labelFont: 'serif', grid: true }, range: { category: ['#000', '#fff'] } } },
      { width: 10, height: 10, data: [{ name: 'a', values: [{ v: 1 }] }, { name: 'b', source: 'a', transform: [{ type: 'filter', expr: 'datum.v > 0' }] }],
        marks: [{ type: 'group', from: { facet: { data: 'b', name: 'f', groupby: ['v'] } }, data: [{ name: 'inner', values: [{ q: 1 }, { q: 2 }] }], marks: [{ type: 'rect', from: { data: 'inner' }, encode: { update: { x: { field: 'q' }, y: { value: -0.5 }, width: { value: 1e21 }, height: { value: 2 } } } }] }] },
    ]
    for (const spec of specs) expect(skeletonOf(spec as unknown as VgSpec)).toBe(reference(spec))
  })

  it('reads the host time zone once per evaluation (session, stream flush, evaluateChart)', () => {
    // (the zone is named by the text of a date: `new Date(0).toString()`, see locale.ts hostTimeZone)
    const zoneReads = (run: () => void): number => countCalls(Date.prototype, 'toString', () => true, run)
    const session = createChartSession()
    session.evaluate(scatter(rowsOf(10)), { signals: { sz: 30 } })
    expect(zoneReads(() => session.evaluate(scatter(rowsOf(10)), { signals: { sz: 31 } }))).toBe(1)
    const stream = createChartStream(scatter(rowsOf(10)))
    stream.flush()
    stream.push({ append: { t: rowsOf(1, 10) } })
    expect(zoneReads(() => stream.flush())).toBe(1)
    const chart = compileChart(scatter(rowsOf(10)))
    expect(zoneReads(() => evaluateChart(chart, { signals: { sz: 32 } }))).toBe(1)
  })

  it('makes the meta key once per evaluation', () => {
    const session = createChartSession()
    const spec = scatter(rowsOf(10))
    session.evaluate(spec, { signals: { sz: 30 } })
    // (an evaluation answered from the cache runs nothing but the keys: the meta key reads the text measurer once)
    counts.provider = 0
    session.evaluate(spec, { signals: { sz: 30 } })
    expect(counts.provider).toBe(1)
  })

  it('a session that is no running view does not key the size only a running view reads', () => {
    const measured = { width: 300, height: 200 }
    for (const [runningView, expected] of [[false, 1], [true, 2]] as const) {
      const session = createChartSession({ runningView })
      session.evaluate(scatter(rowsOf(10)), { signals: { sz: 30 }, measuredSize: measured })
      counts.valueKeyOf.clear()
      session.evaluate(scatter(rowsOf(10)), { signals: { sz: 31 }, measuredSize: measured })
      // (the meta key writes it once; a running view writes it again to tell whether it continues its scene)
      expect(counts.valueKeyOf.get(measured) ?? 0).toBe(expected)
    }
  })

  it('keeps the fingerprint of the signals across a dataset pass that writes none', () => {
    const stream = createChartStream(scatter(rowsOf(50)))
    stream.flush()
    stream.push({ append: { t: rowsOf(1, 50) } })
    stream.flush()
    counts.valueKeyOf.clear()
    stream.push({ append: { t: rowsOf(1, 51) } })
    stream.flush()
    // (the fingerprint of the signals writes each of them: the view's padding signal is an object of its own, made by each evaluation;
    // it is written once by the fingerprint made for the dataset pass, which the scales go on with, and once by the key of a scale)
    let paddingKeys = 0
    for (const [v, n] of counts.valueKeyOf) {
      if (v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).sort().join() === 'bottom,left,right,top') paddingKeys += n
    }
    expect(paddingKeys).toBe(2)
  })
})

describe('a stream flush', () => {
  it('hands its session one record of its rows while no dataset names another array', () => {
    const stream = createChartStream(scatter(rowsOf(20)))
    stream.flush()
    const session = stream.session()
    const real = session.evaluate
    const given: unknown[] = []
    session.evaluate = (spec, input) => { given.push(input?.data); return real(spec, input) }
    stream.push({ append: { t: rowsOf(1, 20) } })
    stream.flush()
    stream.push({ append: { t: rowsOf(1, 21) } })
    stream.flush()
    expect(given[1]).toBe(given[0])
    // (a snapshot names another array: the record is made again)
    stream.push({ data: { t: rowsOf(5) } })
    stream.flush()
    expect(given[2]).not.toBe(given[1])
    expect((given[2] as { t: unknown[] }).t).toHaveLength(5)
  })

  it('reads the build (process.env.NODE_ENV) once', () => {
    const stream = createChartStream(scatter(rowsOf(20)))
    stream.flush()
    stream.push({ append: { t: rowsOf(1, 20) } })
    const env = process.env
    let reads = 0
    process.env = new Proxy(env, { get: (t, k) => { if (k === 'NODE_ENV') reads++; return Reflect.get(t, k) } })
    try {
      stream.flush()
    } finally {
      process.env = env
    }
    expect(reads).toBe(1)
  })
})

describe('the development row watch', () => {
  it('reads a row that was frozen when it sampled it once', () => {
    const frozen = rowsOf(40).map((r) => Object.freeze(r))
    const session = createChartSession()
    session.evaluate(scatter(), { data: { t: frozen } })
    const isFrozenRow = (o: unknown): boolean => frozen.includes(o as never)
    // (the dataset named as changed is sampled again; the same array given again is compared with what was sampled)
    expect(countCalls(Object, 'getOwnPropertyDescriptor', (o: unknown) => isFrozenRow(o), () => {
      session.evaluate(scatter(), { data: { t: frozen }, changedDatasets: ['t'], signals: { sz: 31 } })
      session.evaluate(scatter(), { data: { t: frozen }, signals: { sz: 32 } })
    })).toBe(0)
    // (a stream's rows are frozen copies of its spec's: only the row it appended is read)
    const stream = createChartStream(scatter(rowsOf(40)))
    stream.flush()
    stream.push({ append: { t: rowsOf(1, 40) } })
    stream.flush()
    const reads = countCalls(Object, 'getOwnPropertyDescriptor', (o: unknown) => o !== null && typeof o === 'object' && Object.isFrozen(o) && 'x' in (o as object) && 'c' in (o as object), () => {
      stream.push({ append: { t: rowsOf(1, 41) } })
      stream.flush()
    })
    expect(reads).toBe(0)
  })

  it('still sees a row changed in place and frozen afterwards', () => {
    const rows = rowsOf(40)
    const warnings: string[] = []
    const logger = { error: () => {}, warn: (m: unknown) => { warnings.push(String(m)) } }
    const session = createChartSession()
    session.evaluate(scatter(), { data: { t: rows }, logger })
    rows[0]!.x = 99
    Object.freeze(rows[0])
    session.evaluate(scatter(), { data: { t: rows }, logger, signals: { sz: 31 } })
    expect(warnings.filter((w) => w.includes('changed in place'))).toHaveLength(1)
  })
})

describe('a signal write', () => {
  it('looks the expression of a channel it re-encodes on every item up once for the pass', () => {
    const n = 200
    const session = createChartSession()
    const spec = scatter(rowsOf(n))
    session.evaluate(spec, { signals: { sz: 30 } })
    session.evaluate(spec, { signals: { sz: 31 } })
    const lookups = countCalls(Map.prototype, 'get', (k: unknown) => k === 'sz', () => session.evaluate(spec, { signals: { sz: 32 } }))
    // (a few lookups of the signal by name, none per item)
    expect(lookups).toBeLessThan(n / 4)
  })
})

describe('what an append writes once', () => {
  it('reads what a compiled mark says of itself once', () => {
    const stream = createChartStream(scatter(rowsOf(20)))
    stream.flush()
    stream.push({ append: { t: rowsOf(1, 20) } })
    stream.flush()
    // (the mark's encode sets, read for a channel the bound pass judges and for links)
    const reads = countCalls(Object, 'values', (o: unknown) => o !== null && typeof o === 'object' && 'update' in (o as object), () => {
      stream.push({ append: { t: rowsOf(1, 21) } })
      stream.flush()
    })
    expect(reads).toBe(0)
  })

  it('writes a scene into one weak table', () => {
    const stream = createChartStream(scatter(rowsOf(20)))
    stream.flush()
    stream.push({ append: { t: rowsOf(1, 20) } })
    const keys: unknown[] = []
    const realSet = WeakMap.prototype.set
    const realAdd = WeakSet.prototype.add
    vi.spyOn(WeakMap.prototype, 'set').mockImplementation(function (this: WeakMap<object, unknown>, k: object, v: unknown) { keys.push(k); return realSet.call(this, k, v) } as never)
    vi.spyOn(WeakSet.prototype, 'add').mockImplementation(function (this: WeakSet<object>, k: object) { keys.push(k); return realAdd.call(this, k) } as never)
    let scene: SceneRoot | undefined
    try {
      scene = stream.flush()!.scene
    } finally {
      vi.restoreAllMocks()
    }
    expect(keys.filter((k) => k === scene)).toHaveLength(1)
  })
})
