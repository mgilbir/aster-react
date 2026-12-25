// @vitest-environment jsdom
/**
 * Vega-Lite as a browser build runs it: `@aster-charts/vl/internal` under the `browser` export condition, without the compiler's check
 * (validate.ts, schema.ts and its table: most of the compiler's size), and `@aster-charts/core/internal` without the parts of the
 * engine most charts never run. The mocks point the subpaths at the browser variants; the slots are emptied before each test, as a
 * page starts.
 *
 * What must hold: the check runs on every spec before anything is drawn, as it does with the check bundled: a chart waits for it
 * (Suspense) and then draws exactly what it draws with everything loaded, or refuses with exactly the same error; a chart whose
 * compiled spec needs parts of the engine waits ONCE, for the check and the parts together, and the spec is compiled once; an empty
 * slot refuses, it never lets a spec through unchecked; `preloadParts(['vlcheck'])` and `@aster-charts/react/vl/all` leave nothing to
 * wait for; the worker paths load the check themselves.
 */
import * as React from 'react'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VgSpec } from '@aster-charts/core'

/** How many times the shells handed `React.use` a promise that had not settled: each is one suspension of the chart. */
const waits = vi.hoisted(() => ({ count: 0, first: null as PromiseLike<unknown> | null }))
vi.mock('react', async (importOriginal) => {
  const R = await importOriginal<typeof import('react')>()
  const use = ((p: unknown) => {
    const t = p as { then?: unknown; status?: string }
    if (t !== null && typeof t === 'object' && typeof t.then === 'function' && t.status !== 'fulfilled' && t.status !== 'rejected') {
      waits.count++
      waits.first ??= p as PromiseLike<unknown>
    }
    return R.use(p as never)
  }) as typeof R.use
  return { ...R, default: { ...R, use }, use }
})
vi.mock('@aster-charts/core/internal', async () => await import('../../core/dist/lean.js'))
// (outside a browser build `/internal/hit` IS part-hit.js: mocked by what the deferred module does, loading the real one when asked,
// as Chart.lean.test.tsx does)
vi.mock('@aster-charts/core/internal/hit', async (importOriginal) => ({
  loadHitPart: async () => (await importOriginal<{ loadHitPart: () => Promise<void> }>()).loadHitPart(),
}))
vi.mock('@aster-charts/core/internal/signals', async () => ({
  loadSignalsPart: async () => (await import('../../core/dist/part-signals.js')).loadSignalsPart(),
}))
vi.mock('@aster-charts/core/internal/canvas', async (importOriginal) => ({
  loadCanvasPart: async () => (await importOriginal<{ loadCanvasPart: () => Promise<void> }>()).loadCanvasPart(),
}))
// (the compiler without its check, and the loader that fetches it: what `@aster-charts/react/vl` resolves to in a browser build)
vi.mock('@aster-charts/vl/internal', async () => await import('../../vl/dist/lean.js'))

const { forEachVariant } = await import('./testing/variants')
const { useChartWorker, createWorkerDispatcher } = await import('./worker-impl')
const { preloadParts } = await import('./preload')
await import('./vl')
const { registerVegaLiteCompiler } = await import('./vl-registry')
const { withShellWait } = await import('./vl-wait')
const { ENGINE_PARTS, loadParts, partLoaded, specNeeds, withdrawParts } = await import('@aster-charts/core/internal')
const { compile, loadVlCheck, vlCheckLoaded, withdrawVlCheck } = await import('@aster-charts/vl/internal')
const { installVlCheck, vlCheck } = await import('../../vl/dist/check-slot.js')
// (importing `@aster-charts/react/vl` starts fetching the check: let that land before the tests empty the slot)
await loadVlCheck()
const { loadCanvasPart } = await vi.importActual<{ loadCanvasPart: () => Promise<void> }>('@aster-charts/core/internal/canvas')
const { loadSignalsPart } = await import('@aster-charts/core/internal/signals')
const { loadHitPart } = await vi.importActual<{ loadHitPart: () => Promise<void> }>('@aster-charts/core/internal/hit')

