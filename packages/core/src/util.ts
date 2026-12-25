/**
 * Type coercion, predicates, accessors and ordering.
 *
 * A faithful port of the `vega-util` surface `@aster-charts/core` uses, plus the
 * `field`/`getter`/`splitAccessPath` access-path helpers the expression
 * functions need (`pluck` upstream is `field` + `isArray`).
 *
 * Every exported function is replayed against vectors recorded from the
 * pinned oracle packages (see `testdata/vectors/` and the generator in
 * `packages/conformance/scripts/gen-vectors.mjs`); semantics must match
 * upstream exactly, including edge cases like `'False' -> true` and
 * `NaN` comparing equal to everything in `ascending`.
 */

// --- predicates --------------------------------------------------------------

/** Whether the value is an array (`vega-util` re-exports `Array.isArray`). */
export const isArray: (value: unknown) => value is readonly unknown[] = Array.isArray

export function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean'
}

/** `Date` instances only, not timestamps — `Object.prototype.toString` check as upstream. */
export function isDate(value: unknown): value is Date {
  return Object.prototype.toString.call(value) === '[object Date]'
}

export function isNumber(value: unknown): value is number {
  return typeof value === 'number'
}

/** A non-null object that is not an array (a spec's record). */
export const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
/** A non-null object, an array included. */
export const isObjectLike = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object'

/** True for objects, arrays and functions; false for primitives (incl. `null`). */
export function isObject(_: unknown): boolean {
  return _ === Object(_)
}

/** `RegExp` instances only, via the same `Object.prototype.toString` check as upstream. */
export function isRegExp(value: unknown): value is RegExp {
  return Object.prototype.toString.call(value) === '[object RegExp]'
}

export function isString(value: unknown): value is string {
  return typeof value === 'string'
}

export function isFunction(value: unknown): value is (...args: never[]) => unknown {
  return typeof value === 'function'
}

// --- small collection helpers ------------------------------------------------

/** Wrap a value in an array unless it already is one; `null`/`undefined` give `[]`. */
export function array(_: unknown): unknown[] {
  return _ != null ? (isArray(_) ? (_ as unknown[]).slice() : [_]) : []
}

/** A function returning the given value (the value itself if already a function). */

/** The last element of an array (`undefined` for empty). */
export function peek<T>(array: readonly T[]): T | undefined {
  return array[array.length - 1]
}

/**
 * vega-util `lerp`: the point a fraction of the way between an array's ends (the first end for a falsy fraction, the
 * last for 1, the first for an array with no last element). No arithmetic is done on the ends in those cases, so a
 * non-numeric end is returned as it is.
 */
export function lerp(array: readonly unknown[], frac: unknown): number {
  const lo = array[0] as number
  const hi = array[array.length - 1] as number | undefined
  const f = +(frac as number)
  if (hi === undefined) return lo
  return !f ? lo : f === 1 ? hi : lo + f * (hi - lo)
}

/** An object map of the array's (stringified) values to `true`. */
export function toSet(_: readonly unknown[]): Record<string, true> {
  const s: Record<string, true> = {}
  const n = _.length
  for (let i = 0; i < n; ++i) s[_[i] + ''] = true
  return s
}

/**
 * Copy the *own enumerable* properties of each source onto the target, in
 * order — upstream's `extend` uses `for…in`, so prototype chains are walked
 * for inherited enumerables too; plain sources behave like `Object.assign`.
 */
export function extend<T extends object>(_: T, ...args: unknown[]): T {
  for (const arg of args) {
    for (const k in arg as Record<string, unknown>) {
      // (an own `__proto__` key of JSON is never written: it would set the target's prototype, vega-util 2.1.5)
      if (k !== '__proto__') (_ as Record<string, unknown>)[k] = (arg as Record<string, unknown>)[k]
    }
  }
  return _
}

/** Own-property check that never hits an inherited `hasOwnProperty`. */
export function hasOwnProperty(object: unknown, property: string | number | symbol): boolean {
  return Object.hasOwn(object as object, property)
}

/**
 * Object property names the expression evaluator refuses (prototype
 * accessors and Object.prototype methods, and `then` and `toJSON`, which a
 * promise and a JSON serializer call) — vega-util's
 * `DisallowedObjectProperties`, ported so the interpreter's security
 * blocklist is ours.
 */
export const DisallowedObjectProperties: ReadonlySet<string> = new Set([
  'constructor', '__defineGetter__', '__defineSetter__', 'hasOwnProperty',
  '__lookupGetter__', '__lookupSetter__', 'isPrototypeOf', 'propertyIsEnumerable',
  'toString', 'valueOf', 'toLocaleString', '__proto__', 'then', 'toJSON',
])

// --- type coercion -----------------------------------------------------------

