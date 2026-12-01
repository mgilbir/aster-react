/** The Vega-Lite check (validate.ts, schema.ts and its table), put in its slot (see check-slot.ts). */
import { installVlCheck, type VlCheck } from './check-slot.js'
import { validateGeoUnit, validateSpec } from './validate.js'
import { isLiteralValue } from './schema.js'

export const part: VlCheck = { validateSpec, validateGeoUnit, isLiteralValue }
installVlCheck(part)
