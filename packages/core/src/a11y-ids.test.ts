/**
 * The ids and captions of the accessible tree's mark nodes, made in one pass over each datum (perf lane `a11y`, 2026-11-30): they
 * are the values the tree gave before, for every kind of field, and the work that made them twice is not done again.
 */
import { describe, it, expect } from 'vitest'
import { base36, buildA11yTree } from './a11y.js'
import { hash53 } from './svg-defs.js'
import type { SceneRoot } from './types.js'

/** A deterministic generator, so a failing case can be read back. */
function lcg(seed: number): () => number {
  let s = seed >>> 0
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296)
}

// --- the ids and captions as the tree made them before this lane (a11y.ts at 718e8c53), kept here as the reference ---------
function refDatumKey(datum: unknown): string | undefined {
  if (datum == null || typeof datum !== 'object') return datum == null ? undefined : `v${refHash53(typeof datum + ':' + String(datum))}`
  // (the text the key is the hash of, as the tree first wrote it: built, then hashed)
  let text = ''
  let any = false
  const rec = datum as Record<string, unknown>
  for (const k of Object.keys(rec)) {
    const v = rec[k]
    if (v === null || (typeof v !== 'object' && typeof v !== 'function')) {
      any = true
      text += `${k.length}:${k}=${typeof v}:${String(v)};`
    }
  }
  return any ? `d${refHash53(text)}` : undefined
}
/** cyrb53 written with Number#toString(36), as svg-defs.ts wrote it before `base36`. */
function refHash53(str: string): string {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)
}
function refIds(markId: string, items: ReadonlyArray<{ datum?: unknown }>): string[] {
  const seen = new Map<string, number>()
  return items.map((it, i) => {
    const key = refDatumKey(it.datum)
    if (key === undefined) return `${markId}-i${i}`
    const n = seen.get(key) ?? 0
    seen.set(key, n + 1)
    return n === 0 ? `${markId}-${key}` : `${markId}-${key}_${n}`
  })
}
function refLabel(datum: unknown): string | undefined {
  if (datum == null || typeof datum !== 'object') return undefined
  const parts: string[] = []
  for (const [k, v] of Object.entries(datum as Record<string, unknown>)) {
    if (k.startsWith('__') || v == null || typeof v === 'object') continue
    parts.push(`${k}: ${String(v)}`)
    if (parts.length >= 4) break
  }
  return parts.length ? parts.join(', ') : undefined
}

interface Item { x: number; y: number; size: number; datum?: unknown; description?: string; aria?: boolean }
const sceneOf = (items: Item[]): SceneRoot => ({ width: 100, height: 100, items: [{ role: 'mark', marktype: 'symbol', items }] }) as unknown as SceneRoot

const VALUES: unknown[] = [
  0, -0, 1, -1, 7, 9, 10, 99, 100, 12345, -98765, 1000000007,
  2 ** 31 - 1, 2 ** 31, -(2 ** 31), -(2 ** 31) + 1, 2 ** 32 + 5, 2 ** 53 - 1, -(2 ** 53 - 1), 2 ** 53, 2 ** 53 + 2, 1e21, -1e21,
  1e-7, 0.1, -0.5, 3.14159, NaN, Infinity, -Infinity,
  'a', '', 'é中😀', 'x'.repeat(20), '12', 'null', true, false, null, undefined,
  () => 1, { o: 1 }, [1, 2], new Date(0), 10n, -3n, Symbol('s'),
]
const KEYS = ['a', 'bb', '__x', '__', 'k'.repeat(12), '0', '10', '2', 'z', 'é', 'description']

