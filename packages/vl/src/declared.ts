/**
 * The names the expressions of a compiled Vega spec read, checked against the signals the spec declares.
 *
 * Vega fails to run a spec whose expression reads a name nothing declares ("Unrecognized signal name"), long after the compile that made
 * it; vega-lite compiles it without a word. An expression of the user's own (a filter, a calculate, a condition's `test`, a `{expr}`
 * reference) that names a parameter that does not exist is a mistake the compile can say so about, so it does, naming the expression.
 */
import { nextSolid, prevSolid, tokenize } from './expr-tokens.js'
import { VLCompileError, isObj, keep } from './names.js'
import { isRows } from './rows.js'

type Obj = Record<string, unknown>

/** What a Vega expression may name without a signal: the root signals every view has, the datum / event / item / parent a scope gives (a group's title reads its parent), and vega's constants. */
export const GLOBAL_NAMES: ReadonlySet<string> = new Set([
  'width', 'height', 'padding', 'autosize', 'background', 'datum', 'event', 'item', 'parent',
  'NaN', 'E', 'LN2', 'LN10', 'LOG2E', 'LOG10E', 'PI', 'SQRT1_2', 'SQRT2', 'MIN_VALUE', 'MAX_VALUE',
  // (the keywords the expression grammar reads as literals)
  'null', 'true', 'false',
])

/**
 * The names other than globals that an expression reads, by its text: kept, bounded, so a text is read once (the same text turns up
 * again - in every dataset a filter is repeated in, and in the next compile of a spec being edited).
 */
const NAMES_READ = new Map<string, readonly string[]>()
const NO_NAMES: readonly string[] = []
/** (a longer text is read each time; the texts kept are at most 65536 characters, or 4096 texts: names.ts keep) */
const KEPT_TEXT = 1024

/** `readNames(expr)` without the globals. */
function namesRead(expr: string): readonly string[] {
  let names = NAMES_READ.get(expr)
  if (names !== undefined) return names
  readCount++
  const all = readNames(expr)
  let own: string[] | undefined
  for (const name of all) if (!GLOBAL_NAMES.has(name)) (own ??= []).push(name)
  names = own ?? NO_NAMES
  if (expr.length <= KEPT_TEXT) keep(NAMES_READ, expr, names, 16)
  return names
}

/** How many expression texts have been read (not found among those kept): a test counts the reads a compile makes. */
export function namesReadCount(): number {
  return readCount
}
let readCount = 0
const STRING_LITERAL = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g
const NAME = /[A-Za-z_$][\w$]*/g

/**
 * A `/` of an ASCII text with no string left where vega's lexer may start a regular expression (expr-tokens.ts `regexpAllowed`), or that
 * this does not tell: one not before another `/` or a `*`, after nothing, a punctuator other than `)`, `]` and `}`, the names `typeof`,
 * `in` and `return`, or a run of letters and digits that starts with a digit and holds a letter (`1e3`, `0x1F`: read by the tokens).
 */
