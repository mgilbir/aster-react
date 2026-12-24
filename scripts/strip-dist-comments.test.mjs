/**
 * The published `dist` JavaScript carries no prose comments (scripts/strip-dist-comments.mjs, run by each package's build), and keeps
 * the comments that are not prose: the third-party notices its sources carry and the annotations bundlers read. The `.d.ts` files keep
 * their TSDoc (they are the published documentation). Needs `pnpm build`.
 */
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from '@typescript/typescript6'
import { describe, expect, it } from 'vitest'
import { keeps, stripComments } from './strip-dist-comments.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGES = ['core', 'react', 'vl']

const filesOf = (dir, ext) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const p = join(dir, e.name)
  return e.isDirectory() ? filesOf(p, ext) : e.name.endsWith(ext) ? [p] : []
})
const srcOf = (pkg, distFile) => distFile.replace(`${join('packages', pkg, 'dist')}`, join('packages', pkg, 'src')).replace(/\.js$/, '')

/** Every comment of a module (from its tokens: a `//` in a string or a regular expression is not one). */
function comments(text) {
  const file = ts.createSourceFile('m.js', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const out = new Map()
  const visit = (node) => {
    if (node.kind >= ts.SyntaxKind.FirstToken && node.kind <= ts.SyntaxKind.LastToken) {
      for (const r of [...(ts.getLeadingCommentRanges(text, node.pos) ?? []), ...(ts.getTrailingCommentRanges(text, node.end) ?? [])]) out.set(r.pos, text.slice(r.pos, r.end))
      return
    }
    for (const c of node.getChildren(file)) visit(c)
  }
  visit(file)
  for (const r of ts.getLeadingCommentRanges(text, file.endOfFileToken.pos) ?? []) out.set(r.pos, text.slice(r.pos, r.end))
  return [...out.values()]
}

describe('stripComments', () => {
  it('removes prose comments and keeps the code as it was', () => {
    const src = [
      '/** A doc comment. */',
      'export function f(x) {',
      '  // a line comment',
      '  return /* inline */ x + 1 // trailing',
      '}',
      'const re = /a\\/\\/b/g // a regular expression with slashes',
      'const s = `// not a comment ${"/* nor this */"}`',
      'const t = "/* nor this */ // nor this"',
      'const u = 1/**/+2',
      '',
    ].join('\n')
    expect(stripComments(src)).toBe([
      'export function f(x) {',
      '  return x + 1',
      '}',
      'const re = /a\\/\\/b/g',
      'const s = `// not a comment ${"/* nor this */"}`',
      'const t = "/* nor this */ // nor this"',
      'const u = 1 +2',
      '',
    ].join('\n'))
  })

  it('keeps the line break of a comment that spans lines inside a statement (automatic semicolon insertion reads it)', () => {
    // (`return /*\n*/ x` returns undefined: the comment's line break ends the statement)
    const out = stripComments('function g(x) { return /* a\n b */ x }\n')
    expect(new Function(`${out}; return g(1)`)()).toBeUndefined()
    expect(out).toContain('return \n')
  })

  it('keeps notices, licence and preserve comments, and bundler annotations', () => {
    for (const c of ['/*! kept */', '/* @license MIT */', '/** @preserve */', '/* Copyright (c) 2013, Jason Davies. */', '/* @__PURE__ */', '/*#__PURE__*/', '/* @__NO_SIDE_EFFECTS__ */', '/* @vite-ignore */', '/* webpackIgnore: true */']) {
      expect(keeps(c), c).toBe(true)
      expect(stripComments(`export const a = ${c} f()\n`), c).toContain(c)
    }
    expect(keeps('/** what f does */')).toBe(false)
  })

  it('keeps a run of line comments one of which names a copyright, whole', () => {
    const src = '// A transcription of x (BSD-3-Clause,\n// Copyright 2016 someone): see THIRD_PARTY_NOTICES.md.\n\n// prose\nexport const a = 1\n'
    expect(stripComments(src)).toBe('// A transcription of x (BSD-3-Clause,\n// Copyright 2016 someone): see THIRD_PARTY_NOTICES.md.\n\nexport const a = 1\n')
  })
})

describe.each(PACKAGES)('packages/%s/dist', (pkg) => {
  const dist = join(ROOT, 'packages', pkg, 'dist')

  it('its JavaScript holds no comment but notices and bundler annotations', () => {
    // (what the build's strip leaves: stripping again changes nothing, and what is left is a notice or an annotation, or a line of
    // a run of line comments that names a copyright)
    const left = []
    for (const f of filesOf(dist, '.js')) {
      const text = readFileSync(f, 'utf8')
      expect(stripComments(text, f), `${f.slice(ROOT.length + 1)} still holds a comment the strip removes`).toBe(text)
      for (const c of comments(text)) if (!keeps(c)) left.push(c)
    }
    expect(left.every((c) => c.startsWith('//'))).toBe(true)
    expect(left.length).toBeLessThan(10)
  }, 120_000)

  it('every bundler annotation and third-party notice of the sources is in the JavaScript', () => {
    for (const f of filesOf(dist, '.js')) {
      let src
      for (const ext of ['.ts', '.tsx']) { try { src = readFileSync(srcOf(pkg, f) + ext, 'utf8') } catch { /* the other extension */ } }
      if (src === undefined) continue
      const out = readFileSync(f, 'utf8')
      // (each as many times as the source holds it: a module may hold the same annotation many times)
      const count = (list) => list.reduce((m, c) => m.set(c, (m.get(c) ?? 0) + 1), new Map())
      const have = count(comments(out))
      for (const [c, n] of count(comments(src).filter((c) => keeps(c)))) expect(have.get(c) ?? 0, `${f.slice(ROOT.length + 1)} lost ${c.slice(0, 60)}`).toBe(n)
    }
  }, 120_000)

  it('its declarations keep their documentation', () => {
    const dts = filesOf(dist, '.d.ts').map((f) => readFileSync(f, 'utf8')).join('\n')
    expect((dts.match(/\/\*\*/g) ?? []).length).toBeGreaterThan(pkg === 'react' ? 50 : 200)
  }, 60_000)
})

it('the licences the sources carry in their headers are in the published JavaScript (Esprima, d3-cloud)', () => {
  const parser = readFileSync(join(ROOT, 'packages/core/dist/expr-parser.js'), 'utf8')
  expect(parser).toContain('Copyright (C) 2013 Ariya Hidayat <ariya.hidayat@gmail.com>')
  expect(parser).toContain('Redistribution and use in source and binary forms, with or without')
  const cloud = readFileSync(join(ROOT, 'packages/core/dist/wordcloud.js'), 'utf8')
  expect(cloud).toContain('Copyright (c) 2013, Jason Davies.')
  expect(cloud).toContain('ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.')
})
