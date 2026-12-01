# Testing

Aster is tested against the real Vega and Vega-Lite packages, which are the oracle (a dev dependency of `packages/conformance`, never of the shipped packages). This file says what runs where, how to run and write tests, what the results are, and why the oracles are built the way they are.

## What runs where

| When | What runs | Defined in |
|---|---|---|
| Before you push | `pnpm check`: every gate, including the ones that need Chromium (`pnpm check -- --skip browser` leaves them out) | `scripts/gates.mjs` |
| Every pull request and push to `main` | the `ci` job runs `pnpm check` and nothing else; the `unit` job runs the unit tests on Node 20, 22 and the newest major (Node 20 runs only the engine-sensitive differentials and the oracle vectors) | `.github/workflows/ci.yml` |
| Nightly, 03:17 UTC | `pnpm check`, then what is too slow for a PR: the official galleries ([how they are compared](../packages/conformance/gallery/README.md), [the current result and how to triage a failure](../packages/conformance/gallery/TRIAGE.md)), Firefox and WebKit canvas parity, the large incremental and browser benchmarks, the Vega and Vega-Lite schema sweeps, the value sweep and 3000 fuzz seeds; a last step fails the run on any failed or skipped step | `.github/workflows/nightly.yml`, `scripts/nightly-summary.mjs` |
| A release tag | check the tag against the package versions, require the commit to be on `main`, `pnpm check`, pack, then publish; the nightly-only checks do not run here, so look at the tagged commit's nightly first ([RELEASE.md](RELEASE.md)) | `.github/workflows/release.yml` |
| By hand | `pnpm probe`, `pnpm fuzz`, the sweeps with other flags, the benchmarks | the sections below |

```mermaid
flowchart TB
  PR["pull request / push to main"] --> CI["ci.yml, job ci: pnpm check (every gate in scripts/gates.mjs, Chromium)"]
  PR --> UNIT["ci.yml, job unit: Node 22 and newest run the full vitest suite, Node 20 runs the differentials and oracle vectors only"]
  CRON["nightly 03:17 UTC"] --> NCHK["pnpm check"]
  CRON --> NX["nightly-only: sweep-vega, sweep-vl, sweep-values, conformance:gallery, fuzz 3000 seeds, Firefox and WebKit canvas, browser and incremental benchmarks"]
  NCHK & NX --> SUM["nightly-summary.mjs: fails on any failed or skipped step"]
  TAG["tag vX.Y.Z"] --> V["release.yml verify: check-release-tag, ancestor of origin/main, pnpm check, pnpm pack"]
  V --> PUB["publish (environment npm-release, id-token): npm publish core, vl, react with --provenance --ignore-scripts"]
  NX -. "not run by the release workflow: check the tagged commit's nightly" .-> TAG
```

*Verification pipeline: which workflow runs which checks.*

Read on for the gates, then how to write and run tests (corpus cases, reproducers, sweeps, fuzzing, time zones), then the reference results, and last the explanation of the oracles: oracle vectors, live differentials, the canonicalizer and the canvas comparison.


## Gates

The PR gate list is defined once, in [`scripts/gates.mjs`](../scripts/gates.mjs).
Run it with:

```bash
pnpm check                 # every gate, all failures reported
pnpm check -- --list       # the gates, with what each one asserts
pnpm check -- --only conformance,a11y-parity
pnpm check -- --skip browser   # no Chromium installed (not the CI list)
```

CI runs `pnpm check`, plus the `unit` job that reruns the unit tests on other Node majors (it adds no gate); nightly runs `pnpm check` and then the extras below. When a gate is red,
[RUNBOOK.md](RUNBOOK.md) says how to reproduce one failing spec and what each environment variable does.
Two guards keep the list in one place. `scripts/gates.test.mjs` fails if `ci.yml` runs anything but `pnpm check`, the toolchain
setup and the `unit` job's build and vitest run, or if a code block of CONTRIBUTING.md or of this file has a line that is a gate's command. `scripts/docs-single-source.test.mjs`
fails if a paragraph of any other doc, outside this file and RUNBOOK.md, names four or more gates, and if a doc names a `pnpm <script>`
that does not exist. Neither finds a list reworded: they find one copied.

What the notable gates establish: the dependency check parses every import form
and also scans the built `dist` (see `scripts/check-deps.mjs`); `conformance` is
the real-Vega SVG diff over the corpus; `conformance-vl` compiles the Vega-Lite corpus
with `@aster-charts/vl`, diffs it against the Vega-Lite oracle and renders the Vega that
`@aster-charts/vl` emits through real vega (an error or a warning from vega fails the entry);
`verify-publish` packs, installs and imports the tarballs (see [RELEASE.md](RELEASE.md)).

### Command-line options and exit codes

