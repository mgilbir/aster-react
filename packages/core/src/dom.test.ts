// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { compileChart, evaluateChart, renderSceneToSvg } from './index.js'
import { patchSceneDom, renderSceneToDomElement, sceneToDomDesc, type DomDesc } from './addon-dom.js'
import { symbolGeometry } from './geometry.js'
import type { SceneItem, SceneRoot } from './types.js'

const barSpec = (seedOffset: number) => ({
  $schema: 'https://vega.github.io/schema/vega/v6.json',
  width: 400,
  height: 300,
  padding: 5,
  background: 'white',
  autosize: 'none',
  data: [
    {
      name: 'table',
      values: [
        { cat: 'a', val: 3 + seedOffset },
        { cat: 'b', val: 7 },
        { cat: 'c', val: 5 + seedOffset },
      ],
    },
  ],
  scales: [
    { name: 'x', type: 'band', domain: { data: 'table', field: 'cat' }, range: 'width', padding: 0.2 },
    { name: 'y', type: 'linear', domain: { data: 'table', field: 'val' }, range: [{ signal: 'height' }, 0], nice: true },
  ],
  marks: [
    {
      type: 'rect',
      from: { data: 'table' },
      encode: {
        update: {
          x: { scale: 'x', field: 'cat' },
          width: { scale: 'x', band: 1 },
          y: { scale: 'y', field: 'val' },
          y2: { scale: 'y', value: 0 },
          fill: { value: 'steelblue' },
        },
      },
    },
  ],
})

function evalScene(seed: number): SceneRoot {
  return evaluateChart(compileChart(barSpec(seed) as never))
}

function structure(el: Element): unknown {
  return {
    tag: el.tagName,
    attrs: Object.fromEntries([...el.attributes].map((a) => [a.name, a.value])),
    text: el.childElementCount === 0 ? el.textContent : undefined,
    children: [...el.children].map(structure),
  }
}

