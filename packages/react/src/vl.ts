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
import { compile, loadVlCheck, vlCheckLoaded } from '@aster-charts/vl/internal'
import type { VgSpec } from '@aster-charts/core'
import { registerVegaLiteCompiler } from './vl-registry.js'
import { withShellWait } from './vl-wait.js'

// (in a browser build the compiler's check, most of its size, is not in this module's graph: the shells load it before they compile,
// as they load the parts of the engine, and `@aster-charts/react/vl/all` puts it in the bundle; elsewhere it is always loaded)
registerVegaLiteCompiler((spec) => compile(spec as never) as VgSpec, withShellWait({ loaded: vlCheckLoaded, load: loadVlCheck }))

export { compile }
export { isVegaLiteSpec, normalizeChartSpec } from './spec.js'
