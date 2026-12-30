/**
 * Scene -> Canvas2D renderer. Both backends render the same scene, so
 * the engine stays single-sourced: the walk mirrors `render.ts` (same group
 * traversal, same shared geometry helpers) and only the final paint differs.
 *
 * The renderer accepts a minimal 2D-context interface (`CanvasLike`), so it
 * runs against a real `CanvasRenderingContext2D`, an OffscreenCanvas context,
 * or a recording mock in tests. Geometry comes from the marks' shared geometry (geometry.ts), computed once and drawn as
 * the segments of the path the SVG renderer writes (rects, symbols, trails: the same numbers as that text read back) or at
 * full precision (lines and areas, like vega's canvas; arcs, drawn by the generator's own calls). Only path strings that come
 * with the scene (a path mark's, a shape's, a legend leaf's, a group's clip) are parsed, once per distinct string.
 */
import { frameSize, SYMBOL_DEFAULT_SIZE } from './util.js'
import type { SceneDef, SceneGroup, SceneItem, SceneRoot } from './types.js'
import { gradientDefOf, isGradientPaint as isGradientObject } from './svg-defs.js'
import { Bounds, boundLeaf, boundStroke, boundTypedMark } from './bounds.js'
import { imageBox, itemImage } from './image-box.js'
import { fontString } from './text-metrics.js'
import { drawnPathCommands, parsePathData, renderSvgPath, tracePath, type PathSeg, type PathSink } from './path-data.js'

// Path-data parsing and replay live in path-data.ts (hit.ts needs them without the renderer); the public surface is unchanged.
export { parsePathData, tracePath, type PathSeg, type PathSink } from './path-data.js'
// The bitmaps of image marks: the renderer draws `item.image` and never fetches; a host that shows url images loads them with these.
export { IMAGE_CONCURRENCY, loadImages, sceneImageUrls, withSceneImages, type ImageLoadOptions } from './image-load.js'
export type { ItemImage } from './image-box.js'
// The canvas renderer's events for the signal event loop (which item an event is about, as vega's canvas handler resolves it).
export { createCanvasEvents, type CanvasEvents } from './canvas-events.js'

type SceneDefs = SceneDef
import {
  lineStrokeWidth,
  num,
  textItemDesc,
  batchablePaint,
  isPaint,
  frameBackgroundData,
  frameClipDef,
  frameItem,
  isGroup,
  itemArcGeometry,
  scenePlotSize,
} from './render.js'
import { withSceneOutput } from './scene-output.js'
import { paintOrder, scopeInPaintOrder } from './paint-order.js'
import { SymbolLayers } from './overlap-batch.js'
import { areaGeometry, lineGeometry, rectData, symbolGeometry, trailGeometry } from './geometry.js'
import { arcSegs, curveExactSegs, drawCurveExact, segsOf, symbolExactSegs } from './geometry-read.js'

/** Minimal 2D context surface used by the renderer. */
export interface CanvasLike {
  save(): void
  restore(): void
  translate(x: number, y: number): void
  beginPath(): void
  moveTo(x: number, y: number): void
  lineTo(x: number, y: number): void
  bezierCurveTo(c1x: number, c1y: number, c2x: number, c2y: number, x: number, y: number): void
  quadraticCurveTo(cx: number, cy: number, x: number, y: number): void
  arc(x: number, y: number, radius: number, startAngle: number, endAngle: number, counterclockwise?: boolean): void
  closePath(): void
  rect(x: number, y: number, w: number, h: number): void
  rotate(angle: number): void
  clip(fillRule?: 'nonzero' | 'evenodd'): void
  fill(fillRule?: 'nonzero' | 'evenodd'): void
  /** (a real context only: a run of symbols is painted from a `Path2D`) */
  fill(path: unknown, fillRule?: 'nonzero' | 'evenodd'): void
  stroke(path?: unknown): void
  fillRect(x: number, y: number, w: number, h: number): void
  setLineDash(dashes: number[]): void
  // (no fourth, maxWidth, argument: the renderer never passes one, and a real context would read anything else in that slot as a width)
  fillText(text: string, x: number, y: number): void
  drawImage?(image: unknown, dx: number, dy: number, dw?: number, dh?: number): void
  createLinearGradient(x0: number, y0: number, x1: number, y1: number): GradientLike
  /** (absent on a minimal context: a radial gradient paint is then not drawn) */
  createRadialGradient?(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number): GradientLike
  /** (absent on a minimal context: a linear gradient that is not axis aligned is then painted in absolute coordinates) */
  createPattern?(image: unknown, repetition: string): unknown
  scale(x: number, y: number): void
  fillStyle: unknown
  strokeStyle: unknown
  globalAlpha: number
  lineWidth: number
  lineCap: string
  lineJoin: string
  miterLimit: number
  lineDashOffset?: number
  imageSmoothingEnabled?: boolean
  globalCompositeOperation?: string
  strokeText?(text: string, x: number, y: number): void
  font: string
  textAlign: string
  textBaseline: string
}

export interface GradientLike {
  addColorStop(offset: number, color: string): void
}

/** The segments of a symbol shape at radius r, at full precision (what vega's canvas draws); cached per shape and radius. */
const symbolSegs = (shape: string | undefined, r: number): PathSeg[] => symbolExactSegs(symbolGeometry(shape, r))

/** Canonical form of parsed segments (shared by both parity sides). */
export function canonicalPath(segs: PathSeg[]): string {
  return segs.map((s) => {
    switch (s.cmd) {
      case 'M': case 'L': return `${s.cmd}${num(s.x)},${num(s.y)}`
      case 'H': return `H${num(s.x)}`
      case 'V': return `V${num(s.y)}`
      case 'C': return `C${num(s.c1x)},${num(s.c1y)},${num(s.c2x)},${num(s.c2y)},${num(s.x)},${num(s.y)}`
      case 'S': return `S${num(s.c2x)},${num(s.c2y)},${num(s.x)},${num(s.y)}`
      case 'Q': return `Q${num(s.cx)},${num(s.cy)},${num(s.x)},${num(s.y)}`
      case 'T': return `T${num(s.x)},${num(s.y)}`
      case 'A': return `A${num(s.rx)},${num(s.ry)},${num(s.rot)},${s.large},${s.sweep},${num(s.x)},${num(s.y)}`
      case 'Z': return 'Z'
      // parsePathData answers absolute commands only: a relative one has no canonical form to compare
      default: throw new TypeError(`canonicalPath: relative command "${s.cmd}" (parsePathData yields absolute commands)`)
    }
  }).join('')
}


// ---------------------------------------------------------------------------
// Scene walk (mirrors render.ts)
// ---------------------------------------------------------------------------

export interface RenderCanvasOptions {
  /** Device pixel ratio: scales the context transform. */
  dpr?: number
  /**
   * Batch large runs of identically-painted symbols into one fill/stroke (default
   * true). Set false in draw-record tests that compare per-item commands.
   */
  batchSymbols?: boolean
}

export function renderSceneToCanvas(scene: SceneRoot, ctx: CanvasLike, opts: RenderCanvasOptions = {}): void {
  // (under what the scene was evaluated under: its text measurer, scene-output.ts)
  withSceneOutput(scene, () => {
    const { plotW, plotH } = scenePlotSize(scene)
    // (every save is restored however the paint ends: a paint that throws leaves the context as it found it, so the next frame
    // does not draw under this one's transform and clip)
    ctx.save()
    try {
      enterView(scene, ctx, opts, plotW, plotH, true)
      // (a group mark's items in the order vega paints them: paint-order.ts)
      for (const node of scopeInPaintOrder(scene.items)) {
        renderGroup(node, ctx, scene, plotW, plotH, opts)
      }
    } finally {
      ctx.restore()
    }
  })
}

/**
 * The view's own frame, as both canvas paints enter it: the device-pixel scale, the graphics state, the view's offset (its
 * padding and the root group item's x/y, as the SVG renderer's root `<g>`), and the view's `clip` (`frameClipDef`, as the SVG
 * renderer's root clip-path). A full paint (`paint`) draws the background and the root group's box first, as vega draws a group's
 * box before it clips to it; an append paints on top of them.
 */
function enterView(scene: SceneRoot, ctx: CanvasLike, opts: RenderCanvasOptions, plotW: number, plotH: number, paint: boolean): void {
  if (opts.dpr != null && opts.dpr !== 1) ctx.scale(opts.dpr, opts.dpr)
  ctx.miterLimit = 4
  const pad = scene.padding ?? { top: 0, right: 0, bottom: 0, left: 0 }
  // View background
  if (paint && scene.background) {
    ctx.fillStyle = scene.background
    ctx.fillRect(0, 0, scene.width, scene.height)
  }
  ctx.translate(pad.left + (scene.frameX ?? 0), pad.top + (scene.frameY ?? 0))
  if (paint) {
    // Root frame background path: fill, stroke, dash, opacity and rounded
    // corners, from the same path the SVG renderer emits.
    ctx.beginPath()
    const frameSegs = segsOf(frameBackgroundData(scene, plotW, plotH))
    tracePath(ctx, frameSegs)
    paintPath(ctx, frameSegs, frameItem(scene), scene.defs, 'auto')
  }
  if (scene.frameClip) {
    const clip = frameClipDef(scene, plotW, plotH) as { d?: string; x: number; y: number; w: number; h: number }
    clipTo(ctx, clip.d, 0, 0, clip.x, clip.y, clip.w, clip.h)
  }
}

// ---------------------------------------------------------------------------
// Incremental append painting
// ---------------------------------------------------------------------------

export interface CanvasSceneSnapshot {
  scene: SceneRoot
  /** Top-level mark group -> item count at draw time (arrays may be mutated). */
  markLengths: Map<SceneGroup, number>
  /**
   * Top-level mark group -> its items array at draw time. An update that
   * appends/edits in place hands the SAME array to the next group, so identity
   * with this array proves "same lineage" without reading the superseded group
   * (whose `items` is a lazy snapshot: reading it would materialise a copy).
   */
  markArrays: Map<SceneGroup, SceneItem[]>
  /** Scene generation (item `__gen` values older than this are unchanged). */
  gen: number
}

