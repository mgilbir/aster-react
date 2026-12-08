import * as React from 'react'
import { createPortal } from 'react-dom'
import type { SceneItem } from '@aster-charts/core'
import type { ChartProps } from './chart-types.js'
import { tooltipContent } from './tooltip-content.js'

// The chart's tooltip. It ships with the `interaction` capability (only a chart with hit testing shows tooltips), so `<SvgChart>`
// without it carries none of this.

/** What the tooltip shows: the item under the pointer, its datum, the pointer's client point and the chart's document. */
export interface TooltipInfo { datum: Record<string, unknown>; item: SceneItem; x: number; y: number; doc: Document }

/**
 * The tooltip under the pointer (see `ChartTooltip`), told only of a tooltip that is not the one it holds; and its box's layout,
 * which places it. The layout is read where reading it forces nothing: at the start of a pointer event (the host calls `read` with
 * the event's timeStamp, before the move patches anything: once per event, the page as the browser laid it out last frame), and
 * when a ResizeObserver reports the box (laid out: on its first frame, and whenever its content gives it another size). A move then
 * places the box in its render, and a reading that moves the box renders it again before the browser paints (a store update React
 * commits in a microtask).
 */
export interface TooltipStore {
  get: () => TooltipInfo | null
  subscribe: (listener: () => void) => () => void
  set: (next: TooltipInfo | null) => void
  /**
   * Where the box goes in its containing block for this tooltip in `target`, or null while its layout there is not known (it then
   * renders hidden at the origin of its containing block, to be read). The same object while the place is the same.
   */
  place: (info: TooltipInfo | null, target: Element | null) => { left: number; top: number } | null
  /** The box on show, laid out in `target` (null: none): a ResizeObserver reads it when the browser has laid it out. */
  attach: (box: HTMLElement | null, target: Element | null) => void
  /** Reads the box's layout (once per event, given its timeStamp), and tells the tooltip when that is news. */
  read: (at?: number) => void
}

export function createTooltipStore(): TooltipStore {
  let current: TooltipInfo | null = null
  // the box's size, where its containing block starts (the viewport's origin, or a transformed ancestor's box), the viewport, and
  // the container it was laid out in
  let layout: { target: Element | null; key: string; width: number; height: number; x: number; y: number; view: { width: number; height: number } } | null = null
  let placed: { left: number; top: number } | null = null
  let shown: { box: HTMLElement; target: Element | null; ro: ResizeObserver | null } | null = null
  let readAt: number | undefined
  const listeners = new Set<() => void>()
  const notify = (): void => { for (const l of listeners) l() }
  const store: TooltipStore = {
    get: () => current,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set(next) {
      const was = current
      if (was === next || (was !== null && next !== null && was.item === next.item && was.datum === next.datum && was.x === next.x && was.y === next.y && was.doc === next.doc)) return
      current = next
      notify()
    },
    place(info, target) {
      if (info == null || layout?.target !== target) return null
      const p = tooltipPlacement(info.x, info.y, layout, layout.view)
      // (made up for a containing block that is not the viewport)
      const left = p.left - layout.x
      const top = p.top - layout.y
      return placed?.left === left && placed.top === top ? placed : (placed = { left, top })
    },
    attach(box, target) {
      shown?.ro?.disconnect()
      shown = box && { box, target, ro: typeof ResizeObserver == 'function' ? new ResizeObserver(() => store.read()) : null }
      shown?.ro?.observe(box!)
    },
    read(at) {
      if (shown == null || (at !== undefined && at === readAt)) return
      readAt = at
      const { box, target } = shown
      const r = box.getBoundingClientRect()
      const view = viewportOf(box.ownerDocument)
      // The box sits at its style's left/top in its containing block, scaled as the block is (a transformed ancestor): where the
      // block starts is the rect less that, the rect the box has at left 0, top 0. (A box with no size was not laid out -- a
      // document without layout: its rect says nothing of where it is, and is taken as it is.)
      // (the scale is the rect's size over the layout size, which is rounded to a whole pixel: within a pixel, it is no scale)
      const laid = r.width > 0 || r.height > 0
      const x = r.left - (laid ? parseFloat(box.style.left) * (box.offsetWidth && Math.abs(r.width - box.offsetWidth) > 1 ? r.width / box.offsetWidth : 1) : 0)
      const y = r.top - (laid ? parseFloat(box.style.top) * (box.offsetHeight && Math.abs(r.height - box.offsetHeight) > 1 ? r.height / box.offsetHeight : 1) : 0)
      const key = [r.width, r.height, x, y, view.width, view.height].join()
      if (layout?.target === target && layout.key === key) return
      layout = { target, key, width: r.width, height: r.height, x, y, view }
      notify()
    },
  }
  return store
}

/** How far the tooltip sits from the pointer, across and down (vega-tooltip's `offsetX` / `offsetY`), in CSS pixels. */
const TOOLTIP_OFFSET = 10

/**
 * The room the tooltip has: the viewport, less a classic scrollbar (the document element's client box, where a document in
 * standards mode has one; a quirks-mode document's is the whole page, and a document with no layout reports 0).
 */
function viewportOf(doc: Document): { width: number; height: number } {
  const root = doc.documentElement
  const win = doc.defaultView
  const innerWidth = win?.innerWidth ?? root.clientWidth
  const innerHeight = win?.innerHeight ?? root.clientHeight
  return {
    width: root.clientWidth > 0 ? Math.min(root.clientWidth, innerWidth) : innerWidth,
    height: root.clientHeight > 0 ? Math.min(root.clientHeight, innerHeight) : innerHeight,
  }
}

