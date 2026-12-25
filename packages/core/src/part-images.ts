/**
 * The bitmaps of image marks for the SVG shells, put in their slot (see engine-parts.ts): `<Chart>` and `<SvgChart>` load the images that
 * have no size of their own, and draw them at the size they loaded at, as vega's SVG renderer does. Loaded on demand for a spec with
 * image marks (addons.ts).
 */
import { installPart, type EngineParts } from './engine-parts.js'
import { loadImages, sizelessImageUrls, withSceneImages } from './image-load.js'

export const part: EngineParts['images'] = { sizelessImageUrls, loadImages, withSceneImages }
installPart('images', part)