export function snapshotCanvasScene(scene: SceneRoot): CanvasSceneSnapshot {
  const markLengths = new Map<SceneGroup, number>()
  const markArrays = new Map<SceneGroup, SceneItem[]>()
  for (const g of scene.items) {
    if (g.role !== 'mark') continue
    const items = (g.items as SceneItem[] | undefined) ?? []
    markLengths.set(g, items.length)
    markArrays.set(g, items)
  }
  return { scene, markLengths, markArrays, gen: (scene as unknown as { __itemGen?: number }).__itemGen ?? 0 }
}

// Keys that never affect paint: engine bookkeeping (`__gen`, ...)
// and the source datum (the encoded channels already carry everything painted).
const NON_PAINT_KEYS = new Set(['datum', 'dataDatum', 'runtime', 'compiled'])

/**
 * Structural equality of two scene values over their painted fields, with a
 * visit budget. Replaces the per-frame `JSON.stringify` of whole item arrays. It allocates nothing, stops at the first difference, ignores
 * bookkeeping and the datum, and gives up (not equal) on a pathological graph.
 */
function samePaint(a: unknown, b: unknown, budget: { n: number }, depth = 0): boolean {
  if (Object.is(a, b)) return true
  if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object') return false
  if (depth > 8 || --budget.n < 0) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!samePaint(a[i], b[i], budget, depth + 1)) return false
    return true
  }
  const ra = a as Record<string, unknown>
  const rb = b as Record<string, unknown>
  let na = 0
  for (const k in ra) {
    if (!Object.hasOwn(ra, k) || k.startsWith('__') || NON_PAINT_KEYS.has(k) || typeof ra[k] === 'function') continue
    na++
    if (!samePaint(ra[k], rb[k], budget, depth + 1)) return false
  }
  let nb = 0
  for (const k in rb) {
    if (!Object.hasOwn(rb, k) || k.startsWith('__') || NON_PAINT_KEYS.has(k) || typeof rb[k] === 'function') continue
    nb++
  }
  return na === nb
}

/** True when two non-mark groups paint identically (a guide that was rebuilt but did not change). */
function samePaintedGroup(a: SceneGroup, b: SceneGroup): boolean {
  return samePaint(a, b, { n: 50_000 })
}

/** True when the engine re-encoded an existing item of this (shared) array after `gen`. */
function editedSince(items: SceneItem[], gen: number): boolean {
  const g = (items as SceneItem[] & { __editGen?: number }).__editGen
  return g != null && g > gen
}

const APPEND_SAFE = new Set(['symbol', 'text', 'rule', 'tick'])

/**
 * How far an engine items array was found to hold no item with a (truthy) `zindex`, and the generation it was found at: an append
 * reads only the items after it (O(appended)), as long as nothing in the array was edited since (`editedSince`).
 */
const UNRAISED = new WeakMap<SceneItem[], { len: number; gen: number }>()

/** Whether an item of `items` has a truthy `zindex` (paint-order.ts: it is then painted after the items without one). */
function holdsRaised(items: SceneItem[], gen: number | undefined): boolean {
  const known = UNRAISED.get(items)
  let i = known !== undefined && !editedSince(items, known.gen) ? Math.min(known.len, items.length) : 0
  for (; i < items.length; i++) if ((items[i] as { zindex?: unknown }).zindex) return true
  if (gen !== undefined) UNRAISED.set(items, { len: items.length, gen })
  return false
}

interface Box { x1: number; y1: number; x2: number; y2: number }

/**
 * Conservative painted extent of a group: a dry run of the real renderer
 * against a context that only accumulates bounds (stroke widths and text
 * extents over-estimated, clips ignored). Used to decide whether appended marks
 * could land on paint that a full repaint draws ABOVE them.
 */
function paintExtent(group: SceneGroup, scene: SceneRoot, plotW: number, plotH: number, opts: RenderCanvasOptions): Box | null {
  const rec = new ExtentContext()
  renderGroup(group, rec, scene, plotW, plotH, { ...opts, batchSymbols: false })
  return rec.box
}

/** Records the bounding box of everything a renderer would paint. */
class ExtentContext implements CanvasLike {
  box: Box | null = null
  private m: [number, number, number, number, number, number] = [1, 0, 0, 1, 0, 0]
  private stack: Array<{ m: [number, number, number, number, number, number]; lineWidth: number; font: string }> = []
  private pts: Array<[number, number]> = []
  fillStyle: unknown = '#000'
  strokeStyle: unknown = '#000'
  globalAlpha = 1
  lineWidth = 1
  lineCap = 'butt'
  lineJoin = 'miter'
  miterLimit = 10
  font = '10px sans-serif'
  textAlign = 'start'
  textBaseline = 'alphabetic'
  private tr(x: number, y: number): [number, number] {
    const m = this.m
    return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]
  }
  private add(x: number, y: number): void { this.pts.push(this.tr(x, y)) }
  private merge(pts: Array<[number, number]>, grow: number): void {
    for (const [x, y] of pts) {
      if (!(Number.isFinite(x) && Number.isFinite(y))) continue
      const b = this.box ?? (this.box = { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity })
      if (x - grow < b.x1) b.x1 = x - grow
      if (y - grow < b.y1) b.y1 = y - grow
      if (x + grow > b.x2) b.x2 = x + grow
      if (y + grow > b.y2) b.y2 = y + grow
    }
  }
  save(): void { this.stack.push({ m: [...this.m] as ExtentContext['m'], lineWidth: this.lineWidth, font: this.font }) }
  restore(): void { const s = this.stack.pop(); if (s) { this.m = s.m; this.lineWidth = s.lineWidth; this.font = s.font } }
  translate(x: number, y: number): void {
    // (as a canvas does: a translate that is not two finite numbers is ignored)
    x = +x
    y = +y
    if (!Number.isFinite(x) || !Number.isFinite(y)) return
    this.m = [this.m[0], this.m[1], this.m[2], this.m[3], this.m[0] * x + this.m[2] * y + this.m[4], this.m[1] * x + this.m[3] * y + this.m[5]]
  }
  scale(x: number, y: number): void { this.m = [this.m[0] * x, this.m[1] * x, this.m[2] * y, this.m[3] * y, this.m[4], this.m[5]] }
  rotate(a: number): void {
    const c = Math.cos(a), s = Math.sin(a), m = this.m
    this.m = [m[0] * c + m[2] * s, m[1] * c + m[3] * s, m[2] * c - m[0] * s, m[3] * c - m[1] * s, m[4], m[5]]
  }
  beginPath(): void { this.pts = [] }
  moveTo(x: number, y: number): void { this.add(x, y) }
  lineTo(x: number, y: number): void { this.add(x, y) }
  bezierCurveTo(a: number, b: number, c: number, d: number, x: number, y: number): void { this.add(a, b); this.add(c, d); this.add(x, y) }
  quadraticCurveTo(a: number, b: number, x: number, y: number): void { this.add(a, b); this.add(x, y) }
  arc(x: number, y: number, r: number): void { this.add(x - r, y - r); this.add(x + r, y + r); this.add(x - r, y + r); this.add(x + r, y - r) }
  closePath(): void {}
  rect(x: number, y: number, w: number, h: number): void { this.add(x, y); this.add(x + w, y + h); this.add(x + w, y); this.add(x, y + h) }
  clip(): void {}
  fill(): void { this.merge(this.pts, 1) }
  // A stroke reaches half a line width (times the miter limit at sharp corners) past the path.
  stroke(): void { this.merge(this.pts, Math.max(1, this.lineWidth * Math.hypot(this.m[0], this.m[1])) * 2 + 1) }
  fillRect(x: number, y: number, w: number, h: number): void {
    this.merge([this.tr(x, y), this.tr(x + w, y + h), this.tr(x + w, y), this.tr(x, y + h)], 1)
  }
  setLineDash(): void {}
  fillText(text: string, x: number, y: number): void {
    const size = Number(/(\d+(?:\.\d+)?)px/.exec(this.font)?.[1] ?? 11)
    // wide enough for any glyph run at this size and any alignment/baseline
    const w = text.length * size * 1.2 + size
    this.merge([this.tr(x - w, y - size * 1.5), this.tr(x + w, y + size * 1.5), this.tr(x - w, y + size * 1.5), this.tr(x + w, y - size * 1.5)], 2)
  }
  drawImage(_image: unknown, dx: number, dy: number, dw = 0, dh = 0): void {
    this.merge([this.tr(dx, dy), this.tr(dx + dw, dy + dh), this.tr(dx + dw, dy), this.tr(dx, dy + dh)], 1)
  }
  createLinearGradient(): GradientLike { return { addColorStop() {} } }
}

const boxesOverlap = (a: Box, b: Box): boolean => a.x1 <= b.x2 && b.x1 <= a.x2 && a.y1 <= b.y2 && b.y1 <= a.y2

/**
 * Paint only the appended items of a streamed scene on top of the existing
 * canvas. Returns false when the result would not be exactly what a full
 * repaint draws, so the caller repaints in full:
 *
 * - anything but ONE mark group gained items at its end, and every existing
 *   item of every mark group is untouched (same lineage, no in-place re-encode);
 * - every guide/group is unchanged (a changed one cannot be painted in place
 *   without ghosting its old self; the context has no clear);
 * - nothing painted AFTER the appended group could be covered by the appended
 *   items (a full repaint draws those later groups above them: legend, title).
 */
export function renderSceneToCanvasAppend(
  prev: CanvasSceneSnapshot,
  next: SceneRoot,
  ctx: CanvasLike,
  opts: RenderCanvasOptions = {},
): boolean {
  return withSceneOutput(next, () => appendPaint(prev, next, ctx, opts))
}

