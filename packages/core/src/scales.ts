/**
 * Building a scale from a spec. `buildScale` reads the spec into settings (signals, named ranges, domain sources), picks the
 * scale type, makes the scale, applies the spec's options to it by name, then fits the domain (zero, min, max, mid, pixel
 * padding, nice), the bins and the range (explicit, stepped, or a colour scheme).
 *
 * What callers observe, and so what is fixed here:
 * - a continuous scale over colours is the sequential scale for two domain values and the diverging scale for three
 *   (a middle value counts as the third), whichever name the spec gave it; `sequential` is the linear one;
 * - an option whose name is a method of the scale is called with its value, in spec order; one that is not is warned about
 *   (`Unsupported scale property: <name>`) and ignored, and a name every object or function inherits is ignored silently;
 * - the type is a registered name as written: `BAND` is an unrecognized type, not a band scale;
 * - linear, pow and sqrt scales include zero unless told not to or binned; a domain padded in pixels is widened so the
 *   extremes sit that far inside the range, in the scale's own space (log, power, symlog);
 * - a scheme names a list of colours or a ramp: ramps become a colour list for discretizing scales (quantized to the scale's
 *   class count), stay ramps for interpolating scales, and a scheme name that is unknown is an error;
 * - a scale made again with unchanged settings that had bins does not include the zero, as the operator it stands for
 *   would keep its bins (see `ScaleContext.pass`).
 */
import { range as sequence } from './arr.js'
import { interpolateRound, interpolateValue } from './interp.js'
import * as vs from './scale.js'
import { implicit as scaleImplicit } from './scale-discrete.js'
import { plain, plainList, plainRecord, resolveDomain, signalValue, type ScaleContext } from './scale-domain.js'
import type { CompiledScale } from './types.js'
import { vegaDefaultConfig } from './config-defaults.js'
import { stringValue } from './spec-structure.js'
import { error as raise, hasOwnProperty, isArray, isFunction, isObject, isString, peek, zoomLinear, zoomLog, zoomPow, zoomSymlog } from './util.js'
import { allot, allotArray } from './limits.js'

export type { ScaleContext } from './scale-domain.js'

export type Scale = vs.Scale

type SchemeFn = (t: number) => unknown

/**
 * How a scale type's domain is read from a field of a dataset, by the kinds the registry gives it (as `resolveDomain` reads it): the
 * distinct values for a discrete type, every value for a quantile type, the numeric extent for any other. The runtime's domain census
 * keys on this; undefined for a name that is no scale type.
 */
export function fieldDomainKind(type: string): 'categories' | 'values' | 'extent' | undefined {
  if (!vs.isValidScaleType(type)) return undefined
  return vs.isDiscrete(type) ? 'categories' : vs.isQuantile(type) ? 'values' : 'extent'
}

/** Colours in a discretizing scale's range when the spec does not count them. */
const DEFAULT_CLASSES = 5

// ---- which scale ------------------------------------------------------------------------------------------

/** Whether the settings ask for a continuous scale that maps onto colours. */
function mapsToColors(st: Settings): boolean {
  const range = st.range as unknown[] | undefined
  return !!vs.isContinuous(st.type) && st.type !== vs.Time && st.type !== vs.UTC && !!(st.scheme || (range && range.length && range.every(isString)))
}

/** The registry name for the settings: two domain values make a sequential scale, three a diverging one. */
function registryName(st: Settings): string {
  const type = st.type
  if (type === vs.Sequential) return `${vs.Sequential}-${vs.Linear}`
  let family = ''
  if (mapsToColors(st)) {
    // (the settings are read for a `rawDomain` key that nothing sets, as the scale operator it stands for does; `domainRaw` is the live one)
    const given = st.rawDomain as unknown[] | undefined
    const stops = st.domain as unknown[] | undefined
    const count = given ? given.length : stops ? stops.length + +(st.domainMid != null) : 0
    family = count === 2 ? `${vs.Sequential}-` : count === 3 ? `${vs.Diverging}-` : ''
  }
  return ((family + type) || vs.Linear).toLowerCase()
}

/** Options the builder uses itself; every other option is applied to the scale as a method call. */
const HANDLED = new Set([
  'set', 'modified', 'clear', 'type', 'scheme', 'schemeExtent', 'schemeCount',
  'domain', 'domainMin', 'domainMid', 'domainMax',
  'domainRaw', 'domainImplicit', 'nice', 'zero', 'bins',
  'range', 'rangeStep', 'round', 'reverse', 'interpolate', 'interpolateGamma',
])

