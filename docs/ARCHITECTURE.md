# Aster Charts Architecture

> **Status.** This document describes the code as it is. The runtime owns its whole stack
> ([ADR 0001](adr/0001-own-the-engine.md)): `@aster-charts/core`, `@aster-charts/react` and `@aster-charts/vl` import
> nothing from `vega-*`, `d3-*` or `topojson-*` (`pnpm check:deps` checks the sources and the built
> `dist`); the real Vega and Vega-Lite packages are the test oracle only. Measured results (corpus
> counts, sweeps, bundle sizes, benchmark ratios) are not repeated here: they live in
> [TESTING.md](TESTING.md) and [PERFORMANCE.md](PERFORMANCE.md), each next to the command that produced it.
> [ROADMAP.md](ROADMAP.md) lists what is still open.

## Overview

Aster Charts reads a Vega or Vega-Lite spec and produces a scene graph, then SVG (a string, or a DOM patched in place) or canvas pixels, and runs the signal event loop that makes the chart interactive. It is three packages, with no dependency on `vega-*`, `d3-*` or `topojson-*`.

| Package | Entry points | What it is |
|---|---|---|
| `@aster-charts/vl` | `.` | `compile(vlSpec)`: Vega-Lite to Vega. It does not import `@aster-charts/core`. |
| `@aster-charts/core` | `.` (the barrel: compile, evaluate, SVG string), `/addons`, `/geo`, `/transforms`, `/load`, `/dom`, `/signals`, `/canvas`, `/hit`, `/transition`, `/png`, and `/internal`, `/internal/*` (the engine without its parts: what the React shells import, listed in `exports` but not an API a host should build on) | The engine. Heavy or optional parts are separate entries (see "Geo projections & the add-on boundary"). |
| `@aster-charts/react` | `.` (`<Chart>`, hooks, streams, workers), `/lite` (`<SvgChart>`), `/interaction`, `/png`, `/vl`, `/vl/all`, `/all`, `/ssr`, `/worker`, `/worker-entry` | The React bindings: one chart implementation (`ChartCore`) behind two shells. |

```mermaid
flowchart LR
  subgraph vl["@aster-charts/vl"]
    VLC["compile(vlSpec) to Vega"]
  end
  subgraph core["@aster-charts/core"]
    C0["@aster-charts/core<br/>compileChart, evaluateChart, renderSceneToSvg,<br/>renderSpec, createChartStream, limits"]
    LEAN["/internal, /internal/*<br/>the engine with its parts left out<br/>(internal)"]
    DOM["/dom<br/>createChartSession, patchSceneDom"]
    CAN["/canvas"]
    HIT["/hit"]
    SIG["/signals<br/>bindSceneSignals"]
    ADD["/addons<br/>specNeeds, loadAddonsFor"]
    GEO["/geo"]
    TRX["/transforms"]
    LOAD["/load<br/>loadSpecData"]
    PNG["/png<br/>renderSceneToPng"]
    TRN["/transition"]
  end
  subgraph react["@aster-charts/react"]
    R0["@aster-charts/react<br/>Chart, useChart, ChartStream, hydrateChart"]
    LITE["/lite<br/>SvgChart"]
    INT["/interaction<br/>interaction capability"]
    PNGR["/png<br/>png capability"]
    ALL["/all"]
    RVL["/vl<br/>registers the compiler"]
    SSR["/ssr"]
    WK["/worker, /worker-entry,<br/>useChartWorkerStream, ChartWorkerStream"]
  end
  R0 --> LEAN
  LITE --> LEAN
  R0 --> DOM
  R0 -. "ssr.ts, session.ts" .-> C0
  WK --> C0 & ADD
  R0 -. "browser build: on demand" .-> CAN & SIG
  R0 -. "transitions: on demand" .-> TRN
  R0 -. "urlLoad, useSpecData: on demand" .-> LOAD
  INT --> HIT
  INT -. "browser build: on demand" .-> SIG
  LITE -. "interaction prop" .-> INT
  LITE -. "png prop" .-> PNGR
  R0 -. "getPng: dynamic import on first call" .-> PNG
  PNGR -. "dynamic import on first call" .-> PNG
  PNG --> CAN
  ALL --> LEAN
  RVL --> VLC
  ADD -. "dynamic import on demand" .-> GEO & TRX & LOAD
```