/**
 * Coerce to a boolean with Vega's signal semantics: `null`/`undefined`/`''`
 * become `null`, the strings `'false'` and `'0'` become `false`, everything
 * else is its truthiness. Note `'False'` (any case but exact) is *true*,
 * matching upstream.
 */
export function toBoolean(_: unknown): boolean | null {
  return _ == null || _ === '' ? null : !_ || _ === 'false' || _ === '0' ? false : !!_
}

/**
 * Coerce to a date-like value: `null`/`undefined`/`''` become `null`, numbers
 * pass through unchanged (milliseconds — *not* wrapped in a `Date`), `Date`
 * instances pass through, and anything else goes through `Date.parse`
 * (returning epoch milliseconds). An optional parser overrides the default.
 * The *expression* `toDate` is unary (see `createFunctionContext`): a parser
 * is a callable argument and must never be reachable from a spec string.
 */
export function toDate(
  _: unknown,
  parser?: (value: unknown) => number | Date,
): number | Date | null {
  const parse =
    parser ??
    ((v: unknown): number | Date =>
      isNumber(v) ? v : isDate(v) ? v : Date.parse(v as string))
  return _ == null || _ === '' ? null : parse(_)
}

/** Coerce to a number (`+value`); `null`/`undefined`/`''` become `null`. */
export function toNumber(_: unknown): number | null {
  return _ == null || _ === '' ? null : +(_ as number | string)
}

/** Coerce to a string (`value + ''`); `null`/`undefined`/`''` become `null`. */
export function toString(_: unknown): string | null {
  return _ == null || _ === '' ? null : (_ as string) + ''
}

// --- access paths ------------------------------------------------------------

/** Throw an `Error` with the given message (upstream's `error` helper). */
export function error(message: string): never {
  throw Error(message)
}

/**
 * Split an access path into its parts, handling `a.b`, `a[0]`, `a['b.c']`,
 * `a["b"]` and backslash escapes, exactly as upstream. Malformed paths
 * (unclosed bracket/quote) throw.
 *
 * NOTE: upstream reads `p.length` **before** coercing `p` to a string, so a
 * non-string input without a `length` property (e.g. the number `0`) yields
 * `n === undefined`, the loop never runs, and the path is empty — the accessor
 * then returns its datum unchanged. The vectors pin this; keep the order.
 */
export function splitAccessPath(p: unknown): string[] {
  const path: string[] = []
  const n = (p as { length?: number }).length as number | undefined
  let q: string | null = null
  let b = 0
  let s = ''
  let str: string
  let i: number
  let j: number
  let c: string | undefined

  const push = (): void => {
    path.push(s + str.substring(i, j))
    s = ''
    i = j + 1
  }

  str = p + ''
  for (i = j = 0; j < (n as number); ++j) {
    c = str[j]
    if (c === '\\') {
      s += str.substring(i, j++)
      i = j
    } else if (c === q) {
      push()
      q = null
      b = -1
    } else if (q) {
      continue
    } else if (i === b && c === '"') {
      i = j + 1
      q = c
    } else if (i === b && c === "'") {
      i = j + 1
      q = c
    } else if (c === '.' && !b) {
      if (j > i) {
        push()
      } else {
        i = j + 1
      }
    } else if (c === '[') {
      if (j > i) push()
      b = i = j + 1
    } else if (c === ']') {
      if (!b) error('Access path missing open bracket: ' + str)
      if (b > 0) push()
      b = 0
      i = j + 1
    }
  }
  if (b) error('Access path missing closing bracket: ' + str)
  if (q) error('Access path missing closing quote: ' + str)
  if (j > i) {
    j++
    push()
  }
  return path
}

const hasOwn = Object.prototype.hasOwnProperty

/**
 * `obj[key]`, except that the prototype-chain/constructor keys of
 * `DisallowedObjectProperties` resolve only when they are *own* properties of
 * `obj` (a data column literally named `constructor` is data; the inherited
 * `Object` constructor is not). This is the shared guard for every dynamic
 * property walk; a nullish `obj` falls through to the plain read,
 * which throws as before.
 */
export function safeGet(obj: unknown, key: unknown): unknown {
  const k = String(key)
  if (obj != null && DisallowedObjectProperties.has(k) && !hasOwn.call(Object(obj), k)) return undefined
  return (obj as Record<string, unknown>)[k]
}

/**
 * Own-property read from a spec-keyed table (dataset, signal, scheme, ...).
 * A plain `{}` table inherits `constructor`, `toString`, `__proto__` from
 * `Object.prototype`, so `table[name]` for a spec/data-supplied `name` can
 * return an inherited function or object. Use this (or a `Map`)
 * for every lookup keyed by a name that is not a compile-time constant.
 */
export function ownGet<T>(table: Readonly<Record<string, T>> | null | undefined, key: string): T | undefined {
  return table != null && hasOwn.call(table, key) ? table[key] : undefined
}