/** Padding is an option of band and point scales, but a pixel inset of the others. */
const padsDomain = (type: string): boolean => !!vs.isContinuous(type) && type !== vs.Sequential

// ---- building ---------------------------------------------------------------------------------------------

export function buildScale(spec: CompiledScale, ctx: ScaleContext): Scale {
  return scaleOfSettings(scaleSettings(spec, ctx), ctx)
}

/**
 * Everything a scale is made from, read from its spec and `ctx`: the settings (`readSettings`) and the host's domain override.
 * `scaleOfSettings` makes the scale from them and from nothing else of `ctx` but `ctx.pass` (which only a spec with `bins` reads):
 * two settings that are `sameSettings` make scales that are the same in every respect, except those of a spec with `bins` made in
 * a pass of a view that makes another.
 */
export function scaleSettings(spec: CompiledScale, ctx: ScaleContext): Settings {
  const st = readSettings(spec, ctx)
  // a host override of the domain (pan/zoom, brushing)
  const hostRaw = ctx.domainRaw ?? spec.domainRaw
  if (hostRaw != null) {
    const resolved = isObject(hostRaw) && !isArray(hostRaw) ? plain(hostRaw, ctx) : hostRaw
    if (resolved != null) st.domainRaw = resolved
  }
  return st
}

/** The scale `st` describes (see `scaleSettings`). */
export function scaleOfSettings(st: Settings, ctx: ScaleContext): Scale {
  const name = registryName(st)
  const make = vs.scale(name)
  if (!make) raise(`Unrecognized scale type: ${JSON.stringify(name)}`)
  const scale = make!()

  for (const key of Object.keys(st)) {
    if (HANDLED.has(key)) continue
    if (key === 'padding' && padsDomain(scale.type)) continue
    applyOption(scale, key, st[key], ctx)
  }

  // an operator whose settings did not change does not run again: the scale of the pass before is the scale
  const signature = ctx.pass !== undefined ? settingsKey(st) : ''
  if (ctx.pass?.prev?.bins === true && ctx.pass.prev.key !== signature) scale.bins = []
  fitRange(scale, st, fitBins(scale, st, fitDomain(scale, st, ctx)))
  ctx.pass?.record(signature, !!scale.bins)
  return scale
}

/**
 * Apply one spec option to `scale`: an option is a method of the scale itself (its own member), called with the value. A name the
 * scale has no method of its own for is not applied and is warned about, as vega does, except a name every object has (`toString`,
 * `constructor`, ...: vega's parser never passes those on) or a member every function inherits (`apply`, `bind`, ...): neither is
 * an option, and neither is ever called, so no spec text can reach the `Function` constructor.
 */
function applyOption(scale: Scale, key: string, value: unknown, ctx: ScaleContext): void {
  if (key in Object.prototype) return
  const own = Object.hasOwn(scale, key)
  // (reading an inherited `caller` or `arguments` is the TypeError vega's own read of it raises)
  const member: unknown = scale[key]
  if (own && typeof member === 'function') (member as (v: unknown) => unknown).call(scale, value)
  else if (own || member === undefined) ctx.warn?.(`Unsupported scale property: ${key}`)
}

let unsigned = 0
function settingsKey(st: Settings): string {
  try {
    return JSON.stringify(st, (_k, v) => (typeof v === 'function' ? 'fn:' + v.name : v))
  } catch {
    return `#${++unsigned}` // not comparable: the scale is made again
  }
}

/**
 * Whether two settings are the same, so the scales made from them are (see `scaleSettings`): the same keys in the same order (the
 * options are applied in that order), and values that are the same value (`Object.is`: `0` and `-0` differ, and so do two Dates
 * of one instant) or plain arrays and objects of such values, a few levels deep. Anything else is not known to be the same.
 */
export function sameSettings(a: Settings, b: Settings): boolean {
  return sameSetting(a, b, 0)
}

const SAME_SETTING_DEPTH = 6

