/**
 * The `incremental-append` gate (packages/benchmarks/src/incremental.bench.tsx) must be able to fail (C641): its floors are overrides on the
 * command line, so a floor no run can meet makes it exit 1 and says which floor, and an override that is not a positive number is refused
 * (it used to become NaN or 0 and turn the floor off). Small sizes: this proves the gate bites, not what the floors are.
 * Needs `pnpm build` (the bench reads dist).
 */
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { spawnAsync } from './lib/spawn-async.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const bench = (...args) => {
  const options = typeof args.at(-1) === 'object' ? args.pop() : {}
  return spawnAsync(
    process.execPath,
    [join(root, 'packages', 'benchmarks', 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'src/incremental.bench.tsx', '--points=2000', '--reps=10', '--vega=0', '--dense-points=5000', ...args],
    { cwd: join(root, 'packages', 'benchmarks'), timeout: 110_000, ...options },
  )
}
const out = (r) => r.stdout + r.stderr

describe('bench:incremental floors', () => {
  const UNMEETABLE = '1000000000'
  for (const [flag, message] of [
    ['--min-append', /FAIL: incremental append is [\d.]+x cheaper than full re-evaluation; floor 1000000000x/],
    ['--min-replace', /FAIL: whole-array replacement is [\d.]+x cheaper than a full evaluation; floor 1000000000x/],
    ['--min-dom', /FAIL: DOM patching is [\d.]+x cheaper than full SVG serialization; floor 1000000000x/],
    ['--min-dense', /FAIL: a dense append patch is only [\d.]+x cheaper than a full mount \(floor 1000000000x\)/],
  ]) {
    it(`${flag} set to a floor no run can meet exits 1 and names that floor`, async () => {
      const r = await bench(`${flag}=${UNMEETABLE}`)
      expect(r.status, out(r)).toBe(1)
      expect(out(r)).toMatch(message)
    }, 120_000)
  }

  for (const bad of ['abc', '', '0', '-3', 'NaN', 'Infinity', '1e999']) {
    it(`--min-append=${JSON.stringify(bad)} is refused with exit 2 instead of switching the floor off`, async () => {
      const r = await bench(`--min-append=${bad}`)
      expect(r.status, out(r)).toBe(2)
      expect(out(r)).toMatch(/--min-append needs a finite number above 0/)
      expect(out(r)).not.toMatch(/\[incremental\] pass/)
    }, 120_000)
  }

  it('the append floor reads the updates without a collection, and sees the collections the run makes', async () => {
    // (a young generation of 1 MB: a full evaluation of 2000 rows fills it, so collections run in the timed sections. The reading over
    // the updates without one is the gated one; if the run's collections went unseen, every update would count as without one)
    const r = await bench('--min-append=1000000000', { env: { ...process.env, NODE_OPTIONS: '--max-semi-space-size=1' } })
    expect(r.status, out(r)).toBe(1)
    const counted = /updates without a collection \((\d+) of 10\)/.exec(out(r))
    expect(counted, out(r)).not.toBeNull()
    expect(Number(counted[1]), out(r)).toBeLessThan(10)
    expect(out(r)).toMatch(/FAIL: incremental append is [\d.]+x cheaper than full re-evaluation; floor 1000000000x \(median of the per-update ratios over (the \d+ of 10 updates without a collection|all 10 updates: only \d+ ran without a collection)\)/)
  }, 120_000)

  it('every floor override is validated, not only --min-append', async () => {
    for (const flag of ['--min-replace', '--min-dom', '--min-dense', '--max-append-growth']) {
      const r = await bench(`${flag}=abc`)
      expect(r.status, `${flag}: ${out(r)}`).toBe(2)
    }
  }, 120_000)
})