function appendPaint(prev: CanvasSceneSnapshot, next: SceneRoot, ctx: CanvasLike, opts: RenderCanvasOptions): boolean {
  const a = prev.scene
  if ((a.defs?.length ?? 0) || (next.defs?.length ?? 0)) return false
  if (a.items.length !== next.items.length) return false
  // the view's own paint and frame -- its size, padding, background, offset, clip and every paint of its box -- is the one the
  // canvas holds: anything else is a full repaint
  if (!sameRootPaint(a, next)) return false

  let appendIndex = -1
  let appendFrom = 0
  for (let i = 0; i < next.items.length; i++) {
    const ng = next.items[i]!
    const pg = a.items[i]!
    if (ng.role === 'mark' && pg.role === 'mark') {
      // Never read `pg.items`: a superseded group's items are a lazy snapshot
      // and reading them materialises an O(n) copy per frame. Everything the
      // append path needs about the previous scene is in the snapshot.
      const oldLen = prev.markLengths.get(pg)
      const snapArr = prev.markArrays.get(pg)
      if (oldLen === undefined || snapArr === undefined) return false
      if (ng.marktype !== pg.marktype || ng.clip !== pg.clip || ng.x !== pg.x || ng.y !== pg.y
        || ng.clipPathD !== pg.clipPathD || ng.width !== pg.width || ng.height !== pg.height) return false
      const nItems = (ng.items as SceneItem[] | undefined) ?? []
      // A different array is a structural rebuild (re-mapped or re-encoded
      // rows): not an append on top of what is painted.
      if (nItems !== snapArr) return false
      if (nItems.length < oldLen) return false
      // The very same group object is not a superseded one (its items are
      // live): an item re-encoded under it carries a newer `__gen`.
      // (an array the engine advances in place stamps every in-place re-encode: `editedSince` below sees it without the scan)
      if (ng === pg && (nItems as SceneItem[] & { __engineItems?: true }).__engineItems !== true) {
        for (let j = 0; j < oldLen; j++) {
          const gen = (nItems[j] as SceneItem & { __gen?: number }).__gen
          if (gen != null && gen > prev.gen) return false
        }
      }
      // The same array carries an in-place re-encode of an existing item
      // (stamped with that evaluation's generation), in ANY reused group, also
      // one that did not grow.
      if (editedSince(nItems, prev.gen)) return false
      if (nItems.length > oldLen) {
        if (appendIndex >= 0 || !APPEND_SAFE.has(String(ng.marktype)) || ng.clip === true) return false
        // (an item with a zindex paints after the items without one: the appended items are not then the last painted)
        if (holdsRaised(nItems, (next as unknown as { __itemGen?: number }).__itemGen)) return false
        appendIndex = i
        appendFrom = oldLen
      }
      continue
    }
    if (ng === pg) continue
    // A changed guide cannot be painted in place: the old one stays underneath.
    if (!samePaintedGroup(pg, ng)) return false
  }
  if (appendIndex < 0) return false

  const { plotW, plotH } = scenePlotSize(next)
  const g = next.items[appendIndex]!
  const nItems = (g.items as SceneItem[] | undefined) ?? []
  const slice: SceneGroup = { ...g, items: nItems.slice(appendFrom) }

  // Paint a full repaint draws above the appended group (legend, title, later
  // marks): appended items landing on it would be drawn over it instead.
  let appendedExtent: Box | null | undefined
  for (let i = appendIndex + 1; i < next.items.length; i++) {
    const later = next.items[i]!
    if (!(later.items?.length ?? 0)) continue
    appendedExtent ??= paintExtent(slice, next, plotW, plotH, opts)
    if (appendedExtent == null) break
    const ext = laterExtent(later, next, plotW, plotH, opts)
    if (ext != null && boxesOverlap(appendedExtent, ext)) return false
  }

  ctx.save()
  try {
    // (the same frame, state and clip a full repaint paints the group under)
    enterView(next, ctx, opts, plotW, plotH, false)
    renderGroup(slice, ctx, next, plotW, plotH, opts)
  } finally {
    ctx.restore()
  }
  return true
}

// ---------------------------------------------------------------------------
// Dirty-region repaint
// ---------------------------------------------------------------------------

/**
 * Keys of a scene item the canvas renderer never reads: what the item says to a pointer or a reader, not what it paints (its
 * tooltip, link, cursor, description and ARIA). Two items that differ only in these paint the same pixels.
 */
const UNPAINTED_KEYS = new Set(['tooltip', 'href', 'cursor', 'description', 'aria', 'ariaRole', 'ariaRoleDescription'])

/** `samePaint` over what the canvas renderer reads of two values (`UNPAINTED_KEYS` aside), with a visit budget. */
function samePixels(a: unknown, b: unknown, budget: { n: number }, depth = 0): boolean {
  if (Object.is(a, b)) return true
  if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object') return false
  if (depth > 8 || --budget.n < 0) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!samePixels(a[i], b[i], budget, depth + 1)) return false
    return true
  }
  const ra = a as Record<string, unknown>
  const rb = b as Record<string, unknown>
  const counted = (r: Record<string, unknown>, k: string): boolean =>
    Object.hasOwn(r, k) && !k.startsWith('__') && !NON_PAINT_KEYS.has(k) && !UNPAINTED_KEYS.has(k) && typeof r[k] !== 'function'
  let na = 0
  for (const k in ra) {
    if (!counted(ra, k)) continue
    na++
    if (!samePixels(ra[k], rb[k], budget, depth + 1)) return false
  }
  let nb = 0
  for (const k in rb) if (counted(rb, k)) nb++
  return na === nb
}

/** The scene's own paint (size, background, padding, frame, gradient definitions): every key but its content and bookkeeping. */
const ROOT_CONTENT = new Set(['items', 'signalParams', 'runtime', 'compiled'])
function sameRootPaint(a: SceneRoot, b: SceneRoot): boolean {
  const ra = a as unknown as Record<string, unknown>
  const rb = b as unknown as Record<string, unknown>
  const keys = new Set([...Object.keys(ra), ...Object.keys(rb)])
  for (const k of keys) {
    if (ROOT_CONTENT.has(k) || k.startsWith('__')) continue
    if (!samePixels(ra[k], rb[k], { n: 10_000 })) return false
  }
  return true
}

/** A mark group's own paint: every key of the group but its items. */
function sameMarkFrame(a: SceneGroup, b: SceneGroup): boolean {
  const ra = a as unknown as Record<string, unknown>
  const rb = b as unknown as Record<string, unknown>
  const keys = new Set([...Object.keys(ra), ...Object.keys(rb)])
  for (const k of keys) {
    if (k === 'items' || k.startsWith('__') || NON_PAINT_KEYS.has(k) || UNPAINTED_KEYS.has(k)) continue
    if (!samePixels(ra[k], rb[k], { n: 10_000 })) return false
  }
  return true
}

/**
 * Whether the scene paints exactly the pixels of the frame on the canvas (`prev`, the snapshot of the scene painted last): every
 * top-level group the very one painted, or one that paints the same -- in a mark, item by item, what the canvas renderer reads of it
 * being the same (an item whose tooltip alone changed paints the same) -- with the same size, background, padding, frame and
 * gradient definitions. Such a scene needs no paint at all: the canvas already shows it.
 *
 * A scene that paints anything differently is repainted in full. A repaint of the changed region alone, clipped to it, is not
 * always what a full repaint draws: Chromium rasterises the anti-aliased edge of a path cut by the clip differently from the same
 * path uncut (a pixel or two along the clip's edges; the dirty-region oracle, browser-canvas-dirty.mts, found it in about half the
 * region repaints it tried), so the canvas never paints a region of its own.
 */
export function paintsSameAs(prev: CanvasSceneSnapshot, next: SceneRoot): boolean {
  const a = prev.scene
  if (a === next) return true
  if (a.items.length !== next.items.length || !sameRootPaint(a, next)) return false
  for (let i = 0; i < next.items.length; i++) {
    const ng = next.items[i]!
    const pg = a.items[i]!
    if (ng === pg) continue
    if (ng.role === 'mark' && pg.role === 'mark' && ng.marktype === pg.marktype && ng.marktype !== undefined && ng.marktype !== 'group' && sameMarkFrame(pg, ng)) {
      const ni = (ng.items as SceneItem[] | undefined) ?? []
      // (the array painted, which an append or an in-place edit of the engine's advances: never read the superseded group's items,
      // a lazy snapshot whose reading copies them; see renderSceneToCanvasAppend)
      if (ni === prev.markArrays.get(pg)) {
        if (ni.length !== prev.markLengths.get(pg) || editedSince(ni, prev.gen)) return false
        continue
      }
      const pi = (pg.items as SceneItem[] | undefined) ?? []
      if (ni.length !== pi.length) return false
      for (let j = 0; j < ni.length; j++) if (ni[j] !== pi[j] && !samePixels(pi[j], ni[j], { n: 10_000 })) return false
      continue
    }
    if (!samePixels(pg, ng, { n: 50_000 })) return false
  }
  return true
}

/** Painted extent of an unchanged group after the appended one, cached per group object. */
const LATER_EXTENT = new WeakMap<SceneGroup, Box | null>()
function laterExtent(group: SceneGroup, scene: SceneRoot, plotW: number, plotH: number, opts: RenderCanvasOptions): Box | null {
  if (LATER_EXTENT.has(group)) return LATER_EXTENT.get(group)!
  const box = paintExtent(group, scene, plotW, plotH, opts)
  LATER_EXTENT.set(group, box)
  return box
}

/**
 * A mark as vega's canvas draws it: without the items a pass that stopped in their mark's bounds never measured (`unmeasuredFrom`:
 * the item that failed and those after it; a line's or an area's, all of it). vega draws an item only where its bounds meet the view,
 * and an item never measured has none.
 */
function measured(group: SceneGroup): SceneGroup {
  const from = group.unmeasuredFrom
  if (from === undefined) return group
  return { ...group, items: (group.items ?? []).slice(0, from) } as SceneGroup
}

