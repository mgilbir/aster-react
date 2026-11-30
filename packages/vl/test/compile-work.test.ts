// @vitest-environment node
/**
 * What a compile does, counted: the checks every compile runs (the declared names of the expressions, the consumption check, the
 * copy of the spec) pay for each piece of work once, not once per expression or per compile. A test here fails when a cost that was
 * removed comes back (docs/PERFORMANCE.md). Counts, not timings: a timing in the unit suite is flaky on a shared runner.
 */
import { describe, expect, it } from 'vitest'
import { compile } from '../src/index.js'
import { arm, consumeAll, consumeWalks, derive, ignore, peek, unconsumedPaths, withConsumption } from '../src/consume.js'
import { namesReadCount, refuseUndeclaredNames } from '../src/declared.js'
import { dict } from '../src/names.js'
import { cloneSpecStructure } from '../src/rows.js'
import { ARMING } from '../src/consume.js'

const enc = { x: { field: 'x', type: 'quantitative' }, y: { field: 'y', type: 'quantitative' }, color: { field: 'g', type: 'nominal' } }
const SPECS: Record<string, Record<string, unknown>> = {
  point: { data: { name: 'src' }, mark: 'point', encoding: enc },
  facet: { data: { name: 'src' }, facet: { column: { field: 'g', type: 'nominal' } }, spec: { mark: 'point', encoding: enc } },
  layer: { data: { name: 'src' }, layer: [{ mark: 'line', encoding: { x: { field: 't', type: 'temporal' }, y: { field: 'v', type: 'quantitative' } } }, { mark: 'point', encoding: { x: { field: 't', type: 'temporal' }, y: { field: 'v', type: 'quantitative' } } }] },
  selection: { data: { name: 'src' }, params: [{ name: 'b', select: 'interval' }, { name: 'p', select: { type: 'point', on: 'click' } }], mark: 'point', encoding: { ...enc, color: { condition: { param: 'b', field: 'g', type: 'nominal' }, value: 'grey' } } },
}

describe('the declared-name check reads each expression text once', () => {
  it('a spec compiled again reads none of its expressions again (each compile of a spec being edited reads only what is new)', () => {
    for (const [name, spec] of Object.entries(SPECS)) {
      compile(spec)
      const before = namesReadCount()
      compile(spec)
      expect(namesReadCount() - before, name).toBe(0)
    }
  })
  it('an expression repeated in one spec is read once', () => {
    const out = { signals: [{ name: 's', value: 1 }], data: [1, 2, 3].map((i) => ({ name: `d${i}`, transform: [{ type: 'filter', expr: 'datum.v > s + 1729' }] })) }
    const before = namesReadCount()
    refuseUndeclaredNames(out)
    expect(namesReadCount() - before).toBe(1)
  })
  it('the refusal still names the first undeclared read, by its path', () => {
    const out = { signals: [{ name: 's', value: 1 }], data: [{ name: 'a', transform: [{ type: 'filter', expr: 's > 0' }, { type: 'filter', expr: 's + nope > 0' }] }] }
    expect(() => refuseUndeclaredNames(out)).toThrow('data[0].transform[1].expr: the expression "s + nope > 0" reads "nope", which no parameter or signal declares (declare it in `params`)')
  })
})

describe('the consumption check walks only what holds something', () => {
  it('ignoring a property that is absent, or a scalar, walks nothing', () => {
    withConsumption(() => {
      const before = consumeWalks()
      const o = Object.assign(dict(), { a: 1 })
      ignore(o, 'header', 'absent')
      ignore(o, 'a', 'a scalar')
      consumeAll(undefined)
      consumeAll('text')
      expect(consumeWalks() - before).toBe(0)
      consumeAll({ x: 1 })
      expect(consumeWalks() - before).toBe(1)
    })
  })
})

describe('the consumption check pays once per property', () => {
  it('ignoring a property an object does not have reads nothing of the object', () => {
    const reads: PropertyKey[] = []
    const o = new Proxy(Object.assign(dict(), { a: 1 }), { get: (t, k, r) => { reads.push(k); return Reflect.get(t, k, r) } })
    withConsumption(() => ignore(o, 'header', 'absent'))
    expect(reads.filter((k) => k === 'header')).toEqual([])
  })
  it('a copy of a property is plain data once it has been read outside a peek (later reads go through no accessor)', () => {
    withConsumption(() => {
      const o = Object.assign(dict(), { mark: 'point', opacity: 0.5 })
      const copy = derive(arm(o, () => false))
      expect(Object.getOwnPropertyDescriptor(copy, 'mark')!.get).toBeDefined()
      peek(() => copy.mark)
      expect(Object.getOwnPropertyDescriptor(copy, 'mark')!.get).toBeDefined()
      expect(copy.mark).toBe('point')
      expect(Object.getOwnPropertyDescriptor(copy, 'mark')!.get).toBeUndefined()
      expect(copy.mark).toBe('point')
      expect(unconsumedPaths()).toEqual(['opacity'])
    })
  })
})

describe('the copy of the spec remembers each object once', () => {
  it('copying a spec keeps no set of open objects beside its memo (a cycle is found through the memo)', () => {
    const adds = { n: 0 }
    const plainAtRoot = new Set(['config'])
    const payloads = new Set<object>()
    const add = Set.prototype.add
    Set.prototype.add = function (this: Set<unknown>, v: unknown) { adds.n++; return add.call(this, v) } as typeof add
    try {
      for (const spec of Object.values(SPECS)) withConsumption(() => cloneSpecStructure(spec, payloads, ARMING, plainAtRoot))
    } finally {
      Set.prototype.add = add
    }
    expect(adds.n).toBe(0)
  })
  it('a cycle, also one through the config, is still refused', () => {
    const spec: Record<string, any> = { ...SPECS.point, config: {} }
    spec.config.me = spec
    expect(() => withConsumption(() => cloneSpecStructure(spec, new Set(), ARMING, new Set(['config'])))).toThrow(/cannot contain itself/)
    const inner: Record<string, any> = { a: {} }
    inner.a.b = inner
    expect(() => withConsumption(() => cloneSpecStructure({ ...SPECS.point, usermeta: inner }, new Set(), ARMING, new Set(['config'])))).toThrow(/cannot contain itself/)
  })
})
