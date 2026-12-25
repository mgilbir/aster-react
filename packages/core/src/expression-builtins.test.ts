/**
 * The built-ins a function table counts as never writing a signal (expression.ts `PARAM_UNSAFE_BUILTINS`): derived as every
 * built-in but the unsafe ones, so this pins the result name by name. A new built-in fails here until it is put on one side.
 */
import { describe, it, expect } from 'vitest'
import { paramSafeBuiltinNames } from './expression.js'
import { FIRST_ARGUMENT_ONLY } from './expr-interpreter.js'

const SAFE = [
  'isValid', 'isDefined', 'isArray', 'isBoolean', 'isDate', 'isNumber', 'isObject', 'isRegExp', 'isString',
  'toBoolean', 'toNumber', 'toDate', 'toString', 'if', 'test', 'hypot', 'containerSize', 'windowSize', 'clamp',
  'extent', 'clampRange', 'inrange', 'join', 'lerp', 'length', 'indexof', 'lastindexof', 'peek', 'reverse', 'sequence', 'slice', 'sort',
  'merge', 'vlSelectionTuples', 'isTuple', 'panLinear', 'panLog', 'panPow', 'panSymlog', 'zoomLinear', 'zoomLog', 'zoomPow', 'zoomSymlog',
  'pinchDistance', 'pinchAngle', 'span', 'pluck', 'pad', 'parseFloat', 'parseInt', 'replace', 'split', 'substring', 'truncate', 'upper', 'lower', 'trim',
  'encodeURIComponent', 'regexp', 'now', 'random', 'datetime', 'timeOffset', 'utcOffset', 'timeSequence', 'utcSequence',
  'quarter', 'week', 'isoweek', 'dayofyear', 'utcquarter', 'utcweek', 'utcisoweek', 'utcdayofyear',
  'format', 'timeFormat', 'utcFormat', 'timeParse', 'utcParse', 'timeUnitSpecifier', 'monthFormat', 'monthAbbrevFormat', 'dayFormat',
  'dayAbbrevFormat', 'rgb', 'hsl', 'lab', 'hcl', 'luminance', 'contrast',
  // (the easings: pure functions of a number, vega 6.4)
  'easeLinear', ...['Quad', 'Cubic', 'Poly', 'Sin', 'Exp', 'Circle', 'Bounce', 'Back', 'Elastic'].flatMap((f) => [`ease${f}`, `ease${f}In`, `ease${f}Out`, `ease${f}InOut`]),
  'interpolateLinear',
  'scale', 'invert', 'domain', 'range', 'bandwidth', 'bandspace', 'copy', 'gradient',
]

describe('param-safe built-ins', () => {
  it('are exactly the reviewed list: nothing that reads a dataset, edits one, reads the scene or re-encodes', () => {
    expect([...(paramSafeBuiltinNames() ?? [])].sort()).toEqual([...SAFE].sort())
  })
})

describe('calls that read their first argument alone', () => {
  it('are the date parts (local and utc), time, timezoneoffset, length and the case and trim calls', () => {
    expect([...FIRST_ARGUMENT_ONLY].sort()).toEqual([
      'date', 'day', 'year', 'month', 'hours', 'minutes', 'seconds', 'milliseconds', 'time', 'timezoneoffset',
      'utcdate', 'utcday', 'utcyear', 'utcmonth', 'utchours', 'utcminutes', 'utcseconds', 'utcmilliseconds',
      'length', 'upper', 'lower', 'trim',
    ].sort())
  })
})
