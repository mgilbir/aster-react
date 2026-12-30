// @vitest-environment jsdom
import * as React from 'react'
import { createRoot, hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { act } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// Count hit-index builds without changing behaviour. (The module of the index itself: the shells build it through its slot, which
// part-hit.js fills from this module, as `@aster-charts/core/hit` exports it.)
const hit = vi.hoisted(() => ({ builds: 0 }))
vi.mock('../../core/dist/hit.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@aster-charts/core/hit')>()
  return { ...mod, buildHitIndex: (...args: Parameters<typeof mod.buildHitIndex>) => { hit.builds++; return mod.buildHitIndex(...args) } }
})

import type { ChartHandle } from './Chart'
import { ChartStream, type ChartStreamHandle } from './ChartStream'
import { forEachVariant } from './testing/variants'
import { chartTooltip } from './testing/tooltip'
import { stubPointerCapture, type PointerCaptureStub } from './testing/pointer-capture'

const RECT = { left: 0, top: 0, width: 400, height: 300, right: 400, bottom: 300, x: 0, y: 0, toJSON: () => ({}) } as DOMRect

function barSpec(rows: Array<{ cat: string; v: number }>, extra: Record<string, unknown> = {}) {
  return {
    $schema: 'https://vega.github.io/schema/vega/v6.json',
    width: 100, height: 100, padding: 0, autosize: 'none',
    data: [{ name: 'table', values: rows }],
    scales: [
      { name: 'x', type: 'band', domain: { data: 'table', field: 'cat' }, range: [0, 100] },
      { name: 'y', type: 'linear', domain: [0, 10], range: [100, 0] },
    ],
    marks: [{
      type: 'rect', from: { data: 'table' },
      encode: { enter: {
        x: { scale: 'x', field: 'cat' }, width: { scale: 'x', band: 1 },
        y: { scale: 'y', field: 'v' }, y2: { scale: 'y', value: 0 }, fill: { value: '#4c78a8' },
        tooltip: { signal: 'datum' },
      } },
    }],
    ...extra,
  } as never
}

const dots = (n: number, key = 'p') => Array.from({ length: n }, (_, i) => ({ x: 10 + (i % 20) * 15, y: 10 + Math.floor(i / 20) * 8, k: `${key}${i}` }))
function dotSpec(rows: Array<{ x: number; y: number; k: string }>) {
  return {
    $schema: 'https://vega.github.io/schema/vega/v6.json',
    width: 400, height: 300, padding: 0, autosize: 'none',
    data: [{ name: 't', values: rows }],
    scales: [
      { name: 'x', type: 'linear', domain: [0, 400], range: [0, 400] },
      { name: 'y', type: 'linear', domain: [0, 300], range: [0, 300] },
    ],
    marks: [{ type: 'symbol', from: { data: 't' }, encode: { update: { x: { scale: 'x', field: 'x' }, y: { scale: 'y', field: 'y' }, size: { value: 30 }, tooltip: { signal: 'datum' } } } }],
  } as never
}

function mount(node: React.ReactElement) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  act(() => { root.render(node) })
  const host = container.firstElementChild as HTMLElement
  host.getBoundingClientRect = () => RECT
  return { container, root, host, rerender: (n: React.ReactElement) => act(() => { root.render(n) }) }
}

let pointerCapture: PointerCaptureStub
beforeEach(() => {
  pointerCapture = stubPointerCapture()
})
afterEach(() => { pointerCapture.restore(); document.body.innerHTML = '' })

