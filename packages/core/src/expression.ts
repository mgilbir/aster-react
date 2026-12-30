/**
 * Expression engine.
 *
 * The expression DSL is parsed by our parser for the Vega expression language
 * (`./expr-parser.ts`) and evaluated by closures compiled from its tree
 * (`./expr-interpreter.ts`) — no `new Function`.
 * This module supplies the *function context* — the semantics of
 * `vega-functions` that our runtime needs — bound to our scales/data, plus
 * owned, oracle-vector-tested ports: the type/array/string/math utilities
 * (`./util.js`), the colour spaces (`./color.js`, the engine's colour part), the calendar (`./time.js`, the engine's time part: engine-parts.ts)
 * and the format layer (`./locale.js`).
 */
import { currentLocale, type Locale } from './locale.js'
import { activeMeter, allot, HARD_CAPS, metering, meterTick } from './limits.js'
import { bandSpace, scaleGradient, type Scale } from './scale.js'
import { EASE_NAMES, part } from './engine-parts.js'
import { parseExpressionCached } from './expr-parser.js'
import { PRIMITIVE_TUPLE, tupleDatum } from './util.js'
import { ADDON_FUNCTIONS } from './addon-functions.js'
import { arrayMethods, regexpOf, replacePattern, sequenceMethods, splitSeparator, testOf } from './expr-interpreter.js'
import { compileExpression, DefaultFunctions, ExpressionConstants, EventFunctions, FIRST_ARGUMENT_ONLY, builtinTableOf, markBuiltinTable, markInspectors, SIGNAL_CONTEXT } from './expr-interpreter.js'

/**
 * `sequence(...)`: the arithmetic sequence [start, stop) by step, as vega's (d3-array's `range`) reads its arguments: by how many
 * were given (one is the stop from 0; two step by 1, whatever their order; a third, even `undefined`, is the step), each coerced to
 * a number, and a count that is not positive (or not a number) is an empty sequence.
 */
function numericSequence(args: readonly unknown[]): number[] {
  const n = args.length
  let start = +(args[0] as number)
  let stop = +(args[1] as number)
  let step = 1
  if (n < 2) { stop = start; start = 0 } else if (n > 2) step = +(args[2] as number)
  // (d3-array's `range` sizes its array by the count `| 0`, as vega does: a count of 2^32 + 5 is 5 elements, one from 2^31 to
  // 2^32 is negative, `Invalid array length`)
  const len = Math.max(0, Math.ceil((stop - start) / step)) | 0
  if (len < 0) throw new RangeError('Invalid array length')
  // Deviation from d3/vega (safety): the length actually allocated is bounded BEFORE the allocation, by the built-in ceiling and
  // under limits by the row caps (sequence(0, 5e7) would otherwise build a 400 MB array in one uninterruptible call), and the
  // clock is sampled while filling.
  allot('rows', len, 'sequence')
  const out = new Array(len)
  for (let i = 0; i < len; i++) {
    out[i] = start + i * step
    if ((i & 0xffff) === 0xffff) meterTick('sequence', 1024)
  }
  return out
}
import type { AstNode } from './expr-parser.js'
import {
  ascending, extent, lerp as lerpOf, isArray, isBoolean, isDate, isNumber, isObject,
  isRegExp, isString, toBoolean, toDate, toNumber, toString, pluck, memoField, DisallowedObjectProperties,
  sortSlice, inrange, clampRange, isTuple, panLinear, panLog, panPow, panSymlog, zoomLinear, zoomLog, zoomPow, zoomSymlog,
} from './util.js'

export interface ExpressionRuntime {
  /** Scale lookup by name. Returns the scale callable, or undefined. */
  scale: (name: string) => ((value: unknown) => unknown) | undefined
  /** Dataset lookup by name. Returns the rows, or undefined. */
  data: (name: string) => unknown[] | undefined
  /** Compile an expression string against this runtime. */
  expr: (expr: string) => CompiledExpr
  /** A projection by name (vega keeps projections among the scales: `geoArea('projection', ...)`), when the host has any. */
  projection?: (name: string) => unknown
  /** The tree a dataset is the backing data of (`treePath`, `treeAncestors`): its root and the dataset's rows. */
  tree?: (name: string) => unknown
  /**
   * The `modify(name, insert, remove, toggle, modify, values)` expression function: queue an edit of the
   * named dataset. Only a host that owns datasets while it runs event handlers (the signal event loop)
   * supplies it; without one `modify` changes nothing and returns 0.
   */
  modify?: (name: string, insert: unknown, remove: unknown, toggle: unknown, modify: unknown, values: unknown) => number
  /**
   * The `encode(item, set, retval)` expression function (vega-functions): re-encode the scenegraph item with the named encode set
   * of its mark, and answer `retval`, else the item. Only the signal event loop supplies it (encode-handlers.ts).
   */
  encode?: (item: unknown, set: string) => void
  /**
   * The rows dataset `name` publishes for the input rows `raw`: its transform pipeline run over them. The
   * event loop shows a dataset it modified through this, before the next evaluation computes it for real. `runtime`: the
   * runtime the pipeline's expressions run in, when it is not the evaluation's own (the loop runs a dataset's filters against the
   * selection store as it has just edited it).
   */
  transformed?: (name: string, raw: readonly unknown[], runtime?: ExpressionRuntime) => unknown[]
  /**
   * `inScope(item)`: whether the item lies within the group whose scope the expression runs in (vega-functions
   * inscope.js reads `this.context.group`). Absent, the expression runs in the root scope, whose group is the root of
   * every scene item: any item is in scope.
   */
  inScope?: (item: unknown) => boolean
  /**
   * The view's container size (`containerSize()`), when the host has one. Absent
   * (like headless vega, which has no container) it is `[undefined, undefined]`.
   */
  containerSize?: () => [number | undefined, number | undefined]
  /**
   * The view's source of random numbers: the counterpart of vega's `setRandom(random)`, but per view instead of
   * global. `random()`, `sampleNormal` / `sampleLogNormal` / `sampleUniform`, the `sample` transform and the
   * bootstrap `ci0` / `ci1` aggregate ops all draw from it, one number per draw in vega's order. Absent, the
   * expression functions draw from `Math.random` (as vega's default does) and the `sample` / `ci` ops from the
   * engine's seeded stream.
   */
  random?: () => number
  /**
   * vega-functions `setdata(name, tuples)`: replace the rows of the named dataset's input (a dataset with no source) by `tuples`; the
   * datasets that read it run again. Only a host that owns the datasets supplies it; without one `setdata` changes nothing.
   * Returns 1, as vega does.
   */
  setdata?: (name: string, tuples: unknown) => number
  /**
   * `intersect(box, {marktype, markname}, group)`: the items of the scene the view has drawn inside a box. Only a host that has a
   * scene while it runs event handlers (the signal event loop) supplies it; without one `intersect` finds nothing -- vega's root is
   * empty until its marks are built.
   */
  intersect?: (box: unknown, opt?: unknown, group?: unknown) => unknown[]
  /**
   * The locale `format`, `timeFormat`, `timeParse` ... read (vega's view locale): the chart's own when its config has a `locale`.
   * Absent, the default locale.
   */
  locale?: () => Locale
  /**
   * Whether vega would have indexed the data set by `unit` (see `CompiledChart.unitIndexed`): only then does an `intersect`
   * selection test combine per unit; absent, every data set is (the Vega-Lite case: its specs always name the op literally).
   */
  unitIndexed?: (name: string) => boolean
}

