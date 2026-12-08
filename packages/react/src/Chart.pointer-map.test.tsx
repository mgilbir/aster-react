// @vitest-environment jsdom
/**
 * The pointer's map into the chart (the svg's screen CTM, or the canvas's box) is read once and kept until something that can change
 * it happens (chart-bench, 2026-12-01: a hover that re-renders the chart read it again after every one of its renders, and the signal
 * loop read it at every event, each a forced layout of the page the chart had just patched). The signal loop, the tooltip, the cursor
 * and the gestures share one map; a render of the chart's own state (a signal the pointer set) keeps it, and a render by the parent
 * (which may have moved the chart on the page), a scroll, a resize, another svg and the pointer entering the chart read it again.
 *
 * jsdom has no layout: the svg's rect is stubbed, and every read of it counted. The counter is proven live: the first move reads it.
 */
import * as React from 'react'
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
  describe('the pointer map is read once, and again only when something can have changed it', () => {
    /** Mounts the chart in a parent whose own render can be forced; the svg is at (left, top) in the viewport, every read counted. */
    function mount(): { svg: SVGSVGElement; reads: () => number; at: (left: number, top: number) => void; parentRender: () => void; hx: () => unknown } {
      const container = document.createElement('div')
      document.body.appendChild(container)
      const root = createRoot(container)
      roots.push(root)
      let hx: unknown
      let force: () => void = () => {}
      const Parent = (): React.ReactElement => {
        const [, setN] = React.useState(0)
        force = () => setN((n) => n + 1)
        return <Chart spec={spec} width={400} height={300} tooltip onSignal={(n, v) => { if (n === 'hx') hx = v }} />
      }
      act(() => { root.render(<Parent />) })
      const svg = container.querySelector('svg')!
      let reads = 0
      let pos = { left: 0, top: 0 }
      ;(svg as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () => { reads++; return rect(pos.left, pos.top, 400, 300) }
      ;(container.firstElementChild as HTMLElement).getBoundingClientRect = () => rect(pos.left, pos.top, 400, 300)
      return {
        svg, reads: () => reads, hx: () => hx,
        at: (left, top) => { pos = { left, top } },
        parentRender: () => { act(() => force()) },
      }
    }
    const move = (svg: SVGSVGElement, x: number, y: number): void => {
      const target = svg.querySelector('.mark-symbol path') ?? svg
      act(() => {
        target.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: x, clientY: y }))
        target.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: x, clientY: y }))
      })
    }

    it('moves that re-render the chart (a signal the pointer sets) read the map once, for the loop and the tooltip alike', () => {
      const m = mount()
      move(m.svg, POINTS[0].x, POINTS[0].y)
      expect(m.reads(), 'the first move reads the map').toBe(1)
      for (const p of POINTS) {
        move(m.svg, p.x, p.y)
        expect(m.hx()).toBe(p.x)
        expect(chartTooltip()?.textContent).toBe(p.label)
      }
      expect(m.reads(), 'reads over the moves after the first').toBe(1)
      // the pointer entering the elements inside the chart (pointerenter does not bubble, but a capturing listener hears it) is no
      // entering of the chart
      for (const el of [m.svg, ...m.svg.querySelectorAll('path')]) {
        act(() => { el.dispatchEvent(new PointerEvent('pointerenter', { bubbles: false })) })
      }
      move(m.svg, POINTS[1].x, POINTS[1].y)
      expect(m.reads(), 'reads after the pointer entered elements inside the chart').toBe(1)
    })

    it('a render by the parent reads it again: the page around the chart may have moved it', () => {
      const m = mount()
      move(m.svg, POINTS[0].x, POINTS[0].y)
      // the chart moved 100px down, with no scroll and no resize, and its parent rendered
      m.at(0, 100)
      m.parentRender()
      move(m.svg, POINTS[1].x, 100 + POINTS[1].y)
      expect(m.hx()).toBe(POINTS[1].x)
      expect(chartTooltip()?.textContent).toBe('b')
      expect(m.reads()).toBe(2)
    })

    it('a scroll, a resize and the pointer entering the chart read it again', () => {
      const m = mount()
      move(m.svg, POINTS[0].x, POINTS[0].y)
      let expected = 1
      for (const [what, fire] of [
        ['scroll', () => window.dispatchEvent(new Event('scroll'))],
        ['resize', () => window.dispatchEvent(new Event('resize'))],
        ['pointerenter', () => m.svg.parentElement!.parentElement!.dispatchEvent(new Event('pointerenter'))],
      ] as const) {
        m.at(expected * 10, 0)
        act(() => { fire() })
        move(m.svg, expected * 10 + POINTS[2].x, POINTS[2].y)
        expected++
        expect(m.reads(), what).toBe(expected)
        expect(m.hx(), what).toBe(POINTS[2].x)
        expect(chartTooltip()?.textContent, what).toBe('c')
      }
    })
  })
})
