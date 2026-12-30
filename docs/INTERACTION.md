# Interaction

Interaction is expressed as React props and values, not an imperative view wrapper. The props below belong to
`<Chart>`; `<ChartStream>` and `<ChartWorkerStream>` accept the same ones (see "Streams").

## `<Chart>` or `<SvgChart>`

Everything below is `<Chart>`. `<SvgChart>` (`@aster-charts/react/lite`) takes the same props except `renderer`; the ones that
need hit testing or the signal event loop need the `interaction` capability, passed as a prop
(`<SvgChart spec={spec} interaction={interaction} />`, `interaction` from `@aster-charts/react/interaction`). API.md has the
full contract; in short:

| | `<Chart>` | `<SvgChart>` | `<SvgChart interaction={interaction}>` |
|---|---|---|---|
| pan / zoom (`panZoom`, `pan`, `zoom`, `view`, `onViewChange`, keyboard) | yes | yes | yes |
| interval brush (`onSelect`, `brush`) | yes | yes | yes |
| bound inputs (`signal.bind`), `setSignal`, `signalListeners` | yes | yes (as signal overrides) | yes |
| accessible tree, roving focus, legend toggling | yes | yes | yes |
| tooltips (`tooltip`, `renderTooltip`, `tooltipContainer`) | yes | compile error; reported at runtime | yes |
| point selection (`onPointSelect`, `selection`, `select`, `onSelectionChange`) | yes | compile error; reported at runtime | yes |
| `signal.on` event streams, `preventDefault` | yes | reported: the chart renders but does not respond | yes |
| `renderer="canvas"` | yes | compile error; renders SVG and reports | compile error; renders SVG and reports |

Pan/zoom, brushing and the keyboard contract do not use the hit index, so `<SvgChart>` keeps them. Choose `<SvgChart>`
when bundle size matters and the chart is static, zoomable or brushable; add `interaction` when it needs tooltips,
clicks on marks or `signal.on`; use `<Chart>` when you want all of it with no setup or need the canvas renderer.
Every interaction check in `packages/react/scripts/browser-interaction.mts` runs against `<Chart>` and
`<SvgChart interaction>` in real Chromium.

## Which scales `x` and `y` mean

`ViewDomain`, `SelectionInterval` (the `onSelect`/`brush` interval) and the interval of a `SelectValue` have two keys,
`x` and `y`. They mean **the horizontal and the vertical positional scale**, not scales literally named `x` and `y`.
The scales are derived from the spec by position (`positionalScales(spec)`, exported from `@aster-charts/react` with its
`PositionalScales` type, for the helpers that take `names`):

1. Candidates for the horizontal orientation, in order: the scales of axes with `orient` `bottom` or `top`, then the
   scales referenced by the mark channels `x`, `x2`, `xc` in any encode set. For the vertical orientation: axes with
   `orient` `left` or `right`, then the channels `y`, `y2`, `yc`. Axes and marks are collected from the root and from
   nested groups.
2. The **first** candidate whose definition is a continuous type wins: `linear`, `log`, `pow`, `sqrt`, `symlog`, `time`
   or `utc`. Band, point and ordinal scales have no pannable domain and are skipped.
3. An orientation with no such candidate falls back to a continuous scale literally named `x` (respectively `y`);
   otherwise that orientation is unset and pan, zoom and brushing do nothing on it.

Only scales declared at the **root** of the spec are interactive (they are the scales the evaluated scene exposes). With
several continuous scales in one orientation (dual axes) only the first is driven, because a `ViewDomain` carries one
domain per orientation. So a Vega tutorial spec with `xscale`/`yscale` pans and zooms like one with `x`/`y`.

## Selection

```tsx
import * as React from 'react'
import { Chart, type SelectValue, type SelectionInterval } from '@aster-charts/react'
import type { VgSpec } from '@aster-charts/core'

const spec: VgSpec = {
  width: 300,
  height: 200,
  data: [{ name: 'table' }],
  scales: [
    { name: 'xscale', type: 'linear', domain: { data: 'table', field: 'a' }, range: 'width' },
    { name: 'yscale', type: 'linear', domain: { data: 'table', field: 'b' }, range: 'height' },
  ],
  axes: [{ scale: 'xscale', orient: 'bottom' }, { scale: 'yscale', orient: 'left' }],
  marks: [{ type: 'symbol', from: { data: 'table' }, encode: { enter: { x: { scale: 'xscale', field: 'a' }, y: { scale: 'yscale', field: 'b' } } } }],
}
const rows = [{ a: 1, b: 3 }, { a: 2, b: 5 }, { a: 4, b: 1 }]

export function Selectable(): React.ReactElement {
  const [selection, setSelection] = React.useState<SelectValue | null>(null)
  const [last, setLast] = React.useState<SelectionInterval | null>(null)
  return (
    <Chart
      spec={spec}
      data={{ table: rows }}
      selection={selection}                 // controlled; omit it to keep the value internally
      onSelectionChange={setSelection}      // { type: 'interval', interval: { x?, y? } } | { type: 'point', datum } | null
      onSelect={setLast}                    // legacy interval callback: the dragged interval, null for a click
      onPointSelect={(datum) => { console.log(datum) }}   // click: the datum of the mark item under the pointer, null elsewhere
    />
  )
}
```

