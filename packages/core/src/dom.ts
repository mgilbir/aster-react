/**
 * DOM scene renderer + patcher: the incremental update path aster was
 * missing. Instead of re-serializing + re-parsing the whole SVG string on
 * every data update (which makes the browser rebuild the entire node tree),
 * `patchSceneDom` walks the existing DOM and writes only the attributes that
 * actually changed — the same strategy vega-scenegraph's SVG renderer uses.
 *
 * Descriptors take every element's attributes from the per-element attribute
 * lists in render.ts (`*Attrs`, written into an `AttrSink`); the string renderer
 * writes the same lists into escaped markup. There is ONE list per element, so
 * the two renderers cannot drift - `packages/conformance/scripts/dom-string-parity.test.mts`
 * checks it over the whole conformance corpus. The one deliberate exception is
 * `denseMarks`, which batches symbols into chunked paths.
 */
import type { HostDocument, HostElement } from './host-types.js'
import { SYMBOL_DEFAULT_SIZE, pushAll } from './util.js'
import type { SceneGroup, SceneItem, SceneRoot } from './types.js'
import { ClipCollector, sceneDefIds } from './svg-defs.js'
import { isEngineNode, keptInto } from './scene-registry.js'
import { getTextMetricsProvider } from './text-metrics.js'
import { formatEnvironmentKey } from './locale.js'
import { drawnPathCommands } from './path-data.js'
import { symbolGeometry, type PathData, type SymbolGeometry } from './geometry.js'
import { paintOrder } from './paint-order.js'
import { SymbolLayers, disjointBatchable } from './overlap-batch.js'
import { isGradientPaint } from './svg-defs.js'
import {
  PairAttrSink,
  areaMarkAttrs,
  arcItemAttrs,
  backgroundRectAttrs,
  backgroundPathAttrs,
  batchablePaint,
  circleAttrs,
  foregroundAttrs,
  radialPatternAttrs,
  radialPatternRectAttrs,
  rectMarkContainerAttrs,
  rootFrameGroupAttrs,
  roundedScopeBox,
  scopeGroupAttrs,
  translateAttrs,
  tspanAttrs,
  type GeneratedPath,
  clipIdAttrs,
  clipRefAttrs,
  clipShapeAttrs,
  computeAreaPath,
  computeLinePath,
  frameAttrs,
  frameClipDef,
  gradientAttrs,
  groupClipId,
  imageAttrs,
  clippedRoundedRectEntries,
  isClippedRoundedRectGroup,
  leafClipId,
  leafLineEnds,
  leafPathAttrs,
  failOnUnmeasured,
  leafSymbolPath,
  lineElementAttrs,
  lineMarkAttrs,
  markContainerAttrs,
  childNodes,
  type GuideScope,
  type SvgRun,
  type SvgNode,
  paintAttrs,
  pathItemAttrs,
  pathlessMarkAttrs,
  rectIsPainted,
  rectItemPath,
  rectPathAttrs,
  ruleEnds,
  samePaint,
  scenePlotSize,
  stopAttrs,
  svgRootAttrs,
  symbolElementAttrs,
  symbolMarkPath,
  textAttrs,
  trailAttrs,
  trailPath,
  viewGroupAttrs,
  groupItemAttrs,
  itemDatumAttr,
  itemHref,
  linkAttrs,
  type AttrSink,
} from './render.js'
import { withSceneOutput } from './scene-output.js'

import './guide-caption.js' // (installs the guide captions the structure tree quotes in aria-label)

const SVG_NS = 'http://www.w3.org/2000/svg'
const XLINK_NS = 'http://www.w3.org/1999/xlink'

export interface DomDesc {
  tag: string
  attrs: Array<[string, string]>
  text?: string
  children?: DomDesc[]
  /** @internal True when the underlying scene item was not touched this eval, so
   * the patcher can skip this subtree (its DOM already reflects it). */
  clean?: boolean
  /** @internal True for a mark container whose children are batched paths; the
   * patcher rebuilds the container when switching between per-item and batched. */
  dense?: boolean
}

/**
 * A coordinate baked into a batch's path, to three decimals, half away from zero with a nudge of 1e-9: a position that is a tie in
 * one order of float operations (320.5855) and a hair under it in the other (the group's translate added to the item's own, as an
 * element's `transform` does) lands on the same thousandth as the element it replaces.
 */
function round3(v: number): string {
  const r = Math.round((v + Math.sign(v) * 1e-9) * 1000) / 1000
  return Object.is(r, -0) ? '0' : String(r)
}

/**
 * Translate every absolute coordinate in an SVG path by (dx, dy), and write the path as the commands the text holds. Relative
 * commands are deltas and need no change; the one exception is a path's first moveto, which SVG defines as absolute even when
 * written `m` (its extra pairs are relative linetos). The text is read by the engine's own reader of path text (`drawnPathCommands`:
 * vega's grammar, so `.5.5` is two numbers, an arc's flags need no separator, `1e1` is ten), and as far as it reads: what a
 * malformed path holds after its first error is not drawn by a browser and is not written. Arguments that do not move (arc radii,
 * rotation and flags, relative deltas) are written as read. The reader caches per text, so a symbol shape shared by 100k items is
 * read once. Used by the dense-mark batcher to bake a symbol's position into its `d` instead of emitting a per-item `transform`
 * (Chrome makes transformed SVG nodes ~3x more expensive to mutate: 145ms vs 45ms per append in a 100k-node scene).
 */
export function translatePathData(d: string, dx: number, dy: number): string {
  if (!d || (dx === 0 && dy === 0)) return d
  let out = ''
  let prev = '' // the letter the last command was written with, so a repeat of it can share it
  let first = true
  for (const c of drawnPathCommands(d)) {
    const letter = c[0]
    const type = letter.toLowerCase()
    // (a first `m` is absolute: it is read from the origin, where a relative moveto and an absolute one agree)
    const absolute = letter === letter.toUpperCase() || (first && type === 'm')
    first = false
    if (letter === prev && type !== 'm' && type !== 'z') {
      out += ','
    } else {
      out += letter
      prev = letter
    }
    for (let k = 1; k < c.length; k++) {
      const v = c[k] as number
      if (k > 1) out += ','
      let moves = false
      let axisX = true
      if (absolute) {
        switch (type) {
          case 'a': moves = k >= 6; axisX = k === 6; break // rx ry rotation large-arc sweep x y: only the endpoint moves
          case 'h': moves = true; break
          case 'v': moves = true; axisX = false; break
          default: moves = true; axisX = k % 2 === 1
        }
      }
      out += moves ? round3(v + (axisX ? dx : dy)) : String(v)
    }
  }
  return out
}

/**
 * A path data's text cut at its absolute coordinates: `parts[0]`, the first coordinate, `parts[1]`, ... `parts[n]`. Coordinate `i` is
 * `values[i]` on the x axis (`axes[i]` 1) or the y axis (2); `same[i]` is an earlier coordinate of the same axis and value (-1:
 * none), whose text it shares. The other arguments (radii, flags, relative deltas) are in the parts, as written.
 */
interface MovedText { parts: string[]; values: number[]; axes: number[]; same: number[] }

