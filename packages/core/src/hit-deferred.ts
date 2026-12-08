/**
 * `@aster-charts/core/internal/hit` in a browser build (not public API, for the React shells): the scene hit index loaded when a chart that
 * reads the pointer first renders, so that a chart nobody points at never fetches it (see part-hit.ts).
 */
export function loadHitPart(): Promise<void> {
  return import('./part-hit.js').then((m) => m.loadHitPart())
}
