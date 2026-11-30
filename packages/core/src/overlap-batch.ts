/**
 * Layering symbols so that each layer is one path. A translucent, blended, or filled-and-stroked symbol cannot share a path with one
 * it overlaps (one path composites once where its pieces overlap, and paints all its fill before any stroke: render.ts
 * `batchablePaint`), but two symbols whose ink cannot reach the same pixel draw the same in one path as in two, and in either order.
 *
 * A run of symbols is split into layers: each symbol goes into the layer after the highest one that holds an earlier symbol of the
 * run whose box meets its own (the first layer when none does). Then
 *   - two symbols of one layer never meet (the later would be in a higher layer), so one path per layer draws what one element per
 *     symbol draws; and
 *   - of two symbols that meet, the later is in a later layer, so painting the layers in order keeps the order of every pair whose
 *     order can change a pixel. Symbols that do not meet may be painted in either order: no pixel tells.
 * A renderer paints a run's layers, in order, where the run's items stood, so nothing outside the run moves (the run is a stretch of
 * consecutive items: dom.ts and canvas.ts say which items may be in one).
 *
 * "Cannot reach the same pixel": each box is the symbol's ink (`symbolInkBox`) grown by one pixel on every side, so two boxes that
 * do not meet (boxes that touch meet: the conformance normalizer's own test of two painted boxes) are more than two pixels apart, and
 * no anti-aliased edge of one touches a pixel of the other.
 *
 * Any layer above the one the rule gives is as correct (the symbol is still above everything it meets). A symbol is put higher in
 * two cases, both there to bound the work: a layer that holds `cap` symbols takes no more (the next layer above with room is used),
 * and a grid cell keeps at most `CELL_KEEP` symbols to test one by one -- when one more comes, the one of the lowest layer is let go
 * and the cell remembers the highest layer it has let go, above which every later symbol that reaches the cell is put. So a symbol
 * costs at most `CELL_KEEP` box tests a cell, however many symbols pile up on one spot.
 */
import type { SceneItem } from './types.js'
import { symbolInkBox } from './bounds.js'

/** Every side of a box grows by this much: the pixel an anti-aliased edge can spill into, and a hundredth over (the oracle's own boxes carry the rounding of a path's three decimals, normalize.ts). */
const PAD = 1.01
/** The grid's cell, in scene units, and the most cells one box may span on an axis (a bigger symbol keeps its own element). */
const CELL = 32
const MAX_SPAN = 8
/** The most symbols a cell keeps to test one by one (at most 255: a cell's count is a byte). */
const CELL_KEEP = 24

/** Whether a symbol's paint is one a batch can carry: a gradient is relative to its own item's box. */
export function disjointBatchable(it: SceneItem, isGradient: (v: unknown) => boolean): boolean {
  const rec = it as Record<string, unknown>
  const angle = rec.angle
  return (angle == null || angle === 0) && !isGradient(it.fill) && !isGradient(it.stroke)
}

/**
 * The layers of a run of symbols, built one symbol at a time (`add`), so that a run that grows (a stream's append) goes on where it
 * stopped. The grid is a hash table of cells in typed arrays (open addressing): a cell keeps, for its key, the highest layer of a
 * member, the highest layer it let go (-1: none), and up to `CELL_KEEP` members. Cells are keyed by their coordinates modulo 2^16 on
 * each axis: two cells that share a key only add comparisons (and what one let go), never a wrong answer.
 */
export class SymbolLayers {
  private keys!: Int32Array
  private used!: Uint8Array
  private top!: Int32Array
  private gone!: Int32Array
  private kept!: Uint8Array
  /** Where a cell's members start in `members` (a block of `CELL_KEEP` a cell, in the order the cells were opened). */
  private block!: Int32Array
  private members!: Int32Array
  private shift = 0
  private cellCount = 0
  /** `x1, y1, x2, y2` of each member's padded box. */
  private boxes!: Float64Array
  private layers!: Int32Array
  private cap = NO_CAP
  private readonly box = [0, 0, 0, 0]
  /** The slot of each cell the symbol being added reaches (-1: no such cell yet), in the order of the walk. */
  private readonly reach = new Int32Array(MAX_SPAN * MAX_SPAN)
  /** How many members each layer holds. */
  readonly sizes: number[] = []
  /** Of a full layer, a layer above it such that every layer between is full; of a layer with room, itself. */
  private readonly above: number[] = []
  /** The members added. */
  count = 0
  /** Box tests made (the guard on the work per symbol reads it). */
  tests = 0

