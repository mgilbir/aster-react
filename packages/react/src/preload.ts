/**
 * `preloadParts` of `@aster-charts/react`: the parts of the engine a browser build loads on demand, fetched ahead of time. It is
 * `@aster-charts/core/addons`'s, plus the three parts `<Chart>`'s capabilities load (the canvas renderer, the hit index and the signal loop) and the
 * Vega-Lite check of `@aster-charts/react/vl`, so it lives with `<Chart>`, which imports their loaders anyway (`<SvgChart>` from `/lite` reads none of them: see the bundle-shaking gate).
 */
import type { EnginePart } from '@aster-charts/core/addons'
import { ENGINE_PARTS, partLoaded, preloadParts as preloadSpecParts } from '@aster-charts/core/internal'
import { loadCanvasPart } from '@aster-charts/core/internal/canvas'
import { loadHitPart } from '@aster-charts/core/internal/hit'
import { loadSignalsPart } from '@aster-charts/core/internal/signals'
import { hasVegaLiteCompiler, pendingVegaLiteCheck } from './vl-registry.js'

/**
 * The name `preloadParts` takes for the Vega-Lite check: what `@aster-charts/react/vl`'s compiler runs on every spec before compiling it,
 * which a browser build loads on demand as it loads the parts of the engine (see `VegaLiteCheck` in vl-registry.ts).
 */
const VL_CHECK = 'vlcheck'

/**
 * Load parts of the engine ahead of time (every part when no names are given, the canvas renderer, the hit index, the signal loop and, with
 * `@aster-charts/react/vl` imported, the Vega-Lite check (`'vlcheck'`) included), for an app that knows which families its charts use
 * and would rather fetch them before the first chart than when it renders. Resolves once they are all loaded; rejects, naming the
 * part, when an import fails, and with a TypeError for a name that is not a part (`ENGINE_PARTS` of `@aster-charts/core/internal`
 * lists them, and `'vlcheck'`). `'vlcheck'` named without `@aster-charts/react/vl` imported rejects: there is no compiler to check
 * for. (`import '@aster-charts/react/all'` instead bundles every part of the engine, and `@aster-charts/react/vl/all` the check.)
 */
export function preloadParts(names?: readonly (EnginePart | typeof VL_CHECK)[]): Promise<void> {
  const given = names ?? [...ENGINE_PARTS, VL_CHECK]
  const unknown = given.filter((n) => n !== VL_CHECK && !ENGINE_PARTS.includes(n))
  if (unknown.length) return Promise.reject(new TypeError(`[aster] not a part of the engine: ${unknown.map((n) => JSON.stringify(n)).join(', ')} (the parts are ${[...ENGINE_PARTS, VL_CHECK].join(', ')})`))
  if (names?.includes(VL_CHECK) && !hasVegaLiteCompiler()) return Promise.reject(new Error(`[aster] preloadParts(['${VL_CHECK}']): the Vega-Lite check belongs to the compiler of @aster-charts/react/vl, which is not imported`))
  const wanted = given.filter((n): n is EnginePart => n !== VL_CHECK && !partLoaded(n))
  return Promise.all([
    preloadSpecParts(wanted.filter((n) => n !== 'canvas' && n !== 'hit' && n !== 'signals')),
    wanted.includes('canvas') ? loadCanvasPart() : undefined,
    wanted.includes('hit') ? loadHitPart() : undefined,
    wanted.includes('signals') ? loadSignalsPart() : undefined,
    given.includes(VL_CHECK) ? pendingVegaLiteCheck()?.load() : undefined,
  ]).then(() => undefined)
}
