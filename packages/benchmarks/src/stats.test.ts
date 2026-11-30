import { describe, expect, it } from 'vitest'
import { collectedIn, pairedRatio, pairedRatioWithout, type Span } from './stats.js'

// The incremental gate's reading without the collector (incremental.bench.tsx): the median of the per-update ratios over the updates in
// which no garbage collection ran in either timed section. A collection moved into or out of a full evaluation must not move it.

describe('pairedRatioWithout', () => {
  // 30 updates: a full evaluation of 2.3 ms against an append of 0.25 ms, every other full evaluation with a collection inside (5 ms)
  const at = (i: number): Span => [i * 10, i * 10 + 2.3]
  const appendAt = (i: number): Span => [i * 10 + 3, i * 10 + 3.25]
  const fullOf = (collectedFull: (i: number) => boolean): { full: number[]; spans: Span[]; gcs: Span[] } => {
    const full: number[] = []
    const gcs: Span[] = []
    for (let i = 0; i < 30; i++) {
      full.push(collectedFull(i) ? 5 : 2.3)
      if (collectedFull(i)) gcs.push([i * 10 + 1, i * 10 + 1.9])
    }
    return { full, spans: Array.from({ length: 30 }, (_, i) => at(i)), gcs }
  }
  const inc = Array.from({ length: 30 }, () => 0.25)
  const incSpans = Array.from({ length: 30 }, (_, i) => appendAt(i))

  it('reads the same wherever the collections of the full evaluations land', () => {
    const readings = [(i: number) => i % 2 === 0, (i: number) => i % 3 === 0, (i: number) => i < 20, () => false].map((where) => {
      const { full, spans, gcs } = fullOf(where)
      const collected = collectedIn(spans, gcs).map((c, i) => c || collectedIn([incSpans[i]!], gcs)[0]!)
      return pairedRatioWithout(full, inc, collected).median
    })
    expect(readings).toEqual([9.2, 9.2, 9.2, 9.2])
    // (the ratio over every update, which the gate read before, says where the collector ran: 9.2x to 20x)
    expect(new Set([(i: number) => i % 3 === 0, (i: number) => i < 20].map((w) => pairedRatio(fullOf(w).full, inc).median)).size).toBe(2)
  })

  it('a collection in the append excludes the update too, and the pairs it kept are counted', () => {
    const gcs: Span[] = [[3.1, 3.2], [13.1, 13.2]]
    const collected = Array.from({ length: 30 }, (_, i) => collectedIn([at(i), appendAt(i)], gcs).some(Boolean))
    const r = pairedRatioWithout(Array.from({ length: 30 }, () => 2.3), inc.map((v, i) => (i < 2 ? v * 4 : v)), collected)
    expect(r.pairs).toBe(28)
    expect(r.median).toBeCloseTo(9.2)
  })

  it('a window a collection only touches at its edge is collected; one that ends before it starts is not', () => {
    expect(collectedIn([[0, 1], [1, 2], [2, 3]], [[0.99, 1.5]])).toEqual([true, true, false])
  })
})