  constructor() {
    this.room(0)
  }

  /**
   * Empty, for a new run whose layers hold at most `cap` members (0: no bound), sized for about `expect` members (a renderer keeps
   * one to fill run after run).
   */
  reset(cap: number, expect: number): void {
    this.cap = cap > 0 ? cap : NO_CAP
    this.cellCount = 0
    this.count = 0
    this.tests = 0
    this.sizes.length = 0
    this.above.length = 0
    this.room(expect)
  }

  /**
   * The arrays, sized for about `expect` members (a cell for every few, the table half full; a table that is much larger than that
   * is made anew, so that clearing it does not cost more than the run).
   */
  private room(expect: number): void {
    const n = Math.min(Math.max(expect, 16), 4096)
    let size = MIN_CELLS
    while (size < n) size *= 2
    if (this.used === undefined || this.used.length < size || this.used.length > 4 * size) {
      this.keys = new Int32Array(size)
      this.used = new Uint8Array(size)
      this.top = new Int32Array(size)
      this.gone = new Int32Array(size)
      this.kept = new Uint8Array(size)
      this.block = new Int32Array(size)
      this.members = new Int32Array((size / 2) * CELL_KEEP)
      this.shift = 32 - Math.log2(size)
    } else this.used.fill(0)
    if (this.layers === undefined || this.layers.length < n) {
      this.layers = new Int32Array(n)
      this.boxes = new Float64Array(n * 4)
    }
  }

  /** The layer (0-based) of the member added `i`-th. */
  layerOf(i: number): number {
    return this.layers[i]!
  }

  /**
   * Take `it` in as the next member and return its layer; -1, with nothing changed, when its ink cannot be bounded or spans more of
   * the grid than `MAX_SPAN` cells on an axis.
   */
  add(it: SceneItem): number {
    const b = this.box
    if (!symbolInkBox(it, b)) return -1
    const x1 = b[0]! - PAD, y1 = b[1]! - PAD, x2 = b[2]! + PAD, y2 = b[3]! + PAD
    const cx1 = Math.floor(x1 / CELL), cx2 = Math.floor(x2 / CELL)
    const cy1 = Math.floor(y1 / CELL), cy2 = Math.floor(y2 / CELL)
    if (cx2 - cx1 >= MAX_SPAN || cy2 - cy1 >= MAX_SPAN) return -1
    // (room for every cell this one could open, before any slot is noted: growing moves them)
    const opens = (cx2 - cx1 + 1) * (cy2 - cy1 + 1)
    while ((this.cellCount + opens) * 2 > this.used.length) this.grow()
    if ((this.cellCount + opens) * CELL_KEEP > this.members.length) {
      const grown = new Int32Array(Math.max(this.members.length * 2, (this.cellCount + opens) * CELL_KEEP))
      grown.set(this.members)
      this.members = grown
    }
    const { keys, used, top, gone, kept, block, members, boxes, layers, reach, shift } = this
    const mask = used.length - 1
    // the highest layer of an earlier member whose box meets this one (-1: none), or that a cell it reaches let go
    let under = -1
    let tests = 0
    let n = 0
    for (let cx = cx1; cx <= cx2; cx++) {
      for (let cy = cy1; cy <= cy2; cy++) {
        const k = ((cx & 0xffff) << 16) | (cy & 0xffff)
        let h = Math.imul(k, HASH) >>> shift
        while (used[h] === 1 && keys[h] !== k) h = (h + 1) & mask
        if (used[h] === 0) { reach[n++] = -1 - h; continue }
        reach[n++] = h
        if (top[h]! <= under) continue
        if (gone[h]! > under) under = gone[h]!
        // (members highest layer first: the first that meets this box, or the first at or under `under`, ends the cell)
        const base = block[h]!
        for (let q = base, end = base + kept[h]!; q < end; q++) {
          const m = members[q]!
          const l = layers[m]!
          if (l <= under) break
          tests++
          const o = m * 4
          if (x1 <= boxes[o + 2]! && boxes[o]! <= x2 && y1 <= boxes[o + 3]! && boxes[o + 1]! <= y2) { under = l; break }
        }
      }
    }
    this.tests += tests
    const layer = this.free(under + 1)
    const index = this.count++
    if (index >= layers.length) {
      const grown = new Int32Array(layers.length * 2)
      grown.set(layers)
      this.layers = grown
    }
    this.layers[index] = layer
    let o = index * 4
    if (o + 4 > boxes.length) {
      const grown = new Float64Array(boxes.length * 2)
      grown.set(boxes)
      this.boxes = grown
    }
    const into = this.boxes
    into[o++] = x1; into[o++] = y1; into[o++] = x2; into[o] = y2
    const sizes = this.sizes
    if (layer === sizes.length) { sizes.push(1); this.above.push(layer) } else sizes[layer]!++
    if (sizes[layer]! >= this.cap) this.above[layer] = layer + 1
    const all = this.layers
    n = 0
    for (let cx = cx1; cx <= cx2; cx++) {
      for (let cy = cy1; cy <= cy2; cy++) {
        let h = reach[n++]!
        if (h < 0) {
          // a new cell: its slot was found free in the walk (no cell was opened since, but one this walk opened may sit there)
          h = -1 - h
          const k = ((cx & 0xffff) << 16) | (cy & 0xffff)
          while (used[h] === 1 && keys[h] !== k) h = (h + 1) & mask
          if (used[h] === 0) {
            const at = this.cellCount++ * CELL_KEEP
            used[h] = 1; keys[h] = k; top[h] = layer; gone[h] = -1; kept[h] = 1; block[h] = at; members[at] = index
            continue
          }
        }
        if (layer > top[h]!) top[h] = layer
        // (kept highest layer first, a later member before an earlier one of its layer; a full cell lets go of its last)
        const base = block[h]!
        const c = kept[h]!
        let q = base + c
        if (c === CELL_KEEP) {
          const lowLayer = all[members[--q]!]!
          if (layer <= lowLayer) { if (layer > gone[h]!) gone[h] = layer; continue }
          if (lowLayer > gone[h]!) gone[h] = lowLayer
        } else kept[h] = c + 1
        while (q > base && all[members[q - 1]!]! <= layer) { members[q] = members[q - 1]!; q-- }
        members[q] = index
      }
    }
    return layer
  }

