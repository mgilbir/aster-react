/**
 * In a running view (the React shells' session: every evaluation continues the scene before, `RuntimeInput.retainFrom`), a top-level
 * group mark is kept from the very first evaluation after the mount when nothing its subtree reads changed. The tick order of the
 * view it continues is part of a group mark's key only when an axis is inside it: the mount, which continues no view, made a group
 * without one exactly as an evaluation that continues the mount's scene makes it. (The chart-bench survival chart made its six
 * series again on the first pointer move after every mount, diffing their 6,000 rows: a frame longer than 0.4.1's.)
 *
 * After every step the scene equals a fresh evaluation of the same input continuing the same scene (every property of every node,
 * and the SVG).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { compileChart } from './compiler.js'
import { evaluateChart } from './evaluate.js'
import { registerExpressionFunction } from './expression.js'
import { createChartSession } from './session.js'
import { renderSceneToSvg } from './index.js'
import type { RuntimeInput, SceneGroup, SceneRoot, VgSpec } from './types.js'

type Row = Record<string, unknown>

let encodes = 0
let dispose: (() => void) | undefined
beforeAll(() => { dispose = registerExpressionFunction('gmrCount', () => { encodes++; return 1 }) })
afterAll(() => dispose?.())

const ROWS: Row[] = Array.from({ length: 24 }, (_, i) => ({ g: 'abc'[i % 3], v: (i * 7) % 50, w: i }))
const groupItems = (scene: SceneRoot): SceneGroup[] => scene.items.filter((g) => g.marktype === 'group' && (g as { markIndex?: unknown }).markIndex !== undefined && g.role !== 'mark')

const spec = (cellAxes: unknown[]): VgSpec => ({
  width: 300, height: 200, padding: 5, autosize: 'none',
  signals: [{ name: 'other', value: 0 }],
  data: [{ name: 't', values: ROWS }],
  scales: [{ name: 'x', type: 'linear', domain: [0, 50], range: [0, 80] }, { name: 'y', type: 'linear', domain: [0, 30], range: [60, 0] }],
  // (the view's own axes: their ticks are what a continued view retains)
  axes: [{ scale: 'x', orient: 'bottom' }, { scale: 'y', orient: 'left' }],
  marks: [
    {
      type: 'group', name: 'cell', from: { facet: { name: 'part', data: 't', groupby: 'g' } },
      encode: { update: { x: { signal: "indexof(['a','b','c'], datum.g) * 95" }, width: { value: 90 }, height: { value: 80 }, strokeOpacity: { signal: 'gmrCount()' } } },
      axes: cellAxes,
      marks: [{ type: 'symbol', from: { data: 'part' }, encode: { update: { x: { scale: 'x', field: 'v' }, y: { scale: 'y', field: 'w' }, size: { signal: 'gmrCount()' } } } }],
    },
    { type: 'text', encode: { update: { text: { signal: "'other ' + other" }, x: { value: 5 }, y: { value: 5 } } } },
  ],
}) as unknown as VgSpec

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

describe('a running view keeps a group mark from the first evaluation after the mount', () => {
  for (const [what, axes, keepsFirst] of [
    ['no axis inside the group', [], true],
    // (an axis inside reads the tick order of the view it continues, which the mount's key did not hold: made once more)
    ['an axis inside the group', [{ scale: 'x', orient: 'bottom', tickCount: 3 }], false],
  ] as const) {
    it(what, () => {
      const s = spec([...axes])
      const session = createChartSession({ runningView: true })
      let prev = session.evaluate(s, {})
      for (let k = 1; k <= 4; k++) {
        const input: RuntimeInput = { signals: { other: k } }
        const before = encodes
        const scene = session.evaluate(s, input)
        const encoded = encodes - before
        const fresh = evaluateChart(compileChart(s), { ...input, retainFrom: prev })
        expect(norm(scene), `${what}, step ${k}`).toEqual(norm(fresh))
        expect(renderSceneToSvg(scene), `${what}, step ${k}`).toBe(renderSceneToSvg(fresh))
        const kept = groupItems(scene).every((g, i) => g === groupItems(prev)[i])
        if (k > 1 || keepsFirst) {
          expect(encoded, `${what}, step ${k}: nothing inside the kept group is encoded`).toBe(0)
          expect(kept, `${what}, step ${k}: the group items are the ones before`).toBe(true)
        } else {
          expect(encoded, `${what}, step ${k}: made again`).toBeGreaterThan(0)
        }
        prev = scene
      }
    })
  }
})
