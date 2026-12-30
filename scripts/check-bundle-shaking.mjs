#!/usr/bin/env node
/**
 * Tree-shaking correctness gate (audit: sideEffects).
 *
 * `sideEffects` in the package manifests lets a bundler drop every module whose exports an app never uses. That is
 * only safe if every module with an effect that matters (a registration, a hook install, a worker message handler)
 * is listed. This gate proves it per documented import pattern: for each one it BUNDLES a tiny app with esbuild,
 * production settings (minify, NODE_ENV=production, tree-shaking on), then EXECUTES the bundle in a fresh node
 * process (jsdom where the pattern needs a DOM) and asserts the behaviour. A pattern whose side effect was shaken
 * out fails here, not in a user's production build.
 *
 *   node scripts/check-bundle-shaking.mjs                  run every pattern against the manifests as they are
 *   node scripts/check-bundle-shaking.mjs --blanket-false  bite check: pretend EVERY aster module is side-effect
 *                                                          free (what `"sideEffects": false` would do); the gate
 *                                                          must then FAIL (scripts/bundle-shaking.test.mjs asserts it)
 *   node scripts/check-bundle-shaking.mjs --only react-vl,core-geo   run the named patterns only
 *   node scripts/check-bundle-shaking.mjs --bundler vite   second opinion: the same patterns through Vite (Rolldown, Oxc minifier)
 *                                                          (not a gate: Vite is only present as a vitest dependency;
 *                                                          it is resolved through vitest and the run fails if absent)
 *   node scripts/check-bundle-shaking.mjs --verbose        print each pattern's result object (first 600 characters)
 *   node scripts/check-bundle-shaking.mjs --outputs        print, per pattern with module assertions, each output file (ENTRY marks the app entry) and the add-on inputs it carries
 *
 * Exit codes: 0 every pattern passed, 1 a pattern failed, 2 bad usage (an unknown option, an unknown `--only` pattern or `--bundler`
 * value, or no pattern selected) or a package whose dist is missing (run `pnpm build`).
 *
 * Needs `pnpm build` (it bundles the packages' dist, like a consumer does).
 */
import { build } from 'esbuild'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { cli } from './lib/cli.mjs'

cli({ url: import.meta.url, flags: { 'blanket-false': 'bool', bundler: 'value', only: 'value', verbose: 'bool', outputs: 'bool' } })

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
// Under packages/react so `react` and `react-dom` resolve; one directory per process, so a run started by hand while `pnpm test` runs
// this script does not delete the other run's files.
const TMP = join(ROOT, 'packages', 'react', `.tmp-shaking-${process.pid}`)
const CORPUS = join(ROOT, 'packages', 'conformance', 'corpus')
const argv = process.argv.slice(2)
const BLANKET_FALSE = argv.includes('--blanket-false')
const BUNDLER = argv.includes('--bundler') ? argv[argv.indexOf('--bundler') + 1] : 'esbuild'
const only = argv.includes('--only') ? new Set((argv[argv.indexOf('--only') + 1] ?? '').split(',').filter(Boolean)) : null
if (BUNDLER !== 'esbuild' && BUNDLER !== 'vite') {
  console.error(`[bundle-shaking] --bundler must be esbuild or vite, got ${JSON.stringify(BUNDLER)}`)
  process.exit(2)
}

for (const pkg of ['core', 'react', 'vl']) {
  if (!existsSync(join(ROOT, 'packages', pkg, 'dist', 'index.js'))) {
    console.error(`[bundle-shaking] packages/${pkg}/dist is missing: run \`pnpm build\` first`)
    process.exit(2)
  }
}

const corpus = (name) => JSON.parse(readFileSync(join(CORPUS, name), 'utf8'))
const BAR_VG = corpus('bar-bands.vg.json')
const BAR_VL = corpus('bar-basic.vl.json')
const GEO_VG = corpus('geo-vlout-mercator-translate.vg.json')
const TREEMAP_VG = corpus('treemap.vg.json')

const REGRESSION_VG = {
  width: 200, height: 100,
  data: [{
    name: 't',
    values: [{ x: 1, y: 2 }, { x: 2, y: 4.1 }, { x: 3, y: 5.9 }, { x: 4, y: 8.2 }, { x: 5, y: 9.8 }],
    transform: [{ type: 'regression', x: 'x', y: 'y', method: 'linear', as: ['rx', 'ry'] }],
  }],
  scales: [
    { name: 'sx', type: 'linear', domain: [1, 5], range: 'width' },
    { name: 'sy', type: 'linear', domain: [0, 10], range: 'height' },
  ],
  marks: [{ type: 'line', from: { data: 't' }, encode: { update: { x: { scale: 'sx', field: 'rx' }, y: { scale: 'sy', field: 'ry' }, stroke: { value: 'red' } } } }],
}
/** Keyed bars for the `transition` patterns. */
const TRANSITION_VG = {
  width: 100, height: 100, padding: 0, autosize: 'none', data: [{ name: 't' }],
  scales: [{ name: 'y', type: 'linear', domain: [0, 10], range: 'height' }],
  marks: [{ type: 'rect', from: { data: 't' }, key: 'k', encode: { update: { x: { signal: "datum.k === 'a' ? 0 : 50" }, width: { value: 40 }, y: { scale: 'y', field: 'v' }, y2: { scale: 'y', value: 0 }, fill: { value: 'steelblue' } } } }],
}
/** A spec with a signal handler, for `@aster-charts/core/signals`. */
const SIGNAL_VG = {
  width: 100, height: 100,
  signals: [{ name: 'clicks', value: 0, on: [{ events: 'click', update: 'clicks + 1' }] }],
  data: [{ name: 'table', values: [{ k: 1 }] }],
  marks: [{ type: 'rect', from: { data: 'table' }, encode: { enter: { x: { value: 10 }, y: { value: 10 }, width: { value: 30 }, height: { value: 30 }, fill: { value: 'red' }, tooltip: { signal: 'datum' } } } }],
}
const lit = (v) => JSON.stringify(v)
/** A legend (the legend builder, the path reader it draws with), for the parts of the engine. */
const LEGEND_VG = corpus('bar-color-blues-reversed-legend.vg.json')
/** A symbol whose shape is a custom path, a vega-selections test and a regular expression: the other parts an evaluation reads. */
const PARTS_VG = {
  width: 100, height: 60, padding: 0, autosize: 'none',
  signals: [{ name: 'r', update: "test('^a+$', 'aaa') ? 1 : 0" }],
  data: [{ name: 'store' }, { name: 't', values: [{ x: 10, k: 'a' }, { x: 50, k: 'b' }] }],
  marks: [{ type: 'symbol', from: { data: 't' }, encode: { update: {
    x: { field: 'x' }, y: { value: 30 }, size: { value: 200 }, shape: { value: 'M-1,-1L1,-1L0,1Z' },
    opacity: [{ test: '!length(data("store")) || vlSelectionTest("store", datum)', value: 1 }, { value: 0.2 }],
  } } }],
}
/** The engine parts a browser build of the shells loads on demand, by the modules each brings (core/dist/<module>.js). */
/** The modules of the Vega-Lite check (@aster-charts/vl's check-slot.ts): a browser build of `@aster-charts/react/vl` loads them on demand. */
const VL_CHECK_MODULES = ['validate', 'schema', 'schema-table', 'check-impl']
const PART_MODULES = [
  'transform-agg', 'transform-window', 'transform-basic', 'transform-timeunit', 'time', 'time-format', 'locale-time', 'scale-calendar',
  'curves', 'color', 'interp-color', 'color-schemes', 'scale-warped', 'scale-classes',
  'guide-legend', 'legend-build', 'trellis', 'incremental-engine', 'selections', 'regex-screen', 'limits-meter', 'hit', 'part-svgpath', 'scene-intersect', 'modify', 'timer', 'canvas', 'signals',
]
/**
 * A chart that needs the families most charts never run: a time scale, an aggregate, a window and a stack, a step curve, a colour
 * ramp on a sequential scale and a log scale (the aggregate, window, reshape, time, curves, color and scales parts).
 */
const RARE_VG = {
  width: 160, height: 80, padding: 2, autosize: 'none',
  data: [{ name: 't', values: Array.from({ length: 12 }, (_, i) => ({ d: Date.UTC(2021, i, 1), g: ['a', 'b'][i % 2], v: 1 + ((i * 7) % 13) })), transform: [
    { type: 'aggregate', groupby: ['d', 'g'], fields: ['v'], ops: ['sum'], as: ['v'] },
    { type: 'window', sort: { field: 'd' }, groupby: ['g'], ops: ['sum'], fields: ['v'], as: ['run'] },
    { type: 'stack', groupby: ['d'], field: 'v' },
  ] }],
  scales: [
    { name: 'x', type: 'time', domain: { data: 't', field: 'd' }, range: 'width' },
    { name: 'y', type: 'log', domain: [1, 200], range: 'height' },
    { name: 'c', type: 'sequential', domain: [0, 100], range: { scheme: 'viridis' } },
  ],
  axes: [{ scale: 'x', orient: 'bottom' }],
  marks: [
    { type: 'line', from: { data: 't' }, encode: { update: { x: { scale: 'x', field: 'd' }, y: { scale: 'y', field: 'run' }, stroke: { value: '#777' }, interpolate: { value: 'step-after' } } } },
    { type: 'symbol', from: { data: 't' }, encode: { update: { x: { scale: 'x', field: 'd' }, y: { scale: 'y', field: 'run' }, fill: { scale: 'c', field: 'run' } } } },
  ],
}

/**
 * Each pattern: an app (its source), whether it needs jsdom, the assertions on the JSON it returns, and optionally
 * `modules(m)`: assertions on which dist modules the bundle read / contributed code from (esbuild metafile).
 * `app` is the body of `export default async function run(env) {...}`; `imports` are its import lines.
 */