/**
 * The value of an expression as a signal's: the signals alone are in scope, as in vega's parameter and operator expressions (a
 * signal's `init` / `update`, a `{signal}` of a scale, an axis, a transform parameter, a view size). `datum`, `event` and `item`
 * are not defined there: reading one throws `ReferenceError: datum is not defined` when it is evaluated, as vega's generated code
 * does. (A row's expression, an encode and an event handler call the expression with their row, item or event.)
 */
export function evalSignal(fn: CompiledExpr, params: Record<string, unknown> | undefined): unknown {
  return fn(SIGNAL_CONTEXT, params)
}

/** An expression bound to a runtime. `item` is the scenegraph item an encode is evaluated for (vega binds it there). */
export type CompiledExpr = (datum: unknown, params?: Record<string, unknown>, event?: unknown, item?: unknown) => unknown

/**
 * The locale an expression formats and parses through (vega-functions reads `this.context.dataflow.locale()`): the chart's
 * (`config.locale`, see `chartLocale`) when its runtime says so, else the default one -- read per call (not snapshotted at import),
 * so a later `defaultLocale(...)` is honoured.
 */
const localeOf = (runtime: ExpressionRuntime): Locale => runtime.locale?.() ?? currentLocale()

function isValid(value: unknown): boolean {
  return value != null && value === value
}

// `monthFormat` / `dayFormat` (and the abbreviated forms): a non-integer month or day is the empty string; otherwise one Date, kept
// for every call in the process as vega keeps it, is moved to year 2000, the month, then the day, and formatted through the default
// locale. That the Date is kept is observable: a day past the end of a month (`dayFormat(30)` is January 32nd) carries the next
// month name over to the following month, and a midnight the time zone skips moves the date back an hour into the day before.
const nameDate = new Date(2000, 0, 1)
function nameFormat(L: Locale, month: unknown, day: unknown, spec: string): string {
  if (!Number.isInteger(month) || !Number.isInteger(day)) return ''
  nameDate.setFullYear(2000)
  nameDate.setMonth(month as number)
  nameDate.setDate(day as number)
  return L.timeFormat(spec)(nameDate)
}

// --- numeric/time formatting (vega semantics: null -> "null") ---------------

// vega-functions wraps the locale's formatter but only maps *null* to "null"; undefined reaches the formatter and formats as NaN. The
// specifier is passed as given.
const formatting = (method: 'format' | 'timeFormat' | 'utcFormat' | 'timeParse' | 'utcParse', runtime: ExpressionRuntime) =>
  (value: unknown, spec?: unknown): unknown => (value === null ? 'null' : (localeOf(runtime)[method] as (s: unknown) => (v: unknown) => unknown)(spec)(value))

// --- date-time accessors -----------------------------------------------------

// vega-expression compiles `year(x)` to `new Date(x).getFullYear()` and vega-util / vega-time define the
// rest the same way: every accessor builds a Date from the RAW argument (null is the epoch, undefined is an
// invalid date), nothing is coerced through toDate and nothing short-circuits to undefined.
const D = (value: unknown): Date => new Date(value as number)

const quarterFn = (v: unknown): number => 1 + ~~(D(v).getMonth() / 3)
const weekFn = (v: unknown): number => part('time').week(v)
const isoweekFn = (v: unknown): number => part('time').isoweek(v)
const dayofyearFn = (v: unknown): number => part('time').dayofyear(v)

const utcQuarterFn = (v: unknown): number => 1 + ~~(D(v).getUTCMonth() / 3)
const utcWeekFn = (v: unknown): number => part('time').utcweek(v)
const utcIsoweekFn = (v: unknown): number => part('time').utcisoweek(v)
const utcDayofyearFn = (v: unknown): number => part('time').utcdayofyear(v)

// `datetime` is `new Date(...)` with the arguments as given; `utc` is `Date.UTC(...)`.
const datetime = (...args: unknown[]): Date => new (Date as unknown as new (...a: unknown[]) => Date)(...args)
const timeOffsetFn = (unit: unknown, date: unknown, step?: unknown): Date | undefined =>
  part('time').timeOffset(unit as string, date, step as number)
const utcOffsetFn = (unit: unknown, date: unknown, step?: unknown): Date | undefined =>
  part('time').utcOffset(unit as string, date, step as number)

// --- string/array utilities (vega semantics) --------------------------------
//
// What vega does with each argument is the contract, odd inputs included: a value is made text with `+ ''` (null is "null"), a
// sequence function reads only an array, a typed array or a string (anything else fails as reading a member of null), and every
// argument after the ones a function names reaches the method it calls.

/**
 * The arguments of a colour function, as vega 6.4.4 holds them: one argument is a colour text, a colour object (one of the engine's,
 * whose own properties are all numbers) or null / undefined; several are channels, each a number, a text or null / undefined.
 */
function checkColorArgs(args: unknown[]): void {
  if (args.length === 1) {
    const v = args[0]
    if (v != null && typeof v !== 'string' && !part('color').isColorObject(v)) throw new Error('Color argument must be a string or color object.')
  } else {
    for (const v of args) if (v != null && typeof v !== 'number' && typeof v !== 'string') throw new Error('Color channel argument must be a number or string.')
  }
}
function truncate(value: unknown, count: unknown, align?: unknown, ellipsis?: unknown): string {
  return built(truncateText(value, count, align, ellipsis), 'truncate')
}
function truncateText(value: unknown, count: unknown, align?: unknown, ellipsis?: unknown): string {
  const mark = (ellipsis != null ? ellipsis : '\u2026') as string
  const str = (value as string) + ''
  const n = str.length
  const keep = Math.max(0, (count as number) - mark.length)
  if (n <= (count as number)) return str
  if (align === 'left') return mark + str.slice(n - keep)
  if (align === 'center') return str.slice(0, Math.ceil(keep / 2)) + mark + str.slice(n - ~~(keep / 2))
  return str.slice(0, keep) + mark
}
/** `count` copies of `text` (a count that is not a positive number is none; a fraction rounds down). */
function copies(text: string, count: number): string {
  return count >= 1 ? text.repeat(count) : ''
}
function pad(value: unknown, count: unknown, padchar?: unknown, align?: unknown): string {
  // (the pad character is any value, made text as the value is; a falsy one is a space)
  const fill = ((padchar || ' ') as string) + ''
  const str = (value as string) + ''
  const n = (count as number) - str.length
  if (!(n > 0)) return str
  // Deviation (safety): the padded string is bounded by the limits BEFORE it is built.
  allot('bytes', Math.floor(n) * fill.length + str.length, 'pad')
  if (align === 'left') return copies(fill, n) + str
  if (align === 'center') return copies(fill, ~~(n / 2)) + str + copies(fill, Math.ceil(n / 2))
  return str + copies(fill, n)
}
// --- strings built under limits ---------------------------------------------------------------------
//
// Under limits a string a built-in builds counts against `maxStringLength` (one string) and `maxGeneratedBytes` (all of them),
// as `pad` and number formats do; one that can amplify its input (`join`, `replace`) is bounded BEFORE it is built, an array
// `split` makes is bounded by the row caps before it is allocated. Without limits they are vega's, unmetered.

