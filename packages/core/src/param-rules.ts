/**
 * The shape of the parameters a transform is written with, and the refusals a spec author sees when one is wrong. A
 * transform is checked as written, before its signals are evaluated: that is where a list given as a plain value, a
 * missing required parameter or a force that is not one of the known kinds is refused, in the order the transform
 * lists its parameters.
 *
 * Fixed by the observable behaviour: which parameter is reported first (definition order), the wording of each message,
 * and that a LITERAL scalar for a list parameter is refused while a signal that evaluates to a scalar is not.
 */

import { writtenTypeOf } from './transform-names.js'
import { transformParams } from './transform-params.js'

type Params = Record<string, unknown>

/** A value as it is quoted in a message: JSON for strings and objects, the bare value otherwise. */
function quoted(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((e) => (e === null ? 'null' : quoted(e)))}]`
  if ((v !== null && typeof v === 'object') || typeof v === 'string') return JSON.stringify(v).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')
  return String(v)
}

const isSignal = (v: unknown): boolean => v !== null && typeof v === 'object' && !!(v as { signal?: unknown }).signal

function checkKinds(list: readonly unknown[], kinds: ReadonlyArray<Readonly<Record<string, string>>>): void {
  for (const item of list) {
    const matches = kinds.some((kind) => Object.keys(kind).every((key) => (item as Params)[key] === kind[key]))
    if (!matches) throw new Error('Unsupported parameter: ' + quoted(item))
  }
}

/** The transforms whose parameters are checked as written (their definitions in transform-params.ts say which are lists). */
const CHECKED: ReadonlySet<unknown> = new Set(['kde2d', 'contour', 'isocontour', 'force'])

/**
 * Refuses the first parameter (in definition order) that is missing though required, or that is a list given as
 * something else, or a list member of no known kind. `t` is the transform as written; only the transforms in `CHECKED` are.
 */
export function checkParams(t: Params): void {
  if (!CHECKED.has(t.type)) return
  for (const rule of transformParams(t.type)) {
    // (a force's `as` is a list of the field names it writes, never checked as written)
    if (rule.name === 'as') continue
    const value = t[rule.name]
    if (value === undefined) {
      if (rule.required) throw new Error(`Missing required ${JSON.stringify(writtenTypeOf(t))} parameter: ${JSON.stringify(rule.name)}`)
      continue
    }
    if (rule.sub) {
      if (!Array.isArray(value)) throw new Error('Expected an array of sub-parameters. Instead: ' + quoted(value))
      checkKinds(value, rule.sub.map((k) => k.key))
    } else if (rule.list && !isSignal(value) && !Array.isArray(value)) {
      throw new TypeError(value === null ? "Cannot read properties of null (reading 'map')" : 'value.map is not a function')
    }
  }
}