/**
 * Own-property write that is safe for any key: `__proto__` becomes an
 * ordinary own data property instead of replacing the table's prototype.
 */
export function setOwn<T>(table: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(table, key, { value, writable: true, enumerable: true, configurable: true })
}

/**
 * A fresh name-keyed table with no prototype (`__proto__` is an ordinary key
 * and nothing is inherited), optionally filled from `sources` (own keys only;
 * on a prototype-less target even an own `__proto__` key is plain data).
 */
export function dict<T = unknown>(...sources: Array<Readonly<Record<string, T>> | null | undefined>): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, ...sources)
}

/** Get a single path component (`obj[field]`). */
function get1(field: string): (obj: unknown) => unknown {
  return (obj) => (obj as Record<string, unknown>)[field]
}

/** Walk a multi-component path, returning `undefined` past a hole. */
function getN(path: readonly string[]): (obj: unknown) => unknown {
  const len = path.length
  return (obj) => {
    let cur = obj
    for (let i = 0; i < len; ++i) {
      cur = (cur as Record<string, unknown>)[path[i] as string]
    }
    return cur
  }
}

/**
 * Composed getter: single-component fast path, walking otherwise. Paths with
 * no risky segment (all of them in practice) use the unguarded closures, so
 * the hot path pays nothing for the guard.
 */
export function getter(path: readonly string[]): (obj: unknown) => unknown {
  if (path.some((p) => DisallowedObjectProperties.has(p))) return (obj) => path.reduce(safeGet, obj)
  return path.length === 1 ? get1(path[0] as string) : getN(path)
}

export interface Accessor<Out = unknown> {
  (d: unknown): Out
  /** The field names this accessor reads, as reported by `accessorFields`. */
  fields: string[]
  /** The accessor's display name (`fname`), if one was given or derived. */
  fname?: string
}

/** Attach `fields` and `fname` to a function, as upstream's `accessor` does. */
export function accessor<Out>(
  fn: (d: unknown) => Out,
  fields?: readonly string[],
  name?: string,
): Accessor<Out> {
  return Object.assign(fn, {
    fields: fields ? fields.slice() : [],
    fname: name,
  }) as Accessor<Out>
}

/**
 * The accessor's display name, or `null` for no accessor. An accessor made with no name (an `{expr}` parameter) has none:
 * `undefined`, which an output written under it shows as the key `"undefined"`, as upstream does.
 */
export function accessorName(fn: unknown): string | null | undefined {
  return fn == null ? null : (fn as Accessor).fname
}

/** The field names an accessor reads, or `null` for a non-accessor. */
export function accessorFields(fn: unknown): string[] | null {
  return fn == null ? null : ((fn as Accessor).fields as string[]) ?? null
}

/**
 * An accessor for a field path: `field('a.b')` reads `d.a.b`. The reported
 * `fields` is the single path (dotted) when it has one component, else the
 * original string — matching upstream. The path is *not* required to be a
 * string: a value without `length` (e.g. a number) produces an empty path and
 * an accessor that returns its datum unchanged, as upstream does.
 */
export function field(str: unknown, name?: string, opt?: { get?: (path: readonly string[]) => (d: unknown) => unknown }): Accessor {
  const path = splitAccessPath(str)
  const fieldName = path.length === 1 ? (path[0] as string) : (str as string)
  return accessor((opt && opt.get || getter)(path), [fieldName], name || fieldName)
}

// --- ordering ----------------------------------------------------------------

/**
 * Upstream's total ordering used by every comparison in the engine: `null`
 * sorts before everything, `NaN` compares equal to *everything* (so a `NaN`
 * never reorders a sort), and `Date` instances compare by their epoch value.
 */
export function ascending(_u: unknown, _v: unknown): -1 | 0 | 1 {
  let u = _u
  let v = _v
  return (lt(u, v) || u == null) && v != null ? -1
    : (gt(u, v) || v == null) && u != null ? 1
      : ((v = v instanceof Date ? +v : v), (u = u instanceof Date ? +u : u)) !== u && v === v ? -1
        : v !== v && u === u ? 1
          : 0
}

/**
 * `Array.prototype.sort` for a comparator over DATA (values of mixed type, `NaN`, missing values),
 * which is generally not a strict weak order: `ascending('a', 1)` and `ascending(1, 'a')` are both
 * 0 while `'a' > 'b'`-style chains elsewhere are not, so the sorted result depends on the exact
 * sequence of comparisons the engine makes. Upstream Vega sorts with the native sort, so Aster must
 * make the same comparisons the native sort makes, and make them the same way every time.
 *
 * V8's Maglev (Node 26+ / V8 15.x) inlines a call it can see statically into `Array.prototype.sort`
 * with a different comparison order from the builtin; the very same call site then returns another
 * order for the same input once it has run enough to be compiled (a band scale's domain went from
 * `d,c,b,1,a` to `c,b,1,d,a`). Going through `Reflect.apply` keeps the call on the builtin on every
 * tier, so the order does not move while a chart is live.
 */