/** The cut of a path data (`MovedText`): each symbol shape at each size is cut once. */
function movedText(d: PathData): MovedText {
  const parts: string[] = []
  const values: number[] = []
  const axes: number[] = []
  const same: number[] = []
  let cur = ''
  let k = 0
  for (let c = 0; c < d.letters.length; c++) {
    const letter = d.letters[c]!
    cur += letter
    const n = d.counts[c]!
    const relative = letter === 'h' || letter === 'v'
    for (let j = 0; j < n; j++, k++) {
      const value = d.values[k]!
      if (j) cur += ','
      // (an arc's end point moves, its radii and flags do not; every other absolute argument alternates x, y)
      const axis = relative ? 0 : letter === 'A' ? (j === 5 ? 1 : j === 6 ? 2 : 0) : j % 2 === 0 ? 1 : 2
      if (axis === 0) { cur += d.odd?.get(k) ?? String(value); continue }
      parts.push(cur)
      cur = ''
      let twin = -1
      for (let i = 0; i < values.length; i++) if (axes[i] === axis && Object.is(values[i], value)) { twin = i; break }
      values.push(value)
      axes.push(axis)
      same.push(twin)
    }
  }
  parts.push(cur)
  return { parts, values, axes, same }
}

const MOVED = new WeakMap<PathData, MovedText>()
let lastData: PathData | undefined
let lastMoved: MovedText | undefined
/** The texts of one symbol's coordinates (filled per symbol). */
const COORDS: string[] = []

/**
 * The text with every absolute coordinate moved by (dx, dy) and rounded to 3 digits, the other arguments (radii, flags,
 * relative deltas) as written, every command with its letter: the path `translatePathData(d.text(), dx, dy)` makes of it (which
 * shares a repeated letter). Requires `d.finite`. (Written from the cut text: one join a coordinate, and a coordinate the shape
 * repeats -- a circle's centre line, a square's sides -- converted once.)
 */
function dataTranslated(d: PathData, dx: number, dy: number): string {
  if (dx === 0 && dy === 0) return d.text()
  let m: MovedText
  if (d === lastData) m = lastMoved!
  else {
    let found = MOVED.get(d)
    if (found === undefined) MOVED.set(d, (found = movedText(d)))
    lastData = d
    lastMoved = m = found
  }
  const { parts, values, axes, same } = m
  let out = parts[0]!
  for (let i = 0; i < values.length; i++) {
    const twin = same[i]!
    const text = twin >= 0 ? COORDS[twin]! : round3(axes[i] === 1 ? values[i]! + dx : values[i]! + dy)
    COORDS[i] = text
    out += text + parts[i + 1]!
  }
  return out
}

/** A symbol shape's 3-digit text moved to (dx, dy) (a dense batch's piece); `translateText` reads a text that is not finite. */
function symbolTranslated(g: SymbolGeometry, dx: number, dy: number, translateText: (d: string, dx: number, dy: number) => string): string {
  const d = g.rounded()
  return d.finite ? dataTranslated(d, dx, dy) : translateText(g.text(), dx, dy)
}

/** Opt-in DOM rendering options. */
export interface DomRenderOptions {
  /**
   * Batch dense symbol marks into chunked `<path>` elements instead of one
   * element per datum. Pixels are unchanged (positions are baked into `d`), but
   * the DOM intentionally stops mirroring Vega's per-item structure: 100k
   * symbols become a few hundred paths, which is what keeps large SVG streams
   * inside the frame budget. Tooltips and hit-testing resolve through the scene
   * hit index (`@aster-charts/core/hit`).
   */
  denseMarks?: boolean
  /** Maximum items per batched path (default 256). */
  denseChunkSize?: number
}

const DENSE_SYMBOL_MIN = 512
const DENSE_SYMBOL_CHUNK = 256

/**
 * `gen`: the scene generation it was built in; `stamped`: every item in it carried a generation then (an unstamped item is
 * never clean, see `isClean`); `d`: its path data; `open`: it ended at the end of the items, short of the size bound.
 */
interface DenseChunk {
  from: number; to: number; first: SceneItem; last: SceneItem; desc: DomDesc; gen: number | undefined; stamped: boolean; d: string; open: boolean
  /** A run of translucent, blended or stroked symbols in layers (`overlap-batch.ts`): one descriptor a layer. */
  layered?: LayeredRun
}

/**
 * A run that reached the end of the items keeps its `layers`, which an append goes on filling; one that ended at an item keeps that
 * item (`stop`) instead, and is reused while it and the run's items are unchanged. Per layer: `sizes` its member count, `firsts` the
 * index in the items of its first member, `ds` its path data once it holds two members ('' while it holds one, which is drawn as its
 * own element), `descs` its descriptor.
 */
interface LayeredRun { layers: SymbolLayers | null; stop: SceneItem | undefined; sizes: number[]; firsts: number[]; ds: string[]; descs: DomDesc[] }

/**
 * Whether every item of a chunk is clean (`isClean`), proved without reading them when the items array is one the engine
 * advances in place (it stamps `__editGen` on every in-place replacement): the chunk was built in an earlier generation from
 * this same array, every item carried a generation, and nothing in the array was replaced since -- so the items are the very
 * ones it was built from, all encoded at or before that generation, none at this one. Any other array is read item by item.
 */
function chunkClean(items: SceneItem[], chunk: DenseChunk, from: number, to: number): boolean {
  const a = items as SceneItem[] & { __engineItems?: true; __editGen?: number }
  if (a.__engineItems === true && CURRENT_GEN != null && chunk.gen != null && chunk.gen < CURRENT_GEN && chunk.stamped
    && (a.__editGen === undefined || a.__editGen <= chunk.gen)) return true
  for (let j = from; j < to; j++) if (!isClean(items[j]!)) return false
  return true
}
interface DenseCache { items: SceneItem[]; chunkSize: number; chunks: Map<number, DenseChunk> }
// Cached per items array of a scene group: the runtime reuses the items array for
// incremental updates, so unchanged chunks keep their descriptor and their DOM.
// Keyed by the items ARRAY, not the group: an incremental update hands the same
// (in-place advanced) array to a NEW group object, so a group key would miss
// every frame and rebuild every descriptor.
const DENSE = new WeakMap<SceneItem[], DenseCache>()

function batchableSymbol(it: SceneItem): boolean {
  const x = it.x
  const y = it.y
  // Translucent, blended, or filled-and-stroked marks cannot batch: one path composites once where per-item elements
  // composite each overlap, and draws every fill under every stroke (render.ts `batchablePaint`, shared with canvas).
  return batchablePaint(it)
    && x != null && y != null && Number.isFinite(x) && Number.isFinite(y)
    && Number.isFinite(Math.sqrt((it.size as number) ?? SYMBOL_DEFAULT_SIZE) / 2)
}


/**
 * Chunk consecutive same-paint symbols into one `<path>` each. Chunks are
 * bounded (so an append only re-serializes the last one) and cached per items
 * array of a scene group, so a streamed append rebuilds a single ~256-item path string instead
 * of every descriptor in the mark.
 */
