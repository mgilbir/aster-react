/**
 * What the first import of a package costs a Node process is mostly the modules Node loads (each one is resolved, read, parsed and
 * linked) and the JavaScript V8 must parse and compile before anything runs (a function that is never called costs only a pre-parse;
 * a literal at the top level of a module is compiled and built in full). These tests hold the built dist to what keeps that small:
 *  - a bare import of `@aster-charts/core` loads the modules its synchronous functions need, and not the opt-in add-ons
 *    (the DOM patcher, the canvas renderer, the signal loop): counted by Node itself, through a load hook in a child process;
 *  - no module keeps an import that only named types: TypeScript (verbatimModuleSyntax) writes `export { type X } from './m.js'`
 *    as `export {} from './m.js'`, which loads m.js and everything it imports.
 * Needs `pnpm build`.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from '@typescript/typescript6'
import { describe, expect, it } from 'vitest'
import { spawnAsync } from './lib/spawn-async.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGES = ['core', 'react', 'vl']
const dist = (pkg) => join(ROOT, 'packages', pkg, 'dist')
const jsFiles = (dir) => readdirSync(dir, { recursive: true }).filter((f) => f.endsWith('.js')).map((f) => join(dir, f))

/** The dist modules Node loads for `import(entry)` in a fresh process (a `load` hook records each one). */
async function modulesLoaded(entry) {
  const child = `
    import { registerHooks } from 'node:module'
    const seen = []
    registerHooks({ load(url, context, next) { if (url.includes('/dist/')) seen.push(url.slice(url.lastIndexOf('/dist/') + 6)); return next(url, context) } })
    await import(${JSON.stringify(pathToFileURL(entry).href)})
    console.log(JSON.stringify(seen))`
  const r = await spawnAsync(process.execPath, ['--input-type=module', '-e', child], { cwd: ROOT, timeout: 60_000 })
  expect(r.status, r.stderr).toBe(0)
  return JSON.parse(r.stdout.trim().split('\n').pop())
}

// The modules a bare import of core loads today (124: 121, the easing curves of the expression language (vega 6.4), and the
// dataset edits of `modify` with their part (a signal's `modify()` edits its dataset as the view is built, which vega-lite 6.5's
// animations rely on), all of them parts the entry's synchronous evaluation draws with; 123 while the type-only re-export of the DOM
// patcher loaded it). A new module on this path is a cost every Node process pays at its first import: raise the bound only for a
// module the synchronous functions of the entry need.
const CORE_MODULES = 124

describe('a cold import of the built packages', () => {
  it(`a bare import of @aster-charts/core loads at most ${CORE_MODULES} modules, none of them an opt-in add-on`, async () => {
    const seen = await modulesLoaded(join(dist('core'), 'index.js'))
    expect(seen).toContain('index.js')
    expect(seen).toContain('regex-screen.js') // (the synchronous entry carries every part an evaluation can read: engine-parts.ts)
    for (const addon of ['dom.js', 'overlap-batch.js', 'addon-dom.js', 'canvas.js', 'signals.js', 'addon-load.js', 'addon-geo.js', 'addon-transforms.js']) {
      expect(seen, `${addon} is an opt-in add-on`).not.toContain(addon)
    }
    expect(seen.length).toBeLessThanOrEqual(CORE_MODULES)
  }, 90_000)

  it('no dist module keeps an import or re-export of types alone (`import {} from` / `export {} from`)', () => {
    const found = []
    for (const pkg of PACKAGES) {
      for (const file of jsFiles(dist(pkg))) {
        const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS)
        for (const st of sf.statements) {
          const empty = (ts.isImportDeclaration(st) && st.importClause && !st.importClause.name && st.importClause.namedBindings && ts.isNamedImports(st.importClause.namedBindings) && st.importClause.namedBindings.elements.length === 0) ||
            (ts.isExportDeclaration(st) && st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause) && st.exportClause.elements.length === 0)
          if (empty) found.push(`${pkg}/dist/${file.slice(dist(pkg).length + 1)}: ${st.getText(sf)}`)
        }
      }
    }
    expect(found, 'write `import type` / `export type` for an import of types (an import kept for its side effects is `import \'./m.js\'`)').toEqual([])
  })

})
