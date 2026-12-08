/**
 * `@aster-charts/react/vl` — opt-in Vega-Lite grammar support.
 *
 * Importing this module (for its side effect) registers the from-scratch
 * Vega-Lite compiler with `<Chart>`, `useChart`, `<ChartStream>` and the worker
 * request handlers. Without it the base `@aster-charts/react` entry stays about 140 kB gzip
 * smaller (the `Chart + VL` row of the bundle budget, `pnpm --filter @aster-charts/benchmarks run budget`)
 * and Vega-Lite specs fail with an actionable error.
 *
 *   import '@aster-charts/react/vl'
 *   import { Chart } from '@aster-charts/react'
 *
 * Worker hosts must import it in the *worker* entry as well, because the
 * compilation happens there.
 */
import { compile as leanCompile, loadVlCheck, vlCheckLoaded } from '@aster-charts/vl/internal'
import type { compile as publicCompile } from '@aster-charts/vl'
import { compile as compileWithCheck, ensureVlCheck } from '@aster-charts/vl/internal/compile'
import { normalizeChartSpec as normalizeWithRegistry } from './spec.js'
import type { VgSpec } from '@aster-charts/core'
import { registerVegaLiteCompiler } from './vl-registry.js'
import { withShellWait } from './vl-wait.js'

// (in a browser build the compiler's check, most of its size, is not in this module's graph: the shells load it before they compile,
// as they load the parts of the engine, and `@aster-charts/react/vl/all` puts it in the bundle; elsewhere it is always loaded)
registerVegaLiteCompiler((spec) => leanCompile(spec as never) as VgSpec, withShellWait({ loaded: vlCheckLoaded, load: loadVlCheck }))

// Every Vega-Lite chart needs the check, and importing this module is the app saying it renders Vega-Lite: its fetch starts now, off
// the first chart's path (as a `modulepreload` would), instead of when that chart renders. It is not in the bundle up front, and a chart
// that renders before it arrives waits for it as above, in the same wait as its parts. (Where the check is already in its slot, as
// outside a browser build, nothing is fetched. A failed fetch is not reported here: the chart's wait loads it again, and reports that.)
loadVlCheck().catch(() => {})

/**
 * `compile` of `@aster-charts/vl`, synchronous in every build: it reaches the Vega-Lite check by a static import (put in its slot the
 * first time it runs), so an app that calls it carries the check up front, and one that imports this module for its registration alone
 * does not (`@aster-charts/vl/internal/compile` has no effect of its own).
 */
export const compile: typeof publicCompile = compileWithCheck

/**
 * `normalizeChartSpec` of `@aster-charts/react`, synchronous in every build for a Vega-Lite spec as `compile` above is (the base entry's,
 * which compiles through the registered compiler, needs the check loaded first in a browser build).
 */
export function normalizeChartSpec(spec: VgSpec): VgSpec {
  ensureVlCheck()
  return normalizeWithRegistry(spec)
}

export { isVegaLiteSpec } from './spec.js'