function denseSymbolItems(items: SceneItem[], chunkSize: number): DomDesc[] {
  const prev = DENSE.get(items)
  const cachedChunks = prev && prev.items === items && prev.chunkSize === chunkSize ? prev.chunks : null
  const chunks = new Map<number, DenseChunk>()
  const out: DomDesc[] = []
  let i = 0
  while (i < items.length) {
    const first = items[i]!
    if (!batchableSymbol(first)) {
      // A translucent, blended or filled-and-stroked symbol shares a path only with symbols it cannot overlap (below); one
      // that none can join, and a degenerate one, keep their own element; never dropped.
      const run = disjointSymbolRun(items, i, chunkSize, cachedChunks, chunks, out)
      if (run > i) { i = run; continue }
      out.push(symbolItemDesc(first))
      i++
      continue
    }
    const angle = (first as Record<string, unknown>).angle as number | undefined
    if (angle != null && angle !== 0) {
      out.push(symbolItemDesc(first))
      i++
      continue
    }
    const from = i
    // A cached FULL chunk (it stopped at the size bound, not at a paint break)
    // whose first and last item are the same objects and whose items were all
    // reused unchanged is still exactly that chunk: its boundary and paint were
    // decided by those same unchanged items, so the per-item batchable/paint scan
    // is skipped. Only the growing tail chunk is ever re-scanned, which keeps an
    // append at one pass of cheap flag reads instead of two property-heavy ones.
    const full = cachedChunks?.get(from)
    if (full && full.layered === undefined && full.first === first && full.to - from === chunkSize && full.to <= items.length
      && items[full.to - 1] === full.last) {
      if (chunkClean(items, full, from, full.to)) {
        full.desc.clean = true
        chunks.set(from, full)
        out.push(full.desc)
        i = full.to
        continue
      }
    }
    // An open tail chunk (it ended at the end of the items, short of the size bound) of unchanged items is resumed where it
    // ended: its own items need neither the batchable / paint scan nor translating again (see the full-chunk case above), so
    // an append costs the appended items, not the tail chunk.
    const open = cachedChunks?.get(from)
    const resume = open !== undefined && open.layered === undefined && open.open && open.first === first && open.to <= items.length && items[open.to - 1] === open.last
      && chunkClean(items, open, from, open.to) ? open : null
    let to = resume !== null ? resume.to : i + 1
    while (to < items.length && to - from < chunkSize) {
      const cand = items[to]!
      if (!batchableSymbol(cand) || !samePaint(first, cand)) break
      // Rotated symbols keep their own element (a baked `d` cannot rotate).
      const candAngle = (cand as Record<string, unknown>).angle as number | undefined
      if (candAngle != null && candAngle !== 0) break
      to++
    }
    const cached = cachedChunks?.get(from)
    if (cached && cached.layered === undefined && cached.to === to && cached.first === first) {
      if (resume === cached || chunkClean(items, cached, from, to)) {
        cached.desc.clean = true
        chunks.set(from, cached)
        out.push(cached.desc)
        i = to
        continue
      }
    }
    let d = resume !== null ? resume.d : ''
    let stamped = resume !== null ? resume.stamped : true
    for (let j = resume !== null ? resume.to : from; j < to; j++) {
      const it = items[j]!
      if (it.__gen == null) stamped = false
      if (!batchableSymbol(it)) continue
      const r = Math.sqrt((it.size as number) ?? SYMBOL_DEFAULT_SIZE) / 2
      d += symbolTranslated(symbolGeometry((it as Record<string, unknown>).shape as string | undefined, r), it.x as number, it.y as number, translatePathData)
    }
    // A fresh desc object (never mutate a cached one): the patcher compares
    // against the previous descriptor, so reusing the object would hide the write.
    const desc: DomDesc = { tag: 'path', attrs: pairs((w) => { w.t('d', d); paintAttrs(first, w) }) }
    const chunk: DenseChunk = { from, to, first, last: items[to - 1]!, desc, gen: CURRENT_GEN, stamped, d, open: to === items.length && to - from < chunkSize }
    chunks.set(from, chunk)
    out.push(desc)
    i = to
  }
  DENSE.set(items, { items, chunkSize, chunks })
  return out
}

/**
 * An item a layered run may carry: a symbol at a finite position and size, upright, with a paint that does not depend on its own
 * box, and no accessible name of its own (a `description` is the item's aria-label and role: vega's SVG gives each such item an
 * element for it, and so does a run of none).
 */
function disjointMember(it: SceneItem): boolean {
  const x = it.x
  const y = it.y
  return (it.description == null || it.aria === false) && x != null && y != null && Number.isFinite(x) && Number.isFinite(y)
    && Number.isFinite(Math.sqrt((it.size as number) ?? SYMBOL_DEFAULT_SIZE) / 2)
    && disjointBatchable(it, isGradientPaint)
}

/** A symbol's piece of a batch's path data: its shape at its size, moved to its position. */
function symbolPiece(it: SceneItem): string {
  const r = Math.sqrt((it.size as number) ?? SYMBOL_DEFAULT_SIZE) / 2
  return symbolTranslated(symbolGeometry((it as Record<string, unknown>).shape as string | undefined, r), it.x as number, it.y as number, translatePathData)
}

/**
 * The run of symbols from `from` that `batchableSymbol` refuses for their paint (translucent, blended, filled and stroked): the
 * longest stretch of consecutive items of one paint that `disjointMember` accepts and the layers can hold, drawn as its layers in
 * order (`overlap-batch.ts`), one path a layer of at most `chunkSize` symbols, a layer of one as that item's own element. Nothing
 * outside the stretch moves: any other item ends it and keeps its place. Pushes the descriptors and returns the index after the
 * run; `from` itself when it would hold fewer than two items (the caller gives that one an element of its own).
 *
 * A run built before whose items are all unchanged (`chunkClean`) goes on from where it ended, with the layers it had: the items
 * after it that join (an append) go into the layers the rule gives, and only the layers they join are written again.
 */