/** The longest string one call may build: `maxStringLength`, else the built-in ceiling. */
const stringCap = (): number => activeMeter()?.limits.maxStringLength ?? HARD_CAPS.bytes
/** A string a built-in has made: metered under limits; returned as it is. */
function built<T>(v: T, what: string): T {
  if (metering && typeof v === 'string') allot('bytes', v.length, what)
  return v
}
/** `join`: the length is the elements' text and the separators', summed before anything is built. */
function joinBounded(seq: unknown, rest: unknown[]): string {
  // (a sequence built-in calls the array's or typed array's own method, as vega 6.4.4 does, else refuses: arrayMethods)
  if (!metering) return arrayMethods(seq).join!.call(seq, rest[0]) as string
  const arr = arrayMethods(seq) && seq
  const sep = rest[0] === undefined ? ',' : String(rest[0])
  const n = (arr as unknown as ArrayLike<unknown>).length
  const parts: string[] = new Array(n)
  let total = n > 1 ? sep.length * (n - 1) : 0
  const cap = stringCap()
  for (let i = 0; i < n; i++) {
    const el = (arr as unknown as ArrayLike<unknown>)[i]
    const t = el == null ? '' : String(el)
    total += t.length
    if (total > cap) allot('bytes', total, 'join')
    parts[i] = t
  }
  allot('bytes', total, 'join')
  return parts.join(sep)
}
/**
 * The replacement text of one match, as `String.prototype.replace` makes it from a replacement pattern (ECMA-262 GetSubstitution:
 * `$$`, `$&`, `` $` ``, `$'`, `$n`, `$nn`, `$<name>`).
 */
export function substitution(repl: string, matched: string, position: number, str: string, captures: readonly unknown[], groups: Record<string, unknown> | undefined): string {
  if (!repl.includes('$')) return repl
  const m = captures.length
  let out = ''
  for (let i = 0; i < repl.length; i++) {
    const c = repl[i]
    if (c !== '$' || i + 1 >= repl.length) { out += c; continue }
    const d = repl[i + 1]!
    if (d === '$') { out += '$'; i++ }
    else if (d === '&') { out += matched; i++ }
    else if (d === '`') { out += str.slice(0, position); i++ }
    else if (d === "'") { out += str.slice(Math.min(position + matched.length, str.length)); i++ }
    else if (d >= '0' && d <= '9') {
      const d2 = repl[i + 2]
      const two = d2 !== undefined && d2 >= '0' && d2 <= '9' ? Number(d + d2) : NaN
      if (two >= 1 && two <= m) { const v = captures[two - 1]; out += v === undefined ? '' : String(v); i += 2 }
      else {
        const one = Number(d)
        if (one >= 1 && one <= m) { const v = captures[one - 1]; out += v === undefined ? '' : String(v); i++ }
        else out += '$'
      }
    } else if (d === '<') {
      const end = groups === undefined ? -1 : repl.indexOf('>', i + 2)
      if (end < 0) { out += '$'; continue }
      const v = groups![repl.slice(i + 2, end)]
      out += v === undefined ? '' : String(v)
      i = end
    } else out += '$'
  }
  return out
}
/** `replace` under limits: each replacement made by GetSubstitution, the result's length kept within the cap as it grows. */
function replaceBounded(str: string, pattern: string | RegExp, repl: unknown): string {
  const text = String(repl)
  const cap = stringCap()
  // (a replacement with no `$` is itself, at most once per match, and a match per position at most: when even that bound fits the
  // cap, the native replace makes the same text)
  if (!text.includes('$')) {
    const once = typeof pattern === 'string' || !(pattern.global)
    const most = str.length + (once ? 1 : str.length + 1) * text.length
    if (most <= cap) {
      const out = str.replace(pattern as RegExp, text)
      allot('bytes', out.length, 'replace')
      return out
    }
  }
  let total = str.length
  const out = str.replace(pattern as RegExp, (...args: unknown[]) => {
    const named = typeof args[args.length - 1] === 'object' && args[args.length - 1] !== null
    const groups = named ? args[args.length - 1] as Record<string, unknown> : undefined
    const tail = named ? 3 : 2
    const matched = args[0] as string
    const position = args[args.length - tail] as number
    const piece = substitution(text, matched, position, str, args.slice(1, args.length - tail), groups)
    total += piece.length - matched.length
    if (total > cap) allot('bytes', total, 'replace')
    return piece
  })
  allot('bytes', out.length, 'replace')
  return out
}
/** `split` under limits: the pieces a string separator makes are counted, and bounded as rows, before the array is made. */
function splitBounded(str: string, rest: unknown[]): string[] {
  const sep = rest[0]
  if (metering && sep !== undefined && sep !== null && !isRegExp(sep)) {
    const s = String(sep)
    let pieces = 1
    if (s === '') pieces = str.length
    else for (let at = str.indexOf(s); at >= 0; at = str.indexOf(s, at + s.length)) pieces++
    const limit = rest[1] === undefined ? Infinity : (rest[1] as number) >>> 0
    allot('rows', Math.min(pieces, limit), 'split')
  }
  const out = (str.split as (...a: unknown[]) => string[])(...rest)
  // (a regular expression's input is capped under limits already; the pieces it made are counted as rows)
  if (metering && isRegExp(sep)) allot('rows', out.length, 'split')
  return out
}

function mergeObj(...objs: unknown[]): unknown {
  // Like vega's merge (extend into {}), but an own `__proto__` key (JSON data)
  // must not leave the result with a foreign prototype: restore it.
  return Object.setPrototypeOf(Object.assign({}, ...objs), Object.prototype)
}

// -----------------------------------------------------------------------------

