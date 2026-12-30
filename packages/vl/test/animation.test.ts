// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { compile, VLCompileError } from '../src/index.js'
import { compileFrozen } from './helpers.js'

const ROWS = [
  { year: 1990, c: 'a', x: 1, y: 2 },
  { year: 1991, c: 'a', x: 2, y: 3 },
  { year: 1990, c: 'b', x: 3, y: 1 },
]
const timer = (extra: Record<string, unknown> = {}, name = 'anim') => ({ name, select: { type: 'point', on: 'timer', fields: ['year'], ...extra } })
const anim = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  data: { values: ROWS },
  params: [timer()],
  transform: [{ filter: { param: 'anim' } }],
  mark: 'point',
  encoding: { x: { field: 'x', type: 'quantitative' }, y: { field: 'y', type: 'quantitative' }, time: { field: 'year', type: 'ordinal' } },
  ...over,
})

describe('animation: a time channel with a timer selection', () => {
  const vg = compileFrozen(anim())
  const dataOf = (name: string): any => vg.data.find((d: any) => d.name === name)

  it('the selection is a store dataset the animation signals write to', () => {
    expect(vg.data[0]).toEqual({ name: 'anim_store' })
    const sig = (n: string): any => vg.signals.find((s: any) => s.name === n)
    expect(sig('anim_clock').on[0].events).toEqual({ type: 'timer', throttle: (1 / 60) * 1000 })
    expect(sig('anim_value').update).toBe("invert('time', eased_anim_clock)")
    expect(sig('anim_tuple_fields').value).toEqual([{ type: 'E', field: 'year' }])
    // (the frame's tuple and the store's edit are updates, so the first frame is in the store on the first pulse: vega-lite 6.5)
    expect(sig('anim_modify').update).toBe('modify("anim_store", anim_tuple, true)')
    expect(sig('anim_modify').on).toBeUndefined()
    expect(sig('anim').update).toBe('vlSelectionResolve("anim_store", "union", true, true)')
    expect(sig('anim_tuple').update).toBe('{unit: "", fields: anim_tuple_fields, values: [anim_value ? anim_value : min_extent]}')
    expect(sig('anim_tuple').on).toBeUndefined()
  })

  it('the frame filter leaves the main dataset for the dataset the marks read; scales keep the whole data', () => {
    const main = dataOf('data_0')
    expect(JSON.stringify(main.transform)).not.toContain('vlSelectionTest')
    expect(dataOf('data_0_curr')).toEqual({
      name: 'data_0_curr', source: 'data_0',
      transform: [{ type: 'filter', expr: '!length(data("anim_store")) || vlSelectionTest("anim_store", datum)' }],
    })
    expect(vg.marks[0].from).toEqual({ data: 'data_0_curr' })
    expect(vg.marks[0].interactive).toBe(true)
    expect(vg.marks[0].encode.update.cursor).toEqual({ value: 'pointer' })
    expect(vg.scales.find((s: any) => s.name === 'x').domain.data).toBe('data_0')
  })

  it('the time scale is a band scale, one step per frame (2 fps by default)', () => {
    expect(vg.scales.find((s: any) => s.name === 'time')).toEqual({ name: 'time', type: 'band', domain: { data: 'data_0', field: 'year', sort: true }, range: { step: 500 } })
    expect(compileFrozen(anim({ config: { scale: { framesPerSecond: 8, animationDuration: 9 } } })).scales.find((s: any) => s.name === 'time').range).toEqual({ step: 125 })
    expect(vg.axes.map((a: any) => a.scale)).not.toContain('time')
    expect(vg.legends).toBeUndefined()
  })

  it('empty: false is a predicate that selects nothing until the store has a tuple', () => {
    const v = compileFrozen(anim({ transform: [{ filter: { param: 'anim', empty: false } }] }))
    expect(v.data.find((d: any) => d.name === 'data_0_curr').transform[0].expr).toBe('length(data("anim_store")) && vlSelectionTest("anim_store", datum)')
  })

  it('an unfiltered mark source is a pass-through main dataset; encodings projects the time field', () => {
    const v = compileFrozen({
      data: { name: 'tbl', values: ROWS }, params: [{ name: 'anim', select: { type: 'point', on: 'timer', encodings: ['time'] } }],
      transform: [{ filter: { param: 'anim' } }], mark: 'text', encoding: { text: { field: 'c', type: 'nominal' }, time: { field: 'year', type: 'ordinal' } },
    })
    expect(v.data.map((d: any) => d.name)).toEqual(['anim_store', 'tbl', 'data_0', 'data_0_curr'])
    expect(v.data[2]).toEqual({ name: 'data_0', source: 'tbl', transform: [] })
    expect(v.signals.find((s: any) => s.name === 'anim_tuple_fields').value).toEqual([{ field: 'year', channel: 'time', type: 'E' }])
  })

  it('the timer selection is not drawn as a brush', () => {
    expect(JSON.stringify(vg.marks)).not.toContain('brush')
  })
})

/**
 * What vega-lite 6.4.3 makes of each spec below, and what vega 6.3.1 makes of that (`pnpm --filter @aster-charts/conformance exec node
 * scripts/classify-animation-refusals.mjs` prints it): the refusals are two kinds, and the title of each group says which.
 */
type Refusal = [string, Record<string, unknown>, RegExp]

