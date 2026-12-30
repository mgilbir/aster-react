/**
 * Scene -> SVG serializer. Mirrors vega-scenegraph's output structure closely
 * enough that geometry (paths, rects, lines, tick positions) matches the
 * reference renderer; the conformance diff compares normalized geometry.
 */
import { frameSize, SYMBOL_DEFAULT_SIZE } from './util.js'
import type { SceneDef, SceneGroup, SceneItem, SceneRoot } from './types.js'
import { baselineOffset, fontSize as vegaFontSize, lineText, textLines } from './bounds.js'
import { checkPathLength, metering } from './limits.js'
export { baselineOffset }
import { textAnchor, truncateToLimit } from './text-metrics.js'
import { ClipCollector, gradientRef, isGradientPaint, sceneDefIds, type ClipDef } from './svg-defs.js'
import { outputUrl, type OutputUrlKind } from './url-policy.js'
import { outputPolicy, withSceneOutput } from './scene-output.js'
import { BLEND_MODES, blendMode } from './blend-mode.js'
import { canNameNoUrl, namesOtherDocument, paintText } from './paint-url.js'
import { imageBox, imageHref, itemImage } from './image-box.js'
import type { ScaleSnapshots } from './guide-caption.js'
export { ClipCollector, type ClipDef }
import { ArcPathWriter } from './shape.js'
import { paintOrder, scopeInPaintOrder } from './paint-order.js'
import { areaGeometry, arcGeometry, DIGITS3, EXACT, lineGeometry, PathData, rectData, symbolGeometry, trailGeometry } from './geometry.js'

/**
 * Path data built only from `num`/`num3` output (or a `PathWriter`, which writes
 * only numbers) and constant command letters: it cannot
 * contain markup-significant characters, so `genD` writes it without the
 * escaping scan. Anything not produced by one of the generators below (item
 * `path` fields, clip paths from a scene) is plain `string` and must go through
 * `escAttr`; the brand makes passing it to `genD` a type error.
 */
export type GeneratedPath = string & { readonly __generatedPath: true }
const gen = (s: string): GeneratedPath => s as GeneratedPath
// Every generated `d` (line/area/trail/arc/symbol/...) is written through an
// AttrSink's `g()` (string AND DOM output share the `*Attrs` functions), which
// calls this, so maxPathLength is enforced on the exact string at the one place
// it is produced. With no limits scope active it is one boolean load.
const genD = (d: GeneratedPath): string => { if (metering) checkPathLength(d); return d }

/** Vega-scenegraph's rounded-rect path (C = 0.448084975506 bezier circle), to 3 digits. */
function roundedFrameData(x: number, y: number, w: number, h: number, r: number): PathData {
  const c = 0.448084975506
  const kr1 = r * (1 - c)
  const x1 = x + r, y1 = y
  const x2 = x + w - r, y2 = y
  const x3 = x + w, y3 = y + r
  const x4 = x + w, y4 = y + h - r
  const x5 = x + w - r, y5 = y + h
  const x6 = x + r, y6 = y + h
  const x7 = x, y7 = y + h - r
  const x8 = x, y8 = y + r
  return new PathData(DIGITS3).M(x1, y1).L(x2, y2).C(x2 + kr1, y2, x3, y3 - kr1, x3, y3)
    .L(x4, y4).C(x4, y4 + kr1, x5 + kr1, y5, x5, y5)
    .L(x6, y6).C(x6 - kr1, y6, x7, y7 + kr1, x7, y7)
    .L(x8, y8).C(x8, y8 - kr1, x1 - kr1, y1, x1, y1).Z()
}

/**
 * The root frame's background path. Shared by the SVG, DOM and canvas painters
 * so the frame's fill, stroke and rounded corners cannot drift between them.
 */
export function frameBackgroundData(scene: SceneRoot, plotW0: number, plotH0: number): PathData {
  // vega's rectangle path reads `item.width || 0` / `item.height || 0`: a view size that is NaN draws a zero-size frame
  const plotW = plotW0 || 0
  const plotH = plotH0 || 0
  // (vega-scenegraph marks/group.js offset: a stroke between 0.5 and 1.5 wide is inset by 0.5 - |width - 1| to sit on the pixel grid;
  // a stroke with no width is 1 wide)
  const strokeWidth = scene.frameStrokeWidth == null ? 1 : Number(scene.frameStrokeWidth)
  const frameInset = scene.frameStroke && strokeWidth > 0.5 && strokeWidth < 1.5 ? 0.5 - Math.abs(strokeWidth - 1) : 0
  return scene.frameCornerRadius != null && scene.frameCornerRadius > 0
    ? roundedFrameData(frameInset, frameInset, plotW, plotH, Math.min(scene.frameCornerRadius, plotW / 2, plotH / 2))
    : new PathData(EXACT).M(frameInset, frameInset).h(plotW).v(plotH).hBack(plotW).Z()
}

/** The root frame's background path text (see {@link frameBackgroundData}). */
export function frameBackgroundPath(scene: SceneRoot, plotW0: number, plotH0: number): GeneratedPath {
  return gen(frameBackgroundData(scene, plotW0, plotH0).text())
}

/**
 * The region the view's `clip` clips its content to, in the frame's coordinates: vega's `clipGroup` on the root group item, its box
 * at (0,0) -- the rounded rectangle when the view has a corner radius, else the plain one. Shared by the SVG and DOM renderers,
 * canvas and the hit index, so what is drawn and what takes the pointer are cut alike.
 */
export function frameClipDef(scene: SceneRoot, plotW: number, plotH: number): ClipDef {
  const r = scene.frameCornerRadius
  if (r) {
    const d = rectItemPath({ x: 0, y: 0, width: plotW, height: plotH, cornerRadius: r } as SceneItem)
    if (d) return { d }
  }
  return { x: 0, y: 0, w: plotW, h: plotH }
}

/** The closing `h` of a rectangle path `w` wide: back by `w` (vega's `h${-w}`: a negative width closes forward). */
const back = (w: number): string => (w < 0 ? num(-w) : `-${num(w)}`)

/**
 * The root frame's paint as an item, so the frame's background path goes through
 * the same paint list (`paintAttrs`) as every mark: fill, fill-opacity, stroke,
 * stroke-opacity/width/linecap/linejoin/dasharray/dashoffset/miterlimit, opacity.
 * Shared by the SVG, DOM and canvas painters.
 */
export function frameItem(scene: SceneRoot): SceneItem {
  return {
    fill: scene.frameFill || undefined,
    fillOpacity: scene.frameFillOpacity,
    stroke: scene.frameStroke === 'transparent' ? undefined : scene.frameStroke ?? undefined,
    strokeOpacity: scene.frameStrokeOpacity,
    strokeWidth: scene.frameStrokeWidth,
    strokeCap: scene.frameStrokeCap,
    strokeJoin: scene.frameStrokeJoin,
    strokeDash: scene.frameStrokeDash,
    strokeDashOffset: scene.frameStrokeDashOffset,
    strokeMiterLimit: scene.frameStrokeMiterLimit,
    opacity: scene.frameOpacity,
  } as SceneItem
}

export function renderSceneToSvg(scene: SceneRoot): string {
  // (under what the scene was evaluated under: its URL policy, its text measurer; scene-output.ts)
  return withSceneOutput(scene, () => sceneSvg(scene))
}

function sceneSvg(scene: SceneRoot): string {
  const w = new StringAttrSink()

  let out = ''
  svgRootAttrs(scene, w)
  out += `<svg${w.s}>`
  if (scene.background) {
    w.s = ''
    backgroundRectAttrs(scene, w)
    out += `<rect${w.s}/>`
  }
  w.s = ''
  viewGroupAttrs(scene, w)
  out += `<g${w.s}>`
  w.s = ''
  rootFrameGroupAttrs(w)
  out += `<g${w.s}>`
  w.s = ''
  groupItemAttrs(scene.frameX ?? 0, scene.frameY ?? 0, w, scene.frameAria)
  out += `<g${w.s}>`
  const { plotW, plotH } = scenePlotSize(scene)
  w.s = ''
  frameAttrs(scene, w)
  out += `<path${w.s}/>`
  // Clip regions are registered while rendering; ids are content-addressed
  // (see svg-defs.ts) so they are deterministic and cannot collide across charts.
  const clips = new ClipCollector(sceneDefIds(scene.defs))
  const frameClipId = scene.frameClip ? clips.id(frameClipDef(scene, plotW, plotH)) : null
  if (frameClipId) {
    w.s = ''
    clipRefAttrs(frameClipId, w)
    out += `<g${w.s}>`
  } else out += '<g>'
  out += serializeNodes(childNodes(scene.items, plotW, plotH, { snaps: scene.__scales, ...(scene.__locale ? { locale: scene.__locale } : {}) }, clips), clips)
  out += '</g>'
  w.s = ''
  foregroundAttrs(w)
  out += `<path${w.s}/>`
  out += '</g></g></g>'

  // Emit defs at SVG root level (gradients + clip paths)
  if (scene.defs?.length || clips.size > 0) {
    out += '<defs>'
    for (const def of scene.defs ?? []) {
      const tag = def.kind === 'radial' ? 'radialGradient' : 'linearGradient'
      if (def.kind === 'radial') {
        w.s = ''
        radialPatternAttrs(def, w)
        out += `<pattern${w.s}>`
        w.s = ''
        radialPatternRectAttrs(def, w)
        out += `<rect${w.s}/></pattern>`
      }
      w.s = ''
      gradientAttrs(def, w)
      out += `<${tag}${w.s}>`
      for (const stop of def.colorStops) {
        w.s = ''
        stopAttrs(stop, w)
        out += `<stop${w.s}/>`
      }
      out += `</${tag}>`
    }
    for (const [id, def] of clips.defs) {
      w.s = ''
      clipIdAttrs(id, w)
      const idAttrs = w.s
      w.s = ''
      const kind = clipShapeAttrs(def, w)
      out += `<clipPath${idAttrs}><${kind}${w.s}/></clipPath>`
    }
    out += '</defs>'
  }

  out += '</svg>'
  return out
}

/**
 * A data mark (rect, symbol, line...): its container `<g>` holding one element per item (or one for the whole mark).
 * `frameW`/`frameH` is the frame of the group that contains the mark: what its `clip` clips to.
 */
function renderMark(group: SceneGroup, frameW: number, frameH: number, clips: ClipCollector): string {
  const type = group.marktype
  if (!type) return ''
  // Vega-Lite rounds bars by wrapping each bar in a clipped scope. Vega's
  // SVG renderer keeps that group structure, so reproduce it here for rect
  // marks carrying per-item corner radii.
  if (type === 'rect' && isClippedRoundedRectGroup(group)) {
    return renderClippedRoundedRects(group, clips)
  }
  const w = new StringAttrSink()
  if (!markContainerAttrs(group, w, markClipId(group, clips, frameW, frameH))) return ''
  return switchMarkup(type, group, `<g${w.s}>`)
}

function switchMarkup(type: string, group: SceneGroup, open: string): string {
  switch (type) {
    case 'line': return renderLine(group, open)
    case 'area': return renderArea(group, open)
    case 'symbol': return renderSymbols(group, open)
    case 'circle': return renderCircles(group, open)
    case 'rect': return renderRects(group, open)
    case 'rule': return renderRules(group, open)
    case 'text': return renderTexts(group, open)
    case 'trail': return renderTrail(group, open)
    case 'path': return renderPaths(group, open)
    case 'shape': return renderPaths(group, open)
    case 'image': return renderImages(group, open)
    case 'arc': return renderArcs(group, open)
    default: return ''
  }
}

/** Whether a scene node is a group (a mark's container, or a group item). */
export function isGroup(item: SceneItem): item is SceneGroup {
  return (item as SceneGroup).marktype !== undefined || Array.isArray((item as SceneGroup).items)
}

/** A leaf whose shape vega could not measure (see bound-failure.ts): vega's SVG renderers fail writing it, with the same error. */
export function failOnUnmeasured(it: SceneItem): void {
  const failed = recOf(it)._drawError
  if (failed !== undefined) throw failed
}

/** Render an anchor leaf shape (path, symbol, text, line). */
function renderLeaf(it: SceneItem, clips?: ClipCollector, wrapClip = true): string {
  failOnUnmeasured(it)
  const w = new StringAttrSink()
  // Path items
  if (it.path != null) {
    // A clipped legend symbol (clipHeight): the clip hangs on a `<g>` around the
    // path, never on the translated `<path>` itself (see leafClipId).
    const clipId = clips && wrapClip ? leafClipId(it, clips) : null
    leafPathAttrs(it, w)
    const el = `<path${w.s}/>`
    if (!clipId) return el
    w.s = ''
    clipRefAttrs(clipId, w)
    return `<g${w.s}>${el}</g>`
  }
  // Symbol items (shape path; 'circle' renders the arc form)
  if (it.shape != null && it.radius != null) {
    symbolElementAttrs(it, leafSymbolPath(it), w)
    return `<path${w.s}/>`
  }
  if (it._kind === 'text' || (it._kind === undefined && it.text != null)) return textElement(it)
  const [x1, y1, x2, y2] = leafLineEnds(it)
  itemDatumAttr(it, w)
  lineElementAttrs(x1, y1, x2, y2, it, w)
  return `<line${w.s}/>`
}

function itemsOf(group: SceneGroup): SceneItem[] {
  return group.items ?? []
}

function renderLine(group: SceneGroup, open: string): string {
  const items = itemsOf(group)
  let out = open
  const pathInfo = computeLinePath(group)
  if (pathInfo) {
    const w = new StringAttrSink()
    lineMarkAttrs(pathInfo, w)
    // a line is one element for the whole mark: its link is the first item's
    const a = items.length ? linkOpen(items[0]!) : ''
    out += `${a}<path${w.s}/>${linkClose(a)}`
  } else if (items.length) {
    // no drawable point: vega still emits the mark's one element, without a `d` (its aria-label stays)
    const w = new StringAttrSink()
    pathlessMarkAttrs('line', items[0]!, w)
    out += `<path${w.s}/>`
  }
  out += '</g>'
  return out
}