const nativeSort = Array.prototype.sort
export function sortData<T>(array: T[], compare: (a: T, b: T) => number): T[] {
  return Reflect.apply(nativeSort, array, [compare]) as T[]
}

/**
 * The `sort` expression function: upstream is `x.slice().sort(ascending)` on whatever it is handed, so a value whose copy
 * has no `sort` (a string) throws that TypeError, and a typed array sorts natively. An array copy goes through `sortData`.
 * (The call is spelled `x.slice().sort(...)` because the TypeError names it.)
 */
export function sortSlice(x: { slice(): unknown }, compare: (a: unknown, b: unknown) => number): unknown {
  const copy = x.slice()
  return Array.isArray(copy) ? sortData(copy as unknown[], compare) : (x.slice() as { sort(c: unknown): unknown }).sort(compare)
}

// --- extents -----------------------------------------------------------------

/**
 * `[min, max]` of an array, optionally read through an accessor. Skips
 * `null`/`undefined`; `NaN` values fail every comparison and are skipped the
 * same way. Empty (or all-invalid) input yields `[undefined, undefined]`.
 * Comparison is `<`/`>`, so mixed types behave exactly as upstream (e.g.
 * `extent([1, '2'])` is `[1, '2']`).
 */
/** Upstream compares untyped values with `<`/`>`; these keep that semantics. */
function lt(a: unknown, b: unknown): boolean {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (a as any) < (b as any)
}
function gt(a: unknown, b: unknown): boolean {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (a as any) > (b as any)
}

export function extent<T>(
  array: ArrayLike<T> | null | undefined,
  f?: (d: T) => unknown,
): [unknown, unknown] {
  let i = 0
  let v: unknown
  let min: unknown
  let max: unknown
  const n = array && array.length
  if (n) {
    if (f == null) {
      for (v = array[i]; i < n && (v == null || v !== v); v = array[++i]) { /* skip */ }
      min = max = v
      for (; i < n; ++i) {
        v = array[i]
        if (v != null) {
          if (lt(v, min)) min = v
          if (gt(v, max)) max = v
        }
      }
    } else {
      // (the accessor is never called past the end: with no valid value the extent is two undefineds, vega-util 2.1.4)
      for (v = f(array[i] as T); (v == null || v !== v) && ++i < n; v = f(array[i] as T)) { /* skip */ }
      if (i === n) return [undefined, undefined]
      min = max = v
      for (; i < n; ++i) {
        v = f(array[i] as T)
        if (v != null) {
          if (lt(v, min)) min = v
          if (gt(v, max)) max = v
        }
      }
    }
  }
  return [min, max]
}

/**
 * `Math.min(...a)` without the argument spread: spreading a data-sized array
 * overflows the call stack at roughly 120k-200k elements. Same result as
 * Math.min(...a): NaN propagates, an empty array gives Infinity.
 */
export function minOf(a: ArrayLike<number>): number {
  let m = Infinity
  for (let i = 0; i < a.length; i++) m = Math.min(m, a[i]!)
  return m
}

/** `Math.max(...a)` without the argument spread (see {@link minOf}); empty gives -Infinity. */
export function maxOf(a: ArrayLike<number>): number {
  let m = -Infinity
  for (let i = 0; i < a.length; i++) m = Math.max(m, a[i]!)
  return m
}

/** `target.push(...src)` without the argument spread (see {@link minOf}). */
export function pushAll<T>(target: T[], src: ArrayLike<T>): void {
  for (let i = 0; i < src.length; i++) target.push(src[i]!)
}

// --- accessors (constant accessor factories) ---------------------------------

export const one = /* @__PURE__ */ accessor(() => 1, [], 'one')

// --- process-wide tables keyed by text ----------------------------------------------------------------

/** Every {@link TextTable} and {@link recentlyUsed} table, by name, with what it holds (for the test that bounds them all). */
const TEXT_TABLES = new Map<string, () => { entries: number; chars: number; maxEntries: number; maxChars: number }>()
/** Record a table bounded as a TextTable is but kept otherwise (expr-check.ts's two generations). */
export function registerTextTable(name: string, stats: () => { entries: number; chars: number; maxEntries: number; maxChars: number }): void {
  TEXT_TABLES.set(name, stats)
}
/** @internal what each process-wide text-keyed table holds now, against its bounds. */
export const textTableStats = (): Array<{ name: string; entries: number; chars: number; maxEntries: number; maxChars: number }> =>
  [...TEXT_TABLES].map(([name, stats]) => ({ name, ...stats() }))

