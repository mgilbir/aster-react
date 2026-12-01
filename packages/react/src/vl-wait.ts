/**
 * The shells' wait for the Vega-Lite check (see `VegaLiteCheck` in vl-registry.ts and `useVegaLiteCheck` in addons.ts), which
 * `@aster-charts/react/vl` registers with its compiler: an app without Vega-Lite carries none of it.
 *
 * One promise per spec: the check is loaded; then, in the same wait, the spec is compiled and what the compiled spec needs is loaded
 * (`loadNeeded`: what `useAddons` will ask for, which it then finds loaded), so a Vega-Lite chart that needs parts of the engine suspends
 * once, not twice; and the compile is kept for the render that resumes (`take`), which does not compile again.
 */
import type { UrlDataMode, VgSpec } from '@aster-charts/core'
import { loadNeeded, type AddonInput } from './addons.js'
import { normalizeSpecResult, toError, type NormalizedSpec } from './spec.js'
import type { VegaLiteCheck } from './vl-registry.js'

/** The check `loaded` / `load` describe, with the shells' wait over it. */
export function withShellWait(check: Pick<VegaLiteCheck, 'loaded' | 'load'>): VegaLiteCheck {
  /**
   * The wait of each spec (React asks again for the same promise when it retries the render). A wait that failed is kept, as a failed
   * load of a part is, so that the retried render meets the settled error instead of starting a load that never settles; one that
   * succeeded is not (the check is loaded: the render asks for nothing).
   */
  const waits = new WeakMap<object, Promise<Error | null>>()
  /** The compile a wait did, for the render it resumes; taken once. */
  const compiled = new WeakMap<object, NormalizedSpec>()
  const wait = (spec: VgSpec, urlData: UrlDataMode | undefined, input: AddonInput | null | undefined): Promise<Error | null> => {
    let p = waits.get(spec)
    if (p === undefined) {
      p = check.load().then(
        () => {
          waits.delete(spec)
          const result = normalizeSpecResult(spec)
          compiled.set(spec, result)
          // (a refusal, or a failed import of a part, is `useAddons`' to report: it meets the same refusal, and the same settled promise)
          const loading = result.spec === null || input === null ? null : loadNeeded(result.spec, urlData, input)
          return loading === null ? null : loading.then(() => null)
        },
        (e: unknown) => toError(e),
      )
      waits.set(spec, p)
    }
    return p
  }
  const take = (spec: unknown): NormalizedSpec | undefined => {
    if (spec === null || typeof spec !== 'object') return undefined
    const done = compiled.get(spec)
    if (done !== undefined) compiled.delete(spec)
    return done
  }
  return { ...check, wait, take }
}
