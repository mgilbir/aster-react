import { loadHitPart } from '@aster-charts/core/internal/hit'
import { createCursorTracker, part, sceneHasCursor } from '@aster-charts/core/internal'
import { loadSignalsPart } from '@aster-charts/core/internal/signals'
import type { InteractionCapability } from './capabilities.js'
import { ChartTooltip, createTooltipStore } from './ChartCore.js'

export type { InteractionCapability } from './capabilities.js'

/**
 * `@aster-charts/react/interaction`: hit testing and the signal event loop, as a value passed to
 * `<SvgChart interaction={interaction}>`. `<Chart>` already has it built in.
 *
 *   import { SvgChart } from '@aster-charts/react/lite'
 *   import { interaction } from '@aster-charts/react/interaction'
 *   <SvgChart spec={spec} interaction={interaction} tooltip />
 *
 * A plain value, not a registration: nothing happens on import, so bundlers drop it when unused. The event loop and the hit index are
 * parts of the engine (`@aster-charts/core/internal`): a chart that binds the loop loads it, and the index its handlers pick with, before
 * its first render (`loadSignals`, `loadHit`; ChartCore's `useAddons` suspends meanwhile); one with a tooltip, a point selection or an
 * item cursor and no loop loads the index after it is painted. A chart with no signal, and no host listening to signals, never fetches
 * the loop, and one that nothing reads the pointer of (no tooltip, point selection, item cursor or loop) never fetches the index.
 */
export const interaction: InteractionCapability = /* @__PURE__ */ Object.freeze({
  buildHitIndex: (...args: Parameters<InteractionCapability['buildHitIndex']>) => part('hit').buildHitIndex(...args),
  loadHit: loadHitPart,
  bindSceneSignals: (...args: Parameters<InteractionCapability['bindSceneSignals']>) => part('signals').bindSceneSignals(...args),
  loadSignals: loadSignalsPart,
  createCursorTracker,
  sceneHasCursor,
  Tooltip: ChartTooltip,
  createTooltipStore,
})
