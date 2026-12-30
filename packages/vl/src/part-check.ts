/** The Vega-Lite check, put in its slot when this module is imported (see check-slot.ts): what the synchronous entries import. */
import { installVlCheck, type VlCheck } from './check-slot.js'
import { shared } from './check-shared.js'
import { makeCheck } from './check-impl.js'

export const part: VlCheck = makeCheck(shared)
installVlCheck(part)