const REGEXP_SLASH = /(?:^|[^\w$)\]}\s]|(?<![\w$])(?:typeof|in|return)|\d[\w$]*[A-Za-z_$][\w$]*)\s*\/(?![/*])/

/**
 * The same, for the common expression: no escape, nothing outside ASCII once its strings are gone (each a ` 0 `, a token of the same kind
 * for what is around it), no quote left (a string never closed), and every `/` a division as vega's lexer reads it (no `REGEXP_SLASH`).
 * Its names are found in the text itself, without the tokens; `undefined` where the text is not so plain (readNames reads it).
 */
function readPlainNames(expr: string): string[] | undefined {
  if (expr.includes('\\')) return undefined
  const text = expr.includes('"') || expr.includes("'") ? expr.replace(STRING_LITERAL, ' 0 ') : expr
  // eslint-disable-next-line no-control-regex
  if (/[^\x00-\x7f]/.test(text) || text.includes('"') || text.includes("'") || (text.includes('/') && REGEXP_SLASH.test(text))) return undefined
  const names: string[] = []
  NAME.lastIndex = 0
  for (let m = NAME.exec(text); m !== null; m = NAME.exec(text)) {
    const at = m.index
    // (the name is not the tail of a number such as `1e3`, nor of a longer name)
    const prev = at > 0 ? text.charCodeAt(at - 1) : 32
    if ((prev >= 48 && prev <= 57) || prev === 46) continue
    let b = at - 1
    while (b >= 0 && text.charCodeAt(b) <= 32) b--
    let a = at + m[0].length
    while (a < text.length && text.charCodeAt(a) <= 32) a++
    const before = b >= 0 ? text[b] : ''
    const after = a < text.length ? text[a] : ''
    if (before === '.' || after === '(' || (after === ':' && (before === '{' || before === ','))) continue
    if (after === ')' && before === '(') {
      let c = a + 1
      while (c < text.length && text.charCodeAt(c) <= 32) c++
      if (text[c] === '(') continue
    }
    names.push(m[0])
  }
  return names
}

/** The names an expression reads as signals: not a property (`a.b`), not called (`f(x)`), not an object key (`{k: 1}`), not in a string. */
export function readNames(expr: string): string[] {
  const plain = readPlainNames(expr)
  if (plain !== undefined) return plain
  const names: string[] = []
  const tokens = tokenize(expr)
  // (text with a stray backslash is no expression vega can read: it says so itself, when it parses it)
  if (tokens.some((t) => t.kind === 'punct' && t.raw === '\\')) return names
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!
    if (t.kind !== 'name') continue
    const before = tokens[prevSolid(tokens, i)]?.raw
    const after = tokens[nextSolid(tokens, i)]?.raw
    if (before === '.' || after === '(' || (after === ':' && (before === '{' || before === ','))) continue
    // (a parenthesised callee, `(test)(x)`)
    if (after === ')' && tokens[nextSolid(tokens, nextSolid(tokens, i))]?.raw === '(' && before === '(') continue
    names.push(t.value!)
  }
  return names
}

/** Every signal the spec declares: in a `signals` list of any scope, or as the `signal` a data transform (bin, extent, geojson...) publishes. */
export function declaredSignals(node: unknown, into: Set<string>, inTransform = false): void {
  if (Array.isArray(node)) {
    for (const x of node) declaredSignals(x, into, inTransform)
    return
  }
  if (!isObj(node)) return
  for (const [k, v] of Object.entries(node)) {
    if (k === 'signals' && Array.isArray(v)) for (const s of v) if (isObj(s) && typeof s.name === 'string') into.add(s.name)
    if (k === 'signal' && inTransform && typeof v === 'string') into.add(v)
    if (v !== null && typeof v === 'object' && !isRows(v)) declaredSignals(v, into, k === 'transform')
  }
}

/**
 * Throws a VLCompileError for the first expression of `out` that reads a name no signal of `out` declares.
 *
 * One walk of the spec does both jobs: it collects the declared signals and the non-global names the expressions read (with where they
 * were read), and the first read, in the order the walk met them, whose name nothing declares is the one refused. (The path of an
 * expression is made only for a name that is not a global: most expressions read none.) `scope`, when given, is called on each scope of
 * the spec as the walk enters it - the root, and every group mark of a scope's `marks`, a group before the groups below it: compile.ts
 * checks the names a scope declares there, in the same walk.
 */
export function refuseUndeclaredNames(out: Obj, scope?: (node: Obj, where: string) => void): void {
  const declared = new Set<string>()
  const reads: Array<{ name: string; expr: string; at: Array<string | number> }> = []
  const segs: Array<string | number> = []
  // (the walk lists keys with for-in, which reads their values faster than Object.keys over objects of as many shapes as these; an
  // object of the output inherits Object.prototype, whose keys for-in lists too only once something has added enumerable ones)
  const inherits = Object.keys(Object.prototype).length > 0
  const check = (expr: string): void => {
    for (const name of namesRead(expr)) reads.push({ name, expr, at: segs.slice() })
  }
  // (`scopes`: the node is a scope, or the `marks` of one)
  const walk = (node: unknown, inTransform: boolean, scopes?: boolean): void => {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        const x = node[i]
        segs.push(i)
        walk(x, inTransform, scopes && isObj(x) && x.type === 'group')
        segs.pop()
      }
      return
    }
    if (!isObj(node)) return
    if (scopes) scope!(node, node === out ? 'spec' : typeof node.name === 'string' ? `group "${node.name}"` : 'group')
    for (const k in node) {
      if (inherits && !Object.hasOwn(node, k)) continue
      const v = node[k]
      if (k === 'signals' && Array.isArray(v)) for (const sig of v) if (isObj(sig) && typeof sig.name === 'string') declared.add(sig.name)
      if (k === 'signal' && inTransform && typeof v === 'string') declared.add(v)
      segs.push(k)
      if (typeof v === 'string') {
        // (the `signal` of a data transform names the signal it publishes; an `expr` is a filter's or a formula's)
        if ((k === 'signal' && !inTransform) || k === 'expr' || k === 'test' || k === 'update' || k === 'init') check(v)
      } else if (k === 'filter' && Array.isArray(v) && typeof node.type === 'string') {
        // (the filters of an event stream)
        for (let i = 0; i < v.length; i++) {
          const f = v[i]
          if (typeof f === 'string') check(f)
          else declaredSignals(f, declared)
        }
      } else if (k === 'value' || k === 'default' || k === 'keyvals') {
        // (a literal: `{expr: ...}` here is data a transform or a signal holds, as vega-lite writes it; a signal it declares still counts)
        if (v !== null && typeof v === 'object' && !isRows(v)) declaredSignals(v, declared)
      } else if (v !== null && typeof v === 'object' && !isRows(v)) walk(v, k === 'transform', scopes && k === 'marks' && Array.isArray(v))
      segs.pop()
    }
  }
  walk(out, false, !!scope)
  for (const r of reads) {
    if (declared.has(r.name)) continue
    let where = ''
    for (const x of r.at) where = typeof x === 'number' ? `${where}[${x}]` : where === '' ? x : `${where}.${x}`
    throw new VLCompileError(`${where}: the expression ${JSON.stringify(r.expr)} reads "${r.name}", which no parameter or signal declares (declare it in \`params\`)`)
  }
}