  /** Twice the slots, every cell moved to its slot in the larger table. */
  private grow(): void {
    const { keys, used, top, gone, kept, block } = this
    const size = used.length * 2
    this.keys = new Int32Array(size)
    this.used = new Uint8Array(size)
    this.top = new Int32Array(size)
    this.gone = new Int32Array(size)
    this.kept = new Uint8Array(size)
    this.block = new Int32Array(size)
    this.shift--
    const mask = size - 1
    for (let s = 0; s < used.length; s++) {
      if (used[s] === 0) continue
      let h = Math.imul(keys[s]!, HASH) >>> this.shift
      while (this.used[h] === 1) h = (h + 1) & mask
      this.used[h] = 1
      this.keys[h] = keys[s]!
      this.top[h] = top[s]!
      this.gone[h] = gone[s]!
      this.kept[h] = kept[s]!
      this.block[h] = block[s]!
    }
  }

  /** The first layer at or above `l` with room (one past the last when every one is full). */
  private free(l: number): number {
    const above = this.above
    let r = l
    while (r < above.length && above[r] !== r) {
      const next = above[r]!
      // (path halving: every layer from r up to above[next] is full too)
      if (next < above.length) above[r] = above[next]!
      r = next
    }
    return r
  }
}

/** Fibonacci hashing of a cell key into the table's slots. */
const HASH = 0x9e3779b1 | 0
/** The table's least size (a power of two, more than twice the cells one symbol may open). */
const MIN_CELLS = 256
/** A layer's bound when there is none (a small integer, as every bound is). */
const NO_CAP = 0x3fffffff

/**
 * The members of each layer, in their order: `order` holds every member's index layer after layer, and the members of layer `l` are
 * `order[start[l]]` to `order[start[l + 1] - 1]` (a counting sort of `layerOf`).
 */
export function layerMembers(layers: SymbolLayers): { order: Int32Array; start: Int32Array } {
  const { sizes, count } = layers
  const start = new Int32Array(sizes.length + 1)
  for (let l = 0; l < sizes.length; l++) start[l + 1] = start[l]! + sizes[l]!
  const fill = start.slice(0, sizes.length)
  const order = new Int32Array(count)
  for (let i = 0; i < count; i++) order[fill[layers.layerOf(i)]!++] = i
  return { order, start }
}