describe('patchSceneDom', () => {
  it('patched DOM structurally equals fresh renders across successive patches', () => {
    const container = document.createElement('div')
    container.innerHTML = renderSceneToSvg(evalScene(0))
    const svg = container.firstElementChild!

    // patch #1: establishes the descriptor cache (DOM-read fast path inside)
    patchSceneDom(svg, evalScene(2))
    const ref2 = document.createElement('div')
    ref2.innerHTML = renderSceneToSvg(evalScene(2))
    expect(structure(svg)).toEqual(structure(ref2.firstElementChild!))

    // patch #2: exercises the cached fast path
    patchSceneDom(svg, evalScene(3))
    const ref3 = document.createElement('div')
    ref3.innerHTML = renderSceneToSvg(evalScene(3))
    expect(structure(svg)).toEqual(structure(ref3.firstElementChild!))
  })

  it('keeps element identity across patches (no re-parse)', () => {
    const container = document.createElement('div')
    container.innerHTML = renderSceneToSvg(evalScene(0))
    const svg = container.firstElementChild!
    const pathsBefore = [...container.querySelectorAll('g.mark-rect path')]
    expect(pathsBefore.length).toBeGreaterThan(0)
    patchSceneDom(svg, evalScene(2))
    const pathsAfter = [...container.querySelectorAll('g.mark-rect path')]
    expect(pathsAfter.length).toBe(pathsBefore.length)
    for (let i = 0; i < pathsBefore.length; i++) {
      expect(pathsAfter[i]).toBe(pathsBefore[i]) // same DOM node, patched in place
    }
  })

  /**
   * A scene with what the bar spec has not: text (axis labels, a title), a link (`xlink:href` is written through setAttributeNS)
   * and a hidden mark, so the patcher's other writers (textContent, setAttributeNS, removeAttribute, replaceChildren) have work.
   */
  const richSpec = (n: number) => ({
    ...barSpec(n),
    title: { text: `Title ${n}` },
    axes: [{ scale: 'x', orient: 'bottom', title: 'category' }, { scale: 'y', orient: 'left' }],
    marks: [
      ...barSpec(n).marks,
      { type: 'text', from: { data: 'table' }, encode: { update: { x: { scale: 'x', field: 'cat' }, y: { value: 20 }, text: { signal: `datum.cat + '${n}'` }, href: { value: `https://example.com/${n}` } } } },
    ],
  })
  const richScene = (n: number): SceneRoot => evaluateChart(compileChart(richSpec(n) as never))

  /** Every write the patcher makes to the live subtree, by the DOM's own record of it (attributes, text, children). */
  const writesOf = (svg: Element, patch: () => void): MutationRecord[] => {
    const observer = new MutationObserver(() => {})
    observer.observe(svg, { subtree: true, attributes: true, attributeOldValue: true, childList: true, characterData: true, characterDataOldValue: true })
    patch()
    const records = observer.takeRecords()
    observer.disconnect()
    return records
  }

  it('writes nothing when the scene is unchanged (no attribute, text or child), and something when it changes', () => {
    for (const [name, scene] of [['bars', evalScene], ['bars with text, links and guides', richScene]] as const) {
      const container = document.createElement('div')
      container.innerHTML = renderSceneToSvg(scene(0))
      const svg = container.firstElementChild!
      expect(writesOf(svg, () => patchSceneDom(svg, scene(0))), name).toEqual([])
      // control: the observer sees every kind of write, so a patch that changes the scene shows up in it
      const changed = writesOf(svg, () => patchSceneDom(svg, scene(2)))
      expect(changed.length, name).toBeGreaterThan(0)
    }
  })

  it('the observer used above sees each kind of write the patcher can make (attribute, namespaced attribute, text, children)', () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    const kinds = new Set(writesOf(svg, () => {
      const t = document.createElementNS('http://www.w3.org/2000/svg', 'text')
      svg.appendChild(t)
      t.setAttribute('x', '1')
      t.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', 'a')
      t.removeAttribute('x')
      t.textContent = 'hi'
      svg.replaceChildren()
    }).map((r) => (r.type === 'attributes' ? `attributes:${r.attributeName}` : r.type)))
    expect([...kinds].sort()).toEqual(['attributes:href', 'attributes:x', 'childList'].sort())
  })

  it('updates only changed values on a data change: no attribute is written with the value it holds, and the result is the fresh render', () => {
    const container = document.createElement('div')
    container.innerHTML = renderSceneToSvg(evalScene(0))
    const svg = container.firstElementChild!
    const records = writesOf(svg, () => patchSceneDom(svg, evalScene(2)))
    // the bars grew: the `d` of the rect paths changed, and that is all that was written (no other attribute, text or child)
    expect(records.filter((r) => r.type !== 'attributes')).toEqual([])
    const written = new Map<Node, Map<string, MutationRecord[]>>()
    for (const r of records) {
      const byName = written.get(r.target) ?? new Map<string, MutationRecord[]>()
      byName.set(r.attributeName!, [...(byName.get(r.attributeName!) ?? []), r])
      written.set(r.target, byName)
    }
    expect(written.size).toBeGreaterThan(0)
    for (const [target, byName] of written) {
      expect((target as Element).closest('g.mark-rect'), 'a write outside the rect mark').not.toBeNull()
      expect([...byName.keys()]).toEqual(['d'])
      // written once, with a value other than the one it held
      const [r] = byName.get('d')!
      expect(byName.get('d')).toHaveLength(1)
      expect((target as Element).getAttribute('d')).not.toBe(r!.oldValue)
    }
    const ds = [...container.querySelectorAll('g.mark-rect path')].map((p) => p.getAttribute('d'))
    const reference = document.createElement('div')
    reference.innerHTML = renderSceneToSvg(evalScene(2))
    const refDs = [...reference.querySelectorAll('g.mark-rect path')].map((p) => p.getAttribute('d'))
    expect(ds).toEqual(refDs)
  })
})