Every command-line entry point of the repository (the scripts a `package.json` runs, plus the few that a workflow or a documented
command runs directly) takes `--help` or `-h`, which prints a usage line and the script's own header comment to stdout
and exits 0 without doing any work:

```bash
pnpm check -- --help
pnpm --filter @aster-charts/conformance run sweep-values --help
node scripts/check-deps.mjs --help
```

An option the script does not declare is an error: the script prints the offending option, the usage line and a pointer to `--help`
to stderr and exits 2, again before doing any work, so a typo such as `--flor 10` fails instead of being ignored. The same goes
for a value attached the wrong way: a script that declares `--name=<value>` rejects `--name value`, and one that declares
`--name <value>` rejects `--name=value`. Positional arguments are not checked, and a bare `--` (what `pnpm run script -- --flag` forwards) is ignored.

The exit codes of these scripts are: 0 for success (and for `--help` and `--list`), 1 when the check failed, 2 for bad usage.
The shared code is `scripts/lib/cli.mjs` (`cli()`); `scripts/cli-usage.test.mjs` runs every script's `--help` and an unknown option
and fails when a script named in a `package.json` does not call `cli()`, so a new script must call it.

### Temporary directories

A test, gate or script that makes a temporary directory removes it: on success, on a failure, on a thrown assertion and when it is
killed. Make one with `makeTempDir` / `withTempDir` from `scripts/lib/temp-dir.mjs` (never `mkdtemp`), and launch a Playwright
browser with `launchBrowser` from `scripts/lib/launch-browser.mjs` (never `.launch(`): the directory goes when the callback ends or
`removeTempDir` is called, and whatever is still alive goes when the process exits or receives SIGINT, SIGTERM or SIGHUP (a `finally`
does not run after `process.exit`). A child process that writes into a directory leaves it to its parent, which owns and removes it
(a SIGKILLed child cannot clean up after itself).

