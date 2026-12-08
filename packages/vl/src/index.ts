/**
 * @aster-charts/vl — a from-scratch Vega-Lite compiler.
 *
 * `compile(spec)` translates a Vega-Lite spec into a Vega spec, which
 * `@aster-charts/core` then renders. Behaviour is pinned to the vega-lite oracle by
 * rendering-parity tests in the conformance package.
 *
 * This entry carries the Vega-Lite check (check-slot.ts), so `compile` works synchronously wherever it is imported.
 */
import './part-check.js'

export { compile, VLCompileError } from './compile.js'
export type { VLSpec } from './compile.js'
