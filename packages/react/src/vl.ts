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
 * `compile` of `@aster-charts/vl`, as this entry carries it: in a browser build it needs the Vega-Lite check loaded first (it is, once
 * a chart has waited for it, after `preloadParts(['vlcheck'])`, or with `@aster-charts/react/vl/all`), and otherwise throws the error
 * that says so; elsewhere it is `@aster-charts/vl`'s.
 */
export const compile: typeof publicCompile = leanCompile
export { isVegaLiteSpec, normalizeChartSpec } from './spec.js'
