/**
 * Vega-Lite compiler registry.
 *
 * The from-scratch VL compiler (`@aster-charts/vl`) is about 140 kB gzip
 * (the `Chart + VL` row of the bundle budget). Hosts that only
 * render Vega specs should not pay for it, so `<Chart>` no longer imports it
 * statically: `@aster-charts/react/vl` registers it as a side effect.
 *
 *   import '@aster-charts/react/vl'   // once, before rendering Vega-Lite specs
 *   import { Chart } from '@aster-charts/react'
 *
 * This mirrors the `@aster-charts/core/dom` / `@aster-charts/core/transforms` addon pattern:
 * the base entry stays lean, and the missing addon produces an actionable error
 * instead of silently rendering nothing.
 */
import type { UrlDataMode, VgSpec } from '@aster-charts/core'
import type { AddonInput } from './addons.js'
import type { NormalizedSpec } from './spec.js'

export type VegaLiteCompiler = (spec: VgSpec) => VgSpec

/**
 * The Vega-Lite check the compiler runs on every spec before it compiles it (`@aster-charts/vl`'s check-slot.ts). In a browser build
 * it is not in the bundle up front: the shells load it before they compile, behind the same wait as the parts of the engine
 * (`useVegaLiteCheck` in addons.ts). Until it is loaded the compiler refuses every spec, never compiles one unchecked.
 */
export interface VegaLiteCheck {
  loaded: () => boolean
  load: () => Promise<void>
  /**
   * The shells' wait for a spec, called during render (vl-wait.ts): it calls `React.use` on every call, with a settled promise when there
   * is nothing to wait for (the check is loaded, or the spec is not Vega-Lite), else with the check, then the spec compiled and the parts
   * it needs loaded, in one promise per spec; `null` input: the spec is compiled but not evaluated, no part is loaded for it.
   */
  wait?: (spec: unknown, urlData: UrlDataMode | undefined, input: AddonInput | null | undefined, chart?: object) => Error | null
  /** The compile a wait did for `spec`, taken once (`compileSpec`). */
  take?: (spec: unknown) => NormalizedSpec | undefined
}

// The registry lives on `globalThis` (under a registered symbol), not in module
// scope: a bundler or package manager can load two copies of this package (one
// imports `@aster-charts/react/vl`, the other renders `<Chart>`), and a module-level
// variable would be invisible across them.
const REGISTRY_KEY = Symbol.for('@aster-charts/react/vega-lite-compiler')
/** (the compiler as registered: with its check, when the check loads on demand) */
type Registered = VegaLiteCompiler & { check?: VegaLiteCheck }
interface Registry { [REGISTRY_KEY]?: Registered | null }
const registry = globalThis as unknown as Registry

/**
 * @internal Register the Vega-Lite compiler (called by `@aster-charts/react/vl`), with the loader of its check when the check loads on
 * demand (a compiler registered without one needs nothing loaded).
 */
export function registerVegaLiteCompiler(fn: VegaLiteCompiler, check?: VegaLiteCheck): void {
  registry[REGISTRY_KEY] = check ? Object.assign((spec: VgSpec) => fn(spec), { check }) : fn
}

/** @internal The registered compiler's check (loaded or not), `undefined` when there is none. */
export const vegaLiteCheck = (): VegaLiteCheck | undefined => registry[REGISTRY_KEY]?.check

/**
 * @internal The registered compiler's check, when it is still to be loaded: `undefined` when there is nothing to load (it is loaded,
 * it was registered without a loader, or no compiler is registered: compiling then throws the error that names the missing import).
 */
export function pendingVegaLiteCheck(): VegaLiteCheck | undefined {
  const check = vegaLiteCheck()
  return check !== undefined && !check.loaded() ? check : undefined
}

/** True once `@aster-charts/react/vl` has been imported (by any copy of this package). */
export function hasVegaLiteCompiler(): boolean {
  return registry[REGISTRY_KEY] != null
}

/** @internal Compile a VL spec with the registered compiler. */
export function compileVegaLite(spec: VgSpec): VgSpec {
  const compiler = registry[REGISTRY_KEY]
  if (!compiler) {
    throw new Error(
      'A Vega-Lite spec was passed but the compiler is not loaded. '
      + 'Add `import \'@aster-charts/react/vl\'` (side-effect import) before rendering Vega-Lite specs, '
      + 'or pass an already-compiled Vega spec. Vega specs need no extra import.',
    )
  }
  return compiler(spec)
}

/** @internal Test seam: restore the "addon not imported" state. */
export function resetVegaLiteCompiler(): void {
  registry[REGISTRY_KEY] = null
}