function renderGroup(group: SceneGroup, ctx: CanvasLike, scene: SceneRoot, plotW: number, plotH: number, opts: RenderCanvasOptions = {}): void {
  const type = group.marktype
  if (!type || type === 'group') {
    ctx.save()
    try {
      // vega's mark-level `clip`: the mark container is clipped to the ENCLOSING group's frame, or to the shape the clip is
      if (group.markClip === true) {
        clipTo(ctx, group.markClipPathD, 0, 0, 0, 0, plotW, plotH)
      }
      // (vega's group draw: `translate(x || 0, y || 0)`, the item's values as they are: the canvas itself drops one that is not finite)
      if (group.x != null || group.y != null) ctx.translate((group.x || 0) as number, (group.y || 0) as number)
      // a group's content frame is its own width x height (the root plot size for the guide groups that have none)
      const gw = frameSize(group, 'width', plotW)
      const gh = frameSize(group, 'height', plotH)
      if (group.clip === true) {
        clipTo(ctx, group.clipPathD, group.x ?? 0, group.y ?? 0, 0, 0, gw, gh)
      }
      // (a gradient on the group's own box is laid over the group's bounds -- the box, the stroke, what it holds -- as vega's canvas does;
      // a guide's box carries the bounds of its group item, see `leafGradientBox`)
      const bgBox = (group.items ?? []).some((it) => (it as { _bg?: boolean; _itemBounds?: unknown })._bg === true && (it as { _itemBounds?: unknown })._itemBounds === undefined && paintsGradient(it))
        ? groupGradientBox(group)
        : undefined
      // (an axis's leaves hold the half-pixel shift its group item has in vega; vega draws them in the frame of its group item, which the
      // scene keeps as where the axis's box is)
      const axis = group.role === 'axis' ? (group as unknown as { axis?: { translate?: number } }).axis : undefined
      const bake = axis?.translate ?? 0
      const leafFrame = axis !== undefined && group.box !== undefined ? { x: group.box.x ?? 0, y: group.box.y ?? 0 } : undefined
      // (a guide's group item -- an axis's, a title's -- is held as its box: drawn before what the guide holds, its stroke in front
      // after; as vega draws a group item's box, only when it has a fill or a stroke)
      const box = group.box !== undefined && (group.box.fill || group.box.stroke) ? group.box : undefined
      const boxFg = group.boxFg !== undefined && group.boxFg.stroke ? group.boxFg : undefined
      const guideBox = box !== undefined && (box as { _itemBounds?: unknown })._itemBounds === undefined && (paintsGradient(box) || (boxFg !== undefined && isGradientPaint(boxFg.stroke))) ? groupGradientBox(group) : undefined
      // (vega draws a group item's box in the frame of the group around it, which is where a gradient it paints as a pattern sits)
      const outer = { x: -(group.x ?? 0), y: -(group.y ?? 0) }
      if (box !== undefined) renderLeafItem(box, ctx, scene, guideBox, 0, outer)
      // (a guide group item's `clip` clips what it holds -- not its box before it, nor its stroke in front after it -- to its box)
      const clipBox = (group as unknown as { contentClipBox?: { x?: number; y?: number; w: number; h: number } }).contentClipBox
      let clipped = false
      try {
        for (const item of scopeInPaintOrder(group.items ?? [])) {
          const isBg = (item as { _bg?: boolean })._bg === true
          if (clipBox !== undefined && !isBg && !clipped) {
            ctx.save(); clipped = true; clipTo(ctx, undefined, 0, 0, clipBox.x ?? 0, clipBox.y ?? 0, clipBox.w, clipBox.h)
          } else if (clipped && isBg) { clipped = false; ctx.restore() }
          if (isGroup(item)) renderGroup(item, ctx, scene, gw, gh, opts)
          // (a leaf whose bounds the pass never measured: vega's canvas draws only what meets the view's bounds, see `_unmeasured`)
          else if ((item as { _unmeasured?: boolean })._unmeasured === true) continue
          // (vega draws a group item's box in the frame around it, at `x || 0`: at a position that is not a number the canvas draws no box)
          else if (isBg && !placedAt(group)) continue
          else if (isBg) renderLeafItem(item, ctx, scene, bgBox, bake, (item as { _frame?: Frame })._frame ?? (item === group.items![0] || item === group.items![group.items!.length - 1] ? outer : undefined))
          else renderLeafItem(item, ctx, scene, undefined, bake, (item as { _frame?: Frame })._frame ?? leafFrame)
        }
      } finally {
        // (also when a context call throws: the save made for the clip is balanced, as the group's own is)
        if (clipped) ctx.restore()
      }
      if (boxFg !== undefined) renderLeafItem(boxFg, ctx, scene, guideBox, 0, outer)
    } finally {
      ctx.restore()
    }
    return
  }
  if (group.clip === true) {
    ctx.save()
    try {
      clipTo(ctx, group.clipPathD, group.x ?? 0, group.y ?? 0, 0, 0, plotW, plotH)
      renderMark(type, measured(group), ctx, scene, opts)
    } finally {
      ctx.restore()
    }
    return
  }
  renderMark(type, measured(group), ctx, scene, opts)
}

/** Clip to the path `d` moved by (tx, ty), or, with none, to the box (x, y, w, h). */
function clipTo(ctx: CanvasLike, d: string | undefined, tx: number, ty: number, x: number, y: number, w: number, h: number): void {
  ctx.beginPath()
  if (d !== undefined) tracePath(ctx, parsePathData(d), tx, ty)
  else ctx.rect(x, y, w, h)
  ctx.clip()
}