/**
 * Shared line-path geometry for the string renderer and the DOM patcher.
 * `exact` serializes full-precision coordinates (vega's canvas draws a line
 * from the unrounded numbers; only its SVG `d` is rounded to 3 decimals): the
 * canvas backend passes it, the SVG paths never do.
 */
export function computeLinePath(group: SceneGroup, exact = false): {
  path: GeneratedPath
  /** The stroke width it is drawn with (`lineStrokeWidth`). */
  sw?: number
  /** Vega styles a line from `items[0]`: its paint is the path's paint (`paintAttrs` reads it there). */
  first: SceneItem
} | null {
  const items = itemsOf(group)
  const geometry = lineGeometry(items)
  if (geometry === null) return null
  const path = exact ? geometry.exactText() : geometry.text()
  if (path === '') return null
  return { path: gen(path), sw: lineStrokeWidth(items[0]!), first: items[0]! }
}

/**
 * The width a line mark is stroked with, from its first item, as vega's renderers read it: the item's own, else none (the SVG writes no
 * `stroke-width`, the canvas strokes 1 wide). vega's 2 is the `line` config's, which the compiled encode carries (an explicit null
 * included: C396), never the renderer's.
 */
export function lineStrokeWidth(first: SceneItem): number | undefined {
  return first.strokeWidth == null ? undefined : (first.strokeWidth as number)
}

/** Shared area-path geometry for the string renderer and the DOM patcher; `exact` as for {@link computeLinePath}. */
export function computeAreaPath(group: SceneGroup, exact = false): {
  path: GeneratedPath
  /** Vega styles an area from `items[0]`: its paint is the path's paint (`paintAttrs` reads it there). */
  first: SceneItem
} | null {
  const items = itemsOf(group)
  const geometry = areaGeometry(items)
  if (geometry === null) return null
  const path = exact ? geometry.exactText() : geometry.text()
  if (path === '') return null
  return { path: gen(path), first: items[0]! }
}

function renderArea(group: SceneGroup, open: string): string {
  const info = computeAreaPath(group)
  let out = open
  if (info) {
    const w = new StringAttrSink()
    areaMarkAttrs(info, w)
    const first = itemsOf(group)[0]
    const a = first ? linkOpen(first) : ''
    out += `${a}<path${w.s}/>${linkClose(a)}`
  } else if (itemsOf(group).length) {
    const w = new StringAttrSink()
    pathlessMarkAttrs('area', itemsOf(group)[0]!, w)
    out += `<path${w.s}/>`
  }
  out += '</g>'
  return out
}

/**
 * The SVG `d` of a symbol shape at radius r: d3-path's 3-digit text (vega routes its symbols through `Path(3)`), cached per
 * shape and radius (geometry.ts). A custom shape is an SVG path scaled by r; an invalid one throws vega's "Invalid SVG path".
 */
export const symbolPath = ((shape: string | undefined, r: number) => symbolGeometry(shape, r).text()) as (shape: string | undefined, r: number) => GeneratedPath

function renderSymbols(group: SceneGroup, open: string): string {
  const links = group.hasLinks === true
  let out = open
  const w = new StringAttrSink()
  for (const it of paintOrder(itemsOf(group))) {
    // A null position (a geopoint the projection refused) renders at the
    // origin: vega emits `translate(null,null)`, which SVG treats as (0,0).
    // Vega-Lite: point marks default fill="transparent", stroke from scale or
    // default; `attr` omits a transparent fill (the SVG default for paths).
    // The strokeWidth default (2px for the point/circle/square styles) is baked
    // into the item at mark-build time; a raw vega symbol mark with a stroke but
    // no style carries no default width. Rotation: vega's symbol attr emits
    // rotateItem(item) — full-precision numbers plus the mark's rotation.
    w.s = ''
    symbolElementAttrs(it, symbolMarkPath(it), w)
    out += links ? withLink(it, `<path${w.s}/>`) : `<path${w.s}/>`
  }
  out += '</g>'
  return out
}

/** The `d` of a symbol mark item (its `size` is an area; `shape` defaults to a circle). */
export function symbolMarkPath(it: SceneItem): GeneratedPath {
  const size = (it.size as number) ?? SYMBOL_DEFAULT_SIZE
  return symbolPath(recOf(it).shape as string | undefined, Math.sqrt(size) / 2)
}

/** Circle mark: renders `<circle cx cy r>` elements (radius from `radius` or size). */
function renderCircles(group: SceneGroup, open: string): string {
  const links = group.hasLinks === true
  let out = open
  const w = new StringAttrSink()
  for (const it of paintOrder(itemsOf(group))) {
    if (it.x == null || it.y == null) continue
    w.s = ''
    circleAttrs(it, w)
    out += links ? withLink(it, `<circle${w.s}/>`) : `<circle${w.s}/>`
  }
  out += '</g>'
  return out
}

export function hasRectCorner(it: SceneItem): boolean {
  const rec = it as Record<string, unknown>
  return rec.cornerRadius !== undefined
    || rec.cornerRadiusTopLeft !== undefined || rec.cornerRadiusTopRight !== undefined
    || rec.cornerRadiusBottomLeft !== undefined || rec.cornerRadiusBottomRight !== undefined
}

/** Split a rect item into its normalized origin and positive width/height. */
export function rectGeometry(it: SceneItem): { x: number; y: number; w: number; h: number } | null {
  const w = it.width
  const h = it.height
  const x = (it.x as number | undefined) ?? 0
  const y = (it.y as number | undefined) ?? 0
  return w == null || h == null ? null : { x, y, w, h }
}

/** True for a rect mark whose rounded bars vega wraps in clipped scopes (see renderClippedRoundedRects). */
export function isClippedRoundedRectGroup(group: SceneGroup): boolean {
  return (group.items ?? []).some((it) => hasRectCorner(it as SceneItem) && (it as unknown as { clip?: boolean }).clip === true)
}

export type RoundedRectEntry =
  | { kind: 'plain'; item: SceneItem; d: GeneratedPath }
  | { kind: 'scope'; item: SceneItem; g: { x: number; y: number; w: number; h: number }; round: GeneratedPath; plain: GeneratedPath }

/**
 * vega-scenegraph's clipped rounded-rect scopes for bar corner radii, in the order vega paints the items (paint-order.ts). A 'scope' entry wraps one bar in its own clipped
 * scope (the consumer registers its clip when it emits it); a 'plain'
 * entry is a bar without corners.
 */
export function clippedRoundedRectEntries(group: SceneGroup): RoundedRectEntry[] {
  const out: RoundedRectEntry[] = []
  for (const it of paintOrder(itemsOf(group))) {
    if (it.fill == null && it.stroke == null) continue
    const g = rectGeometry(it)
    if (!g) continue
    if (!hasRectCorner(it) || (it as unknown as { clip?: boolean }).clip !== true) {
      const d = rectItemPath(it)
      if (d != null) out.push({ kind: 'plain', item: it, d })
      continue
    }
    const round = rectItemPath({ ...it, x: 0, y: 0, width: g.w, height: g.h } as SceneItem)
    if (round == null) continue
    out.push({ kind: 'scope', item: it, g, round, plain: gen(`M0,${num(g.y)}h${num(g.w)}v${num(g.h)}h${num(-g.w)}Z`) })
  }
  return out
}

function renderClippedRoundedRects(group: SceneGroup, clips: ClipCollector): string {
  const links = group.hasLinks === true
  let out = ''
  const w = new StringAttrSink()
  for (const e of clippedRoundedRectEntries(group)) {
    w.s = ''
    if (e.kind === 'plain') {
      rectPathAttrs(e.item, e.d, w, false)
      out += links ? withLink(e.item, `<path${w.s}/>`) : `<path${w.s}/>`
      continue
    }
    const clipId = clips.id({ d: e.round })
    const el = (attrs: (w: AttrSink) => void, tail = ''): string => { w.s = ''; attrs(w); return `<${tail}${w.s}` }
    const foreground = `${el(foregroundAttrs, 'path')}/>`
    out += `${el((w) => translateAttrs(e.g.x, e.g.y, w), 'g')}>`
    out += `${el((w) => backgroundPathAttrs(e.round, w), 'path')}/>`
    out += `${el((w) => clipRefAttrs(clipId, w), 'g')}>${el(scopeGroupAttrs, 'g')}>${el((w) => translateAttrs(0, -e.g.y, w), 'g')}>`
    out += `${el((w) => backgroundPathAttrs(roundedScopeBox(e.g.w), w), 'path')}/>`
    const a = group.hasLinks === true ? linkOpen(e.item) : ''
    out += `<g>${el(rectMarkContainerAttrs, 'g')}>${a}${el((w) => rectPathAttrs(e.item, e.plain, w), 'path')}/>${linkClose(a)}</g></g>`
    out += `${foreground}</g></g></g>`
    out += `${foreground}</g>`
  }
  return out
}

// --- the structure around the marks: one attribute list per element, for both SVG renderers (see the sink section) ------------

/** The root group item's container: `<g class="mark-group role-frame root" ...>`. */
export function rootFrameGroupAttrs(w: AttrSink): void {
  w.v('class', 'mark-group role-frame root')
  w.v('role', 'graphics-object')
  w.v('aria-roledescription', 'group mark container')
}
/** A group item's foreground path (vega draws it for a stroked group; empty and hidden otherwise). */
export function foregroundAttrs(w: AttrSink): void {
  w.v('class', 'foreground')
  w.v('aria-hidden', 'true')
  w.v('d', '')
  w.v('display', 'none')
}
/** A group item's background path. */
export function backgroundPathAttrs(d: GeneratedPath, w: AttrSink): void {
  w.v('class', 'background')
  w.v('aria-hidden', 'true')
  w.g('d', d)
}
/** `transform="translate(x,y)"`. */
export function translateAttrs(x: number, y: number, w: AttrSink): void {
  w.t('transform', `translate(${num(x)},${num(y)})`)
}
/** A scope group mark's container (the clipped scope vega-lite wraps a rounded bar in). */
export function scopeGroupAttrs(w: AttrSink): void {
  w.v('class', 'mark-group role-scope')
  w.v('role', 'graphics-object')
  w.v('aria-roledescription', 'group mark container')
}
/** The rect mark container inside a rounded bar's scope. */
export function rectMarkContainerAttrs(w: AttrSink): void {
  w.v('class', 'mark-rect role-mark marks')
  w.v('role', 'graphics-object')
  w.v('aria-roledescription', 'rect mark container')
}
/** The background of a rounded bar's scope: a zero-height box as wide as the bar. */
export function roundedScopeBox(width: number): GeneratedPath {
  return gen(`M0,0h${num(width)}v0h-${num(width)}Z`)
}
/** The pattern a radial gradient is wrapped in (vega: an SVG radial gradient is in bounding-box units, a canvas one circular). */
export function radialPatternAttrs(def: SceneDef, w: AttrSink): void {
  w.v('id', 'p_' + def.id)
  w.v('viewBox', '0,0,1,1')
  w.v('width', '100%')
  w.v('height', '100%')
  w.v('preserveAspectRatio', 'xMidYMid slice')
}
/** The rect of a radial gradient's pattern, painted with the gradient (its id is the spec's: written as a value, `v`). */
export function radialPatternRectAttrs(def: SceneDef, w: AttrSink): void {
  w.v('width', '1')
  w.v('height', '1')
  w.v('fill', `url(#${def.id})`)
}

function renderRects(group: SceneGroup, open: string): string {
  const links = group.hasLinks === true
  let out = open
  const w = new StringAttrSink()
  for (const it of paintOrder(itemsOf(group))) {
    if (!rectIsPainted(it)) continue
    const d = rectItemPath(it)
    if (d == null) continue
    w.s = ''
    rectPathAttrs(it, d, w)
    out += links ? withLink(it, `<path${w.s}/>`) : `<path${w.s}/>`
  }
  out += '</g>'
  return out
}

/**
 * Shared rect geometry for the string renderer and the DOM patcher.
 * Vega renders rect marks as path elements (with optional cornerRadius).
 * Never null for a rect item: an unsized one is a zero-size path (vega).
 */
export const rectItemPath = ((it: SceneItem) => rectData(it).text()) as (it: SceneItem) => GeneratedPath | null

function renderRules(group: SceneGroup, open: string): string {
  const links = group.hasLinks === true
  let out = open
  const w = new StringAttrSink()
  for (const it of paintOrder(itemsOf(group))) {
    // Vega defaults undefined x/y to 0 (scenegraph item defaults), so even
    // degenerate rules with unresolved fields render as zero-length lines at
    // the origin rather than being skipped.
    const [x, y, x2, y2] = ruleEnds(it)
    w.s = ''
    itemDatumAttr(it, w)
    lineElementAttrs(x, y, x2, y2, it, w)
    out += links ? withLink(it, `<line${w.s}/>`) : `<line${w.s}/>`
  }
  out += '</g>'
  return out
}

function renderTexts(group: SceneGroup, open: string): string {
  const links = group.hasLinks === true
  let out = open
  for (const it of paintOrder(itemsOf(group))) {
    const el = textElement(it)
    out += links ? withLink(it, el) : el
  }
  out += '</g>'
  return out
}

/**
 * One `<text>` element, exactly vega-scenegraph's text markup: first line as
 * the element content and each following line as `<tspan x="0" dy="lineHeight">`
 * (vega-scenegraph util/text.js `textLines`); a single line is a plain text node. Shared by mark text
 * and guide labels so they cannot drift.
 */