describe('animation: refusals of what vega-lite compiles to a chart that vega cannot run (a dataset it never defines, an unknown or duplicate signal) or that it throws on', () => {
  const cases: Refusal[] = [
    ['a time channel without a timer selection', anim({ params: undefined, transform: undefined }), /needs a timer selection and its frame filter/],
    ['a timer selection without the filter', anim({ transform: [] }), /needs a timer selection and its frame filter/],
    ['a selection by row id (no fields, no encodings): its filter is not one vega-lite moves out of the main dataset', anim({ params: [{ name: 'anim', select: { type: 'point', on: 'timer' } }] }), /needs a timer selection and its frame filter/],
    // (vega-lite 6.5 writes the frame's tuple as an update that reads the item of an event as the chart starts: vega cannot run it)
    ['a selection by row id (no fields, no encodings) with no time channel', anim({ params: [{ name: 'anim', select: { type: 'point', on: 'timer' } }], transform: [], encoding: { x: { field: 'x', type: 'quantitative' } } }), /selects by the row identifier/],
    ['a reserved signal name', anim({ params: [timer({}, 'anim_clock')], transform: [{ filter: { param: 'anim_clock' } }] }), /signal an animation defines/],
    ['a non-timer point selection', anim({ params: [{ name: 'anim', select: { type: 'point', on: 'click', fields: ['year'] } }] }), /needs a timer selection and its frame filter/],
    ['a param predicate on a non-timer parameter', anim({ transform: [{ filter: { param: 'nope' } }, { filter: { param: 'anim' } }] }), /is not declared in `params`/],
    ['a time channel with a sort', anim({ encoding: { x: { field: 'x', type: 'quantitative' }, time: { field: 'year', type: 'ordinal', sort: 'descending' } } }), /time\.sort/],
    ['an animated concat child', { hconcat: [anim()] }, /(single top-level unit|selection\/param predicates)/],
    ['an animated boxplot', anim({ mark: 'boxplot', encoding: { x: { field: 'c', type: 'nominal' }, y: { field: 'y', type: 'quantitative' }, time: { field: 'year', type: 'ordinal' } } }), /composite mark/],
    ['an animated line with a point overlay', anim({ mark: { type: 'line', point: true } }), /overlay/],
    ['an animated faceted unit', anim({ encoding: { x: { field: 'x', type: 'quantitative' }, time: { field: 'year', type: 'ordinal' }, column: { field: 'c', type: 'nominal' } } }), /faceted/],
  ]
  for (const [name, spec, message] of cases) {
    it(`refuses ${name}`, () => {
      expect(() => compile(spec as never)).toThrowError(VLCompileError)
      expect(() => compile(spec as never)).toThrowError(message)
    })
  }
})

describe('animation: what vega-lite compiles and vega runs compiles here (conformance/test/vl-anim-forms.test.ts runs each against vega-lite)', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['a timer selection without a time channel', anim({ encoding: { x: { field: 'x', type: 'quantitative' } } })],
    ['fields and encodings together', anim({ params: [timer({ encodings: ['time'] })] })],
    ['encodings other than time', anim({ params: [{ name: 'anim', select: { type: 'point', on: 'timer', encodings: ['x'] } }] })],
    ['a time unit projected through encodings', anim({ params: [{ name: 'anim', select: { type: 'point', on: 'timer', encodings: ['time'] } }], encoding: { x: { field: 'x', type: 'quantitative' }, time: { field: 'year', type: 'temporal', timeUnit: 'year' } } })],
    ['a second timer selection', anim({ params: [timer(), timer({}, 'other')] })],
    ['an extra selection option', anim({ params: [timer({ toggle: true })] })],
    ['a bound timer', anim({ params: [{ ...timer(), bind: { input: 'checkbox' } }] })],
    ['a time channel with an aggregate', anim({ encoding: { x: { field: 'x', type: 'quantitative' }, time: { field: 'year', type: 'ordinal', aggregate: 'max' } } })],
    ['an animated layer', { data: { values: ROWS }, layer: [anim()] }],
  ]
  for (const [name, spec] of cases) {
    it(`compiles ${name}`, () => {
      expect(() => compile(spec as never)).not.toThrow()
    })
  }
  it('a timer selection without a time channel reads a scale that is not there, as vega-lite writes it, and draws every row', () => {
    const vg = compileFrozen(anim({ encoding: { x: { field: 'x', type: 'quantitative' } } }))
    expect(vg.signals.find((s: any) => s.name === 'anim_domain').init).toBe("domain('undefined')")
    expect(vg.marks[0].from).toEqual({ data: 'data_0' })
    expect(vg.data.find((d: any) => d.name === 'data_0_curr').source).toBe('data_0')
    expect(JSON.stringify(vg.data.find((d: any) => d.name === 'data_0').transform)).not.toContain('vlSelectionTest')
  })
  it('an animated layer reads the frame dataset, and names its unit', () => {
    const vg = compileFrozen({ data: { values: ROWS }, layer: [anim()] })
    expect(vg.marks[0].from.data).toMatch(/^data_\d+_curr$/)
    expect(vg.signals.find((s: any) => s.name === 'anim_tuple').update).toContain('unit: "layer_0"')
  })
})

describe('animation: refusals', () => {
  it('a frame filter that lands before an aggregate with a raw-table sort is refused, not mis-compiled', () => {
    const spec = anim({
      transform: [{ filter: { param: 'anim' } }],
      encoding: { x: { field: 'c', type: 'nominal', sort: { field: 'y', op: 'sum' } }, y: { field: 'y', type: 'quantitative', aggregate: 'sum' }, time: { field: 'year', type: 'ordinal' } },
      mark: 'bar',
    })
    expect(() => compile(spec as never)).toThrowError(/pre-aggregation table/)
  })
})
