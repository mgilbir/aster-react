// @vitest-environment node
/**
 * What a batched symbol mark costs on the canvas (canvas.ts `renderSymbolRuns`), counted, not timed:
 *  - the test that cuts the items into runs builds no key text per item;
 *  - a run of one translucent symbol sets up no layering grid: it is its item, as a stretch of one is;
 *  - a symbol drawn alone in a batched mark makes the very calls the item-by-item path makes for it (a circle: one full-turn arc in
 *    its own frame), so no arc is converted per symbol.
 * The pixels these paint are pinned elsewhere (overlap-batch.test.ts, canvas-paint-parity.test.ts, conformance:canvas).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderSceneToCanvas, type CanvasLike } from './canvas.js'
import { SymbolLayers } from './overlap-batch.js'
import { mulberry32, pick } from './scene-fuzz.testlib.js'
import type { SceneItem, SceneRoot } from './types.js'

const scene = (items: object[]): SceneRoot =>
  ({ width: 600, height: 400, padding: { top: 0, left: 0, right: 0, bottom: 0 }, items: [{ marktype: 'symbol', role: 'mark', items }] }) as unknown as SceneRoot

/** A context that writes down every call it gets, and nothing else. */
function callLog(): { ctx: CanvasLike; calls: string[] } {
  const calls: string[] = []
  const rec = (name: string) => (...a: unknown[]): void => { calls.push(`${name}(${a.map(String).join(',')})`) }
  const ctx = {
    save: rec('save'), restore: rec('restore'), translate: rec('translate'), beginPath: rec('beginPath'), moveTo: rec('moveTo'),
    lineTo: rec('lineTo'), bezierCurveTo: rec('bezierCurveTo'), quadraticCurveTo: rec('quadraticCurveTo'), arc: rec('arc'),
    closePath: rec('closePath'), rect: rec('rect'), rotate: rec('rotate'), clip: rec('clip'), fill: rec('fill'), stroke: rec('stroke'),
    fillRect: rec('fillRect'), setLineDash: rec('setLineDash'), fillText: rec('fillText'), scale: rec('scale'),
    createLinearGradient: () => ({ addColorStop() {} }),
    fillStyle: '#000', strokeStyle: '#000', globalAlpha: 1, lineWidth: 1, lineCap: 'butt', lineJoin: 'miter', miterLimit: 10,
    font: '10px sans-serif', textAlign: 'start', textBaseline: 'alphabetic',
  } as unknown as CanvasLike
  return { ctx, calls }
}

/** A context that does nothing (what a count of the renderer's own work is taken against). */
function quiet(): CanvasLike {
  const nop = (): void => {}
  return {
    save: nop, restore: nop, translate: nop, beginPath: nop, moveTo: nop, lineTo: nop, bezierCurveTo: nop, quadraticCurveTo: nop, arc: nop,
    closePath: nop, rect: nop, rotate: nop, clip: nop, fill: nop, stroke: nop, fillRect: nop, setLineDash: nop, fillText: nop, scale: nop,
    createLinearGradient: () => ({ addColorStop: nop }),
    fillStyle: '#000', strokeStyle: '#000', globalAlpha: 1, lineWidth: 1, lineCap: 'butt', lineJoin: 'miter', miterLimit: 10,
    font: '10px sans-serif', textAlign: 'start', textBaseline: 'alphabetic',
  } as unknown as CanvasLike
}

const SIZES = [28, 50, 79, 113, 154, 201]

afterEach(() => { vi.restoreAllMocks() })

describe('a batched symbol mark on the canvas', () => {
  it('cuts its runs without building a key text per item', () => {
    const r = mulberry32(1)
    // (a dash the items share, as the engine hands one value to every item)
    const dash = [2, 1]
    const items = Array.from({ length: 2000 }, () => ({ x: 5 + r() * 590, y: 5 + r() * 390, size: pick(r, SIZES), fill: '#4c78a8', fillOpacity: 0.7, stroke: '#222', strokeDash: dash }))
    const ctx = quiet()
    const join = vi.spyOn(Array.prototype, 'join')
    renderSceneToCanvas(scene(items), ctx)
    const joins = join.mock.calls.length
    join.mockRestore()
    expect(joins).toBeLessThan(items.length / 20)
  })

  it('sets up no layers for a run of one', () => {
    const add = SymbolLayers.prototype.add
    let adds = 0
    vi.spyOn(SymbolLayers.prototype, 'add').mockImplementation(function (this: SymbolLayers, it: SceneItem) { adds++; return add.call(this, it) })
    const r = mulberry32(3)
    // (runs of one: each size differs from the one before)
    const short = Array.from({ length: 3000 }, (_, i) => ({ x: 5 + r() * 590, y: 5 + r() * 390, size: [28, 50, 79][i % 3], fill: '#4c78a8', fillOpacity: 0.7 }))
    renderSceneToCanvas(scene(short), quiet())
    expect(adds).toBe(0)
    // (runs of eight: the layers, and the spy, at work)
    const long = Array.from({ length: 3000 }, (_, i) => ({ x: 5 + r() * 590, y: 5 + r() * 390, size: [28, 50][Math.floor(i / 8) % 2], fill: '#4c78a8', fillOpacity: 0.7 }))
    renderSceneToCanvas(scene(long), quiet())
    expect(adds).toBe(3000)
  })

  it('draws a translucent circle alone with the calls the item-by-item path makes for it', () => {
    const r = mulberry32(5)
    // (each size differs from the one before: every run is one item; a third of them stroked as well)
    const items = Array.from({ length: 600 }, (_, i) => ({
      x: 5 + r() * 590, y: 5 + r() * 390, size: 28 + (i % 2) * 22, fill: '#4c78a8', fillOpacity: 0.7, ...(i % 3 === 0 ? { stroke: '#222', strokeWidth: 1 } : {}),
    }))
    const batched = callLog()
    renderSceneToCanvas(scene(items), batched.ctx)
    const each = callLog()
    renderSceneToCanvas(scene(items), each.ctx, { batchSymbols: false })
    expect(batched.calls).toEqual(each.calls)
    // (one full-turn arc a circle)
    expect(batched.calls.filter((c) => c.startsWith('arc(')).length).toBe(items.length)
  })
})