/**
 * A process-wide table keyed by text that a spec or its data chooses (an expression, a selector, a field name, a path): bounded by
 * its number of entries AND by the total length of its keys, since what an entry holds grows with its key (a tree, a path's
 * numbers) and a count alone lets a few huge keys hold the process's memory. The oldest entries leave first; a key longer than a
 * quarter of the character budget is not kept at all (it is made again when it is met again).
 */
export class TextTable<V> {
  private readonly map = new Map<string, V>()
  private chars = 0
  constructor(name: string, readonly maxEntries: number, readonly maxChars: number) {
    TEXT_TABLES.set(name, () => ({ entries: this.map.size, chars: this.chars, maxEntries, maxChars }))
  }
  get size(): number { return this.map.size }
  get(key: string): V | undefined { return this.map.get(key) }
  set(key: string, value: V): void {
    if (key.length > this.maxChars / 4) return
    if (this.map.has(key)) this.map.delete(key)
    else this.chars += key.length
    this.map.set(key, value)
    while (this.map.size > this.maxEntries || this.chars > this.maxChars) {
      const first = this.map.keys().next().value as string
      this.map.delete(first)
      this.chars -= first.length
    }
  }
}

// --- expression helpers ------------------------------------------------------

/** Accessors `pluck` remembers; the least recently used is dropped past it. */
export const PLUCK_CACHE_MAX = 1024

/**
 * `make`, remembered per `String(key)` in a table of at most `max` entries that drops the least recently used. For the tables an
 * expression reads per call (a formatter per specifier, an accessor per field name): their keys come from a spec or its data, so
 * the table must be bounded, and a hit must cost a lookup alone.
 *
 * Every entry carries the tick of its last move to the young end of the table (a Map iterates in insertion order, so the entry
 * dropped past the bound is the first one). A hit on an entry moved within the last `max / 2` ticks is not moved again: it is in
 * the young half and is not next to go. So a loop over one or a few keys reads the table without rewriting it, and an entry used
 * within the last `max / 2` distinct keys is never dropped (recency among the young half is not kept). `size` is for the tests.
 */
export function recentlyUsed<A, T>(max: number, make: (key: A) => T, name = 'recentlyUsed', maxChars = 1 << 20): ((key: A) => T) & { size: () => number } {
  const table = new Map<string, { value: T; moved: number }>()
  let tick = 0
  // (bounded by the length of the keys too, as a TextTable is: a key longer than a quarter of the budget is made each time)
  let chars = 0
  TEXT_TABLES.set(name, () => ({ entries: table.size, chars, maxEntries: max, maxChars }))
  const get = (key: A): T => {
    const id = String(key)
    const known = table.get(id)
    if (known !== undefined) {
      if (tick - known.moved >= max / 2) {
        table.delete(id)
        table.set(id, known)
        known.moved = ++tick
      }
      return known.value
    }
    const value = make(key)
    if (id.length > maxChars / 4) return value
    table.set(id, { value, moved: ++tick })
    chars += id.length
    while (table.size > max || chars > maxChars) {
      const first = table.keys().next().value as string
      table.delete(first)
      chars -= first.length
    }
    return value
  }
  return Object.assign(get, { size: () => table.size })
}

/**
 * Memoized `field` accessors, keyed by the *stringified* name — upstream
 * memoizes in a plain object, so `pluck(d, 0)` and `pluck(d, '0')` share one
 * accessor. The keys match; the accessor is built from the raw name, whose
 * path-splitting quirks the vectors pin. The names come from a spec or its data,
 * so the table keeps only the most recently used {@link PLUCK_CACHE_MAX} (an
 * accessor is a pure function of its name: a dropped one is simply rebuilt).
 */
const pluckAccessors = recentlyUsed(PLUCK_CACHE_MAX, (name: unknown) => field(name), 'pluck accessors')

/**
 * Read `name` off a datum, or off every datum of an array — the upstream
 * `pluck` expression function (`field` + `isArray`).
 */
export function pluck(data: unknown, name: unknown): unknown {
  const f = memoField(name)
  return isArray(data) ? (data as unknown[]).map(f) : f(data)
}

/** The accessor of a field name an expression function was given (a path: `a.b`, `a\\.b`, `a[0]`), built once per name. */
export function memoField(name: unknown): Accessor {
  return pluckAccessors(name)
}

/** Accessors `pluck` currently remembers (for tests). @internal */
export const pluckCacheSize = (): number => pluckAccessors.size()

/** vega-scenegraph `shapes.js` `sz`: an item without `size` is a 64px² symbol. */
export const SYMBOL_DEFAULT_SIZE = 64

// --- ranges and pan / zoom (vega-util inrange, clampRange, transform) ---------