// (the canvas renderer, the hit index and the signal loop are the capabilities' to load, as in Chart.lean.test.tsx)
const SPEC_PARTS = ENGINE_PARTS.filter((p) => p !== 'canvas' && p !== 'hit' && p !== 'signals')
/** The compiler `@aster-charts/react/vl` registered (its registry entry, as the import left it), put back. */
const REGISTRY = Symbol.for('@aster-charts/react/vega-lite-compiler')
const registeredByVl = (globalThis as Record<symbol, unknown>)[REGISTRY]
const registerLean = (): void => { (globalThis as Record<symbol, unknown>)[REGISTRY] = registeredByVl }

/** A Vega-Lite chart whose compiled spec needs parts of the engine (a time unit, an aggregate, a monotone curve, a legend). */
const LINES = (title = 'Lines'): VgSpec => ({
  $schema: 'https://vega.github.io/schema/vega-lite/v6.json',
  title, width: 240, height: 120,
  data: { values: Array.from({ length: 24 }, (_, i) => ({ d: Date.UTC(2021, i % 12, 1 + (i % 3)), g: ['a', 'b'][i % 2], v: (i * 7) % 13 })) },
  mark: { type: 'line', interpolate: 'monotone' },
  encoding: {
    x: { field: 'd', type: 'temporal', timeUnit: 'yearmonth' },
    y: { aggregate: 'sum', field: 'v', type: 'quantitative' },
    color: { field: 'g', type: 'nominal' },
  },
} as unknown as VgSpec)
/** A Vega-Lite chart that needs no part of the engine (unstacked bars): only the check is loaded for it. */
const BARS: VgSpec = {
  $schema: 'https://vega.github.io/schema/vega-lite/v6.json',
  width: 200, height: 100,
  data: { values: [{ c: 'a', v: 3 }, { c: 'b', v: 5 }] },
  mark: 'bar',
  encoding: { x: { field: 'c', type: 'nominal' }, y: { field: 'v', type: 'quantitative', stack: null } },
} as unknown as VgSpec
/** What the schema refuses (`mark.colour` is no property of a mark), and what the hand-kept check refuses (a time unit's maxbins). */
const SCHEMA_REFUSED: VgSpec = { ...BARS, mark: { type: 'bar', colour: 'red' } } as unknown as VgSpec
const HAND_REFUSED: VgSpec = { ...BARS, encoding: { x: { field: 'c', type: 'temporal', timeUnit: { unit: 'year', maxbins: 3 } } } } as unknown as VgSpec

const settle = async (): Promise<void> => {
  for (const p of pending.splice(0)) await p
  for (let i = 0; i < 25; i++) await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
}
const fallback = <i id="fb" />
let roots: Array<{ unmount(): void }> = []
const pending: Array<PromiseLike<void>> = []
function mount(el: React.ReactElement): HTMLDivElement {
  const c = document.createElement('div')
  document.body.appendChild(c)
  const root = createRoot(c)
  roots.push(root)
  pending.push(act(() => { root.render(<React.Suspense fallback={fallback}>{el}</React.Suspense>) }) as unknown as PromiseLike<void>)
  return c
}
async function unmountAll(): Promise<void> {
  for (const p of pending.splice(0)) await p
  act(() => { for (const r of roots) r.unmount() })
  roots = []
  document.body.innerHTML = ''
}
/** Everything loaded: the check and every part. */
async function full(): Promise<void> { await loadVlCheck(); await loadParts(SPEC_PARTS); await loadCanvasPart(); await loadHitPart(); await loadSignalsPart() }
/** What `el` shows with everything loaded, as markup. */
async function drawnWithEverything(el: React.ReactElement): Promise<string> {
  await full()
  const c = mount(el)
  await settle()
  const html = c.innerHTML
  await unmountAll()
  return html
}
/** The error a chart reports, with everything loaded. */
async function reportedWithEverything(el: (onError: (e: Error) => void) => React.ReactElement): Promise<string> {
  await full()
  const errors: string[] = []
  mount(el((e) => errors.push(e.message)))
  await settle()
  await unmountAll()
  expect(errors).toHaveLength(1)
  return errors[0]!
}
/** The page as it starts: no check, no part. */
function fresh(): void { withdrawVlCheck(); withdrawParts(ENGINE_PARTS); waits.count = 0; waits.first = null }