`SelectValue` is `{ type: 'interval'; interval: SelectionInterval } | { type: 'point'; datum: Record<string, unknown> | null }`;
`SelectionInterval` is `{ x?: [number, number]; y?: [number, number] }` in data coordinates of the positional scales
above (an orientation whose scale is not invertible is omitted).

- `selection` (alias `select`; `select` wins when both are given) is controlled when supplied; omit it and the chart
  keeps the value itself. `onSelectionChange` receives every change, including `null`. `brush` (a `SelectionInterval`)
  is the older controlled form of the persisted rectangle.
- A drag of at least 3 px brushes an interval (selection gestures are on when `selection`, `onSelectionChange`,
  `onSelect`, `onPointSelect` or `brush` is present); the rectangle is drawn
  and `onSelect(interval)` / `onSelectionChange({ type: 'interval', ... })` fire on release. A movement of less than
  3 px is a click: `onPointSelect(datum)` gets the datum under the pointer (or `null`), `onSelect(null)` fires, and
  `onSelectionChange({ type: 'point', datum })` fires when `onPointSelect` or `onSelectionChange` is present.
- A click resolves through the scene hit index (`pick`, vega's `event.item`: the topmost item that takes the pointer), so SVG
  and canvas behave identically. It selects that item's datum when it is an item of a mark (its row, or the `{}` vega gives a
  mark without `from`); a group item's box and a guide's part select nothing (`null`), and neither does a mark drawn under
  another item.
- `Escape` clears the selection (`onSelectionChange(null)`, `onSelect(null)`, `onPointSelect(null)`), from the chart
  container or from any focused accessibility node that does not handle the key itself.
- Keyboard selection: `Enter` or `Space` on a focused mark node selects that mark's datum the same way (see
  "Accessibility").

## Spec-driven selections (Vega-Lite `params`)

A Vega-Lite spec declares its own selections (`params: [{name: "brush", select: "interval"}]`, `bind`, `{param}`
conditions...). They are not the `selection` / `onSelectionChange` props above: those are `<Chart>`'s own gesture
state (the rectangle it draws, the datum it picked) and know nothing about the spec. A spec-driven selection lives
where Vega-Lite puts it, in the compiled Vega spec, and the chart exposes it the way Vega does:

- the selection's **signals**, which the event loop writes as the user interacts: `<name>` is the resolved selection
  (`vlSelectionResolve` of its store: `{ field: [values] }`, the interval's `[lo, hi]` per field, plus `vlPoint` for a
  point selection), `<name>_tuple` the last tuple, `<name>_<field>` / `<name>_x` the bound-input and brush signals.
  Read them with `signalListeners={{ brush: (name, value) => ... }}` or `onSignal`, write them with `signals` or
  `ChartHandle.setSignal` (a write runs the dependent updates as an event would);
- the selection's **store**, the dataset `<name>_store` (`view.data("brush_store")` in Vega): the event loop's
  `modify(...)` edits it, and the chart keeps the edited rows and hands them back to the evaluation as an input, so
  the scene after an interaction is the one a fresh chart with those rows computes. A signal whose `update` calls `modify(...)`
  edits the dataset as the view is built, before any event, as vega's first pulse does: a Vega-Lite 6.5 animation's frame is
  written so, and its first frame is in the store when the chart is first drawn (by every entry, `renderSpec` included). A dataset
  whose rows the host gives (the edited store handed back, among them) is the host's: that first edit is behind them. The ref has no `view.data()`
  equivalent: read the selection through its signals (`<name>` resolves the store), or, outside React, through
  `bindSceneSignals`' `onData` hook ([API.md](API.md)).

`selection`, `onSelectionChange`, `onSelect` and `onPointSelect` do not report a spec-driven selection and a spec-driven
selection does not read them. Do not enable both on one chart: the `selection*` / `onSelect` / `brush` gestures and a
spec's interval brush listen to the same drag.

What works, and how it differs from Vega, precisely:

