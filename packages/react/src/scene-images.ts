/**
 * The images an SVG chart draws at the size they load at (an image mark with no size of its own, as vega-lite 6.5 writes one): vega's SVG
 * renderer loads them and draws each at its natural size. A store of the bitmaps loaded so far, by url, kept from one scene to the next
 * (so new data does not drop them, pruned to the scene's urls); a load that finishes re-renders with the scene drawn with them. The
 * images part of the engine (which a spec with image marks loads) has the loader; the scene's URL policy applies as it does to every url.
 */
import * as React from 'react'
import { consoleLogger, part, partLoaded } from '@aster-charts/core/internal'
import type { SceneRoot } from '@aster-charts/core'
import type { ItemImage } from '@aster-charts/core/canvas'

/** The wait for the images of one scene. */
const IMAGE_TIMEOUT_MS = 10_000

interface Loaded { loaded: Map<string, ItemImage>; pending: Set<string>; failed: Set<string> }

/** `scene` with its sizeless images' bitmaps as far as they have loaded (`scene` itself until one has); `enabled` false: `scene`. */
export function useSizelessImages(scene: SceneRoot | null, enabled: boolean, logger?: { warn(message: string): void } | null): SceneRoot | null {
  const ref = React.useRef<Loaded>({ loaded: new Map(), pending: new Set(), failed: new Set() })
  const [epoch, setEpoch] = React.useState(0)
  const loggerRef = React.useRef(logger)
  loggerRef.current = logger
  const images = enabled && partLoaded('images') ? part('images') : undefined
  React.useEffect(() => {
    if (!images || !scene) return undefined
    const imgs = ref.current
    const urls = images.sizelessImageUrls(scene)
    const inScene = new Set(urls)
    for (const u of imgs.loaded.keys()) if (!inScene.has(u)) imgs.loaded.delete(u)
    for (const u of imgs.failed) if (!inScene.has(u)) imgs.failed.delete(u)
    const missing = urls.filter((u) => !imgs.loaded.has(u) && !imgs.failed.has(u) && !imgs.pending.has(u))
    if (missing.length === 0) return undefined
    for (const u of missing) imgs.pending.add(u)
    let live = true
    void images.loadImages(missing, {
      timeoutMs: IMAGE_TIMEOUT_MS,
      who: 'svg',
      onError: (url, error) => {
        imgs.failed.add(url)
        ;(loggerRef.current ?? consoleLogger).warn(error.message)
      },
    }).then((loaded) => {
      for (const [u, bitmap] of loaded) imgs.loaded.set(u, bitmap)
      for (const u of missing) imgs.pending.delete(u)
      if (live && loaded.size > 0) setEpoch((n) => n + 1)
    })
    return () => { live = false }
  }, [images, scene])
  return React.useMemo(() => {
    const loaded = ref.current.loaded
    return images && scene && loaded.size > 0 ? images.withSceneImages(scene, loaded) : scene
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `epoch` says the bitmaps the ref holds changed
  }, [images, scene, epoch])
}
