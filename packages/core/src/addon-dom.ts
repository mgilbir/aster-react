/**
 * Opt-in DOM addon. Importing (or dynamic-importing) this module gives access to the
 * incremental DOM patcher (patchSceneDom / sceneToDomDesc /
 * renderSceneToDomElement / createChartSession) used by
 * `<Chart incremental>`. The module only re-exports them and registers nothing;
 * it exists so that the patcher stays out of the core bundle:
 *
 *   import '@aster-charts/core/dom'            // static
 *   await import('@aster-charts/core/dom')     // lazy
 *
 * A string-mode host (renderSpec → SVG string) never needs it.
 *
 * It carries every part of the engine an evaluation can use, and the pulse path the session's re-evaluations take (engine-parts.ts),
 * so that a session works for every spec with nothing else to load.
 */
import './parts-evaluate.js'
import './part-pulse.js'
export {
  hasDenseSymbolMarks,
  patchSceneDom,
  renderSceneToDomElement,
  sceneToDomDesc,
  type DomDesc,
  type DomRenderOptions,
} from './dom.js'
export { createChartSession, skeletonOf as chartSkeleton, type ChartSession, type ChartSessionOptions } from './session.js'

import { drawnPathCommands } from './path-data.js'
import { round3 } from './dom.js'

/**
 * Translate every absolute coordinate in an SVG path by (dx, dy), and write the path as the commands the text holds. Relative
 * commands are deltas and need no change; the one exception is a path's first moveto, which SVG defines as absolute even when
 * written `m` (its extra pairs are relative linetos). The text is read by the engine's own reader of path text (`drawnPathCommands`:
 * vega's grammar, so `.5.5` is two numbers, an arc's flags need no separator, `1e1` is ten), and as far as it reads: what a
 * malformed path holds after its first error is not drawn by a browser and is not written. Arguments that do not move (arc radii,
 * rotation and flags, relative deltas) are written as read. The reader caches per text, so a symbol shape shared by 100k items is
 * read once. Used by the dense-mark batcher to bake a symbol's position into its `d` instead of emitting a per-item `transform`
 * (Chrome makes transformed SVG nodes ~3x more expensive to mutate: 145ms vs 45ms per append in a 100k-node scene).
 */
export function translatePathData(d: string, dx: number, dy: number): string {
  if (!d || (dx === 0 && dy === 0)) return d
  let out = ''
  let prev = '' // the letter the last command was written with, so a repeat of it can share it
  let first = true
  for (const c of drawnPathCommands(d)) {
    const letter = c[0]
    const type = letter.toLowerCase()
    // (a first `m` is absolute: it is read from the origin, where a relative moveto and an absolute one agree)
    const absolute = letter === letter.toUpperCase() || (first && type === 'm')
    first = false
    if (letter === prev && type !== 'm' && type !== 'z') {
      out += ','
    } else {
      out += letter
      prev = letter
    }
    for (let k = 1; k < c.length; k++) {
      const v = c[k] as number
      // (the axis the argument moves on: 1 x, 2 y, 0 none -- a relative one; an arc's rx ry rotation large-arc sweep, only its end
      // point moves; every other absolute argument alternates x, y)
      const axis = !absolute ? 0 : type === 'a' ? (k === 6 ? 1 : k === 7 ? 2 : 0) : type === 'h' ? 1 : type === 'v' ? 2 : 2 - (k % 2)
      out += (k > 1 ? ',' : '') + (axis ? round3(v + (axis === 1 ? dx : dy)) : String(v))
    }
  }
  return out
}
