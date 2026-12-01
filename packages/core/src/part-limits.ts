/** What runs only under `limits`, put in its slot (see engine-parts.ts and limits.ts, which opens no scope without it). */
import { installPart, type EngineParts } from './engine-parts.js'
import { checkChartRegex, checkSceneLimits, checkSpecLimits, checkSvgLength, createLimitClock, openMeter, validateLimits } from './limits-meter.js'

export const part: EngineParts['limits'] = { validateLimits, createLimitClock, openMeter, checkChartRegex, checkSpecLimits, checkSceneLimits, checkSvgLength }
installPart('limits', part)