/**
 * vega-util `inrange`: whether `value` lies within the span of `range` (its first and last entry, in either
 * order). `left` / `right` choose inclusive (default) or exclusive comparisons for the lower / upper end.
 */
export function inrange(value: unknown, range: readonly unknown[], left?: boolean, right?: boolean): boolean {
  let r0 = range[0] as number
  let r1 = range[range.length - 1] as number
  if (r0 > r1) {
    const t = r0
    r0 = r1
    r1 = t
  }
  const inclusiveLeft = left === undefined || left
  const inclusiveRight = right === undefined || right
  const v = value as number
  return (inclusiveLeft ? r0 <= v : r0 < v) && (inclusiveRight ? v <= r1 : v < r1)
}

/**
 * vega-util `clampRange`: span-preserving clamp. A reversed range is put in order first; a span that fills
 * `[min, max]` yields `[min, max]`; otherwise the range is translated until it sits inside.
 */
export function clampRange(range: readonly number[], min: number, max: number): number[] {
  let lo = range[0] as number
  let hi = range[1] as number
  let span: number
  if (hi < lo) {
    span = hi
    hi = lo
    lo = span
  }
  span = hi - lo
  return span >= max - min
    ? [min, max]
    : [(lo = Math.min(Math.max(lo, min), max - span)), lo + span]
}

/** The maps a scale's domain is seen through to pan and zoom it (log, power, symlog), each with the one that undoes it. */
export type TransformFn = (x: number) => number
type Anchor = number | null | undefined
export const expT = (sign: number): TransformFn => (x) => sign * Math.exp(x)
export const logT = (sign: number): TransformFn => (x) => Math.log(sign * x)
export const symlogT = (c: number): TransformFn => (x) => Math.sign(x) * Math.log1p(Math.abs(x / c))
export const symexpT = (c: number): TransformFn => (x) => Math.sign(x) * Math.expm1(Math.abs(x)) * c
export const powT = (exponent: number): TransformFn => (x) => (x < 0 ? -Math.pow(-x, exponent) : Math.pow(x, exponent))
const coerceNumber: TransformFn = (x) => toNumber(x) ?? 0
const identityT: TransformFn = (x) => x

function pan(domain: readonly number[], delta: number, lift: TransformFn, ground: TransformFn): [number, number] {
  if (!domain.length) error('Domain array must not be empty')
  const d0 = lift(domain[0] as number)
  const d1 = lift(domain[domain.length - 1] as number)
  const dd = (d1 - d0) * delta
  return [ground(d0 - dd), ground(d1 - dd)]
}
export const panLinear = (domain: readonly number[], delta: number): [number, number] => pan(domain, delta, coerceNumber, identityT)
export const panLog = (domain: readonly number[], delta: number): [number, number] => {
  const sign = Math.sign(domain[0] as number)
  return pan(domain, delta, logT(sign), expT(sign))
}
export const panPow = (domain: readonly number[], delta: number, exponent: number): [number, number] => pan(domain, delta, powT(exponent), powT(1 / exponent))
export const panSymlog = (domain: readonly number[], delta: number, constant: number): [number, number] => pan(domain, delta, symlogT(constant), symexpT(constant))

function zoom(domain: readonly number[], anchor: Anchor, scale: number, lift: TransformFn, ground: TransformFn): [number, number] {
  if (!domain.length) error('Domain array must not be empty')
  const d0 = lift(domain[0] as number)
  const d1 = lift(domain[domain.length - 1] as number)
  const da = anchor != null ? lift(anchor) : (d0 + d1) / 2
  return [ground(da + (d0 - da) * scale), ground(da + (d1 - da) * scale)]
}
export const zoomLinear = (domain: readonly number[], anchor: Anchor, scale: number): [number, number] => zoom(domain, anchor, scale, coerceNumber, identityT)
export const zoomLog = (domain: readonly number[], anchor: Anchor, scale: number): [number, number] => {
  const sign = Math.sign(domain[0] as number)
  return zoom(domain, anchor, scale, logT(sign), expT(sign))
}
export const zoomPow = (domain: readonly number[], anchor: Anchor, scale: number, exponent: number): [number, number] => zoom(domain, anchor, scale, powT(exponent), powT(1 / exponent))
export const zoomSymlog = (domain: readonly number[], anchor: Anchor, scale: number, constant: number): [number, number] => zoom(domain, anchor, scale, symlogT(constant), symexpT(constant))

/** The space a scale's interactive pan and zoom work in: `lift` takes a domain value there, `ground` brings it back. */
export interface ScaleSpace { lift: TransformFn; ground: TransformFn }

/**
 * The space Vega-Lite's `bind: "scales"` pans and zooms a scale of `type` in (`panLog` / `panPow` / `panSymlog`, else
 * `panLinear`), for a domain that starts at `d0`: the same lift and ground as those functions, so a move made in it is theirs.
 * `sqrt`, `time` and `utc`, like `linear`, are linear (Vega-Lite maps only `log`, `pow` and `symlog` to their own functions).
 */
