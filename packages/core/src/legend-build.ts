/**
 * How a scope's legends become scene groups and are placed (vega-parser legend.js and its encoders, as runtime.ts used to do inline):
 * the legend part of the engine (engine-parts.ts), so a chart without `legends` loads none of it. This module is the part's own:
 * importing it fills the slot. runtime.ts calls `legendGroup` through
 * the part's slot; this module reads the evaluation's own helpers from runtime.ts.
 */
import {
  axisObjectParam, chartGuides, compareInstances, encodeReadsLateScale, evalCode, failGuide, failPass, guideHost, guideScalar, guideStyles,
  guideTitle, NO_PROPS, paramsFailure, pointerOf, scaleNamedIsLate, takeLegendSlot, vetGuideLinks, within, withGuideGradients,
  countingLogs, guideInstance, guideKeyOf, guideRecordOf, guidesKeepable, keepGuide, keptGuideRecord, recordGuide, reportEvalError, type GuideRecord,
  type AbortPoint, type EvalContext, type PassMemory,
} from './runtime.js'
import { installPart, type EngineParts } from './engine-parts.js'
import './part-svgpath.js' // (a legend draws its gradient and its symbols from path data)
import { buildLegend as buildLegendGuide, entriesRefusal, legendType, placeLegendStack, type GuideHost, type Sides } from './guide-legend.js'
import { ExpressionFailure, isSignal, isUnencoded, itemAriaOf, type UserEncode } from './guide-encode.js'
import { chartLocale } from './locale.js'
import { LEGEND_SCALES } from './legend-scales.js'
import { holdsSignal, objectProperty } from './object-property.js'
import { valueKey } from './fingerprint.js'
import type { CompiledLegend, EncodeValue, SceneGroup } from './types.js'



/** A legend's group with what the accessible tree and the caption read of it (scene metadata only: the SVG does not change). */
function describedLegend(group: SceneGroup | null, legend: CompiledLegend, ctx: EvalContext): SceneGroup | null {
  if (group === null) return null
  // (these are read as written, so a signal object is not looked into)
  const zindex = +(legend.zindex as number) || undefined
  if (zindex) (group as unknown as { zindex?: number }).zindex = zindex
  // `aria: false` removes the legend from the accessibility tree (and marks it aria-hidden)
  ;(group as unknown as { aria?: boolean }).aria = (legend as { aria?: boolean }).aria
  // (vega's caption asks whether the legend's OWN spec has a title -- `datum.title` is `spec.title != null` -- so a
  // `config.legend.title` is no title to it)
  const ownSpec = (legend as { own?: { title?: unknown } }).own ?? legend
  const lt = guideTitle(ctx, ownSpec.title)
  if (lt) (group as unknown as { title?: string }).title = lt
  const ldesc = (legend as { description?: unknown }).description
  if (ldesc) group.description = ldesc as string
  const g = group as unknown as {
    legendScale?: string; legendChannels?: string[]; legendType?: string
    legendFormat?: unknown; legendFormatType?: unknown
  }
  // the channels the legend describes, in priority order (the first gives the legend its scale)
  const own = (legend.own ?? {}) as Record<string, unknown>
  g.legendChannels = LEGEND_SCALES.filter((k) => !!own[k])
  g.legendScale = g.legendChannels.map((k) => String(own[k]))[0]
  // (a legend group item whose encode never ran has no format for the caption to read)
  const unencoded = (group as unknown as { unencoded?: boolean }).unencoded === true
  // (read off the legend's group item, as for an axis)
  const item = (group as unknown as { legendItemFormat?: { format?: unknown; formatType?: unknown } }).legendItemFormat
  g.legendFormat = unencoded ? undefined : item?.format
  g.legendFormatType = unencoded ? undefined : item?.formatType
  // (the legend type is the kind of legend the builder drew: gradient, discrete bands or symbols)
  return group
}