function textElement(it: SceneItem): string {
  const w = new StringAttrSink()
  const d = textAttrs(it, w)
  const open = w.s
  let inner = ''
  if (d.lines.length === 1) {
    inner = escText(d.text)
  } else {
    for (let i = 0; i < d.lines.length; i++) {
      w.s = ''
      tspanAttrs(i, d.lineHeight, w)
      inner += `<tspan${w.s}>${escText(d.lines[i]!)}</tspan>`
    }
  }
  return `<text${open}>${inner}</text>`
}

/** The attributes of a text's `i`th line: none for the first, `x="0" dy="<line height>"` for each that follows. */
export function tspanAttrs(i: number, lineHeight: number, w: AttrSink): void {
  if (i === 0) return
  w.n('x', 0)
  w.n('dy', lineHeight)
}

/**
 * The lines of a text item, as vega-scenegraph draws them: its `textLines` (bounds.ts, the one the extent is measured with), each
 * line's text as `lineText` reads it.
 */
function textLinesOf(it: SceneItem): string[] {
  const tl = textLines(it) as unknown
  return (Array.isArray(tl) ? tl : [tl]).map(lineText)
}

/** vega-scenegraph `textAlign`: left/center/right -> start/middle/end; anything else is `start`. */
export function svgTextAnchor(align: unknown): 'start' | 'middle' | 'end' {
  return align === 'center' ? 'middle' : align === 'right' ? 'end' : 'start'
}

/**
 * Shared text geometry for the string renderer, the DOM patcher and the canvas
 * painter, following vega-scenegraph's text mark (`marks/text.js` attr):
 *
 *   unrotated: transform = translate(x + dx, y + dy + baselineOffset)
 *   rotated:   transform = translate(x, y) rotate(angle) [translate(dx, dy + baselineOffset)]
 *
 * plus text-anchor (`start` unless align is center/right) and the always-present
 * font attributes (SVGStringRenderer `style()`: font-family defaults to
 * sans-serif, font-size to 11px). An item with no text has the description of an empty line (vega measures and draws it so).
 */
export function textItemDesc(it: SceneItem): {
  /** SVG `transform` attribute value (numbers and constants, and the angle as written when it is a word: `wordAngle`). */
  transform: string
  /** Resolved font size (vega default 11). */
  fontSize: number
  text: string
  /** Rendered lines after split/truncate; length > 1 means tspans follow. */
  lines: string[]
  lineHeight: number
  /** Canvas placement: translate target, then the in-frame offset (after rotate). */
  px: number
  py: number
  ox: number
  oy: number
  angle: number
} {
  const rec = it as Record<string, unknown>
  const fontSize = vegaFontSize(it)
  // vega writes the angle as it is (`rotate(` + angle + `)` whenever it is truthy), so a word is a word in the
  // document; the geometry (canvas, hit testing, bounds) reads the number it coerces to
  const angleRaw = it.angle as unknown
  const angle = +(angleRaw as number) || 0
  const dx = +(rec.dx as number) || 0
  const dy = (+(rec.dy as number) || 0) + baselineOffset(it)
  const [x, y] = textAnchor(it)
  const lines = textLinesOf(it).map((l) => truncateToLimit(it, l))
  const lineHeight = rec.lineHeight != null ? (rec.lineHeight as number) : fontSize + 2
  let transform: string
  let px: number, py: number, ox: number, oy: number
  if (angleRaw) {
    transform = `translate(${num(x)},${num(y)}) rotate(${angleText(angleRaw)})${dx || dy ? ` translate(${num(dx)},${num(dy)})` : ''}`
    px = x; py = y; ox = dx; oy = dy
  } else {
    transform = gen(`translate(${num(x + dx)},${num(y + dy)})`)
    px = x + dx; py = y + dy; ox = 0; oy = 0
  }
  return { transform, fontSize, text: lines[0]!, lines, lineHeight, px, py, ox, oy, angle }
}

function renderPaths(group: SceneGroup, open: string): string {
  const links = group.hasLinks === true
  let out = open
  const w = new StringAttrSink()
  for (const it of paintOrder(itemsOf(group))) {
    // (an item whose path is empty is still a `<path>`, with no `d`: vega draws one element per item)
    // Position the path at its item x/y (vega renders path marks with a
    // translate transform; items whose path already encodes absolute
    // coordinates (e.g. geoshape output) have x=y=0 and emit no transform).
    w.s = ''
    pathItemAttrs(it, w, group.marktype)
    out += links ? withLink(it, `<path${w.s}/>`) : `<path${w.s}/>`
  }
  out += '</g>'
  return out
}

/**
 * Trail mark: a line whose width varies along its length (per-item `size`).
 * Vega renders the trail as a single tapered polygon path (per pair of
 * consecutive points a closed segment: two perpendicular edge offsets plus
 * semicircular arcs around each endpoint), stroked with the first item's
 * stroke/strokeWidth. This mirrors vega's trail shape algorithm (d3-trail).
 */
function renderTrail(group: SceneGroup, open: string): string {
  const links = group.hasLinks === true
  let out = open
  const items = itemsOf(group)
  if (items.length > 1) {
    const d = trailPath(items)
    if (d) {
      const first = items[0]!
      const w = new StringAttrSink()
      trailAttrs(d, first, w)
      out += links ? withLink(first, `<path${w.s}/>`) : `<path${w.s}/>`
    }
  }
  out += '</g>'
  return out
}

/** The path of a trail: one capsule per segment of a run of items, at full precision (the mark's cached geometry). */
export function trailPath(items: SceneItem[]): GeneratedPath {
  return gen(trailGeometry(items)?.text() ?? '')
}

function renderImages(group: SceneGroup, open: string): string {
  const links = group.hasLinks === true
  let out = open
  const w = new StringAttrSink()
  for (const it of paintOrder(itemsOf(group))) {
    if ((it as { urlDenied?: boolean }).urlDenied) continue
    w.s = ''
    imageAttrs(it, w)
    out += links ? withLink(it, `<image${w.s}/>`) : `<image${w.s}/>`
  }
  out += '</g>'
  return out
}

/**
 * vega image mark geometry (marks/image.js): the box is offset by the item's
 * align (center/right) and baseline (middle/bottom); an absent width/height is
 * 0 (the loaded bitmap's natural size is not known here).
 */
const IMAGE_PIXELATED = ['image-rendering: optimizeSpeed;', 'image-rendering: pixelated;'] as const

export function imageDesc(it: SceneItem): { x: number; y: number; w: number; h: number; smooth: boolean } {
  return { ...imageBox(it), smooth: (it as Record<string, unknown>).smooth !== false }
}

function renderArcs(group: SceneGroup, open: string): string {
  const links = group.hasLinks === true
  let out = open
  const w = new StringAttrSink()
  for (const it of paintOrder(itemsOf(group))) {
    w.s = ''
    arcItemAttrs(it, w)
    out += links ? withLink(it, `<path${w.s}/>`) : `<path${w.s}/>`
  }
  out += '</g>'
  return out
}

// --- annular sectors ---------------------------------------------------------
//
// An arc item is a sector of a ring about (0, 0): between two radii, from one angle to another (angles run clockwise
// from twelve o'clock), optionally with a gap `pad` between neighbours and rounded corners. The outline is traced on
// any {@link ArcSink}: the SVG path writer, a canvas context or the bounds pen, so all three draw the same shape.
//
// What the output depends on, and so cannot change: the thresholds below, the clamped inverse trig functions, the
// order of the floating-point operations (they decide the printed digits and which side of a threshold a sector
// falls), and the sequence of sink calls (a canvas replays them). The decomposition into stages is free.

const SECTOR_EPS = 1e-12
const QUARTER_TURN = Math.PI / 2
const FULL_TURN = 2 * Math.PI

/** `Math.acos`, but an argument that rounding pushed past 1 or -1 gives 0 or pi instead of NaN. */
const arccos = (x: number): number => (x > 1 ? 0 : x < -1 ? Math.PI : Math.acos(x))
/** `Math.asin`, but an argument beyond 1 or -1 gives a quarter turn either way instead of NaN. */
const arcsin = (x: number): number => (x >= 1 ? QUARTER_TURN : x <= -1 ? -QUARTER_TURN : Math.asin(x))

/** The drawing surface a sector is traced on: a path writer, a canvas 2D context or a bounds pen. */
export interface ArcSink {
  moveTo(x: number, y: number): void
  lineTo(x: number, y: number): void
  arc(x: number, y: number, r: number, a0: number, a1: number, ccw?: boolean): void
  closePath(): void
}

/**
 * A rounded corner of a sector: the circle that is tangent to a radial edge and to the ring the edge ends on. `edge` and
 * `ring` are the vectors from its centre to the two points of tangency.
 */
interface Fillet { cx: number; cy: number; edgeX: number; edgeY: number; ringX: number; ringY: number }
// (two records, reused: a sector with rounded corners needs four fillets, and a pie of thousands of sectors would otherwise
// allocate that many objects per paint and per measure. They are read before the next sector starts.)
const FILLET_A: Fillet = { cx: 0, cy: 0, edgeX: 0, edgeY: 0, ringX: 0, ringY: 0 }
const FILLET_B: Fillet = { cx: 0, cy: 0, edgeX: 0, edgeY: 0, ringX: 0, ringY: 0 }

/**
 * The corner circle of radius |rad| on the radial edge running from (ax, ay) to (bx, by), inside the ring of radius `ringR`.
 * The sign of `rad` picks the side of the edge together with the winding (a corner on the inner ring takes a negative one).
 * The centre lies where the edge, pushed sideways by the radius, meets the circle of radius `ringR - rad`; of the two such
 * points the one nearer the middle of the pushed edge is the centre.
 */
function fillet(out: Fillet, ax: number, ay: number, bx: number, by: number, ringR: number, rad: number, cw: boolean): Fillet {
  const ex = ax - bx
  const ey = ay - by
  const push = (cw ? rad : -rad) / Math.sqrt(ex * ex + ey * ey)
  const px = push * ey
  const py = -push * ex
  const x1 = ax + px
  const y1 = ay + py
  const x2 = bx + px
  const y2 = by + py
  const mx = (x1 + x2) / 2
  const my = (y1 + y2) / 2
  const dx = x2 - x1
  const dy = y2 - y1
  const len2 = dx * dx + dy * dy
  const reach = ringR - rad
  const cross = x1 * y2 - x2 * y1
  const half = (dy < 0 ? -1 : 1) * Math.sqrt(Math.max(0, reach * reach * len2 - cross * cross))
  let cx = (cross * dy - dx * half) / len2
  let cy = (-cross * dx - dy * half) / len2
  const otherX = (cross * dy + dx * half) / len2
  const otherY = (-cross * dx + dy * half) / len2
  const nearX = cx - mx
  const nearY = cy - my
  const farX = otherX - mx
  const farY = otherY - my
  if (nearX * nearX + nearY * nearY > farX * farX + farY * farY) { cx = otherX; cy = otherY }
  out.cx = cx
  out.cy = cy
  out.edgeX = -px
  out.edgeY = -py
  out.ringX = cx * (ringR / reach - 1)
  out.ringY = cy * (ringR / reach - 1)
  return out
}

/** Where the line through (x0, y0) and (x1, y1) crosses the one through (x2, y2) and (x3, y3); `meet.ok` is false when they are parallel enough to call it never. */
const meet = { ok: false, x: 0, y: 0 }
function meetLines(x0: number, y0: number, x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): void {
  const ux = x1 - x0
  const uy = y1 - y0
  const vx = x3 - x2
  const vy = y3 - y2
  const t = vy * ux - vx * uy
  meet.ok = !(t * t < SECTOR_EPS)
  if (!meet.ok) return
  const s = (vx * (y0 - y2) - vy * (x0 - x2)) / t
  meet.x = x0 + s * ux
  meet.y = y0 + s * uy
}

/**
 * One rounded side of a sector: its two corners, and the ring between them unless they have merged (`merged`, when the
 * corner radius had to shrink to fit). The outer side starts a subpath; the inner side continues the outline.
 */
function roundedSide(sink: ArcSink, a: Fillet, b: Fillet, rad: number, merged: boolean, ringR: number, cw: boolean, outer: boolean): void {
  const startX = a.cx + a.edgeX
  const startY = a.cy + a.edgeY
  if (outer) sink.moveTo(startX, startY)
  else sink.lineTo(startX, startY)
  if (merged) {
    sink.arc(a.cx, a.cy, rad, Math.atan2(a.edgeY, a.edgeX), Math.atan2(b.edgeY, b.edgeX), !cw)
    return
  }
  sink.arc(a.cx, a.cy, rad, Math.atan2(a.edgeY, a.edgeX), Math.atan2(a.ringY, a.ringX), !cw)
  sink.arc(0, 0, ringR, Math.atan2(a.cy + a.ringY, a.cx + a.ringX), Math.atan2(b.cy + b.ringY, b.cx + b.ringX), outer ? !cw : cw)
  sink.arc(b.cx, b.cy, rad, Math.atan2(b.ringY, b.ringX), Math.atan2(b.edgeY, b.edgeX), !cw)
}

/**
 * The outline of a sector on `sink`. Radii may come in either order; a sector narrower than a trillionth of a
 * radian collapses to a line, an outer radius under that is a point, and a turn or more is a disc or a ring.
 * `padAngle` is the gap kept between neighbouring sectors, measured at the radius sqrt(inner^2 + outer^2); each radial
 * edge moves in by the angle that leaves it. `cornerRadius` is capped at half the band, and at what the sector's
 * angle leaves room for.
 */