/** The functions the host registered (see {@link registerExpressionFunction}). */
const REGISTERED = new Map<string, (...args: never[]) => unknown>()
/** Bumped on every registration change: a compiled expression compiled under an older registry re-validates before it runs. */
let registryEpoch = 0
/** The version of the registry of expression functions: it changes with every registration, disposal and add-on load. */
export const expressionRegistryEpoch = (): number => registryEpoch

/** Functions an addon contributes that read the view they run in (a projection by name): built per runtime. */
const REGISTERED_BOUND = new Map<string, (runtime: ExpressionRuntime) => (...args: never[]) => unknown>()

/**
 * The built-ins that may write a signal (see `markParamSafe`); every other built-in never does: it reads its arguments, the locale,
 * the clock, the random source, the container size or a scale, and nothing that can run a transform. These are whatever reads a
 * dataset (`data`, `indata`, the `vlSelection*` reads: a dataset may be derived when first read, and deriving one may write a
 * signal), the edits (`modify`, `setdata`), what reads the drawn scene (`intersect`, `inScope`) and `encode`. A built-in wrongly
 * left out of the safe ones only costs a row pass its hoisting; the safe set is pinned name by name in expression-builtins.test.ts.
 */
const PARAM_UNSAFE_BUILTINS: ReadonlySet<string> = new Set([
  'data', 'indata', 'vlSelectionTest', 'vlSelectionIdTest', 'vlSelectionResolve', 'modify', 'setdata', 'intersect', 'inScope', 'encode',
])
/** The built-ins that never write a signal: every built-in but the unsafe ones (made with the first function table). */
let paramSafeBuiltins: ReadonlySet<string> | undefined

function createFunctionContext(runtime: ExpressionRuntime): Record<string, unknown> {
  const builtins = createBuiltinFunctions(runtime)
  // (the built-ins never read `this`: the interpreter calls them directly; what is registered below is called as a host function)
  const fns = { ...builtins }
  for (const [name, make] of REGISTERED_BOUND) fns[name] = make(runtime)
  for (const [name, fn] of REGISTERED) fns[name] = fn
  markBuiltinTable(fns, builtins, (paramSafeBuiltins ??= new Set(Object.keys(builtins).filter((k) => !PARAM_UNSAFE_BUILTINS.has(k)))))
  return fns
}

/**
 * The function table of a runtime, made once per runtime and registry version (every expression compiled against the runtime reads
 * the same table). Sound because nothing in a table is fixed when it is made but the registry, which `registryEpoch` versions: the
 * built-ins and the add-ons' bound functions read the runtime's members (`scale`, `data`, `random`, ...) when they are called, and
 * no table is written after it is made. Keyed weakly by the runtime: a runtime is one evaluation's, and its table goes with it.
 */
const CONTEXTS = new WeakMap<ExpressionRuntime, { epoch: number; functions: Record<string, unknown> }>()
function functionContextOf(runtime: ExpressionRuntime): Record<string, unknown> {
  let made = CONTEXTS.get(runtime)
  if (made === undefined || made.epoch !== registryEpoch) {
    made = { epoch: registryEpoch, functions: createFunctionContext(runtime) }
    CONTEXTS.set(runtime, made)
  }
  return made.functions
}

/**
 * For the addons: an expression function that needs the runtime it is evaluated in (the geo addon's `geoCentroid`
 * reads a projection by name). `make` runs once per runtime. Internal -- not exported from the package barrel.
 */
export function registerRuntimeExpressionFunction(name: string, make: (runtime: ExpressionRuntime) => (...args: never[]) => unknown): void {
  REGISTERED_BOUND.set(name, make)
  registryEpoch++
}

/** Every function name an add-on or the host registered (not the built-ins): for the tests that check the add-on tables. */
export function registeredExpressionFunctionNames(): string[] {
  return [...new Set([...REGISTERED_BOUND.keys(), ...REGISTERED.keys()])]
}

/**
 * Take the named functions out of the registry (the add-ons', as if their module had not been imported); the returned function puts
 * them back. For the tests of `@aster-charts/core/addons`, which check the detector against an app that has not loaded an add-on.
 */
export function withdrawExpressionFunctions(names: readonly string[]): () => void {
  const bound = names.flatMap((n) => REGISTERED_BOUND.has(n) ? [[n, REGISTERED_BOUND.get(n)!] as const] : [])
  const plain = names.flatMap((n) => REGISTERED.has(n) ? [[n, REGISTERED.get(n)!] as const] : [])
  for (const [n] of bound) REGISTERED_BOUND.delete(n)
  for (const [n] of plain) REGISTERED.delete(n)
  registryEpoch++
  return () => {
    for (const [n, f] of bound) REGISTERED_BOUND.set(n, f)
    for (const [n, f] of plain) REGISTERED.set(n, f)
    registryEpoch++
  }
}

/**
 * Test hook (never called by the engine): the built-ins a function table counts as never writing a signal (`markBuiltinTable`).
 * @internal
 */
export function paramSafeBuiltinNames(): ReadonlySet<string> | undefined {
  const stub: ExpressionRuntime = { scale: () => undefined, data: () => undefined, expr: () => () => undefined }
  return builtinTableOf(createFunctionContext(stub))?.paramSafe
}

/** Every function name an expression can call under the registry as it is now (the built-ins and the registered ones): for the tests that sweep them. */
export function expressionFunctionNames(): string[] {
  const stub: ExpressionRuntime = { scale: () => undefined, data: () => undefined, expr: () => () => undefined }
  return [...new Set([...Object.keys(createFunctionContext(stub)), ...Object.keys(DefaultFunctions)])]
}

/**
 * The functions vega's parser recognises that Aster does not implement (logging, the lasso tools, `screen`, `flush`). A spec
 * that calls one is not refused when it is compiled -- vega accepts it -- but when the call is evaluated, as before. `expression-register.test.ts` pins this list against the vega the conformance suite runs.
 */
export const UNWRITTEN_FUNCTIONS: readonly string[] = Object.freeze([
  'debug', 'info', 'warn', 'flush', 'intersectLasso', 'lassoAppend', 'lassoPath', 'screen',
])
/** The internal scale calls vega's own encode entries are written with (`_scale("x", v)`); the only names with an underscore it knows. */
const SCALE_CALLS: ReadonlySet<string> = new Set(['_scale', '_bandwidth', '_range'])

let writtenNames: Set<string> | undefined
/** The functions Aster has built in (not those registered later). */
function builtinFunctionNames(): ReadonlySet<string> {
  if (writtenNames === undefined) {
    const stub: ExpressionRuntime = { scale: () => undefined, data: () => undefined, expr: () => () => undefined }
    writtenNames = new Set([...Object.keys(createBuiltinFunctions(stub)), ...Object.keys(DefaultFunctions)])
  }
  return writtenNames
}

