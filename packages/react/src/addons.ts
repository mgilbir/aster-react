/**
 * Add-on auto-load for the React shells and hooks.
 *
 * A spec that needs an opt-in add-on (`@aster-charts/core/transforms`, `/geo`, `/load`; see `@aster-charts/core/addons`) renders with
 * nothing imported by the app. The shells read what the spec needs, import it, and render when it is there. The same goes for the
 * parts of the engine that `@aster-charts/core/internal` leaves out of a browser build (the legend builder, the grid layout, the path
 * reader, vega-selections' functions...; see engine-parts.ts in @aster-charts/core): a chart that needs none of them loads nothing.
 *
 * The wait is a React Suspense wait (`use`), the same one an async `spec` and `useSpecData` already use: a <Suspense>
 * boundary above shows its fallback while the add-on loads; with none, the tree waits (a new root commits nothing yet).
 * There is no intermediate render and so no flash of an error or of a half-drawn chart. A spec that needs nothing, and an
 * app that imported the add-on itself, never suspend: the check is one cached lookup per spec.
 *
 * A failed import is an ordinary chart error: it comes back to the shell, which reports it through `onError` like an
 * evaluation error. It is remembered for the page's lifetime, because React retries a suspended tree by asking for the
 * same promise again and a fresh one per ask would never settle (and browsers keep a failed module fetch anyway).
 */
import * as React from 'react'
import type { UrlDataMode, VgSpec } from '@aster-charts/core'
import type { loadAddonsFor as CoreLoadAddonsFor } from '@aster-charts/core/addons'
import {
  loadAddonsFor as leanLoadAddonsFor, checkUrlData, loadAddons, loadParts, notLoaded, partLoaded, partsNotLoaded, setUpShell, specNeeds,
  type AddonName, type EnginePart, type PartOptions, type SpecNeeds,
} from '@aster-charts/core/internal'
import { normalizeSpecResult, toError, type NormalizedSpec } from './spec.js'
import { vegaLiteCheck } from './vl-registry.js'

/**
 * One promise per set of add-ons and parts: what resolves to `null` (loaded) or the error that stopped it. A load that succeeded is
 * not kept once it has settled: asked again, what is missing is missing anew (a slot emptied since), so it is loaded again.
 */
const settled = new Map<string, Promise<Error | null>>()

function settle(addons: readonly AddonName[], parts: readonly EnginePart[], loadCanvas: (() => Promise<void>) | undefined, loadLoop?: () => Promise<void>, loadHit?: () => Promise<void>): Promise<Error | null> {
  const key = [...addons, ...parts.map((p) => `part:${p}`), ...(loadCanvas ? ['part:canvas'] : []), ...(loadHit ? ['part:hit'] : []), ...(loadLoop ? ['part:signals'] : [])].join('+')
  let p = settled.get(key)
  if (!p) {
    p = Promise.all([loadAddons(addons), loadParts(parts), loadCanvas?.(), loadLoop?.(), loadHit?.()]).then(
      () => { settled.delete(key); return null },
      (e: unknown) => (toError(e)),
    )
    settled.set(key, p)
  }
  return p
}

/** What the evaluation is given besides the spec that decides which parts of the engine it may need (see `specNeeds`). */
export interface AddonInput {
  /** Whether the chart has `limits` (the regular-expression screen runs only under them). */
  limits?: boolean
  /** Whether the chart has a `random` source. */
  random?: boolean
  /** The values the host sets on the spec's signals (`signals`): one that is not a number may need the colour part (see `specNeeds`). */
  signals?: Readonly<Record<string, unknown>>
  /** The canvas renderer to load first, when the chart draws on a canvas (`renderer="canvas"` with the canvas capability). */
  canvas?: { load: () => Promise<void> }
  /**
   * The signal event loop of an interactive chart (the interaction capability's `loadSignals`), loaded when the chart binds it: the
   * spec declares signals (`SpecNeeds.eventLoop`), the host listens to signals (`listeners`), or the scene comes from outside and
   * is not read here (`always`).
   */
  eventLoop?: { load: () => Promise<void>; listeners: boolean; always?: boolean }
  /**
   * The hit index of an interactive chart (the interaction capability's `loadHit`), loaded when anything picks with it: what the host
   * asks for (`wanted`: tooltips, a click's point selection, a scene from outside), an item cursor the spec may give (`SpecNeeds.cursor`),
   * or the signal loop this chart binds (its handlers pick the event's item).
   */
  hit?: { load: () => Promise<void>; wanted: boolean }
}