describe('patchSceneDom append fast path', () => {
  const rows = (n: number, from = 0): Array<{ x: number; y: number }> =>
    Array.from({ length: n }, (_, i) => ({ x: ((from + i) % 97) / 97, y: ((from + i) % 23) / 2 }))

  const spec = {
    width: 200, height: 100, padding: 0, autosize: 'none',
    data: [{ name: 't', values: [] as Array<{ x: number; y: number }> }],
    scales: [
      { name: 'x', type: 'linear', domain: [0, 1], range: [0, 200] },
      { name: 'y', type: 'linear', domain: [0, 12], range: [100, 0] },
    ],
    marks: [{
      type: 'symbol', from: { data: 't' },
      encode: { update: { x: { scale: 'x', field: 'x' }, y: { scale: 'y', field: 'y' }, size: { value: 20 } } },
    }],
  }

  it('creates only the new item and leaves existing elements untouched', async () => {
    const { createChartStream } = await import('./stream.js')
    const stream = createChartStream(spec as never, { capacity: 4 })
    stream.push({ data: { t: rows(200) } })
    const first = stream.flush()!
    const svg = renderSceneToDomElement(first.scene)
    const group = svg.querySelector('g.mark-symbol')!
    expect(group.childElementCount).toBe(200)
    const firstChild = group.firstElementChild
    const tailChild = group.lastElementChild

    stream.push({ append: { t: rows(1, 200) } })
    const next = stream.flush()!

    // Count patcher bookkeeping writes (LAST.set per visited element) as a proxy
    // for how much of the tree was walked: 200+ means the append re-walked the
    // whole mark group, a handful means it went straight to the tail.
    const original = WeakMap.prototype.set
    let sets = 0
    WeakMap.prototype.set = function (this: WeakMap<object, unknown>, ...args: [object, unknown]) {
      sets++
      return original.apply(this, args as never)
    }
    try {
      patchSceneDom(svg, next.scene)
    } finally {
      WeakMap.prototype.set = original
    }

    expect(group.childElementCount).toBe(201)
    expect(group.firstElementChild).toBe(firstChild)
    expect(group.children[199]).toBe(tailChild)
    expect(sets).toBeLessThan(30)

    // The appended element matches a full render of the same scene.
    const reference = document.createElement('div')
    reference.innerHTML = renderSceneToSvg(next.scene)
    const refLast = reference.querySelector('g.mark-symbol')!.lastElementChild!
    const gotLast = group.lastElementChild!
    expect(gotLast.tagName).toBe(refLast.tagName)
    expect([...gotLast.attributes].map((a) => [a.name, a.value]).sort())
      .toEqual([...refLast.attributes].map((a) => [a.name, a.value]).sort())
  })
})

