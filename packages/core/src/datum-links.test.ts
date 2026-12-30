/**
 * An item's `datum` records the tuple it stands for (util.ts `copyTuple`) only where something may ask: an expression that compares two
 * objects, or a step of a tuple-history pipeline that reads a signal (a signal may hold a datum: runtime.ts `sameParam`). A chart that
 * keeps tuple histories for its rows alone -- Vega-Lite's two casts of a field, in every chart over a quantitative field -- recorded an
 * origin for every item at every encode (a WeakMap entry each: the chart-bench Vega-Lite survival chart's mount, 13,000 items).
 */
import { describe, expect, it } from 'vitest'
import { createChartSession } from './session.js'
import { datasetsOfScene } from './runtime.js'
import { sameTuple, tupleOrigin } from './util.js'
import type { SceneGroup, SceneItem, SceneNode, SceneRoot, VgSpec } from './types.js'

const rows = Array.from({ length: 40 }, (_, i) => ({ k: `k${i % 4}`, x: String(i) }))

const spec = (transform: unknown[], extra: { signals?: unknown[]; fill?: string } = {}): VgSpec => ({
  width: 200, height: 100, padding: 0, autosize: 'none',
  signals: [{ name: 'hv', value: 3 }, ...(extra.signals ?? [])],
  data: [{ name: 'base', values: rows }, { name: 'd', source: 'base', transform }],
  scales: [{ name: 'x', type: 'linear', domain: [0, 40], range: 'width' }],
  marks: [{ type: 'symbol', from: { data: 'd' }, encode: { update: { x: { scale: 'x', field: 'x' }, y: { value: 5 }, fill: { signal: extra.fill ?? "datum.x < hv ? 'red' : 'blue'" } } } }],
} as unknown as VgSpec)

const datums = (scene: SceneRoot): Record<string, unknown>[] => {
  const out: Record<string, unknown>[] = []
  const walk = (n: SceneNode): void => {
    const g = n as SceneGroup
    if (Array.isArray(g.items)) { if (g.marktype === 'symbol') for (const it of g.items as SceneItem[]) out.push(it.datum as Record<string, unknown>); else for (const c of g.items) walk(c as SceneNode) }
  }
  for (const n of scene.items) walk(n)
  return out
}

const CASTS = [{ type: 'formula', as: 'x', expr: 'toNumber(datum["x"])' }, { type: 'formula', as: 'x', expr: 'toNumber(datum["x"])' }]

describe('an item datum records its tuple only where something asks', () => {
  it('a history of the rows alone: no datum records an origin, at mount or at a signal change', () => {
    const session = createChartSession()
    for (const hv of [3, 9]) {
      const scene = session.evaluate(spec(CASTS), { signals: { hv } })
      const ds = datums(scene)
      expect(ds).toHaveLength(rows.length)
      for (const d of ds) expect(tupleOrigin(d)).toBe(d)
    }
  })

  it('a history step that reads a signal, or an expression that compares objects: every datum stands for its row', () => {
    const readsSignal = spec([{ type: 'formula', as: 'y', expr: 'datum.x + hv' }, ...CASTS])
    const compares = spec(CASTS, { signals: [{ name: 'picked', value: null }], fill: "datum === picked ? 'red' : 'blue'" })
    for (const s of [readsSignal, compares]) {
      const scene = createChartSession().evaluate(s, {})
      const d = datasetsOfScene(scene).get('d') as Record<string, unknown>[]
      const ds = datums(scene)
      expect(ds).toHaveLength(rows.length)
      ds.forEach((datum, i) => { expect(datum).not.toBe(d[i]); expect(sameTuple(datum, d[i])).toBe(true) })
    }
  })
})