beforeEach(fresh)
afterEach(async () => { await unmountAll(); await full() })

forEachVariant(['svg'], (Chart, variant) => describe(`Vega-Lite on the lean compiler: ${variant.name}`, () => {
  it('the lean compiler refuses every spec until the check is loaded, with the error that says so, and compiles once it is', async () => {
    expect(vlCheckLoaded()).toBe(false)
    expect(() => compile(BARS as never)).toThrow(/the Vega-Lite check is not loaded, so no Vega-Lite spec is compiled/)
    // (a spec the check would refuse is refused for the missing check, never compiled unchecked)
    expect(() => compile(SCHEMA_REFUSED as never)).toThrow(/the Vega-Lite check is not loaded/)
    await loadVlCheck()
    expect(vlCheckLoaded()).toBe(true)
    expect(compile(BARS as never)).toHaveProperty('marks')
  })

  it('a chart waits for the check and the parts its compiled spec needs in ONE wait, compiles the spec once, then draws what it draws with everything', async () => {
    // (a title no other test compiles: the wait's compile is the first of this content. What is counted is the compiles of the render
    // the wait resumes, by the check's validations, one per compile: the compiler gives it the wait's compile again)
    const spec = LINES(`${variant.name}: compiled once`)
    let compiles = 0
    const c = mount(<Chart spec={spec} width={240} height={120} />)
    expect(c.innerHTML).toBe('<i id="fb"></i>')
    const counting = Promise.resolve(waits.first).then(() => {
      const check = vlCheck()
      installVlCheck({ ...check, validateSpec: (s) => { compiles++; return check.validateSpec(s) } })
    })
    for (const p of pending.splice(0)) await p
    await act(async () => { await counting })
    await settle()
    expect(vlCheckLoaded()).toBe(true)
    expect(ENGINE_PARTS.filter(partLoaded)).toEqual(expect.arrayContaining(['time', 'aggregate', 'curves', 'legend']))
    expect(waits.count).toBe(1)
    expect(compiles).toBe(0)
    const drawn = c.innerHTML
    await unmountAll()
    const expected = await drawnWithEverything(<Chart spec={LINES(`${variant.name}: compiled once`)} width={240} height={120} />)
    expect(expected).toContain('<svg')
    expect(drawn).toBe(expected)
  })

  // A component that makes its spec in a memo is in the tree that waits: React renders it anew once the load is done, and its spec is a
  // new object of the same content, of new rows. Compiling it again was most of what that second render cost (the chart-bench survival
  // chart, 9.7 of 231 ms at 4x CPU). Counted by the check's validations: one per compile.
  for (const loaded of [false, true]) {
    it(`a chart whose spec is made anew, of new rows, when React renders the waiting tree again, compiles it once (the check ${loaded ? 'loaded, the parts not' : 'and the parts to load'})`, async () => {
      // (a title no other test compiles: the compile counted is the first of this content)
      const title = `${variant.name}: made anew, the check ${loaded ? 'loaded' : 'to load'}`
      const source = (LINES().data as { values: Array<Record<string, unknown>> }).values
      function Made({ onSpec }: { onSpec?: (spec: VgSpec) => void }) {
        const spec = React.useMemo(() => ({ ...LINES(title), data: { values: source.map((r) => ({ ...r })) } }) as unknown as VgSpec, [])
        onSpec?.(spec)
        return <Chart spec={spec} width={240} height={120} />
      }
      if (loaded) await loadVlCheck()
      // (the validations from the first render the check is in its slot for: with the check to load, the wait compiles the spec as soon as
      // it is, before that render, so only a compile of the render after the wait is counted)
      let checks = 0
      let counting = false
      const count = (): void => {
        if (counting || !vlCheckLoaded()) return
        const check = vlCheck()
        installVlCheck({ ...check, validateSpec: (s) => { checks++; return check.validateSpec(s) } })
        counting = true
      }
      count()
      const specs: VgSpec[] = []
      const c = mount(<Made onSpec={(s) => { count(); specs.push(s) }} />)
      expect(c.innerHTML).toBe('<i id="fb"></i>')
      await settle()
      const drawn = c.innerHTML
      expect(new Set(specs).size).toBeGreaterThan(1)
      expect(waits.count).toBe(1)
      expect(checks).toBe(loaded ? 1 : 0)
      await unmountAll()
      expect(drawn).toBe(await drawnWithEverything(<Made />))
    })
  }

  // (the wait reads a <Chart>'s props as ChartView reads them for useAddons, in vl-wait.ts: when the check's wait settles, everything
  // useAddons will ask for is loaded, so the chart waits no more. Measured at that moment, not by counting waits: a canvas chart's own
  // loader may wait once more whatever the check does)
  for (const [needs, name, props, more, never] of [
    [[], 'limits', { limits: { maxRows: 1_000_000 } }, [], ['canvas', 'signals']],
    [[], 'not interactive', { interactive: false }, [], ['canvas', 'signals']],
    [['interaction'], 'a host listening to signals', { onSignal: () => {} }, ['signals', 'hit'], ['canvas']],
    // (the hit index: what picks the item under the pointer, loaded by the interaction capability. useAddons waits for it with the loop
    // only, as above: a tooltip loads it after the chart is painted, so the wait must not load it)
    [['interaction'], 'a tooltip', { tooltip: true }, [], ['canvas', 'hit']],
    [['canvas'], 'renderer="canvas"', { renderer: 'canvas' }, ['canvas'], []],
  ] as const) {
    variant.it(needs as never, `with ${name}, the check's wait loads everything useAddons then asks for`, async () => {
      const spec = LINES(name)
      await loadVlCheck()
      const parts = specNeeds(compile(spec as never) as VgSpec, { limits: 'limits' in props }).parts
      fresh()
      const c = mount(<Chart spec={spec} width={240} height={120} {...(props as object)} />)
      expect(c.innerHTML).toBe('<i id="fb"></i>')
      expect(waits.first).not.toBeNull()
      // (the check's wait settles only after everything it loads has loaded: what is in the slots the moment it settles is what it loaded,
      // before React's retry can load anything more, which needs at least an import)
      let atSettle: { check: boolean; missing: string[]; extra: string[] } | null = null
      const seen = Promise.resolve(waits.first).then(() => {
        atSettle = { check: vlCheckLoaded(), missing: [...parts, ...more].filter((p) => !partLoaded(p as never)), extra: [...never].filter((p) => partLoaded(p)) }
      })
      for (const p of pending.splice(0)) await p
      await act(async () => { await seen })
      expect(atSettle).toEqual({ check: true, missing: [], extra: [] })
      // (and useAddons asks for nothing more: the render React retries once the wait has settled draws, it does not wait again -- but for
      // a canvas chart's own loader, see above)
      if (name !== 'renderer="canvas"') expect(c.querySelector('svg')).not.toBeNull()
      await settle()
      expect(c.querySelector(name === 'renderer="canvas"' ? 'canvas' : 'svg')).not.toBeNull()
    })
  }

  it('a chart that needs no part waits for the check alone, and a second chart on the page waits for nothing', async () => {
    const expected = await drawnWithEverything(<Chart spec={BARS} width={200} height={100} />)
    fresh()
    const c = mount(<Chart spec={BARS} width={200} height={100} />)
    expect(c.innerHTML).toBe('<i id="fb"></i>')
    await settle()
    expect(c.innerHTML).toBe(expected)
    expect(ENGINE_PARTS.filter(partLoaded)).toEqual([])
    expect(waits.count).toBe(1)
    const again = mount(<Chart spec={{ ...BARS }} width={200} height={100} />)
    expect(again.innerHTML).toBe(expected)
    expect(waits.count).toBe(1)
  })

  it('a spec the check refuses is refused after the wait with exactly the error it gets with the check bundled, and nothing is drawn', async () => {
    for (const spec of [SCHEMA_REFUSED, HAND_REFUSED]) {
      const expected = await reportedWithEverything((onError) => <Chart spec={spec} width={200} height={100} onError={onError} />)
      expect(expected).toMatch(/^\[aster\/vl\] /)
      fresh()
      const errors: string[] = []
      const c = mount(<Chart spec={spec} width={200} height={100} onError={(e) => errors.push(e.message)} />)
      await settle()
      expect(errors).toEqual([expected])
      expect(c.querySelector('.mark-rect path, .mark-rect rect')).toBeNull()
      await unmountAll()
    }
  })

  it('a failed import of the check is the chart\'s error: the spec is not compiled unchecked', async () => {
    let compiles = 0
    registerVegaLiteCompiler((spec) => { compiles++; return compile(spec as never) as VgSpec }, withShellWait({ loaded: vlCheckLoaded, load: () => Promise.reject(new Error('network down')) }))
    try {
      const errors: string[] = []
      const c = mount(<Chart spec={BARS} width={200} height={100} onError={(e) => errors.push(e.message)} />)
      await settle()
      expect(errors).toEqual(['network down'])
      expect(compiles).toBe(0)
      expect(c.querySelector('.mark-rect')).toBeNull()
    } finally {
      registerLean()
    }
  })

  it('preloadParts([\'vlcheck\']) loads the check ahead of time, after which a chart that needs no part renders in its first commit', async () => {
    const expected = await drawnWithEverything(<Chart spec={BARS} width={200} height={100} />)
    fresh()
    await preloadParts(['vlcheck'])
    expect(vlCheckLoaded()).toBe(true)
    expect(ENGINE_PARTS.filter(partLoaded)).toEqual([])
    const c = mount(<Chart spec={BARS} width={200} height={100} />)
    expect(c.innerHTML).toBe(expected)
    expect(waits.count).toBe(0)
    // every part when no names are given, the check included
    fresh()
    await preloadParts()
    expect(vlCheckLoaded()).toBe(true)
  })


}))