*Package map. Solid arrows are static imports, dotted ones are dynamic imports or injected values. The shells (`<Chart>`, `<SvgChart>`) import `@aster-charts/core/internal`, the engine with the slots of its parts left empty; in a browser build the canvas renderer, the hit index and the signal loop are separate chunks fetched on demand (`canvas-deferred.ts`, `hit-deferred.ts`, `signals-deferred.ts`; the hit index's loader is carried by the `interaction` capability `<Chart>` carries). `<SvgChart>` imports none of them and receives the interaction capability only through its `interaction` prop, and the PNG export only through its `png` prop. `core/dom` is imported by `session.ts` and `ssr.ts` alone, `core/addons` by the worker modules alone, and the barrel `@aster-charts/core` as a value by `ssr.ts`, `worker-impl.ts`, `producerQueue.ts` and `useChartWorkerStream.ts`: the worker shells (`<ChartWorkerStream>`, `useChartWorkerStream`) carry the whole synchronous engine, `<ChartStream>` does not (C82). `scripts/docs-claims.test.mjs` checks the entry lists of this section against the `exports` maps.*

**The render lifecycle** of a `<Chart>`: read what the spec needs (`specNeeds`: the add-ons, and in a browser build the parts of the engine) and suspend until they are loaded, evaluate the spec in a chart session, write the output (full SVG on the first commit, a patch afterwards, or a canvas paint), then bind the signal event loop, whose signal and data changes feed the next evaluation. The sequence is drawn under "ChartCore and the two shells".

**Where to look**

| You want | Section |
|---|---|
| The three stages from spec to SVG | "Pipeline Overview" |
| Why an update equals a from-scratch evaluation, and where the state lives | "Incremental evaluation" |
| How SVG, the DOM patcher, canvas and hit testing share code | "Renderers, the DOM patcher and hit testing" |
| How expressions are parsed, refused and run | "Expression Engine" |
| What `@aster-charts/core/geo`, `/transforms` and `/load` register, and how they load | "Geo projections & the add-on boundary" |
| How `<Chart>` and `<SvgChart>` share one implementation | "ChartCore and the two shells" |
| Which files have import-time effects | "Side effects and tree-shaking" |
| Scales, transforms, SVG output and guides | "Scales", "Transforms", "Rendering" |
| How the oracle checks all of it | "Conformance" |
| Where Aster deliberately differs from Vega | "Deviations from Vega" (a reference table) |

The reference tables are the add-on table (under "Geo projections & the add-on boundary"), the side-effects table, and "Deviations from Vega"; the other sections explain how and why.

## Pipeline Overview

The rendering pipeline transforms a Vega (or Vega-Lite) spec into an SVG string through three stages:

```
VgSpec (JSON)
  ──compileChart──►  CompiledChart IR   ──evaluateChart──►  SceneRoot   ──renderSceneToSvg──►  SVG string
                    (packages/core/src/                   (packages/core/src/
                     compiler.ts)                           runtime.ts)
```

1. **compileChart** (`packages/core/src/compiler.ts`) consumes a Vega spec (`VgSpec`, an open record) and produces a `CompiledChart` IR containing typed arrays of data definitions, scale definitions, data transforms, mark definitions, axes, and legends.
2. **evaluateChart** (`packages/core/src/runtime.ts`) resolves the IR against `RuntimeInput` (data rows, width/height, signals). It resolves data, applies `CompiledTransform` operators eagerly, builds scale functions, and constructs a `SceneRoot` with `SceneGroup` / `SceneItem` nodes.
3. **renderSceneToSvg** (`packages/core/src/render.ts`) walks the `SceneRoot` tree recursively, dispatching on `marktype` (group, line, area, symbol, rect, rule, text, path, arc, shape, trail, image, geoshape) to emit SVG elements.

The scene shapes (`SceneRoot`, `SceneGroup`, `SceneItem`, `SceneNode`) are defined in `packages/core/src/types.ts` and intentionally mirror `vega-scenegraph`'s JSON structure so the conformance oracle (real Vega, rendered headless) can be compared structurally.

Vega-Lite input is a separate step in front of this pipeline: `@aster-charts/vl`'s `compile(vlSpec)` emits a Vega spec, which then follows the three stages above. `<Chart>` does this through the opt-in `@aster-charts/react/vl` add-on; `renderSpec` takes Vega only.

Public API:

```ts
import { renderSpec, compileChart, evaluateChart, renderSceneToSvg,
         compileExpr, buildScale, applyTransforms } from '@aster-charts/core'
```

## Incremental evaluation

**Guarantee.** For any spec and any sequence of updates (value changes that grow or shrink a domain, row inserts/removes/reorders, length changes, signal and size changes, `changedDatasets`, `dataChanges`, `dataPulse`, session `evaluate`/`change`), the scene an incremental or streamed update produces deep-equals `evaluateChart(compileChart(spec), input)` built from scratch at that step (a running-view session's input includes the scene it continues, `retainFrom`: see "Deviations from Vega"). This is a correctness guarantee, not a best-effort optimisation. **The numbers an `identifier` step gives are the running view's** (vega's id counter is the view's and a row keeps its id as the data changes: see "Deviations from Vega"), so a fresh evaluation numbers the same rows otherwise: the oracle compares them as identities (the rows the incremental scene gave one id are the rows the fresh scene gave one id) and pins what the numbers are against vega (`identifier-order-vs-vega.test.ts`, `identifier-pulse.test.ts`). **Two kinds of scenario cannot be compared with a freshly compiled chart at all**, and are compared with a chart of their own carried through the same states (the oracle's `historyBound`): a store of `_vgsid_` ids (the host's ids are the running view's numbers, which a fresh view reads as other rows) and an `identifier` that overwrites a field the rows carry (an edited row keeps the value it has). The oracle, `packages/core/src/incremental-oracle.test.ts` (generators and harness: `incremental-oracle.testlib.ts`; its own checks, each of which breaks what it watches: `incremental-oracle-bites.test.ts`), runs every pipeline in turn in every family of scenarios and a relational layer (a mark drawn from a mark, per-item encodes, a leaf mark reading another dataset from a group item, enter + update, hover, keys, fitted projections, large signal arrays, init-dependent signals, published signals, every scale type and mark type, layout, guide encode), compares every step with a freshly compiled chart -- the scene, the datasets of the scene, the SVG, and every scene returned earlier, read again -- and holds the sweep to floors on what the scenarios that ran contained (`ASTER_ORACLE_SEEDS=2000 pnpm vitest run packages/core/src/incremental-oracle.test.ts` for a long sweep; a failure prints the seed and a shrunk step list).

**State model.**

- The compiled IR (`CompiledChart`) is immutable. `evaluateChart` never writes it: derived signal values, resolved multi-dataset scale domains and the `category` range are per-evaluation (or resolved once at compile time).
- Everything an evaluation remembers lives in one `IncrementalState` per compiled chart (`runtime.ts`): the previous final scales (plus their min/max or value census), each dataset pipeline's per-step outputs and indexes, and the previous top-level mark groups keyed by compiled-mark identity.
- An evaluation reads the committed state and builds a fresh draft. The draft becomes the committed state exactly once, after the evaluation succeeds (`evaluateChart`) or after the session's limit checks pass (`evaluateChartPending(...).commit()`). The few fast paths that update a structure in place for O(changed) cost first *claim* it, which flags the committed state stale: an evaluation that dies before committing can never leave a half-updated state behind (the next evaluation re-derives from scratch). The mark-items append (`markItemsOf`) claims the items array too, and until the group before is superseded (`supersedeItems`) any throw in that mark -- an encode, the URL policy, a transform, a sort, a bound -- undoes the write (`evaluateMarkItems`), so the scene returned before never holds items it did not have.
- **Identity is never content.** An array the engine hands out can be advanced in place later (a pulse after a claim, a mark's items on an append), so no reuse compares an engine array by `===`. `content-stamp.ts` gives each written structure a version, bumped at those two write gates; a record holds a *pin* (the array and its version, `pin`/`samePin`) and a reuse is taken only for the very array, unwritten since. Records compared element by element (a mark drawn from another mark's items) hold a copy. `valueKey` keys a value past its 512-value text budget by a hash of all its content, except a published dataset array, which it keys by its stamp. `incremental-shapes.test.ts` checks, after every generated update, that every array a scene publishes whose stamp did not move holds what it held.
- A claim is by identity: the structures a fast path writes (a dataset's state, its steps' rows and step state, a domain census) go into the evaluation's `claimed` set, and a fast path that finds one of its structures there runs from scratch instead. Two states can hold the same structure (kept steps are shared, not copied), so a structure is updated in place at most once per evaluation, whichever state it was reached through.
- A view that fits its viewport (`autosize` fit / fit-x / fit-y, and a view sized by a measured container) makes two passes: the first at the viewport finds the overflow, the second builds the content at the viewport less it. The committed state is the second pass's, and it carries the first pass's draft (`fitFirst`). The next evaluation makes its first pass from `fitFirst` and its second from the committed state, each told what changed, so both passes are incremental against a pass of the same size. When the fitted size moved, the second pass finds a state of another size: its fingerprints differ and it re-derives what reads the size, as any resize does. A first pass with nothing of its own to start from (the evaluation before made one pass, or its first pass logged an error) starts from the committed state, as the second does. A view with an injected `random` source and a dataset that may draw from it is the one exception: its first pass keeps starting from the committed state, because the engine's pulse path draws without a tape, so which pass takes a pulse decides which numbers the source hands out. Keeping both passes' state costs memory: a fit view retains the first pass's scene items as well as the second's. The view's id counter is always the committed state's. Pinned by `fit-incremental.test.ts` and the container scenario of `incremental-oracle.test.ts`.
- Reuse is keyed by what a result actually depends on: the evaluation context (signals incl. `width`/`height`, `domainRaw`, the text measurer in force -- the one given with the input or the one set for every chart --, the default locale and the time zone, the expression registry; typed and structural, so an unchanged `[0, width]` derived signal is unchanged), every dataset the unit reads (closed over `source` chains, `lookup.from`, `data()`/`indata()` expressions, and the projections it names: a fitted projection reads the datasets and signals its `fit` reads, `projectionDepsOf`), and each scale it reads (by object identity).
- **What vega's tuples carry from run to run** (`tuple-history.ts`, `historyRun` in `runtime.ts`). An evaluation is a function of its inputs except where vega's is not: in vega a dataset's tuples are objects its transforms write onto, a transform runs again only when a signal it reads was set or a field it reads was written earlier in the same run, and one that does not run leaves what it and the steps after it wrote. A pipeline in which a step reads a field that step or a later one writes (vega/reorderable-matrix: `score` reads the `order` the `window` after it writes) shows that. For such a pipeline, every step one vega runs over the tuples it keeps (formula, bin, timeunit, window, joinaggregate, lookup, stack, pie, dotbin, linkpath, voronoi, collect, extent, identifier), an evaluation over the same tuples (the same array, rows the session found equal, or for a dataset derived by `source` rows standing for the same tuples) starts from the rows the committed evaluation left and runs exactly the steps vega would run again (`rerunsOf`, read from vega's dataflow: a signal it reads set to another value -- by reference, as vega's `Operator.set`, the same tuple counting as the same whichever of its copies it is --; for a formula, bin, timeunit, window, joinaggregate or lookup a field it reads modified before it in the run; for a stack, pie, dotbin, linkpath, voronoi, collect or extent anything run before it; never an identifier or an `initonly` formula); ties of a sort fall to the order the tuples were made in. A derived dataset whose steps write gets tuples of its own from vega's `Relay`, which, when its source modified anything, copies every field of the source tuple onto them and marks them all modified. New or changed rows start afresh, as vega's `view.data` does. A session re-evaluates such a chart when a signal is given another object of equal content (vega takes it for a change), which it otherwise answers from its no-op cache. `tuple-history-vs-vega.test.ts` drives the matrix and a generated family of drag-to-reorder specs through both event loops with the same events; `tuple-history-types-vs-vega.test.ts` every step type above, top level and derived, against vega's signal runs.
- A change hint (`dataChanges`, `dataPulse`, `changedDatasets`) is checked before anything runs (`checkHints`) and a host pulse is taken only relative to the rows the reused state was given (`hostPulse`): one compiled chart may be evaluated by several callers with data of their own.
- Mark groups are matched to the previous scene by compiled-mark identity, never by source dataset or name. A top-level group mark is kept whole when nothing its subtree reads changed (see "Kept group marks, channels and marks drawn from marks"); otherwise it is made again, the leaf marks inside its items are matched by instance (see "Marks inside group items"), and what the evaluation makes the same as before is the node it made before (`shareContent`).
- **Signal-scoped reuse.** A top-level scale and a top-level leaf mark are keyed by the signals they read, not by every signal, so a signal that changes keeps everything that does not read it (a Vega-Lite `time` animation's clock ticks without re-encoding its marks).
  - **What a result reads.** Its key (`readsKey` in `runtime.ts`) holds the values of every name its definition mentions (every identifier in every string of the scale or mark, expression or not, read as the expression lexer reads it: an escaped name is the name it stands for, a name past ASCII is whole -- `namesIn` in `step-reuse.ts`, `lexedText` in `expr-text.ts`; a superset of the signals it reads, since an expression reads a signal by its name and the expression functions are never handed the signals), the view's `width` / `height` / `padding` / `autosize` / `background` and the view's size (read without being named: `range: "width"`, `{field: {group: "width"}}`), the inputs of the context fingerprint (`domainRaw`, the text measurer in force, container size), the registered expression functions, and for an image or a link the URL policy.
  - **What reads every signal.** These keep the whole context fingerprint, as every result did before: a mark with transforms (a `label` reads other marks, a word cloud may draw (a `force` never reads the injected source, ADR 0006: it draws from its own fixed stream), a geo transform reads a projection), a mark that reads the items of another mark or a dataset's hierarchy (`treePath`, `treeAncestors`), a scale or mark that calls `now`, `random`, the window or a geo function, or names a projection, and a scale whose parameters read a dataset, a hierarchy or a scale from an expression.
  - **Datasets a mark reads by name.** A mark whose expressions read datasets by the names they spell out (a selection test, `vlSelectionTest("brush_store", datum)`; `data`, `indata` and the other selection functions: the expression compiler refuses any first argument but a string literal, as vega's does) is keyed by the signals it names and by those datasets' rows (`datasetKey`: their content up to what a fingerprint takes in, 512 values; past it the array's content stamp, when the caller tells every change and did not name the dataset as changed; otherwise a key equal to no other). A brush's or a hover's points are kept while the store's rows and the signals they name are as they were, and run a pulse like any other mark.
  - **The datasets it reads.** When the signals changed, a dataset a result reads may have changed with them, though no caller said so. A scale is kept only when every dataset it names is the very array of the evaluation before (`sameRows`: a dataset re-derived since is a new array; a kept step, a kept copy and the host's own array are the same). A mark is kept when the datasets it names are, or when its `from` rows are equal, row by row and field by field, to the rows its items were made from (`sameData` against each item's `datum`, which is a copy made when it was encoded): a filter that runs again and keeps the same rows keeps the mark.
  - **When.** Only when the caller says what changed or follows the session's contract (`DataStability`: an array it gave before holds the rows it held), under `limits` only for a scale or a top-level mark made whole under the same limits, which is charged what making it charged (`IncrementalState.charges`, [LIMITS.md](LIMITS.md#kept-results-under-limits)), and only in a pass where nothing failed so far (a dataset or a scale that throws stops vega's run before the marks). With the whole context unchanged, the rule is the one before: a dataset the caller did not name is unchanged.
  - **Builds of a dataset kept between rounds and passes.** A pass builds its datasets again once the signals that read data resolve (`prepareChartCtx`: every Vega-Lite selection has one, `vlSelectionResolve`), and a view that fits its viewport makes a second pass. A dataset with transforms whose input arrays are the same and whose steps read the same (`pipelineKey`: every step's keys, its signals and the datasets it reads by name) is the build the round, or the pass, before made (`keptBuild`): its rows, the numbers its `identifier`s drew (the view's id counter is set where that build left it, and the build is kept only from where it started), the signals its steps published, and its pulse -- handed to another pass only when that pass's items were made from the same state of the evaluation before (`BuiltDataset.base`). A dataset with no transforms keeps the copy the round or pass before made of the same arrays. A Vega-Lite point selection's dataset (an `identifier` step) is therefore the array it was across a signal change, and the scales over it are kept. Not under `limits` (each round's rows count against them, as when it ran), not for a step that draws, and not in a view with an injected `random` source and a dataset that may draw (which build takes a pulse decides which numbers the source hands out).
  - **A pulse with a signal change.** A dataset runs a pulse through its steps when they read what they read when its state was made (its `pipelineKey`), whichever other signals changed; it used to need the whole context unchanged. A scale whose key is unchanged advances its census over the pulse, and a mark whose key is unchanged splices its items, so a row appended while a hover moves encodes one item. After a pulse, the state records what each step read (unless a step publishes a signal), so a later evaluation that is not driven by a pulse keeps the steps. A filter whose expression reads a scale, or a dataset the update changed (`length(data("t"))` over its own source, a selection's store edited with the rows), judges every row again: its verdict on a row is not the row's alone.
  - **What stays conservative.** Group marks nested in a view with a `layout` (concat cells, a Vega-Lite facet's cells), group marks whose subtree declares signals, may draw random numbers or runs `identifier`, `force`, `stratify`, `nest` or `label` (the leaf marks inside group items are kept as "Marks inside group items" says, guides as "Guides" says, and unchanged nodes are shared); a scale with a `{signal}` domain or range that reads a dataset or a scale; a mark with transforms; a dataset with a step outside `step-reuse.ts`'s list (lookup, geo, hierarchy, label, force, ...), whose builds are run again in every round and whose pulse needs the whole context unchanged. An ordinal scale that adds the categories it is asked for to its domain (`domainImplicit`, a `domainRaw`, or no domain) is made again on every evaluation, and so are the marks that read it. A mark that lays out nodes with a `force` that has a `link` force, and every mark drawn from or reading that force's link dataset, is made again on every evaluation (`forceBound`): each run of the force rewrites the link rows. A scale is not kept under `limits` for its settings alone (see "Discrete scales over changing rows").
  - **Pinned by.** `signal-reuse.test.ts` (fresh equality and the reuse itself, by identity and by the items encoded, per kind of read; scopes, facets, guides, a fit view, failures), `selection-reuse.test.ts` (point selections over numbered rows, selection tests, kept builds, the id counter, pulses with a signal change, escaped names, limits, drawing steps), `packages/conformance/test/vl-signal-reuse.test.ts` and `vl-selection-reuse.test.ts` (a Vega-Lite `time` animation, a point selection also in a container-fit view, an interval brush, a legend-bound selection, a brush filtering a concat view and a point selection in a facet, end to end), besides the oracle and the incremental differential.
- **Marks inside group items.** A leaf mark inside a group item (a facet's cell, a concat's view, a line per category, a group per row of a dataset) is recorded by its instance: the marks and the keys of the group items above it (`GuideScope.keyPath`: a facet's partition key, a row's index), not their order (`evaluateInstanceMark`).
  - **Kept.** The evaluation after keeps it when its key (`markKeyOf` in the item's scope, over the names it mentions: a facet's partition is a dataset of the scope, not a mark's name, `readsAllDataInScope`), the scales it reads, the other datasets it names or reads by name (as arrays), and the item's box (and, for a mark with a `{group}` or `{parent}` field reference, the item's datum, `parent` and encode, by value) are as they were, and its rows are equal, by value, to the data its items were made from (`diffRows` over the items' `datum`, in row order: a sorted mark keeps its row order apart, `ROW_ITEMS`).
  - **Spliced.** Rows that differ where they are (an append, an edit, a removal, a move) splice its items: the rows the diff pairs keep their items, the others are encoded, into a new array (the items before are never written).
  - **Made again.** A mark with transforms, one bound to a force's links, one that reads datasets from an expression whose name it computes, a pass that failed or was cut, and an evaluation under `limits`. A leaf with no `from`, or whose `from` is not a dataset of its scope, is not attempted at all (`evaluateInstanceMark` makes it as a mark of the view). Unlike every reuse above it, this one needs no description of what changed: it compares the rows with the data its items were made from.
  - **Shared nodes.** Once the view is laid out, every item of a group mark in its content, and every node inside one, that is the same, by value over every own property, as the node at its place in the content the pass before made is that node (`shareContent`, `sameNode`; a leaf mark's group only by identity): an unchanged cell keeps its identity with its guides and title, and a changed cell keeps those of its children that did not change. The view's own guides and title are not compared node by node (a chart with no group mark would pay for it on every evaluation): they are kept as a record, by `keptGuide` (see "Guides" below), and a guide that is made again is a new group.
  - **Cost.** Each kept or spliced mark compares its rows with its items' data: O(rows) per evaluation, instead of encoding them.
  - **Pinned by.** `group-reuse.test.ts` (four kinds of group × the kinds of change: the fresh scene, items and cells kept, items encoded; each read a kept mark depends on, one at a time) and the facet, concat and line charts of `vl-discrete-scale-reuse.test.ts`.
- **Discrete scales over changing rows.** A scale whose key is unchanged (`stamp` in `buildScales`) is kept over changed rows by one of three routes, and made again otherwise:
  - **Nothing it names changed.** Every dataset the scale names (its domain's and its range's) is unaffected, and it reads no dataset or scale from an expression (`scaleReadsOf`).
  - **A census.** A scale of one dataset's field that names no other dataset advances a census over the pulse of that dataset: the min/max of a continuous domain (`advanceContCensus`), or, for a band, point or ordinal domain unsorted or sorted by key (`sortReadsCategoriesOnly`), where each category, told apart by its text as the domain tells them, first appears (`advanceDiscCensus`). A discrete census advances over a pulse that keeps every row's index (rows edited in place, rows appended, also after a filter, which publishes an append as an append) in O(changed + appended): the domain is unchanged when no category appears or goes and no category's first row moves or changes value. It stores one value per row and one index per category.
  - **Its settings.** Otherwise (a pulse with an index mapping, a sort by count or by an aggregate, several fields or datasets, a domain or range from an expression, `domainRaw`) the settings the scale is made from are read again, as a fresh build reads them (`scaleSettings` in `scales.ts`), and the scale of the evaluation before is kept when they are the same (`sameSettings` in `scales.ts`: the same keys in the same order, `Object.is` leaves, so `0` and `-0` and two Dates of one instant differ). A band, point or ordinal scale under a `domainRaw` leaves its data's domain out of the comparison: the override is its domain. This costs the domain's O(n) scan, which a scale made again also costs, and spares the marks that read it.
  - Kept, the scale is the same object, so a mark that reads it splices the items of its rows' pulse. Not under `limits` for its settings (a scale made again is checked against ceilings the limits may no longer raise), and never for an ordinal scale that grows on lookup.
  - **Pinned by.** `discrete-scale-reuse.test.ts` (six scale kinds × seven pipelines × ten sorts × the kinds of change, and domains of several fields, datasets and a literal: every step is a fresh evaluation's scene and scale, and the scale is kept exactly when a fresh evaluation's scale is unchanged), `packages/conformance/test/vl-discrete-scale-reuse.test.ts` (Vega-Lite charts end to end, and a stream's appends), `ChartStream.test.tsx`, and the row changes of `pnpm conformance:diff` over the corpus.

```mermaid
stateDiagram-v2
  [*] --> Empty: chart compiled
  Empty --> Committed: an evaluation commits its draft
  Committed --> Committed: an evaluation commits its draft (replaces the state)
  Committed --> Stale: a fast path claims a structure for an in-place update
  Committed --> Stale: commit() of an evaluation that logged a recovered error (its draft is dropped)
  Stale --> Committed: the next evaluation re-derives from scratch and commits its draft
```

*The committed state of one compiled chart. An evaluation reads it only while it is `Committed`; from `Empty` and `Stale` it starts from nothing. A draft belongs to one evaluation and is not a state of the chart: an evaluation that throws before it claims anything leaves `Committed` as it was.*

**Kept group marks, channels and marks drawn from marks.** Three reuses beyond a kept leaf mark (`runtime.ts`); each is pinned
by a test that plants the input it reads and must miss (`group-mark-keep.test.ts`, `channel-reuse.test.ts`), and by the signal
phase of the incremental-diff gate.

- **A top-level group mark** (`keptGroupMark`) is its group items of the evaluation before, the same objects, when: its key holds
  (`groupMarkKeyOf`: every signal its subtree names, the view size, `extraFp` -- overrides, the text measurer in force, container sizes, the
  default locale, the time zone -- the registry, the URL policy when something inside it is vetted, the content of datasets its
  expressions read by name), every dataset its subtree names is the very array the evaluation before read (`sameRows`; a mark
  reading a facet partition or a group's own `data` reads that dataset, `groupDepsOf`), its top-level scales are the same objects,
  and tuples are registered as before. Refused: a subtree that may read any dataset, declares signals, may draw random numbers or
  runs a transform that writes what the evaluation shares; a group with transforms of its own; a mark bound to a force's links
  (`forceBound`); a subtree that calls `now`, `random`, `windowSize`, `screen`, `containerSize` or a `geo*` function or names a
  projection (`namesMentioned` is `null`: it reads more than it names); a dataset it names that failed in this pass; a caller that
  did not say what changed while the context differs (`followsChanges`); a pass that is not clean; `limits`; a fit view; a view
  `layout`; moved instances. Making the mark writes into the evaluation and keeping it writes the same (`GroupMarkRecord`: the instance counter
  and last instance, every gradient definition list, the marks it names, its scopes' state carried into the draft).
- **Channels** (`reencodeChannels`). A top-level leaf mark over the very rows its items were made from records each channel's key
  (`channelKeyOf`: the signals it names with the view size, `extraFp` and the registry, the content of the datasets it reads by
  name, the scale objects it reads). When only some differ, an item is the item before with those channels evaluated again (a copy,
  its keys in the same order), or the item before itself when they come out as they were; an item whose re-evaluated channel
  appears or disappears is encoded whole. The mark is encoded whole when a changed channel is coupled to others (x/x2/xc/width,
  y/y2/yc/height, a paint that may be a gradient, `defined`), a channel reads more than it names, the mark has transforms or a sort,
  is an image, is bound to a force's links, may read any dataset, a channel throws (the whole encode reports it), the pass is not
  clean, under `limits`. It also needs the previous group, the very `encode` object and the very rows array its items were made from.
- **A mark drawn from another mark's items** (`keptOverMarkItems`, Vega-Lite's voronoi) is its group before when the fields of its
  rows it reads (`rowFieldsOfMark`: entry fields and `datum.f` in its expressions, voronoi's parameters; anything else of `datum`, a
  sort, a key or another transform refuses) hold the same values item by item (Object.is: a datum by identity), and its own key,
  datasets and scales hold; when the items it is drawn from are new objects its items get the datum a fresh evaluation gives them.
  Refused: a fit view, a `lookup` transform, a dataset it reads by a computed name, a mark bound to a force's links, a mark with a sort,
  a mark whose source is a dataset, a pass that is not clean, and an evaluation where the caller did not say what changed while the
  context differs.

- **Guides** (`keptGuide`): the view's axes, legends and title, and a group mark's axes, legends and title in each of its cells.
  A guide is its group before when its key holds (`guideKeyOf`: the signals its definition names as its scope sees them, with the
  scope's size, `extraFp` and the registry, the rows of the datasets its expressions read by name, the URL policy, whether guides are laid out), every scale of its scope is the object it was, and tuple registration is as it
  was. Records are per scope instance (the group item's key path, `''` for the view) and a record is kept at most once per
  evaluation. A legend is placed after it is made, so the legends of a scope are kept together, only when each is kept and the
  anchors they are placed against (the bounds of the content and the axes beside the plot), the plot size and the raw mode are what
  they were placed against (`keptLegends`); a kept symbol legend takes its instance slot again. A title's key adds the bounds it
  sits against, the size, the raw and fit modes and a group title's datum. Refused: a definition that reads more than it names or a
  dataset by a computed name, a pass that is not clean, `limits`, a fit view, a failed layout; a guide whose making (or a legend
  whose placing) logged anything or asked for a gradient is not recorded. The scene's scale snapshots (`__scales`) are the array
  before when every scale is. `conformance:diff` writes signals every guide reads, at every depth, and an axis tick count that moves
  what legends and titles are placed against (`withGuideProbes`).

**Around an evaluation.** Three more savings, each a function of inputs it checks:

- **Row passes** (`exprRows`, `expression.ts`). A filter's or a formula's loop over its rows reads each signal its expression
  names once, at the start of the pass, when nothing in the pass can write a signal: the expression calls only the default functions
  and the built-ins marked param-safe, every call still resolves to the function it did when compiled, and the parameters are the
  engine's own object (`engineParams`); otherwise every row reads them as one evaluation does.
- **Step state from the step** (`step-byproduct.ts`). The state an aggregate, joinaggregate, collect or flatten leaves for the next
  pulse is made of what the step computed as it ran (a key per row and the rows of each group, the sort order, a count per row),
  never derived later from rows a host may change in place; a step that read signal-resolved parameters or a custom `key` derives it
  as before.
- **The binding shell** (`signals.ts`). A binding again on the same element for the same chart takes the expressions the last binding
  compiled, against a runtime that forwards each member to the runtime of the binding now live; the rest of a binding is built for
  each binding.

**Derived structures are kept with the engine's nodes.** `scene-registry.ts` records the group nodes of every scene the engine
returns. What the hit index (a mark's entries at a place), the DOM patcher (a data mark's descriptor for a clip), the accessible
tree (a summarised mark's or a guide's box at an offset), `event.item` (a group's child groups and leaf set) and `sceneHasCursor`
derive from such a node is kept with it in a WeakMap and used for a later scene that kept the node (`keptInto`), never for the
scene it was made from (a host may write into a scene and draw it again). What reads more than the node is kept only with what it
reads in its key, or not at all: the DOM descriptor of a run of group items (a mark's items or a guide, `RUN_DESCS`) with the frame
around it, the scale snapshots, the text measurer, the locale and time zone and the options (not when it asked for a clip); the hit
entries of a guide of the top level with the view's frame and the text measurer; a data mark's text boxes and the selection and
legend callbacks of the accessible tree are not kept. Pinned by
`derived-incremental.test.ts` and `published-scene.test.ts` (no scene the engine returned changes afterwards, node identity
included, over sessions, streams, pulses and in-place appends).

**Scenes are never observably mutated after they are returned.**

- A structural update (insert/remove/reorder) builds a new items array. An append or same-length edit advances the engine-owned array in place (O(changes)) and hands it to the new group; the superseded group's `items` becomes a lazy snapshot (old length plus the overwritten items) that materialises on first read and composes across a chain, so earlier scenes can be read in any order, or never. The write is claimed and undone on a throw (see the claim rule above), and nothing is written into an item kept from an evaluation before: the URL policy, for one, is applied as an item is encoded, so a kept item already holds what its policy made of it.
- Newer groups never reference older ones (an unreferenced old scene is collectable); an old scene that is retained but never read keeps one small undo record per later update alive.
- Always read `group.items` through the group: an array reference captured earlier is the engine's live array.
- A value an expression made of a dataset's rows is made of a copy of them (a signal that is `data('t')`, a record, a list or a tooltip that holds it, at any depth): the rows array the evaluation reads is advanced in place by a later append, so `data()` hands the engine's array only to the expression, and what the expression returns keeps a copy (runtime.ts `detachLive`; one copy per array version, a dataset not written since is the same copy). The incremental oracle's `nested-signal` shape generates such values and reads every earlier scene again.
- The other live link is `scene.runtime` (the signal event loop's expression runtime), which reads the chart's datasets as they are *now*.

**Transforms.** Same-length and length-changing updates go through one engine (`applyStepWithPulse`, in `incremental-engine.ts`): a same-length pulse is an append-only pulse that appends nothing. Per-transform fast paths exist for row-local transforms, `filter`, `fold`, `flatten`, `aggregate`, `joinaggregate`, `collect`/`sample`, `identifier`; `window` (which writes results in source order) and `stack` re-derive and are compared row by row; everything else re-derives. A transform is row-local only when its output row depends on nothing but its input row. A step that publishes a signal (`extent`, `bin` with `signal`) records the value it left (`DatasetState.published`); when a pulse makes it publish another value, the steps after it run over every row, since a later step may read it (a `formula` over an `extent`). An `identifier` after a `filter` numbers each row as its source row, the row of the pipeline's input it is, as `runPipeline` does: a source row keeps its number while it lives, through the filter or not (`SourceNumbers` in `identifier-ids.ts`). A pulse follows which source row each row is through the steps, using the pass flags each filter leaves (`sourcesAfter` in `tuple-order.ts`). An append follows only the rows it added. Any other pulse follows every row, and finds the source rows among the run before's as an update with no pulse does. A pipeline with a step other than a filter, or one that keeps its rows, before an `identifier` that follows a filter runs without a pulse. Pinned by `identifier-pulse.test.ts` and, against Vega, `identifier-order-vs-vega.test.ts`.

**Kept steps.** An evaluation that is not driven by a pulse (a resize, a signal write, a replaced array whose rows are equal) does not run every dataset pipeline from its first step: it keeps the steps whose reads are unchanged.

- **Which steps.** A step of `step-reuse.ts`'s list (formula, filter, bin, timeunit, extent, crossfilter, resolvefilter, aggregate, joinaggregate, window, collect, identifier, project, fold, flatten, stack, impute, pivot, sample, sequence) reads its input rows, the signals its parameters and expressions mention (found in the expression tree; a call outside the pure functions, `event`, `item` or a malformed expression keeps the step out of the list), the datasets its expressions read by a name they spell out (`data("store")`, `indata`, `vlSelectionTest` and the other selection functions: by their rows' content, or by the array past what a fingerprint takes in), the injected random source and, for `identifier`, the numbers the committed evaluation gave.
- **When a step is kept.** `runPipeline` records those reads when a step runs, and a pulse through a pipeline whose steps' reads are all known records them too (unless a step publishes a signal); the next evaluation keeps the step (its rows, its state, the signal it published, the Box-Muller carry-over a drawing step left) when they are as they were over the same input rows.
- **Input rows** are recognised by identity: the arrays of a derived dataset's sources, and for a host dataset the array the committed state was made from, which the session vouches for (`stableData`: by content when it diffed the rows itself, by identity when it did not look; a dataset named as changed never).
- **Kept copies.** A dataset with no transforms over the host's rows or a source's holds copies of them; it keeps the copy the evaluation before made while those rows are recognised as above (`keptCopy`), so what is made from it is the same array too.
- **Scoped datasets.** Datasets of group scopes are kept as whole pipelines over the same source arrays and signals (`runScopedData`).
- **Runs of steps.** Consecutive formula / bin / timeunit steps that cannot tell the difference run as one over one set of rows (`runsOf`); the earlier steps of such a run stand for the rows the last made, so the incremental engine compares them without the fields the later steps added (`aliased`).
- **Pinned by.** `dataset-reuse.test.ts` pins all of it against an engine that keeps nothing, `differential-step-reuse.test.mts` against real Vega.

**Where the engine lives.** In short: the engine is `incremental-engine.ts`, and it is passed to the evaluation as an argument instead of being registered.

- The incremental step engine (`incremental-engine.ts`: the pulse-driven step functions, and the state a step leaves for the next pulse) is not part of `runtime.ts`, which only declares its shape (`IncrementalEngine`).
- The kept steps (`runPipeline`, `runScopedData`) stay in the runtime: a view that builds its datasets again under signals that resolved since keeps the steps of the first build, in a single evaluation.
- `runtime.ts` evaluates a chart once: `evaluateOnce`, which `renderSpec` and `getChartInfo` run, reads nothing from an earlier evaluation of the chart and leaves no step state for a later one.
- An evaluation that keeps its state for a later one, `evaluateChartPending`, is handed the engine by its caller: the public `evaluateChart` (`evaluate.ts`) and the chart session (`session.ts`, so every stream and React shell) import it and pass it.
- The engine is an argument, not a registration, so it needs no `sideEffects` entry and no bundler setting can drop it, and a bundle of `renderSpec` alone does not contain it (`scripts/check-bundle-shaking.mjs` and `scripts/verify-publish.mjs` pin both directions).
- An evaluation that keeps state and is given no engine does not fall back to anything else: it throws.
- **Pinned by.** `evaluate-once.test.ts` pins that `evaluateOnce` makes what `evaluateChart` makes of a chart evaluated for the first time, over generated charts.

## Renderers, the DOM patcher and hit testing

**One attribute list per element.** `render.ts` defines, for every SVG element the scene produces (symbol, rect, line, area, trail, text, arc, path, image, guide leaves, frame, background, gradients, clip paths), one `*Attrs(item, sink)` function.

- The string renderer (`renderSceneToSvg`) writes it through `StringAttrSink` (escaped `name="value"` text, the single `escAttr`/`escText` writer).
- The DOM descriptor builder (`dom.ts`) writes the same function through `PairAttrSink` (`[name, value]` pairs for `setAttribute`).
- Neither side owns a list of its own, so they cannot drift: the structure around the marks (the root frame group, a group item's background and foreground, a rounded bar's clipped scope, a radial gradient's pattern, a text's lines) has its attribute lists in `render.ts` too (`rootFrameGroupAttrs`, `foregroundAttrs`, `backgroundPathAttrs`, `scopeGroupAttrs`, `radialPatternAttrs`, `tspanAttrs`, ...); `dom.ts` only decides structure (nesting, clip registration, per-item descriptor caching, `denseMarks` batching, which deliberately does not mirror the string output). `output-urls.test.ts` derives every attribute name both write from their source and checks it.
- **The sink vets.** Every value the two sinks write passes `writtenText`: a URL attribute holds only what `outputUrl` permits under the scene's URL policy (or the defaults), and no other attribute that is CSS names another document in a `url()`. The patcher's descriptor cache is kept beside the items (a `WeakMap`), never on them: an encode channel can be given any name (and one named like an engine slot is refused at compile, `item-slots.ts`).
- The paint of every element (fill, stroke, dash, cap, join, opacity, blend: vega's `stylesAttr`) is one function, `paintAttrs`, so a paint property cannot be dropped by one mark kind or one renderer; text geometry (`textItemDesc`), item transforms (`rotateItemTransform`/`transformItemTransform`), the frame (`frameBackgroundPath`/`frameItem`) and the d3-arc port (`arcInto`) are shared with the canvas painter.
- Clip ids are content-addressed (`svg-defs.ts`), so a descriptor never depends on traversal order.
- **Pinned by.** `packages/conformance/scripts/dom-string-parity.test.mts` enforces it over the whole conformance corpus with no allow-list, and `dom-regressions.test.ts` over hand-built scenes for what the corpus lacks.
- The canvas painter still has its own paint code; `canvas.test.ts` and the Chromium canvas gate compare it with the SVG output.

**The DOM patcher** matches children by position. A reused item keeps its cached descriptor (`clean`), and a clean descriptor is only skipped when the element it lands on was last patched with that very descriptor; after a removal or reorder it is compared and written like any other (`dom-oracle.test.ts` checks patched DOM against a freshly built one over random insert/remove/reorder sequences, per-item and dense).

**Canvas frames that paint nothing** (`paintsSameAs`): a scene whose every top-level group is the one painted, or paints the same
over what the canvas renderer reads (an item's tooltip, link, cursor, description and ARIA are never read), with the same size,
background, padding, frame and gradient definitions, is not painted at all; any other scene is painted in full. A region repaint
(clear and repaint, clipped, the union of the changed items' painted extents) is not used: Chromium rasterises the anti-aliased edge
of a path the clip cuts differently from the same path uncut, so it is not always what a full repaint draws. The fourth phase of
`pnpm conformance:canvas` (browser-canvas-dirty.mts) checks every frame of random signal walks against a full repaint, pixel for
pixel, at device pixel ratios 1 and 2.

**Canvas append painting** (`renderSceneToCanvasAppend`) paints only appended marks over the previous frame and returns `false` (caller repaints in full) unless the result equals a full repaint: every existing item is untouched (same array lineage, no `__editGen` stamp, no newer `__gen` under a reused group object), every guide is unchanged (the context has no clear, so a changed guide would ghost), and the appended marks cannot land on paint a full repaint draws above them. `canvas-append-oracle.test.ts` (recorded paint) and the second phase of `pnpm conformance:canvas` (real Chromium pixels) check it over random session and stream sequences.

**The hit index** (`@aster-charts/core/hit`) picks what vega's renderers pick: the topmost item, in paint order, whose painted geometry contains the point exactly, as vega-scenegraph's canvas pick (`isPointInPath`, `isPointInStroke`) and the browser's hit test of vega's SVG do. The geometry is the flattened fill outline (non-zero winding, the edge included) of rects, arcs, paths, shapes, areas, lines and trails and the symbol's own shape and rotation, and the stroke as the canvas strokes it (half the width either side, the item's caps and joins: butt and miter with a limit of 4 unless set; dashes: the SVG's pick takes no pointer in a dash gap of any stroked mark, the canvas's only in a rule's, as vega's canvas sets its dash only for a rule), an arc turned by its `angle`; a canvas path that is given a number it cannot hold (NaN, an infinity, a number beyond single precision) leaves that command out and goes on, as a canvas does, where a browser draws an SVG path up to its first such number; the canvas picks an image by its bounds alone and asks every mark's and group mark's bounds, the union of its items', before its items (an edge that is not a number is left out of the union, and holds every point of the item's own); text is its layout box rotated about its anchor, an image its box, and a group item its foreground stroke, then its content, then its background. There is no pointing slack: the former 2px tolerance made a dense scatter report a later-drawn point whose edge was 0.19px from the pointer instead of the point under it. Clips (the view's, a mark's, a group item's, a clipped legend symbol, an entry outside its group's bounds) and the view's own surface bound what can be picked; a mark with `interactive: false` and a guide part the spec did not make interactive are looked through. A line, an area and a trail are one path: `pick` reports the mark's first item (vega's `event.item`), `tooltip` resolves it as vega's tooltip handler does. Curves and arcs are flattened to within 0.01px (at most 1024 chords per segment). Cell ranges are clamped to the grid and entries covering many cells are kept in a short side list, so no item can make the index allocate without bound. `hit-geometry.test.ts` checks it against geometry taken from the canvas renderer, and the pointer phase of `pnpm conformance:signals` against real vega in Chromium (its SVG renderer through `elementFromPoint`, its canvas renderer through its pick), point by point over generated scenes of overlapping marks of every type. Built for the canvas renderer (`buildHitIndex(scene, cell, { renderer: 'canvas' })`, what `<Chart renderer="canvas">` builds), it picks as vega's canvas pick does where that differs from the browser's hit test of the SVG: a point must also lie within the bounds vega measured (every group item's around the entry, the item's own, a line's, area's or trail's mark's), a clipped group item takes the pointer only inside its box (and its rounded outline), a stroke is tested with a miter join limited at 10 whatever the item says (vega's `hitPath` sets only the width and the cap; a rule keeps its own), a segment shorter than 1/4096 px is no corner and two chords of curves meet with no corner (the canvas stroker's joins). The geometry is shared; only the test differs.

## Expression Engine

Expressions (formulas, filters, signal updates, mark encodings) are parsed by `packages/core/src/expr-parser.ts`
(an on-demand lexer and a precedence-climbing parser that accept and refuse exactly what `vega-expression` does,
with its diagnostics, producing a plain ESTree-shaped tree) and compiled once into closures by
`packages/core/src/expr-interpreter.ts`. The engine evaluates what an expression in a spec means, which is what vega's
code generator makes of it (`in` and `instanceof` included, a regular expression literal fresh on every evaluation, `item`
bound to the scenegraph item inside an encode), with Aster's stricter sandbox (the file header lists it: no inherited
`Object.prototype` member or function `prototype` is ever read, no spec-reached function is invoked by a built-in). The
entry points shaped like `vega-interpreter`'s (`interpret`, `expressionInterpreter`), which only the tests and the
differentials use, keep that interpreter's reading. Nothing is compiled with `new Function` or `eval`. The function table
the interpreter calls lives in `packages/core/src/expression.ts`; it mirrors the `vega-functions` surface and is bound to
the runtime's scales and data, to the owned type/array/string/math utilities (`util.ts`), colour spaces (`color.ts`),
calendar (`time.ts`) and format layer (`format.ts`, `time-format.ts`, `locale.ts`). Every function an expression can call
(`expressionFunctionNames()`; a test keeps this table complete):

| Group | Functions |
|-------|-----------|
| Type checks and coercion | `isArray`, `isBoolean`, `isDate`, `isDefined`, `isFinite`, `isNaN`, `isNumber`, `isObject`, `isRegExp`, `isString`, `isTuple`, `isValid`, `toBoolean`, `toDate`, `toNumber`, `toString` |
| Control flow | `if` |
| Math | `abs`, `acos`, `asin`, `atan`, `atan2`, `ceil`, `clamp`, `cos`, `exp`, `floor`, `hypot`, `log`, `max`, `min`, `pow`, `random`, `round`, `sin`, `sqrt`, `tan` |
| Scale / projection / data | `scale`, `invert`, `domain`, `range`, `bandwidth`, `bandspace`, `copy`, `gradient`, `data`, `indata`, `pluck`, `setdata`, `modify` |
| Selections (vega-lite) | `vlSelectionTest`, `vlSelectionIdTest`, `vlSelectionResolve`, `vlSelectionTuples` |
| Scene and view | `intersect`, `inScope`, `containerSize`, `windowSize`, `pinchDistance`, `pinchAngle`, `encode` (re-encode the event's item with a set of its mark: a signal handler's `encode: <set>`, while an event is handled); the event functions `view`, `item`, `group`, `xy`, `x`, `y` |
| Pan and zoom | `panLinear`, `panLog`, `panPow`, `panSymlog`, `zoomLinear`, `zoomLog`, `zoomPow`, `zoomSymlog` |
| Date-time | `year`, `quarter`, `month`, `week`, `isoweek`, `day`, `date`, `dayofyear`, `hours`, `minutes`, `seconds`, `milliseconds`, `utcyear`, `utcquarter`, `utcmonth`, `utcweek`, `utcisoweek`, `utcday`, `utcdate`, `utcdayofyear`, `utchours`, `utcminutes`, `utcseconds`, `utcmilliseconds`, `datetime`, `utc`, `time`, `timezoneoffset`, `now`, `timeOffset`, `utcOffset`, `timeSequence`, `utcSequence` |
| Array | `extent`, `clampRange`, `inrange`, `lerp`, `sequence`, `slice`, `reverse`, `sort`, `join`, `peek`, `span`, `indexof`, `lastindexof`, `length`, `merge` |
| String | `truncate`, `pad`, `upper`, `lower`, `split`, `trim`, `replace`, `substring`, `test`, `regexp`, `parseFloat`, `parseInt`, `encodeURIComponent`, `btoa`, `atob` |
| Color | `rgb`, `hsl`, `lab`, `hcl`, `luminance`, `contrast` |
| Easing (the engine's `ease` part) | `easeLinear`, `easeQuad`, `easeQuadIn`, `easeQuadOut`, `easeQuadInOut`, `easeCubic`, `easeCubicIn`, `easeCubicOut`, `easeCubicInOut`, `easePoly`, `easePolyIn`, `easePolyOut`, `easePolyInOut`, `easeSin`, `easeSinIn`, `easeSinOut`, `easeSinInOut`, `easeExp`, `easeExpIn`, `easeExpOut`, `easeExpInOut`, `easeCircle`, `easeCircleIn`, `easeCircleOut`, `easeCircleInOut`, `easeBounce`, `easeBounceIn`, `easeBounceOut`, `easeBounceInOut`, `easeBack`, `easeBackIn`, `easeBackOut`, `easeBackInOut`, `easeElastic`, `easeElasticIn`, `easeElasticOut`, `easeElasticInOut`, `interpolateLinear` |
| Formatting | `format`, `timeFormat`, `utcFormat`, `timeParse`, `utcParse`, `timeUnitSpecifier`, `monthFormat`, `monthAbbrevFormat`, `dayFormat`, `dayAbbrevFormat` |

Hosts add functions with `registerExpressionFunction` (vega's `expressionFunction`); see [API.md](API.md).

### Expressions are refused at compile time, as `vega.parse` refuses them

`compileChart` reads every expression of the spec before anything runs (`spec-expressions.ts`, called with the merged config) and throws a `SpecParseError` with vega's message for the first one vega's parser would refuse; the engine never gets as far as evaluating a spec with a syntax error, an unknown function or an undeclared signal.

- **Walk order.** `spec-expressions.ts` walks the spec in the order vega-parser reads it (a scope's signals are known first, then projections and scales, data sets with their transforms, signals with their handlers, axes, marks, legends, the title, and the `{signal: text}` lambdas last) and keeps what the scope knows at each point (its signals and scales, those of the scopes around it, a group's `parent`, the signals transforms declare as they are met).
- **Site text.** The text of every site is built the way vega builds it (an encode entry, a rule list, a data trigger, the filters of a stream), because a syntax error quotes that text.
- **One text.** `expr-check.ts` is the check of one text: parse, the calls that must name data or a scale, the code generator's refusals in tree order (unknown function, illegal callee, arity), and last the free names against the scope.
- **What vega reads.** Two tables say what vega reads: `transform-params.ts` (the parameters of each transform in the order of its definition, with the kind of each; a key the definition does not list is never read) and `guide-model.ts` (which properties of an axis, a legend and the title vega reads, as what, and in which marks the guide has; the size expression and the layout a symbol legend writes out).
- **Which functions exist.** `expression.ts` answers "does vega know this function" (`isExpressionFunction`): the built-ins, the registry (host and add-ons), the add-ons' table (`addon-functions.ts`, so a function of an add-on that is not loaded yet is accepted by the compile and asked for by `@aster-charts/core/addons`, which reads the same expressions, before the first evaluation) and the functions vega has that Aster has not written.
- **Bind time.** What remains for bind time is what only a running chart knows: a function removed after the compile is reported by `signals.ts` to the logger while the other handlers still bind.
- **Pinned by.** The live differentials are `differential-parse-errors.test.mts` (every site of `expression-sites.mts` against `vega.parse`), `differential-expression-functions.test.mts` (every function name), `differential-transform-params.test.mts` (the table of transform parameters against the definitions of the pinned vega) and `jsdom-parse-errors-handlers.test.mts` (the handlers, compile and bind).

### Signals

Signals are values in the evaluation context. Their order is vega-dataflow's rank (`signalsInDataflowOrder`: each signal's
operator connected to what its update / init reads, re-ranked as vega's `connect` does, a cycle refused with vega's message), and
an update runs again within an evaluation only when something it reads -- a signal other than itself, a dataset by its stamp, a
scale -- changed since it ran (`signalReadKey`), as an operator runs once per pulse of its sources. The datasets, scales and signals
settle round by round: each round builds the scales, resolves the signals that read them, and builds the datasets again only when
a signal one of them reads moved, bounded by the chart's size; an `init` that reads data, a scale or a published signal runs once
they settled (`initWaits`). A scale range/domain or an encoding can reference a derived signal. Event-driven
`signal.on` handlers are real: `@aster-charts/core/signals` reimplements the behaviour of `vega-event-selector` (its own `event-selector.ts`), `vega-view` and
`vega-runtime` that turn DOM events into signal updates (selectors, `between`, filters, `throttle`, `consume`,
`markname:event`), and `<Chart>` re-evaluates the scene when a signal changes ([INTERACTION.md](INTERACTION.md)).
A signal written into a running chart renders like Vega except in the `retained` cases described under
"Deviations from Vega" below.

## Config & style resolution

`compileChart` reads `spec.config` and applies it as encode/property defaults (encode always wins), as vega-parser's `applyDefaults` does: `config.background` → root background; `config.group` and the styles the view names (`style: "cell"`, which Vega-Lite writes for its `config.view`; `config.view` itself is no Vega config key) → the root frame's paint and its `xc` / `yc` edges; `config.mark` then `config.<marktype>` → the defaults of a mark whose role is `mark` (a solid paint skipped where the mark encodes either paint); `config.style.<name>` → the defaults of a mark that names the style in its `style` (never by its type: Vega-Lite writes `style: [<mark>]` on its marks for that); and `config.axis` / `config.legend` → guide defaults. A default is a value in the mark's `enter` set (a `{signal}` one in `update`), and the spatial channels are adjusted per set as vega does (`spatial.ts`). The chart `title` (string or object, with `subtitle`) merges from `config.title` and the vega-theme style defaults (fontSize 13, bold, offset 4, subtitlePadding 3). The chart `title` (string or object, with `subtitle`) merges from `config.title` and the vega-theme style defaults (fontSize 13, bold, offset 4, subtitlePadding 3).

## Geo projections & the add-on boundary

`packages/core/src/geo.ts` builds projections (`mercator`, `albers`, `albersUsa`, `equirectangular`, `orthographic`, …) from the compiled `projections` spec the way vega's Projection transform does, resolving every signal parameter against the runtime (a parameter whose signal throws is the error vega's operator throws, logged, and the pass stops at the projection; only in an early pass, before a dataset it reads exists, is a failure "not yet"); a group's projections are made before its datasets and are what they, and its marks, see first. The `geoshape` transform routes geometry through the projection's `GeoPath` (`geo-path.ts`), or with no projection through the default path, which draws coordinates as they are: one writer for both. A `shape` mark draws the shapes its items hold (a mark geoshape's, or the encode's `shape`); it does not read a datum's `path` or `shape`, and there is no `geoshape` mark type (vega draws neither).

The geo engine is Aster's own design and matches d3-geo/vega bit for bit (the generated differentials pin it, see TESTING), with the exceptions in "Deviations from Vega" below: an empty ring, numeric strings measured with no projection, and a projection's `copy()`.

- **Pipeline.** A GeoJSON object is flattened once into an **event buffer** (`geo-events.ts`: points, line and polygon starts and ends, the sphere), and every stage is a pure function from one buffer to another: rotation and clipping to the visible sphere (`geo-clip.ts`: antimeridian cut, small-circle cap, cut pieces re-joined into rings along the clip boundary), projection with adaptive resampling (`geo-resample.ts`), clipping to the screen rectangle.
- **Projections.** A projection (`geo-projections.ts`: raw projection formulas in `geo-raw.ts`, plus scale/translate/centre/rotation/clip state) offers `project`/`invert` for one position and `planar` for a whole buffer; the path string and the planar measures (`geo-path.ts`) and the spherical measures (`geo-sphere-measures.ts`) are folds over the final buffer. No result depends on an earlier call: what outlives one is reused storage (the event buffer pool, the circle-text cache, a shared scratch buffer, the path's current sink), never state a later call reads before writing.
- **Hot loops.** The hot loops are written for a cold start, where compile time is most of a render: each stage walks its buffer in batches of 128 events through one method (a loop that runs long inside one call is compiled twice by V8), methods and not per-instance closures are the call targets (a closure that changes between calls deoptimises its caller), a ring that crosses neither the antimeridian nor a pole is passed through the sphere clip, and a buffer that lies strictly inside the clip rectangle is passed through the rectangle clip.
- **Event indices.** Events carry the index of the input event they descend from, which is how the three parts of the albersUsa composite are interleaved back into the order a streaming pipeline would have written them.

**Projections that fit data.** A projection with `fit` reads its extent from datasets and signals (`data('a')`, a `geojson` transform's signal), so the runtime keeps a projection registry: it rebuilds a projection when a dataset or signal it was fitted to changes (an epoch counter), builds datasets on demand when a fit needs one that has not been evaluated yet, and treats `geopoint` / `geoshape` as not row-local when their projection fits (a row's pixels depend on all rows). The `geojson` transform publishes its collection as the signal it names. `geoshape` reads its feature from the item that draws the shape (as vega's shape generator does when it draws) and writes the path and its unrounded bounds in one pass over the geometry (`projectedShape`, the bounds kept in `SHAPE_BOUNDS` for the bound pass): vega's group layout uses unrounded bounds and a rounded path would shift a concat grid by a pixel, and one pass costs less than a second for the charts that measure their marks (every chart not `autosize: none`).

Because heavy feature areas are only used by a small fraction of specs, they are **not** reachable from the `@aster-charts/core` barrel. The core code paths consult injection registries (`packages/core/src/registry.ts`: `geoRegistry`, `transformRegistry`, `dataFormatRegistry`); opt-in entries register their implementations (or, for `canvas`, `hit` and `addons`, provide a capability a plain chart does not need):

| Add-on | Registers |
|---|---|
| `@aster-charts/core/geo` | the projections (`buildProjection`), the shapes through a projection or the default path (`projectedShape`, `defaultPath`), the contour generator (`contourRun`), and the geo functions of the expression language (`geoArea`, `geoBounds`, `geoCentroid`, `geoScale`, `geoTranslate`, `geoShape`, `pathShape`) |
| `@aster-charts/core/transforms` | the transforms that are not in the core dispatch: every type of `TRANSFORMS_ADDON_TYPES` (exported from `@aster-charts/core/addons`, the one list; it includes `pie`, `cross`, `countpattern`, `dotbin`, `geopoint`, `geojson`, `linkpath`, `crossfilter` and `resolvefilter` besides the layout transforms) (implementations in `transform-extra.ts` (`voronoi` on `delaunay.ts`, `voronoi.ts` and `orient.ts`), `hierarchy-nest.ts` (`nest`), `hierarchy-layout.ts` with `circle-pack.ts`, `treemap-tiling.ts` and `hierarchy-tree.ts`, `force-layout.ts` with `quadtree.ts`, `raster-transforms.ts`; `label.ts` places labels as vega-label does, on an occupancy grid, and `label-draw.ts` draws the marks it avoids with `raster.ts`, a coverage-only 2D context that follows Skia's rasterizer, so it needs neither a canvas nor a DOM; what that context draws otherwise than a browser's canvas is in "Deviations from Vega"), and the distribution functions of the expression language (`quantileNormal`, `densityUniform`, ... in `stats-functions.ts`) plus `treePath` / `treeAncestors` |
| `@aster-charts/core/load` | the data-format readers (`csv`/`tsv`/`dsv`/`topojson`; `dsv.ts`, `topojson.ts`) and `loadSpecData`, which vets every URL against a policy (protocols, credentials, private hosts, redirects, size and time bounds), fetches each `url` dataset and inlines its values so the synchronous pipeline runs unchanged ([LIMITS.md](LIMITS.md)) |
| `@aster-charts/core/dom` | the incremental DOM patcher (`patchSceneDom`, `sceneToDomDesc`, `createChartSession`); `<Chart>` now defaults to this path |
| `@aster-charts/core/signals` | the signal→view event loop (`bindSceneSignals`, `stampDatumAttrs`) that binds a spec's `signal.on` streams to the rendered svg, and the timer clock seam (`setTimerClock`) |
| `@aster-charts/core/canvas` | the canvas renderer (`renderSceneToCanvas`) |
| `@aster-charts/core/png` | a scene as a PNG (`renderSceneToPng`): the canvas renderer's paint, encoded by the platform canvas, the scene's image marks loaded with CORS first; `getPng` imports it on its first call |
| `@aster-charts/core/hit` | the hit index (`buildHitIndex`) |
| `@aster-charts/core/addons` | which add-ons a spec needs and loading them on demand (`addonsNeeded`, `loadAddonsFor`), and `TRANSFORMS_ADDON_TYPES`, the list of transform types the transforms add-on registers |

**Add-ons load themselves.** A host that knows what its specs need imports the add-ons (`import '@aster-charts/core/geo'`); the shells and hooks also load them on demand, so a spec renders with nothing imported.

- **Detection.** `@aster-charts/core/addons` reads the spec's structure (a transform of the transforms add-on, a `contour` transform or a `projections` entry for geo, a `csv`/`tsv`/`dsv`/`topojson` format for load, in `data` and in every mark's `data` / `transform` at any depth, and an add-on's expression function such as `treePath` in any expression, found by parsing it with the engine's own parser; no evaluation; the one text test is a small regular expression for a `date:` / `utc:` parse pattern; the walk is made on every call, and the React hook keeps its result per spec content) and imports exactly those, each at most once; an add-on the app imported itself is recognised by what it registered and never imported again.
- Test: `packages/conformance/src/addons-needed.test.ts` checks the detector against the engine itself over every corpus spec (the add-ons discovered by loading one at a time on each "load the addon" failure are exactly the ones named, and a render with just those equals a render with all).
- **In React.** The React wait is a Suspense wait (`React.use`), like an async `spec` and `useSpecData`: `<Chart>`, `<SvgChart>`, `useChart`, `useChartStream`, `<ChartStream>` and the worker hooks suspend until the add-ons are there (a `<Suspense fallback>` above the chart shows something meanwhile; with none the new root commits when the chart is ready; to keep an existing chart on screen while a changed spec's add-on loads, update inside `startTransition`), render the same document the static path renders, and report a failed import through `onError` / the hook's `error`, once. A spec that needs no add-on never suspends and imports nothing, and an app that imported the add-on itself never loads it twice.
- **Synchronous entry points.** The synchronous entry points (`renderSpec`, `renderChartToStaticMarkup`, `hydrateChart`) cannot wait and keep the actionable error; `loadAddonsFor(spec)` is the awaitable step for them. Server rendering: `renderToPipeableStream` and `renderToReadableStream` wait for the import and send the chart; `renderToString` renders the `<Suspense>` fallback (the client renders the chart), so `await loadAddonsFor(spec)` (or a static `import '@aster-charts/core/geo'` in the server entry) before it, and before `renderChartToStaticMarkup` and `hydrateChart`.
- **In a worker** the entry (`@aster-charts/react/worker-entry`) imports what a message's spec needs before it handles it, in arrival order; the main-thread fallbacks of the worker hooks wait the same way.
- **Vega-Lite.** The Vega-Lite compiler stays an explicit import (`@aster-charts/react/vl`); its check loads on demand in a browser build ([below](#the-vega-lite-check-loads-like-a-part)).
- **Data.** Data is never fetched on its own: a `url` dataset is still resolved by `loadSpecData` / `useSpecData` (a fetch is the host's decision, under its URL policy), only the readers for its format load by themselves. The one exception is the host's explicit ask: `<Chart urlLoad={{ ... }}>` (`urlData.ts`) runs `loadSpecData` itself under the options it is given, outside evaluation (the engine stays synchronous), and again whenever `datasetUrls` over the chart's signals differs from the urls it loaded; the spec it evaluates is the one whose url datasets hold the loaded rows (`emptyUrlData` before the first).
- **Bundles.** Bundlers split the add-ons into chunks fetched on demand; the bundle budget counts what loads up front.

`@aster-charts/react/vl` is the same pattern at the grammar level: the Vega-Lite compiler (`@aster-charts/vl`) is registered by `import '@aster-charts/react/vl'`, so Vega-only hosts do not pay for it. A spec that needs a gated feature without its add-on loaded gets an actionable error naming what to import first. `packages/benchmarks/scripts/budget.mjs` gates one bundle per import pattern (core `renderSpec`, `useChart`, `<Chart>`, `<Chart>` + VL, and each core add-on as its marginal cost on top of core); the measured sizes are in [PERFORMANCE.md](PERFORMANCE.md#bundle-sizes).

### The parts of the engine most charts never run

Some modules of the engine are read only by specs that use a feature most charts do not: the aggregating transforms (`aggregate`,
`joinaggregate`, `pivot`, a facet's groups, a domain sorted by an aggregate: `transform-agg.ts`), `window` (`transform-window.ts`), the
reshaping transforms (`collect`, `sample`, `fold`, `flatten`, `project`, `extent`, `sequence`, `lookup`, `impute`, `stack`, `identifier`,
`bin`: `transform-basic.ts`), the calendar and the time formats (`time.ts`, `time-format.ts`, `locale-time.ts`, the calendar scales of
`scale-calendar.ts` and `timeunit`), the curves besides `linear` (`curves.ts`), colours (`color.ts`, `interp-color.ts`, the scheme ramps of
`color-schemes.ts`), the scale types besides linear, ordinal, band, point and the calendar ones (`scale-warped.ts`, `scale-classes.ts`),
the legend builder (`guide-legend.ts`), the
grid layout (`trellis.ts`), the SVG path reader for custom symbol shapes and path marks (`path-data.ts`), vega-selections' functions
(`selections.ts`), the regular-expression screen (`regex-screen.ts`, which runs only under `limits`), the pulse path of the incremental
engine (`incremental-engine.ts`, needed only once a chart's data changes), and in the signal loop `intersect()` (`scene-intersect.ts`),
`modify()` / `setdata()` (`modify.ts`, which an evaluation reads too: a signal's `modify()` edits its dataset as the view is built) and
`timer` streams (`timer.ts`); what runs only under `limits` (`limits-meter.ts`: the meter of a
scope, the check of a `limits` object, the pre-flight walk, the scene check, the regular-expression guard); the canvas renderer, which only
`renderer="canvas"` uses; and the hit index (`hit.ts`), which only what reads the pointer uses.
Their callers read them from slots (`engine-parts.ts`) instead of importing them.

- **The synchronous API is unchanged.** Every public entry fills the slots its functions can read, by importing the `part-*.ts`
  modules: `@aster-charts/core` (compile, evaluate, `renderSpec`), `/dom` (with the pulse path its sessions take), `/signals` (with the
  loop's parts), `/hit`, `/canvas` and `/png` (with the path reader); `createChartStream` installs the pulse path when it is called. So
  `renderSpec`, `createChartSession().evaluate`, `renderChartToStaticMarkup` and `hydrateChart` work for every spec they accepted, with
  nothing to load first.
- **The React shells use `@aster-charts/core/internal`** (`/internal/hit`, `/internal/signals`, `/internal/canvas`, `/internal/stream`; internal), the
  same functions with the slots left empty. Under the `browser` export condition that is what a React app's charts load up front;
  anywhere else (a server, a test runner) the subpath resolves to `lean-full.ts`, which fills every slot, so a synchronous server render
  draws what it always drew.
- **Detection and the wait.** `specNeeds(spec, { limits, random })` (`addons.ts`, one walk with the add-on detector) names the parts a
  spec may read: a transform's `type` (always a literal); a facet that partitions by `groupby`; a domain sorted by an `op`, or over
  several fields with a sort (aggregate); a `time` / `utc` scale, a `formatType` other than `number`, a `date:` / `utc:` parse pattern
  (time); an `interpolate` that names a curve besides `linear`, or is not a literal (curves); a scale with an `interpolate`, a scheme that
  is not a list of colours taken as classes, or a continuous scale over values that may not all be numbers (color: a signal in a range is
  read by a conservative inference of numeric expressions in `addons.ts`); a rare scale type, or a linear one over colours, which is made
  as a sequential one (scales); a scale type that is not a literal names every scale family; the expression functions of a family
  (`PART_FUNCTIONS`: `timeFormat`, `utcParse`, `week`..., `rgb`, `hcl`, `luminance`...), found in the parsed expressions; `legends` in any scope; a `layout` on the view or a group mark; a path mark, or a `shape` / `symbolType` that may not be
  a built-in symbol (a field, a signal, a rule, a custom path, in marks or in the config); a call of `vlSelection*`, `intersect`,
  `modify` / `setdata`; a `timer` event stream; under limits, `test`, `regexp`, a regular expression literal, or `replace` / `split`
  with an argument that may be one; with a random source, datasets that may draw from it (whose draws depend on which evaluation takes
  a pulse, so the pulse path is there from the first). `useAddons` loads them with the add-ons, through the same Suspense wait;
  `renderer="canvas"` adds the canvas renderer (`CanvasCapability.load`), and an interactive chart that binds the signal loop adds it
  (`InteractionCapability.loadSignals`, the `signals` part): a scope of the spec declares signals (`specNeeds(...).eventLoop`), or the
  host listens to signals. The hit index (`InteractionCapability.loadHit`, the `hit` part) is added to that wait with the signal loop, whose
  handlers pick the event's item from its first event on (a scene from outside binds the loop). Nothing else waits for it: a chart with
  tooltips (`tooltip`, `renderTooltip`), a click's point selection (`onPointSelect`, `onSelectionChange`) or an item cursor and no loop is
  drawn without it, asks for it two frames after its commit (or at the first pointer event that would pick, if that comes first), and
  picks nothing until it is in: the next pointer event after it arrives picks; nothing is replayed. A failed import is reported once,
  through `onError` (else the logger), and the chart carries on picking nothing. `limits` add the limits part. The item
  cursor's tracker (`createCursorTracker`, `sceneHasCursor`, in `cursor.ts`) is read on every render of a chart with or without signals,
  so it is outside the loop and loaded up front.
- **The pulse path** is the part an evaluation goes on without (the colour part is read optionally by the interpolator too, `optionalPart('color')`, because a colour object can exist only once it is loaded): a re-evaluation that could have taken a pulse derives the dataset
  in full (the same rows and the same state for the next pulse) and asks for the part (`requestPart`), which `setUpShell` loads; the
  following evaluations are incremental.
- **An empty slot never changes a result.** Reading one throws (`[aster] the "legend" part of the engine is not loaded`), so a missed
  detection refuses a chart instead of drawing it differently, and the regular-expression screen cannot be skipped: under limits a
  pattern is refused before it is compiled.
- **All up front.** `import '@aster-charts/react/all'` (`@aster-charts/core/internal/all`, `lean-all.ts`) puts every part in its slot by a
  call when it runs, so an app that prefers no wait bundles the whole engine and never suspends for a part; `preloadParts(names?)`
  fetches parts ahead of time without bundling them.
- **The path reader stays up front** for `<Chart>`: the hit index parses the shapes the engine writes (geoshapes, guides) and any
  geometry with a coordinate that is not finite, which no spec names, so it is imported by the hit index, not read from a slot.
- Tests: `packages/conformance/src/parts-needed.test.ts` (over the corpus, with and without limits: the parts the engine reads while it
  evaluates, draws an SVG and a canvas, picks, and answers a user's pointer through the signal loop, found one failure at a time from
  empty slots, are all named, and a drawing with just the named parts equals one with all); `gallery/parts-needed.gallery.test.ts` (the
  same over the vendored galleries, in the gallery gate); `parts-signal-driven.test.ts` (families chosen by a signal, by the host or by
  a handler, for every value of the signal);
  `packages/core/src/engine-parts.test.ts` (every expression function that reads a part is named, the signal loop's parts, the screen
  failing closed, the pulse path's fallback); `packages/react/src/Chart.lean.test.tsx` (the shells on the browser variant: the wait,
  exactly the named parts, a spec swap waiting once, the canvas, new data, hydration, a planted detection miss refused, `preloadParts`);
  `Chart.lean-all.test.tsx` (the opt-in import: no chart waits); the `core-parts`, `react-lean` and `react-lean-all` patterns of the
  bundle-shaking gate.

### The Vega-Lite check loads like a part

`@aster-charts/vl` checks every spec before it compiles it: `validateSpec` (`validate.ts`: the hand-kept list of what Aster does not
implement), which ends with the Vega-Lite JSON schema's verdict (`schema.ts` over the generated `schema-table.ts`). That check is most of
the compiler's size, and since 2026-12-01 a browser build loads it on demand, the way the shells load the parts of the engine
([ADR 0011](adr/0011-engine-parts-load-on-demand-in-browser-builds.md), amendment of 2026-12-01).

- **A slot.** The compiler reads the check from a slot (`check-slot.ts`: `validateSpec`, `validateGeoUnit`, `isLiteralValue`); an empty
  slot throws (`[aster/vl] the Vega-Lite check is not loaded, so no Vega-Lite spec is compiled`), so a missed load refuses the spec and
  never compiles one unchecked. What the compile itself needs of the check's helpers (a `timeUnit`'s reading, the refusal helpers) is
  `validate-base.ts`, in every build.
- **Two entries.** `@aster-charts/vl` imports `part-check.ts`, which fills the slot (`makeCheck` of `check-impl.ts`): `compile` works synchronously wherever it is imported.
  `@aster-charts/vl/internal` (internal), which `@aster-charts/react/vl` imports, resolves under the `browser` condition to `lean.ts`,
  the compiler with the slot empty and `loadVlCheck()` to fill it, and anywhere else to `lean-full.ts`, which fills it.
- **The wait.** `@aster-charts/react/vl` registers the compiler with its check's loader (`vl-registry.ts`). Before a shell compiles a
  spec `isVegaLiteSpec` calls Vega-Lite, `useVegaLiteCheck` (`addons.ts`) suspends while the check loads; the same wait then compiles
  the spec and loads the parts of the engine its compiled spec needs (what `useAddons` will ask for), so a chart waits once, and the
  compile is not done again by the render that resumes: the compiler it registers (`compileAgain` of `@aster-charts/vl/internal`) gives
  a spec that is one it compiled again -- the same structure, the same sharing, other objects and other rows (a spec a memo of the tree
  that waited makes anew) -- what `compile` gives it, made from the kept compile with the spec's own rows (`compiledAgain`, rows.ts;
  a compile that read what its rows hold is not kept). `<Chart>`, `<SvgChart>`, `useChart`, `useChartStream`, `<ChartStream>`
  and the worker stream hook wait this way; `useChartWorker`'s fallback without a Worker, and the worker entry, load it before they
  handle the request (`handleWorkerMessageWithAddons`). A failed import is the chart's error.
- **No wait.** `import '@aster-charts/react/vl/all'` instead of `/vl` bundles the check up front (`@aster-charts/vl/internal/all`), and
  `preloadParts(['vlcheck'])` (or `preloadParts()`) fetches it ahead of time; `import '@aster-charts/react/vl'` itself starts the fetch.
  `@aster-charts/react/all` stays the engine's parts: it does not bring the Vega-Lite check into a Vega-only app.
- **Synchronous routes.** `compile` and `normalizeChartSpec` of `@aster-charts/react/vl` reach the check through
  `@aster-charts/vl/internal/compile` (`compile-full.ts`), a module with no effect of its own that puts the check in its slot the first
  time they run: synchronous in every build, and the check in the bundle only of an app that calls them. `renderChartToStaticMarkup`
  and `hydrateChart` need the check loaded in a browser build (a documented breaking change, 2026-12) and throw the error above
  otherwise.
- **No shared chunk.** The check (`check-impl.ts`: validate.ts, schema.ts, the table) imports nothing of the compiler: what it uses of the
  compiler's modules (`VLCompileError`, `isObj`, the refusal helpers, `suggest`, ...) is handed to `makeCheck` when it is installed
  (`check-shared.ts`). Imported, every module the two share would be split into a third chunk an app fetches up front as one more file.
- Tests: `packages/react/src/Chart.lean-vl.test.tsx` (the browser variants: one wait for the check and the parts, one compile, the
  same chart and the same refusals as the full compiler, a failed import, `preloadParts`, `/vl/all`, the worker paths);
  `parts-needed.test.ts` and its gallery twin (the check is named for every Vega-Lite spec, which the compiler reads it for, and for
  no Vega spec); the `react-lean-vl` and `react-lean-vl-all` patterns of `scripts/check-bundle-shaking.mjs` (the check's modules only in
  chunks loaded on demand, or up front with `/vl/all`).

## Internal plumbing (not public API)

Some of what `@aster-charts/react` and this repository's tests need from `@aster-charts/core` (and from `@aster-charts/vl`) is not API: the lean
engine of the browser build, the scene metadata, the loader of the signal loop. The maintainer's decision (DECISIONS Q20) is that none of it is on a
public entry, so a package's public entries hold only what its API.md section documents. The mechanism, in one place:

- **One family of subpaths, `@aster-charts/core/internal*`**, in the `exports` map: `internal` (the engine as the shells use it: the former `lean`),
  `internal/hit`, `internal/signals`, `internal/canvas`, `internal/stream`, `internal/load`, `internal/all`, and `internal/testing` (what only the conformance
  gates call: `sceneIntersect`). The `browser` / `default` conditions that keep a browser build lean (ADR 0011) are on these entries, as before. A package
  cannot hide a subpath from a bundler that resolves it (an `exports` map has no importer-dependent entry), so the boundary is made of three things instead:
  what a consumer's TypeScript is told, a test that fails on a leak, and the documents.
- **A consumer's declaration is a module that declares nothing.** Each internal entry's `types` condition is `./dist/not-public.d.ts` (`export {}`), so `import { x }
  from '@aster-charts/core/internal'` is a compile error for an application. This repository's tsconfig names the custom condition `aster-internal`
  (`tsconfig.base.json`, `customConditions`), which each internal entry lists first and which points at the real declaration; `react`, `conformance` and the
  tests resolve through it. The published declarations of `@aster-charts/react` and `@aster-charts/vl` never mention an internal entry.
- **`stripInternal` is on in the three `tsconfig.build.json`**, so a member tagged `@internal` (the scene's `__scales` and `__scaleMap`, `ChartProps.sceneOverride`
  and `onStreamInput`, `compileUnit`, the worker plumbing) is not in the shipped declarations. A symbol that an internal entry exports must not carry that tag
  (the declaration of the entry would name something its neighbour stripped); a package that needs scene metadata reads it through `sceneScaleMap(root)` and
  `sceneScaleSnapshots(scope)` (`scene-access.ts`), not by the member's name.
- **Nothing public re-exports an internal.** `ChartSession` is `evaluate`, `change` and `pulse` (the engine's tests read the last evaluation through
  `lastEvaluation(session)` of `session.ts`, on no entry); `@aster-charts/react/worker` exports the worker protocol (`worker.ts`) and the hooks' shared helpers live in
  `worker-impl.ts`; the Vega-Lite compiler is registered by importing `@aster-charts/react/vl` (`vl-registry.ts`), and `compileUnit` is `compile`'s unit case.
- **The test is `scripts/public-surface.test.mjs`.** It reads every public entry's runtime exports and declarations and fails on an `@internal` export (found in the
  sources by the compiler API), a name only an internal entry exports (derived from the `exports` maps and `dist`), one of DECISIONS Q20's symbols, an import of an
  internal entry from a shipped declaration, a built declaration file that does not type-check by itself (`skipLibCheck` off), or a name in API.md that is an internal.
  `scripts/verify-publish.mjs` proves the packed tarballs: every internal entry still imports at run time, and a consumer's `tsc` is refused every name from one.

## ChartCore and the two shells

`@aster-charts/react` has one chart implementation, `ChartCore` (`packages/react/src/ChartCore.tsx`: evaluation, the DOM patcher, pan/zoom,
selection, the a11y tree, the event loop). It receives its optional capabilities as injected values, never imports them:
the canvas renderer (`CanvasCapability`, `@aster-charts/core/canvas`) and hit testing + the signal loop (`InteractionCapability`,
`@aster-charts/core/hit`, `@aster-charts/core/signals`), and the PNG export (`PngCapability`, a loader of `@aster-charts/core/png`, which
`getPng` calls). `<Chart>` (`Chart.tsx`) and `<SvgChart>` (`SvgChart.tsx`) are shells that render
`<ChartCore>`: `<Chart>` injects every capability, `<SvgChart>` injects nothing itself and passes through the `interaction` and `png`
its caller gives it. So `@aster-charts/react/lite` (`SvgChart`) never reaches the canvas module, and `@aster-charts/react/interaction`
(the `interaction` value) is the only way hit and signals enter a bundle that uses `<SvgChart>`. The shell split costs `<Chart>` 0.7 kB gzip
(the property reads through the capability objects, and the missing-capability report that only `<SvgChart>` can trigger).

`<SvgChart>` was chosen over lazy-loading the capabilities: the cost of each is explicit in the importing code ([ADR 0007](adr/0007-svgchart-shell-over-lazy-loading.md)). The first paint is NOT always synchronous, though: in a browser build (a resolver that applies the `browser` export condition of `@aster-charts/core/internal*`) a chart whose spec needs a part of the engine or an add-on suspends once, the first time any chart on the page needs it, and shows the `<Suspense>` fallback; a chart that needs none paints in its first commit, and so does every chart under `import '@aster-charts/react/all'`, under `preloadParts`, and on a server (where every part is there, [ADR 0011](adr/0011-engine-parts-load-on-demand-in-browser-builds.md)).

### The React boundary: one identity rule, one error channel

Every component and hook (`<Chart>`, `<SvgChart>`, the stream components, `useChart` and the stream and worker hooks) follows the
same two rules at its props. The shared pieces are `packages/react/src/inputs.ts` and `normalizeSpecResult` in `spec.ts`.

**How an input is compared from one render to the next.**

- JSON-shaped values are compared by CONTENT (`useStableContent`, `contentEqual`): `spec` (a dataset's inline rows by identity,
  diffed by the session), `limits`, `signals`, `view`, `brush`, `selection` / `select`, `a11y` options. An inline literal rebuilt by
  every render is no change.
- `data` is compared dataset by dataset (`useDataInput`): the same names with the same row arrays is the same input, whatever
  object holds them; a new rows array is a new input that the session diffs.
- Callbacks are read through a latest-ref (`useLatest`): `onError`, `onSignal`, `signalListeners`, `onSelect`, `onPointSelect`,
  `onSelectionChange`, `onViewChange`, `renderTooltip`, `logger`, the functions of `urlLoad` (`fetch`, `allow`; its values by content) and the functions of `urlPolicy` (`useStablePolicy`: its
  values by content, its functions called through the latest). A new function identity is never a change.
- Stateful objects the chart cannot compare are compared by identity, and must be memoized by the host: `random` (a stream of
  numbers), `textMetrics`, `tooltipContainer`, the capabilities.
- What an EVENT writes (a bound input, a `signal.on` handler, `setSignal`, a brush, a zoom, edited datasets) lives in a store of
  the component; a prop is never copied into it by an effect. The two are merged when the chart reads them. For `signals`
  (DECISIONS Q19) the merge is "the latest writer wins": the store records the tick of each event write, the component the
  tick at which each prop key last changed by content, and a key removed from the prop is released (an event's later value
  stays, else the spec's own value returns). The event loop's whole signal set is the dataflow's state and counts for every
  signal the prop never set, not only the ones it reported changed: a handler that assigns the value a signal already has
  reports nothing but keeps that signal's `update` from running (vega's `skip`), so the evaluation must read the loop's value
  rather than recompute it. `Chart.signals-controlled.test.tsx` checks the merge against an independent model, and
  `signal-dataflow-vs-vega.test.ts` the loop's values against vega.

**How a failure leaves.** Every failure goes to ONE place: the error state and `onError` (the hooks' `error`, the streams'
`onStreamError`), once per error the chart enters. The spec is normalized INSIDE the guarded evaluation (`normalizeSpecResult`
returns the failure instead of throwing), so a value that is not a spec object, a Vega-Lite spec without the compiler, a
`VLCompileError` and a rejected spec promise (settled once per promise, so `use` replays see one result) take the same path as an
evaluation error, a limit, invalid `data` or an invalid size prop. Nothing is thrown out of render to the host's error boundary.
The error state is drawn INSIDE the chart's element, which therefore is the same element before, during and after an error:
nothing bound to it (the measurement, the wheel, the pointer listeners) has to know about an element swap. A failed `urlLoad` load (a policy refusal, an HTTP error, a limit) is reported the same way and does not fail the chart either: the bound input that picks the next url must stay on the page, or one bad url would be the last. A controlled value
with a bad axis (`view`, `brush`, an interval) and a rejected `dataChanges` changeset are reported the same way but do not fail
the chart: the bad part is left out. A missing capability on `<SvgChart>` is reported through `onError` (else the logger) and
the chart draws what it can. `Chart.error-channel.test.tsx` runs every way in on every shell.

**Where a resource lives across renders.** React keeps no state for a component that suspended before it committed, so a
Suspense resource must be found again from what the render passes. `useSpecData`'s cache (specData.ts) is keyed by the same
rule: spec and data options by content; `signal`, `fetch` and `allow` by identity, so closures of one factory (a per-request
`fetch` with credentials) never share a load; a host `cacheKey` names a load, and then its functions are read through a latest-ref.
An inline function without one would start a load per suspend retry: the cache counts such churn (a settled load never read again
while the same inputs ask with new identities, and loads in flight nobody read again) and throws `AsterUnstableLoadOptionError`
after a bounded number of loads. A rejected load stays the answer until an input changes or
the error boundary's reset calls `resetSpecDataErrors()` (DECISIONS Q19): the cache cannot see a reset, and React can retry a
failed render in a later task than the throw, so dropping a rejection by time refetches inside React's own retry.

**The worker stream is a state machine around one queue.** `useChartWorkerStream` keeps one ordered producer queue
(producerQueue.ts) under the stream's own policy, whatever the stream is (a Worker, the in-realm fallback, or none yet), so
`push` answers truthfully and what it accepts is delivered in order (Q19). At most one request is in flight to the worker;
each has a hard deadline after which the worker is terminated and, if the hook made it, replaced (Q4). A worker event that
names no request ends only requests in flight. `useChartWorkerStream.model.test.tsx` checks the hook
against a reference model over generated operation sequences.

### Render lifecycle

```mermaid
sequenceDiagram
  participant App
  participant Chart as Chart (ChartCore)
  participant Addons as @aster-charts/core/addons
  participant Session as chart session
  participant DOM as svg or canvas
  participant EvLoop as signal event loop
  App->>Chart: spec, data, props
  Chart->>Addons: addonsNeeded(spec)
  alt add-on missing
    Chart-->>App: suspend (React.use), the nearest Suspense fallback shows
    Addons->>Addons: import geo, transforms or load, once each
  end
  Chart->>Session: evaluate(spec, input), compile once, incremental after
  Session-->>Chart: SceneRoot (the same object if the inputs are unchanged)
  alt first commit (also SSR)
    Chart->>DOM: full SVG markup
  else update
    Chart->>DOM: patchSceneDom (changed items only), or a canvas repaint or append paint
  end
  Chart->>EvLoop: bindSceneSignals(svg or canvas, scene, signals, hooks, {pick, owner, data, events})
  DOM-->>EvLoop: native event
  EvLoop-->>Chart: onSignal and onData (kept in external stores read with useSyncExternalStore)
  Chart->>Session: re-evaluate with the new signals and store rows
```

*The event loop is bound when the chart is `interactive` and has an interaction capability (always for `<Chart>`, only with the `interaction` prop for `<SvgChart>`), on either renderer. On the canvas the canvas capability hands it `createCanvasEvents(canvas)` (`@aster-charts/core/canvas`), vega's canvas handler: which item an event is about (the item the last pointermove picked), the out / over of an item change, a click only on the item pressed. It lives as long as the canvas, so the hovered item outlives a re-render; `<SvgChart>` never bundles it.*

**Making drift hard.** A second component that mostly copies the first is where a prop gets handled in one and forgotten in
the other. Six mechanisms, each with a check that fails when the property it protects is broken:

| Mechanism | Where | What breaks it |
|---|---|---|
| One implementation; the shells hold no logic | `Chart.shells.test.ts`: each shell at most 14 code lines, no hooks, no control flow, one `<ChartCore>`; the value-import graph of `lite.ts` never reaches `core/canvas`, `core/hit`, `core/signals` or the capability modules | a hook, a branch or a helper in a shell; a value import of a capability in `ChartCore` |
| Props parity | `parity.assert.ts` (type-only, in `pnpm typecheck`): every `ChartProps` / `ChartHandle` key is shared (same type), interaction-only or excluded with a reason, in the lists of `svg-chart-types.ts` | a new prop on `<Chart>` nobody decided about; a shared prop whose type differs |
| Type contract | `Chart.types.test.ts` compiles `type-fixtures/`: what must compile, what must fail on exactly the marked lines, and that a prop added to `ChartProps` or a method added to `ChartHandle` makes `parity.assert.ts` fail | loosening the union on `interaction`; a parity assertion that no longer fires |
| One test matrix | `testing/variants.tsx`: `forEachVariant(needs, (Chart, variant) => …)` runs each component test on `Chart`, `SvgChart` and `SvgChart+interaction`. A test declares `svg`, `canvas`, `interaction`, `signals`; a variant that lacks one asserts the documented failure (the runtime report, or the refusal) in its place; the plain variant refuses interaction props and the event-stream report, so a test cannot pass vacuously on a variant that ignores what it exercises | a behaviour that differs between variants; a test that needs a capability it did not declare |
| Matrix coverage | `Chart.matrix.test.ts`: no test file may render `<Chart>` outside the matrix unless listed in `DIRECT_CHART_TESTS` with a reason (stale entries fail) | a new test written against `Chart` directly |
| Output parity | `Chart.corpus-parity.test.tsx` (in `pnpm test`): over every corpus spec, server markup, a client mount and hydration of `<SvgChart interaction>` and `<SvgChart>` equal `<Chart renderer="svg">` byte for byte, with no `data-datum` attribute anywhere; the a11y overlay is in the compared DOM | any markup, attribute or a11y difference |

The browser gate, the bundle-shaking gate (module assertions on the esbuild metafile), the budget and `verify:publish` add
the real-browser behaviour and the size/import guarantees ([PERFORMANCE.md](PERFORMANCE.md#bundle-sizes), [TESTING.md](TESTING.md)).

## Side effects and tree-shaking

The package manifests declare `sideEffects` so a bundler can drop every module an app does not use: each of `@aster-charts/core`, `@aster-charts/react` and `@aster-charts/vl` lists the files below.

A blanket `false` would be wrong because several documented imports work only through a module's top-level effect. The audit covered every module in `packages/{core,react,vl}/src` for top-level effects (registrations, `globalThis` writes, polyfills, prototype patches, mutable singletons whose initialisation matters, imports done only for their effect).

Everything else that runs at import time only fills the module's own tables (`scale.ts` registers the scale types into its own map, `locale.ts`/`format.ts`/`time-format.ts` build their default locale, the `geo-*` ports and `time.ts` build their own constants and caches, `data-format.ts` registers the `json` reader in the registry it reads from), so it stays whenever the module is used and needs no listing.

| File (dist) | Effect | Why it must be listed |
|---|---|---|
| core `addon-geo.js` | assigns `geoRegistry.buildProjection/projectedShape/defaultPath/contourRun` and registers the geo expression functions | `import '@aster-charts/core/geo'` exports nothing used |
| core `addon-transforms.js` | bare `import './transform-extra.js'` | the entry only exists for its effect |
| core `label.js` | `transformRegistry.set('label', ...)` | imported bare by `addon-transforms.js`; listed in `sideEffects`, without which a bundler drops the import and `label` is missing |
| core `transform-extra.js` | `transformRegistry.set(...)` for every type of `TRANSFORMS_ADDON_TYPES` except `label` | reached only through the bare import above |
| core `stats-functions.js` | a top-level loop of `registerExpressionFunction` for the distribution functions (`sampleNormal`, `quantileNormal`, ...) | imported bare by `addon-transforms.js` (and by `transform-stats.ts` for its values); a bundler that drops it as side-effect free loses the functions from the expression language |
| core `addon-load.js` | `dataFormatRegistry.set('csv' \| 'tsv' \| 'dsv' \| 'topojson')` | `import '@aster-charts/core/load'` for the readers alone must register them |
| core `guide-caption.js` | `installGuideCaptions(...)` into `render.ts` | imported bare by `index.ts` and `dom.ts`; without it axis/legend `aria-label` captions vanish. Canvas and hit never import it, so they do not pay for it |
| core `part-*.js`, `parts-evaluate.js`, `parts-signals.js`, `parts-all.js` | `installPart(...)` into `engine-parts.ts`'s slots | imported bare by the entries that carry the parts (below) |
| core `limits-meter.js`, `regex-screen.js`, `legend-build.js`, `easing.js` | `installPart('limits' \| 'regex' \| 'legend' \| 'ease', ...)`: each is its part's own module | imported bare by `parts-evaluate.js`, which the entries that evaluate import (and `limits-meter.js` by `addon-load.js`, which can open a limits scope) |
| core `index.js`, `addon-dom.js`, `entry-signals.js`, `entry-hit.js`, `entry-canvas.js`, `entry-png.js`, `lean-full.js`, `lean-signals-full.js` | bare imports of the parts their functions read | the entries re-export their implementation modules; a bundler that sees a module with no code of its own as side-effect free drops its bare imports, and the synchronous API loses its parts. (A React module never re-exports one of them: `@aster-charts/react`'s `createChartSession` is a function of its own, so an app that does not call it does not carry the parts) |
| core `lean-all.js` | `installPart(...)` of every part, by a call when the module runs | `import '@aster-charts/react/all'` (through the react entry below) puts every part in its slot and nothing else uses it |
| react `all.js` | the bare import of `@aster-charts/core/internal/all` | the entry exists only for that effect: a bundler that dropped it would leave the shells waiting for parts the app asked to have up front |
| react `vl.js` | `registerVegaLiteCompiler(...)` (internal to the package: `vl-registry.ts`; a `globalThis` registry under `Symbol.for('@aster-charts/react/vega-lite-compiler')`) | `import '@aster-charts/react/vl'` |
| react `vl-all.js` | the bare imports of `@aster-charts/vl/internal/all` and `./vl.js` | `import '@aster-charts/react/vl/all'` exists only for those effects: the compiler registered and its check in its slot, in the bundle |
| vl `part-check.js`, `lean-all.js` | `installVlCheck(...)` into `check-slot.ts`'s slot | imported bare by the entries that carry the Vega-Lite check (below) |
| vl `index.js`, `lean-full.js` | the bare import of `part-check.js` | `compile` of `@aster-charts/vl`, and `@aster-charts/vl/internal` outside a browser build, compile synchronously only with the check in its slot |
| react `worker-entry.js` | `globalThis.onmessage = ...` | `import '@aster-charts/react/worker-entry'` is the worker's whole body |

### How the manifests are checked

`scripts/check-bundle-shaking.mjs` (`pnpm check:bundle`, a `pnpm check` gate) bundles a tiny app per documented import pattern with esbuild (production, tree-shaking), executes the bundle in a fresh node process (jsdom where it needs a DOM) and asserts the behaviour: Vega-Lite registered and rendered, geo projections, rare transforms, URL and inline csv data, `<Chart>` on the server and the client, `useChart` with and without serialising, `/ssr` hydration, the worker handler and the worker entry, the dom/canvas/hit/signals add-ons, `<SvgChart>` alone and with `interaction` (asserted on the esbuild metafile: no `core/canvas`, no `core/hit` or `core/signals` without the capability), the lazy `await import('@aster-charts/core/geo')` form, and negative controls (without the add-on the spec asks for it).

`node scripts/check-bundle-shaking.mjs --blanket-false` simulates `"sideEffects": false` and must fail (the patterns that live on an import effect do; `scripts/bundle-shaking.test.mjs` asserts the names of the ones that must).

`--bundler vite` runs the same patterns through Vite/Rollup (a vitest dependency in the pnpm store; not a gate).

`pnpm verify:publish` repeats the exercise on the installed tarballs.

## Scales

Scales are built from a spec in `packages/core/src/scales.ts` (the spec read into typed settings: signals, named ranges, scheme and step ranges; then the type, the options applied by name, and the fit of domain, bins and range), over `scale-domain.ts` (what a spec may refer to: signals, datasets, the view size; and where a domain comes from: literal, field, several fields, sorted categories).

- The scales themselves are Aster's own models of what `vega-scale` and d3-scale do. `scale-continuous.ts` holds the mapping model (domain, range, interpolator, clamp, unknown, compiled into a piecewise function and its inverse) with the `Warp` that bends it, the linear scale, and the axis members every continuous kind shares (ticks, nice, tickFormat); `scale-warped.ts` holds the warped kinds (identity, pow, sqrt, log, symlog) and the gradient model of the sequential and diverging colour scales; `scale-calendar.ts` the time and UTC scales over a tick-ladder table; `scale-discrete.ts` a lexicon of categories under ordinal, band and point; `scale-classes.ts` the scales that cut numbers into classes (bin-ordinal, quantize, threshold, quantile). The warped kinds and the classes are the engine's `scales` part, the calendar scales its `time` part (`engine-parts.ts`), loaded when a spec makes one.
- `scale.ts` is the registry (types, kinds, inverse members) with the tick and legend-label choices, interpolators by name, colour schemes and gradient stops; `scale-d3.testlib.ts` (a barrel the differential tests import, not shipped) only names the constructors together.
- They sit on `arr.ts` (ticks, bisect, quantile, exact sum, interning map), `interp.ts` (interpolators) and the colour schemes (`scale-schemes.ts`).
- They are not line-for-line ports: the observable behaviour (values to the last bit, tick positions, error messages) is pinned by live differentials that run the real packages in the same process (`differential-scale-spec`, `-scale-spec-gen`, `-scale-options`, `-vega-scale`, `-scale-gen`, `-scale-helpers-gen`, `-log-ticks`, `-d3-interpolate-gen`, `-d3-array-gen`), and the structure is free.
- Tick generation is Aster's own: it gives the same tick positions and labels as Vega's (pinned by those differentials), below the built-in item ceiling, past which a spec-driven tick or calendar count is refused (docs/LIMITS.md).

## Transforms

Eager data transforms are dispatched by `applyTransform` in `packages/core/src/transform.ts`; the implementations are in `transform-basic.ts`, `transform-agg.ts`, `transform-window.ts`, `transform-stats.ts` (its regression and loess fits and `sampleCurve` are in `curve-fits.ts`) and `transform-extra.ts`. Each is a function from input rows to output rows. A row another dataset, a hierarchy or an index holds is never written; rows the pipeline made itself (owned) may be written in place instead of copied (`ownsOutput` in `transform.ts`), and `force` moves its rows in place, as vega's do. The exported `applyTransforms(rows, transforms, ctx, source, owned)` writes onto the caller's rows only when the caller passes `owned = true`. Every parameter is resolved from the table of the transform's definition first (`param-resolve.ts`): a `{signal}`, a field written `{expr, as}` or `{field, as}`, a comparator's `{expr}`.

- **Dispatch.** The dispatch handles: `formula`, `filter`, `collect`, `sample`, `fold`, `flatten`, `bin`, `impute`, `aggregate`, `joinaggregate`, `window`, `stack`, `extent`, `lookup`, `pivot`, `sequence`, `identifier`, `timeunit`, `stratify`, `contour`, `graticule`, `geoshape`, `project`, and the transforms of the `@aster-charts/core/transforms` add-on, which must be loaded first (`TRANSFORMS_ADDON_TYPES` in `@aster-charts/core/addons` is the list; `contour` and a projection need the `@aster-charts/core/geo` add-on).
- **Mark transforms.** Every transform of a mark runs on the mark's encoded items, after the encode and the mark's defaults, as vega-parser's mark transforms do (`transformMarkItems`, for group marks too): it reads the items (`datum.x` is what the encode gave the item, `datum.datum` its data) and writes onto them, and the items are drawn by what it wrote; a transform that works on copies of its tuples has them written back onto the items they came from. A mark's `identifier` numbers its items from the view's counter, after the datasets, and an item keeps its number from one evaluation to the next (it is the item of the same datum).
- **Unknown types.** Any other type is a `SpecParseError` (`Unrecognized transform type: "<type>"`) from `compileChart`, as `vega.parse` refuses it, so it never reaches the dispatch.
- **Coverage.** Option coverage follows Vega's, case by case, through the transform vectors and the transform matrix ([TESTING.md](TESTING.md)); the deliberate differences are listed under "Deviations from Vega".

`TransformContext` provides an `ExpressionRuntime` (for formula/filter), the signal values, a cross-dataset lookup for `lookup`, and the hierarchy and projection tables for the geo/hierarchy operators. Transforms run sequentially per dataset inside `evaluateChart`.

## Rendering

The SVG serializer in `packages/core/src/render.ts` walks the `SceneRoot` tree and emits SVG with the structure of `vega-scenegraph`'s SVG renderer: `mark-*` groups with Vega's classes, `role`, `aria-roledescription` and `aria-label` (axes, legends and titles are `mark-group role-axis` / `role-legend` / `role-title` containers around the item group and its per-mark containers), clip paths and gradients as `<defs>`. The captions are one implementation shared with the accessibility tree (`buildA11yTree`). The conformance canonicalizer compares painted records (geometry, paint, text, order) and, separately, this structure (`N-structure` in `packages/conformance/src/normalize.ts`: every group's class, role, `aria-*`, nesting), so neither can drift. Key design concerns:

- **Frame (plot bounds)** — rendered as a path with 0.5-pixel alignment when the view has a stroke, matching Vega's cell boundary; the view content sits in a `<g>` translated by the padding.
- **Mark dispatch** — `renderMark`/`switchMarkup` (`render.ts`; `markItems` in `dom.ts`, `renderGroup`/`renderMark` in `canvas.ts`) route on `marktype` (`group`, `line`, `area`, `symbol`, `rect`, `rule`, `text`, `trail`, `path`, `shape`, `image`, `arc`); each mark kind has one `*Attrs(item, sink)` function (see "Renderers, the DOM patcher and hit testing" above).
- **Guides** — an axis, a legend and a title are each a few marks defined by encode blocks, with Aster's own description of what a guide is (`guide-encode.ts`: `propsOf` reads a property from the spec, then the config; `setChannels` files it under `enter` or `update`; `customize` lays the user's `encode.<part>` over it; `withStyleDefaults` fills what is left from `config.style`; a `null` is a value that reaches the item).
  - `guide-axis.ts` describes an axis by the way it runs and the side it faces and places it from what was measured; `guide-legend.ts` and `guide-title.ts` do the same for legends (entries, gradient strip or bands, title) and titles (with the stack of a view's legends placed by `placeLegendStack`).
  - `trellis.ts` is the grid layout over boxes (`placeGrid`) that facets, a legend's entries and a view's legends share.
  - Their output is Vega's (a property, an `encode` block or a `config.style` reaches an item the way it does there, for every property rather than a list of them, and positions come from the same arithmetic), which the generated differentials in `docs/TESTING.md` hold them to.
  - The discretizing scales' legend labels are `labelFormat` / `labelValues` (`scale.ts`).
- **Scopes and an aborted pass** — see the subsection below.
- **Path numbers** — paths produced by the shape code (lines, areas: `shape.ts`; symbols, arcs: `render.ts`) are written with the three-decimal rounding Vega's d3-path buffers apply (`digits = 3`); rect and frame paths are written with raw doubles, as Vega does. The conformance canonicalizer does not paper over either.

### Scopes and an aborted pass

`spec-structure.ts` walks a spec in vega-parser's order and scoping (a data set name may repeat in a nested group but not in one scope).

- **Rank order.** Vega's dataflow runs its operators in rank order and stops at the first one that throws: one error is logged and the scenegraph is what the operators before it made.
- **Ranking.** The operators of a scope are ranked in the order vega-parser writes them (signals, projections, scope datasets, scales, axes, marks, legends, title; `stepOf` in `runtime.ts`: -2, -1, -0.75, -0.5, then the axes, marks, legends and title), the scopes of a group's items (instances) after the whole scope the group is in, level by level, so a failure anywhere decides what the other scopes got.
- **Aborting.** The first pass of a build records each failure as an `AbortPoint` (an instance and a step of its scope; `failPass` in `runtime.ts`: a mark's or a group's encode, an entry of a guide's encode, a signal, a scale, a group's own dataset whose inline rows are not tuples, an axis whose ticks cannot be made, a legend whose entries cannot be listed, a projection, a layout that throws) and picks the earliest; the second builds only what ranked before it, and the error is logged once.
- **Layout operators.** What vega's layout operators did is part of it: the layout of a group is ranked after the last scope below it that has marks, so it ran only where the pass went past all of them (a scope the pass did not reach leaves the guides of the groups above it unlaid-out, `GuideScope.unsettled`); a gradient legend's labels and a symbol legend's entries are operators of their own, ranked after the scope's guides, or in instances two levels down.
- **Late signals.** A signal of the view that reads data or a scale is ranked after every other operator of the view's scope: it is a point after the title (`lateSignal`), what reads it is made bare (`LateTaint`), and a mark's transform or sort stops the pass after the mark is made (after its encode: `afterEncode`).
- **Late-ranked failures (C205).** A scale whose domain reads data in its own scope, and everything that reads it (a mark's encode, an axis's ticks, a legend's entries, a mark's layout), is ranked after every operator that reads no such scale. An operator that fails *among them* -- a `frame` / `scope` mark's layout, an encode over a late scale (`lateScale`) -- leaves everything ranked before it made: the marks that read no late scale are made, encoded and measured, the ones that read one are joined and left bare, a group mark's items are made and hold nothing (`lateStop`). An operator that fails *before* them (any other: an encode, a tick count, a title, a strip) leaves the late scales unevaluated (`ranksBeforeLate`, `LateTaint.scales`): the marks that read one are bare, a legend over one has its title and no entries, no guide over one has a caption, and an axis over one has no ticks -- refused like any half-built axis. The same walk runs inside every group item, over the scales of its own scope; a group item's layout reads an authored mark by its role as the view's does (`axis`, `legend`, `title`, `frame`, `scope`). `mark-role-config-vs-vega.test.ts` generates host x failing operator x mark x axis x legend x title against vega.
- **Group marks.** A group mark's items are encoded first, in the scope the mark is in; its transforms (any a mark may have: one that makes or drops tuples is refused when the spec is parsed) run on them and write onto them, then its sort, and only then is what each item holds made.
- **Refused.** A scale ranked late in its own scope leaves a scenegraph Vega cannot serialize (refused here), whether its ticks fail or the pass stops before the scale was evaluated. So is a group mark whose `role` is a guide's (`axis`, `legend`, `title`, or a prefixed one that holds anything): vega parses what it holds in the scope around it and attaches its marks over the marks of its container, by position, so what it draws depends on the number of rows of its data (`SpecParseError`, [ERRORS.md](ERRORS.md#deliberate-differences-from-vega)).
- **Pinned by.** The differentials `axis-ticks-failure-vs-vega.test.ts`, `differential-abort-trees.test.mts` (random trees with failures at random places) and `differential-guide-partial.test.mts` (every channel of every guide mark) pin the rules.

## Conformance

The conformance harness (`packages/conformance`) uses the real Vega and Vega-Lite packages, pinned in its devDependencies, as the oracle. Its gates (the list that runs is `scripts/gates.mjs`; counts and commands are in [TESTING.md](TESTING.md)):

- **SVG corpus** (`src/run.ts`): every `corpus/*.vg.json` (raw Vega) and `corpus/*.vl.json` (Vega-Lite, compiled by upstream `vega-lite`) is rendered by real Vega (headless) and by `@aster-charts/core`'s `renderSpec`, both canonicalized by `src/normalize.ts` and diffed. The canonicalizer records every paint, geometry and text attribute, the full transform and the paint order, and normalizes only representation (each normalization has its reason in the file); `normalize.test.ts` plants one difference at a time and requires it to be reported.
- **Vega-Lite corpus** (`src/run-vl.ts`): the same `.vl.json` entries compiled by `@aster-charts/vl` (not upstream), diffed against the upstream-compiled render, and the Vega `@aster-charts/vl` emits is also rendered through real Vega, which must not error or warn.
- **Scene differential** (`scripts/scene-diff.mts`): resolved scales per scope, mark and item multisets, and paint order compared with Vega's scenegraph before anything is serialized.
- **Guide captions** (`a11y-parity`), **transform option combinations** (`transform-matrix`), **schema sweeps** (`src/run-sweep.ts`: one generated chart per property/value of the Vega, Vega-Lite and signals schemas, and `src/sweeps/values.mjs`: one fixed chart per journey with a column of awkward values), **differential fuzzing** (`fuzz`), and the **real-browser** gates (Chromium text metrics, canvas pixels, batched-SVG pixels, signal event streams, React interaction).
- **Oracle vectors**: per-library input/output pairs recorded from the pinned packages and replayed by `pnpm test`.

Most corpus entries set explicit numeric `width`/`height` and `autosize: 'none'` so layout is deterministic, but nothing enforces it: many specs do not set a top-level `autosize: 'none'` or a numeric top-level `width`/`height`, so autosize and container sizing are exercised by the gate too. Headless text metrics are matched by reimplementing Vega's estimate (`~~(0.8 * len * fontSize)`, see [FONTS.md](FONTS.md)).

### Gap probes (`packages/conformance/probes/`)

Known-incomplete areas are captured as feature probes under `probes/` and run via `pnpm probe`. A probe renders the same oracle diff as the corpus but documents a gap: a failing probe is allowed, but a probe that passed must keep passing, which the `probe` gate (`pnpm probe -- --min-pass 2`, in `scripts/gates.mjs`) enforces. When a gap is implemented the probe is promoted into `corpus/`.

## Deviations from Vega

Aster matches Vega's output wherever the oracle can be run; where it deliberately does not, the difference is in the code with a comment and is listed here. Safety deviations (bounds on time, memory and input) are in [LIMITS.md](LIMITS.md): `limits` are opt-in, best-effort budgets (the ambient meter in `limits.ts`), a small set of built-in ceilings holds without them for the inputs a tiny spec can use to exhaust the process, and a killable worker is the hard guarantee for untrusted specs.

Every difference a gate holds as still differing (`scripts/lib/expected-differences.mjs`, the label test's `KNOWN_BROWSER_DIFFERENCES`) has a row below that names its case in backticks, and a row that names a case no table holds is a difference that was fixed: `scripts/docs-claims.test.mjs` fails on both, so the rows and the tables move together.

| Area | Aster | Vega | Why |
|---|---|---|---|
| Randomness (`sample`, `ci0`/`ci1` bootstrap) | seeded LCG (`SEED`), a pure function of the rows | `Math.random` | an incremental evaluation must equal a fresh one; with the same stream the draw equals Vega's (pinned by vectors) |
| Input mutation (`joinaggregate`, `window`) | write onto copies | write onto the input tuples | engine-owned snapshots and scenes are never mutated |
| A dataset made from another whose FIRST transform is a `collect` with a `sort` | sorts a copy: the source keeps the order it was given for every reader (a `line`, `area`, `trail` or `text` mark over it, another dataset derived from it) | the collect sorts the array it shares with its source in place, so every reader of the source sees the rows re-ordered, and which readers is a matter of which datasets happen to be derived from it | Vega's aliasing, not a behaviour a spec can rely on: `data/<name>` would change order when an unrelated dataset is added. Compared in `differential-sort-ties.test.mts` (held, and required to still differ, by `differential-sort-ties: a line over the source` and `differential-sort-ties: a text mark over the source`). In the corpus no spec has the shape; in the gallery `donut-chart-labelled` has it on a dataset no mark reads, so it cannot show |
| Lookup tables | prototype-less | plain objects | a data value such as `constructor` is a key, not an inherited member |
| Tip of a dashed round-cap stroke in the `label` avoidance bitmap | the cap is a 13-gon-style disk polygon, so the tip pixels carry the alpha of a true circle | Chromium's cap tip is asymmetric (about 0.1 px more at the bottom than the top for a horizontal dash): the pixel the circle's 0.005 px² sliver touches is empty there | a label may be dropped where Chromium places it (one generated spec, held by `label-1006` in `label-generated-vs-vega.test.ts`, which fails when it starts to agree); the cause is established (the 3 px dash end, a sliver of 0.005 px² the 13-gon keeps and Chromium's asymmetric cap tip does not), and closing it needs Skia's top-anchored curve walking and a re-calibration of the curve subdivision in `raster-edges.ts` ([ROADMAP](ROADMAP.md#2-open-work)) |
| `bin` without `extent` | derives the extent from the data | "Missing required bin parameter" | a documented extension the Vega-Lite compiler's output never needs (held, and required to still differ, by `differential-transforms: bin: extent omitted`) |
| An empty ring (`[]`) in a polygon, measured (`geoBounds`, `geoArea`, `geoCentroid`, with or without a projection, and the planar measures of a path) | adds nothing: the measure is that of the geometry without it (`Polygon [[]]` alone has the bounds and centroid of an empty geometry) | d3 closes the ring onto the vertices and range an earlier ring, or an earlier CALL, left behind: its answer depends on what was measured before | the measure of a geometry is a function of the geometry (pinned against d3 without the empty rings by `differential-geo-empty-rings`) |
| A shape drawn with no projection whose coordinates are numeric strings (`["35", "24"]`), in a view that measures its marks | bounded by its numbers | vega's default path hands the strings to its bounding context, which adds a radius to them by string concatenation (`'35' + 4.5`), so the view grows by the digits | the picture is the same; only vega's measurement of it is a defect |
| `copy('projection')` | an opaque handle on the projection as it was, which `scale`, `invert`, `range`, `bandwidth`, `copy` and the geo functions take in place of its name | a copy of the projection (a function) | the sandbox never hands a built-in a function; everything an expression can do with the copy gives vega's value (`differential-geo-functions`) |
| A `{signal}` two lists deep in a projection parameter (a `clipExtent` corner: `[[0, 0], [{signal: 'w'}, 100]]`) | resolved | left as the unresolved reference (the dataflow resolves the entries of a parameter list, not of a list inside it): the projection clips to `NaN` | do not reproduce an upstream defect; one that throws and reads a dataset is logged after the marks are made in both, any other stops the pass in both |
| `{signal}` inside a nested list of a scale `range` (`[[0, {signal: 'width'}]]`) | resolved | left as the unresolved signal reference object (the dataflow resolves the entries of a parameter list, not of a list inside it), so the range holds an object no channel can use | do not reproduce an upstream defect; a top-level entry (`[0, {signal: 'width'}]`) is resolved in both. A literal `domainRaw` list is refused in both (`Unsupported object`) |
| Signals written into a running chart: `retained` | continues the view it is given (`RuntimeInput.retainFrom`, `<Chart>`'s running-view session): its axes' tick order and its `pad` autosize, as vega's view; once the rows a mark is drawn from came or went (not appended), and from then on, renders the fresh result | the running view retains its join orders and its first autosize, so its second render can differ from its own fresh render | an evaluation is a function of its inputs, the scene it continues among them (fresh == incremental given the same scene); a mark's item order after rows came or went is the join's history, which the rows do not tell. The sweep counts the fresh steps as `retained` and the gate has a ceiling that can only be lowered. In full: [INTERACTION.md](INTERACTION.md#signals) |
| Rows a filter lets back in after a signal change (a moved threshold, a scale the filter reads) | in source order, as a fresh evaluation has them | after the rows the filter kept: the order depends on the history of the running view (`t` = 0..5 under `datum.v >= cut` with `cut` 3, 5, 2 is `5, 2, 3, 4` in Vega, `2, 3, 4, 5` in Aster) | an incremental session must equal a fresh evaluation, as for `retained` above; the `identifier` numbers of the rows are Vega's (compared per row by `identifier-order-vs-vega.test.ts`) |
| The numbers an `identifier` gives after the rows change (`data-source-list.vg.json`: a row of `a` appended) | a kept row keeps its number and an added row takes the next of the view's counter, as in Vega (`k:i0` 1:1 1:8 3:2 4:3 1:4 2:5 1:9 1:6 2:7 1:10); the added rows sit where their source rows are | the same numbers; the added tuples come after the others (1:1 3:2 4:3 1:4 2:5 1:6 2:7 1:8 1:9 1:10); a fresh view numbers every row from 1 (1:1 1:2 3:3 ...) | the numbers are the running view's in both, so an incremental session does not number the rows as a fresh evaluation of the same rows does; the incremental oracle compares the numbers as identities and pins what they are against vega (`identifier-order-vs-vega.test.ts`), and `pnpm conformance:diff` compares such specs with a chart taken through the same states |
| `modify(name, ..., tuple)` / `remove` with a tuple read back from `data()` | the tuple is compared by value | the tuple is compared by identity | the evaluation does not hand out its input rows |
| `datum === src` where `src` holds an item's datum | true for that row's items, its row in a formula and the items of other marks over it (each copy of a row records the tuple it stands for; the equality operators compare tuples) | the very tuple object everywhere | the same result; the engine copies a row where vega writes onto it. A tuple a transform makes from scratch (an aggregate's) is a new tuple each time the transform runs again, where vega keeps a group's tuple |
| A pipeline whose steps read what a later step writes (see "What vega's tuples carry from run to run") with a `filter` in it, or whose rows a stream appends to | the pipeline runs from its rows afresh | after a filter, the later steps visit the tuples it lets in as added ones (a formula computes them alone, a window its touched partitions) and the dataset lists them after the ones it kept; appended tuples are added ones while the others keep what they carry | both need the tuples a run adds and removes followed step by step (vega's ADD/REM pulse), which the engine does not model; `tuple-history-types-vs-vega.test.ts` holds that the filter case still differs |
| The first firing of a `{signal}` handler that a scope declares on a signal of an enclosing scope that never pulsed | fires | swallowed (an internal flag of the operator) | no Vega-Lite output relies on it |
| A tooltip whose value reads a signal a pointermove sets (`hoverX` from `invert('x', x())`) | shows the value for the move's own signals, re-resolved on the scene the move renders | shows the value the previous pointermove left: its tooltip handler is called as the move is handed over, before the dataflow run the move starts (one move behind, on both renderers) | the user's decision: the tooltip shows what the chart says at the pointer; a lag has no use. Pinned by `pnpm conformance:selections` (the chart-bench survival case: each move to a new x shows that x at once, and equals vega one move later) |
| The pointer leaving the marks for an axis (a part with no `tooltip`) | hides the tooltip, on both renderers | its canvas hides it; its SVG keeps the last one shown (its handler only acts on an item with a `tooltip`, and the mouseout of the item left does not reach it there) | the user's decision: a tooltip belongs to the item under the pointer; vega's two renderers disagree and Aster takes the canvas's on both. Pinned by the same case (and the gate checks vega's svg still keeps it) |
| A pointer move over a chart in a browser build before the hit index arrives (a tooltip, a click's point selection or an item cursor, no signal loop) | picks nothing: no tooltip, a click selects no point, the cursor is the default; the next move after it arrives picks, nothing is replayed | picks from the first move | the index is a part loaded two frames after the chart is drawn (or at the first move), so it is never part of the mount; a chart that binds the signal loop waits for it with the loop |
| Unsupported or unknown features | throw a typed error naming the feature | some are silently ignored | no silent wrong charts; see [ERRORS.md](ERRORS.md) |
| A transform `signal` on a transform whose operator's value is vega's internal state (every type `signalValueOf` in `transform-params.ts` does not list: an aggregate's cell map, a filter's bit set, a layout's simulation or tree) | an opaque object, the same one every evaluation, that stands for the operator: a `require: {signal}` orders evaluation as in vega | that internal state (an aggregate's cell map, a filter's bit set, a simulation, a path generator) | it is no public value of vega's; where the operator's value is data (bins, extent, the rows returned or added, a pie's values, an identifier's counter, null) the signal is that data, as in vega (`transform-signal-outputs-vs-vega.test.ts`) |
| A view `width` / `height` that is a string which is no number (`'x'`) | 0: the view is sized by its content | the string, so the document's size is `NaN` | there is no document to match; a numeric string (`'200'`) is that size in both (`view-signals-vs-vega.test.ts`) |
| A mark `type` written as a list holding a name (`['rect']`) | refused when compiled, as any type that is not one of vega's names | looked up by name and drawn, with quirks of its own (`['group']` draws its group item without its contents, `['text']` gets another ARIA role) | schema-invalid input with no single meaning; pinned by `mark-type-vs-vega.test.ts` |
| SVG output of dense marks (`denseMarks`) | batched `<path>` chunks; pixel parity gated by `pnpm conformance:batch` | one element per item | node cost of large SVG; opt-out with `denseMarks={false}` |
| `force` that keeps running (`static: false`, `restart`) | the layout of the first tick, a pure function of its inputs; no animation | the simulation keeps ticking on a timer, the picture at the first frame is the first tick | the engine renders a snapshot; a spec that animates needs the event loop's timers |
| Signal-valued `url` of a dataset | `loadSpecData` loads the url for the signal's initial value, evaluated over the signals the url reads in its own scope (a group mark's signals shadow the view's) and the host's `signals`; `<Chart urlLoad>` loads again whenever the urls those signals give change, a change made inside the chart included (a bound input, an event handler); `useChartData` loads again when its `signals` change | a dynamic loader that reloads whenever the signal changes, also from inside the view | the load is the host's: no `urlLoad`, no fetch (a static spec is loaded once by `loadSpecData`); with `urlLoad` the chart fetches under the host's required URL policy, aborts a load a newer url supersedes (vega lets its request finish and draws the last url's rows: the same picture, pinned by `pnpm conformance:url-reload`), keeps the previous rows while the next url loads and reports a failed load through `onError` without removing the bound inputs |
| A url dataset's format | its `format.type`, `json` by default (the url's extension is not read); a body that is not JSON is `[aster] invalid JSON data` | the same format; a body that does not parse is logged (`Data ingestion failed`) and the text becomes one datum | no silent wrong charts |
| Oracle crashes | not reproduced (TypeErrors upstream) | crash | the sweeps count these as `node-error` |
| A `window` frame that ends outside its partition, or before it starts (`frame: [1, null]` on the last row), with `first_value` / `last_value` or a peer stretch | answers: the frame as the offsets put it, an aggregate over the rows it holds, `null` for a first or last value with no row at that end | the peer stretch and `first_value` / `last_value` read a row that is not there: TypeError (`Cannot read properties of undefined`) | an engine error is no outcome a user can act on; pinned over generated cases (`differential-transforms-generated`: every one of the cases vega crashes on is answered) |
| A `flatten` of a field a row holds as `null` or `undefined` | `TypeError: [aster] flatten: a row holds undefined in the field "a", not an array to flatten` | `TypeError: Cannot read properties of undefined (reading 'length')` | the same failure with a message that says which field; pinned over generated cases |
| A line or an area whose `interpolate` names no curve (an unknown name, `monotone-x`, `monotone-y`: vega's one monotone curve is `monotone`, by the mark's orient) | the error vega's bounds throw is logged once, the pass stops there as in vega, and the mark is drawn in the linear curve | the same error is logged and the view does not render (`curve is not a function`); a name that is an inherited member of vega's table (`toString`) is refused when the spec is parsed (`Operator not defined: undefined`) | the renderers draw any scene they are given; the picture and the log are decided in one place (`resolveCurve`, `bound-failure.ts`), and `bound-failure-vs-vega.test.ts` holds the log, the view size and the canvas to vega |
| An `area` with `interpolate: "bundle"` (d3's bundle curve has no area form) | drawn: the bundle curve along its top and the baseline back, as d3's area draws any other curve | `output.areaStart is not a function`: the view does not render | do not reproduce an upstream crash; the geometry differential (`geometry-vs-vega.test.ts`) does not generate it (a line with `bundle` it does), and a vega failure of any kind it does not list fails it |
| `countpattern` tokens named like `Object.prototype` members (`constructor`, `__proto__`) | counted as data (a null-prototype table) | the token counts live in a plain object, so such a token reads an inherited member and its count is garbage | the count anyone would expect (held by `differential-transforms: countpattern: tokens named like Object.prototype members`) |
| A legend layout parameter (`config.legend.gridAlign`, `rowPadding`, `columnPadding`, `gradientLength`) set to `null` | a null config value is no value: the legend is drawn with its defaults | vega-parser writes `undefined` into the entry layout's expression and `vega.parse` throws `Unrecognized signal name: "undefined"` | a defect of the parser, not a refusal anyone wrote (held by `guide-null-vs-vega: a legend layout parameter nulled in the config`; ERRORS.md) |
| A list of styles on a title's `encode.group.style` or `encode.subtitle.style` | applied in order, as for every other mark | vega-parser concatenates the list into an expression (`nullnull`) and `vega.parse` throws `Unrecognized signal name: "nullnull"` | a defect of the parser (held by `guide-encode-vs-vega: a list of styles on a title group or subtitle`; ERRORS.md) |
| The hit index at the edge of what a pointer can mean (`conformance:geometry`): a view whose bounds reach an infinity, an SVG attribute the browser rejects (`NaN`, a negative width: its own repair), an SVG text (the browser hits its glyph cells, vega's canvas its box), a canvas coordinate beyond 2^24 (the canvas keeps its path in 32-bit floats) | the index answers in doubles, with the box for a text, in the view's own frame | vega's pick asks the browser or the canvas, whose repairs and precision are their own | no pointer position means anything there, or vega's two renderers disagree (held by the geometry gate's entries `view-not-finite`, `svg-attribute-rejected`, `svg-text-glyphs` and `canvas-beyond-float-precision`) |
| `nest` | the rows are the leaves and come out untouched; with `generate` the interior nodes follow them as rows of their own. The group tables have no inherited names, so a group called `constructor` is a group. The `values` of a generated node list the rows as they were before a layout (the layout's fields are on the rows of the dataset); with no keys and `generate`, the root row's `values` is the leaves, not the dataset's own array (a cycle in Vega). A `values` field that is a string is not read as children. `treePath` / `treeAncestors` find nothing in the tree | the tree is built on the live tuples, a layout writes onto them, and the root row holds the dataset's array itself | rows are never written, the dataset array is not aliased into a row, and strings are not made into nodes of characters (held, and required to still differ, by `differential-nest: generate with no keys`) |
| An axis whose ticks fail over a late-ranked scale, with a domain or a title to draw | refused (`[aster] the ticks of the axis ... failed`) | the scenegraph has holes and Vega's own `toSVG` throws (`reading 'marktype'`) | there is no document to match; the cases Vega can draw are matched exactly |
| Names that are members of `Object.prototype` (`toString`) for data sets or scales | handled as any name | `vega.parse` crashes | do not reproduce an upstream crash |
| A member read in an expression of an inherited `Object.prototype` member or of a function's `prototype` (`datum.__proto__`, `datum.constructor`, `[].constructor`, `scale('x').prototype`) | undefined (an own field of that name is read as data) | the built-in object (`Object`, `Object.prototype`) | the sandbox: no expression holds a built-in prototype that a later write (a dataset edit, a transform) could land on |
| `Function`, `eval` or a timer met by a member read | the evaluation fails with `Prevented interpretation of member ...`, reported through the logger | the function | the sandbox: the value cannot be called by an expression, but is never handed out either |
| A host-registered function whose name starts with `is` | a function-valued argument is refused, as for any function but the built-in type inspectors | handed the function | the sandbox: a function a spec reached is never handed to host code |
| `x instanceof f` with an `f` that has its own `Symbol.hasInstance` | refused | runs that host function | the same |
| `vlSelectionResolve` over several tuples of one array-valued field (an interval over a discrete field, several units) | merges into fresh arrays; the store is left alone | the first tuple's own value array is the accumulator and grows in place, so the result and the store depend on it | a read must not rewrite the data it reads; the generated differential keeps such stores out of the resolve comparison |
| Voronoi cells of points with missing or non-numeric coordinates, or with coordinates beyond 1e150 | the call ends and answers once per row; the orientation test is exact | the reference loops forever on some such inputs, and its orientation predicate overflows past 1e150 | no spec may hang the host; the cells of finite coordinates are character-for-character the reference's (`differential-voronoi`, `differential-delaunay`) |
| Decoded topojson positions of a topology without `transform` | fresh arrays | the topology's own position arrays | the output may be modified without changing the topology |
| Label placement over the marks it avoids: what is drawn | the marks are drawn by the coverage-only context (`raster.ts`); a text among the avoided or base marks is a box `floor(0.8 * text.length * fontSize)` wide and `fontSize` high, whatever the text-metrics provider (glyph shapes are not drawn); a contour of more than a million dashes is stroked undashed (as Skia does) | vega-label draws on a canvas (node-canvas in Node, the browser's in a page), glyphs included | no canvas is needed in Node or a worker. Measured: the browser differential (`label-generated-vs-vega.test.ts`, Chromium) finds 9-10% of its generated specs with some label placed otherwise (a pixel of antialiased edge moves one label, which moves the ones after it) and fails above 15%; the Node differential runs vega on this same context, so it pins the placement, not the coverage |
| A treemap with `method: 'resquarify'` across evaluations | each evaluation lays the tree out afresh (as `squarify`); two treemap transforms over one tree in one evaluation share the rows, as vega's do | the rows of the previous layout are kept across dataflow runs, so a later size keeps the earlier row structure | a scene is a pure function of its inputs (ADR 0005): an incremental evaluation must equal a fresh one, and a layout that depends on the one before cannot |
| `dsv` quoting on write with a delimiter that is a regular expression class character (`-`, `]`, `\`, `^`) | quotes correctly | builds a character class from the raw delimiter, which throws or misquotes | do not reproduce an upstream crash |
| Generated bound inputs (`signal.bind`): attributes | only the input types and field attributes an input can safely have (`placeholder`, `autocomplete`, `maxlength`, `min`, `max`, `step`...) | every other key of `bind` becomes an attribute (an `onfocus` key is an inline event handler) | a chart may draw a spec the page did not write (DECISIONS Q1) |
| Generated bound inputs: `name` | a radio group is named with the chart's React id; other inputs have no name | every input is named after its signal | two charts on a page do not share a radio group, and a spec does not choose the field names a host `<form>` submits |
| `bind.element` (an input placed in, or bound to, an element of the page by CSS selector) | not honoured; reported through the logger; an input with a type is drawn under the chart | honoured | event sources and controls are confined to the chart (DECISIONS Q1); see LIMITS.md |
| A bound input whose signal value is `undefined` | a text field shows empty | a text field shows `undefined` | a value the signal does not have is no text |
| Two clipped groups with the same clip rectangle (Vega-Lite's `b1_brush_bg` and `b1_brush`) | one `<clipPath>` (clip ids are content-addressed), and a transparent mark carries `pointer-events="visible"` | one `<clipPath>` per clipped group (`clip1`, `clip2`), and the string renderer writes no `pointer-events` on a transparent item | the clipped output is the same, and equal clip rectangles need one definition; the canonicalizer resolves clip paths to their content, so the comparison passes (found by `vlx-sel-config-selection`) |

## Known Limitations / Roadmap

The open items are in [ROADMAP.md](ROADMAP.md); the feature areas that are not covered are in [LIMITS.md](LIMITS.md) and the `@aster-charts/vl` README ("Throws").

## Verification Commands

`pnpm check` runs the whole gate list (`scripts/gates.mjs`; `pnpm check -- --list` prints it). `pnpm probe` runs the gap probes and prints which pass. `pnpm --filter @aster-charts/benchmarks run budget` prints the bundle sizes against their budgets.
