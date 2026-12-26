// @vitest-environment jsdom
/**
 * The SVG shells draw an image mark that has no size of its own (vega-lite 6.5 writes images so) at the size it loads at, as vega's SVG
 * renderer does: the chart loads those urls (the images part) and draws the scene again with them (a sized one is the browser's to load
 * from its url). jsdom loads no image, so `Image` settles as the test says; the pixels against vega are the browser
 * gate's (scripts/browser-conformance.mts).
 */
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { VgSpec } from '@aster-charts/core'
import { forEachVariant } from './testing/variants'
import { useChart } from './useChart'
import { partLoaded, withdrawParts } from '@aster-charts/core/internal'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const requested: string[] = []
beforeEach(() => {
  requested.length = 0
  class ImageStub {
    crossOrigin: string | null = null
    decoding = ''
    naturalWidth = 0
    naturalHeight = 0
    onload: (() => void) | null = null
    onerror: (() => void) | null = null
    src = ''
    constructor() {
      let src = ''
      Object.defineProperty(this, 'src', {
        get: () => src,
        set: (v: string) => {
          src = v
          if (v === '') return
          requested.push(v)
          setTimeout(() => { this.naturalWidth = 8; this.naturalHeight = 6; this.onload?.() }, 1)
        },
      })
    }
  }
  vi.stubGlobal('Image', ImageStub)
})
afterEach(() => { vi.unstubAllGlobals(); document.body.innerHTML = '' })

/** Two images with no size of their own, centred on their points (vega-lite 6.5). */
const spec = {
  width: 120, height: 40, padding: 0, autosize: 'none',
  data: [{ name: 't', values: [{ u: 'https://img.example/a.png', x: 30 }, { u: 'https://img.example/b.png', x: 90 }] }],
  marks: [
    { type: 'image', from: { data: 't' }, encode: { update: { url: { field: 'u' }, x: { field: 'x' }, y: { value: 20 }, align: { value: 'center' }, baseline: { value: 'middle' } } } },
  ],
} as unknown as VgSpec

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 5)) })
}

forEachVariant(['svg'], (Chart) => {
  describe('an image with no size of its own', () => {
    it('is drawn at the size it loads at, about its point: each url loaded once', async () => {
      const container = document.createElement('div')
      document.body.appendChild(container)
      const root = createRoot(container)
      await act(async () => { root.render(<Chart spec={spec} width={120} height={40} a11y={false} />) })
      await settle()
      expect(requested.sort()).toEqual(['https://img.example/a.png', 'https://img.example/b.png'])
      const imgs = [...container.querySelectorAll('image')]
      expect(imgs.map((i) => [i.getAttribute('width'), i.getAttribute('height'), i.getAttribute('transform')])).toEqual([
        ['8', '6', 'translate(26,17)'],
        ['8', '6', 'translate(86,17)'],
      ])
      act(() => root.unmount())
    })

    it('is drawn when its load finishes after the chart drew the scene again (a re-render in between)', async () => {
      const container = document.createElement('div')
      document.body.appendChild(container)
      const root = createRoot(container)
      await act(async () => { root.render(<Chart spec={spec} width={120} height={40} a11y={false} />) })
      // (the loads are in flight: a new size makes the scene again before they finish)
      await act(async () => { root.render(<Chart spec={spec} width={121} height={40} a11y={false} />) })
      await settle()
      expect(requested.sort()).toEqual(['https://img.example/a.png', 'https://img.example/b.png'])
      expect([...container.querySelectorAll('image')].map((i) => [i.getAttribute('width'), i.getAttribute('height')])).toEqual([['8', '6'], ['8', '6']])
      act(() => root.unmount())
    })
  })
})

describe('useChart', () => {
  it('serializes an image with no size of its own at the size it loads at, once it has', async () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const Host = (): React.ReactElement => {
      const { svg } = useChart(spec, { width: 120, height: 40 })
      return <div dangerouslySetInnerHTML={{ __html: svg ?? '' }} />
    }
    await act(async () => { root.render(<Host />) })
    await settle()
    expect([...container.querySelectorAll('image')].map((i) => i.getAttribute('width'))).toEqual(['8', '8'])
    act(() => root.unmount())
  })
})

describe('a chart whose first spec has no image mark', () => {
  it('draws the sizeless images of a later spec that has, once the images part has loaded', async () => {
    const restore = withdrawParts(['images'])
    try {
      const container = document.createElement('div')
      document.body.appendChild(container)
      const root = createRoot(container)
      const plain = { width: 120, height: 40, padding: 0, autosize: 'none', marks: [{ type: 'rect', encode: { update: { width: { value: 5 }, height: { value: 5 } } } }] } as unknown as VgSpec
      const Host = ({ s }: { s: VgSpec }): React.ReactElement => {
        const { svg } = useChart(s, { width: 120, height: 40 })
        return <div dangerouslySetInnerHTML={{ __html: svg ?? '' }} />
      }
      await act(async () => { root.render(<Host s={plain} />) })
      await settle()
      expect(partLoaded('images')).toBe(false)
      await act(async () => { root.render(<Host s={spec} />) })
      await settle()
      expect(partLoaded('images')).toBe(true)
      expect([...container.querySelectorAll('image')].map((i) => i.getAttribute('width'))).toEqual(['8', '8'])
      act(() => root.unmount())
    } finally {
      restore()
    }
  })
})
