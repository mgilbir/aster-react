// @vitest-environment node
/**
 * Symbols batched into one path because they cannot overlap (overlap-batch.ts, the renderers' translucent / blended /
 * filled-and-stroked symbols).
 * The renderers paint a run of them in layers (each symbol above every earlier one it meets), one path a layer, so the claim is:
 * two symbols of one layer share no pixel, and of two that share one, the later is in a later layer. Checks, none of them the
 * layering's own arithmetic:
 *  - `symbolInkBox` holds the ink: every pixel a software canvas (raster.ts, the coverage a browser makes) inks for a symbol, for
 *    every shape, size, stroke width, cap, join, miter limit and angle, lies in the box;
 *  - the layer of each symbol against a brute-force pairwise test of those boxes (a grid is not allowed to lose a neighbour);
 *  - the layers of generated sequences of symbols (clusters, sparse fields, mixed sizes) against the pixels each symbol inks, and a
 *    sequence that overlaps everywhere is a layer a symbol;
 *  - the canvas painted in layers against one symbol at a time: the same alpha, and the same paint on top at every pixel.
 */
import { describe, expect, it } from 'vitest'
import { AlphaCanvas } from './raster.js'
import { renderSceneToCanvas } from './canvas.js'
import { symbolInkBox } from './bounds.js'
import { batchablePaint } from './render.js'
import { SymbolLayers } from './overlap-batch.js'
import { mulberry32, pick } from './scene-fuzz.testlib.js'
import type { SceneItem, SceneRoot } from './types.js'

const SPILL = 0.5
const W = 240
const H = 240

function alphaOf(it: SceneItem): Uint8Array {
  const scene = { width: W, height: H, padding: { top: 0, left: 0, right: 0, bottom: 0 }, items: [{ marktype: 'symbol', role: 'mark', items: [it] }] } as unknown as SceneRoot
  const c = new AlphaCanvas(W, H)
  renderSceneToCanvas(scene, c)
  return c.alpha
}

const SHAPES = ['circle', 'square', 'diamond', 'cross', 'triangle-up', 'triangle-down', 'triangle-left', 'triangle-right', 'stroke', 'M-1,-1L1,-1L0,1Z']

function randomItem(r: () => number, at: () => [number, number]): SceneItem {
  const [x, y] = at()
  const it: Record<string, unknown> = {
    x, y, size: pick(r, [1, 9, 30, 64, 200, 600, 1500]), shape: pick(r, SHAPES),
    fill: pick(r, ['steelblue', undefined, 'rgba(0,0,0,0.5)']), stroke: pick(r, [undefined, 'white', 'black']),
  }
  if (it.stroke !== undefined) {
    it.strokeWidth = pick(r, [0.5, 1, 2, 5, 11])
    if (r() < 0.4) it.strokeCap = pick(r, ['round', 'square', 'butt'])
    if (r() < 0.5) it.strokeJoin = pick(r, ['miter', 'round', 'bevel'])
    if (r() < 0.3) it.strokeMiterLimit = pick(r, [1, 2, 4, 10, 30])
    if (r() < 0.2) it.strokeDash = [3, 2]
  }
  if (r() < 0.3) it.angle = pick(r, [0, 15, 45, 90, 200])
  it.fillOpacity = pick(r, [0.4, 0.7])
  return it as unknown as SceneItem
}