export function arcInto(sink: ArcSink, outerRadius: number, innerRadius: number, startAngle: number, endAngle: number, cornerRadius = 0, padAngle = 0): void {
  let ro = outerRadius
  let ri = innerRadius
  if (ro < ri) { ro = innerRadius; ri = outerRadius }
  const a0 = startAngle - QUARTER_TURN
  const a1 = endAngle - QUARTER_TURN
  const span = Math.abs(a1 - a0)
  const cw = a1 > a0
  if (!(ro > SECTOR_EPS)) sink.moveTo(0, 0)
  else if (span > FULL_TURN - SECTOR_EPS) {
    sink.moveTo(ro * Math.cos(a0), ro * Math.sin(a0))
    sink.arc(0, 0, ro, a0, a1, !cw)
    if (ri > SECTOR_EPS) {
      sink.moveTo(ri * Math.cos(a1), ri * Math.sin(a1))
      sink.arc(0, 0, ri, a1, a0, cw)
    }
  } else traceSector(sink, ro, ri, a0, a1, span, cw, cornerRadius, padAngle)
  sink.closePath()
}

function traceSector(sink: ArcSink, ro: number, ri: number, a0: number, a1: number, span: number, cw: boolean, cornerRadius: number, padAngle: number): void {
  // the angles each ring runs between, and how much of the sweep is left on it, once the gap is taken off both ends
  let outerFrom = a0
  let outerTo = a1
  let innerFrom = a0
  let innerTo = a1
  let outerSweep = span
  let innerSweep = span
  const halfGap = padAngle / 2
  const gapRadius = halfGap > SECTOR_EPS ? Math.sqrt(ri * ri + ro * ro) : 0
  const limit = Math.min(Math.abs(ro - ri) / 2, cornerRadius)
  if (gapRadius > SECTOR_EPS) {
    const innerCut = arcsin((gapRadius / ri) * Math.sin(halfGap))
    const outerCut = arcsin((gapRadius / ro) * Math.sin(halfGap))
    const dir = cw ? 1 : -1
    if ((innerSweep -= innerCut * 2) > SECTOR_EPS) { const t = innerCut * dir; innerFrom += t; innerTo -= t }
    else { innerSweep = 0; innerFrom = innerTo = (a0 + a1) / 2 }
    if ((outerSweep -= outerCut * 2) > SECTOR_EPS) { const t = outerCut * dir; outerFrom += t; outerTo -= t }
    else { outerSweep = 0; outerFrom = outerTo = (a0 + a1) / 2 }
  }
  // the four corners of the outline: the outer and inner ring at the start and at the end
  const osx = ro * Math.cos(outerFrom)
  const osy = ro * Math.sin(outerFrom)
  const iex = ri * Math.cos(innerTo)
  const iey = ri * Math.sin(innerTo)
  let oex = 0
  let oey = 0
  let isx = 0
  let isy = 0
  // the corner radius each ring can take
  let outerCorner = limit
  let innerCorner = limit
  if (limit > SECTOR_EPS) {
    oex = ro * Math.cos(outerTo)
    oey = ro * Math.sin(outerTo)
    isx = ri * Math.cos(innerFrom)
    isy = ri * Math.sin(innerFrom)
    // a narrow sector has less room: the corners are capped where the two radial edges would cross
    if (span < Math.PI) {
      meetLines(osx, osy, isx, isy, oex, oey, iex, iey)
      if (meet.ok) {
        const ux = osx - meet.x
        const uy = osy - meet.y
        const vx = oex - meet.x
        const vy = oey - meet.y
        const k = 1 / Math.sin(arccos((ux * vx + uy * vy) / (Math.sqrt(ux * ux + uy * uy) * Math.sqrt(vx * vx + vy * vy))) / 2)
        const apexDistance = Math.sqrt(meet.x * meet.x + meet.y * meet.y)
        innerCorner = Math.min(limit, (ri - apexDistance) / (k - 1))
        outerCorner = Math.min(limit, (ro - apexDistance) / (k + 1))
      } else {
        innerCorner = outerCorner = 0
      }
    }
  }
  // the outer side
  if (!(outerSweep > SECTOR_EPS)) sink.moveTo(osx, osy)
  else if (outerCorner > SECTOR_EPS) {
    roundedSide(sink, fillet(FILLET_A, isx, isy, osx, osy, ro, outerCorner, cw), fillet(FILLET_B, oex, oey, iex, iey, ro, outerCorner, cw), outerCorner, outerCorner < limit, ro, cw, true)
  } else {
    sink.moveTo(osx, osy)
    sink.arc(0, 0, ro, outerFrom, outerTo, !cw)
  }
  // the inner side, back to where the outline began
  if (!(ri > SECTOR_EPS) || !(innerSweep > SECTOR_EPS)) sink.lineTo(iex, iey)
  else if (innerCorner > SECTOR_EPS) {
    roundedSide(sink, fillet(FILLET_A, iex, iey, oex, oey, ri, -innerCorner, cw), fillet(FILLET_B, osx, osy, isx, isy, ri, -innerCorner, cw), innerCorner, innerCorner < limit, ri, cw, false)
  } else sink.arc(0, 0, ri, innerTo, innerFrom, cw)
}

/** The path text of a sector (see {@link arcInto}), rounded to `digits` decimals (`null` for none). */
export function arcPath(outerRadius: number, innerRadius: number, startAngle: number, endAngle: number, cornerRadius = 0, padAngle = 0, digits: number | null = 3): GeneratedPath {
  const writer = new ArcPathWriter(digits)
  arcInto(writer, outerRadius, innerRadius, startAngle, endAngle, cornerRadius, padAngle)
  return gen(writer.d)
}

/** An arc item's sector traced from its six numbers (`arcNumbers`). */
const traceArc = (sink: ArcSink, n: Float64Array): void => arcInto(sink, n[0]!, n[1]!, n[2]!, n[3]!, n[4]!, n[5]!)

/**
 * An arc item's cached geometry: its sector about the origin (the item's position is the caller's to apply) -- the outline the
 * canvas, the bounds pen and the label painter replay, its 3-digit text, segments and polygons.
 */
export const itemArcGeometry = (it: SceneItem): ReturnType<typeof arcGeometry> => arcGeometry(it, traceArc)

/** The path text of an arc item's sector (see {@link itemArcGeometry}), rounded to `digits` decimals (`null` for none). */
export function itemArcPath(it: SceneItem, digits: number | null = 3): GeneratedPath {
  if (digits === 3) return gen(itemArcGeometry(it).text())
  const rec = it as Record<string, unknown>
  return arcPath(+(it.outerRadius as number || 0), +(it.innerRadius as number || 0), +(it.startAngle as number || 0), +(it.endAngle as number || 0), +(rec.cornerRadius as number || 0), +(rec.padAngle as number || 0), digits)
}

// --- the one SVG attribute/text writer --------------------------------------
//
// Every value the string renderer writes into the document goes through the
// functions below: `num`/`num3` for numbers (anything that is not a
// number is coerced with `Number`, so a string can never survive into a
// coordinate), `escAttr` for attribute values (including path data) and
// `escText` for text content. Nothing else may interpolate a non-constant into
// markup; `svg-escaping.test.ts` enforces that over every mark and channel.

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\t': '&#x9;', '\n': '&#xA;', '\r': '&#xD;' }
// Alternatives, in order: markup characters (attributes add the whitespace
// controls: vega-scenegraph's `attrText` set); characters XML 1.0 cannot carry
// at all; a valid surrogate pair (matched so it is left alone); a lone surrogate.
const TEXT_RE = /[&<>"]|[\0-\b\v\f\x0E-\x1F\uFFFE\uFFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g
const ATTR_RE = /[&<>"\t\n\r]|[\0-\b\v\f\x0E-\x1F\uFFFE\uFFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g

/**
 * Escape for a text node or, with `attribute`, an attribute value. Characters
 * XML 1.0 cannot represent, and lone surrogates, become U+FFFD. One regex pass,
 * no lookbehind (older Safari).
 */
function escapeXml(s: string, attribute: boolean): string {
  return s.replace(attribute ? ATTR_RE : TEXT_RE, (c) => ESCAPES[c] ?? (c.length > 1 ? c : '\uFFFD'))
}

/**
 * True when `s` has anything `escapeXml` would rewrite. A plain charCode scan:
 * for the short strings a chart writes (colours, numbers) it is several times
 * cheaper than running the replace regex on every attribute of every item.
 */
function needsEscape(s: string, attribute: boolean): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c > 62) {
      if (c >= 0xD800 && (c <= 0xDFFF || c >= 0xFFFE)) return true
    } else if (c < 32) {
      if (attribute || (c !== 9 && c !== 10 && c !== 13)) return true
    } else if (c === 34 || c === 38 || c === 60 || c === 62) return true
  }
  return false
}

/** Text-node escaping. */
const escText = (s: string): string => (needsEscape(s, false) ? escapeXml(s, false) : s)

/** Attribute-value escaping; accepts any value and stringifies it first. */
function escAttr(value: unknown): string {
  const s = String(value)
  return needsEscape(s, true) ? escapeXml(s, true) : s
}

// --- per-element attribute lists: the single source ----------
//
// The string renderer and the DOM descriptor builder (dom.ts) both obtain every
// element's attributes from the functions below, each writing into an
// `AttrSink`. The string renderer supplies a sink that appends escaped
// ` name="value"` text; the DOM builder supplies one that collects
// `[name, value]` pairs. There is one list per element, so the two renderers
// cannot drift, and the value rules (`attr`'s conventions, number formatting,
// escaping on the string side) live in the sinks, not at each call site.
//
// The paint of EVERY element goes through `paintAttrs` below: vega-scenegraph's
// `stylesAttr` list, written once, in vega's order. A paint property therefore
// cannot be dropped by one mark kind or one renderer only.

export interface AttrSink {
  /** Paint/presentation attribute with vega's SVG-renderer conventions (see `attr`), its text vetted (`writtenText`). */
  a(name: string, value: unknown): void
  /** Any non-nullish value, stringified verbatim (the string sink escapes it), its text vetted (`writtenText`). */
  v(name: string, value: unknown): void
  /**
   * A URL attribute (`xlink:href`): the value is what `outputUrl` makes of it under the policy of the scene being written. A link
   * that is refused writes nothing; an image writes `''` (vega's href for an image it has no url of), so nothing is requested.
   */
  u(name: string, kind: OutputUrlKind, value: unknown): void
  /**
   * A string the caller assembled from `num()` output and constant text only
   * (transforms, ids, class lists): it cannot contain markup-significant
   * characters, so the string sink writes it without the escaping scan.
   */
  t(name: string, value: string): void
  /** A number, formatted with `num`; nullish is skipped. */
  n(name: string, value: number | null | undefined): void
  /** Generated path data (see `GeneratedPath`): written without the escaping scan. */
  g(name: string, value: GeneratedPath): void
}

// --- the attribute sink: every attribute value both SVG renderers write from a scene passes `writtenText` ---------------
//
// The two sinks below are the one place the SVG renderers turn a scene's values into attribute text (the DOM patcher sets
// exactly the pairs `PairAttrSink` collects; the string renderer writes exactly what `StringAttrSink` appends). So the URL
// rules are applied here, by attribute, whatever the channel or code path that put the value on the scene:
//  - a URL attribute (`xlink:href`, `href`, `src`) holds only what `outputUrl` permits under the scene's policy (a `v`/`a`
//    write is vetted as a link, the strictest kind; an image's own write says it is one, `u`);
//  - any other attribute whose text could name another document in a CSS `url()` (a presentation attribute is CSS) never
//    does: a paint keeps what `paintText` keeps of it, anything else is dropped, as a browser drops an invalid value. Text-only
//    attributes (ARIA, `data-*`, `role`, `class`, `id`) are text, never fetched, and kept as they are.
// `t`, `n` and `g` take generated text only (numbers, constant words, ids the renderer made), which can hold no URL.

/** The attributes whose value is a URL the browser follows or loads. */
export function isUrlAttr(name: string): boolean {
  return name === 'xlink:href' || name === 'href' || name === 'src'
}

/** Attributes that are text to the browser, never CSS and never a URL: what they hold is kept as it is. */
export function isTextAttr(name: string): boolean {
  return name.startsWith('aria-') || name.startsWith('data-') || name === 'role' || name === 'class' || name === 'id'
}

/** The text an attribute is written with (before escaping), or null for none: see the section comment. */
export function writtenText(name: string, text: string): string | null {
  if (isUrlAttr(name)) return outputUrl('link', text, outputPolicy())
  if (canNameNoUrl(text) || isTextAttr(name)) return text
  if (name === 'fill' || name === 'stroke') return paintText(text)
  return namesOtherDocument(text) ? null : text
}

/** The text a URL attribute is written with, or null for none (see `AttrSink.u`). */
function urlText(kind: OutputUrlKind, value: unknown): string | null {
  const x = outputUrl(kind, value, outputPolicy())
  return x !== null ? x : kind === 'image' ? '' : null
}

/** A list value's text: numbers formatted, anything else as its string. */
const listText = (values: readonly unknown[]): string => values.map((v) => (typeof v === 'number' ? num(v) : String(v))).join(',')

const isPrimitive = (v: unknown): boolean => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'

/**
 * The text vega-scenegraph 5.3.3 writes an attribute value as (`svgValue`), or null for no attribute: a string, a number or a boolean
 * as its text; a list of those joined by commas; an object only when its own properties are all data holding such values and it has
 * a `toString` of its own (a Date), as what that returns. Anything else (an object literal, a function, a list holding an object)
 * writes nothing.
 */
export function svgValueText(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (typeof value === 'number') return num(value)
  if (typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.every(isPrimitive) ? listText(value) : null
  if (!value || typeof value !== 'object') return null
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === 'symbol') return null
    const d = Object.getOwnPropertyDescriptor(value, key)!
    if (!('value' in d) || !isPrimitive(d.value)) return null
  }
  const toText = (value as { toString?: unknown }).toString
  if (typeof toText !== 'function' || toText === Object.prototype.toString) return null
  try {
    const text = (toText as () => unknown).call(value)
    return typeof text === 'string' ? text : null
  } catch {
    return null
  }
}

