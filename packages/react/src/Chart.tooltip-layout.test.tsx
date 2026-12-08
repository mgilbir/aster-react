// @vitest-environment jsdom
/**
 * What a pointer move costs the tooltip (issue #152 placed it; chart-bench measured what that placement cost): a move places the box
 * in one render, from its layout read at the START of the move -- once, before the move patches anything, where the browser laid the
 * page out last frame and the read forces no layout -- and no second commit. Everything the box's place depends on is read at every
 * move (where its containing block is, the viewport), so a page that changed under the chart with no event is placed by at the next
 * move; its size is read when a ResizeObserver reports the box after layout (its first frame, a new size), and a reading that moves
 * the box re-renders it before the browser paints (a store update React commits in a microtask, not in a later task).
 *
 * jsdom has no layout and no ResizeObserver: the box's size is stubbed, and the ResizeObserver here reports the elements it observes
 * when the test says the browser laid the page out (`frame`), as a real one reports them after layout and before paint. A move is
 * the pointermove and the mousemove of one input, which share a timeStamp, as a browser's do.
 */
import * as React from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { act } from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { forEachVariant, type ChartComponent } from './testing/variants'

const spec = {
  width: 400, height: 300, padding: 0, autosize: 'none',
  data: [{ name: 'table', values: [{ x: 1, y: 2, label: 'a' }, { x: 4, y: 3, label: 'b' }, { x: 7, y: 6, label: 'c' }] }],
  scales: [
    { name: 'x', type: 'linear', domain: [0, 10], range: 'width' },
    { name: 'y', type: 'linear', domain: [0, 10], range: 'height' },
  ],
  marks: [
    { type: 'symbol', from: { data: 'table' }, encode: { update: { x: { scale: 'x', field: 'x' }, y: { scale: 'y', field: 'y' }, size: { value: 400 }, tooltip: { signal: 'datum.label' } } } },
  ],
}
// the symbols sit at (40, 240), (160, 210) and (280, 120) in the chart's element, which is at the viewport's origin
const A = { x: 40, y: 240 }
const B = { x: 160, y: 210 }
const C = { x: 280, y: 120 }

const tip = (): HTMLElement | null => document.querySelector<HTMLElement>('[data-testid="chart-tooltip"]')
const rect = (left: number, top: number, width: number, height: number): DOMRect =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect

/** The size each label's box has (the default 'b' and 'c' as 'a'), and where its containing block starts. */
const sizes: Record<string, { width: number; height: number }> = {}
const origin = { x: 0, y: 0 }
/** Every layout read of the tooltip's box, and every commit, in order ('read', 'commit'). */
let reads = 0
let log: string[] = []

/** A ResizeObserver that reports the elements whose size changed (or that it has not reported yet) when the browser lays out. */
const observers = new Set<FakeResizeObserver>()
class FakeResizeObserver {
  private readonly seen = new Map<Element, string>()
  constructor(private readonly cb: ResizeObserverCallback) { observers.add(this) }
  observe(target: Element): void { this.seen.set(target, '') }
  unobserve(target: Element): void { this.seen.delete(target) }
  disconnect(): void { this.seen.clear(); observers.delete(this) }
  report(): void {
    const entries: Element[] = []
    for (const [el, was] of this.seen) {
      const now = el instanceof HTMLElement && el.dataset.testid === 'chart-tooltip' ? JSON.stringify(boxSize(el)) : 'root'
      if (now !== was) { this.seen.set(el, now); entries.push(el) }
    }
    if (entries.length) this.cb(entries.map((target) => ({ target }) as unknown as ResizeObserverEntry), this as never)
  }
}
const boxSize = (el: HTMLElement): { width: number; height: number } => sizes[el.textContent ?? ''] ?? sizes.a!
/** The browser lays the page out: the ResizeObservers report what changed size (before it paints: inside the same act). */
const frame = (): void => { act(() => { for (const o of [...observers]) o.report() }) }

