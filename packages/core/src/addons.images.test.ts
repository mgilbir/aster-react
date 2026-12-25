/**
 * The images part (the bitmaps the SVG shells draw an image with no size of its own with) is named for a spec with an image mark, at any
 * depth, and for no other: a spec without one loads nothing more.
 */
import { describe, it, expect } from 'vitest'
import { specNeeds } from './addons.js'
import type { VgSpec } from './types.js'

const image = { type: 'image', encode: { update: { url: { value: 'a.png' } } } }
const names = (spec: unknown): boolean => specNeeds(spec as VgSpec).parts.includes('images')

describe('the images part', () => {
  it('is named for an image mark, in the view or in a group', () => {
    expect(names({ marks: [image] })).toBe(true)
    expect(names({ marks: [{ type: 'group', marks: [image] }] })).toBe(true)
  })
  it('is not named for a spec without one', () => {
    expect(names({ marks: [{ type: 'rect' }, { type: 'group', marks: [{ type: 'symbol' }] }] })).toBe(false)
    expect(names({ data: [{ name: 'image', values: [] }] })).toBe(false)
  })
})
