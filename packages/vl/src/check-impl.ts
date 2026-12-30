/**
 * The Vega-Lite check (validate.ts, schema.ts and its table) as one module that imports nothing of the compiler: what it uses of the
 * compiler's modules is handed to `makeCheck` (check-shared.ts), so in a browser build its chunk is the check alone. Put in its slot
 * (check-slot.ts) by whoever loads it: part-check.ts, lean-all.ts, compile-full.ts, or `loadVlCheck` (lean.ts).
 */
import type { VlCheck } from './check-slot.js'
import type { Shared } from './check-shared.js'
import { bindValidate, validateGeoUnit, validateSpec } from './validate.js'
import { bindSchema, isLiteralValue } from './schema.js'

/** The check, its modules bound to the compiler's (the same values each time: a second call changes nothing). */
export function makeCheck(shared: Shared): VlCheck {
  bindValidate(shared)
  bindSchema(shared)
  return { validateSpec, validateGeoUnit, isLiteralValue }
}
