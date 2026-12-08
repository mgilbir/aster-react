// @vitest-environment jsdom
/**
 * The pointer's map into the chart (the svg's screen CTM, or the canvas's box) is read at the START of each pointer move, once, and
 * shared by the signal loop, the tooltip, the cursor and the gestures (chart-bench, 2026-12-01: a hover that re-renders the chart read
 * it again after the chart's own patch -- a forced layout -- and the signal loop read it at every event). At the start of a move, the
 * page is as the browser laid it out last frame: the read forces nothing, and it sees wherever the chart now is -- moved by a parent's
 * render, a scroll, or content above it that grew with no event at all -- as vega reads its element's rect at each event.
 *
 * jsdom has no layout: the svg's rect is stubbed, and every read of it counted, with whether the move had written to the svg before
 * it. A move is the pointermove and the mousemove of one input, which share a timeStamp, as a browser's do.
 */
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { describe, it, expect, afterEach } from 'vitest'
import { forEachVariant, type ChartComponent } from './testing/variants'
import { chartTooltip } from './testing/tooltip'

// symbols at (40, 240), (160, 210), (280, 120); a rule that follows the pointer (a pointermove sets `hx`: every move renders the chart)
const spec = {
  width: 400, height: 300, padding: 0, autosize: 'none',
  signals: [{ name: 'hx', value: 0, on: [{ events: 'pointermove', update: 'x()' }] }],
  data: [{ name: 'table', values: [{ x: 1, y: 2, label: 'a' }, { x: 4, y: 3, label: 'b' }, { x: 7, y: 6, label: 'c' }] }],
  scales: [
    { name: 'x', type: 'linear', domain: [0, 10], range: 'width' },
    { name: 'y', type: 'linear', domain: [0, 10], range: 'height' },
  ],
  marks: [
    { type: 'rule', encode: { update: { x: { signal: 'hx' }, y: { value: 0 }, y2: { value: 300 }, stroke: { value: 'red' } } } },
    { type: 'symbol', from: { data: 'table' }, encode: { update: { x: { scale: 'x', field: 'x' }, y: { scale: 'y', field: 'y' }, size: { value: 400 }, tooltip: { signal: 'datum.label' } } } },
  ],
}
const POINTS = [{ x: 40, y: 240, label: 'a' }, { x: 160, y: 210, label: 'b' }, { x: 280, y: 120, label: 'c' }, { x: 42, y: 241, label: 'a' }] as const

const rect = (left: number, top: number, width: number, height: number): DOMRect =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect

let roots: Root[] = []
afterEach(() => {
  act(() => { for (const r of roots) r.unmount() })
  roots = []
  document.body.innerHTML = ''
})

forEachVariant(['svg', 'interaction'], (Chart: ChartComponent) => {
  describe('the pointer map is read at the start of each move, once, before the move writes anything', () => {
    /** Mounts the chart; the svg is at (left, top) in the viewport; every read is counted, and each read after a write to the svg. */
    function mount(): { svg: SVGSVGElement; reads: () => number; late: () => number; at: (left: number, top: number) => void; hx: () => unknown; mo: MutationObserver } {
      const container = document.createElement('div')
      document.body.appendChild(container)
      const root = createRoot(container)
      roots.push(root)
      let hx: unknown
      act(() => { root.render(<Chart spec={spec} width={400} height={300} tooltip onSignal={(n, v) => { if (n === 'hx') hx = v }} />) })
      const svg = container.querySelector('svg')!
      const mo = new MutationObserver(() => {})
      mo.observe(svg, { subtree: true, attributes: true, childList: true })
      let reads = 0
      let late = 0
      let pos = { left: 0, top: 0 }
      ;(svg as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () => {
        reads++
        // (a read after this move wrote to the svg is a read of a page not laid out since: a forced layout in a browser)
        if (mo.takeRecords().length > 0) late++
        return rect(pos.left, pos.top, 400, 300)
      }
      ;(container.firstElementChild as HTMLElement).getBoundingClientRect = () => rect(pos.left, pos.top, 400, 300)
      return { svg, mo, reads: () => reads, late: () => late, hx: () => hx, at: (left, top) => { pos = { left, top } } }
    }
    let stamp = 1000
    const move = (m: { svg: SVGSVGElement; mo: MutationObserver }, x: number, y: number): void => {
      const target = m.svg.querySelector('.mark-symbol path') ?? m.svg
      const at = ++stamp
      // (the previous move's writes are laid out by the browser's frame before this one)
      m.mo.takeRecords()
      act(() => {
        for (const e of [new PointerEvent('pointermove', { bubbles: true, clientX: x, clientY: y }), new MouseEvent('mousemove', { bubbles: true, clientX: x, clientY: y })]) {
          Object.defineProperty(e, 'timeStamp', { value: at })
          target.dispatchEvent(e)
        }
      })
    }

    it('moves that re-render the chart (a signal the pointer sets): one read each, before the move writes, for the loop and the tooltip', () => {
      const m = mount()
      for (const p of POINTS) {
        const r0 = m.reads()
        move(m, p.x, p.y)
        expect(m.reads() - r0, `reads of the move to ${p.label}`).toBe(1)
        expect(m.hx()).toBe(p.x)
        expect(chartTooltip()?.textContent).toBe(p.label)
      }
      expect(m.late(), 'reads after the move wrote to the svg').toBe(0)
    })

    it('content above the chart grew, with no event and no render: the next move maps where the chart now is', () => {
      const m = mount()
      move(m, POINTS[0].x, POINTS[0].y)
      expect(chartTooltip()?.textContent).toBe('a')
      // the chart is now 100px lower in the viewport: nothing told it (no scroll, no resize, no render, no pointerenter)
      m.at(0, 100)
      move(m, POINTS[1].x, 100 + POINTS[1].y)
      expect(m.hx()).toBe(POINTS[1].x)
      expect(chartTooltip()?.textContent).toBe('b')
      m.at(37, 100)
      move(m, 37 + POINTS[2].x, 100 + POINTS[2].y)
      expect(m.hx()).toBe(POINTS[2].x)
      expect(chartTooltip()?.textContent).toBe('c')
    })
  })
})
