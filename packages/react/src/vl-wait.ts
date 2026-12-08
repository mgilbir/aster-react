/**
 * The shells' wait for the Vega-Lite check (see `VegaLiteCheck` in vl-registry.ts and `useVegaLiteCheck` in addons.ts), which
 * `@aster-charts/react/vl` registers with its compiler: an app without Vega-Lite carries none of it.
 *
 * One promise per spec: the check is loaded; then, in the same wait, the spec is compiled and what the compiled spec needs is loaded
 * (`loadNeeded`: what `useAddons` will ask for, which it then finds loaded), so a Vega-Lite chart that needs parts of the engine suspends
 * once, not twice; and the compile is kept for the render that resumes (`take`), which does not compile again.
 */
import * as React from 'react'
import type { UrlDataMode } from '@aster-charts/core'
import { NOTHING_TO_LOAD, loadNeeded, type AddonInput } from './addons.js'
import { isVegaLiteSpec, normalizeSpecResult, toError, type NormalizedSpec } from './spec.js'
import type { VegaLiteCheck } from './vl-registry.js'
import type { ChartCoreProps } from './ChartCore.js'

/**
 * What ChartView asks `useAddons` to load for a `<Chart>` of these props, besides its spec's needs (the object it builds in ChartCore.tsx,
 * from the props as given: `renderer` and `interactive` default there as its destructuring defaults them), `null` for a chart whose
 * scene comes from outside (nothing is evaluated: no part is loaded). Kept here, on the Vega-Lite path only, so an app without
 * Vega-Lite does not carry a second copy; Chart.lean-vl.test.tsx fails when the two disagree (the chart would wait twice).
 */
export function chartInput(p: ChartCoreProps): AddonInput | null {
  if (p.sceneOverride !== undefined) return null
  const interactive = p.interactive === undefined ? true : p.interactive
  const loadLoop = interactive && p.interaction?.loadSignals !== undefined ? p.interaction.loadSignals : undefined
  return {
    limits: p.limits != null, random: p.random != null, signals: p.signals, canvas: (p.renderer === undefined ? 'svg' : p.renderer) === 'canvas' ? p.canvas : undefined,
    eventLoop: loadLoop !== undefined ? { load: loadLoop, listeners: p.signalListeners != null || p.onSignal != null, always: false } : undefined,
    // (the hit index, as ChartView asks for it: `tooltip` defaults to false there; a scene from outside returned above)
    hit: p.interaction?.loadHit !== undefined
      ? { load: p.interaction.loadHit, wanted: (p.tooltip ?? false) || p.renderTooltip != null || p.onPointSelect != null || p.onSelectionChange != null }
      : undefined,
  }
}

/** The check `loaded` / `load` describe, with the shells' wait over it. */
export function withShellWait(check: Pick<VegaLiteCheck, 'loaded' | 'load'>): VegaLiteCheck {
  /**
   * Per spec, its wait while it is one (React asks again for the same promise when it retries the render), then the compile the wait did,
   * for the render it resumes (taken once). A wait that failed is kept, as a failed load of a part is, so that the retried render meets
   * the settled error instead of starting a load that never settles.
   */
  const state = new WeakMap<object, Promise<Error | null> | NormalizedSpec>()
  const wait = (raw: unknown, urlData: UrlDataMode | undefined, given: AddonInput | null | undefined, chart?: object): Error | null => {
    if (check.loaded() || !isVegaLiteSpec(raw)) return React.use(NOTHING_TO_LOAD)
    const spec = raw as object
    let p = state.get(spec)
    if (!(p instanceof Promise)) {
      const input = chart !== undefined ? chartInput(chart as ChartCoreProps) : given
      p = check.load().then(
        () => {
          const result = normalizeSpecResult(spec)
          state.set(spec, result)
          // (a refusal, or a failed import of a part, is `useAddons`' to report: it meets the same refusal, and the same settled promise)
          const loading = result.spec === null || input === null ? null : loadNeeded(result.spec, urlData, input)
          return loading === null ? null : loading.then(() => null)
        },
        (e: unknown) => toError(e),
      )
      state.set(spec, p)
    }
    return React.use(p)
  }
  const take = (spec: unknown): NormalizedSpec | undefined => {
    const done = state.get(spec as object)
    if (done === undefined || done instanceof Promise) return undefined
    state.delete(spec as object)
    return done
  }
  return { ...check, wait, take }
}
