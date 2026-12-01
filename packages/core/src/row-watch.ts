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

/**
 * A print, kept in one flat list (`cells`) that is written again in place when the dataset's print is taken again. A stream's every
 * flush prints again the dataset it appended to: a print made of an object and two lists per sampled row cost about as much again as
 * reading the rows (evaluation-cost.test.ts counts it); this one allocates nothing per sampled row but what reading it does.
 */
interface Print {
  rows: readonly unknown[]
  length: number
  /** sampled rows */
  picks: number
  /**
   * `STRIDE` cells per sampled row: its index, the row, the number of fields read (`FROZEN` for a row frozen when it was picked: it
   * can never hold anything else, freezing cannot be undone, so it is never read), then each field and its value (a getter is
   * `ACCESSOR`, never called).
   */
  cells: unknown[]
}

const STRIDE = 3 + 2 * SAMPLE_FIELDS
const FROZEN = -1

/**
 * Take the print of `rows` into `into` (made when there is none): as long as it is, and at most SAMPLE_ROWS rows, evenly spaced, first
 * and last included, with at most SAMPLE_FIELDS of each one's own fields as they are now.
 */
function printInto(into: Print | undefined, rows: readonly unknown[]): Print {
  const n = rows.length
  const p = into ?? { rows, length: n, picks: 0, cells: new Array<unknown>(SAMPLE_ROWS * STRIDE).fill(0) }
  p.rows = rows
  p.length = n
  const cells = p.cells
  const count = Math.min(n, SAMPLE_ROWS)
  let picks = 0
  let last = -1
  for (let k = 0; k < count; k++) {
    const at = count === 1 ? 0 : Math.round((k * (n - 1)) / (count - 1))
    if (at === last) continue
    last = at
    const row = rows[at]
    const c = picks++ * STRIDE
    // (the fields the cells held before past the ones read now are let go: a print keeps no value the rows no longer hold)
    const before = cells[c + 2] as number
    let m = 0
    cells[c] = at
    cells[c + 1] = row
    if (row !== null && typeof row === 'object') {
      if (Object.isFrozen(row)) m = FROZEN
      else {
        const keys = Object.keys(row)
        m = Math.min(keys.length, SAMPLE_FIELDS)
        for (let j = 0; j < m; j++) {
          const d = Object.getOwnPropertyDescriptor(row, keys[j]!)
          cells[c + 3 + 2 * j] = keys[j]
          cells[c + 4 + 2 * j] = d === undefined ? undefined : 'value' in d ? d.value : ACCESSOR
        }
      }
    }
    cells[c + 2] = m
    if (before > m) cells.fill(undefined, c + 3 + 2 * Math.max(m, 0), c + 3 + 2 * before)
  }
  // (and the rows sampled before past the ones sampled now)
  for (let c = picks * STRIDE; c < p.picks * STRIDE; c += STRIDE) {
    cells.fill(undefined, c + 1, c + STRIDE)
    cells[c + 2] = 0
  }
  p.picks = picks
  return p
}

/**
 * Whether `row` (the very row of the pick at cell `c` of `cells`) holds the fields and values the pick read from it: what `printInto`
 * would read now, read as it reads. A row frozen when it was picked does; so does a value that is no object (it is compared as itself).
 */
function printsAsBefore(cells: unknown[], c: number, row: unknown): boolean {
  const m = cells[c + 2] as number
  if (m === FROZEN || row === null || typeof row !== 'object') return true
  const keys = Object.keys(row)
  if ((keys.length < SAMPLE_FIELDS ? keys.length : SAMPLE_FIELDS) !== m) return false
  for (let j = 0, at = c + 3; j < m; j++, at += 2) {
    const f = keys[j]!
    if (f !== cells[at]) return false
    const d = Object.getOwnPropertyDescriptor(row, f)
    const v = d === undefined ? undefined : 'value' in d ? d.value : ACCESSOR
    const was = cells[at + 1]
    // (Object.is, written out: NaN is itself, -0 is not 0)
    if (v === was ? v === 0 && 1 / (v as number) !== 1 / (was as number) : v === v || was === was) return false
  }
  return true
}

/**
 * Whether `rows`, the array `before` was made of, still prints as `before` does: as long (so sampled at the same indices), and each
 * sampled row the very object it was, holding the same fields with the same values. The common case of a flush of a stream or a render
 * with the same array (nothing changed): nothing is allocated but the keys and the descriptor of each field read.
 */
function unchangedSince(before: Print, rows: readonly unknown[]): boolean {
  if (before.length !== rows.length) return false
  const cells = before.cells
  for (let i = 0, c = 0; i < before.picks; i++, c += STRIDE) {
    const row = rows[cells[c] as number]
    const was = cells[c + 1]
    // (Object.is, written out)
    if (row === was ? row === 0 && 1 / (row as number) !== 1 / (was as number) : row === row || was === was) return false
    if (!printsAsBefore(cells, c, row)) return false
  }
  return true
}