function sameSetting(a: unknown, b: unknown, depth: number): boolean {
  if (Object.is(a, b)) return true
  if (depth > SAME_SETTING_DEPTH || a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  const proto = Object.getPrototypeOf(a)
  if (proto !== Object.getPrototypeOf(b)) return false
  if (proto === Array.prototype) {
    const x = a as unknown[]
    const y = b as unknown[]
    if (x.length !== y.length) return false
    // (a scale reads a list by index or by iterating it: a hole is read as `undefined`, and other keys are not read)
    for (let i = 0; i < x.length; i++) if (!sameSetting(x[i], y[i], depth + 1)) return false
    return true
  }
  if (proto !== Object.prototype && proto !== null) return false
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  for (let i = 0; i < ka.length; i++) {
    const k = ka[i]!
    if (k !== kb[i] || !sameSetting((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], depth + 1)) return false
  }
  return Object.getOwnPropertySymbols(a).length === 0 && Object.getOwnPropertySymbols(b).length === 0
}

// ---- the domain -------------------------------------------------------------------------------------------

/** Linear-family scales start their domain at zero unless the spec says otherwise (or there are bins). */
function includesZero(scale: Scale): boolean {
  const type = scale.type
  return !scale.bins && (type === vs.Linear || type === vs.Pow || type === vs.Sqrt)
}

/** A log scale's domain must not reach zero or change sign: vega warns, and uses it as it is. */
function checkedDomain<T extends unknown[]>(type: string, domain: T, ctx: ScaleContext): T {
  if (vs.isLogarithmic(type)) {
    let signs = 0
    for (const v of domain) signs += (v as number) < 0 ? -1 : (v as number) > 0 ? 1 : 0
    if (Math.abs(signs) !== domain.length) ctx.warn?.(`Log scale domain includes zero: ${stringValue(domain)}`)
  }
  return domain
}

/** Sets the domain on the scale; returns how many values it has. */
function fitDomain(scale: Scale, st: Settings, ctx: ScaleContext): number {
  if (st.domainRaw) {
    scale.domain(checkedDomain(scale.type, st.domainRaw as unknown[], ctx))
    // a raw domain with no length (a number, `true`, an object) is set and then overridden by the domain the spec gives, as in vega
    const size = (st.domainRaw as { length?: unknown }).length as number
    if (size > -1) return size
  }

  let domain = st.domain as unknown[] | undefined
  const type = scale.type as string
  const zero = st.zero || (st.zero === undefined && includesZero(scale))
  if (!domain) return 0

  if (zero || st.domainMin != null || st.domainMax != null || st.domainMid != null) {
    // (`slice` is called on whatever the domain is: a string slices fine, and a number or object is the TypeError the dataflow logs)
    domain = domain.slice()
    const last = domain.length - 1 || 1
    if (zero) {
      if ((domain[0] as number) > 0) domain[0] = 0
      if ((domain[last] as number) < 0) domain[last] = 0
    }
    if (st.domainMin != null) domain[0] = st.domainMin
    if (st.domainMax != null) domain[last] = st.domainMax
    if (st.domainMid != null) {
      const mid = st.domainMid as number
      const at = mid > (domain[last] as number) ? last + 1 : mid < (domain[0] as number) ? 0 : last
      if (at !== last) ctx.warn?.('Scale domainMid exceeds domain min or max.', mid)
      domain.splice(at, 0, mid)
    }
  }

  if (padsDomain(type) && st.padding && domain[0] !== peek(domain)) {
    domain = insetDomain(type, domain, st.range as number[], st.padding as number, st.exponent as number | undefined, st.constant as number | undefined)
  }

  scale.domain(checkedDomain(type, domain, ctx))
  // a discrete domain that was given outright must not grow by looking values up
  if (type === vs.Ordinal) scale.unknown(st.domainImplicit ? scaleImplicit : undefined)
  if (st.nice && scale.nice) scale.nice((st.nice !== true && vs.tickCount(scale, st.nice)) || null)
  return domain.length
}

/**
 * A domain whose ends sit `pad` pixels inside the range once drawn: zoomed out about its middle, in the scale's own space (an empty
 * domain is an error, and a missing end reads as zero, as vega's zoom has it).
 */
function insetDomain(type: string, domain: unknown[], range: number[], pad: number, exponent?: number, constant?: number): unknown[] {
  const span = Math.abs((peek(range) as number) - range[0]!)
  const factor = span / (span - 2 * pad)
  const ends = domain as number[]
  const [lo, hi] =
    type === vs.Log ? zoomLog(ends, null, factor)
    : type === vs.Sqrt ? zoomPow(ends, null, factor, 0.5)
    : type === vs.Pow ? zoomPow(ends, null, factor, exponent || 1)
    : type === vs.Symlog ? zoomSymlog(ends, null, factor, constant || 1)
    : zoomLinear(ends, null, factor)
  const out = domain.slice()
  out[0] = lo
  out[out.length - 1] = hi
  return out
}

// ---- the bins ---------------------------------------------------------------------------------------------

/** Sets `scale.bins` (generated from {step, start, stop} when given so); returns the domain size, or the bins' for bin-ordinal. */
function fitBins(scale: Scale, st: Settings, size: number): number {
  let bins = st.bins as unknown
  if (bins && !isArray(bins)) {
    const domain = scale.domain() as number[]
    const lo = domain[0]!
    const hi = peek(domain) as number
    const spec = bins as { step?: number; start?: number | null; stop?: number | null }
    const step = spec.step as number
    let start = spec.start == null ? lo : spec.start
    let stop = spec.stop == null ? hi : spec.stop
    if (!step) raise('Scale bins parameter missing step property.')
    if (start < lo) start = step * Math.ceil(lo / step)
    if (stop > hi) stop = step * Math.floor(hi / step)
    bins = sequence(start, stop + step / 2, step)
  }

  if (bins) scale.bins = bins
  else if (scale.bins) delete scale.bins

  if (scale.type === vs.BinOrdinal) {
    if (!bins) {
      // the domain says where the bins are
      scale.bins = scale.domain()
    } else if (!st.domain && !st.domainRaw) {
      // the bins say what the domain is
      scale.domain(bins)
      size = (bins as unknown[]).length
    }
  }
  return size
}

// ---- the range --------------------------------------------------------------------------------------------

const reversedIf = <T>(list: T[], reverse: unknown): T[] => (reverse ? list.slice().reverse() : list)

/** Sets the range, interpolator or colours; `size` is the domain's size, which stepped and scheme ranges depend on. */
function fitRange(scale: Scale, st: Settings, size: number): void {
  const type = scale.type as string
  let range = st.range as unknown

  if (st.rangeStep != null) {
    range = steppedRange(type, st, size)
  } else if (st.scheme) {
    range = schemeRange(type, st, size)
    if (isFunction(range)) {
      if (scale.interpolator) {
        scale.interpolator(range)
        return
      }
      raise(`Scale type ${type} does not support interpolating color schemes.`)
    }
  }

  // an interpolating scale takes its range as the colours of its interpolator
  if (range && vs.isInterpolating(type)) {
    scale.interpolator(vs.interpolateColors(reversedIf(range as string[], st.reverse), st.interpolate as string | undefined, st.interpolateGamma as number | undefined))
    return
  }

  if (range && st.interpolate && scale.interpolate) {
    scale.interpolate(vs.interpolate(st.interpolate as string, st.interpolateGamma as number | undefined))
  } else if (isFunction(scale.round)) {
    ;(scale.round as (v: unknown) => unknown)(st.round || false)
  } else if (isFunction(scale.rangeRound)) {
    scale.interpolate(st.round ? interpolateRound : interpolateValue)
  }

  if (range) scale.range(reversedIf(range as unknown[], st.reverse))
}

/** [0, step * space]: the extent that gives each band or point `rangeStep` of room. */
function steppedRange(type: string, st: Settings, size: number): number[] {
  if (type !== vs.Band && type !== vs.Point) raise('Only band and point scales support rangeStep.')
  const outer = ((st.paddingOuter != null ? st.paddingOuter : st.padding) as number) || 0
  const inner = type === vs.Point ? 1 : (((st.paddingInner != null ? st.paddingInner : st.padding) as number) || 0)
  return [0, (st.rangeStep as number) * vs.bandSpace(size, inner, outer)]
}

/** The range a scheme gives: its colour list (cut to `size`), or its ramp (quantized for a discretizing scale). */
function schemeRange(type: string, st: Settings, size: number): unknown {
  const extent = st.schemeExtent as number[] | undefined
  let scheme: unknown
  if (isArray(st.scheme)) {
    scheme = vs.interpolateColors(st.scheme as string[], st.interpolate as string | undefined, st.interpolateGamma as number | undefined)
  } else {
    // (the scheme name is lower-cased; anything else is the TypeError that call raises)
    if (!isString(st.scheme)) throw new TypeError('_.scheme.toLowerCase is not a function')
    scheme = vs.scheme(st.scheme.toLowerCase())
    if (!scheme) raise(`Unrecognized scheme name: ${st.scheme}`)
  }

  // how many colours a discrete range needs (an ordinal scale's: the scheme's `count`, else the domain's, else the default: vega-encode
  // 5.2.2)
  const classes =
    type === vs.Threshold ? size + 1
    : type === vs.BinOrdinal ? size - 1
    : type === vs.Ordinal ? (+(st.schemeCount as number) ? schemeClasses(st.schemeCount) : size || DEFAULT_CLASSES)
    : type === vs.Quantile || type === vs.Quantize ? schemeClasses(st.schemeCount)
    : size

  if (vs.isInterpolating(type)) return trimmed(scheme, extent, st.reverse)
  if (isFunction(scheme)) return vs.quantizeInterpolator(trimmed(scheme, extent) as SchemeFn, classes)
  return type === vs.Ordinal ? scheme : (scheme as unknown[]).slice(0, classes)
}

/** The `count` of a quantile / quantize colour scheme: it comes from the spec and sizes the sampled array. */
function schemeClasses(count: unknown): number {
  return allot('items', +(count as number) || DEFAULT_CLASSES, 'colour scheme count')
}

/** A ramp restricted to the sub-range of [0, 1] the spec gives (and reversed when asked); a colour list is untouched. */
function trimmed(scheme: unknown, extent: number[] | undefined, reverse?: unknown): unknown {
  return isFunction(scheme) && (extent || reverse) ? vs.interpolateRange(scheme as SchemeFn, reversedIf(extent || [0, 1], reverse)) : scheme
}

// ---- ticks for the axis runtime ---------------------------------------------------------------------------

/** The tick values the axis runtime draws for a scale: for `count` ticks, else the scale's default (none for a range of under two). */
export function scaleTicks(s: Scale, count?: number): unknown[] {
  // the count comes from the spec: a tick count past the ceiling is refused before ticks are made (it sizes the array; one the
  // Array constructor refuses itself, 2^32 and up, is left to it, as vega's is)
  if (typeof count === 'number') allotArray('items', count, 'tickCount')
  if (count != null) return vs.tickValues(s, count)
  return (s.range() as unknown[]).length >= 2 ? vs.tickValues(s, undefined) : []
}

// ---- reading a spec ------------------------------------------------------------------------------------------

/*
 * Reading a scale spec into the settings a scale is built from: the domain and range resolved to values (signals read,
 * named ranges looked up, `{scheme}` and `{step}` ranges turned into settings of their own), the interpolation and `nice`
 * and `bins` options resolved, and every other key of the spec kept as an option to apply to the scale by name.
 *
 * What callers observe, and so what is fixed here:
 * - a range name is looked up in the user's `config.range` first, then in the built-in table, then among `width` and
 *   `height`; a user entry replaces the built-in one outright, and a name that leads back to itself is an error;
 * - `height` runs from the bottom up (`[height, 0]`) except for discrete scales, which read `[0, height]`;
 * - a range that is not a list, for a discrete scale, is a domain description (the range of a band can be a field);
 * - a `{signal}` anywhere an interpolation is named, in the `interval`/`step` of an object `nice` and inside a nested list of a range
 *   is resolved like any other literal (vega's own parser crashes on the first two, and leaves the third unresolved: the deviations
 *   table of docs/ARCHITECTURE.md);
 * - a `{signal}` reference that parses to a literal (`true`, `null`) or a constant (`PI`) is that value; a bare name is a signal.
 */

/** The settings of a scale: the resolved parts the builder reads by name, and any other key of the spec as an option. */
export interface Settings {
  type: string
  domain?: unknown
  range?: unknown
  scheme?: unknown
  schemeExtent?: unknown
  schemeCount?: unknown
  rangeStep?: unknown
  interpolate?: unknown
  interpolateGamma?: unknown
  nice?: unknown
  bins?: unknown
  domainRaw?: unknown
  [option: string]: unknown
}

/** The named ranges a spec can use without defining them; a `config.range` entry of the same name replaces one. */
const BUILT_IN_RANGES: Record<string, unknown> = Object.assign(Object.create(null), vegaDefaultConfig().range)

/** How deep a chain of named ranges may go before it is taken to be a loop. */
const MAX_RANGE_CHAIN = 32

/**
 * A spec's range as a value. A `{scheme}` or `{step}` range has none of its own: it is recorded in `into` for the builder
 * and the result is undefined.
 */
function resolveRange(spec: CompiledScale, ctx: ScaleContext, into: Settings, userRanges: Record<string, unknown> | undefined, depth = 0): unknown {
  let range: unknown = spec.range
  const r = range as { signal?: unknown; scheme?: unknown; extent?: unknown; count?: unknown; step?: unknown }
  if (r && r.signal) return signalValue(String(r.signal), ctx)
  if (isString(range)) {
    const userDefined = userRanges != null && hasOwnProperty(userRanges, range)
    if (userDefined || hasOwnProperty(BUILT_IN_RANGES, range)) {
      if (depth > MAX_RANGE_CHAIN) raise('Scale range lookup cycles through config.range: ' + range)
      const entry = userDefined ? userRanges![range] : BUILT_IN_RANGES[range]
      return resolveRange({ ...spec, range: entry as CompiledScale['range'] }, ctx, into, userRanges, depth + 1)
    }
    if (range === 'width') range = [0, ctx.width]
    else if (range === 'height') range = vs.isDiscrete(spec.type) ? [0, ctx.height] : [ctx.height, 0]
    else raise('Unrecognized scale range value: ' + JSON.stringify(range))
  } else if (r.scheme) {
    into.scheme = isArray(r.scheme) ? plainList(r.scheme, ctx) : plain(r.scheme, ctx)
    if (r.extent) into.schemeExtent = plainList(r.extent, ctx)
    if (r.count) into.schemeCount = plain(r.count, ctx)
    return undefined
  } else if (r.step) {
    into.rangeStep = plain(r.step, ctx)
    return undefined
  } else if (vs.isDiscrete(spec.type) && !isArray(range)) {
    return resolveDomain(range, spec, ctx)
  } else if (!isArray(range)) {
    raise('Unsupported range type: ' + JSON.stringify(range))
  }
  return (range as unknown[]).map((v) => (isArray(v) ? plainList : plain)(v, ctx))
}

/** What a spec says, resolved against the signals and data of `ctx`. */
export function readSettings(spec: CompiledScale, ctx: ScaleContext): Settings {
  const type = spec.type || 'linear'
  // the type is a registered name exactly as written, checked before anything else is read (the registry name the builder looks
  // up is lower-cased, but `BAND` is no type)
  if (!vs.isValidScaleType(type)) raise(`Unrecognized scale type: ${JSON.stringify(type)}`)
  // the spec itself, read as `type`-defaulted: copying it per build costs more than building a literal scale
  const s = (spec.type ? spec : { ...spec, type }) as CompiledScale & Record<string, unknown>
  // a plain object: keys come from the spec and are copied below with `__proto__` refused, and nothing reads a name the
  // prototype also has
  const settings: Settings = { type }
  settings.domain = resolveDomain(s.domain, s, ctx)
  if (s.range != null) settings.range = resolveRange(s, ctx, settings, ctx.configRange)

  if (s.interpolate != null) {
    const named = s.interpolate as { type?: unknown; gamma?: unknown }
    settings.interpolate = plain((isObject(named) && named.type) || named, ctx)
    if (isObject(named) && named.gamma != null) settings.interpolateGamma = plain(named.gamma, ctx)
  }

  if (s.nice != null) {
    const nice = s.nice as { signal?: unknown; interval?: unknown; step?: unknown }
    settings.nice =
      isObject(nice) && nice.signal ? signalValue(String(nice.signal), ctx) : isObject(nice) ? { interval: plain(nice.interval, ctx), step: plain(nice.step, ctx) } : plain(nice, ctx)
  }

  if (s.bins != null) {
    const bins = s.bins as { signal?: unknown }
    settings.bins = (isObject(bins) && bins.signal) || isArray(bins) ? plainList(bins, ctx) : plainRecord(bins as Record<string, unknown>, ctx)
  }

  // every other key is an option, in the order the spec gave it -- except that vega's operator holds a literal from the start and a
  // `{signal}` only once it has run, so its parameters list every literal first and every signal after them, and the options are
  // applied in that order (`padding: {signal}` written first is applied after a literal `paddingInner`, and wins)
  const signals: string[] = []
  for (const key of Object.keys(s)) {
    if (hasOwnProperty(settings, key) || key === 'name' || key === '__proto__') continue
    if (s[key] === undefined) continue
    if (isObject(s[key]) && (s[key] as { signal?: unknown }).signal) signals.push(key)
    else settings[key] = plain(s[key], ctx)
  }
  for (const key of signals) settings[key] = plain(s[key], ctx)
  return settings
}
