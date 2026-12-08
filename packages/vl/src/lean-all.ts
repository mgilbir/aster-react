/**
 * `@aster-charts/vl/internal/all` (for `import '@aster-charts/react/vl/all'`): the Vega-Lite check in its slot from the start, by a
 * static import, so no chart waits for it. Put in by a call, not by the bare import alone: what this module does when it runs does
 * not depend on whether part-check.ts ran before (and was emptied since, as a test of the lean path does).
 */
import { installVlCheck } from './check-slot.js'
import { part } from './part-check.js'

installVlCheck(part)
