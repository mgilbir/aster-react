/**
 * Development only: a warning when the rows a chart was given are changed in place between two evaluations.
 *
 * The rows a chart is given (a spec's inline `values` and `datasets`, the host's `data`, `dataChanges`, a stream's inputs) are the
 * caller's, and they are treated as immutable: a chart compares them by identity, so a row edited, replaced, added or removed in the
 * array it already has is seen only by what happens to evaluate again -- the chart can end up inconsistent, as vega's can. To change
 * the data, pass a new array, or say what changed (`dataChanges`, a stream's `append` / `data`).
 *
 * Every chart (a session, and the React shells over it) keeps a watch: for each top-level dataset, a fingerprint of a bounded,
 * deterministic sample of its rows (at most SAMPLE_ROWS rows, evenly spaced, first and last included; at most SAMPLE_FIELDS own
 * fields of each) and the array's length. When the chart evaluates or renders again with the very same array, a changed fingerprint
 * means the array was changed in place: one warning per chart and dataset, through the chart's logger. A dataset named in that
 * evaluation's change description (`dataChanges`, `dataPulse`, `changedDatasets`) is expected to have changed: its fingerprint is
 * taken again. A field that is a getter is not called (its presence is fingerprinted, not its value); a Proxy row is read through its
 * `ownKeys` and `getOwnPropertyDescriptor` traps, never `get`. The cost is O(sample) per dataset, not O(rows), and a change outside
 * the sample (in a field past the first SAMPLE_FIELDS, or a row between the sampled ones, of an array of the same length) is not seen.
 *
 * None of this exists in a production build. Every caller is written
 *
 *   try { if (process.env.NODE_ENV !== 'production') check() } catch (e) { if (typeof process !== 'undefined') throw e }
 *
 * - Bundlers replace `process.env.NODE_ENV` in development as in production (Vite's dev server and builds, webpack, esbuild's
 *   `define`), so in a development bundle the check runs even though the page has no `process` object; it must not be gated on
 *   `typeof process`, which is false there (an earlier form was, and never ran under Vite).
 * - In a production bundle the test folds to `false` and the whole statement to nothing: the calls, this module and its strings
 *   are removed (scripts/check-bundle-shaking.mjs asserts it for every documented import pattern). Rollup is the exception when it
 *   writes a classic script or runs without a minifier: it keeps any call written inside a `try` (its try/catch deoptimization),
 *   so this module stays in the bundle as dead code behind a `false` guard. No guard both runs under Vite's dev server and leaves
 *   Rollup nothing to keep: a `typeof process` test is false there, and the plain test throws where there is no `process`.
 * - Imported unbundled (ES modules from a CDN) there is no `process`: reading it throws a ReferenceError, caught there, so nothing
 *   is checked. Wherever `process` exists (Node, tests) an error of the check itself is rethrown, not hidden.
 * scripts/dev-warning-bundlers.test.mjs bundles a real app with the published dist in esbuild's and Vite's development modes and
 * runs it in a window with no `process`.
 */

import { consoleLogger, type Logger } from './logger.js'
import { dataInputOf, specList, valuesSignal } from './spec-structure.js'
import { ownGet } from './util.js'

const SAMPLE_ROWS = 16
const SAMPLE_FIELDS = 8

/** A field that is a getter: fingerprinted as present, never called. */
const ACCESSOR = Symbol('accessor')

interface Print {
  rows: readonly unknown[]
  length: number
  /** per sampled row: its index, the row, its first fields and their values */
  picks: Pick[]
}

/**
 * A sampled row: its index, the row, and its first fields and their values (a getter is present, never called). A row that was frozen
 * when it was picked can never hold anything else (freezing cannot be undone): it is never read again, and its fields are read only
 * if a print of it is compared with one made before it was frozen (`fieldsOf`).
 */
interface Pick {
  at: number
  row: unknown
  frozen: boolean
  fields: string[] | undefined
  values: unknown[] | undefined
}

/**
 * The print of `rows`. A pick of `before` (an earlier print) at the same index whose row is the very object it was and prints as it
 * did is that pick, not a new one: the print is the same, read field by field as a new one is, and an array that grew by a few rows
 * (a stream's flush) allocates only the picks that moved.
 */