const PATTERNS = [
  {
    name: 'core-renderSpec',
    why: "import { renderSpec } from '@aster-charts/core': SVG with the guide captions installed; geo/transforms are NOT registered",
    imports: `import { renderSpec } from '@aster-charts/core'`,
    body: `
      const svg = renderSpec(${lit(BAR_VG)})
      const err = (spec) => { try { renderSpec(spec); return null } catch (e) { return String(e.message) } }
      return { svg, geoErr: err(${lit(GEO_VG)}), treemapErr: err(${lit(TREEMAP_VG)}) }`,
    check: (r) => [
      [r.svg.startsWith('<svg') && /class="mark-rect/.test(r.svg), 'renders a bar chart'],
      [/aria-label="[XY]-axis/.test(r.svg), 'axis aria-label caption (guide-caption.js installed)'],
      [/load the addon/.test(r.geoErr ?? ''), 'a geo spec without the addon asks for the addon (it is not registered by accident)'],
      [/load the addon/.test(r.treemapErr ?? ''), 'a treemap spec without the addon asks for the addon'],
    ],
    // evaluating once needs no incremental engine: the bundle is without it (it is core's, not the entry's, when something re-evaluates)
    modules: (m) => [
      [!hasModule(m.contributing, 'core', 'incremental-engine'), 'the incremental engine is not in the bundle of a renderSpec app'],
      [hasModule(m.contributing, 'core', 'render') && hasModule(m.contributing, 'core', 'runtime'), 'and the module check sees the modules that are (the runtime and the renderer)'],
    ],
  },
  {
    name: 'core-evaluate-incremental',
    why: "import { evaluateChart } from '@aster-charts/core': a second evaluation with a dataPulse is incremental (evaluateChart is handed the engine, whatever else the app imports or the bundler assumes) and is what a fresh evaluation makes",
    imports: `import { evaluateChart, compileChart, renderSceneToSvg } from '@aster-charts/core'`,
    body: `
      const spec = { width: 100, height: 60, data: [{ name: 't', transform: [{ type: 'filter', expr: 'datum.v >= 0' }, { type: 'aggregate', groupby: ['g'], fields: ['v'], ops: ['sum'], as: ['s'] }] }],
        scales: [{ name: 'x', type: 'band', domain: ['a', 'b', 'c'], range: 'width' }, { name: 'y', type: 'linear', domain: [0, 40], range: 'height' }],
        marks: [{ type: 'rect', from: { data: 't' }, encode: { update: { x: { scale: 'x', field: 'g' }, width: { value: 8 }, y: { scale: 'y', field: 's' }, y2: { value: 60 } } } }] }
      const rows = [{ g: 'a', v: 1 }, { g: 'b', v: 2 }]
      const grown = [...rows, { g: 'c', v: 3 }, { g: 'a', v: 4 }]
      const chart = compileChart(spec)
      const first = evaluateChart(chart, { data: { t: rows } })
      const second = evaluateChart(chart, { data: { t: grown }, dataPulse: { t: { appendOnly: true, baseLength: rows.length, changed: [] } } })
      const fresh = evaluateChart(compileChart(spec), { data: { t: grown } })
      const item = (scene) => scene.items.find((g) => g.marktype === 'rect')?.items?.[1]
      return { same: renderSceneToSvg(second) === renderSceneToSvg(fresh), differs: renderSceneToSvg(first) !== renderSceneToSvg(second), kept: item(first) !== undefined && item(first) === item(second) }`,
    check: (r) => [
      [r.same === true, 'the incremental evaluation is what a fresh one makes'],
      [r.differs === true, 'and the data did change the picture'],
      [r.kept === true, 'the rect of the group that did not change (b) is the item of the first evaluation (the pulse was taken, not re-derived)'],
    ],
    modules: (m) => [
      [hasModule(m.contributing, 'core', 'incremental-engine'), 'the engine is in the bundle of an app that imports evaluateChart'],
    ],
  },
  {
    name: 'core-geo',
    why: "import '@aster-charts/core/geo': projections register",
    imports: `import { renderSpec } from '@aster-charts/core'\nimport '@aster-charts/core/geo'`,
    body: `return { svg: renderSpec(${lit(GEO_VG)}) }`,
    check: (r) => [[/<path [^>]*d="M/.test(r.svg), 'a projected geoshape renders path data']],
  },
  {
    name: 'core-geo-bare',
    why: "bare side-effect import + the spec through the compile/evaluate entry (no renderSpec import from the barrel)",
    imports: `import '@aster-charts/core/geo'\nimport { createChartSession } from '@aster-charts/core/dom'`,
    body: `const scene = createChartSession().evaluate(${lit(GEO_VG)}, {}); return { scene: JSON.stringify(scene, (k, v) => (k === 'runtime' || k === 'compiled' ? undefined : v)).length }`,
    check: (r) => [[r.scene > 500, 'the geo spec evaluates through the session']],
  },
  {
    name: 'core-geo-lazy',
    why: "await import('@aster-charts/core/geo'): the lazy form registers too (code-split chunk)",
    split: true,
    imports: `import { renderSpec } from '@aster-charts/core'`,
    body: `
      let before = null
      try { renderSpec(${lit(GEO_VG)}) } catch (e) { before = String(e.message) }
      await import('@aster-charts/core/geo')
      return { before, svg: renderSpec(${lit(GEO_VG)}) }`,
    check: (r) => [
      [/load the addon/.test(r.before ?? ''), 'before the dynamic import the addon is missing'],
      [/<path [^>]*d="M/.test(r.svg), 'after it the projected geoshape renders'],
    ],
  },
  {
    name: 'core-transforms',
    why: "import '@aster-charts/core/transforms': the rare-layout transforms register",
    imports: `import { renderSpec } from '@aster-charts/core'\nimport '@aster-charts/core/transforms'`,
    body: `return { treemap: renderSpec(${lit(TREEMAP_VG)}), regression: renderSpec(${lit(REGRESSION_VG)}) }`,
    check: (r) => [
      [(r.treemap.match(/fill="steelblue"/g) ?? []).length >= 5, 'treemap lays out one rect per node'],
      [/<path [^>]*stroke="red"/.test(r.regression), 'regression produces the fitted line'],
    ],
  },
  {
    name: 'core-load',
    why: "import { loadSpecData } from '@aster-charts/core/load': a URL dataset loads (csv over http) and renders",
    imports: `import { renderSpec } from '@aster-charts/core'\nimport { loadSpecData, TRUSTED_LOAD_OPTIONS } from '@aster-charts/core/load'`,
    body: `
      const spec = { width: 100, height: 50, data: [{ name: 't', url: env.url, format: { type: 'csv', parse: 'auto' } }],
        scales: [{ name: 'x', type: 'linear', domain: { data: 't', field: 'a' }, range: 'width' }],
        marks: [{ type: 'symbol', from: { data: 't' }, encode: { enter: { x: { scale: 'x', field: 'a' }, y: { value: 10 } } } }] }
      const loaded = await loadSpecData(spec, TRUSTED_LOAD_OPTIONS)
      return { rows: loaded.data[0].values, svg: renderSpec(loaded) }`,
    check: (r) => [
      [Array.isArray(r.rows) && r.rows.length === 3 && r.rows[2].a === 7, 'three csv rows fetched and parsed'],
      [(r.svg.match(/<path /g) ?? []).length >= 3, 'one symbol per row'],
    ],
  },
  {
    name: 'core-load-bare',
    why: "import '@aster-charts/core/load' for the side effect only: csv/tsv/topojson readers register for inline strings",
    imports: `import { renderSpec } from '@aster-charts/core'\nimport '@aster-charts/core/load'`,
    body: `
      const spec = (fmt, values) => ({ width: 100, height: 50, data: [{ name: 't', values, format: fmt }],
        scales: [{ name: 'x', type: 'linear', domain: { data: 't', field: 'a' }, range: 'width' }],
        marks: [{ type: 'symbol', from: { data: 't' }, encode: { enter: { x: { scale: 'x', field: 'a' }, y: { value: 10 } } } }] })
      return { csv: renderSpec(spec({ type: 'csv', parse: 'auto' }, 'a,b\\n1,2\\n3,4\\n5,6')), tsv: renderSpec(spec({ type: 'tsv', parse: 'auto' }, 'a\\tb\\n1\\t2\\n3\\t4')) }`,
    check: (r) => [
      [(r.csv.match(/<path /g) ?? []).length >= 3, 'inline csv text parses (reader registered by the bare import)'],
      [(r.tsv.match(/<path /g) ?? []).length >= 2, 'inline tsv text parses'],
    ],
  },
  {
    name: 'core-dom',
    why: "import from '@aster-charts/core/dom' only: patcher + session, guide captions installed by dom.ts' own import",
    dom: true,
    imports: `import { createChartSession, renderSceneToDomElement, patchSceneDom } from '@aster-charts/core/dom'`,
    body: `
      const session = createChartSession()
      const scene = session.evaluate(${lit(BAR_VG)}, {})
      const svg = renderSceneToDomElement(scene)
      const html = svg.outerHTML
      patchSceneDom(svg, session.evaluate(${lit(BAR_VG)}, { width: 300 }))
      return { html, tag: svg.tagName, patched: svg.outerHTML }`,
    check: (r) => [
      [r.tag === 'svg' && /class="mark-rect/.test(r.html), 'a DOM tree is built'],
      [/aria-label="[XY]-axis/.test(r.html), 'axis aria-label caption (dom.ts imports guide-caption.js for its effect)'],
      [r.patched !== r.html, 'patchSceneDom updates the live tree'],
    ],
  },
  {
    name: 'core-canvas',
    why: "import { renderSceneToCanvas } from '@aster-charts/core/canvas'",
    imports: `import { evaluateChart, compileChart } from '@aster-charts/core'\nimport { renderSceneToCanvas } from '@aster-charts/core/canvas'`,
    body: `
      const calls = {}
      const ctx = new Proxy({}, { get: (t, k) => (k in t ? t[k] : (...a) => { calls[k] = (calls[k] ?? 0) + 1 }), set: (t, k, v) => { t[k] = v; return true } })
      renderSceneToCanvas(evaluateChart(compileChart(${lit(BAR_VG)}), {}), ctx, { dpr: 1 })
      return { calls }`,
    check: (r) => [[(r.calls.fill ?? 0) + (r.calls.fillRect ?? 0) >= 3, 'the bars are painted']],
  },
  {
    name: 'core-hit',
    why: "import { buildHitIndex } from '@aster-charts/core/hit'",
    imports: `import { evaluateChart, compileChart } from '@aster-charts/core'\nimport { buildHitIndex } from '@aster-charts/core/hit'`,
    body: `
      const scene = evaluateChart(compileChart(${lit(BAR_VG)}), {})
      const index = buildHitIndex(scene)
      const kinds = new Set()
      for (let x = 0; x < scene.width; x += 4) for (let y = 0; y < scene.height; y += 4) { const t = index.queryMark(x, y); if (t) kinds.add(t.marktype) }
      return { kinds: [...kinds], size: index.size() }`,
    check: (r) => [[r.kinds.includes('rect') && r.size > 0, 'a pointer over a bar resolves to the rect mark']],
  },
  {
    name: 'core-signals',
    why: "import { bindSceneSignals } from '@aster-charts/core/signals': a click updates a signal",
    dom: true,
    imports: `import { createChartSession, renderSceneToDomElement } from '@aster-charts/core/dom'\nimport { bindSceneSignals } from '@aster-charts/core/signals'`,
    body: `
      const session = createChartSession()
      const scene = session.evaluate(${lit(SIGNAL_VG)}, {})
      const svg = renderSceneToDomElement(scene)
      document.body.appendChild(svg)
      const seen = []
      const binding = bindSceneSignals(svg, scene, {}, { onSignal: (name, value) => seen.push([name, value]) })
      svg.dispatchEvent(new window.MouseEvent('click', { bubbles: true }))
      binding.detach()
      return { seen }`,
    check: (r) => [[r.seen.some(([n, v]) => n === 'clicks' && v === 1), 'the click handler ran and wrote the signal']],
  },
  {
    name: 'core-expression-fn',
    why: 'registerExpressionFunction (a call, not an import effect) keeps working',
    imports: `import { renderSpec, registerExpressionFunction } from '@aster-charts/core'`,
    body: `
      registerExpressionFunction('triple', (n) => n * 3)
      const svg = renderSpec({ width: 50, height: 50, data: [{ name: 't', values: [{ v: 1 }] }],
        marks: [{ type: 'rect', from: { data: 't' }, encode: { enter: { x: { value: 0 }, y: { value: 0 }, width: { signal: 'triple(7)' }, height: { value: 5 } } } }] })
      return { svg }`,
    check: (r) => [[/h21v5/.test(r.svg), 'the registered function is evaluated (7 * 3)']],
  },
  {
    name: 'core-stream',
    why: 'createChartStream from the barrel',
    imports: `import { createChartStream } from '@aster-charts/core'`,
    body: `
      const spec = { width: 100, height: 50, data: [{ name: 't', values: [] }], scales: [{ name: 'x', type: 'linear', domain: [0, 10], range: 'width' }],
        marks: [{ type: 'rect', from: { data: 't' }, encode: { enter: { x: { scale: 'x', field: 'v' }, y: { value: 0 }, width: { value: 4 }, height: { value: 4 } } } }] }
      const stream = createChartStream(spec, {})
      stream.push({ append: { t: [{ v: 1 }, { v: 2 }] } })
      const flush = stream.flush()
      return { rows: flush ? flush.scene.width : -1, stats: stream.stats().flushes ?? stream.stats() }`,
    check: (r) => [[r.rows > 0, 'the stream appends and flushes a scene']],
  },
  {
    name: 'vl-compile',
    why: "import { compile } from '@aster-charts/vl'",
    imports: `import { compile } from '@aster-charts/vl'\nimport { renderSpec } from '@aster-charts/core'`,
    body: `const vg = compile(${lit(BAR_VL)}); return { marks: vg.marks.length, svg: renderSpec(vg) }`,
    check: (r) => [[r.marks >= 1 && /class="mark-rect/.test(r.svg), 'a Vega-Lite spec compiles and renders']],
  },
  {
    name: 'react-chart',
    why: "import { Chart } from '@aster-charts/react': server markup and a client mount",
    dom: true,
    imports: `import * as React from 'react'\nimport { renderToString } from 'react-dom/server'\nimport { flushSync } from 'react-dom'\nimport { createRoot } from 'react-dom/client'\nimport { Chart } from '@aster-charts/react'`,
    body: `
      const el = React.createElement(Chart, { spec: ${lit(BAR_VG)}, width: 300, height: 200 })
      const html = renderToString(el)
      const host = document.createElement('div'); document.body.appendChild(host)
      flushSync(() => createRoot(host).render(el))
      return { html, client: host.innerHTML }`,
    check: (r) => [
      [/<svg/.test(r.html) && /class="mark-rect/.test(r.html), 'server render'],
      [/<svg/.test(r.client) && /class="mark-rect/.test(r.client), 'client mount'],
      [/aria-label="[XY]-axis/.test(r.html), 'axis caption'],
    ],
    modules: (m) => [[hasModule(m.contributing, 'core', 'canvas') && hasModule(m.contributing, 'core', 'canvas-events') && hasModule(m.contributing, 'core', 'hit') && hasModule(m.contributing, 'core', 'signals'), '<Chart> carries the canvas renderer and its events, the hit index and the signal loop (the module check can see them)']],
  },
  {
    name: 'react-svgchart',
    why: "import { SvgChart } from '@aster-charts/react/lite': renders and reports a missing event loop, and the bundle holds NO canvas, hit or signals code",
    dom: true,
    imports: `import * as React from 'react'\nimport { renderToString } from 'react-dom/server'\nimport { flushSync } from 'react-dom'\nimport { createRoot } from 'react-dom/client'\nimport { SvgChart } from '@aster-charts/react/lite'`,
    body: `
      const el = React.createElement(SvgChart, { spec: ${lit(BAR_VG)}, width: 300, height: 200 })
      const html = renderToString(el)
      const host = document.createElement('div'); document.body.appendChild(host)
      flushSync(() => createRoot(host).render(el))
      const errors = []
      const host2 = document.createElement('div'); document.body.appendChild(host2)
      flushSync(() => createRoot(host2).render(React.createElement(SvgChart, { spec: ${lit(SIGNAL_VG)}, width: 100, height: 100, onError: (e) => errors.push(e.message) })))
      return { html, client: host.innerHTML, errors, streamSvg: host2.innerHTML }`,
    check: (r) => [
      [/<svg/.test(r.html) && /class="mark-rect/.test(r.html), 'server render'],
      [/<svg/.test(r.client) && /class="mark-rect/.test(r.client), 'client mount'],
      [/aria-label="[XY]-axis/.test(r.html), 'axis caption'],
      [r.errors.length === 1 && /event streams/.test(r.errors[0]) && /@aster-charts\/react\/interaction/.test(r.errors[0]), 'an event-stream spec without `interaction` reports how to fix it'],
      [/<svg/.test(r.streamSvg), 'and still renders'],
    ],
    modules: (m) => [
      [!hasModule(m.parsed, 'core', 'canvas') && !hasModule(m.parsed, 'core', 'canvas-events'), 'the canvas renderer and its events (core/canvas.js, core/canvas-events.js) are not even read'],
      [!hasModule(m.parsed, 'core', 'hit'), 'the hit index (core/hit.js) is not even read'],
      [!hasModule(m.parsed, 'core', 'signals'), 'the signal event loop (core/signals.js) is not even read'],
      [!hasModule(m.parsed, 'react', 'canvas-capability') && !hasModule(m.parsed, 'react', 'interaction-capability'), 'neither capability module of @aster-charts/react is read'],
      [!hasModule(m.parsed, 'core', 'png') && !hasModule(m.parsed, 'react', 'png-capability'), 'nor the PNG export (core/png.js, react/png-capability.js)'],
      [hasModule(m.contributing, 'react', 'ChartCore') && hasModule(m.contributing, 'core', 'dom'), 'ChartCore and the DOM patcher are what it is made of'],
    ],
  },
  {
    name: 'react-chart-png',
    why: "<Chart>: `getPng` is on the ref, and the PNG painter (@aster-charts/core/png) is in a chunk only an export fetches",
    split: true,
    dom: true,
    imports: `import * as React from 'react'\nimport { flushSync } from 'react-dom'\nimport { createRoot } from 'react-dom/client'\nimport { Chart } from '@aster-charts/react'`,
    body: `
      const ref = React.createRef()
      const host = document.createElement('div'); document.body.appendChild(host)
      flushSync(() => createRoot(host).render(React.createElement(Chart, { ref, spec: ${lit(BAR_VG)}, width: 300, height: 200, a11y: false })))
      // the painter loads and runs: this DOM has no 2D context, which is the error it reports
      const error = await ref.current.getPng({ scale: 2 }).then(() => 'resolved', (e) => e.message)
      return { error }`,
    check: (r) => [[/^\[aster\] renderSceneToPng: no 2D context for a 620 x 420 canvas$/.test(r.error), `getPng loaded the painter and ran it, at scale 2 (${r.error})`]],
    modules: (m) => {
      const out = outputsWith(m, 'core', 'png')
      return [
        [out.length === 1 && !out[0].initial, 'core/png.js is only in a chunk fetched on demand (the dynamic import getPng makes)'],
        [outputsWith(m, 'react', 'png-capability').every((o) => o.initial), 'the capability (a loader) is in what loads up front'],
      ]
    },
  },
  {
    name: 'react-svgchart-png',
    why: "<SvgChart png={png}>: `getPng` works, and neither the PNG painter nor the canvas renderer it paints with loads up front",
    split: true,
    dom: true,
    imports: `import * as React from 'react'\nimport { flushSync } from 'react-dom'\nimport { createRoot } from 'react-dom/client'\nimport { SvgChart } from '@aster-charts/react/lite'\nimport { png } from '@aster-charts/react/png'`,
    body: `
      const ref = React.createRef()
      const bare = React.createRef()
      const host = document.createElement('div'); document.body.appendChild(host)
      flushSync(() => createRoot(host).render(React.createElement('div', null,
        React.createElement(SvgChart, { ref, png, spec: ${lit(BAR_VG)}, width: 300, height: 200, a11y: false }),
        React.createElement(SvgChart, { ref: bare, spec: ${lit(BAR_VG)}, width: 300, height: 200, a11y: false }))))
      const error = await ref.current.getPng().then(() => 'resolved', (e) => e.message)
      const without = await bare.current.getPng().then(() => 'resolved', (e) => e.message)
      return { error, without }`,
    check: (r) => [
      [/^\[aster\] renderSceneToPng: no 2D context for a 310 x 210 canvas$/.test(r.error), `getPng loaded the painter and ran it (${r.error})`],
      [/^\[aster\] getPng needs the png capability/.test(r.without) && /@aster-charts\/react\/png/.test(r.without), `without png={png} it says what to import (${r.without})`],
    ],
    modules: (m) => {
      const png = outputsWith(m, 'core', 'png')
      const canvas = outputsWith(m, 'core', 'canvas')
      return [
        [png.length === 1 && !png[0].initial, 'core/png.js is only in a chunk fetched on demand'],
        [canvas.length >= 1 && canvas.every((o) => !o.initial), 'and so is the canvas renderer: the light chart loads no canvas code up front'],
        [!hasModule(m.parsed, 'core', 'hit') && !hasModule(m.parsed, 'core', 'signals'), 'nor are the hit index and the signal loop read'],
      ]
    },
  },
  {
    name: 'react-svgchart-interaction',
    why: "import { SvgChart } from '@aster-charts/react/lite' + { interaction } from '@aster-charts/react/interaction': a click drives a signal; hit and signals are in the bundle, canvas is not",
    dom: true,
    imports: `import * as React from 'react'\nimport { flushSync } from 'react-dom'\nimport { createRoot } from 'react-dom/client'\nimport { SvgChart } from '@aster-charts/react/lite'\nimport { interaction } from '@aster-charts/react/interaction'`,
    body: `
      const ref = React.createRef()
      const errors = []
      const host = document.createElement('div'); document.body.appendChild(host)
      flushSync(() => createRoot(host).render(React.createElement(SvgChart, { ref, interaction, spec: ${lit(SIGNAL_VG)}, width: 100, height: 100, tooltip: true, onError: (e) => errors.push(e.message) })))
      const before = ref.current.getSignals().clicks
      flushSync(() => { host.querySelector('svg').dispatchEvent(new window.MouseEvent('click', { bubbles: true })) })
      const rect = host.querySelector('.mark-rect path')
      rect.dispatchEvent(new window.MouseEvent('mousemove', { bubbles: true, clientX: 15, clientY: 15 }))
      await new Promise((r) => setTimeout(r, 30)) // a continuous event: React renders it on the next tick
      return { before: before ?? null, after: ref.current.getSignals().clicks, errors, stamped: host.querySelector('[data-datum]') !== null, tooltip: !!document.querySelector('[data-testid="chart-tooltip"]') }`,
    check: (r) => [
      [r.after === 1, 'the click ran the spec\'s signal.on handler (the event loop is bound)'],
      [r.errors.length === 0, 'no capability is reported missing'],
      [!r.stamped && r.tooltip, 'the markup carries no data-datum (it is vega\'s), and the tooltip resolves the hovered datum through the hit index'],
    ],
    modules: (m) => [
      [hasModule(m.contributing, 'core', 'hit') && hasModule(m.contributing, 'core', 'signals'), 'hit.js and signals.js contribute code'],
      [!hasModule(m.parsed, 'core', 'canvas') && !hasModule(m.parsed, 'core', 'canvas-events') && !hasModule(m.parsed, 'react', 'canvas-capability'), 'the canvas renderer and its events are not even read'],
    ],
  },
  {
    name: 'react-usechart',
    why: "import { useChart } from '@aster-charts/react'",
    imports: `import * as React from 'react'\nimport { renderToString } from 'react-dom/server'\nimport { useChart } from '@aster-charts/react'`,
    body: `
      function App() { const r = useChart(${lit(BAR_VG)}, { width: 300, height: 200 }); return React.createElement('div', { 'data-scene': r.scene ? 'yes' : 'none', dangerouslySetInnerHTML: { __html: r.svg ?? '' } }) }
      function Headless() { const r = useChart(${lit(BAR_VG)}, { serialize: false }); return React.createElement('i', { 'data-w': r.scene ? r.scene.width : 'none', 'data-svg': String(r.svg) }) }
      return { html: renderToString(React.createElement(App)), headless: renderToString(React.createElement(Headless)) }`,
    check: (r) => [
      [/data-scene="yes"/.test(r.html) && /class="mark-rect/.test(r.html), 'useChart returns the scene and the svg'],
      [/data-w="\d+"/.test(r.headless) && /data-svg="null"/.test(r.headless), 'headless useChart (serialize: false) returns a scene only'],
    ],
    modules: (m) => [[!hasModule(m.contributing, 'core', 'transition'), 'the transition interpolation (core/transition.js) contributes no code']],
  },
  {
    name: 'react-autoload',
    why: "<Chart> with nothing imported: a plain spec imports no add-on; pie, a projection and csv text load theirs on demand, from chunks the entry does not contain, and render what the static path renders",
    split: true,
    dom: true,
    imports: `import * as React from 'react'\nimport { flushSync } from 'react-dom'\nimport { createRoot } from 'react-dom/client'\nimport { Chart } from '@aster-charts/react'\nimport { renderSpec } from '@aster-charts/core'\nimport { isAddonLoaded } from '@aster-charts/core/addons'`,
    body: `
      const registered = () => ({ geo: isAddonLoaded('geo'), transforms: isAddonLoaded('transforms'), load: isAddonLoaded('load') })
      const mount = (spec) => {
        const host = document.createElement('div'); document.body.appendChild(host)
        flushSync(() => createRoot(host).render(React.createElement(React.Suspense, { fallback: React.createElement('i', { id: 'fb' }) }, React.createElement(Chart, { spec, width: 300, height: 200, a11y: false }))))
        return host
      }
      const svgOf = (host) => host.querySelector('svg')?.outerHTML ?? null
      const staticSvg = (spec) => { const h = document.createElement('div'); h.innerHTML = renderSpec(spec, { width: 300, height: 200 }); return h.firstElementChild.outerHTML }
      const settle = async (host) => { for (let i = 0; i < 400 && !host.querySelector('svg'); i++) await new Promise((r) => setTimeout(r, 10)) }
      const out = {}
      const plain = mount(${lit(BAR_VG)})
      out.plainSync = !!plain.querySelector('svg') && !plain.querySelector('#fb')
      out.afterPlain = registered()
      const pie = mount(${lit(corpus('t-pie.vg.json'))})
      out.pieFallback = !!pie.querySelector('#fb')
      await settle(pie)
      out.afterPie = registered()
      out.pieSame = svgOf(pie) === staticSvg(${lit(corpus('t-pie.vg.json'))})
      const geo = mount(${lit(GEO_VG)})
      out.geoFallback = !!geo.querySelector('#fb')
      await settle(geo)
      out.afterGeo = registered()
      out.geoSame = svgOf(geo) === staticSvg(${lit(GEO_VG)})
      const CSV = { width: 100, height: 40, padding: 0, data: [{ name: 't', values: 'k,v\\na,1\\nb,2', format: { type: 'csv', parse: { v: 'number' } } }],
        scales: [{ name: 'x', type: 'linear', domain: { data: 't', field: 'v' }, range: 'width' }],
        marks: [{ type: 'symbol', from: { data: 't' }, encode: { update: { x: { scale: 'x', field: 'v' }, y: { value: 10 } } } }] }
      const csv = mount(CSV)
      out.csvFallback = !!csv.querySelector('#fb')
      await settle(csv)
      out.afterCsv = registered()
      out.csvSame = svgOf(csv) === staticSvg(CSV)
      return out`,
    check: (r) => [
      [r.plainSync === true, 'a plain spec renders in the first commit, with no fallback'],
      [r.afterPlain.geo === false && r.afterPlain.transforms === false && r.afterPlain.load === false, 'and imports no add-on (nothing registered after it)'],
      [r.pieFallback === true && r.afterPie.transforms === true && r.afterPie.geo === false && r.afterPie.load === false, 'pie: the fallback shows, then only the transforms add-on is loaded'],
      [r.pieSame === true, 'pie renders what renderSpec renders'],
      [r.geoFallback === true && r.afterGeo.geo === true && r.afterGeo.load === false, 'a projection: the fallback shows, then the geo add-on is loaded (not load)'],
      [r.geoSame === true, 'the map renders what renderSpec renders'],
      [r.csvFallback === true && r.afterCsv.load === true, 'csv text: the fallback shows, then the load add-on is loaded'],
      [r.csvSame === true, 'the csv chart renders what renderSpec renders'],
    ],
    modules: (m) => {
      const geoOut = outputsWith(m, 'core', 'addon-geo')
      const trOut = outputsWith(m, 'core', 'transform-extra')
      const loadOut = outputsWith(m, 'core', 'addon-load')
      return [
        [geoOut.length === 1 && !geoOut[0].initial, 'the geo add-on is in a chunk of its own, loaded on demand (not by the entry)'],
        [trOut.length === 1 && !trOut[0].initial, 'the transforms add-on is in a chunk of its own, loaded on demand'],
        [loadOut.length === 1 && !loadOut[0].initial, 'the load add-on is in a chunk of its own, loaded on demand'],
        [new Set([geoOut[0]?.file, trOut[0]?.file, loadOut[0]?.file]).size === 3, 'and each in its own chunk, so a spec pays for the add-ons it needs only'],
      ]
    },
  },
  {
    name: 'react-autoload-static',
    why: "an app that imports an add-on itself: <Chart> renders at once, the add-on is in the entry once and no chunk of it is built twice",
    split: true,
    dom: true,
    imports: `import * as React from 'react'\nimport { flushSync } from 'react-dom'\nimport { createRoot } from 'react-dom/client'\nimport '@aster-charts/core/geo'\nimport { Chart } from '@aster-charts/react'\nimport { renderSpec } from '@aster-charts/core'`,
    body: `
      const host = document.createElement('div'); document.body.appendChild(host)
      flushSync(() => createRoot(host).render(React.createElement(React.Suspense, { fallback: React.createElement('i', { id: 'fb' }) }, React.createElement(Chart, { spec: ${lit(GEO_VG)}, width: 300, height: 200, a11y: false }))))
      const h = document.createElement('div'); h.innerHTML = renderSpec(${lit(GEO_VG)}, { width: 300, height: 200 })
      return { sync: !!host.querySelector('svg') && !host.querySelector('#fb'), same: host.querySelector('svg')?.outerHTML === h.firstElementChild.outerHTML }`,
    check: (r) => [
      [r.sync === true, 'the map renders in the first commit (the add-on is found, nothing is imported)'],
      [r.same === true, 'and is what renderSpec renders'],
    ],
    modules: (m) => {
      const geoOut = outputsWith(m, 'core', 'addon-geo')
      return [
        [geoOut.length === 1 && geoOut[0].initial, 'the geo add-on is in one output, loaded up front with the entry (the dynamic import of it resolves to the same module)'],
        [outputsWith(m, 'core', 'addon-transforms').length + outputsWith(m, 'core', 'transform-extra').filter((o) => o.initial).length === 0, 'and the add-ons it did not import are not loaded up front'],
      ]
    },
  },
  {
    name: 'react-transition-unused',
    why: "<Chart> without `transition`: the interpolation (@aster-charts/core/transition) is no part of what loads up front, and new data is drawn at once",
    split: true,
    dom: true,
    imports: `import * as React from 'react'\nimport { flushSync } from 'react-dom'\nimport { createRoot } from 'react-dom/client'\nimport { Chart } from '@aster-charts/react'`,
    body: `
      const el = (v) => React.createElement(Chart, { spec: ${lit(TRANSITION_VG)}, data: { t: [{ k: 'a', v }, { k: 'b', v: 2 }] }, width: 100, height: 100, a11y: false })
      const mount = (node) => { const host = document.createElement('div'); document.body.appendChild(host); const root = createRoot(host); flushSync(() => root.render(node)); return { host, root } }
      const { host, root } = mount(el(1))
      flushSync(() => root.render(el(9)))
      return { now: host.querySelector('svg').outerHTML, fresh: mount(el(9)).host.querySelector('svg').outerHTML }`,
    check: (r) => [[r.now === r.fresh, 'the new data is drawn at once, as a fresh chart draws it']],
    modules: (m) => {
      const out = outputsWith(m, 'core', 'transition')
      return [[out.length === 1 && !out[0].initial, 'core/transition.js is only in a chunk fetched on demand (the dynamic import the prop would make)']]
    },
  },
  {
    name: 'react-transition',
    why: "<Chart transition>: the interpolation loads on demand once the prop is set, then a change of data is drawn as frames that end on exactly the svg a plain chart draws",
    split: true,
    dom: true,
    imports: `import * as React from 'react'\nimport { flushSync } from 'react-dom'\nimport { createRoot } from 'react-dom/client'\nimport { Chart } from '@aster-charts/react'`,
    body: `
      const el = (v, transition) => React.createElement(Chart, { spec: ${lit(TRANSITION_VG)}, data: { t: [{ k: 'a', v }, { k: 'b', v: 2 }] }, width: 100, height: 100, a11y: false, ...(transition ? { transition: { duration: 200, easing: 'linear' } } : {}) })
      const mount = (node) => { const host = document.createElement('div'); document.body.appendChild(host); const root = createRoot(host); flushSync(() => root.render(node)); return { host, root } }
      const wait = (ms) => new Promise((r) => setTimeout(r, ms))
      const svg = (host) => host.querySelector('svg').outerHTML
      const { host, root } = mount(el(1, true))
      await wait(200) // the module the prop asked for arrives (a local chunk)
      const before = svg(host)
      flushSync(() => root.render(el(9, true)))
      await wait(80)
      const mid = svg(host)
      await wait(400)
      return { before, mid, end: svg(host), fresh: svg(mount(el(9, false)).host) }`,
    check: (r) => [
      [r.mid !== r.before && r.mid !== r.end, 'a frame between the two pictures is drawn'],
      [r.end === r.fresh, 'and it settles on exactly the svg a chart without `transition` draws'],
    ],
    modules: (m) => {
      const out = outputsWith(m, 'core', 'transition')
      return [
        [out.length === 1 && !out[0].initial, 'core/transition.js is in a chunk of its own, fetched on demand (not by the entry)'],
        [outputsWith(m, 'react', 'transition').length > 0 && outputsWith(m, 'react', 'transition').every((o) => o.initial), 'the prop handling (react/transition.js) is in what loads up front'],
      ]
    },
  },
  {
    name: 'react-vl',
    why: "import '@aster-charts/react/vl' registers the Vega-Lite compiler for <Chart> and useChart",
    imports: `import * as React from 'react'\nimport { renderToString } from 'react-dom/server'\nimport '@aster-charts/react/vl'\nimport { Chart, useChart, hasVegaLiteCompiler } from '@aster-charts/react'`,
    body: `
      function Hook() { const r = useChart(${lit(BAR_VL)}); return React.createElement('div', { dangerouslySetInnerHTML: { __html: r.svg ?? ('ERR ' + r.error) } }) }
      return { has: hasVegaLiteCompiler(), chart: renderToString(React.createElement(Chart, { spec: ${lit(BAR_VL)}, width: 200, height: 100 })), hook: renderToString(React.createElement(Hook)) }`,
    check: (r) => [
      [r.has === true, 'hasVegaLiteCompiler() is true'],
      [/class="mark-rect/.test(r.chart), '<Chart> renders a Vega-Lite spec'],
      [/class="mark-rect/.test(r.hook), 'useChart renders a Vega-Lite spec'],
    ],
  },
  {
    name: 'react-novl',
    why: 'without the vl import a Vega-Lite spec asks for it, through the error state and onError (nothing thrown from render), and the base entry carries no compiler',
    dom: true,
    imports: `import * as React from 'react'\nimport { renderToString } from 'react-dom/server'\nimport { flushSync } from 'react-dom'\nimport { createRoot } from 'react-dom/client'\nimport { Chart, hasVegaLiteCompiler } from '@aster-charts/react'`,
    body: `
      // (the React boundary's one error channel: a failure is the chart's error state and one onError call, never a throw)
      const errors = []
      const el = React.createElement(Chart, { spec: ${lit(BAR_VL)}, width: 200, height: 100, onError: (e) => errors.push(String(e.message)) })
      let thrown = null
      let html = ''
      try { html = renderToString(el) } catch (e) { thrown = String(e.message) }
      const host = document.createElement('div'); document.body.appendChild(host)
      try { flushSync(() => createRoot(host).render(el)) } catch (e) { thrown = thrown ?? String(e.message) }
      const alert = host.querySelector('[role="alert"]')
      return { has: hasVegaLiteCompiler(), thrown, serverAlert: /role="alert"/.test(html), alert: alert ? alert.getAttribute('title') : null, svg: host.querySelector('svg') != null, errors }`,
    check: (r) => [
      [r.has === false, 'hasVegaLiteCompiler() is false'],
      [r.thrown === null, 'nothing is thrown from render, on the server or the client'],
      [r.serverAlert && r.alert != null && !r.svg, 'the server markup and the mounted chart are the error state'],
      [r.errors.length === 1 && /@aster-charts\/react\/vl/.test(r.errors[0]), 'onError is called once, with an error that names the import to add'],
      [/@aster-charts\/react\/vl/.test(r.alert ?? ''), 'the error state carries that error'],
    ],
    modules: (m) => [
      [!m.parsed.some((f) => /packages\/vl\/dist\//.test(f)), 'no module of @aster-charts/vl (the compiler) is even read'],
      [!hasModule(m.parsed, 'react', 'vl'), 'nor @aster-charts/react/vl, the entry that registers it'],
      [hasModule(m.contributing, 'react', 'ChartCore'), 'and the module check sees what the bundle is made of (ChartCore)'],
    ],
  },
  {
    name: 'react-ssr',
    why: "import { renderChartToStaticMarkup, hydrateChart } from '@aster-charts/react/ssr'",
    dom: true,
    imports: `import { renderChartToStaticMarkup, hydrateChart } from '@aster-charts/react/ssr'`,
    body: `
      const markup = renderChartToStaticMarkup(${lit(BAR_VG)}, { width: 300, height: 200 })
      const host = document.createElement('div'); host.innerHTML = markup; document.body.appendChild(host)
      const adopted = host.querySelector('svg')
      const h = hydrateChart(host, ${lit(BAR_VG)}, { width: 300, height: 200 })
      return { markup, reused: h.reused, same: h.svg === adopted }`,
    check: (r) => [
      [/<svg/.test(r.markup) && /aria-label="[XY]-axis/.test(r.markup), 'static markup'],
      [r.reused === true && r.same === true, 'hydrateChart adopts the server svg'],
    ],
  },
  {
    name: 'react-worker',
    why: "import { handleChartWorkerRequest } from '@aster-charts/react' (+ '@aster-charts/react/vl' inside the worker)",
    imports: `import '@aster-charts/react/vl'\nimport { handleChartWorkerRequest } from '@aster-charts/react'`,
    body: `return { vg: handleChartWorkerRequest({ id: 1, spec: ${lit(BAR_VG)} }), vl: handleChartWorkerRequest({ id: 2, spec: ${lit(BAR_VL)} }) }`,
    check: (r) => [
      [r.vg.id === 1 && /class="mark-rect/.test(r.vg.svg ?? ''), 'a Vega request is answered'],
      [r.vl.id === 2 && /class="mark-rect/.test(r.vl.svg ?? ''), 'a Vega-Lite request is answered (compiler registered in the worker)'],
    ],
  },
  {
    name: 'react-worker-entry',
    why: "import '@aster-charts/react/worker-entry' installs self.onmessage (the whole point of the import)",
    imports: `import '@aster-charts/react/worker-entry'`,
    pre: `globalThis.__sent = []; globalThis.postMessage = (m) => globalThis.__sent.push(m)`,
    body: `
      const handler = globalThis.onmessage
      if (typeof handler !== 'function') return { installed: false }
      handler({ data: { id: 7, spec: ${lit(BAR_VG)} } })
      return { installed: true, sent: globalThis.__sent }`,
    check: (r) => [
      [r.installed === true, 'onmessage is installed'],
      [r.installed && r.sent.length === 1 && r.sent[0].id === 7 && /class="mark-rect/.test(r.sent[0].svg ?? ''), 'a request is answered with the svg'],
    ],
  },
  {
    name: 'core-parts',
    why: "import { renderSpec } from '@aster-charts/core' (and /dom, /hit, /signals): every part of the engine the synchronous API reads is carried (a legend, a custom symbol path, a vega-selections test, the regular-expression screen under limits, the pulse path of a session, a handler's modify), with nothing to load",
    dom: true,
    imports: `import { renderSpec } from '@aster-charts/core'\nimport { createChartSession } from '@aster-charts/core/dom'\nimport { buildHitIndex } from '@aster-charts/core/hit'\nimport { bindSceneSignals } from '@aster-charts/core/signals'`,
    body: `
      const out = {}
      out.legend = renderSpec(${lit(LEGEND_VG)})
      out.parts = renderSpec(${lit(PARTS_VG)})
      try { renderSpec({ signals: [{ name: 'r', update: "test('^(a+)+$', 'aaa')" }] }, { limits: { maxTimeMs: 10000 } }); out.refused = null } catch (e) { out.refused = String(e.message) }
      const session = createChartSession()
      const spec = { width: 60, height: 40, data: [{ name: 't', transform: [{ type: 'filter', expr: 'datum.v > 0' }] }], marks: [{ type: 'rect', from: { data: 't' }, encode: { update: { x: { field: 'v' }, width: { value: 2 }, y: { value: 0 }, height: { value: 5 } } } }] }
      const a = session.evaluate(spec, { data: { t: [{ v: 1 }, { v: 2 }] } })
      const b = session.evaluate(spec, { data: { t: [{ v: 1 }, { v: 2 }, { v: 3 }] } })
      out.grew = b.items.length > 0
      const scene = session.evaluate(${lit(PARTS_VG)}, {})
      out.picked = buildHitIndex(scene).pick(10, 30)?.marktype ?? null
      const host = document.createElement('div'); document.body.appendChild(host); host.innerHTML = renderSpec(${lit({ width: 60, height: 40, signals: [{ name: 'go', value: 0, on: [{ events: 'click', update: 'modify("store", {"a": 1})' }] }], data: [{ name: 'store' }] })})
      const svg = host.querySelector('svg'); const errors = []; let edited = null
      const s2 = createChartSession().evaluate(${lit({ width: 60, height: 40, signals: [{ name: 'go', value: 0, on: [{ events: 'click', update: 'modify("store", {"a": 1})' }] }], data: [{ name: 'store' }] })}, {})
      const binding = bindSceneSignals(svg, s2, {}, { logger: { error: (m) => errors.push(String(m)), warn: () => {} }, onData: (name, rows) => { edited = rows } })
      svg.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); binding.release()
      out.modify = { errors, edited }
      return out`,
    check: (r) => [
      [/role-legend/.test(r.legend) || /class="[^"]*legend/.test(r.legend), 'a legend is drawn (the legend builder is carried)'],
      [/<path[^>]*d="M-?\d/.test(r.parts) && !/not loaded/.test(r.parts), 'a custom symbol path, a selection test and a regular expression evaluate'],
      [/regexSafety/.test(r.refused ?? ''), 'under limits the screen refuses a dangerous pattern (it is carried, not skipped)'],
      [r.grew === true, 'a session re-evaluates with new rows'],
      [r.picked === 'symbol', 'the hit index outlines a custom symbol path'],
      [r.modify.errors.length === 0 && Array.isArray(r.modify.edited) && r.modify.edited.length === 1, 'a handler modifies a dataset (the event-loop parts are carried by @aster-charts/core/signals)'],
    ],
  },
  {
    name: 'react-lean',
    why: "<Chart> in a browser build (`browser` condition: @aster-charts/core/internal): a plain chart loads no part of the engine; a legend, a custom path, a selection test, a canvas and a change of data load theirs on demand, from chunks the entry does not contain, and draw what the full engine draws",
    split: true,
    dom: true,
    browser: true,
    imports: `import * as React from 'react'\nimport { flushSync } from 'react-dom'\nimport { createRoot } from 'react-dom/client'\nimport { Chart } from '@aster-charts/react'\nimport { ENGINE_PARTS, createChartSession, partLoaded, renderSceneToSvg } from '@aster-charts/core/internal'`,
    body: `
      const loaded = () => ENGINE_PARTS.filter(partLoaded).join()
      const roots = []
      const mount = (props) => {
        const host = document.createElement('div'); document.body.appendChild(host)
        const root = createRoot(host); roots.push([root, host])
        flushSync(() => root.render(React.createElement(React.Suspense, { fallback: React.createElement('i', { id: 'fb' }) }, React.createElement(Chart, { width: 300, height: 200, a11y: false, ...props }))))
        return host
      }
      const until = async (f) => { for (let i = 0; i < 400 && !f(); i++) await new Promise((r) => setTimeout(r, 10)) }
      const out = {}
      const plain = mount({ spec: ${lit(BAR_VG)} })
      out.plainSync = !!plain.querySelector('svg') && !plain.querySelector('#fb')
      out.afterPlain = loaded()
      // (what reads the pointer: a tooltip is drawn without waiting for the hit index, which loads after it, nothing else; limits load the
      // limits part, nothing else)
      const tip = mount({ spec: ${lit(BAR_VG)}, tooltip: true })
      out.tipSync = !!tip.querySelector('svg') && !tip.querySelector('#fb')
      out.atTip = loaded()
      await until(() => partLoaded('hit'))
      out.afterTip = loaded()
      const limited = mount({ spec: ${lit(BAR_VG)}, limits: { maxRows: 1000 } })
      out.limitsFallback = !!limited.querySelector('#fb')
      await until(() => limited.querySelector('svg'))
      out.afterLimits = loaded()
      const legend = mount({ spec: ${lit(LEGEND_VG)} })
      out.legendFallback = !!legend.querySelector('#fb')
      await until(() => legend.querySelector('svg'))
      out.afterLegend = loaded()
      const parts = mount({ spec: ${lit(PARTS_VG)} })
      out.partsFallback = !!parts.querySelector('#fb')
      await until(() => parts.querySelector('svg'))
      out.afterParts = loaded()
      const canvas = mount({ spec: ${lit(BAR_VG)}, renderer: 'canvas' })
      out.canvasFallback = !!canvas.querySelector('#fb')
      await until(() => canvas.querySelector('canvas'))
      out.afterCanvas = loaded()
      const rare = mount({ spec: ${lit(RARE_VG)} })
      out.rareFallback = !!rare.querySelector('#fb')
      await until(() => rare.querySelector('svg'))
      out.afterRare = loaded()
      const spec = { width: 60, height: 40, data: [{ name: 't', transform: [{ type: 'filter', expr: 'datum.v > 0' }] }], marks: [{ type: 'rect', from: { data: 't' }, encode: { update: { x: { field: 'v' }, width: { value: 2 }, y: { value: 0 }, height: { value: 5 } } } }] }
      const data = mount({ spec, data: { t: [{ v: 1 }] } })
      out.dataSync = !!data.querySelector('svg')
      const [root] = roots[roots.length - 1]
      for (const n of [2, 3]) flushSync(() => root.render(React.createElement(React.Suspense, { fallback: null }, React.createElement(Chart, { width: 300, height: 200, a11y: false, spec, data: { t: Array.from({ length: n }, (_, i) => ({ v: i + 1 })) } }))))
      await until(() => partLoaded('pulse'))
      out.afterData = loaded()
      out.dataRects = data.querySelectorAll('.mark-rect path').length
      const lean = { legend: legend.querySelector('svg').outerHTML, parts: parts.querySelector('svg').outerHTML, rare: rare.querySelector('svg').outerHTML }
      // what the full engine draws: importing an entry that carries every part fills every slot (done last)
      await import('@aster-charts/core/dom')
      const staticSvg = (s) => { const h = document.createElement('div'); h.innerHTML = renderSceneToSvg(createChartSession().evaluate(s, { width: 300, height: 200 })); return h.firstElementChild.outerHTML }
      out.legendSame = lean.legend === staticSvg(${lit(LEGEND_VG)})
      out.partsSame = lean.parts === staticSvg(${lit(PARTS_VG)})
      out.rareSame = lean.rare === staticSvg(${lit(RARE_VG)})
      return out`,
    check: (r) => [
      [r.plainSync === true && r.afterPlain === '', 'a plain chart renders in the first commit and loads no part'],
      [r.tipSync === true && r.atTip === '' && r.afterTip === 'hit', 'a tooltip: drawn in the first commit without waiting for the hit index, which loads after it, nothing else'],
      [r.limitsFallback === true && r.afterLimits === 'limits,hit', 'limits: the fallback shows, then the limits part loads, nothing else'],
      [r.legendFallback === true && r.afterLegend === 'color,scales,legend,limits,svgpath,hit', 'a legend of a colour ramp: the fallback shows, then the colour part, the sequential scale, the legend builder and the path reader load, nothing else'],
      [r.legendSame === true, 'and the legend chart is what the full engine draws'],
      [r.partsFallback === true && r.afterParts === 'color,scales,legend,selections,limits,svgpath,hit,signals', 'a custom path, a selection test and a signal: their parts, the signal loop and the hit index it picks with load (the regex screen does not: the limits loaded before are another chart\'s)'],
      [r.partsSame === true, 'and that chart is what the full engine draws'],
      [r.canvasFallback === true && r.afterCanvas === 'color,scales,legend,selections,limits,svgpath,canvas,hit,signals', 'renderer="canvas": the fallback shows, then the canvas renderer loads'],
      [r.rareFallback === true && r.afterRare === 'aggregate,window,reshape,time,curves,color,scales,legend,selections,limits,svgpath,canvas,hit,signals', 'a time scale, an aggregate, a window, a stack, a step curve, a colour ramp and a log scale: the fallback shows, then exactly their parts load'],
      [r.rareSame === true, 'and that chart is what the full engine draws'],
      [r.dataSync === true && r.afterData.includes('pulse') && r.dataRects === 3, 'new data is drawn at once, and the pulse path loads for the next change'],
    ],
    modules: (m) => [
      ...PART_MODULES.map((name) => {
        const outs = outputsWith(m, 'core', name)
        return [outs.length > 0 && outs.every((o) => !o.initial), `${name}: only in chunks loaded on demand`]
      }),
    ],
  },
  {
    name: 'react-chartstream',
    why: "import { ChartStream } from '@aster-charts/react' in a browser build: the stream shell keeps the on-demand engine <Chart> has (a legend part loads behind the Suspense wait, from a chunk the entry does not contain) and does not reach the worker hook, which needs the whole synchronous engine (C82)",
    split: true,
    dom: true,
    browser: true,
    imports: `import * as React from 'react'\nimport { flushSync } from 'react-dom'\nimport { createRoot } from 'react-dom/client'\nimport { ChartStream } from '@aster-charts/react'\nimport { ENGINE_PARTS, partLoaded } from '@aster-charts/core/internal'`,
    body: `
      const loaded = () => ENGINE_PARTS.filter(partLoaded).join()
      const mount = (spec) => {
        const host = document.createElement('div'); document.body.appendChild(host)
        flushSync(() => createRoot(host).render(React.createElement(React.Suspense, { fallback: React.createElement('i', { id: 'fb' }) }, React.createElement(ChartStream, { width: 300, height: 200, a11y: false, spec }))))
        return host
      }
      const until = async (f) => { for (let i = 0; i < 400 && !f(); i++) await new Promise((r) => setTimeout(r, 10)) }
      const out = {}
      const plain = mount(${lit(BAR_VG)})
      await until(() => plain.querySelector('svg'))
      out.plainDrawn = /class="mark-rect/.test(plain.innerHTML)
      out.afterPlain = loaded()
      const legend = mount(${lit(LEGEND_VG)})
      out.legendFallback = !!legend.querySelector('#fb')
      await until(() => legend.querySelector('svg'))
      out.legendDrawn = !!legend.querySelector('svg')
      out.afterLegend = loaded()
      return out`,
    check: (r) => [
      [r.plainDrawn === true && r.afterPlain === 'pulse,hit,signals', 'a plain stream chart draws and loads only the stream\'s pulse path, the signal loop and the hit index (a streamed chart is interactive), no legend, aggregate, time or colour part'],
      [r.legendFallback === true && r.legendDrawn === true && r.afterLegend === 'color,scales,legend,pulse,svgpath,hit,signals', 'a legend: the fallback shows, then the legend part loads on demand and the chart draws'],
    ],
    modules: (m) => [
      [!hasModule(m.contributing, 'react', 'worker') && !hasModule(m.contributing, 'react', 'useChartWorkerStream'), '<ChartStream> does not pull the worker hook (react/worker.js, react/useChartWorkerStream.js) and, through it, the synchronous engine'],
      [!hasModule(m.contributing, 'core', 'index'), 'the @aster-charts/core barrel (which fills every slot as a side effect) is not in the bundle'],
      ...PART_MODULES.filter((name) => name !== 'incremental-engine').map((name) => {
        const outs = outputsWith(m, 'core', name)
        return [outs.length > 0 && outs.every((o) => !o.initial), `${name}: only in chunks loaded on demand`]
      }),
    ],
  },
  {
    name: 'react-lean-all',
    why: "import '@aster-charts/react/all' in a browser build: every part of the engine is in the entry's bundle and in its slot before the first render, so no chart waits for one (the first commit is the chart)",
    split: true,
    dom: true,
    browser: true,
    imports: `import '@aster-charts/react/all'\nimport * as React from 'react'\nimport { flushSync } from 'react-dom'\nimport { createRoot } from 'react-dom/client'\nimport { Chart } from '@aster-charts/react'\nimport { ENGINE_PARTS, partLoaded } from '@aster-charts/core/internal'`,
    body: `
      const out = { missing: ENGINE_PARTS.filter((p) => !partLoaded(p)).join(), first: {} }
      for (const [name, spec, props] of [['legend', ${lit(LEGEND_VG)}, {}], ['parts', ${lit(PARTS_VG)}, {}], ['rare', ${lit(RARE_VG)}, {}], ['canvas', ${lit(RARE_VG)}, { renderer: 'canvas' }]]) {
        const host = document.createElement('div'); document.body.appendChild(host)
        flushSync(() => createRoot(host).render(React.createElement(React.Suspense, { fallback: React.createElement('i', { id: 'fb' }) }, React.createElement(Chart, { width: 300, height: 200, a11y: false, spec, ...props }))))
        out.first[name] = host.querySelector('#fb') ? 'fallback' : host.querySelector(props.renderer === 'canvas' ? 'canvas' : 'svg') ? 'chart' : 'nothing'
      }
      return out`,
    check: (r) => [
      [r.missing === '', 'every part is in its slot before any chart renders'],
      [Object.values(r.first).every((f) => f === 'chart'), `no chart waits: the first commit is the chart (${JSON.stringify(r.first)})`],
    ],
    modules: (m) => PART_MODULES.map((name) => {
      const outs = outputsWith(m, 'core', name)
      return [outs.length > 0 && outs.some((o) => o.initial), `${name}: in the bundle the entry loads up front`]
    }),
  },
  {
    name: 'react-lean-vl',
    why: "import '@aster-charts/react/vl' + <Chart> in a browser build (`browser` condition: @aster-charts/vl/internal): the compiler's check (validate, schema and its table) is not in the bundle: it loads on demand (the /vl import starts its fetch, and a Vega-Lite chart that renders before it arrives waits for it with the parts its compiled spec needs); the chart draws what the full compiler draws, and a spec the check refuses is refused as the full compiler refuses it",
    split: true,
    dom: true,
    browser: true,
    imports: `import * as React from 'react'\nimport { flushSync } from 'react-dom'\nimport { createRoot } from 'react-dom/client'\nimport '@aster-charts/react/vl'\nimport { Chart } from '@aster-charts/react'\nimport { vlCheckLoaded } from '@aster-charts/vl/internal'\nimport { ENGINE_PARTS, createChartSession, partLoaded, renderSceneToSvg } from '@aster-charts/core/internal'`,
    body: `
      const mount = (props) => {
        const host = document.createElement('div'); document.body.appendChild(host)
        flushSync(() => createRoot(host).render(React.createElement(React.Suspense, { fallback: React.createElement('i', { id: 'fb' }) }, React.createElement(Chart, { width: 300, height: 200, a11y: false, ...props }))))
        return host
      }
      const until = async (f) => { for (let i = 0; i < 400 && !f(); i++) await new Promise((r) => setTimeout(r, 10)) }
      // (not in the bundle: the slot is empty when the app's modules have run; the /vl import starts fetching it)
      const out = { atStart: vlCheckLoaded() }
      const plain = mount({ spec: ${lit(BAR_VG)} })
      out.vegaSync = !!plain.querySelector('svg')
      const vl = mount({ spec: ${lit(BAR_VL)} })
      out.vlFirst = vl.querySelector('#fb') ? 'fallback' : vl.querySelector('svg') ? 'chart' : 'nothing'
      await until(() => vl.querySelector('svg'))
      out.afterVl = vlCheckLoaded()
      out.parts = ENGINE_PARTS.filter(partLoaded).join()
      const errors = []
      const refused = mount({ spec: { ...${lit(BAR_VL)}, mark: { type: 'bar', colour: 'red' } }, onError: (e) => errors.push(e.message) })
      await until(() => errors.length > 0)
      out.refusal = errors.join('|')
      out.refusedSvg = !!refused.querySelector('.mark-rect')
      const lean = vl.querySelector('svg').outerHTML
      // what the full compiler draws and refuses: \`@aster-charts/vl\` carries the check (imported last), and the full engine every part
      const full = await import('@aster-charts/vl')
      await import('@aster-charts/core/dom')
      const h = document.createElement('div'); h.innerHTML = renderSceneToSvg(createChartSession().evaluate(full.compile(${lit(BAR_VL)}), { width: 300, height: 200 }))
      out.same = lean === h.firstElementChild.outerHTML
      try { full.compile({ ...${lit(BAR_VL)}, mark: { type: 'bar', colour: 'red' } }); out.fullRefusal = null } catch (e) { out.fullRefusal = e.message }
      return out`,
    check: (r) => [
      [r.atStart === false, 'the check is not in the bundle: its slot is empty when the app starts'],
      [r.vegaSync === true, 'a Vega chart renders in the first commit, whether or not the check has arrived'],
      [r.vlFirst === 'fallback' && r.afterVl === true, 'a Vega-Lite chart rendered before the check arrives: the fallback shows, then the check loads and the chart draws'],
      [r.parts === 'reshape', `with the part its compiled spec needs (the stack): ${r.parts}`],
      [r.same === true, 'and the chart is what the full compiler and engine draw'],
      [typeof r.fullRefusal === 'string' && r.refusal === r.fullRefusal && r.refusedSvg === false, `a spec the check refuses is refused with the full compiler's error (${r.refusal}), nothing drawn`],
    ],
    modules: (m) => [
      ...VL_CHECK_MODULES.map((name) => {
        const outs = outputsWith(m, 'vl', name)
        return [outs.length > 0 && outs.every((o) => !o.initial), `vl/${name}: only in chunks loaded on demand`]
      }),
      [outputsWith(m, 'vl', 'compile').some((o) => o.initial), 'vl/compile: in what loads up front'],
      // (the check imports nothing of the compiler, which hands it what it uses: check-shared.ts. A module both import would be split
      // into a chunk of its own that every app fetches up front as one more file)
      [outputsWith(m, 'vl', 'validate').every((o) => o.static.length === 0), "the check's chunk imports no other chunk: nothing is split out to be shared with the compiler"],
      [!hasModule(m.contributing, 'vl', 'compile-full'), "vl/compile-full (`compile` of /vl) is not in a bundle that does not call it"],
    ],
  },
  {
    name: 'react-vl-compile',
    why: "import { compile, normalizeChartSpec } from '@aster-charts/react/vl' in a browser build: both compile a Vega-Lite spec synchronously with nothing loaded, as @aster-charts/vl's compile does, so the check is in the bundle up front",
    split: true,
    browser: true,
    imports: `import { compile, normalizeChartSpec } from '@aster-charts/react/vl'\nimport { vlCheckLoaded } from '@aster-charts/vl/internal'`,
    body: `
      const out = { atStart: vlCheckLoaded() }
      try { out.marks = compile(${lit(BAR_VL)}).marks.length } catch (e) { out.marks = 'threw ' + e.message }
      try { out.refusal = (compile({ ...${lit(BAR_VL)}, mark: { type: 'bar', colour: 'red' } }), null) } catch (e) { out.refusal = e.message }
      try { out.normalized = Array.isArray(normalizeChartSpec(${lit(BAR_VL)}).marks) } catch (e) { out.normalized = 'threw ' + e.message }
      return out`,
    check: (r) => [
      [r.atStart === false, 'nothing filled the slot before the first call'],
      [typeof r.marks === 'number' && r.marks >= 1, `compile works synchronously at once (${r.marks})`],
      [typeof r.refusal === 'string' && r.refusal.startsWith('[aster/vl] ') && r.refusal.includes('colour') && !/not loaded/.test(r.refusal), `and refuses what the check refuses (${r.refusal})`],
      [r.normalized === true, 'normalizeChartSpec of /vl compiles synchronously too'],
    ],
    modules: (m) => VL_CHECK_MODULES.map((name) => {
      const outs = outputsWith(m, 'vl', name)
      return [outs.length > 0 && outs.some((o) => o.initial), `vl/${name}: in the bundle the entry loads up front`]
    }),
  },
  {
    name: 'react-lean-vl-all',
    why: "import '@aster-charts/react/all' + '@aster-charts/react/vl/all' in a browser build: the Vega-Lite check is in the bundle and in its slot before the first render with every part of the engine, so a Vega-Lite chart's first commit is the chart",
    split: true,
    dom: true,
    browser: true,
    imports: `import '@aster-charts/react/all'\nimport '@aster-charts/react/vl/all'\nimport * as React from 'react'\nimport { flushSync } from 'react-dom'\nimport { createRoot } from 'react-dom/client'\nimport { Chart } from '@aster-charts/react'\nimport { vlCheckLoaded } from '@aster-charts/vl/internal'`,
    body: `
      const out = { loaded: vlCheckLoaded() }
      const host = document.createElement('div'); document.body.appendChild(host)
      flushSync(() => createRoot(host).render(React.createElement(React.Suspense, { fallback: React.createElement('i', { id: 'fb' }) }, React.createElement(Chart, { width: 300, height: 200, a11y: false, spec: ${lit(BAR_VL)} }))))
      out.first = host.querySelector('#fb') ? 'fallback' : /class="mark-rect/.test(host.innerHTML) ? 'chart' : 'nothing'
      return out`,
    check: (r) => [
      [r.loaded === true, 'the check is in its slot before any chart renders'],
      [r.first === 'chart', `no Vega-Lite chart waits: the first commit is the chart (${r.first})`],
    ],
    modules: (m) => VL_CHECK_MODULES.map((name) => {
      const outs = outputsWith(m, 'vl', name)
      return [outs.length > 0 && outs.some((o) => o.initial), `vl/${name}: in the bundle the entry loads up front`]
    }),
  },
]

// ---------------------------------------------------------------------------------------------------------------

/** Pretend every aster module is side-effect free: what a blanket `"sideEffects": false` tells the bundler. */
const blanketFalse = {
  name: 'blanket-side-effects-false',
  setup(b) {
    b.onResolve({ filter: /.*/ }, async (args) => {
      if (args.pluginData?.skip || args.kind === 'entry-point') return undefined
      const r = await b.resolve(args.path, { kind: args.kind, importer: args.importer, namespace: args.namespace, resolveDir: args.resolveDir, pluginData: { skip: true } })
      if (r.errors.length || !/[\\/]packages[\\/](core|react|vl)[\\/]dist[\\/]/.test(r.path)) return undefined
      return { path: r.path, sideEffects: false }
    })
  },
}

async function esbuildBuild(p, entry, out) {
  const result = await build({
    entryPoints: [entry],
    outdir: out,
    bundle: true,
    minify: true,
    treeShaking: true,
    format: 'esm',
    platform: 'node',
    // a pattern of a browser app resolves the `browser` export condition, as a browser build does (`@aster-charts/core/internal`)
    ...(p.browser ? { conditions: ['browser'] } : {}),
    splitting: !!p.split,
    // React is a peer dependency of the consumer's app, not part of what is being shaken.
    external: ['react', 'react-dom', 'react-dom/*', 'react/jsx-runtime'],
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'silent',
    metafile: true,
    plugins: BLANKET_FALSE ? [blanketFalse] : [],
  })
  return modulesOf(result.metafile)
}

/**
 * What the bundle is made of, from esbuild's metafile: `parsed` = every input the bundler read, `contributing` = the
 * inputs that put code in the output (bytesInOutput > 0). A pattern asserts on these, so "does not contain the canvas
 * renderer" is a statement about modules, not about a byte count that a refactor could move.
 */
function modulesOf(metafile) {
  const rel = (f) => f.replace(/\\/g, '/')
  const parsed = new Set(Object.keys(metafile.inputs).map(rel))
  const contributing = new Set()
  const outputs = []
  for (const [file, out] of Object.entries(metafile.outputs)) {
    const inputs = []
    for (const [f, info] of Object.entries(out.inputs)) if (info.bytesInOutput > 0) { contributing.add(rel(f)); inputs.push(rel(f)) }
    // (esbuild gives every chunk that a dynamic import() starts an entryPoint too; the app is the one built from app.mjs)
    outputs.push({ file: rel(file), entry: /app\.mjs$/.test(out.entryPoint ?? ''), inputs, static: out.imports.filter((i) => i.kind === 'import-statement').map((i) => rel(i.path)) })
  }
  // what loads up front: the app and every chunk it (transitively) imports with a static import - the rest is fetched on demand
  const initial = new Set()
  const visit = (f) => {
    if (initial.has(f)) return
    initial.add(f)
    for (const i of outputs.find((o) => o.file === f)?.static ?? []) visit(i)
  }
  for (const o of outputs) if (o.entry) visit(o.file)
  for (const o of outputs) o.initial = initial.has(o.file)
  return { parsed: [...parsed], contributing: [...contributing], outputs }
}

/** Dist modules of the three packages, by name: `dist('core', 'canvas')` matches packages/core/dist/canvas.js. */
const distRe = (pkg, name) => new RegExp(`packages/${pkg}/dist/${name}\\.js$`)
const hasModule = (list, pkg, name) => list.some((f) => distRe(pkg, name).test(f))
/** The output files (entry or chunk) in which a dist module contributes code. */
const outputsWith = (m, pkg, name) => m.outputs.filter((o) => hasModule(o.inputs, pkg, name))

async function viteBuild(p, entry, out) {  // (no module report: the metafile is esbuild's)
  if (BLANKET_FALSE) throw new Error('--blanket-false is an esbuild plugin; for vite edit the manifests instead')
  // the Vite of the repo's toolchain (vitest's own), as scripts/dev-warning-bundlers.test.mjs takes it: not whichever `vite@*` the
  // pnpm store happens to list last (a store can hold several, and a name sort is not a version sort)
  const vite = await import(pathToFileURL(createRequire(createRequire(join(ROOT, 'package.json')).resolve('vitest/package.json')).resolve('vite')).href)
  await vite.build({
    root: dirname(entry),
    configFile: false,
    logLevel: 'silent',
    define: { 'process.env.NODE_ENV': '"production"' },
    ssr: { noExternal: [/^@aster-charts\//], external: ['react', 'react-dom'], ...(p.browser ? { resolve: { conditions: ['browser', 'import', 'module', 'default'] } } : {}) },
    build: {
      ssr: entry,
      outDir: out,
      emptyOutDir: true,
      minify: 'oxc',
      target: 'esnext',
      rolldownOptions: { output: { format: 'es', entryFileNames: 'app.js' }, external: [/^react($|\/)/, /^react-dom($|\/)/] },
    },
  })
}

/** Strings only the development-only code holds (its warning and the global it registers origins under). */
const DEV_ONLY_MARKERS = ['were changed in place since the last render', '@aster-charts/row-origins']
/** Per pattern: the output files that carry development-only code (none, in a production bundle). */
const devOnlyFound = new Map()

async function bundle(p, dir) {
  const entry = join(dir, 'app.mjs')
  writeFileSync(entry, `${p.imports}\nexport default async function run(env) {${p.body}\n}\n`)
  const out = join(dir, 'out')
  let modules = null
  if (BUNDLER === 'vite') await viteBuild(p, entry, out)
  else modules = await esbuildBuild(p, entry, out)
  // Development-only code (the watch for rows changed in place: core's row-watch.ts, vl's registerRowOrigin) sits behind
  // `process.env.NODE_ENV !== 'production'`: a production bundle must not carry a byte of it, whichever pattern it is.
  devOnlyFound.set(p.name, readdirSync(out, { recursive: true }).filter((f) => String(f).endsWith('.js'))
    .filter((f) => DEV_ONLY_MARKERS.some((m) => readFileSync(join(out, String(f)), 'utf8').includes(m))).map(String))
  // Runner: optional jsdom globals, then the bundle, then one JSON line.
  const runner = join(dir, 'runner.mjs')
  writeFileSync(runner, `
${p.dom ? `import { JSDOM } from 'jsdom'
const dom = new JSDOM('<!doctype html><body></body>', { pretendToBeVisual: true, url: 'http://localhost/' })
for (const k of ['window', 'document', 'navigator', 'Node', 'Element', 'HTMLElement', 'SVGElement', 'Event', 'MouseEvent', 'MutationObserver', 'DOMParser', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame']) {
  Object.defineProperty(globalThis, k, { value: k === 'window' ? dom.window : dom.window[k], configurable: true, writable: true })
}
globalThis.IS_REACT_ACT_ENVIRONMENT = false
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
` : ''}${p.pre ?? ''}
const mod = await import(${JSON.stringify(pathToFileURL(join(out, 'app.js')).href)})
const result = await mod.default(JSON.parse(process.env.ASTER_SHAKE_ENV ?? '{}'))
process.stdout.write('\\n@@RESULT@@' + JSON.stringify(result) + '\\n')
process.exit(0)
`)
  return { runner, modules }
}

function runPattern(p, env) {
  const dir = join(TMP, p.name)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  return bundle(p, dir).then(({ runner, modules }) => new Promise((resolve) => {
    // async spawn: the parent's http server (core-load) must keep serving while the child runs
    const child = spawn(process.execPath, [runner], { env: { ...process.env, ASTER_SHAKE_ENV: JSON.stringify(env) } })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    const timer = setTimeout(() => child.kill('SIGKILL'), 90_000)
    child.on('close', (code) => {
      clearTimeout(timer)
      const m = /@@RESULT@@(.*)/.exec(stdout)
      if (!m) return resolve({ error: (stderr || stdout || `exit ${code}`).trim().split('\n').slice(-6).join('\n') })
      resolve({ result: JSON.parse(m[1]), modules })
    })
  }))
}

const server = createServer((req, res) => {
  res.setHeader('content-type', 'text/csv')
  res.end('a,b\n1,2\n4,5\n7,8\n')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const env = { url: `http://127.0.0.1:${server.address().port}/data.csv` }

if (only) {
  // A name that matches no pattern selected nothing and "all patterns passed": refuse it, like scripts/gates.mjs refuses an unknown gate.
  const known = new Set(PATTERNS.map((p) => p.name))
  const unknown = [...only].filter((n) => !known.has(n))
  if (only.size === 0 || unknown.length) {
    console.error(`[bundle-shaking] unknown pattern${unknown.length === 1 ? '' : 's'} for --only: ${unknown.length ? unknown.join(', ') : '(none given)'}; known: ${[...known].join(', ')}`)
    server.close()
    process.exit(2)
  }
}

rmSync(TMP, { recursive: true, force: true })
mkdirSync(TMP, { recursive: true })
let failures = 0
try {
  for (const p of PATTERNS) {
    if (only && !only.has(p.name)) continue
    let outcome
    try {
      outcome = await runPattern(p, env)
    } catch (e) {
      outcome = { error: `bundle failed: ${e.message}` }
    }
    if (outcome.error) {
      failures++
      console.log(`FAIL ${p.name.padEnd(20)} ${p.why}\n       ${outcome.error.replace(/\n/g, '\n       ')}`)
      continue
    }
    if (argv.includes('--verbose')) console.log(JSON.stringify(outcome.result).slice(0, 600))
    // `p.modules(m)`: assertions on what the bundle is made of (esbuild only; skipped under --bundler vite)
    if (argv.includes('--outputs') && outcome.modules?.outputs) for (const o of outcome.modules.outputs) console.log('  out', o.file, o.entry ? 'ENTRY' : '', o.inputs.filter((f) => /addon|transform-extra/.test(f)).join(','))
    const devOnly = devOnlyFound.get(p.name) ?? []
    const checks = [...p.check(outcome.result), ...(p.modules && outcome.modules ? p.modules(outcome.modules) : []),
      [devOnly.length === 0, `no development-only code in the production bundle (found in ${devOnly.join(', ')})`]]
    const bad = checks.filter(([ok]) => !ok).map(([, what]) => what)
    if (bad.length) {
      failures++
      console.log(`FAIL ${p.name.padEnd(20)} ${p.why}`)
      for (const b of bad) console.log(`       expected: ${b}`)
    } else {
      console.log(`ok   ${p.name.padEnd(20)} ${p.why}`)
    }
  }
} finally {
  server.close()
  rmSync(TMP, { recursive: true, force: true })
}
console.log(failures ? `\n[bundle-shaking] ${failures} pattern(s) FAILED${BLANKET_FALSE ? ' (under --blanket-false)' : ''}` : `\n[bundle-shaking] all patterns passed${BLANKET_FALSE ? ' (under --blanket-false: the check does not bite!)' : ''}`)
process.exit(failures ? 1 : 0)