/** The definition a `url(#id)` paint (or `url(#p_id)`, a radial gradient's pattern) names in the scene's defs. */
function urlDef(p: string, defs: SceneDefs[] | undefined): SceneDef | undefined {
  const m = /^url\(#(?:p_)?([^)]+)\)$/.exec(p)
  return m === null ? undefined : defs?.find((d) => d.id === m[1])
}

/** Resolve a paint value; `{gradient: id}` resolves through scene defs. */
function resolvePaint(
  paint: string | { gradient: string } | object | undefined,
  ctx: CanvasLike,
  defs: SceneDefs[] | undefined,
  bbox: { x1: number; y1: number; x2: number; y2: number } | null,
): unknown {
  if (paint == null) return undefined
  // (a gradient object, vega's own paint: its definition is a function of it; a string is a color, or a gradient referenced as
  // `url(#gradient_N)`, matching the SVG serialization; `{gradient: id}` names its definition)
  const def: SceneDef | undefined = isGradientObject(paint) ? gradientDefOf(paint)
    : typeof paint === 'string' ? urlDef(paint, defs)
    : defs?.find((d) => d.id === (paint as { gradient: string }).gradient)
  if (!def || !bbox) {
    // Dangling gradient reference (no def): pass the reference through so the
    // record matches the SVG serialization.
    return typeof paint === 'string' ? paint : undefined
  }
  const w = bbox.x2 - bbox.x1
  const h = bbox.y2 - bbox.y1
  const p = (v: number | undefined, d: number): number => (v != null ? v : d)
  let g
  if (def.kind === 'radial') {
    if (!ctx.createRadialGradient) return undefined
    // vega-scenegraph canvas gradient(): coordinates are fractions of the item's box, radii of its larger side
    g = ctx.createRadialGradient(
      bbox.x1 + p(def.x1, 0.5) * w, bbox.y1 + p(def.y1, 0.5) * h, Math.max(w, h) * p(def.r1, 0),
      bbox.x1 + p(def.x2, 0.5) * w, bbox.y1 + p(def.y2, 0.5) * h, Math.max(w, h) * p(def.r2, 0.5),
    )
  } else if (def.x1 != null || def.y1 != null || def.x2 != null || def.y2 != null) {
    const x1 = p(def.x1, 0), y1 = p(def.y1, 0), x2 = p(def.x2, 1), y2 = p(def.y2, 0)
    if (!(x1 === x2 || y1 === y2 || w === h)) {
      // not axis aligned: vega's canvas renders the gradient into a w x h image in normalized box coordinates and paints with a
      // no-repeat pattern of it (#2365) -- a pattern sits at the origin of the context, not at the item
      const pattern = diagonalGradient(ctx, def.colorStops, x1, y1, x2, y2, w, h)
      if (pattern !== undefined) return pattern
    }
    g = ctx.createLinearGradient(
      bbox.x1 + x1 * w, bbox.y1 + y1 * h,
      bbox.x1 + x2 * w, bbox.y1 + y2 * h,
    )
  } else {
    // (a legend's vertical gradient runs bottom to top; a horizontal one, and one with no coordinates of its own -- a paint that
    // names its own id -- left to right, the SVG default and vega's canvas default)
    const horiz = def.direction !== 'vertical'
    // SVG objectBoundingBox fractions applied to the element's bbox.
    const fx0 = horiz ? 0 : 0, fy0 = horiz ? 0 : 1
    const fx1 = horiz ? 1 : 0, fy1 = horiz ? 0 : 0
    g = ctx.createLinearGradient(
      bbox.x1 + fx0 * w, bbox.y1 + fy0 * h,
      bbox.x1 + fx1 * w, bbox.y1 + fy1 * h,
    )
  }
  for (const stop of def.colorStops) g.addColorStop(stop.offset, stop.color)
  // (the reference an svg paint writes for it: a radial gradient is reached through its pattern)
  ;(g as unknown as { __gradId?: string }).__gradId = (def.kind === 'radial' ? 'p_' : '') + def.id
  return g
}

interface Bbox { x1: number; y1: number; x2: number; y2: number }

/** vega-scenegraph util/canvas/gradient.js, the non-axis-aligned branch: the gradient in an image, as a no-repeat pattern. */
function diagonalGradient(ctx: CanvasLike, stops: ReadonlyArray<{ offset: number; color: string }>, x1: number, y1: number, x2: number, y2: number, w: number, h: number): unknown {
  if (!ctx.createPattern || !(w > 0) || !(h > 0)) return undefined
  const host = (ctx as unknown as { canvas?: { ownerDocument?: { createElement(tag: string): unknown } } }).canvas
  const g = globalThis as unknown as { document?: { createElement(tag: string): unknown }; OffscreenCanvas?: new (w: number, h: number) => unknown }
  const doc = host?.ownerDocument ?? g.document
  let image: { width: number; height: number; getContext(type: string): CanvasLike | null } | undefined
  if (doc) {
    image = doc.createElement('canvas') as typeof image
    if (image) { image.width = Math.ceil(w); image.height = Math.ceil(h) }
  } else if (g.OffscreenCanvas) {
    image = new g.OffscreenCanvas(Math.ceil(w), Math.ceil(h)) as typeof image
  }
  const ictx = image?.getContext('2d')
  if (!image || !ictx) return undefined
  ictx.scale(w, h)
  const gradient = ictx.createLinearGradient(x1, y1, x2, y2)
  for (const stop of stops) gradient.addColorStop(stop.offset, stop.color)
  ictx.fillStyle = gradient
  ictx.fillRect(0, 0, w, h)
  return ctx.createPattern(image, 'no-repeat') ?? undefined
}

/** Whether a group item's position is two finite numbers as vega reads it (`x || 0`): where its canvas can draw the item's box. */
function placedAt(g: SceneGroup): boolean {
  return Number.isFinite(+((g.x || 0) as number)) && Number.isFinite(+((g.y || 0) as number))
}

/**
 * The box a gradient is laid over: vega's `item.bounds`, which is the item's bounds with its stroke (a miter join for arcs, symbols
 * and paths) -- or, for a line / area / trail, the bounds of the whole mark, held by its first item.
 */
function gradientBox(it: SceneItem, mark?: SceneGroup, miter = true): Bbox | undefined {
  if (!paintsGradient(it)) return undefined
  const b = mark ? boundTypedMark(new Bounds(), mark) : boundLeaf(new Bounds(), it, miter)
  return boxOf(b)
}

/** A box of bounds: none when they are empty. */
const boxOf = (b: Bounds): Bbox | undefined => (b.empty() ? undefined : { x1: b.x1, y1: b.y1, x2: b.x2, y2: b.y2 })

/** The bounds of a group item in its own frame (its origin where its content starts): what a gradient on its box is laid over. */
function groupGradientBox(group: SceneGroup): Bbox | undefined {
  const b = boundLeaf(new Bounds(), { ...group, x: 0, y: 0 } as unknown as SceneItem, true)
  return boxOf(b)
}

/**
 * The box a gradient on a guide's leaf is laid over: vega's `item.bounds` of the item the leaf stands for, in the frame the leaf is
 * drawn in. A group item's box carries its item's bounds (`_itemBounds`, in its own frame: a legend's, an entry's, an axis's); a
 * legend's strip or band is a rect item, a rule (an axis's tick, grid line or domain) a rule item, a symbol a symbol item (its
 * stroke's miter included). `bake` is the shift the scene baked into an axis's leaves, which vega's bounds do not hold: for a turned
 * leaf, whose gradient is laid in its turned frame, it comes back out.
 */
function leafGradientBox(it: SceneItem, bake = 0): Bbox | undefined {
  if (!paintsGradient(it)) return undefined
  const own = (it as unknown as Record<string, unknown>)._itemBounds as Bbox | undefined
  if (own !== undefined) {
    const x = it.x ?? 0
    const y = it.y ?? 0
    return { x1: own.x1 + x, y1: own.y1 + y, x2: own.x2 + x, y2: own.y2 + y }
  }
  const part = it._part
  const b = part === 'gradient' || part === 'band' ? stripBounds(it)
    : it.path == null && it.text == null && it.shape == null ? boundLeaf(new Bounds(), { ...it, _kind: 'rule' } as SceneItem, false, 'rule')
    : part === 'symbol' ? boundLeaf(new Bounds(), it, true, 'symbol')
    : boundLeaf(new Bounds(), it, true)
  if (bake && itemAngle(it) && !b.empty()) b.translate(-bake, -bake)
  return boxOf(b)
}

/** A legend's strip or band, a rect item (drawn as the path of its box at its position): its box and its stroke, no miter. */
function stripBounds(it: SceneItem): Bounds {
  const x = it.x ?? 0
  const y = it.y ?? 0
  const w = Number(it.width) || 0
  const h = Number(it.height) || 0
  return boundStroke(new Bounds().set(Math.min(x, x + w), Math.min(y, y + h), Math.max(x, x + w), Math.max(y, y + h)), it)
}

/** Compute the bbox of parsed segments (for objectBoundingBox gradients). */
function segsBbox(segs: PathSeg[]): Bbox {
  const bb: Bbox = { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity }
  const add = (x: number, y: number): void => {
    if (x < bb.x1) bb.x1 = x
    if (y < bb.y1) bb.y1 = y
    if (x > bb.x2) bb.x2 = x
    if (y > bb.y2) bb.y2 = y
  }
  let cx = 0, cy = 0
  for (const s of segs) {
    if ('x' in s && 'y' in s) { add(s.x, s.y); cx = s.x; cy = s.y }
    else if ('x' in s) { add(s.x, cy); cx = s.x }
    else if ('y' in s) { add(cx, s.y); cy = s.y }
    if ('c1x' in s) { add(s.c1x, s.c1y); add(s.c2x, s.c2y) }
    if ('c2x' in s && !('c1x' in s)) { add(s.c2x, s.c2y) }
    if ('cx' in s && !('c2x' in s) && !('c1x' in s)) { add(s.cx, s.cy) }
  }
  if (!Number.isFinite(bb.x1)) return { x1: 0, y1: 0, x2: 0, y2: 0 }
  return bb
}

/**
 * Paint a traced path exactly like vega-scenegraph's canvas `drawPath`
 * (util/canvas/draw.js + fill.js + stroke.js):
 *   - opacity 0 paints nothing;
 *   - fill: globalAlpha = opacity * fillOpacity (skipped when 0);
 *   - stroke: skipped for strokeWidth <= 0 (default 1); globalAlpha =
 *     opacity * strokeOpacity; lineCap/lineJoin/miterLimit/dash/dashOffset are
 *     ALWAYS (re)set from the item, so one item's cap never leaks into the next;
 *   - blend sets globalCompositeOperation.
 * `bbox` overrides the path bounds used to place objectBoundingBox gradients.
 */
function paintPath(
  ctx: CanvasLike,
  segs: PathSeg[] | (() => PathSeg[]),
  it: SceneItem,
  defs: SceneDefs[] | undefined,
  op: 'auto' | 'fill' | 'stroke',
  bbox?: Bbox,
  path?: unknown,
): void {
  const opacity = it.opacity == null ? 1 : (it.opacity as number)
  if (opacity === 0) return
  const fill = op === 'stroke' ? undefined : it.fill
  const stroke = op === 'fill' ? undefined : it.stroke
  // Gradient resolution is the only consumer of the bbox; skip the segment walk
  // for the common solid-paint case (thousands of symbols per frame).
  const bb = bbox ?? (isGradientPaint(fill) || isGradientPaint(stroke) ? segsBbox(typeof segs === 'function' ? segs() : segs) : null)
  const rec = it as unknown as Record<string, unknown>
  if (rec.blend != null) ctx.globalCompositeOperation = String(rec.blend)
  // (vega's canvas draws a paint only when it is truthy: an empty string is none, while its SVG writes the attribute)
  if (isPaint(fill) && fillWith(ctx, it, fill, opacity, defs, bb)) {
    if (path === undefined) ctx.fill()
    else ctx.fill(path)
  }
  if (isPaint(stroke) && strokeWith(ctx, it, stroke, opacity, defs, bb)) {
    if (path === undefined) ctx.stroke()
    else ctx.stroke(path)
    ctx.setLineDash([])
  }
  if (rec.blend != null) ctx.globalCompositeOperation = 'source-over'
  ctx.globalAlpha = 1
}


/**
 * Set the alpha and style an item's fill paints with (dangling references and non-string paints as their string form); false, with
 * nothing set, when it paints nothing (no alpha). Both the path and the text painters fill so.
 */
function fillWith(ctx: CanvasLike, it: SceneItem, fill: unknown, opacity: number, defs: SceneDefs[] | undefined, box: Bbox | null): boolean {
  const a = opacity * (it.fillOpacity == null ? 1 : (it.fillOpacity as number))
  if (!(a > 0)) return false
  ctx.globalAlpha = a
  const paint = resolvePaint(fill as Parameters<typeof resolvePaint>[0], ctx, defs, box)
  ctx.fillStyle = (paint !== undefined ? paint : String(fill)) as string
  return true
}

/** The same for a stroke: its alpha, style and line style; false when it paints nothing (no width or no alpha). */
function strokeWith(ctx: CanvasLike, it: SceneItem, stroke: unknown, opacity: number, defs: SceneDefs[] | undefined, box: Bbox | null): boolean {
  const lw = it.strokeWidth != null ? (it.strokeWidth as number) : 1
  const a = opacity * (it.strokeOpacity == null ? 1 : (it.strokeOpacity as number))
  if (!(lw > 0 && a > 0)) return false
  ctx.globalAlpha = a
  const paint = resolvePaint(stroke as Parameters<typeof resolvePaint>[0], ctx, defs, box)
  if (paint !== undefined) ctx.strokeStyle = paint
  lineStyle(ctx, it, lw)
  return true
}

/** An item's line style, as both the path and the text painters set it before a stroke. */
function lineStyle(ctx: CanvasLike, it: SceneItem, lw: number): void {
  ctx.lineWidth = lw
  ctx.lineCap = it.strokeCap || 'butt'
  ctx.lineJoin = it.strokeJoin || 'miter'
  ctx.miterLimit = it.strokeMiterLimit != null ? it.strokeMiterLimit : 4
  ctx.setLineDash((it.strokeDash as number[] | undefined) ?? [])
  if (ctx.lineDashOffset !== undefined || it.strokeDashOffset != null) ctx.lineDashOffset = it.strokeDashOffset || 0
}

const itemAngle = (it: SceneItem): number | undefined => (it as Record<string, unknown>).angle as number | undefined

/** The origin of the frame vega draws a leaf in, in the frame the scene holds the leaf in. */
interface Frame { x: number; y: number }

/**
 * Whether a paint is a gradient vega's canvas draws as a pattern (a linear one that is not axis aligned): a pattern sits at the origin
 * of the frame it is painted in, so such a leaf is painted in the frame vega paints it in.
 */
function paintsPattern(p: unknown, defs: SceneDefs[] | undefined): boolean {
  if (p == null || (typeof p !== 'object' && typeof p !== 'string')) return false
  let def: SceneDef | undefined
  if (isGradientObject(p)) def = gradientDefOf(p)
  else if (typeof p === 'string') {
    def = urlDef(p, defs)
  }
  if (def === undefined || def.kind === 'radial' || (def.x1 == null && def.y1 == null && def.x2 == null && def.y2 == null)) return false
  return (def.x1 ?? 0) !== (def.x2 ?? 1) && (def.y1 ?? 0) !== (def.y2 ?? 0)
}

/** Whether a symbol's shape is the circle: its name, or a shape that is no text or an empty one (vega-scenegraph 5.3.3 `symbols`). */
const isCircle = (shape: unknown): boolean => typeof shape !== 'string' || shape === '' || shape === 'circle'

/**
 * Build the path of a symbol of `shape` and radius `r` at (x, y), turned by `angle` degrees, at full precision, as vega's canvas draws a
 * symbol: a circle as one full-turn arc about the item's origin (the same curve as two half turns, rasterized a pixel or two
 * differently by WebKit and Firefox), any other shape from its own segments. Returns the segments the paint reads. `inFrame`: any
 * shape is built in the item's frame, and a circle of no radius is its segments' lone point. `plain`: neither paint is a gradient.
 */
function traceSymbol(ctx: CanvasLike, shape: string | undefined, r: number, x: number, y: number, angle: number, inFrame?: boolean, plain?: boolean, inverse?: boolean): PathSeg[] {
  const arc = isCircle(shape) && (r > 0 || !inFrame)
  // (an arc-drawn circle's segments are read only for a gradient's box)
  const segs = arc && plain ? NO_SEGS : symbolSegs(shape, r)
  if (arc) buildInItemFrame(ctx, x, y, angle, 1, 1, r, inverse)
  else traceSegs(ctx, segs, x, y, angle, inFrame || inverse, inverse)
  return segs
}

/** Trace `segs` at (x, y): built in the frame turned by `angle` when it turns, or when `inFrame`; else moved there. */
function traceSegs(ctx: CanvasLike, segs: PathSeg[], x: number, y: number, angle: number, inFrame?: boolean, inverse?: boolean): void {
  if (angle || inFrame) buildInItemFrame(ctx, x, y, angle, 1, 1, segs, inverse)
  else { ctx.beginPath(); tracePath(ctx, segs, x, y) }
}

/**
 * Draw and paint one symbol item (`traceSymbol`; vega's canvas draws it at `item.x || 0`, `item.y || 0`: a NaN or missing position is
 * 0). `inFrame`, `plain`: see `traceSymbol` (the caller knows no paint is a gradient: no gradient box is looked for).
 */
function paintSymbol(ctx: CanvasLike, it: SceneItem, defs: SceneDefs[] | undefined, inFrame?: boolean, plain?: boolean): void {
  const rec = it as Record<string, unknown>
  const box = plain ? undefined : gradientBox(it)
  // A symbol whose fill or stroke is a gradient is built as vega's canvas builds it, up to the paint: in its own frame, let go by its
  // inverse (see `buildInItemFrame`); a save around it then puts back the exact transform the inverse leaves an ulp off, so the items
  // after it are where a full repaint, or an appended frame, draws them. (A throw in between is undone by the mark's own save.)
  const g = box !== undefined
  if (g) ctx.save()
  paintPath(ctx, traceSymbol(ctx, rec.shape as string | undefined, radiusOfSize(it), it.x || 0, it.y || 0, (rec.angle as number) || 0, inFrame, plain, g), it,
    defs, 'auto', box)
  if (g) ctx.restore()
}

/** A symbol item's radius, from its size (an area). */
const radiusOfSize = (it: SceneItem): number => Math.sqrt((it.size as number) ?? SYMBOL_DEFAULT_SIZE) / 2

function renderLeafItem(it: SceneItem, ctx: CanvasLike, scene: SceneRoot, box?: Bbox, bake = 0, frame?: Frame): void {
  const defs = scene.defs
  if (frame !== undefined && (frame.x !== 0 || frame.y !== 0) && (paintsPattern(it.fill, defs) || paintsPattern(it.stroke, defs))) {
    // the same leaf, at the same place, in vega's frame
    const fx = frame.x
    const fy = frame.y
    const moved = { ...it, x: (it.x ?? 0) - fx, y: (it.y ?? 0) - fy, ...(it.x2 != null ? { x2: it.x2 - fx } : {}), ...(it.y2 != null ? { y2: it.y2 - fy } : {}) } as SceneItem
    const clip = (it as unknown as Record<string, unknown>)._clip as { x?: number; y?: number } | undefined
    if (clip) (moved as unknown as Record<string, unknown>)._clip = { ...clip, x: (clip.x ?? 0) - fx, y: (clip.y ?? 0) - fy }
    // (the box of a group it stands for, as given, is in the scene's frame; its own bounds move with it)
    const bbox = box ?? leafGradientBox(it, bake)
    ctx.save()
    try {
      ctx.translate(fx, fy)
      renderLeafItem(moved, ctx, scene, bbox && { x1: bbox.x1 - fx, y1: bbox.y1 - fy, x2: bbox.x2 - fx, y2: bbox.y2 - fy }, bake)
    } finally {
      ctx.restore()
    }
    return
  }
  // Path items (legend entries, tick labels' misc paths)
  if (it.path != null) {
    const tx = it.x ?? 0
    const ty = it.y ?? 0
    ctx.beginPath()
    // (a group item's box stroked in front is filled where the stroked box is: see `_canvasPath`)
    const rec = it as unknown as Record<string, unknown>
    // a guide's symbol (a legend's): drawn from its shape and radius, as vega's canvas draws it, not from the rounded SVG text
    const symbolRadius = rec._symbolRadius as number | undefined
    const segs = symbolRadius !== undefined ? symbolSegs(rec._symbolShape as string | undefined, symbolRadius)
      : parsePathData((rec._canvasPath as string | undefined) ?? it.path)
    // A clipped legend symbol (clipHeight): clip to the entry's laid-out
    // rect (0,0,w,h) in the item's local frame, matching the SVG renderer's
    // clipPath defs.
    const clip = (it as unknown as Record<string, unknown>)._clip as { x?: number; y?: number; w: number; h: number } | undefined
    if (clip) {
      ctx.save()
      clipTo(ctx, undefined, 0, 0, clip.x ?? 0, clip.y ?? 0, clip.w, clip.h)
    }
    try {
      // (a gradient-painted guide symbol is built as vega builds it, as `paintSymbol` builds one)
      const g = symbolRadius !== undefined && paintsGradient(it)
      if (g) ctx.save()
      if (symbolRadius !== undefined) {
        traceSymbol(ctx, rec._symbolShape as string | undefined, symbolRadius, tx, ty, itemAngle(it) ?? 0, false, false, g)
      } else {
        // (turned, the SVG element carries translate(x,y) rotate(angle): built in that frame)
        traceSegs(ctx, segs, tx, ty, itemAngle(it) || 0)
      }
      paintPath(ctx, segs, it, defs, 'auto', box ?? leafGradientBox(it))
      if (g) ctx.restore()
    } finally {
      if (clip) ctx.restore()
    }
    return
  }
  // Symbol items (circle arc path): the SVG leaf renderer draws
  // `M{r},0A{r},{r}…` translated by (x, y) — trace the same path so records
  // match exactly (including gradient bboxes).
  if (it.shape != null && it.radius != null) {
    const segs = leafCircleSegs(it.radius)
    if (itemAngle(it)) {
      traceSegs(ctx, segs, it.x ?? 0, it.y ?? 0, itemAngle(it)!)
      paintPath(ctx, segs, it, defs, 'auto')
      return
    }
    ctx.beginPath()
    const moved = segs.map((s) => {
      if (s.cmd === 'Z') return s
      const o = { ...s } as unknown as Record<string, number>
      if (typeof o.x === 'number') o.x += it.x ?? 0
      if (typeof o.y === 'number') o.y += it.y ?? 0
      return o as unknown as typeof s
    })
    tracePath(ctx, moved)
    paintPath(ctx, moved, it, defs, 'auto', leafGradientBox(it))
    return
  }
  if (it._kind === 'text' || (it._kind === undefined && it.text != null)) {
    renderTextItem(it, ctx, defs, bake)
    return
  }
  // Line items (rules)
  if (it.stroke != null) paintRule(ctx, it, defs, leafGradientBox(it))
}

/** A rule item: the line from (x, y) to (x2, y2) (a missing end is its start), stroked; `box`: what a gradient is laid over. */
function paintRule(ctx: CanvasLike, it: SceneItem, defs: SceneDefs[] | undefined, box: Bbox | undefined): void {
  const x = it.x ?? 0
  const y = it.y ?? 0
  const x2 = it.x2 ?? x
  const y2 = it.y2 ?? y
  ctx.beginPath()
  ctx.moveTo(x, y)
  ctx.lineTo(x2, y2)
  paintPath(ctx, [{ cmd: 'M', x, y }, { cmd: 'L', x: x2, y: y2 }] as PathSeg[], it, defs, 'stroke', box)
}

/**
 * A guide leaf symbol's outline, as the SVG leaf renderer writes it about the origin: `M r,0 A r,r,0,1,1,-r,0 A r,r,0,1,1,r,0`
 * with r printed whole when it is an integer and to 3 digits otherwise; these are the segments that text reads back as. (A
 * radius that does not print as a number is read from the text, as it always was.)
 */
function leafCircleSegs(r: number): PathSeg[] {
  const rNum = Number.isInteger(r) ? r : Math.round(r * 1000) / 1000
  if (!Number.isFinite(rNum)) {
    const t = String(rNum)
    return parsePathData(`M${t},0A${t},${t},0,1,1,${-t},0A${t},${t},0,1,1,${t},0`)
  }
  const v = rNum + 0
  return [
    { cmd: 'M', x: v, y: 0 },
    { cmd: 'A', rx: v, ry: v, rot: 0, large: 1, sweep: 1, x: -v + 0, y: 0 },
    { cmd: 'A', rx: v, ry: v, rot: 0, large: 1, sweep: 1, x: v, y: 0 },
  ]
}

/**
 * Draw one text item like vega-scenegraph's canvas text `draw` (marks/text.js):
 * opacity 0 / non-positive font size / empty text paint nothing; the anchor,
 * rotation, dx/dy and baseline offset come from `textItemDesc` (the same
 * geometry the SVG `transform` is built from); `textAlign` is the item's align
 * or `left`; fill AND stroke are painted (text can be outlined).
 */
function renderTextItem(it: SceneItem, ctx: CanvasLike, defs: SceneDefs[] | undefined, bake = 0): void {
  const opacity = it.opacity == null ? 1 : (it.opacity as number)
  if (opacity === 0 || (it as Record<string, unknown>).fontSize as number <= 0) return
  const d = textItemDesc(it)
  if (it.text == null || (typeof it.text === 'string' && it.text.length === 0)) return
  const rec = it as Record<string, unknown>
  ctx.save()
  try {
    ctx.font = fontString(it)
    ctx.textAlign = it.align || 'left'
    ctx.textBaseline = 'alphabetic'
    if (rec.blend != null) ctx.globalCompositeOperation = String(rec.blend)
    let x = d.px
    let y = d.py
    if (d.angle) {
      ctx.translate(d.px, d.py)
      ctx.rotate((d.angle * Math.PI) / 180)
      x = d.ox
      y = d.oy
    }
    // (the one paint test of every painter: an empty paint paints nothing here either)
    const fillOk = isPaint(it.fill)
    const strokeOk = isPaint(it.stroke)
    // (a gradient is laid over the item's bounds, as vega's canvas does: the text's box)
    const box = leafGradientBox(it, bake) ?? null
    for (let i = 0; i < d.lines.length; i++) {
      const str = d.lines[i]!
      const ly = i === 0 ? y : y + i * d.lineHeight
      // No fourth (maxWidth) argument: a real CanvasRenderingContext2D coerces `false` to 0 and can suppress the glyphs.
      if (fillOk && fillWith(ctx, it, it.fill, opacity, defs, box)) ctx.fillText(str, x, ly)
      if (strokeOk && ctx.strokeText && strokeWith(ctx, it, it.stroke, opacity, defs, box)) ctx.strokeText(str, x, ly)
    }
  } finally {
    ctx.restore()
  }
}

/** Whether an item's fill or stroke is a gradient. */
const paintsGradient = (it: SceneItem): boolean => isGradientPaint(it.fill) || isGradientPaint(it.stroke)

function isGradientPaint(p: unknown): boolean {
  return (typeof p === 'string' && p.startsWith('url(#'))
    || (p != null && typeof p === 'object' && 'gradient' in (p as object))
}

/**
 * Build a path in an item's own frame the way vega's mark `draw` does: translate to
 * (x, y), rotate by `angle`, scale (path marks), build, and let the transform go
 * BEFORE the caller fills/strokes (a canvas path is stored in device space, so the
 * stroke width is not rotated or scaled). `build`: what builds the path, as a function, as segments to trace, or as a circle's
 * radius (no closure per item for the commonest two).
 */
function buildInItemFrame(ctx: CanvasLike, x: number, y: number, angle: number, sx: number, sy: number, build: (() => void) | PathSeg[] | number, inverse?: boolean): void {
  // `inverse`: the frame goes as vega's markItemPath draw lets it go, by its inverse (rotate back, translate back), not by a restore.
  // The device-space path is the same, but WebKit (27) rasterizes a fill whose path was built under a transform that a `restore`
  // then replaced a pixel differently at a hard gradient stop (a legend symbol's radial ring: canvas-guide-gradient-entries); the
  // caller that asks for it puts the exact transform back after the paint (see `paintSymbol`).
  // (`inverse` is asked for an unscaled frame only: a scale's inverse is not exact)
  const a = angle ? (angle * Math.PI) / 180 : 0
  if (!inverse) ctx.save()
  try {
    ctx.translate(x, y)
    if (a) ctx.rotate(a)
    if (sx !== 1 || sy !== 1) ctx.scale(sx, sy)
    ctx.beginPath()
    // (segments are traced at the origin; a number is a circle's radius: one full-turn arc about the origin)
    if (typeof build === 'number') { ctx.moveTo(build, 0); ctx.arc(0, 0, build, 0, 2 * Math.PI, false) }
    else if (Array.isArray(build)) tracePath(ctx, build)
    else build()
  } finally {
    if (!inverse) ctx.restore()
    else { if (a) ctx.rotate(-a); ctx.translate(-x, -y) }
  }
}

/**
 * Whether `b` may join a batched run whose items are like `a`: the same shape (none is a circle), size and paint. A field is compared
 * as its text in a run key would be (none as nothing, an array as its items joined by commas, anything else as its string), the text
 * written only when the two values are not the same value, two numbers, or two arrays of the same items.
 */
function sameRun(a: SceneItem, b: SceneItem): boolean {
  const ra = a as Record<string, unknown>
  const rb = b as Record<string, unknown>
  return alike(a.size, b.size) && alike(a.fill, b.fill) && alike(ra.shape ?? 'circle', rb.shape ?? 'circle') && alike(a.stroke, b.stroke)
    && alike(a.strokeWidth, b.strokeWidth) && alike(ra.angle, rb.angle) && alike(ra.opacity, rb.opacity) && alike(ra.fillOpacity, rb.fillOpacity)
    && alike(ra.strokeOpacity, rb.strokeOpacity) && alike(ra.strokeDash, rb.strokeDash) && alike(a.strokeCap, b.strokeCap)
    && alike(a.strokeJoin, b.strokeJoin) && alike(a.strokeDashOffset, b.strokeDashOffset) && alike(a.strokeMiterLimit, b.strokeMiterLimit)
    && alike(ra.blend, rb.blend)
}

/** Two run-key fields that read the same (`sameRun`; an array's string is its items joined by commas). */
const alike = (u: unknown, v: unknown): boolean => u === v
  || (typeof u === 'number' && typeof v === 'number' ? u !== u && v !== v
    : (Array.isArray(u) && Array.isArray(v) && u.length === v.length && u.every((x, i) => x === v[i])) || String(u ?? '') === String(v ?? ''))

/** No segments: what a painter that reads none is given. */
const NO_SEGS: PathSeg[] = []

/** A path object a run of symbols can be assembled in (`Path2D`). */
interface RunPath extends PathSink {
  addPath(path: RunPath): void
}

/**
 * A new empty `Path2D`, when the context is a browser's 2D context (a page's or an OffscreenCanvas's); null for any other
 * context (a recording, a test double, a node canvas), which gets the symbols on its own current path.
 *
 * Why it exists: Blink measures the whole path on every `closePath`, so closing N symbols one after another in a path that
 * keeps growing costs N squared (100k squares: 17 seconds, circles, which never close, 0.2). A closed symbol traced as a
 * `Path2D` of its own and then added to the run's path closes in constant time, with the same points, so the same pixels.
 */
function runPath(ctx: CanvasLike): RunPath | null {
  const g = globalThis as unknown as { Path2D?: new () => RunPath; CanvasRenderingContext2D?: abstract new () => unknown; OffscreenCanvasRenderingContext2D?: abstract new () => unknown }
  if (typeof g.Path2D !== 'function') return null
  const isPage = typeof g.CanvasRenderingContext2D === 'function' && ctx instanceof g.CanvasRenderingContext2D
  const isOffscreen = typeof g.OffscreenCanvasRenderingContext2D === 'function' && ctx instanceof g.OffscreenCanvasRenderingContext2D
  return isPage || isOffscreen ? new g.Path2D() : null
}

/**
 * Large symbol groups are almost always a dense scatter with a handful of
 * paints. Batch consecutive same-paint items into one path so a 100k-point
 * repaint is one fill/stroke per run instead of one per item.
 */
function renderSymbolRuns(items: SceneItem[], ctx: CanvasLike, defs: SceneDefs[] | undefined): void {
  // (`its[from, to)` each in its own frame; `plain`: no paint of theirs is a gradient)
  const paintEach = (its: readonly SceneItem[], plain: boolean, from = 0, to = its.length): void => {
    for (let k = from; k < to; k++) paintSymbol(ctx, its[k]!, defs, true, plain)
  }
  /** `its[from, to)`, items of one paint, as one path and one fill / stroke. */
  const paintAsOne = (its: readonly SceneItem[], from = 0, to = its.length): void => {
    const first = its[from]!
    const shape0 = (first as Record<string, unknown>).shape as string | undefined
    const closed = !isCircle(shape0) && symbolSegs(shape0, radiusOfSize(first)).some((sg) => sg.cmd === 'Z')
    const whole = closed ? runPath(ctx) : null
    if (whole !== null) {
      for (let k = from; k < to; k++) {
        const it = its[k]!
        const one = runPath(ctx)!
        tracePath(one, symbolSegs(shape0, radiusOfSize(it)), it.x || 0, it.y || 0)
        whole.addPath(one)
      }
      paintPath(ctx, [], first, defs, 'auto', undefined, whole)
      return
    }
    ctx.beginPath()
    for (let k = from; k < to; k++) {
      const it = its[k]!
      const x = it.x || 0
      const y = it.y || 0
      const r = radiusOfSize(it)
      const shape = (it as Record<string, unknown>).shape as string | undefined
      if (isCircle(shape)) {
        ctx.moveTo(x + r, y)
        ctx.arc(x, y, r, 0, 2 * Math.PI, false)
      } else {
        tracePath(ctx, symbolSegs(shape, r), x, y)
      }
    }
    paintPath(ctx, [], first, defs, 'auto')
  }
  // (the runs `items[from, to)`: consecutive items alike in shape, size and paint, `sameRun`)
  for (let from = 0, to = 1; from < items.length; to++) {
    if (to < items.length && sameRun(items[from]!, items[to]!)) continue
    const first = items[from]!
    let own = !!first.angle
    for (let k = from; k < to && !own; k++) own = paintsGradient(items[k]!)
    // (one path per run only where it paints what one path per item paints: an opaque, unblended run that fills or strokes, not
    // both -- render.ts `batchablePaint`, as the SVG batches; a run shares its paint, so its first item speaks for it. A run that
    // is not, goes in stretches of items whose ink is apart, one path a stretch, in order: overlap-batch.ts `ordered`. A run of one
    // is its item, as a stretch of one is, and a run of two one stretch when the two are apart, else each alone, without a grid)
    if (own) paintEach(items, false, from, to)
    else if (batchablePaint(first)) paintAsOne(items, from, to)
    else if (to - from < 2) paintEach(items, true, from, to)
    else {
      let ls = new SymbolLayers(undefined, true)
      let start = from
      for (let i = from; i <= to; i++) {
        if (i < to && ls.add(items[i]!) >= 0) continue
        // (the layers of the items so far, in order; then a symbol the layers cannot hold -- its ink unbounded, or too large for the
        // grid -- alone where it stands)
        const byLayer: SceneItem[][] = []
        ls.layerOf.forEach((l, k) => (byLayer[l] ??= []).push(items[start + k]!))
        for (const layer of byLayer) {
          if (layer.length > 1) paintAsOne(layer)
          else paintEach(layer, true)
        }
        if (i < to) paintEach(items, true, i, i + 1)
        ls = new SymbolLayers(undefined, true)
        start = i + 1
      }
    }
    from = to
  }
}

function renderMark(type: string, group: SceneGroup, ctx: CanvasLike, scene: SceneRoot, opts: RenderCanvasOptions = {}): void {
  const defs = scene.defs
  switch (type) {
    case 'line':
    case 'area': {
      const geometry = (type === 'line' ? lineGeometry : areaGeometry)(group.items ?? [])
      if (geometry === null || geometry.empty) return
      ctx.beginPath()
      drawCurveExact(geometry, ctx)
      // vega draws a line or area mark from its first item with the full fill + stroke paint (closed lines can be filled); a line's
      // stroke width defaults to 2 with a stroke
      const it0 = group.items![0]!
      const first = type === 'line' ? { ...it0, strokeWidth: lineStrokeWidth(it0) ?? it0.strokeWidth } as SceneItem : it0
      paintPath(ctx, () => curveExactSegs(geometry), first, defs, 'auto', gradientBox(first, group))
      return
    }
    case 'symbol': {
      const items = paintOrder(group.items ?? []) as SceneItem[]
      if (opts.batchSymbols !== false && items.length >= 256) {
        renderSymbolRuns(items, ctx, defs)
      } else {
        for (const it of items) paintSymbol(ctx, it, defs)
      }
      return
    }
    case 'circle': {
      for (const it of paintOrder(group.items ?? [])) {
        if (it.x == null || it.y == null) continue
        const { x, y } = it
        const r = it.radius != null ? it.radius : radiusOfSize(it)
        ctx.beginPath()
        ctx.arc(x, y, r, 0, 2 * Math.PI, false)
        // (its box, for a gradient, from its centre and radius)
        paintPath(ctx, [], it, defs, 'auto', { x1: x - r, y1: y - r, x2: x + r, y2: y + r })
      }
      return
    }
    case 'rect': {
      // vega paints rects in its paint order (paint-order.ts) and skips unpainted items
      for (const it of paintOrder(group.items ?? [])) {
        if (it.fill == null && it.stroke == null) continue
        ctx.beginPath()
        const segs = segsOf(rectData(it))
        tracePath(ctx, segs)
        paintPath(ctx, segs, it, defs, 'auto', gradientBox(it, undefined, false))
      }
      return
    }
    case 'rule': {
      for (const it of paintOrder(group.items ?? [])) {
        // (a gradient is laid over the item's bounds, the stroke width included, as vega's canvas does)
        if (it.stroke != null) paintRule(ctx, it, defs, gradientBox(it))
      }
      return
    }
    case 'text': {
      for (const it of paintOrder(group.items ?? [])) {
        renderTextItem(it, ctx, defs)
      }
      return
    }
    case 'trail': {
      const items = group.items ?? []
      if (items.length <= 1) return
      const geometry = trailGeometry(items)!
      if (!geometry.outline.drawn) return
      const first = items[0]!
      ctx.beginPath()
      const segs = arcSegs(geometry)
      tracePath(ctx, segs)
      // The trail polygon carries the FIRST item's full paint set, fill included
      // (Vega-Lite encodes a trail's colour as `fill`).
      paintPath(ctx, segs, first, defs, 'auto', gradientBox(first, group))
      return
    }
    case 'path': {
      // a path mark's text, as far as it reads, drawn as vega draws it (path-data.ts `renderSvgPath`): scaled by (scaleX||1,
      // scaleY||1) and moved to the item in the replay's numbers, or, turned, at the origin of the item's turned frame
      for (const it of paintOrder(group.items ?? [])) {
        // (a path that is no text has no commands: it has no bounds, so vega's canvas, which draws what meets the view, skips it)
        if (!it.path || typeof it.path !== 'string') continue
        const rec = it as Record<string, unknown>
        const angle = (rec.angle as number) || 0
        const sx = (rec.scaleX as number) || 1
        const sy = (rec.scaleY as number) || 1
        const commands = drawnPathCommands(it.path)
        if (angle) buildInItemFrame(ctx, it.x || 0, it.y || 0, angle, 1, 1, () => renderSvgPath(ctx, commands, 0, 0, sx, sy))
        else {
          ctx.beginPath()
          renderSvgPath(ctx, commands, it.x || 0, it.y || 0, sx, sy)
        }
        const path = it.path
        paintPath(ctx, () => parsePathData(path), it, defs, 'auto', gradientBox(it))
      }
      return
    }
    case 'shape': {
      // (a shape's geo path, the engine's own text, goes to the context as it is, its arcs as arcs)
      for (const it of paintOrder(group.items ?? [])) {
        if (!it.path) continue
        const rec = it as Record<string, unknown>
        const angle = (rec.angle as number) || 0
        const sx = (rec.scaleX as number) || 1
        const sy = (rec.scaleY as number) || 1
        const segs = parsePathData(it.path)
        buildInItemFrame(ctx, it.x || 0, it.y || 0, angle, sx, sy, segs)
        paintPath(ctx, segs, it, defs, 'auto', gradientBox(it))
      }
      return
    }
    case 'arc': {
      for (const it of paintOrder(group.items ?? [])) {
        // The SVG renderer emits the arc path around (0,0) translated by the
        // item position; trace the same local path with the item offset.
        // vega's markItemPath draw: translate/rotate to the item, build the path
        // with the REAL context (d3-arc calls moveTo/arc/lineTo on it), restore
        // the transform, then fill/stroke. Re-deriving the circles from the SVG
        // path string (rounded to 3 decimals) moved near-semicircular arcs.
        const ax = it.x || 0
        const ay = it.y || 0
        const angle = ((it as Record<string, unknown>).angle as number | undefined) || 0
        // (vega's draw: the inverse transform, not a save; a throw in between is undone by the save of the group around the
        // mark, which every paint restores however it ends)
        ctx.translate(ax, ay)
        if (angle) ctx.rotate((angle * Math.PI) / 180)
        ctx.beginPath()
        itemArcGeometry(it).outline.replay(ctx)
        if (angle) ctx.rotate((-angle * Math.PI) / 180)
        ctx.translate(-ax, -ay)
        paintPath(ctx, [], it, defs, 'auto', gradientBox(it))
      }
      return
    }
    case 'image':
      // vega's canvas image draw (marks/image.js): the host supplies the loaded
      // bitmap as `item.image` (this renderer never fetches); an item whose
      // bitmap is absent or incomplete paints nothing, like vega before the
      // image loads. The box is offset by align/baseline; with `aspect` on (the
      // default) the bitmap is letterboxed to its own aspect ratio.
      for (const it of paintOrder(group.items ?? [])) {
        const img = itemImage(it)
        if (img == null || img.complete === false) continue
        const opacity = it.opacity == null ? 1 : (it.opacity as number)
        // vega imageWidth/imageHeight: an explicit size, else the bitmap's own (scaled
        // to the other explicit dimension when aspect is on)
        const box = imageBox(it)
        let { x, y, w, h } = box
        if (w === 0 || h === 0) continue
        if (it.aspect !== false) {
          const ar0 = img.width / img.height
          const ar1 = (it.width as number) / (it.height as number)
          if (ar0 === ar0 && ar1 === ar1 && ar0 !== ar1) {
            if (ar1 < ar0) {
              const t = w / ar0
              y += (h - t) / 2
              h = t
            } else {
              const t = h * ar0
              x += (w - t) / 2
              w = t
            }
          }
        }
        const rec = it as unknown as Record<string, unknown>
        if (rec.blend != null) ctx.globalCompositeOperation = String(rec.blend)
        ctx.globalAlpha = opacity
        ctx.imageSmoothingEnabled = rec.smooth !== false
        // (a bitmap that holds its own pixels, a `heatmap`'s, hands the context the canvas it keeps them in)
        ctx.drawImage?.(typeof img.toCanvasSource === 'function' ? (img.toCanvasSource() ?? img) : img, x, y, w, h)
        ctx.globalAlpha = 1
        if (rec.blend != null) ctx.globalCompositeOperation = 'source-over'
      }
      return
    default:
      return
  }
}