describe('renderer round trip', () => {
  const rows = [{ cat: 'a', v: 5 }, { cat: 'b', v: 7 }]
  forEachVariant(['svg', 'canvas'], (Chart) => {
    it('svg -> canvas -> svg refills the SVG host', () => {
      const spec = barSpec(rows)
      const { container, rerender } = mount(<Chart spec={spec} width={100} height={100} renderer="svg" />)
      expect(container.querySelectorAll('svg').length).toBe(1)
      rerender(<Chart spec={spec} width={100} height={100} renderer="canvas" />)
      expect(container.querySelectorAll('svg').length).toBe(0)
      expect(container.querySelector('canvas')).not.toBeNull()
      rerender(<Chart spec={spec} width={100} height={100} renderer="svg" />)
      expect(container.querySelectorAll('svg').length).toBe(1)
      expect(container.querySelectorAll('svg .mark-rect path').length).toBe(2)
    })
  })

  forEachVariant(['svg', 'canvas'], (Chart) => {
    it('canvas -> svg -> canvas repaints the new canvas element', () => {
      const paints: number[] = []
      const ctx = new Proxy({}, { get: (_t, p) => (p === 'canvas' ? {} : () => { if (p === 'fill' || p === 'stroke') paints.push(1) }), set: () => true })
      const spy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as never)
      vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { cb(); return 1 })
      vi.stubGlobal('cancelAnimationFrame', () => {})
      try {
        // 300x150 is a fresh <canvas>'s default size, so only the element swap (not a resize) can trigger a repaint.
        const spec = barSpec(rows, { width: 300, height: 150 })
        const { rerender } = mount(<Chart spec={spec} width={300} height={150} renderer="canvas" />)
        const first = paints.length
        expect(first).toBeGreaterThan(0)
        rerender(<Chart spec={spec} width={300} height={150} renderer="svg" />)
        const mid = paints.length
        rerender(<Chart spec={spec} width={300} height={150} renderer="canvas" />)
        expect(paints.length).toBeGreaterThan(mid) // the fresh <canvas> was painted again
      } finally {
        spy.mockRestore()
        vi.unstubAllGlobals()
      }
    })
  })
})

describe('tooltips read the current scene', () => {
  forEachVariant(['svg', 'canvas', 'interaction'], (Chart) => {
    it('canvas tooltip follows a data change', () => {
      const { host, rerender } = mount(<Chart spec={barSpec([{ cat: 'a', v: 5 }, { cat: 'b', v: 7 }])} width={100} height={100} renderer="canvas" tooltip />)
      const hover = (): string | undefined => {
        act(() => { host.dispatchEvent(new MouseEvent('mousemove', { clientX: 20, clientY: 80, bubbles: true })) })
        return chartTooltip()?.textContent ?? undefined
      }
      expect(hover()).toContain('a')
      rerender(<Chart spec={barSpec([{ cat: 'zzz', v: 5 }, { cat: 'b', v: 7 }])} width={100} height={100} renderer="canvas" tooltip />)
      expect(hover()).toContain('zzz')
    })
  })

  forEachVariant(['svg', 'interaction'], (Chart) => {
    it('SVG tooltip keeps working when a growing scene crosses the dense-marks threshold', () => {
      const { host, rerender } = mount(<Chart spec={dotSpec(dots(3))} width={400} height={300} tooltip a11y={false} />)
      const hoverAt = (x: number, y: number): string | undefined => {
        // Per-item DOM: the pointer is over the mark element. Batched DOM: it is over the svg.
        const target = host.querySelector('svg g.mark-symbol path') ?? host
        act(() => { target.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: y, bubbles: true })) })
        return chartTooltip()?.textContent ?? undefined
      }
      expect(hoverAt(10, 10)).toContain('p0')
      // The second scene shares NO key with the first: a hit index or tooltip read from the stale scene
      // cannot produce these names, and the last point (x=295, y=282) does not exist in the 3-point scene.
      rerender(<Chart spec={dotSpec(dots(700, 'q'))} width={400} height={300} tooltip a11y={false} />)
      // 700 symbols are batched into chunked paths.
      expect(host.querySelectorAll('svg g.mark-symbol > path').length).toBeLessThan(20)
      const first = hoverAt(10, 10)
      expect(first).toContain('q0')
      expect(first).not.toContain('p0')
      expect(hoverAt(295, 282)).toContain('q699')
    })
  })
})