function printOf(rows: readonly unknown[], before?: Print): Print {
  const n = rows.length
  const picks: Pick[] = []
  const count = Math.min(n, SAMPLE_ROWS)
  const old = before?.picks
  let j = 0
  let last = -1
  for (let k = 0; k < count; k++) {
    const at = count === 1 ? 0 : Math.round((k * (n - 1)) / (count - 1))
    if (at === last) continue
    last = at
    const row = rows[at]
    // (the picks of a print are in index order: the one at `at`, if any, is at or after the last one looked at)
    if (old !== undefined) while (j < old.length && old[j]!.at < at) j++
    const p = old !== undefined && j < old.length && old[j]!.at === at ? old[j]! : undefined
    picks.push(p !== undefined && Object.is(row, p.row) && printsAsBefore(p, row) ? p : pickOf(at, row))
  }
  return { rows, length: n, picks }
}

/** A row's pick (see `Pick`): a frozen row's fields are read when they are first needed, which reads what they are now. */
function pickOf(at: number, row: unknown): Pick {
  if (row !== null && typeof row === 'object' && Object.isFrozen(row)) return { at, row, frozen: true, fields: undefined, values: undefined }
  const p: Pick = { at, row, frozen: false, fields: undefined, values: undefined }
  fieldsOf(p)
  return p
}

/** The fields of a pick and their values, read from its row as it is now (once: a pick that is not frozen reads them when made). */
function fieldsOf(p: Pick): { fields: string[]; values: unknown[] } {
  if (p.fields === undefined || p.values === undefined) {
    const fields: string[] = []
    const values: unknown[] = []
    const row = p.row
    if (row !== null && typeof row === 'object') {
      for (const f of Object.keys(row)) {
        if (fields.length === SAMPLE_FIELDS) break
        const d = Object.getOwnPropertyDescriptor(row, f)
        fields.push(f)
        values.push(d === undefined ? undefined : 'value' in d ? d.value : ACCESSOR)
      }
    }
    p.fields = fields
    p.values = values
  }
  return p as { fields: string[]; values: unknown[] }
}

/**
 * Whether `row` (the very row of pick `p`) holds the fields and values `p` read from it: what `pickOf` would read now, read as it
 * reads. A row frozen when it was picked does.
 */
function printsAsBefore(p: Pick, row: unknown): boolean {
  if (p.frozen || row === null || typeof row !== 'object') return true
  const { fields, values } = fieldsOf(p)
  const keys = Object.keys(row)
  const n = Math.min(keys.length, SAMPLE_FIELDS)
  if (n !== fields.length) return false
  for (let j = 0; j < n; j++) {
    const f = keys[j]!
    if (f !== fields[j]) return false
    const d = Object.getOwnPropertyDescriptor(row, f)
    if (!Object.is(d === undefined ? undefined : 'value' in d ? d.value : ACCESSOR, values[j])) return false
  }
  return true
}

/** Whether print `b`, made after `a`, prints as `a` does. */
function samePrint(a: Print, b: Print): boolean {
  if (a.length !== b.length || a.picks.length !== b.picks.length) return false
  for (let i = 0; i < a.picks.length; i++) {
    const p = a.picks[i]!
    const q = b.picks[i]!
    if (p.at !== q.at || !Object.is(p.row, q.row)) return false
    // (the same pick; or a row frozen when `a` picked it, which `b` picked later: it holds what it held)
    if (p === q || p.frozen) continue
    const x = fieldsOf(p)
    const y = fieldsOf(q)
    if (x.fields.length !== y.fields.length) return false
    for (let j = 0; j < x.fields.length; j++) if (x.fields[j] !== y.fields[j] || !Object.is(x.values[j], y.values[j])) return false
  }
  return true
}

/**
 * Whether `rows`, the array `before` was made of, still prints as `before` does: as long, and each sampled row the very object it was,
 * holding the same fields with the same values -- `samePrint (before, printOf (rows))` without making the print. The common case of a
 * flush of a stream or a render with the same array (nothing changed): nothing is allocated but the descriptor of each field read.
 */
function unchangedSince(before: Print, rows: readonly unknown[]): boolean {
  if (before.length !== rows.length) return false
  for (const p of before.picks) {
    const row = rows[p.at]
    if (!Object.is(row, p.row) || !printsAsBefore(p, row)) return false
  }
  return true
}

/**
 * Whether a sampled row of `before` that `rows` (a new array) holds at the same index -- the very row object -- holds other values
 * now: rows changed in place and handed back in a new array (`rows[3].v = 3; setData([...rows])`), which the diff takes for unchanged
 * rows (the same objects) as it takes the same array.
 */
function rowsChangedInPlace(before: Print, rows: readonly unknown[]): boolean {
  // (field by field, as `pickOf` reads them, without making a print: this runs on every evaluation given a new array)
  for (const p of before.picks) if (rows[p.at] === p.row && !printsAsBefore(p, p.row)) return true
  return false
}