describe('symbolInkBox holds the ink', () => {
  it('every inked pixel of a symbol lies in its box, over every shape, size, stroke and angle', () => {
    const r = mulberry32(37)
    let inked = 0
    for (let i = 0; i < 400; i++) {
      const it = randomItem(r, () => [60 + r() * 120, 60 + r() * 120])
      const box = [0, 0, 0, 0]
      expect(symbolInkBox(it, box), JSON.stringify(it)).toBe(true)
      const a = alphaOf(it)
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          if (a[y * W + x] === 0) continue
          inked++
          // (the pixel square [x, x+1) x [y, y+1) meets the box grown by half a pixel: the most an antialiased edge, or a
          // hairline, spills; the batcher's pad of a whole pixel on every side leaves two apart boxes more than that between them)
          const inside = x + 1 > box[0]! - SPILL && x < box[2]! + SPILL && y + 1 > box[1]! - SPILL && y < box[3]! + SPILL
          if (!inside) throw new Error(`pixel ${x},${y} is inked outside the box ${box.join(',')} of ${JSON.stringify(it)}`)
        }
      }
    }
    expect(inked).toBeGreaterThan(10000)
  })

  it('a symbol that cannot be bounded is not', () => {
    const out = [0, 0, 0, 0]
    for (const bad of [{ x: 1, y: 1, size: NaN }, { x: 1, y: 1, size: Infinity }, { x: 1, y: 1, stroke: 'red', strokeWidth: NaN }]) {
      expect(symbolInkBox({ ...bad } as unknown as SceneItem, out), JSON.stringify(bad)).toBe(false)
    }
  })
})