/**
 * Whether vega's parser would accept a call of `name` in an expression: a built-in, one registered (by the host or an add-on, loaded
 * or not), an event function, `if`, one of the functions in {@link UNWRITTEN_FUNCTIONS}, or the internal scale calls. Anything else
 * is `Unrecognized function: <name>` when the spec is compiled.
 */
export function isExpressionFunction(name: string): boolean {
  if (name.startsWith('_')) return SCALE_CALLS.has(name)
  return builtinFunctionNames().has(name) || REGISTERED.has(name) || REGISTERED_BOUND.has(name) || name === 'if'
    || EventFunctions.includes(name) || Object.hasOwn(ADDON_FUNCTIONS, name) || UNWRITTEN_FUNCTIONS.includes(name)
}

let builtinNames: Set<string> | undefined
/** Every name an expression already means something by: the functions, the constants, the keywords. */
function reservedExpressionNames(): ReadonlySet<string> {
  if (builtinNames === undefined) {
    const stub: ExpressionRuntime = { scale: () => undefined, data: () => undefined, expr: () => () => undefined }
    builtinNames = new Set([
      ...Object.keys(createBuiltinFunctions(stub)), ...Object.keys(DefaultFunctions), ...Object.keys(ExpressionConstants),
      'datum', 'event', 'item', 'this', 'true', 'false', 'null', 'undefined', 'if',
    ])
  }
  return builtinNames
}

/**
 * Register a function that expressions may call by name: the counterpart of vega's `expressionFunction(name, fn)`.
 * It is how Vega-Lite's custom `formatType` works: `{"formatType": "price", "format": "$,.2f"}` compiles to the
 * expression `price(datum["v"], "$,.2f")`, which calls whatever is registered as `price` -- here, and in vega
 * for the same spec, before the chart is built.
 *
 * The registry is global (as vega's is) and holds host code: unlike the rest of the expression language it is not
 * sandboxed or metered by the engine, and a spec chooses its arguments. Register only functions that are safe
 * for any arguments a spec you render can produce.
 *
 * The name must be a plain identifier that is not already an expression function, constant or keyword (a host
 * cannot silently replace `format`), and must not start with `_` (an underscore prefix is internal routing).
 * Returns a function that removes the registration (restoring the one it replaced). Throws on a bad name or a
 * non-function.
 */
export function registerExpressionFunction(name: string, fn: (...args: never[]) => unknown): () => void {
  if (typeof name !== 'string' || !/^[A-Za-z$][A-Za-z0-9_$]*$/.test(name)) {
    throw new Error(`[aster] registerExpressionFunction: "${String(name)}" is not a plain identifier`)
  }
  if (DisallowedObjectProperties.has(name) || reservedExpressionNames().has(name)) {
    throw new Error(`[aster] registerExpressionFunction: "${name}" is already an expression function, constant or keyword`)
  }
  if (typeof fn !== 'function') throw new Error(`[aster] registerExpressionFunction: "${name}" needs a function`)
  const previous = REGISTERED.get(name)
  REGISTERED.set(name, fn)
  registryEpoch++
  return () => {
    if (REGISTERED.get(name) !== fn) return
    if (previous === undefined) REGISTERED.delete(name)
    else REGISTERED.set(name, previous)
    registryEpoch++
  }
}

/** A map projection (see geo-projections.ts): positions in, positions out. */
interface ProjectionLike {
  project(lon: number, lat: number): unknown
  invert(x: number, y: number): unknown
}
const isProjection = (s: unknown): s is ProjectionLike =>
  typeof s === 'object' && s !== null && typeof (s as ProjectionLike).project === 'function' && typeof (s as ProjectionLike).invert === 'function'

const PROJECTION_SCALES = new WeakMap<object, unknown>()

/** vega keeps projections among its scales: the projection as a function of a [lon, lat] pair, with an `invert`. */
function projectionScale(p: ProjectionLike): unknown {
  let scale = PROJECTION_SCALES.get(p)
  if (scale === undefined) {
    scale = Object.assign((point: ArrayLike<number>) => p.project(point[0]!, point[1]!), {
      invert: (point: ArrayLike<number>) => p.invert(point[0]!, point[1]!),
    })
    PROJECTION_SCALES.set(p, scale)
  }
  return scale
}

/**
 * What `copy('projection')` gives: vega's is a copy of the projection, which `scale`, `invert` and the geo functions take in place of
 * a name. Here it is an opaque, frozen handle on the projection as it was (a projection is never changed once built: new parameters
 * build a new one), which those functions alone resolve; it is no function, so the sandbox's rule that a built-in is never handed a
 * function holds, and nothing a spec writes can pose as one.
 */
const PROJECTION_COPIES = new WeakMap<object, ProjectionLike>()

/** The projection a name or a `copy()` of one stands for (vega's `getScale` over projections), or undefined. */
export function projectionOf(runtime: { projection?: (name: string) => unknown }, ref: unknown): unknown {
  if (typeof ref === 'string') return runtime.projection?.(ref)
  return typeof ref === 'object' && ref !== null ? PROJECTION_COPIES.get(ref) : undefined
}

/** The built-in inspectors of a table, by name: they may be handed a function (see expr-interpreter.ts `INSPECTORS`). */
const INSPECTOR_NAMES = ['isValid', 'isDefined', 'isArray', 'isBoolean', 'isDate', 'isNumber', 'isObject', 'isRegExp', 'isString', 'isTuple'] as const

function createBuiltinFunctions(runtime: ExpressionRuntime): Record<string, unknown> {
  const table = builtinTable(runtime)
  markInspectors(INSPECTOR_NAMES.map((n) => table[n] as (...a: never[]) => unknown))
  return table
}