function disjointSymbolRun(items: SceneItem[], from: number, chunkSize: number, cachedChunks: Map<number, DenseChunk> | null,
  chunks: Map<number, DenseChunk>, out: DomDesc[]): number {
  const first = items[from]!
  if (!disjointMember(first)) return from
  const cached = cachedChunks?.get(from)
  const prior = cached !== undefined && cached.layered !== undefined && cached.first === first && cached.to <= items.length
    && items[cached.to - 1] === cached.last && chunkClean(items, cached, from, cached.to) ? cached.layered : undefined
  if (prior !== undefined && prior.layers === null && prior.stop !== undefined && items[cached!.to] === prior.stop && isClean(prior.stop)) {
    // (the same items, ended by the same unchanged item: the same layers)
    for (let l = 0; l < prior.sizes.length; l++) {
      if (prior.sizes[l] === 1) prior.descs[l] = symbolItemDesc(items[prior.firsts[l]!]!)
      else prior.descs[l]!.clean = true
      out.push(prior.descs[l]!)
    }
    chunks.set(from, cached!)
    return cached!.to
  }
  const resume = prior !== undefined && prior.layers !== null && prior.layers.count === cached!.to - from ? prior : undefined
  const joins = (it: SceneItem): boolean => disjointMember(it) && samePaint(first, it) && !batchablePaint(it)
  // (a run of one is no run: nothing is set up for it)
  if (resume === undefined && !(from + 1 < items.length && joins(items[from + 1]!))) return from
  let layers: SymbolLayers
  if (resume !== undefined) layers = resume.layers!
  else {
    // (the layers this run kept last time, which this build replaces, else the scratch ones)
    const kept = cached?.layered?.layers
    layers = kept != null ? kept : (RUN_LAYERS ??= new SymbolLayers())
    layers.reset(chunkSize, items.length - from)
  }
  const before = resume !== undefined ? resume.sizes : []
  const start = resume !== undefined ? cached!.to : from
  let to = start
  while (to < items.length && (to === from || joins(items[to]!)) && layers.add(items[to]!) >= 0) to++
  if (to - from < 2) return from
  const firsts = resume !== undefined ? resume.firsts.slice() : []
  const ds = resume !== undefined ? resume.ds.slice() : []
  const descs = resume !== undefined ? resume.descs.slice() : []
  let stamped = resume !== undefined ? cached!.stamped : true
  for (let j = start; j < to; j++) {
    const it = items[j]!
    if (it.__gen == null) stamped = false
    const l = layers.layerOf(j - from)
    if (l === firsts.length) { firsts.push(j); ds.push(''); continue }
    // (a layer's path is made when its second member comes: its first, then the others, in their order)
    ds[l] = (ds[l] === '' ? symbolPiece(items[firsts[l]!]!) : ds[l]!) + symbolPiece(it)
  }
  const sizes = layers.sizes.slice()
  for (let l = 0; l < sizes.length; l++) {
    if (sizes[l] === 1) descs[l] = symbolItemDesc(items[firsts[l]!]!)
    else if (l < before.length && sizes[l] === before[l]) descs[l]!.clean = true
    else {
      const d = ds[l]!
      // (a fresh descriptor: the patcher compares against the one it last applied)
      descs[l] = { tag: 'path', attrs: pairs((w) => { w.t('d', d); paintAttrs(first, w) }) }
    }
    out.push(descs[l]!)
  }
  // (a run that reached the end keeps its layers for an append to fill; the scratch layers then belong to it)
  const open = to === items.length
  if (open && layers === RUN_LAYERS) RUN_LAYERS = null
  else if (!open && RUN_LAYERS === null) RUN_LAYERS = layers
  const layered: LayeredRun = { layers: open ? layers : null, stop: items[to], sizes, firsts, ds, descs }
  chunks.set(from, { from, to, first, last: items[to - 1]!, desc: descs[0]!, gen: CURRENT_GEN, stamped, d: '', open: false, layered })
  return to
}

/** The layers a run is built in (filled run after run), unless a run that reached the end of its items took them. */
let RUN_LAYERS: SymbolLayers | null = null

function symbolItemDesc(it: SceneItem): DomDesc {
  return cachedDesc(it, () => {
    const w = new PairAttrSink()
    symbolElementAttrs(it, symbolMarkPath(it), w)
    return linked(it, { tag: 'path', attrs: w.out, clean: isClean(it) })
  })
}

/**
 * `gen`: the generation it was last built in; `stamped`: every item then carried a generation; `dirty`: the indices whose
 * descriptor was built for an item of that generation (not clean then: clean from the next generation on); `out`: the array
 * handed out last.
 */
interface SymbolItemsCache { items: SceneItem[]; keys: SceneItem[]; descs: DomDesc[]; gen: number | undefined; stamped: boolean; dirty: number[]; out: DomDesc[] }
// Per items array; the runtime mutates the items array in place for incremental
// updates, so an unchanged item keeps its descriptor without rebuilding the
// 100k-entry array on every append.
const SYMBOL_ITEMS = new WeakMap<SceneItem[], SymbolItemsCache>()
/** A mark's children that only append to the ones handed out before (`symbolItems`): what the container's `appendFrom` says. */
const APPEND_OF = new WeakMap<DomDesc[], { prev: DomDesc[]; count: number }>()
/**
 * A container whose first `count` children are the very descriptors of `prev`, the children handed out for it last time: the
 * patcher appends the rest without walking them. (Beside the descriptor, not on it: a descriptor is plain data.)
 */
const APPEND_TO = new WeakMap<DomDesc, { prev: DomDesc[]; count: number }>()

/** The descriptor of a symbol item, noting it in `dirty` when its item is of this generation. */
function freshSymbolDesc(it: SceneItem, i: number, dirty: number[]): DomDesc {
  if (!isClean(it)) dirty.push(i)
  return symbolItemDesc(it)
}

function symbolItems(items: SceneItem[]): { descs: DomDesc[]; appendFrom?: { prev: DomDesc[]; count: number } } {
  const prev = SYMBOL_ITEMS.get(items)
  const reuse = prev && prev.items === items ? prev : null
  // An append to an array the engine advances in place, nothing re-encoded since the last build (the dense chunks' proof,
  // `chunkClean`): the items there are the ones the descriptors were built for, all clean now. Only the appended items are
  // read; the descriptors built last time for items of that generation are clean from this one on, as the full walk below
  // would mark them.
  const a = items as SceneItem[] & { __engineItems?: true; __editGen?: number }
  if (reuse !== null && a.__engineItems === true && CURRENT_GEN != null && reuse.gen != null && reuse.gen < CURRENT_GEN && reuse.stamped
    && (a.__editGen === undefined || a.__editGen <= reuse.gen) && items.length >= reuse.keys.length) {
    const { keys, descs } = reuse
    for (const i of reuse.dirty) descs[i]!.clean = true
    const dirty: number[] = []
    let stamped = true
    const count = keys.length
    for (let n = count; n < items.length; n++) {
      const it = items[n]!
      if (it.__gen == null) stamped = false
      keys[n] = it
      descs[n] = freshSymbolDesc(it, n, dirty)
    }
    const out = descs.slice()
    const appendFrom = { prev: reuse.out, count }
    SYMBOL_ITEMS.set(items, { items, keys, descs, gen: CURRENT_GEN, stamped, dirty, out })
    return { descs: out, appendFrom }
  }
  const keys = reuse ? reuse.keys : []
  const descs = reuse ? reuse.descs : []
  const dirty: number[] = []
  let stamped = true
  let n = 0
  for (const it of items) {
    if (it.__gen == null) stamped = false
    // A null position renders at the origin (like the string renderer).
    if (keys[n] === it && descs[n] != null) {
      if (isClean(it)) descs[n]!.clean = true
      else { keys[n] = it; descs[n] = freshSymbolDesc(it, n, dirty) }
    } else {
      keys[n] = it
      descs[n] = freshSymbolDesc(it, n, dirty)
    }
    n++
  }
  keys.length = n
  descs.length = n
  // The patcher compares against the previous descriptor *array*, so return a
  // snapshot: exposing the cached array would mean a later in-place append
  // mutates the patcher's "previous" state and every child gets re-walked.
  const out = descs.slice()
  SYMBOL_ITEMS.set(items, { items, keys, descs, gen: CURRENT_GEN, stamped, dirty, out })
  return { descs: out }
}

