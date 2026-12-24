/**
 * What vega-lite does with a mark-def property it reads only on some mark types (ignored-table.ts, generated from vega-lite by
 * scripts/ignored-table.mjs): per mark type, the properties it ignores on every chart, and those it writes as they are into the mark's
 * encoding (base.ts markDefProperties). Decoded a mark type at a time, the first time it is asked for.
 */
import { MARKS, IGNORED, FORWARDED } from './ignored-table.js'

/** Per mark type, what the tables give it, decoded the first time it is asked for (a chart asks for its own marks' alone). */
const decoded = new Map<string, readonly [ReadonlySet<string>, readonly string[]]>()

function of(mark: string): readonly [ReadonlySet<string>, readonly string[]] {
  let e = decoded.get(mark)
  if (e === undefined) {
    const bit = MARKS.split(' ').indexOf(mark)
    // (`prop:mask`, the mask in base 36: bit i the i-th of MARKS. A type the table does not hold has none)
    const pick = (words: string): string[] => (bit < 0 ? [] : words.split(' ').filter((w) => (parseInt(w.slice(w.indexOf(':') + 1), 36) >> bit) & 1).map((w) => w.slice(0, w.indexOf(':'))))
    decoded.set(mark, (e = [new Set(pick(IGNORED)), pick(FORWARDED)]))
  }
  return e
}

/** The mark-def properties vega-lite ignores on every chart of mark type `mark` (none for a type the table does not hold). */
export function ignoredMarkProps(mark: string): ReadonlySet<string> {
  return of(mark)[0]
}

/** The mark-def properties vega-lite writes as they are into the encoding of mark type `mark`. */
export function forwardedMarkProps(mark: string): readonly string[] {
  return of(mark)[1]
}
