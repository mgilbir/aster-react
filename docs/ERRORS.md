# Errors

Aster separates **host controls** (a budget, a URL policy, a backpressure bound) from **spec errors** and from
**recovered expression errors**. The first group has typed classes with stable `code`s; the rest are plain `Error`s
whose message starts with `[aster]` (or `[aster/vl]` for the Vega-Lite compiler), apart from the few that say they are vega's: a `SpecParseError` carries vega-parser's message as vega writes it (`Undefined data set name: ...`), the expression engine quotes vega-expression's (`Unrecognized function: ...`), and `defaultLocale` with one argument throws `defaultLocale expects either zero or two arguments.`

```ts
import { AsterLimitError, renderSpec, type VgSpec } from '@aster-charts/core'

const untrustedSpec: VgSpec = {
  width: 100,
  height: 100,
  data: [{ name: 'table', values: Array.from({ length: 20 }, (_, i) => ({ i })) }],
  marks: [],
}

try {
  renderSpec(untrustedSpec, { limits: { maxRows: 10, maxTimeMs: 500 } })
} catch (err) {
  if (err instanceof AsterLimitError) {
    console.error(err.code)    // "ASTER_LIMIT"
    console.error(err.message) // "[aster] limit exceeded: maxRows 20 > 10"
  } else {
    throw err
  }
}
```

## What to do with an error

Catch the typed errors by `code` (see "`instanceof` or `code`?" below); everything else is a plain `Error` whose message starts with `[aster]`.