/**
 * True when a scene has a symbol mark large enough for `denseMarks` batching.
 * `<Chart>` uses this to decide whether hit-testing must go through the scene
 * index (batched marks are not one element per item).
 */
export function hasDenseSymbolMarks(scene: SceneRoot, minItems = DENSE_SYMBOL_MIN): boolean {
  const walk = (group: SceneGroup): boolean => {
    if (group.marktype === 'symbol' && (group.items?.length ?? 0) >= minItems) return true
    for (const item of group.items ?? []) {
      const kids = (item as SceneGroup).items
      if (Array.isArray(kids) && walk(item as SceneGroup)) return true
    }
    return false
  }
  return (scene.items ?? []).some((group) => walk(group))
}

function denseSymbolsEnabled(options: DomRenderOptions | undefined, items: SceneItem[]): number {
  if (!options?.denseMarks || items.length < DENSE_SYMBOL_MIN) return 0
  return Math.max(32, options.denseChunkSize ?? DENSE_SYMBOL_CHUNK)
}

// Differential-update generation stamped on scene items by evaluateChart. An
// item whose __gen differs from the current generation was reused (unchanged), so
// its DOM subtree can be skipped during the next patch.
let CURRENT_GEN: number | undefined
function isClean(it: SceneItem): boolean {
  return CURRENT_GEN != null && it.__gen != null && it.__gen !== CURRENT_GEN
}

/**
 * The descriptor last built for each scene item. Beside the item, never on it: an item holds what its encode wrote, and an
 * encode channel can be given any name, so nothing the renderer trusts may live in an item's own properties (a channel named
 * like a slot there would be taken for the renderer's own state).
 */
const ITEM_DESCS = new WeakMap<SceneItem, DomDesc>()

/** Build (or reuse, for a clean item) the DOM descriptor for a scene item. */
function cachedDesc(it: SceneItem, build: () => DomDesc): DomDesc {
  const cached = ITEM_DESCS.get(it)
  if (cached !== undefined && isClean(it)) {
    // Reuse the cached descriptor in place: the patcher compares it against
    // itself (all attributes equal, nothing written) and the clean flag lets
    // it skip the subtree. Mutating the flag is safe — a dirty item always
    // rebuilds and replaces its entry below.
    cached.clean = true
    return cached
  }
  const desc = build()
  ITEM_DESCS.set(it, desc)
  return desc
}

function g(tag: string, attrs: Array<[string, string]>, children: DomDesc[]): DomDesc {
  return { tag, attrs, children }
}

/** A hyperlinked item's element sits in `<a xlink:href>` (the string renderer's `linkOpen`). */
function linked(it: SceneItem, desc: DomDesc): DomDesc {
  const href = itemHref(it)
  if (href == null) return desc
  const w = new PairAttrSink()
  linkAttrs(href, w)
  return { tag: 'a', attrs: w.out, children: [desc], clean: desc.clean }
}

// ---------------------------------------------------------------------------
// Scene -> descriptor tree (mirrors renderSceneToSvg structure exactly)
// ---------------------------------------------------------------------------

type Pairs = Array<[string, string]>

/** Attribute pairs from one of render.ts's `*Attrs` lists. */
function pairs(fill: (w: AttrSink) => void): Pairs {
  const w = new PairAttrSink()
  fill(w)
  return w.out
}


function leafDesc(it: SceneItem): DomDesc {
  failOnUnmeasured(it)
  const w = new PairAttrSink()
  if (it.path != null) {
    leafPathAttrs(it, w)
    return { tag: 'path', attrs: w.out, clean: isClean(it) }
  }
  if (it.shape != null && it.radius != null) {
    symbolElementAttrs(it, leafSymbolPath(it), w)
    return { tag: 'path', attrs: w.out, clean: isClean(it) }
  }
  if (it._kind === 'text' || (it._kind === undefined && it.text != null)) return textDesc(it)
  const [x1, y1, x2, y2] = leafLineEnds(it)
  itemDatumAttr(it, w)
  lineElementAttrs(x1, y1, x2, y2, it, w)
  return { tag: 'line', attrs: w.out, clean: isClean(it) }
}

/** A text element's descriptor (the renderer's `textElement`): attributes, then the text or one tspan per line. */
function textDesc(it: SceneItem): DomDesc {
  const w = new PairAttrSink()
  const d = textAttrs(it, w)
  if (d.lines.length === 1) return { tag: 'text', attrs: w.out, text: d.text, clean: isClean(it) }
  return {
    tag: 'text',
    attrs: w.out,
    clean: isClean(it),
    children: d.lines.map((line, i) => ({ tag: 'tspan', attrs: pairs((w) => tspanAttrs(i, d.lineHeight, w)), text: line })),
  }
}

/** Bars with corner radii inside a clipped scope: vega's per-bar clipped scopes (see render.ts). */
function clippedRoundedRectDescs(group: SceneGroup, clips: ClipCollector): DomDesc[] {
  const out: DomDesc[] = []
  for (const e of clippedRoundedRectEntries(group)) {
    if (e.kind === 'plain') {
      out.push(linked(e.item, { tag: 'path', attrs: pairs((w) => rectPathAttrs(e.item, e.d, w, false)) }))
      continue
    }
    const clipId = clips.id({ d: e.round })
    const background = (d: GeneratedPath): DomDesc => ({ tag: 'path', attrs: pairs((w) => backgroundPathAttrs(d, w)) })
    const foreground = (): DomDesc => ({ tag: 'path', attrs: pairs(foregroundAttrs) })
    out.push(g('g', pairs((w) => translateAttrs(e.g.x, e.g.y, w)), [
      background(e.round),
      g('g', pairs((w) => clipRefAttrs(clipId, w)), [
        g('g', pairs(scopeGroupAttrs), [
          g('g', pairs((w) => translateAttrs(0, -e.g.y, w)), [
            background(roundedScopeBox(e.g.w)),
            g('g', [], [
              g('g', pairs(rectMarkContainerAttrs), [
                linked(e.item, { tag: 'path', attrs: pairs((w) => rectPathAttrs(e.item, e.plain, w)) }),
              ]),
            ]),
            foreground(),
          ]),
        ]),
      ]),
      foreground(),
    ]))
  }
  return out
}

/** A single-element mark (line/area) links through its first item. */
function linkedFirst(items: SceneItem[], desc: DomDesc): DomDesc {
  return items.length ? linked(items[0]!, desc) : desc
}

