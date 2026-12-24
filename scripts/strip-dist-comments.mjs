#!/usr/bin/env node
/**
 * Removes the comments of the JavaScript a published package's build emitted into its `dist`, keeping the ones that are not prose:
 * licence and copyright notices, and the annotations bundlers read. `tsc` writes every comment of the source into the `.js` it emits
 * (its `removeComments` would also strip the TSDoc of the `.d.ts` files, which are the published documentation, and the
 * `@__PURE__` marks tree-shaking depends on), and an import of the package then parses about a third more text than it runs.
 *
 * Kept (`keeps`): a block comment that starts with `/*!`, or that holds `@license`, `@preserve` or the word "copyright" (a third party's
 * notice: Esprima's in expr-parser.js, d3-cloud's in wordcloud.js), a run of line comments one of which names a copyright, and a
 * bundler annotation (`@__PURE__`, `#__PURE__`, `@__NO_SIDE_EFFECTS__`, `@vite-ignore`, `webpack...`). A comment that had a line of
 * its own goes with its line; one inside a line leaves a space (a newline if it spanned lines, so automatic semicolon insertion reads
 * the code as before). The `.d.ts` files are not touched.
 *
 * Each file is checked after it is rewritten: the program it holds, printed by TypeScript's printer without comments, must be the
 * program the original held, printed the same way. A file that differs fails the build.
 *
 * Usage: node scripts/strip-dist-comments.mjs, run from a package directory after its `tsc` (packages/<name>), on its `dist`
 * Exit codes: 0 done, 1 a rewritten file is not the same program (nothing is written for it), 2 bad usage (an unknown option, or no
 * dist in the current directory).
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from '@typescript/typescript6'
import { cli } from './lib/cli.mjs'

/** Whether a comment is kept: a notice, or an annotation a bundler reads. */
export function keeps(text) {
  return text.startsWith('/*!') || /@license|@preserve|copyright/i.test(text) || /[@#]__(PURE|NO_SIDE_EFFECTS)__|@vite-ignore|webpack[A-Z]/.test(text)
}

/** Every comment of a module, in order, as `{ pos, end, kind }` (read from the tokens of its syntax tree, so a `//` in a string or a regular expression is not one). */
function commentsOf(file) {
  const text = file.text
  const seen = new Set()
  const out = []
  const add = (ranges) => {
    for (const r of ranges ?? []) {
      if (seen.has(r.pos)) continue
      seen.add(r.pos)
      out.push(r)
    }
  }
  const visit = (node) => {
    if (node.kind >= ts.SyntaxKind.FirstToken && node.kind <= ts.SyntaxKind.LastToken) {
      add(ts.getLeadingCommentRanges(text, node.pos))
      add(ts.getTrailingCommentRanges(text, node.end))
      return
    }
    // (a template's parts and a JSX text are tokens whose text can hold `//` or `/*`: only the trivia before and after them is read)
    for (const child of node.getChildren(file)) visit(child)
    if (node.kind === ts.SyntaxKind.SourceFile) add(ts.getLeadingCommentRanges(text, node.endOfFileToken.pos))
  }
  visit(file)
  return out.sort((a, b) => a.pos - b.pos)
}

/** The text of a module without its prose comments (see the header). */
export function stripComments(text, fileName = 'module.js') {
  const file = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const comments = commentsOf(file)
  // a run of line comments, each on a line of its own, that names a copyright is kept whole
  const keep = new Set()
  for (let i = 0; i < comments.length; i++) {
    const c = comments[i]
    if (keeps(text.slice(c.pos, c.end))) keep.add(i)
    if (c.kind !== ts.SyntaxKind.SingleLineCommentTrivia) continue
    let j = i
    while (j + 1 < comments.length && comments[j + 1].kind === ts.SyntaxKind.SingleLineCommentTrivia && /^\s*$/.test(text.slice(comments[j].end, comments[j + 1].pos)) && text.slice(comments[j].end, comments[j + 1].pos).split('\n').length === 2) j++
    if (j > i) {
      if (comments.slice(i, j + 1).some((r) => /copyright/i.test(text.slice(r.pos, r.end)))) for (let k = i; k <= j; k++) keep.add(k)
      i = j
    }
  }
  let out = ''
  let at = 0
  for (let i = 0; i < comments.length; i++) {
    if (keep.has(i)) continue
    const { pos, end } = comments[i]
    const lineStart = text.lastIndexOf('\n', pos - 1) + 1
    let lineEnd = text.indexOf('\n', end)
    if (lineEnd < 0) lineEnd = text.length
    const before = text.slice(Math.max(lineStart, at), pos)
    const after = text.slice(end, lineEnd)
    if (lineStart >= at && /^\s*$/.test(before) && /^\s*$/.test(after)) {
      // alone on its line(s): the line goes (the next comment of a run starts after the newline)
      out += text.slice(at, lineStart)
      at = Math.min(lineEnd + 1, text.length)
    } else if (/^\s*$/.test(after)) {
      // at the end of a line of code: the code stays, the newline follows it
      out += text.slice(at, pos).replace(/[ \t]+$/, '')
      at = end
    } else if (text.slice(pos, end).includes('\n')) {
      out += `${text.slice(at, pos)}\n`
      at = end
    } else {
      // (a space keeps two tokens apart, unless one is there already)
      const code = text.slice(at, pos)
      out += /\s$/.test(code) ? code : `${code} `
      at = end
      if (/\s$/.test(out)) while (text[at] === ' ' || text[at] === '\t') at++
    }
  }
  return out + text.slice(at)
}

/** The program a module holds, printed without comments: equal for two texts that differ in comments and layout only. */
function program(text, fileName) {
  const printer = ts.createPrinter({ removeComments: true })
  return printer.printFile(ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS))
}

function jsFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name)
    if (e.isDirectory()) return jsFiles(p)
    return e.name.endsWith('.js') ? [p] : []
  })
}

if (import.meta.url === `file://${process.argv[1]}`) {
  cli({ url: import.meta.url })
  const dist = join(process.cwd(), 'dist')
  if (!existsSync(dist)) {
    console.error(`[strip-dist-comments] ${process.cwd()} has no dist: run it from a package directory after its build`)
    process.exit(2)
  }
  let before = 0
  let after = 0
  const differ = []
  for (const f of jsFiles(dist)) {
    const text = readFileSync(f, 'utf8')
    const stripped = stripComments(text, f)
    if (program(stripped, f) !== program(text, f)) {
      differ.push(f)
      continue
    }
    before += text.length
    after += stripped.length
    if (stripped !== text) writeFileSync(f, stripped)
  }
  if (differ.length) {
    console.error(`[strip-dist-comments] the text without comments is not the same program: ${differ.join(', ')}`)
    process.exit(1)
  }
  console.log(`[strip-dist-comments] ${dist}: ${(before / 1024).toFixed(0)} kB -> ${(after / 1024).toFixed(0)} kB of JavaScript`)
}