function builtinTable(runtime: ExpressionRuntime): Record<string, unknown> {
  // (vega keeps a view's projections among its scales: `scale('projection', [lon, lat])` is the projected point; a copy of one stands
  // for it too)
  const scaleObject = (name: unknown): Record<string, unknown> | undefined => {
    // (vega's getScale: a name is looked up; anything else that is no copy of a projection names nothing)
    if (typeof name !== 'string') {
      const copied = typeof name === 'object' && name !== null ? PROJECTION_COPIES.get(name) : undefined
      return copied ? (projectionScale(copied) as Record<string, unknown>) : undefined
    }
    const s = runtime.scale(name) ?? runtime.projection?.(name)
    return (isProjection(s) ? projectionScale(s) : s) as unknown as Record<string, unknown> | undefined
  }
  return {
    // type checking
    isValid,
    isDefined: (value: unknown) => value !== undefined,
    isArray,
    isBoolean,
    isDate,
    isNumber,
    isObject,
    isRegExp,
    isString,
    // coercion (vega semantics: null/empty-string -> null)
    toBoolean: (value: unknown) => toBoolean(value),
    toNumber: (value: unknown) => toNumber(value),
    // unary, like vega-functions ("suppress extra arguments"): a second argument
    // would be a caller-supplied callable
    toDate: (value: unknown) => toDate(value),
    toString: (value: unknown) => toString(value),
    // control flow
    if: (t: unknown, a: unknown, b: unknown) => (t ? a : b),
    test: (pattern: unknown, text: unknown) => testOf(pattern, text),
    // math
    hypot: Math.hypot,
    // vega-functions: the view's container / the window. Headless vega has
    // neither (`[undefined, undefined]`); here the host passes the container's
    // size in RuntimeInput.containerSize, and without one a spec falls back to
    // its own default size (vega-lite: `isFinite(containerSize()[0]) ? ... : 300`).
    containerSize: () => runtime.containerSize?.() ?? [undefined, undefined],
    windowSize: () => [undefined, undefined],
    // (vega writes `clamp(v, lo, hi)` as `Math.max(lo, Math.min(hi, v))`: a range given upside down clamps to `lo`)
    clamp: (value: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, value)),
    // arrays
    extent: (arr: unknown) => extent(arr as ArrayLike<unknown>), // unary: no accessor callable
    clampRange: (r: unknown, lo: unknown, hi: unknown) => clampRange(r as number[], lo as number, hi as number),
    inrange: (value: unknown, range: unknown, left?: unknown, right?: unknown) => inrange(value, range as unknown[], left as boolean | undefined, right as boolean | undefined),
    join: (seq: unknown, ...rest: unknown[]) => joinBounded(seq, rest),
    lerp: (arr: unknown, t: unknown) => lerpOf(arr as number[], t),
    length: (value: unknown) => (value as { length: unknown }).length,
    indexof: (seq: unknown, ...rest: unknown[]) => sequenceMethods(seq).indexOf!.apply(seq, rest),
    lastindexof: (seq: unknown, ...rest: unknown[]) => sequenceMethods(seq).lastIndexOf!.apply(seq, rest),
    peek: (arr: unknown) => (arr as unknown[])[(arr as unknown[]).length - 1],
    reverse: (seq: unknown) => { const m = arrayMethods(seq); return m.reverse!.call(m.slice!.call(seq)) },
    sequence: (...args: unknown[]) => numericSequence(args),
    slice: (seq: unknown, ...rest: unknown[]) => built(sequenceMethods(seq).slice!.apply(seq, rest), 'slice'),
    sort: (seq: unknown) => sortSlice(arrayMethods(seq).slice!.call(seq) as unknown[], (a, b) => ascending(a as never, b as never)),
    merge: mergeObj,
    // dataset edits happen inside the signal event loop, which supplies runtime.modify; elsewhere there is nothing to edit
    modify: (name: unknown, insert?: unknown, remove?: unknown, toggle?: unknown, modifyTuple?: unknown, values?: unknown) =>
      runtime.modify ? runtime.modify(String(name), insert, remove, toggle, modifyTuple, values) : 0,
    // a mark's item re-encoded with one of its sets: only while the event loop handles an event (a handler's `encode: <set>`)
    encode: (item: unknown, set: unknown, retval?: unknown) => {
      if (!runtime.encode) throw new Error('encode() re-encodes an item only while an event is being handled')
      if (item) runtime.encode(item, String(set))
      return retval !== undefined ? retval : item
    },
    // vega-selections
    // (vega-selections' functions are a part the React shells load on demand: engine-parts.ts)
    vlSelectionTest: (name: unknown, datum: unknown, op?: unknown) => part('selections').selectionTest(runtime.data(String(name)) as never, datum, op, runtime.unitIndexed?.(String(name)) ?? true),
    vlSelectionIdTest: (name: unknown, datum: unknown, op?: unknown) => part('selections').selectionIdTest(runtime.data(String(name)) as never, datum, op, runtime.unitIndexed?.(String(name)) ?? true),
    vlSelectionResolve: (name: unknown, op?: unknown, isMulti?: unknown, vl5?: unknown) => part('selections').selectionResolve(runtime.data(String(name)) as never, op, isMulti, vl5),
    vlSelectionTuples: (items: unknown, base: unknown) => part('selections').selectionTuples(items, base),
    isTuple: (t: unknown) => isTuple(t),
    // vega-functions intersect.js: the items of the drawn scene inside a box
    intersect: (b: unknown, opt?: unknown, group?: unknown) => (runtime.intersect ? runtime.intersect(b, opt, group) : []),
    // vega-util pan / zoom of a scale domain
    panLinear: (domain: unknown, delta: unknown) => panLinear(domain as number[], delta as number),
    panLog: (domain: unknown, delta: unknown) => panLog(domain as number[], delta as number),
    panPow: (domain: unknown, delta: unknown, exponent: unknown) => panPow(domain as number[], delta as number, exponent as number),
    panSymlog: (domain: unknown, delta: unknown, constant: unknown) => panSymlog(domain as number[], delta as number, constant as number),
    zoomLinear: (domain: unknown, anchor: unknown, scale: unknown) => zoomLinear(domain as number[], anchor as number, scale as number),
    zoomLog: (domain: unknown, anchor: unknown, scale: unknown) => zoomLog(domain as number[], anchor as number, scale as number),
    zoomPow: (domain: unknown, anchor: unknown, scale: unknown, exponent: unknown) => zoomPow(domain as number[], anchor as number, scale as number, exponent as number),
    zoomSymlog: (domain: unknown, anchor: unknown, scale: unknown, constant: unknown) => zoomSymlog(domain as number[], anchor as number, scale as number, constant as number),
    // multi-touch gestures (vega-functions pinch.js); `event` must be a touch event
    pinchDistance: (event: unknown) => {
      const t = (event as { touches: Array<{ clientX: number; clientY: number }> }).touches
      return Math.hypot(t[0]!.clientX - t[1]!.clientX, t[0]!.clientY - t[1]!.clientY)
    },
    pinchAngle: (event: unknown) => {
      const t = (event as { touches: Array<{ clientX: number; clientY: number }> }).touches
      return Math.atan2(t[0]!.clientY - t[1]!.clientY, t[0]!.clientX - t[1]!.clientX)
    },
    // vega-functions inscope.js: true when `item` descends from the current scope's group. The
    // root scope's group is the root of every scene item, so any item is in scope (and nothing -- no
    // item under the pointer -- is not); a group scope (`runtime.inScope`) checks the item's group chain.
    inScope: (item: unknown) => runtime.inScope ? runtime.inScope(item) : item != null && typeof item === 'object',
    // (vega-util span: `array && (peek(array) - array[0]) || 0`, so a missing or empty array spans nothing)
    span: (arr: unknown) => { const a = arr as number[] | null | undefined; return (a && (a[a.length - 1]! - a[0]!)) || 0 },
    pluck,
    // strings
    pad,
    parseFloat: (value: unknown) => parseFloat(String(value)),
    parseInt: (value: unknown, radix?: unknown) => parseInt(String(value), radix == null ? undefined : Number(radix)),
    replace: (value: unknown, pattern: unknown, repl: unknown) => {
      // (vega-functions replace: the pattern must be a string or a real RegExp, which is copied; the replacement is passed as given)
      const str = String(value)
      const p = replacePattern(pattern, str)
      return metering ? replaceBounded(str, p, repl) : str.replace(p, repl as string)
    },
    // `split` is the string method called on `String(value)` with a separator that is undefined, a string or a real RegExp (copied),
    // and the limit; `substring` the string method with the remaining arguments as given
    split: (value: unknown, sep: unknown, limit: unknown) => {
      const str = String(value)
      return splitBounded(str, [splitSeparator(sep, str), limit])
    },
    substring: (value: unknown, ...rest: unknown[]) => built((String(value).substring as (...a: unknown[]) => string)(...rest), 'substring'),
    upper: (value: unknown) => built(String(value).toUpperCase(), 'upper'),
    lower: (value: unknown) => built(String(value).toLowerCase(), 'lower'),
    trim: (value: unknown) => built(String(value).trim(), 'trim'),
    truncate,
    encodeURIComponent: (value: unknown) => encodeURIComponent(String(value)),
    regexp: (pattern: unknown, flags: unknown) => regexpOf(pattern, flags),
    // date-time
    // (read when called, not when this module loaded: a host or a test that replaces `Date.now` -- the deterministic clock -- is heard)
    now: () => Date.now(),
    setdata: (name: unknown, tuples: unknown) => (runtime.setdata ? runtime.setdata(String(name), tuples) : 1),
    // vega-functions codegen.js: `random() { return random(); }`, vega-statistics' (replaceable) source
    random: () => (runtime.random ?? Math.random)(),
    datetime,
    timeOffset: (unit: unknown, date: unknown, step?: unknown) => timeOffsetFn(unit, date, step),
    utcOffset: (unit: unknown, date: unknown, step?: unknown) => utcOffsetFn(unit, date, step),
    timeSequence: (unit: unknown, start: unknown, stop: unknown, step?: unknown) =>
      part('time').timeSequence(unit as string, start, stop, step as number),
    utcSequence: (unit: unknown, start: unknown, stop: unknown, step?: unknown) =>
      part('time').utcSequence(unit as string, start, stop, step as number),
    quarter: quarterFn, week: weekFn, isoweek: isoweekFn, dayofyear: dayofyearFn,
    utcquarter: utcQuarterFn, utcweek: utcWeekFn, utcisoweek: utcIsoweekFn, utcdayofyear: utcDayofyearFn,
    // formatting
    format: formatting('format', runtime),
    timeFormat: formatting('timeFormat', runtime),
    utcFormat: formatting('utcFormat', runtime),
    timeParse: formatting('timeParse', runtime),
    utcParse: formatting('utcParse', runtime),
    timeUnitSpecifier: (units: unknown, specs?: unknown) => part('time').timeUnitSpecifier(units as never, specs as never),
    monthFormat: (month: unknown) => nameFormat(localeOf(runtime), month, 1, '%B'),
    monthAbbrevFormat: (month: unknown) => nameFormat(localeOf(runtime), month, 1, '%b'),
    dayFormat: (day: unknown) => nameFormat(localeOf(runtime), 0, 2 + (day as number), '%A'),
    dayAbbrevFormat: (day: unknown) => nameFormat(localeOf(runtime), 0, 2 + (day as number), '%a'),
    // colors
    // (the colour spaces are the engine's colour part: engine-parts.ts)
    rgb: (...args: unknown[]) => { checkColorArgs(args); return (part('color').rgb as unknown as (...a: unknown[]) => unknown)(...args) },
    hsl: (...args: unknown[]) => { checkColorArgs(args); return (part('color').hsl as unknown as (...a: unknown[]) => unknown)(...args) },
    lab: (...args: unknown[]) => { checkColorArgs(args); return (part('color').lab as unknown as (...a: unknown[]) => unknown)(...args) },
    hcl: (...args: unknown[]) => { checkColorArgs(args); return (part('color').hcl as unknown as (...a: unknown[]) => unknown)(...args) },
    // easing (vega 6.4: d3-ease's curves at their default parameters, and a piecewise-linear curve through an array's values)
    ...Object.fromEntries(EASE_NAMES.map((name) => [name, (t: unknown) => part('ease').easings[name]!(t)])),
    interpolateLinear: (values: unknown, frac: unknown) => part('ease').interpolateLinear(values, frac),
    // (vega 6.4.4 reads each colour through `rgb`, which checks it first)
    luminance: (spec: unknown) => { checkColorArgs([spec]); return part('color').luminance(spec) },
    contrast: (c1: unknown, c2: unknown) => { checkColorArgs([c1]); checkColorArgs([c2]); return part('color').contrastRatio(c1, c2) },
    // data & scale functions
    data: (name: string) => tupleData(runtime.data(name) ?? []),
    indata: (name: string, field: string, value: unknown) => {
      const rows = runtime.data(name) ?? []
      // O(rows) per call and usually called per row: charge the scan so the
      // wall clock is sampled inside the O(n^2) pattern.
      meterTick('indata', rows.length)
      const read = memoField(field)
      let count = 0
      for (const r of rows) if (read(r) === value) count++
      return count ? count : undefined
    },
    scale: function (this: unknown, name: string, value?: unknown) {
      const scale = scaleObject(name) as ((v: unknown) => unknown) | undefined
      if (scale === undefined) return undefined
      return arguments.length > 1 ? scale(value) : scale
    },
    invert: (name: string, value: unknown) => {
      const s = scaleObject(name)
      if (!s) return undefined
      const inv = (s.invert ?? s.invertExtent) as ((v: unknown) => unknown) | undefined
      return inv ? (isArray(value) && s.invertRange ? (s.invertRange as (v: unknown) => unknown)(value) : inv(value)) : undefined
    },
    domain: (name: string) => {
      const s = scaleObject(name)
      // (a projection has no domain: vega's `s.domain()` throws)
      if (s && typeof s.domain !== 'function') throw new TypeError('s.domain is not a function')
      return s ? (s.domain as () => unknown[])() : []
    },
    range: (name: string) => {
      const s = scaleObject(name)
      return s && s.range ? (s.range as () => unknown[])() : []
    },
    bandwidth: (name: string) => {
      const s = scaleObject(name)
      return s && s.bandwidth ? (s.bandwidth as () => number)() : 0
    },
    bandspace: (count: number, paddingInner?: number, paddingOuter?: number) =>
      bandSpace(count || 0, paddingInner || 0, paddingOuter || 0),
    copy: (name: unknown) => {
      const projection = projectionOf(runtime, name)
      if ((typeof name !== 'string' || runtime.scale(name) === undefined) && isProjection(projection)) {
        const copied = Object.freeze(Object.create(null) as object)
        PROJECTION_COPIES.set(copied, projection)
        return copied
      }
      const s = scaleObject(name)
      return s && s.copy ? (s.copy as () => unknown)() : undefined
    },
    // vega-functions scale-gradient.js: a linear gradient (`start` and `stop` are points of the unit square) over a scale's stops
    gradient: (name: string, start?: unknown, stop?: unknown, count?: unknown) => scaleGradient(scaleObject(name) as unknown as Scale, start, stop, count),
  }
}

