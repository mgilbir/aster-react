/**
 * `@aster-charts/vl/internal` outside a browser build: lean.ts with the Vega-Lite check already in its slot, so a server render, a
 * test runner or a worker without the `browser` condition compiles every spec synchronously, as `@aster-charts/vl` does.
 */
import './part-check.js'
export * from './lean.js'
