// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'
import { GLOBAL_NAMES, declaredSignals, readNames, refuseUndeclaredNames } from '../src/declared.js'
import { isRows } from '../src/rows.js'
import { prevSolid, nextSolid, tokenize } from '../src/expr-tokens.js'
import { compile } from '../src/index.js'
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

/** The texts the tokenizer was asked for (readNames' tokens, when its plain path cannot read the text). */
const tokenized = vi.hoisted(() => ({ count: 0 }))
vi.mock('../src/expr-tokens.js', async (importOriginal) => {
  const m = await importOriginal<typeof import('../src/expr-tokens.js')>()
  return { ...m, tokenize: (text: string) => { tokenized.count++; return m.tokenize(text) } }
})

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v)

/** The check as it was written before the two jobs shared one walk: the signals are collected by a walk of their own, the first time a non-global name is read. */
function reference(out: Obj): string | undefined {
  let declared: Set<string> | undefined
  let message: string | undefined
  const check = (expr: string, where: string): void => {
    if (message !== undefined) return
    for (const name of readNames(expr)) {
      if (GLOBAL_NAMES.has(name)) continue
      if (declared === undefined) declaredSignals(out, (declared = new Set<string>()))
      if (declared.has(name)) continue
      message = `${where}: the expression ${JSON.stringify(expr)} reads "${name}", which no parameter or signal declares (declare it in \`params\`)`
      return
    }
  }
  const walk = (node: unknown, path: string, inTransform: boolean): void => {
    if (message !== undefined) return
    if (Array.isArray(node)) { node.forEach((x, i) => walk(x, `${path}[${i}]`, inTransform)); return }
    if (!isObj(node)) return
    for (const [k, v] of Object.entries(node)) {
      const at = path === '' ? k : `${path}.${k}`
      if (typeof v === 'string') {
        if ((k === 'signal' && !inTransform) || k === 'expr' || k === 'test' || k === 'update' || k === 'init') check(v, at)
      } else if (k === 'filter' && Array.isArray(v) && typeof node.type === 'string') {
        for (const f of v) if (typeof f === 'string') check(f, at)
      } else if (k === 'value' || k === 'default' || k === 'keyvals') {
        // a literal
      } else if (v !== null && typeof v === 'object' && !isRows(v)) walk(v, at, k === 'transform')
    }
  }
  walk(out, '', false)
  return message
}

function lcg(seed: number): () => number {
  let s = seed >>> 0
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296)
}

const KEYS = ['signals', 'transform', 'signal', 'expr', 'test', 'update', 'init', 'filter', 'value', 'default', 'keyvals', 'marks', 'encode', 'type', 'data', 'scales', 'layout', 'on']
const EXPRS = ['datum.x > 1', 'width * 2', 'foo + 1', 'bar', 'datum.a === "x"', 'sel ? foo : 0', 'f(x)', '{k: foo}', 'a.b + baz', 'x / 2', '"foo" + bar', '1e3 + qux', 'datum["foo"]', 'height']
const NAMES = ['foo', 'bar', 'sel', 'baz', 'x', 'qux']

function generate(rnd: () => number, depth: number): unknown {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!
  const r = rnd()
  if (depth <= 0 || r < 0.18) return rnd() < 0.5 ? pick(EXPRS) : pick(NAMES)
  if (r < 0.4) return Array.from({ length: Math.floor(rnd() * 4) }, () => generate(rnd, depth - 1))
  const o: Obj = {}
  for (let i = 0, n = 1 + Math.floor(rnd() * 5); i < n; i++) {
    const k = pick(KEYS)
    if (k === 'signals') o[k] = Array.from({ length: Math.floor(rnd() * 3) }, () => ({ name: pick(NAMES), value: 0 }))
    else if (k === 'type') o[k] = pick(['bin', 'filter', 'extent', 'timer'])
    else if (k === 'signal') o[k] = rnd() < 0.6 ? pick(NAMES) : generate(rnd, depth - 1)
    else o[k] = generate(rnd, depth - 1)
  }
  return o
}

