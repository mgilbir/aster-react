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
/** The most symbols a cell keeps to test one by one. */
const CELL_KEEP = 24

/**
 * The layers of a run of symbols, built one symbol at a time (`add`), so that a run that grows (a stream's append) goes on where it
 * stopped. A grid cell is `[highest layer of a member, highest layer let go (-1: none), member, member, ...]`, its members highest
 * layer first, keyed by the cell's coordinates modulo 2^16 on each axis (two cells that share a key only add comparisons, and what
 * one let go, never a wrong answer).
 */
export class SymbolLayers {
  private readonly cells = new Map<number, number[]>()
  /** `x1, y1, x2, y2` of each member's padded box. */
  private readonly boxes: number[] = []
  private readonly box = [0, 0, 0, 0]
  /** The layer (0-based) of each member, in the order they were added. */
  readonly layerOf: number[] = []
  /** How many members each layer holds. */
  readonly sizes: number[] = []
  /** No layer under it has room. */
  private low = 0
  /** Box tests made (the guard on the work per symbol reads it). */
  tests = 0

  /**
   * `cap`: the most members a layer may hold. `ordered`: never below the last layer, so that the layers are stretches of the run in
   * its order (the run cut where a symbol meets one of the stretch). A canvas paints those faster: one fill of a stretch of nearby
   * symbols costs less than one of a layer of symbols spread over the whole plot (measured in Chromium, 1 000 translucent symbols:
   * 46 stretches 3.7 to 3.9 ms, 9 layers 4.0 to 4.3 ms), while an SVG element costs more than its path's length.
   */
  constructor(private readonly cap = 1e9, private readonly ordered = false) {}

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
    const { cells, boxes, layerOf, sizes, cap } = this
    // the highest layer of an earlier member whose box meets this one (-1: none), or that a cell it reaches let go
    let under = -1
    for (let cx = cx1; cx <= cx2; cx++) {
      for (let cy = cy1; cy <= cy2; cy++) {
        const cell = cells.get(((cx & 0xffff) << 16) | (cy & 0xffff))
        if (cell === undefined || cell[0]! <= under) continue
        if (cell[1]! > under) under = cell[1]!
        // (highest layer first: the first member that meets this box, or the first at or under `under`, ends the cell)
        for (let q = 2; q < cell.length; q++) {
          const m = cell[q]!
          const l = layerOf[m]!
          if (l <= under) break
          this.tests++
          const o = m * 4
          if (x1 <= boxes[o + 2]! && boxes[o]! <= x2 && y1 <= boxes[o + 3]! && boxes[o + 1]! <= y2) { under = l; break }
        }
      }
    }
    // the first layer above it with room (full layers are mostly the lowest ones, which `low` steps over)
    let layer = Math.max(under + 1, this.low, this.ordered ? this.sizes.length - 1 : 0)
    while (sizes[layer]! >= cap) layer++
    const index = layerOf.length
    layerOf.push(layer)
    boxes.push(x1, y1, x2, y2)
    sizes[layer] = (sizes[layer] ?? 0) + 1
    while (sizes[this.low]! >= cap) this.low++
    for (let cx = cx1; cx <= cx2; cx++) {
      for (let cy = cy1; cy <= cy2; cy++) {
        const k = ((cx & 0xffff) << 16) | (cy & 0xffff)
        let cell = cells.get(k)
        if (cell === undefined) cells.set(k, (cell = [layer, -1]))
        else if (layer > cell[0]!) cell[0] = layer
        // a full cell lets go of its member of the lowest layer (this one, if none is lower)
        if (cell.length - 2 === CELL_KEEP) {
          const low = layerOf[cell[cell.length - 1]!]!
          if (layer <= low) { if (layer > cell[1]!) cell[1] = layer; continue }
          if (low > cell[1]!) cell[1] = low
          cell.pop()
        }
        let q = cell.length
        while (q > 2 && layerOf[cell[q - 1]!]! <= layer) { cell[q] = cell[q - 1]!; q-- }
        cell[q] = index
      }
    }
    return layer
  }
}