/**
 * Where the tooltip's box goes for a pointer at the client point (x, y), as vega-tooltip places it (its `anchor: 'cursor'`): the
 * first of below-right, below-left, above-right and above-left of the pointer, at the offset, where the whole box is in the
 * viewport; above-left when it fits nowhere.
 */
function tooltipPlacement(
  x: number, y: number, box: { width: number; height: number }, viewport: { width: number; height: number },
): { left: number; top: number } {
  const right = x + TOOLTIP_OFFSET
  const left = x - TOOLTIP_OFFSET - box.width
  const below = y + TOOLTIP_OFFSET
  const above = y - TOOLTIP_OFFSET - box.height
  const fits = (l: number, t: number): boolean => l >= 0 && t >= 0 && l + box.width <= viewport.width && t + box.height <= viewport.height
  for (const [l, t] of [[right, below], [left, below], [right, above]] as const) {
    if (fits(l, t)) return { left: l, top: t }
  }
  return { left, top: above }
}

/**
 * The tooltip of the item under the pointer. It reads the tooltip store on its own, so a pointer move renders it and not the chart.
 * The default tooltip shows the hovered item's `tooltip` channel value, as vega-tooltip does (null: no tooltip); vega-view hands the
 * handler `item.tooltip || null`, so a falsy value shows nothing.
 *
 * Where it renders, as vega-tooltip's element: a `position: fixed` box in the document's body (the fullscreen element while there is
 * one), through a portal, so the chart's ancestors neither clip it nor grow their scroll area with it; `container` puts it in another
 * element, and `null` in the chart's own element. The content stays in the chart's React tree (context reaches `renderTooltip`'s).
 *
 * Where it is placed (see `TooltipStore`): a pointer move places it in its render from the box's size, its containing block and the
 * viewport, read at the start of the move -- one render, no forced layout. Its size is its content's alone, wherever it is placed
 * (`max-content`, at most 240px and its containing block), so a box placed by the size of the content before is laid out at the size
 * of the new one, and the ResizeObserver that reports that size moves it, before the browser paints, when the size moves it. The
 * first box in a container renders hidden at the origin of its containing block, is read there, and is shown where it goes, before
 * the browser paints.
 */
export function ChartTooltip({ store, renderTooltip, container }: {
  store: TooltipStore
  renderTooltip: ChartProps['renderTooltip']
  container: HTMLElement | null | undefined
}): React.ReactElement | null {
  const tooltipInfo = React.useSyncExternalStore(store.subscribe, store.get, store.get)
  const item = tooltipInfo?.item
  const datum = tooltipInfo?.datum
  // (the content depends on the item and its datum, not on where the pointer is: a move over the same item renders none of it again)
  const tooltipShown = React.useMemo(
    () => (item != null && renderTooltip == null ? tooltipContent((item as { tooltip?: unknown }).tooltip || null) : null),
    [item, renderTooltip],
  )
  const content = React.useMemo(
    () => (item == null || datum == null ? null
      : renderTooltip != null
        ? renderTooltip(datum, { tooltip: (item as { tooltip?: unknown }).tooltip, item })
        : tooltipShown != null && ('text' in tooltipShown
          ? tooltipShown.text
          : <>
              {tooltipShown.title != null && <div><strong>{tooltipShown.title}</strong></div>}
              {tooltipShown.rows.map(([k, v]) => (
                <div key={k}><strong>{k}:</strong> {v}</div>
              ))}
            </>)),
    [item, datum, renderTooltip, tooltipShown],
  )
  const target = tooltipInfo == null ? null
    : container === undefined ? (tooltipInfo.doc.fullscreenElement ?? tooltipInfo.doc.body) : container
  const at = React.useSyncExternalStore(store.subscribe, () => store.place(tooltipInfo, target), () => null)
  // The box's layout is read when the browser has laid it out (a ResizeObserver: its first frame, and each new size), and at the start
  // of each pointer event (the chart calls `read`). Without a ResizeObserver, it is also read after each commit that gives it other
  // content or another container.
  const observe = React.useCallback((box: HTMLDivElement | null) => {
    store.attach(box, target)
    return () => store.attach(null, null)
  }, [store, target])
  React.useLayoutEffect(() => {
    if (typeof ResizeObserver != 'function') store.read()
  }, [store, content, target])
  if (tooltipInfo == null || (renderTooltip == null && tooltipShown == null)) return null
  const box = (
    <div
      ref={observe}
      data-testid="chart-tooltip"
      style={{
        position: 'fixed',
        left: at?.left ?? 0,
        top: at?.top ?? 0,
        ...(at == null ? { visibility: 'hidden' } : {}),
        zIndex: 1000,
        pointerEvents: 'none',
        background: 'rgba(0,0,0,0.85)',
        color: '#fff',
        padding: '4px 8px',
        borderRadius: 4,
        fontSize: 12,
        fontFamily: 'system-ui, sans-serif',
        // (its content's width wherever it is placed: a box near the right edge is not narrowed by the room left of it there, so it
        // has the size it was placed by; at most 240px and, padding included, its containing block)
        width: 'max-content',
        maxWidth: 'min(240px, 100% - 16px)',
        // (long values wrap inside the box: a list with no spaces breaks anywhere rather than run past the background)
        whiteSpace: 'normal',
        overflowWrap: 'anywhere',
      }}
    >
      {content}
    </div>
  )
  return target == null ? box : createPortal(box, target)
}