describe('hygiene', () => {
  forEachVariant(['svg'], (Chart) => {
    it('does not refire onError on re-renders while the same error persists', () => {
      const calls: Error[] = []
      const spec = barSpec([{ cat: 'a', v: 5 }])
      const render = (i: number): React.ReactElement => (
        <Chart spec={spec} width={100} height={100} limits={{ maxItems: 0 }} onError={(e) => { calls.push(e) }} ariaLabel={`render ${i}`} />
      )
      const { rerender, container } = mount(render(0))
      expect(container.querySelector('[role="alert"]')).not.toBeNull()
      expect(calls).toHaveLength(1)
      rerender(render(1))
      rerender(render(2))
      rerender(render(3))
      expect(calls).toHaveLength(1)
      // A genuinely new failure is reported again.
      rerender(<Chart spec={barSpec([{ cat: 'a', v: 5 }, { cat: 'b', v: 6 }])} width={100} height={100} limits={{ maxItems: 0 }} onError={(e) => { calls.push(e) }} />)
      expect(calls).toHaveLength(2)
    })
  })

  forEachVariant(['svg', 'signals'], (Chart) => {
    it('binds the signal event loop once, not on every render', () => {
      const spec = {
        ...(barSpec([{ cat: 'a', v: 5 }]) as Record<string, unknown>),
        signals: [{ name: 'n', value: 1, on: [{ events: 'click', update: 'n + 1' }] }],
      } as never
      const add = vi.spyOn(SVGSVGElement.prototype, 'addEventListener')
      const { rerender } = mount(<Chart spec={spec} width={100} height={100} ariaLabel="x" />)
      const afterMount = add.mock.calls.filter((c) => c[0] === 'click').length
      expect(afterMount).toBeGreaterThan(0)
      for (let i = 0; i < 4; i++) rerender(<Chart spec={spec} width={100} height={100} ariaLabel={`r${i}`} signalListeners={{ n: () => {} }} />)
      // `signalListeners` appearing adds at most one rebind; unrelated renders add none.
      const afterRenders = add.mock.calls.filter((c) => c[0] === 'click').length
      expect(afterRenders - afterMount).toBeLessThanOrEqual(afterMount)
      const before = afterRenders
      for (let i = 0; i < 4; i++) rerender(<Chart spec={spec} width={100} height={100} ariaLabel={`s${i}`} signalListeners={{ n: () => {} }} />)
      expect(add.mock.calls.filter((c) => c[0] === 'click').length).toBe(before)
      add.mockRestore()
    })
  })

  forEachVariant(['svg', 'interaction'], (Chart) => {
    it('builds the hit index once per scene, not once per click', () => {
      const onPointSelect = vi.fn()
      const { container, rerender } = mount(<Chart spec={barSpec([{ cat: 'a', v: 5 }, { cat: 'b', v: 7 }])} width={100} height={100} onPointSelect={onPointSelect} />)
      const overlay = container.querySelector('[data-testid="chart-brush-overlay"]')!
      hit.builds = 0
      const click = (): void => {
        act(() => { overlay.dispatchEvent(new PointerEvent('pointerdown', { clientX: 20, clientY: 80, pointerId: 1, bubbles: true })) })
        act(() => { overlay.dispatchEvent(new PointerEvent('pointerup', { clientX: 20, clientY: 80, pointerId: 1, bubbles: true })) })
      }
      click()
      for (let i = 0; i < 3; i++) {
        rerender(<Chart spec={barSpec([{ cat: 'a', v: 5 }, { cat: 'b', v: 7 }])} width={100} height={100} onPointSelect={onPointSelect} ariaLabel={`r${i}`} />)
        click()
      }
      expect(onPointSelect).toHaveBeenCalledTimes(4)
      expect(onPointSelect.mock.calls[0]![0]).toMatchObject({ cat: 'a' })
      expect(hit.builds).toBe(1)
    })
  })

  forEachVariant(['svg', 'interaction'], (Chart) => {
    it('builds the hit index of the scene on screen while the page is idle, once, and not for a scene replaced before then', () => {
      const pending = new Map<number, () => void>()
      const frames = new Map<number, () => void>()
      const cancelled: number[] = []
      let next = 1
      const w = window as unknown as {
        requestIdleCallback?: (cb: () => void) => number; cancelIdleCallback?: (h: number) => void
        requestAnimationFrame: (cb: () => void) => number; cancelAnimationFrame: (h: number) => void
      }
      const realRaf = w.requestAnimationFrame
      const realCaf = w.cancelAnimationFrame
      w.requestIdleCallback = (cb) => { const h = next++; pending.set(h, cb); return h }
      w.cancelIdleCallback = (h) => { cancelled.push(h); pending.delete(h) }
      w.requestAnimationFrame = (cb) => { const h = next++; frames.set(h, cb); return h }
      w.cancelAnimationFrame = (h) => { frames.delete(h) }
      const frame = (): void => act(() => { const due = [...frames.values()]; frames.clear(); for (const cb of due) cb() })
      try {
        hit.builds = 0
        const { container, rerender } = mount(<Chart spec={barSpec([{ cat: 'a', v: 5 }, { cat: 'b', v: 7 }])} width={100} height={100} tooltip />)
        // (nothing is built while the chart renders and commits, nor in the two frames after: the build waits for the page to be idle)
        expect(hit.builds).toBe(0)
        expect(pending.size).toBe(0)
        frame()
        expect(pending.size).toBe(0)
        frame()
        expect(pending.size).toBe(1)
        expect(hit.builds).toBe(0)
        // new rows before the page was idle: the callback of the scene they replace is cancelled, one is asked for the new one
        rerender(<Chart spec={barSpec([{ cat: 'a', v: 6 }, { cat: 'b', v: 7 }])} width={100} height={100} tooltip />)
        expect(cancelled.length).toBe(1)
        frame()
        frame()
        expect(pending.size).toBe(1)
        act(() => { for (const cb of [...pending.values()]) cb(); pending.clear() })
        expect(hit.builds).toBe(1)
        // the first pointer move picks from that index: a tooltip, and no second build
        const bar = container.querySelector('.mark-rect path')!
        act(() => { bar.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 20, clientY: 80 })) })
        expect(chartTooltip()).not.toBeNull()
        expect(hit.builds).toBe(1)
      } finally {
        delete w.requestIdleCallback
        delete w.cancelIdleCallback
        w.requestAnimationFrame = realRaf
        w.cancelAnimationFrame = realCaf
      }
    })
  })

  it('<ChartStream> server-renders its first frame (ADR 0003) and hydrates in place', async () => {
    const rows = [{ x: 10, y: 10, k: 'p0' }, { x: 20, y: 20, k: 'p1' }]
    const spec = dotSpec(rows)
    const html = renderToString(<ChartStream spec={spec} width={400} height={300} a11y={false} />)
    expect(html).toContain('<svg')
    expect(html).toContain('mark-symbol')
    const container = document.createElement('div')
    container.innerHTML = html
    document.body.appendChild(container)
    const ref = React.createRef<ChartStreamHandle>()
    const adopted = container.querySelector('svg')
    const recoverable: unknown[] = []
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    let root: ReturnType<typeof hydrateRoot> | null = null
    try {
      await act(async () => { root = hydrateRoot(container, <ChartStream ref={ref} spec={spec} width={400} height={300} a11y={false} />, { onRecoverableError: (e) => recoverable.push(e) }) })
      await act(async () => { await new Promise((r) => setTimeout(r, 0)) })
      expect(recoverable).toEqual([])
      expect(logged.mock.calls.map((a) => String(a[0]))).toEqual([])
    } finally { logged.mockRestore() }
    // in place: the server's svg element is the one that is kept and then patched by the stream
    expect(container.querySelector('svg')).toBe(adopted)
    expect(container.querySelectorAll('svg g.mark-symbol path').length).toBe(2)
    await act(async () => { ref.current!.push({ append: { t: [{ x: 30, y: 30, k: 'p2' }] } }); ref.current!.flush(); await new Promise((r) => setTimeout(r, 0)) })
    expect(container.querySelectorAll('svg g.mark-symbol path').length).toBe(3)
    expect(container.querySelector('svg')).toBe(adopted)
    await act(async () => { root!.unmount() })
  })
})

