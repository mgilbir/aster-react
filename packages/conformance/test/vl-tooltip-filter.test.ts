// @vitest-environment node
/**
 * vega-lite 6.5: a tooltip field shown only where its `filter` holds (tooltip.ts tooltipFilterExpression), the description the encoding
 * makes the same way (aria.ts ariaDescription), and `tooltip: false` leaving a field out of both. Tooltips are not in the SVG, so each
 * item's `tooltip` and `description` are compared as vega computes them, from vega-lite 6.5's output and from Aster's, item by item.
 */
import { describe, expect, it } from 'vitest'
import * as vega from 'vega'
import * as vl from 'vega-lite'
import { compile } from '@aster-charts/vl'
import { forEngines } from '../src/engines.js'

type Obj = Record<string, unknown>
const quiet = { level: () => quiet, warn: () => quiet, info: () => quiet, debug: () => quiet, error: () => quiet }
const values = [{ c: 'a', v: 0, w: null, t: '2020-03-01' }, { c: 'b', v: 2, w: 5, t: '2021-07-01' }, { c: 'c', v: 7, w: 1, t: '2021-01-01' }]
const CASES: Record<string, unknown[]> = {
  'a field filtered by valid, one by not equal, one shown always': [{ field: 'c', type: 'nominal' }, { field: 'w', type: 'quantitative', filter: { valid: true } }, { field: 'v', type: 'quantitative', filter: { not: { equal: 0 } } }],
  'every field filtered (no field shown is no tooltip)': [{ field: 'w', type: 'quantitative', filter: { valid: true } }, { field: 'v', type: 'quantitative', filter: { and: [{ gt: 0 }, { lt: 5 }] } }],
  'one field, filtered by oneOf': [{ field: 'v', type: 'quantitative', filter: { oneOf: [2, 3] } }],
  'an aggregated field filtered by range': [{ field: 'v', aggregate: 'sum', type: 'quantitative', filter: { range: [1, 5] } }, { field: 'c', type: 'nominal' }],
  'a time-unit field filtered by its unit': [{ field: 't', timeUnit: 'year', type: 'temporal', filter: { equal: 2021 } }],
  'a field left out by tooltip: false': [{ field: 'c', type: 'nominal', tooltip: false }, { field: 'v', type: 'quantitative' }],
}

/** What vega computes of each item of a spec's rect mark (the spec is copied: one engine's output is not the other's input). */
async function itemsOf(spec: Obj): Promise<string[]> {
  const view = new vega.View(vega.parse(structuredClone(spec) as never), { renderer: 'none' })
  await view.runAsync()
  const root = (view.scenegraph() as unknown as { root: unknown }).root as unknown as { items: Array<{ items: Array<{ marktype: string; items: Obj[] }> }> }
  const rect = root.items[0]!.items.find((m) => m.marktype === 'rect')!
  const out = rect.items.map((i) => JSON.stringify([i.tooltip, i.description]))
  view.finalize()
  return out
}

describe('@aster-charts/vl == vega-lite 6.5: tooltip filters and tooltip: false', () => {
  for (const [name, tooltip] of Object.entries(CASES)) {
    for (const how of ['the tooltip channel', 'the mark tooltip of the encoding'] as const) {
      it(`${name}, through ${how}`, async () => {
        const off = name.includes('tooltip: false')
        const spec: Obj = how === 'the tooltip channel'
          ? { data: { values }, mark: 'bar', encoding: { x: { field: 'c', type: 'nominal' }, y: { field: 'v', type: 'quantitative' }, tooltip } }
          : { data: { values }, mark: { type: 'bar', tooltip: true }, encoding: { x: { field: 'c', type: 'nominal', ...(off ? { tooltip: false } : {}) }, y: { field: 'v', type: 'quantitative' } } }
        const [want, got] = await forEngines(spec, (oracle, aster) => Promise.all([
          itemsOf(vl.compile(oracle as never, { logger: quiet as never }).spec as unknown as Obj),
          itemsOf(compile(aster as never) as Obj),
        ]))
        expect(got).toEqual(want)
        // (not vacuous: a filter or a field left out shows in what vega computes -- a row without the field, a row with no tooltip)
        expect(want.length).toBe(values.length)
        if (how === 'the tooltip channel' && name.startsWith('a field filtered by valid')) expect(want.filter((w) => w.includes('"w":')).length).toBe(2)
        if (how === 'the tooltip channel' && name.startsWith('every field filtered')) expect(want.some((w) => w.startsWith('[null,'))).toBe(true)
        if (how === 'the mark tooltip of the encoding' && off) expect(want.every((w) => !w.includes('"c":'))).toBe(true)
      })
    }
  }
})