/** Sink producing the serialized attribute text of the string renderer. */
export class StringAttrSink implements AttrSink {
  s = ''
  a(name: string, value: unknown): void {
    if (value == null || value === 'transparent') return
    // a number is written as is, a paint's too (`fill="0.43"`): vega's SVG renderer does not reinterpret it
    if (typeof value === 'number') { this.s += ` ${name}="${num(value)}"`; return }
    const text = svgValueText(value)
    const x = text === null ? null : writtenText(name, text)
    if (x !== null) this.s += ` ${name}="${escAttr(x)}"`
  }
  v(name: string, value: unknown): void {
    const text = svgValueText(value)
    const x = text === null ? null : writtenText(name, text)
    if (x !== null) this.s += ` ${name}="${escAttr(x)}"`
  }
  u(name: string, kind: OutputUrlKind, value: unknown): void {
    const x = urlText(kind, value)
    if (x !== null) this.s += ` ${name}="${escAttr(x)}"`
  }
  t(name: string, value: string): void { this.s += ` ${name}="${value}"` }
  n(name: string, value: number | null | undefined): void { if (value != null) this.s += ` ${name}="${num(value)}"` }
  g(name: string, value: GeneratedPath): void { this.s += ` ${name}="${genD(value)}"` }
}

/** The value `attr(name, value)` would write, or null when it writes nothing (before the sink's vetting). */
function attrValue(value: unknown): string | null {
  if (value == null || value === 'transparent') return null
  return svgValueText(value)
}

/** Sink collecting `[name, value]` pairs for the DOM descriptor builder. */
export class PairAttrSink implements AttrSink {
  out: Array<[string, string]> = []
  a(name: string, value: unknown): void {
    if (value == null || value === 'transparent') return
    if (typeof value === 'number') { this.out.push([name, num(value)]); return }
    const text = svgValueText(value)
    const x = text === null ? null : writtenText(name, text)
    if (x !== null) this.out.push([name, x])
  }
  v(name: string, value: unknown): void {
    const text = svgValueText(value)
    const x = text === null ? null : writtenText(name, text)
    if (x !== null) this.out.push([name, x])
  }
  u(name: string, kind: OutputUrlKind, value: unknown): void {
    const x = urlText(kind, value)
    if (x !== null) this.out.push([name, x])
  }
  t(name: string, value: string): void { this.out.push([name, value]) }
  n(name: string, value: number | null | undefined): void { if (value != null) this.out.push([name, num(value)]) }
  g(name: string, value: GeneratedPath): void { this.out.push([name, genD(value)]) }
}

const recOf = (it: SceneItem): Record<string, unknown> => it as Record<string, unknown>

/**
 * The link a mark item sits in (vega-scenegraph SVGStringRenderer `href` /
 * `process`: an item with a truthy `href` is wrapped in `<a xlink:href>`), or
 * null. The value is sanitized here, in the one place both renderers read it.
 */
export function itemHref(it: SceneItem): string | null {
  const h = recOf(it).href
  // (only a link that is text: vega-scenegraph 5.3.3)
  return h && typeof h === 'string' ? outputUrl('link', h, outputPolicy()) : null
}

/** The `<a>` element's attributes. */
export function linkAttrs(href: string, w: AttrSink): void {
  w.u('xlink:href', 'link', href)
}

/** `<a xlink:href="...">` for a hyperlinked item, else ''. Pair with {@link linkClose}. */
function linkOpen(it: SceneItem): string {
  const href = itemHref(it)
  if (href == null) return ''
  const w = new StringAttrSink()
  linkAttrs(href, w)
  return `<a${w.s}>`
}
const linkClose = (open: string): string => (open ? '</a>' : '')
/** `el` inside the item's link when it has one (the common, linkless case adds nothing but a property read). */
function withLink(it: SceneItem, el: string): string {
  if (!recOf(it).href) return el
  const open = linkOpen(it)
  return open ? open + el + '</a>' : el
}

/** `data-datum`, stamped by `stampDatumAttrs` so events can recover the datum. */
export function itemDatumAttr(it: SceneItem, w: AttrSink): void {
  const v = (it as unknown as { dataDatum?: string }).dataDatum
  if (v) w.v('data-datum', v)
}

/** An angle as vega concatenates it into `rotate(...)`: a number as its digits, anything else as its string (see `wordAngle`). */
function angleText(a: unknown): string {
  return typeof a === 'number' ? num(a) : String(a)
}

/**
 * Whether an item's `transform` (one of the texts below) holds a word of the item's own: its angle is given and is not a number.
 * Such a transform is written as a value like any other (`v`: the string sink escapes it, the DOM sets it as it is -- the same
 * attribute value either way); any other holds only numbers and constant words, generated text (`t`).
 */
export function wordAngle(it: SceneItem): boolean {
  const a = it.angle as unknown
  return !!a && typeof a !== 'number'
}

/**
 * vega-scenegraph util/svg/transform.js: `rotateItem` = translate(x||0, y||0)
 * [rotate(angle)]; `transformItem` adds scale(scaleX||1, scaleY||1) when either
 * scale is truthy. Every mark kind uses the one of these its vega mark uses. Written with `t`, or `v` when the angle is a word (`wordAngle`).
 */
export function rotateItemTransform(it: SceneItem): string {
  const a = it.angle
  return `translate(${num(it.x || 0)},${num(it.y || 0)})${a ? ` rotate(${angleText(a)})` : ''}`
}
export function transformItemTransform(it: SceneItem): string {
  const rec = recOf(it)
  return rotateItemTransform(it) + (rec.scaleX || rec.scaleY ? ` scale(${num((rec.scaleX as number) || 1)},${num((rec.scaleY as number) || 1)})` : '')
}
/** vega path mark: a non-unit scale keeps the stroke width (`vector-effect`). */
export function pathVectorEffect(it: SceneItem): boolean {
  const rec = recOf(it)
  return ((rec.scaleX as number) || 1) !== 1 || ((rec.scaleY as number) || 1) !== 1
}

/**
 * A fill or stroke as it is written: a gradient object is the reference to its definition; a text never references
 * another document (paint-url.ts: such a `url()` draws its fallback, or nothing, and a text with one elsewhere is no
 * paint; null writes no attribute). The common colour is written without the check (`canNameNoUrl`).
 */
function paintOf(v: unknown): unknown {
  // (a text is checked by the sink, `writtenText`, as every attribute's is)
  if (typeof v === 'string') return v
  return typeof v === 'object' && v !== null && isGradientPaint(v) ? gradientRef(v) : checkedPaint(v)
}

/** A paint value that is not a gradient, as `paintOf` writes it (the text a list or an object is written as, checked). */
function checkedPaint(v: unknown): unknown {
  if (typeof v === 'string') return paintText(v)
  if (typeof v !== 'object' || v === null) return v
  const text = attrValue(v)
  if (text === null) return null
  const out = paintText(text)
  return out === text ? v : out
}

/**
 * vega-scenegraph's `stylesAttr` (util/svg/styles.js): the item property ->
 * presentation attribute list that EVERY mark's SVG output goes through
 * (SVGStringRenderer `style()`), in vega's order: fill, fillOpacity,
 * stroke, strokeOpacity, strokeWidth, strokeCap (stroke-linecap), strokeJoin
 * (stroke-linejoin), strokeDash (stroke-dasharray), strokeDashOffset,
 * strokeMiterLimit, opacity, then the blend style.
 *
 * The reads are written out one by one on purpose: a loop over a table reads
 * `item[prop]` with a computed key, a megamorphic load that cost the string
 * renderer ~2x at 10k symbols; named reads stay monomorphic.
 *
 * `styles` are extra CSS declarations that precede the blend (an image mark's
 * `image-rendering`); `strokeWidth` replaces the item's own (a line's default 2).
 */
export function paintAttrs(it: SceneItem, w: AttrSink, styles?: readonly string[], strokeWidth?: number): void {
  // `!= null` before each call: most properties of most items are absent, and the
  // string renderer is dominated by exactly these checks at 10k+ marks.
  let v: unknown
  if ((v = it.fill) != null) w.a('fill', paintOf(v))
  if ((v = it.fillOpacity) != null) w.a('fill-opacity', v)
  if ((v = it.stroke) != null) w.a('stroke', paintOf(v))
  if ((v = it.strokeOpacity) != null) w.a('stroke-opacity', v)
  if ((v = strokeWidth ?? it.strokeWidth) != null) w.a('stroke-width', v)
  if ((v = it.strokeCap) != null) w.a('stroke-linecap', v)
  if ((v = it.strokeJoin) != null) w.a('stroke-linejoin', v)
  if ((v = it.strokeDash) != null) w.a('stroke-dasharray', v)
  if ((v = it.strokeDashOffset) != null) w.a('stroke-dashoffset', v)
  if ((v = it.strokeMiterLimit) != null) w.a('stroke-miterlimit', v)
  if ((v = it.opacity) != null) w.a('opacity', v)
  // a transparent fill that has to take the pointer (an interactive mark; see runtime.ts `_hit`)
  if (recOf(it)._hit === true) w.v('pointer-events', 'visible')
  // vega: stylesCss.blend -> style="mix-blend-mode: <blend>;" (after any mark styles). Only a keyword of the
  // property is written: anything else could add declarations of its own to the style (blend-mode.ts).
  // (the common keyword is checked here: a call per item measurably slowed a mark of 20k blended items)
  const b = it.blend
  const blend = b == null ? null : typeof b === 'string' && BLEND_MODES.has(b) ? b : blendMode(b)
  if (styles !== undefined) w.v('style', styles.join(' ') + (blend !== null ? ` mix-blend-mode: ${blend};` : ''))
  else if (blend !== null) w.v('style', `mix-blend-mode: ${blend};`)
}

/**
 * Whether a fill or stroke paints anything: vega's canvas paints a paint only when it is truthy, and `transparent` is no paint
 * in any renderer (the SVG ones leave it out, under the view's `fill="none"`). The one test every painter makes.
 */
export function isPaint(v: unknown): boolean {
  return v != null && v !== false && v !== '' && v !== 'transparent'
}

/**
 * Whether items painted like `it` may be drawn as ONE path (canvas symbol runs, the SVG renderer's `denseMarks` batches) with the
 * pixels of one path per item. One path composites once where its pieces overlap, and paints all of its fill before any of its
 * stroke; so only an item that is opaque (no `opacity`, `fillOpacity` or `strokeOpacity` below 1), unblended, and paints a fill or
 * a stroke but not both draws the same either way.
 */
export function batchablePaint(it: SceneItem): boolean {
  return (it.opacity == null || it.opacity === 1)
    && (it.fillOpacity == null || it.fillOpacity === 1)
    && (it.strokeOpacity == null || it.strokeOpacity === 1)
    && it.blend == null
    && !(isPaint(it.fill) && isPaint(it.stroke))
}

/** True when two items paint identically (every `paintAttrs` property, and blend). */
export function samePaint(a: SceneItem, b: SceneItem): boolean {
  return same(a.fill, b.fill) && same(a.fillOpacity, b.fillOpacity) && same(a.stroke, b.stroke)
    && same(a.strokeOpacity, b.strokeOpacity) && same(a.strokeWidth, b.strokeWidth) && same(a.strokeCap, b.strokeCap)
    && same(a.strokeJoin, b.strokeJoin) && same(a.strokeDash, b.strokeDash) && same(a.strokeDashOffset, b.strokeDashOffset)
    && same(a.strokeMiterLimit, b.strokeMiterLimit) && same(a.opacity, b.opacity) && a.blend === b.blend
    && recOf(a)._hit === recOf(b)._hit
}

function same(x: unknown, y: unknown): boolean {
  if (x === y) return true
  return Array.isArray(x) && Array.isArray(y) && x.length === y.length && x.every((v, i) => v === y[i])
}

// --- clips -------------------------------------------------------------------
// Ids are content-addressed by `ClipCollector` (`clip` + base-36 hash, optionally
// `_n`): only [a-z0-9_], so they are written without the escaping scan.

const clipUrl = (id: string): string => `url(#${id})`

/** `clip-path="url(#id)"`. */
export function clipRefAttrs(id: string, w: AttrSink): void {
  w.t('clip-path', clipUrl(id))
}

/** `id="..."` of a `<clipPath>`. */
export function clipIdAttrs(id: string, w: AttrSink): void {
  w.t('id', id)
}

/**
 * The clip a mark group registers: its own clip path, else the size of the group
 * that contains it at (0,0) (vega: `clip(renderer, scene, scene.group)`).
 */
export function groupClipId(group: SceneGroup, clips: ClipCollector, frameW: number, frameH: number): string {
  return clips.id(group.clipPathD !== undefined ? { d: group.clipPathD } : { x: 0, y: 0, w: frameW, h: frameH })
}

/**
 * The clip of a clipped legend symbol (clipHeight), or null. Vega's
 * SVGStringRenderer hangs it on the symbol's mark group (a `<g>` around the
 * symbol, in the frame of the legend scope) and defs a rect over the containing
 * entry's laid-out box. It must NOT sit on the translated `<path>` itself: a
 * clip-path lives in the user space of the element it is on, including that
 * element's own transform, which would shift the rect by the symbol position.
 */
export function leafClipId(it: SceneItem, clips: ClipCollector): string | null {
  if (it.path == null) return null
  const clip = recOf(it)._clip as { x?: number; y?: number; w: number; h: number; d?: string } | undefined
  return clip ? clips.id(clip.d ? { d: clip.d } : { x: clip.x ?? 0, y: clip.y ?? 0, w: clip.w, h: clip.h }) : null
}