| You see | It means | You do |
|---|---|---|
| `AsterLimitError` (`ASTER_LIMIT`) | a `limits` budget was exceeded: rows, marks, depth, items, output size, or the wall-clock deadline | show an error state; raise the budget only for a spec you trust ([Budget errors](#budget-errors), `docs/LIMITS.md`) |
| `AsterUrlError` (`ASTER_URL_DENIED`) | the URL policy refused a URL (protocol, credentials, non-public host, relative URL, the `allow` hook), or `urlData: 'refuse'` refused a url dataset | fix the URL, or widen the policy deliberately; a refused url dataset is the host's rule, so give the spec inline rows ([URL errors](#url-errors)) |
| `AsterStreamBackpressureError` (`ASTER_STREAM_BACKPRESSURE`) | a `push` would overflow the queue under `policy: 'error'` | flush before pushing, slow the producer, or choose another policy ([Stream errors](#stream-errors)) |
| `AsterStreamClosedError` (`ASTER_STREAM_CLOSED`) | `stream.session()` was called after `close()` | stop using the stream after closing it |
| `AsterUnstableLoadOptionError` (`ASTER_UNSTABLE_LOAD_OPTION`) | `useSpecData` / `loadSpecDataResource` got a function option (`fetch`, `allow`) that is a new function on every render, so a suspended component would start a new load on every retry; thrown after a bounded number of loads | hoist the function (or keep it in a stable reference), or pass a `cacheKey` that names the load ([Other runtime errors](#other-runtime-errors)) |
| `AsterWorkerTimeoutError` (`ASTER_WORKER_TIMEOUT`) | a worker hook's request was not answered within `timeoutMs` (default 30 s): the worker was terminated | show an error state; a worker from `workerFactory` is already replaced, a supplied `worker` must be replaced by you ([Worker errors](#worker-errors)) |
| `SpecParseError` | the spec was refused when it was compiled, as `vega.parse` refuses it | fix the spec; the message is vega's ([Expressions are refused when the spec is compiled](#expressions-are-refused-when-the-spec-is-compiled)) |
| `ExpressionParseError` | an expression does not parse, or a function was removed after the compile | fix the expression or the registration |
| `VLCompileError` (`[aster/vl] <path>: <message>`) | the Vega-Lite spec has an unknown key or a feature `@aster-charts/vl` does not implement (`<path>: is valid Vega-Lite but @aster-charts/vl does not implement it here, so it would be ignored` for a property the compile does not read), or names of the spec collide in the compiled Vega (`... declares the Vega signal "x" twice`), or a field / dataset / parameter is named as a member of Object.prototype where Vega mistakes it for one (`a field named "constructor" is not supported: ...`), or a field holds a backslash where vega-lite does not escape it (`a field named "x\\\\y" is not supported here: it holds a backslash ...`) | fix the spec at `<path>`, or rename the colliding or prototype-named name ([Deliberate differences from Vega](#deliberate-differences-from-vega)) |
| `[aster] ... load the addon first` | the spec needs an add-on that is not loaded, and the entry point cannot wait | `await loadAddonsFor(spec)`, or import the add-on ([Unsupported and unknown features](#unsupported-and-unknown-features)) |
| a report on `logger` | an expression threw at run time and the render carried on, as vega's does | route `logger` to your own log; the chart is partial ([Recovered expression errors](#recovered-expression-errors-logger)) |
| `<div role="alert">` in `<Chart>` | the render failed: the spec is not a spec object (`null`, a JSON string), a Vega-Lite spec without `@aster-charts/react/vl` or one its compiler refuses, a rejected spec promise, `data` that is not datasets of row arrays, a size prop that is not a size, an evaluation error, or a limit was exceeded | read the message; `onError` receives the error once ([Other runtime errors](#other-runtime-errors)) |

## Typed errors at a glance

| Class | From | `name` | `code` | Extra fields |
|---|---|---|---|---|
| `AsterLimitError` | `@aster-charts/core` | `AsterLimitError` | `ASTER_LIMIT` | none |
| `AsterUrlError` | `@aster-charts/core`, `@aster-charts/core/load` | `AsterUrlError` | `ASTER_URL_DENIED` | `url`, `reason` |
| `AsterStreamBackpressureError` | `@aster-charts/core` | `AsterStreamBackpressureError` | `ASTER_STREAM_BACKPRESSURE` | `bound` (`'batches'` or `'rows'`), `limit` |
| `AsterStreamClosedError` | `@aster-charts/core` | `AsterStreamClosedError` | `ASTER_STREAM_CLOSED` | none |
| `AsterUnstableLoadOptionError` | `@aster-charts/react` | `AsterUnstableLoadOptionError` | `ASTER_UNSTABLE_LOAD_OPTION` | `options` (the function options that changed) |
| `AsterWorkerTimeoutError` | `@aster-charts/react`, `@aster-charts/react/worker` | `AsterWorkerTimeoutError` | `ASTER_WORKER_TIMEOUT` | `timeoutMs` |
| `ExpressionParseError` | `@aster-charts/core` | `ExpressionParseError` | none | `expression`, `cause` |
| `SpecParseError` | `@aster-charts/core` | `SpecParseError` | none | `cause` |
| `VLCompileError` | `@aster-charts/vl` | `VLCompileError` | none | none |

Everything else the packages throw is a plain `Error` (or a `TypeError` for a malformed stream batch or worker
message, a stream bound that is no number, or a `limits` object a budget cannot be read from: a key that is no
limit, a budget that is not a number `>= 0`) with an `[aster]` prefix (most of them: the exceptions are named above and in the sections below) and **no `code`**. Do not claim a `code` for an error that is not in this table.

### `instanceof` or `code`?

Prefer `err.code === 'ASTER_LIMIT'` (and the other codes) over `instanceof` whenever the error may have crossed a
boundary or come from a second copy of the package:

- The worker hooks (`useChartWorker`, `useChartWorkerStream`, `<ChartWorkerStream>`) rebuild the error from
  `{ name, message, code }` (`errorFromWire` in `@aster-charts/react/worker`). A limit error (`code: 'ASTER_LIMIT'`) comes
  back as a real `AsterLimitError`. **Every other class comes back as a plain `Error` with `name` and `code` copied
  over and none of its other fields**: an `AsterUrlError` loses `url` and `reason`, an
  `AsterStreamBackpressureError` loses `bound` and `limit`, so `instanceof AsterUrlError` is `false` there while
  `err.code === 'ASTER_URL_DENIED'` works.
- If you call `handleChartWorkerRequest` / `handleChartWorkerStreamRequest` yourself, or read `ChartWorkerResponse`
  messages directly, you get the wire form `error: { name, message, code? }`.
- Two copies of `@aster-charts/core` (a bundler duplicating a dependency) have two different `AsterLimitError` classes.

## Budget errors

`AsterLimitError` is thrown by `checkSpecLimits`, `checkSceneLimits`, `checkSvgLength` and `createLimitClock`, by
`loadSpecData` (timeouts, size, redirects), and by the meters inside transforms, the encode loop, guide generation,
expression builtins and the expression parser (see `docs/LIMITS.md`). Under a `limits` scope a violation raised
anywhere in a render is never swallowed by a defensive `catch`: the call fails with it. `<Chart>` renders
`<div role="alert">` containing the limit message instead of the chart, and reports the error through `onError`.

| Message fragment | Meaning |
|---|---|
| `maxRows`, `maxMarks`, `maxDepth`, `maxStringLength` | pre-flight spec budget; `maxRows` also caps any dataset a transform produces, `maxDepth` also covers expression nesting (`(expression nesting)`) and, with a cyclic spec, the separate message `spec contains a cycle` |
| `maxGeneratedRows`, `maxGeneratedBytes` | cumulative rows / characters generated during one evaluation |
| `maxItems`, `maxPathLength` | generated scene budget (also tick counts and generated paths) |
| `... > N (built-in ceiling that applies even without limits ...)` | a ceiling of `HARD_CAPS` (`rows`, `cells`, `items`, `bytes`, `coords`, `work`, `pixels`, `vertices`, `latticeTests`) or the spec size; the message names the limit that raises it, when one does (`docs/LIMITS.md`, "Built-in ceilings") |
| `regexSafety: ...` | a regular expression was refused (only under `limits`): an exponential shape whatever its input, or one run whose cost on the text it was given would take longer than the time left under `maxTimeMs` (default 100 ms per run), refused before it starts; see LIMITS.md |
| `timeoutMs`, `maxBytes`, `maxTotalBytes`, `maxRequests`, `maxRedirects` | `loadSpecData` request caps |
| `csv cells filled in for missing fields N > 1000000 (built-in ceiling ...)` | a delimited text whose lines are shorter than its header would fill in more cells than the ceiling (`maxGeneratedRows` replaces it); `maxRows N > M (csv rows)` is the row budget, checked as the rows are read |
| `maxSvgLength` | serialized output budget |
| `maxTimeMs exceeded during <phase>` | wall-clock deadline; the phase is the stage that was running when the clock was read, for example `pre-flight`, `compile`, `startup`, `evaluate`, `dataset build`, `range`, `transform`, `render`, `change`, `mark encoding`, `signal event loop`, `loadSpecData`, `regular expression` or the name of the transform that was running (the set grows with the sites that read the clock: do not match on it) |

## URL errors

`AsterUrlError` (`code: 'ASTER_URL_DENIED'`, `url`, `reason`) means a URL was refused by the policy: protocol not
allowed, embedded credentials, non-public host, relative URL without `baseURL`, refused by the `allow` hook. It is
thrown by `loadSpecData` before the request is made, and by image and `href` marks under `urlPolicy` or `limits`
(unless `onDeny` is set, which drops the image or link instead). It is never recovered by the `logger` mechanism
below. The URL it carries (`url`, and the copy in the message) has any user name and password replaced by `***`, so a host
that logs the error never writes a credential out. (The renderers vet every URL they write too, and never throw: a URL
refused there is not written; see `docs/LIMITS.md`, "Every URL in the output".)

`loadSpecData` adds these reasons (see "Loading URL data" in `docs/LIMITS.md`):

| Reason | It means |
|---|---|
| `loadSpecData needs an explicit URL policy for network urls: pass \`allow\` ...` | a network url with no `allow` and not on the `baseURL` origin: give an allowlist (`allowOrigins([...])`) |
| `the response is a redirect whose target this environment hides (a browser), ...` | a browser answered `redirect: 'manual'` with an opaque redirect: the next hop cannot be vetted before it is requested, so it is not followed |
| `the fetch followed a redirect on its own, ...` | a custom `fetch` ignored `redirect: 'manual'`; the data is refused |
| `the redirect from <url> has a Location that is not a valid URL` / `HTTP 302 redirect without a Location` | an unusable redirect |

An option of the wrong type or out of range is a `TypeError` before anything is requested: `[aster] loadSpecData: maxConcurrent must
be an integer from 1 to Number.MAX_SAFE_INTEGER, got NaN`. `allowOrigins([...])` throws a `TypeError` for an entry with no origin.

Under `urlData: 'refuse'` a spec with a url dataset is refused with an `AsterUrlError` before any add-on loads and before
evaluation: `[aster] url denied: dataset "source_0" loads its rows from a url, and url data is not allowed here (urlData:
"refuse"): <url>` (with several, `datasets "a", "b" load their rows from urls`; `url` is the first one's). An invalid `urlData`
is a `TypeError` (`[aster] urlData must be "allow" or "refuse", ...`).

## PNG export errors

`getPng` and `renderSceneToPng` (`@aster-charts/core/png`) reject with:

- `RangeError` `[aster] renderSceneToPng: scale must be a finite number above 0, ...`, `... imageTimeoutMs must be a number of
  milliseconds from 0 to 2147483647, ...`, `... the scene has no area ...` / `... has no finite size ...`, and `... a W x H image is too large (at most 32767
  pixels a side and 268435456 in all); use a smaller scale`.
- `Error` `[aster] renderSceneToPng: this environment has no canvas ...`, `... no 2D context for a W x H canvas` (a DOM without a canvas
  implementation, or a canvas the browser would not allocate), `... the W x H canvas could not be read back (an image drawn into it from
  another origin without CORS makes it unreadable): ...` (a bitmap the host put in the scene; image marks loaded from their urls never
  cause it), and `... the browser could not encode a W x H canvas as a PNG ...`.
- On `<SvgChart>` without the `png` capability: `[aster] getPng needs the png capability: <SvgChart> leaves out the canvas renderer it
  paints with; import { png } from "@aster-charts/react/png" and pass png={png}`.

An image mark that does not load is not an error: it is left out of the PNG and reported to `onImageError(url, error)` (by default,
on a chart, `logger.warn`) with `[aster] renderSceneToPng: image <url> not drawn: it did not load (a cross-origin image is drawn only
when its server allows CORS)`, `... within <ms> ms`, `... it has no size` or `... no Image in this environment`.

## Stream errors

`createChartStream` throws two typed errors, each with a stable `code` (use the code, not `instanceof`, across a
worker boundary or duplicated bundles):

| Class | `code` | When |
|---|---|---|
| `AsterStreamBackpressureError` | `ASTER_STREAM_BACKPRESSURE` | `policy: 'error'` and a `push` would exceed `capacity` (batches, `bound: 'batches'`) or `maxQueuedRows` (rows, `bound: 'rows'`); `limit` is the configured bound |
| `AsterStreamClosedError` | `ASTER_STREAM_CLOSED` | `stream.session()` after `close()` (`push` returns `false` and `flush` returns `null` after close; neither throws) |

A batch that is not an object, or whose `data.<name>` / `append.<name>` is not an array, makes `push` throw a
`TypeError` (`[aster] stream batch must be an object`, `[aster] stream batch.append.<name> must be an array`), and so does a batch key that
is no batch field (`[aster] stream batch.rows is not a batch field (known: data, append, ...)`: a typo is no empty flush). The options are
checked when the stream is made: `[aster] stream policy must be one of coalesce, drop-oldest, drop-newest, error, got "drop_oldest"`,
`[aster] stream capacity must be at least 1 (or Infinity for no bound), got 0` (also `maxQueuedRows`). A queue that is full under a
policy that throws is `[aster] stream queue full (capacity N); ...`, and a batch pushed to a closed stream is refused with `false`, not an error.

A `flush()` that throws (any error, including `AsterLimitError`) leaves the stream
exactly as it was before the call, with its batches still queued, and rethrows the
original error.

- `getStreamFlushFailure(err)` returns `{ batches, queuedRows }` for such an error.
- `stream.discard()` drops the queued batches so the next flush can succeed (otherwise every later flush fails the same way).
- See "Atomic flush" and "Recovering from a failed flush" in `docs/API.md`.

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Queued: push accepted
  Queued --> Queued: push, where the policy folds (coalesce), evicts (drop-oldest), rejects with false (drop-newest, coalesce row bound) or throws AsterStreamBackpressureError (error)
  Queued --> Idle: flush succeeds, base rows, signals and scene committed
  Queued --> Queued: flush throws, nothing committed, batches stay queued, every later flush fails the same way
  Queued --> Idle: discard() (the React bindings call it after a failed flush)
  Idle --> Idle: the first flush primes the scene, later empty flushes return null
  Idle --> Closed: close()
  Queued --> Closed: close()
  Closed --> Closed: push returns false, flush returns null, session() throws AsterStreamClosedError
```

*The stream queue (`createChartStream`). The queue and the committed rows change together or not at all.*

The React bindings do the discard for you:

- `useChartStream`, `useChartWorkerStream`, `<ChartStream>` and `<ChartWorkerStream>` call `stream.discard()` right after capturing a flush error, expose it as `error` together with `flushFailure: { batches, queuedRows, discarded }`, and clear both on the next successful flush.
- The components render `<div role="alert">` with the message and call `onStreamError(error, failure?)` once per error.
- With `policy: 'error'` a local `push` throws `AsterStreamBackpressureError` to the caller; with a Worker the producer-side buffer throws the same class before anything is posted.

## Recovered expression errors (`logger`)

An expression that throws **at run time** is not a host error and not a reason to fail the render: vega's dataflow logs
it and carries on with what it has computed, and so does the engine. The report goes to `RuntimeInput.logger` (a
vega-shaped `{ error, warn, info?, debug? }`; default `console`; `<Chart logger>` and `SignalEventHooks.logger` forward
it). Nothing is swallowed without a report, and each report is the original `Error`.

| Where the expression threw | What is left (as in vega) |
|---|---|
| a conditional-encode `test` or branch, a `signal` or `field` in an encode, of a mark or of a group item | the failing item keeps the channels evaluated before it; nothing later in the pass is made; the error is logged once ([details](#encode-failure-in-a-mark-or-group-item)) |
| an entry of a guide's encode (an axis part, a legend part, a title) | as the line above, in the guide: the channels written before the failing one stay, the items after it are unencoded, the marks of the guide that come after it are not made, nothing after the guide is |
| a `signal` or a scale of a group's scope | the instance of the scope is made without anything in it, and nothing after it |
| an entry that calls a scale the spec never declared (`{scale, field}`, `{scale, value}`, `{scale, signal}`, `{scale, range}`, the `extra` of a band) | `TypeError: _.%<name> is not a function`, then as the encode row above ([details](#reference-to-a-scale-the-spec-never-declared)) |
| a facet `cross` over a nested group-by path | the aggregate throws (`Cannot read properties of undefined`), the mark is not made and the run stops (as above) |
| a dataset transform (`filter`, `formula`, ...) | the pass stops at the dataset: it publishes no rows, and no dataset, scale, mark or guide ranked after it is made, so a healthy dataset declared before or after it, and the marks that read it, are not drawn either (`dataflow-failure-vs-vega.test.ts` pins this against vega). The exception is a dataset vega re-ranked past the marks (it reads a signal a later dataset writes: vega-runtime makes every operator before it connects any, so such a dataset, and what reads it, is ranked after all of them): the datasets, scales, marks, guides, title and layout that read nothing re-ranked are made, a mark drawn from a re-ranked dataset is not there, one whose encode reads a scale over data (also re-ranked) is joined and not encoded, and the run's post-run resize is lost, as for a late signal |
| a mark-level `transform`, a mark `sort` (a group's too: a facet's cells, a header or footer group) | the mark is made in full, the error is logged once and the pass stops there: the marks after it, the legends and the title are not made ([details](#mark-transform-or-sort-failure)) |
| a signal of the view that reads data or a scale (or is declared after one that does) | everything that does not read the signal is made; what reads it is made bare; the error is logged once; nothing below the view is made ([details](#a-view-signal-that-reads-data-or-a-scale)) |
| a scale that cannot be built (bad `scheme`, unrecognised scale `type` -- the name is matched as written, `BAND` is none --, non-array `range`, ...) | the run stops there: this and later scales are absent and nothing is encoded |
| a projection parameter whose `{signal}` throws (`scale: {signal: "null.x"}`, a `fit` list with a `null` in it) | the error is logged once and the pass stops at the projection, as vega's operator does: no dataset, scale or mark after it is made. (A signal two lists deep that reads a dataset fails after the marks are made, as in vega: logged, and the projection is made without it) |
| a `shape` mark whose items hold no shape (no mark `geoshape` transform and no `shape` encode: a datum's `shape` or `path` is not one) | `TypeError: Cannot read properties of undefined (reading 'context')` (vega's renderer fails there), logged once; the items draw nothing |
| the `format` of an axis or a legend that its label format refuses (`zzz%%`, `{signal: '0/0'}`, `{}` for numbers; `true` for dates) | a refused format makes the guide's operator throw: logged once, the guide and what comes after it are not made ([details](#a-label-format-the-guide-refuses)) |
| a `{signal}` given to the ticks of an axis or the entries of a legend (`tickCount`, `values`, `tickMinStep`, `format`, `formatType`, `symbolLimit`, a band's `extra`) that throws | each is an operator of its own ranked just before the guide's: logged once, and the pass stops at the guide |
| a grid layout (`layout`) it cannot take: a `columns` that is no count (fractional, negative, text: `RangeError: Invalid array length`), a column header or footer with no cell at or before its place (`TypeError: Cannot read properties of undefined (reading 'x')`, `'bounds'` with a band); a symbol legend's `columns` that is no count | logged once; the pass stops at the layout, so no scope around the mark is laid out ([details](#a-grid-layout-that-cannot-be-laid-out)) |
| a `signal.on` filter or update, while an event is handled | that event's delivery stops (updates already applied stand); the next event works |

An evaluation that logged a recovery is not committed as the base of the next incremental one, so a following update
re-derives from scratch. Items an aborted run never encoded stay in their mark, without geometry or paint, as they do
in vega's scenegraph (what each mark type draws for one is compared with vega for every type).

**Never recovered** (rethrown to the caller): `AsterLimitError`, `AsterUrlError`, `SpecParseError`, an expression that
does not **parse** (`ExpressionParseError`; vega throws those from `vega.parse`), and any error whose message starts
with `[aster]` (usage errors, the unsupported-feature errors below). A handler of a signal that cannot be built (a
malformed event selector, a bad update, a bad filter) is not recovered either: it refuses the spec when it is compiled,
as `vega.parse` does (see "Expressions are refused when the spec is compiled" below). What is reported to the logger when
the handlers are bound is only what changed since the compile: a function the host registered and then removed.

```ts
import { renderSpec, type VgSpec } from '@aster-charts/core'

const reports: unknown[] = []
const spec: VgSpec = {
  width: 100,
  height: 100,
  data: [{ name: 'table', values: [{ a: 1 }, { a: 2 }], transform: [{ type: 'filter', expr: 'datum.a.b.c > 1' }] }],
  marks: [{ type: 'rect', from: { data: 'table' }, encode: { enter: { width: { value: 5 }, height: { value: 5 } } } }],
}
const svg = renderSpec(spec, {
  logger: { error: (e) => reports.push(e), warn: () => {} },
})
console.log(reports.length, svg.includes('<svg')) // 1 true: the filter failed, the run carried on
```

## Expressions are refused when the spec is compiled

`vega.parse` reads every expression of a spec before a view exists and refuses the spec, whole, at the first one it cannot
use. `compileChart` does the same, and so do `renderSpec`, `evaluateChart(compileChart(spec))`, `useChart` and the mount of a `<Chart>`,
at the same time, in the same order, with the same message. The error is a `SpecParseError` (an `Error`; vega throws a
plain `Error`), thrown before anything is drawn and never recovered into a log entry. (The few refusals where vega fails with a
message of the JavaScript engine, a call such as `upper()` with no argument, are `TypeError`s with that message, as in vega.) In
the order vega meets them:

| An expression that has | The message |
|---|---|
| a syntax error | `Expression parse error: <the text vega parsed>`. The text is what vega built from the spec: the expression itself for a `signal`, `update`, `expr` or filter; `(signal)` or `_scale("x", (signal))+(offset)` for an encode entry; `(a)&&(b)` for the filters of a stream; `if(trigger,modify("d",...),0)` for a data trigger |
| a call that names data or a scale without a literal | `First argument to data functions must be a string literal.`, `First argument to indata must be a string literal.`, `Second argument to indata must be a string literal.`, `First argument to selection functions must be a string literal.` |
| a call of a function vega does not know | `Unrecognized function: <name>` |
| a call of something that is not a name, the identifier `_`, an object literal with a key every object has, `clamp` / `if` with other than three arguments | `Illegal callee type: <type>`, `Illegal identifier: _`, `Illegal property: <key>`, `Missing arguments to clamp function.` / `Too many arguments to if function.` |
| a name that is no signal of the scope | `Unrecognized signal name: "<name>"` |

The checks are made in that order within one expression (a syntax error before an unknown function, an unknown function
before an unknown signal) and the expressions are met in vega's order: a scope's data sets and their transforms, scales,
the signals with their handlers (the update, then the events, then the filters of each stream), axes, marks (a group's content
in its own scope), legends, the title, and last the `{signal: text}` properties whose text names no signal, which are
expressions of their own. A function is known when it is a built-in, a function registered with `registerExpressionFunction`,
one of the add-ons' (loaded or not: see below), `if`, or an event function; names with an underscore are unknown but the three
that vega's own encode entries are written with (`_scale`, `_bandwidth`, `_range`). A name is a signal of a scope when the spec,
its config or a transform with a `signal` declared it before the expression (or after it, for a `{signal: text}` property), in
that scope or one around it; a group also has `parent`, and a view has `width`, `height`, `padding`, `autosize` and
`background`. The names every object has (`toString`, `constructor`, `hasOwnProperty`, ...) are names like any other: one the
spec does not declare is `Unrecognized signal name`. (`vega.parse` resolves them to the `Object.prototype` members and accepts
the spec, handing the expression a built-in function: the sandbox does not.)

Selectors and streams of a signal's `on` are refused the same way: `Signal update missing events specification.`, a
selector the parser refuses (`Between selector must have two elements: ...`), `Invalid stream specification: ...`,
`Stream "between" parameter must have 2 entries: ...`, `Unrecognized scale name: "<name>"` for a scale that triggers a
handler, `Signal encode and update are mutually exclusive.`, `Invalid signal update specification.`, and for the signal itself
`Signals can not include both init and update expressions.`. A stream that merges nothing (`{merge: []}`) is refused once when
the spec is compiled, with vega's `Invalid stream specification: ...` (vega fails on it as it builds the view), rather than
reported by every binding of the chart.

A facet's keys are read as vega-parser reads them: `field` and each of `groupby` a name or a `{signal}` (a signal of the scope, or
an expression of its own), and its `aggregate`'s `fields`, `ops`, `as` and `cross` as the parameters of an aggregate transform,
any of them a `{signal}`. A key written `{expr: ...}` is `Unsupported field reference: <the key>` (vega's message for a `field`;
for a `groupby` vega's parser lets it through and its view fails to build).

**Add-on functions.** A function of an add-on (`geoCentroid`, `sampleNormal`, `treePath`, ...) is known to the compile whether
or not the add-on has been loaded: vega knows it, so the spec is not refused. When the add-on is not loaded the call fails
when it is evaluated with `[aster] this spec calls the expression function "<name>"; load the addon first: ...`, as an unloaded
transform does. `@aster-charts/core/addons` finds the add-on from the same expressions before the spec is compiled, so a host that
uses `loadAddonsFor`, `<Chart>` or the hooks never sees it. A spec that calls an unknown function *and* an add-on's is refused for
the unknown one, whichever comes first.

**Functions vega has and Aster does not implement** (`debug`, `info`, `warn`, `encode`, `flush`, `intersectLasso`,
`lassoAppend`, `lassoPath`, `screen`) are not refused at compile (vega accepts them); calling one fails when it is evaluated with
`Unrecognized function: <name>`. `isInvalid`, which Aster used to have and vega does not, is refused like any unknown function.

**Transforms** are read through their definition, as vega does: the parameters in the order the definition lists them (so with two
broken expressions in one transform the first of the definition is the one refused, whatever order the keys are written in), each by its
kind (a field or a value that takes `{expr: text}` is parsed, one that does not is not; `filter: {signal: ...}` is `Expression
references can not be signals.`), and a key the definition does not list is not read.

**Guides.** An axis, a legend and the title are read as vega reads them, mark by mark: an expression in a property of a mark the
guide does not have is not parsed, and so not refused (the `grid*` properties of an axis without gridlines, the `title*` ones of a
guide without a title, `gradient*` on a symbol legend, `symbolSize` when the legend has a scale for the size or the author's
`encode.symbols` sets it, `aria`, `description`, `zindex`, and the properties that only turn a feature on: `grid`, `ticks`,
`labels`, `domain`). The size a symbol legend gives its entries (`max(ceil(sqrt(<size>)+<stroke width>),<font size>)`) and the layout
of its entries (`gridAlign`, `rowPadding`, `columnPadding`) are written out and parsed as vega writes them, so a syntax error in
`symbolSize`, `symbolStrokeWidth`, `labelFontSize` or `gridAlign` is quoted as vega quotes it. **Not reproduced:** vega writes the
positions of a band, the offsets of ticks and labels, the flush of labels, the tick size, `gradientLength`, `gridScale`,
`symbolOffset` and the number of columns into longer expressions that depend on the config, the orient and the scale; Aster reads
them (an unknown function or signal in one is refused with vega's message) but quotes a syntax error in them as the author's text
alone (`(1 +)`, where vega gives `round(_scale("x", datum["value"])+_bandwidth("x")*((1 +))+0)`). The order of two broken properties
of one guide is that of the spec's keys, where vega's is that of the marks it makes. **Not reproduced, where vega's parser breaks:** a
config that sets `legend.gridAlign`, `rowPadding`, `columnPadding` or `gradientLength` to `null` makes vega-parser write `undefined` into an
expression and `vega.parse` throws `Unrecognized signal name: "undefined"`; a list of styles on a title's `encode.group.style` or
`encode.subtitle.style` makes it throw `Unrecognized signal name: "nullnull"`. Aster renders these (a null config value is no value; a list of
styles applies in order). Both are held, still differing, by `guide-null-vs-vega.test.ts` and `guide-encode-vs-vega.test.ts`.

**Names and parameters.** In the same walk, at the place vega meets them, the compile refuses what `vega.parse` refuses of the names a
spec uses and of the parameters of its transforms (`differential-transform-params` and `differential-parse-errors` generate these from the
pinned vega's definitions):

| What | The message |
|---|---|
| a transform without a parameter its definition requires (a sub-parameter object's too) | `Missing required "<type>" parameter: "<name>"` (a sub-parameter object names its own `type`, mostly `undefined`). A `bin` without `extent` is accepted: Aster derives it from the data (a deviation, see `docs/ARCHITECTURE.md`) |
| a lookup whose `from` is not a literal name | `Lookup "from" parameter must be a string literal.` |
| a data set no scope declared before (a lookup's `from`, a force's `links`, a kde distribution's `from`, `avoidMarks`, `from.data`, a facet's data, a `source`, a scale domain's) | `Undefined data set name: "<name>"` |
| a projection (`geopoint`, `geopath`, `geoshape`), the scale of an axis or of a legend's first channel, that the scope does not have | `Unrecognized scale name: "<name>"` (`undefined` when there is none) |
| a legend with no scale | `Missing valid scale for legend.` |
| a list parameter given as anything but a list or a `{signal}` | `TypeError: value.map is not a function` (`Cannot read properties of null (reading 'map')` for `null`) |
| sub-parameters (a force's `forces`, a density's `distribution`) not in a list, or of no known kind | `Expected an array of sub-parameters. Instead: <value>`, `Unsupported parameter: <value>` |
| a facet without a name, or without `groupby` or `field` | `Facet must have a name: <facet>`, `Facet must specify groupby or field: <facet>` |
| a signal pushed to an outer scope that no scope around declared before, or that says its own `value`, `update`, `init`, `react` or `bind` | `No prior signal definition for "outer" push: "<name>"`, `Invalid property  for "outer" push: "<property>"` |
| a discrete scale's domain sorted by an aggregate `op` (other than `count`) without a `field`; a `domainMin`/`domainMax` with no domain | `No field provided for sort aggregate op: <op>`, `No scale domain defined for domainMin/domainMax to override.` |
| a scale `type` vega does not register (`diverging` without its interpolation, a typo) | `Unrecognized scale type: "<type>"` |
| signals whose `update` / `init` read each other in a circle (a `react: false` reader is no edge; a signal reading itself is none), thrown when the chart is first evaluated | `Cycle detected in dataflow graph.` |

What the compile does not check: other refusals of `vega.parse` that are not about names or required parameters -- a name declared twice
in one scope as a signal, scale or projection (`Duplicate signal name`, `Duplicate scale or projection name`), an object where a scale
or projection property takes a value (`Unsupported object`, `Unsupported parameter object`), an unknown scale range (`Unrecognized scale
range value`, `Unsupported range type`), a field reference object of no known form (`Invalid field reference`), a binding on a group's
signal (`Nested signals do not support binding`), a mark trigger that inserts or removes (`Marks only support modify triggers.`), a
domain of several fields sorted by an op it cannot combine; that a data set named by `indata(...)` or a selection function exists; and
the sandbox's own cases: the names every object has (`toString`, `constructor`, `hasOwnProperty`) are
names like any other (upstream treats them as signals everywhere or fails on them with a message of the JavaScript engine).

## Unsupported and unknown features

Most of these are thrown by the **runtime** while the chart is evaluated, not by `compileChart`. Besides the expressions (see
above), the compiler checks the shape of the spec (`[aster] compileChart expects a Vega spec object`, `[aster] spec.scales must be
an array of scale definitions`, `[aster] a scale definition must be an object`) and, as `vega.parse` does, the names a spec uses:
an unknown transform `type` is a `SpecParseError` from `compileChart` (so from every host, before any data is read). So is a mark
`type` vega does not draw -- an unknown name, a Vega-Lite mark (`circle`, `square`, `bar`, `tick`, `point`, `geoshape`), another
spelling, a non-string or a missing type: `SpecParseError: Cannot read properties of undefined (reading 'tag')`, the text vega's
renderer fails with on such a mark. A transform field that is no access path (an object that is neither `{signal}`, `{expr}`
nor `{field}`, a number, a `{field}` naming none, an empty comparator field) is `SyntaxError: Unexpected token ']'`, as vega's
runtime refuses it building the view. The
rows below are plain `Error`s with an `[aster]` prefix and no `code`, thrown on the first `renderSpec`/`evaluateChart`.

| Situation | Error |
|---|---|
| unknown aggregate op | `[aster] unsupported aggregate op "bogus" (vega: AggregateOps[op] is not a function)` |
| `width` / `height` of the form `{ step }` | `[aster] width/height {step} sizing is not supported yet` |
| a geo projection used without the add-on | `[aster] this spec uses a geo projection; load the addon first: await import("@aster-charts/core/geo")` |
| a rare transform (`kde`, `linkpath`, `treemap`, ...) without the add-on | `[aster] this spec uses the "kde" transform; load the addon first: await import("@aster-charts/core/transforms")` |
| `csv`/`tsv`/`dsv`/`topojson` data format without the add-on | `[aster] this spec reads "csv" data; load the addon first: await import("@aster-charts/core/load")` |
| a `format.type` no reader knows (`jsno`, `CSV`: the name is case-sensitive), with or without the add-on | `[aster] Unknown data format type: jsno` (vega's message) |
| a malformed topology: an arc index out of range or not an integer, a `GeometryCollection` without `geometries`, an arc of fewer than two positions, a `transform` without `scale` / `translate`, a list that is not one | `[aster] topojson: <what is wrong>`, e.g. `[aster] topojson: arc index 300000000 refers to arc 300000000, but the topology has 1 arcs` (vega throws a raw `TypeError`, or walks a sparse array up to the index first) |
| an unknown symbol `shape` (not a built-in name, not a valid SVG path) | `Invalid SVG path, incorrect parameter count` (the same message vega gives) |
| a Vega-Lite spec without the VL add-on (`<Chart>`, `useChart`, the worker handlers) | `A Vega-Lite spec was passed but the compiler is not loaded. Add ...` followed by the import to add, `import '@aster-charts/react/vl'` (no `[aster]` prefix) |

Load the matching add-on (`@aster-charts/core/geo`, `@aster-charts/core/transforms`, `@aster-charts/core/load`) before calling `renderSpec` or another synchronous entry point
(`await loadAddonsFor(spec)` from `@aster-charts/react`, or `loadAddons(missingAddons(spec))` from `@aster-charts/core/addons`, does it for you). The React shells, hooks and the worker entry
load them themselves ([how](ARCHITECTURE.md#geo-projections--the-add-on-boundary)); if that import fails the error is `[aster] could not load the "geo" add-on (@aster-charts/core/geo): <reason>`,
reported through `onError` (the hook's `error`), and it is remembered for the page (reload to retry).

### Deliberate differences from Vega

- **Unknown dataset and signal names are fatal.** An undeclared dataset used as a source (`from.data`,
  a scale domain) is `SpecParseError: Undefined data set name: "<name>"`, as `vega.parse`, from `compileChart` and so
  from every host. So is a name declared twice in one scope, `SpecParseError: Duplicate data set name: "<name>"`, with
  vega-parser's scoping: data sets, named marks, a facet's name, `root`, and every user-named mark a guide is made of
  (`encode.axis`, `encode.grid`, `encode.legend`, `encode.symbols`, ...) are data sets of the scope they are parsed in;
  a nested group owns its own names and may shadow its parents'. (Names such as `toString` crash vega's own parser;
  Aster does not reproduce that.) An unknown signal name is `SpecParseError: Unrecognized signal name: "<name>"` at the same
  time (see "Expressions are refused when the spec is compiled"). An unknown scale `type` is not fatal at compile: vega throws at parse
  time, Aster logs it and stops building scales (see the table above).
- **A `{signal}` where vega's parser has no scope is refused when the spec is compiled.** vega-parser reads a scale's `interpolate`
  (its type, its `gamma`) and the `interval` / `step` of an object `nice` with no scope, so a `{signal}` in one of those positions
  crashes `vega.parse` with a TypeError (`Cannot read properties of undefined (reading 'signalRef')`). `compileChart` (so every host)
  throws a `SpecParseError` with that message, after the scale's domain and in vega's order (interpolation, then `nice`). A `nice`
  that is itself a `{signal}`, and a `{signal}` in any other scale property, are read as vega reads them.
- **Spec lists follow vega-util `array()`.** `data`, `scales`, `marks`, ... may be a lone object (a one-element list)
  or `null` (empty), as in `vega-parser`: `data: { values: [...] }` is accepted.
- **Unknown expression functions are fatal, everywhere.** A call to a function vega does not know is
  `SpecParseError("Unrecognized function: <name>")` out of `compileChart`, in a formula, a filter, an encode `signal`, a signal
  `update` or the filter of an event stream alike, as vega's parser does. The functions vega has and Aster does not implement
  are the exception, and fail where they are called (see above).
- **Unknown projection type.** Without the geo add-on Aster throws the "load the addon" error above. With it, an
  unrecognised projection type throws `Unrecognized projection type: <type>` (a plain `Error` without the `[aster]`
  prefix) out of the render, where vega logs the same message and renders without the projection.
- **Vega-Lite is validated strictly.** `@aster-charts/vl` implements a subset of Vega-Lite and throws a `VLCompileError`
  (`[aster/vl] <path>: <message>`) for an unknown key (`unknown top-level property "foo"`), a config property it does
  not implement (`config.bogus: this config property is valid Vega-Lite but is not supported by @aster-charts/vl`), a
  feature it does not implement (`` a wrapped facet (a single `facet` field) around or inside another facet is not
  supported yet ``) and an unknown mark.
  vega-lite itself compiles the first three (it ignores the key or property) and crashes on the unknown mark.
- **A trail with a negative `size` throws.** A trail's size is a radius, and a negative one is `negative radius: <n>` (a plain
  `Error`, no `[aster]` prefix, no `code`), thrown out of `renderSpec`, every renderer and `buildHitIndex`; nothing is logged. d3-path
  and `vega.toSVG` throw the same message, so the chart is not drawn at all, as in Vega (pinned by `geometry-differential.test.ts`).
- **A group mark whose `role` is a guide's is refused when the spec is compiled.** A `group` mark with the role `axis`, `legend` or
  `title` (vega lays it out as that guide), or a prefixed one (`axis-label`, `legend-entry`, `title-text`, ...) that holds marks,
  signals, data, scales, projections, axes, legends or a title, is a `SpecParseError` whose message starts
  `[aster] a group mark with the role "<role>"`, raised after every error vega's own parser raises for the spec (a duplicate name inside such a group mark is vega's message). vega-parser makes no scope of it: what it holds is parsed in the scope around it and
  its marks are attached to the scenegraph by their place among the marks of their container (the group's one item when it has exactly
  one row, else the root frame, over whatever mark held that place), so what is drawn depends on how many rows its data has and drops
  marks that were not the group's. Drop the role, give the group a `layout` or a facet (vega then makes a scope of it), or name the
  role something else. A prefixed role with nothing in it, and one with a layout or a facet, is an ordinary group mark. The roles of
  a leaf mark (`axis`, `legend`, `title`, `frame`, `scope`) are laid out as vega's view layout reads them.
- **Safety refusals.** Limits, the regular-expression screen, the URL policy, the hard spec-depth ceiling and the
  `bin`/`stratify` refusals are Aster additions; see `docs/LIMITS.md`.
- **An encode channel may not name the engine's own item state.** An encode writes each channel onto the scene item under its
  name, so a channel named like a property the engine keeps on an item for itself would be taken for it. A channel that starts
  with `_`, or that is a field of the engine's scene types and not one of vega's (`items`, `marktype`, `role`, `datum`, `mark`,
  `dataDatum`, `urlDenied`, `hasLinks`, `box`, `clipPathD`, ...: `ENGINE_ITEM_SLOTS` in core's `item-slots.ts`), in any encode
  block (a mark's, a guide part's, a title's) or a config style or mark default, is `SpecParseError: Encode channel "<name>"
  (<where>) names a property the engine keeps on its scene items for itself; it cannot be encoded.` when the spec is
  compiled. vega accepts such a channel (and breaks on `items` or `marktype`). Every other channel name is accepted, as in
  vega: the channels of vega's schema, those vega's scenegraph reads besides (`href`, `fontVariant`, `image`, `noBound`, a
  guide group's `offset`, `position`, `translate`, `padding`, `format`, `formatType`), and any other name, which nothing reads.
- **A url body that is not JSON, for a dataset with no `format.type`, is an error.** The format of a url dataset is its
  `format.type`, `json` by default (the url's extension is not read, as in vega). When the body does not parse, vega logs
  `Data ingestion failed` and goes on with the text itself as one datum; `loadSpecData` rejects with `[aster] invalid JSON
  data: ...`. Name the format (`format: { type: 'csv' }`).

### Known differences not yet matched

- **The numbers an `identifier` gives in nested scopes.** vega's `identifier` draws from one counter per view, in the order its
  dataflow runs: the datasets of the view, then its marks (a mark's transforms run on its items), then the scopes of its groups
  level by level, each instance's datasets before its marks. Aster numbers the view's datasets and marks in that order, and an
  item keeps its number from one evaluation to the next, as vega's does; but it builds what a group holds when it reaches the
  group, before the marks after it, so a mark inside a group numbers its items before a mark of the view written after the group
  (vega numbers them after), and the datasets of a group's scope number their rows from 1 for each instance (vega from the view's
  counter). Matching that needs the content of every group built after all the marks of its scope. The items a mark makes of rows
  that arrive together in data that unions several datasets are numbered in Aster's row order (the order of the datasets they
  come from), where vega's is the order the rows arrived in, pulse by pulse.

## Other runtime errors

- **Invalid URL/data** — `loadSpecData` rejects with `[aster] failed to load dataset url <url>: HTTP <status>`, an
  `AsterUrlError`, an `AsterLimitError` (timeout, size, redirects, rows), or a parse error such as `[aster] invalid
  JSON data: ...`.
- **Host `data` the chart does not declare** — `[aster] input.data names dataset "<name>", which the chart does not declare (it
  declares: ...; Vega refuses it too: Unrecognized data set)`, a `TypeError` thrown before anything is evaluated (by `renderSpec`,
  `evaluateChart`, sessions and streams; reported through `onError` by the React components); and `[aster] input.data must be an
  object of rows by dataset name ({ <name>: rows }), got a list` for `data: rows`. React validates what the rows are before that
  (`[aster] data must be an object of datasets ({ name: rows[] }); got ...`).
- **Doors that take the wrong thing** — `[aster] compileChart | ChartSession.evaluate | createChartStream expects a Vega spec object`
  for a value that is no object; `[aster] evaluateChart expects a CompiledChart (compileChart(spec) makes one), got ...` for a spec or
  anything else that is no compiled chart. A `logger` without `error` or `warn` is completed from the console.
- **Unloaded `url` dataset** — rendering a spec whose `url` dataset was never loaded throws `[aster] dataset "t" has a
  url but no data was loaded for it; resolve url datasets first: import { loadSpecData } from "@aster-charts/core/load" and
  render await loadSpecData(spec, { baseURL, ... }), or pass the rows as input.data["t"]`. A url dataset in a group mark fails the
  same way, with `(it is in a group mark, so loadSpecData is the way: input.data does not reach it)` in place of the last clause.
  Under `urlData: 'refuse'` the spec is refused before this, with an `AsterUrlError` ([URL errors](#url-errors)).
- **Rows that are null or undefined** — vega fails on a row that is `null` or `undefined` where it reads the row's tuple id,
  and so does Aster, at the same points and with the same class of error (`TypeError`, no `code`), with its own message:
  ``[aster] dataset "t": row 1 of its inline `values` is null; a row must be an object or a value (a number, string or boolean
  is read as {data: value}), not null or undefined. vega rejects this data too.`` The ``of ...`` part says where the row came from:
  ``its inline `values` ``, ``the rows the host gave it (`data`)`` (with ``(an index `dataChanges` lists)`` when the host
  listed it), ``a stream `push` (`append`)`` / ``(`data` snapshot)``, ``the rows its `{signal}` values made``, or
  ``` `setdata(...)` ```. It is **thrown** for a spec's inline values (by `renderSpec`, `evaluateChart`, a session's `evaluate`
  and `createChartStream`, where vega's View constructor throws), for the host's rows (`input.data`, the `data` prop,
  `dataChanges`: where vega's `view.data` throws) and by a stream's `push` (before anything is queued, as `view.insert` throws).
  It is **logged** (the `logger`), and the pass stops there as vega's does, for a group mark's inline values (the group item
  is made, nothing inside it), for `setdata`, and for a `{signal}` values: there the mark that joins the row fails (the marks
  before it are made, it and the ones after it are not), and a dataset no mark joins raises nothing.
- **Stratify** — vega's messages with the prefix: `[aster] stratify: missing: <id>` (a parent id no row has),
  `[aster] stratify: ambiguous: <id>` (a parent id two rows have), `[aster] stratify: multiple roots`, `[aster] stratify: no root`, and
  `[aster] stratify: cycle`. A `stratify` with no `key` (or `parentKey`) is refused when the spec is compiled, as vega-parser refuses it:
  `SpecParseError: Missing required "stratify" parameter: "key"`; `[aster] stratify requires a key field` is the guard behind that check.
- **Circular data reference** — a dataset cannot read one that is declared after it, itself included, so a cycle of named datasets never
  reaches the evaluation: it is refused when the spec is compiled, as vega-parser refuses it, `SpecParseError: Undefined data set name: "<name>"`
  (`[aster] circular data reference: <name>` is the guard of the dataset builder behind that check; no spec reaches it).
- **Scale domain with a non-string `data`** — `SpecParseError` (`Undefined data set name: ...`), as vega's parser.
- **Unknown expression function** — a call to a name that is not a built-in, a registered function (see
  `registerExpressionFunction`), an add-on's, `if` or an event function is `SpecParseError("Unrecognized function:
  <name>")` when the spec is compiled (see "Expressions are refused when the spec is compiled"). A function whose
  registration was disposed after the compile is `ExpressionParseError("Unrecognized function: <name>")` the next time an
  expression compiled earlier runs (a handler of a signal, bound after the disposal, reports it to the logger).
- **Expression functions** — `registerExpressionFunction` throws `[aster] registerExpressionFunction: "<name>" is not
  a plain identifier | is already an expression function, constant or keyword | needs a function`.
- **`bin`** — `[aster] bin: cannot derive a step size from base, maxbins and the data span` where vega would loop
  forever.
- **Render failure** — `<Chart>` renders `<div role="alert">` with `Chart render failed` (the message is in the
  `title`) or, for an `AsterLimitError`, the limit message itself, INSIDE its own element (which keeps its `className`,
  `style` and `ariaLabel`), and calls `onError` once for the error (a re-evaluation that fails the same way is not reported
  again; a success ends it). Every failure takes this one way: an evaluation error, a limit, a spec that is not a spec object
  (`[aster] spec must be a Vega or Vega-Lite spec object; got null`), a Vega-Lite spec without the compiler, a
  `VLCompileError`, a rejected spec promise, `[aster] data["t"] must be an array of rows; got …` (a dataset of `undefined`
  rows is not given, not an error) and `[aster] width must be a finite number of pixels (0 or more) or 'container'; got …`.
  Nothing is thrown to the host's error boundary. `useChart` returns `{ error }` (and `scene: null`); the stream hooks and
  components return it as `error` / `onStreamError`.
- **Controlled values** — `[aster] view.x must be two finite, different numbers; got [5,5]` (also `brush.*`,
  `selection.*`, `select.*`): reported through `onError` once per value; that axis is drawn unzoomed / not drawn.
- **Rejected `dataChanges`** — an unknown dataset, a non-integer or out-of-range index, or a changed row count makes
  `<Chart>` ignore the whole changeset (the update is diffed in full, the chart stays correct) and call `onError` with
  `[aster] dataChanges["<name>"]: ...`.
- **`@aster-charts/vl`** — `compile()` throws `VLCompileError` for anything it validates (see above).

### Messages by area

The other `[aster]` messages a host can meet, by the stem each starts with (the rest is the particular name or number).
`scripts/docs-claims.test.mjs` fails when a message of the sources has a stem this file does not list, so a new one is documented
with the change that adds it.

| Stem | Where, and what it means |
|---|---|
| `[aster] loadAddons takes an array of add-on names (` | `loadAddons(names)` was not given a list |
| `[aster] not an add-on: ` | a name that is not `geo`, `transforms` or `load`, given to `loadAddons` |
| `[aster] not a part of the engine a spec reads: ` | a name `specNeeds` / `preloadParts` does not know (a `TypeError`; the canvas renderer and the signal loop are preloaded by `preloadParts` of `@aster-charts/react`) |
| `[aster] not a part of the engine: ` | the same, from `preloadParts(names)` in `@aster-charts/react` |
| `[aster] preloadParts([` | `preloadParts(['vlcheck'])` with no Vega-Lite compiler registered: `@aster-charts/react/vl` is not imported, so there is no check to load |
| `[aster] the canvas part is loaded by the canvas capability (` | `loadAddons` / `specNeeds` was asked for the canvas renderer, which the shells' capability loads |
| `[aster] the signals part is loaded by the interaction capability (` | the same for the signal loop |
| `[aster] the hit part is loaded by the interaction capability (` | the same for the hit index |
| `[aster] no fetch implementation available; pass one via loadSpecData(spec, { fetch })` | `loadSpecData` found no `fetch` (an old Node, a sandbox) |
| `[aster] allowOrigins: ` | an entry that is not an absolute URL with an origin |
| `[aster] topojson data must be a Topology object` | a `topojson` dataset whose rows are no topology |
| `[aster] topojson format requires "feature" or "mesh"` | a `topojson` format with neither |
| `[aster] topojson object "<name>" not found` | the named object is not in the topology |
| `[aster] illegal format pattern: <field>:<type>` | a `format.parse` entry whose type is not one of vega's parsers (`number`, `boolean`, `date`, `string`, `date:...`) |
| `[aster] invalid JSON data: ` | a JSON dataset (or `values` text) that does not parse |
| `[aster] limits must be an object, got ` / `[aster] limits.<key> is not a limit` / `[aster] limits.regex must be ` | a `limits` that cannot be read (see [LIMITS.md](LIMITS.md)); `regex` is `'refuse'` or absent |
| `[aster] patchSceneDom expects an <svg> element` | `patchSceneDom` was given another element |
| `[aster] renderSceneToPng: no 2D context for a ` / `[aster] renderSceneToPng: a W x H image is too large` / `[aster] renderSceneToPng: this canvas cannot encode an image` | the PNG export's canvas could not be made, is past 32,767 px a side or 268,435,456 px in all, or has no `toBlob` / `convertToBlob` ([PNG export errors](#png-export-errors)) |
| `[aster] flatten: a row holds ` | a `flatten` of a field a row holds as `null` or `undefined` (vega: `Cannot read properties of undefined`) |
| `[aster] unsupported transform type "<type>"` | a transform that reached the dispatch without being refused at compile (an add-on's transform before its add-on is loaded says `load the addon` instead) |
| `[aster] linkpath unsupported type: ` | a `linkpath` shape that is not `line`, `arc`, `curve`, `diagonal` or `orthogonal` |
| `[aster] pack: unable to find enclosing circle` | the circle packer met a configuration it cannot enclose |
| `[aster] geopoint: unknown projection ` / `geopath: unknown projection ` | a geo transform names a projection the spec does not declare |
| `[aster] unknown time interval: ` | a `timeunit` / `bin` / expression names an interval that is not one of vega's |
| `[aster] unknown easing ` | `transition.easing` names a curve `EASING_NAMES` does not list (a `RangeError`) |
| `[aster] the transition easing answered ` | a function easing returned a number that is not finite |
| `[aster] an evaluation that keeps incremental state needs the incremental engine` | `evaluateChartPending` was handed no engine: use `evaluateChart` or a session |
| `[aster] the ticks of the axis over scale "<name>" failed` / `... read a signal that threw` / `... were never made: the pass stopped before the scale was evaluated` | an axis whose ticks cannot be made is refused as vega's own `toSVG` fails on its half-built axis: the ticks failed, read a signal that threw, or the pass stopped at an operator ranked before the scale (a scale whose domain reads data is ranked after every operator that reads none) |
| `[aster] data must be an object of datasets ({ name: rows[] }); got ` | the React `data` prop is not a record of rows |
| `[aster] initial.random is a function and cannot be sent to a worker; ` | `<ChartWorkerStream random>` with a Worker |
| `[aster] a urlPolicy with allow/onDeny functions cannot be sent to a worker; ` | a function policy with a Worker: register hooks by name (`registerWorkerUrlPolicy`) |
| `[aster] timeoutMs must be a finite number of milliseconds above 0; got ` | a worker deadline that is no deadline |
| `[aster/vl] mark type not supported yet: ` | a Vega-Lite mark the compiler does not know (`VLCompileError`) |
| `[aster/vl] the Vega-Lite check is not loaded, so no Vega-Lite spec is compiled` | in a browser build of `@aster-charts/react/vl`, `hydrateChart` or `renderChartToStaticMarkup` given a Vega-Lite spec before the check that refuses specs has loaded (a breaking change of 2026-12; `compile` and `normalizeChartSpec` of `/vl` are synchronous and never throw it); import `@aster-charts/react/vl/all` instead of `/vl`, or `await preloadParts(['vlcheck'])` first (a plain `Error`: the spec is not compiled unchecked) |

## Worker errors

`@aster-charts/react/worker` answers a request with `{ id, error: { name, message, code? } }`; stream requests may add
`failure: { batches, queuedRows, discarded }`. The hooks rehydrate it with `errorFromWire` (see
[`instanceof` or `code`?](#instanceof-or-code) for what survives). In addition:

- **The deadline** (`timeoutMs`, default 30 000 ms, DECISIONS Q4). A request (a one-shot render, a stream's start or flush) not
  answered in time terminates the worker and fails with `AsterWorkerTimeoutError` (`[aster] the worker did not answer within
  <n> ms and was terminated`, `code: 'ASTER_WORKER_TIMEOUT'`, `timeoutMs`); `pending` becomes `false`. A worker the hook made
  with `workerFactory` is replaced at once; the request that ran away is not sent again by itself (a new input sends one). A
  stream whose flush ran away reports it with `failure` (the flush's batches as `discarded`) and starts afresh on the new
  worker with what is still queued; one whose start ran away stays in the error until an input changes. A supplied `worker`
  cannot be replaced by the hook: later requests to it fail at once with the same error until a new `worker` is given. Every
  other hook using the terminated worker ends its own request in flight with the error.
- A Worker `error` event (it names no request) ends the request IN FLIGHT of each hook listening, if any, with
  `Error('[aster] worker error: <message>')`, and a `messageerror` event with `Error('[aster] worker message could not be
  deserialized (messageerror)')`; a hook whose answer already came is not affected, and a late answer still applies. A failing
  `postMessage` surfaces its own error. The hook's `error` is set and `pending` becomes `false`.
- A response the worker cannot post (it cannot be structured-cloned: a host-registered expression function or provider that
  returned a function) answers that request with the error instead; the worker keeps answering the messages after it.
- A `textMetrics` object (or a `urlPolicy` with `allow`/`onDeny` functions) cannot be posted to a Worker: the hook
  fails with `[aster] a textMetrics provider object cannot be sent to a worker; register it in the worker with
  registerWorkerTextMetrics and pass its name` (respectively `... registerWorkerUrlPolicy ...`). An unregistered name
  fails in the worker with `[aster] unknown text-metrics provider "<name>" (register it with registerWorkerTextMetrics
  in the worker)` / `[aster] unknown url-policy hooks "<name>" ...`.
- The shipped worker entry (`@aster-charts/react/worker-entry`) validates messages: a request without a spec object, a stream
  request with a bad `op`, `streamId`, `batches` or `options` is answered with a `TypeError` wire error
  (`[aster] request needs a spec object`, ...); a message without a numeric `id` is dropped because there is nobody to
  answer; a flush for an unknown stream gives `[aster] unknown stream <id>`.

## Recovered expression errors in detail

What is left of a chart when an expression throws at run time follows vega-dataflow: its operators run in rank order and the pass stops at the first one that throws. The table under "Recovered expression errors (`logger`)" gives the outcome in a line; this section has the full account for the sites where it takes more than a line. "Scopes and an aborted pass" in [ARCHITECTURE.md](ARCHITECTURE.md) explains the ranking itself.

### Encode failure in a mark or group item

**Where the expression threw:** a conditional-encode `test` or branch, a `signal` or `field` in an encode, of a mark or of a group item.

**What is left (as in vega):**

- the failing item keeps the channels evaluated **before** the failing one (spec order); no later item, of this mark or any later one, is encoded or drawn (the run is aborted).
- The pass stops there as vega's does, and the error is logged **once**: the marks before the failing one in its scope were made, and so were its axes; its legends and title were not; the contents of the groups (and of the legend entries) of every scope, of this level or the ones below, are made after the scope, so none was made (see "Scopes and an aborted pass" in `ARCHITECTURE.md`)

### Reference to a scale the spec never declared

**Where the expression threw:** an entry that calls a scale the spec never declared (`{scale, field}`, `{scale, value}`, `{scale, signal}`, `{scale, range}`, the `extra` of a band).

**What is left (as in vega):**

- `TypeError: _.%<name> is not a function` (a `range`: `Cannot read properties of undefined (reading 'range')`), then as for any failing encode entry (the first two rows of the table).
- A band on its own reads a bandwidth of 0 and `{scale}` alone is 0, so neither fails.
- The message is vega's for a scale named in the spec; for one named by a signal or a field it is `_[("%" + <the reference>)] is not a function`

### Mark transform or sort failure

**Where the expression threw:** a mark-level `transform`, a mark `sort` (a group's too: a facet's cells, a header or footer group).

**What is left (as in vega):**

- vega runs them on the encoded items: the mark is made in full (the items in data order, with what the transforms before the failing one wrote), the error is logged once and the pass stops there, like a failing encode: the marks after it, the legends and the title are not made, nor what the group's items hold.
- An encode of the same mark that throws comes first: its error is the one logged, and the transforms and the sort never run

### A view signal that reads data or a scale

**Where the expression threw:** a signal of the view that reads data or a scale (or is declared after one that does).

**What is left (as in vega):**

- it is ranked after every other operator of the view's scope: everything that does not read it is made, what reads it (marks, and what reads them) is made bare (a mark whose encode reads it has its items as the join made them, and none of its transforms or its sort runs; one whose transform or sort reads it is encoded, and its transforms run up to the one that reads it), the layout of the view does not run when a mark reads it, the error is logged once and nothing below the view (the contents of its groups) is made.
- A guide or title of the view that reads it logs nothing of its own: what reads the signal gives nothing (in vega it never ran), so the one error is the signal's.
- An axis whose ticks read it (`tickCount`, `values`, `tickMinStep`, `format`, `formatType`, `tickExtra`) has no tick, label or grid marks at all: vega leaves their places in the axis empty and its own renderers cannot draw the view (`toSVG` rejects; a live view logs a second `TypeError` and stops drawing there, so what it shows depends on the renderer).
- Aster logs the error and then refuses the view with an `[aster]` error, as it refuses an axis over a scale ranked late in its own scope whose ticks fail (see "Scopes and an aborted pass" in `ARCHITECTURE.md`).
- Elsewhere the mark of the guide whose encode reads it (a title's text, a label's color or size, a legend's symbol size) has its items as the join made them, and so does every mark of the guide when it is the guide's group that reads it (an `offset`, a `padding`, a `translate`, a legend's `format`): vega's encoders of a guide's marks listen to the group's.
- The view is then not laid out, and the caption of a guide whose group was left so reads no orient and no format off it.
- A property a guide does not have (an axis's `columns`, a legend's `tickSize`) is never read, as in vega

### A label format the guide refuses

**Where the expression threw:** the `format` of an axis or a legend that its label format refuses (`zzz%%`, `{signal: '0/0'}`, `{}` for numbers; `true` for dates).

**What is left (as in vega):**

- the format and `formatType` are the values the guide's ticks (entries) operator is given -- a signal's whatever its type -- read through the scale's tick format: on a calendar (a `time`/`utc` scale or format type) a falsy specifier is the default multi-format, an object overrides it per unit, anything else is `Invalid time multi-format specifier: <value>`; elsewhere the text of the value is a number format (`42` is a width), and a scale with no tick format (ordinal, band) reads it only when it is truthy.
- A refusal (`invalid format: <text>`) makes that operator throw: logged once, the guide and what comes after it are not made (a gradient whose labels are ranked last keeps its gradient and title, and the rest of its scope is made).
- The caption of a guide whose group item holds a format the caption's format refuses is not written (no ARIA at all), as vega's

### A grid layout that cannot be laid out

**Where the expression threw:** a grid layout (`layout`) it cannot take: a `columns` that is no count (fractional, negative, text: `RangeError: Invalid array length`), a column header or footer with no cell at or before its place (`TypeError: Cannot read properties of undefined (reading 'x')`, `'bounds'` with a band); a symbol legend's `columns` that is no count.

**What is left (as in vega):**

- vega lays a group mark's items out one after the other, in one operator ranked after every instance below them: the error is logged once and the pass stops there.
- Everything below the items is made and laid out, the items before the failing one are laid out, the failing one only as far as its grid got (a bad count moves nothing; a header that finds no cell leaves the cells and the strips before it placed) and not its guides, the items after it not at all, and no scope around the mark is laid out (the view is not sized).
- More strips than the grid has columns (rows) is the warning `Grid headers exceed limit: <n>`, given each time the layout runs (in a view that fits its viewport, a group's layout runs again only when what it lays out changed)