let roots: Root[] = []
beforeEach(() => {
  sizes.a = { width: 120, height: 40 }
  delete sizes.b
  delete sizes.c
  origin.x = 0
  origin.y = 0
  reads = 0
  log = []
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  const real = HTMLElement.prototype.getBoundingClientRect
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.dataset.testid !== 'chart-tooltip') return real.call(this)
    reads++
    log.push('read')
    const s = boxSize(this)
    return rect((parseFloat(this.style.left) || 0) + origin.x, (parseFloat(this.style.top) || 0) + origin.y, s.width, s.height)
  })
})
afterEach(() => {
  act(() => { for (const r of roots) r.unmount() })
  roots = []
  observers.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

let stamp = 1000
/** One move: its pointermove and its mousemove, with one timeStamp. Returns what it read and committed, in order. */
const move = (host: HTMLElement, x: number, y: number): string[] => {
  const target = host.querySelector('svg .mark-symbol path') ?? host
  const at = ++stamp
  const from = log.length
  act(() => {
    for (const e of [new PointerEvent('pointermove', { bubbles: true, clientX: x, clientY: y }), new MouseEvent('mousemove', { bubbles: true, clientX: x, clientY: y })]) {
      Object.defineProperty(e, 'timeStamp', { value: at })
      target.dispatchEvent(e)
    }
  })
  return log.slice(from)
}
const placed = (): [string, string, string] => [tip()!.style.left, tip()!.style.top, tip()!.style.visibility]

forEachVariant(['svg', 'interaction'], (Chart: ChartComponent) => {
  /** Mounts the chart under a Profiler that counts the commits of its tree (the tooltip's included: it renders in the chart's tree). */
  function mount(props: Record<string, unknown> = {}): { host: HTMLElement; commits: () => number } {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    roots.push(root)
    let commits = 0
    act(() => {
      root.render(
        <React.Profiler id="chart" onRender={() => { commits++; log.push('commit') }}>
          <Chart spec={spec} width={400} height={300} tooltip {...props} />
        </React.Profiler>,
      )
    })
    frame()
    return { host: container.firstElementChild as HTMLElement, commits: () => commits }
  }

  describe('a pointer move places the tooltip from its layout read at the start of the move: one read, before anything; one commit', () => {
    it('the first box renders hidden at the origin, is read once the browser laid it out, and shows where it goes before paint', () => {
      const { host, commits } = mount()
      const before = commits()
      // (no box at the start of the move: nothing to read; the box renders hidden, at the origin of its containing block)
      expect(move(host, A.x, A.y)).toEqual(['commit'])
      expect(placed()).toEqual(['0px', '0px', 'hidden'])
      frame()
      expect(reads).toBe(1)
      expect(placed()).toEqual([`${A.x + 10}px`, `${A.y + 10}px`, ''])
      expect(commits() - before).toBe(2)
    })

    it('each move reads the box once, at its start, before its one commit', () => {
      const { host, commits } = mount()
      move(host, A.x, A.y)
      frame()
      const c0 = commits()
      for (const [p, label] of [[{ x: A.x + 3, y: A.y - 2 }, 'a'], [B, 'b'], [{ x: B.x - 4, y: B.y + 1 }, 'b'], [C, 'c']] as const) {
        expect(move(host, p.x, p.y), `the move to ${label}`).toEqual(['read', 'commit'])
        frame()
        expect(tip()!.textContent).toBe(label)
        expect(placed()).toEqual([`${p.x + 10}px`, `${p.y + 10}px`, ''])
      }
      expect(commits() - c0, 'commits over four moves').toBe(4)
    })

    it('content of another size is read when laid out, and moves the box before paint only where its size moves it', () => {
      const { host, commits } = mount()
      const { innerWidth: vw } = window
      move(host, A.x, A.y)
      frame()
      // below-right of the pointer its place does not depend on its size: a new size is read, and nothing renders again
      sizes.b = { width: 180, height: 60 }
      const c0 = commits()
      move(host, B.x, B.y)
      frame()
      expect(placed()).toEqual([`${B.x + 10}px`, `${B.y + 10}px`, ''])
      expect(commits() - c0).toBe(1)
      // near the right edge, a box placed by the size before (180: it fits right of the pointer) that is laid out wider (200: it
      // does not) is moved left of the pointer once its size is read, in the same frame
      sizes.c = { width: 200, height: 50 }
      const x = vw - 200
      // (the chart moved so that `c` is under that point -- with no event: the move reads where it is)
      const chartLeft = x - C.x
      ;(host.querySelector('svg') as unknown as HTMLElement).getBoundingClientRect = () => rect(chartLeft, 0, 400, 300)
      host.getBoundingClientRect = () => rect(chartLeft, 0, 400, 300)
      move(host, x, C.y)
      expect(tip()!.textContent).toBe('c')
      expect(placed()).toEqual([`${x + 10}px`, `${C.y + 10}px`, ''])
      frame()
      expect(placed()).toEqual([`${x - 10 - 200}px`, `${C.y + 10}px`, ''])
    })

    it('the reading that moves the box is committed in a microtask (before the browser paints), not in a later task', async () => {
      const { host } = mount()
      move(host, A.x, A.y)
      // (outside act, as a browser delivers it: a store update React flushes synchronously, in a microtask)
      const flag = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
      flag.IS_REACT_ACT_ENVIRONMENT = false
      try {
        for (const o of [...observers]) o.report()
        await Promise.resolve()
        await Promise.resolve()
        expect(placed()).toEqual([`${A.x + 10}px`, `${A.y + 10}px`, ''])
      } finally {
        flag.IS_REACT_ACT_ENVIRONMENT = true
      }
    })

    it('a viewport that changed with no event (a window resize, a classic scrollbar that came) is read at the next move', () => {
      const { host } = mount()
      move(host, C.x, C.y)
      frame()
      expect(placed()).toEqual([`${C.x + 10}px`, `${C.y + 10}px`, ''])
      const was = window.innerWidth
      try {
        // (no resize event: the next move reads the viewport at its start)
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: C.x + 50 })
        move(host, C.x + 1, C.y)
        // (120 wide does not fit right of the pointer in a viewport 50px past it: left of it)
        expect(placed()).toEqual([`${C.x + 1 - 10 - 120}px`, `${C.y + 10}px`, ''])
      } finally {
        Object.defineProperty(window, 'innerWidth', { configurable: true, value: was })
      }
      // a classic scrollbar: the document element's client box loses its width, the window does not
      Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, get: () => C.x + 60 })
      try {
        move(host, C.x, C.y)
        expect(placed()).toEqual([`${C.x - 10 - 120}px`, `${C.y + 10}px`, ''])
      } finally {
        delete (document.documentElement as { clientWidth?: number }).clientWidth
      }
    })

    it('a transformed containing block that moved with no event is read at the next move', () => {
      const { host } = mount({ tooltipContainer: null })
      origin.x = 37
      origin.y = -12
      move(host, A.x, A.y)
      frame()
      expect(placed()).toEqual([`${A.x + 10 - 37}px`, `${A.y + 10 + 12}px`, ''])
      // the block moved 20px up (no scroll event, no render)
      origin.y = -32
      move(host, A.x, A.y + 1)
      expect(placed()).toEqual([`${A.x + 10 - 37}px`, `${A.y + 1 + 10 + 32}px`, ''])
    })

    it('a new box in another container is read there before it shows', () => {
      const other = document.createElement('section')
      document.body.appendChild(other)
      const container = document.createElement('div')
      document.body.appendChild(container)
      const root = createRoot(container)
      roots.push(root)
      act(() => { root.render(<Chart spec={spec} width={400} height={300} tooltip />) })
      const host = container.firstElementChild as HTMLElement
      move(host, A.x, A.y)
      frame()
      expect(tip()!.parentElement).toBe(document.body)
      act(() => { root.render(<Chart spec={spec} width={400} height={300} tooltip tooltipContainer={other} />) })
      expect(tip()!.parentElement).toBe(other)
      expect(placed()).toEqual(['0px', '0px', 'hidden'])
      frame()
      expect(placed()).toEqual([`${A.x + 10}px`, `${A.y + 10}px`, ''])
    })
  })
})