/** The shape inside a `<clipPath>`: a path, or a rect in the clipped element's frame. */
export function clipShapeAttrs(def: ClipDef, w: AttrSink): 'path' | 'rect' {
  if ('d' in def) {
    // (a shape that draws nothing clips everything away: vega writes it as a rect with no size)
    if (def.d === '') {
      w.n('x', 0)
      w.n('y', 0)
      return 'rect'
    }
    w.v('d', def.d)
    return 'path'
  }
  w.n('x', def.x)
  w.n('y', def.y)
  w.n('width', def.w)
  w.n('height', def.h)
  return 'rect'
}

// --- elements ----------------------------------------------------------------

/** A guide leaf path (legend entry, axis path). The clip, if any, wraps it (see `leafClipId`). */
export function leafPathAttrs(it: SceneItem, w: AttrSink): void {
  // The item's x/y as a translate so legend/entry paths (whose `d` starts at
  // M0,0) land at their intended position, matching vega's nested-scope
  // transforms. Items with x=y=0 emit no transform.
  const tx = num(it.x || 0)
  const ty = num(it.y || 0)
  const angle = recOf(it).angle as number | undefined
  const rot = angle ? ` rotate(${num(angle)})` : ''
  if (tx !== '0' || ty !== '0' || rot) w.t('transform', `translate(${tx},${ty})${rot}`)
  itemDatumAttr(it, w)
  // a legend's symbols and gradient / band rectangles are marks of their own: the item's aria channels
  const part = it._part
  if (part === 'symbol') ariaItemAttrs(it, w, 'symbol')
  else if (part === 'gradient' || part === 'band') ariaItemAttrs(it, w, 'rect')
  w.v('d', it.path)
  paintAttrs(it, w)
}

/** The `d` of a guide leaf symbol (`shape` + `radius`). */
export function leafSymbolPath(it: SceneItem): GeneratedPath {
  return symbolPath(it.shape as string, it.radius as number)
}

/** A path with a symbol's position/rotation: guide leaf symbols and symbol marks. */
export function symbolElementAttrs(it: SceneItem, d: GeneratedPath, w: AttrSink): void {
  if (wordAngle(it)) w.v('transform', rotateItemTransform(it))
  else w.t('transform', rotateItemTransform(it))
  itemDatumAttr(it, w)
  ariaItemAttrs(it, w, 'symbol')
  w.g('d', d)
  paintAttrs(it, w)
}

/**
 * A text element (text mark item or guide label): vega-scenegraph's text attr
 * (`marks/text.js`), geometry from `textItemDesc`. Returns that description
 * (lines, line height).
 */
export function textAttrs(it: SceneItem, w: AttrSink): ReturnType<typeof textItemDesc> {
  const d = textItemDesc(it)
  const rec = recOf(it)
  itemDatumAttr(it, w)
  ariaItemAttrs(it, w, 'text')
  if (wordAngle(it)) w.v('transform', d.transform)
  else w.t('transform', d.transform)
  w.a('text-anchor', svgTextAnchor(it.align))
  w.a('font-family', (typeof rec.font === 'string' && rec.font) || 'sans-serif')
  w.t('font-size', `${num(d.fontSize)}px`)
  w.a('font-style', rec.fontStyle)
  w.a('font-variant', rec.fontVariant)
  w.a('font-weight', rec.fontWeight)
  paintAttrs(it, w)
  return d
}

/** A straight line: guide leaf lines and rules (callers resolve the endpoints). */
export function lineElementAttrs(x1: number, y1: number, x2: number, y2: number, it: SceneItem, w: AttrSink): void {
  ariaItemAttrs(it, w, 'rule')
  w.n('x1', x1)
  w.n('y1', y1)
  w.n('x2', x2)
  w.n('y2', y2)
  paintAttrs(it, w)
}

/** Endpoints of a guide leaf line. */
export function leafLineEnds(it: SceneItem): [number, number, number, number] {
  return [it.x || 0, it.y || 0, it.x2 ?? it.x ?? 0, it.y2 ?? it.y ?? 0]
}

/** Endpoints of a rule: vega defaults NaN/undefined to 0, x2/y2 to x/y. */
export function ruleEnds(it: SceneItem): [number, number, number, number] {
  // vega-scenegraph's rule shape reads `item.x || 0`, so a NaN scale output collapses to the origin; but the far end is `item.x2`
  // whenever the item has one (`!= null`): a NaN stays NaN (the element says so), and only a missing x2/y2 is the near end.
  const x = it.x || 0
  const y = it.y || 0
  return [x, y, it.x2 != null ? it.x2 : x, it.y2 != null ? it.y2 : y]
}

/** A line mark's path: vega styles it from the first item; a stroked line defaults to width 2. */
export function lineMarkAttrs(info: NonNullable<ReturnType<typeof computeLinePath>>, w: AttrSink): void {
  ariaItemAttrs(info.first, w, 'line')
  w.g('d', info.path)
  paintAttrs(info.first, w, undefined, info.sw)
}

/**
 * The element of a line / area mark none of whose points can be drawn: vega emits it without a `d`, styled from the first
 * item like the path would be, so its aria-label is still there.
 */
export function pathlessMarkAttrs(kind: 'line' | 'area', first: SceneItem, w: AttrSink): void {
  ariaItemAttrs(first, w, kind)
  paintAttrs(first, w, undefined, kind === 'line' ? (first.strokeWidth ?? (first.stroke != null ? 2 : undefined)) : undefined)
}

/** An area mark's path: vega styles it from the first item. */
export function areaMarkAttrs(info: NonNullable<ReturnType<typeof computeAreaPath>>, w: AttrSink): void {
  ariaItemAttrs(info.first, w, 'area')
  w.g('d', info.path)
  paintAttrs(info.first, w)
}

export function circleAttrs(it: SceneItem, w: AttrSink): void {
  const r = it.radius != null ? it.radius : Math.sqrt((it.size as number) ?? SYMBOL_DEFAULT_SIZE) / 2
  itemDatumAttr(it, w)
  ariaItemAttrs(it, w, 'circle')
  w.n('cx', it.x)
  w.n('cy', it.y)
  w.n('r', r)
  paintAttrs(it, w)
}

/** A rect mark item's path attributes (`datum: false` for the clipped-scope fallback, which never carried it). */
export function rectPathAttrs(it: SceneItem, d: GeneratedPath, w: AttrSink, datum = true): void {
  if (datum) itemDatumAttr(it, w)
  ariaItemAttrs(it, w, 'rect')
  w.g('d', d)
  paintAttrs(it, w)
}

/**
 * vega still emits an unpainted rect path (no fill/stroke attributes); only
 * explicitly-null paint marks (the selection brush frame) are skipped.
 */
export const rectIsPainted = (it: SceneItem): boolean => !(it.fill === null && it.stroke === null)

/** A `path`/`shape`/`geoshape` item: vega path mark attr `[vector-effect] transform d`. */
export function pathItemAttrs(it: SceneItem, w: AttrSink, marktype = 'path'): void {
  failOnUnmeasured(it)
  if (pathVectorEffect(it)) w.v('vector-effect', 'non-scaling-stroke')
  if (wordAngle(it)) w.v('transform', transformItemTransform(it))
  else w.t('transform', transformItemTransform(it))
  itemDatumAttr(it, w)
  ariaItemAttrs(it, w, marktype)
  // (a shape that draws nothing has no `d` in vega, which writes the path its shape draws; a path mark writes its path as it is)
  if (!(marktype === 'shape' && it.path === '')) w.v('d', it.path)
  paintAttrs(it, w)
}

/** The trail polygon carries the full paint set of the FIRST item (vega). */
export function trailAttrs(d: GeneratedPath, first: SceneItem, w: AttrSink): void {
  ariaItemAttrs(first, w, 'trail')
  w.g('d', d)
  paintAttrs(first, w)
}

export function imageAttrs(it: SceneItem, w: AttrSink): void {
  const d = imageDesc(it)
  itemDatumAttr(it, w)
  ariaItemAttrs(it, w, 'image')
  const image = itemImage(it)
  w.u('xlink:href', 'image', image ? imageHref(image) : it.url)
  w.t('transform', `translate(${num(d.x)},${num(d.y)})`)
  w.n('width', d.w)
  w.n('height', d.h)
  w.v('preserveAspectRatio', it.aspect === false ? 'none' : 'xMidYMid')
  paintAttrs(it, w, d.smooth ? undefined : IMAGE_PIXELATED)
}

export function arcItemAttrs(it: SceneItem, w: AttrSink): void {
  // Vega emits the arc path around (0,0) with a per-item translate; the local
  // coordinates round to 3 decimals independently of the (often fractional)
  // position, which the canonical diff depends on. vega's arc attr emits every
  // defined paint property (stroke-width even without a stroke, opacity, dashes).
  if (wordAngle(it)) w.v('transform', rotateItemTransform(it))
  else w.t('transform', rotateItemTransform(it))
  itemDatumAttr(it, w)
  ariaItemAttrs(it, w, 'arc')
  w.g('d', itemArcPath(it))
  paintAttrs(it, w)
}

/** Plot-area size: the scene's resolved plot box, else the view minus padding. */
export function scenePlotSize(scene: SceneRoot): { plotW: number; plotH: number } {
  const pad = scene.padding ?? { top: 0, right: 0, bottom: 0, left: 0 }
  return {
    plotW: scene.plotWidth ?? scene.width - pad.left - pad.right,
    plotH: scene.plotHeight ?? scene.height - pad.top - pad.bottom,
  }
}

// Keep fractional document sizes: vega's toSVG emits the resolved view size
// verbatim (the browser may rasterize onto an integer backing store).
export function svgRootAttrs(scene: SceneRoot, w: AttrSink): void {
  w.v('xmlns', 'http://www.w3.org/2000/svg')
  w.v('xmlns:xlink', 'http://www.w3.org/1999/xlink')
  w.v('version', '1.1')
  w.v('class', 'marks')
  w.n('width', scene.width)
  w.n('height', scene.height)
  w.t('viewBox', `0 0 ${num(scene.width)} ${num(scene.height)}`)
}

export function backgroundRectAttrs(scene: SceneRoot, w: AttrSink): void {
  w.n('width', scene.width)
  w.n('height', scene.height)
  // (the background is paint too, a colour: `checkedPaint`)
  w.v('fill', checkedPaint(scene.background))
}

export function viewGroupAttrs(scene: SceneRoot, w: AttrSink): void {
  const pad = scene.padding ?? { top: 0, right: 0, bottom: 0, left: 0 }
  w.v('fill', 'none')
  w.v('stroke-miterlimit', '4')
  w.t('transform', `translate(${num(pad.left)},${num(pad.top)})`)
}

/** The root frame's background path: geometry from `frameBackgroundPath`, paint from `frameItem`. */
export function frameAttrs(scene: SceneRoot, w: AttrSink): void {
  const { plotW, plotH } = scenePlotSize(scene)
  w.v('class', 'background')
  w.v('aria-hidden', 'true')
  w.g('d', frameBackgroundPath(scene, plotW, plotH))
  paintAttrs(frameItem(scene), w)
}

export function stopAttrs(stop: { offset: number; color: string }, w: AttrSink): void {
  w.n('offset', stop.offset)
  w.v('stop-color', stop.color)
}

// --- accessibility and structure: vega-scenegraph's group, guide and title markup -----------------------------------
//
// vega-scenegraph draws every mark as a container `<g class="mark-<type> role-<role> <name>">` holding one element per
// item; a group item is `<g transform>` + its background path + a content `<g>` (the child marks) + its foreground
// path. Axes, legends and titles are group marks whose children are the marks of the guide (`role-axis-tick`,
// `role-legend-entry`, ...), and the SVG says what they are to a screen reader through `role`, `aria-roledescription`
// and `aria-label` (util/aria.js). Both renderers get that structure from `childNodes` below and every attribute from the
// functions here, so the string and DOM outputs cannot differ.

/** vega-scenegraph util/aria.js AriaIgnore: these roles are covered by their parent guide. */
const ARIA_IGNORE: ReadonlySet<string> = new Set([
  'axis-domain', 'axis-grid', 'axis-label', 'axis-tick', 'axis-title',
  'legend-band', 'legend-entry', 'legend-gradient', 'legend-label', 'legend-title', 'legend-symbol', 'title',
])

/**
 * vega-scenegraph `ariaItemAttributes`: `aria-hidden` for an item with `aria: false`; else, for an item with a
 * `description`, its aria-label, role (`ariaRole`, else graphics-object for a group and graphics-symbol for any other
 * mark) and aria-roledescription (`ariaRoleDescription`, else `<mark type> mark`).
 */
export function ariaItemAttrs(it: Pick<SceneItem, 'description' | 'aria' | 'ariaRole' | 'ariaRoleDescription'>, w: AttrSink, marktype: string): void {
  const d = it.description
  if (d == null) {
    if (it.aria === false) w.v('aria-hidden', 'true')
    return
  }
  if (it.aria === false) { w.v('aria-hidden', 'true'); return }
  w.v('aria-label', d)
  w.v('role', it.ariaRole || (marktype === 'group' ? 'graphics-object' : 'graphics-symbol'))
  w.v('aria-roledescription', it.ariaRoleDescription || `${marktype} mark`)
}

/** The scales a guide's caption reads: the snapshots of the nearest enclosing scope that has any (a11y.ts does the same). */
export interface GuideScope {
  snaps: ScaleSnapshots | undefined
  map?: Map<string, unknown>
  /** The chart's own locale (`config.locale`) the captions format with; absent, the default one. */
  locale?: import('./locale.js').LocaleDefinition
}
/**
 * The caption implementation. guide-caption.ts installs it when it is loaded (the SVG and DOM renderers and the accessible
 * tree load it; the canvas and hit-test entries never do, and must not pay for its number and time formatting). Without it a
 * guide gets no caption, and so no ARIA role, like a guide whose caption vega could not build.
 */