describe('denseMarks batching', () => {
  const denseSpec = (n: number, extra: Record<string, unknown> = {}, translucent = false) => ({
    width: 400, height: 300, padding: 0, autosize: 'none',
    data: [{ name: 't', values: Array.from({ length: n }, (_, i) => ({ x: (i * 37) % 400, y: (i * 23) % 300, ...(translucent && i < n / 5 ? { op: 0.5 } : {}) })) }],
    scales: [
      { name: 'x', type: 'linear', domain: [0, 400], range: [0, 400] },
      { name: 'y', type: 'linear', domain: [0, 300], range: [300, 0] },
    ],
    marks: [{
      type: 'symbol', from: { data: 't' },
      encode: { update: { x: { scale: 'x', field: 'x' }, y: { scale: 'y', field: 'y' }, size: { value: 30 }, opacity: { field: 'op' }, ...extra } },
    }],
  })
  const subpaths = (el: Element): number => {
    let n = 0
    for (const p of el.querySelectorAll('g.mark-symbol > path')) {
      for (const ch of p.getAttribute('d') ?? '') if (ch === 'M' || ch === 'm') n++
    }
    return n
  }

  it('renders dense symbols as chunked absolute-coordinate paths', () => {
    const scene = evaluateChart(compileChart(denseSpec(1000) as never))
    const normal = renderSceneToDomElement(scene)
    const batched = renderSceneToDomElement(scene, document, { denseMarks: true })
    expect(normal.querySelectorAll('g.mark-symbol > path').length).toBe(1000)
    const paths = batched.querySelectorAll('g.mark-symbol > path').length
    expect(paths).toBeGreaterThan(0)
    expect(paths).toBeLessThanOrEqual(8)
    // Same geometry: one subpath per datum in both.
    expect(subpaths(batched)).toBe(subpaths(normal))
    // Positions are baked into `d`, so no per-item transform is emitted.
    expect(batched.querySelector('g.mark-symbol > path')!.getAttribute('transform')).toBeNull()
  })

  it('a translucent symbol shares a path only with symbols it cannot overlap', () => {
    // 200 items have opacity 0.5: where they are apart they batch (overlap-batch.ts), in order, with the opaque runs around them
    const scene = evaluateChart(compileChart(denseSpec(1000, {}, true) as never))
    const batched = renderSceneToDomElement(scene, document, { denseMarks: true })
    const paths = [...batched.querySelectorAll('g.mark-symbol > path')]
    expect(subpaths(batched)).toBe(1000)
    const translucent = paths.filter((p) => p.getAttribute('opacity') === '0.5')
    expect(translucent.length).toBeGreaterThan(0)
    expect(translucent.length).toBeLessThan(200)
    // a pile of them on one spot overlaps everywhere: one element each
    const pile = evaluateChart(compileChart({
      ...denseSpec(1000, { size: { value: 200 }, opacity: { value: 0.5 } }),
      data: [{ name: 't', values: Array.from({ length: 1000 }, (_, i) => ({ x: 100 + (i % 5), y: 100 + (i % 3) })) }],
    } as never))
    expect(renderSceneToDomElement(pile, document, { denseMarks: true }).querySelectorAll('g.mark-symbol > path').length).toBe(1000)
  })

  it('a symbol with an accessible name keeps its element: batches hold the nameless ones (or those aria hides)', () => {
    const named = (extra: Record<string, unknown>) => evaluateChart(compileChart(denseSpec(1000, { opacity: { value: 0.5 }, ...extra }) as never))
    const elements = (scene: ReturnType<typeof named>) => renderSceneToDomElement(scene, document, { denseMarks: true }).querySelectorAll('g.mark-symbol > path').length
    const described = named({ description: { signal: '"point " + datum.x' } })
    expect(elements(described)).toBe(1000)
    expect(elements(named({}))).toBeLessThan(200)
    expect(elements(named({ description: { signal: '"point " + datum.x' }, aria: { value: false } }))).toBeLessThan(200)
  })

  it('appends into the last chunk without touching earlier ones', async () => {
    const { createChartStream } = await import('./stream.js')
    const spec = denseSpec(600)
    const stream = createChartStream(spec as never, { capacity: 4 })
    stream.push({ data: { t: (spec.data[0]!.values as Array<{ x: number; y: number }>) } })
    const first = stream.flush()!
    const svg = renderSceneToDomElement(first.scene, document, { denseMarks: true })
    const group = svg.querySelector('g.mark-symbol')!
    const before = [...group.children]
    expect(before.length).toBeGreaterThan(0)

    stream.push({ append: { t: [{ x: 5, y: 5 }] } })
    const next = stream.flush()!
    patchSceneDom(svg, next.scene, { denseMarks: true })

    // 601 items still fill the same chunk count; earlier chunks keep their
    // elements, only the tail chunk's `d` grows.
    expect(group.children.length).toBe(before.length)
    expect(group.children[0]).toBe(before[0])
    if (before.length > 1) expect(group.children[1]).toBe(before[1])
    const lastD = group.lastElementChild!.getAttribute('d')!
    expect(lastD.split('M').length - 1).toBe(601 - (before.length - 1) * 256)
  })
})