export function scaleSpace(type: unknown, d0: number, exponent = 1, constant = 1): ScaleSpace {
  if (type === 'log') {
    const sign = Math.sign(d0)
    return { lift: logT(sign), ground: expT(sign) }
  }
  if (type === 'pow') return { lift: powT(exponent), ground: powT(1 / exponent) }
  if (type === 'symlog') return { lift: symlogT(constant), ground: symexpT(constant) }
  return { lift: coerceNumber, ground: identityT }
}

/** A move of a domain in a scale's space (see `scaleSpace`): vega-util's `pan` and `zoom`, given the space. */
export const panIn = (space: ScaleSpace, domain: readonly number[], delta: number): [number, number] => pan(domain, delta, space.lift, space.ground)
export const zoomIn = (space: ScaleSpace, domain: readonly number[], anchor: Anchor, scale: number): [number, number] => zoom(domain, anchor, scale, space.lift, space.ground)

// --- tuples ------------------------------------------------------------------

/**
 * The data tuples, as vega-dataflow's `isTuple` knows them (vega stamps each with a `Symbol('vega_id')`). Aster keeps no mark on
 * the objects themselves -- nothing a tuple carries shows in a scene, its JSON, a tooltip or what a host is handed -- but holds them
 * here. A dataset's rows, a mark item's datum, a guide part's data, a facet cell's and a group item's datum are tuples; the
 * objects an expression makes, a row's nested objects and the `{}` that `group()` gives when there is none are not. The facades the
 * event loop hands out (`item()`, `group()`) are registered when they are made; the engine's tuples only while a chart whose
 * expressions call `isTuple` is evaluated (see `withTuples`), since nothing else can ask.
 */
const TUPLES = new WeakSet<object>()
let registering = false

/** Run `fn` registering the tuples it makes when `on` (an evaluation of a chart whose expressions call `isTuple`). */
export function withTuples<T>(on: boolean, fn: () => T): T {
  const outer = registering
  registering = on
  try { return fn() } finally { registering = outer }
}

/** Whether the evaluation running now registers the tuples it makes (see `withTuples`). */
export function tuplesRegistering(): boolean {
  return registering
}

/** Register a tuple the engine made (a row, a datum), while registering is on. */
export function markTuple(t: object): void {
  if (registering) TUPLES.add(t)
}

/** Register every row of `rows` as a tuple, while registering is on. */
export function markTuples(rows: readonly unknown[]): void {
  if (!registering) return
  for (const r of rows) if (r !== null && typeof r === 'object') TUPLES.add(r)
}

/** Register a tuple whatever the evaluation (the event loop's item facades, a facet cell's datum). */
export function markTupleAlways(t: object): void {
  TUPLES.add(t)
}

/**
 * On the `mark` of a picked item's facade: the scene node (the mark container, or the group mark for a group item) it stands for,
 * which `intersect()` walks when handed `unit.mark`.
 */
export const MARK_NODE: unique symbol = Symbol.for('aster.markNode') as never

/** The scene node the `mark` of vega's root group item stands for (its root mark): `intersect()` walks the whole scene for it. */
export const ROOT_MARK_NODE: object = Object.freeze({ root: true })

/**
 * Tuple identity across the engine's copies. vega hands every mark item, every transform that writes onto rows (a formula, a
 * stack, a window) and every dataset derived by `source` the very tuple object, so an expression may compare rows by identity --
 * `datum === src`, where an event put an item's `datum` in `src` (vega/reorderable-matrix). The engine copies a row where vega
 * writes onto it, and a mark item's datum is a copy of its row: each such copy records the tuple it stands for (its origin), and
 * the equality operators of the expression language compare two objects by the tuples they stand for (`sameTuple`). An origin
 * outlives an evaluation as long as the rows it was copied from do (the host's rows, the spec's, the rows a kept step made).
 * Recorded only while a chart whose expressions compare two objects is evaluated (see `CompiledChart.comparesTuples`).
 */
const ORIGINS = new WeakMap<object, object>()
let linking = false

/** Run `fn` recording the origin of the copies it makes when `on` (see above). */
export function withTupleOrigins<T>(on: boolean, fn: () => T): T {
  const outer = linking
  linking = on
  try { return fn() } finally { linking = outer }
}

/** A copy of row `r` that stands for the same tuple (see above). */
export function copyTuple<T extends object>(r: T): T {
  const c = { ...r }
  if (linking) ORIGINS.set(c, ORIGINS.get(r) ?? r)
  return c
}

