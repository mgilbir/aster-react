// @vitest-environment jsdom
/**
 * `createPointMapper`: a client point mapped into the chart's frame (vega's `point()`). With no element yet there is no frame: the
 * point is over nothing (C532), not a client coordinate taken for a view coordinate.
 */
import { describe, expect, it } from 'vitest'
import { clientToSvg, createPointMapper } from './pointer.js'
import { buildHitIndex } from './hit.js'
import { compileChart } from './compiler.js'
import { evaluateChart } from './evaluate.js'

describe('createPointMapper', () => {
  it('with no element yet, a point maps to (NaN, NaN), which no index picks', () => {
    const mapper = createPointMapper(() => null)
    const [x, y] = mapper.map(20, 20)
    expect(Number.isNaN(x) && Number.isNaN(y)).toBe(true)
    const scene = evaluateChart(compileChart({ width: 100, height: 100, padding: 0, autosize: 'none', marks: [{ type: 'rect', encode: { enter: { x: { value: 0 }, y: { value: 0 }, width: { value: 100 }, height: { value: 100 }, fill: { value: 'red' } } } }] } as never), {})
    const index = buildHitIndex(scene)
    expect(index.pick(20, 20)).not.toBeNull()
    expect(index.pick(x, y)).toBeNull()
  })

  it('maps through the element once it exists', () => {
    const el = document.createElement('div')
    document.body.appendChild(el)
    let target: Element | null = null
    const mapper = createPointMapper(() => target)
    expect(Number.isNaN(mapper.map(5, 5)[0])).toBe(true)
    target = el
    mapper.invalidate()
    const [x, y] = mapper.map(5, 7)
    expect([x, y].every(Number.isFinite)).toBe(true)
  })
})

describe('the mapper gives what clientToSvg gives, to the last bit', () => {
  // (the signal loop maps its events through the host's mapper: vega's point() is clientToSvg's arithmetic, and a selection's brush
  // compared with vega's must not differ in the 15th digit because the inverse was taken in another order)
  const ctms = [
    { a: 0.7314, b: 0, c: 0, d: 0.7314, e: 37.25, f: 18.5 },
    { a: 1.3, b: 0.2, c: -0.15, d: 0.9, e: -12.125, f: 301.75 },
  ]
  for (const ctm of ctms) {
    it(`a screen CTM ${JSON.stringify(ctm)}`, () => {
      const el = { getScreenCTM: () => ctm } as unknown as Element
      const mapper = createPointMapper(() => el as never)
      for (let i = 0; i < 200; i++) {
        const x = 3.17 + i * 2.913
        const y = 400.31 - i * 1.777
        expect(mapper.map(x, y)).toEqual(clientToSvg(el as never, x, y))
      }
    })
  }
  it('a box without a CTM (a canvas)', () => {
    const el = { getBoundingClientRect: () => ({ left: 13.37, top: 7.71, width: 301.3, height: 157.9 }), offsetWidth: 412, offsetHeight: 216, clientLeft: 1, clientTop: 2 } as unknown as Element
    const mapper = createPointMapper(() => el as never)
    for (let i = 0; i < 200; i++) {
      const x = 3.17 + i * 2.913
      const y = 400.31 - i * 1.777
      expect(mapper.map(x, y)).toEqual(clientToSvg(el as never, x, y))
    }
  })
})

describe('the mapper keyed by the event', () => {
  // (every event of one pointer move shares its timeStamp: the map is read once for the move, and again for the next one)
  it('reads the element once per timeStamp, and again for another', () => {
    let reads = 0
    let left = 0
    const el = { getBoundingClientRect: () => { reads++; return { left, top: 0, width: 100, height: 100 } }, offsetWidth: 100, offsetHeight: 100, clientLeft: 0, clientTop: 0 } as unknown as Element
    const mapper = createPointMapper(() => el as never)
    expect(mapper.map(10, 10, 5)).toEqual([10, 10])
    expect(mapper.map(20, 20, 5)).toEqual([20, 20])
    expect(reads).toBe(1)
    // the element moved between two events, with nothing told: the next event sees it
    left = 30
    expect(mapper.map(40, 10, 6)).toEqual([10, 10])
    expect(reads).toBe(2)
    // no timeStamp after one, and a timeStamp after none: read again
    mapper.map(40, 10)
    mapper.map(40, 10, 7)
    expect(reads).toBe(4)
  })
})
