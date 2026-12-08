/**
 * The canvas hit index measures a group item's bounds (vega's pick asks them of the group mark before its items) once per group the
 * engine kept, not once per index: a pointer move that re-encodes one mark does not measure every line and area of the others again.
 *
 * The chart-bench survival chart on the canvas renderer measured the six series' 1,000-point lines and areas on every pointer move
 * (hit.ts `groupMarkClips`). What is kept is what a measure would find: after every step what the index finds on a grid of points is
 * what an index of the same scene made of nodes of its own (nothing kept) finds, and what a fresh evaluation's finds. The text
 * measurer set for every chart measures a group's text, so a change of it measures the groups again.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { compileChart } from './compiler.js'
import { evaluateChart } from './evaluate.js'
import { buildHitIndex } from './hit.js'
import { createChartSession } from './session.js'
import { derivedCounts } from './scene-registry.js'
import { setTextMetricsProvider } from './text-metrics.js'
import type { RuntimeInput, SceneGroup, SceneNode, SceneRoot, VgSpec } from './types.js'

const rows = Array.from({ length: 120 }, (_, i) => ({ s: `s${i % 3}`, x: Math.floor(i / 3), y: ((i * 37) % 101) / 100 }))

const SPEC = {
  width: 300, height: 200, padding: 10, autosize: 'none',
  signals: [{ name: 'hoverX', value: null }],
  data: [{ name: 't', values: rows }],
  scales: [
    { name: 'x', type: 'linear', domain: [0, 40], range: 'width' },
    { name: 'y', type: 'linear', domain: [0, 1], range: 'height' },
  ],
  marks: [
    {
      type: 'group', from: { facet: { name: 'one', data: 't', groupby: 's' } },
      marks: [
        { type: 'area', from: { data: 'one' }, encode: { enter: { x: { scale: 'x', field: 'x' }, y: { scale: 'y', field: 'y' }, y2: { scale: 'y', value: 0 }, fill: { value: 'steelblue' }, interpolate: { value: 'step-after' } } } },
        { type: 'line', from: { data: 'one' }, encode: { enter: { x: { scale: 'x', field: 'x' }, y: { scale: 'y', field: 'y' }, stroke: { value: 'black' }, strokeWidth: { value: 4 } } } },
        { type: 'text', from: { data: 'one' }, encode: { enter: { x: { scale: 'x', field: 'x' }, y: { scale: 'y', field: 'y' }, text: { field: 's' }, fontSize: { value: 14 } } } },
      ],
    },
    // the mark the pointer moves: one rule at the pointer
    { type: 'rule', encode: { update: { x: { scale: 'x', signal: 'hoverX || 0' }, y: { value: 0 }, y2: { signal: 'height' }, stroke: { value: 'red' } } } },
  ],
} as unknown as VgSpec

function placesOf(scene: SceneRoot): Map<object, string> {
  const out = new Map<object, string>()
  const walk = (nodes: readonly SceneNode[] | undefined, at: string): void => {
    ;(nodes ?? []).forEach((n, i) => {
      const here = `${at}.${i}`
      if (n !== null && typeof n === 'object' && !out.has(n)) out.set(n, here)
      walk((n as SceneGroup).items, here)
    })
  }
  walk(scene.items, 'r')
  return out
}

function findings(scene: SceneRoot): string[] {
  const index = buildHitIndex(scene, undefined, { renderer: 'canvas' })
  const places = placesOf(scene)
  const name = (t: { item: object; marktype: string; kind?: string } | null): string => (t === null ? '-' : `${places.get(t.item) ?? '?'}/${t.marktype}/${t.kind ?? ''}`)
  const out: string[] = []
  for (let x = 0; x <= scene.width; x += 3) for (let y = 0; y <= scene.height; y += 3) out.push([index.query(x, y), index.pick(x, y)].map(name).join(' '))
  return out
}

/** The scene with every node a copy of its own: no index has made anything of them. */
function copied(scene: SceneRoot): SceneRoot {
  const copy = (n: SceneNode): SceneNode => {
    const out = { ...(n as object) } as SceneGroup
    if (Array.isArray(out.items)) out.items = (out.items as SceneNode[]).map(copy) as SceneGroup['items']
    return out
  }
  return Object.assign(Object.create(Object.getPrototypeOf(scene)), scene, { items: scene.items.map((g) => copy(g) as SceneGroup) }) as SceneRoot
}

/** The group bounds measured to index `scene`, checked against an index of its copy and of a fresh evaluation of `input`. */
function measured(scene: SceneRoot, input?: RuntimeInput): number {
  const before = derivedCounts.groupBounds
  const got = findings(scene)
  const n = derivedCounts.groupBounds - before
  expect(got).toEqual(findings(copied(scene)))
  if (input !== undefined) expect(got).toEqual(findings(evaluateChart(compileChart(SPEC), input)))
  return n
}

afterEach(() => setTextMetricsProvider(null))

describe('the canvas hit index keeps the bounds of a kept group', () => {
  it('a pointer move that keeps the series measures none of them again', () => {
    const session = createChartSession()
    // (the three series' group items)
    expect(measured(session.evaluate(SPEC, {}), {})).toBe(3)
    for (let i = 0; i < 6; i++) {
      const input = { signals: { hoverX: i * 7 } }
      expect(measured(session.evaluate(SPEC, input), input)).toBe(0)
    }
  })

  it('the same scene read again, or another text measurer, measures them again', () => {
    const session = createChartSession()
    const scene = session.evaluate(SPEC, {})
    measured(scene)
    // (a host may have written into a scene it was given: what was derived from it is made again when the same scene is read again)
    expect(measured(scene)).toBe(3)
    const next = session.evaluate(SPEC, { signals: { hoverX: 5 } })
    expect(measured(next)).toBe(0)
    setTextMetricsProvider({ measure: (text) => text.length * 13 })
    const wide = session.evaluate(SPEC, { signals: { hoverX: 9 } })
    expect(measured(wide)).toBe(3)
  })
})
