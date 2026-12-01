/**
 * What the compile and the Vega-Lite check (validate.ts) both need: the refusal helpers, and the reading of a `timeUnit`, which the
 * check refuses with and the compile reads with. The check itself loads on demand in a browser build (check-slot.ts); this module is
 * in every build of the compiler.
 */
import { VLCompileError, isObj } from './names.js'
import { CALENDAR_PARTS } from './calendar.js'
import { suggest } from './suggest.js'

type Obj = Record<string, unknown>

export function fail(path: string, msg: string): never {
  throw new VLCompileError(`${path || '<spec>'}: ${msg}`)
}

/** `path: must be <what>` (the message most checks share). */
export function mustBe(path: string, what: string): never {
  return fail(path, `must be ${what}`)
}

export function keysOf(o: Obj, allowed: ReadonlySet<string>, path: string, what: string): void {
  for (const k of Object.keys(o)) {
    if (!allowed.has(k)) fail(path, `unknown ${what} property "${k}"${suggest(k, allowed)}`)
  }
}

/** `<path>: unknown <what> <value>`, with the nearest of `candidates` as a suggestion. */
export function unknown(path: string, what: string, value: unknown, candidates: Iterable<string>): never {
  return fail(path, `unknown ${what} ${JSON.stringify(value)}${suggest(value, candidates)}`)
}

export const set = (s: string): ReadonlySet<string> => new Set(s.split(/\s+/).filter(Boolean))

const SINGLE_TIME_UNITS: readonly string[] = CALENDAR_PARTS
const MULTI_TIME_UNITS = set(
  'yearquarter yearquartermonth yearmonth yearmonthdate yearmonthdatehours yearmonthdatehoursminutes yearmonthdatehoursminutesseconds ' +
    'yearweek yearweekday yearweekdayhours yearweekdayhoursminutes yearweekdayhoursminutesseconds yeardayofyear quartermonth ' +
    'monthdate monthdatehours monthdatehoursminutes monthdatehoursminutesseconds weekday weekdayhours weekdayhoursminutes weekdayhoursminutesseconds ' +
    'dayhours dayhoursminutes dayhoursminutesseconds hoursminutes hoursminutesseconds minutesseconds secondsmilliseconds',
)

export interface NormalTimeUnit {
  /** unit string without the `utc` prefix, e.g. "yearmonth" */
  unit: string
  utc: boolean
  step?: number
  /** the field already holds the start of the unit (`binnedyearmonth`): no timeunit transform runs on it */
  binned?: boolean
}

/**
 * Validate and normalize a Vega-Lite timeUnit (string, utc-prefixed string, or
 * {unit, utc, step, binned} object). Throws for unknown units and `maxbins`; a `binned` prefix or flag is
 * accepted and reported as `binned` (the field already holds the start of the unit).
 */
export function normalizeTimeUnit(tu: unknown, path = 'timeUnit'): NormalTimeUnit {
  let unit: unknown = tu
  let utc = false
  let binned = false
  let step: number | undefined
  if (isObj(tu)) {
    keysOf(tu, set('unit utc step maxbins binned'), path, 'timeUnit')
    if (tu.maxbins !== undefined) fail(path, 'timeUnit.maxbins (adaptive time-unit binning) is not supported')
    if (tu.binned !== undefined && typeof tu.binned !== 'boolean') mustBe(`${path}.binned`, 'a boolean')
    binned = tu.binned === true
    unit = tu.unit
    utc = tu.utc === true
    if (tu.step !== undefined) {
      if (typeof tu.step !== 'number' || !(tu.step > 0)) fail(path, 'timeUnit.step must be a positive number')
      step = tu.step
    }
  }
  if (typeof unit !== 'string') fail(path, `timeUnit must be a unit string or {unit}, got ${JSON.stringify(tu)}`)
  let u: string = unit
  // (timeunit.ts normalizeTimeUnit: "binnedutcyearmonth" is the binned, UTC year-month)
  if (u.startsWith('binned')) {
    binned = true
    u = u.slice(6)
  }
  if (u.startsWith('utc')) {
    utc = true
    u = u.slice(3)
  }
  if (!SINGLE_TIME_UNITS.includes(u) && !MULTI_TIME_UNITS.has(u)) {
    unknown(path, 'timeUnit', tu, [...SINGLE_TIME_UNITS, ...MULTI_TIME_UNITS])
  }
  return { unit: u, utc, ...(step !== undefined ? { step } : {}), ...(binned ? { binned } : {}) }
}