describe('the DOM the patcher owns is never rebuilt by React', () => {
  forEachVariant(['svg'], (Chart) => {
    it('keeps the same <svg> element across re-renders', () => {
      const spec = barSpec([{ cat: 'a', v: 5 }, { cat: 'b', v: 7 }])
      const { container, rerender } = mount(<Chart spec={spec} width={100} height={100} />)
      const first = container.querySelector('svg')!
      for (let i = 0; i < 3; i++) {
        rerender(<Chart spec={spec} width={100} height={100} ariaLabel={`r${i}`} />)
        expect(container.querySelector('svg')).toBe(first)
      }
      // a scene change patches the same element in place
      rerender(<Chart spec={barSpec([{ cat: 'a', v: 9 }, { cat: 'b', v: 7 }])} width={100} height={100} />)
      expect(container.querySelector('svg')).toBe(first)
    })
  })

  forEachVariant(['svg', 'signals'], (Chart) => {
    it('signal.on mark events see their datum on the first render, with no datum attribute in the markup', () => {
      const spec = {
        ...(barSpec([{ cat: 'a', v: 5 }]) as Record<string, unknown>),
        signals: [{ name: 'picked', value: null, on: [{ events: 'click', update: 'datum.cat' }] }],
      } as never
      const listener = vi.fn()
      const { container } = mount(<Chart spec={spec} width={100} height={100} signalListeners={{ picked: listener }} />)
      const bar = container.querySelector('svg .mark-rect path')!
      expect(bar.hasAttribute('data-datum')).toBe(false)
      act(() => { bar.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 50, clientY: 75 })) })
      expect(listener).toHaveBeenCalledWith('picked', 'a')
    })
  })
})

