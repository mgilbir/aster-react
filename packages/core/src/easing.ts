/**
 * The easing curves of the expression language (vega 6.4: `easeLinear`, `easeQuadIn` ... `easeElasticInOut`) and `interpolateLinear`:
 * the engine's `ease` part, which this module puts in its slot (engine-parts.ts; their names are there, so that the function table
 * knows them without it).
 *
 * Each curve maps a normalized time t in [0, 1] to an eased position. They are Robert Penner's easing equations as d3-ease
 * (ISC, Copyright 2010-2026 Mike Bostock, 2001 Robert Penner: see THIRD_PARTY_NOTICES.md) publishes them, which is what vega calls:
 * the same arithmetic, operation for operation, so the numbers are vega's to the last bit. The parametric families (poly, back,
 * elastic) are fixed at d3's default parameters (exponent 3, overshoot 1.70158, amplitude 1 and period 0.3): the expression
 * language has no way to set them. The argument is made a number once, as each of d3's formulas makes it on first use (a string
 * of digits eases as its number, anything else as NaN).
 */

import { installPart, type EngineParts } from './engine-parts.js'

type Curve = (t: number) => number

const HALF_PI = Math.PI / 2
const TAU = 2 * Math.PI

/** 2^(-10 t), moved and scaled so that it runs from exactly 1 at t = 0 to exactly 0 at t = 1. */
const tpmt = (x: number): number => (Math.pow(2, -10 * x) - 0.0009765625) * 1.0009775171065494

/** The out form of a bounce: four parabolic arcs, the last ones lower. */
const B1 = 4 / 11, B2 = 6 / 11, B3 = 8 / 11, B4 = 3 / 4, B5 = 9 / 11, B6 = 10 / 11, B7 = 15 / 16, B8 = 21 / 22, B9 = 63 / 64
const B0 = 1 / B1 / B1
const bounceOut: Curve = (t) =>
  t < B1 ? B0 * t * t : t < B3 ? B0 * (t -= B2) * t + B4 : t < B6 ? B0 * (t -= B5) * t + B7 : B0 * (t -= B8) * t + B9

const POLY = 3
const OVERSHOOT = 1.70158
/** The elastic curves at amplitude 1 (a = max(1, 1)) and period 0.3, the period taken over a turn, as d3's defaults are. */
const ELASTIC_PERIOD = 0.3 / TAU
const ELASTIC_SHIFT = Math.asin(1 / 1) * ELASTIC_PERIOD

const inOut = (t: number): number => t * 2

/** The curves, by their expression names. */
const CURVES: Readonly<Record<string, Curve>> = {
  easeLinear: (t) => t,
  easeQuadIn: (t) => t * t,
  easeQuadOut: (t) => t * (2 - t),
  easeQuadInOut: (t) => ((t = inOut(t)) <= 1 ? t * t : --t * (2 - t) + 1) / 2,
  easeCubicIn: (t) => t * t * t,
  easeCubicOut: (t) => --t * t * t + 1,
  easeCubicInOut: (t) => ((t = inOut(t)) <= 1 ? t * t * t : (t -= 2) * t * t + 2) / 2,
  easePolyIn: (t) => Math.pow(t, POLY),
  easePolyOut: (t) => 1 - Math.pow(1 - t, POLY),
  easePolyInOut: (t) => ((t = inOut(t)) <= 1 ? Math.pow(t, POLY) : 2 - Math.pow(2 - t, POLY)) / 2,
  easeSinIn: (t) => (t === 1 ? 1 : 1 - Math.cos(t * HALF_PI)),
  easeSinOut: (t) => Math.sin(t * HALF_PI),
  easeSinInOut: (t) => (1 - Math.cos(Math.PI * t)) / 2,
  easeExpIn: (t) => tpmt(1 - t),
  easeExpOut: (t) => 1 - tpmt(t),
  easeExpInOut: (t) => ((t = inOut(t)) <= 1 ? tpmt(1 - t) : 2 - tpmt(t - 1)) / 2,
  easeCircleIn: (t) => 1 - Math.sqrt(1 - t * t),
  easeCircleOut: (t) => Math.sqrt(1 - --t * t),
  easeCircleInOut: (t) => ((t = inOut(t)) <= 1 ? 1 - Math.sqrt(1 - t * t) : Math.sqrt(1 - (t -= 2) * t) + 1) / 2,
  easeBounceIn: (t) => 1 - bounceOut(1 - t),
  easeBounceOut: bounceOut,
  easeBounceInOut: (t) => ((t = inOut(t)) <= 1 ? 1 - bounceOut(1 - t) : bounceOut(t - 1) + 1) / 2,
  easeBackIn: (t) => t * t * (OVERSHOOT * (t - 1) + t),
  easeBackOut: (t) => --t * t * ((t + 1) * OVERSHOOT + t) + 1,
  easeBackInOut: (t) => ((t = inOut(t)) < 1 ? t * t * ((OVERSHOOT + 1) * t - OVERSHOOT) : (t -= 2) * t * ((OVERSHOOT + 1) * t + OVERSHOOT) + 2) / 2,
  easeElasticIn: (t) => tpmt(-(--t)) * Math.sin((ELASTIC_SHIFT - t) / ELASTIC_PERIOD),
  easeElasticOut: (t) => 1 - tpmt(t) * Math.sin((t + ELASTIC_SHIFT) / ELASTIC_PERIOD),
  easeElasticInOut: (t) =>
    ((t = t * 2 - 1) < 0 ? tpmt(-t) * Math.sin((ELASTIC_SHIFT - t) / ELASTIC_PERIOD) : 2 - tpmt(t) * Math.sin((ELASTIC_SHIFT + t) / ELASTIC_PERIOD)) / 2,
}

/** The short names, each the family's usual form: in-out, but a bounce and an elastic curve, which are out. */
const SHORT: Readonly<Record<string, string>> = {
  easeQuad: 'easeQuadInOut', easeCubic: 'easeCubicInOut', easePoly: 'easePolyInOut', easeSin: 'easeSinInOut', easeExp: 'easeExpInOut',
  easeCircle: 'easeCircleInOut', easeBounce: 'easeBounceOut', easeBack: 'easeBackInOut', easeElastic: 'easeElasticOut',
}

/** Every easing function of the expression language, by name: one argument, made a number. */
export const EASINGS: Readonly<Record<string, (t?: unknown) => number>> = Object.freeze(Object.fromEntries(
  [...Object.entries(CURVES), ...Object.entries(SHORT).map(([name, of]) => [name, CURVES[of]!] as const)]
    .map(([name, curve]) => [name, (t?: unknown) => curve(+(t as number))]),
))

/**
 * `interpolateLinear(values, frac)`: the array read as evenly spaced control points of a piecewise-linear curve, at `frac` in
 * [0, 1] (vega 6.4). Not an array, or an empty one: undefined; at or before 0 (or NaN), the first value; at or past 1, the last.
 */
export function interpolateLinear(values: unknown, frac: unknown): unknown {
  if (!Array.isArray(values) || !values.length) return undefined
  const n = values.length
  const first = values[0]
  const f = +(frac as number)
  if (n === 1 || !(f > 0)) return first
  if (f >= 1) return values[n - 1]
  const pos = f * (n - 1)
  const i = Math.floor(pos)
  const t = pos - i
  return t ? values[i] + t * (values[i + 1] - values[i]) : values[i]
}

/** The `ease` part (engine-parts.ts), put in its slot when this module is imported. */
export const part: EngineParts['ease'] = { easings: EASINGS, interpolateLinear }
installPart('ease', part)