/**
 * Whether a sampled row of `before` that `rows` (a new array) holds at the same index -- the very row object -- holds other values
 * now: rows changed in place and handed back in a new array (`rows[3].v = 3; setData([...rows])`), which the diff takes for unchanged
 * rows (the same objects) as it takes the same array.
 */
function rowsChangedInPlace(before: Print, rows: readonly unknown[]): boolean {
  const cells = before.cells
  for (let i = 0, c = 0; i < before.picks; i++, c += STRIDE) {
    const row = cells[c + 1]
    if (rows[cells[c] as number] === row && !printsAsBefore(cells, c, row)) return true
  }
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

/** What an evaluation is given: the host's rows and its description of what changed. */
export interface RowWatchInput {
  data?: Record<string, unknown> | null
  dataChanges?: Record<string, unknown> | null
  dataPulse?: Record<string, unknown> | ReadonlyMap<string, unknown> | null
  changedDatasets?: readonly string[] | null
  logger?: Logger
}

/** The datasets the evaluation's change description names: they are expected to have changed. */
function hintedOf(input: RowWatchInput): Set<string> {
  const hinted = new Set<string>(input.changedDatasets ?? [])
  for (const k of Object.keys(input.dataChanges ?? {})) hinted.add(k)
  const pulse = input.dataPulse
  if (pulse instanceof Map) for (const k of pulse.keys()) hinted.add(k)
  else if (pulse) for (const k of Object.keys(pulse)) hinted.add(k)
  return hinted
}

/**
 * Look at the rows `rows` give dataset `name` (see `checkChartRows`): compare them with the print taken last, warn once if they were
 * changed in place, and take the print again when they print otherwise.
 */
function look(w: Watch, seen: Set<string>, hinted: Set<string>, input: RowWatchInput, name: string, rows: unknown): void {
  if (!Array.isArray(rows) || seen.has(name)) return
  seen.add(name)
  const origin = (globalThis as { [ORIGINS_KEY]?: WeakMap<object, readonly unknown[]> })[ORIGINS_KEY]?.get(rows)
  const arr = origin ?? rows
  const prev = w.prints.get(name)
  if (prev === undefined) {
    w.prints.set(name, printInto(undefined, arr))
    return
  }
  const same = prev.rows === arr
  // (the same array, printing as it did: nothing to keep, nothing to say)
  if (same && unchangedSince(prev, arr)) return
  // (the same array printing otherwise was changed in place; a new one was if a sampled row it still holds at its place was. Asked
  // of the print before, which is then taken again in its place)
  const changed = !w.warned.has(name) && !hinted.has(name) && (same || rowsChangedInPlace(prev, arr))
  printInto(prev, arr)
  if (!changed) return
  w.warned.add(name)
  const what = origin !== undefined ? 'the inline `data.values` (or `datasets` entry) of the Vega-Lite spec' : `dataset "${name}"`
  ;(input.logger ?? consoleLogger).warn(
    `[aster] the rows of ${what} were changed in place since the last render (the same array, with rows edited, replaced, added or removed). ` +
    'A chart treats the rows it is given as immutable: only what evaluates again sees such a change, so the chart can be inconsistent. ' +
    'A row object edited and handed back in a new array is changed in place too. ' +
    `Pass a new array instead, or describe the change with \`dataChanges\` (a stream: \`push\` an \`append\` or a \`data\` snapshot). Dataset: "${name}".`,
  )
}

/**
 * Internal plumbing (`@aster-charts/core/internal`, not public API): compare the rows `spec` and `input` give a chart with the ones it was given last (see the module comment), warn once
 * per dataset whose array was changed in place, and keep the new fingerprints. Called only behind a development-build check.
 */
export function checkChartRows(owner: object, spec: unknown, input: RowWatchInput): void {
  const w = watchOf(owner)
  const hinted = hintedOf(input)
  const host = input.data ?? undefined
  const seen = new Set<string>()
  const spec_ = spec as { data?: unknown } | null
  for (const d of specList(spec_?.data)) {
    if (!d || typeof d !== 'object') continue
    const def = d as { name?: unknown; values?: unknown; url?: unknown; source?: unknown }
    if (typeof def.name !== 'string' || dataInputOf(def) === 'source') continue
    const given = host ? ownGet(host as Record<string, unknown>, def.name) : undefined
    look(w, seen, hinted, input, def.name, given !== undefined ? given : valuesSignal(def.values) === undefined ? def.values : undefined)
  }
  if (host) for (const [name, rows] of Object.entries(host)) look(w, seen, hinted, input, name, rows)
}
