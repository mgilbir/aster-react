/**
 * Every part of the engine an evaluation can need besides the pulse path (see engine-parts.ts): what the entries that compile and
 * evaluate a spec carry, so that their synchronous functions work for every spec, with nothing to load first.
 */
import './part-aggregate.js'
import './part-window.js'
import './part-reshape.js'
import './part-time.js'
import './part-curves.js'
import './part-color.js'
import './easing.js'
import './part-scales.js'
import './legend-build.js'
import './part-layout.js'
import './part-selections.js'
import './regex-screen.js'
import './limits-meter.js'
import './part-svgpath.js'
// (a signal's `modify(...)` edits its dataset as the view is built: an animation's first frame, vega-lite 6.5)
import './part-modify.js'