/** A legend's explicit `values` (a literal array, a signal, or an array holding signals), or undefined. */
function resolveLegendValues(legend: CompiledLegend, ctx: EvalContext): unknown[] | undefined {
  const raw = (legend as { values?: unknown }).values
  if (raw == null) return undefined
  // (vega's `objectProperty`, as for an axis: signals at any depth; an expression that throws gives no value)
  const resolved = objectProperty(raw, (code) => {
    try { return evalCode(ctx, code) } catch { return undefined }
  })
  return Array.isArray(resolved) ? resolved : undefined
}

function buildLegend(legend: CompiledLegend, ctx: EvalContext, index: number): SceneGroup | null {
  return withGuideGradients(ctx, makeLegend(legend, ctx, index))
}

function makeLegend(legend: CompiledLegend, ctx: EvalContext, index: number): SceneGroup | null {
  const spec = (legend.own ?? NO_PROPS) as Record<string, unknown>
  const config = (legend.cfg ?? NO_PROPS) as Record<string, unknown>
  // vega-parser legend.js: the channels the legend maps, in LegendScales order; the first is the canonical scale
  const channels: Array<[string, string]> = []
  for (const c of LEGEND_SCALES) if (spec[c]) channels.push([c, String(spec[c])])
  if (!channels.length) return null
  const scale = ctx.scales.get(channels[0]![1])
  if (!scale) return null
  const scaleType = ctx.scaleTypes.get(channels[0]![1]) ?? ''
  // (the signals vega's LegendEntries is given are operators of their own, ranked just before it: one that throws stops the pass at the
  // legend)
  const lambda = paramsFailure(ctx, [spec.tickCount ?? config.tickCount, spec.symbolLimit ?? config.symbolLimit, spec.values, spec.tickMinStep, spec.formatType, spec.format])
  if (lambda !== undefined) {
    failPass(ctx, { axis: Infinity, legend: index }, lambda.error)
    return null
  }
  // vega's `_('tickCount')`: a signal is what it holds
  // (vega reads a legend's tick count, the config's included, and its values through `objectProperty`: signals at any depth)
  const tickCountRaw = axisObjectParam(spec.tickCount ?? config.tickCount, ctx)
  const values = resolveLegendValues({ values: spec.values } as unknown as CompiledLegend, ctx)
  const minstep = guideScalar(ctx, spec.tickMinStep) as number | undefined
  const formatSpecifier = guideScalar(ctx, spec.format)
  const formatType = guideScalar(ctx, spec.formatType) as string | undefined
  // What vega's LegendEntries refuses before it lists anything -- a tickCount interval string ('day', 'month', ...) on a scale that
  // is not a calendar, a format specifier the label format refuses -- makes it throw: the dataflow pass aborts there, and the
  // legend (and whatever comes after it in its scope) is never made (a scale ranked late in its own scope puts the failing
  // operator last: the legend is then made without its entries, and the rest of the scope is made)
  // The entries of a symbol legend are made in instances of their own, two levels below the legend's scope: the boxes of all
  // the entries in the first, a symbol and a label per entry in the next. They are the legend's children there, after the
  // instances of the scope's groups. A pass that stopped before an instance never made what it holds.
  const symbols = legendType(spec, scaleType) === 'symbol'
  const slot = symbols ? takeLegendSlot(ctx) : undefined
  const cut = ctx.abort.cut
  // (a gradient's labels are ranked after every other operator of the scope: made only where the pass went past them)
  let lateLabels = false
  if (legendType(spec, scaleType) === 'gradient' && !tickCountRaw) {
    // (the default tick count is an expression of the gradient's length, made where the scope first needs it)
    const length = spec.gradientLength ?? config.gradientLength
    const key = isSignal(length) ? length.signal : String(length)
    const seen = (ctx.scope.counts ??= new Set())
    lateLabels = !seen.has(key)
    seen.add(key)
  }
  // (a layout ranked after the instance comes after its late labels too)
  let labels: 'none' | undefined = lateLabels && cut !== undefined && cut.layout === undefined && compareInstances(ctx.scope.path, cut.path) === 0
    && !(cut.labels === true && cut.legend !== undefined && index <= cut.legend) ? 'none' : undefined
  // (the pass stopped in the encode of a mark that reads a late scale, in this very scope: a legend over a late scale is ranked after
  // that encode, and only what the legend's group and its title read of nothing late was made)
  let entriesFailed = cut?.lateScale === true && compareInstances(ctx.scope.path, cut.path) === 0 && (cut.legend === undefined || index > cut.legend) && scaleNamedIsLate(ctx.scope, channels[0]![1], ctx.chart)
  const refusal = entriesFailed ? undefined : entriesRefusal({ type: legendType(spec, scaleType), scale: scale as never, count: tickCountRaw, minstep, values, formatSpecifier, formatType, locale: chartLocale(ctx.chart.locale) })
  if (refusal !== undefined) {
    if (lateLabels) {
      // (the entries of a gradient whose labels are ranked last: the pass stops there, after the rest of the scope, and the legend
      // has its gradient and its title but no labels)
      failPass(ctx, { axis: Infinity, legend: index, labels: true }, refusal)
      labels = 'none'
    } else {
      const late = scaleNamedIsLate(ctx.scope, channels[0]![1], ctx.chart)
      failPass(ctx, { axis: Infinity, legend: index, ...(late ? { late: true } : {}) }, refusal)
      if (!late) return null
      entriesFailed = true
    }
  }
  const entries: 'none' | 'boxes' | undefined = slot === undefined || cut === undefined ? undefined
    : compareInstances([...ctx.scope.path, slot], cut.path) > 0 ? 'none'
      : compareInstances([...ctx.scope.path, slot, 0], cut.path) > 0 ? 'boxes' : undefined
  if (entriesFailed) {
    // (the kind of legend it would have been: vega-parser's legendType, decided before any entry is built; a gradient legend still has
    // its gradient item, unencoded. The title reads only the legend's datum, so it was made, encoded as any other title is)
    const kind = legendType(spec, scaleType)
    const host = guideHost(ctx)
    host.stopped = undefined
    let unrun: ReturnType<typeof buildLegendGuide>
    try {
      unrun = buildLegendGuide({
      store: undefined, keep: false,
      spec, config, encode: (legend.encode ?? NO_PROPS) as Record<string, UserEncode | undefined>,
      channels, scale: scale as never, scaleType, scaleOf: (name) => ctx.scales.get(name) as never,
      values, count: tickCountRaw, minstep, limit: +(guideScalar(ctx, spec.symbolLimit ?? config.symbolLimit) as number),
      formatSpecifier, formatType, locale: chartLocale(ctx.chart.locale), host, style: guideStyles(ctx), raw: true, entriesUnrun: true,
      })
    } catch (e) {
      if (!(e instanceof ExpressionFailure)) throw e
      failPass(ctx, { axis: Infinity, legend: index }, e.error)
      return null
    }
    failGuide(ctx, host, { axis: Infinity, legend: index, inside: true })
    const items = unrun.leaves.filter((it) => (it as { _part?: string })._part === 'title' || (it as { _part?: string })._part === 'gradient')
    // (the legend's own group item was encoded as any: its aria channels are its)
    const itemAria = itemAriaOf(unrun.group)
    return {
      marktype: 'group', role: 'legend', legendType: kind, _entriesPending: true, x: 0, y: 0, width: 0, height: 0, items,
      datum: unrun.datum, partMeta: unrun.partMeta, ...(unrun.partMeta.legend?.name ? { cssName: unrun.partMeta.legend.name } : {}),
      ...(itemAria !== undefined ? { itemAria } : {}), ...(kind === 'discrete' ? { madeMarks: ['entry'] } : {}),
    } as unknown as SceneGroup
  }
  const host = guideHost(ctx)
  host.stopped = undefined
  const guides = chartGuides(ctx.chart)
  // (a strip that reads a late scale is ranked after the title: guide-legend.ts `lateStrip`)
  const lateStrip = legendStripReadsLateScale(legend, spec, scaleType, channels[0]![1], ctx)
  // (an entry's size is read while the entries are listed -- an encode of the symbols or the labels that throws there is the
  // legend's entries operator failing: vega never makes the legend)
  let built: ReturnType<typeof buildLegendGuide>
  try {
    built = buildLegendGuide({
      store: guides.evals > 1 ? (guides.defs ??= new Map()) : undefined, keep: guides.evals > 1,
      spec, config, encode: (legend.encode ?? NO_PROPS) as Record<string, UserEncode | undefined>,
      channels, scale: scale as never, scaleType, scaleOf: (name) => ctx.scales.get(name) as never,
      values, count: tickCountRaw, minstep,
      limit: +(guideScalar(ctx, spec.symbolLimit ?? config.symbolLimit) as number),
      formatSpecifier, formatType,
      locale: chartLocale(ctx.chart.locale), host, style: guideStyles(ctx), raw: !!(ctx.rawGuides || ctx.legendsRaw),
      ...(ctx.passMemory !== undefined ? { relayout: legendMemory(ctx.passMemory, `l${ctx.scope.path.join('/')}:${index}`) } : {}),
      ...(entries !== undefined ? { entries } : {}),
      ...(lateLabels ? { lateLabels } : {}),
      ...(lateStrip ? { lateStrip } : {}),
      ...(labels !== undefined ? { labels } : {}),
      ...((ctx.rawGuides || ctx.legendsRaw) && slot !== undefined && (ctx.layoutThrew === true || ctx.legendsRaw === true || (cut !== undefined && entryGridRan(ctx.scope.path, slot, cut))) ? { entryGrid: true } : {}),
    })
  } catch (e) {
    // (an expression of the spec threw while the entries were listed -- an entry's size is read there: the legend's entries
    // operator fails, and vega never makes the legend)
    if (!(e instanceof ExpressionFailure)) throw e
    failPass(ctx, { axis: Infinity, legend: index }, e.error)
    return null
  }
  // (the grid of the entries threw: the layout of the instance that holds them is ranked after the last of them)
  if (built.gridError !== undefined) {
    const holder = [...ctx.scope.path, slot!]
    failPass(ctx, { path: [...holder, Infinity], axis: Infinity, late: true, layout: { items: [holder], at: 0 } }, built.gridError.error)
  }
  // (an encode of the entries threw in the instance that made them: the pass stopped there, and not in this scope)
  const stopped = host.stopped as GuideHost['stopped']
  const inEntries = stopped?.at !== undefined && stopped.at !== 'labels' && slot !== undefined
  // (a strip that threw reading a late scale: the failing operator is ranked with the late ones, so what reads no late scale was made)
  const stripFailed = lateStrip && stopped?.at === undefined && built.madeMarks?.includes('strip') === true
  failGuide(ctx, host, { axis: Infinity, legend: index, inside: true, ...(stripFailed ? { lateScale: true as const } : {}), ...(stopped?.at === 'labels' ? { labels: true as const } : {}), ...(inEntries ? { path: [...ctx.scope.path, slot!, ...(stopped!.at === 'entry' ? [] : [stopped!.entryIndex ?? 0])] } : {}) })
  const g = built.group
  const group = {
    marktype: 'group',
    role: 'legend',
    legendType: built.legendType,
    x: 0,
    y: 0,
    width: built.width,
    height: built.height,
    items: built.leaves,
    // (the legend group item's own datum: vega-parser legend.js)
    datum: built.datum,
    partMeta: built.partMeta,
    ...(built.partMeta.legend?.name ? { cssName: built.partMeta.legend.name } : {}),
    legendBounds: built.bounds,
    ...(itemAriaOf(built.group) ? { itemAria: itemAriaOf(built.group) } : {}),
    // what the legend layout reads off the group item
    legendProps: { orient: g.orient, offset: g.offset, x: g.x, y: g.y },
    legendItemFormat: { format: g.format, formatType: g.formatType },
    ...(isUnencoded(g) ? { unencoded: true } : {}),
    ...(g.strokeWidth !== undefined ? { strokeWidth: g.strokeWidth } : {}),
    ...pointerOf(g, true),
    // (a group item's `clip` clips what it holds to its box, a guide's as any group's: the legend's box is its laid-out size)
    ...(g.clip ? { contentClipBox: { w: built.width, h: built.height } } : {}),
    ...(built.madeMarks !== undefined ? { madeMarks: built.madeMarks, _entriesPending: true } : {}),
  } as unknown as SceneGroup
  vetGuideLinks(group, ctx)
  return group
}