function markItems(group: SceneGroup, type: string, options?: DomRenderOptions): DomDesc[] {
  // (a line, an area and a trail are one element drawn through the items in their order; the items of the other marks are one
  // element each, in the order vega paints them: paint-order.ts -- a reordered copy, which the caches keyed by the engine's array
  // never take for it)
  const items = type === 'line' || type === 'area' || type === 'trail' ? group.items ?? [] : paintOrder(group.items ?? []) as SceneItem[]
  switch (type) {
    case 'line': {
      const info = computeLinePath(group)
      if (!info) return items.length ? [{ tag: 'path', attrs: pairs((w) => pathlessMarkAttrs('line', items[0]!, w)) }] : []
      return [linkedFirst(items, { tag: 'path', attrs: pairs((w) => lineMarkAttrs(info, w)) })]
    }
    case 'area': {
      const info = computeAreaPath(group)
      if (!info) return items.length ? [{ tag: 'path', attrs: pairs((w) => pathlessMarkAttrs('area', items[0]!, w)) }] : []
      return [linkedFirst(items, { tag: 'path', attrs: pairs((w) => areaMarkAttrs(info, w)) })]
    }
    case 'trail': {
      if (items.length <= 1) return []
      const d = trailPath(items)
      if (!d) return []
      return [linked(items[0]!, { tag: 'path', attrs: pairs((w) => trailAttrs(d, items[0]!, w)) })]
    }
    case 'symbol': {
      // a hyperlinked mark keeps one element (and <a>) per symbol
      const chunkSize = group.hasLinks === true ? 0 : denseSymbolsEnabled(options, items)
      if (chunkSize > 0) return denseSymbolItems(items, chunkSize)
      const { descs, appendFrom } = symbolItems(items)
      if (appendFrom) APPEND_OF.set(descs, appendFrom)
      return descs
    }
    case 'rect': {
      // vega paints a rect only when it has a fill or stroke, in item order.
      const out: DomDesc[] = []
      for (let i = 0; i < items.length; i++) {
        const it = items[i]!
        if (!rectIsPainted(it)) continue
        // (the path is built only for an item whose descriptor is rebuilt: a clean item's is reused as it is)
        out.push(cachedDesc(it, () => linked(it, { tag: 'path', attrs: pairs((w) => rectPathAttrs(it, rectItemPath(it)!, w)), clean: isClean(it) })))
      }
      return out
    }
    case 'circle': {
      const out: DomDesc[] = []
      for (const it of items) {
        if (it.x == null || it.y == null) continue
        out.push(cachedDesc(it, () => linked(it, { tag: 'circle', attrs: pairs((w) => circleAttrs(it, w)), clean: isClean(it) })))
      }
      return out
    }
    case 'rule':
      return items.map((it) => cachedDesc(it, () => {
        const [x, y, x2, y2] = ruleEnds(it)
        return linked(it, {
          tag: 'line',
          attrs: pairs((w) => { itemDatumAttr(it, w); lineElementAttrs(x, y, x2, y2, it, w) }),
          clean: isClean(it),
        })
      }))
    case 'text': {
      const out: DomDesc[] = []
      for (const it of items) {
        const d = cachedDesc(it, () => {
          const t = textDesc(it)
          return linked(it, t)
        })
        out.push(d)
      }
      return out
    }
    case 'path':
    case 'shape': {
      const out: DomDesc[] = []
      for (const it of items) {
        out.push(cachedDesc(it, () => linked(it, { tag: 'path', attrs: pairs((w) => pathItemAttrs(it, w, type)), clean: isClean(it) })))
      }
      return out
    }
    case 'image': {
      const out: DomDesc[] = []
      for (const it of items) {
        if ((it as { urlDenied?: boolean }).urlDenied) continue
        out.push(cachedDesc(it, () => linked(it, { tag: 'image', attrs: pairs((w) => imageAttrs(it, w)), clean: isClean(it) })))
      }
      return out
    }
    case 'arc':
      return items.map((it) => cachedDesc(it, () => linked(it, { tag: 'path', attrs: pairs((w) => arcItemAttrs(it, w)), clean: isClean(it) })))
    default:
      return []
  }
}

/**
 * The element(s) a data mark renders to: usually one, several for clipped rounded bars, none for an unknown mark type.
 * `frameW`/`frameH` is the frame of the group that contains the mark (what its `clip` clips to).
 */
function markDescs(group: SceneGroup, frameW: number, frameH: number, clips: ClipCollector, options: DomRenderOptions | undefined, scope: GuideScope): DomDesc[] {
  const type = group.marktype
  if (!type) return []
  // Vega-Lite rounds bars by wrapping each bar in a clipped scope.
  if (type === 'rect' && isClippedRoundedRectGroup(group)) return clippedRoundedRectDescs(group, clips)

  const containerAttrs = new PairAttrSink()
  // A mark's clip is the size of the group that contains it (vega: `clip(renderer, scene, scene.group)`), on its container.
  // (registered whether or not the descriptor is the one before: the clip joins this render's defs)
  const clipId = group.clip === true ? groupClipId(group, clips, frameW, frameH) : null
  const keep = keepsDesc(group, type)
  if (keep) {
    const kept = MARK_DESCS.get(group)
    if (kept !== undefined && keptInto(kept.root, describing) && kept.clipId === clipId) return [kept.desc]
  }
  if (!markContainerAttrs(group, containerAttrs, clipId, scope)) return []
  const children = markItems(group, type, options)
  const inner = g('g', containerAttrs.out, children)
  const appendFrom = APPEND_OF.get(children)
  if (appendFrom) APPEND_TO.set(inner, appendFrom)
  if (type === 'symbol' && group.hasLinks !== true && denseSymbolsEnabled(options, group.items ?? []) > 0) inner.dense = true
  if (keep) MARK_DESCS.set(group, { clipId, desc: inner, root: describing })
  return [inner]
}

/**
 * The descriptor of a data mark of a scene the engine returned, as it was made: such a mark holds what it held (scene-registry.ts),
 * so its container and items describe as before, given the same clip, in a later scene that kept it (`keptInto`). The descriptors
 * are the ones before: the patcher compares them with what it last wrote, and skips the clean items in them. Not kept: a text mark
 * (its descriptor reads the text metrics in use), a mark whose role is a guide's (its caption reads the scales around it), a symbol
 * mark (its descriptors follow an engine items array across groups, and batch by the options: see `symbolItems`).
 */
const MARK_DESCS = new WeakMap<SceneGroup, { clipId: string | null; desc: DomDesc; root: object }>()
/** The scene `sceneToDomDesc` is describing (see `keptInto`). */
let describing: object = {}
const GUIDE_ROLES = new Set(['axis', 'legend', 'title-text', 'title-subtitle'])
function keepsDesc(group: SceneGroup, type: string): boolean {
  return type !== 'text' && type !== 'symbol' && group.role === 'mark' && !GUIDE_ROLES.has(String(group.markRole)) && isEngineNode(group)
}

/**
 * The descriptor of the group items of one mark, or of a guide (an axis, a legend, a title), or the one made of the same groups for
 * an earlier scene that kept them (`keptInto`). A group the engine returned holds what it held, what is inside it included
 * (scene-registry.ts), so the groups describe as before but for what describing them reads besides the groups: the frame of the
 * group that holds them (a mark's `clip` and a group's default size), the scale snapshots their captions read (`snaps`, the scene's
 * own array, which the engine hands on from the scene before only when every scale is the one before), the text measurer set for
 * every chart (a label's `limit` is measured when it is described), the default locale and the time zone (a caption formats numbers
 * and dates), and the options (batching). A descriptor that asked for a clip is not kept: a clip it asked for joins the defs of the
 * render that asks for it.
 */
