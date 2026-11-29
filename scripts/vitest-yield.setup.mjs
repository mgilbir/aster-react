/**
 * Let the worker's event loop turn between tests, and fail a test that keeps it from turning for too long.
 *
 * A vitest worker reports to the host over an RPC with a 60 s timeout (`Timeout calling "onTaskUpdate"`).
 * The timeout is a timer inside the worker. A test file made of synchronous tests (the corpus-wide parity
 * and oracle suites) runs its tests back to back on microtasks alone, so for the whole file the worker
 * neither sends its pending reports nor reads the host's replies. On a loaded 4-vCPU runner such a file
 * takes more than a minute, and when it ends the expired timer fires before the reply is read: the run
 * reports an unhandled error and exits non-zero although every test passed.
 *
 * One macrotask turn after each test bounds the stall to the longest single test, at no measurable cost.
 * (Test code that spawns long children must not use spawnSync either: scripts/lib/spawn-async.mjs.)
 *
 * A single test can still hold the loop for a minute: a loop over thousands of cases, each answered synchronously or by a promise
 * that resolves on microtasks alone (vega's `runAsync` over inline data does), never yields. That failed main's CI twice, with the
 * anonymous unhandled error above and every test passing. So the longest time the loop did not turn is measured, from a 100 ms
 * interval timer, and a test -- or a file's imports, collection and hooks, outside its tests -- that held it longer than
 * STALL_LIMIT_MS fails, by name, with the fix: `await turn()` (scripts/lib/turn.mjs) between its cases. The limit is half the RPC
 * timeout, so a test fails here, by name, before it can fail there. A workstation runs the suite 1.5-2.5x faster than a CI runner:
 * a test should stay well under the limit locally. ASTER_STALL_LIMIT_MS sets another limit (a lower one lists the tests that come
 * close; scripts/vitest-yield.test.mjs plants a stall under a short one).
 */
import { afterAll, afterEach, beforeEach } from 'vitest'

const STALL_LIMIT_MS = Number(process.env.ASTER_STALL_LIMIT_MS) || 30_000
// (the real clock, taken before any test can install fake timers, which replace performance.now, Date.now and process.hrtime)
const hrtime = process.hrtime.bigint
const now = () => Number(hrtime() / 1_000_000n)

let last = now()
let worst = 0
let outside = 0
let inTest = false
const tick = setInterval(() => {
  const t = now()
  if (inTest) worst = Math.max(worst, t - last)
  else outside = Math.max(outside, t - last)
  last = t
}, 100)
tick.unref()

const ADVICE = "a worker that long without a macrotask turn cannot read the host's replies (vitest's 60 s RPC timeout): `await turn()` (scripts/lib/turn.mjs) between its cases"

beforeEach(() => {
  outside = Math.max(outside, now() - last)
  last = now()
  worst = 0
  inTest = true
})

afterEach(async () => {
  worst = Math.max(worst, now() - last)
  last = now() // (the interval's next tick must not count the test's last stall again, as one outside it)
  inTest = false
  await new Promise((resolve) => setImmediate(resolve))
  if (worst > STALL_LIMIT_MS) throw new Error(`this test kept the event loop from turning for ${(worst / 1000).toFixed(1)} s (limit ${STALL_LIMIT_MS / 1000} s): ${ADVICE}`)
})

afterAll(() => {
  clearInterval(tick)
  outside = Math.max(outside, now() - last)
  if (outside > STALL_LIMIT_MS) throw new Error(`this file kept the event loop from turning for ${(outside / 1000).toFixed(1)} s outside its tests (imports, collection or hooks; limit ${STALL_LIMIT_MS / 1000} s): ${ADVICE}`)
})