describe('ChartHandle.setSignal is portable', () => {
  const sigSpec = {
    ...(barSpec([{ cat: 'a', v: 5 }]) as Record<string, unknown>),
    signals: [{ name: 'w', value: 20 }],
    marks: [{
      type: 'rect', from: { data: 'table' },
      encode: { update: { x: { value: 0 }, y: { value: 0 }, height: { value: 10 }, width: { signal: 'w' }, fill: { value: 'red' } } },
    }],
  } as never

  forEachVariant(['svg', 'canvas'], (Chart) => {
    it('on the canvas renderer the value is applied and listeners fire', () => {
      const ref = React.createRef<ChartHandle>()
      const listener = vi.fn()
      mount(<Chart ref={ref} spec={sigSpec} width={100} height={100} renderer="canvas" signalListeners={{ w: listener }} />)
      act(() => { ref.current!.setSignal('w', 60) })
      expect(ref.current!.getSignals().w).toBe(60)
      expect(listener).toHaveBeenCalledWith('w', 60)
      const scene = ref.current!.getScene()!
      const rect = ((scene.items[0] as { items: Array<{ width: number }> }).items[0])!
      expect(rect.width).toBe(60)
    })
  })

  forEachVariant(['svg'], (Chart) => {
    it('also works with interactive={false} on SVG', () => {
      const ref = React.createRef<ChartHandle>()
      mount(<Chart ref={ref} spec={sigSpec} width={100} height={100} interactive={false} />)
      act(() => { ref.current!.setSignal('w', 45) })
      const rect = ((ref.current!.getScene()!.items[0] as { items: Array<{ width: number }> }).items[0])!
      expect(rect.width).toBe(45)
    })
  })
})