/**
 * Whether the strip of a gradient or discrete-gradient legend (its gradient, or its bands) reads a scale ranked late. The bands
 * are drawn from the scale in their `enter` set, whatever the spec's encode says; the gradient's fill is the scale's gradient
 * unless the spec's `update` writes its own fill, which then decides (what it reads).
 */
function legendStripReadsLateScale(legend: CompiledLegend, spec: Record<string, unknown>, scaleType: string, scale: string, ctx: EvalContext): boolean {
  const kind = legendType(spec, scaleType)
  if (kind !== 'gradient' && kind !== 'discrete') return false
  if (kind === 'discrete') return scaleNamedIsLate(ctx.scope, scale, ctx.chart)
  const fill = (legend.encode as Record<string, UserEncode | undefined> | undefined)?.gradient?.update?.fill
  if (fill === undefined) return scaleNamedIsLate(ctx.scope, scale, ctx.chart)
  return encodeReadsLateScale({ fill } as Record<string, EncodeValue | EncodeValue[]>, ctx.scope, ctx.chart)
}

/** What a legend carries between the passes of a fit view. */
function legendMemory(memory: PassMemory, id: string): { was: string | undefined; note(state: string): void } {
  return { was: memory.prev?.legends.get(id), note: (state) => { memory.cur.legends.set(id, state) } }
}
/** A legend's scene group, described for the accessible tree and the caption: what runtime.ts records for each legend of a scope. */
export function legendGroup(legend: CompiledLegend, ctx: EvalContext, index: number): SceneGroup | null {
  return describedLegend(buildLegend(legend, ctx, index), legend, ctx)
}


