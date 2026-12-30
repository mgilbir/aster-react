/**
 * The bitmaps of image marks for the SVG shells, put in their slot (see engine-parts.ts): `<Chart>` and `<SvgChart>` load the images that
 * have no size of their own, and draw them at the size they loaded at, as vega's SVG renderer does. Loaded on demand for a spec with
 * image marks (addons.ts).
 */
import { installPart, type EngineParts } from './engine-parts.js'
import { loadImages, sizelessImageUrls, withSceneImages } from './image-load.js'
import type { ItemImage } from './image-box.js'
import type { SceneRoot } from './types.js'

/** The wait for the images of one scene. */
const IMAGE_TIMEOUT_MS = 10_000

/** What a shell keeps of the images it draws: the bitmaps loaded so far by url, kept from one scene to the next. */
export interface ImageStore {
  /** Load what `scene` is missing (pruning what it no longer has); `changed` is called when bitmaps arrived. Returns a cancel. */
  sync(scene: SceneRoot, changed: () => void, warn: (message: string) => void): () => void
  /** `scene` drawn with the bitmaps loaded so far (`scene` itself while there are none). */
  drawn(scene: SceneRoot): SceneRoot
}

function imageStore(): ImageStore {
  const loaded = new Map<string, ItemImage>()
  const pending = new Set<string>()
  const failed = new Set<string>()
  // (who is told when bitmaps arrive: the latest scene's `changed`. A load started for an earlier scene that finishes after the chart
  // drew another one (a re-render made the scene again) is told to the one drawn now, which still shows those urls)
  let listener: (() => void) | null = null
  return {
    sync(scene, changed, warn) {
      const urls = sizelessImageUrls(scene)
      const inScene = new Set(urls)
      for (const u of loaded.keys()) if (!inScene.has(u)) loaded.delete(u)
      for (const u of failed) if (!inScene.has(u)) failed.delete(u)
      const missing = urls.filter((u) => !loaded.has(u) && !failed.has(u) && !pending.has(u))
      const mine = (): void => changed()
      listener = mine
      if (missing.length > 0) {
        for (const u of missing) pending.add(u)
        void loadImages(missing, { timeoutMs: IMAGE_TIMEOUT_MS, who: 'svg', onError: (url, error) => { failed.add(url); warn(error.message) } }).then((got) => {
          for (const [u, bitmap] of got) loaded.set(u, bitmap)
          for (const u of missing) pending.delete(u)
          if (got.size > 0) listener?.()
        })
      }
      return () => { if (listener === mine) listener = null }
    },
    drawn: (scene) => (loaded.size > 0 ? withSceneImages(scene, loaded) : scene),
  }
}

export const part: EngineParts['images'] = { imageStore }
installPart('images', part)