describe('mark item ids and captions', () => {
  it('are the ids and captions the tree made before, for every kind of field, key and repeat', () => {
    const rnd = lcg(2026)
    const pick = <T,>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)]!
    for (let t = 0; t < 1500; t++) {
      const items: Item[] = Array.from({ length: 1 + Math.floor(rnd() * 10) }, () => {
        const datum = rnd() < 0.1
          ? pick([5, 'str', true, null, undefined, -0, NaN])
          : Object.fromEntries(Array.from({ length: Math.floor(rnd() * 9) }, () => [pick(KEYS), rnd() < 0.15 ? Math.floor(rnd() * 2e9) - 1e9 : pick(VALUES)]))
        const it: Item = { x: rnd() * 100, y: rnd() * 100, size: 30, datum }
        if (rnd() < 0.1) it.description = 'described'
        if (rnd() < 0.08) it.aria = false
        return it
      })
      // equal data: told apart by occurrence
      if (rnd() < 0.4) items.push({ ...items[0]!, aria: undefined })
      if (rnd() < 0.2) items.push({ ...items[0]!, aria: undefined })
      const tree = buildA11yTree(sceneOf(items), new Map(), { summaryThreshold: 1e9 })
      const marks = tree.nodes.filter((n) => n.kind === 'mark')
      const stem = marks[0]?.id.match(/^mark-\d+/)?.[0] ?? 'mark-0'
      const ids = refIds(stem, items)
      const want = items.flatMap((it, i) => (it.aria === false ? [] : [{ id: ids[i], description: it.description ?? refLabel(it.datum) }]))
      expect(marks.map((n) => ({ id: n.id, description: n.description })), `case ${t}`).toEqual(want)
    }
  })

  it('base36 writes what Number#toString(36) writes, for every 53-bit number', () => {
    const rnd = lcg(53)
    const values = [0, 1, 35, 36, 1295, 1296, 36 ** 5 - 1, 36 ** 5, 36 ** 5 + 1, 36 ** 6, 36 ** 10 - 1, 36 ** 10, 2 ** 32 - 1, 2 ** 32, 2 ** 52, 2 ** 53 - 1]
    for (let i = 0; i < 20000; i++) values.push(Math.floor(rnd() * 2 ** 21) * 4294967296 + Math.floor(rnd() * 4294967296), Math.floor(rnd() * 36 ** (1 + (i % 10))))
    for (const v of values) expect(base36(v), String(v)).toBe(v.toString(36))
  })

  it('hash53 is the cyrb53 hash it was', () => {
    const rnd = lcg(36)
    const alphabet = ['a', 'Z', '0', ':', '=', ';', ' ', 'é', '中', '😀', '\u0000']
    for (let n = 0; n < 2000; n++) {
      const text = Array.from({ length: Math.floor(rnd() * 60) }, () => alphabet[Math.floor(rnd() * alphabet.length)]!).join('')
      expect(hash53(text), JSON.stringify(text)).toBe(refHash53(text))
    }
  })

  it('are the same when a tree is made inside another tree\'s callback', () => {
    const items: Item[] = Array.from({ length: 40 }, (_, i) => ({ x: i, y: i, size: 30, datum: { k: i % 7, s: `r${i % 5}` } }))
    const plain = buildA11yTree(sceneOf(items), new Map(), { summaryThreshold: 1e9 })
    const inner: string[][] = []
    const nested = buildA11yTree(sceneOf(items), new Map(), {
      summaryThreshold: 1e9,
      isSelected: (n) => { inner.push(buildA11yTree(sceneOf(items.slice(0, 9)), new Map(), { summaryThreshold: 1e9 }).nodes.map((m) => m.id)); return n.id.endsWith('_1') },
    })
    expect(nested.nodes.map((n) => [n.id, n.label])).toEqual(plain.nodes.map((n) => [n.id, n.label]))
    expect(inner[0]).toEqual(plain.nodes.slice(0, 9).map((n) => n.id))
    // (a function field's own toString, which makes a tree while the datum is being hashed)
    const sneaky = Object.assign(() => 0, { toString: () => { buildA11yTree(sceneOf(items.slice(0, 3)), new Map()); return 'fn' } })
    const withFn: Item[] = items.slice(0, 6).map((it, i) => ({ ...it, datum: { a: i, f: sneaky, b: `s${i}` } }))
    const tree = buildA11yTree(sceneOf(withFn), new Map(), { summaryThreshold: 1e9 })
    const stem = tree.nodes[0]!.id.match(/^mark-\d+/)![0]
    expect(tree.nodes.map((n) => [n.id, n.label])).toEqual(refIds(stem, withFn).map((id, i) => [id, refLabel(withFn[i]!.datum)]))
  })
})

describe('the work a mark item node costs', () => {
  const items = (n: number): Item[] => Array.from({ length: n }, (_, i) => ({ x: i % 90, y: i % 60, size: 30, datum: { x: i % 90, y: (i * 7) % 60, g: `g${i % 12}`, t: i } }))

  it('reads each datum\'s keys once, for its id and its caption together', () => {
    let asked = 0
    const counted = items(50).map((it) => ({ ...it, datum: new Proxy(it.datum as object, { ownKeys: (t) => { asked++; return Reflect.ownKeys(t) } }) }))
    buildA11yTree(sceneOf(counted), new Map(), { summaryThreshold: 1e9 })
    expect(asked).toBe(50)
  })

  it('reads no axis or legend text that is an object: their captions are not made of their texts (a title\'s is)', () => {
    let read = 0
    const text = (t: string): unknown => ({ toString: () => { read++; return t } })
    const guide = (role: string, n: number): unknown => ({ role, marktype: 'group', x: 0, y: 0, items: [{ role: `${role}-label`, marktype: 'text', items: Array.from({ length: n }, (_, i) => ({ x: i, y: 0, text: text(`t${i}`) })) }] })
    const scene = { width: 100, height: 100, items: [guide('axis', 30), guide('legend', 5)] } as unknown as SceneRoot
    buildA11yTree(scene, new Map())
    // (an object is no text to the box since vega-scenegraph 5.3.3, so nothing makes it one: the captions do not either)
    expect(read).toBe(0)
    const titled = { width: 100, height: 100, items: [guide('title', 2)] } as unknown as SceneRoot
    expect(buildA11yTree(titled, new Map()).nodes[0]!.label).toBe('t0 t1')
    expect(read).toBeGreaterThan(0)
  })
})
