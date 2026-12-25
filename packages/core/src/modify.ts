/**
 * The `modify` expression function and vega-dataflow's changeset, for named datasets.
 *
 * vega's `modify(name, insert, remove, toggle, modify, values)` (vega-functions/src/functions/modify.js)
 * queues its edits in a changeset that is pulsed into the dataset's input after the running pass; the
 * edits of one pass share one changeset, and a `toggle` is decided against the dataset as it was BEFORE
 * the pass (so two toggles of one pass see the same state). `planModify` is the call, `applyChangeset`
 * the pulse (vega-dataflow ChangeSet.pulse followed by the collect that keeps the dataset's input).
 *
 * A dataset's input is an array of tuples. vega gives each tuple an id when it is ingested and matches
 * tuples by id; a tuple here is an object and is matched by identity. The rows `data()` returns are copies
 * (the evaluation does not hand out its inputs), so a tuple handed to `remove` that is not one of the
 * dataset's rows is treated as a property pattern, as any plain object is, and one handed to `modify`
 * stands for the first row equal to it.
 */
import { array, DisallowedObjectProperties, isArray, isFunction, isObject } from './util.js'
import { sourceNames } from './pulse.js'
import { ownGet } from './util.js'
import { contentKey } from './random-tape.js'
import { copiedRows } from './limits.js'
import { ingestRows } from './data-format.js'
import type { CompiledData } from './types.js'

type Tuple = Record<string, unknown>

export interface Changeset {
  /** insert tuples */
  add: unknown[]
  /** remove tuples */
  rem: object[]
  /** remove by predicate */
  remp: Array<(t: Tuple) => boolean>
  /** modify tuples */
  mod: Array<{ tuple: Tuple; field: string; value: unknown }>
}

export function newChangeset(): Changeset {
  return { add: [], rem: [], remp: [], mod: [] }
}

/** modify.js `equal`: same value, both NaN, or arrays / objects that agree entry by entry. */
function equal(a: unknown, b: unknown): boolean {
  return a === b || (a !== a && b !== b)
    ? true
    : isArray(a)
      ? isArray(b) && a.length === b.length
        ? equalArray(a, b)
        : false
      : isObject(a) && isObject(b)
        ? equalObject(a as object, b as object)
        : false
}

function equalArray(a: readonly unknown[], b: readonly unknown[]): boolean {
  for (let i = 0, n = a.length; i < n; ++i) {
    if (!equal(a[i], b[i])) return false
  }
  return true
}

