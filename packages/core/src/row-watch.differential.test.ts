// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { checkChartRows } from './row-watch.js'
import { checkChartRowsReference } from './row-watch-reference.testlib.js'

// The development row watch keeps its print as one flat list written again in place (row-watch.ts). It must warn exactly where the
// watch it replaced (a print of an object and two lists per sampled row: row-watch-reference.testlib.ts) did: generated sequences of
// evaluations -- the same array or a new one, named as changed or not -- and of changes in place between them (a value edited, a field
// added or removed or made a getter, a row replaced, frozen, pushed, spliced, the array shrunk or grown), each given to both watches;
// after every evaluation both have said the same, and neither called a getter.

function rng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type Row = Record<string, unknown>

describe('the row watch warns where the print-per-row watch did (generated)', () => {
  for (let seed = 1; seed <= 300; seed++) {
    it(`sequence ${seed}`, () => {
      const r = rng(seed)
      const int = (n: number): number => Math.floor(r() * n)
      let getterCalls = 0
      const values = [0, -0, 1, NaN, 'a', null, undefined, 2.5]
      const row = (): Row => {
        const o: Row = {}
        const fields = 1 + int(10)
        for (let f = 0; f < fields; f++) o[`f${int(12)}`] = values[int(values.length)]
        return o
      }
      const sizes = [0, 1, 2, 3, 15, 16, 17, 40]
      let rows: unknown[] = Array.from({ length: sizes[int(sizes.length)]! }, () => (int(20) === 0 ? int(3) : row()))
      const spec = { data: [{ name: 't' }, { name: 'u', values: Array.from({ length: 5 }, row) }] }
      const ownerNew = {}
      const ownerRef = {}
      const said: { now: string[]; ref: string[] } = { now: [], ref: [] }
      const logger = (into: string[]): { error: () => void; warn: (m: unknown) => void } => ({ error: () => {}, warn: (m) => { into.push(String(m)) } })
      // (a value written as a data field, over a getter too)
      const set = (o: Row, k: string, v: unknown): void => { Object.defineProperty(o, k, { value: v, writable: true, enumerable: true, configurable: true }) }
      const inPlace = (): void => {
        if (rows.length === 0) { rows.push(row()); return }
        const at = int(rows.length)
        const target = rows[at]
        const o = target !== null && typeof target === 'object' && !Object.isFrozen(target) ? (target as Row) : undefined
        switch (int(9)) {
          case 0: if (o) set(o, Object.keys(o)[0] ?? 'f0', values[int(values.length)]); break
          case 1: if (o) set(o, `g${int(4)}`, values[int(values.length)]); break
          case 2: if (o) delete o[Object.keys(o)[int(Object.keys(o).length)] ?? 'f0']; break
          case 3: if (o) Object.defineProperty(o, Object.keys(o)[0] ?? 'f0', { enumerable: true, configurable: true, get: () => { getterCalls++; return 1 } }); break
          case 4: rows[at] = row(); break
          case 5: if (o) Object.freeze(o); break
          case 6: rows.push(row()); break
          case 7: rows.splice(at, 1 + int(3)); break
          default: rows.length = int(rows.length + 1)
        }
      }
      for (let step = 0; step < 40; step++) {
        // (none, one or two changes in place, then the same array or a new one holding the same rows -- and maybe one more)
        for (let e = int(3); e > 0; e--) inPlace()
        if (int(3) === 0) rows = int(2) === 0 ? [...rows] : [...rows, row()]
        const hint = int(3)
        const input = (into: string[]): Record<string, unknown> => ({
          data: { t: rows },
          ...(hint === 1 ? { changedDatasets: ['t'] } : hint === 2 ? { dataChanges: { t: [0] } } : {}),
          logger: logger(into),
        })
        checkChartRows(ownerNew, spec, input(said.now))
        checkChartRowsReference(ownerRef, spec, input(said.ref))
        expect(said.now).toEqual(said.ref)
      }
      expect(getterCalls).toBe(0)
    })
  }
})
