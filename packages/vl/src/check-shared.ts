/**
 * What the Vega-Lite check (validate.ts, schema.ts) uses of the compiler's own modules, handed to it when it is installed
 * (check-impl.ts `makeCheck`) instead of imported. In a browser build the check is a chunk of its own (check-slot.ts): a static
 * import of a module the compiler uses too would make the bundler split that module into a third chunk, shared by the two, that every
 * app with `@aster-charts/react/vl` fetches up front as a separate file. Passed in, those modules stay in the compiler's chunk and the
 * check's chunk imports nothing.
 */
import { VLCompileError, isObj, splitAccessPath } from './names.js'
import { markChannelCompatible, spansAChannel } from './channels.js'
import { isTimerSelect, validateTimerSelection } from './animation.js'
import { parseEventSelectorString } from './event-selector.js'
import { dateTimePartProblem } from './predicate.js'
import { CALENDAR_PARTS } from './calendar.js'
import { ignoredMarkProps } from './mark-props.js'
import { suggest } from './suggest.js'
import { fail, keysOf, mustBe, normalizeTimeUnit, unknown } from './validate-base.js'
import { ignore } from './consume.js'

// (a tuple, not an object: its order is the binding's in validate.ts, and the check's chunk and the compiler's then carry no property
// names for it; TypeScript holds every position to its type)
export const shared = [
  VLCompileError, isObj, splitAccessPath, markChannelCompatible, spansAChannel, isTimerSelect, validateTimerSelection,
  parseEventSelectorString, dateTimePartProblem, CALENDAR_PARTS, ignoredMarkProps, suggest, fail, keysOf, mustBe, normalizeTimeUnit,
  unknown, ignore,
] as const

export type Shared = typeof shared