`pnpm check` runs every gate with `TMPDIR` pointed at a fresh directory and fails a gate that leaves anything in it
(`FAIL <gate> (left temp dirs)`, naming the entries; the one exception is tsx's own per-user `tsx-<uid>` directory, a single fixed-name directory reused by every run; keep `TMPDIR` short, since tsx listens on a unix socket under it); `scripts/temp-dir-leaks.test.mjs` plants each kind of leak and watches it fail, and
fails on a `mkdtemp` or `.launch(` call outside the two helpers. Four weeks of gate runs without this left 394 GB of `aster-*` directories.

## Writing a new test

- **Core**: a focused Vitest file beside the module (`packages/core/src/*.test.ts`);
  prefer oracle-vector replay or canonical SVG diff for rendering semantics.
- **React**: use `@vitest-environment jsdom`, `createRoot`/`act`, and patch
  `getBoundingClientRect` for pointer-coordinate tests. SSR tests use
  `renderToString` and (for the strict no-replacement guarantee) `hydrateChart`.
- **Conformance**: add a minimal spec to `packages/conformance/corpus/*.vg.json` or
  `*.vl.json`. Most entries set explicit numeric `width`/`height` and `autosize: 'none'` so layout is deterministic, but nothing
  requires it; a case that needs another autosize or a container size may set it. A composite (concat, facet, repeat) has no root size
  of its own: under `autosize: 'none'` it draws into a 10 px root, so composites keep the default (`pad`) and size themselves by their cells.
- **The corpus is a set of distinct checks.** A spec's name says what it tests, and the spec contains it: delete the property the name
  gives and the oracle's SVG changes (a property that is the default, written out, says so in its `description`). Two entries whose real-Vega
  renders are the same compare the same thing twice, so `pnpm conformance` refuses a new such pair (`packages/conformance/src/corpus-distinct.ts`),
  and refuses a spec whose own marks draw no item unless it is listed with its reason. The two tables that hold the exceptions,
  `packages/conformance/corpus-identical.json` (groups still to be made distinct: none today) and `corpus-no-items.json` (specs whose own marks draw nothing, by
  design, each with its reason), are exact in both directions: an entry that is fixed has to be removed, so they only shrink. `pnpm conformance-vl` prints, under an entry,
  the data warnings real vega raises on vega-lite's own output (an `Infinite extent` is a scale built from no value). Where a spec is the default
  written out (a stack offset `zero`, an align `0.5`), it is kept for that, next to specs where the property bites.
- **What the corpus cannot see.** The SVG carries no tooltip, so `pnpm conformance-vl` compares the tooltip of every item of real Vega's
  scenegraph on the Vega that `@aster-charts/vl` emits against the one it gets from vega-lite's. It compares the first frame of an
  animation (the timer's selection is empty and `filter: {param}` keeps every row), so the `vlx-anim-*` specs pin the compile; the
  stepped clock is `pnpm conformance:signals` (the `anim-*` cases). A Vega-Lite `line` ignores the animation filter (it facets the
  unfiltered data). A `"container"` size takes the Node fallback in `pnpm conformance-vl`; `pnpm conformance:browser` renders those specs in
  a host of a given size. A bound input (`bind`) leaves no trace in a static render; the selection and signal gates drive it.

## Reproducers

Keep failures small and deterministic: no `Math.random` in specs, no clock-dependent
expressions, and no unseeded bootstrap aggregates. Pin dates through data values or
`datetime(...)` expressions.

## Sweeps

```bash
pnpm sweep-vl -- --floor N --min-ok N --max-node-error N --vega-check       # Vega-Lite property sweep
pnpm sweep-vega -- --floor N --min-ok N --max-node-error N                  # Vega schema sweep
pnpm sweep-signals -- --floor N --min-ok N --max-node-error N --max-retained N   # signals written into a running chart
pnpm sweep-values -- --floor N --min-ok N --max-node-error N                # one chart per (journey, column of awkward values)
```

A sweep generates one small chart per property/value of the schema (`--filter substr` runs a subset). It only
passes when cases actually ran, the generated count is at least `--floor`, the number of equal renders is at least
`--min-ok`, nothing differs and Aster crashes on nothing. `--max-node-error` is a ceiling on cases the oracle itself
crashes on (an Aster crash is never reclassified), `--max-retained` a ceiling on `retained` cases. `--vega-check`
also renders the Vega that `@aster-charts/vl` emits through real vega. The signals sweep is a PR gate (`sweep-signals` in
`scripts/gates.mjs`); the other three (Vega, Vega-Lite, values) run nightly with the values in `.github/workflows/nightly.yml`. Raise the floors
when the schemas grow, never lower them. The Vega sweep's three oracle-side node-errors are vega-interpreter's
area `bundle` interpolator (two cases) and a negative trail radius.

What `retained` means in the signals sweep is defined once, in [INTERACTION.md](INTERACTION.md#signals).

## Browser and parity gates

The browser gate (`pnpm conformance:browser`) runs the same oracle protocol in
Chromium with live text metrics. `pnpm conformance:batch` rasterizes the normal and
`denseMarks` SVG DOMs of the same scene and diffs the pixels, so the batched path
(which intentionally stops mirroring Vega's per-item DOM) cannot drift. `pnpm a11y-parity` checks every corpus guide caption
against Vega's own `aria-label`; `pnpm transform-matrix` covers bin/window/stack/
joinaggregate/impute/sequence/identifier/fold/flatten/pivot/lookup combinations. The scene differential (`pnpm scene-diff`)
compares the resolved scenes before serialization, as one tree on each side, at every depth (inside group marks and facets):
the root's and every group item's scales by name (a scale only one side has is a difference), each scope's marks as a sequence
in paint order (vega's `zindex` applied to the oracle's list), each mark's items as a multiset of records holding every encode
channel of the pinned Vega schema's `encodeEntry` that either side carries (a shape-drawn item's path through vega's own shape
generator), paint order wherever painted extents overlap, and group items one by one. Axes, legends and titles are left to the
SVG gates and the guide differentials. A spec whose oracle drew items of which none was compared fails; items, channel values,
marks, group items and scales compared each have a floor.

## Differential fuzzing

```bash
pnpm fuzz                         # 200 deterministic seeds from 0
pnpm fuzz -- --seeds 3000 --start 200
```

`pnpm fuzz:replay` (a PR gate, see `scripts/gates.mjs`) replays every committed reproducer.

A failing seed is written as a standalone spec under
`packages/conformance/fuzz-repro/`; replay it, fix the engine, then promote it into
`corpus/` and delete the reproducer. The nightly workflow runs the conformance corpus,
the Vega, Vega-Lite and value sweeps, 3000 fuzz seeds and the reproducer replay, plus Firefox and WebKit canvas parity.

## Time zones

The repo's default run pins `TZ=UTC` (`vitest.config.mjs`, unless `TZ` is set: a zone given
there is kept), which hides zone bugs (a UTC scale formatted in local time passes there). The `tz-matrix` gate (`pnpm test:tz`) re-runs the zone-aware unit tests
(`*.tz.test.ts`), the live scale-spec differential (every case also runs in each zone inside the test) and
`packages/conformance/corpus-tz` (raw Vega specs rendered by vega and Aster in the same zone)
under `America/New_York`, `Asia/Kolkata` and `Australia/Lord_Howe` (a half-hour daylight-saving offset the other two cannot catch; `ZONES` in `scripts/lib/tz-zones.mjs`; `calendar.tz.test.ts` holds what vega draws in each, recorded by `packages/conformance/scripts/gen-tz-hours.mjs`; the corpus also runs in UTC). Add a case to `corpus-tz` when a fix depends on
the zone. The main corpus runs under UTC only, where a `utc*` time unit and its local twin are the same, so the `timeunit-*-boundaries` cases of `corpus-tz` (timestamps within an hour of a month and a year boundary) are where `utcmonth`, `utcyearmonth` and `{unit, utc: true}` differ from `month` and `yearmonth`.

Three corpus specs are off the Vega-Lite schema on purpose, and say so in their name or here: `vlx-tr-aggregate-default-as` and `vlx-tr-stack-default-as` leave out `as` (the schema requires it; vega-lite names the outputs `max_v`, `min_y`, `v_start`, `v_end`), and the `*-offschema-signal-element` geo specs put a `{signal}` where the schema allows a number (the schema-valid forms are the `*-expr` specs).

## Reference results

Measured on this tree (node v26.13.0, Linux x86_64, `TZ=UTC` unless stated, 2026-11-02). The corpus sizes and every
count that is "N out of the corpus" are checked against the source by `scripts/docs-counts.test.mjs` (in `pnpm test`); the
other results are the last measurement. Every
row is the command in the second column run from the repository root after `pnpm build`; the
result is the summary line it prints. They change with the code: re-run before quoting them.

Every conformance gate prints its verdict last, as `[<gate>] PASS: <counter> <n>/<floor>, ...` or `FAIL`: the verdict is
`scripts/lib/run-gate.mjs`'s (`runGate`), which owns the exit code, fails a run that compared nothing (a `--filter` typo
included) and holds each counter of what was COMPARED to its floor; the known differences a gate tolerates live in one table,
`scripts/lib/expected-differences.mjs`, whose entries must still differ. `scripts/gate-self-test.test.mjs` runs every
such gate narrowed, with `--plant-difference` and narrowed to nothing ([scripts/gates.mjs](../scripts/gates.mjs), `verdict`).
The vitest differentials (`packages/conformance/scripts/differential-*.test.mts`) use the same table through the gate `test`: a difference they
cannot make agree is an entry `differential-<file>: <case>`, compared on every run through `known-differences.mts`, which fails when
the case agrees (`FIXED-GAP`) or is no longer compared (`STALE-GAP`). Their counts are floors too (`Case.informative`, `compareWithFloors`),
and what vega itself dies on (a tick count of 2^32, a bin step of 1e-9) is held as Aster's refusal by `ceiling-inputs.test.mts`, in a child process.

| What | Command | Result |
|---|---|---|
| Corpus size | `ls packages/conformance/corpus \| wc -l`; `... \| grep -c '\.vg\.json$'`; `... \| grep -c '\.vl\.json$'` | 1130 specs: 438 raw Vega, 692 Vega-Lite |
| Unit, React, script and vector tests | `pnpm test` | 319 files, 33665 tests passed |
| Time-zone matrix | `pnpm test:tz` | `[tz] all zones passed` (zone-sensitive vitest suites under America/New_York, Asia/Kolkata and Australia/Lord_Howe; `corpus-tz` under UTC and those three) |
| SVG corpus vs real Vega | `pnpm conformance` | 1130/1130 passed |
| Vega-Lite corpus through `@aster-charts/vl` | `pnpm conformance-vl` | 692 passed, 0 failed, 0 errored / 692 |
| Scene differential | `pnpm scene-diff` | 1130/1130 scenes match |
| Incremental vs fresh evaluation (no oracle) | `pnpm conformance:diff` | 0 differential mismatches, 0 skipped |
| Guide captions vs Vega `aria-label` | `pnpm a11y-parity` | 1130/1130 caption sets match |
| Transform option combinations | `pnpm transform-matrix` | 77/78 match (1 browser-only case skipped here, run by `conformance:browser`) |
| Vega schema sweep | `pnpm sweep-vega -- --floor 7549 --min-ok 7538 --max-node-error 3` | 7538 ok, 9 both-refused, 2 node-error (the oracle crashes), 0 engine-error, 0 differ / 7549 |
| Vega-Lite schema sweep | `pnpm sweep-vl -- --floor 33043 --min-ok 32630 --max-node-error 1 --vega-check` | 32630 ok, 412 both-refused, 1 node-error, 0 engine-error, 0 differ, 0 vega-differ / 33043 |
| Value sweep | `pnpm sweep-values -- --floor 500 --min-ok 500 --max-node-error 0` | 500 ok, 0 both-refused, 0 node-error, 0 engine-error, 0 differ / 500 |
| Signals sweep | `pnpm sweep-signals -- --floor 166 --min-ok 103 --max-node-error 2 --max-retained 60` | 103 ok, 60 retained, 1 both-refused, 2 node-error, 0 differ / 166 |
| Gap probes (a failing probe documents a gap only when listed in `scripts/lib/expected-differences.mjs`, which requires it to still fail) | `pnpm probe -- --min-pass 2` | 2/2 pass (floor 2) |
| Fuzz reproducers | `pnpm fuzz:replay` | 2/2 pass |
| Corpus in Chromium, live text metrics | `pnpm conformance:browser` | 1130/1130 passed |
| Canvas pixels vs Vega's canvas | `pnpm conformance:canvas` | chromium: 1144 entries compared with ink on both sides (8 blank on both, named), 150 gradients call by call, 46 gradient refusals; append painting: 120 scenarios, 309 append frames; signal moves: 160 scenarios, 414 frames painted nothing for; symbol runs: 548 cases, 144 through Path2D |
| Batched (dense) SVG vs per-item SVG pixels | `pnpm conformance:batch` | 61/61 passed |
| Signal event streams vs real Vega, on its svg and its canvas renderer | `pnpm conformance:signals` | 77/78 cases agree on each renderer (group scopes among them; the one that does not, `anim-time-unit-year`, is an engine difference found by stepping the clock: vega's selection test rewrites the dates a timer selection stores as numbers in place, and Aster keeps the dates); the pointer phase's answers of Aster's canvas that are vega's svg renderer's where its canvas renderer differs: 2 (Chromium's stroker bulging a canvas arc's stroke), ceiling 2 |
| Vega-Lite selections vs real Vega (same native input, signals/stores/SVG -- or canvas pixels -- compared per step, on vega's svg and canvas renderers against `<Chart renderer>`) | `pnpm conformance:selections` | 54/54 cases agree on each renderer (concat, facet and repeat views, geographic interval selections and the chart-bench survival tooltip among them; steps counted as `retained` ([INTERACTION.md](INTERACTION.md#signals)): 13 on svg, ceiling 13; 10 on canvas, ceiling 10) |
| Url data that follows a signal changed inside the chart (a bound select / radio / range, an event handler, a derived signal, a group dataset, a url changed while the first still loads) vs real Vega: the SVG and the requests compared after every step | `pnpm conformance:url-reload` | 8/8 cases agree |
| `intersect()` (vega-lite's geo interval selections) over every mark type, seeded boxes, by mark name / type, vs real vega in Chromium | `pnpm conformance:intersect` | every (box, scope) pair agrees (2771), on each renderer, directly and through the event loop |
| `<Chart>` interaction in Chromium | `pnpm --filter @aster-charts/react run test:browser` | all checks passed |
| Incremental gate | `pnpm bench:incremental -- --points=10000 --reps=30` | append 8.8x–10.9x over the updates without a garbage collection (floor 4.2x since 2026-12-01; it read 15.8x–18.3x over every update on 2026-11-05, floor 8x then), whole-array replace 12.7x–17.1x (floor 8x), DOM patch 3.3x–5.4x (floor 1.6x), dense 100k-symbol append patch vs mount 249x–254x (floor 200x) over three runs (2026-11-05, docs/PERFORMANCE.md) |
| Bundle shaking | `pnpm check:bundle` | every documented import pattern still works after tree-shaking (`--blanket-false` must fail) |
| Bundle budgets | `pnpm --filter @aster-charts/benchmarks run budget` | all 19 import-pattern rows pass (sizes in [PERFORMANCE.md](PERFORMANCE.md#bundle-sizes)) |

## React component tests: the variant matrix

`<Chart>` and `<SvgChart>` are two shells over one `ChartCore`, so the component tests run on both instead of `<SvgChart>`
getting a thinner copy. `packages/react/src/testing/variants.tsx` provides `forEachVariant(needs, (Chart, variant) => …)`,
which runs its body once per variant that has the declared capabilities (`svg`, `canvas`, `interaction`, `signals`) with the
variant's component bound to the name `Chart`: `Chart` (all four), `SvgChart` (`svg`) and `SvgChart+interaction` (`svg`,
`interaction`, `signals`). A variant that lacks a capability does not skip: it asserts the documented failure (the
runtime report `<SvgChart>` gives, see [API.md](API.md#svgchart-and-the-interaction-capability)) in the test's place, and the
plain `SvgChart` variant refuses interaction props and the missing-event-loop report, so a test that uses them must declare
`interaction`/`signals`. `variant.it(needs, name, fn)` declares needs for a single test.

Guards, all in `pnpm test`: `Chart.matrix.test.ts` (no test renders `<Chart>` or `<ChartCore>` outside the matrix without a listed reason: it
follows the file's own bindings, so a renamed or dynamic import, a destructured `Chart` and a local component that shadows the variant are found),
`Chart.shells.test.ts` (each shell is exactly one `<ChartCore {...props} [its capabilities] ref={ref}>`; `@aster-charts/react/lite` never reaches
canvas/hit/signals by any import form), `Chart.types.test.ts` (type fixtures that must compile and must fail on exact lines, the props/handle parity
assertions compiled from `parity.assert.ts` itself, and the documented examples) and `Chart.corpus-parity.test.tsx` (the DOM of `<Chart>`,
`<SvgChart>` and `<SvgChart interaction>` equal over every corpus spec: server markup, client mount, hydration, which must leave the client mount's
DOM and log nothing to `console.error`; every spec is a drawn chart, never the error state). The guards that read source use the TypeScript API, not
patterns of text.

Every test file runs in React's act environment (`scripts/vitest-react-act.setup.mjs` sets `IS_REACT_ACT_ENVIRONMENT` before any file runs) and a test
during which React reports an update "not wrapped in act(...)" fails: wrap the update, or the wait for it, in `act`. Worker hooks are tested against
`testing/fake-worker.ts`, which clones requests and answers like a real worker, answers on a later turn, and can be held, silent, reordered or failed.

## Oracle vectors

`packages/core/testdata/vectors/*.json` hold input/output pairs recorded from the pinned
upstream libraries (`pnpm vectors`); the libraries the engine reimplements are replayed against
them (`packages/core/src/oracle-vectors.test.ts`). Recordings only hold for results that do not
depend on the V8 version (see "Why live" below), so only those suites stay recorded: vega-util,
d3-color (compared with a 1e-6 tolerance, because of its cbrt/pow round-trips), d3-format and
vega-format, vega-time, d3-dsv and topojson-client.

A recording has to be able to fail, and to be repeatable. `pnpm vectors` writes the same bytes every time (no clock, no
randomness; `--out <dir>` records elsewhere), `packages/conformance/src/vectors-reproducible.test.ts` regenerates twice and
compares with the committed files (the colour file within the replay's tolerance, the one recording that is not byte-stable
across V8 builds), and `vectors-coverage.test.ts` states the dimensions each suite must vary (no case recorded twice, floors on
instants with seconds and milliseconds, fractional steps, every interval with `count` / `range` / `every`, every multi-format
level, ...). A vector is changed only by editing `scripts/gen-vectors.mjs` and regenerating. Two recorded strings (type `d` on
|x| >= 1e21 and on infinities) are ICU output of `toLocaleString('en')`, as in d3-format; every supported Node ships full ICU.

The four suites that went through `Math.pow/exp/log`, the trig functions or `sqrt` are LIVE
differentials, with their inputs in importable case modules beside the tests (the old recordings
broke CI once, Node 22 against Node 26):

| Suite (former vector file) | Test | Inputs | Cases |
|---|---|---|---|
| vega-scale: op programs, DST programs, scheme registry, tick helpers | `differential-vega-scale.test.mts` | `vega-scale-cases.mjs` | 43 + 2 + 68 + 60 |
| d3-geo projections and `geoPath`, d3-contour | `differential-d3-geo.test.mts` | `d3-geo-cases.mjs` | 18 + 30 (geo twice, see below) |
| the geo engine over seeded random GeoJSON and random projection parameters, every projection type, fits, spherical measures, whole specs | `differential-geo-generated.test.mts` | `geo-gen.mts` | 17 types x (36 + 14) + 6 x 17 fit-width/height + 600 spherical + 90 specs |
| d3-shape lines, areas, curve families | `differential-d3-shape.test.mts` | `d3-shape-cases.mjs` | 247 + 9 (each twice, see below) |
| d3-shape generated: every curve x beta/tension/alpha x seeded point sets (gaps, duplicates, collinear, 0-2 points, 1e300 / 1e-300, NaN/Infinity), line and area in five x0/x1/y0/y1 configurations, `d` at 3 / 0 / full digits and the raw context calls | `differential-d3-shape-generated.test.mts` | generated in the test (seeded) | 57 curve variants as line and as area, ~56k comparisons |
| vega-expression parser and vega-interpreter evaluator (all five kinds) | `differential-vega-expression.test.mts` | `vega-expression-cases.mjs` | 92 + 23 + 74 + 18 + 10 |

Four more live differentials are GENERATED (seeded, so a failure names its seed and case; `ASTER_DIFF_SCALE=10` multiplies the counts,
`ASTER_DIFF_TRACE=<file>` logs each case before it runs) and cover the formatting layer far beyond the recorded vectors:

| Module | Test | What is drawn |
|---|---|---|
| `format.ts`, number half of `locale.ts` vs d3-format and vega-format | `differential-format.test.mts` | specifiers over the whole grammar (and garbage), values incl. -0, NaN, +-Infinity, 1e21+, tiny, ties, non-numbers; `formatPrefix`; `precision*`; `tickStep`; generated locales (separators, grouping, numerals, currency, minus, nan, percent, some malformed); `formatFloat`, `formatSpan`, memoised identity, `defaultLocale` |
| `time-format.ts`, time half of `locale.ts` vs d3-time-format and vega-format | `differential-time-format.test.mts` | every directive (and non-directives) with the `- _ 0` modifiers, local and UTC, in UTC / America/New_York / Australia/Lord_Howe / Pacific/Apia / Asia/Kolkata; instants clustered at the zones' offset changes (found by scanning) and the ends of the Date range; parse of damaged round trips and garbage; generated locales; multi-format objects |
| `time.ts` vs d3-time and vega-time | `differential-time-intervals.test.mts` | floor / ceil / round / offset / range / count / `every(k)` / `filter` of every interval with odd steps and inputs; `timeUnits`, `timeUnitSpecifier`, `timeFloor` / `utcFloor` over generated unit lists and steps, `timeOffset`, `timeSequence`, `dayofyear`, `week`, `timeBin` (finite extents) |
| `color.ts` vs d3-color | `differential-color.test.mts` | well-formed and malformed colour strings (every CSS function, signs, exponents, percents, arity, case, all 148 keywords), constructors with odd channels, conversions between all spaces, brighter / darker / clamp / copy / string forms |
| `transform-agg.ts`, `transform-window.ts`, `transform-basic.ts` vs vega-transforms | `differential-transforms-generated.test.mts` | seeded cases per suite (aggregate, joinaggregate, window incl. frames/peers/ties, pivot, bin with every parameter also as signals, stack, impute, lookup, fold/flatten/project/identifier, timeunit, chains of 2-4 transforms): rows compared with key order, errors, random draws, published signals, frozen inputs |
| a chart evaluated again and again with its dataset steps kept (`step-reuse.ts`, `runtime.ts`) vs a vega view that runs what a change reaches | `differential-step-reuse.test.mts` | seeded programs: chains of formula / filter / bin / extent / identifier steps reading `width`, signals and signals other datasets publish, then resizes, signal writes, appends and removals; datasets (as sets) and published signals compared after every step | 200 programs |

The pinned upstream and Aster run in ONE process on identical inputs and are compared strictly: `NaN`,
`-0`, `undefined`, `Date`s, and thrown errors (class and message) all count, with no tolerance, no skip list
and no allow list (`exact()` in `differential-util.mts`). Each test ends with a coverage floor at the old
recorded case count, so the suites cannot shrink silently. The expression parser kinds are
engine-independent and would have stayed recorded, but they are live too (it costs nothing and keeps the whole
file out of `testdata`); the evaluator kinds are not (`pow`, `sqrt`, the `Math` table, and the V8 wording of the
TypeErrors that `evalSecurity` pins).

d3-shape and d3-geo round path coordinates to 3 decimals by default, which hides a 1-ulp divergence (a planted
`* (1 + Number.EPSILON)` in a Catmull-Rom curve and in the Mercator raw projection left every string identical).
Their cases therefore run twice, at the default digits and at full precision (`digits` null). The generated d3-shape differential also compares the exact numbers the curves send to a drawing context, which is what the canvas renderer draws.

The **spec-level** suites work one level up and are LIVE differentials, not recordings
(`packages/conformance/scripts/differential-{scale-spec,projection,interpolate}.test.mts`): a Vega **scale spec**
(or projection spec, or interpolator) is built by real vega (vega-parser + vega-encode's Scale transform, vega-geo's
Projection, vega-scale's interpolators) and by Aster in the same process, and the built object's type, domain, range,
bins, sampled outputs, ticks and paths must agree exactly. A spec vega rejects must be rejected here too. The cases are
in `scale-spec-cases.mjs` (hand-written edge cases plus 700 seeded random option combinations), `projection-cases.mjs`
and `interpolate-cases.mjs`. Why live: `Math.pow/exp/log` and the trig functions are not bit-identical across V8
versions, so an exactly-compared recording only holds on the Node that made it; running the oracle in the same engine
needs no tolerance. Shared helpers: `differential-util.mts`.

## Transform differential (live)

`packages/conformance/scripts/transform-cases.mjs` lists the transform-level cases (transform params + input rows ->
output rows). `differential-transforms.test.mts` runs every case through the pinned real Vega and through
`applyTransforms` in the same process and compares strictly (NaN, -0, `undefined` keys, Dates, row order, cycles,
thrown errors), then re-runs every case over deep-frozen inputs (no transform may mutate its input). `timeunit` cases
carry the non-UTC zone they run under. Nothing is recorded: `Math.pow/exp/log` differ in the last bit between V8
versions, so numbers recorded under one Node cannot gate another; running the oracle in the same engine needs no
tolerance. CI's `unit` job runs `pnpm test` on Node 22 and the current major, and on Node 20 only the engine-sensitive, jsdom-free suites (the
`packages/conformance/scripts/differential-*` tests and the oracle vectors), because the jsdom dev dependency does not load on Node 20; the `ci` job (`pnpm check`) runs on Node 22.

Bootstrap (ci0/ci1) and `sample` use vega-statistics' seeded LCG (seed 42) on both sides.
The deliberate deviations (seeded randomness instead of `Math.random`, `bin` without `extent`, prototype-less lookup tables, upstream
crashes not replicated, ...) are listed once, in [ARCHITECTURE.md](ARCHITECTURE.md#deviations-from-vega).

## Engine facts the same-process oracle depends on

Two engine facts the same-process oracle depends on.

1. `Array.prototype.sort` with a comparator over data that is not a strict weak order (a column mixing strings and numbers) returns whatever comparison sequence the engine makes, and that is the same on Node 20 and 22 (V8 11, 12) and differs on Node 26 (V8 14) and Node 27 (V8 15); Aster sorts data through `sortData` (`packages/core/src/util.ts`), which stays on the builtin, so it makes the engine's own comparisons like Vega does. V8 15's Maglev also inlines a hot `x.sort(cmp)` call site with a different order from the builtin, so `sortData` keeps the call off that path and the vitest workers pin the inlining off for the oracle (`scripts/vitest-engine.setup.mjs`); `packages/conformance/src/sort-engine.test.ts` turns it back on and shows the order does not move.
2. The default `pnpm test` never sees the fetched gallery cache: tests that need it are `*.gallery.test.ts`, run by `pnpm conformance:gallery` (`vitest.gallery.config.mjs`); `scripts/gallery-isolation.test.mjs` guards the split.

## Guides, scopes and aria against real Vega

Raw Vega specs are run through `vega.View` and through Aster in the same process, every document compared with the
strict canonicalizer (`packages/conformance/src/*-vs-vega.test.ts`, part of `pnpm test`):

- `guide-encode-vs-vega` (every `encode` block of an axis, legend and title), `guide-null-vs-vega` (`null` in every
  property of the Vega schema's axis, legend and title: in the spec, in the config, from a signal; the property lists are
  read from the schema), `guide-style-config-vs-vega` (`config.style`, the guide blocks of the config),
  `legend-discretizing-vs-vega` (quantize, quantile, threshold);
- `guide-generated-vs-vega` and `trellis-generated-vs-vega` (generated, seeded: 500 axes over every orient, label, tick,
  grid, domain and title property, `labelOverlap` / `labelBound` / `labelFlush`, number and time formats, `offset`,
  `position`, `translate`; 500 legends of the three types over colour, size, shape, opacity and dash scales with
  direction, columns, entry padding, clip height, gradient size, title placement and every orient, several to a chart;
  400 titles with subtitles on all four edges; 500 grids of groups, faceted or hand-made, wrapped or crossed, with
  headers, footers, titles, `align`, `bounds`, `center`, padding, bands, offsets, and axes, legends and nested groups in
  the cells). A failing case names its seed (`GUIDE_SEED=<n>`, `TRELLIS_SEED=<n>`). The generators draw orient signals with
  per-orient config, `labelBound`, `fit` autosize with legends and grids, `orient: none` legends that overflow, headers beyond the
  column count, `tickMinStep` on log scales and the number formats whose precision follows the tick step;
- `group-item-aria-vs-vega` (the item-level aria channels of group items, and the accessibility tree);
- `parse-scoping-vs-vega` (6643 generated specs for `Duplicate data set name` and its scoping, against `vega.parse`);
- `axis-ticks-failure-vs-vega` (an axis whose ticks fail, per scope: 216 generated specs, named level-order cases, and the
  marks that make vega's serializer crash; a case vega cannot serialize must be refused here too).

Where the oracle itself cannot answer (`vega.parse` refuses a config null that makes it write `undefined` into an
expression, or the document has a non-finite transform) the case is counted against a ceiling, not compared.

## The SVG canonicalizer

The SVG oracle's canonicalizer (`packages/conformance/src/normalize.ts`) is strict: it records every
paint, geometry and text attribute, the full transform and the paint order, and (as the
structure, `N-structure`) every group's class, role, `aria-roledescription`, `aria-label`, `aria-hidden` and nesting, and only normalizes
representation differences it can justify (each is documented in the file).
`normalize.test.ts` plants one difference at a time and requires each to be reported.

## Canvas pixel parity

`pnpm conformance:canvas` renders the whole corpus plus custom-font/multi-line fixtures
through both canvas backends in headless Chromium (also `--browser=firefox|webkit`)
and pixel-diffs them exactly (a pixel differs above 48 summed channel difference; at most
0.05% differing pixels and a 0.05 mean per entry, WebKit 0.1% / 0.07: the measured
3-decimal path-rounding noise plus a small headroom). The only exclusion carries its evidence
in `scripts/browser-canvas-parity.mts`. It gates canvas paint order, path replay and live text
metrics; the call-by-call draw rules are asserted in `packages/core/src/canvas-draw.test.ts` and
the recorded/jsdom canvas-vs-SVG differential stays in `packages/core/src/canvas.test.ts`.
A second phase renders random append sequences to two real canvases (incremental append painting vs a full repaint of a freshly built scene) and requires every pixel to match after every step (`packages/conformance/scripts/browser-canvas-append.mts`, also runnable alone).