/**
 * Make sure the add-ons and the parts of the engine `spec` needs are loaded (see `specNeeds` in `@aster-charts/core/addons`: the
 * parts are what `@aster-charts/core/internal` leaves out, such as the legend builder). Returns `null` once they are (at once when none is
 * needed), the error when an import failed; suspends while an import is in flight. `null` as the spec (a scene supplied from
 * outside, which is never evaluated here) needs nothing. With `urlData: 'refuse'` a spec that has a url dataset is refused here,
 * before any import: the result is the `AsterUrlError` evaluation would throw (and an invalid `urlData` its `TypeError`).
 */
export function useAddons(spec: VgSpec | null, urlData?: UrlDataMode, input?: AddonInput): Error | null {
  setUpShell()
  const limits = input?.limits === true
  const random = input?.random === true
  const canvas = input?.canvas
  const eventLoop = input?.eventLoop
  const hit = input?.hit
  // (of the host's signal values only those that are not numbers matter to the walk, by name: a cheap key, read each render)
  const textual = nonNumericSignals(input?.signals)
  // what the spec needs is a walk of the spec: once per spec, not once per render (a signal event re-renders the chart often)
  const needed = React.useMemo((): SpecNeeds | Error => {
    // (a scene from outside is not evaluated here, but its signal loop runs under the chart's limits: the limits part)
    if (spec === null) return limits ? LIMITS_ONLY : NOTHING
    try {
      checkUrlData(spec, urlData)
      const options: PartOptions = { urlData, limits, random, ...(textual ? { signals: Object.fromEntries(textual.split('\u0001').map((n) => [n, ''])) } : {}) }
      return specNeeds(spec, options)
    } catch (e) {
      return toError(e)
    }
  }, [spec, urlData, limits, random, textual])
  if (needed instanceof Error) return needed
  const addons = notLoaded(needed.addons)
  const parts = partsNotLoaded(needed.parts)
  const loadCanvas = canvas !== undefined && !partLoaded('canvas') ? canvas.load : undefined
  const bindsLoop = eventLoop !== undefined && (needed.eventLoop || eventLoop.listeners || eventLoop.always === true)
  const loadLoop = bindsLoop && !partLoaded('signals') ? eventLoop.load : undefined
  const loadHit = hit !== undefined && (hit.wanted || needed.cursor || bindsLoop) && !partLoaded('hit') ? hit.load : undefined
  // `React.use` is called on EVERY render, with a promise React already knows is fulfilled when nothing is left to load. A render that
  // suspended here is replayed by React once its promise settles; by then the part may be loaded, and a replay that skipped `use` would
  // call the hooks after this one in other slots than the attempt it replays ("Update hook called on initial render").
  return React.use(addons.length === 0 && parts.length === 0 && loadCanvas === undefined && loadLoop === undefined && loadHit === undefined
    ? NOTHING_TO_LOAD
    : settle(addons, parts, loadCanvas, loadLoop, loadHit))
}

/**
 * Make sure the Vega-Lite check is loaded before a Vega-Lite spec is compiled (`@aster-charts/react/vl` registers a compiler whose
 * check a browser build loads on demand: see `VegaLiteCheck` in vl-registry.ts). Returns `null` when there is nothing to wait for, the
 * error when its import failed (the chart's error, as for an add-on); suspends while it loads. The wait is `@aster-charts/react/vl`'s
 * (vl-wait.ts), the `React.use` included: without it, this is a read of the registry and nothing else, so an app without Vega-Lite
 * carries no more of it. (`use`, unlike a hook, may be called conditionally; once `/vl` has registered its wait it is called on every
 * render, so a render React replays never skips it.) The wait also compiles the spec and loads the parts of the engine the compiled
 * spec needs, what `useAddons` will ask for given `urlData` and `input` (or, for `<Chart>`, its props `chart`), so a chart waits once;
 * `compileSpec` then takes that compile.
 */