export interface GuideCaptions {
  axis(group: SceneGroup, scales: Map<string, unknown>, locale: GuideScope['locale']): string | undefined
  legend(group: SceneGroup, scales: Map<string, unknown>, locale: GuideScope['locale']): string | undefined
  titleText(group: SceneGroup): string | undefined
  scales(snaps: ScaleSnapshots, locale: GuideScope['locale']): Map<string, unknown>
}
let captions: GuideCaptions | null = null
export function installGuideCaptions(c: GuideCaptions): void { captions = c }

const scopeScales = (scope: GuideScope): Map<string, unknown> => (scope.map ??= captions ? captions.scales(scope.snaps ?? [], scope.locale) : new Map())

/** vega-scenegraph titleCaption: the text of the title item, lines joined by a space. */
function titleText(group: SceneGroup): string {
  const first = (group.items?.[0] ?? {}) as SceneItem
  const t = first.text
  return Array.isArray(t) ? t.join(' ') : t == null ? '' : String(t)
}

/**
 * The caption of a guide's container (`aria-label`): the container's own `description`, else the first item's, else the
 * generated one; undefined when there is none (the guide still has its role). `role` is the effective role: a data mark
 * the spec gave a guide's role is read the same way, with its first data item as the item.
 */
function guideCaption(group: SceneGroup, role: string, scope: GuideScope): string | undefined {
  if (group.description) return group.description
  const isGuide = group.role === role
  const first = group.items?.[0] as SceneItem | undefined
  // (a guide's group item carries its aria channels as `itemAria`; the item of a title text, or of a mark, is its first item)
  const itemDescription = isGuide && (role === 'axis' || role === 'legend') ? group.itemAria?.description : first?.description
  if (itemDescription) return itemDescription
  switch (role) {
    // (an axis that draws nothing, a guide whose scale is unknown, and a mark that is no guide have no generated caption:
    // vega's ariaGuide fails to build one and writes no ARIA at all)
    case 'axis': return isGuide && captions && unwrapAxis(group).parts.length > 0 && scopeScales(scope).has(group.scale ?? '') ? captions.axis({ ...group, title: captions.titleText(group) }, scopeScales(scope), scope.locale) : undefined
    // (a legend that made none of its marks -- its group's encode threw -- has none either)
    case 'legend': return isGuide && captions && group.madeMarks?.length !== 0 && scopeScales(scope).has(group.legendScale ?? '') ? captions.legend({ ...group, title: captions.titleText(group) }, scopeScales(scope), scope.locale) : undefined
    // (a title caption needs an item to read)
    case 'title-text': return first ? `Title text '${titleText(group)}'` : undefined
    case 'title-subtitle': return first ? `Subtitle text '${titleText(group)}'` : undefined
    default: return undefined
  }
}

/** vega-scenegraph `ariaMarkAttributes` for a mark container (the group or data mark `group` is). */
function ariaMarkAttrs(group: SceneGroup, w: AttrSink, marktype: string, scope: GuideScope): void {
  if (group.aria === false) { w.v('aria-hidden', 'true'); return }
  // the role vega reads is the spec's own for a data mark
  const role = group.role === 'mark' ? group.markRole : group.role
  if (role !== undefined && ARIA_IGNORE.has(role)) return
  if (role === 'axis' || role === 'legend' || role === 'title-text' || role === 'title-subtitle') {
    const label = guideCaption(group, role, scope)
    if (label === undefined) return
    w.v('role', 'graphics-symbol')
    w.v('aria-roledescription', role === 'title-text' ? 'title' : role === 'title-subtitle' ? 'subtitle' : role)
    w.v('aria-label', label)
    return
  }
  // an ordinary mark: an object when it is a group or text mark or any item describes itself, else a symbol
  let recurse = marktype === 'group' || marktype === 'text'
  if (!recurse && group.describes === true) recurse = (group.items ?? []).some((it) => (it as SceneItem).description != null && (it as SceneItem).aria !== false)
  w.v('role', recurse ? 'graphics-object' : 'graphics-symbol')
  w.v('aria-roledescription', `${marktype} mark container`)
  // (an empty description is no label)
  if (group.description) w.v('aria-label', group.description)
}

/** vega-scenegraph cssClass: `mark-<type> role-<role> <name>`; the role and name are the spec's. */
function cssClassOf(kind: string, group: SceneGroup): string {
  const role = group.role === 'mark' ? (group.markRole ?? 'mark') : group.role
  return `mark-${kind}${role ? ` role-${role}` : ''}${group.cssName ? ` ${group.cssName}` : ''}`
}

/** The clip a data mark's container carries (vega: `clip-path` on the container), or null. */
function markClipId(group: SceneGroup, clips: ClipCollector, frameW: number, frameH: number): string | null {
  return group.clip === true ? groupClipId(group, clips, frameW, frameH) : null
}

/** A mark that is not interactive: its container (and a group item's background / foreground) say `pointer-events="none"`. */
export const isInert = (group: SceneGroup): boolean => group.interactive === false || ((group.role === 'title-text' || group.role === 'title-subtitle') && group.interactive !== true)

/**
 * The container `<g>` of a data mark, or false when the type renders nothing. `scope` is only read for a guide's own
 * text marks (the title); data marks need none.
 */
export function markContainerAttrs(group: SceneGroup, w: AttrSink, clipId: string | null = null, scope: GuideScope = { snaps: undefined }): boolean {
  const type = group.marktype
  let kind: string
  switch (type) {
    case 'line': case 'area': case 'trail': case 'symbol': case 'rect': case 'circle': case 'rule': case 'text': case 'image':
    case 'arc': case 'path': case 'shape':
      kind = type
      break
    default:
      return false
  }
  w.v('class', cssClassOf(kind, group))
  if (clipId) clipRefAttrs(clipId, w)
  ariaMarkAttrs(group, w, kind, scope)
  if (isInert(group)) w.v('pointer-events', 'none')
  return true
}

/** The container `<g>` of a group mark (all the group items of one mark share it). */
export function groupContainerAttrs(first: SceneGroup, w: AttrSink, clipId: string | null, scope: GuideScope): void {
  w.v('class', cssClassOf('group', first))
  if (clipId) clipRefAttrs(clipId, w)
  ariaMarkAttrs(first, w, 'group', scope)
}

/**
 * A group item's `<g>`: the item's own aria channels (vega-scenegraph `ariaItemAttributes`, which comes first), then its
 * `translate(x,y)`. (A group MARK's `description` and `aria` are the container's: see ariaMarkAttrs.)
 */
export function groupItemAttrs(dx: number, dy: number, w: AttrSink, aria?: SceneGroup['itemAria']): void {
  if (aria !== undefined) ariaItemAttrs(aria, w, 'group')
  // (vega's translateItem: `item.x || 0`, a NaN position is the origin)
  w.t('transform', `translate(${num(dx || 0)},${num(dy || 0)})`)
}

/** The background path of a group item: the item's own box and paint (`bg`), else an unpainted box of `d`. */
export function groupBackgroundAttrs(bg: SceneItem | null, d: GeneratedPath, inert: boolean, w: AttrSink): void {
  w.v('class', 'background')
  w.v('aria-hidden', 'true')
  if (bg) leafPathAttrs(bg, w)
  else w.g('d', d)
  if (inert) w.v('pointer-events', 'none')
}

/** The foreground path of a group item: the stroke drawn over the content (`fg`), else the empty hidden path. */
export function groupForegroundAttrs(fg: SceneItem | null, inert: boolean, w: AttrSink): void {
  w.v('class', 'foreground')
  w.v('aria-hidden', 'true')
  if (fg) {
    leafPathAttrs(fg, w)
    if (inert) w.v('pointer-events', 'none')
    return
  }
  w.v('d', '')
  if (inert) w.v('pointer-events', 'none')
  w.v('display', 'none')
}

/** What a part of a guide is drawn as: the container class of vega-parser's guide marks. */
const GUIDE_PARTS: Record<string, string> = {
  // axis
  grid: 'mark-rule role-axis-grid',
  tick: 'mark-rule role-axis-tick',
  label: 'mark-text role-axis-label',
  domain: 'mark-rule role-axis-domain',
  title: 'mark-text role-axis-title',
  // legend (the axis names `label` and `title` are the legend's too, with the legend role)
  symbol: 'mark-symbol role-legend-symbol',
  gradient: 'mark-rect role-legend-gradient',
  band: 'mark-rect role-legend-band',
}
const LEGEND_PART_CLASS: Record<string, string> = {
  label: 'mark-text role-legend-label',
  title: 'mark-text role-legend-title',
}

/** The container of one guide mark: not interactive, so `pointer-events="none"`. */
export function guidePartAttrs(guide: 'axis' | 'legend', part: string, clipId: string | null, w: AttrSink, meta?: SceneGroup['partMeta']): void {
  const name = meta?.[part]?.name
  w.v('class', ((guide === 'legend' ? LEGEND_PART_CLASS[part] : undefined) ?? GUIDE_PARTS[part]!) + (name ? ` ${name}` : ''))
  if (clipId) clipRefAttrs(clipId, w)
  if (!meta?.[part]?.interactive) w.v('pointer-events', 'none')
}


// --- the structure tree: what both renderers draw for groups and guides --------------------------------------------

/** An element of the structure tree. `path` elements have no children; `link` wraps the element in its `<a>`. */
export interface SvgEl {
  tag: 'g' | 'path'
  attrs: (w: AttrSink) => void
  children?: SvgNode[]
  link?: SceneItem
}
/** A leaf item of a guide (or of a group's content), drawn by the leaf renderers. */
export interface SvgLeaf {
  leaf: SceneItem
  /** A clipped legend symbol hangs its clip on a `<g>` around the path, unless its container carries it (`leafClipId`). */
  wrapClip: boolean
}
/** A data mark, drawn by the mark renderers. `frameW`/`frameH` is the frame of the group that contains it. */
export interface SvgMark {
  mark: SceneGroup
  frameW: number
  frameH: number
  scope: GuideScope
}
/**
 * The group items of one mark (or a guide: an axis, a legend, a title), in their container, its elements made when they are asked for
 * (`make`): the DOM patcher keeps what it made of groups the engine kept, so a later scene need not make them again. `snaps` are the
 * scale snapshots the captions inside read, `frameW`/`frameH` the frame of the group that holds them.
 */
export interface SvgRun {
  run: readonly SceneGroup[]
  snaps: ScaleSnapshots | undefined
  frameW: number
  frameH: number
  make: () => SvgEl
}
export type SvgNode = SvgEl | SvgLeaf | SvgMark | SvgRun

const el = (tag: 'g' | 'path', attrs: (w: AttrSink) => void, children?: SvgNode[], link?: SceneItem): SvgEl =>
  (children === undefined ? (link === undefined ? { tag, attrs } : { tag, attrs, link }) : link === undefined ? { tag, attrs, children } : { tag, attrs, children, link })
const noAttrs = (_w: AttrSink): void => {}
const EMPTY_BOX = gen('M0,0h0v0h0Z')
const boxPath = (w: number, h: number): GeneratedPath => gen(`M0,0h${num(w)}v${num(h)}h${back(w)}Z`)
const isGroupNode = (it: SceneItem): it is SceneGroup => isGroup(it) && (it.marktype === undefined || it.marktype === 'group')
const flag = (it: SceneItem, key: string): boolean => (it as Record<string, unknown>)[key] === true

/**
 * The elements a list of scene children draws to, in order. Group items of one mark (consecutive, same `markIndex`)
 * share one container `<g>`; a data mark is its own container; a bare leaf is a leaf. `frameW`/`frameH` is the frame
 * of the group that holds them.
 */
export function childNodes(nodes: readonly SceneItem[] | undefined, frameW: number, frameH: number, scope: GuideScope, clips: ClipCollector): SvgNode[] {
  const out: SvgNode[] = []
  if (!nodes) return out
  // (a group mark's items in the order vega paints them: see paint-order.ts)
  const items = scopeInPaintOrder(nodes)
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!
    if (!isGroup(it)) { out.push({ leaf: it, wrapClip: true }); continue }
    if (!isGroupNode(it)) { out.push({ mark: it, frameW, frameH, scope }); continue }
    let j = i + 1
    const id = it.markIndex
    if (id !== undefined) {
      while (j < items.length) {
        const next = items[j]!
        if (!isGroup(next) || !isGroupNode(next) || next.markIndex !== id) break
        j++
      }
    }
    const run = items.slice(i, j) as SceneGroup[]
    // (its elements are made when they are asked for: see SvgRun)
    out.push({ run, snaps: scope.snaps, frameW, frameH, make: () => groupContainer(run, frameW, frameH, scope, clips) })
    i = j - 1
  }
  return out
}

function groupContainer(run: SceneGroup[], frameW: number, frameH: number, scope: GuideScope, clips: ClipCollector): SvgEl {
  const first = run[0]!
  // vega's mark-level `clip`: the container is clipped to the frame of the enclosing group, or to the shape the clip is
  const clip = first.markClipPathD !== undefined ? { d: first.markClipPathD } : { x: 0, y: 0, w: frameW, h: frameH }
  const attrs = (w: AttrSink): void => groupContainerAttrs(first, w, first.markClip === true ? clips.id(clip) : null, scope)
  return el('g', attrs, run.filter((g) => !flag(g, 'emptyMark')).map((g) => groupItem(g, frameW, frameH, scope, clips)))
}

