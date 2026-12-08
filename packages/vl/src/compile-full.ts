/**
 * `@aster-charts/vl/internal/compile` (not public API, for `compile` of `@aster-charts/react/vl`): `compile` with the Vega-Lite check
 * reached by a static import, put in its slot the first time it is needed (check-slot.ts). Unlike the entries that fill the slot when
 * they are imported, this module has no effect of its own: a bundle carries the check only if it calls these functions, so an app that
 * imports `@aster-charts/react/vl` for its registration alone keeps the check on demand, and one that calls `compile` has it up front
 * and compiles synchronously in every build.
 */
import { compile as compileChecked } from './compile.js'
import { installVlCheck, vlCheckLoaded } from './check-slot.js'
import { shared } from './check-shared.js'
import { makeCheck } from './check-impl.js'

/** Put the check in its slot, unless it is there. */
export function ensureVlCheck(): void {
  if (!vlCheckLoaded()) installVlCheck(makeCheck(shared))
}

/** `compile` of `@aster-charts/vl`, whatever the build. */
export function compile(...args: Parameters<typeof compileChecked>): ReturnType<typeof compileChecked> {
  ensureVlCheck()
  return compileChecked(...args)
}
