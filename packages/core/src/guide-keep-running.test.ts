/**
 * In a running view (the React shells' session: every evaluation continues the scene before, `RuntimeInput.retainFrom`), the view's
 * axes are kept from the very first evaluation after the mount when nothing they read changed. An axis starts its ticks' order from
 * the view it continues; the mount continues none, and the first evaluation after it continues the mount's own ticks, which the axis
 * made itself: the same axis. A guide's key held the tick order of every axis of the view, so every axis (and legend and title) was
 * made again on the first pointer move after every mount (the chart-bench Vega-Lite survival chart's worst hover frame).
 *
 * After every step the scene equals a fresh evaluation of the same input continuing the same scene.
 */
import { describe, expect, it } from 'vitest'
import { compileChart } from './compiler.js'
import { evaluateChart } from './evaluate.js'
import { createChartSession } from './session.js'
import { renderSceneToSvg } from './index.js'
import type { SceneGroup, SceneRoot, VgSpec } from './types.js'

type Row = Record<string, unknown>
const ROWS: Row[] = Array.from({ length: 30 }, (_, i) => ({ x: i, y: (i * 7) % 20 }))

const SPEC = {
  width: 300, height: 200, padding: 30, autosize: 'none',
  signals: [{ name: 'hv', value: 0 }, { name: 'dom', value: 30 }],
  data: [{ name: 't', values: ROWS }],
  scales: [
    { name: 'x', type: 'linear', domain: [0, { signal: 'dom' }], range: 'width' },
    { name: 'y', type: 'linear', domain: [0, 20], range: 'height' },
  ],
  axes: [{ scale: 'x', orient: 'bottom', title: 'X' }, { scale: 'y', orient: 'left', grid: true }],
  marks: [{ type: 'symbol', from: { data: 't' }, encode: { update: { x: { scale: 'x', field: 'x' }, y: { scale: 'y', field: 'y' }, fill: { signal: "datum.x < hv ? 'red' : 'blue'" } } } }],
} as unknown as VgSpec

const axes = (scene: SceneRoot): SceneGroup[] => scene.items.filter((g) => g.role === 'axis')
const SKIP = new Set(['runtime', 'compiled', '__scaleMap', '__gen', '__itemGen', '__domDesc', '__source'])
function norm(v: unknown, depth = 0): unknown {
  if (depth > 40) return '[deep]'
  if (v === undefined || v === null || typeof v === 'string' || typeof v === 'boolean') return v
  if (typeof v === 'number') return Number.isNaN(v) ? '[NaN]' : Object.is(v, -0) ? '[-0]' : v
  if (typeof v === 'function') return '[fn]'
  if (v instanceof Map || v instanceof Set) return '[collection]'
  if (Array.isArray(v)) return v.map((x) => norm(x, depth + 1) ?? null)
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(v as object).sort()) {
    if (SKIP.has(k)) continue
    const n = norm((v as Row)[k], depth + 1)
    if (n !== undefined) out[k] = n
  }
  return out
}

describe('a running view keeps its axes from the first evaluation after the mount', () => {
  it('a pointer move keeps both axes from the first move on; a new domain makes them again, kept after that', () => {
    const session = createChartSession({ runningView: true })
    let prev = session.evaluate(SPEC, {})
    expect(axes(prev)).toHaveLength(2)
    const steps: Array<{ signals: Row; kept: [boolean, boolean] }> = [
      { signals: { hv: 3 }, kept: [true, true] },
      { signals: { hv: 9 }, kept: [true, true] },
      // (a guide is made among its scope's scales, every one the object it was made with: a new x scale makes both again)
      { signals: { hv: 9, dom: 25 }, kept: [false, false] },
      { signals: { hv: 12, dom: 25 }, kept: [true, true] },
    ]
    for (const [k, { signals, kept }] of steps.entries()) {
      const input = { signals }
      const scene = session.evaluate(SPEC, input)
      const fresh = evaluateChart(compileChart(SPEC), { ...input, retainFrom: prev })
      expect(norm(scene), `step ${k + 1}`).toEqual(norm(fresh))
      expect(renderSceneToSvg(scene), `step ${k + 1}`).toBe(renderSceneToSvg(fresh))
      expect(axes(scene).map((g, i) => g === axes(prev)[i]), `step ${k + 1}: the axes kept`).toEqual(kept)
      prev = scene
    }
  })
})