describe('dense symbols in layers (overlap-batch.ts)', () => {
  // translucent symbols scattered at random in 400 x 300: they overlap here and there, so a run is a dozen layers or so
  const rand = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  const points = (n: number, seed: number) => { const r = rand(seed); return Array.from({ length: n }, () => ({ x: r() * 400, y: r() * 300 })) }
  const spec = (values: unknown[], update: Record<string, unknown> = {}) => ({
    width: 400, height: 300, padding: 0, autosize: 'none',
    data: [{ name: 't', values }],
    scales: [{ name: 'x', type: 'linear', domain: [0, 400], range: [0, 400] }, { name: 'y', type: 'linear', domain: [0, 300], range: [300, 0] }],
    marks: [{ type: 'symbol', from: { data: 't' }, encode: { update: { x: { scale: 'x', field: 'x' }, y: { scale: 'y', field: 'y' }, size: { value: 60 }, fill: { value: '#4c78a8' }, stroke: { value: 'white' }, opacity: { value: 0.7 }, ...update } } }],
  })
  /** The descriptors of the symbol mark's children. */
  const markChildren = (desc: DomDesc): DomDesc[] => {
    const walk = (d: DomDesc): DomDesc[] | null => {
      if (d.attrs.some(([k, v]) => k === 'class' && v.split(' ').includes('mark-symbol'))) return d.children ?? []
      for (const c of d.children ?? []) { const f = walk(c); if (f) return f }
      return null
    }
    return walk(desc) ?? []
  }
  const dOf = (d: DomDesc): string => d.attrs.find(([k]) => k === 'd')?.[1] ?? ''
  /** The items of the scene's symbol mark. */
  const symbolItems = (scene: SceneRoot): SceneItem[] => {
    const walk = (g: { marktype?: string; items?: unknown[] }): SceneItem[] | null => {
      if (g.marktype === 'symbol') return g.items as SceneItem[]
      for (const c of g.items ?? []) if (c && typeof c === 'object' && 'items' in c) { const f = walk(c as typeof g); if (f) return f }
      return null
    }
    return walk(scene as unknown as { items: unknown[] }) ?? []
  }

  it('an append goes into the layers the rule gives: only the layers it joins are written again, and they are the layers of the whole run', async () => {
    const { createChartStream } = await import('./stream.js')
    const all = points(1260, 3)
    const stream = createChartStream(spec([]) as never, { capacity: 4 })
    stream.push({ data: { t: all.slice(0, 1200) } })
    const firstDescs = markChildren(sceneToDomDesc(stream.flush()!.scene, { denseMarks: true }))
    expect(firstDescs.length).toBeGreaterThan(4)
    expect(firstDescs.length).toBeLessThan(40)
    let written = 0
    let layers = 0
    for (let k = 1200; k < all.length; k += 6) {
      stream.push({ append: { t: all.slice(k, k + 6) } })
      const children = markChildren(sceneToDomDesc(stream.flush()!.scene, { denseMarks: true }))
      layers = children.length
      // (a layer no appended symbol joined is the descriptor it was, marked clean: the patcher skips it)
      const fresh = children.filter((c) => c.clean !== true).length
      expect(fresh).toBeLessThanOrEqual(6)
      written += fresh
    }
    expect(written).toBeGreaterThan(0)
    expect(written).toBeLessThan(layers * 10 / 2)
    // the run built in one go from the same items is the same layers, the same path data
    const once = createChartStream(spec([]) as never, { capacity: 4 })
    once.push({ data: { t: all } })
    const whole = markChildren(sceneToDomDesc(once.flush()!.scene, { denseMarks: true }))
    const appended = createChartStream(spec([]) as never, { capacity: 4 })
    appended.push({ data: { t: all.slice(0, 1200) } })
    sceneToDomDesc(appended.flush()!.scene, { denseMarks: true })
    appended.push({ append: { t: all.slice(1200) } })
    const grown = markChildren(sceneToDomDesc(appended.flush()!.scene, { denseMarks: true }))
    expect(grown.map(dOf)).toEqual(whole.map(dOf))
  })

  it('a run spans only consecutive symbols it may carry: an opaque one, a described one, a rotated one or another paint stays where it stood', () => {
    const values = points(1000, 9).map((p, i) => ({ ...p, i }))
    const odd = (i: number): string | null => (i % 97 === 5 ? 'opaque' : i % 89 === 7 ? 'named' : i % 83 === 11 ? 'turned' : i % 79 === 13 ? 'paint' : null)
    const scene = evaluateChart(compileChart(spec(values, {
      opacity: { signal: `datum.i % 97 === 5 ? 1 : 0.7` },
      description: { signal: `datum.i % 89 === 7 ? 'named' : null` },
      shape: { value: 'square' },
      angle: { signal: `datum.i % 83 === 11 ? 30 : 0` },
      fill: { signal: `datum.i % 79 === 13 ? 'red' : '#4c78a8'` },
    }) as never))
    const children = markChildren(sceneToDomDesc(scene, { denseMarks: true }))
    // every symbol drawn once: one subpath each
    expect(children.reduce((n, c) => n + (dOf(c).match(/M/g)?.length ?? 0), 0)).toBe(1000)
    // walking the children in order, the symbols each one draws come in runs separated by the odd ones, in item order:
    // a child drawing the odd item i sits after every child of the items before i and before every child of the items after
    const items = symbolItems(scene) as unknown as Array<{ x: number; y: number; datum: { i: number } }>
    // (an item is found by its position: an element's translate, or a subpath's first point, half a square's side up and left of it)
    const h = Math.sqrt(60) / 2
    const near = (x: number, y: number): number | undefined => items.find((it) => Math.abs(it.x - x) < 0.01 && Math.abs(it.y - y) < 0.01)?.datum.i
    const childItems = children.map((c) => {
      const t = c.attrs.find(([k]) => k === 'transform')?.[1]
      if (t) { const m = /translate\(([^,]+),([^)]+)\)/.exec(t)!; return [near(+m[1]!, +m[2]!)] }
      return [...dOf(c).matchAll(/M(-?[\d.]+),(-?[\d.]+)/g)].map((m) => near(+m[1]! + h, +m[2]! + h))
    })
    expect(childItems.flat().every((i) => i !== undefined)).toBe(true)
    const found = childItems as number[][]
    let seenOdd = 0
    for (let c = 0; c < found.length; c++) {
      const own = found[c]!
      if (own.length !== 1 || odd(own[0]!) === null) continue
      seenOdd++
      const i = own[0]!
      for (let e = 0; e < c; e++) for (const j of found[e]!) expect(j, `item ${j} drawn before odd item ${i}`).toBeLessThan(i)
      for (let e = c + 1; e < found.length; e++) for (const j of found[e]!) expect(j, `item ${j} drawn after odd item ${i}`).toBeGreaterThan(i)
    }
    expect(seenOdd).toBeGreaterThan(40)
  })

  it('a batch writes each symbol as its shape\'s path data moved to it, argument by argument, for every shape, size and position', () => {
    const shapes = ['circle', 'square', 'diamond', 'cross', 'triangle-up', 'triangle-down', 'triangle-left', 'triangle-right', 'wye', 'stroke', 'arrow', 'wedge', 'triangle']
    const r = rand(17)
    const values = Array.from({ length: 1200 }, (_, i) => ({ x: r() * 400 - 20, y: r() * 300 - 20, size: [1, 7, 30, 64.5, 200][i % 5], shape: shapes[i % shapes.length] }))
    // (the reference: every command letter, then each argument in turn, an absolute coordinate moved and rounded to three decimals
    // half away from zero after a 1e-9 nudge, every other argument as the path data holds it)
    const round3 = (v: number): string => { const q = Math.round((v + Math.sign(v) * 1e-9) * 1000) / 1000; return Object.is(q, -0) ? '0' : String(q) }
    const moved = (d: ReturnType<ReturnType<typeof symbolGeometry>['rounded']>, dx: number, dy: number): string => {
      let out = ''
      let k = 0
      for (let c = 0; c < d.letters.length; c++) {
        const letter = d.letters[c]!
        out += letter
        for (let j = 0; j < d.counts[c]!; j++, k++) {
          const v = d.values[k]!
          const axis = letter === 'h' || letter === 'v' ? 0 : letter === 'A' ? (j === 5 ? 1 : j === 6 ? 2 : 0) : j % 2 === 0 ? 1 : 2
          out += (j ? ',' : '') + (axis === 0 ? (d.odd?.get(k) ?? String(v)) : round3(axis === 1 ? v + dx : v + dy))
        }
      }
      return out
    }
    // (opaque, filled only: one chunk of the 256 a path, in item order)
    const scene = evaluateChart(compileChart(spec(values, { size: { field: 'size' }, shape: { field: 'shape' }, opacity: { value: 1 }, stroke: { value: null } }) as never))
    const children = markChildren(sceneToDomDesc(scene, { denseMarks: true }))
    const items = symbolItems(scene)
    const expected: string[] = []
    for (let c = 0; c * 256 < items.length; c++) {
      expected.push(items.slice(c * 256, (c + 1) * 256).map((it) => moved(symbolGeometry(it.shape as string, Math.sqrt(it.size as number) / 2).rounded(), it.x!, it.y!)).join(''))
    }
    expect(children.map(dOf)).toEqual(expected)
  })
})