describe('the check that an expression reads only declared names', () => {
  it('refuses, with the same words, the expression the two-walk version refused, and nothing else, over generated specs', () => {
    const rnd = lcg(20261126)
    let refused = 0
    for (let n = 0; n < 3000; n++) {
      const spec = generate(rnd, 4) as Obj
      if (!isObj(spec)) continue
      const want = reference(spec)
      let got: string | undefined
      try { refuseUndeclaredNames(spec) } catch (e) { got = (e as Error).message.replace(/^\[aster\/vl\] /, '') }
      expect(got, JSON.stringify(spec)).toBe(want)
      if (want !== undefined) refused++
    }
    // (the generator reaches both outcomes often enough for the comparison to mean something)
    expect(refused).toBeGreaterThan(150)
  })
})

/** readNames read by the tokens alone (declared.ts readNames without its plain path): what the plain path must agree with. */
function namesByTokens(expr: string): string[] {
  const names: string[] = []
  const tokens = tokenize(expr)
  if (tokens.some((t) => t.kind === 'punct' && t.raw === '\\')) return names
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!
    if (t.kind !== 'name') continue
    const before = tokens[prevSolid(tokens, i)]?.raw
    const after = tokens[nextSolid(tokens, i)]?.raw
    if (before === '.' || after === '(' || (after === ':' && (before === '{' || before === ','))) continue
    if (after === ')' && tokens[nextSolid(tokens, nextSolid(tokens, i))]?.raw === '(' && before === '(') continue
    names.push(t.value!)
  }
  return names
}

describe('the names an expression reads, without the tokens where the text is plain', () => {
  // (every expression text of the compiled corpus, and texts made to sit on each edge of the plain path: strings, divisions, regular
  // expressions, the keywords a regular expression may follow, numbers, comments' slashes, unclosed strings, escapes)
  const compiled = new Set<string>()
  const CONFORMANCE = join(__dirname, '..', '..', 'conformance')
  for (const dir of ['corpus', 'corpus-vega-only']) {
    const d = join(CONFORMANCE, dir)
    if (!existsSync(d)) continue
    for (const f of readdirSync(d).filter((x) => x.endsWith('.vl.json'))) {
      const doc = JSON.parse(readFileSync(join(d, f), 'utf8'))
      let out: unknown
      try { out = compile((doc.$schema ? doc : (doc.spec ?? doc)) as never) } catch { continue }
      const walk = (v: unknown, k: string): void => {
        if (typeof v === 'string') { if (['signal', 'expr', 'test', 'update', 'init', 'filter', 'a'].includes(k)) compiled.add(v); return }
        if (isRows(v)) return
        if (Array.isArray(v)) for (const x of v) walk(x, k === 'filter' ? 'filter' : k)
        else if (isObj(v)) for (const [kk, x] of Object.entries(v)) if (kk !== 'values') walk(x, kk)
      }
      walk(out, '')
    }
  }
  const texts = new Set(compiled)
  const atoms = ['a', 'datum.x', '"s/t"', "'q'", '1', '2.5', '1e3', '0x1F', '(b)', 'c[0]', '{k: d}', 'typeof', 'in', 'return', 'x.in', '/re/g', '"', 'é', '\\n']
  const ops = [' / ', '/', ' // ', '/*', ' + ', ' ? ', ' : ', ', ']
  const rnd = lcg(7)
  for (let i = 0; i < 4000; i++) {
    let t = atoms[Math.floor(rnd() * atoms.length)]!
    for (let j = 0, n = 1 + Math.floor(rnd() * 4); j < n; j++) t += ops[Math.floor(rnd() * ops.length)]! + atoms[Math.floor(rnd() * atoms.length)]!
    texts.add(t)
  }
  it('found the texts', () => {
    expect(texts.size).toBeGreaterThan(4000)
  })
  it('reads every text as the tokens read it', () => {
    const differ = [...texts].filter((t) => JSON.stringify(readNames(t)) !== JSON.stringify(namesByTokens(t)))
    expect(differ).toEqual([])
  })
  it('reads the compiled corpus\'s texts without the tokens, but for a few (a text with a string or a division is plain too)', () => {
    const corpus = [...compiled]
    tokenized.count = 0
    for (const t of corpus) readNames(t)
    expect(corpus.length).toBeGreaterThan(900)
    expect(tokenized.count).toBeLessThan(corpus.length / 20)
  })
})