const RUN_DESCS = new WeakMap<SceneGroup, {
  run: readonly SceneGroup[]; desc: DomDesc; root: object; frameW: number; frameH: number; snaps: unknown; measurer: unknown; format: string; dense: unknown; chunk: unknown
}>()
function runDesc(n: SvgRun, clips: ClipCollector, options: DomRenderOptions | undefined): DomDesc {
  const measurer = getTextMetricsProvider()
  // (a caption formats numbers and dates: under the default locale, in the host's time zone)
  const format = formatEnvironmentKey()
  const first = n.run[0]!
  const kept = RUN_DESCS.get(first)
  if (kept !== undefined && keptInto(kept.root, describing) && sameRun(kept.run, n.run) && Object.is(kept.frameW, n.frameW) && Object.is(kept.frameH, n.frameH)
    && kept.snaps === n.snaps && kept.measurer === measurer && kept.format === format && kept.dense === options?.denseMarks && kept.chunk === options?.denseChunkSize) {
    // (the patcher compares it with what it last wrote, and skips it whole when that is it)
    kept.desc.clean = true
    return kept.desc
  }
  const asked = clips.asked
  const desc = nodeDescs([n.make()], clips, options)[0]!
  if (clips.asked === asked && n.run.every(isEngineNode)) {
    RUN_DESCS.set(first, { run: n.run, desc, root: describing, frameW: n.frameW, frameH: n.frameH, snaps: n.snaps, measurer, format, dense: options?.denseMarks, chunk: options?.denseChunkSize })
  }
  return desc
}

function sameRun(a: readonly SceneGroup[], b: readonly SceneGroup[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/** The descriptors of a structure tree (render.ts `childNodes`), attributes before children as the string renderer writes them. */
function nodeDescs(nodes: readonly SvgNode[], clips: ClipCollector, options: DomRenderOptions | undefined): DomDesc[] {
  const out: DomDesc[] = []
  for (const n of nodes) {
    if ('leaf' in n) {
      const item = n.leaf
      let d = cachedDesc(item, () => leafDesc(item))
      // A clipped legend symbol hangs its clip-path on a `<g>` around the symbol,
      // never on the translated path itself (see `leafClipId`). The clip is
      // registered here, outside the item's cached descriptor, so a reused
      // descriptor still lands its clipPath in this render's defs.
      const clipId = n.wrapClip ? leafClipId(item, clips) : null
      if (clipId) d = g('g', pairs((w) => clipRefAttrs(clipId, w)), [d])
      out.push(linked(item, d))
    } else if ('mark' in n) {
      pushAll(out, markDescs(n.mark, n.frameW, n.frameH, clips, options, n.scope))
    } else if ('run' in n) {
      out.push(runDesc(n, clips, options))
    } else {
      const attrs = pairs(n.attrs)
      const desc: DomDesc = n.children === undefined ? { tag: n.tag, attrs } : g(n.tag, attrs, nodeDescs(n.children, clips, options))
      out.push(n.link ? linked(n.link, desc) : desc)
    }
  }
  return out
}

export function sceneToDomDesc(scene: SceneRoot, options: DomRenderOptions = {}): DomDesc {
  // (under what the scene was evaluated under: the URL policy at the attribute sink, render.ts `writtenText`, and the text measurer)
  return withSceneOutput(scene, () => describeScene(scene, options))
}

function describeScene(scene: SceneRoot, options: DomRenderOptions): DomDesc {
  CURRENT_GEN = (scene as unknown as { __itemGen?: number }).__itemGen
  describing = scene
  const { plotW, plotH } = scenePlotSize(scene)
  // Clip regions are registered while building; ids are content-addressed (svg-defs.ts).
  const clips = new ClipCollector(sceneDefIds(scene.defs))
  const frameClipId = scene.frameClip ? clips.id(frameClipDef(scene, plotW, plotH)) : null

  const children: DomDesc[] = []
  if (scene.background) children.push({ tag: 'rect', attrs: pairs((w) => backgroundRectAttrs(scene, w)) })
  const marks: DomDesc[] = []
  pushAll(marks, nodeDescs(childNodes(scene.items, plotW, plotH, { snaps: scene.__scales, ...(scene.__locale ? { locale: scene.__locale } : {}) }, clips), clips, options))
  children.push(g('g', pairs((w) => viewGroupAttrs(scene, w)), [
    g('g', pairs(rootFrameGroupAttrs), [
      g('g', pairs((w) => groupItemAttrs(scene.frameX ?? 0, scene.frameY ?? 0, w, scene.frameAria)), [
        { tag: 'path', attrs: pairs((w) => frameAttrs(scene, w)) },
        g('g', frameClipId ? pairs((w) => clipRefAttrs(frameClipId, w)) : [], marks),
        { tag: 'path', attrs: pairs(foregroundAttrs) },
      ]),
    ]),
  ]))

  if (scene.defs?.length || clips.size > 0) {
    const defsChildren: DomDesc[] = []
    for (const def of scene.defs ?? []) {
      if (def.kind === 'radial') {
        defsChildren.push({ tag: 'pattern', attrs: pairs((w) => radialPatternAttrs(def, w)), children: [{ tag: 'rect', attrs: pairs((w) => radialPatternRectAttrs(def, w)) }] })
      }
      defsChildren.push({
        tag: def.kind === 'radial' ? 'radialGradient' : 'linearGradient',
        attrs: pairs((w) => gradientAttrs(def, w)),
        children: def.colorStops.map((stop) => ({ tag: 'stop', attrs: pairs((w) => stopAttrs(stop, w)) })),
      })
    }
    for (const [id, def] of clips.defs) {
      const w = new PairAttrSink()
      const kind = clipShapeAttrs(def, w)
      defsChildren.push({ tag: 'clipPath', attrs: pairs((cw) => clipIdAttrs(id, cw)), children: [{ tag: kind, attrs: w.out }] })
    }
    children.push(g('defs', [], defsChildren))
  }

  return { tag: 'svg', attrs: pairs((w) => svgRootAttrs(scene, w)), children }
}

// ---------------------------------------------------------------------------
// Patching
// ---------------------------------------------------------------------------

function createEl(desc: DomDesc, doc: Document): Element {
  const el = doc.createElementNS(SVG_NS, desc.tag)
  for (const [k, v] of desc.attrs) writeAttr(el, k, v)
  if (desc.text !== undefined) el.textContent = desc.text
  else for (const c of desc.children ?? []) el.appendChild(createEl(c, doc))
  LAST.set(el, desc)
  return el
}

/**
 * Descriptor of the last patch applied to each element. Steady-state updates
 * compare against this (pure JS string compares) instead of reading the DOM —
 * ~8k getAttribute + NamedNodeMap walks per large chart avoided.
 */
const LAST = new WeakMap<Element, DomDesc>()

/**
 * The one place the patcher sets an attribute. Every name and value comes from render.ts's attribute lists through the sink that
 * vets them (`writtenText`); as a last line, no event-handler attribute (`on...`) is ever set, whatever a descriptor says.
 */
function writeAttr(el: Element, k: string, v: string): void {
  if (k === 'xlink:href') el.setAttributeNS(XLINK_NS, 'xlink:href', v)
  else if (k.charCodeAt(0) === 111 /* o */ && k.charCodeAt(1) === 110 /* n */) return
  else el.setAttribute(k, v)
}

function sameAttrNames(a: Array<[string, string]>, b: Array<[string, string]>): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i]![0] !== b[i]![0]) return false
  return true
}

