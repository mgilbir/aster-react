import type { HostElement } from './host-types.js'

/**
 * The pointer in a rendered chart's own coordinates.
 *
 * `clientToSvg` is vega-scenegraph's `point(event, el)`: the inverse of the element's screen CTM, which carries everything
 * between the viewport and the element's user space -- a viewBox against a CSS-scaled width, the element's border and
 * padding, any CSS transform on an ancestor. Without a CTM (a canvas, no layout) it unscales the bounding rect by its size
 * over the untransformed layout size, then subtracts the border.
 *
 * `createPointMapper` is the same map read once and reused. Given the event's `timeStamp` (`map(x, y, at)`), it is read once per
 * event: every listener of one pointer move -- its pointerout, pointerover, pointermove and mousemove share their timeStamp --
 * maps through what the first one read, which a host reads at the start of the move, before it patches anything, where the
 * browser laid the page out last frame and reading it forces no layout. Without one it is kept until `invalidate`.
 */
export function clientToSvg(el: HostElement, clientX: number, clientY: number): [number, number] {
  return measurePoint(el)(clientX, clientY)
}

/** The element's map, read once (one layout read): `clientToSvg`'s arithmetic, operation for operation, on the values read. */
function measurePoint(el: Element): (clientX: number, clientY: number) => [number, number] {
  const ctm = typeof (el as SVGGraphicsElement).getScreenCTM === 'function' ? (el as SVGGraphicsElement).getScreenCTM() : null
  if (ctm) {
    const { a, b, c, d, e, f } = ctm
    const det = a * d - b * c
    if (det) {
      return (clientX, clientY) => {
        const x = clientX - e
        const y = clientY - f
        return [(d * x - c * y) / det, (a * y - b * x) / det]
      }
    }
  }
  const rect = el.getBoundingClientRect()
  const w = (el as HTMLElement).offsetWidth
  const h = (el as HTMLElement).offsetHeight
  const sx = w ? rect.width / w : 1
  const sy = h ? rect.height / h : 1
  const left = el.clientLeft || 0
  const top = el.clientTop || 0
  return (clientX, clientY) => [(clientX - rect.left) / sx - left, (clientY - rect.top) / sy - top]
}

export interface PointMapper {
  /**
   * A client point in the element's coordinates. `at`, the event's `timeStamp`: the map read for another event (or for none) is
   * read again; without it, the map read last is kept until `invalidate`.
   */
  map(clientX: number, clientY: number, at?: number): [number, number]
  /** Forget the measurement: the next `map` reads the layout again. */
  invalidate(): void
}

/**
 * `getEl` names the element to map into (the chart's svg or canvas). With none yet there is no frame to map into: the point is
 * (NaN, NaN), which is over nothing -- a client coordinate taken for a view coordinate would pick what happens to lie there.
 */
export function createPointMapper(getEl: () => HostElement | null): PointMapper {
  let m: ((clientX: number, clientY: number) => [number, number]) | null = null
  let read: number | undefined
  return {
    map(clientX, clientY, at) {
      if (m == null || at !== read) {
        const el = getEl()
        if (el == null) return [NaN, NaN]
        m = measurePoint(el)
        read = at
      }
      // (the same arithmetic as `clientToSvg`: a point the signal loop maps is the one vega's point() gives, to the last bit)
      return m(clientX, clientY)
    },
    invalidate() { m = null },
  }
}