/**
 * Whether the grid layout of a symbol legend's entries ran before the pass stopped at `cut`: its operator is ranked after the
 * instances that make the entries, so it did where none of them is at or after the cut.
 */
function entryGridRan(scopePath: readonly number[], slot: number, point: AbortPoint): boolean {
  const own = [...scopePath, slot]
  const cut = point.path
  // (a layout that threw is ranked after the instances its point names, and so after the grids of the entries they hold)
  if (point.layout !== undefined && within(cut, own)) return true
  if (cut.length > own.length && own.every((v, i) => cut[i] === v)) return false
  return compareInstances([...own, 0], cut) < 0
}

type LegendProps = { orient?: unknown; offset?: unknown; x?: unknown; y?: unknown }

/**
 * The legends of a scope (runtime.ts `buildAxisAndLegend`, for a scope that has any): each built (or kept, all of them together, as the
 * evaluation before placed them) and placed as a block per orient against the anchors -- the plot widened by the guides beside it.
 */
export function scopeLegends(
  ctx: EvalContext, legends: readonly CompiledLegend[], keep: boolean, anchorsOf: () => { xb: Sides; yb: Sides }, layoutW: number, layoutH: number,
): SceneGroup[] {
  const groups: SceneGroup[] = []
  // What placing the legends reads besides the legends themselves: the anchors, the plot's size and whether they are laid out.
  // `config.legend.layout`, as vega reads it (`objectProperty`): signals at any depth, the value they hold now
  const resolvedLayout = resolvedLegendLayout(ctx)
  const legendLayout = resolvedLayout.layout
  const placement = keep && legends.length > 0 && guidesKeepable(ctx) ? legendPlacementKey(anchorsOf(), layoutW, layoutH, ctx.rawGuides === true || ctx.legendsRaw === true) + '\u0001' + (resolvedLayout.key ?? valueKey(legendLayout)) : null
  // Every legend of the scope kept as the evaluation before placed it, when each is kept and they are placed against the same: the
  // placement of one depends on the others of its orient, so they are kept together or made again together (see `keptLegends`).
  const keptGroups = placement !== null ? keptLegends(ctx, legends, placement) : undefined
  const made = keptGroups ?? legends.map((legend, legendIndex) => {
    const key = keep ? guideKeyOf(legend, ctx) : null
    return recordGuide(legend, ctx, key, () => legendGroup(legend, ctx, legendIndex))
  })
  const built = made
    .map((group, i) => ({ legend: legends[i]!, group, props: ((group as unknown as { legendProps?: LegendProps } | null)?.legendProps ?? {}) as LegendProps }))
    .filter((x): x is { legend: CompiledLegend; group: SceneGroup; props: LegendProps } => x.group !== null)
    // A legend whose entries failed to build (an invalid tickCount interval
    // string) degenerates to a zero-size group with no items: vega still
    // creates it, but it renders nothing and takes no layout space.
    // (a legend only waiting for its entries is a group like any other)
    .filter((x) => (x.group as unknown as { _entriesPending?: boolean })._entriesPending === true || !(x.group.width === 0 && x.group.height === 0 && (x.group.items?.length ?? 0) === 0))

  // (placing a legend logs nothing it could log again: an `orient: none` legend's x and y are read, and logged, as it is placed, so
  // a placement that logged is not recorded)
  const placeLegends = (): void => {
    const { xb, yb } = anchorsOf()
    // group legends by orient ('none' skips the grid: vega leaves the item
    // at its unlayouted position, which is the origin)
    const byOrient = new Map<string, { legend: CompiledLegend; group: SceneGroup; props: LegendProps }[]>()
    for (const x of built) {
      // (vega: `item.orient || 'right'`)
      const orient = String(x.props.orient || 'right')
      // (a legend whose entries were never made has nothing to lay out: it stays where its encode put it)
      if ((x.group as unknown as { _entriesPending?: boolean })._entriesPending) continue
      if (orient === 'none') {
        // legendLayout leaves an `orient: none` legend where its x / y encode put it
        // (legendX / legendY); every other orient is zeroed and placed by the grid
        const lx = guideNumber(ctx, x.props.x)
        const ly = guideNumber(ctx, x.props.y)
        if (lx !== undefined) x.group.x = lx
        if (ly !== undefined) x.group.y = ly
        if (lx === undefined || ly === undefined) (x.group as unknown as { unplaced?: { x: boolean; y: boolean } }).unplaced = { x: lx === undefined, y: ly === undefined }
        continue
      }
      const list = byOrient.get(orient) ?? []
      list.push(x)
      byOrient.set(orient, list)
    }

    for (const [orient, list] of byOrient) {
      // Raw-guide mode skips the legend grid: the groups stay at (0,0) (the built legends are pushed unpositioned below).
      if (ctx.rawGuides || ctx.legendsRaw) continue
      placeLegendStack(orient, list.map((x) => x.group), list.map((x) => x.props.offset), legendLayout, xb, yb, layoutW, layoutH)
    }
  }
  const placed = built.length && keptGroups === undefined ? countingLogs(ctx, placeLegends).logged === 0 : true
  // (the legends this pass made and recorded are placed now: what they were placed against goes with them)
  if (placement !== null && keptGroups === undefined && placed && guidesKeepable(ctx)) {
    const instance = guideInstance(ctx)
    legends.forEach((legend, i) => {
      const record = guideRecordOf(ctx.draft, legend, instance)
      if (record !== undefined && record.group === made[i]) record.placement = placement
    })
  }
  for (const x of built) groups.push(x.group)
  return groups
}


