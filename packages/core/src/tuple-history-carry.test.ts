/**
 * A tuple history (runtime.ts `TupleHistory`) is recorded once per change, not once per evaluation: a signal change that reruns no step
 * of a pipeline that keeps a history -- a pointer move that only re-encodes a mark -- walks none of its rows (the tuples they stand for,
 * the order they were made in, whether a derived dataset was given the same tuples), where every evaluation used to walk all of them.
 *
 * The chart-bench Vega-Lite survival chart's `data_0` casts `x` twice (a step reads what a later one writes, so it keeps a history):
 * each pointer move walked its 6,000 rows three times. What is carried is what a walk would find again, so the rows, the datums and
 * the SVG are those of the same session with every origin cache invalidated before each evaluation (util.ts `originRelinks`: what a
 * relink of a row changes).
 */
import { describe, expect, it } from 'vitest'
import { datasetsOfScene } from './runtime.js'
import { renderSceneToSvg } from './render.js'
import { createChartSession } from './session.js'
import { stepCounts } from './step-reuse.js'
import { standFor, withTupleOrigins } from './util.js'
import type { RuntimeInput, SceneRoot, VgSpec } from './types.js'

const rows = Array.from({ length: 300 }, (_, i) => ({ s: `s${i % 3}`, t: String(i % 50), v: (i * 37) % 101 }))

const spec = {
  width: 200, height: 100, padding: 0, autosize: 'none',
  signals: [{ name: 'hv', value: 0 }, { name: 'other', value: 1 }],
  data: [
    // inline rows whose steps keep a history (an earlier step reads `t`, which the cast after it writes)
    { name: 'raw', values: rows, transform: [{ type: 'formula', as: 'k', expr: 'datum.t + 1' }, { type: 'formula', as: 't', expr: 'toNumber(datum.t)' }] },
    { name: 'base', values: rows },
    // derived by `source`: the survival chart's two casts of one field
    { name: 'casts', source: 'base', transform: [{ type: 'formula', as: 't', expr: 'toNumber(datum["t"])' }, { type: 'formula', as: 't', expr: 'toNumber(datum["t"])' }] },
    // derived, with a step that reads a signal: it runs again when `other` is set, from the rows the evaluation before left
    { name: 'reads', source: 'base', transform: [{ type: 'formula', as: 'k', expr: 'datum.t + other' }, { type: 'formula', as: 't', expr: 'toNumber(datum.t)' }] },
  ],
  scales: [{ name: 'x', type: 'linear', domain: [0, 60], range: 'width' }],
  marks: [
    { type: 'symbol', from: { data: 'casts' }, encode: { update: { x: { scale: 'x', field: 't' }, y: { value: 5 }, fill: { signal: "datum.t <= hv ? 'red' : 'blue'" } } } },
    { type: 'text', from: { data: 'reads' }, encode: { update: { x: { value: 1 }, y: { value: 1 }, text: { field: 'k' } } } },
    { type: 'text', from: { data: 'raw' }, encode: { update: { x: { value: 1 }, y: { value: 1 }, text: { field: 'k' } } } },
  ],
} as unknown as VgSpec

/** Invalidate everything found of the tuples rows stand for: a relink of a row (what a host's equal array does to its rows). */
const relink = (): void => withTupleOrigins(true, () => standFor({}, {}))

const cells = (scene: SceneRoot): unknown => Object.fromEntries([...datasetsOfScene(scene)].map(([k, v]) => [k, JSON.stringify(v)]))

describe('a tuple history is carried over an evaluation that keeps its build', () => {
  it('signal-only moves walk no row; a step that runs again records it once; every scene is the uncached one', () => {
    const mine = createChartSession()
    const reference = createChartSession()
    const inputs: RuntimeInput[] = [
      {}, ...[3, 7, 12, 20, 33].map((hv) => ({ signals: { hv, other: 1 } })),
      // `reads` runs its first step again (`other` was set): its history is recorded by that run, once
      { signals: { hv: 33, other: 5 } }, ...[34, 40, 2].map((hv) => ({ signals: { hv, other: 5 } })),
    ]
    const walked: number[] = []
    const walkedUncached: number[] = []
    const scenes: SceneRoot[] = []
    for (const input of inputs) {
      const before = stepCounts.historyRows
      scenes.push(mine.evaluate(spec, input))
      walked.push(stepCounts.historyRows - before)
    }
    // (the reference after: a relink invalidates what every session found, this one's too)
    inputs.forEach((input, i) => {
      relink()
      const before = stepCounts.historyRows
      const ref = reference.evaluate(spec, input)
      walkedUncached.push(stepCounts.historyRows - before)
      expect(cells(scenes[i]!)).toEqual(cells(ref))
      expect(renderSceneToSvg(scenes[i]!)).toBe(renderSceneToSvg(ref))
      // (a carried history is the same tuples: the rows the marks read are the very rows of the evaluation before)
      if (i > 0) for (const name of ['casts', 'raw']) expect(datasetsOfScene(scenes[i]!).get(name)).toBe(datasetsOfScene(scenes[i - 1]!).get(name))
    })
    // the mount records every history, and what it made says the derived datasets were given the same tuples (each row made stands
    // for a row given, as many as given): the first move walks nothing either
    expect(walked[0]).toBeGreaterThan(0)
    expect(walked[1]).toBe(0)
    // every later move walks nothing, but where `reads` ran again (its new history is checked once, on the move after it)
    expect(walked.slice(2, 6)).toEqual([0, 0, 0, 0])
    expect(walked[6]).toBeGreaterThan(0)
    expect(walked[7]).toBeLessThanOrEqual(rows.length)
    expect(walked.slice(8)).toEqual([0, 0])
    // (the counter counts: without what is carried, every evaluation walks the rows)
    for (const n of walkedUncached.slice(1)) expect(n).toBeGreaterThanOrEqual(3 * rows.length)
  })
})