/** Generic path: reconcile attributes against whatever is in the DOM now. */
function syncAttrsFromDom(el: Element, desc: DomDesc): void {
  const keep = new Set<string>()
  for (const [k, v] of desc.attrs) {
    keep.add(k)
    // (the namespaced accessors take the LOCAL name: 'href', not the qualified 'xlink:href', which no attribute has)
    const cur = k === 'xlink:href' ? el.getAttributeNS(XLINK_NS, 'href') : el.getAttribute(k)
    if (cur !== v) writeAttr(el, k, v)
  }
  for (let i = el.attributes.length - 1; i >= 0; i--) {
    const a = el.attributes.item(i)!
    if (keep.has(a.name) || a.name === 'xmlns' || a.name === 'xmlns:xlink') continue
    if (a.name === 'xlink:href') el.removeAttributeNS(XLINK_NS, 'href')
    else el.removeAttribute(a.name)
  }
}

function patchEl(el: Element, desc: DomDesc): void {
  const last = LAST.get(el)
  LAST.set(el, desc)

  // DOM-subtree skip: a desc node whose scene item was reused (unchanged this
  // eval) is identical to the previous patch, so the element already matches and
  // we can avoid descending into it entirely. That holds only when THIS element
  // was last patched with THIS descriptor: children are matched by position, so
  // after a removal or reorder a reused item's cached descriptor lands on an
  // element that currently shows a different item.
  if (desc.clean && last === desc) return

  // Attributes: fast path compares against the cached descriptor.
  if (last && sameAttrNames(last.attrs, desc.attrs)) {
    for (let i = 0; i < desc.attrs.length; i++) {
      const n = desc.attrs[i]!
      if (n[1] !== last.attrs[i]![1]) writeAttr(el, n[0], n[1])
    }
  } else {
    syncAttrsFromDom(el, desc)
  }

  // Switching a mark container between per-item elements and batched paths is a
  // structural change: rebuilding the (few hundred) chunk elements is much
  // cheaper than diffing it against tens of thousands of per-item nodes. (After
  // the attributes: the container itself may be another mark's, e.g. a `.mark-rect`
  // that now holds symbols, and its own class / role must follow.)
  if (desc.dense === true && (last == null || last.dense !== true) && desc.children) {
    el.replaceChildren(...desc.children.map((c) => createEl(c, el.ownerDocument)))
    return
  }

  if (desc.text !== undefined) {
    if (last) {
      if (last.text !== desc.text) el.textContent = desc.text
    } else if (el.childElementCount > 0 || el.textContent !== desc.text) {
      // (an element from markup: a text it holds as elements -- tspans whose text happens to be the same -- is not this text)
      el.textContent = desc.text
    }
    return
  }

  const want = desc.children ?? []
  if (last && last.text !== undefined) {
    el.textContent = ''
    for (const c of want) el.appendChild(createEl(c, el.ownerDocument))
    return
  }
  // An element this patcher never wrote (it came from markup: a string mount, SSR) holds what the markup held. Its children are
  // all the descriptor describes, so anything else in it -- the text of a `<text>` that was one line and is now several -- goes
  // (a patched element never holds any: `createEl` and the paths above write a text or elements, not both).
  if (last === undefined) {
    for (let node = el.firstChild; node !== null;) {
      const next: ChildNode | null = node.nextSibling
      if (node.nodeType !== 1) el.removeChild(node)
      node = next
    }
  }
  // Traverse children via sibling links, not index access: HTMLCollection
  // .item(i) is a linear scan in several DOM implementations (jsdom: ~19us per
  // access), which makes an index walk O(n^2) over a mark's children — enough
  // to dominate every large-chart update. Linked traversal is O(1) per step.
  const have = el.childElementCount
  // Append-only fast path: reused mark items keep their cached descriptors, so
  // when the previous patch's children are an exact identity prefix of the new
  // ones (and the DOM still has exactly those children) only the tail is new.
  // Without this, an append re-walks every sibling — O(n) per append, which is
  // what kept 100k-point SVG streams off the frame budget.
  const lastChildren = last?.children
  // The producer's own word that the first `count` children are the ones this element was last patched with (an append to an
  // engine array, see `symbolItems`): only the tail is new, and the prefix is not even compared.
  const hint = APPEND_TO.get(desc)
  if (hint !== undefined && lastChildren === hint.prev && have === hint.count && lastChildren.length === hint.count) {
    for (let j = hint.count; j < want.length; j++) el.appendChild(createEl(want[j]!, el.ownerDocument))
    return
  }
  if (lastChildren != null && have === lastChildren.length && want.length > lastChildren.length) {
    let i = 0
    while (i < lastChildren.length && want[i] === lastChildren[i]) i++
    if (i === lastChildren.length) {
      for (let j = i; j < want.length; j++) el.appendChild(createEl(want[j]!, el.ownerDocument))
      return
    }
  }
  const n = Math.min(have, want.length)
  let cur = el.firstElementChild
  for (let i = 0; i < n && cur != null; i++) {
    const w = want[i]!
    // the next sibling is read BEFORE a replacement detaches `cur` (a detached node has none, which would end the walk
    // after the first changed tag and leave every later child showing the previous scene)
    const next: Element | null = cur.nextElementSibling
    if (cur.tagName === w.tag) patchEl(cur, w)
    else el.replaceChild(createEl(w, el.ownerDocument), cur)
    cur = next
  }
  // Removals (have > want) and appends (want > have) — walk the tail via links.
  if (have > want.length) {
    // Position cur at child index `want.length` (start of the tail to remove).
    let tail = el.firstElementChild
    for (let i = 0; i < want.length && tail != null; i++) tail = tail.nextElementSibling
    while (tail != null) {
      const next = tail.nextElementSibling
      el.removeChild(tail)
      tail = next
    }
  }
  for (let i = have; i < want.length; i++) el.appendChild(createEl(want[i]!, el.ownerDocument))
}

/**
 * Patch a previously-rendered (or parsed) <svg> element to match `scene`,
 * touching only changed attributes. First call vs. string-rendered DOM is
 * fine: the comparison is against live attribute values.
 */
export function patchSceneDom(svg: HostElement, scene: SceneRoot, options: DomRenderOptions = {}): void {
  const root = sceneToDomDesc(scene, options)
  // The root <svg> may legitimately be a different element (e.g. re-created);
  // patch assumes matching tag. Guard for callers wiring the wrong node.
  if (svg.tagName !== 'svg') throw new Error('[aster] patchSceneDom expects an <svg> element')
  patchEl(svg, root)
}

/** Build the full SVG element from a scene (mount path if you don't want the string). */
export function renderSceneToDomElement(
  scene: SceneRoot,
  doc: HostDocument = globalThis.document,
  options: DomRenderOptions = {},
): HostElement {
  return createEl(sceneToDomDesc(scene, options), doc)
}