describe('the layers', () => {
  const fields: Array<[string, (r: () => number) => [number, number]]> = [
    ['sparse', (r) => [r() * W, r() * H]],
    ['clustered', (r) => { const c = Math.floor(r() * 4); return [30 + c * 50 + r() * 30, 30 + c * 40 + r() * 30] }],
    ['one spot', (r) => [100 + r() * 6, 100 + r() * 6]],
  ]
  const padded = (it: SceneItem): number[] | null => {
    const b = [0, 0, 0, 0]
    if (!symbolInkBox(it, b)) return null
    return [b[0]! - 1.01, b[1]! - 1.01, b[2]! + 1.01, b[3]! + 1.01]
  }
  const meet = (a: number[], o: number[]): boolean => a[0]! <= o[2]! && o[0]! <= a[2]! && a[1]! <= o[3]! && o[1]! <= a[3]!

  it('puts each symbol above every earlier one its box meets, and no higher while nothing is let go, at every position', () => {
    const r = mulberry32(5)
    let exact = 0
    for (let round = 0; round < 60; round++) {
      const [name, at] = fields[round % fields.length]!
      const layers = new SymbolLayers()
      const boxes: number[][] = []
      const layerOf: number[] = []
      for (let n = 0; n < 120; n++) {
        const it = randomItem(r, () => at(r))
        const box = padded(it)
        if (box === null) continue
        const wide = box[2]! - box[0]! >= 256 || box[3]! - box[1]! >= 256
        const l = layers.add(it)
        if (wide) { expect(l, `${round}.${n}`).toBe(-1); continue }
        // (the rule, by brute force over every earlier member: one above the highest it meets)
        let rule = 0
        for (let j = 0; j < boxes.length; j++) if (meet(box, boxes[j]!)) rule = Math.max(rule, layerOf[j]! + 1)
        expect(l, `${round}.${n}`).toBeGreaterThanOrEqual(rule)
        // (a cell lets go only past CELL_KEEP members: the sparse and clustered fields of 120 symbols never get there)
        if (name !== 'one spot') { expect(l, `${round}.${n}`).toBe(rule); exact++ }
        boxes.push(box)
        layerOf.push(l)
        expect(layers.layerOf[layerOf.length - 1]).toBe(l)
      }
    }
    expect(exact).toBeGreaterThan(3000)
  })

  it('a layer holds at most its bound; the next layer above with room takes the rest', () => {
    const r = mulberry32(11)
    const layers = new SymbolLayers(16)
    const items = Array.from({ length: 400 }, () => ({ x: r() * 2000, y: r() * 2000, size: 30, fill: 'red', fillOpacity: 0.5 }) as unknown as SceneItem)
    const boxes: number[][] = []
    const layerOf: number[] = []
    for (const it of items) {
      const l = layers.add(it)
      const box = padded(it)!
      for (let j = 0; j < boxes.length; j++) if (meet(box, boxes[j]!)) expect(l).toBeGreaterThan(layerOf[j]!)
      boxes.push(box)
      layerOf.push(l)
    }
    expect(Math.max(...layers.sizes)).toBe(16)
    expect(layers.sizes.reduce((a, b) => a + b, 0)).toBe(400)
  })

  it('a full layer above a layer with room is stepped over too', () => {
    // one large symbol, then six small ones over it, apart from one another: each belongs one above the large one, a layer of four
    const layers = new SymbolLayers(4)
    expect(layers.add({ x: 100, y: 100, size: 10000, fill: 'red', fillOpacity: 0.5 } as unknown as SceneItem)).toBe(0)
    const over = [[60, 60], [100, 60], [140, 60], [60, 140], [100, 140], [140, 140]].map(([x, y]) => layers.add({ x, y, size: 16, fill: 'red', fillOpacity: 0.5 } as unknown as SceneItem))
    expect(over).toEqual([1, 1, 1, 1, 2, 2])
  })

  it('no two members of a layer ink the same pixel, and of two symbols that ink one pixel the later is in a later layer', { timeout: 60_000 }, () => {
    const r = mulberry32(413)
    let layered = 0
    let ordered = 0
    for (let round = 0; round < 90; round++) {
      const [name, at] = fields[round % fields.length]!
      const items = Array.from({ length: 60 }, () => randomItem(r, () => at(r)))
      const layers = new SymbolLayers()
      const member: number[] = []
      const layerOf: number[] = []
      for (let k = 0; k < items.length; k++) {
        const l = layers.add(items[k]!)
        if (l >= 0) { member.push(k); layerOf.push(l) }
      }
      const alphas = member.map((k) => alphaOf(items[k]!))
      // (the box of the pixels each one inks, to look for a shared pixel only where two boxes cross)
      const inked = alphas.map((a) => {
        const b = [W, H, -1, -1]
        for (let p = 0; p < a.length; p++) {
          if (a[p] === 0) continue
          const x = p % W, y = Math.floor(p / W)
          b[0] = Math.min(b[0]!, x); b[1] = Math.min(b[1]!, y); b[2] = Math.max(b[2]!, x); b[3] = Math.max(b[3]!, y)
        }
        return b
      })
      for (let a = 0; a < member.length; a++) {
        for (let b = a + 1; b < member.length; b++) {
          const pa = alphas[a]!, pb = alphas[b]!
          const ba = inked[a]!, bb = inked[b]!
          let shared = -1
          for (let y = Math.max(ba[1]!, bb[1]!); y <= Math.min(ba[3]!, bb[3]!) && shared === -1; y++) {
            for (let x = Math.max(ba[0]!, bb[0]!); x <= Math.min(ba[2]!, bb[2]!); x++) {
              const p = y * W + x
              if (pa[p] !== 0 && pb[p] !== 0) { shared = p; break }
            }
          }
          if (shared === -1) continue
          const what = `${name}: items ${member[a]} and ${member[b]} both ink pixel ${shared % W},${Math.floor(shared / W)}: ${JSON.stringify([items[member[a]!], items[member[b]!]])}`
          if (layerOf[b] === layerOf[a]) throw new Error(`one layer: ${what}`)
          if (layerOf[b]! < layerOf[a]!) throw new Error(`the later below: ${what}`)
          ordered++
        }
      }
      layered += layers.sizes.filter((n) => n > 1).length
    }
    // (the property saw real layers and real overlaps: the sparse and clustered fields make them)
    expect(layered).toBeGreaterThan(100)
    expect(ordered).toBeGreaterThan(1000)
  })

  it('a pile of symbols on one spot is a layer each', () => {
    const r = mulberry32(8)
    const items = Array.from({ length: 4000 }, () => ({ x: 100 + r() * 5, y: 100 + r() * 5, size: 200, shape: 'circle', fill: 'red', fillOpacity: 0.5 }) as unknown as SceneItem)
    const layers = new SymbolLayers()
    for (const it of items) layers.add(it)
    expect(layers.sizes.length).toBe(4000)
  })

  it('a symbol costs a bounded number of box tests, however many earlier symbols share its cells without meeting it', () => {
    // 3 000 tiny symbols piled in one corner of a grid cell, then 3 000 in the opposite corner, apart from the first pile: each of
    // the second pile shares a cell with the whole first pile, whose layers are all above its own -- were every member of a cell
    // kept and tested, that would be 3 000 tests a symbol
    const r = mulberry32(21)
    const pile = (x: number, y: number) => Array.from({ length: 3000 }, () => ({ x: x + r(), y: y + r(), size: 4, fill: 'red', fillOpacity: 0.5 }) as unknown as SceneItem)
    const layers = new SymbolLayers()
    for (const it of pile(3, 3)) layers.add(it)
    const before = layers.tests
    for (const it of pile(25, 25)) layers.add(it)
    // (a box reaches at most four cells here, each testing at most the 24 members a cell keeps: under 100 a symbol)
    expect((layers.tests - before) / 3000).toBeLessThan(100)
    expect(layers.sizes.length).toBeGreaterThanOrEqual(3000)
  })

  it('a scatter of 1 000 stroked symbols takes a dozen layers, where cutting the run at the first overlap took 45 batches', () => {
    const r = mulberry32(1)
    const items = Array.from({ length: 1000 }, () => ({ x: 5 + r() * 590, y: 5 + r() * 390, size: 80, fill: 'steelblue', stroke: 'white', strokeWidth: 1 }) as unknown as SceneItem)
    const layers = new SymbolLayers()
    for (const it of items) expect(layers.add(it)).toBeGreaterThanOrEqual(0)
    expect(layers.sizes.length).toBeLessThanOrEqual(14)
    // (and a cell lets nothing go at this density: the work is a handful of box tests a symbol)
    expect(layers.tests / items.length).toBeLessThan(8)
  })

  const runScene = (items: SceneItem[]): SceneRoot =>
    ({ width: W, height: H, padding: { top: 0, left: 0, right: 0, bottom: 0 }, items: [{ marktype: 'symbol', role: 'mark', items }] }) as unknown as SceneRoot

  it('ordered: the layers are stretches of the run, cut where a symbol meets one of the stretch', () => {
    const r = mulberry32(2)
    const items = Array.from({ length: 1000 }, () => ({ x: 5 + r() * 590, y: 5 + r() * 390, size: 80, fill: 'steelblue', stroke: 'white', strokeWidth: 1 }) as unknown as SceneItem)
    const layers = new SymbolLayers(undefined, true)
    const boxes: number[][] = []
    for (const it of items) {
      const l = layers.add(it)
      const box = padded(it)!
      const last = layers.layerOf.length - 2
      if (last >= 0) {
        const top = layers.layerOf[last]!
        // (the same stretch unless it meets a member of it, then the next)
        const meets = boxes.some((b, j) => layers.layerOf[j] === top && meet(box, b))
        expect(l).toBe(meets ? top + 1 : top)
      }
      boxes.push(box)
    }
    expect(layers.sizes.length).toBeGreaterThan(30)
  })

  it('canvas: a run of 1 000 stroked symbols is painted in stretches, a fill and a stroke each', () => {
    const r = mulberry32(1)
    const items = Array.from({ length: 1000 }, () => ({ x: 5 + r() * 230, y: 5 + r() * 230, size: 20, fill: 'steelblue', stroke: 'white', strokeWidth: 1 }) as unknown as SceneItem)
    const c = new AlphaCanvas(W, H)
    let fills = 0
    const f = c.fill.bind(c)
    c.fill = (...a: Parameters<AlphaCanvas['fill']>) => { fills++; return f(...a) }
    renderSceneToCanvas(runScene(items), c)
    const layers = new SymbolLayers(undefined, true)
    for (const it of items) layers.add(it)
    expect(fills).toBe(layers.sizes.length)
    expect(fills).toBeLessThan(1000 / 4)
  })

  it('canvas: a run painted in layers puts the pixels of one fill and stroke per symbol, whatever it overlaps', { timeout: 60_000 }, () => {
    const r = mulberry32(37)
    let batched = 0
    for (let round = 0; round < 60; round++) {
      const [name, at] = fields[round % fields.length]!
      // (one paint across the run)
      const paint = { fill: pick(r, ['steelblue', 'rgba(200,0,0,0.5)', undefined]), stroke: pick(r, ['white', 'black', undefined]), strokeWidth: pick(r, [1, 2, 3]), fillOpacity: pick(r, [0.4, 0.7, 1]), opacity: pick(r, [0.6, 1]) }
      if (paint.fill === undefined && paint.stroke === undefined) paint.fill = 'steelblue'
      // (an opaque run of a fill or a stroke is one path as it always was, and where its symbols overlap, a pixel at the edge of two
      // is covered once, not twice: that is the old batching's, not this one's)
      if (batchablePaint(paint as unknown as SceneItem)) continue
      // (a canvas run is symbols of one size and shape, as well as one paint)
      const look = { size: pick(r, [9, 30, 64, 120]), shape: pick(r, ['circle', 'square', 'diamond', 'cross']) }
      const items = Array.from({ length: 300 }, () => { const [x, y] = at(r); return { x, y, ...look, ...paint } as unknown as SceneItem })
      const on = new AlphaCanvas(W, H)
      const off = new AlphaCanvas(W, H)
      let fills = 0
      const count = (c: AlphaCanvas): AlphaCanvas => { const f = c.fill.bind(c); c.fill = (...a: Parameters<AlphaCanvas['fill']>) => { fills++; return f(...a) }; return c }
      renderSceneToCanvas(runScene(items), count(on), { batchSymbols: true })
      const batchedFills = fills
      fills = 0
      renderSceneToCanvas(runScene(items), count(off), { batchSymbols: false })
      expect(Array.from(on.alpha), `${name} round ${round}: ${JSON.stringify(paint)}`).toEqual(Array.from(off.alpha))
      if (paint.fill !== undefined && batchedFills < fills / 2) batched++
    }
    // (the batching did happen where the symbols are apart: the property is not vacuous)
    expect(batched).toBeGreaterThan(5)
  })

  it('canvas: which paint is on top at every pixel is what one fill and stroke per symbol leaves, whatever it overlaps', { timeout: 60_000 }, () => {
    // An alpha channel cannot see order (source-over's alpha is the same either way round), so this canvas records, at every pixel,
    // the style of the last fill or stroke that covered it: a fill drawn over another symbol's stroke, or under it, tells.
    class TopPaint extends AlphaCanvas {
      readonly top: Array<string | undefined>
      constructor(w: number, h: number) { super(w, h); this.top = new Array<string | undefined>(w * h) }
      private paintOp(op: () => void, style: unknown): void {
        const before = this.alpha.slice()
        this.alpha.fill(0)
        op()
        for (let p = 0; p < this.alpha.length; p++) if (this.alpha[p] !== 0) this.top[p] = String(style)
        for (let p = 0; p < this.alpha.length; p++) this.alpha[p] = Math.max(before[p]!, this.alpha[p]!)
      }
      override fill(...a: Parameters<AlphaCanvas['fill']>): void { this.paintOp(() => super.fill(...a), `fill ${String(this.fillStyle)}`) }
      override stroke(...a: Parameters<AlphaCanvas['stroke']>): void { this.paintOp(() => super.stroke(...a), `stroke ${String(this.strokeStyle)}`) }
    }
    const r = mulberry32(91)
    let differs = 0
    for (let round = 0; round < 24; round++) {
      const [name, at] = fields[round % 2]!
      const paint = { fill: 'steelblue', stroke: 'white', strokeWidth: pick(r, [1, 2]), fillOpacity: pick(r, [0.6, 1]) }
      const look = { size: pick(r, [30, 64, 120]), shape: pick(r, ['circle', 'square', 'diamond']) }
      const items = Array.from({ length: 300 }, () => { const [x, y] = at(r); return { x, y, ...look, ...paint } as unknown as SceneItem })
      const on = new TopPaint(W, H)
      const off = new TopPaint(W, H)
      renderSceneToCanvas(runScene(items), on, { batchSymbols: true })
      renderSceneToCanvas(runScene(items), off, { batchSymbols: false })
      expect(on.top, `${name} round ${round}`).toEqual(off.top)
      // (the property can see order: the same symbols painted in reverse leave another picture)
      const back = new TopPaint(W, H)
      renderSceneToCanvas(runScene([...items].reverse()), back, { batchSymbols: false })
      for (let p = 0; p < back.top.length; p++) if (back.top[p] !== off.top[p]) { differs++; break }
    }
    expect(differs).toBeGreaterThan(20)
  })
})