/**
 * An expression that does not parse, as thrown by the engine's expression compiler. vega finds these in
 * `vega.parse` (before anything runs) and throws; the expressions a spec contains are checked when the spec is
 * compiled, before evaluation, and fail there as a `SpecParseError`. Either way it is a throw: it
 * is the spec that is wrong, not one datum, and the "log and carry on" recovery of runtime
 * expression errors (see RuntimeInput.logger) does not apply to it.
 */
export class ExpressionParseError extends Error {
  constructor(message: string, readonly expression: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'ExpressionParseError'
  }
}

/** Every called name must be a function of the current context (or an engine intrinsic: `if`, the event functions the signal loop supplies): else an ExpressionParseError, as vega's codegen. */
function assertKnownFunctions(ast: AstNode, functions: Record<string, unknown>, expr: string): void {
  const visit = (n: unknown): void => {
    if (n === null || typeof n !== 'object') return
    if (Array.isArray(n)) { for (const x of n) visit(x); return }
    const node = n as { type?: string; callee?: { type?: string; name?: string } } & Record<string, unknown>
    if (node.type === 'CallExpression' && node.callee?.type === 'Identifier' && typeof node.callee.name === 'string') {
      let name = node.callee.name
      if (name.startsWith('_')) name = name.slice(1)
      if (name !== 'if' && !EventFunctions.includes(name) && !Object.hasOwn(functions, name) && !Object.hasOwn(DefaultFunctions, name)) {
        const addon = Object.hasOwn(ADDON_FUNCTIONS, name) ? ADDON_FUNCTIONS[name] : undefined
        throw new ExpressionParseError(addon
          ? `[aster] this spec calls the expression function "${name}"; load the addon first: await import("@aster-charts/core/${addon}")`
          : `Unrecognized function: ${name}`, expr)
      }
    }
    // (an argument vega's code generator never reads is never refused: `upper(x, foo())` is `String(x).toUpperCase()`)
    if (node.type === 'CallExpression' && node.callee?.type === 'Identifier' && FIRST_ARGUMENT_ONLY.has(node.callee.name ?? '')) {
      visit((node.arguments as unknown[])[0])
      return
    }
    for (const k of Object.keys(node)) if (k !== 'type') visit(node[k])
  }
  visit(ast)
}

