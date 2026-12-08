/**
 * Dependency-injection registry for optional, heavy capabilities.
 *
 * The core bundle (scales, marks, layout, expressions, transforms) must not
 * statically include the geo projections and contours — a line/bar chart has no
 * business paying for projection clipping code. Instead, an opt-in addon entry
 * (`@aster-charts/core/geo`) registers Aster's own implementations of them (geo.ts,
 * geo-projections.ts, geo-path.ts) here before the first render:
 *
 *   await import('@aster-charts/core/geo')
 *
 * The core code paths consult the registry and throw an actionable error when a
 * spec uses geo/contour without the addon loaded.
 */
import type { SceneItem, SceneRoot } from './types.js'

export interface ContourFeature {
  type: string
  value: number
  coordinates: unknown[]
}

export interface GeoRegistry {
  /** Projection builder (see geo.ts); null until the addon is loaded. */
  buildProjection: ((spec: unknown) => unknown) | null
  /**
   * A shape's path and the unrounded bounds [x1, y1, x2, y2] vega's bound pass sees, from one pass over the geometry: through a
   * projection, or with `null` through the default path (the coordinates as they are). The path is null for a shape that draws
   * nothing. Null until loaded.
   */
  projectedShape: ((projection: unknown, geo: unknown, pointRadius?: unknown) => { path: string | null; bounds: [number, number, number, number] | null }) | null
  /** vega-projection's `defaultPath`: the path generator with no projection (a `geopath` that names none draws raw coordinates). */
  defaultPath: (() => unknown) | null
  /** Marching squares over a raster grid; null until loaded. */
  contourRun: ((values: ArrayLike<unknown>, thresholds: ArrayLike<unknown>, size: ArrayLike<number>, smooth: boolean) => ContourFeature[]) | null
}

export const geoRegistry: GeoRegistry = {
  buildProjection: null,
  projectedShape: null,
  defaultPath: null,
  contourRun: null,
}

/**
 * The unrounded bounds [x1, y1, x2, y2] of the shape a `geoshape` transform wrote on a row (null for one that draws nothing): made
 * in the same pass over the geometry as its path (`projectedShape`), which costs less than a second pass for the charts that measure
 * their marks (every chart that is not `autosize: none`).
 */
export const SHAPE_BOUNDS = new WeakMap<object, [number, number, number, number] | null>()

export function requireGeo(): NonNullable<GeoRegistry['buildProjection']> {
  if (!geoRegistry.buildProjection) throw new Error('[aster] this spec uses a geo projection; load the addon first: await import("@aster-charts/core/geo")')
  return geoRegistry.buildProjection
}

/**
 * A transform's function: its rows, its parameters, the context the engine hands it and the name of its source dataset; the rows it
 * makes. (Untyped here: the registry avoids an import cycle with transform.ts.)
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type TransformFn = (rows: any[], params: Record<string, unknown>, ctx: any, sourceName?: string) => any[]

/**
 * Registry for the rare-layout and statistics transforms (the types are listed in
 * `TRANSFORMS_ADDON_TYPES`, addons.ts). The core bundle keeps only the
 * transforms a plain chart uses; the opt-in addon entry (`@aster-charts/core/transforms`)
 * registers the rest:
 *
 *   await import('@aster-charts/core/transforms')
 */
export const transformRegistry = new Map<string, TransformFn>()

/**
 * How a mark's `force` layout continues the view an evaluation continues (force-layout.ts `continueForce`): set by the transforms add-on
 * with the transform, read by the evaluation before the layout runs.
 */
export const forceContinuation: {
  run?: (name: string | undefined, spec: Record<string, unknown>, items: SceneItem[], retainFrom: SceneRoot | undefined,
    signal: (name: string) => unknown, fingerprint: (v: unknown) => string, datumText: (datum: unknown) => string) => 'settled' | 'continued' | undefined
} = {}

export function requireTransform(type: string): TransformFn {
  const fn = transformRegistry.get(type)
  if (!fn) throw new Error(`[aster] this spec uses the "${type}" transform; load the addon first: await import("@aster-charts/core/transforms")`)
  return fn
}

export type DataFormatReader = (data: unknown, format: Record<string, unknown>) => Record<string, unknown>[]

/**
 * Registry for text-format data readers (csv/tsv/dsv/topojson). The core
 * ships the JSON reader and the `format.parse` type coercion; text formats
 * and URL fetching are registered by the `@aster-charts/core/load` addon.
 */
export const dataFormatRegistry = new Map<string, DataFormatReader>()

/** The data formats the `@aster-charts/core/load` add-on registers readers for (json is built in). */
export const LOAD_ADDON_FORMATS: readonly string[] = Object.freeze(['csv', 'tsv', 'dsv', 'topojson'])

/**
 * What the `label` transform needs of the item a label is placed at, which vega reads off the scenegraph item
 * (`item.mark.marktype`, `item.bounds`, `item.items`): the type of the mark the item is in, that mark's container (its own
 * properties, e.g. a line's interpolation) and the item's bounds. Written by the runtime, under the symbol `ITEM_MARK`, on the
 * items a text mark with a `label` transform reads (an enumerable symbol property, so the copy a text item holds as its
 * `datum` carries it too); read by the add-on. A plain data tuple has none: no reactive geometry.
 */
export interface ItemMark {
  marktype: string
  container: object
  bounds(): { x1: number; y1: number; x2: number; y2: number }
}
export const ITEM_MARK: unique symbol = Symbol('aster.itemMark')
export const itemMarkOf = (datum: unknown): ItemMark | undefined =>
  datum !== null && typeof datum === 'object' ? (datum as { [ITEM_MARK]?: ItemMark })[ITEM_MARK] : undefined