- The interaction needs the signal event loop: `<Chart>`, or `<SvgChart interaction={interaction}>`. `nearest` also
  needs `import '@aster-charts/core/transforms'` (its voronoi cells). It works on both renderers: `renderer="canvas"` binds the
  same event loop (see [Signals](#signals)). `interactive={false}` binds none, so no spec selection reacts there. On `<ChartStream>` / `<ChartWorkerStream>` the edited store is not an input of the stream's
  evaluation (only signals and the view are), so a spec selection does not update the scene there.
- The state is the one Vega computes for the same input; `pnpm conformance:selections` drives the same native
  mouse, wheel and form-control input through vega-lite + Vega and through `@aster-charts/vl` + `<Chart>` and compares every
  signal, every store and the SVG after each step (point click, shift-toggle, hover, `nearest`, brush, move, wheel
  zoom, legend click, a click in the view's padding (vega leaves a point selection as it is there, though a click on an empty point of the plot clears it; so does Aster), `select` / `radio` / `range` / `checkbox` bindings, `bind: "scales"`, layered filters and lookups, and
  across concat, facet and repeat views: a brush filtering another view, a point selection linking two, a selection
  declared on the composition, a brush or a point per facet cell, bound scales shared by cells, a legend binding).
- A scale event (`{scale: "x"}`, which an unbound interval selection listens to so that its brush follows its
  scale) fires when the chart is bound to a scene whose scale differs from the previous one's.
- **A running view** ([Signals](#signals)): `<Chart>` continues its view across signal writes and data changes as Vega's does --
  an axis keeps the ticks it still shows in their order, and the view keeps its first autosize until `width`, `height` or
  `padding` change. **Deviation:** once the rows a mark is drawn from came or went (other than rows appended after the others),
  Vega's item order is its join's, which Aster cannot tell from the rows: from that write on, the chart renders as a NEW Vega view
  of the same state would. The selections gate holds this exactly and with no tolerance: a step passes when Aster equals Vega's
  retained render, or when it equals the render of a NEW Vega view initialised with the same signals and stores (and Vega's own
  retained render differs); those steps are counted against a ceiling (`--max-retained`, like `sweep-signals`).
- **Deviation:** `modify(name, ..., tuple)` / `remove` compare a tuple read back from `data()` by value, where Vega compares tuple
  identity ([Deviations from Vega](ARCHITECTURE.md#deviations-from-vega)).
- **Selections in concat, facet and repeat views** (linked brushing, a brush per facet cell, a selection declared on the
  composition and given to every unit below it) work as in Vega: a unit's signals belong to its group mark, a Vega group
  scope with one copy per view or cell. The event loop scopes them the way Vega does (see [Group scopes](#group-scopes)).
  What `@aster-charts/vl` refuses is listed in [packages/vl/README.md](../packages/vl/README.md#throws-not-supported).

### Group scopes

A group mark's `signals` (`SceneGroup.scopeSignals` on each group item of the scene) are a scope: each item has its own
copy, a facet cell's by its partition. The loop keeps the values events write under `<scope id>:<name>` in the signal
store (`onSignal` reports that key; the scope id is the group mark's name and place in the spec, plus the partition's
key), and hands them back to the next evaluation, which starts the scope's signals from them. What follows is Vega's own
and is checked against it (`pnpm conformance:signals`, the group-scope cases):

- a scope's signals shadow the enclosing scope's; `push: "outer"` makes a handler write the enclosing scope's signal;
- a selector string defaults to the `scope` source (`inScope(event.item)`: events whose item is in the scope's group);
  a group with no mark, axis, legend or title has no scope group, so `inScope` is false for every item;
- a scope's streams are the ones of the nearest enclosing scope that already listens to the same `source:type` (the
  view's, so a view-level handler and a scope's run in one dataflow run, the view's first), else its own; sibling
  scopes each have their own, and each stream is one DOM listener delivering as one dataflow run, in the order the
  streams were made. What an event changed is told to the host once, after all of them have run;
- `group()`, `group("cell")`, `x(group())`... resolve to the scope's group items; a picked group item that has a fill or
  a stroke (a facet cell, a nested view) is an event item where no mark inside is hit (and, as in vega, the item a tooltip
  shows, from the group's own `tooltip` encoding; never a data mark: `onPointSelect` does not report it); a facet cell's datum
  is a tuple that carries the partition's `count`, like Vega's facet aggregate;
- `scale()` in a scope's handlers sees the scales its group (and the groups around it) declare.

**Deviation:** Vega swallows the first firing of a `{signal}` handler that a scope declares on a signal of an enclosing
scope that never pulsed before; Aster fires it ([Deviations from Vega](ARCHITECTURE.md#deviations-from-vega)).

## Pan and zoom

`panZoom` enables both families; `pan` and `zoom` enable one each (`pan` + `zoom` is the same as `panZoom`).

| Gesture | Needs | Behaviour |
|---|---|---|
| wheel / trackpad | `zoom` | zoom x and y around the cursor by Vega-Lite's stretch `1.001 ^ (deltaY * 16 ^ deltaMode)` (a line-mode notch is sixteen pixels, a page 256; a modifier key changes nothing); a wheel with no `deltaY` (a horizontal scroll) is left to the page |
| two pointers | `zoom` | pinch zoom around the midpoint, both axes |
| drag | `pan` | pans (the data under the pointer when the drag started stays under it), unless a selection prop or callback is present: then a plain drag brushes, and shift-drag (or the middle button) pans |
| `←` `→` `↑` `↓` | `pan` | pan by 8% of the visible span (25% with Shift) |
| `+` `=` / `-` `_` | `zoom` | zoom in or out by a factor of 1.5 around the middle of the visible domain |
| `0` / `Home` | `pan` or `zoom` | reset the view |
| double-click | `pan` or `zoom` | reset the view |

The keys act when the chart container has focus (while pan or zoom is enabled the container is the chart's one Tab stop,
`tabIndex=0`; the accessibility nodes are then reached from it with `PageDown` / `PageUp`, see "Accessibility") and
when a continuous axis node is focused. A zoom-only chart does not pan with the keyboard or the
pointer, and a pan-only chart does not zoom with the wheel or `+`/`-`. Pointer gestures are handled on the container, so
marks, tooltips, `signal.on` events and bound inputs underneath keep receiving their own events; a gesture on a form
control or link is ignored.

Every gesture moves the domain in the space Vega-Lite's `bind: "scales"` moves it in (vega's `panLog`, `zoomPow`,
`panSymlog`...): a `log` scale pans and zooms in its logarithm (a negative domain mirrored), `pow` in its power, `symlog` in
`sign(x) * log1p(|x| / constant)`, and `linear`, `sqrt`, `time` and `utc` linearly (a time domain in milliseconds; Vega-Lite
moves `sqrt` with `panLinear` / `zoomLinear` too). A `log` axis never pans to a negative value. The view of a `time` / `utc`
scale, and a brushed interval on one, are numbers of milliseconds. `packages/conformance/src/react-panzoom-vs-vega.test.ts`
feeds the same events to a Vega-Lite chart in Vega and to `<Chart>` and compares the domains after each gesture, for every
continuous scale type.

```tsx
import * as React from 'react'
import { Chart, type ViewDomain } from '@aster-charts/react'
import type { VgSpec } from '@aster-charts/core'

const spec: VgSpec = {
  width: 300,
  height: 200,
  data: [{ name: 'table', values: [{ a: 1, b: 3 }, { a: 2, b: 5 }, { a: 40, b: 1 }] }],
  scales: [
    { name: 'xscale', type: 'linear', domain: { data: 'table', field: 'a' }, range: 'width' },
    { name: 'yscale', type: 'linear', domain: { data: 'table', field: 'b' }, range: 'height' },
  ],
  axes: [{ scale: 'xscale', orient: 'bottom' }, { scale: 'yscale', orient: 'left' }],
  marks: [{ type: 'symbol', from: { data: 'table' }, encode: { enter: { x: { scale: 'xscale', field: 'a' }, y: { scale: 'yscale', field: 'b' } } } }],
}

export function Zoomable(): React.ReactElement {
  const [view, setView] = React.useState<ViewDomain | null>({ x: [0, 10] })   // x only: y stays automatic
  return <Chart spec={spec} panZoom maxZoom={200} view={view} onViewChange={setView} />
}
```

`view` is a controlled `{ x?: [number, number], y?: [number, number] }` (or `null` for the full extent); omit it for an
uncontrolled view. `onViewChange` receives the normalized view: a view equal to the base domain on an axis drops that
axis, and `null` means fully reset. The engine passes the view to the scales as `domainRaw`, so axes, grids, legends
and marks recompute in one pass, on SVG and canvas. Wheel and pinch zooming is clamped: zooming out never goes beyond the base domain (the
data extent when not zoomed), and `maxZoom` (default 1000) bounds zooming in (the visible span, measured in the scale's
own space, cannot drop below the base span divided by `maxZoom`). The `+`/`-` keys step by a fixed factor and are not
clamped (so `maxZoom` does not stop them). `ChartHandle.getView()`, `setView(view)` and `resetView()` do the same imperatively.

While zoomed, the base domain is the one of an unzoomed evaluation of the same inputs (cached, so a pan frame costs no
extra evaluation).

## Signals

Spec `signal.on` streams are bound to the rendered SVG with vega's event-stream semantics (selectors, filters,
throttle, `consume`, mark-scoped streams such as `@name:click` and `symbol:click`; the full list is in [API.md](API.md#aster-chartscoresignals)).
Updating a signal calls `onSignal(name, value)` and `signalListeners[name](name, value)`, and the value is stored in an
external store consumed with `useSyncExternalStore`, so each event is one normal React state transition (no tearing
under concurrent rendering).

A mark's `hover` encode set works as in vega's view with `hover()` on (vega-embed's default for a Vega spec): the pointer
entering an item encodes it with `hover`, leaving it runs the mark's `update` set, so a channel only `hover` writes stays as
hover left it (vega's behaviour, not a reset). A hover that raises `zindex` paints the item over its mark's others. The
`exit` set is accepted as vega accepts it: an item whose row goes is encoded with it and leaves the scene, so nothing of it is
drawn (vega without a transition shows the same).

```tsx
import * as React from 'react'
import { Chart, type ChartHandle } from '@aster-charts/react'
import type { VgSpec } from '@aster-charts/core'

const spec: VgSpec = {
  width: 200,
  height: 60,
  signals: [{ name: 'w', value: 20 }],
  marks: [{ type: 'rect', encode: { update: { x: { value: 0 }, y: { value: 0 }, height: { value: 10 }, width: { signal: 'w' }, fill: { value: 'steelblue' } } } }],
}

export function Signals(): React.ReactElement {
  const ref = React.useRef<ChartHandle>(null)
  return (
    <>
      <Chart ref={ref} spec={spec} signals={{ w: 30 }} signalListeners={{ w: (name, value) => { console.log(name, value) } }} />
      <button onClick={() => ref.current?.setSignal('w', 90)}>widen</button>
    </>
  )
}
```

- `signals` sets signal values from props; event- and input-driven values take precedence and are overwritten whenever
  the prop changes. `ChartHandle.getSignals()` returns the current store.
- A signal with a `bind` (`range`, `select`, `checkbox`, `radio`, `color`, `number` or text) renders a form control
  (a `data-aster-binds` element) after the chart and writes through the same path.
- `ChartHandle.setSignal(name, value)` is portable. With the event loop bound (SVG or canvas) it runs the spec's dependent
  signal updates, as an event would. With `interactive={false}`, or on `<SvgChart>` without `interaction`, there is no event
  loop, so the value is applied as a signal override and the listeners are notified.
- The spec's DOM event streams are bound on both renderers (`interactive` not `false`). Which item an event is about is the
  renderer's, as in vega-scenegraph, and both resolve it through the scene hit index (`pick`):
  - SVG: an event is about the item under its point (the element the browser dispatched it to), except a `pointerout` /
    `mouseout` / `dragleave`, which is about the item the pointer leaves (under its last position over the svg).
  - Canvas (vega's canvas handler): there is no element per item, so an event is about the item the last `pointermove`
    picked, whatever its own position (a click, a wheel, a mouseup, a key). A `pointermove` that finds another item is also
    the `pointerout` and `mouseout` of the item it leaves (not of one that has left the scene) and the `pointerover` and
    `mouseover` of the one it enters; every `pointermove` is also a `mousemove` (a native mousemove is one more: a
    `mousemove` stream sees each mouse move twice, as on vega's canvas); leaving the canvas is the out of the hovered item.
    A `click` counts only on the item a button went down on. A touch is about the item its `touchstart` picked. Nothing is
    about an item: `event.item` is `null` (vega's canvas), where the SVG's is `undefined`. One native event handed over as several
    types runs each as a delivery of its own, in that order, before the event goes on to the page (so a `consume` in any of them
    stops it); the first that a stream listens to sees `event.vegaType` as its own type, the later ones as the last type the event
    is handed over as (`mousemove` for a pointermove), as vega queues them behind the first's run.
  The hovered item outlives the re-render a signal change makes: the new scene's item at the same place (the same mark, the
  same row, else the same position with the same values) stands for it; an item no longer in the scene is not left.
  `pnpm conformance:signals`, `conformance:selections` and `conformance:intersect` drive every case on both renderers against
  real vega's svg and canvas renderers.
- `denseMarks: 'auto'` stays off for a spec with `signal.on` streams, as a conservative default: the event loop is given
  the scene hit index (`pick`), which resolves `event.item` and its datum from the scene, not from per-item DOM nodes, and
  `denseMarks={true}` batches whatever the spec binds. Like vega's view, the chart calls `preventDefault()` on the events of its own surface that a stream listens to, except those
  `config.events.defaults` leaves alone (default `{allow: ['wheel']}`; `prevent` / `allow` lists or booleans as in vega, a `consume`d
  stream always prevents), so dragging a brush selects no text and a wheel still scrolls the page. The `preventDefault` prop is
  vega's `view.preventDefault()`: the verdict when the config names neither `prevent` nor `allow`;
  `config.events.view`, `.window`, `.selector` and `.timer` block listeners as vega's `permit` does (`false`, or the types
  listed), and `window` / selector sources are further confined by the host (`eventSources`; by default the window's pointer
  moves, ends and `resize`, no selector: see [LIMITS.md](LIMITS.md#interactive-charts-and-untrusted-specs-the-threat-model-of-the-event-loop));
  `logger` receives bind-time and run-time errors of the handlers.

### Handlers that re-encode an item (`encode: "<set>"`)

A handler `{events: "*:pointerover", encode: "hover"}` encodes the event's item again with the mark's own `hover` set, as vega
does (it is the update `encode(item(), "hover")`, so the signal's value becomes the item). What the set writes stays on the item
until the mark's `update` set runs on it again, which vega does when a signal or scale any of the mark's encode sets reads, or the
item's datum, changes: `update` then takes back the channels it writes (a `select` that enlarged `size` ends with a pan of the
scale) and leaves the others (a `hover` fill stays). A mark without the named set, or an event with no item, changes nothing.
The event loop records each request in the signal store it hands the host, under a symbol key, and the next evaluation applies
it: a host that copies the store keeps it (`{...signals}`), one that serialises it (JSON, a worker) drops it. Items are named by
their mark, group instance and row, so the binding needs the scene's picker (`pick`, which `<Chart>` passes; without one an item
read from the DOM is no scene item and asks nothing). The items of leaf marks are re-encoded; a group mark's own items are not.
Pinned against vega by `encode-handlers-vs-vega.test.ts`.

### A named mark's `on` triggers (`modify`, C73)

`on: [{trigger, modify, values}]` on a named mark runs as vega's does (vega-parser `parseTrigger`): the operator
`if(trigger, modify("<mark>", null, null, null, <modify>, <values>), 0)` runs when what it reads changes and, when the trigger
holds, sets each property of `values` on the mark's item `modify` names (an item of another mark, or no item, is left alone;
`modify()` of a mark takes `modify` and `values` only, `insert`, `remove` and `toggle` throw `Marks only support modify
triggers.`). The event loop records each write beside the encode requests, and the next evaluation applies them, before the mark's
transforms and sort: the mark's `update` set runs on a modified item again, so a write to a channel it writes is taken back at once;
any other channel (one only `enter` writes, `cursor`, a property no set knows: a `force` layout reads `fx` and `fy`) stays for as
long as the item has the datum it had when it was written. A trigger runs when what it reads changes, not when the view is built
(the mark's items are not there yet, as in vega), and a trigger that reads the mark's own `data('<mark>')` runs without end, as in
vega: hold the item in a signal. One operator per group item for a mark inside a group that declares signals. The items of leaf
marks take writes; a group mark's own items do not. Pinned against vega by `mark-triggers-vs-vega.test.ts`.

**A force layout that goes on** (`force-continued-vs-vega.test.ts`). vega's `force` transform keeps its simulation: a pulse runs it
again (alpha 1, its iterations, from the positions and velocities the nodes have) only when its parameters changed or `restart`
holds while the pulse changed something; a pin (`fx`, `fy`) alone moves nothing until a tick runs, and the first tick sets the node
to its pin. An evaluation that continues a view (`RuntimeInput.retainFrom`, which `<Chart>` passes) does the same over the nodes the
scene it continues had (same mark and data, `static` layout); without it the layout is made from the inputs, as the first run of
vega's is, and a pin is applied from the first tick. The rows a `link` force binds are the layout's own: a change of the link rows
alone does not run it again.

### Timers and animation

`timer` event streams (`{"type": "timer", "throttle": 16.7}`, `"timer{100}"`) run on a scheduler with d3-timer's schedule (the one
vega-view uses), so ticks fall on the same instants with the same `{timestamp, elapsed}` (`pnpm conformance:signals` drives
real vega and Aster on one fake browser clock and compares frames). The timers belong to the chart's host element (and to
the compiled chart: a different chart bound to the same host stops the previous one's), not to one rendered SVG: a re-bind
after each render keeps the schedule, and they stop when the chart unmounts, when the host element (or, for an `owner` that
is not an element, the element last bound) is removed from the document, when an element that was never shown has nothing
bound to it, or on `binding.release()` (vega's `view.finalize()`); nothing is left scheduled.
`bindSceneSignals` takes `owner` (the element the timers belong to; `<Chart>` passes its host) and `setTimerClock(clock | null)` from
`@aster-charts/core/signals` swaps the scheduler's clock (`{ now, setTimeout, clearTimeout, setInterval, clearInterval, requestFrame }`)
for a controlled one (tests, hosts that step frames themselves); `null` restores the host's globals, and it should only be
swapped while no timer is live. A Vega-Lite
animation (the `time` channel and its timer selection, see `packages/vl/README.md`) is a timer stream whose clock
signal feeds `modify` on the selection's store; the store and the other `modify` semantics are described above. With the
`transition` prop the chart tweens between the animation's frames instead of stepping ([ANIMATION.md](ANIMATION.md)); a
signal or a brush is never animated.

The selector form `timer:500` hands d3-timer the string `'500'`, and d3's `interval` then adds the delay to it as text: it ticks once
(and `event.elapsed` is a string), where `timer{500}` and `{"type": "timer", "throttle": 500}` tick every 500 ms. Aster does the
same, and as vega does the stream of a delay is the one the first of the spellings made.

**Order of evaluation.** What the signals hold after an event is decided by the order and the rules of `src/signal-propagation.ts`,
which model vega-dataflow's observable behaviour, not its classes: the signals, datasets, `{signal}` sources and `on` handlers of a
view are nodes of a graph, ordered by when they are made and pushed after what they read; an event is one propagation, which
runs each node at most once, a signal an event handler set is not re-evaluated but its dependents are, a handler of a signal
stream (`{"signal": "a"}`) follows its source and passes the change on only when it computes something other than last time
(or the entry says `force`), `setdata` reaches the nodes ordered after the dataset, and `modify` is a propagation of its own
after the one that asked for it. A cycle through streams (a game) settles as vega's does for that reason. Not modelled: which of
two handlers of ONE source vega's queue pops first (their ranks are equal; the order depends on everything else in the queue,
every mark that reads a signal included): Aster runs them in the order they were queued.

**A running view, and where it stops (C766).** Vega's view retains dataflow state from one run to the next: autosize runs once
and again only when width, height or padding change (vega-view `initializeResize`; `autosize.resize: true` runs it every time), so a
chart whose content outgrows the view keeps its first size; an axis joins its tick items by value, so the ticks it still shows
keep their order and new ones come after them; a mark joins its items by tuple, so items whose rows went are taken out and new ones
join after the others. Aster stays a pure function of its inputs: an evaluation given the scene it continues
(`RuntimeInput.retainFrom`; `createChartSession({ runningView: true })` passes its last scene, and `<Chart>`'s session is one) keeps
that scene's tick order, the categories an ordinal scale given no domain was asked for (a legend over it keeps its entries, as
vega's scale object does: C70) and, for `autosize` `pad`, its padding, exactly as vega's view does, and equals a fresh evaluation given the
same scene. **Deviation:** a mark's item order after its rows came or went is the join's history, which the rows do not tell:
such an evaluation, and every one that continues it, renders as a fresh view of its input (never a mix of the two renders). A fit
view (`fit`, `fit-x`, `fit-y`) is sized again on every evaluation, as a fresh view is. `evaluateChart` and `renderSpec` without
`retainFrom` are the first render of their input. The signals sweep
(`pnpm sweep-signals`, 166 cases) counts those cases as `retained` when Aster equals Vega's fresh render and Vega's
incremental render differs: 103 ok, 60 retained, 1 both-refused, 2 node-error, 0 differ, with a ceiling on `retained`
that can only be lowered (`scripts/gates.mjs`).

## Tooltips

`tooltip` shows what Vega with vega-tooltip shows: the hovered item's `tooltip` value, which is the mark's `tooltip`
encoding (Vega-Lite's `tooltip` channel, or `mark.tooltip`, with its titles and formats). An object is a `title` above a
`key: value` row per defined key (a nested object as JSON), an array is `[a, b]`, any other value is the text, and an item
without a value (or with `''`) shows no tooltip. To list a datum's fields, encode `tooltip: { signal: "datum" }` (Vega-Lite:
`mark: { tooltip: { content: "data" } }`). vega-tooltip's `image` key is not shown: a URL from the data would bypass the
chart's `urlPolicy`. The hovered item is the one vega's tooltip handler is called with: the topmost item that takes the
pointer, whatever it is (an item of a mark without `from`, whose datum is vega's `{}`; a group item with a fill or a stroke where
no mark inside it is hit; an axis, legend or title part the spec made `interactive`), with a line, an area or a trail resolved
to one of its items as vega resolves it (an area: the item nearest along it; a line: an item within its stroke width of the
pointer; a trail: within the item's size). An item drawn over another hides it, a mark with `interactive: false` does not, and
a falsy value (`''`, `0`, `false`) shows nothing, as vega hands it over as none. `renderTooltip(datum, { tooltip, item })`
replaces the content inside the chart's React tree and enables tooltips by itself; it is called for the hovered item when it
has a `tooltip` value or is an item of a mark that reads a dataset (its datum is the row; for an item whose only datum is
vega's generated `{}` it is called only with a `tooltip` value), and receives the item's `tooltip` value and the scene item,
so a host can restyle Vega's tooltip or build its own. Two differences from vega are deliberate ([ARCHITECTURE.md](ARCHITECTURE.md#deviations-from-vega)): a tooltip that reads a
signal a pointermove sets shows the value for that move (vega's shows the previous move's), and moving off the marks onto an axis
hides the tooltip on both renderers (vega's SVG keeps it there; its canvas hides it). The hovered item is resolved through the scene hit index on every
renderer (the SVG carries no per-item datum attribute, as vega's does not). Tooltips are off by default. In a browser build the hit index is loaded after the chart is drawn (a chart that binds the signal loop waits for it with the loop instead): a move in the moment before it arrives shows no tooltip, and the next move after it does ([ARCHITECTURE.md](ARCHITECTURE.md#deviations-from-vega)).

**Where the tooltip shows.** As vega-tooltip's: a `position: fixed` box (`data-testid="chart-tooltip"`, `pointer-events: none`)
rendered through a React portal into the document's body, or into the fullscreen element while one is shown, so an ancestor
that scrolls or clips (`overflow: auto`, `overflow: hidden`, a `max-height` box) neither cuts it off nor grows its scroll area.
It opens 10px right of and below the pointer's client point, and where the whole box would not fit in the viewport there, it
opens below-left, then above-right, then above-left of the pointer (above-left when it fits on no side), as vega-tooltip's
`anchor: 'cursor'` placement does; the viewport leaves out a classic scrollbar. It follows the pointer on a scrolled page and in a
scrolled box. Long values wrap inside the box (at most 240px wide plus its padding, and no wider than its containing block; a value with no spaces breaks anywhere), for
the default content and `renderTooltip`'s alike. The box is placed before the browser paints, and a move renders the tooltip once, not the chart, and forces no layout:
where its containing block is and the viewport are read at the start of each move (before the move patches anything, on the page
as the browser laid it out), its size when the browser has laid it out (a `ResizeObserver`: its first frame, hidden, and each new
size of its content), and a new size that moves it moves it in the same frame. Its width is its content's wherever it is placed
(`width: max-content`, at most `min(240px, 100% - 16px)`), so it is known before the box is placed. One layout differs from a box that
takes its width from where it lands: in a containing block narrower than 256px (in practice a transformed `tooltipContainer`), a piece of
content that cannot break and is wider than the block minus the box's padding keeps the box at the block's width, and the piece overflows
the box's background (a 220px element in a 200px block: a 200px box, where a box that grew to fit would be 236px and overflow the block
instead). Every other layout is the same. Nothing is rendered on the server: the
tooltip exists only after a hover. `tooltipContainer` chooses another place: an element to portal the box into (a modal
`<dialog>` or a popover, whose top layer covers the body; a shadow root, whose styles do not reach the body), or `null` for
inside the chart's own element. The box stays `position: fixed` and placed in the viewport; a transformed ancestor of the
container (it becomes the fixed box's containing block) is made up for when it translates, not when it scales or rotates.
`pnpm --filter @aster-charts/react test:browser` checks in Chromium, on `<Chart>` (SVG and canvas) and `<SvgChart interaction>`,
the scroll box and the clipping card, the viewport's edges, long values inside the box and the scrolled page and box.

## Cursor

The chart's container shows the mouse cursor Vega's view shows (`vega-view` `cursor.js`): the `cursor` channel of the item
under the pointer (a mark's `encode.update.cursor`, which is also how a Vega-Lite selection bound to a legend makes its
symbols, labels and entries `pointer`), or, when the spec has a signal named `cursor` (or the host passes one in `signals`),
that signal's value unless it is `'default'`. Moving off the items resets it; with nothing to show the container says
`cursor: default`, as Vega does. The cursor is React state rendered through the container's `style` (a re-render keeps it,
a pointermove over the same item renders nothing); a `style.cursor` of the host is shown where the chart says `default`.
Item cursors need hit testing (`<Chart>`, or `<SvgChart interaction={interaction}>`), on the SVG and the canvas renderer;
the `cursor` signal works in every variant. The view's own `encode.update.cursor` (a Vega-Lite `view: {cursor}`) is the cursor of the root group item, which the hit index holds like any other item: where the frame is painted (a fill, a `transparent` one too, or a stroke, along it) and nothing else is under the pointer, it is the item (C279). Not supported: `config.events.globalCursor` (Vega then writes `document.body`;
a chart does not style the page).

## Accessibility

The rendered SVG itself carries Vega's accessibility structure: axes, legends and titles are `role-axis` / `role-legend` / `role-title` containers with `role="graphics-symbol"`, `aria-roledescription` and a caption `aria-label`, data marks have their container and item labels (`aria: false` hides them), and the conformance gate compares this structure with real Vega's. The focusable overlay below is separate and shares the same captions.

The tree is scene-derived (`buildA11yTree`): one positioned focusable element per mark item (or one summary node per
mark that has more than `a11y.summaryThreshold` items, default 150), axis, legend, legend entry and title, with upstream-style captions,
`aria/description` channels, selected state, and continuous axes exposed as sliders. It is on by default; `a11y={false}`
removes it. `ariaLabel` labels the container.

A chart is **one Tab stop**, in every configuration. Without pan or zoom the nodes are a **roving tabindex** group:
exactly one node has `tabindex=0` (the last focused node, else the first), all the others `-1`; `Tab` enters the group at
that node and the next `Tab` leaves it. With `pan` or `zoom` the container is the stop (it owns the pan/zoom keys, and the
arrows would clash with the nodes' arrows), every node is `tabindex=-1`, and `PageDown` on the container moves focus to the
last focused node (else the first), `PageUp` to the last one. From there the keys below apply; `Tab` leaves the chart
(`Shift+Tab` returns to the container). A chart that is re-rendered, resized or given another spec keeps the focus it had:
a focused node that is gone moves the focus to the container (pan/zoom) or to the stop node, never to `<body>`; a click
elsewhere on the page is not undone. Inputs bound with `bind` are ordinary form controls and are Tab stops of their own.
Inside:

| Node | Keys |
|---|---|
| any node | `PageDown` / `PageUp` move to the next / previous node (wrapping). They exist because the arrows are taken by axis sliders |
| mark | `←` `↑` previous node, `→` `↓` next node, `Home` first, `End` last, `Enter` / `Space` select the datum (`onPointSelect`, `onSelect(null)`, `onSelectionChange({ type: 'point', datum })`; `aria-pressed` reflects the selection) |
| legend entry | `Enter` / `Space` hide or restore that series (`aria-pressed`); `←` `↑` previous, `→` `↓` next |
| legend, title | `←` `↑` previous node, `→` `↓` next node |
| continuous axis (slider) | with `pan` / `zoom` enabled: the arrows along that axis (`←` `→` on a horizontal axis, `↑` `↓` on a vertical one) pan only that axis, `+` `=` `-` `_` zoom only that axis, `0` / `Home` reset the view, Shift makes the pan steps larger. The other arrows are not handled by the slider and reach the chart container, which pans the other axis. Without pan or zoom the axis only answers to `PageUp` / `PageDown` |
| any node | `Escape` clears the selection (it is not handled by the nodes, so it reaches the container) |

Legend entries are keyboard toggles: shape/paint legends filter the matching SVG/canvas items without mutating the
session's cached scene.

## Streams

`<ChartStream>` and `<ChartWorkerStream>` render a stream's scene through the same `<Chart>` (DOM patcher, canvas
renderer, interaction, tooltips, accessibility tree), and these props work on them:

- `panZoom`, `pan`, `zoom`, `view`, `onViewChange`, `maxZoom` and the keyboard contract. The view is sent to the stream
  as `domainRaw` (a `null` entry clears it), so scales, marks and guides are recomputed inside the stream; resetting
  sends the clear. Appending rows does not discard the view, and does not discard rows the stream already holds.
- `signals`, `signalListeners`, `limits`, `textMetrics`, `urlPolicy`, selection, tooltip and `a11y` props. The ref of a
  stream component is the stream handle (`push`, `flush`, ...), not a `ChartHandle`, so there is no `setSignal` or
  `setView` there: drive them through `signals` and `view`.

```tsx
import * as React from 'react'
import { ChartStream, type ChartStreamHandle, type ViewDomain } from '@aster-charts/react'
import type { VgSpec } from '@aster-charts/core'

const spec: VgSpec = {
  width: 300,
  height: 200,
  data: [{ name: 't', values: [{ a: 1, b: 1 }, { a: 10, b: 5 }] }],
  scales: [
    { name: 'xscale', type: 'linear', domain: { data: 't', field: 'a' }, range: 'width' },
    { name: 'yscale', type: 'linear', domain: { data: 't', field: 'b' }, range: 'height' },
  ],
  axes: [{ scale: 'xscale', orient: 'bottom' }, { scale: 'yscale', orient: 'left' }],
  marks: [{ type: 'symbol', from: { data: 't' }, encode: { enter: { x: { scale: 'xscale', field: 'a' }, y: { scale: 'yscale', field: 'b' } } } }],
}

export function LiveZoom(): React.ReactElement {
  const ref = React.useRef<ChartStreamHandle>(null)
  const [view, setView] = React.useState<ViewDomain | null>(null)
  return (
    <>
      <button onClick={() => ref.current?.push({ append: { t: [{ a: 20, b: 8 }] } })}>add a row</button>
      <ChartStream ref={ref} spec={spec} panZoom view={view} onViewChange={setView} />
    </>
  )
}
```

Limits of the stream route: the unzoomed (base) domain of a stream-fed chart is taken from the stream's scene while the
view is reset; while the chart is zoomed it keeps the last unzoomed base extent, so rows appended during a zoom extend
the reset extent only after the view is reset. The positional-scale rule above (root-scope scales, first per
orientation) is the same. `<ChartStream>` has no `data` or `dataChanges` prop: use `push({ data })` or
`push({ append })`.