/** What the legends of a scope are placed against (see `buildAxisAndLegend`), as a key: the anchors, the plot's size, the raw mode. */
const NO_LAYOUT: Record<string, unknown> = {}
/** (`valueKey` of the empty layout, which is the layout of nearly every chart: not computed on each evaluation) */
const NO_LAYOUT_KEY = valueKey(NO_LAYOUT)

/** A legend layout as the evaluation reads it, and its `valueKey` when it is the same on every evaluation. */
interface ResolvedLayout { layout: Record<string, unknown>; key: string | undefined }
const NO_RESOLVED: ResolvedLayout = { layout: NO_LAYOUT, key: NO_LAYOUT_KEY }
const STATIC_LAYOUTS = new WeakMap<object, ResolvedLayout>()

/**
 * `config.legend.layout` with the signals in it (at any depth, or the whole of it) resolved; none when it is no object. One that holds no
 * signal is resolved, and keyed, once: it is the same on every evaluation.
 */
function resolvedLegendLayout(ctx: EvalContext): ResolvedLayout {
  const raw = ctx.chart.legendLayout
  if (raw === undefined) return NO_RESOLVED
  const fixed = STATIC_LAYOUTS.get(raw)
  if (fixed !== undefined) return fixed
  const v = objectProperty(raw, (code) => {
    try { return evalCode(ctx, code) } catch (e) { reportEvalError(ctx, e); return undefined }
  })
  const layout = v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : NO_LAYOUT
  if (holdsSignal(raw)) return { layout, key: undefined }
  const resolved = { layout, key: valueKey(layout) }
  STATIC_LAYOUTS.set(raw, resolved)
  return resolved
}