function equalObject(a: object, b: object): boolean {
  for (const key in a) {
    if (!Object.hasOwn(a, key)) continue
    if (!equal((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) return false
  }
  return true
}

const removePredicate = (props: object) => (t: Tuple): boolean => equalObject(props, t)

/** The prototypes of the built-in types: a value that is one of them is no data. */
const BUILTIN_PROTOTYPES: ReadonlySet<unknown> = new Set([
  Object.prototype, Array.prototype, Function.prototype, Map.prototype, Set.prototype, WeakMap.prototype, WeakSet.prototype,
  RegExp.prototype, Date.prototype, Error.prototype, Promise.prototype,
])
/** A prototype object: a built-in one, or one whose own `constructor` is a function whose `prototype` it is. */
function isPrototypeObject(v: unknown): boolean {
  if (!v || typeof v !== 'object') return false
  if (BUILTIN_PROTOTYPES.has(v)) return true
  const ctor = Object.hasOwn(v, 'constructor') ? (v as { constructor: unknown }).constructor : undefined
  return typeof ctor === 'function' && (ctor as { prototype?: unknown }).prototype === v
}
/** Plain data: a primitive, an object of no prototype or of a prototype that has none (an object literal's), or an ordinary array. */
function isPlainData(v: unknown): boolean {
  if (v == null || typeof v !== 'object') return true
  const proto = Object.getPrototypeOf(v)
  if (proto === null) return true
  if (Array.isArray(v)) {
    const base = Object.getPrototypeOf(proto)
    return base !== null && Object.getPrototypeOf(base) === null
  }
  return Object.getPrototypeOf(proto) === null
}
function checkValue(v: unknown, label: string, plain: boolean): void {
  if (isFunction(v)) throw new Error(`modify ${label} must be data, not a function`)
  if (isPrototypeObject(v)) throw new Error(`modify ${label} cannot reference prototype objects`)
  if (plain && !isPlainData(v)) throw new Error(`modify ${label} must be plain data`)
}
/** A list is checked itself and element by element (what lies deeper is never called, and never a prototype the edit writes to). */
function checkData(value: unknown, label: string, plain = true): void {
  checkValue(value, label, plain)
  if (isArray(value)) for (const v of value) checkValue(v, label, plain)
}

/**
 * The arguments of a `modify(...)` call, as vega-functions 6.2.2 checks them before anything is edited (and before an edit with
 * nothing to do returns): the rows inserted, removed and toggled, and the tuple modified, are plain data; the values written are no
 * function and no prototype, under a name that is no member of Object.prototype (nor `__proto__`, `then`, `toJSON`, `prototype`).
 */
export function checkModifyArgs(insert: unknown, remove: unknown, toggle: unknown, modifyArg: unknown, values: unknown): void {
  checkData(insert, 'insert argument')
  checkData(remove, 'remove argument')
  checkData(toggle, 'toggle argument')
  if (!modifyArg) return
  checkData(modifyArg, 'parameter')
  if (values === null || values === undefined) return
  for (const key in values as object) {
    if (!Object.hasOwn(values as object, key)) continue
    if (DisallowedObjectProperties.has(key) || key === 'prototype') throw new Error('modify values contain invalid property name')
    checkData((values as Record<string, unknown>)[key], 'values', false)
  }
}

/**
 * Queue one `modify(...)` call into `changes`. `rows` is the dataset's input as of the start of the pass.
 * `changes()` returns the pass's changeset, creating it on first use (the caller schedules its pulse).
 * Returns what the function returns: 0 when there was nothing to do, else 1.
 */
export function planModify(
  rows: readonly Tuple[],
  changes: () => Changeset,
  insert: unknown,
  remove: unknown,
  toggle: unknown,
  modifyArg: unknown,
  values: unknown,
): number {
  if (!(rows.length || insert || toggle)) return 0 // nothing to do!

  const cs = changes()

  if (remove) {
    const predicate = remove === true
      ? () => true
      : isArray(remove) || (isObject(remove) && rows.includes(remove as Tuple))
        ? null
        : removePredicate(remove as object)
    if (predicate) cs.remp.push(predicate)
    else for (const t of array(remove) as object[]) cs.rem.push(t)
  }

  if (insert) {
    for (const t of array(insert)) cs.add.push(t)
  }

  if (toggle) {
    const predicate = removePredicate(toggle as object)
    if (rows.some(predicate)) {
      cs.remp.push(predicate)
    } else {
      // (inserted as `insert` is: a list is its elements, as vega's changeset.insert takes it)
      for (const t of array(toggle)) cs.add.push(t)
    }
  }

  if (modifyArg) {
    // A tuple read back through `data()` is a copy of the row the dataset holds (the evaluation never hands out
    // its inputs), so one that is not a row itself stands for the first row equal to it.
    const target = rows.includes(modifyArg as Tuple) ? (modifyArg as Tuple) : (rows.find((r) => equalObject(modifyArg as object, r)) ?? (modifyArg as Tuple))
    for (const key in values as object) {
      if (!Object.hasOwn(values as object, key)) continue
      const value = (values as Record<string, unknown>)[key]
      cs.mod.push({ tuple: target, field: key, value })
    }
  }

  return 1
}

/** A tuple as vega ingests it: an object as is, a literal wrapped as `{data}`. */
const ingest = (d: unknown): Tuple => (d === Object(d) ? (d as Tuple) : { data: d })

/**
 * The dataset's input after the changeset is pulsed into it: the surviving tuples in their order, then the
 * inserted ones. Returns the new array (a new array even when nothing changed, as the caller replaces the input).
 *
 * vega modifies a tuple in place. Here a modified tuple is written through `writable`, which gives the tuple to
 * write to: the tuple itself when the caller owns it, else the caller's copy of it (a dataset's rows are the
 * spec's or the host's objects, which the engine never writes). The copy takes the tuple's place in the output.
 */
export function applyChangeset(rows: readonly Tuple[], cs: Changeset, writable: (t: Tuple) => Tuple = (t) => t): Tuple[] {
  // flag: 1 resident, -1 resident and to be removed
  const cur = new Map<unknown, number>()
  for (const t of rows) cur.set(t, 1)

  for (const t of cs.rem) cur.set(t, -1)
  for (const f of cs.remp) for (const t of rows) if (f(t)) cur.set(t, -1)

  const added: Tuple[] = []
  for (const raw of cs.add) {
    if (cur.get(raw)) {
      // the tuple already resides in the dataset: flagged for both add and remove, cancel
      cur.set(raw, 1)
    } else {
      added.push(ingest(raw))
    }
  }

  const written = new Map<Tuple, Tuple>()
  for (const m of cs.mod) {
    if ((cur.get(m.tuple) ?? 0) <= 0) continue
    let w = written.get(m.tuple)
    if (w === undefined) written.set(m.tuple, (w = writable(m.tuple)))
    w[m.field] = m.value
  }

  const out: Tuple[] = []
  for (const t of rows) if ((cur.get(t) ?? 0) >= 0) out.push(written.get(t) ?? t)
  for (const t of added) out.push(t)
  return out
}

// --- a signal's modify() in an evaluation ------------------------------------------------------------------------------

type StaticRow = Record<string, unknown>
/** What an evaluation keeps of the rows its signals' edits made (runtime.ts SetDataState). */
export interface StaticModifyState {
  rows: Map<string, StaticRow[]>
  changed: boolean
  caller: string | undefined
  modified?: Map<string, { key: string; ret: number }>
}

/**
 * `ExpressionRuntime.modify` for one evaluation, outside the event loop: a signal's `update` (or `init`) that calls `modify(...)`
 * edits the dataset's input as the view is built, as vega's does on its first pulse (vega-lite 6.5 writes an animation's frame into
 * its selection store so: the first frame is in the store before any tick). The edit is made once per content of its arguments --
 * the fixed point evaluates a signal again when what it reads changes -- and the datasets are built again with it. A dataset whose rows
 * the host gives (`input.data`, the event loop's edits among them) is the host's: the first pulse's edit is behind them. Only a dataset
 * with no source, no url and no format of its own is edited here; `modify` of any other, or from anywhere but a signal, changes nothing.
 */
export function staticModify(chart: { data: readonly CompiledData[] }, state: StaticModifyState, input: { data?: Readonly<Record<string, unknown>> | null }, name: string, insert: unknown, remove: unknown, toggle: unknown, modifyTuple: unknown, values: unknown): number {
  const caller = state.caller
  if (caller === undefined) return 0
  const d = chart.data.find((x) => x.name === name)
  if (d === undefined || sourceNames(d).length > 0 || (d as { url?: unknown }).url != null || d.format != null) return 0
  checkModifyArgs(insert, remove, toggle, modifyTuple, values)
  // (a session hands a dataset its spec's own inline rows as its input: those are not the host's)
  const given = ownGet(input.data, name)
  const hosts = given != null && given !== d.values
  // The host's rows (the event loop's edits handed back, or rows the host set as vega's `view.data(name, rows)` sets them) are what the
  // dataset holds: the edit of the first pulse is behind them, as vega's is. What `modify` answers is vega's (1 when there is anything
  // to do).
  if (hosts) return (Array.isArray(given) && given.length) || insert || toggle ? 1 : 0
  const values0 = Array.isArray(d.values) ? d.values : d.values == null ? [] : null
  if (values0 === null) return 0
  const key = contentKey([name, insert, remove, toggle, modifyTuple, values])
  const done = (state.modified ??= new Map())
  const last = done.get(caller)
  if (last !== undefined && last.key === key) return last.ret
  const base = state.rows.get(name) ?? copiedRows(ingestRows(values0 as StaticRow[], 0, undefined, { dataset: name, source: 'values' }), 'modify')
  let cs: ReturnType<typeof newChangeset> | undefined
  const ret = planModify(base as never, () => (cs ??= newChangeset()), insert, remove, toggle, modifyTuple, values)
  done.set(caller, { key, ret })
  if (cs === undefined) return ret
  const rows = copiedRows(ingestRows(applyChangeset(base as never, cs, (t) => t) as StaticRow[], 0, undefined, { dataset: name, source: 'setdata' }), 'modify')
  if (contentKey(base) !== contentKey(rows) || !state.rows.has(name)) {
    state.rows.set(name, rows)
    state.changed = true
  }
  return ret
}
