/**
 * A from-scratch Vega-Lite compiler: Vega-Lite -> Vega.
 *
 * Coverage grows mark/channel by mark/channel, each step verified by rendering
 * parity against the pinned vega-lite oracle (the conformance harness renders
 * both and compares canonicalized SVG). Spec names may differ from the
 * oracle's; the rendered output must not.
 */

import { EXPRESSION_KEYS, LEGEND_SCALE_PROPS, relabelUnits, renameDataRefs, renameExpr, renameFragment, userExpression } from './embed.js'
import { refuseUndeclaredNames } from './declared.js'
import { mergeBins, mergeChainedBins, optimizeData } from './optimize.js'
import { tokenize } from './expr-tokens.js'
import { VLCompileError, pushAll, flatField, datumRef as dref, genName, safeKey, splitAccessPath, dict, isObj as isObject, own, setOwn } from './names.js'
import { vlCheck, vlCheckLoaded } from './check-slot.js'
import { cloneSpecStructure, compiledAgain, detachRows, isRows, jsonWithRows, keepCompile, sameJson, stringifyWithoutRows, withRows, type Kept, type RowPayloads } from './rows.js'
import { forwardedMarkProps, ignoredMarkProps } from './mark-props.js'
import { ARMING, consumeAll, consuming, derive, deriveDeep, deriveWithout, ignore, ignoreUnread, peek, peekKey, pick, refuseUnconsumed, transfer, withConsumption } from './consume.js'
import { markChannelCompatible } from './channels.js'
import { predicateExpr, domainValueExpr, dateTimeToExpr, valueArray, isDateTime as isDateTimeValue } from './predicate.js'
import {
  SELECTION_ID, STORE, assembleSelectionScaleDomain, assembleTopLevelSelectionSignals, assembleUnitSelectionData,
  assembleFacetSignals, assembleUnitSelectionMarks, assembleUnitSelectionSignals, interactiveLegendSelections, parseUnitSelections, requiresSelectionId, selectionPredicate,
  stringValue, varName, type ParamPredicate, type Selection, type SelUnit,
} from './selection.js'
import { NAMED_TITLES, compositeMarkOf, isGiven, markGiven } from './composite-marks.js'
import { derivesFrom, isSynthesizedOrder, mergeEncoding, normalizeUnits } from './composite.js'
import { timeScaleRange } from './animation.js'
import { fieldsTitle, mergeGuideTitles, titleText, writtenTitle, type GuideTitle, type TitledField } from './titles.js'
import { orientationOf, type Position } from './orient.js'
import { nonPositionScaleType } from './scaletype.js'
import { scalePropApplies, scaleTypeFits, zeroByDefault } from './scaleprops.js'
import { isTimerSelection, selectionExtent } from './selection.js'
import { canonicalJson } from './selection-model.js'
import { ASSEMBLED_FROM, GEO_POSITION_CHANNELS, assembleProjection, finalProjectionName, geoDataTransforms, geoshapeTransform, hasProjection, mergeLayerProjections, parseUnitProjection, renameComponentSignals, type GeoUnit, type ProjectionComponent, type UnitGeo } from './geo.js'
import { scaleConfigOf, discreteStep, viewDiscreteStep, viewContinuousSize, viewDiscreteSize, sizeRange, countRange, discreteCount, usesUnaggregatedDomain, type ScaleCfg } from './scaleconfig.js'
import { getTimeUnitParts, normalizeTimeUnit, timeUnitFieldName, timeUnitTransform, type NormalTimeUnit } from './timeunit.js'
import { PARAM_EXTENTS, binNames, binTransforms, isParameterExtent, imputeTransforms, normalizeBin, translateTransforms, type BinParams, type TransformContext, type TranslateState } from './transforms.js'

const VEGA_SCHEMA = 'https://vega.github.io/schema/vega/v6.json'

export { VLCompileError }

// --- spec types (structural, loose) ------------------------------------------

export type VLSpec = Record<string, unknown>

export interface ChannelDef {
  field?: string
  type?: string
  aggregate?: string
  bin?: boolean | Record<string, unknown>
  timeUnit?: string
  sort?: unknown
  stack?: unknown
  axis?: unknown
  scale?: Record<string, unknown>
  legend?: unknown
  value?: unknown
  title?: unknown
  format?: unknown
  condition?: unknown
  datum?: unknown
  expr?: unknown
  [k: string]: unknown
}

export interface FieldDef {
  /** the unit encodes this x / y's offset channel too (xOffset / yOffset): its discrete scale is a band (scale/type.ts hasNestedOffsetScale) */
  nestedOffset?: boolean
  /** the title config.fieldTitle / config.countTitle give a field with no title of its own */
  autoTitle?: string
  channel: string
  /** The flat, access-path-safe key every internal reference uses (see names.ts flatField). */
  field: string
  /** The user's field text, for titles. */
  source: string
  /** Expression materializing `field` from a nested/escaped source path (pipeline start). */
  flatExpr?: string
  type: string
  aggregate?: string
  /** the position's secondary channel is a datum (a datum is no field of the encoding, but it makes the position a range all the same) */
  secondDatum?: boolean
  /** the field comes from a condition (the channel itself has none) */
  fromCondition?: boolean
  /** the condition the field comes from: its `format`, `formatType` and `timeUnit` are the field's own, the channel has none */
  conditionRaw?: Record<string, unknown>
  /** `scale: null`: the field's values are used as they are (no scale, no legend) */
  noScale?: boolean
  /** a `datum` def (no field): the constant is mapped through the channel's scale */
  datum?: unknown
  datumOnly?: boolean
  /** argmax/argmin aggregates: the arg field's flat key and the value path read from the winning row. */
  argAgg?: { op: 'argmax' | 'argmin'; arg: string; argSource: string; valuePath: string }
  /** the parameter of a parameterized aggregate (`{exponential: 0.5}`: vega's `aggregate_params`, vega-lite 6.5) */
  aggParam?: number
  bin?: boolean | Record<string, unknown>
  /** normalized bin params (maxbins default applied) when `bin` is set */
  binParams?: BinParams
  /** the time unit string WITHOUT the utc prefix (e.g. "yearmonth") */
  timeUnit?: string
  /** normalized time unit (utc flag, step) */
  tu?: NormalTimeUnit
  sort?: unknown
  stack?: unknown
  bandPosition?: number
  axis?: Record<string, unknown> | null
  scale?: Record<string, unknown>
  /** The scale type the spec asked for when the channel or the data could not use it (`scale` no longer holds it; the text of a value still reads it). */
  requestedScaleType?: string
  legend?: Record<string, unknown> | null
  title?: unknown
  raw: ChannelDef
}

const POSITIONAL = new Set(['x', 'y', 'x2', 'y2', 'xError', 'xError2', 'yError', 'yError2'])
const C = {
  blue: '#4c78a8',
  barPaddingInner: 0.1,
  pointPadding: 0.5,
  pointOpacity: 0.7,
  bandSize: 5,
  continuousBandSize: 5,
  // vega-lite getViewConfigDiscreteStep default (20) minus 2
  defaultStep: 18,
}

// --- entry -------------------------------------------------------------------

/**
 * Compile a Vega-Lite spec to Vega.
 *
 * The input is never mutated: its structure is copied before anything is edited (so every downstream in-place edit lands on the
 * private copy; once for each pass, see `compileTwice`). The rows of its inline data are NOT copied: the compiled spec holds the
 * caller's row objects, as `docs/API.md` says. It is validated against the explicit
 * support tables in validate.ts. Unsupported or invalid input throws a
 * VLCompileError naming the feature; it is never silently degraded.
 */
export function compile(input: VLSpec): VLSpec {
  const payloads: RowPayloads = new Set()
  return withRows(payloads, () => {
    const out = compileTwice(input, payloads)
    detachRows(out, payloads)
    if (keeping) kept = keepCompile(input, out)
    return out
  })
}

// (`compileAgain`'s: the compile in progress is kept, and what it left (rows.ts `keepCompile`); the specs of the last compiles kept,
// newest last, weakly: a spec no one holds is gone, and its compile with it)
let keeping = false
let kept: Kept | undefined
let keptSpecs: WeakRef<object>[] = []
const keptOf = new WeakMap<object, Kept>()

/**
 * `compile`, or the compile of a spec it compiled before and that is the same again (`compiledAgain`): a chart whose first render waits
 * for a part of the engine is rendered anew from nothing once it is loaded, its spec made again by the component that made it (a memo
 * of the tree that waited), a new object of the same content, often of new rows. A spec is the same again when its structure is the
 * one compiled, so an edit in place since is a new spec. (With the check withdrawn since, the spec is refused as compile refuses it.)
 */
export function compileAgain(input: VLSpec): VLSpec {
  let out: VLSpec | undefined
  for (let i = keptSpecs.length - 1; !out && vlCheckLoaded() && i >= 0; i--) {
    const k = keptOf.get(keptSpecs[i]!.deref() as object)
    if (k && (out = compiledAgain(k, input))) kept = { snap: cloneSpecStructure(input, new Set()), out }
  }
  keeping = !out
  try {
    out ??= compile(input)
  } finally {
    keeping = false
  }
  if (kept) {
    keptSpecs = [...keptSpecs.filter((r) => r.deref() !== undefined && r.deref() !== input).slice(-3), new WeakRef(input)]
    keptOf.set(input, kept)
  }
  kept = undefined
  return out
}

function compileTwice(input: VLSpec, payloads: RowPayloads): VLSpec {
  const first = compileOnce(input, payloads)
  // model.parse(): every view's selections are parsed BEFORE any view's data, so a predicate may name a selection that a view later in the
  // spec declares (a filter in one concat child, the brush in the next). A first pass finds those names, a second one resolves them.
  // The same goes for a lookup from a selection: the view that declares the selection makes the dataset of its selected rows, and
  // learns that a later view looks it up only from the first pass.
  const forwardSelections = first.misses.size > 0 && [...first.misses].some((n) => first.selections.has(n)) ? first.selections : undefined
  const forwardLookups = first.lookups.size > 0 ? first.lookups : undefined
  const out = !forwardSelections && !forwardLookups ? first.out : compileOnce(input, payloads, forwardSelections, forwardLookups).out
  // (one walk of the output checks both: the names each scope declares, then the names its expressions read)
  refuseUndeclaredNames(out, (node, where) => refuseDuplicateNames(node, where, node === out))
  return out
}

/**
 * Vega refuses a spec that declares a signal, a dataset, a scale or a projection twice in one scope ("Duplicate signal name"); so does
 * vega-lite's output for the same specs. They are spec names the gate cannot see collide - a parameter named as a name the compiler
 * makes (`unit` beside a selection, `x_step`), one selection name in two layers, two views of one name - and are refused here, by name,
 * one scope at a time (`node`: the root, or a group mark; declared.ts refuseUndeclaredNames walks to each).
 */
// (a named mark is a dataset of its scope too: Vega's "Duplicate data set name"; the root's own size, padding, autosize and background
// signals are Vega's, which a spec's signal of that name updates rather than declares again)
const NAME_KINDS: ReadonlyArray<readonly [readonly string[], string]> = [[['signals'], 'signal'], [['data', 'marks'], 'dataset'], [['scales'], 'scale'], [['projections'], 'projection']]
const VEGA_ROOT_SIGNALS: ReadonlySet<string> = new Set(['width', 'height', 'padding', 'autosize', 'background'])
function refuseDuplicateNames(node: Record<string, unknown>, where: string, root: boolean): void {
  for (const [keys, what] of NAME_KINDS) {
    let seen: Set<string> | undefined
    for (const key of keys) {
      const list = node[key] ?? []
      for (const d of Array.isArray(list) ? list : [list]) {
        const name = isObject(d) ? d.name : undefined
        if (typeof name !== 'string' || (root && what === 'signal' && VEGA_ROOT_SIGNALS.has(name))) continue
        if (seen?.has(name)) {
          throw new VLCompileError(`the compiled ${where} declares the Vega ${what} "${name}" twice, which Vega (and vega-lite 6.4.3's output) refuses: two names of the spec collide - a parameter named as a name the compiler makes (\`unit\` beside a selection, \`x_step\`), one selection name in two views, or two views of one \`name\`; rename one`)
        }
        (seen ??= new Set()).add(name)
      }
    }
  }
}

/** The root properties of a spec the consumption check does not hold the compiler to (compileOnce). */
const PLAIN_AT_ROOT: ReadonlySet<string> = new Set(['config'])

function compileOnce(input: VLSpec, payloads: RowPayloads, forward?: ReadonlyMap<string, Selection>, forwardLookups?: ReadonlyMap<string, { name: string }>): { out: VLSpec; misses: ReadonlySet<string>; selections: ReadonlyMap<string, Selection>; lookups: ReadonlyMap<string, { name: string }> } {
  return withConsumption(() => {
    // (the copy is armed while it is made: every property of the spec has to be read by the compile, or it is refused at the end
    // (consume.ts). The config is defaults: a block applies where the spec has something it configures, and validate.ts checks its
    // keys; what the check holds the compiler to is the spec, so the config is copied plain. Validating reads every property, so it
    // runs under `peek`)
    const spec = cloneSpecStructure(input, payloads, ARMING, PLAIN_AT_ROOT)
    const check = vlCheck()
    peek(() => check.validateSpec(spec))
    const result = compileValidated(spec, forward, forwardLookups)
    refuseUnconsumed()
    return result
  })
}

function compileValidated(spec: VLSpec, forward?: ReadonlyMap<string, Selection>, forwardLookups?: ReadonlyMap<string, { name: string }>): { out: VLSpec; misses: ReadonlySet<string>; selections: ReadonlyMap<string, Selection>; lookups: ReadonlyMap<string, { name: string }> } {
  const userConfig = userConfigOf(spec)
  peek(() => normalizeNestedFacetedUnits(spec, false))
  applyCompositionConfig(spec, spec)
  const normalized = normalizeUnits(spec, userConfig, unitStackProps) as VLSpec
  // (the overlays are layers now: `config.<mark>.point / line` have done their job)
  if (userConfig) {
    const cfg = derive(userConfig)
    for (const m of ['line', 'area', 'rule', 'trail']) {
      if (isObject(cfg[m])) cfg[m] = Object.fromEntries(Object.entries(cfg[m] as Record<string, unknown>).filter(([k]) => k !== 'point' && k !== 'line'))
    }
    normalized.config = cfg
  }
  peek(() => imageAsRect(normalized))
  peek(() => pushSelectionParams(normalized, []))
  const ctx = makeCtx(normalized)
  ctx.userConfig = userConfig
  if (forward) ctx.forwardSelections = forward
  if (forwardLookups) for (const [param, lookup] of forwardLookups) ctx.selectionLookups.set(param, lookup)
  const compiled = compileView(normalized, ctx)
  const selParts = SEL_PARTS.get(compiled)
  if (selParts) compiled.data = [...selParts.data, ...((compiled.data as Record<string, unknown>[] | undefined) ?? [])]
  const out = finalizeData(compiled, ctx)
  dropSelfSizeSignals(out)
  narrowFitToSteps(out, peekKey(normalized, 'autosize') === undefined)
  optimizeData(out, (name) => name.startsWith(ctx.dn(0).slice(0, -1)), (name) => ctx.userDataNames.has(name))
  // a named view names its marks after itself (vega-lite `model.getName`): `chart_marks` (the views of a repeat name themselves)
  if (typeof normalized.name === 'string' && normalized.name !== '' && normalized.repeat === undefined && Array.isArray(out.marks)) {
    out.marks = (out.marks as Record<string, unknown>[]).map((m) => prefixMarkNames(m, `${varName(normalized.name as string)}_`, ctx.namedPrefixes))
  }
  const signals = paramSignals(normalized)
  const layoutSignals = (out.signals as Record<string, unknown>[] | undefined) ?? []
  if (selParts) {
    // vega-lite's order: layout signals, the selections' top-level signals, the variable params, then the units' own
    out.signals = [...layoutSignals, ...selParts.top([]), ...signals, ...selParts.unit]
  } else if (signals.length) {
    // (vega-lite's order: layout signals, then the variable params)
    out.signals = [...layoutSignals, ...signals]
  }
  if (typeof normalized.name === 'string' && normalized.name !== '') nameViewParts(out, `${varName(normalized.name)}_`, ctx.namedPrefixes, normalized.name)
  assertNoGeoSignalClash(out)
  assembleGuides(out)
  // (vega-lite passes the spec's metadata through as it is: TopLevel.usermeta)
  if (normalized.usermeta !== undefined) out.usermeta = normalized.usermeta
  // (a dataset no view names: vega-lite emits nothing for it)
  const datasets = peekKey(normalized, 'datasets')
  if (isObject(datasets)) for (const k of Object.keys(datasets)) if (!ctx.userDataNames.has(k) || !referencedDataset(normalized, k)) ignore(datasets, k, 'no view reads it')
  return { out: exprRefsToSignals(out) as VLSpec, misses: ctx.selectionMisses, selections: ctx.selections, lookups: ctx.selectionLookups }
}


/**
 * axis/assemble.ts assembleAxis: a conditional axis property (`gridColor: {condition: {test, value}, value}`) is a custom
 * encoding of its part (grid / ticks / labels) for the corresponding Vega property, or a signal for the few that have no
 * fixed Vega property. Grid properties belong to the grid axis only.
 */
const CONDITIONAL_AXIS_PROPS: Record<string, { part: string; vgProp: string } | null> = {
  labelAlign: { part: 'labels', vgProp: 'align' }, labelBaseline: { part: 'labels', vgProp: 'baseline' }, labelColor: { part: 'labels', vgProp: 'fill' },
  labelFont: { part: 'labels', vgProp: 'font' }, labelFontSize: { part: 'labels', vgProp: 'fontSize' }, labelFontStyle: { part: 'labels', vgProp: 'fontStyle' },
  labelFontWeight: { part: 'labels', vgProp: 'fontWeight' }, labelOpacity: { part: 'labels', vgProp: 'opacity' }, labelOffset: null, labelPadding: null,
  gridColor: { part: 'grid', vgProp: 'stroke' }, gridDash: { part: 'grid', vgProp: 'strokeDash' }, gridDashOffset: { part: 'grid', vgProp: 'strokeDashOffset' },
  gridOpacity: { part: 'grid', vgProp: 'opacity' }, gridWidth: { part: 'grid', vgProp: 'strokeWidth' },
  tickColor: { part: 'ticks', vgProp: 'stroke' }, tickDash: { part: 'ticks', vgProp: 'strokeDash' }, tickDashOffset: { part: 'ticks', vgProp: 'strokeDashOffset' },
  tickOpacity: { part: 'ticks', vgProp: 'opacity' }, tickSize: null, tickWidth: { part: 'ticks', vgProp: 'strokeWidth' },
}
const GRID_ONLY_AXIS_PROPS = new Set(['gridColor', 'gridDash', 'gridDashOffset', 'gridOpacity', 'gridWidth', 'gridCap'])

function assembleGuides(node: unknown, scaleTypes: ReadonlyMap<string, unknown> = new Map()): void {
  if (Array.isArray(node)) { for (const n of node) assembleGuides(n, scaleTypes); return }
  if (!isObject(node)) return
  if (Array.isArray(node.scales)) {
    const own = new Map(scaleTypes)
    for (const sc of node.scales as Record<string, unknown>[]) if (isObject(sc) && typeof sc.name === 'string') own.set(sc.name, sc.type)
    scaleTypes = own
  }
  if (Array.isArray(node.legends)) node.legends = groupLegends(node.legends as Record<string, unknown>[])
  // a legend over a time scale leaves its labels to the scale
  if (Array.isArray(node.legends)) {
    for (const lg of node.legends as Record<string, unknown>[]) {
      if (!isObject(lg) || !LEGEND_DERIVED_FORMAT_TYPE.has(lg)) continue
      const scale = LEGEND_SCALE_KEYS.map((k) => lg[k]).find((v) => typeof v === 'string') as string | undefined
      const type = scale === undefined ? undefined : scaleTypes.get(scale)
      if (type === 'time' || type === 'utc') delete lg.formatType
    }
  }
  // legend/assemble.ts: a falsy legend title (null, '') is no title
  if (Array.isArray(node.legends)) for (const lg of node.legends as Record<string, unknown>[]) if (isObject(lg) && 'title' in lg && !lg.title) delete lg.title
  if (Array.isArray(node.axes)) {
    for (const axis of node.axes as Record<string, unknown>[]) {
      if (!isObject(axis)) continue
      const isGrid = axis.grid === true
      for (const prop of Object.keys(axis)) {
        const value = axis[prop]
        if (!isGrid && GRID_ONLY_AXIS_PROPS.has(prop) && isObject(value) && value.condition !== undefined) { delete axis[prop]; continue }
        // a property that is a signal, with a Vega counterpart in a part's encode, moves there (assembleAxis); the others take signals themselves
        if (prop in CONDITIONAL_AXIS_PROPS && isObject(value) && value.condition === undefined && Object.keys(value).length === 1 && typeof (value.signal ?? value.expr) === 'string') {
          const index = CONDITIONAL_AXIS_PROPS[prop]
          if (index) {
            const encode = (isObject(axis.encode) ? axis.encode : (axis.encode = {})) as Record<string, Record<string, Record<string, unknown>>>
            const part = (encode[index.part] ??= {})
            ;(part.update ??= {})[index.vgProp] = { signal: (value.signal ?? value.expr) as string }
            delete axis[prop]
          }
          continue
        }
        if (!(prop in CONDITIONAL_AXIS_PROPS) || !isObject(value) || value.condition === undefined) continue
        const { condition, ...rest } = value
        const test = (c: Record<string, unknown>): Record<string, unknown> => {
          const { test: t, ...ref } = c
          return { test: typeof t === 'string' ? t : predicateExpr(t), ...ref }
        }
        const conditions = ([] as unknown[]).concat(condition) as Record<string, unknown>[]
        const index = CONDITIONAL_AXIS_PROPS[prop]
        if (index) {
          const encode = (isObject(axis.encode) ? axis.encode : (axis.encode = {})) as Record<string, Record<string, Record<string, unknown>>>
          const part = (encode[index.part] ??= {})
          ;(part.update ??= {})[index.vgProp] = [...conditions.map(test), rest]
          delete axis[prop]
        } else {
          const ref = (v: Record<string, unknown>): string => ('signal' in v ? String(v.signal) : JSON.stringify(v.value))
          axis[prop] = { signal: conditions.map((c) => { const { test: t, ...r } = c; return `${typeof t === 'string' ? t : predicateExpr(t)} ? ${ref(r)} : ` }).join('') + ref(rest) }
        }
      }
    }
  }
  for (const v of Object.values(node)) if (v !== null && typeof v === 'object' && !isRows(v)) assembleGuides(v, scaleTypes)
}

/** vega-lite `stack(initMarkdef(markDef, encoding, config), encoding)`: the measure a unit stacks and how. */
function unitStackProps(unit: Record<string, unknown>): { fieldChannel: string; offset?: string; orient?: string } | undefined {
  const markRaw = unit.mark
  const mark = typeof markRaw === 'string' ? markRaw : isObject(markRaw) ? String(markRaw.type) : ''
  const encoding = isObject(unit.encoding) ? (unit.encoding as Record<string, unknown>) : {}
  const fields = parseEncodingFields(encoding, unit.config, markRaw)
  const orient = inferOrient(unit as VLSpec, mark, markRaw, fields)
  const measure = fields.find((f) => (f.channel === 'x' || f.channel === 'y') && isStacked(f, mark, orient, fields))
  if (measure) return { fieldChannel: measure.channel, offset: measureStackOffset(measure), orient }
  // (stack.ts: an arc or a label stacks along theta or radius; its mark def has no orientation)
  const polar = polarStackOf(fields, mark)
  return polar ? { fieldChannel: polar.fieldChannel, offset: polar.offset } : undefined
}

/**
 * The `geojson` transforms publish a signal each (`geojson_0`, `layer_1_geojson_0`...), which a projection's
 * fit reads: a parameter of the same name would be overwritten (vega-lite has the same hazard; here it throws).
 */
function assertNoGeoSignalClash(out: VLSpec): void {
  const names = new Set<string>()
  const visit = (n: unknown): void => {
    if (Array.isArray(n)) { n.forEach(visit); return }
    if (!isObject(n)) return
    if (n.type === 'geojson' && typeof n.signal === 'string') names.add(n.signal)
    for (const [k, v] of Object.entries(n)) if (k !== 'values') visit(v)
  }
  visit(out.data)
  if (!names.size) return
  for (const sg of (out.signals as Record<string, unknown>[] | undefined) ?? []) {
    if (typeof sg.name === 'string' && names.has(sg.name)) {
      throw new VLCompileError(`the parameter "${sg.name}" has the name of a signal the map's geojson transform publishes (geojson_N, <layer>_geojson_N); rename the parameter`)
    }
  }
}

/**
 * A view with a name names the scales it owns and the signals that size them after itself (`outer_x`, `outer_x_step`, `outer_childWidth`),
 * as it names its marks. The scales and sizes of the views of a repeat are named after the repeat's values and keep their names.
 */
function nameViewParts(out: Record<string, unknown>, prefix: string, except: readonly string[], rawName: string, keepScales: ReadonlySet<string> = new Set()): void {
  const scales = new Map<string, string>()
  const signals = new Map<string, string>()
  const declared: Record<string, unknown>[] = []
  const walk = (node: Record<string, unknown>): void => {
    for (const sc of (node.scales as Record<string, unknown>[] | undefined) ?? []) if (typeof sc.name === 'string' && !keepScales.has(sc.name) && !sc.name.startsWith('child__') && !except.some((p) => (sc.name as string).startsWith(p))) scales.set(sc.name, prefix + sc.name)
    for (const sg of (node.signals as Record<string, unknown>[] | undefined) ?? []) declared.push(sg)
    for (const d of (node.data as Record<string, unknown>[] | undefined) ?? []) for (const t of (d.transform as Record<string, unknown>[] | undefined) ?? []) if (typeof t.signal === 'string') declared.push({ name: t.signal, transform: t })
    for (const m of (node.marks as Record<string, unknown>[] | undefined) ?? []) if (isObject(m)) walk(m)
  }
  walk(out)
  for (const sg of declared) {
    const name = sg.name
    if (typeof name !== 'string' || except.some((p) => name.startsWith(p))) continue
    const sized = /(^|_)child(Width|Height)$/.test(name) || name === 'child_width' || name === 'child_height' || (/_(width|height)$/.test(name) && !name.startsWith('child__'))
    const step = name.endsWith('_step') && scales.has(name.slice(0, -5))
    const bins = /bin_\w*_(bins|extent)$/.test(name)
    if (sized || step || bins) signals.set(name, prefix + name)
  }
  if (scales.size === 0 && signals.size === 0) return
  const rename = { signals, scales }
  renameFragment(out, rename)
  const rewrite = (node: Record<string, unknown>): void => {
    for (const sc of (node.scales as Record<string, unknown>[] | undefined) ?? []) if (typeof sc.name === 'string') sc.name = scales.get(sc.name) ?? sc.name
    for (const sg of (node.signals as Record<string, unknown>[] | undefined) ?? []) if (typeof sg.name === 'string') sg.name = signals.get(sg.name) ?? sg.name
    for (const d of (node.data as Record<string, unknown>[] | undefined) ?? []) for (const t of (d.transform as Record<string, unknown>[] | undefined) ?? []) if (typeof t.signal === 'string') t.signal = signals.get(t.signal) ?? t.signal
    for (const m of (node.marks as Record<string, unknown>[] | undefined) ?? []) if (isObject(m)) rewrite(m)
  }
  rewrite(out)
  // the dataset a facet makes of its cell's rows is named after the view too
  const facets = new Map<string, string>()
  const findFacets = (node: Record<string, unknown>): void => {
    for (const m of (node.marks as Record<string, unknown>[] | undefined) ?? []) {
      if (!isObject(m)) continue
      const from = m.from as { facet?: { name?: unknown } } | undefined
      const facetName = from?.facet?.name
      // (the facet of a cell; a path's facet by series is named for the layer)
      if (typeof facetName === 'string' && typeof m.name === 'string' && /(^|_)cell$/.test(m.name) && !except.some((p) => facetName.startsWith(p))) facets.set(facetName, prefix + facetName)
      findFacets(m)
    }
  }
  findFacets(out)
  if (facets.size > 0) {
    renameDataRefs(out, facets)
    const nameFacets = (node: Record<string, unknown>): void => {
      for (const m of (node.marks as Record<string, unknown>[] | undefined) ?? []) {
        if (!isObject(m)) continue
        const facet = (m.from as { facet?: { name?: string } } | undefined)?.facet
        if (facet?.name !== undefined && typeof m.name === 'string' && /(^|_)cell$/.test(m.name)) facet.name = facets.get(facet.name) ?? facet.name
        // (the datasets a cell makes of its rows read the facet by its name)
        for (const d of Array.isArray(m.data) ? (m.data as Record<string, unknown>[]) : []) if (isObject(d) && typeof d.source === 'string' && facets.has(d.source)) d.source = facets.get(d.source)
        nameFacets(m)
      }
    }
    nameFacets(out)
  }
  // a selection's tuples say which unit they came from: the unit is named after the view too (`unit: "layer_0"` is `unit: "outer_layer_0"`)
  const root = prefix.slice(0, -1)
  const keepUnit = (unit: string): boolean => unit === root || unit === rawName || unit.startsWith(prefix) || unit.startsWith('child__') || except.some((p) => unit.startsWith(p))
  const keepMark = (mark: string): boolean => mark.startsWith(prefix) || except.some((p) => mark.startsWith(p))
  // (in the expressions of the view, read token by token: `unit: "x"` / `unit === "x"`, and `group("x")`; a title that says so is text)
  const relabel = (v: unknown, key = ''): unknown => {
    if (typeof v === 'string') return EXPRESSION_KEYS.has(key) ? relabelUnits(v, keepUnit, keepMark, prefix) : v
    if (Array.isArray(v)) return v.map((x) => relabel(x, key))
    if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'values' ? x : relabel(x, k)]))
    return v
  }
  const relabelAll = (node: Record<string, unknown>): void => {
    for (const [k, v] of Object.entries(node)) if (k !== 'values') node[k] = relabel(v)
  }
  relabelAll(out)
}

/**
 * vega-lite's normalizer (normalize/toplevelselection.ts) gives a selection parameter declared on a composition (concat,
 * facet, repeat) to every unit below it: each unit then declares the selection in its own group (a multi-view selection).
 * validate.ts has refused the cases where that would be wrong (a layer below, a unit with params of its own).
 */
function pushSelectionParams(node: unknown, inherited: Record<string, unknown>[]): void {
  if (!isObject(node)) return
  const concats = ['hconcat', 'vconcat', 'concat'].filter((k) => Array.isArray(node[k]))
  const composite = concats.length > 0 || (isObject(node.spec) && (node.facet !== undefined || node.repeat !== undefined))
  if (composite) {
    let carried = inherited
    if (Array.isArray(node.params)) {
      const own = (node.params as unknown[]).filter((p): p is Record<string, unknown> => isObject(p) && p.select !== undefined)
      if (own.length) {
        carried = [...inherited, ...own]
        const rest = (node.params as unknown[]).filter((p) => !(isObject(p) && p.select !== undefined))
        if (rest.length) node.params = rest
        else delete node.params
      }
    }
    for (const k of concats) for (const c of node[k] as unknown[]) pushSelectionParams(c, carried)
    if (isObject(node.spec)) pushSelectionParams(node.spec, carried)
    return
  }
  if (!inherited.length) return
  // the unit under a layer of one gets it too (a layer of several was refused: it would declare the signals twice)
  let unit: Record<string, unknown> = node
  while (Array.isArray(unit.layer) && unit.layer.length === 1 && isObject(unit.layer[0])) unit = unit.layer[0] as Record<string, unknown>
  if (Array.isArray(unit.layer)) {
    throw new VLCompileError('params: a selection parameter given to every unit below a composition cannot be given to a layer of several units (an errorbar with ticks, an errorband with borders, a boxplot): it would declare the selection\'s signals twice in one Vega scope, which Vega rejects; declare it on a unit instead')
  }
  if (unit.layer === undefined && unit.mark !== undefined) unit.params = inherited.map((p) => markGiven(deriveDeep(p)))
}

/**
 * Variable parameters (anywhere in the spec tree) become Vega signals; they are
 * global in Vega-Lite, so they are declared once at the root. Interval
 * selections are handled by the unit compiler (brush marks and the translate/zoom signals).
 */
function paramSignals(root: VLSpec): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  const visit = (n: unknown): void => {
    if (Array.isArray(n)) { n.forEach(visit); return }
    if (!isObject(n)) return
    if (Array.isArray(n.params)) {
      for (const p of n.params as Record<string, unknown>[]) {
        if (p.select !== undefined) continue
        // (parameter.ts assembleParameterSignals: the parameter as it is - its `value` a literal, whatever it holds (`{expr: "x"}` is an
        // object, not an expression: C442) - with its `expr` the signal's update, or its init when the parameter is bound)
        const sig: Record<string, unknown> = { name: p.name }
        if (p.value !== undefined) sig.value = p.value
        if (p.react !== undefined) sig.react = p.react
        if (p.expr !== undefined) {
          if (p.bind !== undefined) sig.init = p.expr
          else sig.update = p.expr
        }
        if (p.bind !== undefined) sig.bind = p.bind
        if (p.description !== undefined) sig.description = p.description
        out.push(sig)
      }
    }
    for (const k of ['layer', 'hconcat', 'vconcat', 'concat']) if (Array.isArray(n[k])) visit(n[k])
    if (isObject(n.spec)) visit(n.spec)
  }
  visit(root)
  return out
}

/** A deep copy of a compiled value in ordinary objects (the spec's own are `dict`s); the user's rows are kept as they are. */
function plainCopy(node: unknown): unknown {
  if (Array.isArray(node)) return isRows(node) ? node : node.map(plainCopy)
  if (!isObject(node) || isRows(node)) return node
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(node)) {
    if (k === '__proto__') setOwn(out, k, plainCopy(node[k]))
    else out[k] = plainCopy(node[k])
  }
  return out
}

/**
 * The compile's one exit: the output is rebuilt in ordinary objects (every name a spec gave stays an own key, `__proto__`
 * included), and Vega-Lite `{expr: "..."}` references become Vega `{signal: "..."}`; a `{value: {expr}}` encode entry becomes
 * `{signal}`. Data rows are user data and are never rewritten.
 */
/** schema.ts isLiteralValue, through the check's slot (check-slot.ts: the compile that reaches its exit has run the check). */
const isLiteralValue = (v: object): boolean => vlCheck().isLiteralValue(v)

function exprRefsToSignals(node: unknown): unknown {
  // (a value given where the schema takes any value is a literal, whatever it holds: schema.ts isLiteralValue (C442))
  if (node !== null && typeof node === 'object' && isLiteralValue(node)) return plainCopy(node)
  if (Array.isArray(node)) return node.map(exprRefsToSignals)
  if (!isObject(node)) return node
  const keys = Object.keys(node)
  if (keys.length === 1 && keys[0] === 'expr' && typeof node.expr === 'string') return { signal: node.expr }
  const out: Record<string, unknown> = {}
  // a geojson / geopoint transform's `fields` entries are per-datum expressions (`{expr}`), not signals
  const keepFields = node.type === 'geopoint' || node.type === 'geojson'
  for (const k of keys) {
    const v = node[k]
    // (a voronoi transform's x / y are Vega's own `{expr}` parameters)
    if (k === 'transform' && Array.isArray(v)) out[k] = v.map((t) => (isObject(t) && t.type === 'voronoi' ? plainCopy(t) : exprRefsToSignals(t)))
    // (a signal's `value` is a literal, whatever it holds: a parameter's `value: {expr: "x"}` is that object, as in vega-lite (C442))
    else if (k === 'signals' && Array.isArray(v)) out[k] = v.map((sg) => (isObject(sg) ? signalDefinition(sg) : exprRefsToSignals(sg)))
    else if (k === 'values' || (keepFields && k === 'fields')) out[k] = plainCopy(v)
    // (a list in a domain's union is rows of literal values, as vega-lite writes them: a datum `{expr}` there is a row, not a signal --
    // which vega 6.4 would evaluate)
    else if (k === 'domain' && isObject(v) && Array.isArray(v.fields)) {
      out[k] = { ...(exprRefsToSignals({ ...v, fields: [] }) as Record<string, unknown>), fields: v.fields.map((f) => (Array.isArray(f) ? plainCopy(f) : exprRefsToSignals(f))) }
    }
    // (a group mark's sort field that is an expression is one over the item, vega-parser compareRef: a crossed facet's lookup sort)
    else if (k === 'sort' && node.type === 'group' && isObject(v) && Array.isArray(v.field)) {
      out[k] = { ...(exprRefsToSignals({ ...v, field: [] }) as Record<string, unknown>), field: v.field.map((f) => (isObject(f) && typeof f.expr === 'string' ? plainCopy(f) : exprRefsToSignals(f))) }
    }
    else if (k === 'value' && isObject(v) && !isLiteralValue(v) && Object.keys(v).length === 1 && typeof v.expr === 'string') out.signal = v.expr
    else if (k === '__proto__') setOwn(out, k, exprRefsToSignals(v))
    else out[k] = exprRefsToSignals(v)
  }
  return out
}

/** A signal definition made ordinary (exprRefsToSignals), its `value` copied as the literal it is. */
function signalDefinition(sg: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(sg)) setOwn(out, k, k === 'value' ? plainCopy(sg[k]) : exprRefsToSignals(sg[k]))
  return out
}

/** Prepend lookup source datasets (Vega resolves `lookup.from` by name at parse time). */
function finalizeData(out: VLSpec, ctx: CompileCtx): VLSpec {
  const data = (out.data as Record<string, unknown>[] | undefined) ?? []
  const have = new Set(data.map((d) => d.name as string))
  const extra: Record<string, unknown>[] = []
  for (const d of ctx.lookups.values()) if (!have.has(d.name as string)) extra.push(d)
  if (extra.length) out.data = [...extra, ...data]
  return out
}

/**
 * vega-lite lays an image mark out exactly like a rect (it is rect-based); only the emitted mark
 * differs. Every `image` mark def becomes a `rect` carrying `$image`, which buildMarks turns back.
 */
function imageAsRect(node: unknown): void {
  if (Array.isArray(node)) { node.forEach(imageAsRect); return }
  if (!isObject(node)) return
  const m = node.mark
  // (the mark's type has done its job once the image is a rect that knows it is one)
  if (m === 'image' || (isObject(m) && m.type === 'image')) {
    consuming(() => (isObject(m) ? m.type : node.mark))
    node.mark = isObject(m) ? derive(m, { type: 'rect', $image: true }) : { type: 'rect', $image: true }
  }
  for (const k of ['layer', 'hconcat', 'vconcat', 'concat', 'spec']) imageAsRect(node[k])
}

function compileView(spec: VLSpec, ctx: CompileCtx): VLSpec {
  if (isObject(spec.layer) || Array.isArray(spec.layer)) return compileLayered(spec, ctx)
  // facet forms: top-level {facet, spec}, encoding.facet {row?, column?}, or
  // the encoding shorthand row/column channels
  const enc = specEncodingOf(spec)
  const hasEncFacet = isObject(enc.facet) || enc.row != null || enc.column != null
  if (isObject(spec.facet) || (isObject(spec.spec) && hasTopFacet(spec))) return compileFaceted(spec, ctx)
  if (hasEncFacet && spec.spec == null) return compileFaceted(spec, ctx)
  if (spec.repeat != null) return compileRepeat(spec, ctx)
  if (spec.concat || spec.hconcat || spec.vconcat) return compileConcat(spec, ctx)
  return compileUnitView(spec, ctx)
}

function hasTopFacet(spec: VLSpec): boolean {
  return isObject(spec.facet) || (spec.encoding != null && isObject((spec.encoding as Record<string, unknown>).facet))
}

// --- layer composition -------------------------------------------------------

/**
 * The orientation of a mark as the compiler uses it: a mark with none (a point, an arc, a rect, or an encoding that leaves a bar or a
 * tick without) is 'vertical'.
 */
function inferOrient(spec: VLSpec, mark: string, markRaw: unknown, fields: FieldDef[]): string {
  const orient = markOrient(spec, mark, markRaw, fields)
  // (stack.ts reads the orientation as it is, `undefined` for none: a bar over a measure and a span, say, stacks the measure)
  for (const f of fields) RAW_ORIENT.set(f, orient)
  return orient ?? 'vertical'
}
/** The orientation a unit's marks have before a mark with none is read as vertical, by each of the unit's fields. */
const RAW_ORIENT = new WeakMap<FieldDef, string | undefined>()

/**
 * The orientation of a mark, or `undefined` when its encoding leaves it none (a bar or a tick over two non-measures, say). Marks read
 * that as "not vertical" (tick.ts) or as neither band channel (position-rect.ts isBarOrTickBand), so `inferOrient` says 'vertical'.
 */
function markOrient(spec: VLSpec, mark: string, markRaw: unknown, fields: FieldDef[]): string | undefined {
  const enc = specEncodingOf(spec)
  const cfg = userConfigOf(spec)
  const cfgType = isObject(cfg?.[mark]) ? (cfg![mark] as Record<string, unknown>) : undefined
  const cfgMark = isObject(cfg?.mark) ? (cfg!.mark as Record<string, unknown>) : undefined
  const position = (channel: string): Position => {
    const def = fieldOn(fields, channel)
    const encoded = enc[channel] as Record<string, unknown> | null | undefined
    return {
      present: encoded != null,
      // (a datum is not a field: it takes no part in the rules that compare the fields of the two axes)
      field: !!def?.field && !def.datumOnly,
      aggregate: !!def?.aggregate,
      prebinned: !!def?.field && isPrebinned(def),
      measure: def ? def.type === 'quantitative' && !def.bin : typeof encoded?.datum === 'number',
      // (a datum is not a typed field: a time it is given does not make its axis the time axis)
      temporal: def?.type === 'temporal' && !def.datumOnly,
    }
  }
  return orientationOf(mark, {
    x: position('x'),
    y: position('y'),
    x2: enc.x2 != null,
    y2: enc.y2 != null,
    asked: (isObject(markRaw) ? (markRaw.orient as string | undefined) : undefined)
      ?? (styleConfigProp(spec, mark, 'orient') as string | undefined)
      ?? (cfgType?.orient as string | undefined)
      ?? (cfgMark?.orient as string | undefined),
  })
}

const LEAF_PATHS = new WeakMap<VLSpec, number[]>()
/** For a layer's leaf unit: how many layers deep (0 = the root) the node that declared each of its transforms sits. */
const TRANSFORM_DEPTHS = new WeakMap<VLSpec, number[]>()

/**
 * Flatten a layer tree into its leaf unit specs. Each leaf inherits, from every
 * ancestor layer: the shared `encoding` (the child overrides per channel), the
 * `data` (a node's own data replaces the inherited one and restarts the
 * transform chain, because a parent's transform belongs to the parent's data),
 * and the `transform` chain; `config` is global and always the root's.
 */
function collectLeaves(root: VLSpec): VLSpec[] {
  const leaves: VLSpec[] = []
  interface Inherited { encoding: Record<string, unknown>; data: unknown; transform: unknown[]; depths: number[]; projection?: unknown }
  // (the layer indices above each leaf: vega-lite names a nested layer's marks `layer_0_layer_1_marks`)
  const visit = (node: VLSpec, inh: Inherited, path: number[] = []): void => {
    let data = inh.data
    let transform = [...inh.transform]
    let depths = [...inh.depths]
    if (node.data !== undefined) {
      data = node.data
      transform = []
      depths = []
    }
    if (Array.isArray(node.transform)) {
      pushAll(transform, node.transform as Record<string, unknown>[])
      for (const _t of node.transform) depths.push(path.length)
    }
    const encoding = mergeEncoding(inh.encoding, node.encoding)
    if (Array.isArray(node.layer)) {
      if (path.length > 0) for (const k of ['view', 'description']) ignore(node, k, 'vega-lite reads no view background or description inside a layer')
      const projection = node.projection !== undefined ? node.projection : inh.projection
      const before = leaves.length
      ;(node.layer as VLSpec[]).forEach((c, i) => visit(c, { encoding, data, transform, depths, projection }, [...path, i]))
      // (a layer's data, and the transforms over it, reach only the layers without data of their own: when every one has its own,
      // vega-lite drops them, and so are they here)
      const below = leaves.slice(before)
      // (a channel of the layer's encoding that every layer below replaces - by a value, by null - is one vega-lite drops)
      const shared = peekKey(node, 'encoding')
      if (isObject(shared)) {
        for (const ch of Object.keys(shared)) {
          const def = peekKey(shared, ch)
          if (isObject(def) && !below.some((l) => isObject(l.encoding) && derivesFrom(peek(() => (l.encoding as Record<string, unknown>)[ch]), def))) {
            ignore(shared, ch, 'every layer below replaces it')
          }
        }
      }
      // (a projection every layer below replaces with its own: normalize mergeProjection, the child's own wins)
      const ownProjection = peekKey(node, 'projection')
      if (ownProjection !== undefined && !below.some((l) => peekKey(l, 'projection') === ownProjection)) ignore(node, 'projection', 'every layer below gives its own projection')
      if (peekKey(node, 'data') !== undefined && !below.some((l) => peekKey(l, 'data') === node.data)) {
        ignore(node, 'data', 'every layer below gives its own data')
        ignore(node, 'transform', 'every layer below gives its own data')
      }
      return
    }
    // a layer's projection reaches its units (vega-lite normalize mergeProjection: the child's own wins)
    const projection = node.projection !== undefined ? node.projection : inh.projection
    // (a channel only the layer gave, and only partially - a type, a scale, an axis, no field - encodes nothing in the unit)
    const unitEncoding: Record<string, unknown> = {}
    for (const ch of Object.keys(encoding)) {
      const def = peekKey(encoding, ch)
      const partial = peek(() => isObject(def) && def.field === undefined && def.datum === undefined && def.value === undefined && def.condition === undefined && def.aggregate !== 'count' && def.expr === undefined)
      if (!partial) transfer(encoding, ch, unitEncoding)
      else ignore(encoding, ch, 'a partial definition encodes nothing in the unit')
    }
    // (a layer's own view background and description are the layer's: vega-lite reads neither on a view inside a layer)
    if (path.length > 0) for (const k of ['view', 'description']) ignore(node, k, 'vega-lite reads no view background or description inside a layer')
    const leaf: VLSpec = derive(node, { encoding: unitEncoding, ...(projection !== undefined && node.projection === undefined ? { projection } : {}) })
    LEAF_PATHS.set(leaf, path)
    TRANSFORM_DEPTHS.set(leaf, depths)
    if (isGraticuleData(node.data)) GRATICULE_UNITS.add(leaf)
    if (data !== undefined) leaf.data = data
    else delete leaf.data
    if (transform.length) leaf.transform = transform
    else delete leaf.transform
    if (root.config !== undefined) leaf.config = root.config
    // variable params are global (declared once at the root); a unit's selection params stay with the unit
    const own = selectionParamsOf(node)
    if (own.length) leaf.params = own
    else delete leaf.params
    leaves.push(leaf)
  }
  visit(root, { encoding: {}, data: undefined, transform: [], depths: [] })
  return leaves
}

/** A width/height spec: a fixed size, a {step} request, "container" or unspecified. */
interface SizeReq { fixed?: number; step?: number; stepFor?: 'position' | 'offset'; container?: boolean }
function sizeSpec(v: unknown): SizeReq {
  if (v === 'container') return { container: true }
  if (typeof v === 'number') return { fixed: v }
  if (isObject(v) && typeof v.step === 'number') return { step: v.step, ...(v.for === 'position' || v.for === 'offset' ? { stepFor: v.for } : {}) }
  return {}
}

/**
 * How a view is sized along one dimension: vega-lite `layoutsize/parse.ts defaultUnitSize` over the spec's own
 * width / height. `scaleType` is the type of the x / y scale (undefined: the view has none, a 1D view);
 * `continuousDefault` is the geoshape / projection / arc rule (they take the continuous size).
 */
type ViewSize = { step: number } | { fixed: number } | { container: true }
function sizePlan(spec: VLSpec, sizeType: 'width' | 'height', req: SizeReq, scaleType: string | undefined, continuousDefault: boolean): ViewSize {
  if (req.container) return { container: true }
  const discreteScale = scaleType === 'band' || scaleType === 'point'
  if (req.step !== undefined && discreteScale) return { step: req.step }
  if (req.fixed !== undefined) return { fixed: req.fixed }
  if (scaleType === undefined && !continuousDefault) {
    const d = viewDiscreteSize(spec, sizeType)
    return { fixed: typeof d === 'number' ? d : d.step }
  }
  if (discreteScale) {
    const d = viewDiscreteSize(spec, sizeType)
    return typeof d === 'number' ? { fixed: d } : { step: d.step }
  }
  return { fixed: viewContinuousSize(spec, sizeType) }
}

/**
 * width / height: "container": the view takes the size of its host element (vega-lite's
 * containerSize signals, autosize fit / fit-x / fit-y over the padding).
 */
function containerSizing(spec: VLSpec, w: { container?: boolean }, h: { container?: boolean }): { autosize: unknown; signals: Record<string, unknown>[] } | undefined {
  if (!w.container && !h.container) return undefined
  const user = autosizeOf(spec)
  const fit = { type: w.container && h.container ? 'fit' : w.container ? 'fit-x' : 'fit-y', contains: 'padding' }
  const signal = (name: string, i: number): Record<string, unknown> => {
    const expr = `isFinite(containerSize()[${i}]) ? containerSize()[${i}] : 300`
    // (re-read when the window resizes, and when the container does: vega-lite 6.5, vega 6.4's `container:resize`)
    return { name, init: expr, on: [{ update: expr, events: 'window:resize' }, { update: expr, events: 'container:resize' }] }
  }
  return {
    autosize: { ...fit, ...(typeof user === 'string' ? { type: user } : isObject(user) ? user : {}) },
    signals: [...(w.container ? [signal('width', 0)] : []), ...(h.container ? [signal('height', 1)] : [])],
  }
}

/**
 * vega-lite `UnitModel.assembleGroupStyle`: the `style` of the unit's `view` background, else a unit with an x or y channel is a
 * `cell` (framed) and any other a `view`.
 */
function unitGroupStyle(spec: VLSpec): string | string[] {
  const view = isObject(spec.view) ? spec.view : undefined
  if (view?.style !== undefined) return view.style as string | string[]
  const enc = specEncodingOf(spec)
  return enc.x != null || enc.y != null ? 'cell' : 'view'
}

/** vega-lite `LayerModel.assembleGroupStyle`: the unique styles of the layers' units, in order (none gives `undefined`). */
function layeredGroupStyle(leaves: VLSpec[]): string | string[] | undefined {
  const styles = [...new Set(leaves.flatMap((l) => ([] as string[]).concat(unitGroupStyle(l))))]
  return styles.length > 1 ? styles : styles[0]
}

/**
 * vega-lite `Model.assembleGroupEncodeEntry` (assembleEncodeFromView): the `view` background of a unit or layer, minus its
 * `style`, becomes the group's own encode (`fill`, `stroke: null`, ...). Undefined when there is none.
 */
function viewEncode(spec: VLSpec): { update: Record<string, unknown> } | undefined {
  if (!isObject(spec.view)) return undefined
  const update: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(spec.view)) {
    if (k !== 'style' && v !== undefined) update[k] = { value: v }
  }
  return Object.keys(update).length ? { update } : undefined
}

/**
 * normalize/facet.ts normalizeFacetedUnit: a unit with a `row`, `column` or `facet` channel is a facet operator over the unit that
 * keeps the other channels; the layout properties stay on the facet. The top-level unit is compiled in its encoded form; the ones
 * nested in a composition become the operator here.
 */
function normalizeNestedFacetedUnits(node: unknown, nested: boolean): void {
  if (!isObject(node)) return
  for (const k of ['hconcat', 'vconcat', 'concat']) {
    const kids = node[k]
    if (Array.isArray(kids)) kids.forEach((c, i) => { kids[i] = normalizeNestedFacetedUnit(c); normalizeNestedFacetedUnits(kids[i], true) })
  }
  if (Array.isArray(node.layer)) node.layer.forEach((c) => normalizeNestedFacetedUnits(c, nested))
  if (isObject(node.spec)) {
    if (node.repeat !== undefined) node.spec = normalizeNestedFacetedUnit(node.spec)
    normalizeNestedFacetedUnits(node.spec, true)
  }
}

function normalizeNestedFacetedUnit(c: unknown): unknown {
  if (!isObject(c) || c.mark === undefined || !isObject(c.encoding)) return c
  const enc = c.encoding as Record<string, unknown>
  const { row, column, facet } = enc
  if (row == null && column == null && facet == null) return c
  const encoding = deriveWithout(enc, ['row', 'column', 'facet'])
  const outer = deriveWithout(c, ['mark', 'width', 'height', 'view', 'projection', 'params', 'encoding'])
  const inner = pick(c, ['width', 'height', 'view', 'projection', 'params', 'mark'])
  inner.encoding = encoding
  // (a null facet channel is no facet: it is consumed as the nothing it says)
  for (const k of ['row', 'column', 'facet']) if (enc[k] === null) ignore(enc, k, 'a null channel encodes nothing')
  outer.facet = facet != null ? facet : pick(enc, [row != null ? 'row' : '', column != null ? 'column' : ''].filter(Boolean))
  outer.spec = inner
  return outer
}

/**
 * spec/base.ts extractCompositionLayout: `config.concat` (concat, hconcat, vconcat and repeat) and `config.facet` give a composition
 * its default `spacing` and, for a concat or a wrapped facet, its `columns`; the spec's own values win (a partial row / column
 * spacing falls back to the config's). Applied to every composition of the tree.
 */
function applyCompositionConfig(node: VLSpec, root: VLSpec): void {
  const cfg = isObject(root.config) ? (root.config as Record<string, unknown>) : undefined
  const visit = (n: unknown): void => {
    if (Array.isArray(n)) { n.forEach(visit); return }
    if (!isObject(n)) return
    const enc = isObject(n.encoding) ? (n.encoding as Record<string, unknown>) : {}
    const facetedUnit = n.mark !== undefined && (enc.row != null || enc.column != null || enc.facet != null)
    const type = n.facet !== undefined || facetedUnit ? 'facet' : n.hconcat !== undefined || n.vconcat !== undefined || n.concat !== undefined || n.repeat !== undefined ? 'concat' : undefined
    const c = type && isObject(cfg?.[type]) ? (cfg![type] as Record<string, unknown>) : undefined
    // (a partial `{row}` / `{column}` spacing fills the other direction from the config, whose default spacing is 20: config.ts defaultConfig)
    if (type && isObject(n.spacing)) {
      const dflt = typeof c?.spacing === 'number' ? c.spacing : 20
      const sp = n.spacing
      n.spacing = derive(sp, { ...(sp.row == null ? { row: dflt } : {}), ...(sp.column == null ? { column: dflt } : {}) })
    }
    if (c) {
      if (typeof c.spacing === 'number') {
        if (n.spacing === undefined) n.spacing = c.spacing
      }
      const wrapped = type === 'facet' ? (isObject(n.facet) ? n.facet.row === undefined && n.facet.column === undefined : isObject(enc.facet) && enc.row === undefined && enc.column === undefined) : n.concat !== undefined || (n.repeat !== undefined && Array.isArray(n.repeat))
      if (c.columns !== undefined && wrapped && n.columns === undefined && !(isObject(enc.facet) && enc.facet.columns !== undefined)) n.columns = c.columns
    }
    for (const k of ['hconcat', 'vconcat', 'concat', 'layer']) if (Array.isArray(n[k])) visit(n[k])
    if (isObject(n.spec)) visit(n.spec)
  }
  // (it moves the config's defaults onto the spec: what it reads of the spec is read where it is compiled)
  peek(() => visit(node))
}

/** The merged title of a layered axis on a field def: it replaces the def's own title, and its axis title when it has one. */
function withAxisTitle(f: FieldDef, title: string | string[] | null): FieldDef {
  return { ...f, title, ...(isObject(f.axis) && f.axis.title !== undefined ? { axis: { ...f.axis, title } } : {}) } as FieldDef
}

/** The title of an axis the layers share: a nested layer's titles merge among themselves, and the result with its siblings'. */
function mergeLayerTitles(entries: ReadonlyArray<{ path: number[]; title: GuideTitle }>, depth = 0): GuideTitle {
  const merged: GuideTitle[] = []
  for (let i = 0; i < entries.length;) {
    let j = i + 1
    while (j < entries.length && entries[j]!.path[depth] === entries[i]!.path[depth]) j++
    merged.push(j - i > 1 ? mergeLayerTitles(entries.slice(i, j), depth + 1) : entries[i]!.title)
    i = j
  }
  return merged.reduce((a, b) => mergeGuideTitles(a, b))
}

/** Compile a multi-layer spec: per-source casts, per-layer pipelines,
 * unioned scales, one mark group per layer. */
/**
 * The data of a compiled layer, per source the layers read: the source dataset, and the dataset every layer's pipeline derives
 * from (the casts the layers share, or the source itself when no layer needs a cast). A facet of layers facets that dataset.
 */
const LAYER_DATA_GROUPS = new WeakMap<VLSpec, ReadonlyArray<{ sourceName: string; castsName: string }>>()

/** The layer tree of a layered view: its layer nodes and their leaves (by their index among the leaves), with each view's name prefix. */
interface LayerTreeNode {
  readonly spec: VLSpec
  /** `layer_0_layer_1_`: the prefix of the names this view's own scales and parts take ('' for the root) */
  readonly prefix: string
  readonly path: readonly number[]
  readonly children: readonly LayerTreeNode[]
  readonly leaf: number | undefined
}
interface LayerTree extends LayerTreeNode {
  /** every view's prefix, depth first (the order vega-lite assembles their scales and legends in) */
  readonly prefixes: readonly string[]
}

function layerTreeOf(root: VLSpec, leaves: readonly VLSpec[]): LayerTree {
  const byPath = new Map(leaves.map((l, i) => [(LEAF_PATHS.get(l) ?? []).join('.'), i]))
  const prefixes: string[] = []
  const build = (node: VLSpec, path: number[]): LayerTreeNode => {
    const prefix = path.map((n) => `layer_${n}_`).join('')
    prefixes.push(prefix)
    const kids = peekKey(node, 'layer')
    if (!Array.isArray(kids)) return { spec: node, prefix, path, children: [], leaf: byPath.get(path.join('.')) }
    return { spec: node, prefix, path, children: (kids as VLSpec[]).map((c, i) => build(c, [...path, i])), leaf: undefined }
  }
  const tree = build(root, [])
  return { ...tree, prefixes }
}

/** A view's own resolution of a channel's scale, axis or legend, as it writes it (undefined when it does not). */
function resolveModeOf(node: VLSpec, what: 'scale' | 'axis' | 'legend', ch: string): unknown {
  const resolve = node.resolve
  if (!isObject(resolve)) return undefined
  const m = resolve[what]
  return isObject(m) ? m[ch] : undefined
}

/**
 * One axis of a layer: the layers it is merged from, its orient (when one of them gives it), whether it draws its grid, and whether it is
 * disabled (`axis: null`: vega-lite keeps a disabled axis component, which holds its place among independent axes but draws nothing).
 */
interface LayerAxisGroup { leaves: number[]; orient: string | undefined; explicitOrient: boolean; explicitGrid: boolean; grid: boolean; disabled: boolean }
/** A layer's axes of a channel, in vega-lite's order. */
type LayerAxis = LayerAxisGroup[]

const OPPOSITE_ORIENT: Readonly<Record<string, string>> = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' }

/**
 * axis/parse.ts parseLayerAxes over the layer tree: the axes of a channel a view draws. `independent(node)` says whether the view
 * resolved the channel's scale independent (its axes are then independent too: resolve.ts parseGuideResolve).
 */
function layerAxisOf(n: LayerTreeNode, ch: 'x' | 'y', leafAxis: (leaf: number) => LayerAxis | undefined, independentScale: (n: LayerTreeNode) => boolean): LayerAxis | undefined {
  if (n.leaf !== undefined) return leafAxis(n.leaf)
  const kids = n.children.map((c) => layerAxisOf(c, ch, leafAxis, independentScale))
  // (resolve.ts parseGuideResolve: an independent scale has independent axes, whatever resolve.axis says)
  const asked = resolveModeOf(n.spec, 'axis', ch)
  let independent = independentScale(n) || asked === 'independent'
  if (!independent) {
    let merged: LayerAxis | undefined
    for (const k of kids) {
      if (k === undefined) continue
      if (merged === undefined) {
        merged = k.map((g) => ({ ...g, leaves: [...g.leaves] }))
        continue
      }
      // (axis/parse.ts mergeAxisComponents: a different number of axes, or two explicit orients that differ, cannot merge)
      const into = merged
      if (k.length !== into.length || k.some((g, i) => g.explicitOrient && into[i]!.explicitOrient && g.orient !== into[i]!.orient)) {
        independent = true
        break
      }
      k.forEach((g, i) => {
        const m = into[i]!
        // (an explicit `disable` wins the merge: a disabled first axis takes the shared axis away, whatever the later layers say)
        if (m.disabled) return
        if (g.disabled) {
          throw new VLCompileError(`encoding.${ch}.axis: \`axis: null\` on a layer after one that draws the ${ch} axis is not supported: vega-lite 6.4.3 crashes on it (merging the layers' axis titles); put it on the first layer`)
        }
        pushAll(m.leaves, g.leaves)
        if (!m.explicitOrient && g.explicitOrient) { m.orient = g.orient; m.explicitOrient = true }
        if (!m.explicitGrid && g.explicitGrid) { m.grid = g.grid; m.explicitGrid = true }
      })
    }
    if (!independent) return merged
  }
  // independent: one after the other; a later axis moves to the free side unless its orient is its own (axisCount counts the side each
  // was given before it moved, as vega-lite does), and only the first keeps its grid. A disabled axis has no orient (it counts no side)
  // but holds its place: the axis after it is not the first.
  const count: Record<string, number> = { top: 0, bottom: 0, left: 0, right: 0 }
  const out: LayerAxisGroup[] = []
  for (const k of kids) {
    if (k === undefined) continue
    for (const g of k) {
      if (g.disabled) { out.push({ ...g, leaves: [...g.leaves] }); continue }
      const orient = g.orient ?? (ch === 'x' ? 'bottom' : 'left')
      let placed = g.orient
      if (count[orient]! > 0 && !g.explicitOrient && count[orient]! > count[OPPOSITE_ORIENT[orient]!]!) placed = OPPOSITE_ORIENT[orient]
      count[orient]!++
      out.push({ ...g, leaves: [...g.leaves], orient: placed })
    }
  }
  out.forEach((g, i) => { if (i > 0 && !g.explicitGrid) g.grid = false })
  return out.length ? out : undefined
}

/**
 * layoutsize/parse.ts for a layer: its size along a channel merges its layers' sizes, each layer's own or else the one the layer around it
 * gives it (layer.ts: a layer hands its size down), the first given one winning (mergeValuesWithExplicit). Under an independent scale,
 * layers sized by steps, or of different sizes, are not merged (`undefined`: the default size). A size no layer gives is `undefined`.
 */
function layerSize(node: VLSpec, which: 'width' | 'height', given: unknown): unknown {
  const own = node[which] !== undefined ? node[which] : given
  if (!Array.isArray(node.layer)) return own
  const ch = which === 'width' ? 'x' : 'y'
  const independent = peek(() => resolveModeOf(node, 'scale', ch) === 'independent')
  let merged: unknown
  for (const c of node.layer as VLSpec[]) {
    const size = layerSize(c, which, own)
    if (size === undefined) continue
    if (independent && isObject(size)) return undefined
    if (merged === undefined) merged = size
    else if (independent && JSON.stringify(merged) !== JSON.stringify(size)) return undefined
  }
  return merged
}

function compileLayered(spec: VLSpec, ctx: CompileCtx): VLSpec {
  const leaves = collectLeaves(spec)
  // (the layer's own size, or its layers': a layer child's width / height sizes the view, as in vega-lite)
  const wSpec = sizeSpec(layerSize(spec, 'width', undefined))
  const hSpec = sizeSpec(layerSize(spec, 'height', undefined))

  interface ParsedLayer {
    l: VLSpec
    mark: string
    markRaw: unknown
    markSize?: number
    fields: FieldDef[]
    orient: string
    pipeline: Record<string, unknown>[]
    seriesFields: FieldDef[]
    dataName: string
    rawName: string
    rawLen: number
    usesRawDomain: boolean
    group: number
    /** an animation's frame filter, moved out of the main dataset (a timer selection of the layer's unit) */
    frame?: { filter: Record<string, unknown> }
    /** the scales read the rows before / after the invalid filter */
    invalidSplit?: InvalidScaleSplit
    /** the dataset the scales' domains read */
    scaleName: string
  }
  const parsed: ParsedLayer[] = leaves.map((l) => {
    liftBandSizeValue(l)
    const markRaw = l.mark
    const mark = typeof markRaw === 'string' ? markRaw : (markRaw as Record<string, unknown>).type as string
    initUnitEncoding(l, mark)
    const encoding = isObject(l.encoding) ? (l.encoding as Record<string, unknown>) : {}
    // (a layer's encoding merged into this unit: the map rules apply to the result)
    vlCheck().validateGeoUnit(mark, encoding, 'encoding')
    const fields = parseEncodingFields(encoding, l.config, markRaw)
    const orient = inferOrient(l, mark, markRaw, fields)
    return { l, mark, markRaw, markSize: isObject(markRaw) ? (markRaw.size as number | undefined) : undefined, fields, orient, pipeline: [], seriesFields: [], dataName: '', rawName: '', rawLen: 0, usesRawDomain: false, group: 0, scaleName: '' }
  })

  for (const p of parsed) {
    if (p.fields.some((f) => isObject(f.scale?.domain) && Array.isArray((f.scale!.domain as Record<string, unknown>).unionWith))) {
      throw new VLCompileError('scale.domain {"unionWith": [...]} in a layered spec is not supported: the layers\' domains would have to merge with it')
    }
  }
  // selections: every unit's are parsed up front (a condition in one layer may test a selection of another)
  // (the name of the scale a layer reads for a channel: known once the scales are resolved, below; a selection asks for it later)
  const scaleOwner: Array<Map<string, string>> = parsed.map(() => new Map())
  let leafScaleName = (_leaf: number, ch: string): string => ch
  const layerSel: Array<UnitSel | undefined> = parsed.map((p, i) => {
    SPEC_CTX.set(p.l, ctx)
    const path = LEAF_PATHS.get(p.l)
    const sel = prepareUnitSelections(p.l, p.fields, p.mark, ctx, {
      unitName: childModelName(ctx.modelName, path?.length ? path.map((n) => `layer_${n}`).join('_') : `layer_${i}`),
      scaleName: (c) => leafScaleName(i, c),
    })
    collectDomainParams(p.l, p.fields)
    if (sel?.pointer && !(isObject(p.markRaw) && p.markRaw.cursor !== undefined)) {
      p.l.mark = { ...(isObject(p.markRaw) ? p.markRaw : { type: p.markRaw }), cursor: 'pointer' }
    }
    return UNIT_SEL.get(p.l)
  })

  const out: Record<string, unknown> = {}
  if (spec.$schema) out.$schema = VEGA_SCHEMA
  out.autosize = autosizeOf(spec) ?? 'pad'
  // theta-only layered views (pie labels) use the unstyled 'view' frame
  // vega-lite assembleGroupStyle: the unique styles of the layers, in order
  {
    out.style = layeredGroupStyle(parsed.map((p) => p.l))
    const layerView = viewEncode(spec)
    if (layerView) out.encode = layerView
  }

  // Layers are grouped by the data they read: layers sharing a source share
  // its dataset and one casts dataset; a layer with its own `data` gets its own.
  // (two layers' data are one source when they write the same JSON: equal-but-distinct rows included, as vega-lite's findSource)
  const groupData: unknown[] = []
  for (const p of parsed) {
    let gi = groupData.findIndex((d) => (d === undefined || p.l.data === undefined ? d === p.l.data : sameJson(d, p.l.data)))
    if (gi < 0) {
      groupData.push(p.l.data)
      gi = groupData.length - 1
    }
    p.group = gi
  }
  interface Group { sourceName: string; castDone: Set<string>; casts: Record<string, unknown>[]; source: Record<string, unknown>; castsName: string }
  const groups: Group[] = groupData.map((d, gi) => {
    const dataDef = d === undefined ? undefined : (parsed.find((p) => p.group === gi)!.l.data as Record<string, unknown>)
    const source: Record<string, unknown> = dataDef ? dataSource(dataDef, ctx.datasets) : {}
    // vega-lite preserves a declared source dataset name (data: {name: 'table'})
    // — hosts key data overrides/changesets on it, so renaming to source_0 breaks them.
    const sourceName = typeof source.name === 'string' ? source.name : ctx.takeSource()
    source.name = sourceName
    return { sourceName, castDone: new Set<string>(), casts: [], source, castsName: sourceName }
  })
  const geoPlan = parsed.some((p) => hasProjection(p.mark, isObject(p.l.encoding) ? (p.l.encoding as Record<string, unknown>) : {}))
    ? planLayerProjections(spec, parsed)
    : undefined
  // (no layer projects: vega-lite reads none of their projections)
  if (geoPlan === undefined) {
    ignore(spec, 'projection', 'a layer that projects nothing reads no projection')
    for (const p of parsed) ignore(p.l, 'projection', 'a layer that projects nothing reads no projection')
  }
  parsed.forEach((p, i) => {
    const g = groups[p.group]!
    const d = buildData(p.l, p.fields, p.mark, p.orient, g.castDone, ctx)
    // (an animation: the unit's frame filter leaves the main dataset, and the marks of a unit with a time channel read the frame)
    const timerSel = Object.values(layerSel[i]?.cmpts ?? {}).find(isTimerSelection)
    if (timerSel) p.frame = extractFrameFilter(d, timerSel.name)
    g.casts.push(...d.casts)
    p.pipeline = d.pipeline
    p.seriesFields = d.seriesFields
    p.rawLen = d.rawLen
    p.usesRawDomain = d.usesRawDomain
    p.invalidSplit = d.invalidSplit
  })

  // data: per source group the source + casts dataset, then one derived
  // dataset per layer that needs a pipeline; layers without transforms read
  // their casts dataset directly
  const data: Record<string, unknown>[] = []
  let nextData = 0
  for (const g of groups) {
    data.push(g.source)
    if (g.casts.length) {
      g.castsName = ctx.dn(nextData++)
      data.push({ name: g.castsName, source: g.sourceName, transform: g.casts })
    }
  }
  const perLayerScales: ScaleSpec[][] = []
  const perLayerMarks: Record<string, unknown>[][] = []
  // size scales/domains need sizes only through signals, resolved after merging
  const width: unknown = wSpec.fixed ?? viewContinuousSize(spec, 'width')
  const height: unknown = hSpec.fixed ?? viewContinuousSize(spec, 'height')
  parsed.forEach((p, i) => {
    const g = groups[p.group]!
    let rawName: string
    if (p.pipeline.length) {
      if (p.usesRawDomain && p.pipeline.length > p.rawLen && p.rawLen === 0) {
        const dataName = ctx.dn(nextData++)
        data.push({ name: dataName, source: g.castsName, transform: p.pipeline })
        p.dataName = dataName
        rawName = g.castsName
      } else if (p.usesRawDomain && p.pipeline.length > p.rawLen) {
        rawName = ctx.dn(nextData++)
        data.push({ name: rawName, source: g.castsName, transform: p.pipeline.slice(0, p.rawLen) })
        const dataName = ctx.dn(nextData++)
        data.push({ name: dataName, source: rawName, transform: p.pipeline.slice(p.rawLen) })
        p.dataName = dataName
      } else {
        const dataName = ctx.dn(nextData++)
        data.push({ name: dataName, source: g.castsName, transform: p.pipeline })
        p.dataName = dataName
        rawName = dataName
      }
    } else if (p.frame) {
      // (vega-lite keeps an empty main dataset: the frame dataset derives from it)
      const dataName = ctx.dn(nextData++)
      data.push({ name: dataName, source: g.castsName, transform: [] })
      p.dataName = dataName
      rawName = dataName
    } else {
      p.dataName = g.castsName
      rawName = g.castsName
    }
    // (data/parse.ts: the scales read the rows before / after the invalid filter when the marks do not)
    p.scaleName = p.dataName
    if (p.invalidSplit) {
      const wasRaw = rawName === p.dataName
      const split = splitInvalidData(data, p.invalidSplit, p.dataName, g.castsName, () => ctx.dn(nextData++))
      p.dataName = split.dataName
      p.scaleName = split.scaleName
      if (wasRaw && p.invalidSplit.kind === 'pre') rawName = split.scaleName
    }
    p.rawName = rawName
    // a lookup from this unit's selection reads its data filtered by the selection (materializeSelections)
    for (const c of Object.values(layerSel[i]?.cmpts ?? {})) {
      const lookup = ctx.selectionLookups.get(c.name)
      if (lookup) data.push({ name: lookup.name, source: p.dataName, transform: [{ type: 'filter', expr: ctx.selectionTest!({ param: c.name }) }] })
    }
    const builtMarks = buildMarks(p.l, p.fields, p.mark, p.orient, p.dataName, p.markSize)
    if (p.frame) data.push({ name: `${p.dataName}_curr`, source: p.dataName, transform: [p.frame.filter] })
    // (the voronoi marks of a layer's selections are the layer's, which nothing renames: only a unit alone is refused, refuseAnimatedVoronoi)
    if (hasFieldOn(p.fields, 'time')) animateMarks(builtMarks, p.dataName, p.frame !== undefined)
    // (a layer the user named is named so: `outer_marks`, whichever layers it is in)
    const leafName = typeof p.l.name === 'string' && p.l.name !== '' ? varName(p.l.name) : undefined
    if (leafName !== undefined) ctx.namedPrefixes.push(`${leafName}_`)
    uniquifyLayerMarks(builtMarks, leafName ?? (LEAF_PATHS.get(p.l)?.length ? LEAF_PATHS.get(p.l)!.map((n) => `layer_${n}`).join('_') : i))
    perLayerMarks.push(builtMarks)
    const layerScales = buildScales(p.l, p.fields, p.mark, p.orient, p.scaleName, wSpec, hSpec, p.seriesFields, p.rawName)
    {
      const at = LEAF_PATHS.get(p.l)
      const where = `layer ${at?.length ? at.join('.') : i} (${p.mark})`
      for (const sc of layerScales) SCALE_SOURCE.set(sc, where)
    }
    perLayerScales.push(layerScales)
    // bin.ts getBinSignalName: the signals of a unit's bins are named after the unit's model (`model.getName`), here the layer
    const path = LEAF_PATHS.get(p.l)
    const unitName = path?.length ? path.map((n) => `layer_${n}`).join('_') : `layer_${i}`
    const own = new Map<string, string>()
    for (const t of p.pipeline) if ((t.type === 'bin' || t.type === 'extent') && typeof t.signal === 'string' && !USER_TRANSFORMS.has(t) && !PARAM_EXTENTS.has(t)) own.set(t.signal, `${unitName}_${t.signal}`)
    if (own.size) {
      const r = { signals: own, scales: new Map<string, string>() }
      renameFragment(p.pipeline, r)
      renameFragment(builtMarks, r)
      renameFragment(layerScales, r)
    }
  })
  // vega-lite compile/data/optimizers.ts MergeBins: the bins of the layers that read the same rows (the same parent: a layer's bin comes
  // before its own transforms, data/parse.ts) with the same field and parameters are ONE bin node, named after the last layer's;
  // bins over different data, or over rows a layer's transform changed first, stay apart (optimize.ts mergeBins)
  mergeBins(data, [data, perLayerMarks, perLayerScales])
  // a lookup reads its source dataset by name, which must be declared before it (vega resolves names in order)
  {
    const at = new Map(data.map((d, i) => [d.name as string, i]))
    data.forEach((d, i) => {
      for (const t of (d.transform as Record<string, unknown>[] | undefined) ?? []) {
        const src = t.type === 'lookup' && typeof t.from === 'string' ? at.get(t.from) : undefined
        if (src !== undefined && src > i) throw new VLCompileError('a lookup from a selection must come after the layer that declares the selection')
      }
    })
  }
  // the selections' store datasets, in vega-lite's order (each unit's go in front of what came before)
  const selData: Record<string, unknown>[] = []
  for (const sel of layerSel) {
    if (!sel?.unit) continue
    const stores = assembleUnitSelectionData(sel.unit, sel.cmpts, new Set([...selData, ...data].map((d) => d.name as string)))
    for (let k = stores.length - 1; k >= 0; k--) selData.unshift(stores[k]!)
  }
  out.data = data
  LAYER_DATA_GROUPS.set(out, groups.map((g) => ({ sourceName: g.sourceName, castsName: g.castsName })))
  if (geoPlan) {
    const projections = geoPlan.assemble((leaf) => parsed.find((p) => p.l === leaf)!.dataName)
    if (projections.length) out.projections = projections
    if (geoPlan.root) FRAG_PROJECTION.set(out, geoPlan.root)
  }

  // y2/x2 endpoint fields extend the layer's positional scale domain
  parsed.forEach((p, i) => {
    for (const [main, second] of [['y', 'y2'], ['x', 'x2']] as const) {
      const d2 = p.fields.find((f) => f.channel === second && f.field && !f.datumOnly)
      if (!d2) continue
      const sc = perLayerScales[i]?.find((s) => s.name === main)
      if (!sc) continue
      const d = sc.domain as { data?: string; field?: string; fields?: unknown; sort?: unknown } | undefined
      if (d && typeof d === 'object' && !Array.isArray(d) && typeof d.data === 'string') {
        const fieldList = Array.isArray(d.fields) ? [...d.fields as string[]] : [d.field as string]
        // (the secondary channel's own field - its aggregate / time unit applied)
        if (!fieldList.includes(aggFieldName(d2))) fieldList.push(aggFieldName(d2))
        // (the secondary channel's domain is sorted as the primary's is: domain.ts domainSort)
        sc.domain = { data: d.data, fields: fieldList, ...(d.sort !== undefined ? { sort: d.sort } : {}) }
      }
    }
  })

  // What the layers share, resolved over the layer tree (resolve.ts, scale/parse.ts parseNonUnitScaleCore): a scale of a channel is
  // the layer's own unless the layer resolves the channel independent, or its layers' scales of the channel cannot merge (types of
  // different families); then each of its layers keeps its own, named after it (`layer_0_y`, `layer_0_layer_1_color`). A nested layer
  // resolves its own layers first, and one that keeps them independent gives its parent nothing of that channel to merge.
  const tree = layerTreeOf(spec, parsed.map((p) => p.l))
  const scaleChannels = [...new Set(perLayerScales.flatMap((ls) => ls.map((sc) => sc.name)))]
  /** channel -> the views that resolved its scale independent (explicitly, or because their layers' scales could not merge) */
  const independentAt = new Map<string, Set<string>>()
  for (const ch of scaleChannels) {
    const assign = (n: LayerTreeNode): { open: number[]; type: string | undefined } => {
      if (n.leaf !== undefined) {
        const sc = perLayerScales[n.leaf]!.find((x) => x.name === ch)
        return sc ? { open: [n.leaf], type: String(sc.type) } : { open: [], type: undefined }
      }
      const kids = n.children.map(assign)
      let shared = resolveModeOf(n.spec, 'scale', ch) !== 'independent'
      let type: string | undefined
      if (shared) {
        for (const k of kids) {
          if (k.type === undefined) continue
          if (type === undefined) type = k.type
          else if (!compatibleScaleTypes(type, k.type)) shared = false
        }
      }
      if (shared) return { open: kids.flatMap((k) => k.open), type }
      if (!independentAt.has(ch)) independentAt.set(ch, new Set())
      independentAt.get(ch)!.add(n.prefix)
      n.children.forEach((c, i) => { for (const leaf of kids[i]!.open) scaleOwner[leaf]!.set(ch, c.prefix) })
      return { open: [], type: undefined }
    }
    for (const leaf of assign(tree).open) scaleOwner[leaf]!.set(ch, '')
  }
  // the scales, merged per owner (a layer, or one of its layers that keeps its own), in the order vega-lite assembles them: the owner's
  // own, then its layers', depth first
  const owners = tree.prefixes.filter((pre) => scaleOwner.some((m) => [...m.values()].includes(pre)))
  const mergedByOwner = new Map<string, ScaleSpec[]>()
  for (const pre of owners) {
    mergedByOwner.set(pre, mergeLayerScales(perLayerScales.map((ls, i) => ls.filter((sc) => scaleOwner[i]!.get(sc.name) === pre))))
  }
  const ownScales = (leaf: number): ScaleSpec[] => [...scaleOwner[leaf]!].map(([ch, pre]) => mergedByOwner.get(pre)!.find((sc) => sc.name === ch)).filter((sc): sc is ScaleSpec => sc !== undefined)
  applyScaleConfig(owners.flatMap((pre) => mergedByOwner.get(pre)!), userConfigOf(spec))
  // invalid = "show": a layer positions its invalid values against the scale it reads, merged (a point's zero-including scale does not
  // decide for the line it is merged with); a point on a band is centred on it
  parsed.forEach((p, i) => {
    const own = ownScales(i)
    resolveZeroOrMin(perLayerMarks[i]!, own)
    showInvalidValues(p.l, p.fields, p.mark, own, perLayerMarks[i]!)
    centerPointMarksOnBands(perLayerMarks[i]!, own)
  })
  // (independent scales take their owner's name, and so do the references of the layers that read them)
  parsed.forEach((_p, i) => {
    const renames = new Map([...scaleOwner[i]!].filter(([, pre]) => pre !== '').map(([ch, pre]) => [ch, `${pre}${ch}`]))
    if (renames.size) renameFragment(perLayerMarks[i]!, { signals: new Map(), scales: renames })
  })
  for (const pre of owners) if (pre !== '') for (const sc of mergedByOwner.get(pre)!) sc.name = `${pre}${sc.name}`
  const scales = owners.flatMap((pre) => mergedByOwner.get(pre)!)
  out.scales = scales
  leafScaleName = (leaf, ch) => `${scaleOwner[leaf]?.get(ch) ?? ''}${ch}`

  let marks: Record<string, unknown>[] = perLayerMarks.flat()
  out.marks = marks
  // selections: scales that follow a param, the marks' interactive flags and clip, the units' brush / voronoi marks
  let layerClip = false
  parsed.forEach((p, i) => {
    const sel = UNIT_SEL.get(p.l)
    if (!sel) return
    sel.scales = scales
    // (the first unit to bind a scale names the param; vega-lite warns when units disagree)
    if (applyScaleExtents(sel, scales.filter((sc) => sc.domainRaw === undefined), (c) => layerSel[i]?.unit?.scaleName(c) ?? c, ctx)) layerClip = true
  })
  parsed.forEach((p, i) => {
    if (ctx.anySelection || layerClip) flagSelectionMarks(perLayerMarks[i]!, ctx.anySelection, interactiveUnit(p.l, p.mark, p.fields, Object.keys(layerSel[i]?.cmpts ?? {}).length > 0), layerClip)
  })
  for (const sel of layerSel) if (sel?.unit) marks = assembleSelectionMarks(sel.unit, sel.cmpts, marks)
  out.marks = marks

  // axes (axis/parse.ts parseLayerAxes): a layer's axis of a channel is its layers' merged, unless it resolves the channel's axis (or
  // scale) independent, or its layers' axes cannot merge (a different count, explicit orients that differ): then they are listed one
  // after the other, each later one moved to the free side unless its orient is its own, and only the first keeps its grid
  const userConfig = userConfigOf(spec)
  const axes: Record<string, unknown>[] = []
  for (const ch of ['x', 'y'] as const) {
    const titleOf = (i: number): GuideTitle => {
      const f = parsed[i]!.fields.find((q) => q.channel === ch)!
      return axisTitleParts(f, isObject(f.axis) ? f.axis : undefined, secondOf(f, parsed[i]!.fields))
    }
    const leafAxis = (i: number): LayerAxis | undefined => {
      const p = parsed[i]!
      const def = p.fields.find((f) => f.channel === ch && !f.noScale)
      if (def === undefined || !scales.some((sc) => sc.name === leafScaleName(i, ch))) return undefined
      if (def.axis === null) return [{ leaves: [i], orient: undefined, explicitOrient: false, explicitGrid: false, grid: false, disabled: true }]
      const ownOrient = isObject(def.axis) && typeof (def.axis as Record<string, unknown>).orient === 'string' ? (def.axis as Record<string, unknown>).orient as string : undefined
      const explicitGrid = isObject(def.axis) && (def.axis as Record<string, unknown>).grid !== undefined
      return [{ leaves: [i], orient: ownOrient, explicitOrient: ownOrient !== undefined, explicitGrid, grid: true, disabled: false }]
    }
    const comp = layerAxisOf(tree, ch, leafAxis, (n) => independentAt.get(ch)?.has(n.prefix) === true)
    if (comp === undefined) continue
    comp.forEach((group) => {
      if (group.disabled) return
      const scaleName = leafScaleName(group.leaves[0]!, ch)
      const other = ch === 'x' ? 'y' : 'x'
      const otherScale = leafScaleName(group.leaves[0]!, other)
      const gridScaleName = scales.some((sc) => sc.name === otherScale) ? otherScale : undefined
      // the layers that share the axis merge their titles, a nested layer's among themselves first
      const merged = mergeLayerTitles(group.leaves.map((i) => ({ path: LEAF_PATHS.get(parsed[i]!.l) ?? [i], title: titleOf(i) })))
      const text = titleText(merged)
      // (the axis of a layer is built from its channel alone: the merged title replaces whatever that channel would make of itself)
      const retitled = (f: FieldDef): FieldDef => {
        const own = axisTitleParts(f, isObject(f.axis) ? f.axis : undefined, undefined)
        return JSON.stringify(titleText(own)) === JSON.stringify(text) ? f : withAxisTitle(f, text ?? null)
      }
      const fieldsOf = (i: number): FieldDef[] => parsed[i]!.fields.filter((f) => f.channel === ch).map(retitled)
      const base = parsed[group.leaves[0]!]!
      const built = buildAxes(fieldsOf(group.leaves[0]!), axisMark(base.markRaw, base.mark), scales as ScaleSpec[], scaleName, gridScaleName, userConfig, rangedOffsets(undefined, base.fields, base.mark))
      // axis/parse.ts mergeAxisComponent: what the first layer's axis lacks (a time unit's format and tick step, say) comes from the
      // other layers that share it
      for (const i of group.leaves.slice(1)) {
        const o = parsed[i]!
        for (const a2 of buildAxes(fieldsOf(i), axisMark(o.markRaw, o.mark), scales as ScaleSpec[], scaleName, gridScaleName, userConfig, rangedOffsets(undefined, o.fields, o.mark))) {
          const a1 = built.find((a) => a.grid === a2.grid && a.orient === a2.orient)
          // (the label align and baseline follow the label angle: an axis that settled its angle settled them too - a null align is a value
          // there, not a missing one - so another layer's, computed from its own angle, does not fill them in)
          if (a1) for (const [k, v] of Object.entries(a2)) if (own(a1, k) === undefined && v !== undefined && !((k === 'labelAlign' || k === 'labelBaseline') && (a1 as Record<string, unknown>).labelAngle !== undefined)) setOwn(a1, k, v)
        }
      }
      for (const a of built) {
        if (a.grid === true && !group.grid) continue
        a.scale = scaleName
        if (group.orient !== undefined) a.orient = group.orient
        axes.push(a)
      }
    })
  }
  // every grid axis is emitted before any main axis (grids paint under the domains and labels)
  if (axes.length) out.axes = [...axes.filter((a) => a.grid === true), ...axes.filter((a) => a.grid !== true)]

  // discrete-dimension sizing (after the scales are merged): the scale spans
  // steps and the view size is a signal over the domain cardinality
  const sizeSignals: Record<string, unknown>[] = []
  const layerContinuous = parsed.some((p) => p.mark === 'arc' || hasProjection(p.mark, isObject(p.l.encoding) ? (p.l.encoding as Record<string, unknown>) : {}))
  /**
   * The first view (its prefix) whose size along a channel vega-lite abandons (layoutsize/parse.ts parseNonUnitLayoutSizeForChannel: under
   * an independent scale, layers sized by steps or sized differently), each leaf sized as defaultUnitSize sizes it; undefined when none.
   */
  const layerSizeAbandonedAt = (root: LayerTreeNode, channel: 'x' | 'y'): string | undefined => {
    const which = channel === 'x' ? 'width' : 'height'
    let at: string | undefined
    const sizeOf = (n: LayerTreeNode, given: unknown): unknown => {
      const req = peek(() => n.spec[which]) ?? given
      if (n.leaf !== undefined) {
        const r = sizeSpec(req)
        if (r.step !== undefined) return 'step'
        if (r.container) return 'container'
        const p = parsed[n.leaf]!
        const sc = scaleOwner[n.leaf]!.has(channel) ? scales.find((x) => x.name === leafScaleName(n.leaf!, channel)) : undefined
        const plan = sizePlan(spec, which, r, sc ? String(sc.type) : undefined, p.mark === 'arc' || hasProjection(p.mark, isObject(p.l.encoding) ? (p.l.encoding as Record<string, unknown>) : {}))
        return 'step' in plan ? 'step' : 'fixed' in plan ? plan.fixed : 'container'
      }
      const independent = independentAt.get(channel)?.has(n.prefix) === true
      let merged: unknown
      for (const c of n.children) {
        const size = sizeOf(c, req)
        if (at !== undefined) return undefined
        if (independent && (size === 'step' || (merged !== undefined && merged !== size))) {
          at = n.prefix
          return undefined
        }
        if (merged === undefined) merged = size
      }
      return merged
    }
    sizeOf(root, undefined)
    return at
  }
  const layerPlans = (['x', 'y'] as const).map((channel) => {
    // (the layer's own scale of the channel; with independent ones, the first layer's)
    const owned = parsed.findIndex((_p, i) => scaleOwner[i]!.has(channel))
    const sc = scales.find((s) => s.name === channel) ?? (owned >= 0 ? scales.find((s) => s.name === leafScaleName(owned, channel)) : undefined)
    // (layoutsize/parse.ts parseNonUnitLayoutSizeForChannel: under an independent scale a layer's size merges its layers' only when none
    // is sized by steps and all are the same - their own, the one handed down, or the default for their scale; otherwise vega-lite leaves
    // the view without that size, and its output draws nothing)
    const abandonedAt = independentAt.get(channel)?.size ? layerSizeAbandonedAt(tree, channel) : undefined
    if (abandonedAt === '') {
      throw new VLCompileError(`resolve.scale.${channel}: independent ${channel} scales over layers sized differently (by steps, or by different ${channel === 'x' ? 'widths' : 'heights'}) are not supported: vega-lite 6.4.3 gives the view no ${channel === 'x' ? 'width' : 'height'} for them, and draws nothing; give the layer a ${channel === 'x' ? 'width' : 'height'}, or share the scale`)
    }
    if (abandonedAt !== undefined) {
      throw new VLCompileError(`resolve.scale.${channel}: independent ${channel} scales in a nested layer over layers sized differently (by steps, or by different ${channel === 'x' ? 'widths' : 'heights'}) are not supported: vega-lite 6.4.3 sizes the view by another layer and draws the nested layer's marks past it; give the nested layer a ${channel === 'x' ? 'width' : 'height'}, or share the scale`)
    }
    const req = channel === 'x' ? wSpec : hSpec
    const plan = sizePlan(spec, channel === 'x' ? 'width' : 'height', req, sc ? String(sc.type) : undefined, layerContinuous)
    // (split.ts: the first layer whose position has steps decides the range of the merged scale, and with it whether the step is the
    // offset's: a later layer that offsets the position does not change what the first one made of it)
    const stepIndex = parsed.findIndex((p) => p.fields.some((f) => f.channel === channel && f.field && ['band', 'point'].includes(positionalScaleType(p.mark, f))))
    const stepLayer = stepIndex >= 0 ? parsed[stepIndex] : undefined
    const stepOffset = stepLayer?.fields.some((f) => f.channel === `${channel}Offset` && f.field && isDiscreteType(f.type)) ?? true
    const offsetNames = [...new Set([...(stepIndex >= 0 ? [stepIndex] : []), ...parsed.keys()].map((i) => leafScaleName(i, `${channel}Offset`)))]
    if ('step' in plan) pushAll(sizeSignals, stepSignals(channel, scales as ScaleSpec[], plan.step, req.stepFor, stepOffset, offsetNames))
    return plan
  })
  const xStepped = 'step' in layerPlans[0]!
  const yStepped = 'step' in layerPlans[1]!
  const container = containerSizing(spec, wSpec, hSpec)
  if (container) {
    out.autosize = container.autosize
    sizeSignals.splice(0, 0, ...container.signals)
  }
  if (!xStepped && !wSpec.container) out.width = 'fixed' in layerPlans[0]! ? layerPlans[0].fixed : width
  if (!yStepped && !hSpec.container) out.height = 'fixed' in layerPlans[1]! ? layerPlans[1].fixed : height
  if (sizeSignals.length) out.signals = sizeSignals

  // legends (legend/parse.ts parseNonUnitLegend): a layer's legend of a channel merges its layers' unless the layer resolves the legend
  // (or the scale) independent; a legend kept by one of its layers reads that layer's scale and is listed after the layer's own
  // (layer.ts assembleLegends)
  const legends: Record<string, unknown>[] = []
  // (a legend is its layer's own where the layer resolves the legend independent, or the scale: whichever view is deeper)
  const legendOwnerOf = (leaf: number, ch: string): string => {
    const path = LEAF_PATHS.get(parsed[leaf]!.l) ?? []
    let owner = ''
    let n: LayerTreeNode = tree
    for (let d = 0; d < path.length && n.leaf === undefined; d++) {
      const next = n.children[path[d]!]!
      if (resolveModeOf(n.spec, 'legend', ch) === 'independent') owner = next.prefix
      n = next
    }
    const scaleOwned = scaleOwner[leaf]!.get(ch) ?? ''
    return scaleOwned.length > owner.length ? scaleOwned : owner
  }
  const legendGroups = new Map<string, Array<{ path: number[]; lg: Record<string, unknown> }>>()
  for (const [pi, p] of parsed.entries()) {
    const unitLegends = buildUnitLegends(p.l, p.fields, p.mark, p.markRaw)
    if (layerSel[pi]) applyLegendSelectionsOf(unitLegends, p.fields, layerSel[pi]!.cmpts, unselectedLegendOpacity(spec))
    for (const lg of unitLegends) {
      const ch = legendChannel(lg)
      const pre = legendOwnerOf(pi, ch)
      // (the legend reads the scale the layer reads)
      const scaleName = leafScaleName(pi, ch)
      if (scaleName !== ch) for (const k of LEGEND_SCALE_KEYS) if (lg[k] === ch) lg[k] = scaleName
      if (pre !== '') {
        // (a layer's own legends are assembled among themselves)
        const g = LEGEND_GROUP.get(lg)
        if (g) LEGEND_GROUP.set(lg, { ...g, scope: pre.replace(/_$/, '') })
      }
      const key = `${pre}\u0000${scaleName}`
      if (!legendGroups.has(key)) legendGroups.set(key, [])
      legendGroups.get(key)!.push({ path: LEAF_PATHS.get(p.l) ?? [pi], lg })
    }
  }
  // (a nested layer's legends merge among themselves first, and the result merges with its siblings': the titles join in that order)
  const mergeShared = (entries: Array<{ path: number[]; lg: Record<string, unknown> }>, depth: number): Record<string, unknown>[] => {
    const merged: Record<string, unknown>[] = []
    for (let i = 0; i < entries.length;) {
      let j = i + 1
      while (j < entries.length && entries[j]!.path[depth] === entries[i]!.path[depth]) j++
      const group = entries.slice(i, j)
      // (the legends of one leaf - their paths end here - are its own already: they are merged into the others as they are)
      const nested = group.length > 1 && group.some((e) => e.path.length > depth + 1)
      for (const lg of nested ? mergeShared(group, depth + 1) : group.map((e) => e.lg)) {
        const into = merged.find((x) => legendChannel(x) === legendChannel(lg))
        if (into) mergeLegend(into, lg)
        else merged.push(lg)
      }
      i = j
    }
    return merged
  }
  // the layer's own legends first, then its layers' (depth first, in the order of the tree)
  const legendOrder = (key: string): number => tree.prefixes.indexOf(key.slice(0, key.indexOf('\u0000')))
  for (const key of [...legendGroups.keys()].sort((a, b) => legendOrder(a) - legendOrder(b))) {
    const entries = legendGroups.get(key)!
    const pre = key.slice(0, key.indexOf('\u0000'))
    for (const lg of mergeShared(entries, 0)) {
      if (pre !== '') GROUP_LEGENDS.add(lg)
      legends.push(lg)
    }
  }
  if (legends.length) out.legends = legends
  // (a resolution of a channel none of the layers below draws resolves nothing: vega-lite reads it nowhere)
  const visitResolves = (n: LayerTreeNode): void => {
    const resolve = peek(() => n.spec.resolve)
    if (isObject(resolve)) for (const what of ['scale', 'axis', 'legend']) { const m = peekKey(resolve, what); if (isObject(m)) ignoreUnread(m, 'no layer below draws the channel') }
    n.children.forEach(visitResolves)
  }
  visitResolves(tree)
  // the signals every unit's selections add (collected in compile())
  const selUnits = layerSel.filter((sel): sel is UnitSel => sel?.unit !== undefined)
  if (selUnits.length) {
    SEL_PARTS.set(out, {
      data: selData,
      top: (signals) => selUnits.reduce((sg, sel) => assembleTopLevelSelectionSignals(sel.cmpts, sg), signals),
      unit: selUnits.flatMap((sel) => assembleUnitSelectionSignals(sel.unit, sel.cmpts)),
    })
  }
  rootChrome(out, spec, 'unit')
  return out
}

/** The channels a field reaches through a scale of its own: the positions, the offsets and every mark property. */
const SCALED_CHANNELS: ReadonlySet<string> = new Set(['x', 'y', 'xOffset', 'yOffset', 'color', 'fill', 'stroke', 'size', 'opacity', 'fillOpacity', 'strokeOpacity', 'strokeWidth', 'strokeDash', 'angle', 'shape'])
/** The scale types whose domain is a list of values: a field is read at one of them, not between two ends. */
const LISTED_DOMAIN_SCALES: ReadonlySet<string> = new Set(['ordinal', 'point', 'band', 'bin-ordinal'])
/** The marks drawn at a point: the label of a polar position reads the middle of its bin or unit as a point does. */
const POINT_DRAWN_MARKS = new Set(['point', 'circle', 'square', 'text', 'line', 'area', 'trail', 'rule', 'tick'])
const OFFSET_POINT_MARKS = new Set(['point', 'circle', 'square', 'text', 'line', 'area', 'trail', 'rule'])

/**
 * A point-positioned mark (line, point, text, trail, area) layered over a bar shares the bar's
 * BAND scale: it must sit at the band's centre (`band: 0.5`) rather than its start.
 */
function centerPointMarksOnBands(marks: Record<string, unknown>[], scales: ScaleSpec[]): void {
  const bandScales = new Set(scales.filter((s) => s.type === 'band').map((s) => s.name))
  if (!bandScales.size) return
  const POINT_MARKS = new Set(['line', 'area', 'symbol', 'text', 'trail'])
  const visit = (m: Record<string, unknown>): void => {
    if (typeof m.type === 'string' && POINT_MARKS.has(m.type)) {
      const upd = (m.encode as { update?: Record<string, unknown> } | undefined)?.update
      for (const k of ['x', 'y', 'theta', 'radius']) {
        const ref = upd?.[k] as Record<string, unknown> | undefined
        if (ref && typeof ref.scale === 'string' && bandScales.has(ref.scale) && ref.band === undefined && ref.field !== undefined && !(isObject(ref.offset) && typeof ref.offset.scale === 'string' && ref.offset.scale === `${k}Offset`)) ref.band = 0.5
        // an offset along a band scale sits at the middle of its band (valueref.ts midPoint: band scales get a band position)
        if (ref && isObject(ref.offset) && typeof ref.offset.scale === 'string' && bandScales.has(ref.offset.scale) && ref.offset.band === undefined) ref.offset.band = 0.5
      }
    }
    for (const sub of (m.marks as Record<string, unknown>[] | undefined) ?? []) visit(sub)
  }
  for (const m of marks) visit(m)
}

/**
 * Mark names double as Vega dataset names, so two layers must not reuse them:
 * rename this layer's marks (and its series group + facet) with a layer prefix.
 */
function uniquifyLayerMarks(marks: Record<string, unknown>[], layerIndex: number | string): void {
  // a nested layer's marks are named after every layer above it (`layer_0_layer_1_marks`)
  const lp = typeof layerIndex === 'number' ? `layer_${layerIndex}` : layerIndex
  marks.forEach((m, k) => {
    if (m.name === 'pathgroup') {
      m.name = `${lp}_pathgroup`
      const facet = (m.from as { facet?: { name?: string } } | undefined)?.facet
      const oldFacet = facet?.name
      if (facet && oldFacet) facet.name = `faceted_path_${lp}_main`
      for (const sub of (m.marks as Record<string, unknown>[] | undefined) ?? []) {
        sub.name = k === 0 ? `${lp}_marks` : `${lp}_marks_${k}`
        const from = sub.from as { data?: string } | undefined
        if (from && from.data === oldFacet) from.data = `faceted_path_${lp}_main`
      }
    } else if (m.type === 'group') {
      // a stack group (rounded stacked bars): its facet and inner mark names are dataset names too
      const facet = (m.from as { facet?: { name?: string } } | undefined)?.facet
      const oldFacet = facet?.name
      const newFacet = `${oldFacet ?? 'group'}_${lp}`
      if (facet && oldFacet) facet.name = newFacet
      const rename = (node: Record<string, unknown>): void => {
        const from = node.from as { data?: string } | undefined
        if (from && from.data === oldFacet) from.data = newFacet
        if (node.name === 'marks') node.name = k === 0 ? `${lp}_marks` : `${lp}_marks_${k}`
        for (const sub of (node.marks as Record<string, unknown>[] | undefined) ?? []) rename(sub)
      }
      for (const sub of (m.marks as Record<string, unknown>[] | undefined) ?? []) rename(sub)
    } else {
      m.name = k === 0 ? `${lp}_marks` : `${lp}_marks_${k}`
    }
  })
}

/** The step-form size signals of a discrete scale: `<ch>_step` plus the size signal over the domain cardinality. */
/** A padding as the text of a Vega expression: a number, or the expression an `{expr}` / `{signal}` holds. */
function paddingText(v: unknown): string {
  return isObject(v) && (typeof v.expr === 'string' || typeof v.signal === 'string') ? String(v.expr ?? v.signal) : String(v)
}

/** An expression as an operand: as it is when it is one name or number (vega-lite writes `pad/2`), in parentheses otherwise. */
function groupExpr(expr: string): string {
  return /^[\w.$]+$/.test(expr) ? expr : `(${expr})`
}

/** Half of a padding (properties.ts paddingOuter: the default of a band's outer padding), a signal when the padding is one. */
function halfPadding(v: unknown): unknown {
  return isObject(v) ? { signal: `${groupExpr(paddingText(v))}/2` } : typeof v === 'number' ? v / 2 : v
}

function stepSignals(channel: 'x' | 'y', scales: ScaleSpec[], step: number, stepForReq?: 'position' | 'offset', ownsOffset = true, offsetNames: readonly string[] = [`${channel}Offset`]): Record<string, unknown>[] {
  const sc = scales.find((s) => s.name === channel)
  if (!sc) return []
  const stepName = `${channel}_step`
  sc.range = { step: { signal: stepName } }
  // layoutsize/assemble.ts sizeExpr: only a band scale has a real paddingInner; a point scale has n - 1 steps between n points,
  // which is paddingInner = 1 (vega-scale band.js)
  const po = paddingText(sc.paddingOuter ?? sc.padding ?? 0)
  const pi = sc.type === 'point' ? '1' : paddingText(sc.paddingInner ?? sc.padding ?? 0)
  // scale/range.ts getPositionStep / getOffsetStep: with a discrete offset channel the step is the offset's
  // (`for: "offset"`, the default), so the position scale takes step x (offset cardinality) / (1 - paddingInner)
  // (with layers that keep their own offset scales, the first one's - the layer that decides the position's steps - counts; each offset's
  // own range is its step)
  const offsetName = offsetNames[0]!
  const offset = scales.find((s) => s.name === offsetName)
  const offsetDiscrete = offset !== undefined && (offset.type === 'band' || offset.type === 'point')
  const offsetStepFor = offsetDiscrete ? (stepForReq ?? 'offset') : 'position'
  if (offsetStepFor === 'offset' && sc.type === 'band') {
    for (const name of offsetNames) {
      const o = scales.find((s) => s.name === name)
      if (o !== undefined && (o.type === 'band' || o.type === 'point')) o.range = { step }
    }
  }
  const stepFor = ownsOffset ? offsetStepFor : 'position'
  let stepSignal: Record<string, unknown> = { name: stepName, value: step }
  if (stepFor === 'offset' && offset) {
    let count = `domain('${offsetName}').length`
    if (offset.type === 'band') count = `bandspace(${count}, ${paddingText(offset.paddingInner ?? offset.padding ?? 0)}, ${paddingText(offset.paddingOuter ?? offset.padding ?? 0)})`
    stepSignal = { name: stepName, update: `${step} * ${count} / (1-${paddingText(sc.paddingInner ?? sc.padding)})` }
  }
  return [
    stepSignal,
    { name: channel === 'x' ? 'width' : 'height', update: `bandspace(domain('${channel}').length, ${pi}, ${po}) * ${stepName}` },
  ]
}

/** Root-level properties every compile path shares: background, padding, config, title, description. */
function rootChrome(out: Record<string, unknown>, spec: VLSpec, kind: 'unit' | 'composite' = 'composite'): void {
  const userConfig = userConfigOf(spec)
  // (a null background is the spec's: no background at all, as vega-lite writes it)
  out.background = spec.background === null ? null : spec.background ?? (userConfig?.background as string | undefined) ?? 'white'
  out.padding = spec.padding ?? (userConfig?.padding as unknown) ?? 5
  const assembledConfig = assembleConfig(spec)
  if (assembledConfig) out.config = assembledConfig
  // config.aria: false takes every axis and legend out of the accessibility tree
  if (userConfig?.aria === false) {
    const hide = (o: unknown): void => {
      if (Array.isArray(o)) o.forEach(hide)
      else if (isObject(o)) {
        for (const k of ['axes', 'legends']) if (Array.isArray(o[k])) for (const g of o[k] as Record<string, unknown>[]) g.aria ??= false
        for (const v of Object.values(o)) if (!isRows(v)) hide(v)
      }
    }
    hide(out)
  }
  const title = kind === 'unit' && Array.isArray(spec.layer) ? layerTitle(spec) : spec.title
  if (hasTitleText(title)) out.title = unitTitle(title, userConfig, kind)
  // (a title with no text - a subtitle alone - is not drawn, and vega-lite reads nothing of it)
  else consumeAll(title)
  if (spec.description) out.description = spec.description
}

/** model.ts assembleTitle: a title is drawn when it has text (a subtitle alone, or empty text, is none). */
function hasTitleText(title: unknown): boolean {
  const text = isObject(title) ? title.text : title
  return Array.isArray(text) ? text.length > 0 : typeof text === 'string' ? text !== '' : text !== undefined && text !== null && isObject(title) && isObject(text)
}

/**
 * layer.ts assembleTitle: a layer's title is its own, else the first of its layers' (depth first) that has one. Every title in the layer
 * tree is read here; the ones after the first are those vega-lite does not draw.
 */
function layerTitle(node: VLSpec): unknown {
  const own = node.title
  const below = Array.isArray(node.layer) ? (node.layer as VLSpec[]).map(layerTitle) : []
  const chosen = hasTitleText(own) ? own : below.find(hasTitleText)
  // (the titles that are not drawn: vega-lite reads nothing of them)
  for (const t of [own, ...below]) if (t !== chosen) consumeAll(t)
  return chosen
}

/**
 * vega-lite `assembleTitle` for a unit or layer: the title as a Vega title object, over config.title's anchor / frame /
 * offset / orient, framed on the group (`frame: "group"`) unless it is anchored to a side: a centred title sits over the plot
 * area, not over the plot plus its axes.
 */
function unitTitle(title: unknown, userConfig: Record<string, unknown> | undefined, kind: 'unit' | 'composite' = 'unit'): unknown {
  const cfg = isObject(userConfig?.title) ? (userConfig!.title as Record<string, unknown>) : {}
  const nonMark: Record<string, unknown> = {}
  for (const k of ['anchor', 'frame', 'offset', 'orient']) if (cfg[k]) nonMark[k] = cfg[k]
  // (config.ts extractTitleConfig: the angle and the limit are the title's own too, set whatever they are, a zero included)
  for (const k of ['angle', 'limit']) if (cfg[k] !== undefined) nonMark[k] = cfg[k]
  const def = typeof title === 'string' || Array.isArray(title) ? { text: title } : isObject(title) ? title : undefined
  if (def === undefined) return title
  const merged: Record<string, unknown> = { ...nonMark, ...def }
  // model.ts assembleTitle: a unit / layer framed on its group when centred; a composition (laid out by Vega) anchors at the start
  if (merged.text) {
    if (kind === 'unit') { if (merged.anchor === 'middle' || merged.anchor === undefined) merged.frame ??= 'group' }
    else merged.anchor ??= 'start'
  }
  return merged
}

/** Scale properties the user wrote explicitly (vega-lite's explicit/implicit split). */
const EXPLICIT_SCALE_PROPS = new WeakMap<ScaleSpec, ReadonlySet<string>>()

function recordExplicit(sc: ScaleSpec, userScale: Record<string, unknown> | undefined): void {
  if (!userScale) return
  const keys = new Set<string>()
  for (const k of Object.keys(userScale)) keys.add(k === 'scheme' ? 'range' : k)
  EXPLICIT_SCALE_PROPS.set(sc, keys)
}

const deepEq = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/** One member of a unioned domain: a (data, field) reference or a literal value list (a datum). */
type DomainEntry = { data: string; field: string } | { signal: string } | unknown[]

/** The entries a domain reads, or null when the domain is a signal or otherwise not unionable. */
function domainEntries(domain: unknown): DomainEntry[] | null {
  if (Array.isArray(domain)) return [domain]
  if (!isObject(domain)) return null
  const d = domain as { data?: unknown; field?: unknown; fields?: unknown; signal?: unknown }
  // (a signal domain is a member of a union - the extent of a bin transform, say - as vega's `fields` list allows)
  if (typeof d.signal === 'string' && d.data === undefined && d.fields === undefined) return [{ signal: d.signal }]
  if (typeof d.data === 'string' && typeof d.field === 'string') return [{ data: d.data, field: d.field }]
  if (typeof d.data === 'string' && Array.isArray(d.fields) && d.fields.every((f) => typeof f === 'string')) {
    return (d.fields as string[]).map((f) => ({ data: d.data as string, field: f }))
  }
  if (Array.isArray(d.fields)) {
    const out: DomainEntry[] = []
    for (const f of d.fields) {
      const e = domainEntries(f)
      if (!e) return null
      pushAll(out, e)
    }
    return out
  }
  return null
}

/**
 * Union per-layer scales into a single scale per name, following vega-lite's
 * merge rules (split.ts mergeValuesWithExplicit): an explicitly specified
 * property beats an implicit one; equal values merge; otherwise the first
 * layer wins (for a `range` step, the larger step). Domains union their data
 * references and explicit arrays (two layers with explicit domains [0, 10] and [0, 20]
 * give `{fields: [[0, 10], [0, 20]]}`, as vega-lite does); sorts must agree.
 */
/** The non-position channels whose scales layers can keep apart. */

/** The family a scale type belongs to; scales of one family merge across layers, the others cannot (scale/assemble.ts). */
function scaleTypeCategory(t: string): string {
  return t === 'point' || t === 'band' ? 'ordinal-position'
    : t === 'time' || t === 'utc' ? 'time'
    : ['linear', 'log', 'pow', 'sqrt', 'symlog', 'identity', 'sequential'].includes(t) ? 'numeric'
    : ['ordinal', 'bin-ordinal'].includes(t) ? 'discrete'
    : 'discretizing'
}
const compatibleScaleTypes = (a: string, b: string): boolean => {
  const ca = scaleTypeCategory(a)
  const cb = scaleTypeCategory(b)
  return ca === cb || (ca === 'ordinal-position' && cb === 'time') || (cb === 'ordinal-position' && ca === 'time')
}

/** What a point scale's band padding would be, were its scale a band (a layer that brings none): the unit's mark rule. */
const POINT_BAND_PADDING = new WeakMap<ScaleSpec, { inner: number; outer: number | undefined }>()

/**
 * Where a scale was made, for an error that names the layers or views whose scales disagree: `layer 1 (text)` (a nested layer is
 * `layer 1.0 (text)`), `view concat_0`. Not part of the compiled spec.
 */
const SCALE_SOURCE = new WeakMap<ScaleSpec, string>()

/** A domain sort as an error shows it: its JSON, cut at 200 characters (a spec's own values, of any size, end up here). */
function sortText(sort: unknown): string {
  const text = JSON.stringify(sort) ?? String(sort)
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}

function mergeLayerScales(perLayer: ScaleSpec[][]): ScaleSpec[] {
  const byName = new Map<string, ScaleSpec[]>()
  for (const ls of perLayer) {
    for (const s of ls) {
      const list = byName.get(s.name)
      if (list) list.push(s)
      else byName.set(s.name, [s])
    }
  }
  const out: ScaleSpec[] = []
  for (const [name, list] of byName) {
    const first = list[0]!
    if (list.length === 1 || list.every((s) => deepEq(s, first))) {
      out.push(first)
      continue
    }
    const merged: ScaleSpec = { name, type: first.type, domain: undefined }
    for (const s2 of list) {
      if (!compatibleScaleTypes(first.type, s2.type)) {
        throw new VLCompileError(`layers give scale "${name}" incompatible types ("${first.type}" and "${s2.type}"); vega-lite would make them independent scales, which @aster-charts/vl does not support`)
      }
    }
    const explicitMerged = new Set<string>()
    const keys: string[] = []
    for (const s of list) for (const k of Object.keys(s)) if (k !== 'name' && k !== 'domain' && !keys.includes(k)) keys.push(k)
    for (const k of keys) {
      let cur: { value: unknown; explicit: boolean } | undefined
      for (const s of list) {
        const v = (s as Record<string, unknown>)[k]
        if (v === undefined) continue
        const next = { value: v, explicit: EXPLICIT_SCALE_PROPS.get(s)?.has(k) ?? false }
        if (cur === undefined) cur = next
        else if (cur.explicit && !next.explicit) { /* keep */ }
        else if (next.explicit && !cur.explicit) cur = next
        else if (deepEq(cur.value, next.value)) { /* same */ }
        else if (k === 'range' && isObject(cur.value) && isObject(next.value) && isObject((cur.value as { step?: unknown }).step) === false && typeof (cur.value as { step?: unknown }).step === 'number' && typeof (next.value as { step?: unknown }).step === 'number') {
          if ((next.value as { step: number }).step > (cur.value as { step: number }).step) cur = next
        } else if (cur.explicit && next.explicit && k !== 'type') {
          throw new VLCompileError(`layers specify conflicting values for scale "${name}" property "${k}"`)
        }
        // implicit conflicts: the first layer wins
      }
      if (cur) {
        ;(merged as Record<string, unknown>)[k] = cur.value
        if (cur.explicit) explicitMerged.add(k)
      }
    }
    // an explicitly specified type wins; otherwise the higher precedence one does (band over point)
    const typed = list.find((s) => EXPLICIT_SCALE_PROPS.get(s)?.has('type'))
    merged.type = (typed ?? (list.some((s) => s.type === 'band') && list.every((s) => s.type === 'band' || s.type === 'point') ? list.find((s) => s.type === 'band')! : first)).type
    // a point scale that becomes a band: the first layer's inner padding wins (implicit values: the first), the outer follows it
    // (properties.ts paddingOuter reads the merged paddingInner, so every layer gets `inner / 2` unless one asks for the config's outer)
    // an explicit `padding` makes the other layers' default paddingInner / paddingOuter none (properties.ts: `paddingValue !== undefined`)
    {
      const withPadding = list.find((s) => EXPLICIT_SCALE_PROPS.get(s)?.has('padding') && s.padding !== undefined)
      const innerOuterExplicit = list.some((s) => EXPLICIT_SCALE_PROPS.get(s)?.has('paddingInner') || EXPLICIT_SCALE_PROPS.get(s)?.has('paddingOuter'))
      if (merged.type === 'band' && withPadding && !innerOuterExplicit) {
        merged.padding = withPadding.padding
        delete merged.paddingInner
        delete merged.paddingOuter
        explicitMerged.add('padding')
      }
    }
    if (merged.type === 'band' && first.type === 'point') {
      const explicitPad = list.some((s) => EXPLICIT_SCALE_PROPS.get(s)?.has('paddingInner') || EXPLICIT_SCALE_PROPS.get(s)?.has('padding') || EXPLICIT_SCALE_PROPS.get(s)?.has('paddingOuter'))
      const firstInner = list.map((s) => (s.type === 'point' ? POINT_BAND_PADDING.get(s)?.inner : (s.paddingInner as number | undefined)))[0]
      if (!explicitPad && typeof firstInner === 'number') {
        merged.paddingInner = firstInner
        const cfgOuter = list.map((s) => POINT_BAND_PADDING.get(s)?.outer).find((o) => o !== undefined)
        merged.paddingOuter = cfgOuter ?? firstInner / 2
        delete merged.padding
      }
    }
    // properties that the merged type cannot honour (a point scale's padding on a band scale) are dropped
    for (const k of Object.keys(merged)) {
      if (k !== 'name' && k !== 'type' && k !== 'domain' && k !== 'range' && !scalePropApplies(name, merged.type, k)) delete (merged as Record<string, unknown>)[k]
    }
    if (merged.type === 'band' && (merged.paddingInner !== undefined || merged.paddingOuter !== undefined)) delete merged.padding
    // an offset scale judged band by the merge takes the band layers' outer padding, not a point layer's half step
    // (scale properties are computed from the MERGED type: properties.ts paddingOuter)
    if (merged.type === 'band' && /Offset$/.test(name) && !explicitMerged.has('paddingOuter')) {
      const own = list.find((sc) => sc.type === 'band')?.paddingOuter
      if (own !== undefined) merged.paddingOuter = own
      else delete merged.paddingOuter
    }
    // domain: union data references; identical non-reference domains merge
    // (scale/domain.ts mergeValuesWithExplicit on `domains`: an explicitly specified domain beats the implicit ones; only
    // domains of the same explicitness are unioned)
    const explicitDomains = list.filter((s) => EXPLICIT_SCALE_PROPS.get(s)?.has('domain'))
    const domainScales = explicitDomains.length ? explicitDomains : list
    const domains = domainScales.map((s) => s.domain)
    if (explicitDomains.length) explicitMerged.add('domain')
    if (domains.every((d) => deepEq(d, domains[0]))) merged.domain = domains[0]
    else {
      const entries: DomainEntry[] = []
      for (const d of domains) {
        const e = domainEntries(d)
        if (!e) throw new VLCompileError(`layers give scale "${name}" different explicit or signal-based domains, which cannot be merged`)
        for (const x of e) if (!entries.some((y) => deepEq(x, y))) entries.push(x)
      }
      const sorted = domainScales
        .map((s) => ({ scale: s, sort: isObject(s.domain) ? (s.domain as { sort?: unknown }).sort : undefined }))
        .filter((x) => x.sort !== undefined)
      const sorts = sorted.map((x) => x.sort)
      if (sorts.length && !sorts.every((x) => deepEq(x, sorts[0]))) {
        // which layer (or view) has which sort: a sort the spec writes once, in a shared encoding, can still differ when each layer
        // fills in its own default `op` (a bar sums, a text takes the minimum)
        const each = sorted.map((x) => `${SCALE_SOURCE.get(x.scale) ?? 'a layer'} ${sortText(x.sort)}`).join(', ')
        const opOnly = sorts.every((x) => isObject(x) && isObject(sorts[0]) && deepEq({ ...x, op: undefined }, { ...(sorts[0] as Record<string, unknown>), op: undefined }))
        const who = sorted.every((x) => SCALE_SOURCE.get(x.scale)?.startsWith('view ')) ? 'views' : 'layers'
        throw new VLCompileError(`${who} sort the shared scale "${name}" differently: ${each}${opOnly ? '; they differ only in "op": give the sort an explicit "op"' : ''}`)
      }
      const sort = sorts[0]
      const refs = entries.filter((e): e is { data: string; field: string } => !Array.isArray(e) && 'data' in e)
      const sameData = refs.length === entries.length && entries.length > 0 && refs.every((e) => e.data === refs[0]!.data)
      merged.domain = {
        ...(sameData
          ? { data: refs[0]!.data, fields: refs.map((e) => e.field) }
          : { fields: entries.map(unionDomainField) }),
        ...(sort !== undefined ? { sort } : {}),
      }
    }
    EXPLICIT_SCALE_PROPS.set(merged, explicitMerged)
    out.push(merged)
  }
  return out
}

/** config.autosize is a config-level default for the emitted Vega autosize. */
function autosizeOf(spec: VLSpec): unknown {
  if (spec.autosize != null) return spec.autosize
  const cfg = userConfigOf(spec)
  return cfg?.autosize
}

/**
 * The autosize of a composition (a concat, a repeat, a facet), as vega-lite writes it (compile.ts getTopLevelProperties): an object that
 * says only its type is that type as a string (a pad one, the default, is left out); an object that says more and asks for a `fit` is a
 * pad one, a single view being the only one that can be fitted (the strings, and `fit-x` / `fit-y`, are kept as written).
 */
function compositeAutosizeOf(spec: VLSpec): unknown {
  const a = autosizeOf(spec)
  if (!isObject(a)) return a
  const { type, ...rest } = a
  if (Object.keys(rest).length === 0) return type === 'pad' ? undefined : type
  return type === 'fit' ? { ...a, type: 'pad' } : a
}

// --- facet composition -------------------------------------------------------

/** A spec that lays views out: a repeat or a concat. */
const isLayerRepeat = (s: unknown): boolean => isObject(s) && isObject(s.repeat) && Array.isArray((s.repeat as Record<string, unknown>).layer)
const isComposition = (s: unknown): s is VLSpec => isObject(s) && !isLayerRepeat(s) && (s.repeat !== undefined || s.hconcat !== undefined || s.vconcat !== undefined || s.concat !== undefined)

/**
 * A facet whose spec is a repeat or a concat: each cell holds the composition, laid out by its own layout, over the cell's rows, with the
 * scales and the signals the composition makes. The composition is compiled first; the facet around it (its datasets, headers, titles and
 * layout, the cell that facets the data) is made by the facet code over a placeholder view of the same data, and the composition takes the
 * place of the placeholder in the cell.
 */
function compileFacetedComposition(spec: VLSpec, ctx: CompileCtx, nested: string): VLSpec {
  const own = (name: string): string => childModelName(nested, name)
  const CH = own('child')
  const facetDef = spec.facet as Record<string, unknown>
  const wrapped = facetDef.row === undefined && facetDef.column === undefined
  const facetFields = (['row', 'column', 'facet'] as const).flatMap((channel) => {
    const def = wrapped ? (channel === 'facet' ? facetDef : undefined) : (facetDef[channel] as Record<string, unknown> | undefined)
    const fd = def ? parseChannel(channel, def) : null
    return fd ? [{ channel, field: aggFieldName(fd) }] : []
  })
  const innerSpec: VLSpec = { ...(spec.spec as VLSpec) }
  if (innerSpec.data === undefined && isObject(spec.data)) innerSpec.data = spec.data
  if (spec.config !== undefined) innerSpec.config = spec.config
  const frag = inChildView(ctx, 'child', facetFields, true, () => compileView(innerSpec, ctx))
  // the scales the views of the composition share are the facet's: they keep their names and read the facet's rows
  const viewPrefixes: string[] = []
  const findViews = (marks: unknown): void => {
    for (const m of Array.isArray(marks) ? (marks as Record<string, unknown>[]) : []) {
      if (typeof m.name === 'string' && m.name.endsWith('group')) viewPrefixes.push(m.name.slice(0, -5))
      findViews(m.marks)
    }
  }
  findViews(frag.marks)
  const sharedScales = ((frag.scales as ScaleSpec[] | undefined) ?? []).filter((sc) => !viewPrefixes.some((p) => String(sc.name).startsWith(p)))
  const sharedNames = new Set(sharedScales.map((sc) => String(sc.name)))
  nameViewParts(frag, `${CH}_`, [], '', sharedNames)
  frag.marks = (frag.marks as Record<string, unknown>[]).map((m) => prefixMarkNames(m, `${CH}_`, [`${CH}__`]))
  // (the composition has the size signals of its child: the views that read the size of their container read `child_width`, which is
  // declared with the size of a default view)
  const sized = new Set<string>()
  {
    const declared: Record<string, unknown>[] = []
    for (const dim of ['width', 'height'] as const) {
      const before = stringifyWithoutRows(frag)
      renameFragment(frag, { signals: new Map([[dim, `${CH}_${dim}`]]), scales: new Map() })
      if (stringifyWithoutRows(frag) !== before) {
        declared.push({ name: `${CH}_${dim}`, value: 300 })
        sized.add(dim)
      }
    }
    frag.signals = [...declared, ...((frag.signals as Record<string, unknown>[] | undefined) ?? [])]
  }
  const fragData = (frag.data as Record<string, unknown>[]) ?? []
  const source = fragData.find((d) => d.source === undefined)
  if (source === undefined || typeof source.name !== 'string') throw new VLCompileError('a facet over a composition needs a data source')
  const scaffold = compileFaceted({ ...spec, data: { name: source.name }, spec: { mark: 'point' } as VLSpec }, ctx, nested)
  const data = (scaffold.data as Record<string, unknown>[]).map((d) => (d.name === source.name ? source : d))
  const cell = (scaffold.marks as Record<string, unknown>[]).find((m) => m.name === own('cell'))!
  const rootSource = (cell.from as { facet: { data: string } }).facet.data
  const facetName = (cell.from as { facet: { name: string } }).facet.name
  // the composition's datasets are made in the cell, from the rows of the cell
  const cellData = fragData.filter((d) => d !== source).map((d) => (d.source === rootSource || d.source === source.name ? { ...d, source: facetName } : d))
  for (const k of ['encode', 'style', 'axes', 'scales', 'signals']) delete cell[k]
  const cellScales = ((frag.scales as ScaleSpec[] | undefined) ?? []).filter((sc) => !sharedNames.has(String(sc.name)))
  Object.assign(cell, {
    ...(cellData.length ? { data: cellData } : {}),
    ...(cellScales.length ? { scales: cellScales } : {}),
    ...(frag.layout !== undefined ? { layout: frag.layout } : {}),
    marks: frag.marks,
  })
  // a shared scale reads the rows of the facet: the datasets it reads are made again from the facet's data
  const rootData: Record<string, unknown>[] = []
  if (sharedScales.length) {
    const byName = new Map(cellData.map((d) => [String(d.name), d]))
    const copies = new Map<string, string>()
    // (the next free `data_N`: a fold, not a spread, of the datasets the spec and its cells define)
    let next = [...data, ...cellData].reduce((m, d) => {
      const n = /^data_(\d+)$/.exec(String(d.name))?.[1]
      return n === undefined ? m : Math.max(m, Number(n))
    }, -1) + 1
    const copyOf = (name: string): string => {
      const have = copies.get(name)
      if (have !== undefined) return have
      const d = byName.get(name)
      if (d === undefined) return name
      const copy = `data_${next++}`
      copies.set(name, copy)
      rootData.push({ ...d, name: copy, source: d.source === facetName ? rootSource : copyOf(String(d.source)) })
      return copy
    }
    for (const sc of sharedScales) {
      const redirect = (dom: unknown): unknown => (Array.isArray(dom) ? dom.map(redirect) : isObject(dom) ? Object.fromEntries(Object.entries(dom).map(([k, v]) => [k, k === 'data' && typeof v === 'string' ? copyOf(v) : redirect(v)])) : dom)
      sc.domain = redirect(sc.domain) as ScaleSpec['domain']
    }
    for (const d of rootData) data.push(d)
  }
  // (the headers follow the size of the cell when the composition has one)
  for (const m of scaffold.marks as Record<string, unknown>[]) {
    if (typeof m.role !== 'string' || !/-(header|footer)$/.test(m.role)) continue
    const dim = m.role.startsWith('row') ? 'height' : 'width'
    if (sized.has(dim)) m.encode = { update: { [dim]: { signal: `${CH}_${dim}` } } }
    else delete m.encode
  }
  const out: Record<string, unknown> = { ...scaffold, data, signals: frag.signals ?? [], ...(sharedScales.length ? { scales: sharedScales } : {}), ...(Array.isArray(frag.legends) && frag.legends.length ? { legends: frag.legends } : {}) }
  const layout = out.layout as Record<string, unknown>
  // (facet.ts getHeaderLayoutMixins: a facet whose child has no size signal lays its headers out by their band)
  for (const channel of ['row', 'column'] as const) {
    if (((wrapped ? false : facetDef[channel] !== undefined) || (wrapped && channel === 'column')) && !sized.has(channel === 'row' ? 'height' : 'width')) {
      layout.headerBand = { ...(layout.headerBand as Record<string, number> | undefined), [channel]: 0.5 }
    }
  }
  return out as VLSpec
}

/**
 * Rename the names the compiler generated with a prefix (`child_layer_0_...`) in a compiled view: a whole string that is a name
 * (a mark's, a dataset's, a signal's, a field the compiler made), and, in an expression, each name and string literal it spells (read
 * token by token, so a title or any other text that merely contains the prefix is left as it is). A string the user wrote anywhere in
 * the input spec -- or that one of its expressions spells -- is the user's, not a generated name, and keeps its spelling.
 */
function renameGeneratedPrefix(out: unknown, prefix: RegExp, to: (index: string) => string | undefined, input: unknown): unknown {
  const users = new Set<string>()
  const collect = (v: unknown): void => {
    if (typeof v === 'string') { users.add(v); for (const t of tokenize(v)) if (t.value !== undefined) users.add(t.value) }
    else if (Array.isArray(v)) v.forEach(collect)
    else if (isObject(v)) for (const [k, x] of Object.entries(v)) { users.add(k); if (!isRows(x)) collect(x) }
  }
  collect(input)
  const renamed = (name: string): string | undefined => {
    if (users.has(name)) return undefined
    const m = prefix.exec(name)
    const head = m ? to(m[1]!) : undefined
    return m && head !== undefined ? head + name.slice(m[0].length) : undefined
  }
  const walk = (v: unknown, key: string): unknown => {
    if (typeof v === 'string') {
      if (!EXPRESSION_KEYS.has(key)) return renamed(v) ?? v
      return tokenize(v).map((t) => {
        if (t.kind !== 'name' && t.kind !== 'string') return t.raw
        const r = renamed(t.value!)
        return r === undefined ? t.raw : t.kind === 'string' ? JSON.stringify(r) : r
      }).join('')
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, key))
    if (isObject(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'values' ? x : walk(x, k)]))
    return v
  }
  return walk(out, '')
}

/** Compile a faceted chart (encoding.facet / top-level facet + spec). */
function compileFaceted(spec: VLSpec, ctx: CompileCtx, nested = ''): VLSpec {
  const out = compileFacetedView(spec, ctx, nested)
  assertCellsReadTheirFacet(out)
  return out
}

/**
 * The invariant of a facet: a mark inside a cell reads the rows of its own cell. It reads the cell's facet, or a dataset the cell
 * derives from it, and never one of the root datasets that hold the faceted data (the source, or anything derived from it), which
 * would draw every cell's rows in every cell. A breach is a compiler defect: it is refused rather than drawn.
 */
function assertCellsReadTheirFacet(out: VLSpec): void {
  const data = (out.data as Record<string, unknown>[] | undefined) ?? []
  const byName = new Map(data.map((d) => [d.name as string, d]))
  const rootOf = (name: string): string => {
    let cur = name
    for (let guard = 0; guard <= data.length; guard++) {
      const src = byName.get(cur)?.source
      if (typeof src !== 'string' || !byName.has(src)) return cur
      cur = src
    }
    return cur
  }
  const visitCells = (marks: unknown): void => {
    if (!Array.isArray(marks)) return
    for (const m of marks as Record<string, unknown>[]) {
      const facet = isObject(m.from) && isObject(m.from.facet) ? (m.from.facet as Record<string, unknown>) : undefined
      if (facet && typeof facet.data === 'string' && byName.has(facet.data)) {
        const faceted = rootOf(facet.data)
        // (a group's own `data` hides a root dataset of the same name from the marks inside it, as Vega scopes names)
        const declared = (group: Record<string, unknown>): string[] => (Array.isArray(group.data) ? (group.data as Record<string, unknown>[]).map((d) => String(d.name)) : [])
        const check = (inner: unknown, local: ReadonlySet<string>): void => {
          if (!Array.isArray(inner)) return
          for (const c of inner as Record<string, unknown>[]) {
            const read = isObject(c.from) && typeof c.from.data === 'string' ? c.from.data : undefined
            if (read !== undefined && !local.has(read) && byName.has(read) && rootOf(read) === faceted) {
              throw new VLCompileError(`a mark in the cells of a facet reads the dataset "${read}" of the whole faceted data instead of its cell's rows (an @aster-charts/vl defect: please report the spec)`)
            }
            check(c.marks, new Set([...local, ...declared(c)]))
          }
        }
        check(m.marks, new Set([String(facet.name), ...declared(m)]))
      }
      visitCells(m.marks)
    }
  }
  visitCells(out.marks)
}

/** Is the spec of this facet operator another facet? */
const innerIsFacetSpec = (spec: VLSpec): boolean => isObject(spec.spec) && peek(() => (spec.spec as VLSpec).facet !== undefined)

function compileFacetedView(spec: VLSpec, ctx: CompileCtx, nested = ''): VLSpec {
  if (isObject(spec.facet) && isObject(spec.spec)) ignoreOperatorSize(spec)
  if (isObject(spec.facet) && isLayerRepeat(spec.spec)) {
    // (a repeat of layers is a layered view to a facet around it)
    const rep = spec.spec as VLSpec
    const layers = ((rep.repeat as Record<string, unknown>).layer as unknown[]).map((v) => {
      const l = substituteRepeat((rep.spec ?? {}) as VLSpec, { layer: v }) as VLSpec
      delete l.width
      delete l.height
      return l
    })
    const { repeat: _r, spec: _s, ...rest } = rep
    const inner = normalizeUnits({ ...rest, layer: layers }, ctx.userConfig, unitStackProps) as VLSpec
    const child = (rep.spec ?? {}) as VLSpec
    if (child.width !== undefined) inner.width = child.width
    if (child.height !== undefined) inner.height = child.height
    const res = compileFaceted({ ...spec, spec: inner }, ctx, nested)
    // (vega-lite names each repeated layer after its value: `child__layer_w_marks`)
    const values = (rep.repeat as Record<string, unknown>).layer as unknown[]
    const pre = childModelName(nested, 'child')
    return renameGeneratedPrefix(res, new RegExp(`^${pre}_layer_(\\d+)_`), (i) => (values[Number(i)] === undefined ? undefined : `${pre}__layer_${varName(String(values[Number(i)]))}_`), spec) as VLSpec
  }
  if (isObject(spec.facet) && isComposition(spec.spec)) return compileFacetedComposition(spec, ctx, nested)
  // (the names of a facet and of everything it makes are its model's: those of a facet inside a facet start with `child`, and its own child
  // is `child_child`; a composite around the facet puts its own name in front afterwards)
  const own = (name: string): string => childModelName(nested, name)
  // (a facet's spec with a name of its own is named by it, with no parent's name in front: `other_marks`, `other_width`)
  const innerName = isObject(spec.spec) ? peek(() => (spec.spec as VLSpec).name) : undefined
  const CH = typeof innerName === 'string' && innerName !== '' ? varName(innerName) : own('child')
  if (CH !== own('child')) ctx.namedPrefixes.push(`${CH}_`)
  const FACET = own('facet')
  const CELL = own('cell')
  const facetDef = isObject(spec.facet) ? (spec.facet as Record<string, unknown>) : undefined
  const enc = specEncodingOf(spec)
  const encFacet = isObject(enc.facet) ? (enc.facet as Record<string, unknown>) : undefined
  // a facet mapping {row, column} or a single wrapped field {field, type, columns?}
  const wrapDef = facetDef && facetDef.row === undefined && facetDef.column === undefined
    ? facetDef
    : encFacet && encFacet.row === undefined && encFacet.column === undefined && enc.row === undefined && enc.column === undefined
      ? encFacet
      : undefined
  const rowDef = wrapDef ? undefined : (facetDef?.row ?? encFacet?.row ?? enc.row) as Record<string, unknown> | undefined
  const colDef = wrapDef ? undefined : (facetDef?.column ?? encFacet?.column ?? enc.column) as Record<string, unknown> | undefined
  const wrapColumns = wrapDef ? ((spec.columns ?? wrapDef.columns) as number | undefined) : undefined
  // (a facet field def's `bounds` is one vega-lite reads nowhere: the layout's bounds are the facet's own, `full` by default)
  for (const d of [wrapDef, rowDef, colDef]) if (isObject(d)) ignore(d, 'bounds', 'vega-lite reads the bounds of the facet, not of its field definitions')
  // header label formatting reads the channel def (type + format)
  const normalizeHeaderDef = (def: Record<string, unknown> | undefined): FieldDef | undefined =>
    def ? parseChannel('column', def) ?? undefined : undefined
  // the inner view: top-level facet form uses spec.spec (unit or layer), which
  // inherits the facet's data/transform/config; the encoding form strips the
  // facet channels from the unit's own encoding
  let innerSpec: VLSpec
  // (a facet's spec with data of its own: vega-lite facets the facet's data into the cells, and the spec draws its own data, all of it,
  // in every cell; compile/data/parse.ts: the spec's data is a source of its own, not below the facet)
  const innerOwnData = isObject(spec.spec) && peek(() => (spec.spec as VLSpec).data !== undefined) && !innerIsFacetSpec(spec)
  if (isObject(spec.spec)) {
    innerSpec = derive(spec.spec as VLSpec)
    if (!innerOwnData && peek(() => innerSpec.data === undefined)) {
      if (isObject(spec.data)) innerSpec.data = spec.data
      if (Array.isArray(spec.transform) && spec.transform.length) {
        innerSpec.transform = [...(spec.transform as unknown[]), ...(Array.isArray(innerSpec.transform) ? innerSpec.transform : [])]
      }
    }
    if (spec.config !== undefined) innerSpec.config = spec.config
  } else {
    innerSpec = deriveWithout(spec, ['encoding', 'columns'])
    innerSpec.encoding = deriveWithout(specEncodingOf(spec), ['facet', 'row', 'column'])
  }
  if (innerOwnData && !isObject(spec.data)) {
    throw new VLCompileError('spec.data: a facet whose data is only in its `spec` is not supported: vega-lite 6.4.3 facets the facet\'s own data, and its output reads a dataset it never defines; give the facet `data`')
  }
  // a unit in a cell carries its facet cell in its selections' unit name (`"child" + '__facet_column_' + (facet["c"])`)
  const nameFacetField = (channel: string, def: Record<string, unknown> | undefined): { channel: string; field: string }[] => {
    const fd = def ? parseChannel(channel, def) : null
    return fd ? [{ channel, field: aggFieldName(fd) }] : []
  }
  const cellFacetFields = [...nameFacetField('row', rowDef), ...nameFacetField('column', colDef), ...nameFacetField('facet', wrapDef)]
  const savedFacetTransforms = ctx.facetTransformCount
  ctx.facetTransformCount = isObject(spec.spec) && (spec.spec as VLSpec).data === undefined && Array.isArray(spec.transform) ? spec.transform.length : 0
  // a facet inside the facet (facet.ts FacetModel with a FacetModel child): it is made whole, in the names of the child model, and nests in the cell
  const innerIsFacet = isObject(spec.spec) && (spec.spec as VLSpec).facet !== undefined
  if (innerIsFacet) {
    const innerFacet = (spec.spec as VLSpec).facet
    if (wrapDef !== undefined || !isObject(innerFacet) || (innerFacet.row === undefined && innerFacet.column === undefined)) {
      throw new VLCompileError('a wrapped facet (a single `facet` field) around or inside another facet is not supported yet; give a row and / or a column')
    }
  }
  const savedNestedFacet = ctx.inNestedFacet
  ctx.inNestedFacet = nested !== '' && !innerIsFacet
  const inner = inChildView(ctx, 'child', cellFacetFields, true, () => (innerIsFacet ? compileFaceted(innerSpec, ctx, CH) : Array.isArray(innerSpec.layer) ? compileLayered(innerSpec, ctx) : compileUnitView(innerSpec, ctx)))
  ctx.inNestedFacet = savedNestedFacet
  ctx.facetTransformCount = savedFacetTransforms
  // (a layer in the cells that keeps independent x / y scales under a facet that shares them: vega-lite 6.4.3's output reads a scale it
  // never defines - `child_layer_0_y` - and Vega refuses it, DECISIONS Q9)
  if (!innerIsFacet && Array.isArray(innerSpec.layer)) {
    for (const sc of (inner.scales as ScaleSpec[] | undefined) ?? []) {
      const m = /^(?:layer_\d+_)+(x|y)$/.exec(sc.name)
      if (m && resolveModeOf(spec, 'scale', m[1]!) !== 'independent') {
        throw new VLCompileError(`spec.resolve.scale.${m[1]}: a layer in a facet that keeps its own ${m[1]} scales is not supported unless the facet resolves ${m[1]} independent too: vega-lite 6.4.3's output reads a scale it never defines`)
      }
    }
  }
  const innerSel = SEL_PARTS.get(inner)
  if (innerIsFacet && (innerSel !== undefined || (Array.isArray(inner.projections) && inner.projections.length > 0))) {
    throw new VLCompileError('a selection or a map inside a facet inside a facet is not supported yet')
  }
  // The pieces of the inner facet that become the contents of this facet's cell: its domain datasets (made from the cell's rows), its titles,
  // headers and footers, and its own cell, which facets what the cell holds
  const DOMAIN = /(?:^|_)(?:row|column|facet)_domain(?:_row|_column)?$/
  const nestedDomains: Record<string, unknown>[] = innerIsFacet ? (inner.data as Record<string, unknown>[]).filter((d) => DOMAIN.test(d.name as string)) : []
  if (innerIsFacet) inner.data = (inner.data as Record<string, unknown>[]).filter((d) => !nestedDomains.includes(d))
  const nestedCell = innerIsFacet ? (inner.marks as Record<string, unknown>[]).find((m) => m.name === childModelName(CH, 'cell')) : undefined
  const nestedBase = innerIsFacet ? ((nestedCell?.from as { facet?: { data?: string } } | undefined)?.facet?.data) : undefined
  if (innerIsFacet && (nestedCell === undefined || nestedBase === undefined)) throw new VLCompileError('a facet inside a facet: the inner facet has no cell')
  if (nestedCell !== undefined) (nestedCell.from as { facet: { data: string } }).facet.data = FACET
  // the child view's binned fields name their signals after the child model (bin.ts getBinSignalName: `child_bin_..._bins`)
  {
    const sigMap = new Map<string, string>()
    const ts = ((inner.data as Record<string, unknown>[]) ?? []).flatMap((d) => ((d.transform as Record<string, unknown>[] | undefined) ?? []).filter((t) => (t.type === 'bin' || t.type === 'extent' || t.type === 'geojson') && typeof t.signal === 'string' && !PARAM_EXTENTS.has(t)))
    for (const t of ts) sigMap.set(t.signal as string, `${CH}_${t.signal as string}`)
    if (sigMap.size) {
      const r = { signals: sigMap, scales: new Map<string, string>() }
      for (const t of ts) {
        const own = t.signal as string
        renameFragment(t, r)
        t.signal = sigMap.get(own)
      }
      renameFragment(inner.scales, r)
      renameFragment(inner.axes ?? [], r)
      renameFragment(inner.marks, r)
      renameFragment(inner.legends ?? [], r)
      renameFragment(inner.projections ?? [], r)
    }
  }
  // the facet's cells declare the units' signals (and the `facet` signal that tracks the cell the pointer is in)
  const cellName = childModelName(ctx.modelName, 'cell')
  // The inner unit may carry a DECLARED source name (vega-lite preserves it);
  // facet references must target whatever the inner marks actually read.
  const innerDataName = (((inner.marks as Record<string, unknown>[])?.[0]?.from as { data?: string } | undefined)?.data) ?? ctx.dn(0)

  // the facet fields: an aggregated facet def keys everything on the
  // aggregated name (probed: column {aggregate: 'average', field: 't'}
  // names the facet 'average_t', which the child pipeline never computes (see the
  // facet domain datasets below), and titles the column 'Average of t')
  const rowFd = rowDef ? parseChannel('row', rowDef) : null
  const colFd = colDef ? parseChannel('column', colDef) : null
  const rowField = rowFd ? aggFieldName(rowFd) : undefined
  const facetOrder = (d: Record<string, unknown> | undefined): 'ascending' | 'descending' =>
    d?.sort === 'descending' || (isObject(d?.sort) && (d!.sort as Record<string, unknown>).order === 'descending')
      ? 'descending'
      : 'ascending'
  const rowOrder = facetOrder(rowDef)
  const colOrder = facetOrder(colDef)
  const colField = colFd ? aggFieldName(colFd) : undefined
  // the wrapped facet field (facet: {field, type}) keys the cell grouping like a row/column one
  const wrapFd = wrapDef ? parseChannel('facet', wrapDef) : null
  const wrapField = wrapFd ? aggFieldName(wrapFd) : undefined
  // vega-lite appends the facet fields to the inner pipeline's grouping
  // transforms (stack groupby, aggregate/joinaggregate groupby, window
  // partitionby, pivot groupby — see FacetModel.addDimensions) so that
  // stacking etc. restart within each facet cell rather than spanning them.
  // Only the transforms DERIVED FROM THE ENCODING get the keys: the user's own
  // `transform` array runs before the facet and is left alone.
  // (a binned facet field groups by both ends of its bin: FacetModel.addDimensions / header/assemble)
  const colsOf = (fd: FieldDef | null | undefined, field: string | undefined): string[] =>
    fd && field ? (fd.bin ? [field, binNames(fd.binParams!, fd.field).end] : [field]) : []
  const facetKeys = [...colsOf(rowFd, rowField), ...colsOf(colFd, colField), ...colsOf(wrapFd, wrapField)]
  const innerData = (inner.data as Record<string, unknown>[]) ?? []
  const srcDataset = innerData[0]
  const srcName = srcDataset?.name as string
  // the facet fields themselves are computed in the child dataflow (flatten of a nested
  // path, cast + timeunit) even though they are not part of the inner encoding
  const facetFds = [rowFd, colFd, wrapFd].filter((f): f is FieldDef => f != null)
  const pre: Record<string, unknown>[] = []
  const preSeen = new Set<string>()
  for (const fd of facetFds) {
    if (fd.flatExpr !== undefined && !preSeen.has(`flat:${fd.field}`)) {
      preSeen.add(`flat:${fd.field}`)
      pre.push({ type: 'formula', expr: fd.flatExpr, as: fd.field })
    }
  }
  // a binned facet field: the extent + bin transforms ahead of everything (data/parse.ts, before timeUnit)
  for (const fd of facetFds.filter((f) => f.bin && !isPrebinned(f))) {
    const names = binNames(fd.binParams!, fd.field)
    if (preSeen.has(names.start)) continue
    preSeen.add(names.start)
    const alreadyComputed = innerData.some((d) => ((d.transform as Record<string, unknown>[] | undefined) ?? []).some((t) => t.type === 'bin' && Array.isArray(t.as) && (t.as as string[])[0] === names.start))
    if (!alreadyComputed) pushAll(pre, binTransforms(fd.binParams!, fd.field, names, binSpanExpr(ctx, fd.binParams!)))
  }
  for (const fd of facetFds.filter((f) => f.tu && !f.tu.binned)) {
    const as = timeUnitField(fd)
    if (preSeen.has(as)) continue
    preSeen.add(as)
    const alreadyComputed = innerData.some((d) => ((d.transform as Record<string, unknown>[] | undefined) ?? []).some((t) => t.type === 'timeunit' && Array.isArray(t.as) && (t.as as string[])[0] === as))
    if (alreadyComputed) continue
    pre.push({ type: 'formula', expr: `toDate(${dref(fd.field)})`, as: fd.field })
    pre.push(timeUnitTransform(fd.tu!, fd.field, as))
  }
  // (a field binned to its unit already is read as the dates it holds: data/formatparse.ts parses a temporal facet field, binned or not)
  for (const fd of facetFds.filter((f) => f.tu?.binned)) {
    if (preSeen.has(`date:${fd.field}`)) continue
    preSeen.add(`date:${fd.field}`)
    pre.push({ type: 'formula', expr: `toDate(${dref(fd.field)})`, as: fd.field })
  }
  if (pre.length && innerIsFacet) throw new VLCompileError('a binned, time-unit or nested field as the facet of a facet that holds another facet is not supported yet')
  // (a spec with data of its own: the cells facet the facet's data, with the facet's transforms and the facet fields computed; the spec's
  // datasets stay where they are, at the root, read whole by every cell, and nothing below the facet gets the facet fields)
  let outerBaseName: string | undefined
  if (innerOwnData) {
    const src = dataSource(spec.data as Record<string, unknown>, ctx.datasets)
    const named = typeof src.name === 'string' ? src.name : undefined
    const tf = Array.isArray(spec.transform) ? translateTransforms(spec.transform as Record<string, unknown>[], ctx, { parsed: new Map() }) : []
    const transform = [...tf, ...pre]
    if (named !== undefined && innerData.some((d) => d.name === named)) {
      // (the spec reads the same named dataset: the facet derives its rows from it)
      outerBaseName = transform.length ? ctx.fresh(`${named}_facet`) : named
      if (transform.length) innerData.push({ name: outerBaseName, source: named, transform })
    } else {
      outerBaseName = named ?? ctx.takeSource()
      innerData.push({ ...src, name: outerBaseName, ...(transform.length ? { transform } : {}) })
    }
  }
  if (pre.length && !innerOwnData) {
    const derived = innerData.filter((d) => d.source === srcName)
    if (derived.length === 0) {
      // the marks read the source directly: derive a dataset that computes the facet fields
      const created = { name: ctx.dn(innerData.length), source: srcName, transform: pre }
      innerData.push(created)
      renameDataRefs(inner.marks, new Map([[srcName, created.name]]))
      renameDataRefs(inner.scales, new Map([[srcName, created.name]]))
    } else {
      for (const d of derived) d.transform = [...pre, ...((d.transform as Record<string, unknown>[] | undefined) ?? [])]
    }
  }
  if (facetKeys.length && !innerOwnData) {
    for (const d of innerData) {
      for (const t of (d.transform as Record<string, unknown>[]) ?? []) {
        if (FACET_LEVEL_TRANSFORMS.has(t)) continue
        // (data/subtree.ts: vega-lite adds the facet fields to the groupby of every window and joinaggregate below the facet, and a
        // `transform` that gives none crashes it - `this.transform.groupby.concat` of undefined - so there is no output to match)
        if (USER_TRANSFORMS.has(t) && (t.type === 'window' || t.type === 'joinaggregate') && t.groupby === undefined) {
          throw new VLCompileError(`a ${t.type} transform without \`groupby\` inside a facet's \`spec\` is not supported: vega-lite 6.4.3 crashes on it (it adds the facet fields to an absent groupby); give a groupby, or put the transform on the facet`)
        }
        if (t.type === 'stack' || t.type === 'aggregate' || t.type === 'joinaggregate' || t.type === 'window' || t.type === 'pivot' || t.type === 'impute') {
          if (Array.isArray(t.groupby)) { WITHOUT_FACET_KEYS.set(t, t.groupby); t.groupby = [...t.groupby, ...facetKeys] }
        }
      }
    }
  }
  // The data the cells facet: a unit's marks dataset, or - for layers, whose marks read several
  // datasets - the first derived dataset; the other datasets are re-derived INSIDE each cell.
  const layeredInner = Array.isArray(innerSpec.layer)
  const unitMarksData = innerIsFacet ? nestedBase! : ((inner.marks as Record<string, unknown>[])?.[0]?.from as { data?: string } | undefined)?.data ?? innerDataName
  // A facet sorted by an aggregate of a field (`sort: {op: "median", field: "yield"}`) aggregates the facet's own data, the rows BEFORE
  // the view's pipeline (data/facet.ts: the cells' pipeline runs inside each cell, FacetNode.data is the parse). When the pipeline
  // aggregates, those rows are not the ones it outputs, so the cells facet the data it derives from and re-derive it inside.
  const sortsByAggregate = [rowDef, colDef, wrapDef].some((d) => isObject(d?.sort) && !Array.isArray(d!.sort))
  const unitPipelineDs = innerData.find((d) => d.name === unitMarksData)
  // vega-lite 6.5 (data/subtree.ts canMoveFacetBelow, data/facet.ts canMoveBelowAggregate): a facet sorted by a field, or by a list over a
  // binned field, stays above the view's aggregate -- the sort aggregates the rows the aggregate would drop its field from (#9920). The
  // pipeline merged into one dataset is split there: the rows before the aggregate are the facet's, the aggregate and what follows it run
  // in each cell over the cell's rows (and, over every row, for the scales, as before).
  const staysAboveAggregate = sortsByAggregate || [rowDef, colDef, wrapDef].some((d) => Array.isArray(d?.sort) && (isObject(d!.bin) || d!.bin === true))
  if (staysAboveAggregate && !innerOwnData && !innerIsFacet && !layeredInner && unitPipelineDs !== undefined && typeof unitPipelineDs.source === 'string'
    && innerData.find((d) => d.name === unitPipelineDs.source)?.source === undefined) {
    const ts = (unitPipelineDs.transform as Record<string, unknown>[] | undefined) ?? []
    const k = ts.findIndex((t) => t.type === 'aggregate')
    if (k > 0) {
      const rawName = ctx.fresh(`${unitMarksData}_rows`)
      innerData.splice(innerData.indexOf(unitPipelineDs), 0, { name: rawName, source: unitPipelineDs.source, transform: ts.slice(0, k) })
      unitPipelineDs.source = rawName
      unitPipelineDs.transform = ts.slice(k)
    }
  }
  // The facet reads the rows before the aggregate (split above, or a raw table the view has of its own: a scale domain sorted by an
  // aggregate reads it, the pipeline is then two datasets, the raw one and the aggregated one).
  const rawFacet = !innerOwnData && !innerIsFacet && !layeredInner && typeof unitPipelineDs?.source === 'string' && (nested !== '' || PRE_FILTER_UNITS.has(inner) || (
    staysAboveAggregate
    && innerData.some((d) => d.name === unitPipelineDs.source)
    // (a pipeline merged into the one dataset that reads the data source, with a calculate or a facet field to make, has no raw table: the
    // facet reads that dataset, whose rows carry what the sort and the cells group by - trellis_area_seattle)
    && !(innerData.find((d) => d.name === unitPipelineDs.source)?.source === undefined && (pre.length > 0 || (unitPipelineDs.transform as Record<string, unknown>[] | undefined)?.some((t) => USER_TRANSFORMS.has(t)) === true))
    && ((unitPipelineDs.transform as Record<string, unknown>[] | undefined) ?? []).some((t) => t.type === 'aggregate')))
  // (the facet's data is that raw dataset - the casts, the calculates, the facet fields' time units; the aggregate that follows runs in
  // each cell over the cell's rows)
  const rawBase = rawFacet ? (unitPipelineDs!.source as string) : undefined
  const rawTail = rawFacet ? (unitPipelineDs!.transform as Record<string, unknown>[]) : undefined
  // (a layered child says which dataset its layers derive from: the casts they share, or the source when none needs a cast; the
  // datasets after it, the layers' own pipelines, are made again in each cell from the cell's rows)
  const layerGroups = layeredInner ? LAYER_DATA_GROUPS.get(inner) : undefined
  if (layeredInner && (layerGroups === undefined || layerGroups.length !== 1)) throw new VLCompileError('a facet of layers that read different data sources is not supported')
  const baseName = outerBaseName !== undefined
    ? outerBaseName
    : layeredInner
    ? layerGroups![0]!.castsName
    : rawBase !== undefined ? rawBase : unitMarksData
  // The transforms above the layers' fork run once, before the cells: the facet's own (data/parse.ts: the facet model's pipeline is
  // the parent of its cells) and the layer spec's (data/subtree.ts moveFacetDown: the facet node moves down to the fork, past them,
  // adding the facet fields to their groupbys, done above). Each layer's pipeline starts with them, which would run them again in
  // every cell (a joinaggregate over one cell's rows; a cell whose rows the layer spec's filter removes would still be drawn), so they
  // move into the facet's base dataset.
  if (layeredInner && !innerOwnData) {
    const baseDs0 = innerData.find((d) => d.name === baseName)
    const derived = innerData.filter((d) => d.source === baseName)
    const above = (d: Record<string, unknown>): number => {
      const ts = (d.transform as Record<string, unknown>[] | undefined) ?? []
      let n = 0
      while (n < ts.length && ABOVE_LAYERS_TRANSFORMS.has(ts[n]!)) n++
      return n
    }
    const n = derived.length ? above(derived[0]!) : 0
    if (n > 0) {
      const key = JSON.stringify((derived[0]!.transform as unknown[]).slice(0, n))
      if (baseDs0 === undefined || derived.some((d) => above(d) !== n || JSON.stringify((d.transform as unknown[]).slice(0, n)) !== key)) {
        throw new VLCompileError('a facet of layers whose layers do not all start from the transforms of the layer spec is not supported')
      }
      const hoisted = (derived[0]!.transform as Record<string, unknown>[]).slice(0, n)
      for (const d of derived) d.transform = (d.transform as unknown[]).slice(n)
      baseDs0.transform = [...((baseDs0.transform as Record<string, unknown>[] | undefined) ?? []), ...hoisted]
    }
  }
  // The bins of the layers' encodings are made once over every row, above the facet (data/subtree.ts moveFacetDown stops at a node that
  // needs the whole data: a bin's extent), so every cell is binned alike. The layers' pipelines start with them: they move up with the
  // transforms of the layer spec, each once.
  if (layeredInner && !innerOwnData) {
    const baseDs0 = innerData.find((d) => d.name === baseName)
    if (baseDs0 !== undefined) {
      const hoisted = new Set<string>()
      for (const d of innerData.filter((x) => x.source === baseName)) {
        const ts = (d.transform as Record<string, unknown>[] | undefined) ?? []
        let n = 0
        while (n < ts.length && (ts[n]!.type === 'extent' || ts[n]!.type === 'bin') && !USER_TRANSFORMS.has(ts[n]!)) n++
        if (n === 0) continue
        for (const t of ts.slice(0, n)) {
          const key = JSON.stringify(t)
          if (!hoisted.has(key)) { hoisted.add(key); baseDs0.transform = [...((baseDs0.transform as Record<string, unknown>[] | undefined) ?? []), t] }
        }
        d.transform = ts.slice(n)
      }
    }
  }
  const cellData: Record<string, unknown>[] = []
  const cellMap = new Map<string, string>([[baseName, FACET]])
  if (rawFacet && rawTail !== undefined) {
    const cellName = `${unitMarksData}_cell`
    cellMap.set(unitMarksData, cellName)
    cellData.push({ name: cellName, source: FACET, transform: rawTail })
  }
  if (innerIsFacet) {
    // the inner facet's domain datasets are made inside this cell, from its rows
    for (const d of nestedDomains) cellData.push({ ...d, source: FACET })
  }
  if (layeredInner) {
    const sources = new Set(innerData.filter((d) => typeof d.values !== 'undefined' || typeof d.url !== 'undefined' || d.source === undefined).map((d) => d.name))
    if (sources.size > 1) throw new VLCompileError('a facet of layers that read different data sources is not supported')
    for (const d of innerData) {
      if (d.name === baseName || d.name === srcName) continue
      const srcRef = d.source as string | undefined
      if (srcRef !== undefined && cellMap.has(srcRef)) {
        const cellName = `${d.name as string}_cell`
        cellMap.set(d.name as string, cellName)
        // (a cell holds the rows of one facet value: the transforms the layers derive there group by what they group by, without the facet's
        // fields that the datasets outside the cells (the scales' domains) add)
        const inCell = (d.transform as Record<string, unknown>[] | undefined)?.map((t) => (WITHOUT_FACET_KEYS.has(t) ? { ...t, groupby: WITHOUT_FACET_KEYS.get(t) } : t))
        cellData.push({ name: cellName, source: cellMap.get(srcRef), ...(inCell !== undefined ? { transform: inCell } : {}) })
      }
    }
  }

  // facet sorts (compile/facet.ts assembleFacet / facetSortFields, data/facet.ts, joinaggregatefacet.ts, calculate.ts): a sort by an
  // aggregate of another field (`{op, field}`) or by a list of values orders the cells and their headers by a field the facet derives
  interface FacetSortInfo { cellField: string; domainFields: string[]; domainOps: string[]; domainAs: string[]; facetAgg?: { field: string; op: string; as: string }; headerField: string; lookup?: true }
  // (vega-lite 6.5, data/facet.ts isCrossedFacetWithCustomSort: a row x column facet with a channel sorted by a field or a list sorts its
  // cells by a lookup of each cell's value in that channel's header domain, where the sort value is: the cells of the cross that hold no
  // rows sort as the headers do; the facet no longer pre-computes the sort field over the rows)
  const isCustomSort = (def: Record<string, unknown> | undefined): boolean => !!def && def.sort !== undefined && def.sort !== null && typeof def.sort !== 'string'
  const crossedCustomSort = !!rowFd && !!colFd && (isCustomSort(rowDef) || isCustomSort(colDef))
  const facetSortOf = (def: Record<string, unknown> | undefined, field: string | undefined, channel: 'row' | 'column' | 'facet'): FacetSortInfo | undefined => {
    const sort = def?.sort
    if (!field || sort === undefined || sort === null || typeof sort === 'string') return undefined
    const baseDs = innerData.find((d) => d.name === baseName)
    const addToBase = (t: Record<string, unknown>): void => {
      if (!baseDs) throw new VLCompileError('a facet sort needs the facet data')
      ;(baseDs.transform ??= []) as Record<string, unknown>[]
      ;(baseDs.transform as Record<string, unknown>[]).push(t)
    }
    if (Array.isArray(sort)) {
      const idx = genName(channel, `${field}_sort_index`)
      // (calculate.ts parseAllForSortIndex: each value is compared as a field predicate is, so a time unit's field compares its unit of
      // the value - `"Jun"` against the month of the date - not the unit's timestamp against the name)
      const tu = def?.timeUnit
      const equals = (v: unknown): string => tu !== undefined && typeof def?.field === 'string'
        ? predicateExpr({ field: def.field, timeUnit: tu, equal: v })
        : `datum[${JSON.stringify(field)}]===${JSON.stringify(v)}`
      const expr = `${(sort as unknown[]).map((v, i) => `${equals(v)} ? ${i}`).join(' : ')} : ${sort.length}`
      addToBase({ type: 'formula', expr, as: idx })
      if (crossedCustomSort) return { cellField: idx, domainFields: [idx], domainOps: ['max'], domainAs: [idx], headerField: idx, lookup: true }
      return { cellField: idx, domainFields: [idx], domainOps: ['max'], domainAs: [idx], facetAgg: { field: idx, op: 'max', as: idx }, headerField: idx }
    }
    if (isObject(sort)) {
      // (isSortField: `{op: "count"}` sorts by the number of rows and has no field to aggregate: vega-lite puts a null field in the aggregate)
      const sf = (typeof sort.field === 'string' ? sort.field : null) as string
      const op = (sort.op as string | undefined) ?? 'min'
      // (facetSortFieldName: vgField of the sort field def, so the op is in the name only when the sort says it: `{field: "order"}` is `order`)
      const named = sort.op !== undefined
      const out = sf === null ? genName(op, `by_${field}`) : named ? genName(`${op}_${sf}`, `by_${field}`) : genName(sf, `by_${field}`)
      const domainAs = sf === null ? op : named ? genName(op, sf) : sf
      if (crossedCustomSort) return { cellField: out, domainFields: [sf], domainOps: [op], domainAs: [domainAs], headerField: domainAs, lookup: true }
      return { cellField: out, domainFields: [sf], domainOps: [op], domainAs: [domainAs], facetAgg: { field: sf, op, as: out }, headerField: domainAs }
    }
    return undefined
  }
  const rowSort = facetSortOf(rowDef, rowField, 'row')
  const colSort = facetSortOf(colDef, colField, 'column')
  const wrapSort = facetSortOf(wrapDef, wrapField, 'facet')
  // the cells' source: the facet's grouping, the cross of the row and column values when both are given, the sort fields aggregated
  // the column of the facet inside this one, whose values the cells are laid out by
  const nestedColumn = innerIsFacet && isObject((spec.spec as VLSpec).facet) && isObject(((spec.spec as VLSpec).facet as Record<string, unknown>).column)
    ? parseChannel('column', ((spec.spec as VLSpec).facet as Record<string, unknown>).column as Record<string, unknown>)
    : null
  const nestedColField = nestedColumn ? aggFieldName(nestedColumn) : undefined
  const facetFrom = (groupby: string[]): Record<string, unknown> => {
    const sorts = [rowSort, colSort, wrapSort].filter((x): x is FacetSortInfo => x !== undefined && x.facetAgg !== undefined)
    const cross = !!rowFd && !!colFd
    // (facet.ts assembleFacet: the cardinality of each independent step-sized scale first, then the sort fields)
    // (getCardinalityAggregateForChild: a facet child that is itself faceted by column counts that column's values)
    const cards: Array<{ field: string; as: string }> = [
      ...indepScales.filter((i) => i.distinct !== undefined).map((i) => ({ field: i.field!, as: i.distinct! })),
      ...(nestedColField !== undefined ? [{ field: nestedColField, as: `distinct_${nestedColField}` }] : []),
    ]
    const aggFields = [...cards.map((c) => c.field), ...sorts.map((x) => x.facetAgg!.field)]
    return {
      name: FACET,
      data: baseName,
      groupby,
      ...(cross || aggFields.length
        ? { aggregate: { ...(cross ? { cross: true } : {}), ...(aggFields.length ? { fields: aggFields, ops: [...cards.map(() => 'distinct'), ...sorts.map((x) => x.facetAgg!.op)], as: [...cards.map((c) => c.as), ...sorts.map((x) => x.facetAgg!.as)] } : {}) } }
        : {}),
    }
  }

  // The child size: the inner view's own width/height (a number, or a step-driven
  // signal over its discrete scale). The facet's own width/height are not used.
  const sizeSigMap = new Map([['width', `${CH}_width`], ['height', `${CH}_height`]])
  const innerSignals = (inner.signals as Record<string, unknown>[] | undefined) ?? []
  for (const sg of innerSignals) {
    if (sg.name !== 'width' && sg.name !== 'height') sizeSigMap.set(sg.name as string, sg.name as string)
  }
  // (an inner facet's signals - `child_child_width` - are named already)
  if (innerIsFacet) sizeSigMap.clear()
  // --- independent position scales (resolve.scale.x / y: independent; compile/facet.ts, layoutsize/assemble.ts, model.ts getSizeSignalRef) ---
  // The channel's scale lives in each cell (`child_x`), over the cell's own data; its axis is the cell's, not the header's. A discrete
  // scale sized by a step makes the cell as wide as its own cardinality: the facet counts the distinct values of the scale's field
  // (`distinct_age`), and the cell and the header read the count to size themselves.
  const resolveAxisF = isObject(spec.resolve) && isObject((spec.resolve as Record<string, unknown>).axis) ? ((spec.resolve as Record<string, unknown>).axis as Record<string, unknown>) : {}
  const resolveScaleF = isObject(spec.resolve) && isObject((spec.resolve as Record<string, unknown>).scale) ? ((spec.resolve as Record<string, unknown>).scale as Record<string, unknown>) : {}
  interface IndepScale { ch: 'x' | 'y'; field?: string; sizeExpr?: string; distinct?: string }
  const indepScales: IndepScale[] = []
  for (const ch of ['x', 'y'] as const) {
    if (resolveScaleF[ch] !== 'independent') continue
    if (innerIsFacet) throw new VLCompileError('independent x / y scales in a facet that holds another facet are not supported yet')
    const sc = ((inner.scales as ScaleSpec[]) ?? []).find((x) => x.name === ch)
    if (!sc) continue
    const entry: IndepScale = { ch }
    if ((sc.type === 'band' || sc.type === 'point') && isObject(sc.range) && 'step' in sc.range) {
      const dom = sc.domain as { field?: unknown; fields?: unknown }
      const first = typeof dom?.field === 'string' ? dom.field : Array.isArray(dom?.fields) ? (dom.fields as unknown[]).map((f) => (isObject(f) ? f.field : f)).find((f) => typeof f === 'string') : undefined
      if (typeof first !== 'string') throw new VLCompileError(`an independent ${ch} scale needs a field to count the cells' sizes from`)
      const num = paddingText
      const padding = sc.padding as unknown
      const paddingOuter = (sc.paddingOuter as unknown) ?? padding
      const paddingInner = sc.type === 'band' ? ((sc.paddingInner as unknown) ?? padding) : 1
      entry.field = first
      entry.distinct = `distinct_${first}`
      entry.sizeExpr = `bandspace(datum[${JSON.stringify(entry.distinct)}], ${num(paddingInner)}, ${num(paddingOuter)}) * ${CH}_${ch}_step`
      sizeSigMap.set(`${ch}_step`, `${CH}_${ch}_step`)
    }
    indepScales.push(entry)
  }
  const indepOf = (ch: 'x' | 'y'): IndepScale | undefined => indepScales.find((i) => i.ch === ch)
  // (a cell of a wrapped facet is sized by its columns and rows of one size: a scale that sizes its cell by its steps has no such size)
  if (wrapDef && indepScales.some((i) => i.distinct !== undefined)) throw new VLCompileError('an independent x / y scale sized by steps (a nominal or ordinal one) in a wrapped facet (a single `facet` field) is not supported yet; give a row and / or a column, or a size')
  const facetChildSignals: Record<string, unknown>[] = []
  for (const sg of innerSignals) {
    // (a step-sized independent scale has no view size of its own: the cells are sized by their cardinality)
    if ((sg.name === 'width' && indepOf('x')?.sizeExpr) || (sg.name === 'height' && indepOf('y')?.sizeExpr)) continue
    facetChildSignals.push({ ...sg, name: sizeSigMap.get(sg.name as string) ?? sg.name })
  }
  const hasSig = (n: string): boolean => facetChildSignals.some((x) => x.name === n)
  if (!innerIsFacet && !hasSig(`${CH}_width`) && !indepOf('x')?.sizeExpr) facetChildSignals.push({ name: `${CH}_width`, value: typeof inner.width === 'number' ? inner.width : 300 })
  if (!innerIsFacet && !hasSig(`${CH}_height`) && !indepOf('y')?.sizeExpr) facetChildSignals.push({ name: `${CH}_height`, value: typeof inner.height === 'number' ? inner.height : 300 })
  // (layoutsize/assemble.ts assembleLayoutSignals: the width's signals, then the height's)
  {
    const rank = (n: unknown): number => (n === `${CH}_width` || n === `${CH}_x_step` || n === 'x_step' ? 0 : n === `${CH}_height` || n === `${CH}_y_step` || n === 'y_step' ? 1 : 2)
    facetChildSignals.sort((a, b) => rank(a.name) - rank(b.name))
  }
  // --- independent scales of the other channels (resolve.scale.color / size / shape ...: independent; resolve.ts) ---
  // Each cell owns the channel's scale (`child_color`), over the cell's data, as it owns `theta`; the legend of such a scale is the
  // cell's too (parseLegend: an independent scale makes its legend independent), and so is a legend resolved independent over a scale
  // the cells share.
  const resolveLegendF = isObject(spec.resolve) && isObject((spec.resolve as Record<string, unknown>).legend) ? ((spec.resolve as Record<string, unknown>).legend as Record<string, unknown>) : {}
  const indepOthers = Object.keys(resolveScaleF).filter((ch) => ch !== 'x' && ch !== 'y' && ch !== 'theta' && resolveScaleF[ch] === 'independent' && ((inner.scales as ScaleSpec[]) ?? []).some((sc) => sc.name === ch))
  if (innerIsFacet && (indepOthers.length || Object.values(resolveLegendF).includes('independent'))) throw new VLCompileError('independent scales or legends in a facet that holds another facet are not supported yet')
  const renames = { signals: sizeSigMap, scales: new Map<string, string>([...indepScales.map((i) => i.ch), ...indepOthers].map((ch) => [ch, `${CH}_${ch}`] as [string, string])) }
  if (innerSel) renameFragment(innerSel.unit, renames)
  renameFragment(inner.scales, renames)
  renameFragment(inner.axes ?? [], renames)
  renameFragment(inner.marks, renames)
  renameFragment(inner.legends ?? [], renames)
  renameFragment(inner.projections ?? [], renames)
  // (a facet's projection is built from what its child specified, as a layer's is: `equalEarth` is the default of a unit's own)
  for (const pj of (inner.projections ?? []) as Record<string, unknown>[]) {
    const c = ASSEMBLED_FROM.get(pj)
    if (c?.defaultType === true && c.specified.type === undefined) delete pj.type
  }
  renameFragment(facetChildSignals, renames)

  // split the inner axes: grid axes stay in the cell, label axes move to the
  // row header (y) / column footer (x) - an independent scale's stay in the cell, after the grids
  const gridAxes: Record<string, unknown>[] = []
  const yLabelAxes: Record<string, unknown>[] = []
  const xLabelAxes: Record<string, unknown>[] = []
  const ownAxes: Record<string, unknown>[] = []
  for (const a of (inner.axes ?? []) as Record<string, unknown>[]) {
    // (resolve.axis: independent puts the axes of that channel in every cell, over the scale the cells share)
    const indepAxis = indepScales.some((i) => a.scale === `${CH}_${i.ch}`) || ((a.scale === 'x' || a.scale === 'y') && resolveAxisF[a.scale] === 'independent')
    if (a.grid === true) gridAxes.push(a)
    else if (indepAxis) ownAxes.push(a)
    else if (a.orient === 'left' || a.orient === 'right') yLabelAxes.push(a)
    else xLabelAxes.push(a)
  }
  pushAll(gridAxes, ownAxes)
  // axis/assemble.ts assembleAxisSignals: an axis with no grid scale (an x axis over a view with no y scale) draws its grid with the
  // group's own `height` / `width`, which the cell defines as the child's size
  const cellAxisSignals: Record<string, unknown>[] = []
  const hasInnerScale = (ch: 'x' | 'y'): boolean => ((inner.scales as ScaleSpec[]) ?? []).some((sc) => sc.name === ch)
  for (const a of (inner.axes ?? []) as Record<string, unknown>[]) {
    const horizontal = a.orient === 'bottom' || a.orient === 'top'
    // (the axis component has a grid scale whenever the other channel has a scale)
    if (hasInnerScale(horizontal ? 'y' : 'x')) continue
    const name = horizontal ? 'height' : 'width'
    const update = horizontal ? (indepOf('y')?.sizeExpr ? undefined : `${CH}_height`) : (indepOf('x')?.sizeExpr ? undefined : `${CH}_width`)
    if (update !== undefined && !cellAxisSignals.some((x) => x.name === name)) cellAxisSignals.push({ name, update })
  }

  // child marks read the per-cell datasets
  // (a mark with no `from` that sits inside a group that has one is instanced by that group's items - the inner group of a rounded
  // stack - and reads no dataset of its own: only a mark outside any such group reads the cell's)
  const remapFrom = (m: Record<string, unknown>, inFromGroup = false): Record<string, unknown> => {
    const c = { ...m }
    const from = c.from as { data?: string; facet?: { name?: string; data?: string } } | undefined
    if (isSelectionMark(m)) return c // (the selections' marks read no data of the cell)
    if (from?.facet !== undefined) {
      // a series group (one path per series) facets the CELL's data; the facet is named after the child model
      const oldName = from.facet.name
      const newName = typeof oldName === 'string' ? oldName.replace(/^faceted_path_/, `faceted_path_${CH}_`) : oldName
      if (typeof oldName === 'string' && typeof newName === 'string') cellMap.set(oldName, newName)
      c.from = { ...from, facet: { ...from.facet, ...(typeof newName === 'string' ? { name: newName } : {}), data: from.facet.data !== undefined && cellMap.has(from.facet.data) ? cellMap.get(from.facet.data) : innerOwnData && from.facet.data !== undefined ? from.facet.data : FACET } }
    } else if (from === undefined || from.data == null) {
      if (!(from === undefined && inFromGroup)) c.from = { ...(from ?? {}), data: FACET }
    } else if (cellMap.has(from.data)) c.from = { ...from, data: cellMap.get(from.data) }
    if (Array.isArray(c.marks)) {
      const below = inFromGroup || (c.from !== undefined && m.type === 'group')
      c.marks = (c.marks as Record<string, unknown>[]).map((k) => remapFrom(k, below))
    }
    return c
  }
  // the facet child's marks carry the "child_" name prefix (vega-lite names a facet's child model that way)
  const prefixNames = (m: Record<string, unknown>): Record<string, unknown> => ({
    ...m,
    ...(typeof m.name === 'string' && /^(marks|pathgroup|layer_\d+_.+)$/.test(m.name) ? { name: `${CH}_${m.name}` } : {}),
    ...(Array.isArray(m.marks) ? { marks: (m.marks as Record<string, unknown>[]).map(prefixNames) } : {}),
  })
  const childMarks = innerIsFacet ? (inner.marks as Record<string, unknown>[]) : (inner.marks as Record<string, unknown>[]).map((k) => remapFrom(k)).map(prefixNames)
  // resolve.ts defaultScaleResolve: a facet shares every scale but theta, which each cell owns (`child_theta`, over the cell's data)
  const cellScales: Record<string, unknown>[] = []
  // the data of a scale's domain is the cell's: the facet's partition, or the dataset the cell derives from it
  const mapDomainOf = (dom: unknown): unknown => {
    if (!isObject(dom)) return dom
    const out: Record<string, unknown> = { ...dom }
    // (a dataset of a spec with data of its own is not the cell's: it stays at the root)
    const cellOf = (name: string): string => cellMap.get(name) ?? (innerOwnData ? name : FACET)
    if (typeof out.data === 'string') out.data = cellOf(out.data)
    if (Array.isArray(out.fields)) out.fields = out.fields.map((f) => (isObject(f) && typeof f.data === 'string' ? { ...f, data: cellOf(f.data) } : f))
    return out
  }
  {
    const innerScalesAll = (inner.scales as ScaleSpec[]) ?? []
    for (const i of innerIsFacet ? [] : indepScales) {
      const at = innerScalesAll.findIndex((sc) => sc.name === i.ch)
      if (at < 0) continue
      const sc = innerScalesAll.splice(at, 1)[0]!
      cellScales.push({ ...sc, name: `${CH}_${i.ch}`, domain: mapDomainOf(sc.domain) })
    }
  }
  for (const ch of indepOthers) {
    const innerScalesAll = (inner.scales as ScaleSpec[]) ?? []
    const at = innerScalesAll.findIndex((sc) => sc.name === ch)
    const sc = innerScalesAll.splice(at, 1)[0]!
    cellScales.push({ ...sc, name: `${CH}_${ch}`, domain: mapDomainOf(sc.domain) })
  }
  // (the legends of the cells' own scales, and those resolved independent, are drawn in every cell)
  const cellScaleNames = new Set(indepOthers.map((ch) => `${CH}_${ch}`))
  const legendIndependent = new Set(Object.keys(resolveLegendF).filter((ch) => resolveLegendF[ch] === 'independent'))
  const ownLegend = (lg: Record<string, unknown>): boolean =>
    [...LEGEND_SCALE_PROPS].some((k) => typeof lg[k] === 'string' && (cellScaleNames.has(lg[k] as string) || legendIndependent.has(lg[k] as string)))
  const cellLegends = ((inner.legends ?? []) as Record<string, unknown>[]).filter(ownLegend)
  if (cellLegends.length) inner.legends = ((inner.legends ?? []) as Record<string, unknown>[]).filter((lg) => !ownLegend(lg))
  {
    const innerScales = (inner.scales as ScaleSpec[]) ?? []
    const at = innerIsFacet ? -1 : innerScales.findIndex((sc) => sc.name === 'theta')
    if (at >= 0) {
      const theta = innerScales.splice(at, 1)[0]!
      const dom = isObject(theta.domain) && typeof theta.domain.data === 'string' ? { ...theta.domain, data: cellMap.get(theta.domain.data) ?? (innerOwnData ? theta.domain.data : FACET) } : theta.domain
      cellScales.push({ ...theta, name: `${CH}_theta`, domain: dom })
      renameFragment(childMarks, { signals: new Map<string, string>(), scales: new Map([['theta', `${CH}_theta`]]) })
    }
  }
  // (assembleGroupStyle: a view with an x or y channel is a framed cell, any other a plain view)
  const cellStyle = innerIsFacet ? undefined : Array.isArray(innerSpec.layer) ? layeredGroupStyle(collectLeaves(innerSpec)) : unitGroupStyle(innerSpec)
  // (assembleGroupEncodeEntry(false): the child's width / height, then its view background)
  const cellView = innerIsFacet ? undefined : (inner.encode as { update?: Record<string, unknown> } | undefined)?.update

  const facetGroupby = [...colsOf(rowFd, rowField), ...colsOf(colFd, colField), ...colsOf(wrapFd, wrapField)]
  const facetSortFields = [rowField, colField, wrapField].filter(Boolean) as string[]
  const datumRef = (f: string): string => `datum[${JSON.stringify(f)}]`
  // (data/facet.ts facetLookupKeyExpr / facetLookupKeyFieldName, compile/facet.ts crossedFacetLookupSortExpr: a cell's value (both ends of a
  // binned one) as one text, each part its length and itself, so that no two values make one key; a missing value is `-1:`)
  const lookupDomainName = (ch: 'row' | 'column'): string => childModelName(facetModelName, `${ch}_lookup_domain`)
  const lookupKeyField = (ch: 'row' | 'column'): string => childModelName(facetModelName, `${ch}_facet_key`)
  const facetLookupKey = (fd: FieldDef, f: string, datum: string): string => `join([${colsOf(fd, f).map((c) => {
    const ref = `${datum}[${JSON.stringify(c)}]`
    return `isValid(${ref}) ? length(toString(${ref})) + ':' + toString(${ref}) : '-1:'`
  }).join(', ')}], '|')`
  const lookupSortExpr = (ch: 'row' | 'column', fd: FieldDef, f: string, valueField: string): string => {
    const lookup = `data(${JSON.stringify(lookupDomainName(ch))})`
    const index = `indexof(pluck(${lookup}, ${JSON.stringify(lookupKeyField(ch))}), ${facetLookupKey(fd, f, 'datum.datum')})`
    return `${index} >= 0 ? ${lookup}[${index}][${JSON.stringify(valueField)}] : null`
  }
  const sizeSignalsOut = facetChildSignals
  // (model.getName: a named root view carries its name in front of every name it makes: `trellis_barley_facet_domain`)
  const facetModelName = ctx.modelName || (typeof spec.name === 'string' && spec.name !== '' ? varName(spec.name) : '')
  const rowDomainName = ctx.fresh(childModelName(facetModelName, 'row_domain'))
  const columnDomainName = ctx.fresh(childModelName(facetModelName, 'column_domain'))

  // --- row / column headers (vega-lite compile/header/*) ---------------------
  const cfgAll = specConfigOf(spec)
  const cfgHeaderBase: Record<string, unknown> = { titlePadding: 10, labelPadding: 10, ...(isObject(cfgAll.header) ? (cfgAll.header as Record<string, unknown>) : {}) }
  // getHeaderProperty: the channel's own header, then config.headerRow / headerColumn / headerFacet, then config.header
  const hdrProp = (prop: string, def: Record<string, unknown> | undefined, ch: FacetHeaderChannel): unknown => {
    const hd = isObject(def?.header) ? (def!.header as Record<string, unknown>) : undefined
    let own = hd?.[prop]
    // header.orient is a shortcut for labelOrient + titleOrient (channeldef normalize)
    if (!own && (prop === 'labelOrient' || prop === 'titleOrient') && hd?.orient) own = hd.orient
    if (own !== undefined) return own
    const specific = cfgAll[ch === 'row' ? 'headerRow' : ch === 'column' ? 'headerColumn' : 'headerFacet']
    if (isObject(specific) && specific[prop] !== undefined) return specific[prop]
    return cfgHeaderBase[prop]
  }
  // (getHeaderChannel: a wrapped facet's headers are a column's)
  const headerChannelOf = (ch: FacetHeaderChannel, orient: unknown): 'row' | 'column' =>
    orient === 'top' || orient === 'bottom' ? 'column' : orient === 'left' || orient === 'right' ? 'row' : ch === 'facet' ? 'column' : ch
  const TITLE_MAP: Record<string, string> = {
    titleAlign: 'align', titleAnchor: 'anchor', titleAngle: 'angle', titleBaseline: 'baseline', titleColor: 'color', titleFont: 'font',
    titleFontSize: 'fontSize', titleFontStyle: 'fontStyle', titleFontWeight: 'fontWeight', titleLimit: 'limit', titleLineHeight: 'lineHeight',
    titleOrient: 'orient', titlePadding: 'offset',
  }
  const LABEL_MAP: Record<string, string> = {
    labelAlign: 'align', labelAnchor: 'anchor', labelAngle: 'angle', labelBaseline: 'baseline', labelColor: 'color', labelFont: 'font',
    labelFontSize: 'fontSize', labelFontStyle: 'fontStyle', labelFontWeight: 'fontWeight', labelLimit: 'limit', labelLineHeight: 'lineHeight',
    labelOrient: 'orient', labelPadding: 'offset',
  }
  const mapProps = (def: Record<string, unknown> | undefined, ch: FacetHeaderChannel, map: Record<string, string>): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (const [prop, target] of Object.entries(map)) {
      const v = hdrProp(prop, def, ch)
      if (v !== undefined) out[target] = v
    }
    return out
  }
  // (header/assemble.ts passes the angle as written: -90 is not 270 to defaultHeaderGuideBaseline)
  const headerAngle = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined)
  // defaultHeaderGuideBaseline / defaultHeaderGuideAlign
  const guideBaseline = (angle: number | undefined, hc: 'row' | 'column'): Record<string, unknown> => {
    if (angle === undefined) return {}
    const b = defaultLabelBaseline(angle, hc === 'row' ? 'left' : 'top', hc === 'row' ? 'y' : 'x', true)
    return b ? { baseline: b } : {}
  }
  const guideAlign = (hc: 'row' | 'column', angle: number | undefined, anchor: unknown): Record<string, unknown> => {
    if (anchor === 'start') return { align: 'left' }
    if (anchor === 'end') return { align: 'right' }
    if (angle === undefined) return {}
    const a = defaultLabelAlign(angle, hc === 'row' ? 'left' : 'top', hc === 'row' ? 'y' : 'x')
    return a ? { align: a } : {}
  }
  /**
   * header/parse.ts parseFacetHeader: the header's title - its own, the field def's, or the default, which a config title that is null or
   * empty turns off (`includeDefault`); none under `header: null`. A group is drawn for a title with text only (assembleHeaderMarks).
   */
  const headerTitleText = (ch: FacetHeaderChannel, def: Record<string, unknown>, fd: FieldDef | null | undefined, field: string): unknown => {
    if (def.header === null) return undefined
    const own = isObject(def.header) ? (def.header as Record<string, unknown>).title : undefined
    if (own !== undefined) return own
    const configTitle = hdrProp('title', undefined, ch)
    if (configTitle !== undefined && !configTitle) return def.title
    return fd ? channelTitle(fd) : field
  }
  const hasTitle = (ch: FacetHeaderChannel, def: Record<string, unknown> | undefined, fd: FieldDef | null | undefined, field: string | undefined): boolean =>
    def !== undefined && field !== undefined && !!headerTitleText(ch, def, fd, field)
  const titleGroup = (ch: FacetHeaderChannel, def: Record<string, unknown>, fd: FieldDef | null | undefined, field: string): Record<string, unknown> => {
    const hc = headerChannelOf(ch, hdrProp('titleOrient', def, ch))
    // (assembleTitleGroup normalizes the title angle; assembleLabelTitle does not)
    const titleAngleRaw = hdrProp('titleAngle', def, ch)
    const angle = typeof titleAngleRaw === 'number' ? normalizeAngle(titleAngleRaw) : undefined
    return {
      name: `${ch}-title`,
      type: 'group',
      role: `${hc}-title`,
      title: {
        text: headerTitleText(ch, def, fd, field),
        ...(ch === 'row' ? { orient: 'left' } : {}),
        style: 'guide-title',
        ...guideBaseline(angle, hc),
        ...guideAlign(hc, angle, hdrProp('titleAnchor', def, ch)),
        ...mapProps(def, ch, TITLE_MAP),
      },
    }
  }
  // assembleLabelTitle: the facet value text, with its label* properties
  const labelTitle = (ch: FacetHeaderChannel, def: Record<string, unknown>, fd: FieldDef | null | undefined, field: string): Record<string, unknown> => {
    // (a header format formats the parent value: a number format for ordinal / nominal, a time format for temporal)
    const format = hdrProp('format', def, ch)
    const formatType = hdrProp('formatType', def, ch)
    let text = { signal: fieldTextExpr(fd ?? normalizeHeaderDef(def) ?? ({ field, type: 'nominal', raw: {} } as unknown as FieldDef), { lineBreaks: false, spec, expr: 'parent', format: format as string | undefined, formatType: formatType as string | undefined }) }
    const labelExpr = hdrProp('labelExpr', def, ch)
    if (typeof labelExpr === 'string') {
      text = userExpression({ signal: labelExpr.split('datum.label').join(text.signal).split('datum.value').join(`parent[${JSON.stringify(field)}]`) })
    }
    const hc = headerChannelOf(ch, hdrProp('labelOrient', def, ch))
    const angle = headerAngle(hdrProp('labelAngle', def, ch))
    return {
      text,
      ...(ch === 'row' ? { orient: 'left' } : {}),
      style: 'guide-label',
      frame: 'group',
      ...guideBaseline(angle, hc),
      ...guideAlign(hc, angle, hdrProp('labelAnchor', def, ch)),
      ...mapProps(def, ch, LABEL_MAP),
    }
  }
  const labelsOn = (def: Record<string, unknown> | undefined): boolean => {
    if (def?.header === null) return false // (header: null - no title and no labels)
    const own = isObject(def?.header) ? (def!.header as Record<string, unknown>).labels : undefined
    return (own ?? cfgHeaderBase.labels ?? true) as boolean
  }

  if (wrapFd && wrapField) {
    // wrapped facet: one field laid out left-to-right over `columns` columns
    const facetDomain = ctx.fresh(childModelName(facetModelName, 'facet_domain'))
    const rowSeq = ctx.fresh(childModelName(facetModelName, 'facet_domain_row'))
    const colSeq = ctx.fresh(childModelName(facetModelName, 'facet_domain_column'))
    const nCols = wrapColumns
    const wrapOrder = facetOrder(wrapDef)
    // (facet.ts assembleLabelTitle: a wrapped facet always shows its labels as the cells' titles, `header: null` or `labels: false` or not)
    if (isObject(wrapDef?.header)) ignore(wrapDef.header, 'labels', 'a wrapped facet always shows its labels (vega-lite reads `labels` on a row or a column only)')
    const cellTitle = labelTitle('facet', wrapDef ?? {}, wrapFd, wrapField)
    // (the row headers / column footers exist only to carry the axes: none, no group and no sequence behind it)
    const wrapData = [...innerData, { name: facetDomain, source: baseName, transform: [{ type: 'aggregate', groupby: colsOf(wrapFd, wrapField) }] },
      ...(yLabelAxes.length ? [{ name: rowSeq, transform: [{ type: 'sequence', start: 0, stop: nCols === undefined ? 1 : { signal: `ceil(length(data(${JSON.stringify(facetDomain)})) / ${nCols})` } }] }] : []),
      ...(xLabelAxes.length ? [{ name: colSeq, transform: [{ type: 'sequence', start: 0, stop: { signal: nCols === undefined ? `length(data(${JSON.stringify(facetDomain)}))` : `min(length(data(${JSON.stringify(facetDomain)})), ${nCols})` } }] }] : []),
    ]
    const wrapMarks: Record<string, unknown>[] = [
      // (header/assemble.ts assembleTitleGroup: an empty title - `header: {title: null}` - is no title group)
      ...(hasTitle('facet', wrapDef ?? {}, wrapFd, wrapField) ? [titleGroup('facet', wrapDef ?? {}, wrapFd, wrapField)] : []),
      ...(yLabelAxes.length ? [{ name: own('row_header'), type: 'group', role: 'row-header', from: { data: rowSeq }, encode: { update: { height: { signal: `${CH}_height` } } }, axes: yLabelAxes }] : []),
      ...(xLabelAxes.length ? [{ name: own('column_footer'), type: 'group', role: 'column-footer', from: { data: colSeq }, encode: { update: { width: { signal: `${CH}_width` } } }, axes: xLabelAxes }] : []),
      {
        name: CELL,
        type: 'group',
        title: cellTitle,
        style: cellStyle,
        from: { facet: facetFrom(colsOf(wrapFd, wrapField)) },
        sort: { field: [datumRef(wrapSort?.cellField ?? wrapField)], order: [wrapOrder] },
        encode: { update: { width: { signal: `${CH}_width` }, height: { signal: `${CH}_height` }, ...cellView } },
        ...(innerSel ? { signals: assembleFacetSignals(cellName, [...cellAxisSignals, ...innerSel.unit]) } : cellAxisSignals.length ? { signals: cellAxisSignals } : {}),
        ...(cellData.length ? { data: cellData } : {}),
        ...(gridAxes.length ? { axes: gridAxes } : {}),
        ...(cellScales.length ? { scales: cellScales } : {}),
        ...(cellLegends.length ? { legends: cellLegends } : {}),
        marks: childMarks,
      },
    ]
    const wrapOut: Record<string, unknown> = {}
    if (spec.$schema) wrapOut.$schema = VEGA_SCHEMA
    wrapOut.autosize = compositeAutosizeOf(spec)
    wrapOut.data = wrapData
    wrapOut.signals = sizeSignalsOut
    if (innerSel) SEL_PARTS.set(wrapOut, { data: innerSel.data, top: innerSel.top, unit: [] })
    // (facet.ts getHeaderLayoutMixins / assembleLayoutTitleBand: the title's orient and anchor place it along the columns)
    const wrapTitleOrient = hdrProp('titleOrient', wrapDef, 'facet')
    const wrapTitleBand = layoutTitleBandOf(hdrProp('titleAnchor', wrapDef, 'facet'), headerChannelOf('facet', wrapTitleOrient))
    wrapOut.layout = {
      ...(wrapTitleOrient === 'right' || wrapTitleOrient === 'bottom' ? { titleAnchor: { [headerChannelOf('facet', wrapTitleOrient)]: 'end' } } : {}),
      ...compositeLayout({ ...spec, spacing: spec.spacing ?? wrapDef?.spacing, align: spec.align ?? wrapDef?.align, bounds: spec.bounds, center: spec.center ?? wrapDef?.center }, { align: 'all', columns: nCols }),
      ...(wrapTitleBand !== undefined ? { titleBand: { [headerChannelOf('facet', wrapTitleOrient)]: wrapTitleBand } } : {}),
    }
    wrapOut.marks = wrapMarks
    wrapOut.scales = inner.scales
    if (Array.isArray(inner.projections) && inner.projections.length) wrapOut.projections = inner.projections
    if (inner.legends && (inner.legends as unknown[]).length) wrapOut.legends = inner.legends
    rootChrome(wrapOut, spec)
    return wrapOut
  }

  const channels: Array<{ ch: 'row' | 'column'; def?: Record<string, unknown>; fd?: FieldDef | null; field?: string; domain: string; order: string; axes: Record<string, unknown>[]; size: string }> = [
    { ch: 'row', def: rowDef, fd: rowFd, field: rowField, domain: rowDomainName, order: rowOrder, axes: yLabelAxes, size: indepOf('y')?.sizeExpr ?? `${CH}_height` },
    { ch: 'column', def: colDef, fd: colFd, field: colField, domain: columnDomainName, order: colOrder, axes: xLabelAxes, size: indepOf('x')?.sizeExpr ?? `${CH}_width` },
  ]
  const marks: Record<string, unknown>[] = []
  // title groups first (row, then column), then the header/footer groups per channel
  // (a header title that is empty - or a header that is null - is no title group)
  for (const c of channels) {
    if (!c.field || !c.def) continue
    const outerTitle = hasTitle(c.ch, c.def, c.fd, c.field) ? titleGroup(c.ch, c.def, c.fd, c.field) : undefined
    // header/parse.ts parseFacetHeader: the title of the inner facet's header on the same channel joins this one's ("Origin / Cylinders") and
    // leaves the inner facet (its layout no longer offsets for it)
    const at = innerIsFacet ? childMarks.findIndex((m) => m.name === `${c.ch}-title`) : -1
    if (at >= 0) {
      const innerTitle = (childMarks[at]!.title as { text?: unknown } | undefined)?.text
      childMarks.splice(at, 1)
      const offsets = (inner.layout as { offset?: Record<string, number> } | undefined)?.offset
      if (offsets) {
        delete offsets[`${c.ch}Title`]
        if (Object.keys(offsets).length === 0) delete (inner.layout as { offset?: unknown }).offset
      }
      if (outerTitle && innerTitle !== undefined && innerTitle !== null && innerTitle !== '') {
        const t = outerTitle.title as { text?: unknown }
        t.text = `${Array.isArray(t.text) ? t.text.join(', ') : String(t.text)} / ${Array.isArray(innerTitle) ? innerTitle.join(', ') : String(innerTitle)}`
      }
    }
    if (outerTitle) marks.push(outerTitle)
  }
  let cellTitle: Record<string, unknown> | undefined
  // the layout the inner facet gives the cells it holds; with a column facet it takes its column count from the cell (`columns` above)
  const nestedLayout = (): Record<string, unknown> => {
    const layout = { ...(inner.layout as Record<string, unknown>) }
    if (nestedColField !== undefined) delete layout.columns
    return layout
  }
  const headerBands: Partial<Record<'header' | 'footer', Record<string, number>>> = {}
  for (const c of channels) {
    const faceted = c.field !== undefined && c.def !== undefined
    const labelOrient = faceted ? hdrProp('labelOrient', c.def, c.ch) : undefined
    const labelType = labelOrient === 'bottom' || labelOrient === 'right' ? 'footer' : 'header'
    const types: Record<'header' | 'footer', { labels: boolean; axes: Record<string, unknown>[] } | undefined> = { header: undefined, footer: undefined }
    if (faceted) types[labelType] = { labels: labelsOn(c.def), axes: [] }
    for (const a of c.axes) {
      const t = a.orient === 'top' || a.orient === 'left' ? 'header' : 'footer'
      ;(types[t] ??= { labels: false, axes: [] }).axes.push(a)
    }
    for (const t of ['header', 'footer'] as const) {
      const comp = types[t]
      if (!comp) continue
      // (facet.ts getHeaderLayoutMixins: a facet whose child has no size signal - a facet - lays its headers out by their band)
      if (innerIsFacet && faceted) (headerBands[t] ??= {})[c.ch] = 0.5
      // the label text joins the header when the label orient runs along the channel
      const aligned = faceted && comp.labels && (c.ch === 'row' ? labelOrient !== 'top' && labelOrient !== 'bottom' : labelOrient !== 'left' && labelOrient !== 'right')
      const title = aligned ? labelTitle(c.ch, c.def!, c.fd, c.field!) : undefined
      if (!title && comp.axes.length === 0) continue
      marks.push({
        name: own(`${c.ch}_${t}`),
        type: 'group',
        role: `${c.ch}-${t}`,
        ...(faceted ? { from: { data: c.domain }, sort: { field: datumRef((c.ch === 'row' ? rowSort : colSort)?.headerField ?? c.field!), order: c.order } } : {}),
        ...(title ? { title } : {}),
        ...(innerIsFacet ? {} : { encode: { update: { [c.ch === 'row' ? 'height' : 'width']: { signal: c.size } } } }),
        ...(comp.axes.length ? { axes: comp.axes } : {}),
      })
    }
    // an orthogonal label orient shows the labels as the cell's own title
    if (faceted && !cellTitle && (c.ch === 'row' ? labelOrient === 'top' || labelOrient === 'bottom' : labelOrient === 'left' || labelOrient === 'right')) cellTitle = labelTitle(c.ch, c.def!, c.fd, c.field!)
  }
  // (the facet's spec's own title is the cell's - model.ts assembleTitle of the child - unless the headers' labels are)
  if (!cellTitle && isObject(spec.spec) && inner.title !== undefined) cellTitle = inner.title as Record<string, unknown>
  marks.push({
    name: CELL,
    type: 'group',
    ...(cellTitle ? { title: cellTitle } : {}),
    ...(innerIsFacet ? {} : { style: cellStyle }),
    from: { facet: facetFrom(facetGroupby) },
    sort: { field: [[rowSort, rowField, rowFd, 'row'] as const, [colSort, colField, colFd, 'column'] as const].filter(([, f]) => f).map(([sort, f, fd, ch]) => (sort?.lookup ? { expr: lookupSortExpr(ch, fd!, f!, sort.headerField) } : datumRef(sort?.cellField ?? f!))), order: facetSortFields.map((_, i) => (i === 0 && rowField ? rowOrder : colOrder)) },
    // (a cell that holds a facet has no size of its own: the inner cells give it one; the columns it lays them out by are counted by the facet)
    ...(innerIsFacet
      ? nestedColField !== undefined ? { encode: { update: { columns: { field: `distinct_${nestedColField}` } } } } : {}
      : { encode: { update: { width: { signal: indepOf('x')?.sizeExpr ?? `${CH}_width` }, height: { signal: indepOf('y')?.sizeExpr ?? `${CH}_height` }, ...cellView } } }),
    ...(innerSel ? { signals: assembleFacetSignals(cellName, [...cellAxisSignals, ...innerSel.unit]) } : cellAxisSignals.length ? { signals: cellAxisSignals } : {}),
    ...(cellData.length ? { data: cellData } : {}),
    ...(gridAxes.length ? { axes: gridAxes } : {}),
    ...(cellScales.length ? { scales: cellScales } : {}),
    ...(cellLegends.length ? { legends: cellLegends } : {}),
    ...(innerIsFacet ? { layout: nestedLayout() } : {}),
    marks: childMarks,
  })

  // facet domain datasets
  const data = [...innerData]
  // probed: an aggregated facet def does NOT aggregate the child pipeline —
  // every facet reference (cell groupby, domain, stack series, header label)
  // keys on the aggregated name, which the pipeline never computes, so the
  // facet collapses to a single (undefined) group exactly like upstream
  // (data/facet.ts assemble: a row x column facet with independent step-sized scales counts the cardinalities per cell, in a crossed dataset)
  const stepped = indepScales.filter((i) => i.distinct !== undefined)
  const crossedName = rowFd && colFd && stepped.length ? `cross_${columnDomainName}_${rowDomainName}` : undefined
  if (crossedName) {
    const cf = [...stepped.filter((i) => i.ch === 'x'), ...stepped.filter((i) => i.ch === 'y')].map((i) => i.field!)
    data.push({ name: crossedName, source: baseName, transform: [{ type: 'aggregate', groupby: [...colsOf(rowFd, rowField), ...colsOf(colFd, colField)], fields: cf, ops: cf.map(() => 'distinct') }] })
  }
  /** assembleRowColumnHeaderData: the cardinality of the independent scale along the channel, then the sort field */
  const headerAggregate = (child: 'x' | 'y', sort: FacetSortInfo | undefined): Record<string, unknown> => {
    const i = indepOf(child)
    const cardF: string[] = []
    const cardO: string[] = []
    const cardA: string[] = []
    if (i?.distinct !== undefined) {
      cardF.push(crossedName ? i.distinct : i.field!)
      cardO.push(crossedName ? 'max' : 'distinct')
      cardA.push(i.distinct)
    }
    const f = [...cardF, ...(sort ? sort.domainFields : [])]
    return f.length ? { fields: f, ops: [...cardO, ...(sort ? sort.domainOps : [])], as: [...cardA, ...(sort ? sort.domainAs : [])] } : {}
  }
  if (colField) data.push({ name: columnDomainName, source: crossedName ?? baseName, transform: [{ type: 'aggregate', groupby: colsOf(colFd, colField), ...headerAggregate('x', colSort) }] })
  if (rowField) data.push({ name: rowDomainName, source: crossedName ?? baseName, transform: [{ type: 'aggregate', groupby: colsOf(rowFd, rowField), ...headerAggregate('y', rowSort) }] })
  // (data/facet.ts assembleFacetSortLookupData: the row's, then the column's, each the header domain keyed by the cell value)
  for (const [ch, sort, fd, f, domain] of [['row', rowSort, rowFd, rowField, rowDomainName], ['column', colSort, colFd, colField, columnDomainName]] as const) {
    if (sort?.lookup) data.push({ name: lookupDomainName(ch), source: domain, transform: [{ type: 'formula', expr: facetLookupKey(fd!, f!, 'datum'), as: lookupKeyField(ch) }] })
  }

  const out: Record<string, unknown> = {}
  if (spec.$schema) out.$schema = VEGA_SCHEMA
  out.autosize = compositeAutosizeOf(spec)
  out.data = data
  out.signals = sizeSignalsOut
  if (innerSel) SEL_PARTS.set(out, { data: innerSel.data, top: innerSel.top, unit: [] })
  const rowSpacing = typeof rowDef?.spacing === 'number' ? rowDef.spacing : undefined
  const colSpacing = typeof colDef?.spacing === 'number' ? colDef.spacing : undefined
  // titleOrient right/bottom anchor the title group at the end; the anchor also picks the title band
  const layoutTitleAnchor: Record<string, string> = {}
  const layoutTitleBand: Record<string, number> = {}
  for (const c of channels) {
    if (!c.field || !c.def) continue
    const to = hdrProp('titleOrient', c.def, c.ch)
    const hc = headerChannelOf(c.ch, to)
    if (to === 'right' || to === 'bottom') layoutTitleAnchor[hc] = 'end'
    const band = layoutTitleBandOf(hdrProp('titleAnchor', c.def, c.ch), hc)
    if (band !== undefined) layoutTitleBand[hc] = band
  }
  // spacing/align/center may be given per facet channel (row/column) or for the whole facet
  const perChannel = (key: string): { row?: unknown; column?: unknown } | undefined => {
    const r = rowDef?.[key]
    const c = colDef?.[key]
    return r !== undefined || c !== undefined ? { ...(r !== undefined ? { row: r } : {}), ...(c !== undefined ? { column: c } : {}) } : undefined
  }
  const layoutSpacing = spec.spacing ?? (rowSpacing != null || colSpacing != null ? { row: rowSpacing ?? 20, column: colSpacing ?? 20 } : 20)
  // (facet.ts assembleDefaultLayout: cells are not aligned along a direction whose scale is independent, unless both row and column are given)
  const defaultAlign = !rowFd && indepOf('x') ? 'none' : !colFd && indepOf('y') ? 'none' : 'all'
  const layoutAlign = spec.align ?? (perChannel('align') ? { row: rowDef?.align ?? 'all', column: colDef?.align ?? 'all' } : defaultAlign)
  const layoutCenter = spec.center ?? (perChannel('center') ? { row: rowDef?.center ?? false, column: colDef?.center ?? false } : undefined)
  const titleOffsets: Record<string, number> = {
    ...(hasTitle('row', rowDef, rowFd, rowField) ? { rowTitle: 10 } : {}),
    ...(hasTitle('column', colDef, colFd, colField) ? { columnTitle: 10 } : {}),
  }
  out.layout = {
    padding: layoutSpacing,
    ...(Object.keys(layoutTitleAnchor).length ? { titleAnchor: layoutTitleAnchor } : {}),
    ...(headerBands.header ? { headerBand: headerBands.header } : {}),
    ...(headerBands.footer ? { footerBand: headerBands.footer } : {}),
    ...(Object.keys(titleOffsets).length ? { offset: titleOffsets } : {}),
    columns: colField ? { signal: `length(data(${JSON.stringify(columnDomainName)}))` } : 1,
    bounds: spec.bounds ?? 'full',
    align: layoutAlign,
    ...(layoutCenter !== undefined ? { center: layoutCenter } : {}),
    ...(Object.keys(layoutTitleBand).length ? { titleBand: layoutTitleBand } : {}),
  }
  out.marks = marks
  out.scales = inner.scales
  // (a map in the cells: the projection is the facet's, fitted to the data the cells share)
  if (Array.isArray(inner.projections) && inner.projections.length) out.projections = inner.projections
  if (inner.axes == null) delete inner.axes
  if (inner.legends && (inner.legends as unknown[]).length) out.legends = inner.legends
  rootChrome(out, spec)
  return out
}

/** The channels a facet's headers belong to: a row, a column, or a wrapped facet's. */
type FacetHeaderChannel = 'row' | 'column' | 'facet'

/** header/common.ts getLayoutTitleBand: where along its band a header title anchored at the start or end sits. */
function layoutTitleBandOf(anchor: unknown, hc: 'row' | 'column'): number | undefined {
  if (anchor !== 'start' && anchor !== 'end') return undefined
  return hc === 'column' ? { start: 0, end: 1 }[anchor] : { start: 1, end: 0 }[anchor]
}

// --- concat / repeat composition ---------------------------------------------

/** Channels that own a scale (those whose aggregate output takes part in the invalid-value filter). */
const SCALE_CHANNELS = ['x', 'y', 'color', 'fill', 'stroke', 'size', 'opacity', 'shape', 'strokeWidth', 'theta', 'xOffset', 'yOffset']

/** Scale channels that are SHARED across the children of a concat/repeat (vega-lite's default resolve). */
const SHARED_SCALES = new Set(['color', 'fill', 'stroke', 'size', 'opacity', 'fillOpacity', 'strokeOpacity', 'strokeWidth', 'strokeDash', 'shape', 'angle'])

/** Compile a child view (unit, layer or boxplot) to a standalone Vega fragment. */
function compileChildFragment(child: VLSpec, ctx: CompileCtx): VLSpec {
  if (child.hconcat !== undefined || child.vconcat !== undefined || child.concat !== undefined) return compileConcat(child, ctx)
  if (child.repeat !== undefined) return compileRepeat(child, ctx)
  if (child.facet !== undefined) return compileFaceted(child, ctx)
  if (Array.isArray(child.layer)) return compileLayered(child, ctx)
  return compileUnitView(child, ctx)
}

interface CompositeCell {
  /** Names prefix, e.g. `concat_0_` or `child__x_`. */
  prefix: string
  /** The view's own name when it is a repeated one (`child__x`): a view a repeat names does not take its parent's name in front. */
  repeated?: string
  /** The name the user gave the view: it names itself, with no parent's name in front. */
  named?: string
  /** The child spec (data/transform already inherited, config propagated). */
  spec: VLSpec
}

type SizePlan = 'root' | 'shared' | 'per-child'

interface CompositeResult {
  data: Record<string, unknown>[]
  /** the children's projections, hoisted to the root (each named after its cell) */
  projections: Record<string, unknown>[]
  /** the projection the children's merged into, when they did (a composite parent may merge it further) */
  projectionComp?: ProjectionComponent
  signals: Record<string, unknown>[]
  marks: Record<string, unknown>[]
  scales: ScaleSpec[]
  legends: Record<string, unknown>[]
  /** root size properties (the cross dimension of a single row/column) */
  rootWidth?: unknown
  rootHeight?: unknown
  /** the selections of the children: their stores and top-level signals (their own signals are in their groups) */
  selection?: SelParts
}

/**
 * Embed compiled children as groups: datasets are shared by source and
 * renamed apart, positional scales are prefixed per child, non-positional
 * scales are SHARED across children (merged, domains unioned) with one legend
 * per channel, and sizes follow vega-lite's layout-size merging.
 */
function embedCells(cells: CompositeCell[], parent: VLSpec, ctx: CompileCtx, layout: 'row' | 'column' | 'grid'): CompositeResult {
  const parentResolve = (isObject(parent.resolve) ? parent.resolve : {}) as { scale?: Record<string, string>; legend?: Record<string, string> }
  const parentData = isObject(parent.data) ? dataSource(parent.data, ctx.datasets) : undefined
  const parentSourceName = parentData ? (typeof parentData.name === 'string' ? parentData.name : ctx.takeSource()) : ''
  const parentTransform = Array.isArray(parent.transform) ? (parent.transform as unknown[]) : []
  // (the counter is the compile's, not this embedding's: a nested composite must not reuse a sibling's source names)
  let nextData = 0
  const data: Record<string, unknown>[] = []
  const emitted = new Map<string, Record<string, unknown>>() // source name -> its definition (less the name)

  // 1. children inherit data/transform, then compile
  const frags = cells.map((cell) => {
    const child: VLSpec = { ...cell.spec }
    if (child.data === undefined) {
      if (parentData) child.data = { ...parentData, name: parentSourceName }
      if (parentTransform.length) child.transform = [...parentTransform, ...(Array.isArray(child.transform) ? child.transform : [])]
    } else if (isObject(child.data) && typeof child.data.name !== 'string') {
      child.data = { ...dataSource(child.data, ctx.datasets), name: ctx.takeSource() }
    }
    if (parent.config !== undefined) child.config = parent.config
    // (variable parameters are declared once at the root; the selections stay with the units they belong to)
    if (Array.isArray(child.params)) {
      const selections = (child.params as unknown[]).filter((p) => isObject(p) && p.select !== undefined)
      if (selections.length) child.params = selections
      else delete child.params
    }
    const vg = inChildView(ctx, cell.prefix.replace(/_$/, ''), [], true, () => compileChildFragment(child, ctx), cell.repeated, cell.named)
    return { cell, vg, spec: child }
  })

  // 2. size plan per dimension
  const sameFixed = (dim: 'width' | 'height'): number | undefined => {
    const vals = frags.map((f) => f.vg[dim])
    const first = vals[0]
    return typeof first === 'number' && vals.every((v) => v === first) ? first : undefined
  }
  const sameW = sameFixed('width')
  const sameH = sameFixed('height')
  const planW: SizePlan = sameW !== undefined ? (layout === 'column' ? 'root' : 'shared') : 'per-child'
  const planH: SizePlan = sameH !== undefined ? (layout === 'row' ? 'root' : 'shared') : 'per-child'

  const signals: Record<string, unknown>[] = []
  if (planW === 'shared') signals.push({ name: 'childWidth', value: sameW })
  if (planH === 'shared') signals.push({ name: 'childHeight', value: sameH })

  const marks: Record<string, unknown>[] = []
  const projections: Record<string, unknown>[] = []
  /** the cells with projections: finished below, once their siblings' are known (vega-lite merges compatible ones) */
  const cellGeo: Array<{ vg: VLSpec; prefix: string; projList: Record<string, unknown>[]; unitData: Record<string, unknown>[]; comp: ProjectionComponent | undefined }> = []
  const scaleLists = new Map<string, ScaleSpec[]>()
  const legendsByChannel = new Map<string, Record<string, unknown>>()
  const legendOrder: string[] = []
  const independentScales: ScaleSpec[] = []
  const cellScales: Array<{ marks: Record<string, unknown>[]; shared: string[] }> = []
  const selectionParts: SelParts[] = []

  frags.forEach(({ cell, vg }) => {
    const { prefix } = cell
    // (a repeat names its children itself, `child__column_x`: no composite around it, however deep, puts its own name in front)
    const ownNamed = (name: string): boolean => name.startsWith('child__')
    const prefixed = (name: string): string => (ownNamed(name) ? name : `${prefix}${name}`)
    const dnames = new Map<string, string>()
    const unitData = (vg.data as Record<string, unknown>[]) ?? []
    // datasets: the first is the child's source, the rest derive from it
    unitData.forEach((d, di) => {
      const name = d.name as string
      if (di === 0) {
        const def = { ...d, name: undefined }
        const seen = emitted.get(name)
        if (seen === undefined) {
          emitted.set(name, def)
          data.push(d)
        } else if (!sameJson(seen, def)) {
          throw new VLCompileError(`two children declare different data under the same name "${name}"`)
        }
        return
      }
      // (a dataset a view named for itself - `concat_0_column_domain` - keeps its name, only the numbered ones are renumbered)
      const generated = name.startsWith(ctx.dn(0).slice(0, -1))
      const newName = generated ? ctx.dn(nextData++) : name
      dnames.set(name, newName)
      const srcRef = d.source as string | undefined
      data.push({ ...d, name: newName, ...(srcRef !== undefined ? { source: dnames.get(srcRef) ?? srcRef } : {}) })
    })
    renameDataRefs(vg.scales, dnames)
    renameDataRefs(vg.marks, dnames)
    renameDataRefs(vg.axes ?? [], dnames)

    // names: signals and scales
    const sigMap = new Map<string, string>()
    const wName = planW === 'root' ? 'width' : planW === 'shared' ? 'childWidth' : `${prefix}width`
    const hName = planH === 'root' ? 'height' : planH === 'shared' ? 'childHeight' : `${prefix}height`
    sigMap.set('width', wName)
    sigMap.set('height', hName)
    const ownSignals = (vg.signals as Record<string, unknown>[] | undefined) ?? []
    for (const sg of ownSignals) {
      const n = sg.name as string
      if (n !== 'width' && n !== 'height') sigMap.set(n, prefixed(n))
    }
    const scaleMap = new Map<string, string>()
    const scales = (vg.scales as ScaleSpec[]) ?? []
    const positionChannels = new Set(scales.map((sc) => /^(?:layer_\d+_)?([xy])$/.exec(String(sc.name))?.[1]).filter((ch) => ch !== undefined))
    for (const sc of scales) {
      // everything but the shared (legend-bearing) channels is private to its child; resolve.scale decides the rest
      const asked = parentResolve.scale?.[sc.name]
      if (asked === 'independent' || (asked !== 'shared' && !SHARED_SCALES.has(sc.name))) scaleMap.set(sc.name, prefixed(sc.name))
    }
    // maps: the geojson transforms' signals and the projections are global names: a cell's own are prefixed
    const geojsonTransforms = unitData.flatMap((d) => ((d.transform as Record<string, unknown>[] | undefined) ?? []).filter((t) => t.type === 'geojson' && typeof t.signal === 'string'))
    for (const t of geojsonTransforms) sigMap.set(t.signal as string, prefixed(t.signal as string))
    // a binned field's extent / bins signals are the cell's own as well (bin.ts getBinSignalName names them after the model)
    const binTransforms = unitData.flatMap((d) => ((d.transform as Record<string, unknown>[] | undefined) ?? []).filter((t) => (t.type === 'bin' || t.type === 'extent') && typeof t.signal === 'string' && !PARAM_EXTENTS.has(t)))
    for (const t of binTransforms) sigMap.set(t.signal as string, prefixed(t.signal as string))
    const projList = (vg.projections as Record<string, unknown>[] | undefined) ?? []
    const renames = { signals: sigMap, scales: scaleMap, datasets: dnames }
    renameFragment(vg.layout, renames)
    for (const t of binTransforms) {
      const own = t.signal as string
      renameFragment(t, renames)
      t.signal = sigMap.get(own)
    }
    // (a bin that shares another layer's bins signal declares none of its own, but reads the shared extent signal)
    for (const d of unitData) for (const t of (d.transform as Record<string, unknown>[] | undefined) ?? []) if (t.type === 'bin' && typeof t.signal !== 'string') renameFragment(t, renames)
    renameFragment(projList, renames)
    renameFragment(vg.scales, renames)
    renameFragment(vg.marks, renames)
    renameFragment(vg.axes ?? [], renames)
    renameFragment(vg.legends ?? [], renames)
    renameFragment(ownSignals, renames)
    // the selections' signals keep their names (a selection is named once, for every unit); what they read of the view is renamed
    const selParts = SEL_PARTS.get(vg)
    if (selParts) {
      renameFragment(selParts.unit, { signals: new Map([['width', wName], ['height', hName]]), scales: scaleMap, datasets: dnames })
      selectionParts.push(selParts)
    }
    for (const sc of scales) {
      const to = scaleMap.get(sc.name)
      if (to !== undefined) sc.name = to
    }
    if (projList.length) {
      for (const t of geojsonTransforms) t.signal = sigMap.get(t.signal as string)
      // the cell's own root component reads this cell's signals (its size, its geojson fits): in the composite's names
      const comp = FRAG_PROJECTION.get(vg)
      if (comp) {
        renameComponentSignals(comp, (e) => renameExpr(e, renames), (n) => sigMap.get(n) ?? n)
        // ...and its fit's datasets (each leaf once: a merged component lists a leaf per child it took over)
        const seen = new Set<object>()
        for (const d of comp.data ?? []) {
          if (!('main' in d) || seen.has(d.main)) continue
          seen.add(d.main)
          const local = HANDLE_MAIN.get(d.main)!
          HANDLE_MAIN.set(d.main, dnames.get(local) ?? local)
        }
      }
      cellGeo.push({ vg, prefix, projList, unitData, comp })
    }
    // signal definitions carry their own (renamed) name
    for (const sg of ownSignals) {
      const n = sg.name as string
      const to = sigMap.get(n)
      if (to !== undefined && (n === 'width' || n === 'height')) {
        if ((n === 'width' && planW === 'per-child') || (n === 'height' && planH === 'per-child')) signals.push({ ...sg, name: to })
      } else if (to !== undefined) signals.push({ ...sg, name: to })
    }
    // a fixed-size child gets its size signal when sizes are per child
    if (planW === 'per-child' && typeof vg.width === 'number') signals.push({ name: wName, value: vg.width })
    if (planH === 'per-child' && typeof vg.height === 'number') signals.push({ name: hName, value: vg.height })

    // sort the renamed scales into independent (prefixed, already renamed) and shared
    const sharedNames: string[] = []
    for (const sc of scales) {
      if (cellPrefixed(sc.name, prefix) || ownNamed(sc.name)) independentScales.push(sc)
      else {
        const l = scaleLists.get(sc.name)
        if (l) l.push(sc)
        else scaleLists.set(sc.name, [sc])
        sharedNames.push(sc.name)
        SCALE_SOURCE.set(sc, `view ${prefix.replace(/_$/, '')}`)
      }
    }
    // shared legends: the first child that has a channel defines it; titles join
    const ownLegends: Record<string, unknown>[] = []
    for (const lg of ((vg.legends as Record<string, unknown>[] | undefined) ?? [])) {
      const ch = legendChannel(lg)
      // resolve.ts parseGuideResolve: an independent scale has independent legends, and resolve.legend can ask for them
      const channel = ch.startsWith(prefix) ? ch.slice(prefix.length) : ch
      if (cellPrefixed(ch, prefix) || ownNamed(ch) || GROUP_LEGENDS.has(lg) || parentResolve.legend?.[channel] === 'independent') { ownLegends.push(lg); continue }
      const have = legendsByChannel.get(ch)
      if (!have) {
        legendsByChannel.set(ch, lg)
        legendOrder.push(ch)
      } else mergeLegend(have, lg)
    }

    // a nested composition lays its own children out (a group-level layout) and has no size of its own
    const composite = vg.layout !== undefined
    const group: Record<string, unknown> = composite
      ? { name: `${prefix}group`, type: 'group' }
      : {
          name: `${prefix}group`,
          type: 'group',
          style: (vg.style as string | string[] | undefined) ?? 'cell',
          // (model.ts assembleGroupEncodeEntry: a view's description is its group's)
          encode: { update: { width: { signal: wName }, height: { signal: hName }, ...(vg.encode as { update?: Record<string, unknown> } | undefined)?.update, ...(typeof vg.description === 'string' ? { description: { value: vg.description } } : {}) } },
        }
    if (composite) group.layout = vg.layout
    // (the child's title is assembled already: framed on its group for a unit / layer, anchored at the start for a composition)
    if (vg.title) group.title = vg.title
    // a unit's selection signals are its group's (vega-lite: one copy per group item)
    // (after the signals its axes ask for)
    const groupSignals = [...(composite ? [] : axisSizeSignals(vg.axes as Record<string, unknown>[] | undefined, positionChannels, wName, hName)), ...(selParts?.unit ?? [])]
    if (groupSignals.length) group.signals = groupSignals
    // vega-lite names every mark after its model, and a child's model carries its parent's prefix (`concat_0_marks`)
    // (a repeat names its marks `child__x_marks` whatever view holds it)
    group.marks = cell.spec.repeat !== undefined ? (vg.marks as Record<string, unknown>[]) : (vg.marks as Record<string, unknown>[]).map((m) => prefixMarkNames(m, prefix, ctx.namedPrefixes))
    if (Array.isArray(vg.axes) && vg.axes.length) group.axes = vg.axes
    if (ownLegends.length) group.legends = ownLegends
    marks.push(group)
    cellScales.push({ marks: group.marks as Record<string, unknown>[], shared: sharedNames })
  })

  // mark.ts scaleClip: a unit is clipped when its x or y scale follows a selection - the shared scale of the whole concat included,
  // whichever sibling's selection it is (`selectionExtent` is a property of the merged scale component)
  for (const { marks: cellMarks, shared } of cellScales) {
    if (shared.some((name) => (name === 'x' || name === 'y') && scaleLists.get(name)!.some((sc) => SELECTION_EXTENT_SCALES.has(sc)))) {
      flagSelectionMarks(cellMarks, false, false, true)
    }
  }

  // maps: vega-lite's parseNonUnitProjections for a concat / repeat: the children's projections merge into
  // one (fitted to the union of their data) wherever no property conflicts
  let projectionComp: ProjectionComponent | undefined
  if (cellGeo.length) {
    projectionComp = mergeLayerProjections(`${rootNamePrefix(parent)}projection`, cellGeo.map((c) => c.comp))
    if (projectionComp) pushAll(projections, assembleProjection(projectionComp, (h) => HANDLE_MAIN.get(h)!))
    for (const cell of cellGeo) {
      // a projection the composite took over is drawn once, there; the others are named after their cell
      const projMap = new Map<string, string>()
      for (const pj of cell.projList) {
        const from = ASSEMBLED_FROM.get(pj)
        projMap.set(pj.name as string, from?.merged ? finalProjectionName(from)! : `${cell.prefix}${pj.name as string}`)
      }
      const retarget = (t: Record<string, unknown>): void => {
        if ((t.type === 'geopoint' || t.type === 'geoshape') && typeof t.projection === 'string') t.projection = projMap.get(t.projection) ?? t.projection
      }
      for (const d of cell.unitData) for (const t of (d.transform as Record<string, unknown>[] | undefined) ?? []) retarget(t)
      const walkMarks = (ms: unknown): void => {
        for (const m of (ms as Record<string, unknown>[] | undefined) ?? []) {
          for (const t of (m.transform as Record<string, unknown>[] | undefined) ?? []) retarget(t)
          walkMarks(m.marks)
        }
      }
      walkMarks(cell.vg.marks)
      for (const pj of cell.projList) {
        const from = ASSEMBLED_FROM.get(pj)
        if (from?.merged) continue
        pj.name = projMap.get(pj.name as string)
        projections.push(pj)
      }
    }
  }

  // legend/assemble.ts assembleLegends: legends of different channels over the SAME domain (a colour in one view, a size in
  // another, both of field `c`) are one legend, whatever the channel
  {
    const domainKey = (ch: string): string | undefined => {
      const d = scaleLists.get(ch)?.[0]?.domain
      return d === undefined ? undefined : JSON.stringify(isObject(d) && typeof d.data === 'string' ? { ...d, data: undefined } : d)
    }
    const byDomain = new Map<string, string>()
    for (const ch of [...legendOrder]) {
      const key = domainKey(ch)
      if (key === undefined) continue
      const into = byDomain.get(key)
      if (into === undefined) byDomain.set(key, ch)
      else if (legendsByChannel.get(into)!.orient === legendsByChannel.get(ch)!.orient) {
        mergeLegend(legendsByChannel.get(into)!, legendsByChannel.get(ch)!)
        legendsByChannel.delete(ch)
        legendOrder.splice(legendOrder.indexOf(ch), 1)
      }
    }
  }
  const mergedShared = mergeLayerScales([...scaleLists.values()].flat().map((s) => [s]))
  const selection = mergeSelParts(selectionParts)
  return {
    ...(selection ? { selection } : {}),
    data,
    projections,
    ...(projectionComp ? { projectionComp } : {}),
    signals,
    marks,
    scales: [...mergedShared, ...independentScales],
    legends: legendOrder.map((c) => legendsByChannel.get(c)!),
    ...(planW === 'root' ? { rootWidth: sameW } : {}),
    ...(planH === 'root' ? { rootHeight: sameH } : {}),
  }
}

/** `m` and every mark below it, named with the child's model prefix (vega-lite `model.getName`). */
function prefixMarkNames(m: Record<string, unknown>, prefix: string, except: readonly string[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = { ...m }
  if (isSelectionMark(m)) return out
  // (a view the user named names itself; a repeat names its views itself, `child__x`, whatever composition holds it, however deep)
  if (typeof m.name === 'string' && (except.some((p) => (m.name as string).startsWith(p)) || m.name.startsWith('child__'))) return out
  // (the facet header titles are named `row-title` / `column-title` / `facet-title` whatever the model)
  if (typeof m.name === 'string' && m.name !== 'row-title' && m.name !== 'column-title' && m.name !== 'facet-title') out.name = `${prefix}${m.name}`
  if (Array.isArray(m.marks)) out.marks = (m.marks as Record<string, unknown>[]).map((c) => prefixMarkNames(c, prefix, except))
  return out
}

/**
 * Whether a name in a composition's cell is the cell's own (renamed with the cell's prefix, `concat_0_`). A prefix always ends in `_`
 * and the names a cell shares with its siblings are bare channel names (`x`, `color`), which have none, so a shared name never starts
 * with a prefix - a view named `x` (prefix `x_`) included.
 */
function cellPrefixed(name: string, prefix: string): boolean {
  return prefix.endsWith('_') && name.startsWith(prefix)
}

const LEGEND_SCALE_KEYS = ['fill', 'stroke', 'shape', 'size', 'opacity', 'strokeWidth', 'strokeDash', 'fillOpacity', 'strokeOpacity', 'angle']

/** A legend is identified by the SCALE it describes (a fill and a stroke legend of one scale are one legend). */
function legendChannel(lg: Record<string, unknown>): string {
  for (const k of LEGEND_SCALE_KEYS) if (typeof lg[k] === 'string') return lg[k] as string
  return JSON.stringify(lg)
}

/**
 * Merge a second legend of the same scale into the first (vega-lite merges the
 * legends of layers/children that share a scale): channel properties union
 * (a legend describing both fill and stroke), titles join, the first legend's
 * other properties win; a symbol default of `fill: transparent` yields to a fill.
 */
/** Legends a layer keeps to itself (resolve.legend: independent): a composition does not hoist them. */
const GROUP_LEGENDS = new WeakSet<object>()

/** Legends whose title was written by the user (`legend.title`, or the field def's `title` it shows): vega-lite's explicit title. */
const EXPLICIT_LEGEND_TITLE = new WeakSet<object>()

/**
 * compile/legend/parse.ts mergeLegendComponent: the legends of one scale merge. The title follows split.ts
 * mergeValuesWithExplicit and common.ts mergeTitle: an explicit title beats an implicit one, equal titles stay,
 * anything else (both explicit or both implicit) is joined with ", ".
 */
function mergeLegend(into: Record<string, unknown>, other: Record<string, unknown>): void {
  for (const k of LEGEND_SCALE_KEYS) if (into[k] === undefined && other[k] !== undefined) into[k] = other[k]
  const intoExplicit = EXPLICIT_LEGEND_TITLE.has(into)
  const otherExplicit = EXPLICIT_LEGEND_TITLE.has(other)
  if (into.title === undefined || into.title === null) {
    if (other.title !== undefined) into.title = other.title
  } else if (intoExplicit && !otherExplicit) {
    // the explicit title stays
  } else if (otherExplicit && !intoExplicit) {
    if (other.title !== undefined) into.title = other.title
  } else if (typeof into.title === 'string' && typeof other.title === 'string') {
    if (into.title !== other.title && other.title) into.title = `${into.title}, ${other.title}`
  }
  if (otherExplicit) EXPLICIT_LEGEND_TITLE.add(into)
  // every other property: the first definition stays, one that is missing is taken from the other legend (defaultTieBreaker);
  // legend/parse.ts mergeSymbolType: a circle beats a stroke symbol
  if (other.symbolType === 'circle' && into.symbolType !== undefined) into.symbolType = 'circle'
  for (const [k, v] of Object.entries(other)) if (k !== 'title' && own(into, k) === undefined && v !== undefined) setOwn(into, k, v)
  // (assemble.ts getFieldKeyForChannel: the views that share a legend's channel name one field, or the legend is the channel's alone)
  const a = LEGEND_GROUP.get(into)
  const b = LEGEND_GROUP.get(other)
  if (a && b && a.key !== b.key) LEGEND_GROUP.set(into, { ...a, key: `channel:${legendChannel(into)}` })
}

/** What groups a legend with others where legends are assembled: the field it reads, whether its scale is discrete, its listed domain. */
const LEGEND_GROUP = new WeakMap<object, { key: string; discrete: boolean; domain: unknown; scope?: string }>()

/**
 * legend/assemble.ts assembleLegends: the legends (of one scope) that read one field are one legend when their scales are both discrete or
 * both continuous and their orients do not conflict; the groups come out in the order of their first legends. Two discrete legends
 * merged show the union of their scales' listed domains. Then each legend's symbols are assembled.
 */
function groupLegends(legends: Record<string, unknown>[]): Record<string, unknown>[] {
  const groups: Array<{ key: string; members: Record<string, unknown>[] }> = []
  for (const lg of legends) {
    const info = LEGEND_GROUP.get(lg)
    const key = info ? `${info.scope ?? ''}|${info.key}` : undefined
    const group = key === undefined ? undefined : groups.find((g) => g.key === key)
    if (!group || !info) { groups.push({ key: key ?? '', members: [lg] }); continue }
    const into = group.members.find((m) => LEGEND_GROUP.get(m)?.discrete === info.discrete && (m.orient === undefined || lg.orient === undefined || m.orient === lg.orient))
    if (into === undefined) { group.members.push(lg); continue }
    const intoInfo = LEGEND_GROUP.get(into)!
    if (info.discrete && into.values === undefined) {
      const primitive = (v: unknown): boolean => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
      const listed = (d: unknown): unknown[] | undefined => (Array.isArray(d) && d.some(primitive) ? d.filter(primitive) : undefined)
      const va = listed(intoInfo.domain)
      const vb = listed(info.domain)
      if (va && vb) into.values = JSON.stringify(intoInfo.domain) === JSON.stringify(info.domain) ? va : [...new Map([...va, ...vb].map((v) => [JSON.stringify(v), v])).values()]
    }
    mergeLegend(into, lg)
    LEGEND_GROUP.set(into, intoInfo)
  }
  const out = groups.flatMap((g) => g.members)
  out.forEach(assembleLegendSymbols)
  return out
}

/**
 * legend/assemble.ts: a symbol that is filled and has no stroke of its own is not stroked (vega's legend config would stroke it), and
 * what the legend itself encodes is the legend's, not the symbols'. (A symbol update this empties stays, empty, as in vega-lite.)
 */
function assembleLegendSymbols(lg: Record<string, unknown>): void {
  const upd = (lg.encode as { symbols?: { update?: Record<string, unknown> } } | undefined)?.symbols?.update
  if (!upd) return
  if (upd.fill && (upd.fill as Record<string, unknown>).value !== 'transparent' && !upd.stroke && !lg.stroke) upd.stroke = { value: 'transparent' }
  for (const p of ['size', 'shape', 'fill', 'stroke', 'strokeDash', 'strokeWidth', 'opacity']) if (lg[p]) delete upd[p]
}

/** Vega layout for a composite: spacing, bounds, align, center (vega-lite defaults per operator). */
function compositeLayout(spec: VLSpec, base: { align: unknown; columns?: unknown }): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  out.padding = spec.spacing ?? 20
  if (base.columns !== undefined) out.columns = base.columns
  out.bounds = spec.bounds ?? 'full'
  out.align = spec.align ?? base.align
  if (spec.center !== undefined) out.center = spec.center
  return out
}

/** Concat/hconcat/vconcat: one group per child. */
/** A composition operator (concat, repeat, facet) has no size of its own: vega-lite ignores its `width` / `height` (its views size themselves). */
function ignoreOperatorSize(spec: VLSpec): void {
  for (const k of ['width', 'height']) ignore(spec, k, 'vega-lite ignores the size of a composition operator')
}

/** A concat's or a repeat's views keep their own axes: vega-lite reads no `resolve.axis` there. */
function ignoreConcatAxisResolve(spec: VLSpec): void {
  const resolve = peekKey(spec, 'resolve')
  if (isObject(resolve)) ignore(resolve, 'axis', 'a concat\'s views keep their own axes')
}

function compileConcat(spec: VLSpec, ctx: CompileCtx): VLSpec {
  ignoreOperatorSize(spec)
  ignoreConcatAxisResolve(spec)
  const kind = spec.hconcat != null ? 'hconcat' : spec.vconcat != null ? 'vconcat' : 'concat'
  const children = (spec[kind] as VLSpec[]) ?? []
  const cells: CompositeCell[] = children.map((c, i) => {
    if (!isObject(c) || typeof c.name !== 'string' || c.name === '') return { prefix: `concat_${i}_`, spec: c }
    ctx.namedPrefixes.push(`${varName(c.name)}_`)
    return { prefix: `${varName(c.name)}_`, named: varName(c.name), spec: c }
  })
  const columns = kind === 'concat' ? spec.columns : undefined
  const layout: 'row' | 'column' | 'grid' = kind === 'hconcat' || (kind === 'concat' && columns === undefined)
    ? 'row'
    : kind === 'vconcat' || columns === 1 ? 'column' : 'grid'
  const res = embedCells(cells, spec, ctx, layout)
  const out: Record<string, unknown> = {}
  if (spec.$schema) out.$schema = VEGA_SCHEMA
  out.autosize = compositeAutosizeOf(spec)
  if (res.rootWidth !== undefined) out.width = res.rootWidth
  if (res.rootHeight !== undefined) out.height = res.rootHeight
  out.data = res.data
  if (res.projections.length) out.projections = res.projections
  if (res.projectionComp) FRAG_PROJECTION.set(out, res.projectionComp)
  if (res.signals.length) out.signals = res.signals
  if (res.selection) SEL_PARTS.set(out, res.selection)
  out.layout = compositeLayout(spec, {
    align: 'each',
    columns: kind === 'vconcat' ? 1 : columns,
  })
  out.marks = res.marks
  out.scales = res.scales
  if (res.legends.length) out.legends = res.legends
  rootChrome(out, spec)
  return out
}

/** Whether a spec tree holds a repeat of its own (not a `{repeat: name}` reference): the references it makes may be that repeat's. */
function holdsRepeat(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(holdsRepeat)
  if (!isObject(node)) return false
  return (node.repeat !== undefined && typeof node.repeat !== 'string' && Object.keys(node).length > 1) || Object.values(node).some((v) => !isRows(v) && holdsRepeat(v))
}

/**
 * Substitute `{repeat: name}` references in a spec tree with the repeat values. A reference to a variable this repeat does not
 * bind is left for a repeat inside the tree to bind, if there is one.
 */
function substituteRepeat(node: unknown, repMap: Record<string, unknown>, later = holdsRepeat(node)): unknown {
  if (isRows(node)) return node
  if (Array.isArray(node)) return node.map((n) => substituteRepeat(n, repMap, later))
  if (!isObject(node)) return node
  const keys = Object.keys(node)
  if (keys.length === 1 && keys[0] === 'repeat' && typeof node.repeat === 'string') {
    if (node.repeat in repMap) return repMap[node.repeat]
    if (later) return node
    throw new VLCompileError(`{"repeat": ${JSON.stringify(node.repeat)}} has no matching repeat variable`)
  }
  // a repeat inside binds its own variables (its list's `repeat`, or the `row` / `column` / `layer` it gives) in its spec
  const own = node.repeat !== undefined && typeof node.repeat !== 'string' && keys.length > 1 ? (Array.isArray(node.repeat) ? ['repeat'] : isObject(node.repeat) ? Object.keys(node.repeat) : []) : []
  const inner = own.length ? Object.fromEntries(Object.entries(repMap).filter(([name]) => !own.includes(name))) : repMap
  const out = dict()
  for (const [k, v] of Object.entries(node)) out[k] = substituteRepeat(v, k === 'spec' ? inner : repMap, later)
  return out
}

/**
 * Repeat: `repeat: [..]` lays one child per value out in a row (`columns` wraps
 * it into a grid), `{row, column}` makes a grid, and `{layer: [..]}` overlays
 * the repeated spec as layers of ONE view.
 */
function compileRepeat(spec: VLSpec, ctx: CompileCtx): VLSpec {
  ignoreOperatorSize(spec)
  ignoreConcatAxisResolve(spec)
  const rep = spec.repeat as unknown
  const child = (spec.spec ?? {}) as VLSpec
  // (the composite marks, overlays and stack orders of a repeated view are rewritten with the repeated fields in: a rewrite reads them)
  // (a view a repeat makes is named after the repeated spec's own name, the repeat it is in, and its values)
  const repeatedName = (suffix: string): string => `${typeof child.name === 'string' && child.name !== '' ? `${varName(child.name)}_` : ''}${ctx.repeatPrefix}${suffix}`
  const repeatedCell = (suffix: string, cellSpec: VLSpec): CompositeCell => ({ prefix: `${repeatedName(suffix)}_`, repeated: repeatedName(suffix), spec: cellSpec })
  const repeated = (repMap: Record<string, unknown>): VLSpec => normalizeUnits(substituteRepeat(child, repMap), ctx.userConfig, unitStackProps) as VLSpec

  // layer repeat: the repeated spec becomes the layers of a single layered view
  if (isObject(rep) && Array.isArray(rep.layer)) {
    // the repeated spec's own size is the layer's size (vega-lite hoists it)
    const layers = (rep.layer as unknown[]).map((v) => {
      const c = substituteRepeat(child, { layer: v }) as VLSpec
      delete c.width
      delete c.height
      return c
    })
    // (rewritten together: a composite mark in one layer takes the encoding its sibling layers share)
    const layered = normalizeUnits({ ...spec, layer: layers, repeat: undefined, spec: undefined }, ctx.userConfig, unitStackProps) as VLSpec
    delete layered.repeat
    delete layered.spec
    if (child.width !== undefined) layered.width = child.width
    if (child.height !== undefined) layered.height = child.height
    const res = compileLayered(layered, ctx)
    // vega-lite names each repeated layer after its repeat value: `child__layer_y_marks`
    const renames = (rep.layer as unknown[]).map((v, i) => [`layer_${i}_`, `${repeatedName(`child__layer_${varName(String(v))}`)}_`] as const)
    const rename = (n: unknown): unknown => {
      if (typeof n === 'string') {
        for (const [from, to] of renames) {
          if (n.startsWith(from)) return to + n.slice(from.length)
          if (n.startsWith('faceted_path_' + from)) return 'faceted_path_' + to + n.slice(('faceted_path_' + from).length)
        }
        return n
      }
      if (Array.isArray(n)) return n.map(rename)
      return n
    }
    const walk = (m: Record<string, unknown>): Record<string, unknown> => {
      const o: Record<string, unknown> = { ...m }
      if (typeof m.name === 'string') o.name = rename(m.name)
      if (isObject(m.from)) {
        const f: Record<string, unknown> = { ...m.from }
        if (typeof f.data === 'string') f.data = rename(f.data)
        if (isObject(f.facet)) f.facet = { ...f.facet, ...(typeof f.facet.name === 'string' ? { name: rename(f.facet.name) } : {}) }
        o.from = f
      }
      if (Array.isArray(m.marks)) o.marks = (m.marks as Record<string, unknown>[]).map(walk)
      return o
    }
    if (Array.isArray(res.marks)) res.marks = (res.marks as Record<string, unknown>[]).map(walk)
    // maps: the names the layer's projection, geojson signals and geopoint outputs carry follow the same renaming
    if (Array.isArray(res.projections) && res.projections.length) {
      const names = new Map<string, string>()
      const note = (n: unknown): void => {
        if (typeof n === 'string' && typeof rename(n) === 'string' && rename(n) !== n) names.set(n, rename(n) as string)
      }
      for (const pj of res.projections as Record<string, unknown>[]) note(pj.name)
      for (const d of (res.data as Record<string, unknown>[]) ?? []) {
        for (const t of (d.transform as Record<string, unknown>[] | undefined) ?? []) {
          if (t.type === 'geojson') note(t.signal)
          if (t.type === 'geopoint') for (const a of (t.as as unknown[]) ?? []) note(a)
        }
      }
      const rn = { signals: names, scales: new Map<string, string>() }
      renameFragment(res.projections, rn)
      const retarget = (t: Record<string, unknown>): void => {
        if (t.type === 'geojson' && typeof t.signal === 'string') t.signal = names.get(t.signal) ?? t.signal
        if (t.type === 'geopoint') {
          if (typeof t.projection === 'string') t.projection = names.get(t.projection) ?? t.projection
          if (Array.isArray(t.as)) t.as = t.as.map((a) => (typeof a === 'string' ? names.get(a) ?? a : a))
        }
        if (t.type === 'geoshape' && typeof t.projection === 'string') t.projection = names.get(t.projection) ?? t.projection
      }
      for (const d of (res.data as Record<string, unknown>[]) ?? []) for (const t of (d.transform as Record<string, unknown>[] | undefined) ?? []) retarget(t)
      for (const pj of res.projections as Record<string, unknown>[]) if (typeof pj.name === 'string') pj.name = names.get(pj.name) ?? pj.name
      const visitMarks = (ms: unknown): void => {
        for (const m of (ms as Record<string, unknown>[] | undefined) ?? []) {
          for (const t of (m.transform as Record<string, unknown>[] | undefined) ?? []) retarget(t)
          const upd = (m.encode as { update?: Record<string, unknown> } | undefined)?.update
          for (const ch of ['x', 'y', 'x2', 'y2']) {
            const v = upd?.[ch]
            if (isObject(v) && typeof v.field === 'string' && names.has(v.field)) v.field = names.get(v.field)
          }
          visitMarks(m.marks)
        }
      }
      visitMarks(res.marks)
    }
    return res
  }

  const isGrid = isObject(rep)
  const rowFields = (isGrid ? ((rep as Record<string, unknown>).row as unknown[] | undefined) ?? [] : []) as unknown[]
  const colFields = (isGrid ? ((rep as Record<string, unknown>).column as unknown[] | undefined) ?? [] : (rep as unknown[])) as unknown[]
  const cells: CompositeCell[] = []
  if (isGrid) {
    const rows = rowFields.length ? rowFields : [undefined]
    const cols = colFields.length ? colFields : [undefined]
    for (const r of rows) {
      for (const c of cols) {
        const repMap: Record<string, unknown> = {}
        if (r !== undefined) repMap.row = r
        if (c !== undefined) repMap.column = c
        const key = `${r !== undefined ? `row_${String(r)}` : ''}${c !== undefined ? `column_${String(c)}` : ''}`
        cells.push(repeatedCell(`child__${varName(key)}`, repeated(repMap)))
      }
    }
  } else {
    for (const v of colFields) cells.push(repeatedCell(`child__${varName(String(v))}`, repeated({ repeat: v })))
  }
  // vega-lite normalizes a repeat to a concat with `columns` (the column count, or 1 for rows alone): a grid, so the children
  // share both sizes (`childWidth`, `childHeight`) whatever their number
  const columns = isGrid ? (rowFields.length > 0 && colFields.length === 0 ? 1 : colFields.length) : spec.columns
  // (a column of rows alone keeps its own plan: vega-lite sizes those children by its row layout)
  // (layoutsize/parse.ts: with one column the children's width is the composition's own)
  const layout: 'row' | 'column' | 'grid' = (isGrid && rowFields.length > 0 && colFields.length === 0) || columns === 1 ? 'column' : columns !== undefined ? 'grid' : 'row'
  const res = embedCells(cells, spec, ctx, layout)
  const out: Record<string, unknown> = {}
  if (spec.$schema) out.$schema = VEGA_SCHEMA
  out.autosize = compositeAutosizeOf(spec)
  if (res.rootWidth !== undefined) out.width = res.rootWidth
  if (res.rootHeight !== undefined) out.height = res.rootHeight
  out.data = res.data
  if (res.projections.length) out.projections = res.projections
  if (res.projectionComp) FRAG_PROJECTION.set(out, res.projectionComp)
  if (res.signals.length) out.signals = res.signals
  if (res.selection) SEL_PARTS.set(out, res.selection)
  out.layout = compositeLayout(spec, { align: 'all', columns })
  out.marks = res.marks
  out.scales = res.scales
  if (res.legends.length) out.legends = res.legends
  rootChrome(out, spec)
  return out
}

// --- channel parsing ---------------------------------------------------------

/** The data types a channel definition can have (schema.ts refuses any other spelling before the compiler reads it). */
const DATA_TYPES: ReadonlySet<string> = new Set(['quantitative', 'ordinal', 'nominal', 'temporal', 'geojson'])

/** vega-lite `autoMaxBins` (bin.ts): facets and the non-positional channels with a handful of values get 6 bins (4 for the dashes). */
function autoMaxBins(channel: string): number {
  switch (channel) {
    case 'row': case 'column': case 'size': case 'color': case 'fill': case 'stroke': case 'strokeWidth': case 'opacity': case 'fillOpacity': case 'strokeOpacity': case 'shape': return 6
    case 'strokeDash': return 4
    default: return 10
  }
}

/** The channels whose condition may be a datum: it reads the channel's scale (the other channels' scales are named after their paint or their legend). */
const DATUM_CONDITION_CHANNELS: ReadonlySet<string> = new Set(['color', 'fill', 'stroke', 'size', 'opacity', 'shape', 'strokeWidth', 'strokeDash'])

function parseChannel(channel: string, def: unknown): FieldDef | null {
  if (def == null) return null
  if (Array.isArray(def)) throw new VLCompileError(`channel arrays not supported: ${channel}`)
  const raw = def as ChannelDef
  const common = {
    axis: raw.axis === null ? null : isObject(raw.axis) ? (raw.axis as Record<string, unknown>) : undefined,
    scale: isObject(raw.scale) ? (raw.scale as Record<string, unknown>) : undefined,
    legend: raw.legend === null ? null : isObject(raw.legend) ? (raw.legend as Record<string, unknown>) : undefined,
    title: raw.title,
    raw,
  }
  if (raw.field === undefined && raw.datum === undefined && raw.aggregate !== 'count' && raw.condition !== undefined) {
    // a channel whose only field is conditional (color: {condition: {test, field}, value}):
    // the conditional field drives the channel's scale and legend
    const conds = (Array.isArray(raw.condition) ? raw.condition : [raw.condition]) as ChannelDef[]
    const withField = conds.filter((c) => c.field !== undefined || (c.datum !== undefined && DATUM_CONDITION_CHANNELS.has(channel)) || (c.aggregate === 'count' && c.value === undefined))
    if (withField.length > 1) throw new VLCompileError(`encoding.${channel}.condition: only one conditional field per channel is supported`)
    if (withField.length === 1) {
      const { test: _t, ...rest } = withField[0] as ChannelDef & { test?: unknown }
      void _t
      const promoted = parseChannel(channel, rest)
      if (promoted) return { ...promoted, fromCondition: true, raw, conditionRaw: rest as Record<string, unknown> }
    }
    return null
  }
  if (raw.field === undefined && raw.datum !== undefined) {
    const d = raw.datum
    // (mark.ts getMarkGroup: the key of the marks is the field of the key channel; a datum there is no key, and what it holds is not read)
    if (channel === 'key' && isObject(d)) for (const k of Object.keys(d)) ignore(d, k, 'vega-lite keys the marks by the field of the key channel only')
    // (channeldef.ts initDatumDef: the type of a datum without one follows its value)
    return {
      channel,
      field: datumSentinel(channel),
      source: '',
      type: typeof raw.type === 'string' ? normalizeType(raw.type, raw, channel) : typeof d === 'number' ? 'quantitative' : isDateTimeValue(d) ? 'temporal' : 'nominal',
      datum: d,
      datumOnly: true,
      stack: false,
      ...common,
    }
  }
  if (raw.field === undefined) {
    if (raw.aggregate === 'count') {
      // count has no field: synthesise one for the pipeline
      return {
        channel,
        field: '__count',
        source: '__count',
        type: normalizeType(raw.type, raw, channel),
        aggregate: 'count',
        stack: raw.stack,
        bandPosition: raw.bandPosition as number | undefined,
        ...common,
      }
    }
    return null
  }
  if (typeof raw.field !== 'string') throw new VLCompileError(`encoding.${channel}.field must be a string, got ${JSON.stringify(raw.field)}`)
  const ff = flatField(raw.field)
  const type0 = normalizeType(raw.type, raw, channel)
  const tu = raw.timeUnit !== undefined ? normalizeTimeUnit(raw.timeUnit, `encoding.${channel}.timeUnit`) : undefined
  // argmax/argmin: {aggregate: {argmax: 'b'}} aggregates the whole row; the channel field is
  // read from the winning row (vega-lite: field `argmax_b["a"]`)
  let aggregate: string | undefined
  let argAgg: FieldDef['argAgg']
  let aggParam: number | undefined
  // (aggregate.ts isParameterizedAggregateDef: `{exponential: r}` / `{exponentialb: r}`, the op and its parameter, vega-lite 6.5)
  const paramOp = isObject(raw.aggregate) ? (['exponential', 'exponentialb'] as const).find((k) => k in (raw.aggregate as unknown as object)) : undefined
  if (paramOp !== undefined) {
    aggregate = paramOp
    aggParam = (raw.aggregate as unknown as Record<string, number>)[paramOp]
  } else if (isObject(raw.aggregate)) {
    const op = 'argmax' in raw.aggregate ? 'argmax' : 'argmin'
    const argSource = String((raw.aggregate as Record<string, unknown>)[op])
    aggregate = op
    argAgg = { op, arg: flatField(argSource).key, argSource, valuePath: raw.field }
  } else aggregate = raw.aggregate as string | undefined
  // count/distinct/valid/missing always emit a number regardless of the
  // source field type (vega-lite warns and uses quantitative) — this drives
  // the scale type and the toNumber cast.
  const type = aggregate != null && ['count', 'distinct', 'valid', 'missing'].includes(String(aggregate)) ? 'quantitative' : type0
  const bin = raw.bin === false ? undefined : raw.bin
  return {
    channel,
    field: ff.key,
    source: raw.field,
    ...(ff.expr !== undefined ? { flatExpr: ff.expr } : {}),
    type,
    aggregate,
    ...(argAgg ? { argAgg } : {}),
    ...(aggParam !== undefined ? { aggParam } : {}),
    bin,
    ...(bin ? { binParams: normalizeBin(bin, autoMaxBins(channel)) } : {}),
    ...(tu ? { timeUnit: tu.unit, tu } : {}),
    sort: normalizeSort(raw.sort),
    stack: raw.stack,
    bandPosition: raw.bandPosition as number | undefined,
    ...common,
  }
}

const SORT_BY_CHANNEL = new Set(['x', 'y', 'color', 'fill', 'stroke', 'strokeWidth', 'size', 'shape', 'fillOpacity', 'strokeOpacity', 'opacity', 'text'])

/** vega-lite normalizeFieldDef: "-y" / "x" channel strings become {encoding, order}. */
function normalizeSort(sort: unknown): unknown {
  if (typeof sort === 'string') {
    if (SORT_BY_CHANNEL.has(sort)) return { encoding: sort }
    if (sort.startsWith('-') && SORT_BY_CHANNEL.has(sort.slice(1))) return { encoding: sort.slice(1), order: 'descending' }
  }
  return sort
}

/** Placeholder field name carried by a datum-only def until the mark encode swaps it for the constant. */
const DATUM_PREFIX = '\u0000datum:'
function datumSentinel(channel: string): string {
  return `${DATUM_PREFIX}${channel}`
}

/**
 * valueref.ts valueRefForFieldOrDatumDef: the reference a datum is. A DateTime is the expression that builds the date, a signal or an
 * expression stays one, anything else is the value.
 */
function datumValueRef(datum: unknown): Record<string, unknown> {
  if (isDateTimeValue(datum)) return { signal: dateTimeToExpr(datum as Record<string, unknown>) }
  if (isObject(datum) && typeof datum.signal === 'string') return { signal: datum.signal }
  if (isObject(datum) && typeof datum.expr === 'string') return { signal: datum.expr }
  return { value: datum }
}

/** A datum as an expression: what `datumValueRef` refers to, written inline. */
function datumExpr(datum: unknown): string {
  const ref = datumValueRef(datum)
  return typeof ref.signal === 'string' ? ref.signal : JSON.stringify(ref.value)
}

/** scale/domain.ts convertDomainIfItIsDateTime for a datum: the domain a datum alone gives its scale. */
function datumDomain(def: FieldDef): unknown {
  // (mapDomainToSignals, vega-lite 6.5: a time is a list of one signal that gives it; `mergeDomains` writes it as a one-row data set
  // where it is joined to other domains)
  if (def.type === 'temporal' || def.timeUnit) return [{ signal: domainValueExpr(def.datum, def.type, def.timeUnit) }]
  return [def.datum]
}

/** Replace every `{scale, field: <datum sentinel>}` in an encode entry with `{scale, value: datum}` (in place). */
function patchDatumRefs(node: unknown, datums: Map<string, unknown>): void {
  if (Array.isArray(node)) { for (const x of node) patchDatumRefs(x, datums); return }
  if (!isObject(node)) return
  if (typeof node.field === 'string' && node.field.startsWith(DATUM_PREFIX)) {
    const ch = node.field.slice(DATUM_PREFIX.length)
    delete node.field
    Object.assign(node, datumValueRef(datums.get(ch)))
    return
  }
  for (const v of Object.values(node)) if (v !== null && typeof v === 'object') patchDatumRefs(v, datums)
}

/** Channels whose scale can have a legend (position channels have axes instead). */
const LEGEND_CHANNELS = new Set(['color', 'fill', 'stroke', 'size', 'shape', 'opacity', 'fillOpacity', 'strokeOpacity', 'strokeWidth', 'strokeDash', 'angle'])

/** vega-lite defaultTitleFormatter: config.fieldTitle ('verbal' | 'plain' | 'functional') and config.countTitle. */
function titleFromConfig(f: FieldDef, config: unknown): { autoTitle?: string } {
  const c = isObject(config) ? config : {}
  if (f.datumOnly || f.title !== undefined) return {}
  // (a count of records has no field of its own - `__count` is the compiler's name for the column - so a title made of the field is none
  // (plain) or names an undefined one (functional), as vega-lite's formatter does)
  const counted = f.aggregate === 'count' && f.source === '__count'
  if (c.fieldTitle === 'plain') return { autoTitle: counted ? '' : f.source }
  if (c.fieldTitle === 'functional') {
    if (f.argAgg) return { autoTitle: `${f.source} for ${f.argAgg.op}(${f.argAgg.argSource})` }
    const fn = f.aggregate ?? f.tu?.unit ?? (f.bin ? 'bin' : undefined)
    const field = counted ? 'undefined' : f.source
    return { autoTitle: fn ? `${fn.toUpperCase()}(${field})` : field }
  }
  return f.aggregate === 'count' && typeof c.countTitle === 'string' ? { autoTitle: c.countTitle } : {}
}

/**
 * vega-lite initFieldOrDatumDef: a custom `formatType` (any but "number" / "time") is honoured only when
 * `config.customFormatTypes` is true. Otherwise it is dropped WITH its `format` (warning "custom format type and
 * format for channel ... are dropped"): from the field def itself when it carries a format / formatType (text,
 * tooltip, href, description...), else from its axis or legend. A header's is kept.
 */
function dropUnallowedCustomFormat(def0: unknown, config: unknown): unknown {
  if (!isObject(def0)) return def0
  const cfg = isObject(config) ? (config as Record<string, unknown>) : undefined
  if (cfg?.customFormatTypes === true) return def0
  let def: Record<string, unknown> = def0
  if (Array.isArray(def.condition)) def = { ...def, condition: def.condition.map((c) => dropUnallowedCustomFormat(c, config)) }
  else if (isObject(def.condition)) def = { ...def, condition: dropUnallowedCustomFormat(def.condition, config) }
  if ('format' in def || 'formatType' in def) {
    if (!isCustomFormatType(def.formatType)) return def
    const rest: Record<string, unknown> = { ...def }
    delete rest.format
    delete rest.formatType
    return dropUnallowedCustomFormat(rest, config)
  }
  for (const guide of ['axis', 'legend'] as const) {
    const g = def[guide]
    if (!(guide in def) || !isObject(g)) continue
    if (!isCustomFormatType(g.formatType)) return def
    const rest: Record<string, unknown> = { ...g }
    delete rest.format
    delete rest.formatType
    return dropUnallowedCustomFormat({ ...def, [guide]: rest }, config)
  }
  return def
}

/** A secondary position channel that does not give its own type (x2 over a temporal x) is of its main channel's type: its field is a date too. */
function secondaryOfTemporal(f: FieldDef, fields: FieldDef[]): boolean {
  if (f.raw.type !== undefined) return false
  const main = SECONDARY_MAIN[f.channel]
  return main !== undefined && fields.some((g) => g.channel === main && g.type === 'temporal')
}
/** Parse every channel of an encoding into field defs (datum-only defs included, flagged). */
function parseEncodingFields(encoding: Record<string, unknown>, config?: unknown, markDef?: unknown): FieldDef[] {
  const fields: FieldDef[] = []
  // vega-lite parseLegend: `disable = legend !== undefined ? !legend : config.legend.disable`
  const legendCfg = isObject(config) && isObject(config.legend) ? (config.legend as Record<string, unknown>) : undefined
  const disableLegends = legendCfg?.disable === true
  for (const [channel, def] of Object.entries(encoding)) {
    // vega-lite drops the size of an image mark (it is incompatible)
    if (channel === 'size' && isObject(markDef) && markDef.$image) continue
    // encoding.ts markChannelCompatible (channel.ts supportMark): a channel a mark does not draw is dropped, with a warning
    {
      const markType = typeof markDef === 'string' ? markDef : isObject(markDef) ? markDef.type : undefined
      if (typeof markType === 'string' && !markChannelCompatible(encoding, channel, markType, isObject(markDef) && markDef.$image === true)) continue
    }
    // detail / order / tooltip accept a list of definitions
    for (const d0 of Array.isArray(def) ? def : [def]) {
      const d = dropUnallowedCustomFormat(d0, config)
      const f = parseChannel(channel, d)
      if (!f) continue
      const g = { ...(disableLegends && f.legend === undefined && !f.datumOnly && LEGEND_CHANNELS.has(f.channel) ? { ...f, legend: null } : f), ...titleFromConfig(f, config) }
      // (a secondary channel has no scale of its own to disable: it reads its main channel's, `scale: null` or not)
      const h = (isObject(d) && d.scale === null && g.field && SECONDARY_MAIN[channel] === undefined ? { ...g, noScale: true } : g) as FieldDef
      fields.push(h)
    }
  }
  // encoding.ts normalizeEncoding: a field nested inside a continuous position (one with no time unit to make bands of) has nothing to
  // be nested in: it is dropped, as if it had not been encoded
  for (let i = fields.length - 1; i >= 0; i--) {
    const off = fields[i]!
    if ((off.channel !== 'xOffset' && off.channel !== 'yOffset') || !off.field || off.datumOnly) continue
    const main = fields.find((m) => m.channel === (off.channel === 'xOffset' ? 'x' : 'y') && m.field && !m.datumOnly)
    if (main !== undefined && (main.type === 'quantitative' || main.type === 'temporal') && !main.tu) fields.splice(i, 1)
  }
  for (const f of fields) {
    if ((f.channel === 'x' || f.channel === 'y') && isObject(encoding[`${f.channel}2`]) && (encoding[`${f.channel}2`] as Record<string, unknown>).datum !== undefined) f.secondDatum = true
    if ((f.channel === 'x' || f.channel === 'y') && fields.some((o) => o.channel === `${f.channel}Offset` && o.field)) f.nestedOffset = true
    // a scale type the channel or the data cannot use is not the field's scale type: it has the one it would have had without asking
    const askedType = f.scale?.type
    if (askedType !== undefined) {
      if (!scaleTypeFits(f.channel, String(askedType), f.datumOnly ? undefined : f.type)) {
        const { type: dropped, ...rest } = f.scale!
        f.scale = rest
        f.requestedScaleType = String(dropped)
      }
    }
    // pre-binned data: the bins' ends are the secondary channel's field
    // (only on x and y: vega-lite reads a pre-binned longitude or latitude as the plain field it projects)
    if (isPrebinned(f) && (f.channel === 'x' || f.channel === 'y')) {
      // (a second channel the mark does not draw was dropped above: it says nothing about the bins; an aggregated one says it by its result)
      const second = fields.find((g) => g.channel === `${f.channel}2` && g.field && !g.datumOnly)
      if (second !== undefined) f.binParams = { ...f.binParams!, end: aggFieldName(second) }
    }
  }
  return fields
}

/**
 * vega-lite `getSort`: the mark's item order. The `order` channel sorts by its
 * fields (when the view is not stacked: there it orders the stack instead);
 * line/area/trail sort by their dimension channel's position.
 */
function markSort(spec: VLSpec, fields: FieldDef[], mark: string, orient: string): Record<string, unknown> | undefined {
  const enc = specEncodingOf(spec)
  const md = specMarkOf(spec)
  const orderRaw = enc.order
  if (isObject(orderRaw) && orderRaw.value !== undefined && (orderRaw.value === null || orderRaw.value === false)) return undefined
  // (mark.ts getSort: the mark def's `order` decides only where the encoding has no order channel, which sorts by its own fields)
  if (orderRaw !== undefined && isObject(spec.mark)) ignore(md, 'order', 'an order channel in the encoding sorts the marks; the mark def\'s `order` is read where there is none')
  if (orderRaw === undefined && (md.order === false || md.order === null)) return undefined
  const orderDefs = fields.filter((f) => f.channel === 'order' && f.field && !f.datumOnly && !f.fromCondition)
  // (a stack, cartesian or polar, is what an order field orders)
  const stacked = fields.some((f) => isStacked(f, mark, orient, fields)) || polarStackOf(fields, mark) !== undefined
  // (an order list that kept no field definition sorts by nothing: vega-lite's sortParams of an empty list)
  if ((orderDefs.length || Array.isArray(orderRaw)) && !stacked) {
    return { field: orderDefs.map((f) => dref(aggFieldName(f))), order: orderDefs.map((f) => (f.sort === 'descending' ? 'descending' : 'ascending')) }
  }
  if (mark === 'line' || mark === 'area' || mark === 'trail') {
    const dim = orient === 'horizontal' ? 'y' : 'x'
    if (notDatumOn(fields, dim) !== undefined) return { field: dim }
  }
  return undefined
}

/**
 * vega-lite `pathGroupingFields`: the fields that split a line/area/trail into one path each,
 * in encoding order (position, text/shape/angle/tooltip/href never group).
 */
function pathGroupingKeys(spec: VLSpec, fields: FieldDef[], mark: string): string[] {
  const enc = specEncodingOf(spec)
  const out: string[] = []
  const add = (n: string): void => {
    if (!out.includes(n)) out.push(n)
  }
  for (const ch of Object.keys(enc)) {
    const defs = fields.filter((f) => f.channel === ch && !f.datumOnly && f.field)
    switch (ch) {
      // (an offset groups nothing: vega-lite 6.5 no longer splits a line or an area by the field an offset is beside)
      // (a field of a condition is not a field definition of these channels: it groups nothing)
      case 'order':
        if (mark === 'line' || mark === 'trail') break
        for (const d of defs) if (!d.aggregate && !d.fromCondition) add(aggFieldName(d))
        break
      case 'detail': case 'key':
        for (const d of defs) if (!d.aggregate && !d.fromCondition) add(aggFieldName(d))
        break
      // (a trail's size is its width along the path, not a group)
      case 'size': case 'color': case 'fill': case 'stroke': case 'opacity': case 'fillOpacity': case 'strokeOpacity': case 'strokeDash': case 'strokeWidth': {
        if (ch === 'size' && mark === 'trail') break
        const d = defs[0]
        if (d && !d.aggregate) add(aggFieldName(d))
        break
      }
      default:
        break
    }
  }
  return out
}

/** vega-lite `defaultType` + `getFullName`: the field's type, inferred when absent. */
function normalizeType(t: unknown, def: ChannelDef, channel: string): string {
  if (typeof t === 'string') {
    if (!DATA_TYPES.has(t)) throw new VLCompileError(`encoding.${channel}.type: unknown type ${JSON.stringify(t)}`)
    return t
  }
  switch (channel) {
    case 'row': case 'column': case 'facet': case 'shape': case 'strokeDash':
      return 'nominal'
    case 'longitude': case 'latitude':
      return 'quantitative'
    case 'order':
      return 'ordinal'
  }
  if (Array.isArray(def.sort)) return 'ordinal'
  if (def.timeUnit) return 'temporal'
  if (def.bin || (def.aggregate && !isObject(def.aggregate))) return 'quantitative'
  const st = isObject(def.scale) ? (def.scale.type as string | undefined) : undefined
  if (st) {
    if (['linear', 'log', 'pow', 'sqrt', 'symlog', 'identity', 'sequential', 'quantile', 'quantize', 'threshold', 'bin-ordinal'].includes(st)) return 'quantitative'
    if (st === 'time' || st === 'utc') return 'temporal'
  }
  return 'nominal'
}

const isDiscreteType = (t: string) => t === 'nominal' || t === 'ordinal'
const isContinuousScaleType = (t: string) => t === 'linear' || t === 'log' || t === 'pow' || t === 'sqrt' || t === 'symlog' || t === 'time' || t === 'utc'

// --- config ------------------------------------------------------------------

/**
 * Vega-Lite resolves its config into Vega-level pieces (probed against
 * vl.compile): guide blocks (axis/axisX/axisY/axisBand/axisOrient, legend,
 * header, range) forward verbatim into the Vega config; config.mark forwards
 * as config.mark; per-mark-type blocks become config.style[type]; config.view
 * becomes the 'cell' style; config.title splits onto 'group-title' (color ->
 * fill) and 'group-subtitle' (align/baseline/limit); config.font seeds the
 * guide/title/text styles; config.scale applies straight to the scales; the
 * VL-only keys (invalid, filled, binSpacing, continuousBandSize, bandSize,
 * thickness, point, line, color, the view sizing props) are stripped.
 */
/**
 * config.ts stripAndRedirectConfig: the mark config properties that are Vega-Lite's own and never reach Vega (`color`, `filled`,
 * `invalid`, `order`, `radius2`, `theta2`, the time-unit band props), then the ones only some marks have (the bar and rect band sizes,
 * a tick's thickness, a line's point overlay, an area's line and point overlays).
 */
const VL_ONLY_MARK_KEYS = new Set(['color', 'filled', 'invalid', 'order', 'radius2', 'theta2', 'timeUnitBandSize', 'timeUnitBandPosition'])
const VL_ONLY_RECT_KEYS = ['binSpacing', 'continuousBandSize', 'discreteBandSize', 'minBandSize']
const VL_ONLY_MARK_SPECIFIC_KEYS: Readonly<Record<string, readonly string[]>> = {
  area: ['line', 'point'],
  bar: VL_ONLY_RECT_KEYS,
  rect: VL_ONLY_RECT_KEYS,
  line: ['point'],
  tick: ['bandSize', 'thickness', ...VL_ONLY_RECT_KEYS],
}
const VL_ONLY_LEGEND_KEYS = new Set(['gradientHorizontalMaxLength', 'gradientHorizontalMinLength', 'gradientVerticalMaxLength', 'gradientVerticalMinLength', 'unselectedOpacity'])
const VIEW_DROPPED_KEYS = new Set(['discreteWidth', 'discreteHeight', 'continuousWidth', 'continuousHeight', 'step'])
/** The primitive marks whose config block is redirected to `config.style[<mark>]` (vega-lite PRIMITIVE_MARKS). */
const MARK_TYPE_BLOCKS = ['bar', 'point', 'line', 'area', 'text', 'tick', 'rect', 'arc', 'rule', 'trail', 'circle', 'square', 'geoshape', 'image']

export function assembleConfig(spec: VLSpec): Record<string, unknown> | undefined {
  const user = userConfigOf(spec)
  if (!user) return undefined
  const out: Record<string, unknown> = {}
  const style = dict<Record<string, unknown>>()
  const strip = (block: Record<string, unknown>, mark?: string): Record<string, unknown> => {
    const own = mark === undefined ? undefined : VL_ONLY_MARK_SPECIFIC_KEYS[mark]
    return Object.fromEntries(Object.entries(block).filter(([k]) => !VL_ONLY_MARK_KEYS.has(k) && !(own?.includes(k) ?? false)))
  }
  for (const k of ['axis', 'axisX', 'axisY', 'axisBand', 'axisLeft', 'axisRight', 'axisTop', 'axisBottom', 'legend', 'header', 'headerRow', 'headerColumn', 'headerFacet', 'range']) {
    if (isObject(user[k])) out[k] = user[k]
  }
  // (guide.ts VL_ONLY_LEGEND_CONFIG: the legend's gradient lengths and the opacity of an unselected entry are Vega-Lite's own)
  if (isObject(user.legend)) {
    const legend = Object.fromEntries(Object.entries(user.legend).filter(([k]) => !VL_ONLY_LEGEND_KEYS.has(k)))
    if (Object.keys(legend).length) out.legend = legend
    else delete out.legend
  }
  for (const k of ['aria', 'fieldTitle', 'lineBreak']) if (user[k] !== undefined) out[k] = user[k]
  // (the chart's number and time locale is Vega's own config, passed through as vega-lite passes it)
  if (user.locale !== undefined) out.locale = user.locale
  if (isObject(user.mark)) {
    out.mark = strip(user.mark)
    // (an object tooltip is Vega-Lite's own: it says what the tooltip channel shows, and Vega has no such property)
    if (isObject((out.mark as Record<string, unknown>).tooltip)) delete (out.mark as Record<string, unknown>).tooltip
  }
  // (config.ts initConfig / stripAndRedirectConfig: a style is made of, in rising precedence, the font of `config.font`, the config block
  // of its mark type (or `view`, for `cell`), the user's own `config.style[name]`, and for the title the `config.title` redirected onto it;
  // each layer is merged into the one before, never replacing it)
  const put = (name: string, block: Record<string, unknown>): void => { style[name] = { ...style[name], ...block } }
  if (typeof user.font === 'string') {
    for (const name of ['guide-label', 'guide-title', 'group-title', 'group-subtitle', 'text']) put(name, { font: user.font })
  }
  const userStyle = isObject(user.style) ? user.style : {}
  for (const t of MARK_TYPE_BLOCKS) {
    if (isObject(user[t])) style[t] = { ...strip(user[t] as Record<string, unknown>, t), ...style[t] }
  }
  if (isObject(user.view)) {
    style.cell = { ...Object.fromEntries(Object.entries(user.view).filter(([k]) => !VIEW_DROPPED_KEYS.has(k))), ...style.cell }
  }
  // the user's own named styles (markDef.style) travel in config.style as written, over what the config blocks made
  for (const [name, block] of Object.entries(userStyle)) if (isObject(block)) put(name, block)
  if (isObject(user.title)) {
    // (extractTitleConfig: the anchor, frame, offset, orient, angle and limit are the title's own, not a style; the subtitle's properties
    // stay in config.title, which Vega reads for the subtitle; a title's colour is its fill; align, baseline, dx, dy and the limit also style the subtitle)
    const NOT_STYLE = new Set(['anchor', 'frame', 'offset', 'orient', 'angle', 'limit', 'subtitleColor', 'subtitleFont', 'subtitleFontSize', 'subtitleFontStyle', 'subtitleFontWeight', 'subtitleLineHeight', 'subtitlePadding'])
    const gt = dict()
    const gs = dict()
    const subtitle = dict()
    for (const [k, v] of Object.entries(user.title)) {
      if (k.startsWith('subtitle') && NOT_STYLE.has(k)) { if (v) subtitle[k] = v; continue }
      if (NOT_STYLE.has(k)) continue
      if (k === 'color') { if (v) gt.fill = v } else gt[k] = v
    }
    for (const k of ['align', 'baseline', 'dx', 'dy', 'limit']) if ((user.title as Record<string, unknown>)[k] !== undefined) gs[k] = (user.title as Record<string, unknown>)[k]
    if (Object.keys(gt).length) put('group-title', gt)
    if (Object.keys(gs).length) put('group-subtitle', gs)
    if (Object.keys(subtitle).length) out.title = subtitle
  }
  if (Object.keys(style).length) out.style = style
  return Object.keys(out).length ? out : undefined
}

/**
 * Apply config.scale to the compiled scales (scale/parse.ts parseUnitScaleProperty): `config.scale` gives the default of every scale
 * property that has no rule of its own (clamp and round), as it is written - a `{expr}` stays one, it is not a flag. What has a rule (zero,
 * nice, padding, reverse, ...) reads the config where the rule says, as the scale is made.
 */
function applyScaleConfig(scales: ScaleSpec[], user: Record<string, unknown> | undefined): void {
  const sc = isObject(user?.scale) ? (user!.scale as Record<string, unknown>) : undefined
  if (!sc) return
  for (const s of scales) {
    for (const k of ['clamp', 'round']) {
      if (sc[k] !== undefined && s[k] === undefined && scalePropApplies(s.name, String(s.type), k)) s[k] = sc[k]
    }
  }
}

// --- titles ------------------------------------------------------------------

export function channelTitle(def: FieldDef): unknown {
  // (a datum has no default title; its own, if it has one, is the guide's)
  if (def.datumOnly) return def.title
  if (def.title !== undefined) return def.title
  if (def.autoTitle !== undefined) return def.autoTitle
  if (def.aggregate === 'count') return 'Count of Records'
  if (def.argAgg) return `${def.source} for ${def.argAgg.op === 'argmax' ? 'max' : 'min'} ${def.argAgg.argSource}`
  if (def.bin && !isPrebinned(def)) return `${def.source} (binned)`
  if (def.tu && !def.tu.binned) return `${def.source} (${getTimeUnitParts(def.tu.unit).join('-')})`
  if (def.aggregate) {
    const op = def.aggregate
    const label = op.charAt(0).toUpperCase() + op.slice(1)
    return `${label} of ${def.source}`
  }
  return def.source
}

// --- data pipeline -----------------------------------------------------------

interface DataPipeline {
  sourceName: string
  transforms: Record<string, unknown>[]
  /** type-cast formulas only (shared across layers in layered compilation) */
  casts: Record<string, unknown>[]
  /** everything after the casts (bin/theta/user/aggregate/stack pipelines) */
  pipeline: Record<string, unknown>[]
  /** the name of the final derived dataset */
  dataName: string
  seriesFields: FieldDef[]
  /** `pipeline` entries before this index form the raw (pre-aggregate) table */
  rawLen: number
  /** some scale domain sorts by a field/array and so needs the raw table */
  usesRawDomain: boolean
  /** the scales read the rows before / after the invalid filter, the marks the others */
  invalidSplit?: InvalidScaleSplit
}

interface InvalidScaleSplit {
  kind: 'pre' | 'post'
  filter: Record<string, unknown>
}

/** Object and array sorts read the raw table; ascending/descending/null read the main one. */
function usesRawDomainSort(f: FieldDef): boolean {
  if (Array.isArray(f.sort)) return true
  return isObject(f.sort) && (f.sort.encoding !== undefined || f.sort.field !== undefined || f.sort.op !== undefined)
}

const NONPOSITION_ORDER = ['color', 'fill', 'stroke', 'time', 'opacity', 'fillOpacity', 'strokeOpacity', 'strokeWidth', 'strokeDash', 'size', 'angle', 'shape', 'order', 'text', 'detail', 'key', 'tooltip', 'href', 'url', 'description']

/**
 * vega-lite `stack()` stackBy: the unaggregated fields of the non-position channels
 * (tooltip excluded) that differ from the stack's dimension/offset fields, in vega-lite's
 * channel order.
 */
function stackByFields(fields: FieldDef[], dimensionChannel: 'x' | 'y', stackedField?: string): FieldDef[] {
  const offsetChannel = dimensionChannel === 'x' ? 'xOffset' : 'yOffset'
  // (stack.ts: the field of the stack's dimension and of its offset are the groups the stack restarts for - unless it is the stacked field itself)
  const groupFields = new Set(fields.filter((f) => (f.channel === dimensionChannel || f.channel === offsetChannel) && !f.datumOnly && f.field && aggFieldName(f) !== stackedField).map(aggFieldName))
  const out: FieldDef[] = []
  for (const ch of NONPOSITION_ORDER) {
    if (ch === 'tooltip') continue
    for (const f of fields) {
      if (f.channel !== ch || f.datumOnly || !f.field || f.aggregate || groupFields.has(aggFieldName(f)) || isSynthesizedOrder(f.raw)) continue
      out.push(f)
    }
  }
  return out
}

/** vega-lite's stack sort: the `order` channel when present, else the stack-by fields (descending for y, ascending otherwise). */
function stackSortParams(fields: FieldDef[], stackBy: FieldDef[], measureChannel: string, enc: Record<string, unknown> = {}): { field: string[]; order: string[] } {
  // (an order of field definitions is the stack's order; the field of a condition is not one)
  const orderDefs = fields.filter((f) => f.channel === 'order' && f.field && !f.datumOnly && !f.fromCondition)
  if (orderDefs.length) {
    return { field: orderDefs.map((f) => aggFieldName(f)), order: orderDefs.map((f) => (f.sort === 'descending' ? 'descending' : 'ascending')) }
  }
  // (stack.ts isOrderOnlyDef: an `order` def with only a `sort` gives the direction of the default stack order)
  const orderOnly = isObject(enc.order) && enc.order.field === undefined && (enc.order.sort === 'ascending' || enc.order.sort === 'descending') ? enc.order.sort : undefined
  const dflt = orderOnly ?? (measureChannel === 'y' ? 'descending' : 'ascending')
  const seen = new Set<string>()
  const names = stackBy.map((f) => aggFieldName(f)).filter((n) => (seen.has(n) ? false : (seen.add(n), true)))
  return { field: names, order: names.map(() => dflt) }
}

/** The index column holding a sort array's position (vega-lite: `<channel>_<field>_sort_index`). */
function sortIndexName(f: FieldDef): string {
  return genName(f.channel, `${aggFieldName(f)}_sort_index`)
}

/**
 * Split a unit's pipeline into raw + main datasets when a scale domain needs
 * the raw table (sort by field/array) and stages follow it; otherwise one dataset.
 */
function pipelineDatasets(p: DataPipeline, sourceName: string, srcOfCasts: string, ctx: CompileCtx, startIndex: number): { datasets: Record<string, unknown>[]; dataName: string; rawName: string; next: number } {
  const all = [...p.casts, ...p.pipeline]
  if (!all.length) return { datasets: [], dataName: srcOfCasts, rawName: srcOfCasts, next: startIndex }
  const rawTransforms = [...p.casts, ...p.pipeline.slice(0, p.rawLen)]
  if (p.usesRawDomain && p.pipeline.length > p.rawLen && rawTransforms.length === 0) {
    // the raw table IS the source: no separate raw dataset
    const name = ctx.dn(startIndex)
    return { datasets: [{ name, source: sourceName, transform: p.pipeline }], dataName: name, rawName: srcOfCasts, next: startIndex + 1 }
  }
  if (p.usesRawDomain && p.pipeline.length > p.rawLen) {
    const rawName = ctx.dn(startIndex)
    const mainName = ctx.dn(startIndex + 1)
    return {
      datasets: [
        { name: rawName, source: sourceName, transform: [...p.casts, ...p.pipeline.slice(0, p.rawLen)] },
        { name: mainName, source: rawName, transform: p.pipeline.slice(p.rawLen) },
      ],
      dataName: mainName,
      rawName,
      next: startIndex + 2,
    }
  }
  const name = ctx.dn(startIndex)
  return { datasets: [{ name, source: sourceName, transform: all }], dataName: name, rawName: name, next: startIndex + 1 }
}

/**
 * Per-compile state shared by every view of one spec: lookup source datasets
 * (named by content, so identical sources dedupe) and the spec's named
 * `datasets`.
 */
interface CompileCtx extends TransformContext {
  /** Extra top-level datasets generated while translating (lookup sources). */
  lookups: Map<string, Record<string, unknown>>
  /** `datasets` of the top-level spec (name -> rows). */
  datasets: Record<string, unknown>
  /** Generated derived-dataset name `<prefix>_<i>`; never collides with a user dataset name. */
  dn(i: number): string
  /**
   * The name of the next unnamed source dataset (`source_<n>`). Vega-lite numbers its sources in the order the views are parsed, a
   * parent's before its children's, across the whole spec - so a source never takes a name an earlier one has.
   */
  takeSource(): string
  /** A generated one-off dataset name (`row_domain`, ...), de-collided from user names. */
  fresh(base: string): string
  /** The dataset names the user's spec declares or references (a source of one of these names is the user's, not this compiler's). */
  userDataNames: ReadonlySet<string>
  /** The selection components of the spec, by (sanitized) parameter name. */
  selections: Map<string, Selection>
  /** The selections of views compiled in an earlier pass: a predicate may name a selection a later view declares. */
  forwardSelections?: ReadonlyMap<string, Selection>
  /** The parameter names a predicate asked for that no earlier view declared as a selection. */
  selectionMisses: Set<string>
  /** Some selection projects `_vgsid_`: every pipeline starts with an identifier transform. */
  selectionIds: boolean
  /** Lookups from a selection: the dataset (unit data filtered by the selection) each one reads, by param. */
  selectionLookups: Map<string, { name: string }>
  /**
   * Some unit of the spec declares a selection (after the parameters of compositions are pushed down). Every unit's marks then
   * carry the `interactive` flag (vega-lite: the selections of a view are those of all its units, whichever one asks).
   */
  anySelection: boolean
  /** How many of the first transforms of the view being compiled were written on the facet around it (and not in its `spec`). */
  facetTransformCount: number
  /** The config the user wrote (the rewrites of a repeat's cells read the mark configs that the compiled spec no longer carries). */
  userConfig?: Record<string, unknown>
  /** The unit whose pipeline is being built. */
  currentUnit?: VLSpec
  /** The view being compiled is the child of a facet that is itself inside a facet: its pipeline stays inside the innermost cell. */
  inNestedFacet?: boolean
  /** The prefixes (`outer_`) of the views the user named inside the one being compiled: they name themselves, and nothing renames them after. */
  namedPrefixes: string[]
  /** The name of the repeated view being compiled (`child__row_g`): a repeat inside it puts its own children's names after it. */
  repeatPrefix: string
  /** vega-lite's `model.name` of the view being compiled ('' at the root): `concat_0`, `child`, `concat_1_child__column_a`. */
  modelName: string
  /** How many concat / facet / repeat views enclose the view being compiled (a unit inside one declares its signals in a group). */
  compositeDepth: number
  /** The facet channels around the view being compiled, outermost first: a unit's name carries its cell's (vega-lite `unitName`). */
  facetFields: ReadonlyArray<{ channel: string; field: string }>
}

/** The name of a child view: its parent's, then its own (vega-lite `model.getName`, which joins with `_`). */
const childModelName = (parent: string, own: string): string => (parent ? `${parent}_${own}` : own)

/**
 * Compile `child` as the view named `own` inside the one being compiled (a concat child, a facet's cell, a repeated view). A repeated view
 * is named by its repeat alone (`repeated`), and the repeats inside it name their views after it.
 */
function inChildView<T>(ctx: CompileCtx, own: string, facetFields: ReadonlyArray<{ channel: string; field: string }>, composite: boolean, f: () => T, repeated?: string, named?: string): T {
  const saved = { modelName: ctx.modelName, compositeDepth: ctx.compositeDepth, facetFields: ctx.facetFields, repeatPrefix: ctx.repeatPrefix }
  ctx.modelName = repeated ?? named ?? childModelName(ctx.modelName, own)
  if (repeated !== undefined) ctx.repeatPrefix = repeated
  if (composite) ctx.compositeDepth++
  ctx.facetFields = [...ctx.facetFields, ...facetFields]
  try {
    return f()
  } finally {
    ctx.modelName = saved.modelName
    ctx.compositeDepth = saved.compositeDepth
    ctx.facetFields = saved.facetFields
    ctx.repeatPrefix = saved.repeatPrefix
  }
}

/** Every dataset name the user's spec declares or references (declared names are never renamed). */
function userDatasetNames(top: VLSpec): Set<string> {
  const names = new Set<string>()
  const visit = (n: unknown): void => {
    if (Array.isArray(n)) { n.forEach(visit); return }
    if (!isObject(n)) return
    if (isObject(n.data) && typeof n.data.name === 'string') names.add(n.data.name)
    if (isObject(n.from) && isObject(n.from.data) && typeof n.from.data.name === 'string') names.add(n.from.data.name)
    for (const k of Object.keys(n)) {
      const v = n[k]
      if ((k !== 'data' || isObject(v)) && !isRows(v)) visit(v)
    }
  }
  visit(top)
  if (isObject(top.datasets)) for (const k of Object.keys(top.datasets)) names.add(k)
  return names
}

/** Does a view or a lookup of the spec name the dataset `name`? */
function referencedDataset(top: VLSpec, name: string): boolean {
  let found = false
  peek(() => {
    const visit = (n: unknown): void => {
      if (found || n === null || typeof n !== 'object' || isRows(n)) return
      if (Array.isArray(n)) { n.forEach(visit); return }
      const o = n as Record<string, unknown>
      if (isObject(o.data) && o.data.name === name) { found = true; return }
      for (const [k, v] of Object.entries(o)) if (k !== 'datasets' && k !== 'config') visit(v)
    }
    visit(top)
  })
  return found
}

function hashString(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

/** Whether any unit (or layer) in the spec tree declares a selection parameter. */
function hasSelectionParams(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(hasSelectionParams)
  if (!isObject(node)) return false
  // (a composite mark takes no selection: its parameters are dropped when it is normalized)
  if (Array.isArray(node.params) && node.params.some((p) => isObject(p) && p.select !== undefined && (compositeMarkOf(node) === undefined || isGiven(p)))) return true
  for (const k of ['layer', 'hconcat', 'vconcat', 'concat']) if (hasSelectionParams(node[k])) return true
  return isObject(node.spec) && hasSelectionParams(node.spec)
}

function makeCtx(top: VLSpec): CompileCtx {
  const lookups = new Map<string, Record<string, unknown>>()
  const datasets = isObject(top.datasets) ? (top.datasets as Record<string, unknown>) : {}
  const userNames = peek(() => userDatasetNames(top))
  const prefixFree = (base: string): string => {
    // grow a leading-underscore prefix until no user dataset name starts with `<prefix>_`
    let p = base
    while ([...userNames].some((n) => n.startsWith(`${p}_`))) p = `_${p}`
    return p
  }
  const dataPrefix = prefixFree('data')
  const sourcePrefix = prefixFree('source')
  let sourceCount = 0
  const ctx: CompileCtx = {
    lookups,
    datasets,
    selections: new Map(),
    selectionMisses: new Set(),
    facetTransformCount: 0,
    selectionIds: false,
    anySelection: peek(() => hasSelectionParams(top)),
    modelName: '',
    repeatPrefix: '',
    namedPrefixes: [],
    compositeDepth: 0,
    facetFields: [],
    dn: (i) => `${dataPrefix}_${i}`,
    userDataNames: userNames,
    takeSource: () => `${sourcePrefix}_${sourceCount++}`,
    fresh: (base) => {
      let n = base
      while (userNames.has(n)) n = `${n}_`
      return n
    },
    addLookupSource(def: Record<string, unknown>): string {
      const entry = dataSource(def, datasets)
      // a NAMED source keeps its name (hosts key data on it; a bare name is the
      // host-supplied or main dataset of that name); an anonymous one is named by content
      const name = typeof entry.name === 'string' ? entry.name : `lookup_${hashString(jsonWithRows(entry))}`
      const have = lookups.get(name)
      const next: Record<string, unknown> = { ...entry, name }
      if (have && !sameJson(have, next) && (have.values !== undefined || have.url !== undefined) && (next.values !== undefined || next.url !== undefined)) {
        throw new VLCompileError(`two lookups declare different data under the name "${name}"`)
      }
      if (!have || (have.values === undefined && have.url === undefined)) lookups.set(name, next)
      return name
    },
    selectionLookups: new Map(),
  }
  ctx.selectionTest = selectionTester(ctx)
  ctx.selectionTimeUnits = (param) => ctx.selections.get(varName(param))?.fields.timeUnits ?? []
  ctx.parameterSpan = (extent) => binSpanExpr(ctx, { extent })
  ctx.addSelectionLookup = (param) => {
    const cmpt = ctx.selections.get(varName(param))
    if (!cmpt) throw new VLCompileError(`cannot look up the variable parameter "${param}": only a selection parameter can be a lookup source`)
    if (ctx.currentUnit && UNIT_SEL.get(ctx.currentUnit)?.cmpts[cmpt.name]) {
      throw new VLCompileError(`cannot look up the selection "${param}" in the unit that declares it: use a selection of another layer`)
    }
    let have = ctx.selectionLookups.get(cmpt.name)
    if (!have) ctx.selectionLookups.set(cmpt.name, (have = { name: ctx.fresh(`lookup_${cmpt.name}`) }))
    return have.name
  }
  return ctx
}

/** A Vega data entry for a VL `data` object (values/url/name + format), resolving named `datasets`. */
function dataSource(data: Record<string, unknown>, datasets: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  // data generators (vega-lite SourceNode / GraticuleNode): the sphere is one GeoJSON row, a graticule a transform
  if (data.sphere !== undefined) return { ...(typeof data.name === 'string' ? { name: data.name } : {}), values: [{ type: 'Sphere' }] }
  // (compile/data/sequence.ts: the generated rows are the source itself)
  if (data.sequence !== undefined) return { ...(typeof data.name === 'string' ? { name: data.name } : {}), transform: [{ type: 'sequence', ...(data.sequence as Record<string, unknown>) }] }
  if (data.graticule !== undefined) {
    return { ...(typeof data.name === 'string' ? { name: data.name } : {}), transform: [{ type: 'graticule', ...(isObject(data.graticule) ? data.graticule : {}) }] }
  }
  for (const [k, v] of Object.entries(data)) out[k] = v
  // (data/formatparse.ts: a null parse, or a null for a field, is "do not parse": Vega is given no parse for it)
  if (isObject(data.format) && data.format.parse !== undefined) {
    const { parse, ...format } = data.format as Record<string, unknown>
    const kept = isObject(parse) ? Object.fromEntries(Object.entries(parse).filter(([, v]) => v !== null)) : undefined
    out.format = kept !== undefined && Object.keys(kept).length ? { ...format, parse: kept } : format
  }
  // compile/data/source.ts: a URL's format type is the file's extension (json, csv, tsv, dsv, topojson; json for any other); Vega reads
  // json when it is not told, so a csv file would not load
  if (typeof data.url === 'string') {
    const format: Record<string, unknown> = isObject(out.format) ? { ...(out.format as Record<string, unknown>) } : {}
    if (!format.type) {
      const ext = /(?:\.([^.]+))?$/.exec(data.url)![1]
      format.type = ext !== undefined && ['json', 'csv', 'tsv', 'dsv', 'topojson'].includes(ext) ? ext : 'json'
    }
    out.format = format
  }
  // (a named dataset: its entry, rows, a CSV text or a JSON object, is the data's values, as vega-lite's datasets are)
  if (typeof data.name === 'string' && data.values === undefined && data.url === undefined && datasets[data.name] !== undefined) {
    out.values = datasets[data.name]
  }
  return out
}

/** The user field paths a unit's encoding references (field, sort.field, condition fields, argmax args). */
function referencedPaths(encoding: unknown): string[] {
  const out = new Set<string>()
  const visit = (def: unknown): void => {
    if (Array.isArray(def)) { def.forEach(visit); return }
    if (!isObject(def)) return
    if (typeof def.field === 'string') out.add(def.field)
    if (isObject(def.aggregate)) for (const v of Object.values(def.aggregate)) if (typeof v === 'string') out.add(v)
    if (isObject(def.sort) && typeof def.sort.field === 'string') out.add(def.sort.field)
    if (def.condition !== undefined) visit(def.condition)
  }
  if (isObject(encoding)) for (const def of Object.values(encoding)) visit(def)
  return [...out]
}

/** Transform objects that came from the user's `transform` array (not the encoding). */
const USER_TRANSFORMS = new WeakSet<object>()
/** The user transforms written on a facet itself (they run once, before the cells), as opposed to the ones inside its `spec`. */
const FACET_LEVEL_TRANSFORMS = new WeakSet<object>()
/** A transform below a facet, and the groupby it had before the facet's fields were added to it. */
const WITHOUT_FACET_KEYS = new WeakMap<object, unknown[]>()
/** The transforms of a layer's leaf declared on the root of the layer tree (or on a facet around it): above the fork into the layers. */
const ABOVE_LAYERS_TRANSFORMS = new WeakSet<object>()

/**
 * The flat copies of nested fields (`casts`, one under the key the compiler reads and one under the joined path) next to the parses of the
 * pipeline (`toNumber(path)` written under the joined path): the parse is what both copies hold in vega-lite, which keeps one.
 */
function foldJoinedParses(casts: Record<string, unknown>[], pipeline: Record<string, unknown>[]): void {
  for (const parse of pipeline) {
    if (parse.type !== 'formula' || typeof parse.expr !== 'string' || typeof parse.as !== 'string') continue
    const m = /^(toNumber|toDate|toString)\((.*)\)$/s.exec(parse.expr)
    if (m === null) continue
    const guarded = m[2]!
    // (only a nested path has a guarded read: `datum["o"] && datum["o"]["v"]`)
    if (!guarded.includes(' && ')) continue
    const own = casts.findIndex((c) => c.type === 'formula' && c.expr === guarded && c.as === parse.as)
    if (own < 0) continue
    casts.splice(own, 1)
    for (const c of casts) if (c.type === 'formula' && c.expr === guarded) c.expr = parse.expr
  }
}

function buildData(spec: VLSpec, allFields: FieldDef[], mark: string, orient: string, castDoneIn: Set<string> | undefined, ctx: CompileCtx): DataPipeline {
  // datum-only defs read no data
  const fields = allFields.filter((f) => !f.datumOnly)
  let seriesFields: FieldDef[] = []
  const source: Record<string, unknown> = isObject(spec.data) ? dataSource(spec.data, ctx.datasets) : {}
  const sourceName = (source.name as string) ?? 'source_0'
  source.name = sourceName
  const casts: Record<string, unknown>[] = []
  const pipeline: Record<string, unknown>[] = []
  const castDone = castDoneIn ?? new Set<string>()
  const scaleCfg = scaleConfigOf(spec)
  // default point selections identify each datum: the identifier is the first transform of the pipeline
  // (vega-lite IdentifierNode, kept by RemoveUnnecessaryIdentifierNodes when its parent is the source)
  if (ctx.selectionIds && !castDone.has('selection:id')) {
    castDone.add('selection:id')
    casts.push(identifierTransform())
  }
  const ownSelectionId = UNIT_SEL.get(spec)?.ownId === true

  const userTransforms = Array.isArray(spec.transform) ? (spec.transform as Record<string, unknown>[]) : []
  // fields a user transform produces are derived: vega-lite never re-parses them
  const derivedKeys = new Set<string>()
  let carriedNames: ReadonlySet<string> | undefined
  let madeTimeUnits: ReadonlySet<string> | undefined
  {
    const probe: TranslateState = { parsed: new Map() }
    translateTransforms(userTransforms, ctx, probe)
    for (const [k, v] of probe.parsed) if (v === 'derived') derivedKeys.add(k)
    carriedNames = probe.carried
    madeTimeUnits = probe.timeUnitOutputs
    // a sequence generator's rows are numbers already (sequence.ts producedFields)
    if (isObject(spec.data) && isObject(spec.data.sequence)) derivedKeys.add(typeof spec.data.sequence.as === 'string' ? spec.data.sequence.as : 'data')
  }
  // flatten nested/escaped source paths into the flat keys the rest of the
  // compiler reads (names.ts flatField); once per distinct key per source
  // (a path under a field a user transform produces - a flatten's output, say - can only be read once that transform has run: its
  // copy follows the transforms, as a parse node placed after them, and the copy is not parsed again)
  const lateFlat: Record<string, unknown>[] = []
  // (a name a transform of this unit produces is a flat key of its rows, whatever dots it has: `as: "m.x"` writes the row's key "m.x",
  // which a path `m.x` or `m\.x` reads, as vega-lite's flat copies do; data/parse.ts ParseNode never re-parses a produced field)
  const producedNames = new Set(derivedKeys)
  const lateDone = new Set<string>()
  const addFlat = (userPath: string): void => {
    const ff = flatField(userPath)
    if (ff.expr === undefined) return
    const pieces = splitAccessPath(userPath)
    const joined = pieces.join('.')
    const produced = producedNames.has(joined)
    if (produced || derivedKeys.has(pieces[0]!)) {
      // (the copy follows the transforms of THIS pipeline: a sibling layer's pipeline needs its own, so it is not kept in castDone)
      if (lateDone.has(ff.key)) return
      lateDone.add(ff.key)
      lateFlat.push({ type: 'formula', expr: produced ? `datum[${JSON.stringify(joined)}]` : ff.expr, as: ff.key })
      derivedKeys.add(ff.key)
      return
    }
    if (carriedNames?.has(joined) === true && !lateDone.has(ff.key)) {
      // (the group key an aggregate carries: read before it, and copied again after it)
      lateDone.add(ff.key)
      lateFlat.push({ type: 'formula', expr: `datum[${JSON.stringify(joined)}]`, as: ff.key })
    }
    if (castDone.has(`flat:${ff.key}`)) return
    castDone.add(`flat:${ff.key}`)
    casts.push({ type: 'formula', expr: ff.expr, as: ff.key })
    // vega-lite's flat copy of a nested path is named by the joined path (`o.v`), and expressions (a calculate, a composite mark's
    // fences) read it by that name: the rows carry it as well
    if (pieces.length > 1 && !castDone.has(`flat:${joined}`)) {
      castDone.add(`flat:${joined}`)
      casts.push({ type: 'formula', expr: ff.expr, as: joined })
    }
  }
  for (const f of fields) {
    if (f.flatExpr === undefined) continue
    addFlat(f.source)
    // (the rows carry the joined copy `o.v` of this field's path, as vega-lite's parse writes it: its text reads that column - unless an aggregate of
    // the encoding groups the rows by the compiler's own key, which is all the groups keep)
    const pieces = splitAccessPath(f.source)
    const joined = pieces.join('.')
    // (a name a transform of the unit produces, with a dot in it, is a column of the rows under that very name; so is an escaped one-piece source key, `a\\.b`, the rows' own `a.b`)
    if (!fields.some((g) => g.aggregate) && (producedNames.has(joined) || (pieces.length === 1 ? !derivedKeys.has(joined) && f.bin === undefined && f.timeUnit === undefined && f.type !== 'temporal' : castDone.has(`flat:${joined}`) && !derivedKeys.has(pieces[0]!)))) JOINED_COPY.add(f.raw)
  }
  for (const p of referencedPaths(spec.encoding)) addFlat(p)
  // (a point selection over `fields` tests the flat copy of each nested path, which vega-lite adds whether or not an encoding reads it)
  for (const param of selectionParamsOf(spec)) {
    const sel = isObject(param.select) ? param.select : undefined
    if (sel !== undefined && Array.isArray(sel.fields)) for (const f of sel.fields) if (typeof f === 'string' && f !== '_vgsid_' && splitAccessPath(f).length > 1) addFlat(f)
  }

  // type casts (formula) — the oracle emits them around impute/stack pipelines
  // (quantitative -> toNumber, temporal -> toDate)

  // binning: extent + bin transforms ahead of any aggregate
  const binFields = fields.filter((f) => f.bin)
  const binPipeline: Record<string, unknown>[] = []
  const binned = new Set<string>()
  for (const f of binFields) {
    const names = binNames(f.binParams!, f.field)
    // (two channels that bin one field the same way share the bins)
    if (!isPrebinned(f) && !binned.has(names.signal)) pushAll(binPipeline, binTransforms(f.binParams!, f.field, names, binSpanExpr(ctx, f.binParams!)))
    binned.add(names.signal)
  }

  const thetaDef = fieldDefOn(fields, 'theta')
  // stack.ts: an arc (or a label) stacks along theta or radius
  const polarStack = polarStackOf(allFields, mark)
  // channel roles shared by the pipeline stages below
  const yDef = fieldOn(fields, 'y')
  const xDef = fieldOn(fields, 'x')
  // (stack.ts potentialStackedChannel: the encoding decides which position is the measure of a stack, whatever the mark: an explicit
  // stack on a point mark names it as well as a bar's own orientation does; a mark that stacks nothing falls back to its orientation)
  const measureChannel = potentialStackChannel(mark, orient, fields) ?? (orient === 'vertical' ? 'y' : 'x')
  const dimensionChannel = measureChannel === 'y' ? 'x' : 'y'
  const measure = measureChannel === 'y' ? yDef : xDef

  // the oracle skips casts only in the discrete-dimension stack+filter pipeline
  const GENERATING = new Set(['regression', 'quantile', 'loess', 'kde', 'density'])
  const lastUser = userTransforms.length
    ? (userTransforms[userTransforms.length - 1] as Record<string, unknown>)
    : undefined
  const lastUserType = lastUser == null
    ? undefined
    : (lastUser.type as string | undefined) ?? (GENERATING.has(Object.keys(lastUser)[0] ?? '') ? Object.keys(lastUser)[0] : undefined)
  // a generating transform that ends the pipeline REPLACES the data feeding
  // the mark — vega-lite skips both the type casts and the invalid-value
  // filter in that case (e.g. {regression: y, on: x})
  const generatingEnd = lastUser != null && GENERATING.has(lastUserType ?? '')
    ? !(
        fields.some((f) => f.aggregate) ||
        (measure != null && isStacked(measure, mark, orient, allFields)) ||
        (mark === 'arc' && thetaDef != null)
      )
    : false
  const skipCasts = generatingEnd
  const castTypes = new Map<string, 'number' | 'date'>()
  // (data/formatparse.ts: an explicit `format.parse` decides for the fields it names - `null` for "do not parse" - and `parse: null`
  // turns the implicit parsing of the source off altogether)
  const explicitParse = isObject(spec.data) && isObject(spec.data.format) ? (spec.data.format as Record<string, unknown>).parse : undefined
  if (isObject(explicitParse)) for (const k of Object.keys(explicitParse)) castDone.add(flatField(k).key)
  // (data/parse.ts: the implicit parse of the encoding comes after the unit's transforms; a pivot makes columns of the values it reads
  // (pivot.ts producedFields is unknown, so none of them counts as derived), and a field of the encoding is one of them or passes
  // through it: with a pivot the parses follow the transforms, where vega-lite puts them, rather than the source)
  const pivots = userTransforms.some((t) => isObject(t) && peekKey(t, 'pivot') !== undefined)
  const parsesAfter: Record<string, unknown>[] = []
  const parses = pivots ? parsesAfter : casts
  // (each unit after its own pivot: what a layer beside it parsed at the shared source is not parsed here)
  const parsed = pivots ? new Set(castDone) : castDone
  if (!skipCasts && explicitParse !== null) {
    // a field carrying a timeUnit anywhere in the encoding casts as a date,
    // even if another channel declares it quantitative
    const timeUnitFields = new Set(fields.filter((f) => f.timeUnit).map((f) => f.field))
    for (const f of fields) {
      if (parsed.has(f.field)) continue
      parsed.add(f.field)
      if (f.argAgg || derivedKeys.has(f.field)) continue
      const declared = (f.raw as Record<string, unknown> | undefined)?.type
      // count/distinct/valid/missing over a nominal/ordinal field counts raw
      // values — vega-lite does not coerce the source column (only temporal
      // sources go through toNumber).
      // (a temporal field declared under one of them is coerced to quantitative with a warning, and then does cast to a number)
      if (f.aggregate != null && declared !== 'temporal' && ['count', 'distinct', 'valid', 'missing'].includes(String(f.aggregate))) continue
      if (timeUnitFields.has(f.field) || f.timeUnit || f.type === 'temporal' || secondaryOfTemporal(f, fields)) {
        // A temporal axis formatted as a number makes upstream skip the toDate
        // cast entirely (the time scale then gets raw strings and an invalid
        // domain — probed guide-axis-x-temporal-formatType-number).
        const cfgAll = specConfigOf(spec)
        const cfgA = isObject(cfgAll.axis) ? cfgAll.axis as Record<string, unknown> : undefined
        const cfgCh = isObject(cfgAll[f.channel === 'x' ? 'axisX' : 'axisY'])
          ? cfgAll[f.channel === 'x' ? 'axisX' : 'axisY'] as Record<string, unknown>
          : undefined
        const ownA = isObject((f.raw as Record<string, unknown> | undefined)?.axis)
          ? (f.raw as Record<string, unknown>).axis as Record<string, unknown>
          : undefined
        const axisFT = ownA?.formatType ?? cfgCh?.formatType ?? cfgA?.formatType
        if (axisFT !== 'number') {
          // a timeUnit implies a temporal cast even when the declared type is
          // quantitative (probed: size/timeUnit-year casts the source toDate)
          parses.push({ type: 'formula', expr: `toDate(${dref(f.field)})`, as: f.field })
          castTypes.set(f.field, 'date')
        }
      } else if (f.type === 'quantitative' && (f.aggregate === 'min' || f.aggregate === 'max')) {
        // (parse.ts getImplicitFromEncoding: a min or a max needs numbers to be right; every other quantitative field is read as the
        // data format gives it (after a pivot, the parse follows its transforms, as a14 has it) - an empty cell is not a number, and a count of strings is still a count)
        parses.push({ type: 'formula', expr: `toNumber(${dref(f.field)})`, as: f.field })
        castTypes.set(f.field, 'number')
      }
    }
    // (getImplicitFromEncoding: the quantitative dimension of a path mark is parsed as numbers, so that the path is sorted right - but not
    // when an `order` draws it, a connected scatterplot)
    if (isPathMark(mark) && isObject(spec.encoding) && spec.encoding.order == null) {
      const dim = fields.find((f) => f.channel === (orient === 'horizontal' ? 'y' : 'x') && f.field && f.type === 'quantitative')
      // (a count of records has no field: vega-lite keys its cast by the word `undefined`, a column of its own that nothing reads)
      const name = dim?.aggregate === 'count' && dim.source === '__count' ? 'undefined' : dim?.field
      if (dim && name !== undefined && !castTypes.has(name) && !(isObject(explicitParse) && Object.keys(explicitParse).some((k) => flatField(k).key === name)) && !derivedKeys.has(name)) {
        parses.push({ type: 'formula', expr: `toNumber(${dref(name)})`, as: name })
        castTypes.set(name, 'number')
      }
    }
  }
  // user transforms (calculate/filter/flatten/fold/window/...), translated
  // from their Vega-Lite forms (transforms.ts); implicit parses already
  // emitted above (the casts) are not repeated
  const st: TranslateState = { parsed: new Map(), ...(ownSelectionId ? { requiresSelectionId: true } : {}) }
  for (const [k, ty] of castTypes) st.parsed.set(k, ty)
  ctx.currentUnit = spec
  // (bin.ts getBinSignalName: a bin transform's signals are named after the model that declares it, a layer's name for a transform on a layer)
  const leafPath = LEAF_PATHS.get(spec)
  const depths = TRANSFORM_DEPTHS.get(spec)
  // (data/parse.ts: a unit whose parent is a layer takes the bins of its encoding BEFORE its own transforms, after its layers')
  const leafDepth = leafPath !== undefined && leafPath.length > 0 ? leafPath.length : undefined
  let ownStart = 0
  const userOut = userTransforms.flatMap((t, i) => {
    const out = translateTransforms([t], ctx, st)
    if (leafDepth !== undefined && (depths?.[i] ?? 0) < leafDepth) ownStart += out.length
    // (FacetModel.addDimensions reaches the aggregates inside the facet's `spec`; the transforms on the facet itself ran before the cells)
    if (i < ctx.facetTransformCount && !depths?.[i]) for (const o of out) FACET_LEVEL_TRANSFORMS.add(o)
    if (depths !== undefined && depths[i] === 0) for (const o of out) ABOVE_LAYERS_TRANSFORMS.add(o)
    const depth = depths?.[i]
    if (leafPath && depth) {
      const own = new Map<string, string>()
      for (const o of out) if ((o.type === 'bin' || o.type === 'extent') && typeof o.signal === 'string' && !PARAM_EXTENTS.has(o)) own.set(o.signal, `${leafPath.slice(0, depth).map((n) => `layer_${n}`).join('_')}_${o.signal}`)
      if (own.size) renameFragment(out, { signals: own, scales: new Map<string, string>() })
    }
    return out
  })
  ctx.currentUnit = undefined
  for (const t of userOut) USER_TRANSFORMS.add(t)
  if (leafDepth !== undefined) {
    // (vega-lite bins a field its own transforms make before they make it, and draws empty bins: refused, DECISIONS Q9)
    const ownTransforms = userTransforms.filter((_t, i) => (depths?.[i] ?? 0) >= leafDepth)
    if (ownTransforms.length && binFields.some((f) => !isPrebinned(f))) {
      const probe: TranslateState = { parsed: new Map() }
      peek(() => translateTransforms(ownTransforms, ctx, probe))
      const made = binFields.find((f) => !isPrebinned(f) && probe.parsed.get(f.field) === 'derived')
      if (made !== undefined) {
        throw new VLCompileError(`encoding.${made.channel}.bin: a layer that bins the field "${made.field}" its own \`transform\` makes is not supported: vega-lite 6.4.3 bins a layer's encoding before the layer's transforms run, so it bins a field that does not exist yet; make the field in the transform of the layer around it`)
      }
    }
    pushAll(pipeline, userOut.slice(0, ownStart))
    pushAll(pipeline, binPipeline)
    pushAll(pipeline, userOut.slice(ownStart))
  } else pushAll(pipeline, userOut)
  pushAll(pipeline, parsesAfter)
  pushAll(pipeline, lateFlat)
  // (the facet node of a facet inside a facet sits here: what the encoding adds is made inside the innermost cell)
  let userLen = pipeline.length

  // maps: the geojson (projection fit) and geopoint (longitude / latitude) transforms follow the
  // user's transforms and the implicit parses, ahead of bin / timeUnit / aggregate
  {
    const geo = GEO_UNITS.get(spec)
    if (geo) pushAll(pipeline, geoDataTransforms(spec, geo))
  }

  // binning (data/parse.ts: user transforms, geo, THEN bin, then timeUnit): the extent is taken over the filtered rows
  if (leafDepth === undefined) pushAll(pipeline, binPipeline)
  // (the bin a transform made and the bin a channel asks for - or two transforms' - are one bin node to vega-lite)
  userLen = mergeChainedBins(pipeline)(userLen)
  // a binned discrete field is named by its bin's text (data/bin.ts: `<bin>_range`)
  for (const f of binFields) {
    if (!binDiscrete(f)) continue
    const bn = binNames(f.binParams!, f.field)
    const rangeField = `${bn.start}_range`
    if (pipeline.some((t) => t.type === 'formula' && t.as === rangeField)) continue
    const dfn = defFormat(f)
    pipeline.push({ type: 'formula', expr: binFormatExpr(dref(bn.start), dref(bn.end), dfn.format, dfn.formatType, spec.config as never), as: rangeField })
  }

  // timeUnit: the timeunit transform floors each date to the unit
  const tuSeen = new Set<string>()
  for (const f of fields.filter((q) => q.tu && q.field)) {
    const as = timeUnitField(f)
    if (tuSeen.has(as)) {
      // (the same time unit of the same field on a second channel: made once, but a band position of this channel may still ask for
      // the offsetted start and end the first one did not need)
      const hasSecondaryAgain = fields.some((g) => g.channel === `${f.channel}2`)
      const again = (f.channel === 'x' || f.channel === 'y') && RECT_BASED_MARKS.has(mark) ? bandPositionOf(spec, mark, f, hasSecondaryAgain) : undefined
      // (timeunit.ts: one formula pair per channel that asks, in the order of the channels, the later one writing over the earlier in Vega;
      // a pair the same as one already there is the same node)
      if (again !== undefined && again !== 0.5) {
        for (const formula of offsettedRectFormulas(as, again, f.tu!)) {
          if (!pipeline.some((t) => t.type === 'formula' && t.as === formula.as && t.expr === formula.expr)) pipeline.push(formula)
        }
      }
      continue
    }
    tuSeen.add(as)
    // (optimizers.ts RemoveDuplicateTimeUnits: a time unit the transforms made already, under this name, is not made again)
    if (!f.tu!.binned && madeTimeUnits?.has(as) === true) continue
    // timeunit.ts TimeUnitNode (binned): the field is the start already; its end is made only for a rect-based mark or a band position
    const hasSecondary0 = fields.some((g) => g.channel === `${f.channel}2`)
    if (f.tu!.binned) {
      const rectBased = RECT_BASED_MARKS.has(mark)
      // (`!!bandPosition`: a band position of 0 is no reason to make the end)
      if (rectBased || !!bandPositionOf(spec, mark, f, hasSecondary0)) {
        pipeline.push({ type: 'formula', expr: binnedEndExpr(f.tu!, f.field), as: `${as}_end` })
      }
    } else {
      pipeline.push(timeUnitTransform(f.tu!, f.field, as))
    }
    // timeunit.ts offsetedRectFormulas: a rect-based mark's time unit that is not at the middle of its band (bandPosition)
    // reads start / end positions interpolated between the unit and the unit before it
    const hasSecondary = fields.some((g) => g.channel === `${f.channel}2`)
    const bp = (f.channel === 'x' || f.channel === 'y') && RECT_BASED_MARKS.has(mark) ? bandPositionOf(spec, mark, f, hasSecondary) : undefined
    if (bp !== undefined && bp !== 0.5) pushAll(pipeline, offsettedRectFormulas(as, bp, f.tu!))
  }

  // sort arrays: an index column (position in the user's list) that the scale
  // domain sorts by; values missing from the list sort last (vega-lite
  // calculate.ts parseAllForSortIndex)
  const sortIdxSeen = new Set<string>()
  for (const f of fields) {
    if (!Array.isArray(f.sort)) continue
    const name = sortIndexName(f)
    if (sortIdxSeen.has(name)) continue
    sortIdxSeen.add(name)
    const sortValues = f.sort as unknown[]
    const expr = sortValues
      .map((v, i) => `${predicateExpr({ field: f.source, ...(f.raw.timeUnit !== undefined ? { timeUnit: f.raw.timeUnit } : {}), equal: v })} ? ${i} : `)
      .join('') + sortValues.length
    pipeline.push({ type: 'formula', expr, as: name })
  }
  // everything above is the "raw" table that object/array sorts of a scale domain read
  const rawLen = pipeline.length

  const hasAggregate = fields.some((f) => f.aggregate)

  // the stack (and, for path marks over a continuous dimension, the impute that
  // zero-fills missing series) of a stacked measure; vega-lite runs it after the
  // aggregate when the measure is aggregated
  const stackTransforms = (m: FieldDef): Record<string, unknown>[] => {
    const out: Record<string, unknown>[] = []
    const dimDef = dimensionChannel === 'x' ? xDef : yDef
    const dimField = dimDef ? aggFieldName(dimDef) : undefined
    seriesFields = stackByFields(fields, dimensionChannel, aggFieldName(m))
    const stackField = aggFieldName(m)
    const midDim = dimDef !== undefined && usesBinMid(spec, dimDef, mark, fields)
    if (midDim) {
      const bn = binNames(dimDef!.binParams!, dimDef!.field)
      const start = JSON.stringify(bn.start)
      const end = JSON.stringify(isPrebinned(dimDef!) ? bn.start : bn.end)
      out.push({ type: 'formula', expr: `isValid(datum[${start}]) && isFinite(+datum[${start}]) ? ${dimDef!.bandPosition ?? 0.5}*datum[${start}]+${1 - (dimDef!.bandPosition ?? 0.5)}*datum[${end}] : datum[${start}]`, as: binMidName(dimDef!) })
    }
    const stackDim = midDim ? binMidName(dimDef!) : dimField
    const pathMark = mark === 'area' || mark === 'line' || mark === 'trail'
    // (stack.ts: a path mark's stack is imputed over its dimension, discrete or continuous)
    if (pathMark && stackDim !== undefined && stackDim !== stackField) {
      out.push({
        type: 'impute',
        field: stackField,
        groupby: seriesFields.map((f) => aggFieldName(f)),
        key: stackDim!,
        method: 'value',
        value: 0,
      })
    }
    // (stack.ts: an offset beside the dimension groups the stack too; a path mark's stack is imputed over it as well, a binned one read by its
    // middle -- what vega-lite 6.5 draws an area beside an offset by, since it no longer splits the area by the dimension)
    const offsetKeys = fields.filter((f) => f.channel === (dimensionChannel === 'x' ? 'xOffset' : 'yOffset')).map((f) => {
      if (!pathMark || !f.bin || isPrebinned(f) || f.binParams === undefined) return aggFieldName(f)
      const bn = binNames(f.binParams, f.field)
      out.push({ type: 'formula', expr: `isValid(datum[${JSON.stringify(bn.start)}]) && isFinite(+datum[${JSON.stringify(bn.start)}]) ? ${f.bandPosition ?? 0.5}*datum[${JSON.stringify(bn.start)}]+${1 - (f.bandPosition ?? 0.5)}*datum[${JSON.stringify(bn.end)}] : datum[${JSON.stringify(bn.start)}]`, as: binMidName(f) })
      return binMidName(f)
    })
    if (pathMark) {
      for (const key of offsetKeys) {
        if (key !== stackField && key !== stackDim) out.push({ type: 'impute', field: stackField, groupby: seriesFields.map((f) => aggFieldName(f)), key, method: 'value', value: 0 })
      }
    }
    out.push({
      type: 'stack',
      // (stack.ts: the stacked field is not a group of its own - a dimension or an offset that reads it stacks as one group)
      // (stack.ts: a binned dimension is grouped by both ends of its bin)
      groupby: [stackDim, ...(dimDef !== undefined && dimDef.bin && !midDim && !isPrebinned(dimDef) && dimDef.binParams !== undefined ? [binNames(dimDef.binParams, dimDef.field).end] : []), ...offsetKeys].filter((g) => g && g !== stackField),
      field: stackField,
      sort: stackSortParams(fields, seriesFields, measureChannel, specEncodingOf(spec)),
      as: [`${stackField}_start`, `${stackField}_end`],
      offset: measureStackOffset(m),
    })
    return out
  }
  // data/impute.ts makeFromEncoding: an `impute` on x or y (when both are fields) imputes the channel over the other one, per path group,
  // ahead of the stack
  const channelImpute: Record<string, unknown>[] = []
  if (xDef?.field && yDef?.field && !xDef.datumOnly && !yDef.datumOnly) {
    const imputed = xDef.raw.impute !== undefined ? xDef : yDef.raw.impute !== undefined ? yDef : undefined
    if (imputed) {
      const keyDef = imputed === xDef ? yDef : xDef
      const { method, value, frame, keyvals } = imputed.raw.impute as Record<string, unknown>
      const groupby = pathGroupingKeys(spec, fields, mark)
      pushAll(channelImpute, imputeTransforms({
        impute: imputed.field,
        key: keyDef.field,
        ...(method ? { method } : {}),
        ...(value !== undefined ? { value } : {}),
        ...(frame ? { frame } : {}),
        ...(keyvals !== undefined ? { keyvals } : {}),
        ...(groupby.length ? { groupby } : {}),
      }))
    }
  }
  const stackAfterAggregate = measure != null && isStacked(measure, mark, orient, allFields)

  // (aggregate.ts makeFromEncoding: only a field with an aggregate makes an aggregate node; binning alone groups nothing)
  if (hasAggregate) {
    const groupby: string[] = []
    const fieldsOut: Record<string, unknown>[] = []
    const argFlats: FieldDef[] = []
    let hasCount = false
    for (const f of fields) {
      if (f.bin) {
        // (a field binned two ways groups by both bins: the names carry the parameters)
        const bin = binNames(f.binParams!, f.field)
        groupby.push(bin.start, bin.end)
        if (binDiscrete(f)) groupby.push(`${bin.start}_range`)
        continue
      }
      if (f.aggregate) {
        if (f.aggregate === 'count') {
          hasCount = true
        } else if (f.argAgg) {
          fieldsOut.push({ op: f.argAgg.op, field: f.argAgg.arg, as: argObjName(f) })
          argFlats.push(f)
        } else {
          fieldsOut.push({ op: f.aggregate, field: f.field, as: aggregateAs(f), ...(f.aggParam !== undefined ? { param: f.aggParam } : {}) })
          // a scale over the unaggregated domain also needs the raw min and max
          if (SCALE_CHANNELS.includes(f.channel) && usesUnaggregatedDomain(f, scaleCfg)) {
            for (const op of ['min', 'max']) fieldsOut.push({ op, field: f.field, as: genName(op, f.field) })
          }
        }
      } else if (GEO_POSITION_CHANNELS.includes(f.channel as never)) {
        // a projected position groups by the geopoint transform's output (vega-lite aggregate.ts addDimension)
        const geo = GEO_UNITS.get(spec)
        if (geo) groupby.push(`${geo.prefix}${f.channel.startsWith('longitude') ? 'x' : 'y'}${f.channel.endsWith('2') ? '2' : ''}`)
      } else if (!f.bin && f.field) {
        // vega-lite groups by every non-aggregated field: the dimension,
        // color/detail, and any other channel's raw field (an aggregate on
        // one channel groups by the other channels — probed: x-aggregate
        // over a quantitative y groups by y)
        groupby.push(aggFieldName(f))
        // a time-unit band on a rect-based mark also spans to its end (vega-lite hasBandEnd)
        // (aggregate.ts addDimension: the end of the band when it has one, and the offsetted rect fields off its middle)
        const hasSecondary = fields.some((g) => g.channel === `${f.channel}2`)
        const bp = f.tu && f.type === 'temporal' ? bandPositionOf(spec, mark, f, hasSecondary) : undefined
        if (f.tu && f.type === 'temporal' && bp !== undefined) {
          groupby.push(`${aggFieldName(f)}_end`)
          if (RECT_BASED_MARKS.has(mark) && bp !== 0.5 && (f.channel === 'x' || f.channel === 'y')) groupby.push(`${aggFieldName(f)}_offsetted_rect_start`, `${aggFieldName(f)}_offsetted_rect_end`)
        }
      }
    }
    if (hasCount) fieldsOut.push({ op: 'count', as: '__count', field: null })
    // the same output produced twice (two channels sharing a measure) is computed once
    const seenAs = new Set<unknown>()
    const measures = fieldsOut.filter((o) => (seenAs.has(o.as) ? false : (seenAs.add(o.as), true)))
    const groupbyUniq = [...new Set(groupby)]
    if (measures.length || groupbyUniq.length) {
      // (data/aggregate.ts assemble: the parameters of the ops, `null` for an op that takes none, when one takes one)
      const params = measures.some((o) => o.param !== undefined) ? { aggregate_params: measures.map((o) => (o.param as number | undefined) ?? null) } : {}
      pipeline.push({ type: 'aggregate', groupby: groupbyUniq, ops: measures.map((o) => o.op), fields: measures.map((o) => o.field ?? null), as: measures.map((o) => o.as), ...params })
      if (ownSelectionId) pipeline.push(identifierTransform())
      pushAll(pipeline, channelImpute)
      if (stackAfterAggregate) pushAll(pipeline, stackTransforms(measure!))
      if (polarStack) pushAll(pipeline, polarStackTransforms(polarStack, fields, specEncodingOf(spec)))
      // argmax/argmin leave the winning ROW in the aggregate column; flatten
      // the channel's value out of it (vega-lite reads `argmax_b["a"]`)
      const argDone = new Set<string>()
      for (const f of argFlats) {
        const n = aggFieldName(f)
        if (argDone.has(n)) continue
        argDone.add(n)
        pipeline.push({ type: 'formula', expr: argValueExpr(f), as: n })
      }
    }
  } else if (measure && measure.type === 'quantitative' && !measure.bin && isStacked(measure, mark, orient, allFields)) {
    // stacked bar/area: continuous dimensions impute gaps; discrete ones filter
    pushAll(pipeline, channelImpute)
    pushAll(pipeline, stackTransforms(measure))
  } else {
    pushAll(pipeline, channelImpute)
    if (polarStack) pushAll(pipeline, polarStackTransforms(polarStack, fields, specEncodingOf(spec)))
  }

  // the invalid values the marks must not see (vega-lite FilterInvalidNode): skipped when a generating
  // transform replaces the data entirely
  let invalidSplit: InvalidScaleSplit | undefined
  {
    const invalid = invalidFilter(spec, fields, mark)
    if (invalid) pipeline.push(invalid)
    invalidSplit = invalidScaleSplit(spec, fields, mark, invalid)
  }

  // (a nested field vega-lite parses (a predicate over it, a time unit) is read, by everything, from the one copy it writes under the joined
  // path after the parse: the copy the encoding reads here is that parse too, and the unparsed copy of the joined path has no reader)
  if (castDoneIn === undefined) foldJoinedParses(casts, pipeline)
  const transforms = [...casts, ...pipeline]
  const dataName = transforms.length ? ctx.dn(0) : sourceName
  return { sourceName, transforms, casts, pipeline, dataName, seriesFields, rawLen: ctx.inNestedFacet ? userLen : rawLen, usesRawDomain: ctx.inNestedFacet === true || fields.some(usesRawDomainSort), ...(invalidSplit ? { invalidSplit } : {}) }
}

function aggregateAs(f: FieldDef): string {
  if (f.argAgg) return safeKey(`${argObjName(f)}_${f.field}`)
  return genName(String(f.aggregate), f.field)
}

/** The aggregate column holding the winning row of an argmax/argmin. */
function argObjName(f: FieldDef): string {
  return genName(f.argAgg!.op, f.argAgg!.arg)
}

/** Expression reading the channel's value out of the argmax/argmin winning row. */
function argValueExpr(f: FieldDef): string {
  return dref(argObjName(f)) + splitAccessPath(f.argAgg!.valuePath).map((p) => `[${JSON.stringify(p)}]`).join('')
}

/** The reference to a polar channel's second channel in the first one's scale; undefined when the unit does not encode one. */
function secondaryPolarRef(spec: VLSpec, fields: FieldDef[], channel: 'theta' | 'radius', bandScale: boolean, scaled: boolean): Record<string, unknown> | undefined {
  const def2 = ownFieldOn(fields, `${channel}2`)
  // (on a band scale a field sits in the middle of its band, as the first channel's does; with no scale of the first channel it is
  // read as it is)
  if (def2 !== undefined) return { ...(scaled ? { scale: channel } : {}), field: aggFieldName(def2), ...(bandScale ? { band: def2.bandPosition ?? 0.5 } : {}) }
  const written = isObject(spec.encoding) ? (spec.encoding as Record<string, unknown>)[`${channel}2`] : undefined
  return isObject(written) && 'value' in written ? { value: written.value } : undefined
}

/**
 * mark/arc.ts + position-rect.ts `rectPosition` for `radius` and `theta`: an arc is a rectangle in polar coordinates. A binned (or time unit)
 * channel spans its bin's end (outer radius, start angle) to its start; a discrete one sits at the start of its band and spans the band;
 * any other is positioned by its field, datum or constant - or, stacked, by its stack's end - and runs to its second channel, the mark
 * definition's inner radius / end angle, or the start of the scale (0 without one). With neither channel, the angles are the mark
 * definition's or the whole turn, and the radii the ones the arc branch gave.
 */
function polarRectPositions(update: Record<string, unknown>, spec: VLSpec, fields: FieldDef[], stack: PolarStack | undefined, markRef: (v: unknown) => Record<string, unknown>, innerFallback: unknown): void {
  const md = specMarkOf(spec)
  const enc = specEncodingOf(spec)
  for (const channel of ['radius', 'theta'] as const) {
    // (a field or a datum of the channel itself; the field of a condition places nothing: a position takes no condition)
    const def = ownFieldOn(fields, channel)
    const written = enc[channel]
    const near = channel === 'theta' ? 'startAngle' : 'outerRadius'
    const far = channel === 'theta' ? 'endAngle' : 'innerRadius'
    // (a channel without a scale, `scale: null`, is placed as a continuous one is; the field of a condition gives the channel a scale)
    const scaled = scaledFieldOn(fields, channel) !== undefined
    const discrete = def !== undefined && !def.noScale && isDiscreteType(def.type)
    const bandScale = discrete && (def!.scale?.type === undefined || def!.scale.type === 'band')
    const offsetValue = md[`${channel}Offset`]
    const offset = offsetValue ? offsetValue : undefined
    const withOffset = (ref: Record<string, unknown>): Record<string, unknown> => (offset === undefined ? ref : { ...ref, offset })
    // (position-range.ts pointPosition2OrSize: the far end is offset by the second channel's offset when the arc has a second channel,
    // in its encoding or its mark def, and by the channel's own otherwise; offset.ts gives no offset for an absent or zero one)
    const channel2 = `${channel}2`
    const hasSecond = peek(() => enc[channel2] !== undefined || md[channel2] !== undefined)
    const ignoreOffset2 = (why: string): void => ignore(md, `${channel2}Offset`, why)
    const farOffsetValue = hasSecond ? md[`${channel2}Offset`] : offsetValue
    if (!hasSecond) ignoreOffset2('with no second channel, vega-lite offsets the far end by the channel\'s own offset')
    const withFarOffset = (ref: Record<string, unknown>): Record<string, unknown> => (farOffsetValue ? { ...ref, offset: farOffsetValue } : ref)
    // the second channel (theta2, radius2), a field, a datum or a constant: where the arc ends, in the first channel's scale
    const second = secondaryPolarRef(spec, fields, channel, bandScale, scaled)
    // (position-range.ts pointOrRangePosition: the mark def's angle places an arc only when its encoding has no theta - a field, a
    // datum or a value; and its end angle only when nothing else ends it: no stack, no second channel, no band or bin of its own)
    const encodedTheta = channel === 'theta' && (def !== undefined || (isObject(written) && written.value !== undefined))
    if (encodedTheta) ignore(md, 'theta', 'the arc\'s theta channel places it')
    if (channel === 'theta' && (second !== undefined || (def !== undefined && (stack?.fieldChannel === channel || discrete || def.bin || def.tu)))) ignore(md, 'theta2', 'the stack, the second channel or the band of theta ends the arc')
    if (def !== undefined && !def.datumOnly && (def.bin || (def.tu && second === undefined)) && !discrete) {
      // rectBinPosition: the band size is 1 (a bin, a time unit), so the near key reads the far end of the band
      let start: string
      let end: string
      if (def.bin) {
        const names = binNames(def.binParams!, def.field)
        start = names.start
        end = isPrebinned(def) ? `${def.field}_end` : names.end
      } else {
        const base = timeUnitField(def)
        const rect = bandPositionOf(spec, 'arc', def, false) !== 0.5
        start = rect ? `${base}_offsetted_rect_start` : base
        end = rect ? `${base}_offsetted_rect_end` : `${base}_end`
      }
      // (position-rect.ts getBinSpacing: a polar channel's bin takes no offset)
      update[near] = { scale: channel, field: end }
      update[far] = { scale: channel, field: start }
      ignoreOffset2('vega-lite offsets no polar bin')
      continue
    }
    if (def !== undefined && discrete && second === undefined) {
      // positionAndSize: the start of the band, and the band's width on to its end
      const size = bandScale ? { signal: `bandwidth('${channel}')` } : { value: C.defaultStep }
      const sizeRef = offset === undefined ? size : { ...size, offset }
      update[near] = withOffset(fieldRef(channel, def))
      update[far] = { scale: channel, field: aggFieldName(def), offset: sizeRef }
      ignoreOffset2('a discrete polar channel spans its band from its own offset (position-rect.ts positionAndSize)')
      continue
    }
    // rangePosition: the channel (a field, a datum or a constant) is the near end, the second channel the far one; with neither, the
    // mark def's angles or radii, else the whole circle (2*PI) or the radius the arc branch gave (zeroOrMax), back to the start (zeroOrMin)
    if (def !== undefined) {
      const band = bandScale ? { band: def.bandPosition ?? 0.5 } : {}
      update[near] = withOffset(stack?.fieldChannel === channel ? stackedPolarRef(channel, stack, def.bandPosition) : { scale: channel, field: aggFieldName(def), ...band })
    } else if (isObject(written) && written.value !== undefined) {
      update[near] = withOffset(markRef(written.value))
    } else if (channel === 'theta') {
      update[near] = md.theta !== undefined ? markRef(md.theta) : { signal: '2*PI' }
    }
    if (def !== undefined && stack?.fieldChannel === channel) update[far] = withFarOffset({ scale: channel, field: `${stack.field}_start` })
    else if (second !== undefined) update[far] = withFarOffset(second)
    else if (channel === 'theta') {
      const given = def !== undefined ? (md.endAngle ?? md.theta2) : md.theta2
      update[far] = given !== undefined && given !== null ? markRef(given) : scaled ? zeroOrMinRef(channel) : { value: 0 }
    } else if (def !== undefined || (isObject(written) && written.value !== undefined)) {
      update[far] = innerFallback !== undefined && innerFallback !== null ? markRef(innerFallback) : scaled ? zeroOrMinRef(channel) : { value: 0 }
    }
  }
}

/**
 * position-point.ts `positionRef` + valueref.ts `interpolatedSignalRef` for the stacked channel of an arc or a label: the stack's end, or,
 * with a `bandPosition`, that fraction of the way from the stack's start to its end (0 is the start, 1 the end).
 */
function stackedPolarRef(channel: 'theta' | 'radius', stack: PolarStack, bandPosition: number | undefined): Record<string, unknown> {
  if (bandPosition === undefined || bandPosition === 1) return { scale: channel, field: `${stack.field}_end` }
  if (bandPosition === 0) return { scale: channel, field: `${stack.field}_start` }
  return { signal: `scale(${JSON.stringify(channel)}, ${1 - bandPosition} * datum[${JSON.stringify(`${stack.field}_start`)}] + ${bandPosition} * datum[${JSON.stringify(`${stack.field}_end`)}])` }
}

/**
 * position-point.ts pointPosition for x and y: a field through its scale, at the stacked end of a stacked measure; the place a mark
 * has when a channel is missing is the caller's (`midX`, `midY`), or none.
 */
function pointPlace(mark: string, orient: string, fields: FieldDef[], xDef: FieldDef | undefined, yDef: FieldDef | undefined, midX?: Record<string, unknown>, midY?: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [ch, def, mid] of [['x', xDef, midX], ['y', yDef, midY]] as const) {
    if (def) out[ch] = { scale: ch, field: isStacked(def, mark, orient, fields) ? `${aggFieldName(def)}_end` : aggFieldName(def) }
    else if (mid !== undefined) out[ch] = mid
  }
  return out
}

/**
 * position-point.ts `pointPosition` / `positionRef` for the `theta` and `radius` of a label: a stacked channel sits in the middle of its
 * stack (a label's band position is 0.5 unless it says otherwise), any other at its value; `thetaOffset` / `radiusOffset` move it.
 */
function polarPointPositions(update: Record<string, unknown>, spec: VLSpec, fields: FieldDef[], stack: PolarStack | undefined): void {
  const md = specMarkOf(spec)
  const enc = specEncodingOf(spec)
  for (const channel of ['theta', 'radius'] as const) {
    // (position-point.ts pointPosition: a field or a datum through the scale, a constant as it is; a condition is not read)
    const def = ownFieldOn(fields, channel)
    const written = enc[channel]
    const offsetValue = md[`${channel}Offset`]
    const offset = offsetValue ? { offset: offsetValue } : {}
    // (a label or a point has no far end: position-point.ts reads no second offset)
    ignore(md, `${channel}2Offset`, 'a point-like mark has no second polar position')
    if (def === undefined) {
      if (isObject(written) && written.value !== undefined) update[channel] = { ...constRef(written.value), ...offset }
      continue
    }
    if (stack?.fieldChannel === channel) {
      update[channel] = { ...stackedPolarRef(channel, stack, def.bandPosition ?? 0.5), ...offset }
    } else {
      // (valueref.ts midPoint: a label on a band scale sits at the middle of its band, or where the field's band position says)
      const asked = def.scale?.type
      const band = isDiscreteType(def.type) && !def.noScale && asked === 'band'
      update[channel] = { scale: channel, field: aggFieldName(def), ...(band ? { band: def.bandPosition ?? 0.5 } : {}), ...offset }
    }
  }
}

/**
 * stack.ts `potentialStackedChannel` for a polar or cartesian pair (`x`/`y`, `theta`/`radius`): the channel that is stacked, if any.
 * An explicit `stack` decides; otherwise the one unaggregated quantitative channel, or the only aggregated one of two.
 */
function potentialStackedChannel(fields: FieldDef[], first: 'x' | 'theta'): 'x' | 'y' | 'theta' | 'radius' | undefined {
  const second = first === 'x' ? 'y' : 'radius'
  // (stack.ts isFieldDef: a datum, or the field of a condition, is not a field definition of the channel)
  const defOf = (ch: string): FieldDef | undefined => fields.find((f) => f.channel === ch && !f.datumOnly && !f.fromCondition && (f.field !== undefined && f.field !== '' || f.aggregate === 'count'))
  const unbinnedQuantitative = (f: FieldDef | undefined): f is FieldDef => f !== undefined && f.type === 'quantitative' && !f.bin
  const a = defOf(first)
  const b = defOf(second)
  if (a !== undefined && b !== undefined) {
    if (unbinnedQuantitative(a) && unbinnedQuantitative(b)) {
      if (a.stack) return first
      if (b.stack) return second
      const aAggregate = !!a.aggregate
      const bAggregate = !!b.aggregate
      // (with no explicit stacking, only when exactly one of the two is aggregated)
      if (aAggregate !== bAggregate) return aAggregate ? first : second
    } else if (unbinnedQuantitative(a)) return first
    else if (unbinnedQuantitative(b)) return second
  } else if (unbinnedQuantitative(a)) return first
  else if (unbinnedQuantitative(b)) return second
  return undefined
}

/** What an arc or a label stacks along theta or radius (stack.ts `stack`). */
interface PolarStack {
  fieldChannel: 'theta' | 'radius'
  field: string
  /** the dimension the stack restarts for: the other polar channel's field, unless it is the stacked one */
  groupby: FieldDef[]
  /** the fields that split the stack (colour, detail, ...), not the dimension's */
  stackBy: FieldDef[]
  offset: 'zero' | 'center' | 'normalize'
}

function polarStackOf(fields: FieldDef[], mark: string): PolarStack | undefined {
  if (mark !== 'arc' && mark !== 'text') return undefined
  // stack.ts: the cartesian pair is asked first; a stack of x or y (even one that does not happen) leaves theta alone
  if (potentialStackedChannel(fields, 'x') !== undefined) return undefined
  const fieldChannel = potentialStackedChannel(fields, 'theta') as 'theta' | 'radius' | undefined
  if (fieldChannel === undefined) return undefined
  const def = notDatumOn(fields, fieldChannel)!
  const field = aggFieldName(def)
  const dimensionChannel = fieldChannel === 'theta' ? 'radius' : 'theta'
  const dimensionDef = fields.find((f) => f.channel === dimensionChannel && !f.datumOnly && f.field)
  const groupby: FieldDef[] = []
  const groupFields = new Set<string>()
  if (dimensionDef !== undefined && aggFieldName(dimensionDef) !== field) {
    groupby.push(dimensionDef)
    groupFields.add(aggFieldName(dimensionDef))
  }
  // (stack.ts: the offset of a dimension that is not x is yOffset, so a polar stack is split by a yOffset field too)
  const offsetDef = fields.find((f) => f.channel === 'yOffset' && !f.datumOnly && !f.fromCondition && f.field)
  if (offsetDef !== undefined && aggFieldName(offsetDef) !== field) {
    groupby.push(offsetDef)
    groupFields.add(aggFieldName(offsetDef))
  }
  const stackBy: FieldDef[] = []
  for (const ch of NONPOSITION_ORDER) {
    if (ch === 'tooltip') continue
    for (const f of fields) {
      if (f.channel !== ch || f.datumOnly || !f.field || f.aggregate || groupFields.has(aggFieldName(f))) continue
      stackBy.push(f)
    }
  }
  let offset: unknown
  if (def.stack !== undefined) offset = typeof def.stack === 'boolean' ? (def.stack ? 'zero' : null) : def.stack
  else if (mark === 'arc') offset = 'zero'
  if (offset !== 'zero' && offset !== 'center' && offset !== 'normalize') return undefined
  // an aggregate with nothing to split the stack by, and a ranged mark, do not stack
  if (fields.some((f) => f.aggregate) && stackBy.length === 0) return undefined
  if (ownFieldOn(fields, `${fieldChannel}2`) !== undefined) return undefined
  return { fieldChannel, field, groupby, stackBy, offset }
}

/** data/stack.ts StackNode.assemble for an arc or a label. */
function polarStackTransforms(stack: PolarStack, fields: FieldDef[], encoding: Record<string, unknown>): Record<string, unknown>[] {
  const groupby = stack.groupby.flatMap((d) => (d.bin ? [binNames(d.binParams!, d.field).start, binNames(d.binParams!, d.field).end] : [aggFieldName(d)]))
  return [{ type: 'stack', groupby, field: stack.field, sort: stackSortParams(fields, stack.stackBy, 'theta', encoding), as: [`${stack.field}_start`, `${stack.field}_end`], offset: stack.offset }]
}

/** Pre-binned data (`bin: "binned"`): the field holds the bins' starts and no bin transform is made. */
const isPrebinned = (f: FieldDef): boolean => f.binParams?.binned === true

/** A binned field of a discrete type (ordinal / nominal): its bins are the categories. */
function binDiscrete(f: FieldDef): boolean {
  return !!f.bin && isDiscreteType(f.type) && BIN_RANGE_CHANNELS.has(f.channel)
}

/** channeldef.ts binRequiresRange: a binned ordinal or nominal field of any channel with a scale is read by the text of its bin. */
const BIN_RANGE_CHANNELS: ReadonlySet<string> = new Set(['x', 'y', 'xOffset', 'yOffset', 'theta', 'radius', 'color', 'fill', 'stroke', 'opacity', 'fillOpacity', 'strokeOpacity', 'strokeWidth', 'strokeDash', 'size', 'angle', 'shape'])

/** The first field definition of `channel` among `fields`, and whether there is one. */
const fieldOn = (fields: readonly FieldDef[], channel: unknown): FieldDef | undefined => fields.find((f) => f.channel === channel)
const hasFieldOn = (fields: readonly FieldDef[], channel: string): boolean => fields.some((f) => f.channel === channel)
/** The first field definition of `channel` that names a field (not a datum). */
const namedFieldOn = (fields: readonly FieldDef[], channel: unknown): FieldDef | undefined => fields.find((f) => f.channel === channel && f.field && !f.datumOnly)
/** The first field definition of `channel` that names a field of its own (not one of a condition). */
const ownFieldOn = (fields: readonly FieldDef[], channel: unknown): FieldDef | undefined => fields.find((f) => f.channel === channel && f.field && !f.fromCondition)
/** The first field definition of `channel` that has a scale. */
const scaledOn = (fields: readonly FieldDef[], channel: unknown): FieldDef | undefined => fields.find((f) => f.channel === channel && !f.noScale)
/** The first field definition of `channel` that names a field and has a scale. */
const scaledFieldOn = (fields: readonly FieldDef[], channel: unknown): FieldDef | undefined => fields.find((f) => f.channel === channel && f.field && !f.noScale)
/** The first field definition of `channel` that is not a datum. */
const notDatumOn = (fields: readonly FieldDef[], channel: unknown): FieldDef | undefined => fields.find((f) => f.channel === channel && !f.datumOnly)
/** The first field definition of `channel` that names a field. */
const fieldDefOn = (fields: readonly FieldDef[], channel: string): FieldDef | undefined => fields.find((f) => f.channel === channel && f.field)

/** `{scale, field}`: the reference to a field's value on the scale of `scale`. */
function fieldRef(scale: string, def: FieldDef): Record<string, unknown> {
  return { scale, field: aggFieldName(def) }
}

function aggFieldName(f: FieldDef): string {
  // (channeldef.ts binRequiresRange: a binned discrete field is positioned by its bin's text, the `_range` field)
  if (f.bin) return binDiscrete(f) ? `${binNames(f.binParams!, f.field).start}_range` : binNames(f.binParams!, f.field).start
  if (f.tu) return timeUnitField(f)
  if (f.aggregate === 'count') return '__count'
  if (f.aggregate) return aggregateAs(f)
  return f.field
}

/** The timeunit transform's output field for a time-unit channel (flat-safe). */
function timeUnitField(f: FieldDef): string {
  return timeUnitFieldName(f.tu!, f.field)
}

/** vega's timeUnitSpecifier signal for a vega-lite time unit string. */
function timeUnitFormatSignal(u: string): string {
  return `timeUnitSpecifier(${JSON.stringify(getTimeUnitParts(u))}, {"year-month":"%b %Y ","year-month-date":"%b %d, %Y "})`
}

/**
 * vega-lite axis/assemble.ts, legend/assemble.ts: a `labelExpr` is the label text encode; when the labels already
 * have a text signal (a custom format type) its `datum.label` stands for that text.
 */
function labelExprSignal(labelExpr: string, existing: unknown): string {
  const prior = isObject(existing) && typeof existing.signal === 'string' ? existing.signal : undefined
  return prior === undefined ? labelExpr : labelExpr.split('datum.label').join(prior)
}

/**
 * vega-lite axis/encode.ts labels() and legend/encode.ts labels(): the label text of a guide whose format type is
 * custom -- the guide's own, else (`config.customFormatTypes`, no format or format type of its own) the config's
 * number / time (and, on a normalized stack axis, normalized number) format type -- as a signal over `datum.value`.
 * The caller leaves vega's `format` / `formatType` unset for such a guide.
 */
function customLabelText(def: FieldDef, guide: Record<string, unknown> | null | undefined, config: Record<string, unknown> | undefined, normalizedStack: boolean): string | undefined {
  const format = guide?.format
  const formatType = guide?.formatType
  if (isCustomFormatType(formatType)) return customFormatExpr(formatType, 'datum.value', format)
  if (format === undefined && formatType === undefined && config?.customFormatTypes === true) {
    if (def.type === 'quantitative') {
      if (normalizedStack && typeof config.normalizedNumberFormatType === 'string') {
        return customFormatExpr(config.normalizedNumberFormatType, 'datum.value', config.normalizedNumberFormat)
      }
      if (typeof config.numberFormatType === 'string') return customFormatExpr(config.numberFormatType, 'datum.value', config.numberFormat)
    }
    if (def.type === 'temporal' && typeof config.timeFormatType === 'string' && def.tu === undefined) {
      return customFormatExpr(config.timeFormatType, 'datum.value', config.timeFormat)
    }
  }
  return undefined
}

/**
 * format.ts guideFormat: a guide's `format` that is not a string (a time unit's formats, `{year: "%Y"}`) is a time format, and means nothing
 * to a guide that does not format a time; vega-lite drops it there, and the guide takes the default of its field. A signal reference, and the
 * format of a custom format type (the guide's labels are encoded by it), are not this.
 */
function foreignGuideFormat(def: FieldDef, format: unknown, formatType: unknown): boolean {
  if (format === undefined || typeof format === 'string' || !isObject(format) || 'signal' in format || 'expr' in format) return false
  if (isCustomFormatType(formatType) || isObject(formatType)) return false
  const timeFormatted = formatType === 'time' || (formatType === undefined && (def.type === 'temporal' || def.tu !== undefined))
  return !timeFormatted
}

/** Non-positional legends format timeUnit fields with timeFormat. */
function applyTimeUnitLegend(lg: Record<string, unknown>, def: FieldDef, userLegend: Record<string, unknown> | undefined, formats: { numberFormat?: string; timeFormat?: string }): void {
  const foreign = userLegend !== undefined && foreignGuideFormat(def, userLegend.format, userLegend.formatType)
  if (foreign) {
    // (the legend takes its field's default format, kept for after its own properties are copied over it)
    for (const k of Object.keys(userLegend!.format as Record<string, unknown>)) ignore(userLegend!.format as Record<string, unknown>, k, 'vega-lite drops a time format from a guide that does not format a time')
  }
  applyTimeUnitLegendFormat(lg, def, userLegend, formats, foreign)
  if (foreign) LEGEND_FOREIGN_FORMAT.set(lg, lg.format)
}
/** The default format of a legend whose own was a time format its field does not take: it is put back once the legend's properties are copied. */
const LEGEND_FOREIGN_FORMAT = new WeakMap<object, unknown>()
function applyTimeUnitLegendFormat(lg: Record<string, unknown>, def: FieldDef, userLegend: Record<string, unknown> | undefined, formats: { numberFormat?: string; timeFormat?: string }, foreign: boolean): void {
  const userFormat = userLegend && userLegend.format !== undefined && !foreign
  // a raw temporal field formats through config.timeFormat, a quantitative one through config.numberFormat
  if (!def.timeUnit) {
    const ft = userLegend?.formatType
    if (!userFormat) {
      // (guide format: a time format is one that asks for formatType "time", or asks for none of a temporal field)
      if (ft === 'time' || (ft === undefined && def.type === 'temporal')) lg.format = formats.timeFormat ?? DEFAULT_TIME_FORMAT
      else if (def.type === 'quantitative' && formats.numberFormat !== undefined) lg.format = formats.numberFormat
    }
    // (guide format type: a temporal field read through a scale that is not a time scale is formatted as a time all the same)
    if (ft === undefined && def.type === 'temporal') {
      setGuideTimeFormatType(lg, def, undefined)
      LEGEND_DERIVED_FORMAT_TYPE.add(lg)
    }
    return
  }
  if (!userFormat) lg.format = { signal: timeUnitFormatSignal(def.timeUnit) }
  if (userLegend?.formatType !== undefined) return
  // (the scale is not known here: the assembled guides drop the format type of a legend that turns out to read a time scale)
  setGuideTimeFormatType(lg, def, undefined)
  LEGEND_DERIVED_FORMAT_TYPE.add(lg)
}

/** Legends whose `formatType` was derived from the time unit (not written by the user): it goes if their scale is a time scale. */
const LEGEND_DERIVED_FORMAT_TYPE = new WeakSet<object>()

/**
 * The format type of a time-unit guide: a guide on a time or utc scale leaves it to the scale (which formats in its own zone);
 * on any other scale the labels are times all the same, UTC if the unit is.
 */
function setGuideTimeFormatType(guide: Record<string, unknown>, def: FieldDef, scaleType: string | undefined): void {
  if (scaleType === 'time' || scaleType === 'utc') return
  guide.formatType = def.tu?.utc ? 'utc' : 'time'
}


/** The padding properties of a discrete offset scale (scale/properties.ts padding, paddingInner, paddingOuter). */
function offsetPaddings(def: FieldDef, type: 'band' | 'point', defaultInner: unknown, defaultOuter: unknown): Record<string, unknown> {
  const sc = def.scale ?? {}
  if (sc.padding !== undefined) return { padding: sc.padding, ...(type === 'band' && sc.paddingInner !== undefined ? { paddingInner: sc.paddingInner } : {}), ...(sc.paddingOuter !== undefined ? { paddingOuter: sc.paddingOuter } : {}) }
  const inner = type === 'band' ? sc.paddingInner ?? defaultInner : undefined
  const outer = sc.paddingOuter ?? defaultOuter
  return { ...(inner !== undefined ? { paddingInner: inner } : {}), ...(outer !== undefined ? { paddingOuter: outer } : {}) }
}

/**
 * unit.ts isRangedOffset (vega-lite 6.5): a bar or an area whose position has a quantitative offset and no second position is ranged
 * along it, from the offset scale's zero to the value, in its position's band (a position with no scale of its own counts as one).
 */
function rangedOffset(spec: VLSpec | undefined, fields: FieldDef[], mark: string, ch: 'x' | 'y'): boolean {
  if (mark !== 'bar' && mark !== 'area') return false
  if (spec !== undefined ? specEncodingOf(spec)[`${ch}2`] !== undefined : fields.some((f) => f.channel === `${ch}2`)) return false
  const off = fields.find((f) => f.channel === `${ch}Offset`)
  if (off === undefined || off.type !== 'quantitative' || off.bin) return false
  const main = fields.find((f) => f.channel === ch)
  return main === undefined || ['band', 'point'].includes(positionalScaleType(mark, main))
}

/**
 * scale/range.ts getOffsetRange: the range of an offset scale. Along a band position scale it is the band's width; with no
 * position scale it is centred on the view; along a continuous position scale with a time unit it is the (padded) duration of
 * one unit on that scale.
 */
function offsetRange(ch: 'xOffset' | 'yOffset', posDef: FieldDef | undefined, spec: VLSpec, mark: string, paddingInner: unknown, continuous = false): unknown[] {
  const pos = ch === 'xOffset' ? 'x' : 'y'
  const size = ch === 'xOffset' ? 'width' : 'height'
  // (range.ts fullWidthOrHeightRange, centred: a continuous y offset runs from the bottom up, as a y scale does)
  if (!posDef) return ch === 'yOffset' && continuous ? [{ signal: `${size}/2` }, { signal: `-${size}/2` }] : [{ signal: `-${size}/2` }, { signal: `${size}/2` }]
  // (scale/range.ts getOffsetRange: an offset reads the band width of its position's scale, or the duration of a time unit on a continuous
  // one; a point scale has no band, and vega-lite 6.4.3 throws "Cannot use xOffset scale if x scale is not discrete". The Vega it would
  // write instead has the offset's range read the bandwidth of a scale with none, which Vega refuses as a cycle in its dataflow, C636)
  if (positionalScaleType(mark, posDef) === 'point') {
    throw new VLCompileError(`encoding.${pos}.scale.type: a point scale has no band for the ${ch} channel to divide: vega-lite 6.4.3 refuses it ("Cannot use ${ch} scale if ${pos} scale is not discrete") and Vega cannot run the chart it would give; use a band scale`)
  }
  // (a continuous y offset along a band runs from the band's bottom up, as a y scale does: vega-lite 6.5)
  if (positionalScaleType(mark, posDef) === 'band') return ch === 'yOffset' && continuous ? [{ signal: `bandwidth('${pos}')` }, 0] : [0, { signal: `bandwidth('${pos}')` }]
  if (!posDef.tu) return [0, { signal: `bandwidth('${pos}')` }]
  const wrap = (e: string): string => `scale('${pos}', ${e})`
  const duration = timeUnitMinStepSignal(posDef.tu, wrap)
  if (!duration) return [0, { signal: `bandwidth('${pos}')` }]
  const padding = typeof paddingInner === 'number' ? paddingInner : 0.2
  // (a mark with no band position of its own for the unit, a point one, leaves the offset of its range undefined: the range is NaN)
  const bpOffset = (bandPositionOf(spec, mark, posDef, false) ?? NaN) - 0.5
  if (!padding) return [0, { signal: duration }]
  return [{ signal: `${padding / 2 + bpOffset} * (${duration})` }, { signal: `${1 - padding / 2 + bpOffset} * (${duration})` }]
}

function timeUnitMinStepSignal(tu: NormalTimeUnit, wrap: (expr: string) => string = (e) => e): string | null {
  const parts = getTimeUnitParts(tu.unit)
  const smallest = parts[parts.length - 1]
  if (!smallest || smallest === 'day') return null
  const step = tu.step ?? 1
  // month index is 0-based in datetime(); the base date is 2001-01-01 (non-leap)
  const d = { year: 2001, month: 0, date: 1, hours: 0, minutes: 0, seconds: 0, milliseconds: 0 }
  const end = { ...d }
  switch (smallest) {
    case 'year': end.year += step; break
    case 'quarter': end.month += 3 * step; break
    case 'month': end.month += step; break
    case 'week': end.date += 7 * step; break
    case 'dayofyear': case 'date': end.date += step; break
    case 'hours': end.hours += step; break
    case 'minutes': end.minutes += step; break
    case 'seconds': end.seconds += step; break
    case 'milliseconds': end.milliseconds += step; break
  }
  const fmt = (x: typeof d): string => `datetime(${x.year}, ${x.month}, ${x.date}, ${x.hours}, ${x.minutes}, ${x.seconds}, ${x.milliseconds})`
  return `${wrap(fmt(end))} - ${wrap(fmt(d))}`
}

/** The Vega stack offset: `stack: true` is "zero" ("wiggle" compiles unstacked/zero as vega-lite 6.4.3 does). */
function measureStackOffset(measure: FieldDef): 'zero' | 'center' | 'normalize' {
  const st = measure.stack
  return st === 'center' || st === 'normalize' ? st : 'zero'
}

// --- scales ------------------------------------------------------------------

interface ScaleSpec {
  name: string
  type: string
  domain: unknown
  range?: unknown
  /** a flag, or the `{expr}` / `{signal}` that makes one */
  zero?: unknown
  nice?: unknown
  /** a number, or the `{expr}` / `{signal}` that makes one */
  padding?: unknown
  paddingInner?: unknown
  reverse?: unknown
  [k: string]: unknown
}

/**
 * scale/properties.ts zero, for a position without a custom domain or bins: not on the dimension of a bar, area, line or trail, always on
 * a bar or an area that has no second channel on the axis, and `config.scale.zero` (true by default) otherwise.
 */
function positionalZero(mark: string, channel: string, orient: string, hasSecondary: boolean, configZero: unknown): unknown {
  if (!zeroByDefault(mark, channel, orient)) return false
  if ((mark === 'bar' || mark === 'area') && !hasSecondary) return true
  return configZero
}

/**
 * scale.rangeMin / rangeMax replace the first / last end of the default range (scale/range.ts). Only a scale whose range is a pair of
 * positions takes them (scalePropApplies); on any other scale type vega-lite drops them.
 */
function withRangeLimits(sc: ScaleSpec, user: Record<string, unknown> | undefined, channel: string): void {
  if (!user || user.range !== undefined || !Array.isArray(sc.range) || sc.range.length !== 2) return
  const r = [...sc.range] as unknown[]
  for (const [prop, end] of [['rangeMin', 0], ['rangeMax', 1]] as const) {
    if (user[prop] === undefined) continue
    if (!scalePropApplies(channel, String(sc.type), prop)) { ignore(user, prop, 'the scale type does not take it'); continue }
    r[end] = user[prop]
  }
  sc.range = r
}

/** scale/parse.ts: a domainMin / domainMax that is a time (a DateTime, or of a temporal / time-unit field) is a datetime signal. */
function domainLimit(v: unknown, def: FieldDef): unknown {
  return isDateTimeValue(v) || def.type === 'temporal' || def.timeUnit ? { signal: domainValueExpr(v, def.type, def.timeUnit) } : v
}

/**
 * The user's scale properties that a scale of this kind honours, written onto it over its defaults. A scale that builds most of its
 * properties itself says which ones it has dealt with (`skip`).
 */
function forwardScaleProps(sc: ScaleSpec, def: FieldDef, channel: string, skip: ReadonlySet<string>): void {
  for (const [k, v] of Object.entries(def.scale ?? {})) {
    if (skip.has(k)) continue
    // (scale/properties.ts: a property the scale's type does not take is dropped, as vega-lite drops it)
    if (!scalePropApplies(channel, String(sc.type), k)) {
      ignore(def.scale!, k, 'the scale type does not take it')
      continue
    }
    sc[k] = k === 'domainMin' || k === 'domainMax' ? domainLimit(v, def) : v
  }
}

/** Scale properties that the range and the domain of a scale are made of: never forwarded as they are. */
const SCALE_BUILT_PROPS: ReadonlySet<string> = new Set(['type', 'domain', 'range', 'rangeMin', 'rangeMax', 'scheme', 'bins', 'zero', 'domainRaw'])


/** The scale's `bins` property of a binned field: the bin transform's signal, or the step of pre-binned data. */
function binsProp(def: FieldDef): Record<string, unknown> | undefined {
  if (isPrebinned(def)) return typeof def.binParams!.step === 'number' ? { step: def.binParams!.step } : undefined
  return { signal: binNames(def.binParams!, def.field).signal }
}

/** scale/domain.ts: the domain of a binned field is the extent of its bins. */
function binsDomain(def: FieldDef): { signal: string } {
  const bins = binNames(def.binParams!, def.field).signal
  return { signal: `[${bins}.start, ${bins}.stop]` }
}

function positionalScaleType(mark: string, def: FieldDef): string {
  if (isDiscreteType(def.type)) {
    // a discrete positional channel only honors the two discrete positional
    // scale types; anything else falls back to the mark's natural type
    // (probed: nominal x + scale type linear/ordinal/threshold → band)
    const natural = mark === 'bar' || mark === 'rect' || mark === 'tick' || mark === 'rule' || mark === 'image' || def.nestedOffset ? 'band' : 'point'
    const user = def.scale?.type as string | undefined
    return user === 'point' || user === 'band' ? user : natural
  }
  // (an identity scale is not available to a field: vega-lite falls back to the default type)
  if (def.scale?.type && def.scale.type !== 'identity') return def.scale.type as string
  if (def.type === 'temporal') return def.tu?.utc ? 'utc' : 'time'
  return 'linear'
}

/** The spec's config object (empty when it has none). */
function specConfigOf(spec: VLSpec): Record<string, unknown> {
  return isObject(spec.config) ? (spec.config as Record<string, unknown>) : {}
}

/** The spec's encoding object (empty when it has none). */
function specEncodingOf(spec: VLSpec): Record<string, unknown> {
  return isObject(spec.encoding) ? (spec.encoding as Record<string, unknown>) : {}
}

/** The spec's mark definition object (empty when the mark is a type name). */
function specMarkOf(spec: VLSpec): Record<string, unknown> {
  return isObject(spec.mark) ? (spec.mark as Record<string, unknown>) : {}
}

/** The spec's mark definition object, when the mark is one. */
function markDefOf(spec: VLSpec): Record<string, unknown> | undefined {
  return isObject(spec.mark) ? (spec.mark as Record<string, unknown>) : undefined
}

/** The spec's config object, when it has one. */
function userConfigOf(spec: VLSpec): Record<string, unknown> | undefined {
  return isObject(spec.config) ? (spec.config as Record<string, unknown>) : undefined
}

/**
 * The scale type of an offset channel's field (scale/type.ts defaultType): a discrete field offsets within a band on a mark that fits
 * a band (a rect-like one) and along a point scale on any other, unless the spec asks for one of the two; a continuous field has the
 * scale its data type gives it.
 */
function offsetScaleTypeOf(off: FieldDef, mark: string): string {
  if (!isDiscreteType(off.type)) return nonPositionScaleType(off.channel, off)
  const asked = off.scale?.type
  return asked === 'band' || asked === 'point' ? asked : ['bar', 'rect', 'image', 'rule', 'tick'].includes(mark) ? 'band' : 'point'
}

/**
 * domain.ts: the domain of a time scale over a time unit that has a band end spans the units from their starts to their ends
 * (not for a position, whose rect marks may read the offsetted ends: see positionalDomain).
 */
function timeUnitSpanDomain(def: FieldDef, scaleType: string, spec: VLSpec, mark: string, dataName: string): Record<string, unknown> | undefined {
  if (!def.tu || def.type !== 'temporal' || (scaleType !== 'time' && scaleType !== 'utc')) return undefined
  if (bandPositionOf(spec, mark, def, false) === undefined) return undefined
  return { data: dataName, fields: [timeUnitField(def), `${timeUnitField(def)}_end`] }
}

/** The scale type of a colour field: a counting aggregate is a number whatever type the field was given. */
function colorScaleTypeOf(def: FieldDef): string {
  const counts = def.aggregate != null && ['count', 'distinct', 'valid', 'missing'].includes(def.aggregate)
  return nonPositionScaleType('color', counts && isDiscreteType(def.type) ? { ...def, type: 'quantitative' } : def)
}

function buildScales(spec: VLSpec, fieldsIn: FieldDef[], mark: string, orient: string, dataName: string, wReq: SizeReq, hReq: SizeReq, series: FieldDef[] = [], rawName: string = dataName): ScaleSpec[] {
  const scales = buildScalesOf(spec, fieldsIn, mark, orient, dataName, wReq, hReq, series, rawName)
  // (scale/domain.ts: only a discrete domain is sorted. On a continuous scale vega-lite reads a channel's sort only to order a path
  // mark's points, which markSort reads; the domain ignores it)
  for (const f of fieldsIn) {
    if (!isObject(f.raw)) continue
    // (domain.ts: an explicit domain is the domain; vega-lite does not sort it)
    if (explicitDomainOf(f) !== undefined) ignore(f.raw as Record<string, unknown>, 'sort', 'an explicit domain is not sorted')
    const sc = scales.find((x) => x.name === f.channel)
    if (sc !== undefined && (isContinuousScaleType(String(sc.type)) || ['quantize', 'quantile', 'threshold', 'sequential', 'identity', 'bin-ordinal'].includes(String(sc.type)))) {
      // (a bin-ordinal domain is the bins, in their order)
      ignore(f.raw as Record<string, unknown>, 'sort', 'a continuous domain is not sorted')
      // (valueref.ts: a band position places a mark within a band, a bin, a time unit or a stack; a plain continuous field has none)
      if (!f.bin && !f.tu && !isStacked(f, mark, orient, fieldsIn)) ignore(f.raw as Record<string, unknown>, 'bandPosition', 'a continuous field has no band')
    }
  }
  return scales
}

function buildScalesOf(spec: VLSpec, fieldsIn: FieldDef[], mark: string, orient: string, dataName: string, wReq: SizeReq, hReq: SizeReq, series: FieldDef[] = [], rawName: string = dataName): ScaleSpec[] {
  // (a `scale: null` field has no scale)
  const fields = fieldsIn.filter((f) => !f.noScale)
  const scales: ScaleSpec[] = []
  const encoded = specEncodingOf(spec)
  const ranged = new Set(['x', 'y'].filter((ch) => fieldsIn.some((f) => f.channel === `${ch}2`) || (encoded[`${ch}2`] != null && markChannelCompatible(encoded, `${ch}2`, mark, false))))
  const dc: DomainCtx = { rawName, fields, mark, orient, series, cfg: scaleConfigOf(spec), specConfig: spec.config, ranged }
  const userScaleCfg = isObject(spec.config) && isObject((spec.config as Record<string, unknown>).scale)
    ? (spec.config as Record<string, unknown>).scale as Record<string, unknown>
    : undefined
  const cfgMarkType = isObject(spec.config) && isObject((spec.config as Record<string, unknown>)[mark])
    ? (spec.config as Record<string, Record<string, unknown>>)[mark]!
    : undefined
  const cfgMarkBlock = isObject(spec.config) && isObject((spec.config as Record<string, unknown>).mark)
    ? (spec.config as Record<string, Record<string, unknown>>).mark!
    : undefined
  const xDef = fieldOn(fields, 'x')
  const yDef = fieldOn(fields, 'y')

  for (const [channel, def, range] of [
    ['x', xDef, [0, { signal: 'width' }]],
    ['y', yDef, [{ signal: 'height' }, 0]],
  ] as const) {
    if (!def) continue
    const type = positionalScaleType(mark, def)
    // a secondary range channel (x2/y2 field) extends the scale domain to the
    // union of both endpoints (vega-lite scale/assemble: fields union)
    const ch2 = channel === 'x' ? 'x2' : 'y2'
    const def2 = fieldDefOn(fields, ch2)
    // discrete y scales run top-to-bottom; continuous y scales are reversed
    const effRange = channel === 'y' && (type === 'band' || type === 'point') ? [0, { signal: 'height' }] : range
    const sc: ScaleSpec = {
      name: channel,
      type,
      domain: def2 && !def2.bin
        ? unionPositionalDomain(def, def2, dataName, mark, orient, fields, dc)
        : positionalDomain(def, dataName, mark, orient, fields, dc),
      range: effRange,
    }
    // an explicit domain is the scale's domain (the secondary channel's does not widen it)
    const explicitDom = explicitDomainOf(def)
    if (explicitDom !== undefined) sc.domain = explicitDomainValue(explicitDom, def)
    // config.scale.xReverse flips every x scale (band included);
    // config.scale.continuousPadding sets vega's pixel domain padding.
    // (scale/properties.ts reverse: `config.scale.xReverse` reverses an x scale of any type; a descending sort of a continuous one
    // already reverses it, which the config undoes)
    if (channel === 'x' && userScaleCfg?.xReverse !== undefined && def.scale?.reverse === undefined) {
      const xr = userScaleCfg.xReverse
      const undoes = def.sort === 'descending' && type !== 'band' && type !== 'point'
      sc.reverse = undoes ? (isObject(xr) ? { signal: `!${groupExpr(String(xr.expr ?? xr.signal))}` } : !xr) : xr
    }
    if (isContinuousScaleType(type) && userScaleCfg?.continuousPadding != null && def.scale?.padding == null) {
      sc.padding = userScaleCfg.continuousPadding as number
    }
    // (a continuous scale pads by the scale's own `padding`; the bar rule below leaves an explicit one alone)
    if (isContinuousScaleType(type) && def.scale?.padding !== undefined) sc.padding = def.scale.padding
    // a continuous positional scale reverses for sort:descending (a discrete
    // scale carries the order in its domain sort instead)
    if (def.sort === 'descending' && type !== 'band' && type !== 'point' && type !== 'ordinal' && type !== 'bin-ordinal' && sc.reverse === undefined) sc.reverse = true
    const measureChannel = orient === 'vertical' ? 'y' : 'x'
    // init.ts orient: a mark ranged on both axes has no orientation, so neither axis is its dimension (zero and padding follow config)
    const rangedBoth = (mark === 'bar' || mark === 'rule') && fieldDefOn(fields, 'x2') !== undefined && fieldDefOn(fields, 'y2') !== undefined
    // rect marks with two discrete channels (heatmaps) use unpadded bands
    // bar/rect marks pad the dimension channel; timeUnit dimensions use the
    // offset-encoded band layout instead and stay unpadded
    if (
      mark === 'bar' && !rangedBoth && channel !== measureChannel && markOrient(spec, mark, spec.mark, fields) !== undefined &&
      !def.timeUnit
      && (cfgMarkType?.discreteBandSize ?? cfgMarkBlock?.discreteBandSize) !== 0
      // a continuous bar dimension pads by half a bar; band/point scales pad through paddingInner/Outer
      && isContinuousScaleType(type) && def.scale?.padding == null && userScaleCfg?.continuousPadding == null
    ) sc.padding = ((isObject(specConfigOf(spec).bar) ? (specConfigOf(spec).bar as Record<string, unknown>).continuousBandSize : undefined) as number | undefined) ?? 5
    if (type === 'linear' || type === 'log' || type === 'pow' || type === 'sqrt' || type === 'symlog') {
      const zeroDefault = explicitDom !== undefined ? zeroForCustomDomain(explicitDom) : isParamDomain(def) ? false : type === 'log' ? false : positionalZero(mark, channel, rangedBoth ? 'none' : orient, ranged.has(channel), dc.cfg.zero)
      if (scalePropApplies(channel, type, 'zero')) sc.zero = (def.scale?.zero as boolean | undefined) ?? zeroDefault
      // vega-lite nice(): none for a binned field, an array domain, or a domainMin / domainMax
      const niceDefault = def.bin || Array.isArray(explicitDom) || def.scale?.domainMin != null || def.scale?.domainMax != null ? undefined : true
      const niceValue = (def.scale?.nice as unknown) ?? niceDefault
      if (niceValue !== undefined) sc.nice = niceValue
      if (def.bin) { const b = binsProp(def); if (b) sc.bins = b }
      // binned scales: no zero/nice; domain comes from bin start/end
      // (zero must be explicitly false — a missing key means the engine's
      // linear default kicks in and extends the domain to 0)
      if (def.bin) {
        if (scalePropApplies(channel, type, 'zero')) sc.zero = false
        // (scale/properties.ts nice: a binned field gets none - the key is left out, so a layer that wants one decides)
        delete sc.nice
        // (the half band a bar pads by is not for a bin: only the configured padding stays)
        if (userScaleCfg?.continuousPadding == null && def.scale?.padding === undefined) delete sc.padding
      }
    } else if (def.scale?.nice !== undefined && scalePropApplies(channel, type, 'nice')) {
      sc.nice = def.scale.nice
    }
    if (type === 'band') {
      // (properties.ts: a band scale with an offset scale of its own nests it; the other axis keeps the padding of its mark)
      // (an offset without a scale nests in the band all the same: scale/type.ts hasNestedOffsetScale reads the encoding)
      const hasOffset = fieldsIn.some((f) => f.channel === `${channel}Offset`)
      // vl scale/properties.ts: bar → barBandPaddingInner (0.1), tick → 0.25,
      // everything else (rect/rule/image) → rectBandPaddingInner (0); the
      // outer padding defaults to half the inner. An explicit `padding`
      // replaces both inner and outer; an explicit paddingInner carries its
      // half into the default outer.
      const cfgInner = hasOffset
        ? dc.cfg.bandWithNestedOffsetPaddingInner
        : dc.cfg.bandPaddingInner ?? (mark === 'bar' ? dc.cfg.barBandPaddingInner : mark === 'tick' ? dc.cfg.tickBandPaddingInner : dc.cfg.rectBandPaddingInner)
      const defaultInner = cfgInner as number
      const defaultOuter = hasOffset ? dc.cfg.bandWithNestedOffsetPaddingOuter as unknown : (dc.cfg.bandPaddingOuter as unknown) ?? halfPadding(defaultInner)
      const userPadding = def.scale?.padding as number | undefined
      if (userPadding != null) {
        sc.padding = userPadding
      } else {
        const userInner = def.scale?.paddingInner
        sc.paddingInner = userInner ?? defaultInner
        sc.paddingOuter = def.scale?.paddingOuter ?? (userInner != null ? halfPadding(userInner) : defaultOuter)
      }
    } else if (type === 'point') {
      sc.padding = (def.scale?.padding as number | undefined) ?? dc.cfg.pointPadding
      // (a point scale has no inner padding: vega-lite drops one that is asked)
      if (def.scale?.paddingInner !== undefined) ignore(def.scale, 'paddingInner', 'a point scale has no inner padding')
      // (scale/properties.ts parseUnitScaleProperty rates every property with the MERGED scale type: when a layer next to this one
      // makes the scale a band, this layer's paddingInner is its mark's band rule)
      POINT_BAND_PADDING.set(sc, {
        inner: (dc.cfg.bandPaddingInner ?? (mark === 'bar' ? dc.cfg.barBandPaddingInner : mark === 'tick' ? dc.cfg.tickBandPaddingInner : dc.cfg.rectBandPaddingInner)) as number,
        outer: dc.cfg.bandPaddingOuter as number | undefined,
      })
    }
    if (def.scale) {
      for (const [k, v] of Object.entries(def.scale)) {
        if (k === 'type' || k === 'zero' || k === 'nice' || k === 'padding' || k === 'paddingInner' || k === 'rangeMin' || k === 'rangeMax') continue
        // a property the scale TYPE (or channel) cannot honour is dropped, as vega-lite does
        if (!scalePropApplies(channel, sc.type, k)) {
          ignore(def.scale, k, 'the scale type does not take it')
          continue
        }
        // a discrete scale's explicit domain is resolved by sortedDomain (a list of values)
        if (k === 'domain') continue
        sc[k] = (k === 'domainMin' || k === 'domainMax') ? domainLimit(v, def) : v
      }
    }
    // (a scale assembles its explicit properties before its implicit ones - split.ts combine() - and vega applies a point scale's
    // `padding` (both paddings) in key order, so the implicit padding follows an explicit paddingOuter)
    if (type === 'point' && def.scale?.padding === undefined && sc.padding !== undefined) {
      const implicitPadding = sc.padding
      delete sc.padding
      sc.padding = implicitPadding
    }
    withRangeLimits(sc, def.scale, channel)
    recordExplicit(sc, def.scale)
    scales.push(sc)
  }

  // size / strokeWidth / opacity: numeric ranges from config.scale (range.ts defaultRange)
  const cfgS = dc.cfg
  const widthStep = wReq.step ?? discreteStep(spec, 'width')
  const heightStep = hReq.step ?? discreteStep(spec, 'height')
  const step = Math.min(widthStep, heightStep)
  // range.ts getBinStepSignal: a binned x / y contributes the width (height) per bin to the step the size range derives from
  const binStep = (ch: 'x' | 'y'): string | undefined => {
    const d = fields.find((f) => f.channel === ch && f.field && f.bin && !f.datumOnly)
    if (!d) return undefined
    const bins = binNames(d.binParams!, d.field).signal
    return `${ch === 'x' ? 'width' : 'height'} / ((${bins}.stop - ${bins}.start) / ${bins}.step)`
  }
  const binStepX = binStep('x')
  const binStepY = binStep('y')
  const stepExpr = binStepX || binStepY ? `min(${binStepX ?? widthStep}, ${binStepY ?? heightStep})` : undefined
  const numericScale = (name: string, def: FieldDef, range: unknown, zero: boolean, cutsRange = false): ScaleSpec => {
    // (a scale type the channel or the data cannot use has been dropped from the field: what is asked here is what is used)
    const type = nonPositionScaleType(name, def)
    const discrete = LISTED_DOMAIN_SCALES.has(type)
    const explicitDom = explicitDomainOf(def)
    const userDomain = explicitDom !== undefined ? explicitDomainValue(explicitDom, def) : undefined
    const sc: ScaleSpec = {
      name,
      type,
      domain: userDomain ?? (discrete ? sortedDomain(def, dataName, dc) : def.datumOnly ? datumDomain(def) : def.bin ? binsDomain(def) : unaggregatedDomain(def, dataName, cfgS) ?? timeUnitSpanDomain(def, type, spec, mark, dataName) ?? { data: dataName, field: aggFieldName(def) }),
      range: rangeRef(def, dataName, def.scale?.range) ?? (cutsRange && ['quantile', 'quantize', 'threshold'].includes(type) ? countRange((range as [number, number | { signal: string }])[0], (range as [number, number | { signal: string }])[1], discreteCount(type, cfgS, explicitDom)) : range),
    }
    if (def.bin && !discrete && userDomain === undefined) { const b = binsProp(def); if (b) sc.bins = b }
    // (a discrete scale is ordered by its domain's sort: only a continuous one is reversed)
    if (def.sort === 'descending' && !discrete) sc.reverse = true
    if (!discrete && scalePropApplies(name, type, 'zero')) sc.zero = (def.scale?.zero as boolean | undefined) ?? (explicitDom !== undefined && isContinuousScaleType(type) ? zeroForCustomDomain(explicitDom) : isParamDomain(def) && isContinuousScaleType(type) ? false : type === 'log' ? false : zero)
    for (const [k, v] of Object.entries(def.scale ?? {})) {
      if (k === 'type' || k === 'domain' || k === 'range' || k === 'zero' || k === 'rangeMin' || k === 'rangeMax') continue
      if (!scalePropApplies(name, type, k)) {
        ignore(def.scale!, k, 'the scale type does not take it')
        continue
      }
      sc[k] = k === 'domainMin' || k === 'domainMax' ? domainLimit(v, def) : v
    }
    withRangeLimits(sc, def.scale, name)
    recordExplicit(sc, def.scale)
    return sc
  }
  const sizeDef = fieldDefOn(fields, 'size')
  // (properties.ts zero(): a size scale includes zero unless it discretizes a continuous domain)
  if (sizeDef) scales.push(numericScale('size', sizeDef, sizeRange(mark, cfgS, step, stepExpr), !['quantile', 'quantize', 'threshold'].includes(String(sizeDef.scale?.type)), true))
  const strokeWidthDef = fieldDefOn(fields, 'strokeWidth')
  if (strokeWidthDef) scales.push(numericScale('strokeWidth', strokeWidthDef, [cfgS.minStrokeWidth, cfgS.maxStrokeWidth], false))
  for (const ch of ['opacity', 'fillOpacity', 'strokeOpacity']) {
    const opacityDefS = fieldDefOn(fields, ch)
    if (opacityDefS) scales.push(numericScale(ch, opacityDefS, [cfgS.minOpacity, cfgS.maxOpacity], false))
  }
  // angle: a linear scale to degrees (range.ts defaultRange: [0, 360])
  const angleDefS = scaledFieldOn(fields, 'angle')
  if (angleDefS) scales.push(numericScale('angle', angleDefS, [0, 360], false))
  // xOffset/yOffset scales: discrete offsets use a band, continuous ones a
  // linear scale over the same band-width range (vega-lite probes).
  for (const ch of ['xOffset', 'yOffset'] as const) {
    const offDef = fieldDefOn(fields, ch)
    if (offDef) {
      const dimChannel = ch === 'xOffset' ? 'x' : 'y'
      const dimDef = fieldDefOn(fields, dimChannel)
      if (isDiscreteType(offDef.type)) {
        // scale/type.ts defaultType + properties.ts paddingOuter: a rect-based mark offsets within a band; any other mark
        // offsets along a point scale whose outer padding is half a step (so the points align with the band centres)
        const offsetBand = offsetScaleTypeOf(offDef, mark) === 'band'
        // (offsetPaddings has made the paddings)
        const paddingsDone: ReadonlySet<string> = new Set([...SCALE_BUILT_PROPS, 'padding', 'paddingInner', 'paddingOuter'])
        scales.push(offsetBand
          ? {
              name: ch,
              type: 'band',
              domain: sortedDomain(offDef, dataName, dc),
              range: offsetRange(ch, dimDef, spec, mark, dc.cfg.bandWithNestedOffsetPaddingInner),
              // (properties.ts paddingInner / paddingOuter: a padding of the scale replaces both defaults, an explicit inner / outer one its own)
              ...offsetPaddings(offDef, 'band', dc.cfg.offsetBandPaddingInner, dc.cfg.offsetBandPaddingOuter),
            }
          : {
              name: ch,
              type: 'point',
              domain: sortedDomain(offDef, dataName, dc),
              range: offsetRange(ch, dimDef, spec, mark, dc.cfg.bandWithNestedOffsetPaddingInner),
              ...offsetPaddings(offDef, 'point', undefined, 0.5),
            })
        forwardScaleProps(scales[scales.length - 1]!, offDef, ch, paddingsDone)
      } else {
        // a continuous offset spans the band (or the unit of time) of its position
        // (properties.ts zero, vega-lite 6.5: the offset of a ranged mark starts at zero, a baseline every mark of the band shares)
        scales.push(numericScale(ch, offDef, offsetRange(ch, dimDef, spec, mark, dc.cfg.bandWithNestedOffsetPaddingInner, true), rangedOffset(spec, fields, mark, ch === 'xOffset' ? 'x' : 'y')))
      }
    }
  }

  // time scale (an animation's frames): a band scale, one step per frame (vega-lite scale/range.ts)
  const timeDefS = fieldDefOn(fields, 'time')
  if (timeDefS) {
    scales.push({
      name: 'time',
      type: 'band',
      domain: { data: dataName, field: aggFieldName(timeDefS), sort: true },
      range: timeScaleRange(userScaleCfg?.framesPerSecond),
    })
  }

  // shape scale: an ordinal one over the symbols, or a discretizing one that cuts a continuous field into them
  const shapeDefS = fields.find((f) => f.channel === 'shape' && f.field && f.type !== 'geojson')
  if (shapeDefS) scales.push(numericScale('shape', shapeDefS, 'symbol', false))

  // stroke dash scale: the same over the default dash patterns (scale/range.ts STROKEDASH)
  const strokeDashDefS = fieldDefOn(fields, 'strokeDash')
  if (strokeDashDefS) scales.push(numericScale('strokeDash', strokeDashDefS, [[1, 0], [4, 2], [2, 1], [1, 1], [1, 2, 4, 2]], false))

  // theta and radius (scale/type.ts, range.ts, properties.ts zero, domain.ts): a polar position scale is linear (or the type asked for) over
  // [0, 2pi] / [0, min(width, height) / 2]; a discrete field is a band scale on an arc and a point scale under a label, a time unit a time scale;
  // the stacked channel spans its start and end
  // (a channel without a scale is a field of the encoding all the same: it takes part in deciding what stacks)
  const polarStackS = polarStackOf(fieldsIn, mark)
  for (const channel of ['theta', 'radius'] as const) {
    const polarDef = scaledFieldOn(fields, channel)
    if (!polarDef || (mark !== 'arc' && mark !== 'text')) continue
    const sc = numericScale(channel, polarDef, channel === 'theta' ? [0, 6.283185307179586] : [0, { signal: 'min(width,height)/2' }], !polarDef.bin)
    const asked = polarDef.scale?.type as string | undefined
    if (isDiscreteType(polarDef.type)) {
      sc.type = asked === 'band' || asked === 'point' ? asked : mark === 'arc' ? 'band' : 'point'
      // (a discrete scale is ordered by its domain's sort, not reversed by a descending sort - a `reverse` the spec wrote stays)
      if (polarDef.scale?.reverse === undefined) delete sc.reverse
    } else if (polarDef.type === 'temporal' && asked === undefined) {
      sc.type = polarDef.tu?.utc ? 'utc' : 'time'
      delete sc.zero
    }
    // (a normalized stack spans 0 to 1 whatever it holds)
    if (polarStackS?.fieldChannel === channel && explicitDomainOf(polarDef) === undefined) sc.domain = polarStackS.offset === 'normalize' ? [0, 1] : { data: dataName, fields: [`${polarStackS.field}_start`, `${polarStackS.field}_end`] }
    scales.push(sc)
  }

  // the colour scales: one for each paint channel that has a field
  // (range.ts: a rect or a geoshape is coloured from the heatmap scheme; an image, which is laid out as a rect, is not one)
  const heatmapMark = (mark === 'rect' && !(isObject(spec.mark) && spec.mark.$image === true)) || mark === 'geoshape'
  for (const colorScaleName of PAINT_CHANNELS) {
    const colorDef = fieldDefOn(fields, colorScaleName)
    const numericAggregate = colorDef?.aggregate != null && ['count', 'distinct', 'valid', 'missing'].includes(colorDef.aggregate)
    if (colorDef) {
      if (isDiscreteType(colorDef.type) && !numericAggregate) {
        // nominal colours are categorical; an ORDINAL field gets vega-lite's sequential 'ordinal' ramp, interpolated in hcl. A point or
        // bin-ordinal scale asked of the field spreads the colour range over its values.
        const colorType = nonPositionScaleType('color', colorDef)
        const cs = colorDef.scale ?? {}
        scales.push({
          name: colorScaleName,
          type: colorType,
          domain: sortedDomain(colorDef, dataName, dc),
          range: rangeRef(colorDef, dataName, cs.range) ?? (cs.scheme != null && scalePropApplies('color', colorType, 'scheme') ? schemeRange(cs.scheme) : colorType === 'ordinal' ? (colorDef.type === 'ordinal' ? 'ordinal' : 'category') : cs.domainMid != null ? 'diverging' : 'ramp'),
          ...(colorDef.type === 'ordinal' && scalePropApplies('color', colorType, 'interpolate') ? { interpolate: 'hcl' } : {}),
        })
        forwardScaleProps(scales[scales.length - 1]!, colorDef, colorScaleName, SCALE_BUILT_PROPS)
      } else {
        const cs = colorDef.scale ?? {}
        // scale/type.ts defaultType: a binned quantitative colour is a bin-ordinal scale over the bins (no domain of its own)
        const binOrdinalColor = colorDef.bin && colorDef.type === 'quantitative' && (cs.type === undefined || cs.type === 'bin-ordinal') && !numericAggregate
        if (binOrdinalColor) {
          scales.push({
            name: colorScaleName,
            type: 'bin-ordinal',
            domain: undefined,
            range: cs.range != null ? rangeRef(colorDef, dataName, cs.range) : cs.scheme != null ? schemeRange(cs.scheme) : heatmapMark ? 'heatmap' : 'ramp',
            bins: { signal: binNames(colorDef.binParams!, colorDef.field).signal },
            interpolate: 'hcl',
            // (a bin-ordinal scale is discrete: a descending sort does not reverse it)
            ...(cs.reverse !== undefined ? { reverse: Boolean(cs.reverse) } : {}),
          })
        } else {
        // a temporal colour field is a time scale, whatever its time unit (scale/type.ts defaultType)
        const colorScaleType = colorScaleTypeOf(colorDef)
        scales.push({
          name: colorScaleName,
          type: colorScaleType,
          domain: explicitDomainOf(colorDef) !== undefined
            ? explicitDomainValue(explicitDomainOf(colorDef), colorDef)
            // domain.ts: a time unit with a band end spans start..end
            : colorDef.datumOnly ? datumDomain(colorDef)
            : colorDef.tu && colorDef.type === 'temporal' && ['time', 'utc'].includes(colorScaleType) && bandPositionOf(spec, mark, colorDef, false) !== undefined
              ? { data: dataName, fields: [timeUnitField(colorDef), `${timeUnitField(colorDef)}_end`] }
              : { data: dataName, field: aggFieldName(colorDef) },
          // vega-lite's quantitative color range: 'heatmap' scheme for
          // rect/geoshape marks, a ramp otherwise; a domainMid makes it
          // diverging; an explicit scheme replaces the range (probed)
          ...(cs.range != null
            ? { range: rangeRef(colorDef, dataName, cs.range) }
            : cs.scheme != null
              ? { range: schemeRange(cs.scheme) }
              : { range: cs.domainMid != null ? 'diverging' : heatmapMark ? 'heatmap' : 'ramp' }),
          // vega-lite sets the colorspace for continuous color scales (probed:
          // interpolate hcl on ramp/scheme/diverging alike)
          interpolate: 'hcl',
          ...(cs.reverse !== undefined
            ? { reverse: Boolean(cs.reverse) }
            : colorDef.sort === 'descending' ? { reverse: true } : {}),
          ...(cs.domainMin !== undefined && scalePropApplies('color', colorScaleType, 'domainMin') ? { domainMin: cs.domainMin } : {}),
          ...(cs.domainMax !== undefined && scalePropApplies('color', colorScaleType, 'domainMax') ? { domainMax: cs.domainMax } : {}),
          ...(cs.domainMid !== undefined && scalePropApplies('color', colorScaleType, 'domainMid') ? { domainMid: cs.domainMid } : {}),
          ...(cs.bins !== undefined && scalePropApplies('color', colorScaleType, 'bins') ? { bins: cs.bins } : {}),
          ...(!scalePropApplies('color', colorScaleType, 'zero')
            ? {}
            : { zero: (cs.zero as boolean | undefined) ?? (explicitDomainOf(colorDef) !== undefined && isContinuousScaleType(colorScaleType) ? zeroForCustomDomain(explicitDomainOf(colorDef)) : false) }),
          // (scale/domain.ts: a binned field's continuous scale spans the bins; it carries the bins too)
          ...(colorDef.bin && colorDef.type === 'quantitative' && explicitDomainOf(colorDef) === undefined ? { bins: { signal: binNames(colorDef.binParams!, colorDef.field).signal } } : {}),
        })
        forwardScaleProps(scales[scales.length - 1]!, colorDef, colorScaleName, SCALE_BUILT_PROPS)
        if (colorDef.bin && colorDef.type === 'quantitative' && explicitDomainOf(colorDef) === undefined) {
          const last = scales[scales.length - 1]!
          last.domain = { signal: `[${binNames(colorDef.binParams!, colorDef.field).signal}.start, ${binNames(colorDef.binParams!, colorDef.field).signal}.stop]` }
        }
        }
      }
    }
  }

  // the user's scale properties on the non-positional channels count as explicit too
  for (const f of fields) {
    if (!f.scale || f.channel === 'x' || f.channel === 'y') continue
    const sc = scales.find((x) => x.name === f.channel)
    if (sc && !EXPLICIT_SCALE_PROPS.has(sc)) recordExplicit(sc, f.scale)
  }
  // the scales of a unit come in the order of the channels (vega-lite's), whichever order they were made in
  // (each scale's place is looked up once; most units make them in that order already, and a sort is stable)
  const ranks = scales.map((sc) => { const i = UNIT_CHANNEL_ORDER.indexOf(String(sc.name)); return i < 0 ? UNIT_CHANNEL_ORDER.length : i })
  return ranks.every((r, i) => i === 0 || ranks[i - 1]! <= r) ? scales : scales.map((sc, i) => [sc, ranks[i]!] as const).sort((a, b) => a[1] - b[1]).map(([sc]) => sc)
}

function rangeRef(def: FieldDef, dataName: string, range: unknown): unknown {
  // scale/range.ts: a range given as a field ({field}) is read from the main data, sorted by the scale's own field
  return isObject(range) && typeof range.field === 'string' ? { data: dataName, field: range.field, sort: { op: 'min', field: aggFieldName(def) } } : range
}

/** A scale `scheme` (a name or {name, extent, count}) as a Vega range scheme object. */
function schemeRange(scheme: unknown): Record<string, unknown> {
  // (a scheme given as an `{expr}` is the scheme's name read at run time: `{scheme: {signal}}`, as the output turns every `{expr}` into one)
  if (isObject(scheme) && typeof scheme.expr === 'string' && Object.keys(scheme).length === 1) return { scheme }
  if (isObject(scheme)) {
    const { name, ...rest } = scheme
    return { scheme: name, ...rest }
  }
  return { scheme }
}

/**
 * scale/domain.ts parseDomainForChannel: the domain of a position with a secondary channel is the union of the two channels' domains
 * (mergeDomains), each made as the channel's own: a discrete position's is sorted (domainSort), the secondary's is not, and a time unit
 * spans start..end wherever it has a band (the primary has none when a secondary is encoded, a typed secondary does).
 */
function unionPositionalDomain(def: FieldDef, def2: FieldDef, dataName: string, mark: string, orient: string, fields: FieldDef[], dc: DomainCtx): unknown {
  return mergeDomains([...domainParts(positionalDomain(def, dataName, mark, orient, fields, dc)), ...domainParts(secondaryDomain(def2, dataName, mark, positionalScaleType(mark, def), dc))])
}

/** A domain as the references it is made of: one over several fields of a data set is one reference to each. */
function domainParts(domain: unknown): unknown[] {
  if (!isObject(domain) || typeof domain.data !== 'string' || !Array.isArray(domain.fields)) return [domain]
  return (domain.fields as unknown[]).map((field) => ({ data: domain.data, field }))
}

/** Whether the encoding gives a position a constant second channel (`x2: {value}`): no field def stands for it, but it ranges the position all the same. */
function hasConstantSecond(spec: VLSpec, pos: 'x' | 'y'): boolean {
  const written = isObject(spec.encoding) ? (spec.encoding as Record<string, unknown>)[`${pos}2`] : undefined
  return isObject(written) && written.value !== undefined && written.field === undefined && written.datum === undefined
}

/**
 * The reference to a secondary position (x2, y2) in its first channel's scale: its field, on a band scale at the middle of the band. A
 * secondary that says it is temporal and has a time unit, though, is a point in its band as the first channel's would be: the middle of
 * it unless the mark's band position says otherwise (valueref.ts midPoint).
 */
function secondaryRef(spec: VLSpec, mark: string, pos: 'x' | 'y', primary: FieldDef | undefined, def2: FieldDef): Record<string, unknown> {
  const scaleType = primary !== undefined ? positionalScaleType(mark, primary) : undefined
  const bandPosition = def2.tu && def2.raw.type !== undefined && def2.type === 'temporal' && (scaleType === 'time' || scaleType === 'utc') ? bandPositionOf(spec, mark, def2, false) : undefined
  if (bandPosition) {
    const start = aggFieldName(def2)
    if (bandPosition === 1) return { scale: pos, field: `${start}_end` }
    return { signal: `scale(${JSON.stringify(pos)}, ${1 - bandPosition} * datum[${JSON.stringify(start)}] + ${bandPosition} * datum[${JSON.stringify(`${start}_end`)}])` }
  }
  return { scale: pos, field: aggFieldName(def2), ...(scaleType === 'band' ? { band: 0.5 } : {}) }
}

/** The domain of a secondary position channel (x2, y2) on its own. */
function secondaryDomain(def: FieldDef, dataName: string, mark: string, scaleType: string, dc: DomainCtx): unknown {
  if (def.datumOnly) return datumDomain(def)
  // (a secondary field is a time unit with a band end only when it says it is temporal: domain.ts hasBandEnd reads a typed field def)
  if (def.tu && def.type === 'temporal' && def.raw.type !== undefined && (scaleType === 'time' || scaleType === 'utc')) {
    const bp = bandPositionOf({ config: dc.specConfig } as VLSpec, mark, def, false)
    if (bp !== undefined) return { data: dataName, fields: [timeUnitField(def), `${timeUnitField(def)}_end`] }
  }
  return { data: dataName, field: aggFieldName(def) }
}

function positionalDomain(def: FieldDef, dataName: string, mark: string, orient: string, fields: FieldDef[] | undefined, dc: DomainCtx): unknown {
  if (def.datumOnly) return datumDomain(def)
  const unagg = unaggregatedDomain(def, dataName, dc.cfg)
  if (unagg !== undefined) return unagg
  if (def.bin && binDiscrete(def)) return sortedDomain(def, dataName, dc)
  if (def.bin && isPrebinned(def)) {
    // (the field says where the bins start; the secondary channel, which a pre-binned field comes with, says where they end)
    return { data: dataName, field: binNames(def.binParams!, def.field).start }
  }
  if (def.bin) {
    const sig = binNames(def.binParams!, def.field).signal
    return { signal: `[${sig}.start, ${sig}.stop]` }
  }
  if (def.timeUnit && !isDiscreteType(def.type) && def.type === 'temporal' && ['time', 'utc'].includes(positionalScaleType(mark, def))) {
    // domain.ts: a time unit with a band end spans start..end (the offsetted rect fields off the middle of a rect's band)
    const hasSecondary = dc.ranged?.has(def.channel) ?? (fields ?? []).some((g) => g.channel === `${def.channel}2`)
    const bp = bandPositionOf({ config: dc.specConfig } as VLSpec, mark, def, hasSecondary)
    if (bp !== undefined) {
      const offsetted = RECT_BASED_MARKS.has(mark) && bp !== 0.5 && (def.channel === 'x' || def.channel === 'y')
      return { data: dataName, fields: [timeUnitField(def) + (offsetted ? '_offsetted_rect_start' : ''), timeUnitField(def) + (offsetted ? '_offsetted_rect_end' : '_end')] }
    }
  }
  if (isDiscreteType(def.type)) return sortedDomain(def, dataName, dc)
  const measureChannel = STACK_BY_DEFAULT_MARKS.has(mark)
    ? (potentialStackChannel(mark, orient, fields ?? []) ?? (orient === 'vertical' ? 'y' : 'x'))
    : orient === 'vertical' ? 'y' : 'x'
  const stacked = isStacked(def, mark, orient, fields)
  // (an explicit stack names its own channel as the measure, whatever the orientation of the mark)
  if (stacked && (def.channel === measureChannel || (def.stack != null && def.stack !== false))) {
    // (a normalized stack spans 0 to 1 whatever it holds; a normalize that does not stack - an aggregate with nothing to split by, a
    // ranged mark - is the data's own domain)
    if (def.stack === 'normalize') return [0, 1]
    return { data: dataName, fields: [`${aggFieldName(def)}_start`, `${aggFieldName(def)}_end`] }
  }
  return { data: dataName, field: aggFieldName(def) }
}

/**
 * vega-lite stack.ts `potentialStackedChannel` (cartesian x/y): the encoding,
 * not only the mark's orient, decides which channel is the stack measure.
 * Notably a bar with orient:horizontal over a nominal x and quantitative y
 * still stacks y upstream.
 */
function potentialStackChannel(mark: string, orientOf: string, fields: FieldDef[]): 'x' | 'y' | undefined {
  // (stack.ts potentialStackedChannel reads the mark def's orient, which is none where the encoding gives it none)
  const known = fields.find((f) => RAW_ORIENT.has(f))
  const orient = known !== undefined ? RAW_ORIENT.get(known) : orientOf
  const xDef = fieldOn(fields, 'x')
  const yDef = fieldOn(fields, 'y')
  // (stack.ts: a datum, or the field of a condition, is not a field of the encoding)
  const isField = (f: FieldDef | undefined): f is FieldDef => f != null && f.field != null && !f.datumOnly && !f.fromCondition
  const isUQ = (f: FieldDef | undefined): f is FieldDef =>
    isField(f) && f.type === 'quantitative' && !f.bin
  const cartesian = mark === 'bar' || mark === 'area'
  if (isField(xDef) && isField(yDef)) {
    if (isUQ(xDef) && isUQ(yDef)) {
      if (xDef.stack) return 'x'
      if (yDef.stack) return 'y'
      if (!!xDef.aggregate !== !!yDef.aggregate) return xDef.aggregate ? 'x' : 'y'
      if (cartesian) return orient === 'horizontal' ? 'x' : 'y'
    } else if (isUQ(xDef)) {
      return 'x'
    } else if (isUQ(yDef)) {
      return 'y'
    }
  } else if (isUQ(xDef)) {
    if (cartesian && orient === 'vertical') return undefined
    return 'x'
  } else if (isUQ(yDef)) {
    if (cartesian && orient === 'horizontal') return undefined
    return 'y'
  }
  return undefined
}

/** stack.ts STACK_BY_DEFAULT_MARKS: the marks that stack a quantitative position unless told not to. */
const STACK_BY_DEFAULT_MARKS: ReadonlySet<string> = new Set(['bar', 'area', 'arc'])

/** stack.ts STACKABLE_MARKS: the marks a stack can be asked of at all. */
const STACKABLE_MARKS: ReadonlySet<string> = new Set(['arc', 'bar', 'area', 'rule', 'point', 'circle', 'square', 'line', 'text', 'tick'])

const STACKABLE_CHANNELS: ReadonlySet<string> = new Set(['x', 'y', 'theta', 'radius'])

function isStacked(def: FieldDef, mark: string, orient: string, allFields?: FieldDef[]): boolean {
  // (stack.ts: only a position that has a scale stacks; a stack on any other channel, a longitude included, changes nothing)
  if (!STACKABLE_CHANNELS.has(def.channel)) return false
  // (stack.ts STACKABLE_MARKS: a rect, a trail, an image or a geoshape never stacks, whatever the channel says)
  if (!STACKABLE_MARKS.has(mark)) return false
  // an explicit stack applies to any stackable mark (the sweep's point stack cases);
  // bar/area/arc additionally stack by default.
  const explicit = def.stack != null && def.stack !== false && def.stack !== 'wiggle'
  if (!STACK_BY_DEFAULT_MARKS.has(mark) && !explicit) return false
  // (stack.ts: the encoding decides which channel is the measure - an explicit stack only sets the offset of that channel, it does not
  // choose the channel)
  const measureChannel = potentialStackChannel(mark, orient, allFields ?? [])
  if (def.channel !== measureChannel) return false
  if (def.type !== 'quantitative' || def.bin || def.datumOnly) return false
  // explicit stack false/null opts out; 'wiggle' compiles to a plain
  // unstacked measure (vega's Stack transform only supports zero/center/
  // normalize)
  if (def.stack === false || def.stack === null || def.stack === 'wiggle') return false
  if (allFields) {
    // vega-lite's stack law (stack.ts): an aggregate anywhere in the
    // encoding with no *unaggregated* stack-by series disables stacking;
    // ranged marks never stack.
    const dimChannel = measureChannel === 'x' ? 'y' : 'x'
    const stackBy = stackByFields(allFields, dimChannel, aggFieldName(def))
    if (allFields.some((f) => f.aggregate) && stackBy.length === 0) return false
    // (stack.ts: a ranged STACK field - its own secondary channel - never stacks; the other axis may be ranged)
    if (def.secondDatum || allFields.some((f) => f.channel === `${def.channel}2` && f.field && !f.fromCondition)) return false
  }
  return true
}

/** What a discrete scale domain needs to resolve a sort definition. */
interface DomainCtx {
  /** the positions whose second channel the unit encodes at all (a constant `x2: {value}` counts) */
  ranged?: ReadonlySet<string>
  /** the spec's config (band positions read the mark config) */
  specConfig?: unknown
  /** the raw (pre-aggregate) dataset sort-by-field/array domains read */
  rawName: string
  fields: FieldDef[]
  mark: string
  orient: string
  series: FieldDef[]
  cfg: ScaleCfg
}

/** The domain of an aggregated field that also tracks its unaggregated extent (min/max of the raw values). */
function unaggregatedDomain(def: FieldDef, dataName: string, cfg: ScaleCfg): unknown {
  return usesUnaggregatedDomain(def, cfg) ? { data: dataName, fields: [genName('min', def.field), genName('max', def.field)] } : undefined
}

/**
 * vega-lite scale/domain.ts parseSingleChannelDomain: a `domain` that is not 'unaggregated' is the scale's domain as
 * written -- an array, a `{signal}` / `{expr}` object, or a bare string / number / `true` that vega itself then refuses
 * (`Undefined data set name`). A `{unionWith}` object is not read here: `applyDomainUnion` joins it to the default domain.
 */
function explicitDomainOf(def: FieldDef): unknown | undefined {
  const d = def.scale?.domain
  if (Array.isArray(d)) return d
  // (a signal is the domain; an `{expr}` is one once expression references become signals - init.ts replaceExprRef)
  if (isObject(d) && typeof d.signal === 'string') return { signal: d.signal }
  if (isObject(d) && typeof d.expr === 'string') return { signal: d.expr }
  if (d && d !== 'unaggregated' && !isObject(d)) return d
  return undefined
}

/**
 * The emitted form of an explicit domain: an array of a temporal field (or one with a time unit) is a list of `datetime(...)`
 * signals (vega-lite 6.5); any other array keeps its values, an `{expr}` becoming a signal; a scalar is passed through.
 */
function explicitDomainValue(explicit: unknown, def: FieldDef): unknown {
  if (!Array.isArray(explicit)) return explicit
  const unit = def.tu?.unit
  if (def.type === 'temporal' || unit !== undefined) {
    return explicit.map((v) => ({ signal: domainValueExpr(v, def.type, unit) }))
  }
  return explicit.map((v) => (isObject(v) && typeof v.expr === 'string' ? { signal: v.expr } : v))
}

/** A `domain: {param}` is a custom domain too (scale/properties.ts zero()): the scale does not widen it to include zero. */
const isParamDomain = (def: FieldDef): boolean => isObject(def.scale?.domain) && typeof (def.scale?.domain as Record<string, unknown>).param === 'string'

/** vega-lite scale/properties.ts zero(): with a custom domain only one that spans 0 keeps zero. */
function zeroForCustomDomain(explicit: unknown): boolean {
  if (!Array.isArray(explicit) || explicit.length === 0) return false
  const first = explicit[0]
  const last = explicit[explicit.length - 1]
  return typeof first === 'number' && first <= 0 && typeof last === 'number' && last >= 0
}

/**
 * vega-lite `domainSort` for a discrete scale: the field's domain read from the
 * main table (ascending/descending) or from the RAW table sorted by an
 * aggregate of another field (sort by field/encoding) or by the sort-array
 * index. `sort: null` leaves the domain in data order.
 */
function sortedDomain(def: FieldDef, dataName: string, dc: DomainCtx): unknown {
  if (def.datumOnly) return datumDomain(def)
  const explicit = explicitDomainOf(def)
  if (explicit !== undefined) {
    // (domain.ts: an explicit domain is the domain; vega-lite does not sort it)
    if (isObject(def.raw)) ignore(def.raw as Record<string, unknown>, 'sort', 'an explicit domain is not sorted')
    return explicitDomainValue(explicit, def)
  }
  const field = aggFieldName(def)
  const main = { data: dataName, field }
  const sort = def.sort
  // (the categories of a binned field are ordered whatever the sort says)
  if (sort === null) return def.bin ? { ...main, sort: true } : main
  // domain.ts: the categories of a binned field are the bins' texts, in the order of their starts
  if (binDiscrete(def) && (sort === undefined || sort === 'ascending' || sort === 'descending')) {
    return { ...main, sort: { field: binNames(def.binParams!, def.field).start, op: 'min', ...(sort === 'descending' ? { order: 'descending' } : {}) } }
  }
  if (sort === undefined || sort === 'ascending') return { ...main, sort: true }
  // vega-lite assembles {op: 'min', field: <the domain field>, order} as just {order}
  if (sort === 'descending') return { ...main, sort: { order: 'descending' } }
  const raw = { data: dc.rawName, field }
  if (Array.isArray(sort)) return { ...raw, sort: { op: 'min', field: sortIndexName(def) } }
  if (isObject(sort)) {
    // stacked measure: a sort by anything that is not a stack dimension defaults to 'sum'
    const stackedDef = dc.fields.find((f) => isStacked(f, dc.mark, dc.orient, dc.fields))
    const stacked = stackedDef !== undefined
    const dims = new Set<string>([
      ...dc.series.map((f) => f.field),
      ...dc.fields.filter((f) => f !== stackedDef && (f.channel === 'x' || f.channel === 'y' || f.channel === 'xOffset' || f.channel === 'yOffset')).map((f) => f.field),
    ])
    const order = (sort.order as string | null | undefined) ?? undefined
    if (sort.encoding !== undefined) {
      const target = fieldOn(dc.fields, sort.encoding)
      if (!target) throw new VLCompileError(`sort by encoding "${String(sort.encoding)}": that channel is not encoded`)
      if (target.argAgg) throw new VLCompileError('sorting by an argmax/argmin encoding is not supported')
      const isStackedMeasure = stacked && !dims.has(target.field)
      const op = target.aggregate ?? (isStackedMeasure ? 'sum' : 'min')
      return {
        ...raw,
        sort: { op, ...(target.aggregate === 'count' || target.field === '__count' ? {} : { field: target.field }), ...(order ? { order } : {}) },
      }
    }
    if (sort.field !== undefined || sort.op !== undefined) {
      const sortField = sort.field !== undefined ? flatField(String(sort.field)).key : undefined
      // a count counts the records of each value, whatever field it names; a sort by the domain's own field is the domain's own order
      if (sort.op === 'count') {
        // (a count counts the records of each value: the field it names is not read)
        ignore(sort, 'field', 'a count reads no field')
        return { ...raw, sort: { op: 'count', ...(order ? { order } : {}) } }
      }
      if (sortField === field) {
        // (an operation over the domain's own field orders the domain as the field does: vega-lite reads no op there)
        ignore(sort, 'op', 'a sort by the domain\'s own field is its own order')
        return order === 'descending' ? { ...raw, sort: { order: 'descending' } } : { ...raw, sort: true }
      }
      const isStackedMeasure = stacked && !(sortField !== undefined && dims.has(sortField))
      const op = (sort.op as string | undefined) ?? (isStackedMeasure ? 'sum' : 'min')
      return { ...raw, sort: { op, ...(sortField !== undefined ? { field: sortField } : {}), ...(order ? { order } : {}) } }
    }
    // {order} alone is neither a field nor an encoding sort: vega-lite leaves the domain unsorted
    return main
  }
  throw new VLCompileError(`unsupported sort ${JSON.stringify(sort)}`)
}

// --- axis label angle defaults (vega-lite getLabelAngle + defaultLabel*) ---

function normalizeAngle(angle: number): number {
  return ((angle % 360) + 360) % 360
}

type Signal = { signal: string }
const normalizeAngleExpr = (angle: Signal): string => `(((${angle.signal} % 360) + 360) % 360)`

/** axis/properties.ts defaultLabelBaseline(angle, orient, channel): the angle, and the orient, may each be a signal. */
function defaultLabelBaseline(angle: number | Signal, orient: string | Signal, channel: string, alwaysIncludeMiddle = false): string | Signal | null {
  const orientIs = (name: string): boolean | string => (typeof orient === 'string' ? orient === name : `(${orient.signal} === "${name}")`)
  if (channel === 'x') {
    if (typeof angle !== 'number') {
      const a = normalizeAngleExpr(angle)
      return { signal: `(45 < ${a} && ${a} < 135) || (225 < ${a} && ${a} < 315) ? "middle" :(${a} <= 45 || 315 <= ${a}) === ${orientIs('top')} ? "bottom" : "top"` }
    }
    if ((45 < angle && angle < 135) || (225 < angle && angle < 315)) return 'middle'
    if (typeof orient !== 'string') return { signal: `${orient.signal} ${angle <= 45 || 315 <= angle ? '===' : '!=='} "top" ? "bottom" : "top"` }
    return (angle <= 45 || 315 <= angle) === (orient === 'top') ? 'bottom' : 'top'
  }
  if (typeof angle !== 'number') {
    const a = normalizeAngleExpr(angle)
    return { signal: `${a} <= 45 || 315 <= ${a} || (135 <= ${a} && ${a} <= 225) ? ${alwaysIncludeMiddle ? '"middle"' : 'null'} : (45 <= ${a} && ${a} <= 135) === ${orientIs('left')} ? "top" : "bottom"` }
  }
  if (angle <= 45 || 315 <= angle || (135 <= angle && angle <= 225)) return alwaysIncludeMiddle ? 'middle' : null
  if (typeof orient !== 'string') return { signal: `${orient.signal} ${45 <= angle && angle <= 135 ? '===' : '!=='} "left" ? "top" : "bottom"` }
  return (45 <= angle && angle <= 135) === (orient === 'left') ? 'top' : 'bottom'
}

/** axis/properties.ts defaultLabelAlign(angle, orient, channel): the angle, and the orient, may each be a signal. */
function defaultLabelAlign(angle: number | Signal, orient: string | Signal, channel: string): string | Signal | null {
  const isX = channel === 'x'
  const startAngle = isX ? 0 : 90
  const mainOrient = isX ? 'bottom' : 'left'
  if (typeof angle !== 'number') {
    const a = normalizeAngleExpr(angle)
    const orientIsMain = typeof orient === 'string' ? orient === mainOrient : `(${orient.signal} === "${mainOrient}")`
    return { signal: `(${startAngle ? `(${a} + 90)` : a} % 180 === 0) ? ${isX ? null : '"center"'} :(${startAngle} < ${a} && ${a} < ${180 + startAngle}) === ${orientIsMain} ? "left" : "right"` }
  }
  if ((angle + startAngle) % 180 === 0) return isX ? null : 'center'
  if (typeof orient !== 'string') return { signal: `${orient.signal} ${startAngle < angle && angle < 180 + startAngle ? '===' : '!=='} "${mainOrient}" ? "left" : "right"` }
  return ((startAngle < angle && angle < 180 + startAngle) === (orient === mainOrient)) ? 'left' : 'right'
}

// --- axes --------------------------------------------------------------------

/** The mark whose axis rules apply: an image mark is laid out as a rect but is not one. */
const axisMark = (markRaw: unknown, mark: string): string => (isObject(markRaw) && markRaw.$image ? 'image' : mark)

/** The properties of a Vega axis (vega-lite's Axis): what an axis `style` can set. */
const AXIS_PROPERTIES: ReadonlySet<string> = new Set(`aria bandPosition description domain domainCap domainColor domainDash domainDashOffset domainOpacity domainWidth format formatType grid gridCap gridColor gridDash gridDashOffset gridOpacity gridWidth labelAlign labelAngle labelBaseline labelBound labelColor labelFlush labelFlushOffset labelFont labelFontSize labelFontStyle labelFontWeight labelLimit labelLineHeight labelOffset labelOpacity labelOverlap labelPadding labelSeparation labels maxExtent minExtent offset orient position tickBand tickCap tickColor tickCount tickDash tickDashOffset tickExtra tickMinStep tickOffset tickOpacity tickRound tickSize tickWidth ticks title titleAlign titleAnchor titleAngle titleBaseline titleColor titleFont titleFontSize titleFontStyle titleFontWeight titleLimit titleLineHeight titleOpacity titlePadding titleX titleY translate values zindex`.split(' '))

/** axis/parse.ts propsToAlwaysIncludeConfig: the axis properties vega-lite writes from config.axis (they are not all Vega's config). */
const ALWAYS_FROM_CONFIG: ReadonlySet<string> = new Set(['grid', 'translate', 'format', 'formatType', 'orient', 'labelExpr', 'tickCount', 'position', 'tickMinStep'])

function buildAxes(fields: FieldDef[], mark: string, scales: ScaleSpec[], scaleName?: string, gridScaleOverride?: string, config?: Record<string, unknown>, ranged: ReadonlySet<string> = NO_RANGED): Record<string, unknown>[] {
  // Vega-lite emits every grid axis before every label axis (paint order:
  // grids under the domain/labels). Emitting per-channel [grid, label] leaves a
  // later channel's grid line above an earlier channel's domain line.
  const gridAxes: Record<string, unknown>[] = []
  const labelAxes: Record<string, unknown>[] = []
  const scaleByName = new Map(scales.map((s) => [s.name, s]))

  // x axes come before y axes whatever the encoding order (vega-lite assembles x then y)
  for (const def of [...fields].sort((a, b) => Number(a.channel !== 'x') - Number(b.channel !== 'x'))) {
    if (!POSITIONAL.has(def.channel) || (def.channel !== 'x' && def.channel !== 'y')) continue
    if (def.axis === null) continue
    // a rect over a discrete field draws its axis above the cells (axis/properties.ts defaultZindex)
    const axisZindex = mark === 'rect' && (isDiscreteType(def.type) || (def.type === 'quantitative' && def.bin)) ? 1 : 0
    // config.axis seeds both channels; config.axisX/axisY override it; the
    // channel's own axis definition wins last (vega-lite axis config cascade).
    const cfgAxis = isObject(config?.axis) ? (config!.axis as Record<string, unknown>) : {}
    const cfgChannelAxis = isObject(config?.[def.channel === 'x' ? 'axisX' : 'axisY'])
      ? (config![def.channel === 'x' ? 'axisX' : 'axisY'] as Record<string, unknown>)
      : {}
    // (a position without a scale, `scale: null`, has no axis: axis/parse.ts parses one per scale)
    const sc = scaleByName.get(scaleName ?? def.channel)
    if (sc === undefined) continue
    const axisBand = sc.type === 'band' && isObject(config?.axisBand)
      ? (config!.axisBand as Record<string, unknown>)
      : undefined
    // config.axis seeds both channels; config.axisX/axisY override it;
    // config.axisBand overrides both for band scales; the channel's own axis
    // definition wins last (vega-lite axis config cascade).
    // (axis/config.ts getAxisConfigs: config.axis, then the block of the axis' orient - axisTop, axisBottom, ... - then axisX / axisY)
    const orientOfAxis = (isObject(def.axis) ? (def.axis as Record<string, unknown>).orient : undefined) ?? cfgChannelAxis.orient ?? cfgAxis.orient ?? (def.channel === 'x' ? 'bottom' : 'left')
    const cfgOrientAxis = typeof orientOfAxis === 'string' && isObject(config?.[`axis${orientOfAxis[0]!.toUpperCase()}${orientOfAxis.slice(1)}`])
      ? (config![`axis${orientOfAxis[0]!.toUpperCase()}${orientOfAxis.slice(1)}`] as Record<string, unknown>)
      : {}
    const userAxis: Record<string, unknown> | undefined = {
      ...cfgAxis,
      ...cfgOrientAxis,
      ...cfgChannelAxis,
      ...(axisBand ?? {}),
      ...(def.axis ?? {}),
    }
    if (userAxis.disable === true) continue
    // (axis/parse.ts getAxisConfig: an axis' `style` names the entries of config.style whose axis properties it takes, under the properties the
    // axis itself gives; no `style` is written on the Vega axis)
    const styled = new Set<string>()
    if (userAxis.style !== undefined) {
      const named = isObject(config?.style) ? (config!.style as Record<string, unknown>) : {}
      const fromStyle: Record<string, unknown> = {}
      for (const name of ([] as unknown[]).concat(userAxis.style)) {
        const block = typeof name === 'string' ? named[name] : undefined
        if (isObject(block)) for (const [k, v] of Object.entries(block)) if (AXIS_PROPERTIES.has(k) && v !== undefined) fromStyle[k] = v
      }
      delete userAxis.style
      for (const [k, v] of Object.entries(fromStyle)) if (!isObject(def.axis) || (def.axis as Record<string, unknown>)[k] === undefined) { userAxis[k] = v; styled.add(k) }
    }
    // (axis/parse.ts parseAxis: what the axis' own definition, config.axisBand and config.style give is written on the Vega axis; what config.axis,
    // the config of the orient and config.axisX / axisY give stays in the Vega config, where Vega reads it - but for the few properties vega-lite always
    // writes (`propsToAlwaysIncludeConfig`) and for a signal)
    const ownAxis = isObject(def.axis) ? (def.axis as Record<string, unknown>) : {}
    const fromConfigOnly = (k: string): boolean => {
      const v = userAxis[k]
      if (Object.hasOwn(ownAxis, k) || styled.has(k) || (axisBand !== undefined && Object.hasOwn(axisBand, k))) return false
      if (ALWAYS_FROM_CONFIG.has(k) || (isObject(v) && (typeof v.signal === 'string' || typeof v.expr === 'string' || v.condition !== undefined))) return false
      return true
    }
    // (axis/properties.ts values: a DateTime among the values is the date it names)
    if (Array.isArray(userAxis.values)) userAxis.values = valueArray(userAxis.values, def.type, def.tu && !def.tu.binned ? def.tu.unit : undefined)
    // the computed zindex is explicit in vega-lite's axis, so a config zindex (Vega config only) never replaces it
    // (only the axis' own zindex and config.axisBand's, which vega-lite merges for band scales, count)
    if ((!isObject(def.axis) || (def.axis as Record<string, unknown>).zindex === undefined) && axisBand?.zindex === undefined) delete userAxis.zindex
    const configTitleSupplied = (cfgAxis.title !== undefined || cfgChannelAxis.title !== undefined)
      && (!isObject(def.axis) || (def.axis as Record<string, unknown>).title === undefined)
    if (configTitleSupplied) delete (userAxis as Record<string, unknown>).title
    // Vega's axisBand block supplies the band tickOffset even though
    // config.axis/axisX/axisY are ignored for it. An explicit axis wins.
    if (sc.type === 'band' && (def.axis == null || (def.axis as Record<string, unknown>).tickOffset === undefined)) {
      if (axisBand?.tickOffset !== undefined) userAxis.tickOffset = axisBand.tickOffset
      else delete (userAxis as Record<string, unknown>).tickOffset
    }
    // vega-lite does not inherit config.axis/axisBand values into compiled axes.
    if (def.axis == null || (def.axis as Record<string, unknown>).values === undefined) {
      delete (userAxis as Record<string, unknown>).values
    }
    const grid = (userAxis?.grid as boolean | undefined) ?? (isContinuousScaleType(sc.type) && !def.bin && !def.datumOnly)
    const hasValues = userAxis.values !== undefined
    const tickCountSignal = def.channel === 'x' ? { signal: 'ceil(width/40)' } : { signal: 'ceil(height/40)' }
    // vega-lite suppresses the default tickCount for these cyclic/sub-day
    // time units (the axis falls back to tickMinStep/vega's default count).
    const suppressTickCount = def.timeUnit != null && ['month', 'hours', 'day', 'quarter'].includes(String(def.timeUnit))
    const orientSide = typeof userAxis?.orient === 'string' ? userAxis.orient : def.channel === 'x' ? 'bottom' : 'left'
    const gridScale = def.channel === 'x'
      ? (gridScaleOverride ?? (scaleByName.get('y') ? 'y' : undefined))
      : scaleByName.get('x')
        ? 'x'
        : undefined

    if (grid) {
      // gridScale extends the grid lines across the OTHER dimension; with no
      // other scale the grid axis stands alone (vega-lite emits it unchanged)
      const gridAxis: Record<string, unknown> = {
        scale: def.channel,
        orient: orientSide,
        ...(gridScale ? { gridScale } : {}),
        grid: true,
        // (axis/properties.ts defaultTickCount: a discrete scale has none, nor does a log one)
        // (and none when the values are given: axis/properties.ts defaultTickCount)
        ...(suppressTickCount || hasValues || ['band', 'point', 'ordinal', 'bin-ordinal', 'log'].includes(sc.type) ? {} : { tickCount: tickCountSignal }),
        domain: false,
        labels: false,
        aria: false,
        maxExtent: 0,
        minExtent: 0,
        ticks: false,
        zindex: axisZindex,
      }
      if (def.tu) {
        const stepExpr = timeUnitMinStepSignal(def.tu)
        if (stepExpr) gridAxis.tickMinStep = { signal: stepExpr }
      }
      // the user's grid-affecting props land on the grid axis too (upstream
      // merges grid+labels into one axis; ours splits them)
      if (userAxis) {
        for (const gk of ['gridColor', 'gridWidth', 'gridDash', 'gridOpacity', 'gridCap', 'tickOffset', 'translate', 'tickBand', 'tickExtra', 'tickCount', 'tickMinStep', 'tickRound', 'values', 'zindex', 'bandPosition', 'offset'] as const) {
          // (a grid property that only the config gives is the Vega config's, as on the label axis)
          if ((userAxis as Record<string, unknown>)[gk] !== undefined && !fromConfigOnly(gk)) gridAxis[gk] = (userAxis as Record<string, unknown>)[gk]
        }
      }
      // axis/properties.ts defaultTickMinStep: an integer format ('d') ticks at whole numbers only
      if (userAxis?.format === 'd') gridAxis.tickMinStep = userAxis.tickMinStep ?? 1
      gridAxes.push(gridAxis)
    }

    const title = configTitleSupplied ? null : axisTitle(def, userAxis, fields)
    const labelAxis: Record<string, unknown> = {
      scale: scaleName ?? def.channel,
      orient: orientSide,
      grid: false,
      zindex: axisZindex,
    }
    // assemble.ts: `titleString ? {title} : {}` - an empty title is no title
    if (title && !(Array.isArray(title) && title.length === 0)) labelAxis.title = title
    if (isContinuousScaleType(sc.type)) {
      if (def.channel === 'x') labelAxis.labelFlush = true
      // log axes carry no explicit tickCount — vega's axis defaults to 10,
      // which drives the log label filter (3/30/300 stay visible)
      if (sc.type !== 'log' && !suppressTickCount && !hasValues) labelAxis.tickCount = def.bin && !isPrebinned(def)
        ? { signal: def.channel === 'x' ? 'ceil(width/10)' : 'ceil(height/10)' }
        : tickCountSignal
      if (def.timeUnit) {
        labelAxis.format = { signal: timeUnitFormatSignal(def.timeUnit) }
        setGuideTimeFormatType(labelAxis, def, sc.type)
        // the minimum tick step is one unit: expressed as a datetime difference
        const stepExpr = def.tu ? timeUnitMinStepSignal(def.tu) : null
        if (stepExpr) labelAxis.tickMinStep = { signal: stepExpr }
      } else if (def.stack === 'normalize') {
        labelAxis.format = (config?.normalizedNumberFormat as string | undefined) ?? '.0%'
      }
    }
    // overlapping labels are thinned unless the field is categorical (axis/properties.ts defaultLabelOverlap; its isObject, vega-util's, is
    // true of an array: a time unit sorted by a list of values is not thinned)
    if ((def.timeUnit && !isObject(def.sort) && !Array.isArray(def.sort)) || (def.type !== 'nominal' && def.type !== 'ordinal')) {
      labelAxis.labelOverlap = sc.type === 'log' || sc.type === 'symlog' ? 'greedy' : true
    }
    if (userAxis?.format === 'd' && labelAxis.tickMinStep === undefined) labelAxis.tickMinStep = userAxis.tickMinStep ?? 1
    // a time unit's duration is the smallest meaningful tick step, whatever the scale type
    if (def.tu && labelAxis.tickMinStep === undefined) {
      const stepExpr = timeUnitMinStepSignal(def.tu)
      if (stepExpr) labelAxis.tickMinStep = { signal: stepExpr }
    }
    // vega-lite's getLabelAngle: an explicit/config labelAngle wins (normalized
    // into [0,360)); otherwise a nominal/ordinal x axis defaults to 270. The
    // align/baseline then derive from the angle for EVERY channel and scale
    // type, not just discrete x — a temporal x with labelAngle 8 anchors its
    // labels left/top exactly like a band axis does.
    {
      const rawAngle = (userAxis as Record<string, unknown> | null | undefined)?.labelAngle
      let angle: number | undefined
      if (typeof rawAngle === 'number') {
        angle = normalizeAngle(rawAngle)
        ;(userAxis as Record<string, unknown>).labelAngle = angle
      } else if (rawAngle === undefined && def.channel === 'x' && (sc.type === 'band' || sc.type === 'point')
          && (def.type === 'nominal' || def.type === 'ordinal') && !def.timeUnit) {
        angle = 270
      }
      const signalAngle = isObject(rawAngle) && (typeof rawAngle.signal === 'string' || typeof rawAngle.expr === 'string')
        ? { signal: (rawAngle.signal ?? rawAngle.expr) as string }
        : undefined
      if (angle !== undefined || signalAngle) {
        // (an angle that config.axis, axisX or the orient's block gives is the config's: the labels are aligned to it, it is not written)
        if (rawAngle === undefined || !fromConfigOnly('labelAngle')) labelAxis.labelAngle = signalAngle ?? angle
        const ua = userAxis as Record<string, unknown> | null | undefined
        // vega-lite's parseAxis computes `orient` from the axis def,
        // config.axisX/axisY, then config.axis — the config.axisBand style
        // block supplies the compiled orient but does NOT feed the label
        // align/baseline rule (probed: axisBand.orient top still aligns 270°
        // labels right). Fall back to the channel's own default for the rule.
        // (an orient that is an expression is a signal: the align and the baseline follow it as it changes)
        const orientOf = (o: unknown): string | Signal | undefined => typeof o === 'string' ? o : isObject(o) && (typeof o.signal === 'string' || typeof o.expr === 'string') ? { signal: (o.signal ?? o.expr) as string } : undefined
        const labelOrient: string | Signal = orientOf(isObject(def.axis) ? (def.axis as Record<string, unknown>).orient : undefined)
          ?? orientOf(cfgChannelAxis.orient) ?? orientOf(cfgAxis.orient) ?? (def.channel === 'x' ? 'bottom' : 'left')
        if (ua?.labelAlign === undefined) {
          const align = defaultLabelAlign(signalAngle ?? angle!, labelOrient, def.channel)
          if (align != null) labelAxis.labelAlign = align
        }
        if (ua?.labelBaseline === undefined) {
          const baseline = defaultLabelBaseline(signalAngle ?? angle!, labelOrient, def.channel)
          if (baseline != null) labelAxis.labelBaseline = baseline
        }
      }
    }
    // vega-lite formats any stack-normalized positional axis as a percentage,
    // even when the scale is discrete (a nominal y stack still gets `.0%`;
    // the labels then read NaN%).
    if (def.stack === 'normalize' && labelAxis.format === undefined) labelAxis.format = (config?.normalizedNumberFormat as string | undefined) ?? '.0%'
    // config.numberFormat is the default format of a quantitative field's axis labels
    if (def.type === 'quantitative' && !def.timeUnit && labelAxis.format === undefined && typeof config?.numberFormat === 'string') labelAxis.format = config.numberFormat
    // a timeUnit on a discrete positional axis still formats with timeFormat
    if (def.timeUnit && !isContinuousScaleType(sc.type)) {
      labelAxis.format = { signal: timeUnitFormatSignal(def.timeUnit) }
      setGuideTimeFormatType(labelAxis, def, sc.type)
    }
    if (userAxis) {
      const formatBefore = labelAxis.format
      for (const [k, v] of Object.entries(userAxis)) {
        if (k === 'grid' || k === 'title' || k === 'orient' || k === 'scale') continue
        if (fromConfigOnly(k)) continue
        setOwn(labelAxis, k, v)
      }
      if (userAxis.orient) labelAxis.orient = userAxis.orient
      // (the axis takes its field's default format where its own is a time format the field does not take)
      if (foreignGuideFormat(def, userAxis.format, userAxis.formatType)) {
        for (const k of Object.keys(userAxis.format as Record<string, unknown>)) ignore(userAxis.format as Record<string, unknown>, k, 'vega-lite drops a time format from a guide that does not format a time')
        if (formatBefore === undefined) delete labelAxis.format
        else labelAxis.format = formatBefore
      }
    }
    // a custom format type moves the label text into the labels encode and leaves vega's own `format` unset
    // (vega-lite axis/encode.ts labels(), format.ts guideFormat)
    {
      const customText = customLabelText(def, userAxis, config as Record<string, unknown> | undefined, def.stack === 'normalize')
      if (customText !== undefined) {
        delete labelAxis.format
        delete labelAxis.formatType
        const enc = (labelAxis.encode ?? (labelAxis.encode = {})) as { labels?: { update?: Record<string, unknown> } }
        const labels = (enc.labels ??= {})
        labels.update = { text: { signal: customText }, ...(labels.update ?? {}) }
      }
    }
    // vega-lite's axis labelExpr is a label text encode (vega has no such axis property)
    if (typeof labelAxis.labelExpr === 'string') {
      const enc = (labelAxis.encode ?? (labelAxis.encode = {})) as { labels?: { update?: Record<string, unknown> } }
      const labels = (enc.labels ??= {})
      const update = (labels.update ??= {})
      update.text = userExpression({ signal: labelExprSignal(labelAxis.labelExpr, update.text) })
      // (vega-lite writes no `labelExpr` on the Vega axis: the encode above labels the ticks)
      delete labelAxis.labelExpr
    }
    // (axis/properties.ts defaultBandPosition, vega-lite 6.5: the axis of a ranged offset marks its bands at the marks' baseline - the band's
    // start along x, its end along y - and labelsPositionSpec puts the labels there too, as Vega leaves them in the middle of the band)
    if (ranged.has(def.channel)) {
      const bandPosition = (labelAxis.bandPosition as number | undefined) ?? (def.channel === 'x' ? 0 : 1)
      labelAxis.bandPosition = bandPosition
      for (const ax of [labelAxis, ...gridAxes.filter((g) => g.scale === labelAxis.scale && g.orient === labelAxis.orient)]) if (ax.bandPosition === undefined) ax.bandPosition = bandPosition
      const enc = (labelAxis.encode ?? (labelAxis.encode = {})) as { labels?: { update?: Record<string, unknown> } }
      const userLabels = enc.labels?.update ?? {}
      if (bandPosition !== 0.5 && !('x' in userLabels) && !('y' in userLabels)) {
        enc.labels = { ...(enc.labels ?? {}), update: { [def.channel]: { scale: labelAxis.scale, signal: 'datum.value', band: bandPosition }, ...userLabels } }
      }
    }
    labelAxes.push(labelAxis)
  }
  return [...gridAxes, ...labelAxes]
}

const NO_RANGED: ReadonlySet<string> = new Set()

/** The positions along which a unit's marks are ranged by an offset (`rangedOffset`). */
function rangedOffsets(spec: VLSpec | undefined, fields: FieldDef[], mark: string): ReadonlySet<string> {
  const out = new Set<string>()
  for (const ch of ['x', 'y'] as const) if (rangedOffset(spec, fields, mark, ch)) out.add(ch)
  return out
}

/**
 * What an axis' title is made of: the axis' own title if it has one, else the title written on its channel or the channel's
 * second channel (x2 / y2), else the default titles of those fields (a field the two share is named once).
 */
function axisTitleParts(def: FieldDef, userAxis: Record<string, unknown> | null | undefined, def2: FieldDef | undefined): GuideTitle {
  if (userAxis && userAxis.title !== undefined) return { kind: 'text', text: userAxis.title as string }
  const titled = (d: FieldDef): TitledField => ({
    key: JSON.stringify([d.field, d.aggregate ?? null, d.bin ? d.binParams ?? d.bin : null, d.tu ? [d.tu.unit, d.tu.utc, d.tu.step ?? null, d.tu.binned ?? null] : null]),
    title: String(channelTitle({ ...d, title: undefined })),
  })
  // (a datum names no field and has no title of its own to give the axis (its own written title is not the axis'): the title is its
  // second channel's, written or the field's, as vega-lite's mergeTitleFieldDefs takes it, or none)
  if (def.datumOnly) {
    if (def2 === undefined) return fieldsTitle()
    const second = writtenTitle(undefined, def2.title)
    return second ? { kind: 'text', text: second.text } : fieldsTitle(titled(def2))
  }
  const written = writtenTitle(def.title, def2?.title)
  if (written) return { kind: 'text', text: written.text }
  return fieldsTitle(titled(def), ...(def2 ? [titled(def2)] : []))
}

/** The second channel (x2 / y2) of an axis' channel, if it holds a field. */
function secondOf(def: FieldDef, fields: readonly FieldDef[]): FieldDef | undefined {
  const channel2 = def.channel === 'x' ? 'x2' : def.channel === 'y' ? 'y2' : undefined
  return channel2 === undefined ? undefined : namedFieldOn(fields, channel2)
}

function axisTitle(def: FieldDef, userAxis?: Record<string, unknown> | null, fields?: FieldDef[]): unknown {
  const parts = axisTitleParts(def, userAxis, fields ? secondOf(def, fields) : undefined)
  // a written title is kept as written (a null one is the absence of a title)
  return parts.kind === 'text' ? parts.text : titleText(parts)
}

// --- legends -----------------------------------------------------------------

/** The paint of a legend's symbols, for the legend of a channel with the user's legend definition (legendSymbolPaint). */
type SymbolPaint = (channel: string, userLegend: Record<string, unknown>) => Record<string, unknown>

function buildLegends(fields: FieldDef[], mark: string, markOpacity: number | { signal: string } | undefined, markFilled: boolean, cfgLegendIn: Record<string, unknown> | undefined, formats: { numberFormat?: string; timeFormat?: string; customFormatTypes?: boolean; numberFormatType?: string; timeFormatType?: string }, paint: { shape?: string | { signal: string } }, symbolPaint: SymbolPaint): Record<string, unknown>[] {
  const legends: Record<string, unknown>[] = []
  // config.legend is a defaults layer: orient/direction keys are translated
  // into the compiled `direction`, everything else merges under the channel's
  // own legend definition.
  const cfgLegend = cfgLegendIn ?? {}
  // Only the properties vega-lite actually forwards from config.legend merge
  // as legend defaults; orient/symbolDirection/gradientDirection are handled
  // separately, and keys like direction/gradientLength are NOT config defaults
  // (upstream leaves them to the channel's own legend definition).
  const cfgDefaults: Record<string, unknown> = {}
  if (cfgLegend.symbolType != null) cfgDefaults.symbolType = cfgLegend.symbolType
  // vega-lite's reduced symbol opacity (init.ts opacity()) does not apply
  // when the encoding is aggregate — the mark legend follows the mark.
  const reducedOpacity = fields.some((f) => f.aggregate) ? undefined : C.pointOpacity
  // a legend is suppressed when a channel it would merge with disables its own (the merged legend is disabled)
  const legendSuppressed = (def: FieldDef): boolean =>
    fields.some((f) => f.legend === null && legendGroupOf(f) === legendGroupOf(def) && legendIsDiscrete(f) === legendIsDiscrete(def))
  const legendsByKey: Record<string, Record<string, unknown>> = {}
  const legendDefs: Record<string, FieldDef> = {}
  const push = (key: string, lg: Record<string, unknown>, def: FieldDef): void => {
    // (legend/properties.ts values: the values of a time are the dates they name)
    if (Array.isArray(lg.values)) lg.values = valueArray(lg.values, def.type, def.tu && !def.tu.binned ? def.tu.unit : undefined)
    // a custom format type moves the label text into the labels encode and leaves vega's `format` unset
    const customText = customLabelText(def, { ...cfgDefaults, ...(def.legend ?? {}) }, formats as Record<string, unknown>, false)
    if (customText !== undefined) {
      delete lg.format
      delete lg.formatType
      const enc = (lg.encode ?? (lg.encode = {})) as { labels?: { update?: Record<string, unknown> } }
      const labels = (enc.labels ??= {})
      labels.update = { text: { signal: customText }, ...(labels.update ?? {}) }
    }
    legendsByKey[key] = lg
    legendDefs[key] = def
    // legend/parse.ts isExplicit: the title is the legend's own, or the field def's title
    if ((isObject(def.legend) && 'title' in def.legend) || (def.title !== undefined && lg.title === def.title)) EXPLICIT_LEGEND_TITLE.add(lg)
  }
  // legend/properties.ts defaultSymbolType: a square for the marks drawn as boxes, a stroke for the lines, else the constant shape or a circle
  const symbolType = paint.shape ?? (['bar', 'rect', 'square'].includes(mark) ? 'square' : ['line', 'trail', 'rule'].includes(mark) ? 'stroke' : 'circle')
  // the colour legends: one for each paint channel with a field (a colour one names the property the colour paints; a trail's is its stroke)
  for (const colorDef of PAINT_CHANNELS.map((ch) => fieldDefOn(fields, ch))) {
    if (!colorDef || colorDef.legend === null || legendSuppressed(colorDef)) continue
    const userLegend = { ...cfgDefaults, ...(colorDef.legend ?? {}) }
    const lg: Record<string, unknown> = { title: legendTitle(colorDef, userLegend, cfgLegend) }
    // only a cyclic (discrete) time unit switches the color legend from a
    // gradient to symbols; year/week/hours/... stay continuous (probed:
    // quantitative color with month/day/quarter → symbol, every other unit →
    // gradient).
    const colorTimeUnitSymbol = colorDef.timeUnit != null
      && ['month', 'day', 'quarter'].includes(String(colorDef.timeUnit))
    // (a legend is a gradient over a continuous scale and a list of symbols over any other, whatever the field's data type)
    const colorScaleType = colorScaleTypeOf(colorDef)
    const colorContinuous = isContinuousScaleType(colorScaleType) && !colorTimeUnitSymbol
    // legend.type:'symbol' forces a symbol legend even on a continuous scale
    const colorGradient = colorContinuous && userLegend.type !== 'symbol'
    if (colorTimeUnitSymbol) lg.type = 'symbol'
    lg[colorDef.channel !== 'color' ? colorDef.channel : mark !== 'trail' && markFilled ? 'fill' : 'stroke'] = colorDef.channel
    if (colorGradient) {
      GRADIENT_LEGENDS.add(lg)
      lg.gradientLength = { signal: 'clamp(height, 64, 200)' }
      const opacity = markOpacity ?? (['point', 'circle', 'square', 'tick'].includes(mark) ? reducedOpacity : undefined)
      // (legend/encode.ts gradient: the legend's own `gradientOpacity`, or the configured one, is the gradient's opacity: no encode then)
      if (opacity && userLegend.gradientOpacity === undefined && cfgLegend.gradientOpacity === undefined) lg.encode = { gradient: { update: { opacity: constRef(opacity) } } }
    } else {
      lg.symbolType = symbolType
      const symUpdate = symbolPaint(colorDef.channel, userLegend)
      if (Object.keys(symUpdate).length) lg.encode = { symbols: { update: symUpdate } }
    }
    applyTimeUnitLegend(lg, colorDef, userLegend, formats)
    for (const [k, v] of Object.entries(userLegend)) {
      if (k === 'title') continue
      if (k === 'type' && v === 'gradient') continue
      setOwn(lg, k, v)
    }
    // strip the VL-only keys and the other type's keys (upstream parity): a
    // gradient legend drops symbol*, a symbol legend drops gradient*
    const isGradient = 'gradientLength' in lg
    for (const k of Object.keys(lg)) {
      if (k === 'title' || k === 'encode' || k === 'fill' || k === 'stroke' || k === 'shape' || k === 'size' || k === 'opacity') continue
      if (isGradient ? (k.startsWith('symbol') || k === 'gradientStroke') : k.startsWith('gradient')) delete lg[k]
    }
    push(colorDef.channel, lg, colorDef)
  }
  // the symbols of the other legends are painted the same way (legend/encode.ts symbols())
  const symbolFor = (channel: string, userLegend: Record<string, unknown>): { symbolType: string | { signal: string }; encode: Record<string, unknown> } => {
    // (symbols with nothing to paint have no encode)
    const update = symbolPaint(channel, userLegend)
    return { symbolType, encode: Object.keys(update).length ? { encode: { symbols: { update } } } : {} }
  }
  const sizeDef = fieldDefOn(fields, 'size')
  if (sizeDef && sizeDef.legend !== null && !legendSuppressed(sizeDef)) {
    // vega-lite gives a standalone size legend the default symbol stroke
    // (#4c78a8) but drops it when a color legend coexists.
    const sizeUser = { ...cfgDefaults, ...(sizeDef.legend ?? {}) }
    if (sizeUser.type === 'gradient') {
      const glg: Record<string, unknown> = {
        [mark === 'trail' ? 'strokeWidth' : 'size']: 'size',
        type: 'gradient',
        gradientLength: sizeUser.gradientLength ?? { signal: 'clamp(height, 64, 200)' },
        title: legendTitle(sizeDef, sizeUser, cfgLegend),
        ...(sizeUser.gradientOpacity === undefined && cfgLegend.gradientOpacity === undefined ? { encode: { gradient: { update: { opacity: constRef(markOpacity ?? reducedOpacity ?? 1) } } } } : {}),
      }
      applyTimeUnitLegend(glg, sizeDef, sizeUser, formats)
      forwardLegendProps(sizeUser, glg, true)
      GRADIENT_LEGENDS.add(glg)
      push('size', glg, sizeDef)
    } else {
    const sizeSym = symbolFor('size', sizeUser)
    const sizeLg: Record<string, unknown> = {
      // (a trail's size scale is its stroke width: vega-lite legend/parse.ts getLegendDefWithScale)
      [mark === 'trail' ? 'strokeWidth' : 'size']: 'size',
      symbolType: sizeSym.symbolType,
      title: legendTitle(sizeDef, sizeUser, cfgLegend),
      ...sizeSym.encode,
    }
    applyTimeUnitLegend(sizeLg, sizeDef, sizeUser, formats)
    forwardLegendProps(sizeUser, sizeLg, false)
    push('size', sizeLg, sizeDef)
    }
  }
  const shapeDefL = fields.find((f) => f.channel === 'shape' && f.field && f.type !== 'geojson')
  if (shapeDefL && shapeDefL.legend !== null && !legendSuppressed(shapeDefL)) {
    const shapeUser = { ...cfgDefaults, ...(shapeDefL.legend ?? {}) }
    const shapeLg: Record<string, unknown> = {
      shape: 'shape',
      symbolType: 'circle',
      title: legendTitle(shapeDefL, shapeUser, cfgLegend),
      // (a filled mark - a point overlay is one - paints the symbols like the mark; an unfilled point strokes them)
      ...symbolFor('shape', shapeUser).encode,
    }
    applyTimeUnitLegend(shapeLg, shapeDefL, shapeUser, formats)
    forwardLegendProps(shapeUser, shapeLg, false)
    push('shape', shapeLg, shapeDefL)
  }
  const strokeWidthLegendDef = fieldDefOn(fields, 'strokeWidth')
  if (strokeWidthLegendDef && strokeWidthLegendDef.legend !== null && !legendSuppressed(strokeWidthLegendDef)) {
    const swUser = { ...cfgDefaults, ...(strokeWidthLegendDef.legend ?? {}) }
    const swSym = symbolFor('strokeWidth', swUser)
    const swLg: Record<string, unknown> = {
      strokeWidth: 'strokeWidth',
      symbolType: swSym.symbolType,
      title: legendTitle(strokeWidthLegendDef, swUser, cfgLegend),
      ...swSym.encode,
    }
    applyTimeUnitLegend(swLg, strokeWidthLegendDef, swUser, formats)
    forwardLegendProps(swUser, swLg, false)
    push('strokeWidth', swLg, strokeWidthLegendDef)
  }
  const strokeDashLegendDef = fieldDefOn(fields, 'strokeDash')
  if (strokeDashLegendDef && strokeDashLegendDef.legend !== null && !legendSuppressed(strokeDashLegendDef)) {
    const sdUser = { ...cfgDefaults, ...(strokeDashLegendDef.legend ?? {}) }
    const sdSym = symbolFor('strokeDash', sdUser)
    const sdLg: Record<string, unknown> = {
      strokeDash: 'strokeDash',
      symbolType: sdSym.symbolType,
      title: legendTitle(strokeDashLegendDef, sdUser, cfgLegend),
      ...sdSym.encode,
    }
    applyTimeUnitLegend(sdLg, strokeDashLegendDef, sdUser, formats)
    forwardLegendProps(sdUser, sdLg, false)
    push('strokeDash', sdLg, strokeDashLegendDef)
  }
  // (vega-lite makes no legend of fillOpacity or strokeOpacity)
  const opacityLegendDef = fieldDefOn(fields, 'opacity')
  if (opacityLegendDef && opacityLegendDef.legend !== null && !legendSuppressed(opacityLegendDef)) {
    const opUser = { ...cfgDefaults, ...(opacityLegendDef.legend ?? {}) }
    const opSym = symbolFor('opacity', opUser)
    const opLg: Record<string, unknown> = {
      opacity: 'opacity',
      symbolType: opSym.symbolType,
      title: legendTitle(opacityLegendDef, opUser, cfgLegend),
      ...opSym.encode,
    }
    applyTimeUnitLegend(opLg, opacityLegendDef, opUser, formats)
    forwardLegendProps(opUser, opLg, false)
    push('opacity', opLg, opacityLegendDef)
  }
  // the legends of the channels, in vega-lite's legend channel order; the ones that read one field become one legend where the legends
  // are assembled (groupLegends), after the layers and views that share a channel have merged theirs
  for (const key of LEGEND_CHANNEL_ORDER.filter((ch) => legendsByKey[ch] !== undefined)) {
    const lg = legendsByKey[key]!
    const def = legendDefs[key]!
    LEGEND_GROUP.set(lg, { key: legendGroupOf(def), discrete: legendIsDiscrete(def), domain: explicitDomainOf(def) })
    applyLegendDirection(lg, legendDefs[key]!, cfgLegend)
    // legend/properties.ts defaultLabelOverlap: the labels of a scale that crowds its ticks (a logarithmic or a quantile one) are thinned
    if (lg.labelOverlap === undefined && cfgLegend.labelOverlap === undefined) {
      const d = legendDefs[key]!
      if (LABEL_THINNING_SCALES.has(isPaintChannel(d.channel) ? colorScaleTypeOf(d) : nonPositionScaleType(d.channel, d))) lg.labelOverlap = 'greedy'
    }
    // vega-lite's legend labelExpr is a label text encode (vega has no such legend property)
    if (typeof lg.labelExpr === 'string') {
      const enc = (lg.encode ?? (lg.encode = {})) as { labels?: { update?: Record<string, unknown> } }
      const labels = (enc.labels ??= {})
      const update = (labels.update ??= {})
      update.text = userExpression({ signal: labelExprSignal(lg.labelExpr, update.text) })
      // (vega-lite writes no `labelExpr` on the Vega legend: the encode above labels the entries)
      delete lg.labelExpr
    }
    legends.push(lg)
  }
  for (const lg of legends) {
    if (!LEGEND_FOREIGN_FORMAT.has(lg)) continue
    const dflt = LEGEND_FOREIGN_FORMAT.get(lg)
    if (dflt === undefined) delete lg.format
    else lg.format = dflt
  }
  return legends
}

/** vega-lite's legend channels, in the order their legends are made (compile/legend/parse.ts parseUnitLegend). */
const LEGEND_CHANNEL_ORDER = ['color', 'size', 'shape', 'fill', 'stroke', 'strokeDash', 'strokeWidth', 'opacity']

/** The legends that may merge: those of the channels that read one field (a channel without one - a count, a datum - is alone). */
function legendGroupOf(def: FieldDef): string {
  const field = def.datumOnly || (def.aggregate === 'count' && def.source === '__count') ? undefined : def.source
  return field !== undefined ? `field:${field}` : `channel:${def.channel}`
}

/** Whether a legend's scale has a discrete domain (scale.ts hasDiscreteDomain): legends merge only with their own kind. */
function legendIsDiscrete(def: FieldDef): boolean {
  const type = isPaintChannel(def.channel) ? colorScaleTypeOf(def) : nonPositionScaleType(def.channel, def)
  return type === 'ordinal' || type === 'bin-ordinal' || type === 'point' || type === 'band'
}

/** The scale types whose legend labels are thinned by default. */
const LABEL_THINNING_SCALES: ReadonlySet<string> = new Set(['quantile', 'threshold', 'log', 'symlog'])

/** The legends that are a gradient (a colour or size scale that is continuous to continuous). */
const GRADIENT_LEGENDS = new WeakSet<object>()

/**
 * legend/parse.ts + legend/properties.ts getDirection, defaultDirection, defaultGradientLength: a legend's direction and its gradient's
 * length follow its orient (the legend's, then config.legend's, then 'right'). A property that config.legend sets and the legend does
 * not is left to the config (parse.ts: `explicit || config.legend[property] === undefined`), so it is not written on the legend.
 * (`getDirection` reads `legendConfig.gradientDirection` for every legend type: the type is always truthy.)
 */
function applyLegendDirection(lg: Record<string, unknown>, def: FieldDef, cfgLegend: Record<string, unknown>): void {
  const user = (isObject(def.legend) ? def.legend : {}) as Record<string, unknown>
  const gradient = GRADIENT_LEGENDS.has(lg)
  const orient = (user.orient ?? cfgLegend.orient ?? 'right') as string
  const dflt = orient === 'top' || orient === 'bottom' ? 'horizontal' : orient === 'left' || orient === 'right' || orient === 'none' ? undefined : gradient ? 'horizontal' : undefined
  const direction = user.direction ?? cfgLegend.gradientDirection ?? dflt
  delete lg.direction
  if (direction !== undefined && (direction === user.direction || cfgLegend.direction === undefined)) lg.direction = direction
  if (!gradient) return
  const num = (v: unknown, d: number): unknown => v ?? d
  const length = user.gradientLength ?? cfgLegend.gradientLength
    ?? (direction === 'horizontal'
      ? (orient === 'top' || orient === 'bottom' ? { signal: `clamp(width, ${String(num(cfgLegend.gradientHorizontalMinLength, 100))}, ${String(num(cfgLegend.gradientHorizontalMaxLength, 200))})` } : num(cfgLegend.gradientHorizontalMinLength, 100))
      : { signal: `clamp(height, ${String(num(cfgLegend.gradientVerticalMinLength, 64))}, ${String(num(cfgLegend.gradientVerticalMaxLength, 200))})` })
  delete lg.gradientLength
  if (length === user.gradientLength || cfgLegend.gradientLength === undefined) lg.gradientLength = length
}

function legendTitle(def: FieldDef, userLegend: Record<string, unknown>, cfgLegend: Record<string, unknown>): unknown {
  if ('title' in userLegend) return userLegend.title
  // (legend/parse.ts: a title that config.legend gives is the Vega config's: the legend is written without one of its own)
  if (cfgLegend.title !== undefined) return undefined
  return channelTitle(def)
}

/**
 * position-align.ts vgAlignedPositionChannel: the `align` (x) or `baseline` (y) that places a sized rect-like position, from the mark
 * def, then the mark type's config, then config.mark. An expression is not read (vega-lite warns and keeps the default). A baseline
 * other than top / middle / bottom (a text's alphabetic, line-top, line-bottom) makes vega-lite write the position under an
 * `undefined` channel, so its mark loses the position: refused (DECISIONS Q9), naming the property.
 */
function rectAlignment(markDef: Record<string, unknown> | undefined, cfgType: Record<string, unknown> | undefined, cfgMark: Record<string, unknown> | undefined, ch: 'x' | 'y'): 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom' | undefined {
  const prop = ch === 'x' ? 'align' : 'baseline'
  const v = markDef?.[prop] ?? cfgType?.[prop] ?? cfgMark?.[prop]
  if (v === undefined || v === null) return undefined
  // (an expression is not read: the default places it)
  if (isObject(v)) { consumeAll(v); return undefined }
  const ok = ch === 'x' ? ['left', 'center', 'right'] : ['top', 'middle', 'bottom']
  if (!ok.includes(v as string)) {
    const where = markDef?.[prop] !== undefined ? `mark.${prop}` : `config.${prop}`
    throw new VLCompileError(`${where}: ${JSON.stringify(v)} places no ${ch === 'x' ? 'horizontal' : 'vertical'} position of a sized mark: vega-lite 6.4.3 writes the mark's ${ch} under an undefined channel and draws it without one; use ${ok.join(', ')}`)
  }
  return v as 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom'
}

/**
 * position-rect.ts rectPosition: a rect-like position over a bin (or a time unit with no second channel) spans the bin unless the mark
 * has a size of its own there - its own width / height, or a rect's size - which takes it off the bin (a bar that wide centred on the
 * bin's middle; a size of 0 is none). @aster-charts/vl draws the bin either way, so the size is refused rather than
 * dropped. (A relative band size, `{band}`, stays on the bin, and is read.)
 */
function refuseOwnSizeOnBinnedPosition(spec: VLSpec, mark: string, orient: string, fields: FieldDef[]): void {
  if (mark !== 'bar' && mark !== 'rect' && mark !== 'tick') return
  const md = markDefOf(spec)
  if (md === undefined) return
  const enc = specEncodingOf(spec)
  const channels: Array<'x' | 'y'> = mark === 'tick' ? [orient === 'horizontal' ? 'x' : 'y'] : ['x', 'y']
  for (const ch of channels) {
    const vg = ch === 'x' ? 'width' : 'height'
    const own = peek(() => (md[vg] !== undefined ? md[vg] : mark === 'rect' ? md.size : undefined))
    if (own === undefined || (isObject(own) && 'band' in own)) continue
    // (position-rect.ts rectPosition: a size is read by its truth - a size of 0 is none, and the rect spans its bin)
    // (a rect's `size` only: a bar's width of 0 is read as a bar of the least width)
    if (own === 0 && mark === 'rect' && md[vg] === undefined) { ignore(md, 'size', 'a size of 0 is no size: the rect spans its bin (position-rect.ts rectPosition)'); continue }
    const def = ownFieldOn(fields, ch)
    if (def === undefined || peek(() => enc[`${ch}Offset`] !== undefined || enc.size !== undefined)) continue
    const binnedPosition = (def.bin && !binDiscrete(def)) || (def.tu !== undefined && def.tu !== null && enc[`${ch}2`] === undefined && positionalScaleType(mark, def) !== 'band' && positionalScaleType(mark, def) !== 'point')
    if (!binnedPosition) continue
    const prop = md[vg] !== undefined ? vg : 'size'
    throw new VLCompileError(`mark.${prop}: is valid Vega-Lite but @aster-charts/vl does not implement it here: a ${mark} with a ${prop} of its own on a binned or time-unit ${ch} (vega-lite 6.4.3 takes the ${mark} off the bin)`)
  }
}

/**
 * Forward the user's legend properties onto the compiled legend (vega-lite
 * copies the legend definition through verbatim minus the VL-only keys and
 * the keys that belong to the other legend type — probed: a symbol legend
 * drops gradient*, a gradient legend drops symbol*; both drop disable, type,
 * symbolWidth).
 */
function forwardLegendProps(userLegend: Record<string, unknown>, lg: Record<string, unknown>, isGradient: boolean): void {
  for (const [k, v] of Object.entries(userLegend)) {
    if (k === 'title' || k === 'encode' || k === 'disable' || k === 'type' || k === 'symbolWidth') continue
    if (isGradient ? (k.startsWith('symbol') || k === 'gradientStroke') : k.startsWith('gradient')) continue
    setOwn(lg, k, v)
  }
}

// --- marks -------------------------------------------------------------------

type BuiltMarks = Array<Record<string, unknown>>
function buildMarks(spec: VLSpec, fields: FieldDef[], mark: string, orient: string, dataName: string, markSize: number | undefined): BuiltMarks {  // vega-lite's DEFAULT_REDUCED_OPACITY (0.7) applies to point/tick/circle/
  // square only when the encoding is NOT aggregate (init.ts opacity())
  const isAggregateEnc = fields.some((f) => f.aggregate)
  // (init.ts initMarkdef: the default applies when neither the mark def nor a style nor the config says an opacity or a fill opacity)
  const markOpacity = getMarkPropOrConfig(spec, mark, 'opacity') as number | undefined
  const specifiedFillOpacity = getMarkPropOrConfig(spec, mark, 'fillOpacity')
  const pointOpacityDefault = isAggregateEnc || markOpacity !== undefined || specifiedFillOpacity !== undefined ? undefined : C.pointOpacity
  const xDef = fieldOn(fields, 'x')
  const yDef = fieldOn(fields, 'y')
  const sizeDef = fieldDefOn(fields, 'size')
  // (position-rect.ts positionAndSize: a bar takes the size channel on its band axis only when its encoding gives it an orientation -
  // `useVlSizeChannel` - and ignores it, with a warning, otherwise; the channel still makes its scale and legend)
  const barSizeApplies = mark !== 'bar' || markOrient(spec, mark, spec.mark, fields) !== undefined
  // (a tick likewise: with no orientation its size axis is a range, rangePosition, and the size channel sizes nothing)
  const tickOriented = mark !== 'tick' || markOrient(spec, mark, spec.mark, fields) !== undefined
  // (position-rect.ts: a tick's size axis is a band - sized by the channel - when it has an orientation or a discrete scale, a range otherwise)
  const tickSizeAxisDef = mark === 'tick' ? (markOrient(spec, mark, spec.mark, fields) === 'horizontal' ? fieldOn(fields, 'x') : fieldOn(fields, 'y')) : undefined
  const sizeUsed = barSizeApplies && (tickOriented || (tickSizeAxisDef !== undefined && ['band', 'point'].includes(positionalScaleType(mark, tickSizeAxisDef)))) ? sizeDef : undefined
  const shapeDef = fields.find((f) => f.channel === 'shape' && f.field && f.type !== 'geojson')
  const opacityDef = fieldDefOn(fields, 'opacity')
  const strokeWidthDef = fieldDefOn(fields, 'strokeWidth')
  const update: Record<string, unknown> = {}
  /** the positions of a rect-based mark that are read at the middle of their bin or time unit, not along it */
  const pointAtMiddle = new Set<string>()
  /** valueref.ts midPoint with a centring position: the middle of a band, but a bin or a time unit on a band scale is at the band's start */
  const centred = (def: FieldDef, pos: 'x' | 'y'): { band?: number } => (bandOfPosition(spec, mark, def, hasFieldOn(fields, `${pos}2`)) === undefined ? {} : { band: 0.5 })
  /** the orientation the rule branch settled on (undefined: a line segment), for the geographic positions */
  let ruleOrientOut: string | undefined
  // (the Vega channel that places a tick's size axis: its align / baseline)
  let tickSizeAt: string | undefined
  /** The size axis of a tick that has no extent along it (a pre-binned field with no second channel): nothing places it, nothing is filled in. */
  let tickNoExtent: 'x' | 'y' | undefined
  const xOffsetDefM = fieldDefOn(fields, 'xOffset')
  const yOffsetDefM = fieldDefOn(fields, 'yOffset')
  const xOffsetPresent = xOffsetDefM != null
  const yOffsetPresent = yOffsetDefM != null
  // (an offset that is not laid out in bands leaves the mark its default size)
  // position-rect.ts rectPosition: a rect spans the bin or time unit of a position only when that position has no offset channel
  const rectSpansUnit = (ch: 'x' | 'y'): boolean => !sizeDef && (mark !== 'rect' || fieldDefOn(fields, `${ch}Offset`) === undefined)
  // (an offset without a scale has no band of its own: the mark takes its position's band, position-rect.ts defaultSizeRef)
  const xOffsetContinuous = xOffsetDefM != null && !xOffsetDefM.noScale && offsetScaleTypeOf(xOffsetDefM, mark) !== 'band'
  const yOffsetContinuous = yOffsetDefM != null && !yOffsetDefM.noScale && offsetScaleTypeOf(yOffsetDefM, mark) !== 'band'
  // config resolution (getMarkPropOrConfig): the mark def first, then the
  // mark-type config block, then the generic config.mark block
  const userConfig = userConfigOf(spec)
  // (getMarkConfig: the mark type's config under the styles of the mark - its type, then `mark.style`, a later one winning - so that
  // `markDef ?? cfgType ?? cfgMark` is the order vega-lite resolves a property in)
  const cfgType = styledConfigOf(spec, mark)
  // (the band sizes are read off the mark type's config block itself, as getBandSize does: no style gives one)
  // (the x / y a mark def, a style or the config gives: a number, the view's `width` / `height`, or a signal)
  const givenOf = (ch: 'x' | 'y'): Record<string, unknown> | undefined => {
    const v = getMarkPropOrConfig(spec, mark, ch)
    return v === undefined ? undefined : v === (ch === 'x' ? 'width' : 'height') ? { field: { group: ch === 'x' ? 'width' : 'height' } } : valueRefOf(v)
  }
  const rawCfgType = isObject(userConfig?.[configMarkOf(spec, mark)]) ? (userConfig![configMarkOf(spec, mark)] as Record<string, unknown>) : undefined
  const cfgMark = isObject(userConfig?.mark) ? (userConfig!.mark as Record<string, unknown>) : undefined
  refuseOwnSizeOnBinnedPosition(spec, mark, orient, fields)

  if (mark === 'bar' || mark === 'rect') {
    const markDef = isObject(spec.mark) ? spec.mark : undefined
    // (position-rect.ts positionAndSize: a rect's discrete channel is placed by its align / baseline; one vega-lite cannot place by is
    // refused: rectAlignment)
    if (mark === 'rect') for (const [ch, d] of [['x', xDef], ['y', yDef]] as const) if (d !== undefined && ['band', 'point'].includes(positionalScaleType(mark, d))) rectAlignment(markDef, cfgType, cfgMark, ch)
    if (markOpacity != null) update.opacity = { value: markOpacity }
    // pass-through mark-def paint props (getMarkPropOrConfig reads each
    // straight off the definition; vega renders the ones it knows)
    for (const p of ['strokeWidth', 'strokeDash', 'strokeCap', 'strokeJoin', 'fillOpacity', 'cornerRadius', 'angle', 'cursor', 'blend'] as const) {
      if (markDef?.[p] !== undefined) update[p] = { value: markDef[p] }
    }
    // (cornerRadiusEnd is written once the bar's positions are: see `cornerRadiusEnd` below; a bar with no orientation has no end to
    // round - init.ts initMarkdef drops it)
    const cornerRadiusEnd = markDef?.cornerRadiusEnd ?? cfgType?.cornerRadiusEnd ?? cfgMark?.cornerRadiusEnd
    if (cornerRadiusEnd != null && mark === 'bar' && markOrient(spec, mark, spec.mark, fields) === undefined && isObject(cornerRadiusEnd)) ignoreUnread(cornerRadiusEnd as Record<string, unknown>, 'a bar with no orientation rounds no end')
    if (mark === 'bar') update.ariaRoleDescription = { value: 'bar' }
    const stacked = yDef && isStacked(yDef, mark, orient, fields)
    // channeldef.ts getBandSize: the `size` of the mark def (or of the bar config) is the band's size on a continuous scale too
    // (a mark def's `size`, and the config's, is read by a bar that has an orientation only; see sizeUsed)
    if (mark === 'bar' && !barSizeApplies && markDef !== undefined) ignore(markDef, 'size', 'a bar with no orientation takes no size of its own (position-rect.ts: useVlSizeChannel)')
    const ownSize = barSizeApplies ? markDef?.size : undefined
    const barSizeProp = mark === 'bar' && barSizeApplies ? ((markDef?.size ?? cfgType?.size) as number | undefined) : undefined
    // (position-rect.ts positionAndSize / getBandSize through getMarkPropOrConfig: a bar's band channel - x of a vertical bar, y of a
    // horizontal one - is sized by the mark's `size`, then its own `width` / `height`, then the bar config's; the other dimension spans
    // its range, and vega-lite reads no `height` / `width` there)
    const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined)
    // (common.ts getMarkConfig under a Vega channel: a style is looked up by `size` only - never by `width` / `height` - then the type's
    // config by the Vega name, then by `size`, then config.mark by the Vega name)
    const sizeOf = (vg: 'width' | 'height'): number | undefined =>
      num(ownSize) ?? num(markDef?.[vg]) ?? (barSizeApplies ? num(styleConfigProp(spec, mark, 'size')) : undefined) ?? num(rawCfgType?.[vg]) ?? (barSizeApplies ? num(rawCfgType?.size) : undefined) ?? num(cfgMark?.[vg])
    const barBandSize = (vg: 'width' | 'height'): number | undefined => mark !== 'bar' ? undefined : sizeOf(vg)
    // (positionAndSize: a mark def size that is an expression is the band's size as a signal; a band size of 0 is none, and the bar is
    // the view's discrete step less 2 wide (defaultSizeRef); no size at all is the bar config's continuousBandSize)
    const continuousBandRef = (vg: 'width' | 'height'): Record<string, unknown> => {
      const own = mark === 'bar' ? ownSize : undefined
      if (isObject(own) && (typeof own.expr === 'string' || typeof own.signal === 'string')) return { signal: (own.expr ?? own.signal) as string }
      const b = barBandSize(vg)
      if (b === 0) return { value: viewDiscreteStep(spec, vg) - 2 }
      return { value: b !== undefined ? b : ((rawCfgType?.continuousBandSize as number | undefined) ?? C.continuousBandSize) }
    }
    // (position-align.ts vgAlignedPositionChannel: a sized position is placed by `align` (x) / `baseline` (y), centred by default)
    const alignedAt = (ch: 'x' | 'y'): string => {
      const align = rectAlignment(markDef, cfgType, cfgMark, ch)
      return ch === 'x' ? ({ left: 'x', right: 'x2' } as Record<string, string>)[align ?? ''] ?? 'xc' : ({ top: 'y', bottom: 'y2' } as Record<string, string>)[align ?? ''] ?? 'yc'
    }
    // (position-range.ts pointPosition2OrSize / position2orSize: a bar's range channel with no second position and no stack ends where the
    // mark def, a style or the config says its second position is, or is as long as the size they give - then placed by `align` /
    // `baseline`; with neither it runs to the start of the scale)
    const endRange = (ch: 'x' | 'y', fallback: () => Record<string, unknown>): void => endRangeOf(update, spec, mark, ch, fallback)
    const sizedRange = (ch: 'x' | 'y', def: FieldDef): boolean => {
      if (mark !== 'bar' && mark !== 'rect') return false
      const own = secondOrSize(spec, mark, ch)
      if (own === undefined) return false
      update[own.size ? alignedAt(ch) : ch] = fieldRef(ch, def)
      update[own.key] = own.ref
      return true
    }
    // (a rect's continuous range, by the same chain: its second position, or its size placed by its alignment)
    const placeRect = (ch: 'x' | 'y', def: FieldDef): boolean => {
      const own = mark === 'rect' ? secondOrSize(spec, mark, ch) : undefined
      if (own === undefined || !own.size) return false
      update[alignedPositionChannel(spec, mark, ch)] = fieldRef(ch, def)
      update[own.key] = own.ref
      return true
    }
    const rectEnd = (ch: 'x' | 'y'): Record<string, unknown> => (mark === 'rect' ? secondOrSize(spec, mark, ch)?.ref : undefined) ?? zeroOrMinRef(ch)
    // (an encoding that gives the bar no orientation, two spans, stacks the measure it has: placed as a horizontal bar's, which stacks x)
    const stackAxisOnX = mark === 'bar' && RAW_ORIENT.has(xDef ?? yDef!) && RAW_ORIENT.get(xDef ?? yDef!) === undefined && potentialStackChannel(mark, orient, fields) === 'x'
    if (orient === 'vertical' && !stackAxisOnX) {
      if (xDef) {
        const sc = positionalScaleType(mark, xDef)
        if (mark === 'rect' && xDef.timeUnit == null && !xDef.bin && sc !== 'band' && placeRect('x', xDef)) {
          // a rect with a width of its own is placed by its alignment (centred by default)
        } else if (mark === 'rect' && xDef.timeUnit == null && !xDef.bin && sc !== 'band' && sc !== 'point') {
          // a continuous rect spans to the scale's zero/min (vega-lite rangePosition)
          update.x = fieldRef('x', xDef)
          update.x2 = rectEnd('x')
        } else if (xDef.timeUnit == null && !xDef.bin && xDef.type === 'temporal' && !xDef.datumOnly) {
          // a plain temporal dimension centers the bar with the continuous
          // band size (vega-lite's continuousBandSize)
          update[mark === 'bar' ? alignedAt('x') : 'xc'] = fieldRef('x', xDef)
          update.width = sizeUsed ? { scale: 'size', field: aggFieldName(sizeUsed) } : continuousBandRef('width')
        } else if (xDef.timeUnit && sc !== 'band' && rectSpansUnit('x')) {
          setBinnedRect(update, 'x', xDef, spec, mark)
        } else if (xDef.bin && !binDiscrete(xDef) && rectSpansUnit('x')) {
          setBinnedRect(update, 'x', xDef, spec, mark)
        } else if (sc === 'band') {
          // BarConfig band alignment/size (probed): align 'right' anchors
          // the bar with x2 at the band position; a size/discreteBandSize
          // centers a fixed-width bar in the band; otherwise the bar spans
          // the band
          const barAlign = rectAlignment(markDef, cfgType, cfgMark, 'x')
          const barExplicitSize = (((mark === 'bar' ? ownSize : undefined)
            ?? markDef?.width
            ?? (mark === 'bar' && barSizeApplies ? (styleConfigProp(spec, mark, 'size') as number | undefined) : undefined)
            ?? ((mark === 'bar' ? rawCfgType : cfgType)?.width as number | undefined)
            ?? (mark === 'bar' && barSizeApplies ? (rawCfgType?.size as number | undefined) : undefined)
            ?? (cfgMark?.width as number | undefined)) as number | undefined)
          // An explicit zero size uses vega-lite's default discrete step; a
          // zero discreteBandSize is inert upstream (the bar spans the band).
          const barSize = barExplicitSize != null
            ? (barExplicitSize === 0 ? C.defaultStep : barExplicitSize)
            : ((rawCfgType?.discreteBandSize as number | undefined) === 0 ? undefined : rawCfgType?.discreteBandSize as number | undefined)
          if (sizeUsed) {
            // a size channel centers a bar of data-driven width in its band
            update.xc = { scale: 'x', field: aggFieldName(xDef), ...centred(xDef, 'x') }
            update.width = { scale: 'size', field: aggFieldName(sizeUsed!) }
          } else if ((barAlign === 'left' || barAlign === 'right' || barAlign === 'center' || barSize != null) && !xOffsetPresent) {
            // (position-rect.ts positionAndSize: placed by `align`, centred in the band when the bar has a size of its own, at the
            // band's start otherwise; as wide as that size, or the band)
            const at = barAlign === 'left' ? 'x' : barAlign === 'right' ? 'x2' : barAlign === 'center' || barSize != null ? 'xc' : 'x'
            update[at] = { scale: 'x', field: aggFieldName(xDef), ...(at === 'xc' ? centred(xDef, 'x') : {}) }
            update.width = barSize != null ? { value: barSize } : { signal: `max(0.25, bandwidth('x'))` }
          } else {
            update.x = fieldRef('x', xDef)
            if (xOffsetPresent) {
              update.x = { scale: 'x', field: aggFieldName(xDef), offset: { scale: 'xOffset', field: aggFieldName(fieldOn(fields, 'xOffset')!) } }
            }
            // (a ranged offset spans from the offset's zero to its value: position-rect.ts rangePosition, vega-lite 6.5)
            if (mark === 'bar' && rangedOffset(spec, fields, mark, 'x')) update.x2 = { scale: 'x', field: aggFieldName(xDef), offset: { scale: 'xOffset', value: 0 } }
            else update.width = xOffsetContinuous ? { value: C.defaultStep } : { signal: `max(0.25, bandwidth('${xOffsetPresent && !xOffsetDefM!.noScale ? 'xOffset' : 'x'}'))` }
          }
        } else {
          if (mark === 'rect' && sc !== 'point') {
            update.x = fieldRef('x', xDef)
            update.x2 = rectEnd('x')
          } else {
            update[mark === 'bar' ? alignedAt('x') : 'xc'] = fieldRef('x', xDef)
            // a discrete point scale centers a default-step bar (18px); a
            // continuous measure uses the continuous band size
            update.width = sizeUsed ? { scale: 'size', field: aggFieldName(sizeUsed) } : sc === 'point' ? { value: barBandSize('width') ?? C.defaultStep } : continuousBandRef('width')
          }
        }
      }
      const y2DefB = fieldDefOn(fields, 'y2')
      if (yDef) {
        if (y2DefB && !binsItself(yDef)) {
          update.y = fieldRef('y', yDef)
          update.y2 = secondaryRef(spec, mark, 'y', yDef, y2DefB)
        } else if (mark === 'rect' && rectSpansUnit('y') && ((yDef.bin && !binDiscrete(yDef)) || (yDef.timeUnit && positionalScaleType(mark, yDef) !== 'band'))) {
          // a rect's second dimension may be binned too (2d heatmaps)
          setBinnedRect(update, 'y', yDef, spec, mark)
        } else if (stacked) {
          update.y = { scale: 'y', field: `${aggFieldName(yDef)}_end` }
          update.y2 = { scale: 'y', field: `${aggFieldName(yDef)}_start` }
        } else if (positionalScaleType(mark, yDef) === 'band') {
          // nominal/ordinal y (heatmap-style rect marks): band cell height.
          // baseline aligns the cell within the band (top/undefined left,
          // bottom pins y2, middle centers via yc band 0.5).
          const yAlign = (markDef?.baseline ?? cfgType?.baseline ?? cfgMark?.baseline) as string | undefined
          const yExplicitSize = ((markDef?.height
            ?? (cfgType?.height as number | undefined)
            ?? (cfgMark?.height as number | undefined)) as number | undefined)
          const ySize = yExplicitSize != null
            ? (yExplicitSize === 0 ? C.defaultStep : yExplicitSize)
            : ((rawCfgType?.discreteBandSize as number | undefined) === 0 ? undefined : rawCfgType?.discreteBandSize as number | undefined)
          if (ySize != null) {
            update.yc = { scale: 'y', field: aggFieldName(yDef), ...centred(yDef, 'y') }
            update.height = { value: ySize }
          } else {
            if (yAlign === 'bottom') update.y2 = fieldRef('y', yDef)
            else if (yAlign === 'middle') update.yc = { scale: 'y', field: aggFieldName(yDef), ...centred(yDef, 'y') }
            else update.y = fieldRef('y', yDef)
            update.height = { signal: `max(0.25, bandwidth('y'))` }
          }
        } else if (mark === 'rect' && placeRect('y', yDef)) {
          // (a rect with a height of its own, placed by its alignment)
        } else if (positionalScaleType(mark, yDef) === 'point') {
          update.yc = fieldRef('y', yDef)
          update.height = { value: C.defaultStep }
        } else if (!sizedRange('y', yDef)) {
          update.y = fieldRef('y', yDef)
          if (mark === 'bar') update.y2 = zeroOrMinRef('y')
          else if (mark === 'rect') update.y2 = rectEnd('y')
        }
      }
    } else {
      if (yDef) {
        const sc = positionalScaleType(mark, yDef)
        if (mark === 'rect' && yDef.timeUnit == null && !yDef.bin && sc !== 'band' && placeRect('y', yDef)) {
          // (a rect with a height of its own, placed by its alignment)
        } else if (mark === 'rect' && yDef.timeUnit == null && !yDef.bin && sc !== 'band' && sc !== 'point') {
          update.y = fieldRef('y', yDef)
          update.y2 = rectEnd('y')
        } else if (yDef.timeUnit == null && !yDef.bin && yDef.type === 'temporal' && !yDef.datumOnly) {
          update[mark === 'bar' ? alignedAt('y') : 'yc'] = fieldRef('y', yDef)
          update.height = sizeUsed ? { scale: 'size', field: aggFieldName(sizeUsed) } : continuousBandRef('height')
        } else if (yDef.timeUnit && sc !== 'band' && rectSpansUnit('y')) {
          setBinnedRect(update, 'y', yDef, spec, mark)
        } else if (yDef.bin && !binDiscrete(yDef) && rectSpansUnit('y')) {
          setBinnedRect(update, 'y', yDef, spec, mark)
        } else if (sc === 'band') {
          const yAlignH = rectAlignment(markDef, cfgType, cfgMark, 'y')
          const hExplicitSize = (((mark === 'bar' ? ownSize : undefined)
            ?? markDef?.height
            ?? (mark === 'bar' && barSizeApplies ? (styleConfigProp(spec, mark, 'size') as number | undefined) : (cfgType?.size as number | undefined))
            ?? ((mark === 'bar' ? rawCfgType : cfgType)?.height as number | undefined)
            ?? (mark === 'bar' && barSizeApplies ? (rawCfgType?.size as number | undefined) : undefined)
            ?? (cfgMark?.height as number | undefined)) as number | undefined)
          const hSize = hExplicitSize != null
            ? (hExplicitSize === 0 ? C.defaultStep : hExplicitSize)
            : ((rawCfgType?.discreteBandSize as number | undefined) === 0 ? undefined : rawCfgType?.discreteBandSize as number | undefined)
          if (sizeUsed) {
            update.yc = { scale: 'y', field: aggFieldName(yDef), ...centred(yDef, 'y') }
            update.height = { scale: 'size', field: aggFieldName(sizeUsed!) }
          } else if (hSize != null && !yOffsetPresent) {
            // (placed by `baseline`, centred in the band by default)
            const at = yAlignH === 'top' ? 'y' : yAlignH === 'bottom' ? 'y2' : 'yc'
            update[at] = { scale: 'y', field: aggFieldName(yDef), ...(at === 'yc' ? centred(yDef, 'y') : {}) }
            update.height = { value: hSize }
          } else {
            if (yAlignH === 'bottom') update.y2 = fieldRef('y', yDef)
            else if (yAlignH === 'middle') update.yc = { scale: 'y', field: aggFieldName(yDef), ...centred(yDef, 'y') }
            else update.y = fieldRef('y', yDef)
            if (yOffsetPresent) {
              const ych = yAlignH === 'bottom' ? 'y2' : yAlignH === 'middle' ? 'yc' : 'y'
              update[ych] = { scale: 'y', field: aggFieldName(yDef), offset: { scale: 'yOffset', field: aggFieldName(fieldOn(fields, 'yOffset')!) } }
            }
            if (mark === 'bar' && rangedOffset(spec, fields, mark, 'y')) {
              update.y = { scale: 'y', field: aggFieldName(yDef), offset: { scale: 'yOffset', field: aggFieldName(fieldOn(fields, 'yOffset')!) } }
              update.y2 = { scale: 'y', field: aggFieldName(yDef), offset: { scale: 'yOffset', value: 0 } }
            } else update.height = yOffsetContinuous ? { value: C.defaultStep } : { signal: `max(0.25, bandwidth('${yOffsetPresent && !yOffsetDefM!.noScale ? 'yOffset' : 'y'}'))` }
          }
        } else {
          if (mark === 'rect' && sc !== 'point') {
            update.y = fieldRef('y', yDef)
            update.y2 = rectEnd('y')
          } else {
            update[mark === 'bar' ? alignedAt('y') : 'yc'] = fieldRef('y', yDef)
            update.height = sizeUsed ? { scale: 'size', field: aggFieldName(sizeUsed) } : sc === 'point' ? { value: barBandSize('height') ?? C.defaultStep } : continuousBandRef('height')
          }
        }
      }
      if (xDef) {
        const x2Field = fieldDefOn(fields, 'x2')
        const stackedX = !x2Field && isStacked(xDef, mark, orient, fields)
        if (x2Field && !binsItself(xDef)) {
          // an explicit x2 field: the bar spans x → x2 (ranged bar)
          update.x = fieldRef('x', xDef)
          update.x2 = secondaryRef(spec, mark, 'x', xDef, x2Field)
        } else if (mark === 'rect' && rectSpansUnit('x') && ((xDef.bin && !binDiscrete(xDef)) || (xDef.timeUnit && positionalScaleType(mark, xDef) !== 'band'))) {
          setBinnedRect(update, 'x', xDef, spec, mark)
        } else if (stackedX) {
          update.x = { scale: 'x', field: `${aggFieldName(xDef)}_end` }
          update.x2 = { scale: 'x', field: `${aggFieldName(xDef)}_start` }
        } else if (!stackedX && positionalScaleType(mark, xDef) === 'band' && !xOffsetPresent) {
          update.x = fieldRef('x', xDef)
          update.width = { signal: `max(0.25, bandwidth('x'))` }
        } else if (mark === 'rect' && placeRect('x', xDef)) {
          // (a rect with a width of its own, placed by its alignment)
        } else if (positionalScaleType(mark, xDef) === 'point') {
          // (a point scale has no band to fill: the mark is a default step wide, centred on its point)
          update.xc = fieldRef('x', xDef)
          update.width = { value: C.defaultStep }
        } else if (!sizedRange('x', xDef)) {
          update.x = fieldRef('x', xDef)
          if (mark === 'bar') update.x2 = zeroOrMinRef('x')
          else if (mark === 'rect') update.x2 = rectEnd('x')
        }
      }
    }
    // (what is left of a bar's `width` / `height` vega-lite does not read: the size of a range that is stacked or has its second
    // position, a relative band size on a continuous scale is read by positionAndSizeRefs below)
    if (mark === 'bar' && markDef !== undefined) {
      for (const vg of ['width', 'height'] as const) if (!isObject(peekKey(markDef, vg))) ignore(markDef, vg, 'vega-lite reads no size of a bar\'s range that is stacked or has its second position')
      for (const k of ['align', 'baseline']) ignore(markDef, k, 'vega-lite places by `align` / `baseline` only a bar\'s sized position')
    }
    // (position-range.ts position2orSize: a relative size is not read where a range ends - vega-lite warns and keeps the default)
    if (mark === 'bar' && markDef !== undefined && !hasFieldOn(fields, 'size')) {
      // (positionAndSizeRefs, below, reads the one on the band axis; this consumes the one it does not)
      const bandAxis = orient === 'vertical' ? 'width' : 'height'
      ignore(markDef, bandAxis === 'width' ? 'height' : 'width', 'a relative size of the axis a bar ranges on is not read (position-range.ts position2orSize)')
    }
    // position-rect.ts positionAndSize: the band channel of a bar with a relative band size or an offset channel
    // (a rect lays out each of its axes this way, a bar its band one)
    // (and, since vega-lite 6.5, either axis of a bar along which the bar is ranged by its offset: rectPosition's ranged-offset case)
    for (const bandCh of mark === 'bar' ? (['x', 'y'] as const).filter((ch) => ch === (orient === 'vertical' ? 'x' : 'y') || rangedOffset(spec, fields, mark, ch)) : mark === 'rect' ? (['x', 'y'] as const).filter((ch) => { const d = ch === 'x' ? xDef : yDef; return d !== undefined && ['band', 'point'].includes(positionalScaleType(mark, d)) }) : []) {
      const handled = positionAndSizeRefs(bandCh, bandCh === 'x' ? xDef : yDef, spec, mark, fields)
      if (handled) {
        for (const k of [bandCh, `${bandCh}c`, `${bandCh}2`, bandCh === 'x' ? 'width' : 'height']) delete update[k]
        Object.assign(update, handled)
      }
    }
    // position-rect.ts rectPosition: a channel with a secondary channel (x + x2, y + y2) that is not binned is a plain range
    // between the two refs (rangePosition), whatever the scale: the band-size rules above are for single-channel positions
    for (const [pos, def] of [['x', xDef], ['y', yDef]] as const) {
      const def2 = fieldDefOn(fields, `${pos}2`)
      // (a constant second channel is a second channel too: the range ends at its pixel, set below, unless the first channel is stacked)
      if (!def || def.bin || (def2 === undefined && (!hasConstantSecond(spec, pos) || isStacked(def, mark, orient, fields)))) continue
      const bandAt = positionalScaleType(mark, def) === 'band' ? bandOfPosition(spec, mark, def, def2 !== undefined) : undefined
      const band = bandAt === undefined ? {} : { band: bandAt }
      for (const k of [pos, `${pos}c`, `${pos}2`, pos === 'x' ? 'width' : 'height']) delete update[k]
      update[pos] = { scale: pos, field: aggFieldName(def), ...band }
      if (def2 !== undefined) update[`${pos}2`] = secondaryRef(spec, mark, pos, def, def2)
    }
    // position-rect.ts rectPosition: an axis whose field is binned, or has a time unit and no second channel, spans its bin, whichever axis
    // the bar stands on. A bar whose encoding leaves it no orientation stands on neither axis, so any other continuous axis is a range of
    // its own too, from the value to the start of the scale.
    // (a bin or a time unit on a position that a size takes off its span - the size channel, or the mark's size - is a point at the middle)
    if (mark === 'bar' && sizeDef !== undefined) {
      for (const [pos, def] of [['x', xDef], ['y', yDef]] as const) {
        const ref = update[pos]
        if (def !== undefined && !def.datumOnly && ((def.bin && !binDiscrete(def)) || def.timeUnit) && isObject(ref) && ref.scale === pos && ref.field !== undefined && positionalScaleType(mark, def) !== 'band') pointAtMiddle.add(pos)
      }
    }
    if (mark === 'bar' && !sizeUsed && barSizeProp === undefined) {
      const noOrientation = markOrient(spec, mark, spec.mark, fields) === undefined
      for (const [pos, def] of [['x', xDef], ['y', yDef]] as const) {
        // (a datum on an axis the bar does not stand on is a range from the datum to the start of the scale, whatever the datum is)
        if (def?.datumOnly && noOrientation && update[`${pos}c`] !== undefined && positionalScaleType(mark, def) !== 'band' && !hasConstantSecond(spec, pos)) {
          update[pos] = update[`${pos}c`]
          for (const k of [`${pos}c`, pos === 'x' ? 'width' : 'height']) delete update[k]
          endRange(pos, () => zeroOrMinRef(pos))
          continue
        }
        if (!def || def.datumOnly || (hasConstantSecond(spec, pos) && !binsItself(def)) || fields.some((f) => (f.channel === `${pos}2` && !binsItself(def)) || f.channel === `${pos}Offset`)) continue
        const sc = positionalScaleType(mark, def)
        if (sc === 'band' || sc === 'point') continue
        // (rectPosition: a size - the channel, or the mark's - takes a bin or a time unit off its span: it is read at its middle, as a point)
        const spansBin = ((def.bin && !binDiscrete(def)) || def.timeUnit) && !sizeDef
        if (!spansBin && !noOrientation) continue
        for (const k of [pos, `${pos}c`, `${pos}2`, pos === 'x' ? 'width' : 'height']) delete update[k]
        if (spansBin) setBinnedRect(update, pos, def, spec, mark)
        else {
          update[pos] = fieldRef(pos, def)
          // (a bin or a time unit that a size takes off its span is a point: the middle of the bin, below)
          if (def.bin || def.timeUnit) pointAtMiddle.add(pos)
          endRange(pos, () => zeroOrMinRef(pos))
        }
      }
    }
  } else if (mark === 'point' || mark === 'circle' || mark === 'square') {
    const markStrokeWidth = isObject(spec.mark) ? (spec.mark.strokeWidth as number | undefined) : undefined
    if (markIsFilled(spec, mark)) {
      if (markStrokeWidth) update.strokeWidth = { value: markStrokeWidth }
      if (markOpacity != null || pointOpacityDefault != null) update.opacity = { value: markOpacity ?? pointOpacityDefault }
    } else {
      update.opacity = opacityDef
        ? { scale: 'opacity', field: aggFieldName(opacityDef) }
        : (markOpacity != null || pointOpacityDefault != null ? { value: markOpacity ?? pointOpacityDefault } : undefined)
      if (update.opacity === undefined) delete update.opacity
    }
    update.ariaRoleDescription = { value: mark }
    // Vega's symbol shape vocabulary has no "point": the point mark keeps
    // Vega's default (circle) shape; circle/square name their own.
    if (mark !== 'point') update.shape = { value: mark }
    if (markSize != null) update.size = { value: markSize }
    Object.assign(update, pointPlace(mark, orient, fields, xDef, yDef))
    if (sizeDef) update.size = { scale: 'size', field: aggFieldName(sizeDef) }
    if (strokeWidthDef) update.strokeWidth = { scale: 'strokeWidth', field: aggFieldName(strokeWidthDef) }
    if (shapeDef) update.shape = { scale: 'shape', field: aggFieldName(shapeDef) }
  } else if (mark === 'line') {
    // (line.ts: a line's size is its stroke width: the mark def's `strokeWidth`, then its `size`, then a style's and the config's, read
    // under the Vega name - config.mark.size is the point's size, not the line's)
    const lineWidth = getMarkPropOrConfig(spec, mark, 'size', 'strokeWidth')
    if (lineWidth != null) update.strokeWidth = valueRefOf(lineWidth)
    // the size channel maps to line width
    if (sizeDef) update.strokeWidth = { scale: 'size', field: aggFieldName(sizeDef) }
    const markInterpolate = isObject(spec.mark) ? (spec.mark.interpolate as string | undefined) : undefined
    if (markInterpolate) update.interpolate = { value: markInterpolate }
    if (xDef) update.x = fieldRef('x', xDef)
    if (yDef) update.y = fieldRef('y', yDef)
    { const dfn = definedSignal(spec, fields, mark); if (dfn !== undefined) update.defined = dfn }
  } else if (mark === 'area') {
    // (an area whose encoding leaves it no orientation says none, and spans neither axis)
    const areaOrient = markOrient(spec, mark, spec.mark, fields)
    if (areaOrient !== undefined) update.orient = { value: areaOrient }
    const areaInterpolate = isObject(spec.mark) ? (spec.mark.interpolate as string | undefined) : undefined
    if (areaInterpolate) update.interpolate = { value: areaInterpolate }
    const areaFillOpacity = isObject(spec.mark) ? (spec.mark.fillOpacity as number | undefined) : undefined
    if (areaFillOpacity != null) update.fillOpacity = { value: areaFillOpacity }
    if (xDef) update.x = fieldRef('x', xDef)
    if (yDef) {
      const stacked = isStacked(yDef, mark, orient, fields)
      update.y = { scale: 'y', field: stacked ? `${aggFieldName(yDef)}_end` : aggFieldName(yDef) }
      const areaY2 = fieldDefOn(fields, 'y2')
      if (areaY2 && areaOrient === 'vertical') {
        // a ranged area: y2 is the other end
        update.y2 = secondaryRef(spec, mark, 'y', yDef, areaY2)
      } else if (areaOrient === 'vertical') {
        // vertical area: y is the value axis, y2 the baseline (or what the mark def, a style or the config says of it: position2orSize)
        const own = stacked ? undefined : secondOrSize(spec, mark, 'y')
        if (own !== undefined) {
          update[own.key] = own.ref
          if (own.size) { const at = alignedPositionChannel(spec, mark, 'y'); update[at] = update.y; if (at !== 'y') delete update.y }
        } else {
          update.y2 = stacked
            ? { scale: 'y', field: `${aggFieldName(yDef)}_start` }
            : zeroOrMinRef('y')
        }
      }
    }
    // (area.ts, vega-lite 6.5: an area ranged by its offset spans from the offset's zero to its value along that axis, and along that one only)
    for (const [ch, def] of [['x', xDef], ['y', yDef]] as const) {
      if (!def || !rangedOffset(spec, fields, mark, ch)) continue
      // (stacked along the other axis, it is imputed there and drawn as one path: stackTransforms, pathGroupingKeys)
      update[`${ch}2`] = { scale: ch, field: aggFieldName(def), offset: { scale: `${ch}Offset`, value: 0 } }
      const other = ch === 'x' ? 'y' : 'x'
      if (!rangedOffset(spec, fields, mark, other) && fieldDefOn(fields, `${other}2`) === undefined) delete update[`${other}2`]
    }
    // (a size along the axis the area does not range on is read nowhere: position2orSize is asked for the range's axis only)
    if (isObject(spec.mark)) for (const k of ['width', 'height']) ignore(spec.mark, k, 'an area reads the size of the axis it ranges on only, and only where nothing else ends the range')
    if (areaOrient === 'vertical' && !yDef) update.y2 = { field: { group: 'height' } }
    if (areaOrient === 'horizontal' && !xDef) update.x2 = { value: 0 }
    // (a position the encoding leaves out is at zero: the left edge, or the bottom)
    if (!xDef) update.x ??= givenOf('x') ?? { value: 0 }
    if (!yDef) update.y ??= givenOf('y') ?? { field: { group: 'height' } }
    // (area.ts, vega-lite 6.5: an area ranged along y by its offset is a range along y only, its x a point)
    if (xDef && areaOrient === 'horizontal' && rangedOffset(spec, fields, mark, 'y')) {
      if (isStacked(xDef, mark, orient, fields)) update.x = { scale: 'x', field: `${aggFieldName(xDef)}_end` }
    } else if (xDef && areaOrient === 'horizontal') {
      // horizontal area: x is the value axis; the baseline runs to the start of
      // the x domain (vega-lite's zeroOrMin rule) unless x2 ranges it, and y2 is not emitted.
      const stackedX = isStacked(xDef, mark, orient, fields)
      if (stackedX) {
        update.x = { scale: 'x', field: `${aggFieldName(xDef)}_end` }
        update.x2 = { scale: 'x', field: `${aggFieldName(xDef)}_start` }
      } else {
        // a ranged area: x2 is the other end
        const areaX2 = fieldDefOn(fields, 'x2')
        const own = areaX2 ? undefined : secondOrSize(spec, mark, 'x')
        if (own !== undefined) {
          update[own.key] = own.ref
          if (own.size) { const at = alignedPositionChannel(spec, mark, 'x'); update[at] = update.x; if (at !== 'x') delete update.x }
        } else update.x2 = areaX2 ? secondaryRef(spec, mark, 'x', xDef, areaX2) : zeroOrMinRef('x')
      }
    }
    { const dfn = definedSignal(spec, fields, mark); if (dfn !== undefined) update.defined = dfn }
  } else if (mark === 'tick') {
    if (markOpacity != null || pointOpacityDefault != null) update.opacity = { value: markOpacity ?? pointOpacityDefault }
    const tickDef = markDefOf(spec)
    update.ariaRoleDescription = { value: 'tick' }
    // Tick orientation is the opposite of bar/line/area's measure inference (mark/init.ts orient, which inferOrient ports): a
    // quantitative x over a discrete y is a VERTICAL tick (its size axis is y and its thickness axis is x). A tick whose
    // orientation cannot be told is a vertical one (tick.ts reads `orient === 'horizontal'`).
    const tickOrient = orient
    const sizeAxis = tickOrient === 'horizontal' ? 'x' : 'y'
    const sizeField = sizeAxis === 'x' ? xDef : yDef
    const sizeVg = sizeAxis === 'x' ? 'width' : 'height'
    const thickAxis = sizeAxis === 'x' ? 'y' : 'x'
    const thickField = thickAxis === 'x' ? xDef : yDef
    const thickVg = thickAxis === 'x' ? 'width' : 'height'
    // (tick.ts: the thickness is the mark def's, a style's or the tick config's - 1 by default)
    const thickVal = getMarkPropOrConfig(spec, mark, 'thickness') ?? 1
    // (position-rect.ts getBandSize through getMarkPropOrConfig: the mark def's size, then its own width / height of the size axis,
    // then the tick config's)
    const tickExplicitSize = (tickDef?.size
      ?? tickDef?.[sizeVg]
      ?? styleConfigProp(spec, mark, 'size')
      ?? (rawCfgType?.[sizeVg] as number | undefined)
      ?? (rawCfgType?.size as number | undefined)
      ?? (cfgMark?.[sizeVg] as number | undefined)) as number | undefined
    // (channeldef.ts getBandSize: the tick config's discreteBandSize is the size over a discrete scale, or none; over a continuous one it is
    // the continuousBandSize, below)
    const discreteSizeAxis = sizeField === undefined || ['band', 'point'].includes(positionalScaleType(mark, sizeField))
    const tickSize = tickExplicitSize != null
      ? (tickExplicitSize === 0 ? C.defaultStep : tickExplicitSize)
      : !discreteSizeAxis || (rawCfgType?.discreteBandSize as number | undefined) === 0 ? undefined : rawCfgType?.discreteBandSize as number | undefined
    const sizeRaw = tickSize
    // thickness axis: centered on the point/band (pointPosition default mid);
    // a band thickness axis honors baseline (bottom pins y2, middle centers)
    if (thickField) {
      const isBand = positionalScaleType(mark, thickField) === 'band'
      const base = (tickDef?.baseline ?? cfgType?.baseline) as string | undefined
      if (isBand && thickAxis === 'y' && base === 'bottom') {
        update.y2 = fieldRef('y', thickField)
      } else {
        const key = `${thickAxis}c`
        // (pointPosition: a band is read at the field's own band position, the middle by default)
        const at = isBand ? bandOfPosition(spec, mark, thickField, hasFieldOn(fields, `${thickAxis}2`)) : undefined
        update[key] = { scale: thickAxis, field: aggFieldName(thickField), ...(at !== undefined ? { band: at } : {}) }
      }
    }
    // a tick whose encoding leaves it no orientation is neither across a band nor along one: its size axis, if it has no band to stand
    // on, spans from the position to the start of the scale (or the whole of the view when it has none)
    // (a size of 0 is no size where vega-lite asks for one by its truth: a span, a bin)
    const sizeGiven = sizeRaw !== undefined && tickExplicitSize !== 0
    // (the size axis of a sized tick is placed by its align / baseline, centred by default: position-align.ts)
    const sizeAt = ((): string => {
      const a = rectAlignment(tickDef, cfgType, cfgMark, sizeAxis)
      return a === 'left' || a === 'top' ? sizeAxis : a === 'right' || a === 'bottom' ? `${sizeAxis}2` : `${sizeAxis}c`
    })()
    tickSizeAt = sizeAt
    // (tick.ts with no orientation: rectPosition places the size axis as a range - rangePosition - which reads no size of the mark,
    // only its own width / height, position2orSize)
    const tickSpans = markOrient(spec, mark, spec.mark, fields) === undefined && !sizeUsed
      && (sizeField === undefined || (!isDiscreteType(sizeField.type) && ((!sizeField.bin && !(sizeField.tu && sizeField.type === 'temporal')) || sizeDef !== undefined)))
    if (tickSpans) {
      // (rangePosition: the span runs from the position to the end the mark def, a style or the config gives it - a second position, or a
      // size placed by the alignment - else to the start of the scale, or the whole view when there is no position)
      if (sizeField === undefined) {
        update[sizeAxis] = givenOf(sizeAxis) ?? { value: 0 }
        endRangeOf(update, spec, mark, sizeAxis, () => ({ field: { group: sizeAxis === 'x' ? 'width' : 'height' } }))
      } else {
        update[sizeAxis] = fieldRef(sizeAxis, sizeField)
        // (a bin or a time unit that a size takes off its span is a point at its middle)
        if (sizeField.bin || sizeField.tu) pointAtMiddle.add(sizeAxis)
        endRangeOf(update, spec, mark, sizeAxis, () => zeroOrMinRef(sizeAxis))
      }
    } else if (sizeField) {
      const isBand = positionalScaleType(mark, sizeField) === 'band'
      // position-rect.ts rectPosition: a binned / time-unit size axis spans its bin (tick.ts calls rectPosition for it)
      const binnedSizeAxis = !isBand && !sizeDef && !sizeGiven && (sizeField.bin || (sizeField.tu && sizeField.type === 'temporal'))
        && !fields.some((f) => (f.channel === `${sizeAxis}2` && !binsItself(sizeField)) || f.channel === `${sizeAxis}Offset`)
      if (binnedSizeAxis && isPrebinned(sizeField) && fieldDefOn(fields, `${sizeAxis}2`) === undefined) {
        tickNoExtent = sizeAxis
        // (position-rect.ts rectBinPosition: a pre-binned field with no second channel is placed by nothing - the tick has no extent along
        // its size axis, as vega-lite compiles it)
      } else if (binnedSizeAxis) {
        setBinnedRect(update, sizeAxis, sizeField, spec, mark)
      } else if (sizeUsed) {
        update[isBand ? `${sizeAxis}c` : sizeAt] = { scale: sizeAxis, field: aggFieldName(sizeField), ...(isBand ? centred(sizeField, sizeAxis) : {}) }
        update[sizeVg] = { scale: 'size', field: aggFieldName(sizeUsed!) }
      } else if (sizeRaw !== undefined) {
        update[isBand ? `${sizeAxis}c` : sizeAt] = { scale: sizeAxis, field: aggFieldName(sizeField), ...(isBand ? centred(sizeField, sizeAxis) : {}) }
        update[sizeVg] = { value: sizeRaw }
      } else if (isBand) {
        // baseline.bottom pins a band size axis to its y2 edge; every other
        // baseline anchors at the band start (vega-lite tick.ts).
        // (position-align.ts with the band default 'top': align / baseline place the band channel - its start, its end or its middle)
        const a = rectAlignment(tickDef, cfgType, cfgMark, sizeAxis)
        const at = a === 'right' || a === 'bottom' ? `${sizeAxis}2` : a === 'center' || a === 'middle' ? `${sizeAxis}c` : sizeAxis
        update[at] = { scale: sizeAxis, field: aggFieldName(sizeField), ...(at === `${sizeAxis}c` ? centred(sizeField, sizeAxis) : {}) }
        update[sizeVg] = { signal: `max(0.25, bandwidth('${sizeAxis}'))` }
      } else {
        update[sizeAt] = fieldRef(sizeAxis, sizeField)
        // (a point scale has no band to fill: the tick is a default step wide, as a bar on one is)
        update[sizeVg] = { value: positionalScaleType(mark, sizeField) === 'point' ? C.defaultStep : ((rawCfgType?.continuousBandSize as number | undefined) ?? C.continuousBandSize) }
      }
    }
    // position-rect.ts positionAndSize for a tick's size axis with a relative band size or an offset channel
    {
      const handled = positionAndSizeRefs(sizeAxis, sizeField, spec, mark, fields)
      if (handled) {
        for (const k of [sizeAxis, `${sizeAxis}c`, `${sizeAxis}2`, sizeVg]) delete update[k]
        Object.assign(update, handled)
      }
    }
    update[thickVg] = valueRefOf(thickVal)
    // (tick.ts writes the thickness over the extent of the thickness axis, whatever size the mark def gave it)
    if (tickDef !== undefined) ignore(tickDef, thickVg, 'the tick\'s thickness is written over the size of its thickness axis')
  } else if (mark === 'rule') {
    const ruleDef = specMarkOf(spec)
    // the rule runs along its orientation, or between two points when the encoding leaves it none
    const x2Def = fieldDefOn(fields, 'x2')
    const y2Def = fieldDefOn(fields, 'y2')
    const ruleOrient = ruleOrientOut = markOrient(spec, mark, spec.mark, fields)
    // pointPosition mid: band scales anchor at band 0.5 (both axes — the
    // band term keys on the scale type, not the orientation)
    const ruleXOff = ruleDef.xOffset as number | undefined
    const ruleYOff = ruleDef.yOffset as number | undefined
    const ruleBand = (def: FieldDef, pos: 'x' | 'y'): { band?: number } => {
      const band = positionalScaleType(mark, def) === 'band' ? bandOfPosition(spec, mark, def, hasFieldOn(fields, `${pos}2`)) : undefined
      return band === undefined ? {} : { band }
    }
    if (xDef) update.x = { scale: 'x', field: aggFieldName(xDef), ...ruleBand(xDef, 'x'), ...(ruleXOff !== undefined ? { offset: ruleXOff } : {}) }
    if (yDef) update.y = { scale: 'y', field: aggFieldName(yDef), ...ruleBand(yDef, 'y'), ...(ruleYOff !== undefined ? { offset: ruleYOff } : {}) }
    // (position2Ref: the secondary ref of a band scale sits at the middle of its band too)
    // (a rule spans an axis only along its orientation: a second channel on the other axis is not drawn)
    if (x2Def && ruleOrient !== 'vertical') update.x2 = secondaryRef(spec, mark, 'x', xDef, x2Def)
    if (y2Def && ruleOrient !== 'horizontal') update.y2 = secondaryRef(spec, mark, 'y', yDef, y2Def)
    // pointPosition2OrSize zeroOrMin (scaledZeroOrMinOrMax): with no explicit
    // x2/y2 (and no width/height encode), the rule spans to scale zero —
    // {value: 0} when the domain definitely contains zero, otherwise the
    // inrange(0, domain) probe signal (nominal/band scales, zero:false)
    // (position-point.ts position2Ref: the other end of a rule over a stacked measure is the start of its stack, not the baseline)
    const stackStart = (pos: 'x' | 'y', def: FieldDef): Record<string, unknown> | undefined => isStacked(def, mark, orient, fields) ? { scale: pos, field: `${aggFieldName(def)}_start` } : undefined
    // (and where the mark def, a style or the config gives a second position or a size, the range is that: position2orSize)
    for (const [pos, def, def2, along] of [['x', xDef, x2Def, ruleOrient !== 'vertical'], ['y', yDef, y2Def, ruleOrient !== 'horizontal']] as const) {
      if (!along) {
        // (a size along the other axis is not read: a rule is a point there)
        if (isObject(spec.mark)) ignore(spec.mark, pos === 'x' ? 'width' : 'height', 'a rule that does not range along an axis reads no size of it')
        continue
      }
      // (two constant positions: each axis is a range from the constant, the rule has no orientation)
      const constantPosition = (c: 'x' | 'y'): boolean => { const e = isObject(spec.encoding) ? (spec.encoding as Record<string, unknown>)[c] : undefined; return isObject(e) && e.value !== undefined }
      if (def2 || (!def && !xDef && !yDef && !(constantPosition('x') && constantPosition('y')))) continue
      const own = secondOrSize(spec, mark, pos)
      if (own === undefined) {
        // (a constant position is no field with a scale: its range starts at the edge of the view, the zero of the axis, position-range.ts)
        const constant = isObject(spec.encoding) && isObject((spec.encoding as Record<string, unknown>)[pos]) && ((spec.encoding as Record<string, unknown>)[pos] as Record<string, unknown>).value !== undefined
        if (def) update[`${pos}2`] = stackStart(pos, def) ?? zeroOrMinRef(pos)
        else if (constant) update[`${pos}2`] = pos === 'x' ? { value: 0 } : { field: { group: 'height' } }
        continue
      }
      update[own.key] = own.ref
      // (rangePosition: the start of a sized range is placed by the mark's alignment; with no field on the axis, where the rule would sit)
      const start = def !== undefined ? update[pos] : pos === 'x' ? (ruleOrient === 'horizontal' ? { field: { group: 'width' } } : { signal: 'width', mult: 0.5 }) : (ruleOrient === 'vertical' ? { value: 0 } : { signal: 'height', mult: 0.5 })
      const at = own.size ? alignedPositionChannel(spec, mark, pos) : pos
      delete update[pos]
      update[at] = start
    }
    // size maps to strokeWidth (rule.ts nonPosition); the rest pass through
    const ruleSize = getMarkPropOrConfig(spec, mark, 'size', 'strokeWidth')
    if (ruleSize != null) update.strokeWidth = valueRefOf(ruleSize)
    if (sizeDef) update.strokeWidth = { scale: 'size', field: aggFieldName(sizeDef) }
    if (ruleDef.strokeDash !== undefined) update.strokeDash = { value: ruleDef.strokeDash }
    if (ruleDef.fillOpacity !== undefined) update.fillOpacity = { value: ruleDef.fillOpacity }
    if (markOpacity != null) update.opacity = { value: markOpacity }
  } else if (mark === 'text') {
    const thetaDefT = fieldDefOn(fields, 'theta')
    const radiusDefT = fieldDefOn(fields, 'radius')
    // (text.ts: a text is placed by x and y, and by theta and radius around that place: a pie label sits at the middle of the view;
    // any other text missing x or y takes the mark def's place, or the middle, below)
    const polarText = thetaDefT !== undefined || radiusDefT !== undefined
    // (position-point.ts pointPositionDefaultRef: the centre of a polar text is the mark def's x / y, else the middle of the view)
    const polarCentre = (ch: 'x' | 'y', edge: 'width' | 'height'): Record<string, unknown> => {
      const v = isObject(spec.mark) ? spec.mark[ch] : undefined
      return v === undefined ? { signal: edge, mult: 0.5 } : v === edge ? { field: { group: edge } } : { value: v }
    }
    Object.assign(update, pointPlace(mark, orient, fields, xDef, yDef, polarText ? polarCentre('x', 'width') : undefined, polarText ? polarCentre('y', 'height') : undefined))
    polarPointPositions(update, spec, fields, polarStackOf(fields, mark))
    if (polarText) {
      const mRadius = isObject(spec.mark) ? (spec.mark.radius as number | undefined) : undefined
      if (mRadius != null && !radiusDefT) update.radius = { value: mRadius }
    }
    const textDef = fieldOn(fields, 'text')
    if (textDef?.field) {
      update.text = { signal: fieldTextExpr(textDef, { lineBreaks: false, spec }) }
    } else if (textDef && (textDef.raw as { value?: unknown }).value !== undefined) {
      update.text = { value: String((textDef.raw as { value?: unknown }).value) }
    } else if (!textDef && isObject(spec.mark) && spec.mark.text !== undefined) {
      // the mark def's own `text` (vega-lite passes every mark def property of the Vega mark set through)
      update.text = { value: spec.mark.text }
    }
    // (text.ts align / baseline: the defaults give way to whatever the mark def, a style or the config says; Vega applies theirs)
    if (getMarkPropOrConfig(spec, mark, 'align') === undefined) update.align = { value: 'center' }
    if (getMarkPropOrConfig(spec, mark, 'baseline') === undefined) update.baseline = { value: 'middle' }
    const mFontWeight = isObject(spec.mark) ? (spec.mark.fontWeight as unknown) : undefined
    if (mFontWeight != null) update.fontWeight = { value: mFontWeight }
    // pass-through text mark props (probed: size maps to fontSize, radius to
    // the polar radius; the paint/offset props go straight through)
    const markPaint = markDefOf(spec)
    const textProp = (p: string): unknown => markPaint?.[p]
    // (a radius channel places the text; the mark's outer radius is its radius only without one)
    // (position-point.ts pointPositionDefaultRef: the mark def's `outerRadius`, its `radius`, then a style's and the config's)
    const textOuterRadius = getMarkPropOrConfig(spec, mark, 'radius', 'outerRadius')
    if (textOuterRadius != null && !radiusDefT) update.radius = valueRefOf(textOuterRadius)
    // (a text placed by a radius channel is placed by that: the mark def's outer radius is forwarded, and a text draws nothing of it)
    else if (textOuterRadius != null && isObject(textOuterRadius)) consumeAll(textOuterRadius)
    // (text.ts: the size is the font size: the mark def's own `fontSize`, then its `size`, then a style's and the config's, read under
    // the Vega name - config.mark.size is the point's size, not the text's)
    const textSize = getMarkPropOrConfig(spec, mark, 'size', 'fontSize')
    if (textSize != null) update.fontSize = valueRefOf(textSize)
    if (sizeDef) update.fontSize = { scale: 'size', field: aggFieldName(sizeDef) }
    for (const p of ['strokeWidth', 'dx', 'dy', 'fillOpacity', 'opacity', 'angle', 'baseline', 'align', 'limit', 'fontStyle', 'lineHeight'] as const) {
      // (the mark's own value is encoded; the styles' and the config's are Vega's to apply)
      const v = textProp(p)
      if (v !== undefined) update[p] = { value: v }
    }
    if (markPaint?.outerRadius != null && !radiusDefT) update.radius = { value: markPaint.outerRadius }
    // (a text's polar offset from its position: the mark's radius and theta, as vega-lite passes them)
    if (markPaint?.radius != null) update.radius = { value: markPaint.radius }
    if (markPaint?.theta != null) update.theta = { value: markPaint.theta }
  } else if (mark === 'arc') {
    if (markOpacity != null) update.opacity = { value: markOpacity }
    // (arc.ts: an arc is centred by x and y as a point is: where the mark def, a style or the config says, else in the middle of the view)
    const arcAt = (ch: 'x' | 'y'): Record<string, unknown> => {
      const v = getMarkPropOrConfig(spec, mark, ch)
      return v === undefined ? { signal: ch === 'x' ? 'width' : 'height', mult: 0.5 } : v === (ch === 'x' ? 'width' : 'height') ? { field: { group: v } } : valueRefOf(v)
    }
    Object.assign(update, pointPlace(mark, orient, fields, xDef, yDef, arcAt('x'), arcAt('y')))
    const arcMark = spec.mark
    // (valueref.ts signalOrValueRef: a mark def value is a constant, an expression or a signal is a signal)
    const markRef = (v: unknown): Record<string, unknown> => (isObject(v) && typeof v.expr === 'string' ? { signal: v.expr } : isObject(v) && typeof v.signal === 'string' ? { signal: v.signal } : { value: v })
    const mOuter = isObject(arcMark) ? (arcMark.outerRadius ?? arcMark.radius) : undefined
    // (position-range.ts pointPosition2OrSize: the inner radius is the mark def's `innerRadius`, then its `radius2`, a style's `radius2`, then
    // the type's config and config.mark under either name)
    const mInner = (isObject(arcMark) ? (arcMark.innerRadius ?? arcMark.radius2) : undefined)
      ?? styleConfigProp(spec, mark, 'radius2')
      ?? rawCfgType?.innerRadius ?? rawCfgType?.radius2
      ?? cfgMark?.innerRadius ?? cfgMark?.radius2
    // outerRadius resolves markDef.outerRadius ?? markDef.radius ?? style.radius ?? config.arc.outerRadius ?? config.arc.radius ??
    // config.mark.outerRadius ?? the half-extent signal (pointPositionDefaultRef)
    const outerCfg = getMarkConfig(spec, mark, 'radius', 'outerRadius')
    update.outerRadius = mOuter != null
      ? markRef(mOuter)
      : outerCfg != null
        ? markRef(outerCfg)
        : { signal: 'min(width,height)/2' }
    update.innerRadius = mInner != null ? markRef(mInner) : { value: 0 }
    // theta and radius are rectangles in polar coordinates (arc.ts: rectPosition for each); with neither channel the angles are the mark definition's
    polarRectPositions(update, spec, fields, polarStackOf(fields, mark), markRef, mInner)
  } else if (mark === 'trail') {
    // trail: a line drawn by size - size channel/def, sorted along the dimension (probed)
    if (markOpacity != null) update.opacity = { value: markOpacity }
    for (const p of ['strokeWidth', 'strokeDash', 'strokeCap', 'fillOpacity', 'blend'] as const) {
      if (isObject(spec.mark) && (spec.mark as Record<string, unknown>)[p] !== undefined) update[p] = { value: (spec.mark as Record<string, unknown>)[p] }
    }
    if (markSize != null) update.size = { value: markSize }
    if (sizeDef) update.size = { scale: 'size', field: aggFieldName(sizeDef) }
    if (xDef) update.x = fieldRef('x', xDef)
    if (yDef) update.y = fieldRef('y', yDef)
    { const dfn = definedSignal(spec, fields, mark); if (dfn !== undefined) update.defined = dfn }
  } else if (mark === 'geoshape') {
    // vega-lite mark/geoshape.ts: the shape itself is drawn by the `geoshape` transform below, from the projection
    if (markOpacity != null) update.opacity = { value: markOpacity }
    update.ariaRoleDescription = { value: 'geoshape' }
  } else {
    throw new Error(`[aster/vl] mark type not supported yet: ${mark}`)
  }
  // the paint: the colour, fill and stroke channels over the mark's own and the config's (an image has none: it is dropped below)
  Object.assign(update, markPaint(spec, mark, fields, markIsFilled(spec, mark)))

  // position `value` channels are pixels; `datum` channels (flagged by a sentinel
  // field) map the constant through the channel's scale
  {
    const datums = new Map<string, unknown>()
    for (const f of fields) if (f.datumOnly) datums.set(f.channel, f.datum)
    patchDatumRefs(update, datums)
    const enc = specEncodingOf(spec)
    for (const ch of ['x', 'y', 'x2', 'y2'] as const) {
      const d = enc[ch]
      if (isObject(d) && d.value !== undefined && d.field === undefined && d.datum === undefined) {
        // position-range.ts position2Ref: a secondary constant is where the range ends, unless the first channel is stacked (the stack's
        // start is) or spans its own bin (a rect's ends are the bin's)
        const primary = ch.length === 2 ? notDatumOn(fields, ch[0]) : undefined
        if (primary !== undefined && (isStacked(primary, mark, orient, fields) || (RECT_BASED_MARKS.has(mark) && binsItself(primary)))) continue
        // (tick.ts: the thickness axis of a tick is positioned by its centre, `xc` / `yc`)
        const thickness = mark === 'tick' && ch === (orient === 'horizontal' ? 'y' : 'x')
        if (ch.length === 1 && !thickness && RECT_EXTENT_MARKS.has(mark) && enc[`${ch}2`] == null) constantRectPosition(update, spec, mark, orient, ch as 'x' | 'y', { value: d.value }, markOrient(spec, mark, spec.mark, fields) !== undefined)
        else update[thickness ? `${ch}c` : ch] = { value: d.value }
      }
    }
    // (position-range.ts pointPosition2OrSize: the end of a range whose start is a constant is its second channel's field, read as it is: the
    // constant has no scale to place it on)
    if (mark === 'bar' || mark === 'rect' || mark === 'rule' || mark === 'area') {
      for (const ch of ['x', 'y'] as const) {
        const d = enc[ch]
        if (!isObject(d) || d.value === undefined || d.field !== undefined || d.datum !== undefined || update[`${ch}2`] !== undefined) continue
        const second = namedFieldOn(fields, `${ch}2`)
        if (second !== undefined) update[`${ch}2`] = { field: aggFieldName(second) }
      }
    }
    // (a field without a scale is laid out as a constant is: it has no band, nor a range of its own)
    for (const ch of ['x', 'y'] as const) {
      const def = fields.find((f) => f.channel === ch && f.noScale && !f.fromCondition)
      const thickness = mark === 'tick' && ch === (orient === 'horizontal' ? 'y' : 'x')
      // (a stacked one still spans its stack, from its start to its end)
      if (def && !thickness && RECT_EXTENT_MARKS.has(mark) && enc[`${ch}2`] == null && !isStacked(def, mark, orient, fields)) constantRectPosition(update, spec, mark, orient, ch, { field: aggFieldName(def) }, markOrient(spec, mark, spec.mark, fields) !== undefined)
    }
  }
  // (a map unit's positions come from its geopoint output, never from a default)
  if (!GEO_UNITS.has(spec)) {
    const givenPositions = { x: givenOf('x'), y: givenOf('y') }
    const md0 = specMarkOf(spec)
    // position-point.ts pointPositionDefaultRef: the mark def's x / y position a point-placed mark that has no such channel
    if (mark === 'point' || mark === 'circle' || mark === 'square' || mark === 'text') {
      for (const ch of ['x', 'y'] as const) {
        const g = givenPositions[ch]
        if (g !== undefined && update[ch] === undefined && update[`${ch}c`] === undefined) update[ch] = g
      }
      // (a point's polar offset from its position: the mark's radius and theta pass through, as vega-lite passes them)
      if (mark !== 'text') for (const p of ['radius', 'theta'] as const) if (md0[p] != null) update[p] = { value: md0[p] }
    }
    // (a second position of the mark def is read where a mark ranges along its axis, position-range.ts: secondOrSize, which consumes it;
    // anywhere else vega-lite reads none)
    if (isObject(spec.mark)) for (const k of ['x2', 'y2']) ignore(spec.mark, k, 'vega-lite reads the second position of the mark def only where the mark ranges along that axis, and there it is read')
    fillMissingPositions(update, mark, fields, orient, scaleConfigOf(spec), ruleOrientOut, !barSizeApplies ? undefined : typeof md0.size === 'number' && md0.size !== 0 ? md0.size : isObject(md0.size) && (typeof md0.size.signal === 'string' || typeof md0.size.expr === 'string') ? { signal: (md0.size.signal ?? md0.size.expr) as string } : undefined, markOrient(spec, mark, spec.mark, fields) === undefined, tickSizeAt, mark === 'bar' || mark === 'tick' ? ownRectSizing(barSizeApplies ? md0 : { ...md0, size: undefined }, cfgType, cfgMark) : undefined, givenPositions, (mark === 'bar' || mark === 'tick') && sizeUsed !== undefined ? { scale: 'size', field: aggFieldName(sizeUsed) } : undefined, (pos) => { const o = secondOrSize(spec, mark, pos); return o && { ...o, at: o.size ? alignedPositionChannel(spec, mark, pos) : pos } })
  }

  if (tickNoExtent !== undefined) for (const k of [tickNoExtent, `${tickNoExtent}c`, `${tickNoExtent}2`, tickNoExtent === 'x' ? 'width' : 'height']) delete update[k]
  // (valueref.ts: a position's value "width" / "height" is the edge of the view, the group's size)
  for (const [chs, edge] of [[['x', 'x2', 'xc'], 'width'], [['y', 'y2', 'yc'], 'height']] as const) {
    for (const ch of chs) {
      const ref = update[ch]
      if (isObject(ref) && ref.value === edge && Object.keys(ref).length === 1) update[ch] = { field: { group: edge } }
    }
  }
  {
    // markDef.ariaRoleDescription (vega-lite getMarkPropOrConfig): what a composite mark's parts call themselves
    const md = specMarkOf(spec)
    const cfg = specConfigOf(spec)
    // (mark/encode/aria.ts: the role, then its description)
    const role = getMarkPropOrConfig(spec, mark, 'ariaRole')
    if (typeof role === 'string' && cfg.aria !== false && md.aria !== false) update.ariaRole = { value: role }
    const ard = getMarkPropOrConfig(spec, mark, 'ariaRoleDescription')
    if (typeof ard === 'string' && cfg.aria !== false && getMarkPropOrConfig(spec, mark, 'aria') !== false) update.ariaRoleDescription = { value: ard }
  }
  const polarStacked = polarStackOf(fields, mark)
  applyTextualChannels(update, spec, fields, (d) => d.stack === 'normalize' && (d.channel === 'theta' || d.channel === 'radius' ? polarStacked?.fieldChannel === d.channel : isStacked(d, mark, orient, fields)))

  // data-driven opacity, stroke width and stroke dash reach every mark
  for (const prop of ['opacity', 'fillOpacity', 'strokeOpacity', 'strokeWidth', 'strokeDash', 'angle']) {
    const def = fieldDefOn(fields, prop)
    if (def && !(isObject(update[prop]) && 'scale' in (update[prop] as object))) update[prop] = { scale: prop, field: aggFieldName(def) }
  }

  // constant and conditional encodings of the non-position channels: a
  // `value` is the constant, `condition` entries ({test, value|field}) come
  // first, then the main reference (vega-lite wrapCondition)
  applyNonPositionConstants(update, spec, fields, mark)
  // zindex.ts: an order that is a value draws the items of a mark that is not a path in that order, its conditions first (a
  // condition's own value or, for a condition that gives a field, none)
  {
    const order = isObject(spec.encoding) ? (spec.encoding as Record<string, unknown>).order : undefined
    if (mark !== 'line' && mark !== 'area' && mark !== 'trail' && isObject(order) && 'value' in order) {
      const conds = (order.condition === undefined ? [] : ([] as unknown[]).concat(order.condition)) as Record<string, unknown>[]
      const entries = conds.map((c) => ({ test: conditionTest(spec, c), ...(c.value !== undefined ? constRef(c.value) : {}) }))
      const zindex = withConditions(entries, order.value !== undefined ? constRef(order.value) : {})
      if (zindex !== undefined) update.zindex = zindex
    }
  }

  // base.ts markDefProperties: the mark def's paint/geometry properties pass straight through to the mark encode. What a style or the
  // config says of a property the mark def does not is Vega's to apply (it reads config.style, the mark type's and config.mark under
  // its own precedence, which `assembleConfig` writes as vega-lite does), so it is not repeated here: encoded, it would sit above
  // Vega's own defaults for the mark (config.mark.strokeWidth on a symbol).
  // Explicit per-mark handling above takes precedence.
  const markDefP = markDefOf(spec)
  const passProp = (p: string): unknown => markDefP?.[p]
  for (const p of [
    'strokeWidth', 'strokeDash', 'strokeCap', 'strokeJoin', 'strokeMiterLimit',
    'strokeOpacity', 'fillOpacity', 'opacity', 'angle', 'blend', 'cursor',
    'cornerRadius', 'cornerRadiusTopLeft', 'cornerRadiusTopRight',
    'cornerRadiusBottomLeft', 'cornerRadiusBottomRight', 'padAngle', 'smooth', 'aspect',
  ]) {
    const v = passProp(p)
    if (v !== undefined && update[p] === undefined) update[p] = { value: v }
  }
  // (base.ts markDefProperties: every Vega mark property the mark def sets is the mark's own, an expression as a signal; the text ones
  // are the mark def's alone - a config value reaches Vega through config.style)
  for (const p of ['font', 'fontStyle', 'fontWeight', 'dir', 'ellipsis', 'limit', 'lineBreak', 'lineHeight', 'tension', 'strokeOffset', 'strokeDashOffset', 'shape', ...(mark === 'arc' ? ['radius'] : [])]) {
    const v = markDefP?.[p]
    if (v !== undefined && update[p] === undefined) update[p] = isObject(v) && typeof v.signal === 'string' ? { signal: v.signal } : { value: v }
  }
  // (base.ts markDefProperties: what vega-lite writes as it is into the mark's encoding, of the mark def alone, where nothing above
  // encoded it: ignored-table.ts FORWARDED)
  if (markDefP !== undefined) forwardMarkDefProps(update, markDefP, forwardedMarkProps(markDefP.$image === true ? 'image' : mark))
  // aria.ts: `config.aria: false` leaves the role description out, whatever the mark def says; a mark with `aria: false` (its own, or
  // its mark type's or config.mark's) is hidden from the accessibility tree and encodes no aria property at all
  {
    const cfgAll = specConfigOf(spec)
    const ariaOn = getMarkPropOrConfig(spec, mark, 'aria')
    if (cfgAll.aria === false || ariaOn === false) delete update.ariaRoleDescription
    // (aria.ts: an aria that is an expression is written into the encoding as it is)
    else if (isObject(ariaOn)) update.aria = valueRefOf(ariaOn)
  }
  // a link: markDef.href is the mark's href, and any href (mark, config or channel) makes the cursor a pointer
  if (markDefP?.href !== undefined && update.href === undefined) update.href = { value: markDefP.href }
  if ((update.href !== undefined || getMarkPropOrConfig(spec, mark, 'href') !== undefined) && update.cursor === undefined) update.cursor = { value: 'pointer' }
  // offset.ts positionOffset: an xOffset / yOffset channel that is a value (a condition on it is not read: a position takes no
  // condition) moves the mark's place by that many pixels, ahead of the mark def's offset
  {
    const enc = specEncodingOf(spec)
    for (const pos of ['x', 'y'] as const) {
      const off = enc[`${pos}Offset`]
      if (!isObject(off) || off.value === undefined || off.field !== undefined || off.datum !== undefined) continue
      const key = update[pos] !== undefined ? pos : `${pos}c`
      const ref = update[key]
      if (isObject(ref)) ref.offset = { value: off.value }
      // (position-range.ts position2Ref: the start of a stack, the other end of a stacked range, moves with it)
      const ref2 = update[`${pos}2`]
      const stackedDef = fields.find((f) => f.channel === pos && f.field && isStacked(f, mark, orient, fields))
      if (key === pos && stackedDef !== undefined && isObject(ref2) && enc[`${pos}2`] == null) update[`${pos}2`] = { ...ref2, offset: { value: off.value } }
    }
  }
  // markDef.xOffset/yOffset shift the corresponding positional channels
  // (including their secondary endpoint and centered forms) — probed.
  const xOff = markDefP?.xOffset as number | undefined
  const yOff = markDefP?.yOffset as number | undefined
  const withOffset = (ch: string, off: number): void => {
    const enc = update[ch] as Record<string, unknown> | undefined
    if (enc && typeof enc === 'object' && enc.offset === undefined) enc.offset = off
  }
  const x2Off = markDefP?.x2Offset as number | undefined
  const y2Off = markDefP?.y2Offset as number | undefined
  // a secondary offset moves only its own endpoint and takes precedence over xOffset/yOffset there
  // (the implicit baseline / stack-start endpoint of a bar or area is not an x2 / y2 channel and stays put)
  if (x2Off !== undefined && hasFieldOn(fields, 'x2')) withOffset('x2', x2Off)
  if (y2Off !== undefined && hasFieldOn(fields, 'y2')) withOffset('y2', y2Off)
  // (a rule's baseline endpoint, the default of its second position, stays at zero; only its value endpoint shifts)
  const baselineStays = (pos: 'x' | 'y'): boolean => mark === 'rule' && !hasFieldOn(fields, `${pos}2`)
  if (xOff !== undefined) for (const ch of baselineStays('x') ? ['x', 'xc'] : ['x', 'x2', 'xc']) withOffset(ch, xOff)
  if (yOff !== undefined) for (const ch of baselineStays('y') ? ['y', 'yc'] : ['y', 'y2', 'yc']) withOffset(ch, yOff)
  // a stacked measure is positioned at the end of its stack on every mark that does not lay out the stack itself
  // (position-point.ts positionRef: `stack && channel === stack.fieldChannel` reads the `_end` field)
  if (mark !== 'bar' && mark !== 'rect' && mark !== 'arc') {
    for (const pos of ['x', 'y'] as const) {
      const def = namedFieldOn(fields, pos)
      if (!def || !isStacked(def, mark, orient, fields)) continue
      // (tick.ts: a tick lays out its own size axis as a rect does, not as a point - it reads the field, not the end of its stack)
      if (mark === 'tick' && pos === (orient === 'horizontal' ? 'x' : 'y')) continue
      for (const key of [pos, `${pos}c`]) {
        const ref = update[key] as Record<string, unknown> | undefined
        if (isObject(ref) && ref.scale === pos && (ref.field === aggFieldName(def) || ref.field === `${aggFieldName(def)}_end`)) {
          // positionRef: a bandPosition on the stacked channel places the mark within its stack segment
          const bp = def.bandPosition
          const f = aggFieldName(def)
          update[key] = bp === undefined
            ? { ...ref, field: `${f}_end` }
            : bp === 0 || bp === 1
              ? { ...ref, field: `${f}_${bp === 0 ? 'start' : 'end'}` }
              : { signal: `scale(${JSON.stringify(pos)}, ${1 - bp} * datum[${JSON.stringify(`${f}_start`)}] + ${bp} * datum[${JSON.stringify(`${f}_end`)}])`, ...(ref.offset !== undefined ? { offset: ref.offset } : {}) }
        }
      }
    }
  }
  // a band scale is read at the middle of its bands, or where the field's band position says (valueref.ts midPoint)
  if (OFFSET_POINT_MARKS.has(mark)) {
    for (const pos of ['x', 'y'] as const) {
      const def = namedFieldOn(fields, pos)
      if (!def || positionalScaleType(mark, def) !== 'band') continue
      const band = bandOfPosition(spec, mark, def, hasFieldOn(fields, `${pos}2`))
      if (band === undefined) continue
      for (const key of [pos, `${pos}c`]) {
        const ref = update[key]
        if (isObject(ref) && ref.scale === pos && ref.field !== undefined && ref.band === undefined) ref.band = band
      }
    }
  }
  // an xOffset / yOffset CHANNEL on a point-positioned mark (compile/mark/encode/offset.ts positionOffset): the position is
  // offset by the offset scale's value, centred in its band, and sits at the start of its own band (bandPosition 0). Bars and
  // rects lay their offset out through the band geometry above.
  // (a rect on a position that is neither banded nor spanning its unit is ranged between two points: it places the first like a point)
  // (an arc is centred as a point is, and offset from wherever its centre is, the middle of the view included)
  if (OFFSET_POINT_MARKS.has(mark) || mark === 'rect' || mark === 'arc') {
    for (const [pos, offCh] of [['x', 'xOffset'], ['y', 'yOffset']] as const) {
      if (mark === 'rect' && update[`${pos}2`] === undefined) continue
      const offDef = ownFieldOn(fields, offCh)
      const ref = (update[pos] ?? update[`${pos}c`]) as Record<string, unknown> | undefined
      if (!offDef || !ref || (mark !== 'arc' && (ref.scale !== pos || ref.field === undefined))) continue
      delete ref.band
      ref.offset = { scale: offCh, field: aggFieldName(offDef), ...(offsetScaleTypeOf(offDef, mark) === 'band' ? { band: 0.5 } : {}) }
    }
  }
  // a binned field on a point-positioned mark sits at the middle of its bin (valueref.ts midPoint / interpolatedSignalRef:
  // bandPosition 0.5 over a continuous scale), not at the bin start; so does a binned size / opacity / ... through its scale,
  // and a time unit with a band position (the field's own, or the mark config's timeUnitBandPosition) sits at that point of its unit
  {
    const midpoint = (node: unknown, scaleName: string, start: string, end: string, bp: number, withOffset: boolean): unknown => {
      if (Array.isArray(node)) return node.map((x) => midpoint(x, scaleName, start, end, bp, withOffset))
      // (an offset channel's value is the offset of its position's: read at the middle where the position is, at the start where a mark starts its band)
      if (isObject(node) && isObject(node.offset) && node.scale !== scaleName) return withOffset ? { ...node, offset: midpoint(node.offset, scaleName, start, end, bp, false) } : node
      if (!isObject(node) || node.scale !== scaleName || node.field !== start) return node
      return {
        ...(bp === 1
          ? { scale: scaleName, field: end }
          : { signal: `scale(${JSON.stringify(scaleName)}, ${1 - bp} * datum[${JSON.stringify(start)}] + ${bp} * datum[${JSON.stringify(end)}])` }),
        ...(node.offset !== undefined ? { offset: node.offset } : {}),
      }
    }
    for (const def of fields) {
      const polar = def.channel === 'theta' || def.channel === 'radius'
      if (!def.field || def.datumOnly || !(SCALED_CHANNELS.has(def.channel) || (polar && POINT_DRAWN_MARKS.has(mark)))) continue
      const positional = def.channel === 'x' || def.channel === 'y'
      const timeBand = def.tu && def.type === 'temporal'
      if (!def.bin && !timeBand) continue
      // (a pre-binned position with no second channel has no bin to take the middle of: it is read as the field it is)
      if (def.bin && isPrebinned(def) && !fields.some((g) => g.channel === `${def.channel}2`)) continue
      // (positionOffset: an offset is read at the middle of its unit, wherever the mark that carries it is centred)
      const bp = def.channel === 'xOffset' || def.channel === 'yOffset' ? 0.5 : def.bin ? (def.bandPosition ?? 0.5) : bandPositionOf(spec, mark, def, fields.some((g) => g.channel === `${def.channel}2`))
      const scaleName = def.channel
      // (a scale over a list of values is read at the value, a continuous or cutting one at the point between the ends)
      const discrete = positional
        ? ['band', 'point'].includes(positionalScaleType(mark, def))
        : LISTED_DOMAIN_SCALES.has(isPaintChannel(def.channel) ? colorScaleTypeOf(def) : nonPositionScaleType(def.channel, def))
      if (discrete) continue
      const names = def.bin ? binNames(def.binParams!, def.field) : { start: timeUnitField(def), end: `${timeUnitField(def)}_end` }
      if (positional && isImputedDimension(spec, def, mark, fields) && !(def.bin && isPrebinned(def))) {
        // (valueref.ts midPoint: a stacked, imputed dimension reads the precomputed bin middle, and a time unit as it is; a pre-binned one
        // has no middle precomputed, it is read between its two ends as any other)
        if (def.bin) {
          for (const key of Object.keys(update)) {
            const ref = update[key]
            if (isObject(ref) && ref.scale === scaleName && ref.field === names.start) update[key] = { ...ref, field: binMidName(def) }
          }
        }
        continue
      }
      // (pointPosition: a position with an offset channel stands at the start of its unit, the offset places the mark within it)
      if (!bp || (positional && fields.some((o) => o.channel === `${def.channel}Offset` && o.field && !o.datumOnly))) continue
      // (a tick spans its bin along its size axis; only the position across it is the middle)
      for (const key of Object.keys(update)) if (!positional || !RECT_BASED_MARKS.has(mark) || key === 'xc' || key === 'yc' || pointAtMiddle.has(key)) update[key] = midpoint(update[key], scaleName, names.start, names.end, bp, OFFSET_POINT_MARKS.has(mark) || key === 'xc' || key === 'yc' || pointAtMiddle.has(key) || (mark === 'rect' && (key === 'x' || key === 'y') && update[`${key}2`] !== undefined))
    }
  }
  // a band scale is read at the middle of its bands (valueref.ts midPoint), or where the field's band position says
  for (const def of fields) {
    if (!def.field || def.datumOnly || def.scale?.type !== 'band' || !SCALED_CHANNELS.has(def.channel) || def.channel === 'x' || def.channel === 'y') continue
    const place = (node: unknown): void => {
      if (Array.isArray(node)) { node.forEach(place); return }
      if (isObject(node) && node.scale === def.channel && node.field !== undefined && node.band === undefined) node.band = def.bandPosition ?? 0.5
    }
    for (const v of Object.values(update)) place(v)
  }
  // arc polar offsets apply to the angles/radius channels (those a polar channel drives carry theirs already)
  const thetaOff = fieldDefOn(fields, 'theta') !== undefined ? undefined : markDefP?.thetaOffset as number | undefined
  if (thetaOff !== undefined) {
    for (const ch of ['startAngle', 'endAngle']) {
      const enc = update[ch] as Record<string, unknown> | undefined
      if (enc && typeof enc === 'object' && enc.offset === undefined) enc.offset = thetaOff
    }
  }
  const radiusOff = fieldDefOn(fields, 'radius') !== undefined ? undefined : markDefP?.radiusOffset as number | undefined
  if (radiusOff !== undefined) {
    const enc = update.outerRadius as Record<string, unknown> | undefined
    if (enc && typeof enc === 'object' && enc.offset === undefined) enc.offset = radiusOff
    const enc2 = update.innerRadius as Record<string, unknown> | undefined
    if (enc2 && typeof enc2 === 'object' && enc2.offset === undefined && typeof enc2.value === 'number' && enc2.value > 0) enc2.offset = radiusOff
  }

  // (each offset of the mark def moves what it names - a position, its second, a polar angle or radius - where the chart has it; an
  // expression of one that moves nothing here is read by nothing, as vega-lite reads it by nothing)
  if (isObject(spec.mark)) {
    for (const k of ['xOffset', 'yOffset', 'x2Offset', 'y2Offset', 'thetaOffset', 'radiusOffset', 'theta2Offset', 'radius2Offset']) {
      const v = peek(() => (spec.mark as Record<string, unknown>)[k])
      if (isObject(v)) ignoreUnread(v, 'vega-lite reads an offset where the chart has the position it moves')
    }
  }

  // maps: longitude / latitude positions are the geopoint transform's output fields (no scale, no offset)
  const geo = GEO_UNITS.get(spec)
  applyGeoPositions(update, spec, mark, ruleOrientOut)

  // (rule.ts: a rule with none of x, y, longitude and latitude encodes nothing - vega-lite "shows nothing" of it but Vega's defaults)
  if (mark === 'rule' && peek(() => !isObject(spec.encoding) || ['x', 'y', 'longitude', 'latitude'].every((ch) => (spec.encoding as Record<string, unknown>)[ch] === undefined))) {
    // (what was encoded of the mark def is dropped with it, as vega-lite drops it)
    consumeAll(update)
    for (const k of Object.keys(update)) delete update[k]
    // (the role description of the mark it draws not: vega-lite writes it on the mark it makes of the encoding, and there is none)
    if (isObject(spec.mark)) {
      const md = spec.mark as Record<string, unknown>
      const v = peekKey(md, 'ariaRoleDescription')
      if (isObject(v)) consumeAll(v)
    }
  }
  // (what vega-lite reads of a rect-like mark def only where the chart asks for it - the bin spacing of a binned position, the alignment
  // of a sized band - and nothing else: the reads above are where it asks, so what is still unread here it ignores)
  if ((mark === 'bar' || mark === 'rect' || mark === 'tick') && isObject(spec.mark)) {
    const md = spec.mark as Record<string, unknown>
    ignoreUnread(md, 'vega-lite reads it only where the chart bins or sizes a band (ignored-probe.mjs contexts)', ['binSpacing', 'align', 'baseline'])
    // (an expression there is not read at all)
    for (const k of ['binSpacing', 'align', 'baseline']) { const v = peekKey(md, k); if (isObject(v)) consumeAll(v) }
  }
  // (position-range.ts position2orSize: the size of a rect or a rule is read as the extent of a range that has no second position of its
  // own; where the chart gives both ends, or none, vega-lite reads no size)
  if ((mark === 'rect' || mark === 'rule') && isObject(spec.mark)) {
    const md = spec.mark as Record<string, unknown>
    ignoreUnread(md, 'vega-lite reads the size of a range only where the range has no second position (ignored-probe.mjs contexts)', ['width', 'height'])
    for (const k of ['width', 'height']) { const v = peekKey(md, k); if (isObject(v)) consumeAll(v) }
  }
  const markSpec: Record<string, unknown> = {
    name: 'marks',
    type: mark === 'bar' || mark === 'tick' ? 'rect' : mark === 'point' || mark === 'circle' || mark === 'square' ? 'symbol' : mark === 'geoshape' ? 'shape' : mark,
    style: [mark, ...markStyles(spec)] as string[],
    from: { data: dataName },
    encode: { update },
  }
  // mark.ts getMarkGroup: the key channel's field is the key Vega joins the mark's items by
  {
    const key = isObject(spec.encoding) ? (spec.encoding as Record<string, unknown>).key : undefined
    if (isObject(key) && typeof key.field === 'string') markSpec.key = key.field
  }
  // markDef.clip / markDef.aria are properties of the Vega mark itself
  if (isObject(spec.mark)) {
    if (typeof spec.mark.clip === 'boolean') markSpec.clip = spec.mark.clip
    if (typeof spec.mark.aria === 'boolean') markSpec.aria = spec.mark.aria
  }
  // a projection that does not fit the data (the author gave its scale / translate) can draw outside the
  // view: vega-lite clips such a unit (mark.ts projectionClip), unless the mark def says otherwise
  if (geo && !geo.isFit && markSpec.clip === undefined) markSpec.clip = true
  // the geoshape mark draws the projected shape of each datum
  if (mark === 'geoshape' && geo) markSpec.transform = [geoshapeTransform(spec, geo)]
  {
    // config.mark.aria / config.<mark>.aria: false hides the mark from the accessibility tree (vega-lite getMarkGroups)
    if (getMarkPropOrConfig(spec, mark, 'aria') === false) markSpec.aria = false
  }
  if (isObject(spec.mark) && spec.mark.$image) {
    // an image mark carries no paint; its bands are not floored at the rect minimum
    markSpec.type = 'image'
    markSpec.style = ['image', ...markStyles(spec)] as string[]
    // (a role description of the image's own mark def is the image's: aria.ts)
    const ownDescription = peek(() => (spec.mark as Record<string, unknown>).ariaRoleDescription) !== undefined
    for (const k of ['fill', 'stroke', ...(ownDescription ? [] : ['ariaRoleDescription'])]) delete update[k]
    // (what the image's own mark def gives of its paint, and its `url`, vega-lite writes into the image's encoding: base.ts markDefProperties)
    forwardMarkDefProps(update, spec.mark as Record<string, unknown>, [...forwardedMarkProps('image').filter((p) => p === 'fill' || p === 'stroke'), 'url'])
    for (const k of ['width', 'height']) {
      const w = update[k] as { signal?: string } | undefined
      if (w?.signal) w.signal = w.signal.replace(/^max\(0\.25, (.*)\)$/, '$1')
    }
    // (position-rect.ts rectPosition, vega-lite 6.5: an image with a position but no size and no second position takes its own size, which
    // Vega knows only once the image is loaded: it is placed at the point, in the middle of a band, by its `align` / `baseline` - the mark
    // def's, the config's, else centred)
    const enc = specEncodingOf(spec)
    for (const [ch, ch2, sizeCh, alignCh, centre] of [['x', 'x2', 'width', 'align', 'center'], ['y', 'y2', 'height', 'baseline', 'middle']] as const) {
      const hasSize = enc[sizeCh] ?? enc.size ?? getMarkPropOrConfig(spec, mark, 'size', sizeCh)
      // (`!hasSizeDef`: a size of 0 is none)
      if (enc[ch] === undefined || enc[ch2] !== undefined || hasSize) continue
      const def = fieldOn(fields, ch)
      // (a bin, or a time unit over a continuous scale, is placed over its range first: rectBinPosition)
      if (def && (def.bin || def.tu) && !['band', 'point'].includes(positionalScaleType(mark, def))) continue
      // (a band position is written centred, `xc`, with the band's size: the point is that centre)
      const at = (update[ch] ?? update[`${ch}c`]) as Record<string, unknown> | undefined
      if (at === undefined) continue
      for (const k of [ch2, `${ch}c`, sizeCh]) delete update[k]
      update[ch] = def && positionalScaleType(mark, def) === 'band' ? { ...at, band: 0.5 } : at
      update[alignCh] = valueRefOf(getMarkPropOrConfig(spec, 'image', alignCh) ?? centre)
    }
  }
  // order: an explicit order channel wins; otherwise vega-lite sorts a
  // line/area by its dimension channel NAME (Vega then sorts scene items by
  // that item position), not by the datum field. Trail sorts by x (probed).
  const markSortSpec = markSort(spec, fields, mark, orient)
  if (markSortSpec) markSpec.sort = markSortSpec

  // a `scale: null` channel reads its field as it is: no scale in the reference
  for (const f of fields) {
    if (!f.noScale) continue
    const scaleName = f.channel
    const strip = (v: unknown): void => {
      if (Array.isArray(v)) { v.forEach(strip); return }
      // (the start of an axis without a scale is the view's edge: position-point.ts zeroOrMinOrMaxPosition, 0 across and the height down)
      if (isObject(v) && v.scale === scaleName && LAZY_ZERO_OR_MIN.has(v)) {
        LAZY_ZERO_OR_MIN.delete(v)
        for (const k of Object.keys(v)) delete v[k]
        Object.assign(v, scaleName === 'y' ? { field: { group: 'height' } } : { value: 0 })
        return
      }
      if (isObject(v) && v.scale === scaleName) delete v.scale
      // (an offset channel's reference is the offset of its position's)
      if (isObject(v) && isObject(v.offset)) strip(v.offset)
    }
    for (const v of Object.values(update)) strip(v)
  }

  // (bar.ts: the bar's encode, then its value ends rounded by `cornerRadiusEnd`, read off the positions written: vega-lite 6.5)
  const radiusEnd = mark === 'bar' ? getMarkPropOrConfig(spec, mark, 'cornerRadiusEnd') : undefined
  if (mark === 'bar') Object.assign(update, cornerRadiusEnd(spec, mark, markOrient(spec, mark, spec.mark, fields), radiusEnd, update))

  const out: BuiltMarks = [markSpec]

  // rounded stacked bars: vega-lite clips the whole stack in a group that carries the
  // corner radii, so only the outer ends of a stack are rounded (not every segment)
  if (mark === 'bar' && !xOffsetPresent && !yOffsetPresent) {
    // (mark.ts getStackGroup: the group is the stack's, whatever channel stack.ts took for it - which is not the orientation's where both
    // positions are fields, a bar that spans a time unit on x and stacks the measure on y)
    const stackChannel = potentialStackChannel(mark, orient, fields)
    const stackOnY = stackChannel !== undefined ? stackChannel === 'y' : orient === 'vertical'
    const measureDef = stackOnY ? yDef : xDef
    const dimDef = stackOnY ? xDef : yDef
    // (mark.ts parseMarkGroups: the radius is any of the five corner properties, from the mark def, a style or the config)
    const cornerKeys = ['cornerRadius', 'cornerRadiusBottomLeft', 'cornerRadiusBottomRight', 'cornerRadiusTopLeft', 'cornerRadiusTopRight']
    // (a signal is truthy as it is; a size channel disables the group)
    const hasRadius = Boolean(radiusEnd) || cornerKeys.some((k) => {
      const e = update[k] as Record<string, unknown> | undefined
      return (isObject(e) && ('signal' in e || Boolean(e.value))) || Boolean(getMarkPropOrConfig(spec, mark, k))
    })
    // (mark.ts getStackGroup: a stacked bar with no dimension channel - a single stack - is one group, grouped by nothing)
    if (hasRadius && !hasFieldOn(fields, 'size') && measureDef && isStacked(measureDef, mark, orient, fields)) {
      const v = stackOnY
      const mc = v ? 'y' : 'x'
      const start = `${aggFieldName(measureDef)}_start`
      const end = `${aggFieldName(measureDef)}_end`
      const ext = (op: string, f: string): string => `scale('${mc}',datum[${JSON.stringify(`${op}_${f}`)}])`
      const extents = `${ext('min', start)},${ext('max', start)},${ext('min', end)},${ext('max', end)}`
      const groupUpdate: Record<string, unknown> = {}
      for (const k of v ? ['x', 'x2', 'xc', 'width'] : ['y', 'y2', 'yc', 'height']) {
        if (update[k] !== undefined) {
          groupUpdate[k] = update[k]
          delete update[k]
        }
      }
      groupUpdate[mc] = { signal: `min(${extents})` }
      groupUpdate[`${mc}2`] = { signal: `max(${extents})` }
      groupUpdate.clip = { value: true }
      // mark.ts getStackGroup: the stroke properties are the group's too (the outline is drawn on the clipped group, in front)
      for (const prop of ['stroke', 'strokeWidth', 'strokeJoin', 'strokeCap', 'strokeDash', 'strokeDashOffset', 'strokeMiterLimit', 'strokeOpacity']) {
        // (where the mark has none of its own, the config's: the group is not a mark that Vega's own config reaches)
        const configValue = update[prop] === undefined ? getMarkConfig(spec, mark, prop) : undefined
        if (update[prop] !== undefined) groupUpdate[prop] = update[prop]
        else if (configValue !== undefined) groupUpdate[prop] = valueRefOf(configValue)
      }
      if (groupUpdate.stroke) {
        groupUpdate.strokeForeground = { value: true }
        groupUpdate.strokeOffset = { value: 0 }
      }
      for (const k of cornerKeys) {
        // (mark.ts getStackGroup: the mark's own radius moves to the group; so does the config's where the mark has none, and a radius
        // the config gives would still reach the rects through vega's own mark config: zero it there)
        const configValue = getMarkConfig(spec, mark, k)
        if (update[k] !== undefined) {
          groupUpdate[k] = update[k]
          delete update[k]
        } else if (configValue) groupUpdate[k] = valueRefOf(configValue)
        if (configValue) update[k] = { value: 0 }
      }
      // (mark.ts getGroupsForStackedBarWithCornerRadius: the group's value ends rounded over the stack's outer extents, vega-lite 6.5)
      if (radiusEnd !== undefined) {
        const scaled = (op: string, f: string): string => `scale(${stringValue(mc)}, ${fieldRefExpr(`${op}_${f}`)!})`
        const [maxEnd, maxStart, minEnd, minStart] = [scaled('max', end), scaled('max', start), scaled('min', end), scaled('min', start)]
        Object.assign(groupUpdate, v
          ? endCorners(spec, mark, radiusEnd, ['cornerRadiusTopLeft', 'cornerRadiusTopRight'], `${maxEnd} < ${maxStart}`, ['cornerRadiusBottomLeft', 'cornerRadiusBottomRight'], `${minEnd} > ${minStart}`)
          : endCorners(spec, mark, radiusEnd, ['cornerRadiusTopRight', 'cornerRadiusBottomRight'], `${maxEnd} > ${maxStart}`, ['cornerRadiusTopLeft', 'cornerRadiusBottomLeft'], `${minEnd} < ${minStart}`))
      }
      delete update.clip
      update[v ? 'width' : 'height'] = { field: { group: v ? 'width' : 'height' } }
      markSpec.from = { data: 'stack_group_main' }
      out[0] = {
        type: 'group',
        from: {
          facet: {
            data: dataName,
            name: 'stack_group_main',
            // (a binned / time-unit dimension also groups by the end of its band)
            groupby: !dimDef ? [] : dimDef.bin ? [aggFieldName(dimDef), binNames(dimDef.binParams!, dimDef.field).end] : dimDef.tu ? [aggFieldName(dimDef), `${aggFieldName(dimDef)}_end`] : [aggFieldName(dimDef)],
            aggregate: { fields: [start, start, end, end], ops: ['min', 'max', 'min', 'max'] },
          },
        },
        encode: { update: groupUpdate },
        marks: [{
          type: 'group',
          encode: { update: { [mc]: { field: { group: mc }, mult: -1 }, [v ? 'width' : 'height']: { field: { group: v ? 'width' : 'height' } } } },
          marks: [markSpec],
        }],
      }
    }
  }

  // line / area / trail split by their grouping channels (colour, detail, size for lines, ...):
  // one path per group, drawn by a group faceted on those fields (vega-lite pathGroupingFields)
  const pathDetails = mark === 'line' || mark === 'area' || mark === 'trail' ? pathGroupingKeys(spec, fields, mark) : []
  if (pathDetails.length) {
    markSpec.name = 'layer_0_marks'
    const group: Record<string, unknown> = {
      name: 'pathgroup',
      type: 'group',
      from: {
        facet: {
          name: 'faceted_path_main',
          data: dataName,
          groupby: pathDetails,
        },
      },
      encode: {
        update: {
          width: { field: { group: 'width' } },
          height: { field: { group: 'height' } },
        },
      },
      marks: [{
        name: 'marks',
        type: markSpec.type,
        style: markSpec.style,
        ...(markSpec.key !== undefined ? { key: markSpec.key } : {}),
        ...(markSpec.clip !== undefined ? { clip: markSpec.clip } : {}),
        ...(markSpec.aria !== undefined ? { aria: markSpec.aria } : {}),
        ...(markSortSpec ? { sort: markSortSpec } : {}),
        from: { data: 'faceted_path_main' },
        encode: { update },
      }],
    }
    out[0] = group
  }

  // datum references that landed in copies of `update` (series groups, overlays)
  {
    const datums = new Map<string, unknown>()
    for (const f of fields) if (f.datumOnly) datums.set(f.channel, f.datum)
    if (datums.size) patchDatumRefs(out, datums)
  }
  return out
}


/** timeunit.ts offsetExpr: the end of a binned time unit, one step of its smallest part after the field. */
function binnedEndExpr(tu: NormalTimeUnit, field: string): string {
  const parts = getTimeUnitParts(tu.unit)
  const smallest = parts[parts.length - 1]!
  const step = tu.step ?? 1
  const { part, mult } = smallest === 'quarter' ? { part: 'month', mult: 3 } : smallest === 'dayofyear' ? { part: 'date', mult: 1 } : { part: smallest, mult: 1 }
  return `${tu.utc ? 'utcOffset' : 'timeOffset'}('${part}', datum['${field.replaceAll("'", "\\'")}'], ${step * mult})`
}

/** timeunit.ts offsetedRectFormulas (and offsetExpr): the start and end positions of a rect off the middle of its time-unit band. */
function offsettedRectFormulas(startField: string, rectBandPosition: number, tu: NormalTimeUnit): Record<string, unknown>[] {
  const endField = `${startField}_end`
  const start = `datum[${JSON.stringify(startField).replace(/"/g, "'")}]`
  const end = `datum[${JSON.stringify(endField).replace(/"/g, "'")}]`
  const parts = getTimeUnitParts(tu.unit)
  const smallest = parts[parts.length - 1]!
  // getDateTimePartAndStep: quarter is three months, a week is one 'week' part
  const step = tu.step ?? 1
  const { part, mult } = smallest === 'quarter' ? { part: 'month', mult: 3 } : smallest === 'dayofyear' ? { part: 'date', mult: 1 } : { part: smallest, mult: 1 }
  const offset = `${tu.utc ? 'utcOffset' : 'timeOffset'}('${part}', ${start}, ${-step * mult})`
  const interpolate = (a: string, b: string, fraction: number): string => `${1 - fraction} * ${a} + ${fraction} * ${b}`
  return [
    { type: 'formula', expr: interpolate(offset, start, rectBandPosition + 0.5), as: `${startField}_offsetted_rect_start` },
    { type: 'formula', expr: interpolate(start, end, rectBandPosition + 0.5), as: `${startField}_offsetted_rect_end` },
  ]
}

/**
 * stack.ts `impute` + data/stack.ts: a binned dimension of a stacked area / line / trail is imputed (zero-filled) and stacked
 * over the bin's middle, a `<bin>_mid` field computed ahead of the impute.
 */
function binMidName(def: FieldDef): string {
  // (a pre-binned field is its own start, and its middle is written over it: stack.ts has no end for it but the field itself)
  return isPrebinned(def) ? binNames(def.binParams!, def.field).start : `${binNames(def.binParams!, def.field).start}_mid`
}
/** stack.ts impute: a dimension of a stacked area / line / trail is zero-filled over its own values, read as they are (a bin by its middle). */
function isImputedDimension(spec: VLSpec, def: FieldDef | undefined, mark: string, fields: FieldDef[]): boolean {
  if (!def || (def.channel !== 'x' && def.channel !== 'y') || !(mark === 'area' || mark === 'line' || mark === 'trail')) return false
  const orient = inferOrient(spec, mark, spec.mark, fields)
  return fields.some((f) => (f.channel === 'x' || f.channel === 'y') && f.channel !== def.channel && isStacked(f, mark, orient, fields))
}
function usesBinMid(spec: VLSpec, def: FieldDef | undefined, mark: string, fields: FieldDef[]): boolean {
  return !!def?.bin && isImputedDimension(spec, def, mark, fields)
}
/** A binned offset of a stacked area / line / trail: the stack is imputed and grouped by its middle (see stackTransforms). */
function offsetUsesBinMid(spec: VLSpec, def: FieldDef, mark: string, fields: FieldDef[]): boolean {
  if ((def.channel !== 'xOffset' && def.channel !== 'yOffset') || !def.bin || isPrebinned(def) || !(mark === 'area' || mark === 'line' || mark === 'trail')) return false
  const main = fields.find((f) => f.channel === (def.channel === 'xOffset' ? 'x' : 'y') && !f.datumOnly)
  return main !== undefined && isImputedDimension(spec, main, mark, fields)
}

/** vega-lite `getMarkConfig(prop, mark, config)`: config.<mark>.<prop> over config.mark.<prop>. */
function markConfigProp(spec: VLSpec, mark: string, prop: string): unknown {
  const cfg = specConfigOf(spec)
  const ofType = isObject(cfg[mark]) ? (cfg[mark] as Record<string, unknown>)[prop] : undefined
  return styleConfigProp(spec, mark, prop) ?? ofType ?? (isObject(cfg.mark) ? (cfg.mark as Record<string, unknown>)[prop] : undefined)
}

/**
 * position-range.ts pointPosition2OrSize / position2orSize: where a range with no second channel in the encoding ends, or how long it is:
 * the mark def's second position (`x2`, or the Vega name) or its size (`width`), else the same of a style, of the mark type's config and
 * of config.mark - the first source that says either wins, a second position before a size. A size is truthy only (a size of 0 is none),
 * and a relative one (`{band}`) is not read. The caller places the range's start by `alignedPositionChannel` when a size comes back.
 */
function secondOrSize(spec: VLSpec, mark: string, pos: 'x' | 'y'): { key: string; ref: Record<string, unknown>; size: boolean } | undefined {
  const sizeCh = pos === 'x' ? 'width' : 'height'
  const ch2 = `${pos}2`
  const cfg = specConfigOf(spec)
  const sources: Array<Record<string, unknown> | undefined> = [
    markDefOf(spec),
    { [ch2]: styleConfigProp(spec, mark, ch2), [sizeCh]: styleConfigProp(spec, mark, sizeCh) },
    isObject(cfg[configMarkOf(spec, mark)]) ? (cfg[configMarkOf(spec, mark)] as Record<string, unknown>) : undefined,
    isObject(cfg.mark) ? (cfg.mark as Record<string, unknown>) : undefined,
  ]
  for (const src of sources) {
    if (src === undefined) continue
    if (src[ch2] !== undefined) {
      const v = src[ch2]
      return { key: ch2, ref: v === sizeCh ? { field: { group: sizeCh } } : valueRefOf(v), size: false }
    }
    const size = src[sizeCh]
    if (size && !(isObject(size) && typeof size.band === 'number')) return { key: sizeCh, ref: valueRefOf(size), size: true }
  }
  return undefined
}

/** position-align.ts vgAlignedPositionChannel: the Vega channel that places a sized range: by `align` (x) or `baseline` (y), centred by default. */
function alignedPositionChannel(spec: VLSpec, mark: string, pos: 'x' | 'y'): string {
  const cfg = specConfigOf(spec)
  const a = rectAlignment(markDefOf(spec), styledConfigOf(spec, mark), isObject(cfg.mark) ? (cfg.mark as Record<string, unknown>) : undefined, pos)
  return pos === 'x' ? ({ left: 'x', right: 'x2' } as Record<string, string>)[a ?? ''] ?? 'xc' : ({ top: 'y', bottom: 'y2' } as Record<string, string>)[a ?? ''] ?? 'yc'
}

/**
 * The end of a range along `ch` that has no second channel: what the mark def, a style or the config says (secondOrSize), where a size
 * moves the start to the position the mark's alignment gives, else `fallback` (the start of the scale, the edge of the view).
 */
function endRangeOf(update: Record<string, unknown>, spec: VLSpec, mark: string, ch: 'x' | 'y', fallback: () => Record<string, unknown>): void {
  const own = secondOrSize(spec, mark, ch)
  if (own === undefined) { update[`${ch}2`] = fallback(); return }
  update[own.key] = own.ref
  if (own.size) {
    const at = alignedPositionChannel(spec, mark, ch)
    if (at !== ch && update[ch] !== undefined) { update[at] = update[ch]; delete update[ch] }
  }
}

/** valueref.ts signalOrValueRef: a mark def value is a constant, a signal (an expression written as one) is a signal. */
/**
 * bar.ts cornerRadiusEnd (vega-lite 6.5): the corners at a bar's value end rounded by `radius`. A bar ranged along its orientation (x2
 * of a horizontal one, y2 of a vertical one) has a value at both ends, and rounds every corner (unless the mark's own `cornerRadius`
 * beats a `cornerRadiusEnd` the config gives); any other compares its rendered ends, so that a negative value or a reversed scale
 * rounds the right end. A bar with no orientation, or no `cornerRadiusEnd`, rounds nothing here.
 */
function cornerRadiusEnd(spec: VLSpec, mark: string, orient: string | undefined, radius: unknown, update: Record<string, unknown>): Record<string, unknown> {
  if (radius === undefined || orient === undefined) return {}
  const md = markDefOf(spec)
  const enc = specEncodingOf(spec)
  if (orient === 'horizontal' ? enc.x2 : enc.y2) {
    if (md?.cornerRadiusEnd === undefined && md?.cornerRadius !== undefined) return {}
    return { cornerRadius: valueRefOf(radius) }
  }
  if (orient === 'horizontal') {
    const [x, x2] = [positionRefExpr(update.x), positionRefExpr(update.x2)]
    return x && x2 ? endCorners(spec, mark, radius, ['cornerRadiusTopRight', 'cornerRadiusBottomRight'], `${x} > ${x2}`, ['cornerRadiusTopLeft', 'cornerRadiusBottomLeft'], `${x} < ${x2}`) : {}
  }
  // (a y position grows downwards: the top end is the smaller)
  const [y, y2] = [positionRefExpr(update.y), positionRefExpr(update.y2)]
  return y && y2 ? endCorners(spec, mark, radius, ['cornerRadiusTopLeft', 'cornerRadiusTopRight'], `${y} < ${y2}`, ['cornerRadiusBottomLeft', 'cornerRadiusBottomRight'], `${y} > ${y2}`) : {}
}

/**
 * bar.ts conditionalCornerRadius, for the corners of one end and of the other: each corner is `radius` where its end's test holds, and
 * its own radius (or the mark's `cornerRadius`, or 0) elsewhere. A corner the mark def rounds itself keeps that radius unless the mark def
 * gives `cornerRadiusEnd` (a mark property beats a config one).
 */
function endCorners(spec: VLSpec, mark: string, radius: unknown, first: readonly string[], firstTest: string, second: readonly string[], secondTest: string): Record<string, unknown> {
  const md = markDefOf(spec)
  const specifiedEnd = md?.cornerRadiusEnd !== undefined
  const out: Record<string, unknown> = {}
  for (const [corners, test] of [[first, firstTest], [second, secondTest]] as const) {
    for (const corner of corners) {
      if (!specifiedEnd && (md?.[corner] !== undefined || md?.cornerRadius !== undefined)) continue
      const fallback = getMarkPropOrConfig(spec, mark, corner) ?? getMarkPropOrConfig(spec, mark, 'cornerRadius') ?? 0
      out[corner] = [{ test, ...valueRefOf(radius) }, valueRefOf(fallback)]
    }
  }
  return out
}

/** bar.ts positionRefToExpr / valueRefToExpr: a position's Vega reference as an expression (the last of a conditional one), if it is one. */
function positionRefExpr(ref: unknown): string | undefined {
  const r = Array.isArray(ref) ? ref[ref.length - 1] : ref
  return isObject(r) ? valueRefExpr(r) : undefined
}

function valueRefExpr(ref: Record<string, unknown>): string | undefined {
  let expr: string | undefined
  if (ref.scale) {
    const scaled = ref.signal ? String(ref.signal) : ref.field !== undefined ? fieldRefExpr(ref.field) : ref.value !== undefined ? stringValue(ref.value) : undefined
    if (scaled === undefined) return undefined
    expr = `scale(${stringValue(ref.scale)}, ${scaled})`
  } else if (ref.signal) expr = `(${String(ref.signal)})`
  else if (ref.field !== undefined) expr = fieldRefExpr(ref.field)
  else if (ref.value !== undefined) expr = stringValue(ref.value)
  if (expr === undefined) return undefined
  if (ref.mult !== undefined) expr = `${String(ref.mult)} * (${expr})`
  if (ref.offset !== undefined) {
    const offset = typeof ref.offset === 'number' ? stringValue(ref.offset) : isObject(ref.offset) ? valueRefExpr(ref.offset) : undefined
    if (offset) expr = `${expr} + ${offset}`
  }
  return expr
}

/** A Vega field reference as an expression: the datum's (or the group's parent's) field, as the flat column its path names. */
function fieldRefExpr(field: unknown): string | undefined {
  const flat = (f: unknown, datum: string): string => `${datum}[${stringValue(splitAccessPath(String(f)).join('.'))}]`
  if (typeof field === 'string') return flat(field, 'datum')
  if (isObject(field) && field.datum) return flat(field.datum, 'datum')
  if (isObject(field) && field.parent) return flat(field.parent, 'parent')
  return undefined
}

function valueRefOf(v: unknown): Record<string, unknown> {
  return isObject(v) && typeof v.signal === 'string' ? { signal: v.signal } : isObject(v) && typeof v.expr === 'string' ? { signal: v.expr } : { value: v }
}

/** The mark type the config is read under: an image is compiled as a rect, and keeps its own config (`config.image`, the `image` style). */
function configMarkOf(spec: VLSpec, mark: string): string {
  return isObject(spec.mark) && peekKey(spec.mark as Record<string, unknown>, '$image') === true ? 'image' : mark
}

/** The mark type's config block with the mark's styles laid over it (a style wins over the type's config, a later style over an earlier one). */
function styledConfigOf(spec: VLSpec, markType: string): Record<string, unknown> | undefined {
  const mark = configMarkOf(spec, markType)
  const cfg = specConfigOf(spec)
  const ofType = isObject(cfg[mark]) ? (cfg[mark] as Record<string, unknown>) : undefined
  const styles = isObject(cfg.style) ? (cfg.style as Record<string, unknown>) : undefined
  if (styles === undefined) return ofType
  const names = [mark, ...markStyles(spec)]
  let out = ofType
  for (const n of names) {
    const st = typeof n === 'string' ? styles[n] : undefined
    if (isObject(st)) out = { ...out, ...st }
  }
  return out
}

/**
 * common.ts getMarkConfig(prop, markDef, config, {vgChannel}): the config's value of a mark property: a style (the mark's type, then its
 * `style` names, a later one winning) first, then the mark type's config, then config.mark. With a Vega channel (`vgChannel`: the
 * Vega property a Vega-Lite one is written as, a line's `size` is `strokeWidth`) the type's and the mark's blocks are read under that
 * name, never under the Vega-Lite one ("config.mark.size is only for the point's size"), and the style is still looked up by the
 * Vega-Lite name, as vega-lite does.
 */
function getMarkConfig(spec: VLSpec, markType: string, prop: string, vgChannel?: string): unknown {
  const mark = configMarkOf(spec, markType)
  const cfg = specConfigOf(spec)
  const ofType = isObject(cfg[mark]) ? (cfg[mark] as Record<string, unknown>) : undefined
  const ofMark = isObject(cfg.mark) ? (cfg.mark as Record<string, unknown>) : undefined
  return (isObject(cfg.style) ? styleValue(spec, cfg.style as Record<string, unknown>, mark, prop) : undefined)
    ?? (vgChannel !== undefined ? ofType?.[vgChannel] : undefined)
    ?? ofType?.[prop]
    ?? (vgChannel !== undefined ? ofMark?.[vgChannel] : ofMark?.[prop])
}

/**
 * common.ts getMarkPropOrConfig: what a mark property is, by the mark definition, the styles and the config. With a Vega channel the
 * definition's own property of that name wins over the Vega-Lite one.
 */
function getMarkPropOrConfig(spec: VLSpec, mark: string, prop: string, vgChannel?: string): unknown {
  const md = markDefOf(spec)
  if (vgChannel !== undefined && md?.[vgChannel] !== undefined) return md[vgChannel]
  return md?.[prop] ?? getMarkConfig(spec, mark, prop, vgChannel)
}

/**
 * common.ts getMarkStyleConfig: the value a named style gives a mark property. The styles of a mark are its type, then
 * `mark.style`; a later one wins. It comes before the mark-type and the mark config (getMarkConfig).
 */
function styleConfigProp(spec: VLSpec, markType: string, prop: string): unknown {
  const mark = configMarkOf(spec, markType)
  const cfg = specConfigOf(spec)
  return isObject(cfg.style) ? styleValue(spec, cfg.style as Record<string, unknown>, mark, prop) : undefined
}

/** What the `styles` of the mark (config type `mark`, then the mark def's `style` names) give `prop`: the last that gives it wins. */
function styleValue(spec: VLSpec, styles: Record<string, unknown>, mark: string, prop: string): unknown {
  let value: unknown
  for (const n of [mark, ...markStyles(spec)]) {
    const st = typeof n === 'string' ? styles[n] : undefined
    if (isObject(st) && st[prop] !== undefined) value = st[prop]
  }
  return value
}

/** The style names of the mark def (`mark.style`, one or a list). */
const markStyles = (spec: VLSpec): unknown[] => (isObject(spec.mark) ? ([] as unknown[]).concat(spec.mark.style ?? []) : [])

const RECT_BASED_MARKS = new Set(['rect', 'bar', 'image', 'arc', 'tick'])

/**
 * vega-lite `getBandPosition`: where in its band a time-unit / binned value sits. The field's own `bandPosition`, else
 * (time unit with no secondary channel) the mark config's `timeUnitBandPosition` - 0.5 on rect, bar and tick -, else 0.5 for a
 * binned field.
 */
function bandPositionOf(spec: VLSpec, mark: string, def: FieldDef, hasSecondary: boolean): number | undefined {
  if (def.bandPosition !== undefined) return def.bandPosition
  if (def.tu && !hasSecondary) {
    const configured = markConfigProp(spec, mark, 'timeUnitBandPosition')
    if (typeof configured === 'number') return configured
    return mark === 'bar' || mark === 'rect' || mark === 'tick' ? 0.5 : undefined
  }
  if (def.bin && !isPrebinned(def)) return 0.5
  return undefined
}

/** The names of the start / end fields of a time-unit or binned def; a rect off the band middle reads the offsetted ones. */
function rectBandFields(def: FieldDef, useRectOffsetField: boolean): { start: string; end: string; bandEnd?: string } {
  if (def.bin) {
    const bn = binNames(def.binParams!, def.field)
    // (position-rect.ts rectBinPosition measures the band on `<field>_end` whatever the secondary field is called)
    return { start: bn.start, end: bn.end, ...(isPrebinned(def) ? { bandEnd: `${def.field}_end` } : {}) }
  }
  const start = timeUnitField(def)
  return useRectOffsetField ? { start: `${start}_offsetted_rect_start`, end: `${start}_offsetted_rect_end` } : { start, end: `${start}_end` }
}


/**
 * valueref.ts midPoint over a band scale: where in its band a value sits. A binned field, or a time unit with a band position, is
 * placed by the start of its bin or unit on a discrete scale (the band's start, no `band`); any other field at its own `bandPosition`,
 * the middle by default.
 */
function bandOfPosition(spec: VLSpec, mark: string, def: FieldDef, hasSecondary = false): number | undefined {
  if ((def.bin && !isPrebinned(def)) || (def.tu && def.type === 'temporal' && bandPositionOf(spec, mark, def, hasSecondary))) return undefined
  return def.bandPosition ?? 0.5
}

/**
 * position-rect.ts positionAndSize for the band channel of a bar / tick, in the cases that carry a relative band size (a mark
 * `width` / `height` of `{band}`) or an offset channel: the position (aligned to the top / middle of the band, by the band size
 * and the offset) and the size (a share of the offset scale's or the position scale's bandwidth). Returns null where the plain
 * rules of the caller apply (an absolute size, a size channel, ...).
 */
function positionAndSizeRefs(ch: 'x' | 'y', def: FieldDef | undefined, spec: VLSpec, mark: string, fields: FieldDef[]): Record<string, unknown> | null {
  const offsetCh = ch === 'x' ? 'xOffset' : 'yOffset'
  const offDef = namedFieldOn(fields, offsetCh)
  const md = specMarkOf(spec)
  const sizeProp = ch === 'x' ? 'width' : 'height'
  // (position-rect.ts rectPosition, vega-lite 6.5: a bar ranged by its offset spans from the offset's zero to its value, at the start of
  // its position's band; with no position, from the far edge of the view to its near one, as rangePosition's zeroOrMax / zeroOrMin)
  if (offDef !== undefined && mark === 'bar' && rangedOffset(spec, fields, mark, ch)) {
    const at = (offset: Record<string, unknown>): Record<string, unknown> => (def ? { scale: ch, field: aggFieldName(def), offset } : { ...(ch === 'x' ? { field: { group: 'width' } } : { value: 0 }), offset })
    return {
      [ch]: at({ scale: offsetCh, field: aggFieldName(offDef) }),
      [`${ch}2`]: def ? { scale: ch, field: aggFieldName(def), offset: { scale: offsetCh, value: 0 } } : ch === 'x' ? { value: 0 } : { field: { group: 'height' } },
    }
  }
  const sizeVal = md[sizeProp] ?? md.size ?? markConfigProp(spec, mark, sizeProp) ?? markConfigProp(spec, mark, 'size')
  const relative = isObject(sizeVal) && typeof sizeVal.band === 'number'
  if (!relative && !offDef) return null
  // (an absolute size with an offset channel: the mark is centred on its offset sub-band at that size, sizeMixins of positionAndSize)
  const absolute = !relative && offDef !== undefined && typeof sizeVal === 'number' && sizeVal !== 0
  if (sizeVal !== undefined && !relative && !absolute) return null
  if (fieldDefOn(fields, 'size') !== undefined) return null
  if (def && def.bin) return null
  const hasSecondary = fieldDefOn(fields, `${ch}2`) !== undefined
  if (hasSecondary) return null
  const scaleType = def ? positionalScaleType(mark, def) : undefined
  const offsetType = offDef ? offsetScaleTypeOf(offDef, mark) : undefined
  // channeldef.ts getBandSize
  let band: number
  if (absolute) band = 1
  else if (relative) band = (sizeVal as { band: number }).band
  else if (def?.tu) band = typeof markConfigProp(spec, mark, 'timeUnitBandSize') === 'number' ? (markConfigProp(spec, mark, 'timeUnitBandSize') as number) : 1
  else if (['band', 'point'].includes(scaleType ?? offsetType ?? '')) band = 1
  else return null
  // defaultSizeRef: a share of the offset scale's (else the position scale's) bandwidth
  // (an offset without a scale has no bandwidth: the position's is the mark's)
  const offScaled = offDef !== undefined && !offDef.noScale
  const sizeScale = offScaled ? offsetCh : def ? ch : undefined
  const sizeScaleType = offScaled ? offsetType : scaleType
  const minBandSize = typeof markConfigProp(spec, mark, 'minBandSize') === 'number' ? (markConfigProp(spec, mark, 'minBandSize') as number) : 0.25
  let size: Record<string, unknown>
  if (absolute) size = { value: sizeVal }
  else if (sizeScale && sizeScaleType === 'band') {
    const bandwidth = band !== 1 ? `${band} * bandwidth('${sizeScale}')` : `bandwidth('${sizeScale}')`
    size = { signal: minBandSize ? `max(${minBandSize}, ${bandwidth})` : bandwidth }
  } else if (!sizeScale) size = { mult: band, field: { group: sizeProp } }
  // (an offset that is not laid out in bands leaves the mark a default step wide)
  else if (offDef) size = { value: C.defaultStep }
  // (position-rect.ts defaultSizeRef: a relative size over a scale that is not a band is no size - vega-lite warns - and the mark is the
  // view's discrete step less 2 wide)
  else if (relative && sizeScale) size = { value: viewDiscreteStep(spec, sizeProp) - 2 }
  else return null
  // the aligned position channel
  const alignProp = ch === 'x' ? 'align' : 'baseline'
  const align = md[alignProp] ?? markConfigProp(spec, mark, alignProp)
  // (an align / baseline vega-lite cannot place by is refused, not dropped)
  rectAlignment(md, { [alignProp]: markConfigProp(spec, mark, alignProp) }, undefined, ch)
  // (the band size is relative here whatever its source: a band scale aligns to the top / left of its band)
  const top = !absolute && (scaleType ?? offsetType) === 'band'
  const vgChannel = ch === 'x'
    ? ({ left: 'x', center: 'xc', right: 'x2' } as Record<string, string>)[String(align ?? (top ? 'left' : 'center'))]
    : ({ top: 'y', middle: 'yc', bottom: 'y2' } as Record<string, string>)[String(align ?? (top ? 'top' : 'middle'))]
  if (!vgChannel) return null
  const center = vgChannel === 'xc' || vgChannel === 'yc'
  // positionOffset: an offset channel (centred in its band), else the mark's visual offset
  let offset: unknown
  let offsetKind: 'encoding' | 'visual' | undefined
  if (offDef) {
    offsetKind = 'encoding'
    offset = { scale: offsetCh, field: aggFieldName(offDef), ...(offsetType === 'band' && center ? { band: 0.5 } : {}) }
  } else if (md[`${ch}Offset`]) {
    offsetKind = 'visual'
    offset = md[`${ch}Offset`]
  }
  const timeBp = center && offsetKind !== 'encoding' && def?.tu && !hasSecondary ? bandPositionOf(spec, mark, def, hasSecondary) : undefined
  const bandPosition = timeBp ?? (center ? (offsetKind === 'encoding' ? 0 : 0.5) : (1 - band) / 2)
  let pos: Record<string, unknown>
  if (!def) pos = { signal: sizeProp, mult: 0.5, ...(offset ? { offset } : {}) }
  else if (def.tu && def.type === 'temporal' && bandPosition && bandPosition !== 0 && !isDiscreteType(def.type)) {
    const start = timeUnitField(def)
    pos = bandPosition === 1
      ? { scale: ch, field: `${start}_end`, ...(offset ? { offset } : {}) }
      : { signal: `scale("${ch}", ${1 - bandPosition} * datum[${JSON.stringify(start)}] + ${bandPosition} * datum[${JSON.stringify(`${start}_end`)}])`, ...(offset ? { offset } : {}) }
  } else {
    pos = {
      scale: ch,
      field: aggFieldName(def),
      ...(offset ? { offset } : {}),
      ...(scaleType === 'band' && bandPosition ? { band: bandPosition } : {}),
    }
  }
  return { [vgChannel]: pos, [sizeProp]: size }
}

/**
 * A binned / time-unit-binned rect position: the end value on the main channel and
 * the start on the secondary, each nudged by the axis translate (0.5) plus half the
 * bin spacing (or, when the bin is thinner than minBandSize, half the shortfall) -
 * vega-lite `getBinSpacing`. `x` and `y2` are the "end" channels.
 */
/** A binned field spans its own bin (a pre-binned one up to its secondary channel): a rect on it takes its ends from the bin, not from the plain range of the two channels. */
const binsItself = (def: FieldDef): boolean => !!def.bin && !binDiscrete(def)

function setBinnedRect(update: Record<string, unknown>, ch: 'x' | 'y', def: FieldDef, spec: VLSpec, mark: string, hasSecondary = false): void {
  const geometry = binGeometry(spec, mark)
  const md = specMarkOf(spec)
  const sizeProp = ch === 'x' ? 'width' : 'height'
  // channeldef.ts getBandSize: the mark's own relative band, else the time unit's (config.timeUnitBandSize, 1) or the whole bin
  const markSize = md[sizeProp] ?? (isObject((spec.config as Record<string, unknown> | undefined)?.[mark]) ? ((spec.config as Record<string, Record<string, unknown>>)[mark]!)[sizeProp] : undefined)
  const sizeBand = isObject(markSize) && typeof markSize.band === 'number'
    ? markSize.band
    : def.tu && !hasSecondary ? (typeof markConfigProp(spec, mark, 'timeUnitBandSize') === 'number' ? (markConfigProp(spec, mark, 'timeUnitBandSize') as number) : 1) : 1
  const bandPositionForBandSize = (1 - sizeBand) / 2
  const bandPosition = bandPositionOf(spec, mark, def, hasSecondary)
  const useRectOffsetField = def.tu !== undefined && bandPosition !== 0.5
  const { start, end } = rectBandFields(def, useRectOffsetField)
  // the size of the band is read from the plain start / end of the value, whatever the position fields are
  const plain = rectBandFields(def, false)
  const band = `abs(scale("${ch}", datum[${JSON.stringify(plain.bandEnd ?? plain.end)}]) - scale("${ch}", datum[${JSON.stringify(plain.start)}]))`
  const minBandSize = geometry.minBandSize
  // position-rect.ts getBinSpacing: the axis translate, the scale's reverse, the mark's visual offset and the spacing
  const axisObj = isObject(def.axis) ? def.axis : undefined
  const translate = axisObj?.translate ?? 0.5
  const cfgScale = isObject((spec.config as Record<string, unknown> | undefined)?.scale) ? ((spec.config as Record<string, Record<string, unknown>>).scale as Record<string, unknown>) : {}
  let reverse: unknown = def.scale?.reverse
  if (reverse === undefined && def.sort === 'descending' && !isDiscreteType(def.type)) reverse = true
  if (reverse === undefined && ch === 'x' && cfgScale.xReverse !== undefined) reverse = cfgScale.xReverse
  const offsetOf = (k: string): unknown => md[k]
  const isSignal = (v: unknown): v is { signal: string } => isObject(v) && typeof v.signal === 'string'
  // position-rect.ts getBinSpacing. `signalOrStringValue` of a number is the number itself, so a zero translate / reverse / offset is
  // falsy and leaves its term out; with no signal and no minBandSize at all the result is a plain number
  const termOf = (v: unknown): string => (isSignal(v) ? v.signal : isObject(v) && typeof v.expr === 'string' ? v.expr : v ? String(v) : '')
  const offsetFor = (isEnd: boolean, offset: unknown): { signal: string } | number => {
    const spacingOffset = (isEnd ? -geometry.spacing / 2 : geometry.spacing / 2) + 0 // + 0: never "-0"
    if (isSignal(reverse) || isSignal(offset) || isSignal(translate) || minBandSize) {
      const sign = isEnd ? '' : '-'
      const spacingAndSizeOffset = minBandSize ? `(${band} < ${minBandSize} ? ${sign}0.5 * (${minBandSize} - (${band})) : ${spacingOffset})` : String(spacingOffset)
      const t = termOf(translate) ? `${termOf(translate)} + ` : ''
      const r = termOf(reverse) ? `(${termOf(reverse)} ? -1 : 1) * ` : ''
      const offsetExpr = termOf(offset)
      const o = offsetExpr ? `(${offsetExpr} + ${spacingAndSizeOffset})` : spacingAndSizeOffset
      return { signal: `${t}${r}${o}` }
    }
    const off = typeof offset === 'number' ? offset : 0
    return (translate as number) + (reverse ? -off - spacingOffset : +off + spacingOffset)
  }
  // interpolatedSignalRef: the start (position 0), the end (1) or a point between them
  const interpolated = (bp: number, offset: { signal: string } | number): Record<string, unknown> => {
    // (a zero offset is no offset)
    const off = offset === 0 ? {} : { offset }
    if (bp === 0 || bp === 1) return { scale: ch, field: bp === 0 ? start : end, ...off }
    return { signal: `scale("${ch}", ${1 - bp} * datum[${JSON.stringify(start)}] + ${bp} * datum[${JSON.stringify(end)}])`, ...off }
  }
  const offset1 = offsetOf(`${ch}Offset`)
  const offset2 = offsetOf(`${ch}2Offset`) ?? offset1
  update[ch] = interpolated(1 - bandPositionForBandSize, offsetFor(ch === 'x', offset1))
  update[`${ch}2`] = interpolated(bandPositionForBandSize, offsetFor(ch === 'y', offset2))
}
function binGeometry(spec: VLSpec, mark: string): { spacing: number; minBandSize: number } {
  const md = specMarkOf(spec)
  const cfg = specConfigOf(spec)
  const cfgType = isObject(cfg[mark]) ? (cfg[mark] as Record<string, unknown>) : {}
  const cfgMark = isObject(cfg.mark) ? (cfg.mark as Record<string, unknown>) : {}
  const pick = (k: string): number | undefined => {
    const v = md[k] ?? cfgType[k] ?? cfgMark[k]
    return typeof v === 'number' ? v : undefined
  }
  return { spacing: pick('binSpacing') ?? (mark === 'bar' ? 1 : 0), minBandSize: pick('minBandSize') ?? 0.25 }
}

/**
 * vega-lite's `zeroOrMin` baseline for the secondary end of a continuous rect / bar / area / rule (scaledZeroOrMinOrMax): it reads the
 * scale the channel ends up with (`domainHasZero`), which is not known while the marks are built. The reference is written as the
 * 'definitely' form and noted here; `resolveZeroOrMin` rewrites it, once the view's scales are assembled.
 */
const LAZY_ZERO_OR_MIN = new WeakMap<object, string>()
function zeroOrMinRef(ch: string): Record<string, unknown> {
  const ref: Record<string, unknown> = { scale: ch, value: 0 }
  LAZY_ZERO_OR_MIN.set(ref, ch)
  return ref
}

/** The reference scaledZeroOrMinOrMax writes for a scale: zero, the probe, or the domain's start. */
function zeroOrMinOf(name: string, sc: ScaleSpec | undefined): Record<string, unknown> {
  const has = sc ? domainHasZero(sc) : 'definitely'
  return has === 'definitely' ? { scale: name, value: 0 }
    : has === 'maybe' ? { signal: `scale('${name}', inrange(0, domain('${name}')) ? 0 : domain('${name}')[0])` }
    : { signal: `scale('${name}', domain('${name}')[0])` }
}

/** Rewrite the zeroOrMin references of these marks (in place) from the scales the view ended up with (a reference names its scale). */
function resolveZeroOrMin(marks: Record<string, unknown>[], scales: ScaleSpec[]): void {
  const rewrite = (v: unknown): void => {
    if (Array.isArray(v)) { v.forEach(rewrite); return }
    if (!isObject(v) || !LAZY_ZERO_OR_MIN.has(v)) return
    LAZY_ZERO_OR_MIN.delete(v)
    const name = v.scale as string
    const ref = zeroOrMinOf(name, scales.find((sc) => sc.name === name))
    for (const k of Object.keys(v)) delete v[k]
    Object.assign(v, ref)
  }
  const visit = (m: Record<string, unknown>): void => {
    const update = (m.encode as { update?: Record<string, unknown> } | undefined)?.update
    if (update) for (const v of Object.values(update)) rewrite(v)
    for (const c of (m.marks as Record<string, unknown>[] | undefined) ?? []) visit(c)
  }
  marks.forEach(visit)
}

/**
 * Maps: the positions of a mark with `longitude` / `latitude` channels (vega-lite
 * mark/encode/position-point.ts and position-range.ts). A position the author did not give as x / y /
 * x2 / y2 is the geopoint transform's output field; no scale is involved and no offset applies.
 */
function applyGeoPositions(update: Record<string, unknown>, spec: VLSpec, mark: string, ruleOrient: string | undefined): void {
  // (position-point.ts pointPosition: any longitude or latitude, a constant included, makes a missing x or y read the geoposition of
  // that name, whether or not a geopoint transform writes it)
  const prefix = GEO_UNITS.get(spec)?.prefix ?? GEO_NAME_PREFIX.get(spec)
  if (prefix === undefined || mark === 'geoshape') return
  const enc = specEncodingOf(spec)
  const has = (c: string): boolean => enc[c] != null
  if (!has('latitude') && !has('longitude')) return
  const out = (c: string): { field: string } => ({ field: `${prefix}${c}` })
  // pointPosition: x and y
  for (const ch of ['x', 'y'] as const) if (!has(ch)) update[ch] = out(ch)
  if (mark === 'rule') {
    // a rule is a line segment (both ranges) unless it is vertical (no x2) or horizontal (no y2)
    for (const [ch, range] of [['x', ruleOrient !== 'vertical'], ['y', ruleOrient !== 'horizontal']] as const) {
      if (!range || has(ch)) continue
      update[`${ch}2`] = out(`${ch}2`)
    }
  }
}

/**
 * A mark with a position channel missing needs an explicit default on that
 * axis: real Vega leaves an absent x/y at 0 (the top-left corner), whereas
 * vega-lite centers points/lines/text, stretches rules/rects/areas across the
 * group, and centers ticks/bars with a fractional size. (The same defaults
 * hold for a channel that is only a datum/value.)
 */

/** The marks that span an extent on each axis (position-rect.ts rectPosition): a constant position is one end, or the centre, of it. */
const RECT_EXTENT_MARKS: ReadonlySet<string> = new Set(['bar', 'rect', 'image', 'tick'])

/**
 * position-rect.ts rectPosition for a constant position, or a field without a scale, with no second channel. On the axis a bar or a tick stands on (its band) it
 * is the centre of the band, which is the mark def's or the config's size, else the view's discrete step less 2 (defaultSizeRef); on
 * any other axis it is one end of a range whose other end is the start of the axis (zeroOrMin: 0 across, the height down).
 */
function constantRectPosition(update: Record<string, unknown>, spec: VLSpec, mark: string, orient: string, ch: 'x' | 'y', ref: Record<string, unknown>, oriented: boolean): void {
  const size = ch === 'x' ? 'width' : 'height'
  for (const k of [ch, `${ch}c`, `${ch}2`]) delete update[k]
  // (position-rect.ts rectPosition: only a bar or tick whose encoding gives it an orientation has a band to sit in; any other is a range)
  const band = oriented && ((mark === 'bar' && (ch === 'x' ? orient === 'vertical' : orient === 'horizontal')) || (mark === 'tick' && (ch === 'y' ? orient === 'vertical' : orient === 'horizontal')))
  if (band) {
    update[`${ch}c`] = ref
    // (the size of a band is the size channel's when there is one; else it is worked out for a mark with no scale on that axis)
    const sized = isObject(spec.encoding) && (spec.encoding as Record<string, unknown>).size != null
    if (!sized || update[size] === undefined) {
      const md = specMarkOf(spec)
      const cfg = specConfigOf(spec)
      const own = md.size ?? markConfigProp(spec, mark, 'size') ?? (isObject(cfg[mark]) ? (cfg[mark] as Record<string, unknown>).discreteBandSize : undefined)
      update[size] = own !== undefined ? constRef(own) : { value: viewDiscreteStep(spec, size) - 2 }
    }
  } else {
    delete update[size]
    update[ch] = ref
    update[`${ch}2`] = ch === 'x' ? { value: 0 } : { field: { group: 'height' } }
  }
}

/**
 * What a unit's own mark def gives a rect-like mark that misses a position channel (position-rect.ts positionAndSize / rangePosition):
 * the band size of a band channel (getBandSize: its own width / height, then its size), the size of a range (position2orSize: its own
 * width / height when not 0), and the Vega channel its align / baseline places a band channel by.
 */
interface OwnRectSizing {
  band(vg: 'width' | 'height'): Record<string, unknown> | undefined
  at(ch: 'x' | 'y'): string
}
function ownRectSizing(markDef: Record<string, unknown>, cfgType: Record<string, unknown> | undefined, cfgMark: Record<string, unknown> | undefined): OwnRectSizing {
  const ref = (v: unknown): Record<string, unknown> | undefined => typeof v === 'number' ? { value: v } : isObject(v) && (typeof v.expr === 'string' || typeof v.signal === 'string') ? { signal: (v.expr ?? v.signal) as string } : undefined
  return {
    // (a band size of 0 is none: the default size, defaultSizeRef)
    band: (vg) => (markDef.size ? ref(markDef.size) : markDef[vg] ? ref(markDef[vg]) : undefined),
    at: (ch) => {
      const a = rectAlignment(markDef, cfgType, cfgMark, ch)
      return a === 'left' || a === 'top' ? ch : a === 'right' || a === 'bottom' ? `${ch}2` : `${ch}c`
    },
  }
}

function fillMissingPositions(update: Record<string, unknown>, mark: string, fields: FieldDef[], orient: string, scaleCfg: ScaleCfg, ruleOrient?: string, explicitSizeRaw?: number | { signal: string }, orientUndefined = false, tickSizeAt?: string, own?: OwnRectSizing, given?: { x?: Record<string, unknown>; y?: Record<string, unknown> }, sizeRef?: Record<string, unknown>, second?: (pos: 'x' | 'y') => { key: string; ref: Record<string, unknown>; size: boolean; at: string } | undefined): void {
  // (a mark def size is a number or an expression, which vega-lite emits as a signal reference)
  const explicitSize = explicitSizeRaw
  const has = (...ks: string[]): boolean => ks.some((k) => update[k] !== undefined)
  const hasX = has('x', 'xc', 'x2')
  const hasY = has('y', 'yc', 'y2')
  if (hasX && hasY) return
  if (mark === 'arc' || fields.some((f) => f.channel === 'theta' || f.channel === 'radius')) return
  // (position-point.ts pointPositionDefaultRef: what the mark def, a style or the config says of x / y stands for the default of the
  // primary position - the middle, the far edge, the start - and not for its range's other end)
  const midX = given?.x ?? { signal: 'width', mult: 0.5 }
  const midY = given?.y ?? { signal: 'height', mult: 0.5 }
  const groupW = { field: { group: 'width' } }
  const groupH = { field: { group: 'height' } }
  const farX = given?.x ?? groupW
  const farY = given?.y ?? groupH
  const startX = given?.x ?? { value: 0 }
  const startY = given?.y ?? { value: 0 }
  // (a range with no encoding to start it: from `start` to where the mark def, a style or the config ends it - a second position, or a size
  // placed by the alignment - else to `end`: position-range.ts pointPosition2OrSize)
  const range = (pos: 'x' | 'y', start: Record<string, unknown>, end: Record<string, unknown>): void => {
    const own2 = second?.(pos)
    if (own2 === undefined) { update[pos] = start; update[`${pos}2`] = end; return }
    update[own2.size ? own2.at : pos] = start
    update[own2.key] = own2.ref
  }
  switch (mark) {
    case 'point': case 'circle': case 'square': case 'text': case 'line': case 'trail':
      if (!hasX) update.x = midX
      if (!hasY) update.y = midY
      break
    case 'tick':
      // (tick.ts: the size axis is x of a horizontal tick and y of a vertical one; a size of the mark def is its length there)
      // (the other axis is the thickness axis: pointPosition centres it and `thickness` is its extent, set by the mark)
      if (!hasX) { update[orient === 'horizontal' ? tickSizeAt ?? 'xc' : 'xc'] = midX; if (orient === 'horizontal') update.width = sizeRef ?? own?.band('width') ?? (explicitSize !== undefined ? (typeof explicitSize === 'number' ? { value: explicitSize } : explicitSize) : { signal: '0.75 * width' }) }
      if (!hasY) { update[orient !== 'horizontal' ? tickSizeAt ?? 'yc' : 'yc'] = midY; if (orient !== 'horizontal') update.height = sizeRef ?? own?.band('height') ?? (explicitSize !== undefined ? (typeof explicitSize === 'number' ? { value: explicitSize } : explicitSize) : { signal: '0.75 * height' }) }
      break
    case 'bar': {
      // position-rect.ts rectPosition: the band channel of the orientation (x of a vertical bar, y of a horizontal one) is
      // centred with a size of (1 - barBandPaddingInner) of the view (defaultSizeRef); the other channel is a range from
      // zeroOrMax to zeroOrMin, i.e. the whole view
      const padding = (scaleCfg.bandPaddingInner ?? scaleCfg.barBandPaddingInner) as number | undefined
      // (a size of the mark def or the encoding is the band's size: positionAndSize, `sizeMixins`)
      const span = (size: 'width' | 'height'): unknown => sizeRef ?? own?.band(size) ?? (explicitSize !== undefined ? (typeof explicitSize === 'number' ? { value: explicitSize } : explicitSize) : typeof padding === 'number' ? { signal: `${1 - padding} * ${size}` } : { value: 18 })
      // (a bar with no orientation - neither axis is a measure - has no band channel: both missing ones are ranges, a range sized by
      // the mark's own width / height runs that far from its start: position2orSize)
      if (!hasX) {
        if (orient === 'vertical' && !orientUndefined) { update[own?.at('x') ?? 'xc'] = midX; update.width = span('width') } else { range('x', farX, { value: 0 }) }
      }
      if (!hasY) {
        if (orient === 'horizontal') { update[own?.at('y') ?? 'yc'] = midY; update.height = span('height') } else { range('y', startY, groupH) }
      }
      break
    }
    case 'area':
      if (!hasX) update.x = startX
      if (!hasY) update.y = farY
      break
    case 'rect':
      if (!hasX) range('x', farX, { value: 0 })
      if (!hasY) range('y', startY, groupH)
      break
    case 'rule':
      // rule.ts: a missing x is zeroOrMax (the whole width, x2 at zero) for a horizontal rule and the middle otherwise
      // (with an x2 unless the rule is vertical); a missing y likewise for a vertical rule
      if (!hasX && !hasY) break // (a rule with neither x nor y shows nothing)
      if (!hasX) {
        if (ruleOrient === 'horizontal') { update.x = farX; update.x2 = { value: 0 } } else { update.x = midX; if (ruleOrient !== 'vertical') update.x2 = { value: 0 } }
      }
      if (!hasY) {
        if (ruleOrient === 'vertical') { update.y = startY; update.y2 = groupH } else { update.y = midY; if (ruleOrient !== 'horizontal') update.y2 = groupH }
      }
      break
  }
}

/**
 * The text a field def shows (vega-lite formatSignalRef / addLineBreaksToTooltip): dates through
 * timeFormat, numbers through format, strings as themselves (arrays joined by `sep`).
 */
/** vega-lite's default `config.timeFormat` for raw temporal values. */
const DEFAULT_TIME_FORMAT = '%b %d, %Y'

/** vega-lite `isCustomFormatType`: any format type but the two built in ones. */
function isCustomFormatType(formatType: unknown): formatType is string {
  return typeof formatType === 'string' && formatType !== '' && formatType !== 'number' && formatType !== 'time'
}

/** vega-lite `customFormatExpr`: `price(<field>, "<format>")`, calling the function registered under that name. */
function customFormatExpr(formatType: string, field: string, format: unknown): string {
  return `${formatType}(${field}${format ? `, ${JSON.stringify(format)}` : ''})`
}

/** vega-lite `BIN_RANGE_DELIMITER` */
const BIN_RANGE_DELIMITER = ' \u2013 '

/** vega-lite format.ts `binFormatExpression`: `start – end` of a bin, `"null"` when the bin has no valid start. */
function binFormatExpr(startField: string, endField: string, format: unknown, formatType: string | undefined, cfg: { numberFormat?: string; numberFormatType?: string; customFormatTypes?: boolean } | undefined): string {
  if (format === undefined && formatType === undefined && cfg?.customFormatTypes === true && cfg.numberFormatType) {
    return binFormatExpr(startField, endField, cfg.numberFormat, cfg.numberFormatType, cfg)
  }
  const one = (field: string): string => (isCustomFormatType(formatType)
    ? customFormatExpr(formatType, field, format)
    : `format(${field}, ${JSON.stringify((typeof format === 'string' ? format : undefined) ?? cfg?.numberFormat ?? '')})`)
  return `!isValid(${startField}) || !isFinite(+${startField}) ? "null" : ${one(startField)} + ${JSON.stringify(BIN_RANGE_DELIMITER)} + ${one(endField)}`
}

/**
 * vega-lite `getFormatMixins`: the format of a def that has `format` / `formatType` itself (text, tooltip, ...), else the
 * one of its guide (a position channel's axis, a mark property's legend).
 */
function defFormat(def: FieldDef): { format: string | undefined; formatType: string | undefined } {
  // (a field that comes from a condition is formatted by the condition's own format: the channel's definition has none)
  const raw = (def.conditionRaw ?? def.raw) as Record<string, unknown>
  if ('format' in raw || 'formatType' in raw) return { format: raw.format as string | undefined, formatType: raw.formatType as string | undefined }
  const guide = isObject(def.axis) ? def.axis : isObject(def.legend) ? def.legend : undefined
  return { format: guide?.format as string | undefined, formatType: guide?.formatType as string | undefined }
}

/** The channel definitions whose nested field has a joined copy (`o.v`) in the rows, written by the compiler's casts (not produced by a transform). */
const JOINED_COPY = new WeakSet<object>()

function fieldTextExpr(def0: FieldDef, opts: { lineBreaks: boolean; spec: VLSpec; expr?: 'datum' | 'parent'; format?: string; formatType?: string; normalizeStack?: boolean }): string {
  // (a pre-binned field with no field that says where its bin ends is shown as the plain field it is)
  const def = def0.bin && isPrebinned(def0) && def0.binParams!.end === undefined ? { ...def0, bin: undefined } : def0
  // (a binned field is shown from its bin's start and end, never from the `_range` text that positions it)
  const plainName = def.bin ? binNames(def.binParams!, def.field).start : aggFieldName(def)
  // (the text reads a nested field by the column the rows carry it under, `o.v`, as vega-lite writes `datum["o.v"]`, where the compiler made that
  // copy; a field a transform produces has none, and is read by the compiler's own key)
  const joined = JOINED_COPY.has(def.raw) && plainName === def.field && !def.argAgg ? splitAccessPath(def.source).join('.') : undefined
  const name = joined ?? plainName
  // (a datum is shown as the constant it is, read where a field would be: valueref.ts formatSignalRef over a datum def)
  const refOf = (n: string): string => (def.datumOnly ? datumExpr(def.datum) : opts.expr === 'parent' ? `parent[${JSON.stringify(n)}]` : dref(n))
  // a normalized stack shows its share: end - start (vega-lite fieldToFormat)
  const f = opts.normalizeStack ? `${refOf(`${name}_end`)}-${refOf(`${name}_start`)}` : refOf(name)
  const { format: guideFmt, formatType: guideFmtType } = defFormat(def)
  const fmt = opts.format ?? guideFmt
  const formatType = opts.formatType ?? guideFmtType
  // (a format that is an object, a time unit's formats, is read by the guides of a time scale only: the text of a field is formatted by a
  // string, and an object is no format of it - format.ts numberFormat, timeFormatExpression)
  if (isObject(fmt) && !('signal' in fmt) && !('expr' in fmt)) for (const k of Object.keys(fmt)) ignore(fmt, k, 'vega-lite formats the text of a field by a string format only')
  // addLineBreaksToTooltip comes first: a discrete field (a binned one included) shows its own value, line breaks joined
  if (opts.lineBreaks && (def.type === 'nominal' || def.type === 'ordinal') && def.tu === undefined && opts.format === undefined && guideFmt === undefined && guideFmtType === undefined) {
    const raw = refOf(joined ?? def.field)
    return `isValid(${raw}) ? isArray(${raw}) ? join(${raw}, '\\n') : ${raw} : ""+${raw}`
  }
  const binEnd = def.bin ? refOf(binNames(def.binParams!, def.field).end) : ''
  const binCfg = (opts.spec.config as { numberFormat?: string; numberFormatType?: string; customFormatTypes?: boolean } | undefined)
  // vega-lite formatSignalRef
  if (isCustomFormatType(formatType)) return def.bin ? binFormatExpr(f, binEnd, fmt, formatType, binCfg) : customFormatExpr(formatType, f, fmt)
  const cfg = opts.spec.config as { timeFormat?: string; numberFormat?: string; customFormatTypes?: boolean; numberFormatType?: string; timeFormatType?: string } | undefined
  if (fmt === undefined && formatType === undefined && cfg?.customFormatTypes === true) {
    const normalizedType = (cfg as { normalizedNumberFormatType?: string }).normalizedNumberFormatType
    // (vega-lite's custom types read the field itself, not the share `end - start` the built-in format shows)
    const own = refOf(name)
    if (def.type === 'quantitative' && opts.normalizeStack && typeof normalizedType === 'string') return customFormatExpr(normalizedType, own, (cfg as { normalizedNumberFormat?: string }).normalizedNumberFormat)
    if (def.type === 'quantitative' && typeof cfg.numberFormatType === 'string') return def.bin ? binFormatExpr(own, binEnd, cfg.numberFormat, cfg.numberFormatType, binCfg) : customFormatExpr(cfg.numberFormatType, own, cfg.numberFormat)
    if (def.type === 'temporal' && typeof cfg.timeFormatType === 'string' && def.tu === undefined) return customFormatExpr(cfg.timeFormatType, f, cfg.timeFormat)
  }
  // a time format: formatType "time", or no formatType and a temporal field / a time unit
  const timeFormatted = formatType === 'time' || (formatType === undefined && (def.type === 'temporal' || def.tu !== undefined))
  if (timeFormatted) {
    // (timeFormatExpression: a UTC time unit, or a utc scale, formats in UTC)
    const timeFn = def.tu?.utc || (def.requestedScaleType ?? def.scale?.type) === 'utc' ? 'utcFormat' : 'timeFormat'
    if (def.tu && fmt === undefined) return `${timeFn}(${f}, ${timeUnitFormatSignal(def.tu.unit)})`
    // (vega-lite's timeFormatExpression: config.timeFormatType applies to a raw time with no format)
    if (def.tu === undefined && typeof cfg?.timeFormatType === 'string') return customFormatExpr(cfg.timeFormatType, f, fmt)
    // (timeFormatExpression: only a string format is used - an object one, a per-unit axis format, falls back to config.timeFormat)
    return `${timeFn}(${f}, ${JSON.stringify(typeof fmt === 'string' ? fmt : cfg?.timeFormat ?? DEFAULT_TIME_FORMAT)})`
  }
  if (def.bin) return binFormatExpr(f, binEnd, fmt, formatType, binCfg)
  if (opts.normalizeStack && (def.type === 'quantitative' || typeof fmt === 'string')) {
    return `format(${f}, ${JSON.stringify((typeof fmt === 'string' ? fmt : undefined) ?? (binCfg as { normalizedNumberFormat?: string } | undefined)?.normalizedNumberFormat ?? '.0%')})`
  }
  // (format.ts numberFormat: only a string is a number format; a time unit's format object means nothing to a number)
  const numberFmt = typeof fmt === 'string' ? fmt : undefined
  if (def.type === 'quantitative' || (def.aggregate != null && ['count', 'distinct', 'valid', 'missing'].includes(def.aggregate))) {
    return `format(${f}, ${JSON.stringify(numberFmt ?? cfg?.numberFormat ?? '')})`
  }
  if (numberFmt !== undefined) return `format(${f}, ${JSON.stringify(numberFmt)})`
  // a geojson shape field is shown as the geometry itself (never joined as an array)
  if (def.type === 'geojson') return `isValid(${f}) ? ${f} : ""+${f}`
  // (vega-lite addLineBreaksToTooltip reads a discrete field by its own name, not the aggregate's: `datum["c"]` for the `max` of c)
  if (opts.lineBreaks && (def.type === 'nominal' || def.type === 'ordinal') && def.tu === undefined && opts.format === undefined && guideFmt === undefined && guideFmtType === undefined) {
    const raw = refOf(joined ?? def.field)
    return `isValid(${raw}) ? isArray(${raw}) ? join(${raw}, '\\n') : ${raw} : ""+${raw}`
  }
  // (tooltip.ts addLineBreaksToTooltip joins a list of a discrete field that has no format of any kind: a format object is one that is
  // given, if it is no format of this field)
  return opts.lineBreaks && fmt === undefined
    ? `isValid(${f}) ? isArray(${f}) ? join(${f}, '\\n') : ${f} : ""+${f}`
    : `isValid(${f}) ? ${f} : ""+${f}`
}

/**
 * The body of a double-quoted string literal that reads `text` the way vega-lite's does - a backslash and what follows it are an escape
 * sequence of the expression language - but cannot end early or fail to parse: a quote not escaped is escaped, so is a line break, and a
 * backslash with nothing after it is doubled.
 */
function literalBody(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (c === '\\') {
      if (i + 1 < text.length) {
        const next = text[i + 1]!
        // (an escaped line break is a line continuation, which the literal does not allow to be lost: write the break itself)
        out += next === '\n' ? '\\n' : next === '\r' ? '\\r' : `\\${next}`
        i++
      } else out += '\\\\'
    } else if (c === '"') out += '\\"'
    else if (c === '\n') out += '\\n'
    else if (c === '\r') out += '\\r'
    else if (c === '\u2028') out += '\\u2028'
    else if (c === '\u2029') out += '\\u2029'
    else out += c
  }
  return out
}

/** tooltip / href / description fields (vega-lite mark/encode/tooltip.ts, text.ts). */
function applyTextualChannels(update: Record<string, unknown>, spec: VLSpec, fields: FieldDef[], normalizedStack: (d: FieldDef) => boolean = () => false): void {
  const enc = specEncodingOf(spec)
  const tooltipTitle = (d: FieldDef): string => {
    // tooltip.ts add(): `fieldDef.title || defaultTitle(fieldDef)` - an empty or null title falls back to the default
    const t = channelTitle(d.title ? d : { ...d, title: undefined })
    return Array.isArray(t) ? t.join(', ') : String(t)
  }
  /**
   * The text of a title as an expression's string literal. A title the user wrote is text: it is JSON-encoded, whatever quotes, backslashes
   * and line breaks it holds (vega-lite escapes the quote only, so a line break or a trailing backslash gives a chart that does not run).
   * The default title of a field is its name as the spec wrote it, escapes and all, and vega-lite lets the literal read those escapes
   * (a field written `a\.b` is titled `a.b`): that text is kept, with what would end or break the literal - an unescaped quote, a line
   * break, a backslash with nothing after it - escaped.
   */
  const titleLiteral = (d: FieldDef, text: string): string => (d.title && !NAMED_TITLES.has(d.raw) ? JSON.stringify(text).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029') : `"${literalBody(text)}"`)
  /** tooltip.ts tooltipData: the end of a pre-binned position is shown with its start (`start – end`), not on its own. */
  const prebinnedEnd = (f: FieldDef): boolean => (f.channel === 'x2' || f.channel === 'y2') && fields.some((m) => m.channel === f.channel[0] && isPrebinned(m))
  /**
   * vega-lite 6.5 tooltip.ts tooltipFilterExpression: the test a tooltip field's `filter` writes over the mark's datum -- its predicates
   * on the field the mark holds (aggregated, binned or time-unit'd already) -- or none: no filter, or one vega-lite does not read (it
   * warns and shows the field).
   */
  const tooltipTest = (d: FieldDef): string | undefined => {
    const raw = d.raw as Record<string, unknown> | undefined
    if (d.channel !== 'tooltip' || raw === undefined || !Object.hasOwn(raw, 'filter')) return undefined
    if (d.argAgg !== undefined || (!d.field && d.aggregate !== 'count')) return undefined
    const bound = { field: aggFieldName(d), ...(d.tu ? { timeUnit: { unit: d.tu.unit, ...(d.tu.utc ? { utc: true } : {}), binned: true } } : {}) }
    let valid = true
    let leaves = 0
    const leaf = (p: unknown): unknown => {
      if (isObject(p) && p.not !== undefined && Object.keys(p).length === 1) return { not: leaf(p.not) }
      if (isObject(p) && Object.keys(p).length === 1 && (Array.isArray(p.and) || Array.isArray(p.or))) return Array.isArray(p.and) ? { and: (p.and as unknown[]).map(leaf) } : { or: (p.or as unknown[]).map(leaf) }
      leaves++
      if (isObject(p) && ['equal', 'lt', 'gt', 'lte', 'gte', 'range', 'oneOf', 'valid'].some((k) => p[k] !== undefined)) return { ...p, ...bound }
      valid = false
      return 'true'
    }
    const tree = leaf(raw.filter)
    if (!valid || leaves === 0) return undefined
    try { return predicateExpr(tree) } catch { return undefined }
  }
  /** vega-lite tooltipDataTuples: one `title -> text expression` per field, the first of a title wins; a field marked `tooltip: false` is none. */
  const objectEntries = (defs: FieldDef[], s: VLSpec = spec): Array<{ key: string; of: (prefix: string, suffix: string) => string; value: string; test?: string }> => {
    const seen = new Set<string>()
    const out: Array<{ key: string; of: (prefix: string, suffix: string) => string; value: string; test?: string }> = []
    for (const d of defs) {
      if ((d.raw as Record<string, unknown> | undefined)?.tooltip === false) continue
      const key = tooltipTitle(d)
      if (seen.has(key)) continue
      seen.add(key)
      // a secondary channel's def that is given no type takes its main channel's (vega-lite tooltipData)
      const main = SECONDARY_MAIN[d.channel] !== undefined ? defs.find((m) => m.channel === SECONDARY_MAIN[d.channel]) ?? fields.find((m) => m.channel === SECONDARY_MAIN[d.channel]) : undefined
      const typed = main !== undefined && main.type !== d.type && givenType(d) === undefined ? { ...d, type: main.type } : d
      const test = tooltipTest(d)
      out.push({ key, of: (prefix, suffix) => titleLiteral(d, `${prefix}${key}${suffix}`), value: fieldTextExpr(typed, { lineBreaks: true, spec: s, normalizeStack: normalizedStack(d) }), ...(test !== undefined ? { test } : {}) })
    }
    return out
  }
  // (tooltipRefForEncoding: a field with a test is in the object only where its test holds -- `merge` of the parts; with every field
  // tested, no field shown is no tooltip)
  const objectOf = (defs: FieldDef[]): string | undefined => {
    const entries = objectEntries(defs, tipSpec)
    if (!entries.length) return undefined
    if (!entries.some((e) => e.test !== undefined)) return `{${entries.map((e) => `${e.of('', '')}: ${e.value}`).join(', ')}}`
    const one = (e: (typeof entries)[number]): string => `{${e.of('', '')}: ${e.value}}`
    if (entries.length === 1) return `(${entries[0]!.test}) ? ${one(entries[0]!)} : null`
    const merged = `merge(${entries.map((e) => (e.test !== undefined ? `(${e.test}) ? ${one(e)} : {}` : one(e))).join(', ')})`
    return entries.every((e) => e.test !== undefined) ? `(${entries.map((e) => `(${e.test})`).join(' || ')}) ? ${merged} : null` : merged
  }
  // tooltip (getMarkPropOrConfig: the mark definition, then config.<mark>, then config.mark)
  const tipCfg = specConfigOf(spec)
  // tooltip.ts tooltipData: the formats are the config's overlaid by config.tooltipFormat
  const tipSpec: VLSpec = isObject(tipCfg.tooltipFormat) ? { ...spec, config: { ...tipCfg, ...tipCfg.tooltipFormat } } : spec
  const tipMark = isObject(spec.mark) ? String((spec.mark as Record<string, unknown>).type) : String(spec.mark)
  const markTooltip = getMarkPropOrConfig(spec, tipMark, 'tooltip')
  const tipDefs = fields.filter((f) => f.channel === 'tooltip' && !f.datumOnly)
  if (Array.isArray(enc.tooltip)) {
    const o = objectOf(tipDefs)
    if (o) update.tooltip = { signal: o }
  } else if (isObject(enc.tooltip) && enc.tooltip.datum !== undefined) {
    const d = fields.find((f) => f.channel === 'tooltip' && f.datumOnly)
    if (d) update.tooltip = { signal: fieldTextExpr(d, { lineBreaks: true, spec }) }
  } else if (tipDefs.length === 1 && isObject(enc.tooltip) && (enc.tooltip as Record<string, unknown>).field !== undefined) {
    update.tooltip = { signal: fieldTextExpr(tipDefs[0]!, { lineBreaks: true, spec }) }
  } else if (enc.tooltip === undefined && markTooltip !== undefined && markTooltip !== false && markTooltip !== null) {
    const t = markTooltip
    if (t === true || (isObject(t) && t.content === 'encoding')) {
      const o = objectOf(fields.filter((f) => !f.datumOnly && f.field && f.channel !== 'tooltip' && f.channel !== 'row' && f.channel !== 'column' && f.channel !== 'facet' && !prebinnedEnd(f)))
      if (o) update.tooltip = { signal: o }
    } else if (typeof t === 'string') update.tooltip = { value: t }
    else if (isObject(t) && t.content === 'data') update.tooltip = { signal: 'datum' }
    else if (isObject(t) && typeof t.expr === 'string') update.tooltip = { signal: t.expr }
    // (base.ts markDefProperties writes a tooltip that is a number as the mark's own value, and tooltip.ts adds none beside it)
    else if (typeof t === 'number') update.tooltip = { value: t }
  }
  // href / description
  for (const ch of ['href', 'description', 'url'] as const) {
    const d = fieldOn(fields, ch)
    if (d && isObject(enc[ch]) && ((enc[ch] as Record<string, unknown>).field !== undefined || d.datumOnly)) update[ch] = { signal: fieldTextExpr(d, { lineBreaks: false, spec }) }
  }
  // description (vega-lite mark/encode/aria.ts): the channel (above), else the mark's / config's own, else a summary of
  // the encoded fields, `title: text; title: text` -- the screen-reader text of every item
  if (update.description === undefined && !isObject(enc.description)) {
    const mt = isObject(spec.mark) ? String((spec.mark as Record<string, unknown>).type) : String(spec.mark)
    const cfg = specConfigOf(spec)
    const pick = (prop: string): unknown => getMarkPropOrConfig(spec, mt, prop)
    if (pick('aria') !== false) {
      const own = pick('description')
      if (own != null) update.description = isObject(own) && typeof own.signal === 'string' ? { signal: own.signal } : { value: own }
      else if (cfg.aria !== false) {
        // (in vega-lite's channel order, initEncoding's walk over UNIT_CHANNELS, not the order the spec wrote them in)
        const rank = (f: FieldDef): number => { const i = UNIT_CHANNEL_ORDER.indexOf(f.channel); return i < 0 ? UNIT_CHANNEL_ORDER.length : i }
        const defs = fields.filter((f) => !f.datumOnly && f.field && f.channel !== 'description' && f.channel !== 'row' && f.channel !== 'column' && f.channel !== 'facet' && !prebinnedEnd(f))
          .map((f, i) => ({ f, i })).sort((a, b) => rank(a.f) - rank(b.f) || a.i - b.i).map((x) => x.f)
        const parts = objectEntries(defs, tipSpec).filter((e) => !e.key.startsWith('_'))
        // (aria.ts ariaDescription: with a tooltip field's test, each field is prefixed by its separator and shown where its test holds,
        // and the first separator is cut)
        const sig = parts.some((e) => e.test !== undefined)
          ? `slice(${parts.map((e) => { const seg = `${e.of('; ', ': ')} + (${e.value.replaceAll('\\n', ' ')})`; return e.test !== undefined ? `((${e.test}) ? ${seg} : "")` : seg }).join(' + ')}, 2)`
          : parts.map((e, i) => `${e.of(i > 0 ? '; ' : '', ': ')} + (${e.value.replaceAll('\\n', ' ')})`).join(' + ')
        if (sig) update.description = { signal: sig }
      }
    }
  }
}

/** The type the spec gives a field: the channel's, or that of the condition the field comes from. */
function givenType(d: FieldDef): unknown {
  if (!d.fromCondition) return (d.raw as { type?: unknown } | undefined)?.type
  const conds = ([] as unknown[]).concat(d.raw.condition ?? []) as Record<string, unknown>[]
  return conds.find((c) => c.field !== undefined || c.aggregate === 'count')?.type
}

/** The main channel of each secondary one. */
const SECONDARY_MAIN: Record<string, string> = { x2: 'x', y2: 'y', theta2: 'theta', radius2: 'radius', longitude2: 'longitude', latitude2: 'latitude' }

/** vega-lite `UNIT_CHANNELS`: the order `initEncoding` normalizes the channels in (and so the order their fields are listed). */
const UNIT_CHANNEL_ORDER = [
  'x', 'y', 'x2', 'y2', 'theta', 'theta2', 'radius', 'radius2', 'longitude', 'longitude2', 'latitude', 'latitude2', 'xOffset', 'yOffset',
  'color', 'fill', 'stroke', 'time', 'opacity', 'fillOpacity', 'strokeOpacity', 'strokeWidth', 'strokeDash', 'size', 'angle', 'shape',
  'order', 'text', 'detail', 'key', 'tooltip', 'href', 'url', 'description',
]

const NON_POSITION_CHANNELS = new Set(['color', 'fill', 'stroke', 'opacity', 'fillOpacity', 'strokeOpacity', 'strokeWidth', 'strokeDash', 'size', 'angle', 'shape', 'text', 'tooltip', 'href', 'description', 'url'])

/** vega-lite defaultFilled: every mark but point, line and rule is filled unless configured. */
function markIsFilled(spec: VLSpec, mark: string): boolean {
  const md = markDefOf(spec)
  // vega-lite defaultFilled: a unit drawing a graticule is unfilled unless its mark def says otherwise
  if ((GRATICULE_UNITS.has(spec) || isGraticuleData(spec.data)) && typeof md?.filled !== 'boolean') return false
  const v = md?.filled ?? markConfigProp(spec, mark, 'filled')
  return typeof v === 'boolean' ? v : mark !== 'point' && mark !== 'line' && mark !== 'rule'
}

/** The Vega encode property a non-position channel writes on a mark. Throws where that mapping is not implemented. */
function vgPropFor(channel: string, mark: string, filled: boolean, orient: string | undefined): string {
  switch (channel) {
    case 'color': return filled ? 'fill' : 'stroke'
    case 'size':
      if (mark === 'point' || mark === 'circle' || mark === 'square' || mark === 'trail') return 'size'
      if (mark === 'text') return 'fontSize'
      if (mark === 'line' || mark === 'rule') return 'strokeWidth'
      // (position-rect.ts positionAndSize, tick.ts: the size of a bar or a tick is its extent along the axis it stands on)
      if (mark === 'bar') return orient === 'horizontal' ? 'height' : 'width'
      if (mark === 'tick') return orient === 'horizontal' ? 'width' : 'height'
      throw new VLCompileError(`encoding.size is not supported on the "${mark}" mark`)
    default: return channel
  }
}

/** The channels that write their field as text rather than through a scale. */
const TEXTUAL_CHANNELS: ReadonlySet<string> = new Set(['text', 'tooltip', 'href', 'description', 'url'])

/** The test of one condition: its predicate, or its parameter's. */
function conditionTest(spec: VLSpec, c: Record<string, unknown>): string {
  return c.param !== undefined ? predicateWithParams(ctxOf(spec), { param: c.param as string, ...(c.empty !== undefined ? { empty: c.empty as boolean } : {}) }) : predicateWithParams(ctxOf(spec), c.test)
}

/** The `{test, ...}` entries of a channel's conditions, in order (vega-lite wrapCondition). */
function conditionEntries(spec: VLSpec, fields: FieldDef[], channel: string, def: Record<string, unknown>): Record<string, unknown>[] {
  if (def.condition === undefined) return []
  return ((Array.isArray(def.condition) ? def.condition : [def.condition]) as Record<string, unknown>[]).map((c) => {
    const entry: Record<string, unknown> = { test: conditionTest(spec, c) }
    if (c.value !== undefined) entry.value = c.value
    else if (c.field !== undefined || c.aggregate === 'count') {
      const target = notDatumOn(fields, channel)
      if (!target) throw new VLCompileError(`encoding.${channel}.condition: the conditional field has no scale`)
      const cf = c.field === undefined ? '__count' : flatField(String(c.field)).key
      if (cf !== target.field && !target.fromCondition) {
        throw new VLCompileError(`encoding.${channel}.condition.field: a conditional field must be the channel's own field or its only conditional field`)
      }
      // (a channel without a scale shows the field as text: text.ts textRef, tooltip.ts, the url and the aria ones)
      if (TEXTUAL_CHANNELS.has(channel)) entry.signal = fieldTextExpr(target, { lineBreaks: channel === 'tooltip', spec })
      else {
        if (!target.noScale) entry.scale = target.channel
        entry.field = aggFieldName(target)
      }
    } else if (c.datum !== undefined && DATUM_CONDITION_CHANNELS.has(channel)) {
      const target = fields.find((f) => f.datumOnly && f.channel === channel)
      if (!target) throw new VLCompileError(`encoding.${channel}.condition: the conditional datum has no scale`)
      entry.scale = channel
      entry.value = c.datum
    } else throw new VLCompileError(`encoding.${channel}.condition: datum conditions are not supported`)
    return entry
  })
}

/** A test-bearing entry must use the array form or Vega never runs the test; a lone reference is itself. */
function withConditions(entries: Record<string, unknown>[], main: Record<string, unknown> | Record<string, unknown>[] | undefined): Record<string, unknown> | Record<string, unknown>[] | undefined {
  const parts = main === undefined ? entries : [...entries, ...(Array.isArray(main) ? main : [main])]
  if (parts.length === 0) return undefined
  return parts.length === 1 && entries.length === 0 ? parts[0] : parts
}

function applyNonPositionConstants(update: Record<string, unknown>, spec: VLSpec, fields: FieldDef[], mark: string): void {
  const enc = specEncodingOf(spec)
  const filled = markIsFilled(spec, mark)
  for (const [channel, def] of Object.entries(enc)) {
    // (the paint channels are the mark's paint: markPaint)
    if (!isObject(def) || !NON_POSITION_CHANNELS.has(channel) || isPaintChannel(channel)) continue
    if (def.condition === undefined && def.value === undefined) continue
    const prop = vgPropFor(channel, mark, filled, markOrient(spec, mark, spec.mark, fields))
    // (conditional.ts wrapCondition: a condition-only channel falls back to the mark's default for that property)
    const main = def.value !== undefined ? { value: def.value } : (update[prop] as Record<string, unknown> | undefined)
    const ref = withConditions(conditionEntries(spec, fields, channel, def), main)
    if (ref !== undefined) update[prop] = ref
  }
}

// --- paint ---------------------------------------------------------------------
//
// What a mark is painted with. `color` paints the property the mark uses (fill when it is filled, stroke when it is not); `fill`
// and `stroke` paint their own, after it. Without a channel, a property has the mark definition's paint, else the config's
// (a named style, the mark type's block, then config.mark, over vega-lite's defaults: a #4c78a8 mark colour, black rules and
// text). The marks that read as shapes keep a transparent fill when they have no other, so that they can be hovered. A legend
// paints its symbols from the same, then takes out what the legend itself encodes.

/** The channels that paint a mark. */
const PAINT_CHANNELS = ['color', 'fill', 'stroke'] as const
type PaintChannel = typeof PAINT_CHANNELS[number]
const isPaintChannel = (ch: string): ch is PaintChannel => ch === 'color' || ch === 'fill' || ch === 'stroke'

/** The marks whose fill is transparent rather than absent when nothing paints it. */
const TRANSPARENT_FILL_MARKS: ReadonlySet<string> = new Set(['bar', 'point', 'circle', 'square', 'geoshape'])

type PaintRef = Record<string, unknown> | Record<string, unknown>[]
interface Paint { fill?: PaintRef; stroke?: PaintRef }

/** A mark-def or config value as a Vega reference: an expression or a signal is a signal, anything else the value itself. */
function constRef(v: unknown): Record<string, unknown> {
  if (isObject(v) && typeof v.expr === 'string') return { signal: v.expr }
  if (isObject(v) && typeof v.signal === 'string') return { signal: v.signal }
  return { value: v }
}

/**
 * Where a mark property comes from when no channel sets it: `markProp` is the mark definition's (`fill` read where the definition
 * has it, before its `color`), `configProp` the config's. `vg` is the Vega property, `prop` the Vega-Lite one it stands for
 * (`color` for the property the colour paints; none for the other).
 */
function paintSource(spec: VLSpec, mark: string): (prop: string | undefined, vg: 'fill' | 'stroke', ownOnly: boolean) => unknown {
  const md = specMarkOf(spec)
  const cfg = specConfigOf(spec)
  const ofType = isObject(cfg[mark]) ? (cfg[mark] as Record<string, unknown>) : {}
  const ofMark = isObject(cfg.mark) ? (cfg.mark as Record<string, unknown>) : {}
  // (vega-lite's default config: config.mark.color, and a black colour on rules and text that config.mark.color does not reach)
  const typeValue = (p: string): unknown => (p === 'color' && ofType.color === undefined && (mark === 'rule' || mark === 'text') ? 'black' : ofType[p])
  const firstDefined = (...vs: unknown[]): unknown => vs.find((v) => v !== undefined)
  return (prop, vg, ownOnly) => {
    if (Object.prototype.hasOwnProperty.call(md, vg)) return md[vg]
    if (prop !== undefined && md[prop] !== undefined) return md[prop]
    if (ownOnly && prop === vg) return undefined
    const styled = prop === undefined ? undefined : styleConfigProp(spec, mark, prop)
    // (config.mark's own `color` is not read here: the mark-type block's colour, black on rules and text, comes first)
    return firstDefined(styled, ofType[vg], prop === undefined ? undefined : typeValue(prop), ofMark[vg])
  }
}

/** config.mark.color, vega-lite's default (#4c78a8) unless the config gives another. */
function configMarkColor(spec: VLSpec): unknown {
  const cfg = specConfigOf(spec)
  const ofMark = isObject(cfg.mark) ? (cfg.mark as Record<string, unknown>) : {}
  return ofMark.color === undefined ? C.blue : ofMark.color
}

/**
 * The reference a paint channel gives the property it paints: its conditions, then its field (through its scale, or as it is with
 * `scale: null`), its datum (through its scale), its value, or else `fallback`.
 */
function paintChannelRef(spec: VLSpec, fields: FieldDef[], channel: PaintChannel, def: unknown, fallback: Record<string, unknown> | undefined): PaintRef | undefined {
  if (!isObject(def)) return fallback
  const own = fields.find((f) => f.channel === channel && !f.fromCondition)
  const main = own === undefined || !own.field
    ? (def.value !== undefined ? constRef(def.value) : fallback)
    : own.datumOnly ? { scale: channel, ...datumValueRef(own.datum) }
      : own.noScale ? { field: aggFieldName(own) } : fieldRef(channel, own)
  return withConditions(conditionEntries(spec, fields, channel, def), main)
}

/** The fill and stroke a unit's mark is painted with, the mark filled or not as `filled` says. */
function markPaint(spec: VLSpec, mark: string, fields: FieldDef[], filled: boolean): Paint {
  const enc = specEncodingOf(spec)
  const source = paintSource(spec, mark)
  const defaultFill = source(filled ? 'color' : undefined, 'fill', false) ?? (filled ? configMarkColor(spec) : undefined) ?? (TRANSPARENT_FILL_MARKS.has(mark) ? 'transparent' : undefined)
  const defaultStroke = source(filled ? undefined : 'color', 'stroke', false) ?? (filled ? undefined : configMarkColor(spec))
  const out: Record<string, PaintRef> = {}
  // (a falsy paint - none, or an empty one - is left to the channels)
  if (defaultFill) out.fill = constRef(defaultFill)
  if (defaultStroke) out.stroke = constRef(defaultStroke)
  const paint = (channel: PaintChannel, vg: 'fill' | 'stroke', given: unknown): void => {
    const def = enc[channel]
    // (a channel with conditions falls back on the config too; otherwise the mark definition's paint is all it falls back on)
    const fallback = given ?? source(channel, vg, !(isObject(def) && def.condition !== undefined))
    const ref = paintChannelRef(spec, fields, channel, def, fallback === undefined ? undefined : constRef(fallback))
    if (ref !== undefined) out[vg] = ref
  }
  paint('color', filled ? 'fill' : 'stroke', filled ? defaultFill : defaultStroke)
  paint('fill', 'fill', enc.fill !== undefined ? defaultFill : undefined)
  paint('stroke', 'stroke', enc.stroke !== undefined ? defaultStroke : undefined)
  return out
}

/**
 * vega-lite initEncoding: the channels the mark does not draw are dropped (a size on an area, an x on a geoshape, a url on anything
 * but an image), and a `color` channel gives way to the `fill` (filled mark) or `stroke` (unfilled mark) the encoding has. The
 * encoding of the unit is what is left: nothing after this reads a dropped channel.
 */
/**
 * A mark-def property outside the pinned schema's MarkDef that the validator accepts, so the generated table cannot hold it: vega-lite
 * reads no `gradient` of a mark def (a gradient is a colour value; corpus area-gradient pins it).
 */
const MARK_KEYS_OUTSIDE_SCHEMA_IGNORED: Readonly<Record<string, string>> = {
  gradient: 'vega-lite reads no mark-def gradient; a gradient is a colour value (area-gradient)',
}

/**
 * base.ts markDefProperties: the properties `props` of the mark def, as they are (`{value}`, an expression as a signal), on the encode
 * entry `update` where nothing has encoded them yet.
 */
function forwardMarkDefProps(update: Record<string, unknown>, markDef: Record<string, unknown>, props: readonly string[]): void {
  for (const p of props) {
    if (update[p] !== undefined || !Object.hasOwn(markDef, p)) continue
    const v = markDef[p]
    if (v !== undefined) update[p] = isObject(v) && typeof v.expr === 'string' ? { signal: v.expr } : isObject(v) && typeof v.signal === 'string' ? { signal: v.signal } : { value: v }
  }
}

/** Consume, as no-ops, the properties of a unit's mark def that vega-lite ignores on its mark type (ignored-table.ts). */
function ignoreMarkPropsVegaLiteIgnores(markDef: Record<string, unknown>, mark: string): void {
  const ignored = ignoredMarkProps(mark)
  for (const k of Object.keys(markDef)) {
    if (ignored.has(k)) ignore(markDef, k, 'vega-lite ignores it on this mark type (ignored-table.ts)')
    else if (Object.hasOwn(MARK_KEYS_OUTSIDE_SCHEMA_IGNORED, k)) ignore(markDef, k, MARK_KEYS_OUTSIDE_SCHEMA_IGNORED[k]!)
  }
}

/**
 * What vega-lite does not read of a longitude / latitude (README "Maps"): a constant places nothing (position-point.ts reads a geographic
 * position from a projected field or datum only), and a field is projected raw whatever its scale, axis, legend, stack, impute, band,
 * condition, band position, sort (other than an array) or pre-binned bin say.
 */
const GEO_DEF_KEYS_IGNORED = ['scale', 'axis', 'legend', 'stack', 'impute', 'band', 'condition', 'bandPosition'] as const
function ignoreUnreadGeoParts(enc: Record<string, unknown>): void {
  for (const ch of GEO_POSITION_CHANNELS) {
    const def = peekKey(enc, ch)
    if (!isObject(def)) continue
    const placed = peek(() => def.field !== undefined || def.datum !== undefined || def.aggregate === 'count')
    if (!placed) {
      ignore(enc, ch, 'vega-lite reads no geographic position from a constant')
      continue
    }
    for (const k of GEO_DEF_KEYS_IGNORED) ignore(def, k, 'a longitude / latitude is projected raw')
    // (a sort array makes the field ordinal, read as on any channel; any other sort orders nothing that is projected)
    if (!Array.isArray(peekKey(def, 'sort'))) ignore(def, 'sort', 'a longitude / latitude is projected raw')
    const bin = peekKey(def, 'bin')
    if (bin === 'binned' || (isObject(bin) && peekKey(bin, 'binned') === true)) ignore(def, 'bin', 'pre-binned data changes nothing on a longitude / latitude')
  }
}

/**
 * What vega-lite does not read of the other channels: a position takes no condition (its schema has none; a definition that places the
 * mark by a field, a datum or a value is read as that, and a condition beside it does nothing), and `key` is a field (a value or a
 * condition on it keys nothing).
 */
const PLACING_CHANNELS = ['x', 'y', 'x2', 'y2', 'xOffset', 'yOffset', 'theta', 'theta2', 'radius', 'radius2'] as const
/**
 * `header` is a facet channel's: on these channels vega-lite's output does not depend on it (conformance vl-ignored-properties.test.ts
 * pins that against vega-lite 6.4.3). On the other channels (a colour, a size, a shape ...) it changes vega-lite's output, and is held
 * to the consumption check.
 */
export const HEADER_IGNORED_ON: ReadonlySet<string> = new Set([
  'x', 'y', 'x2', 'y2', 'xOffset', 'yOffset', 'xError', 'xError2', 'yError', 'yError2', 'theta', 'theta2', 'radius', 'radius2',
  'longitude', 'latitude', 'longitude2', 'latitude2', 'text', 'tooltip', 'href', 'url', 'description', 'detail', 'key', 'order', 'angle',
  'fillOpacity', 'strokeOpacity', 'time',
])
function ignoreUnreadChannelParts(enc: Record<string, unknown>): void {
  for (const ch of Object.keys(enc)) {
    if (!HEADER_IGNORED_ON.has(ch)) continue
    const def = peekKey(enc, ch)
    for (const d of Array.isArray(def) ? def : [def]) if (isObject(d)) ignore(d, 'header', 'a header belongs to a facet channel')
  }
  for (const ch of PLACING_CHANNELS) {
    const def = peekKey(enc, ch)
    if (!isObject(def)) continue
    const placed = peek(() => def.field !== undefined || def.datum !== undefined || def.value !== undefined || def.aggregate === 'count')
    if (placed) ignore(def, 'condition', 'a position takes no condition')
  }
  const key = peekKey(enc, 'key')
  if (isObject(key)) for (const k of ['value', 'condition']) ignore(key, k, 'a key is a field')
  // (mark.ts getSort: an order is a field, a list of fields, or a null / false value; a condition orders nothing)
  const order = peekKey(enc, 'order')
  if (isObject(order)) ignore(order, 'condition', 'an order takes no condition')
}

function initUnitEncoding(spec: VLSpec, mark: string): void {
  // (an image is compiled as a rect that knows it is one: imageAsRect)
  if (isObject(spec.mark)) {
    const md = spec.mark
    ignoreMarkPropsVegaLiteIgnores(md, peek(() => (md.$image === true ? 'image' : md.$line === true ? 'line' : mark)))
  }
  const enc = isObject(spec.encoding) ? (spec.encoding as Record<string, unknown>) : undefined
  if (!enc) return
  ignoreUnreadGeoParts(enc)
  ignoreUnreadChannelParts(enc)
  const image = isObject(spec.mark) && spec.mark.$image === true
  const shadowed = 'color' in enc && (markIsFilled(spec, mark) ? 'fill' : 'stroke') in enc
  const kept = Object.entries(enc).filter(([ch, def]) => {
    // (vega-lite 6.4.3 reads an `order` that is a list as no order at all: the schema allows one, and it orders nothing, in a stack or in a mark)
    if (ch === 'order' && Array.isArray(def)) {
      consumeAll(def)
      return false
    }
    if (markChannelCompatible(enc, ch, mark, image) && !(ch === 'color' && shadowed)) return true
    // (encoding.ts: vega-lite drops a channel the mark does not draw, and the colour a fill or a stroke shadows)
    consumeAll(def)
    return false
  })
  // detail, and an order that is not a value (nor a sort alone), are lists of field definitions: anything else in them (a datum, a
  // condition with no value) is dropped, so an order of nothing but that is an empty list
  const fieldDefs = (def: unknown): unknown[] => ([] as unknown[]).concat(def).filter((d) => {
    if (isObject(d) && ('field' in d || d.aggregate === 'count')) return true
    consumeAll(d)
    return false
  })
  const listed = kept.map(([ch, def]): [string, unknown] => {
    if (ch === 'detail' && def != null) return [ch, fieldDefs(def)]
    if (ch === 'order' && isObject(def) && !('value' in def) && !('field' in def) && !(def.sort !== undefined && def.aggregate === undefined && def.condition === undefined && def.datum === undefined)) return [ch, fieldDefs(def)]
    return [ch, def]
  })
  if (listed.some(([ch, def], i) => def !== enc[ch] || kept[i]![1] !== def) || kept.length !== Object.keys(enc).length) spec.encoding = Object.fromEntries(listed)
}

// --- invalid values (vega-lite compile/invalid/*, data/filterinvalid.ts, mark/encode/defined.ts) -----------

type InvalidMode = 'filter' | 'show' | 'break-paths-filter-domains' | 'break-paths-show-domains'
const isPathMark = (mark: string): boolean => mark === 'line' || mark === 'area' || mark === 'trail'

/** The mark's `invalid` mode (markDef, then config[mark], then config.mark), normalized. */
function invalidModeOf(spec: VLSpec, mark: string): InvalidMode {
  const cfg = specConfigOf(spec)
  const blocks = [isObject(spec.mark) ? spec.mark : {}, isObject(cfg[mark]) ? cfg[mark] : {}, isObject(cfg.mark) ? cfg.mark : {}] as Record<string, unknown>[]
  const raw = blocks.find((blk) => blk.invalid !== undefined)?.invalid
  if (raw === undefined || raw === 'break-paths-show-path-domains') return isPathMark(mark) ? 'break-paths-show-domains' : 'filter'
  return raw === null ? 'show' : (raw as InvalidMode)
}

/** A channel with a `config.scale.invalid` value shows invalid data whatever the mark's mode. */
function channelInvalidMode(spec: VLSpec, mark: string, channel: string): InvalidMode {
  const inv = (scaleConfigOf(spec) as { invalid?: Record<string, unknown> }).invalid
  return isObject(inv) && inv[channel] !== undefined ? 'show' : invalidModeOf(spec, mark)
}

const COUNTING_AGGREGATES = new Set(['count', 'valid', 'missing', 'distinct'])
const INVALID_CHANNELS = ['x', 'y', 'theta', 'radius', 'color', 'fill', 'stroke', 'size', 'opacity', 'fillOpacity', 'strokeOpacity', 'strokeWidth', 'angle', 'xOffset', 'yOffset']

/**
 * The channels whose continuous scale can meet an invalid value, each with its own mode - one entry per channel, so a field on two
 * channels is tested for both (the data it filters is the field's, and deduplicated where the filter is made: invalidFilterExpr).
 */
function invalidCandidates(spec: VLSpec, fields: FieldDef[], mark: string): Array<{ def: FieldDef; mode: InvalidMode }> {
  const out: Array<{ def: FieldDef; mode: InvalidMode }> = []
  // (model.reduceFieldDef walks the unit's encoding, which initEncoding rebuilds in the order of channel.ts UNIT_CHANNELS, not the user's)
  const unitOrder = (f: FieldDef): number => UNIT_CHANNEL_ORDER.indexOf(f.channel)
  for (const f of [...fields].sort((a, b) => unitOrder(a) - unitOrder(b))) {
    // (a counting aggregate never outputs an invalid value (isCountingAggregateOp: count, valid, missing, distinct); `scale: null` has no scale)
    if (f.datumOnly || f.noScale || !f.field || !INVALID_CHANNELS.includes(f.channel) || COUNTING_AGGREGATES.has(String(f.aggregate))) continue
    const type = ((f.raw as Record<string, unknown> | undefined)?.type ?? f.type) as string
    if (type !== 'quantitative' && type !== 'temporal') continue
    if (f.channel === 'x' || f.channel === 'y' ? ['band', 'point', 'ordinal'].includes(positionalScaleType(mark, f)) : ['ordinal', 'point'].includes(String(f.scale?.type))) continue
    // scale/type.ts defaultType: a binned quantitative colour is a bin-ordinal scale, a discrete one that takes any value (getScaleInvalidDataMode)
    if (isPaintChannel(f.channel) && f.bin && type === 'quantitative' && (f.scale?.type === undefined || f.scale.type === 'bin-ordinal')) continue
    out.push({ def: f, mode: channelInvalidMode(spec, mark, f.channel) })
  }
  return out
}

const invalidFieldName = (f: FieldDef, mid = false): string => (f.bin ? (mid ? binMidName(f) : binNames(f.binParams!, f.field).start) : aggFieldName(f))
const validExprOf = (ref: string): string => `isValid(${ref}) && isFinite(+${ref})`

/**
 * compile/invalid/datasources.ts getDataSourcesForHandlingInvalidValues: whether the marks / the scale domains read the data with the
 * invalid values filtered out.
 */
function invalidDataSources(spec: VLSpec, mark: string): { marks: 'exclude' | 'include'; scales: 'exclude' | 'include' } {
  return dataSourcesOfMode(invalidModeOf(spec, mark), isPathMark(mark))
}

function dataSourcesOfMode(mode: InvalidMode, path: boolean): { marks: 'exclude' | 'include'; scales: 'exclude' | 'include' } {
  if (mode === 'filter') return { marks: 'exclude', scales: 'exclude' }
  if (mode === 'show') return { marks: 'include', scales: 'include' }
  if (mode === 'break-paths-show-domains') return { marks: path ? 'include' : 'exclude', scales: 'include' }
  return { marks: path ? 'include' : 'exclude', scales: 'exclude' }
}

/**
 * scale/domain.ts parseSingleChannelDomain: the data the scale domains ask for, from `getMarkConfig('invalid')` - the config alone, not
 * the mark definition the datasets themselves were made from (so a mark's own `invalid` never changes where its scales read).
 */
function scaleDomainSource(spec: VLSpec, mark: string): 'main' | 'pre' | 'post' {
  const raw = markConfigProp(spec, mark, 'invalid')
  const mode: InvalidMode = raw === undefined || raw === 'break-paths-show-path-domains' ? (isPathMark(mark) ? 'break-paths-show-domains' : 'filter') : raw === null ? 'show' : (raw as InvalidMode)
  const { marks, scales } = dataSourcesOfMode(mode, isPathMark(mark))
  return marks === scales ? 'main' : scales === 'include' ? 'pre' : 'post'
}

/** data/filterinvalid.ts FilterInvalidNode.assemble: the filter on the fields whose scale cannot take an invalid value. */
function invalidFilterExpr(spec: VLSpec, fields: FieldDef[], mark: string): Record<string, unknown> | undefined {
  const { marks, scales } = invalidDataSources(spec, mark)
  if (marks === 'include' && scales === 'include') return undefined
  // (FilterInvalidNode.make: one test per raw field - the last channel that reads it giving the field's definition - for every field that
  // some channel cannot show invalid)
  const byField = new Map<string, FieldDef>()
  for (const c of invalidCandidates(spec, fields, mark)) if (c.mode !== 'show') byField.set(c.def.field, c.def)
  const checks = [...byField.values()]
    .map((def) => {
      const ref = `datum[${JSON.stringify(invalidFieldName(def))}]`
      return ((def.raw as Record<string, unknown> | undefined)?.type ?? def.type) === 'temporal' ? `(isDate(${ref}) || (${validExprOf(ref)}))` : validExprOf(ref)
    })
  return checks.length ? { type: 'filter', expr: checks.join(' && ') } : undefined
}

/** The filter that keeps invalid values out of the data (FilterInvalidNode), where the marks must not see them. */
function invalidFilter(spec: VLSpec, fields: FieldDef[], mark: string): Record<string, unknown> | undefined {
  return invalidDataSources(spec, mark).marks === 'exclude' ? invalidFilterExpr(spec, fields, mark) : undefined
}

/**
 * data/parse.ts: when the marks and the scale domains read different data, the scales get a dataset of their own - the rows before the
 * filter (PreFilterInvalid, marks filtered and scales not) or after it (PostFilterInvalid, scales filtered and marks not).
 */
function invalidScaleSplit(spec: VLSpec, fields: FieldDef[], mark: string, mainFilter: Record<string, unknown> | undefined): InvalidScaleSplit | undefined {
  const { marks, scales } = invalidDataSources(spec, mark)
  if (marks === scales) return undefined
  // (the dataset exists only when a scale asks for it: vega-lite drops an output node nothing reads)
  const asked = scaleDomainSource(spec, mark)
  if (marks === 'exclude') return mainFilter && asked === 'pre' ? { kind: 'pre', filter: mainFilter } : undefined
  const filter = invalidFilterExpr(spec, fields, mark)
  return filter && asked === 'post' ? { kind: 'post', filter } : undefined
}

/**
 * Give the scales their own dataset of the rows before / after the invalid filter. `data` holds the datasets of the view (the last
 * one named `mainName` is the marks' one, and for a PreFilterInvalid split ends in the filter); `source` is what that dataset
 * derives from when it holds nothing else.
 */
function splitInvalidData(data: Record<string, unknown>[], split: InvalidScaleSplit, mainName: string, source: string, newName: () => string): { dataName: string; scaleName: string } {
  const at = data.findIndex((d) => d.name === mainName)
  if (split.kind === 'post') {
    const name = newName()
    data.push({ name, source: mainName, transform: [split.filter] })
    return { dataName: mainName, scaleName: name }
  }
  const main = data[at]
  const rest = main ? ((main.transform as Record<string, unknown>[]).filter((t) => t !== split.filter)) : []
  if (!main || rest.length === (main.transform as unknown[]).length) return { dataName: mainName, scaleName: mainName }
  if (rest.length === 0) {
    // nothing but the filter was in it: the scales read what it read
    main.transform = [split.filter]
    return { dataName: mainName, scaleName: (main.source as string | undefined) ?? source }
  }
  main.transform = rest
  const name = newName()
  data.splice(at + 1, 0, { name, source: mainName, transform: [split.filter] })
  return { dataName: name, scaleName: mainName }
}

/** The `defined` signal of a path mark: the fields whose invalid values break the path. */
function definedSignal(spec: VLSpec, fields: FieldDef[], mark: string): unknown {
  const refs = new Set(
    invalidCandidates(spec, fields, mark)
      .filter((c) => c.mode.startsWith('break-paths'))
      .map(({ def }) => `datum[${JSON.stringify(invalidFieldName(def, usesBinMid(spec, def, mark, fields) || offsetUsesBinMid(spec, def, mark, fields)))}]`),
  )
  return refs.size ? { signal: [...refs].map(validExprOf).join(' && ') } : undefined
}

/** scale/component.ts `domainHasZero`, from the scale this compiler emitted. */
function domainHasZero(sc: ScaleSpec): 'definitely' | 'definitely-not' | 'maybe' {
  if (['log', 'time', 'utc'].includes(sc.type)) return 'definitely-not'
  // (a linear, sqrt or pow scale holds zero unless it says it does not)
  if (sc.zero === true || (sc.zero === undefined && ['linear', 'sqrt', 'pow'].includes(sc.type))) return 'definitely'
  const doms = Array.isArray(sc.domain) ? [sc.domain] : []
  let withZero = false, without = false
  for (const d of doms) { if (typeof d[0] === 'number' && typeof d[d.length - 1] === 'number') { if (d[0] <= 0 && d[d.length - 1] >= 0) withZero = true; else without = true } }
  return withZero ? 'definitely' : without ? 'definitely-not' : 'maybe'
}

/**
 * invalid: "show": a channel whose value is invalid takes the scale's zero-or-min (or the
 * config.scale.invalid value) instead of dropping the datum (mark/encode/invalid.ts).
 */
function showInvalidValues(spec: VLSpec, fields: FieldDef[], mark: string, scales: ScaleSpec[], markSpecs: Record<string, unknown>[], channelFilter: (channel: string) => boolean = () => true): void {
  // (position2Ref / midPointRefWithPositionInvalidTest: a secondary position tests its own field against the main channel's scale)
  const secondary = fields.filter((f) => (f.channel === 'x2' || f.channel === 'y2') && f.field && !f.datumOnly && !f.noScale && !COUNTING_AGGREGATES.has(String(f.aggregate)))
  const cands = [
    ...invalidCandidates(spec, fields, mark).filter((c) => c.mode === 'show' && channelFilter(c.def.channel)),
    ...secondary.filter((f) => channelFilter(f.channel[0]!) && channelInvalidMode(spec, mark, f.channel[0]!) === 'show').map((def) => ({ def, mode: 'show' as InvalidMode })),
  ]
  if (!cands.length) return
  const cfgInvalid = (scaleConfigOf(spec) as { invalid?: Record<string, unknown> }).invalid
  const positional = mark !== 'arc'
  const filled = markIsFilled(spec, mark)
  const visit = (m: Record<string, unknown>): void => {
    if (m.type === 'group') { for (const c of (m.marks as Record<string, unknown>[] | undefined) ?? []) visit(c); return }
    const update = (m.encode as { update?: Record<string, unknown> } | undefined)?.update
    if (!update) return
    for (const { def } of cands) {
      const ch = def.channel
      const scaleCh = ch === 'x2' || ch === 'y2' ? ch[0]! : ch
      if ((scaleCh === 'x' || scaleCh === 'y') ? !positional : !['color', 'fill', 'stroke', 'size', 'opacity', 'fillOpacity', 'strokeOpacity', 'strokeWidth', 'angle'].includes(ch)) continue
      // (a centred bar position is `xc` / `yc`)
      const prop = ch === 'color' || ch === 'size' ? vgPropFor(ch, mark, filled, markOrient(spec, mark, spec.mark, fields)) : (ch === 'x' || ch === 'y') && update[ch] === undefined && update[`${ch}c`] !== undefined ? `${ch}c` : ch
      const cur = update[prop]
      const main = (Array.isArray(cur) ? cur[cur.length - 1] : cur) as Record<string, unknown> | undefined
      const sc = scales.find((x) => x.name === scaleCh)
      // (the reference of this channel: its field through its scale - or, for a binned or time-unit field read at a point of its band, the
      // scale applied to that point of the field's start and end: valueref.ts midPoint)
      const name = aggFieldName(def)
      // (a stacked binned dimension is read from the middle of its bin, a `<bin>_mid` field imputed ahead of the stack)
      const ofChannel = main !== undefined && ((main.scale === scaleCh && (main.field === name || (def.bin && main.field === binMidName(def))))
        || (typeof main.signal === 'string' && main.signal.startsWith(`scale(${JSON.stringify(scaleCh)}`) && main.signal.includes(`datum[${JSON.stringify(name)}]`)))
      if (!main || !sc || !ofChannel) continue
      const d = `datum[${JSON.stringify(aggFieldName(def))}]`
      const given = cfgInvalid?.[scaleCh]
      const ref = isObject(given) && 'value' in given ? { value: given.value } : zeroOrMinOf(scaleCh, sc)
      const invalid = { test: `!isValid(${d}) || !isFinite(+${d})`, ...ref }
      update[prop] = Array.isArray(cur) ? [...cur.slice(0, -1), invalid, main] : [invalid, main]
    }
  }
  markSpecs.forEach(visit)
}

// --- assembly ----------------------------------------------------------------

// --- maps --------------------------------------------------------------------

/** The geo facts of each unit (or layer leaf) that has a projection, read by buildData and buildMarks. */
const GEO_UNITS = new WeakMap<object, UnitGeo>()
/**
 * The size signals a unit's group declares for its axes. A grid is drawn across the view with the group's own `width` / `height`, unless
 * the view has a scale on the other channel to draw it along: an axis over a view with no scale on the other channel needs that size
 * signal, and a size the group takes from its composition (`childWidth`, a per-cell `concat_0_width`) is what it is set to.
 */
function axisSizeSignals(axes: ReadonlyArray<Record<string, unknown>> | undefined, positionChannels: ReadonlySet<string | undefined>, widthRef: string, heightRef: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  for (const orientation of ['horizontal', 'vertical'] as const) {
    const horizontal = orientation === 'horizontal'
    if (positionChannels.has(horizontal ? 'y' : 'x')) continue
    if (!(axes ?? []).some((a) => (a.orient === 'bottom' || a.orient === 'top') === horizontal)) continue
    const [name, update] = horizontal ? ['height', heightRef] : ['width', widthRef]
    // (a view whose size is its composition's own `height` reads it as it is - unless a composition around that one renames it, as
    // vega-lite's `concat_0_height`: the signal stands until the root, which drops it if it still reads itself)
    out.push({ name, update })
  }
  return out
}

/**
 * compile.ts getTopLevelProperties: a view sized by steps along a dimension cannot be fitted along it. `autosize: "fit"` (or fit-x /
 * fit-y) of a view whose width is a step size fits its height only (`fit-y`), and the reverse; sized by steps both ways, it pads (unless
 * the fit is the config's: see below).
 */
function narrowFitToSteps(out: Record<string, unknown>, fromConfig: boolean): void {
  const a = out.autosize
  const type = typeof a === 'string' ? a : isObject(a) ? a.type : undefined
  if (type !== 'fit' && type !== 'fit-x' && type !== 'fit-y') return
  const stepped = (name: 'width' | 'height'): boolean => ((out.signals as Record<string, unknown>[] | undefined) ?? []).some((sg) => sg.name === name && typeof sg.update === 'string' && /\b\w*_step\b/.test(sg.update))
  const w = stepped('width')
  const h = stepped('height')
  if (!w && !h) return
  const narrowed = w && h ? 'pad' : w ? 'fit-y' : 'fit-x'
  // (vega-lite writes no autosize for a bare `pad`, so a config.autosize, which its output keeps in the Vega config, still fits the view)
  if (narrowed === 'pad' && fromConfig && (!isObject(a) || Object.keys(a).length === 1)) return
  // (written out, `pad` too: a config.autosize the Vega config still carries does not fit it again)
  if (isObject(a)) {
    const { type: _type, ...rest } = a
    out.autosize = Object.keys(rest).length === 0 ? narrowed : { type: narrowed, ...rest }
  } else out.autosize = narrowed
}

/** The size signals of axisSizeSignals that still read themselves at the root: the view reads its composition's size as it is. */
function dropSelfSizeSignals(node: Record<string, unknown>): void {
  for (const m of (node.marks as unknown[] | undefined) ?? []) {
    if (!isObject(m)) continue
    if (Array.isArray(m.signals)) {
      const kept = (m.signals as Record<string, unknown>[]).filter((sg) => !((sg.name === 'width' || sg.name === 'height') && sg.update === sg.name))
      if (kept.length) m.signals = kept
      else delete m.signals
    }
    dropSelfSizeSignals(m)
  }
}

/** The projection component a compiled view fragment owns at its root (a composite may merge it with its siblings'). */
const FRAG_PROJECTION = new WeakMap<object, ProjectionComponent>()
/** The main dataset (in its fragment's own names) of each leaf a projection component's fit reads. */
const HANDLE_MAIN = new WeakMap<object, string>()
/** Units whose OWN data is a graticule generator (vega-lite: `defaultFilled` is false for them). */
const GRATICULE_UNITS = new WeakSet<object>()
const isGraticuleData = (d: unknown): boolean => isObject(d) && d.graticule !== undefined

/** vega-lite `model.getName` prefix of the root view: its `name`, when it has one. */
function rootNamePrefix(spec: VLSpec): string {
  return typeof spec.name === 'string' && spec.name !== '' ? `${varName(spec.name)}_` : ''
}

/** The projection component of one unit, and the geo facts its transforms and mark need. */
function unitProjection(spec: VLSpec, prefix: string, handle: object): ProjectionComponent | undefined {
  const mark = typeof spec.mark === 'string' ? spec.mark : (spec.mark as Record<string, unknown>).type as string
  const encoding = specEncodingOf(spec)
  const config = userConfigOf(spec)
  const unit: GeoUnit = {
    mark,
    encoding,
    projection: isObject(spec.projection) ? (spec.projection as Record<string, unknown>) : undefined,
    configProjection: isObject(config?.projection) ? (config!.projection as Record<string, unknown>) : undefined,
    prefix,
    handle,
  }
  const component = parseUnitProjection(unit)
  // (unit.ts: vega-lite parses a projection only for a unit that projects: a geoshape, or a geographic position)
  if (!component) ignore(spec, 'projection', 'a unit that projects nothing reads no projection')
  if (component) GEO_UNITS.set(spec, { component, isFit: component.isFit, prefix })
  GEO_NAME_PREFIX.set(spec, prefix)
  return component
}

/** The prefix of the names a unit's geopositions have (`x`, `y`, `x2`, `y2` of its geopoint transform), projection or not. */
const GEO_NAME_PREFIX = new WeakMap<VLSpec, string>()

/**
 * The projections of a layered view (vega-lite parseProjection / assembleProjections): each unit's
 * component, merged upwards through the layer tree wherever no property conflicts, assembled in
 * vega-lite's order (a layer's own projection, then its children's).
 */
function planLayerProjections(root: VLSpec, parsed: Array<{ l: VLSpec }>): { root: ProjectionComponent | undefined; assemble: (mainOf: (leaf: VLSpec) => string) => Record<string, unknown>[] } {
  const leafAt = new Map<string, { l: VLSpec; handle: object }>()
  const paths: number[][] = []
  for (const p of parsed) {
    const path = LEAF_PATHS.get(p.l) ?? []
    leafAt.set(path.join('/'), { l: p.l, handle: {} })
    paths.push(path)
  }
  const handleLeaf = new Map<object, VLSpec>()
  for (const { l, handle } of leafAt.values()) handleLeaf.set(handle, l)
  const rootPrefix = rootNamePrefix(root)
  const prefixOf = (path: number[]): string => rootPrefix + path.map((i) => `layer_${i}_`).join('')
  interface PNode { comp?: ProjectionComponent; children: PNode[] }
  const parse = (path: number[]): PNode => {
    const leaf = leafAt.get(path.join('/'))
    if (leaf) return { comp: unitProjection(leaf.l, prefixOf(path), leaf.handle), children: [] }
    const childIdx = [...new Set(paths.filter((q) => q.length > path.length && path.every((v, i) => q[i] === v)).map((q) => q[path.length]!))].sort((a, b) => a - b)
    const children = childIdx.map((i) => parse([...path, i]))
    return { comp: mergeLayerProjections(`${prefixOf(path)}projection`, children.map((c) => c.comp)), children }
  }
  const tree = parse([])
  return {
    root: tree.comp,
    assemble(mainOf) {
      for (const { l, handle } of leafAt.values()) HANDLE_MAIN.set(handle, mainOf(l))
      const out: Record<string, unknown>[] = []
      const visit = (n: PNode): void => {
        if (n.comp) pushAll(out, assembleProjection(n.comp, (h) => mainOf(handleLeaf.get(h)!)))
        for (const c of n.children) visit(c)
      }
      visit(tree)
      return out
    },
  }
}

/** Compile a single unit spec (validated; the input is not mutated). Tests call it; it is on no entry of the package. @internal */
export function compileUnit(input: VLSpec): VLSpec {
  const payloads: RowPayloads = new Set()
  return withRows(payloads, () => {
    const spec = cloneSpecStructure(input, payloads)
    vlCheck().validateSpec(spec)
    const out = compileUnitView(spec, makeCtx(spec))
    detachRows(out, payloads)
    return out
  })
}

/**
 * vega-lite assembleUnitSelectionData: the timer selection's frame filter (the `filter: {param}` transform) is removed
 * from the main dataset to be the whole of the `<main>_curr` dataset. It is only there to find when the filter is in
 * the main dataset's own transform list: a pipeline that split before it (an aggregate with a sort over the raw
 * table) has the filter in an earlier dataset, which vega-lite does not search.
 */
function extractFrameFilter(data: DataPipeline, selection: string): { filter: Record<string, unknown> } | undefined {
  // vega-lite: the first filter of the main dataset that tests a selection (`expr.includes('vlSelectionTest')`)
  const isFrameFilter = (t: Record<string, unknown>): boolean => t.type === 'filter' && typeof t.expr === 'string' && t.expr.includes('vlSelectionTest')
  const at = data.pipeline.findIndex(isFrameFilter)
  // (a timer selection with no filter of any selection has no frame to cut: vega-lite makes no frame dataset, and the marks that
  // read it are the compile's to refuse, animateMarks)
  if (at < 0) return undefined
  if (data.usesRawDomain && data.pipeline.length > data.rawLen && at < data.rawLen) {
    throw new VLCompileError(`transform: the {"filter": {"param": ${JSON.stringify(selection)}}} lands in the pre-aggregation table, not the main dataset; vega-lite 6.4.3 then emits marks that read a frame dataset it never defines`)
  }
  const [filter] = data.pipeline.splice(at, 1) as [Record<string, unknown>]
  if (at < data.rawLen) data.rawLen--
  const i = data.transforms.indexOf(filter)
  if (i >= 0) data.transforms.splice(i, 1)
  return { filter }
}

/**
 * The marks of an animated unit read the frame dataset (the facet of a path group keeps the whole main dataset: vega-lite's
 * `correctDataNames`), and they are interactive (a point selection picks them).
 */
function refuseAnimatedVoronoi(cmpts: Record<string, Selection> | undefined): void {
  for (const c of Object.values(cmpts ?? {})) {
    if (c.type === 'point' && c.nearest) {
      throw new VLCompileError(`params: the selection "${c.name}" is \`nearest\` in a unit with a time channel: vega-lite 6.4.3 points the cells of its voronoi mark at a frame dataset of the name of the mark (\`marks_curr\`), which it never defines`)
    }
  }
}

function animateMarks(marks: Record<string, unknown>[], dataName: string, hasFrame: boolean): void {
  for (const m of marks) {
    if (isObject(m.from) && m.from.data === dataName) {
      // (vega-lite writes the frame dataset's name whether or not the unit makes it: marks that read a dataset nothing defines)
      if (!hasFrame) throw new VLCompileError(`transform: the time channel needs a timer selection and its frame filter {"filter": {"param": ...}}: without them vega-lite 6.4.3 emits marks that read the frame dataset "${dataName}_curr", which it never defines`)
      m.from = { ...m.from, data: `${dataName}_curr` }
    }
    if (m.type === 'group') {
      animateMarks((m.marks as Record<string, unknown>[] | undefined) ?? [], dataName, hasFrame)
      continue
    }
    // (the pointer cursor is the unit's own: a selection a widget is bound to has none)
    if (hasFrame) m.interactive = true
  }
}

/**
 * position-rect.ts positionAndSize: a bar's / tick's `size` value (encoding or mark def) is its band size, and the encoding
 * wins; the unit then reads it from the mark def alone.
 */
function liftBandSizeValue(spec: VLSpec): void {
  const markRaw = spec.mark
  const mark = typeof markRaw === 'string' ? markRaw : isObject(markRaw) ? markRaw.type : undefined
  const def = (mark === 'bar' || mark === 'tick') && isObject(spec.encoding) ? (spec.encoding as Record<string, unknown>).size : undefined
  if (!isObject(def) || def.value === undefined || def.field !== undefined || def.datum !== undefined) return
  // (a size with conditions stays a channel, its conditions over the value: the value lays the mark out as a mark def size does)
  if (def.condition === undefined) {
    const { size: _size, ...rest } = spec.encoding as Record<string, unknown>
    void _size
    spec.encoding = rest
  }
  spec.mark = { ...(isObject(markRaw) ? markRaw : { type: markRaw }), size: def.value }
}

function compileUnitView(spec: VLSpec, ctx: CompileCtx): VLSpec {
  let markRaw = spec.mark
  const mark = typeof markRaw === 'string' ? markRaw : (markRaw as Record<string, unknown>).type as string
  liftBandSizeValue(spec)
  markRaw = spec.mark
  const markSize = isObject(markRaw) ? (markRaw.size as number | undefined) : undefined
  if (isGraticuleData(spec.data)) GRATICULE_UNITS.add(spec)
  initUnitEncoding(spec, mark)
  const encoding = specEncodingOf(spec)
  const fields = parseEncodingFields(encoding, spec.config, markRaw)

  // orientation (bar/area/rule/tick): vertical unless the y channel is discrete
  // and x is not, or the mark def says otherwise
  const orient = inferOrient(spec, mark, markRaw, fields)

  const unitHandle = {}
  const unitProj = unitProjection(spec, rootNamePrefix(spec), unitHandle)
  // selections: parsed first, since the data pipeline, the mark encodings and the scales all depend on them
  SPEC_CTX.set(spec, ctx)
  const unitSel = prepareUnitSelections(spec, fields, mark, ctx, { unitName: ctx.modelName || (typeof spec.name === 'string' ? spec.name : ''), scaleName: (c) => c })
  const domainSel = collectDomainParams(spec, fields)
  if (unitSel?.pointer && !(isObject(markRaw) && markRaw.cursor !== undefined)) {
    spec.mark = { ...(isObject(markRaw) ? markRaw : { type: markRaw }), cursor: 'pointer' }
  }

  const data = buildData(spec, fields, mark, orient, undefined, ctx)
  // animation: the selection's frame filter leaves the main dataset for the `_curr` dataset the marks read
  const timerSel = unitSel ? Object.values(unitSel.cmpts).find(isTimerSelection) : undefined
  const hasTimeChannel = hasFieldOn(fields, 'time')
  const animation = timerSel ? extractFrameFilter(data, timerSel.name) : undefined
  // vega-lite's default sizing: continuous dimensions get 300, discrete
  // dimensions size from the band step (bandspace(domain length) * step)
  // (a position without a scale sizes its view as one with no position does)
  const xDefS = scaledOn(fields, 'x')
  const yDefS = scaledOn(fields, 'y')
  const wSpec = sizeSpec(spec.width)
  const hSpec = sizeSpec(spec.height)
  const continuousDefault = mark === 'arc' || hasProjection(mark, encoding)
  const wPlan = sizePlan(spec, 'width', wSpec, xDefS != null ? positionalScaleType(mark, xDefS) : undefined, continuousDefault)
  const hPlan = sizePlan(spec, 'height', hSpec, yDefS != null ? positionalScaleType(mark, yDefS) : undefined, continuousDefault)
  const xStepForm = 'step' in wPlan
  const yStepForm = 'step' in hPlan
  const width: unknown = 'fixed' in wPlan ? wPlan.fixed : 0
  const height: unknown = 'fixed' in hPlan ? hPlan.fixed : 0

  const out: Record<string, unknown> = {}
  const userConfig = userConfigOf(spec)
  if (spec.$schema) out.$schema = VEGA_SCHEMA
  // A clipped view cannot grow to contain overflowing guides: vega's
  // autosize-pad then measures only the (clipped) group, i.e. the plain view
  // size. Emit autosize none so the engine reproduces that viewport.
  const viewClip = (isObject(userConfig?.view) && (userConfig!.view as Record<string, unknown>).clip === true)
    || (isObject(userConfig?.style) && isObject((userConfig!.style as Record<string, unknown>).cell)
      && ((userConfig!.style as Record<string, Record<string, unknown>>).cell!.clip === true))
  out.autosize = viewClip ? 'none' : (autosizeOf(spec) ?? 'pad')
  const unitContainer = containerSizing(spec, wSpec, hSpec)
  if (unitContainer) out.autosize = unitContainer.autosize
  if (!xStepForm && !wSpec.container) out.width = width
  if (!yStepForm && !hSpec.container) out.height = height
  // theta-only views (pie/donut) get vega-lite's unstyled 'view' frame — no
  // cell stroke, no half-pixel inset
  out.style = unitGroupStyle(spec)
  const unitView = viewEncode(spec)
  if (unitView) out.encode = unitView
  // Preserve a declared source dataset name (see compileLayered) — hosts key
  // data overrides/changesets on it.
  const unitSource: Record<string, unknown> = isObject(spec.data) ? dataSource(spec.data, ctx.datasets) : {}
  const unitSourceName = typeof unitSource.name === 'string' ? unitSource.name : ctx.takeSource()
  unitSource.name = unitSourceName
  const pd = pipelineDatasets(data, unitSourceName, unitSourceName, ctx, 0)
  if (animation && pd.datasets.length === 0) {
    // (vega-lite keeps an empty main dataset: the frame dataset derives from it)
    const main = ctx.dn(0)
    pd.datasets.push({ name: main, source: unitSourceName, transform: [] })
    pd.dataName = main
    pd.rawName = main
    pd.next = 1
  }
  // a lookup from this unit's selection reads its data filtered by the selection (materializeSelections)
  const unitLookups: Record<string, unknown>[] = []
  for (const c of Object.values(unitSel?.cmpts ?? {})) {
    const lookup = ctx.selectionLookups.get(c.name)
    if (lookup) unitLookups.push({ name: lookup.name, source: pd.dataName, transform: [{ type: 'filter', expr: ctx.selectionTest!({ param: c.name }) }] })
  }
  // (data/parse.ts: the scales read the rows before / after the invalid filter when the marks do not)
  let scaleDataName = pd.dataName
  if (data.invalidSplit) {
    let next = pd.next
    const split = splitInvalidData(pd.datasets, data.invalidSplit, pd.dataName, unitSourceName, () => ctx.dn(next++))
    const wasRaw = pd.rawName === pd.dataName
    pd.dataName = split.dataName
    scaleDataName = split.scaleName
    if (wasRaw && data.invalidSplit.kind === 'pre') pd.rawName = split.scaleName
    pd.next = next
  }
  out.data = [unitSource, ...pd.datasets, ...unitLookups]
  const dataName = pd.dataName
  if (animation) (out.data as Record<string, unknown>[]).push({ name: `${dataName}_curr`, source: dataName, transform: [animation.filter] })
  if (unitProj) {
    HANDLE_MAIN.set(unitHandle, dataName)
    out.projections = assembleProjection(unitProj, () => dataName)
    FRAG_PROJECTION.set(out, unitProj)
  }
  const builtMarks = buildMarks(spec, fields, mark, orient, dataName, markSize)
  if (hasTimeChannel) {
    refuseAnimatedVoronoi(unitSel?.cmpts)
    animateMarks(builtMarks, dataName, animation !== undefined)
  }
  out.marks = builtMarks
  out.scales = buildScales(spec, fields, mark, orient, scaleDataName, wSpec, hSpec, data.seriesFields, pd.rawName)
  applyScaleConfig(out.scales as ScaleSpec[], userConfigOf(spec))
  resolveZeroOrMin(builtMarks, out.scales as ScaleSpec[])
  showInvalidValues(spec, fields, mark, out.scales as ScaleSpec[], builtMarks)
  applyDomainUnion(fields, out.scales as ScaleSpec[])
  if (domainSel) domainSel.scales = out.scales as ScaleSpec[]
  const clipped = applyScaleExtents(domainSel, out.scales as ScaleSpec[], (c) => c, ctx)
  if (unitSel || clipped || ctx.anySelection) flagSelectionMarks(builtMarks, ctx.anySelection, interactiveUnit(spec, mark, fields, unitSel !== undefined), clipped)
  // discrete-dimension sizing: the scale spans steps and the view size is a
  // signal over the domain cardinality
  const sizeSignals: Record<string, unknown>[] = []
  for (const [channel, defS, plan, req] of [['x', xDefS, wPlan, wSpec], ['y', yDefS, hPlan, hSpec]] as const) {
    if (!('step' in plan) || !defS) continue
    pushAll(sizeSignals, stepSignals(channel, out.scales as ScaleSpec[], plan.step, req.stepFor))
  }
  if (unitContainer) sizeSignals.splice(0, 0, ...unitContainer.signals)
  if (sizeSignals.length) out.signals = sizeSignals
  const axes = buildAxes(fields, axisMark(markRaw, mark), out.scales as ScaleSpec[], undefined, undefined, userConfig, rangedOffsets(spec, fields, mark))
  if (axes.length) out.axes = axes
  const legends = buildUnitLegends(spec, fields, mark, markRaw)
  if (unitSel) applyLegendSelectionsOf(legends, fields, unitSel.cmpts, unselectedLegendOpacity(spec))
  if (legends.length) out.legends = legends
  // selections: the store data, brush and voronoi marks, signals
  const assembled = assembleUnitSelections(unitSel, out.marks as Record<string, unknown>[], new Set())
  if (assembled.out) {
    out.marks = assembled.marks
    SEL_PARTS.set(out, { data: assembled.out.data, top: assembled.out.topSignals, unit: assembled.out.unitSignals })
  }
  rootChrome(out, spec, 'unit')
  if (data.invalidSplit?.kind === 'pre') PRE_FILTER_UNITS.add(out)
  return out
}

/**
 * Units whose scales read the rows before the invalid filter, which the marks' dataset applies: a facet around one is made over the rows
 * before the filter (the facet node moves down only as far as the scales' dataset), and each cell filters its own.
 */
const PRE_FILTER_UNITS = new WeakSet<object>()

/** Legends of one unit: mark-def and config paint propagate onto the legend symbols. */
function buildUnitLegends(spec: VLSpec, fields: FieldDef[], mark: string, markRaw: unknown): Record<string, unknown>[] {
  const userConfig = userConfigOf(spec)
  // legend/encode.ts getMaxValue(encoding.opacity) ?? markDef.opacity: the largest opacity the channel can produce
  // (its value and the values of its conditions) is the opacity of the legend's symbols
  const opacityChannel = isObject(spec.encoding) ? (spec.encoding as Record<string, unknown>).opacity : undefined
  // (legend/encode.ts getMaxValue: the largest of the channel's value and its conditions' values; an expression is no number to compare,
  // and a comparison with one is NaN, which Vega draws as opaque. A value that stands alone, expression or not, is itself.)
  const channelOpacity: number | { signal: string } | undefined = (() => {
    if (!isObject(opacityChannel)) return undefined
    if (opacityChannel.field !== undefined || opacityChannel.datum !== undefined) return undefined
    const conds = opacityChannel.condition === undefined ? [] : (Array.isArray(opacityChannel.condition) ? opacityChannel.condition : [opacityChannel.condition])
    const values = [opacityChannel.value, ...conds.map((c) => (isObject(c) ? c.value : undefined))]
    const signalOf = (v: unknown): { signal: string } | undefined => (isObject(v) && typeof v.expr === 'string' ? { signal: v.expr } : isObject(v) && typeof v.signal === 'string' ? { signal: v.signal } : undefined)
    if (conds.length === 0) return signalOf(opacityChannel.value) ?? (typeof opacityChannel.value === 'number' ? opacityChannel.value : undefined)
    if (values.some((v) => signalOf(v) !== undefined)) return 1
    const nums = values.filter((v): v is number => typeof v === 'number')
    return nums.length ? nums.reduce((a, b) => Math.max(a, b)) : undefined
  })()
  const markOpacity = channelOpacity ?? (isObject(markRaw) ? (markRaw.opacity as number | undefined) : undefined)
  return buildLegends(
    fields.filter((f) => !f.noScale),
    mark,
    markOpacity,
    markIsFilled(spec, mark),
    isObject(userConfig?.legend) ? (userConfig!.legend as Record<string, unknown>) : undefined,
    {
      numberFormat: userConfig?.numberFormat as string | undefined,
      timeFormat: userConfig?.timeFormat as string | undefined,
      customFormatTypes: userConfig?.customFormatTypes as boolean | undefined,
      numberFormatType: userConfig?.numberFormatType as string | undefined,
      timeFormatType: userConfig?.timeFormatType as string | undefined,
    },
    { shape: constantShape(spec, markRaw) },
    (channel, userLegend) => legendSymbolPaint(spec, mark, fields, channel, userLegend, channelOpacity),
  )
}

/** legend/properties.ts defaultSymbolType: a constant shape (a value def or its first condition's value, else the mark's) is every non-shape legend's symbol. */
function constantShape(spec: VLSpec, markRaw: unknown): string | { signal: string } | undefined {
  const enc = specEncodingOf(spec)
  const d = enc.shape
  const own = isObject(d) && d.field === undefined && d.datum === undefined && typeof d.value === 'string' ? d.value : undefined
  const md = isObject(markRaw) ? markRaw : {}
  // (an expression of the mark def is the legend's symbol type as a signal: legend/properties.ts defaultSymbolType)
  return own ?? (typeof md.shape === 'string' ? md.shape : isObject(md.shape) && typeof md.shape.expr === 'string' ? { signal: md.shape.expr } : undefined)
}

/** Fill and stroke properties that the config gives a legend's symbols as it gives the mark (mark.ts FILL_STROKE_CONFIG). */
const FILL_STROKE_CONFIG = ['stroke', 'strokeWidth', 'strokeDash', 'strokeDashOffset', 'strokeOpacity', 'strokeJoin', 'strokeMiterLimit', 'fill', 'fillOpacity']

/** The first value a channel takes (its value, else its first condition's): what a legend symbol shows of a conditioned paint. */
function firstConditionValue(def: unknown): unknown {
  if (!isObject(def)) return undefined
  // (a list of conditions, or one that is a value: the first value given, the channel's own first)
  if (Array.isArray(def.condition) || (isObject(def.condition) && 'value' in def.condition)) {
    return [def.value, ...([] as unknown[]).concat(def.condition).map((c) => (isObject(c) ? c.value : undefined))].find((v) => v !== undefined)
  }
  return def.value
}

/**
 * legend/encode.ts symbols + assemble.ts: a legend's symbols are painted like the mark (filled as the mark is, but a trail's are
 * stroked), over the config's fill and stroke properties; then the channel the legend is about takes out the property it paints, a
 * fill that a field paints is black (or the symbol fill colour the legend asks for) and a stroke a field paints is left out, and a
 * property that only conditions paint takes the first value they give. The symbols carry the mark's opacity.
 */
function legendSymbolPaint(spec: VLSpec, mark: string, fields: FieldDef[], channel: string, userLegend: Record<string, unknown>, channelOpacity: number | { signal: string } | undefined): Record<string, unknown> {
  const enc = specEncodingOf(spec)
  const md = specMarkOf(spec)
  const cfgLegend = isObject(spec.config) && isObject((spec.config as Record<string, unknown>).legend) ? ((spec.config as Record<string, unknown>).legend as Record<string, unknown>) : {}
  const filled = markIsFilled(spec, mark) && mark !== 'trail'
  const out: Record<string, unknown> = {}
  for (const p of FILL_STROKE_CONFIG) {
    const v = markConfigProp(spec, mark, p)
    if (v !== undefined) out[p] = constRef(v)
  }
  Object.assign(out, markPaint(spec, mark, fields, filled))
  const symbolOpacity = userLegend.symbolOpacity ?? cfgLegend.symbolOpacity
  const symbolFillColor = userLegend.symbolFillColor ?? cfgLegend.symbolFillColor
  const symbolStrokeColor = userLegend.symbolStrokeColor ?? cfgLegend.symbolStrokeColor
  // init.ts opacity: a point, tick, circle or square that is not aggregated is drawn at 0.7 unless an opacity or a fill opacity is given
  const reduced = ['point', 'tick', 'circle', 'square'].includes(mark) && !fields.some((f) => f.aggregate)
    && markConfigProp(spec, mark, 'opacity') === undefined && markConfigProp(spec, mark, 'fillOpacity') === undefined && md.fillOpacity === undefined
  const markOpacity = md.opacity ?? (reduced ? C.pointOpacity : undefined)
  const opacity = symbolOpacity === undefined ? (channelOpacity ?? markOpacity) : undefined
  const fieldRef = (r: unknown): boolean => isObject(r) && 'field' in r
  if (out.fill) {
    if (channel === 'fill' || (filled && channel === 'color')) delete out.fill
    else if (fieldRef(out.fill)) {
      if (symbolFillColor) delete out.fill
      else {
        out.fill = constRef(cfgLegend.symbolBaseFillColor ?? 'black')
        out.fillOpacity = constRef(opacity ?? 1)
      }
    } else if (Array.isArray(out.fill)) {
      const fill = firstConditionValue(enc.fill ?? enc.color) ?? md.fill ?? (filled ? md.color : undefined)
      if (fill) out.fill = constRef(fill)
    }
  }
  if (out.stroke) {
    if (channel === 'stroke' || (!filled && channel === 'color')) delete out.stroke
    else if (fieldRef(out.stroke) || symbolStrokeColor) delete out.stroke
    else if (Array.isArray(out.stroke)) {
      const stroke = [firstConditionValue(enc.stroke || enc.color), md.stroke, filled ? md.color : undefined].find((v) => v !== undefined)
      if (stroke) out.stroke = { value: stroke }
    }
  }
  if (channel !== 'opacity' && opacity) out.opacity = constRef(opacity)
  return out
}

// --- selections (params with `select`) ----------------------------------------
//
// The selection compiler itself is selection.ts (a port of vega-lite's compile/selection). The code here is the
// seam: it tells that compiler what a unit's channels, scales and marks are, and weaves what it emits (the store
// datasets, signals, brush and voronoi marks) and what depends on a selection (param conditions and filters, the
// identifier transform, scale domains, interactive legends, lookups) into the unit's output.

/** The selections of one unit, parsed. */
interface UnitSel {
  cmpts: Record<string, Selection>
  unit: SelUnit
  /** scale channels whose domain follows a param, by channel */
  extents: Map<string, { param: string; field?: string; encoding?: string }>
  /** the unit has a point selection that is not bound to inputs: its marks get a pointer cursor */
  pointer: boolean
  /** the unit's data pipeline gets an identifier after its own aggregate */
  ownId: boolean
  /** scales of the unit, once built (read by the signals that pan and zoom them) */
  scales?: ScaleSpec[]
}
const UNIT_SEL = new WeakMap<VLSpec, UnitSel>()
/** The compile context of the view a unit spec belongs to (the mark builders do not take one). */
const SPEC_CTX = new WeakMap<VLSpec, CompileCtx>()
function ctxOf(spec: VLSpec): CompileCtx {
  const ctx = SPEC_CTX.get(spec)
  if (!ctx) throw new VLCompileError('internal: a unit was built without a compile context')
  return ctx
}

const selectionParamsOf = (spec: VLSpec): Record<string, unknown>[] =>
  (Array.isArray(spec.params) ? (spec.params as Record<string, unknown>[]) : []).filter((p) => p.select !== undefined)

/** Predicates over a param: the selection test for the param in scope, a variable parameter coerced to boolean otherwise. */
function selectionTester(ctx: CompileCtx): (pred: ParamPredicate) => string {
  return (pred) => selectionPredicate({
    get: (name) => {
      const have = ctx.selections.get(name) ?? ctx.forwardSelections?.get(name)
      if (!have) ctx.selectionMisses.add(name)
      return have
    },
  }, pred)
}

/** bin.ts createBinComponent: the expression a parameter extent stands for (parseSelectionExtent), if the bin has one. */
function binSpanExpr(ctx: CompileCtx, bin: Record<string, unknown>): string | undefined {
  const ext = bin.extent
  if (!isParameterExtent(ext)) return undefined
  return selectionExtent({
    get: (name) => {
      const have = ctx.selections.get(name) ?? ctx.forwardSelections?.get(name)
      if (!have) ctx.selectionMisses.add(name)
      return have
    },
  }, ext.param, ext)
}

/** `{param}`-aware predicate expression (filter transform, condition `test`). */
function predicateWithParams(ctx: CompileCtx, p: unknown): string {
  return predicateExpr(p, selectionTester(ctx))
}

/**
 * Parse a unit's selection params (parse.ts parseUnitSelection) before anything that depends on them is built.
 * `opts.unitName` is vega-lite's `model.name` ('' for a root unit, `layer_0` for a layer's first unit).
 */
function prepareUnitSelections(
  spec: VLSpec,
  fields: FieldDef[],
  mark: string,
  ctx: CompileCtx,
  opts: { unitName: string; scaleName: (channel: string) => string },
): UnitSel | undefined {
  const params = selectionParamsOf(spec)
  if (!params.length) return undefined
  const md = isObject(spec.mark) ? spec.mark : {}
  if ((md.point !== undefined && md.point !== false) || (md.line !== undefined && md.line !== false)) {
    throw new VLCompileError('mark.point / mark.line (a path mark with an overlay) cannot carry selection parameters: vega-lite splits it into layers; write the layers')
  }
  const extents = new Map<string, { param: string; field?: string; encoding?: string }>()
  const fieldOf = (channel: string): FieldDef | undefined => namedFieldOn(fields, channel)
  const unit: SelUnit = {
    name: opts.unitName,
    getName: (text) => varName((opts.unitName ? `${opts.unitName}_` : '') + text),
    fieldDef: (channel) => {
      const f = fieldOf(channel)
      if (!f) return undefined
      // (a nested path is tested through the copy of it the rows carry under the joined path, `o.c`: vega-lite's flatten)
      const nested = f.flatExpr !== undefined && splitAccessPath(f.source).length !== 1 && !f.bin && f.tu === undefined && f.aggregate === undefined
      return { field: nested ? splitAccessPath(f.source).join('.') : f.field, source: f.source, aggregate: f.aggregate, bin: !!f.bin, ...(f.tu ? { timeUnit: f.tu } : {}) }
    },
    vgField: (channel, opt) => {
      const f = fieldOf(channel)!
      if (f.bin) {
        const names = binNames(f.binParams!, f.field)
        return opt?.binSuffix === 'end' ? names.end : names.start
      }
      return aggFieldName(f)
    },
    timeUnitProjection: (channel) => {
      const f = fieldOf(channel)!
      return { as: timeUnitField(f), field: f.field, timeUnit: f.tu }
    },
    // (a unit with no time scale: vega-lite writes the scale's name as it finds it, `undefined`)
    scaleName: (channel) => (channel === 'time' && fieldOf('time') === undefined ? 'undefined' : opts.scaleName(channel)),
    scaleType: (channel) => {
      const f = fieldOf(channel)
      return f && (channel === 'x' || channel === 'y') ? positionalScaleType(mark, f) : undefined
    },
    scaleReverse: (channel) => unitSel?.scales?.find((sc) => sc.name === opts.scaleName(channel))?.reverse === true,
    scaleProp: (channel, prop) => {
      const f = fieldOf(channel)
      const v = f?.scale?.[prop]
      return typeof v === 'number' ? v : undefined
    },
    sizeSignal: (layout) => layout,
    nested: ctx.compositeDepth > 0,
    ...(ctx.facetFields.length ? { facetFields: ctx.facetFields } : {}),
    mark,
    hasProjection: hasProjection(mark, specEncodingOf(spec)),
    // (the projection's final name: a layer that took the unit's over, a composite that merged it, are known once the view is assembled)
    projectionName: () => finalProjectionName(GEO_UNITS.get(spec)?.component) ?? 'projection',
    firstMarkName: varName((opts.unitName ? `${opts.unitName}_` : '') + 'marks'),
    bindScale: (channel, extent) => { extents.set(channel, extent) },
    voronoiTooltip: () => {
      const u: Record<string, unknown> = {}
      applyTextualChannels(u, spec, fields)
      const t = u.tooltip as { signal?: string; value?: unknown } | undefined
      if (!t) return {}
      // (the voronoi cell's datum is the point's item: the row is its `datum`, read by name, never inside a string -- a field or a
      // title spelled `datum` is text; vega-lite builds the tooltip with that prefix, `reactiveGeom`)
      return { tooltip: t.signal !== undefined ? { signal: renameExpr(t.signal, { signals: new Map([['datum', 'datum.datum']]), scales: new Map() }) } : t }
    },
  }
  const cmpts = parseUnitSelections(unit, params, spec.config)
  // (a parameter is declared once, and pushed to every unit of a composition or repeated with its view: the last wins, as
  // in vega-lite's concat model, where the selection components of the children are merged by name)
  for (const c of Object.values(cmpts)) ctx.selections.set(c.name, c)
  if (requiresSelectionId(cmpts)) ctx.selectionIds = true
  const unitSel: UnitSel = {
    cmpts,
    unit,
    extents,
    pointer: Object.values(cmpts).some((c) => c.type === 'point' && !c.bind && c.on !== 'pointerover'),
    ownId: requiresSelectionId(cmpts),
  }
  UNIT_SEL.set(spec, unitSel)
  return unitSel
}

/** The unit-level pieces `domain: {param}` and `bin.extent: {param}` add, recorded on the unit for the scale pass. */
function collectDomainParams(spec: VLSpec, fields: FieldDef[]): UnitSel | undefined {
  let sel = UNIT_SEL.get(spec)
  for (const f of fields) {
    // scale/domain.ts parseSelectionDomain: a `domain: {param}`, else the `{param}` extent of a binned field
    const d = f.scale?.domain
    const binExtent = f.bin && f.binParams && isParameterExtent(f.binParams.extent) ? f.binParams.extent : undefined
    const ext = isObject(d) && typeof d.param === 'string' ? d : binExtent
    if (!ext) continue
    if (!sel) {
      sel = { cmpts: {}, unit: undefined as unknown as SelUnit, extents: new Map(), pointer: false, ownId: false }
      UNIT_SEL.set(spec, sel)
    }
    sel.extents.set(f.channel, { param: ext.param as string, ...(typeof ext.field === 'string' ? { field: ext.field } : {}), ...(typeof ext.encoding === 'string' ? { encoding: ext.encoding } : {}) })
  }
  return sel
}

/**
 * `scale.domain: {unionWith: [...]}` (scale/domain.ts): the listed values joined to the scale's default domain, as
 * `mergeDomains` writes a union (the literal values first, the data references after).
 */
function applyDomainUnion(fields: FieldDef[], scales: ScaleSpec[]): void {
  for (const f of fields) {
    const d = f.scale?.domain
    if (!isObject(d) || !Array.isArray(d.unionWith)) continue
    const channel = f.channel === 'x2' ? 'x' : f.channel === 'y2' ? 'y' : f.channel
    const sc = scales.find((s) => s.name === channel)
    if (!sc) continue
    const unit = f.tu?.unit
    // (the listed values are one domain, of `datetime(...)` signals for a time: vega-lite 6.5)
    const literals: unknown[] = f.type === 'temporal' || unit !== undefined
      ? [(d.unionWith as unknown[]).map((v) => ({ signal: domainValueExpr(v, f.type, unit) }))]
      : [d.unionWith]
    const current = sc.domain as Record<string, unknown> | unknown[]
    const defaults: unknown[] = Array.isArray(current)
      ? [current]
      : isObject(current) && typeof current.data === 'string' && Array.isArray(current.fields)
        ? (current.fields as string[]).map((field) => ({ data: current.data, field, ...(current.sort !== undefined ? { sort: current.sort } : {}) }))
        : isObject(current) && Array.isArray(current.fields)
          ? (current.fields as unknown[]).map((piece) => (isObject(piece) && current.sort !== undefined && piece.sort === undefined ? { ...piece, sort: current.sort } : piece))
          : [current]
    sc.domain = mergeDomains([...literals, ...defaults])
  }
}

const UNION_SORT_OPS = new Set(['count', 'min', 'max'])
const isDataRef = (d: unknown): d is Record<string, unknown> => isObject(d) && typeof d.data === 'string'

/** vega-lite scale/domain.ts mergeDomains: several domains as one Vega scale domain. */
function mergeDomains(domains: unknown[]): unknown {
  const stripSort = (d: unknown): unknown => {
    if (!isDataRef(d)) return d
    const { sort: _s, ...rest } = d
    void _s
    return rest
  }
  const seen = new Set<string>()
  const unique = domains.map(stripSort).filter((d) => (seen.has(JSON.stringify(d)) ? false : (seen.add(JSON.stringify(d)), true)))
  const sortsSeen = new Set<string>()
  const sorts: unknown[] = []
  for (const d of domains) {
    if (!isDataRef(d) || d.sort === undefined) continue
    let sort = d.sort
    if (isObject(sort)) {
      sort = { ...sort }
      if ('op' in (sort as Record<string, unknown>) && (sort as Record<string, unknown>).op === 'count') delete (sort as Record<string, unknown>).field
      if ((sort as Record<string, unknown>).order === 'ascending') delete (sort as Record<string, unknown>).order
    }
    const key = JSON.stringify(sort)
    if (!sortsSeen.has(key)) { sortsSeen.add(key); sorts.push(sort) }
  }
  if (unique.length === 0) return undefined
  if (unique.length === 1) {
    const domain = domains[0]
    if (isDataRef(domain) && sorts.length > 0) {
      let sort = sorts[0]
      if (sorts.length > 1) {
        const filtered = sorts.filter((x) => isObject(x) && 'op' in x && x.op !== 'min')
        sort = sorts.every((x) => isObject(x) && 'op' in x) && filtered.length === 1 ? filtered[0] : true
      } else if (isObject(sort) && 'field' in sort && domain.field === sort.field) {
        sort = sort.order ? { order: sort.order } : true
      }
      return { ...domain, sort }
    }
    return domain
  }
  // only the sorts that work with unioned domains survive
  const unionSortsSeen = new Set<string>()
  const unionSorts: unknown[] = []
  for (const x of sorts) {
    const kept = typeof x === 'boolean' || !isObject(x) || !('op' in x) || (typeof x.op === 'string' && UNION_SORT_OPS.has(x.op)) ? x : true
    const key = JSON.stringify(kept)
    if (!unionSortsSeen.has(key)) { unionSortsSeen.add(key); unionSorts.push(kept) }
  }
  const sort = unionSorts.length === 1 ? unionSorts[0] : unionSorts.length > 1 ? true : undefined
  const allData = [...new Set(domains.map((d) => (isDataRef(d) ? d.data : null)))]
  if (allData.length === 1 && allData[0] !== null) {
    return { data: allData[0], fields: unique.map((d) => (d as Record<string, unknown>).field), ...(sort ? { sort } : {}) }
  }
  return { fields: unique.map(unionDomainField), ...(sort ? { sort } : {}) }
}

/**
 * One domain of a union (scale/domain.ts unionDomainField, vega-lite 6.5): a list that holds a signal is the signal of the list of
 * its values as one-row data sets (`[{data: datetime(...)}, ...]`), each signal read; anything else is itself.
 */
function unionDomainField(domain: unknown): unknown {
  const isSignalRef = (v: unknown): v is { signal: string } => isObject(v) && !!v.signal
  if (Array.isArray(domain) && domain.some(isSignalRef)) {
    return { signal: `[${domain.map((v) => `{data: ${isSignalRef(v) ? v.signal : canonicalJson(v)}}`).join(', ')}]` }
  }
  return domain
}

/** The scales that follow a selection (`bind: scales`): vega-lite's `selectionExtent` scale property. */
const SELECTION_EXTENT_SCALES = new WeakSet<object>()

/** Selection-driven `domainRaw`s of a unit's scales, and the clip they imply (mark.ts scaleClip). */
function applyScaleExtents(sel: UnitSel | undefined, scales: ScaleSpec[], scaleName: (channel: string) => string, ctx: CompileCtx): boolean {
  if (!sel || sel.extents.size === 0) return false
  let bound = false
  for (const [channel, extent] of sel.extents) {
    const sc = scales.find((s) => s.name === scaleName(channel))
    if (!sc) continue
    sc.domainRaw = assembleSelectionScaleDomain({
      get: (n) => {
        const have = ctx.selections.get(n) ?? ctx.forwardSelections?.get(n)
        if (!have) ctx.selectionMisses.add(n)
        return have
      },
    }, extent, isContinuousScaleType(sc.type), sc.domain)
    SELECTION_EXTENT_SCALES.add(sc)
    // (mark.ts scaleClip: only a position that follows a selection clips the marks - panning and zooming move them off the view)
    if (channel === 'x' || channel === 'y') bound = true
  }
  return bound
}

/**
 * mark.ts interactiveFlag: once a selection exists somewhere in the view, a unit's marks are interactive when the unit has selections of
 * its own, draws a geoshape, or has a tooltip (an encoding or the mark definition's).
 */
function interactiveUnit(spec: VLSpec, mark: string, fields: FieldDef[], hasSelections: boolean): boolean {
  const md = specMarkOf(spec)
  return hasSelections || mark === 'geoshape' || hasFieldOn(fields, 'tooltip') || Boolean(md.tooltip)
}

/** mark.ts: the `interactive` flag, and `clip` for scales that follow a selection, on a unit's main marks. */
function flagSelectionMarks(marks: Record<string, unknown>[], hasSelections: boolean, own: boolean, clip: boolean): void {
  const visit = (m: Record<string, unknown>): void => {
    if (typeof m.name === 'string' && /(^|_)marks$/.test(m.name) && m.type !== 'group') {
      if (hasSelections) m.interactive = own || m.interactive === true
      if (clip && m.clip === undefined) m.clip = true
    }
    for (const c of (m.marks as Record<string, unknown>[] | undefined) ?? []) visit(c)
  }
  marks.forEach(visit)
}

/** The identifier transform vega-lite puts at the head of every pipeline once a selection projects `_vgsid_`. */
const identifierTransform = (): Record<string, unknown> => ({ type: 'identifier', as: SELECTION_ID })

/** config.legend.unselectedOpacity: the opacity of the entries an interactive legend leaves unselected (0.35 by default). */
function unselectedLegendOpacity(spec: VLSpec): number {
  const legend = isObject(spec.config) && isObject((spec.config as Record<string, unknown>).legend) ? ((spec.config as Record<string, unknown>).legend as Record<string, unknown>) : undefined
  const v = legend?.unselectedOpacity
  return typeof v === 'number' ? v : 0.35
}

/** The interactive legend's encode (legend/encode.ts, selections): symbols and labels dim unselected entries, entries are clickable. */
function applyLegendSelections(lg: Record<string, unknown>, def: FieldDef, names: string[], unselected: number): void {
  const field = stringValue(def.source)
  const condition = names
    .map((name) => {
      const store = stringValue(varName(name) + STORE)
      return `(!length(data(${store})) || (${name}[${field}] && indexof(${name}[${field}], datum.value) >= 0))`
    })
    .join(' || ')
  const enc = (lg.encode ?? {}) as Record<string, { update?: Record<string, unknown> }>
  if (!GRADIENT_LEGENDS.has(lg) && def.channel !== 'opacity') {
    const symbols = (enc.symbols ??= {})
    const update = (symbols.update ??= {})
    update.opacity = [{ test: condition, value: (update.opacity as { value?: number } | undefined)?.value ?? 1 }, { value: unselected }]
  }
  const labels = (enc.labels ??= {})
  labels.update = { opacity: [{ test: condition, value: 1 }, { value: unselected }], ...(labels.update ?? {}) }
  // entries are drawn transparent so the whole row takes the click
  const entries = (enc.entries ??= {})
  entries.update = { ...(entries.update ?? {}), fill: { value: 'transparent' } }
  const out: Record<string, unknown> = {}
  for (const part of ['labels', 'legend', 'title', 'symbols', 'gradient', 'entries']) {
    const value = enc[part]?.update
    if (value === undefined || Object.keys(value).length === 0) continue
    out[part] = { name: `${varName(def.source)}_legend_${part}`, interactive: true, update: { ...value, cursor: { value: 'pointer' } } }
  }
  lg.encode = out
}

/**
 * What the selections of a compiled view add outside its own marks. The root (compile()) puts the store datasets in front of
 * the data and the top-level signals among the view's; a unit's own signals go to the root too, unless the unit sits in a
 * concat, facet or repeat view: then the group mark that holds it declares them (a Vega group scope, one copy per group item).
 */
interface SelParts {
  /** the store datasets, in vega-lite's order (a later view's go in front of an earlier one's) */
  data: Record<string, unknown>[]
  /** the top-level signals, assembled over the ones before them */
  top: (signals: Record<string, unknown>[]) => Record<string, unknown>[]
  /** the units' own signals; a composition has none (its units' are in their groups) */
  unit: Record<string, unknown>[]
}
const SEL_PARTS = new WeakMap<object, SelParts>()

/**
 * The marks the selections add (brush, voronoi): vega-lite names them after the selection, not after the view that holds them
 * and they are no data mark of the view. The flag is an own symbol property, so a copy of the mark (a spread) keeps it.
 */
const SELECTION_MARK = Symbol('aster.vl.selectionMark')
const isSelectionMark = (m: Record<string, unknown>): boolean => (m as Record<symbol, unknown>)[SELECTION_MARK] === true

/** The selection parts of several views laid side by side (concat, repeat): each one's stores go in front of the ones before. */
function mergeSelParts(parts: SelParts[]): SelParts | undefined {
  if (parts.length === 0) return undefined
  // each view passes over the data the views before it left: a store another view declared is not declared again
  const seen = new Set<string>()
  const groups = parts.map((part) => part.data.filter((d) => (seen.has(d.name as string) ? false : (seen.add(d.name as string), true))))
  const data = groups.reverse().flat()
  return { data, top: (signals) => parts.reduce((sg, part) => part.top(sg), signals), unit: [] }
}

/** Interactive legends (legends.ts parseInteractiveLegend + legend/encode.ts): a legend over a field a selection is bound to. */
function applyLegendSelectionsOf(legends: Record<string, unknown>[], fields: FieldDef[], cmpts: Record<string, Selection>, unselected: number): void {
  for (const lg of legends) {
    const key = LEGEND_SCALE_KEYS.find((k) => typeof lg[k] === 'string')
    if (!key) continue
    const channel = String(lg[key]) // the legend's scale is named after its channel
    const def = namedFieldOn(fields, channel)
    if (!def) continue
    const names = interactiveLegendSelections(cmpts, def.channel, def.source)
    if (names.length) applyLegendSelections(lg, def, names, unselected)
  }
}

/** All the pieces a unit's selections add to the Vega spec being built. */
interface SelectionOutput {
  data: Record<string, unknown>[]
  topSignals: (signals: Record<string, unknown>[]) => Record<string, unknown>[]
  unitSignals: Record<string, unknown>[]
}

/** Wrap `marks` with the unit's brush / voronoi marks and gather its store data and signals. */
function assembleUnitSelections(sel: UnitSel | undefined, marks: Record<string, unknown>[], existingData: ReadonlySet<string>): { marks: Record<string, unknown>[]; out: SelectionOutput | undefined } {
  if (!sel || !sel.unit) return { marks, out: undefined }
  const out: SelectionOutput = {
    data: assembleUnitSelectionData(sel.unit, sel.cmpts, existingData),
    topSignals: (signals) => assembleTopLevelSelectionSignals(sel.cmpts, signals),
    unitSignals: assembleUnitSelectionSignals(sel.unit, sel.cmpts),
  }
  return { marks: assembleSelectionMarks(sel.unit, sel.cmpts, marks), out }
}

/** The unit's brush / voronoi marks around its own, noted as the selections' (they keep the selection's name when a view is embedded). */
function assembleSelectionMarks(unit: SelUnit, cmpts: Record<string, Selection>, marks: Record<string, unknown>[]): Record<string, unknown>[] {
  const own = new Set(marks)
  const out = assembleUnitSelectionMarks(unit, cmpts, marks)
  for (const m of out) if (!own.has(m)) (m as Record<symbol, unknown>)[SELECTION_MARK] = true
  return out
}