export const useVegaLiteCheck = (spec: unknown, urlData?: UrlDataMode, input?: AddonInput | null, chart?: object): Error | null =>
  vegaLiteCheck()?.wait?.(spec, urlData, input, chart) ?? null

/** `normalizeSpecResult(spec)`, or the compile `useVegaLiteCheck`'s wait did for it. */
export const compileSpec = (spec: unknown): NormalizedSpec => vegaLiteCheck()?.take?.(spec) ?? normalizeSpecResult(spec)

/**
 * The add-ons and parts `useAddons` would load for `spec` with these inputs (its computation, for `@aster-charts/react/vl`'s wait:
 * vl-wait.ts), loading (the settled promise `useAddons` will meet), or `null` when there is nothing to load or the spec is refused
 * (`useAddons` reports the refusal). Kept beside `useAddons`, which it must follow: Chart.lean-vl.test.tsx fails when a chart that
 * waited for the check waits again.
 */
export function loadNeeded(spec: VgSpec, urlData: UrlDataMode | undefined, input: AddonInput | undefined): Promise<Error | null> | null {
  let needed: SpecNeeds
  try {
    checkUrlData(spec, urlData)
    const textual = nonNumericSignals(input?.signals)
    const options: PartOptions = { urlData, limits: input?.limits === true, random: input?.random === true, ...(textual ? { signals: Object.fromEntries(textual.split('\u0001').map((n) => [n, ''])) } : {}) }
    needed = specNeeds(spec, options)
  } catch {
    return null
  }
  const canvas = input?.canvas
  const eventLoop = input?.eventLoop
  const hit = input?.hit
  const addons = notLoaded(needed.addons)
  const parts = partsNotLoaded(needed.parts)
  const loadCanvas = canvas !== undefined && !partLoaded('canvas') ? canvas.load : undefined
  // (as `useAddons` decides them: the loop when it binds, the hit index when something picks, the spec gives a cursor, or the loop binds)
  const bindsLoop = eventLoop !== undefined && (needed.eventLoop || eventLoop.listeners || eventLoop.always === true)
  const loadLoop = bindsLoop && !partLoaded('signals') ? eventLoop.load : undefined
  const loadHit = hit !== undefined && (hit.wanted || needed.cursor || bindsLoop) && !partLoaded('hit') ? hit.load : undefined
  return addons.length === 0 && parts.length === 0 && loadCanvas === undefined && loadLoop === undefined && loadHit === undefined
    ? null
    : settle(addons, parts, loadCanvas, loadLoop, loadHit)
}

/** The names of the host's signal values that are not numbers (nor booleans, null or undefined), joined: '' when there are none. */
function nonNumericSignals(signals: Readonly<Record<string, unknown>> | undefined): string {
  if (!signals) return ''
  let out = ''
  for (const name of Object.keys(signals)) {
    const v = signals[name]
    if (v != null && typeof v !== 'number' && typeof v !== 'boolean') out += (out ? '\u0001' : '') + name
  }
  return out
}

/** A promise `React.use` reads synchronously: it is marked fulfilled the way React marks the thenables it has seen settle. */
export const NOTHING_TO_LOAD: Promise<Error | null> = Object.assign(Promise.resolve(null), { status: 'fulfilled', value: null })
const NOTHING: SpecNeeds = { addons: [], parts: [], eventLoop: false, cursor: false }
const LIMITS_ONLY: SpecNeeds = { addons: [], parts: ['limits'], eventLoop: false, cursor: false }

/** `@aster-charts/core/addons`' `loadAddonsFor` (see its declaration there), as the browser build of the engine runs it: the add-ons a spec names, and the parts it needs. */
export const loadAddonsFor: typeof CoreLoadAddonsFor = leanLoadAddonsFor