interface Watch {
  prints: Map<string, Print>
  warned: Set<string>
}

/** The watch of a chart, by the object that owns it (a session; a React chart shares one between its sessions). */
const WATCHES = new WeakMap<object, Watch>()

function watchOf(owner: object): Watch {
  let w = WATCHES.get(owner)
  if (w === undefined) WATCHES.set(owner, (w = { prints: new Map(), warned: new Set() }))
  return w
}

/** Internal plumbing (`@aster-charts/core/internal`, not public API): make `to` keep its fingerprints in `from`'s watch: two sessions of one chart warn once between them. */
export function shareRowWatch(from: object, to: object): void {
  WATCHES.set(to, watchOf(from))
}

/** The arrays a Vega-Lite compile copied the user's rows from (registered by `@aster-charts/vl`): a compiled array stands for them. */
const ORIGINS_KEY = Symbol.for('@aster-charts/row-origins')
const originOf = (rows: readonly unknown[]): { rows: readonly unknown[]; vl: boolean } => {
  const origins = (globalThis as { [ORIGINS_KEY]?: WeakMap<object, readonly unknown[]> })[ORIGINS_KEY]
  const origin = origins?.get(rows)
  return origin === undefined ? { rows, vl: false } : { rows: origin, vl: true }
}

/** What an evaluation is given: the host's rows and its description of what changed. */
export interface RowWatchInput {
  data?: Record<string, unknown> | null
  dataChanges?: Record<string, unknown> | null
  dataPulse?: Record<string, unknown> | ReadonlyMap<string, unknown> | null
  changedDatasets?: readonly string[] | null
  logger?: Logger
}

/**
 * Internal plumbing (`@aster-charts/core/internal`, not public API): compare the rows `spec` and `input` give a chart with the ones it was given last (see the module comment), warn once
 * per dataset whose array was changed in place, and keep the new fingerprints. Called only behind a development-build check.
 */
export function checkChartRows(owner: object, spec: unknown, input: RowWatchInput): void {
  const w = watchOf(owner)
  const hinted = new Set<string>(input.changedDatasets ?? [])
  for (const k of Object.keys(input.dataChanges ?? {})) hinted.add(k)
  const pulse = input.dataPulse
  if (pulse instanceof Map) for (const k of pulse.keys()) hinted.add(k)
  else if (pulse) for (const k of Object.keys(pulse)) hinted.add(k)
  const host = input.data ?? undefined
  const seen = new Set<string>()
  const look = (name: string, rows: unknown): void => {
    if (!Array.isArray(rows) || seen.has(name)) return
    seen.add(name)
    const { rows: arr, vl } = originOf(rows)
    const prev = w.prints.get(name)
    // (the same array, printing as it did: nothing to keep, nothing to say)
    if (prev !== undefined && prev.rows === arr && unchangedSince(prev, arr)) return
    const next = printOf(arr, prev)
    w.prints.set(name, next)
    if (prev === undefined || hinted.has(name) || w.warned.has(name)) return
    if (prev.rows === arr ? samePrint(prev, next) : !rowsChangedInPlace(prev, arr)) return
    w.warned.add(name)
    const what = vl ? 'the inline `data.values` (or `datasets` entry) of the Vega-Lite spec' : `dataset "${name}"`
    ;(input.logger ?? consoleLogger).warn(
      `[aster] the rows of ${what} were changed in place since the last render (the same array, with rows edited, replaced, added or removed). ` +
      'A chart treats the rows it is given as immutable: only what evaluates again sees such a change, so the chart can be inconsistent. ' +
      'A row object edited and handed back in a new array is changed in place too. ' +
      `Pass a new array instead, or describe the change with \`dataChanges\` (a stream: \`push\` an \`append\` or a \`data\` snapshot). Dataset: "${name}".`,
    )
  }
  const spec_ = spec as { data?: unknown } | null
  for (const d of specList(spec_?.data)) {
    if (!d || typeof d !== 'object') continue
    const def = d as { name?: unknown; values?: unknown; url?: unknown; source?: unknown }
    if (typeof def.name !== 'string' || dataInputOf(def) === 'source') continue
    const given = host ? ownGet(host as Record<string, unknown>, def.name) : undefined
    look(def.name, given !== undefined ? given : valuesSignal(def.values) === undefined ? def.values : undefined)
  }
  if (host) for (const [name, rows] of Object.entries(host)) look(name, rows)
}