describe('translatePathData', () => {
  it('translates absolute coordinates and leaves relative commands alone', async () => {
    const { translatePathData } = await import('./addon-dom.js')
    expect(translatePathData('M0,-3A3,3,0,1,1,0,3h2v-1z', 10, 20)).toBe('M10,17A3,3,0,1,1,10,23h2v-1z')
    expect(translatePathData('M1,2L3,4C5,6,7,8,9,10Z', -1, 1)).toBe('M0,3L2,5C4,7,6,9,8,11Z')
    expect(translatePathData('M1,2', 0, 0)).toBe('M1,2')
  })

  it('a symbol text that is not finite is moved as the reader of its text moves it, written from the path data (the dense batcher)', async () => {
    const { translatePathData } = await import('./addon-dom.js')
    const { finitePrefixTranslated } = await import('./dom.js')
    const shapes = ['circle', 'square', 'cross', 'diamond', 'triangle-up', 'triangle-down', 'triangle-right', 'triangle-left', 'stroke', 'arrow', 'wedge', 'triangle',
      'M0,0L1,1Z', 'M-1,-1h2v2h-2z', 'M0,-1A1,1,0,1,1,0,1A1,1,0,1,1,0,-1Z', 'M0,0C1,1,2,2,3,3Q4,4,5,5Z', 'm1,1l1,0l0,1z']
    let nonFinite = 0
    for (const shape of shapes) {
      for (const r of [Number.NaN, Infinity, -Infinity, 0, 1.5, 1e-9]) {
        const g = symbolGeometry(shape, r)
        const d = g.rounded()
        if (d.finite) continue
        nonFinite++
        for (const [dx, dy] of [[10, 20], [-3.3333, 0.7], [0, 5]] as const) {
          expect(finitePrefixTranslated(d, dx, dy), `${shape} r=${r} +${dx},${dy}`).toBe(translatePathData(g.text(), dx, dy))
        }
      }
    }
    expect(nonFinite).toBeGreaterThan(30)
  })
})