/** A copy of row `r` with more fields (`{...r, ...more}`) that stands for the same tuple: a transform that writes onto it in vega. */
export function copyTupleWith<T extends object>(r: T, more: Record<string, unknown>): T {
  const c = { ...r, ...more }
  if (linking) ORIGINS.set(c, ORIGINS.get(r) ?? r)
  return c
}

/**
 * How many times a row was said to stand for a tuple (`standFor`): the only way the tuple a row already made stands for changes (a
 * copy records its origin when it is made). While this count holds, what was found of the tuples an unwritten array's rows stand for
 * still holds (runtime.ts `TupleHistory`).
 */
let relinks = 0
export const originRelinks = (): number => relinks

/**
 * Say that row `r` stands for the tuple `t` stands for: a host's row equal to the one it replaces, in an array the host's session found
 * equal to the one before (the rows are the same tuples: vega's view keeps them). Recorded only while origins are (see above).
 */
export function standFor(r: object, t: object): void {
  if (linking && r !== t) { ORIGINS.set(r, ORIGINS.get(t) ?? t); relinks++ }
}

/** The row a copy stands for (the first row of the chain of copies it was made by), or the row itself (see above). */
export function tupleOrigin(r: object): object {
  return ORIGINS.get(r) ?? r
}

/** Whether `a` and `b` stand for one tuple: the same object, or copies of one (the expression language's `===` on objects). */
export function sameTuple(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  const ra = ORIGINS.get(a)
  const rb = ORIGINS.get(b)
  return (ra !== undefined || rb !== undefined) && (ra ?? a) === (rb ?? b)
}

/** vega-dataflow `isTuple`: whether the value is a registered tuple. */
export function isTuple(t: unknown): boolean {
  return t !== null && typeof t === 'object' && TUPLES.has(t)
}

/**
 * The store key of a signal declared by a group scope: `<scope id>:<name>`. A scope id is the path of group marks
 * from the root (`name@seq`, each plus `[key]` for a facet partition or a datum index): see `SceneGroup.scopeSignals`.
 */
export const scopedSignalName = (scopeId: string, name: string): string => `${scopeId}:${name}`

/**
 * The store key that says a derived (`update`) signal HOLDS the value in the store: the event loop's dataflow left it as it was while
 * something it reads changed (an operator is evaluated only when a source pulses, and a handler's assignment does not always pulse),
 * so the evaluation must not recompute it from what it reads now. Never a name an expression can read.
 */
export const heldSignalName = (name: string): string => `\u0000held:${name}`

/**
 * A dataset tuple that is a primitive. vega's dynamic loader (a `values` that is a `{signal}`) ingests its rows without keeping the
 * `{data}` wrapper it gives a primitive elsewhere, so the tuple is the number or string itself. The engine's rows are objects: such a
 * tuple is a box with no field of its own (a field read gives `undefined`, as on a primitive) holding the value under this symbol,
 * which object spreads carry along; `tupleDatum` is what vega's `datum` is.
 */
export const PRIMITIVE_TUPLE: unique symbol = Symbol('aster.primitiveTuple')

/** The datum a tuple is: the primitive a box holds, else the tuple itself. */
export function tupleDatum(t: unknown): unknown {
  return t !== null && typeof t === 'object' && PRIMITIVE_TUPLE in t ? (t as { [PRIMITIVE_TUPLE]: unknown })[PRIMITIVE_TUPLE] : t
}

/**
 * Where a group item's content is drawn, relative to the frame around it: vega's renderers translate by `x || 0`, `y || 0` as the
 * item holds them -- the SVG's `translate(x,y)`, the canvas's `translate(x, y)` -- and both drop a translate that is not two finite
 * numbers (an SVG transform that does not parse is no transform; a canvas ignores a non-finite translate). So a group whose x is an
 * infinity, or a string that is not a number, draws its content at the origin of the frame around it, whatever its y.
 */
export function drawnOffset(g: { x?: unknown; y?: unknown }): [number, number] {
  const x = +((g.x || 0) as number)
  const y = +((g.y || 0) as number)
  return Number.isFinite(x) && Number.isFinite(y) ? [x, y] : [0, 0]
}

/**
 * A group's width or height as vega's renderers read it for the frame of what it holds (a clip, the frame a mark's `clip` cuts to):
 * `width || 0` as a number -- a missing or NaN size is 0, a numeric string its number, a negative or infinite size stays one (a
 * canvas clips to a negative box; an SVG `rect` of negative or infinite size draws nothing, so its clip holds nothing). A group that
 * is not an item of a group mark (a guide's, which has no size of its own) is the frame around it: `fallback`.
 */
export function frameSize(g: { width?: unknown; height?: unknown; _scope?: unknown; contentClip?: unknown }, side: 'width' | 'height', fallback: number): number {
  const v = g[side]
  return v === undefined && g._scope !== true && g.contentClip !== true ? fallback : +((v || 0) as number)
}