/** The row passes of the expressions `compileExpr` made (see `exprRows`). Keyed by the function: it holds nothing else alive. */
const ROW_PASSES = new WeakMap<CompiledExpr, (params: Record<string, unknown> | undefined) => (datum: unknown) => unknown>()

/**
 * The evaluation of each row of a pass over many rows in which the parameters stay as they are: a transform's loop over its rows,
 * where nothing that runs writes a signal. The values are those of `fn(datum, params)` per row; for an expression `compileExpr`
 * made, what every row reads alike is read once (see `EngineExpression.rows`). Prepare one per pass: the function returned is not to
 * be kept past it.
 */
export function exprRows(fn: CompiledExpr, params: Record<string, unknown> | undefined): (datum: unknown) => unknown {
  const rows = ROW_PASSES.get(fn)
  return rows !== undefined && params !== undefined && ENGINE_PARAMS.has(params) ? rows(params) : (datum) => fn(datum, params)
}

/**
 * The parameter objects the engine made itself (see `engineParams`): their signals are own data properties that only the engine
 * writes, so reading one once at the start of a pass gives what every row would read. A host's object (the public `applyTransforms`
 * takes any) may hold a getter or be a proxy, and is read per row, as before.
 */
const ENGINE_PARAMS = new WeakSet<object>()
/** Mark the engine's own signal parameters as such (see `ENGINE_PARAMS`); returns them. */
export function engineParams<T extends Record<string, unknown>>(params: T): T {
  ENGINE_PARAMS.add(params)
  return params
}

/** Compile an expression string to an evaluable function bound to a runtime. */
export function compileExpr(expr: string, runtime: ExpressionRuntime): CompiledExpr {
  let ast: AstNode
  try {
    ast = parseExpressionCached(expr)
  } catch (e) {
    // limit violations keep their type (they are the engine's refusal, not a syntax error)
    if (e instanceof Error && e.name === 'AsterLimitError') throw e
    throw new ExpressionParseError('Expression parse error: ' + expr, expr, { cause: e })
  }
  // vega refuses an unknown function when it parses and generates code ("Unrecognized function: x"), not when it is called
  const functions = functionContextOf(runtime)
  assertKnownFunctions(ast, functions, expr)
  // What the expression evaluates with: compiled under the registry of `epoch`. When the registry has changed since (a function
  // disposed, replaced, an add-on loaded) it is compiled again under the current one, once: an unknown name is then refused as at
  // first compile (each call, as long as it stays unknown), a replaced one calls the new function.
  let bound = { epoch: registryEpoch, evaluate: compileExpression(functions, ast) }
  const current = (): typeof bound => {
    if (bound.epoch !== registryEpoch) {
      const fns = functionContextOf(runtime)
      assertKnownFunctions(ast, fns, expr)
      bound = { epoch: registryEpoch, evaluate: compileExpression(fns, ast) }
    }
    return bound
  }
  // (the signals are read by their own names off the parameters: an event's datum is its item's)
  const compiled = (datum: unknown, params: unknown, event?: unknown, item?: unknown): unknown =>
    current().evaluate(datum, params as Record<string, unknown> | undefined, event, item)
  ROW_PASSES.set(compiled, (params) => {
    const pass = current()
    const row = pass.evaluate.rows(params)
    // (a registry change in the middle of the pass: every later row is evaluated as `compiled` evaluates it)
    return (datum) => (registryEpoch === pass.epoch ? row(datum) : compiled(datum, params))
  })
  return compiled as CompiledExpr
}
/** What `data(name)` gives an expression: the dataset's tuples as vega has them (a primitive tuple is the primitive). Once per array. */
const TUPLE_DATA = new WeakMap<readonly unknown[], readonly unknown[]>()
function tupleData(rows: readonly unknown[]): readonly unknown[] {
  let out = TUPLE_DATA.get(rows)
  if (out === undefined) {
    out = rows.some((r) => r !== null && typeof r === 'object' && PRIMITIVE_TUPLE in r) ? rows.map(tupleDatum) : rows
    TUPLE_DATA.set(rows, out)
  }
  return out
}
