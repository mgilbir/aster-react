/**
 * `@aster-charts/vl/internal` in a browser build (not public API, for `@aster-charts/react/vl`): the compiler without the Vega-Lite
 * check, which `loadVlCheck` fetches when a chart first needs it (see check-slot.ts). Until it is loaded, `compile` refuses every spec
 * with the error that says so.
 */
import { installVlCheck, vlCheckLoaded } from './check-slot.js'
import { shared } from './check-shared.js'

export { compile, compileAgain, VLCompileError } from './compile.js'
export type { VLSpec } from './compile.js'
export { vlCheckLoaded, withdrawVlCheck } from './check-slot.js'

let loading: Promise<void> | undefined

/**
 * Load the Vega-Lite check (one import for the page; a load that failed is tried again by the next call). Filled from the module's
 * export as well, not only by its import, for a slot emptied since (a test of the lean path).
 */
export function loadVlCheck(): Promise<void> {
  if (vlCheckLoaded()) return Promise.resolve()
  loading ??= import('./check-impl.js').then(
    (m) => {
      installVlCheck(m.makeCheck(shared))
      loading = undefined
    },
    (e: unknown) => {
      loading = undefined
      throw e
    },
  )
  return loading
}
