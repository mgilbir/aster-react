import type * as React from 'react'
import type { SceneItem } from '@aster-charts/core'
import type { ChartProps } from './chart-types.js'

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

/** The tooltip a chart shows: what `ChartTooltip` (ChartCore.tsx) takes. */
export type TooltipComponent = (props: {
  store: TooltipStore
  renderTooltip: ChartProps['renderTooltip']
  container: HTMLElement | null | undefined
}) => React.ReactElement | null