function legendPlacementKey(anchors: { xb: Sides; yb: Sides }, w: number, h: number, raw: boolean): string {
  const { xb, yb } = anchors
  return `${xb.x1},${xb.y1},${xb.x2},${xb.y2}\u0001${yb.x1},${yb.y1},${yb.x2},${yb.y2}\u0001${w}x${h}\u0001${raw ? 1 : 0}`
}

/**
 * The groups of every legend of the scope as the evaluation before made and placed them, when each is kept (`keptGuideRecord`) and
 * was placed against what the legends are placed against now: the same anchors (the bounds of the content and the axes beside the
 * plot), plot size and raw mode, beside the same other legends (each kept too). A legend's place is then the place it has, and
 * nothing is placed. What making a legend wrote besides its group is written again: the instance slot of a symbol legend.
 * Undefined: they are all made again (and placed), every one of them.
 */
function keptLegends(ctx: EvalContext, legends: readonly CompiledLegend[], placement: string): SceneGroup[] | undefined {
  const records: GuideRecord[] = []
  for (const legend of legends) {
    const record = keptGuideRecord(legend, ctx, guideKeyOf(legend, ctx))
    if (record === undefined || record.placement !== placement) return undefined
    records.push(record)
  }
  return legends.map((legend, i) => {
    const record = records[i]!
    if (record.slotted === true) takeLegendSlot(ctx)
    return keepGuide(legend, ctx, record)
  })
}


/** A guide number that may be a `{signal}` (undefined when absent or not a number). */
function guideNumber(ctx: EvalContext, value: unknown): number | undefined {
  if (value && typeof value === 'object' && typeof (value as { signal?: unknown }).signal === 'string') {
    try { value = evalCode(ctx, (value as { signal: string }).signal) } catch { return undefined }
  }
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export const part: EngineParts['legend'] = { scopeLegends, legendType }
installPart('legend', part)