describe('Vega-Lite on the lean compiler: the entries and the worker paths', () => {
  it('@aster-charts/react/vl/all puts the check in its slot', async () => {
    expect(vlCheckLoaded()).toBe(false)
    await import('../../vl/dist/lean-all.js')
    expect(vlCheckLoaded()).toBe(true)
  })
  it('useChartWorker without a Worker loads the check itself, and draws what it draws with the check loaded', async () => {
    const results: Array<{ svg: string | null; error: Error | null }> = []
    function Probe(): null {
      const r = useChartWorker(BARS, { worker: null, width: 200, height: 100 })
      React.useEffect(() => { if (!r.pending) results.push({ svg: r.svg, error: r.error }) })
      return null
    }
    await full()
    mount(<Probe />)
    await settle()
    const expected = results.at(-1)!
    expect(expected.error).toBeNull()
    await unmountAll()
    // (only the check is out: the worker paths run the whole engine, whose entry fills every part's slot)
    withdrawVlCheck()
    results.length = 0
    mount(<Probe />)
    await settle()
    expect(vlCheckLoaded()).toBe(true)
    expect(results.at(-1)).toEqual(expected)
  })

  it('the worker dispatcher loads the check for a Vega-Lite message before it answers it', async () => {
    await full()
    const answers: unknown[] = []
    const streams = new Map()
    createWorkerDispatcher(streams, (r) => answers.push(r))({ id: 1, spec: BARS, input: { width: 200, height: 100 } })
    const expected = answers[0] as { svg?: string }
    expect(expected.svg).toContain('<svg')
    withdrawVlCheck()
    answers.length = 0
    createWorkerDispatcher(streams, (r) => answers.push(r))({ id: 2, spec: BARS, input: { width: 200, height: 100 } })
    expect(answers).toEqual([])
    await settle()
    expect(answers).toEqual([{ ...expected, id: 2 }])
  })
})
