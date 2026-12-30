import type {
  createCanvasEvents,
  loadImages,
  renderSceneToCanvas,
  renderSceneToCanvasAppend,
  paintsSameAs,
  sceneImageUrls,
  snapshotCanvasScene,
  withSceneImages,
} from '@aster-charts/core/canvas'
import type { buildHitIndex } from '@aster-charts/core/hit'
import type * as PngModule from '@aster-charts/core/png'
import type { bindSceneSignals, createCursorTracker, sceneHasCursor } from '@aster-charts/core/signals'
import type { TooltipComponent, TooltipStore } from './tooltip-types.js'

/**
 * Capabilities are plain values handed to `ChartCore`; there is no registry and no side-effect
 * import. A bundle contains a capability's code only if the entry point that builds it is
 * imported, so `<SvgChart>` without `interaction` ships none of it.
 */

/** The canvas renderer (`@aster-charts/core/canvas`). Only `<Chart>` supplies it. */
export interface CanvasCapability {
  /**
   * Load the renderer before the first canvas render: `ChartCore` waits for it (a Suspense wait, like the add-ons') when the chart
   * asks for `renderer="canvas"`, so an SVG chart never fetches it. Resolves at once once it is loaded.
   */
  readonly load: () => Promise<void>
  /** The canvas's events for the signal event loop: which item each is about, as vega's canvas renderer resolves it. */
  readonly createCanvasEvents: typeof createCanvasEvents
  readonly renderSceneToCanvas: typeof renderSceneToCanvas
  readonly renderSceneToCanvasAppend: typeof renderSceneToCanvasAppend
  /** Whether a scene paints exactly the pixels of the frame on the canvas (then nothing is painted). */
  readonly paintsSameAs: typeof paintsSameAs
  readonly snapshotCanvasScene: typeof snapshotCanvasScene
  /** Image marks drawn from their `url`: the urls without a bitmap, their loading, and a scene copy holding the loaded ones. */
  readonly sceneImageUrls: typeof sceneImageUrls
  readonly loadImages: typeof loadImages
  readonly withSceneImages: typeof withSceneImages
}

/**
 * PNG export (`@aster-charts/core/png`, which paints with the canvas renderer), loaded when `getPng` is first called. `<Chart>`
 * supplies it; `<SvgChart>` takes it as `png={png}` from `@aster-charts/react/png`, so the light chart's bundle has no canvas
 * renderer unless the app asks for the export.
 */
export interface PngCapability {
  readonly load: () => Promise<typeof PngModule>
}

/**
 * Hit testing (`@aster-charts/core/hit`) and the signal event loop (`@aster-charts/core/signals`): tooltips,
 * point selection, `signal.on` event streams, and the item cursor (an item's `cursor` channel
 * shown while the pointer is over it).
 * Import the value from `@aster-charts/react/interaction`.
 */
export interface InteractionCapability {
  readonly buildHitIndex: typeof buildHitIndex
  /**
   * Load the hit index for a chart that reads the pointer with it. A chart that binds the signal loop waits for it with the loop (a
   * Suspense wait like the add-ons'); one with tooltips, a click's point selection or an item cursor does not wait: it loads it after
   * it is painted (or at the first pointer event, if that comes first) and picks nothing until it is in. Resolves at once once it is
   * loaded. Absent: `buildHitIndex` is there already.
   */
  readonly loadHit?: () => Promise<void>
  readonly bindSceneSignals: typeof bindSceneSignals
  /**
   * Load the event loop before a chart binds it (`ChartCore` waits for it, a Suspense wait like the add-ons', for a spec that
   * declares signals or a host that listens to them). Resolves at once once it is loaded. Absent: `bindSceneSignals` is there already.
   */
  readonly loadSignals?: () => Promise<void>
  readonly createCursorTracker: typeof createCursorTracker
  readonly sceneHasCursor: typeof sceneHasCursor
  /** The tooltip a chart shows (only a chart with hit testing has one), and the store of what it shows and of its box's layout. */
  readonly Tooltip: TooltipComponent
  readonly createTooltipStore: () => TooltipStore
}
