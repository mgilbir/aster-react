/**
 * The images an SVG chart draws at the size they load at (an image mark with no size of its own, as vega-lite 6.5 writes one): vega's SVG
 * renderer loads them and draws each at its natural size. The images part of the engine (which a spec with image marks loads) keeps the
 * bitmaps by url from one scene to the next and loads what a scene is missing, the scene's URL policy applied; a load that finishes
 * re-renders, with the scene drawn with them.
 */
import * as React from 'react'
import { consoleLogger, part, partLoaded } from '@aster-charts/core/internal'
import type { SceneRoot } from '@aster-charts/core'

/** `scene` with its sizeless images' bitmaps as far as they have loaded (`scene` itself until one has); `enabled` false: `scene`. */
export function useSizelessImages(scene: SceneRoot | null, enabled: boolean, logger?: { warn(message: string): void } | null): SceneRoot | null {
  const loads = enabled && partLoaded('images')
  // (made once the part is there: a chart whose first spec has no image mark, and a later one has, has a store from then on. The store
  // is a cache: one made again only loads its bitmaps again)
  const store = React.useMemo(() => (loads ? part('images').imageStore() : null), [loads])
  const [epoch, setEpoch] = React.useState(0)
  const loggerRef = React.useRef(logger)
  loggerRef.current = logger
  React.useEffect(() => {
    if (!loads || !store || !scene) return undefined
    return store.sync(scene, () => setEpoch((n) => n + 1), (m) => (loggerRef.current ?? consoleLogger).warn(m))
  }, [loads, store, scene])
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `epoch` says the bitmaps the store holds changed
  return React.useMemo(() => (loads && store && scene ? store.drawn(scene) : scene), [loads, store, scene, epoch])
}
