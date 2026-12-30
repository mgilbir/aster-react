/**
 * `@aster-charts/react/vl/all` — Vega-Lite, with its check up front.
 *
 * Importing it is importing `@aster-charts/react/vl` (it registers the compiler) and more. In a browser build `@aster-charts/react/vl` leaves the compiler's check (what refuses a spec before it is compiled: the hand-kept
 * list of what Aster does not implement and the Vega-Lite JSON schema's verdict, most of the compiler's size) out of the bundle, and
 * the first Vega-Lite chart on the page waits while it loads, together with the parts of the engine the chart needs. Importing this
 * module (for its side effect) puts the check in the bundle and in place before the first render, so no Vega-Lite chart waits for it,
 * and the synchronous calls (`renderChartToStaticMarkup`, `hydrateChart`, `compile` of `@aster-charts/react/vl`) work for a Vega-Lite
 * spec in a browser build. With `@aster-charts/react/all` no chart waits at all.
 *
 *   import '@aster-charts/react/vl/all'   // instead of '@aster-charts/react/vl'
 *
 * Outside a browser build the check is always there and this import changes nothing.
 */
import '@aster-charts/vl/internal/all'
import './vl.js'
