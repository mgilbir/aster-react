/**
 * The scene hit index as the React shells pick with it, put in its slot (see engine-parts.ts). `@aster-charts/core/internal/hit`: outside a
 * browser build the shells import this module itself, so the index is there from the first render; in a browser build they import
 * `hit-deferred.ts`, which loads this module when a chart that reads the pointer first renders. (`@aster-charts/core/hit` exports the
 * index itself.)
 */
import { installPart, partLoaded, type EngineParts } from './engine-parts.js'
import { buildHitIndex } from './hit.js'

export const part: EngineParts['hit'] = { buildHitIndex }
installPart('hit', part)

/** Make sure the index is in its slot (it is, once this module has run; put back if a test emptied it). */
export function loadHitPart(): Promise<void> {
  if (!partLoaded('hit')) installPart('hit', part)
  return Promise.resolve()
}