function groupItem(g: SceneGroup, frameW: number, frameH: number, scope: GuideScope, clips: ClipCollector): SvgEl {
  if (!flag(g, '_scope')) {
    if (g.role === 'axis') return axisItem(g, clips)
    if (g.role === 'legend') return legendItem(g, clips)
    if (g.role === 'title') return titleItem(g, frameW, frameH, scope)
  }
  const gw = frameSize(g, 'width', frameW)
  const gh = frameSize(g, 'height', frameH)
  // (a group's own scales; the ones of the scopes around it stay in reach, as a nested axis may read them)
  const inner: GuideScope = g.__scales ? { snaps: [...(scope.snaps ?? []), ...g.__scales], ...(scope.locale ? { locale: scope.locale } : {}) } : scope
  const items = (g.items ?? []) as SceneItem[]
  // group items hold [background, content..., foreground?]: the boxes the runtime drew (`_bg`)
  const bg = items.length > 0 && flag(items[0]!, '_bg') ? items[0]! : null
  const fg = items.length > 1 && flag(items[items.length - 1]!, '_bg') ? items[items.length - 1]! : null
  let body = items.slice(bg ? 1 : 0, fg ? items.length - 1 : items.length)
  let contentAttrs: (w: AttrSink) => void = noAttrs
  let cw = gw
  let ch = gh
  const scopeNode = body.length === 1 && isGroup(body[0]!) && flag(body[0]!, 'contentClip') ? (body[0] as SceneGroup) : null
  if (scopeNode) {
    // the item's `clip` (encode): the content `<g>` is clipped to the item's own box or rounded-rect path
    cw = frameSize(scopeNode, 'width', gw)
    ch = frameSize(scopeNode, 'height', gh)
    contentAttrs = (w) => clipRefAttrs(groupClipId(scopeNode, clips, cw, ch), w)
    body = (scopeNode.items ?? []) as SceneItem[]
  }
  const inert = g.interactive === false
  return el('g', (w) => groupItemAttrs(g.x ?? 0, g.y ?? 0, w, g.itemAria), [
    el('path', (w) => groupBackgroundAttrs(bg, boxPath(gw, gh), inert, w)),
    el('g', contentAttrs, childNodes(body, cw, ch, inner, clips)),
    el('path', (w) => groupForegroundAttrs(fg, inert, w)),
  ], g)
}

/** The item `<g>` of a guide: its position, an unpainted box, the guide's marks, an empty foreground. */
function guideItem(x: number, y: number, bg: SceneItem | null, marks: SvgEl[], box: GeneratedPath = EMPTY_BOX, loose: readonly SceneItem[] = [], inert = true, aria?: SceneGroup['itemAria'], link?: SceneItem, fg: SceneItem | null = null, clip?: { id: () => string }): SvgEl {
  return el('g', (w) => groupItemAttrs(x, y, w, aria), [
    el('path', (w) => groupBackgroundAttrs(bg, box, inert, w)),
    el('g', clip ? (w) => clipRefAttrs(clip.id(), w) : noAttrs, loose.length ? [...marks, ...loose.map((leaf): SvgLeaf => ({ leaf, wrapClip: true }))] : marks),
    el('path', (w) => groupForegroundAttrs(fg, inert, w)),
  ], link)
}

/**
 * An axis as its parts: raw-guide mode wraps the axis in a group that only carries the half-pixel shift, so the
 * shift adds up and the parts are the inner group's.
 */
function unwrapAxis(outer: SceneGroup): { g: SceneGroup; dx: number; dy: number; leaves: SceneItem[]; parts: string[] } {
  let g = outer
  let dx = outer.x ?? 0
  let dy = outer.y ?? 0
  while (g.parts === undefined && g.items?.length === 1 && isGroup(g.items[0]!) && (g.items[0] as SceneGroup).role === 'axis') {
    g = g.items[0] as SceneGroup
    dx += g.x ?? 0
    dy += g.y ?? 0
  }
  const leaves = (g.items ?? []) as SceneItem[]
  const parts = g.parts ?? [...new Set(leaves.map((l) => l._part).filter((p): p is string => p !== undefined))]
  return { g, dx, dy, leaves, parts }
}

/** The clip of a guide group item that clips its content (its `clip`), to its own box. */
function guideClip(g: SceneGroup, clips: ClipCollector): { id: () => string } | undefined {
  const box = (g as unknown as { contentClipBox?: { x?: number; y?: number; w: number; h: number } }).contentClipBox
  return box ? { id: () => clips.id({ x: box.x ?? 0, y: box.y ?? 0, w: box.w, h: box.h }) } : undefined
}

function axisItem(outer: SceneGroup, clips: ClipCollector): SvgEl {
  const { g, dx, dy, leaves, parts } = unwrapAxis(outer)
  const marks = parts.map((part) => el('g', (w) => guidePartAttrs('axis', part, null, w, outer.partMeta ?? g.partMeta), leaves.filter((l) => l._part === part).map((leaf) => ({ leaf, wrapClip: true }))))
  // (leaves of a hand-built scene carry no part: they are drawn all the same, in the item's content)
  const loose = leaves.filter((l) => l._part === undefined || !parts.includes(l._part))
  return guideItem(dx, dy, outer.box ?? g.box ?? null, marks, EMPTY_BOX, loose, !(outer.partMeta ?? g.partMeta)?.axis?.interactive, outer.itemAria ?? g.itemAria, outer.href !== undefined || g.href !== undefined ? (outer.href !== undefined ? outer : g) : undefined, outer.boxFg ?? g.boxFg ?? null, guideClip(outer, clips))
}

function legendItem(g: SceneGroup, clips: ClipCollector): SvgEl {
  const leaves = (g.items ?? []) as SceneItem[]
  const meta = g.partMeta
  const leaf = (it: SceneItem, wrapClip = true): SvgLeaf => ({ leaf: it, wrapClip })
  let bg: SceneItem | null = null
  let fg: SceneItem | null = null
  const entries: Array<{ box: SceneItem | null; symbols: SceneItem[]; labels: SceneItem[]; fg?: SceneItem }> = []
  const gradients: SceneItem[] = []
  const bands: SceneItem[] = []
  const labels: SceneItem[] = []
  const titles: SceneItem[] = []
  const loose: SceneItem[] = []
  // symbols or gradient/bands: what the builder drew (an entry or a symbol leaf), else what it says it drew
  const symbolStyle = leaves.some((l) => l._part === 'entry' || l._part === 'symbol')
    || (!leaves.some((l) => l._part === 'gradient' || l._part === 'band') && g.legendType !== 'gradient' && g.legendType !== 'discrete')
  let cur: (typeof entries)[number] | null = null
  for (const it of leaves) {
    switch (it._part) {
      case 'bg': bg ??= it; break
      case 'fg': fg ??= it; break
      case 'entryFg': if (cur) cur.fg = it; break
      case 'entry': entries.push((cur = { box: it, symbols: [], labels: [] })); break
      case 'symbol': (cur ??= entries[entries.push({ box: null, symbols: [], labels: [] }) - 1]!).symbols.push(it); break
      case 'label': if (symbolStyle) (cur ??= entries[entries.push({ box: null, symbols: [], labels: [] }) - 1]!).labels.push(it); else labels.push(it); break
      case 'gradient': gradients.push(it); break
      case 'band': bands.push(it); break
      case 'title': titles.push(it); break
      default: loose.push(it)
    }
  }
  // the names the spec gave the legend's parts (encode.<part>.name)
  const col = (inside: SvgEl[]): SvgEl => el('g', (w) => w.v('class', 'mark-group role-legend-entry'), [guideItem(0, 0, null, inside)])
  // (a pass that stopped made only some of the legend's marks: see `SceneGroup.madeMarks`)
  const made = (mark: string): boolean => g.madeMarks === undefined || g.madeMarks.includes(mark)
  const entriesName = meta?.entries?.name
  let entryMarks: SvgEl[]
  if (symbolStyle) {
    const inert = !meta?.entries?.interactive
    const items = entries.map((e) => {
      // (the marks of an entry's own instance: its symbol, then its label)
      const parts = (recOf(e.box ?? {})._made as number | undefined) ?? 2
      return el('g', (w) => groupItemAttrs(0, 0, w, recOf(e.box ?? {}).itemAria as SceneGroup['itemAria']), [
        el('path', (w) => groupBackgroundAttrs(e.box, EMPTY_BOX, inert, w)),
        el('g', noAttrs, [
          ...(parts >= 1 ? [el('g', (w) => guidePartAttrs('legend', 'symbol', e.symbols.length ? leafClipId(e.symbols[0]!, clips) : null, w, meta), e.symbols.map((s) => leaf(s, false)))] : []),
          ...(parts >= 2 ? [el('g', (w) => guidePartAttrs('legend', 'label', null, w, meta), e.labels.map((l) => leaf(l)))] : []),
        ]),
        el('path', (w) => groupForegroundAttrs(e.fg ?? null, inert, w)),
      ], e.box && recOf(e.box).href !== undefined ? e.box : undefined)
    })
    // (a legend whose entries failed to build has no entry scope at all: vega's subflow never ran)
    entryMarks = (entries.length === 0 && bg === null) || !made('scope') ? [] : [el('g', (w) => { w.v('class', 'mark-group role-scope' + (entriesName ? ` ${entriesName}` : '')); w.v('role', 'graphics-object'); w.v('aria-roledescription', 'group mark container') }, items)]
  } else {
    const banded = g.legendType === 'discrete' || bands.length > 0
    entryMarks = made('strip') ? [el('g', (w) => guidePartAttrs('legend', banded ? 'band' : 'gradient', null, w, meta), (banded ? bands : gradients).map((l) => leaf(l)))] : []
    // (the labels come from the legend's entries: a legend whose entries failed to build has none, not even the container)
    if (g.madeMarks !== undefined ? made('label') : labels.length || gradients.some((gr) => recOf(gr)._bare !== true) || bands.length || bg !== null) entryMarks.push(el('g', (w) => guidePartAttrs('legend', 'label', null, w, meta), labels.map((l) => leaf(l))))
  }
  const marks: SvgEl[] = made('entry') ? [col(entryMarks)] : []
  if (titles.length) marks.push(el('g', (w) => guidePartAttrs('legend', 'title', null, w, meta), titles.map((t) => leaf(t))))
  return guideItem(g.x ?? 0, g.y ?? 0, bg, marks, boxPath(g.width ?? 0, g.height ?? 0), loose, !meta?.legend?.interactive, g.itemAria, g.href !== undefined ? g : undefined, fg, guideClip(g, clips))
}

function titleItem(g: SceneGroup, frameW: number, frameH: number, scope: GuideScope): SvgEl {
  const marks = ((g.items ?? []) as SceneItem[]).map((m): SvgNode => (isGroup(m) ? { mark: m, frameW, frameH, scope } : { leaf: m, wrapClip: true }))
  const inert = g.interactive !== true
  return el('g', (w) => groupItemAttrs(g.x ?? 0, g.y ?? 0, w, g.itemAria), [
    el('path', (w) => groupBackgroundAttrs(g.box ?? null, EMPTY_BOX, inert, w)),
    el('g', noAttrs, marks as SvgNode[]),
    el('path', (w) => groupForegroundAttrs(g.boxFg ?? null, inert, w)),
  ], g.href !== undefined ? g : undefined)
}

/** Serialize the structure tree. The attribute writers run in document order (clip ids are registered as they go). */
export function serializeNodes(nodes: readonly SvgNode[], clips: ClipCollector): string {
  let out = ''
  for (const n of nodes) {
    if ('leaf' in n) { out += withLink(n.leaf, renderLeaf(n.leaf, clips, n.wrapClip)); continue }
    if ('mark' in n) { out += renderMark(n.mark, n.frameW, n.frameH, clips); continue }
    if ('run' in n) { out += serializeNodes([n.make()], clips); continue }
    const w = new StringAttrSink()
    n.attrs(w)
    let el = n.children === undefined ? `<${n.tag}${w.s}/>` : `<${n.tag}${w.s}>${serializeNodes(n.children, clips)}</${n.tag}>`
    if (n.link) {
      const open = linkOpen(n.link)
      if (open) el = open + el + '</a>'
    }
    out += el
  }
  return out
}

/**
 * Gradient definition attributes: the coordinates it carries, else the legend gradient's direction, else none (a gradient paint
 * that names its own `id` and gives no coordinates: vega writes the element bare, the SVG default, left to right).
 */
export function gradientAttrs(def: SceneDef, w: AttrSink): void {
  w.v('id', def.id)
  if (def.kind === 'radial') {
    // vega-scenegraph: the inner circle is the focal point (fx, fy, fr), the outer one the gradient's (cx, cy, r)
    for (const [attr, v] of [['fx', def.x1], ['fy', def.y1], ['fr', def.r1], ['cx', def.x2], ['cy', def.y2], ['r', def.r2]] as const) {
      if (v != null) w.v(attr, String(v))
    }
  } else if (def.x1 != null || def.y1 != null || def.x2 != null || def.y2 != null) {
    for (const [attr, v] of [['x1', def.x1], ['x2', def.x2], ['y1', def.y1], ['y2', def.y2]] as const) {
      if (v != null) w.v(attr, String(v))
    }
  } else if (def.direction === 'horizontal') {
    w.v('x1', '0'); w.v('x2', '1'); w.v('y1', '0'); w.v('y2', '0')
  } else if (def.direction === 'vertical') {
    w.v('x1', '0'); w.v('x2', '0'); w.v('y1', '1'); w.v('y2', '0')
  }
}

/**
 * Format a coordinate/length. The argument is typed `number` but comes from
 * spec and data, so it is coerced with `Number`: a string, object or array can
 * never reach the output as itself (`Number('abc')` is `NaN`).
 *
 * Full precision, matching vega-scenegraph: its SVG renderers serialize raw
 * doubles (String(number)). Rounding here (e.g. to 3 decimals) shifts
 * relative-delta endpoint sums by ~1e-3 after recombination — enough to trip
 * the conformance canonicalizer. Canonical comparison rounds anyway.
 */
export const num = (x: number): string => String(Number(x))

