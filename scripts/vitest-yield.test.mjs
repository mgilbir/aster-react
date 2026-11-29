/**
 * scripts/vitest-yield.setup.mjs fails, by name, a test or a file that keeps its worker's event loop from turning for longer than
 * the limit (a stall that, on a loaded CI runner, ends the whole run with vitest's anonymous `Timeout calling "onTaskUpdate"`).
 * Planted here under a short limit (ASTER_STALL_LIMIT_MS): a synchronous loop in a test fails it; the same loop over promises that
 * resolve on microtasks alone fails it too (an `await` of one never leaves the microtask queue); the loop with `await turn()`
 * between its cases passes; a stall at a file's top level (its collection) fails the file.
 */
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { spawnAsync } from './lib/spawn-async.mjs'
import { makeTempDir, removeTempDir } from './lib/temp-dir.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SETUP = join(ROOT, 'scripts', 'vitest-yield.setup.mjs')
const TURN = join(ROOT, 'scripts', 'lib', 'turn.mjs')
const dir = makeTempDir('.tmp-yield-test-', ROOT) // (in the repository, gitignored: the planted files import vitest from its node_modules)
afterAll(() => removeTempDir(dir))
writeFileSync(join(dir, 'vitest.config.mjs'), `export default { test: { root: ${JSON.stringify(dir)}, setupFiles: [${JSON.stringify(SETUP)}], include: ['*.check.mjs'] } }\n`)

const BUSY = 'const busy = (ms) => { const end = Date.now() + ms; while (Date.now() < end) {} }'
const run = async (name, body) => {
  writeFileSync(join(dir, `${name}.check.mjs`), `import { it } from 'vitest'\nimport { turn } from ${JSON.stringify(TURN)}\n${BUSY}\n${body}\n`)
  const r = await spawnAsync(process.execPath, [join(ROOT, 'node_modules', 'vitest', 'vitest.mjs'), 'run', '--config', join(dir, 'vitest.config.mjs'), `${name}.check.mjs`], {
    cwd: dir, timeout: 120_000, env: { ...process.env, ASTER_STALL_LIMIT_MS: '1000' },
  })
  return { status: r.status, out: r.stdout + r.stderr }
}

describe('a test that keeps the worker from turning fails by name', () => {
  it('a synchronous loop past the limit fails the test, with the stall and the fix', async () => {
    const r = await run('sync', "it('a synchronous loop', () => { for (let i = 0; i < 15; i++) busy(100) })")
    expect(r.status, r.out).toBe(1)
    expect(r.out).toMatch(/a synchronous loop/)
    expect(r.out).toMatch(/kept the event loop from turning for 1\.\d s \(limit 1 s\).*await turn\(\)/s)
  }, 120_000)
  it('a loop that awaits promises resolved on microtasks alone fails it too', async () => {
    const r = await run('micro', "it('an async loop on microtasks', async () => { for (let i = 0; i < 15; i++) { busy(100); await Promise.resolve() } })")
    expect(r.status, r.out).toBe(1)
    expect(r.out).toMatch(/kept the event loop from turning for 1\.\d s/)
  }, 120_000)
  it('the same loop with `await turn()` between its cases passes (control)', async () => {
    const r = await run('turned', "it('a turned loop', async () => { for (let i = 0; i < 15; i++) { busy(100); await turn() } })")
    expect(r.status, r.out).toBe(0)
  }, 120_000)
  it('a stall at the top level of a file (its collection) fails the file', async () => {
    const r = await run('collect', "busy(1500)\nit('a test', () => {})")
    expect(r.status, r.out).toBe(1)
    expect(r.out).toMatch(/kept the event loop from turning for 1\.\d s outside its tests/)
  }, 120_000)
})
