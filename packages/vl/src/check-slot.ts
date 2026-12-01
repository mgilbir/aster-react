/**
 * The Vega-Lite check, in a slot: what the compile runs on every spec before it compiles anything (validate.ts: the hand-kept list of
 * what Aster does not implement, then the JSON schema's verdict of schema.ts with its table), and the two things the compile reads
 * from it afterwards (a geographic unit's check, and which values the schema check found to be literals).
 *
 * Its code and its table are most of the compiler's size, and a browser build loads them on demand, as @aster-charts/core loads the
 * parts of its engine (core's engine-parts.ts, ADR 0011): `@aster-charts/vl` and the `default` resolution of `@aster-charts/vl/internal`
 * import part-check.ts, which fills the slot, so `compile` works synchronously there; the `browser` resolution of
 * `@aster-charts/vl/internal` (lean.ts, what `@aster-charts/react/vl` imports) leaves it empty, and the React shells load it
 * (`loadVlCheck`) before they compile, behind the same Suspense wait as the engine's parts.
 *
 * Reading the slot while it is empty throws, never compiles without the check: a missed load refuses the spec, it does not let it
 * through unchecked.
 *
 * Only types are imported here: this module is in every build, the check is not.
 */
import type { validateGeoUnit, validateSpec } from './validate.js'
import type { isLiteralValue } from './schema.js'

export interface VlCheck {
  /** The whole check of a spec, before it is compiled (validate.ts, which ends with the schema's verdict). */
  validateSpec: typeof validateSpec
  /** The check of a geographic unit, which the compile runs once it knows the unit is one (validate.ts). */
  validateGeoUnit: typeof validateGeoUnit
  /** Whether the schema check found a value at a position the schema types as any value (schema.ts). */
  isLiteralValue: typeof isLiteralValue
}

let slot: VlCheck | undefined

/** Put the check in its slot (what part-check.ts does when it is imported). */
export function installVlCheck(check: VlCheck): void {
  slot = check
}

/** Whether the check is in its slot. */
export function vlCheckLoaded(): boolean {
  return slot !== undefined
}

/** The check, which must be loaded: reading an empty slot throws (see the file header). */
export function vlCheck(): VlCheck {
  if (slot === undefined) {
    throw new Error(
      '[aster/vl] the Vega-Lite check is not loaded, so no Vega-Lite spec is compiled: import `@aster-charts/vl`, which carries it; '
      + 'in a browser build of `@aster-charts/react/vl`, `await preloadParts([\'vlcheck\'])` (from `@aster-charts/react`) or import '
      + '`@aster-charts/react/vl/all` first',
    )
  }
  return slot
}

/** @internal Test seam (`@aster-charts/vl/internal`, not public API): empty the slot, and get a function that refills it as it was. */
export function withdrawVlCheck(): () => void {
  const saved = slot
  slot = undefined
  return () => {
    slot = saved
  }
}
