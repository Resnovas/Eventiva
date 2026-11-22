#!/usr/bin/env node
// Synced from Resnovas/.github templates/tools/ai-docs/docgen.mjs. Edit it
// there, not here: the next house sync overwrites local edits.
//
// Generates LLMS.md, the one file an AI agent reads to learn this repository,
// from the sources under ai-docs/src.
//
//   node tools/ai-docs/docgen.mjs           write LLMS.md
//   node tools/ai-docs/docgen.mjs --check   exit 1 if LLMS.md is out of date
//
// Why generate it rather than write it by hand: the guidance lives beside
// real examples, as ordinary .ts files the repository's type check compiles,
// so an example that stops compiling fails the build instead of quietly
// teaching an agent an API that no longer exists. One assembled file lets an
// agent read everything in a single pass, and the --check mode in CI stops it
// drifting from its sources. This follows the pattern Effect uses for its own
// LLMS.md; Effect's generator is unpublished, so this is a small
// reimplementation in plain Node, with no dependencies and no TypeScript
// needed to run it.
//
// Conventions:
//
// - A section is a directory under ai-docs/src with an index.md.
// - Numeric prefixes (05_, 10_) order the sections and the examples. 00 to 09
//   belong to the house sections synced from Resnovas/.github; a repository
//   numbers its own from 10.
// - Examples are .ts files beside a section's index.md.
// - An example's title comes from a leading JSDoc block with @title; the rest
//   of that block, other tags aside, becomes the text above the code. Without
//   one, the file name is the title. Block comments before it without a
//   @title, such as the licence header every example carries, are left out.
// - A fixtures directory holds supporting code for the examples and is never
//   rendered, whether it sits under ai-docs/src or inside a section.
// - The house:managed and house:local marker lines of a synced index.md are
//   left out of LLMS.md; the text around them is kept.
//
// The title of LLMS.md is the `name` in package.json, or the repository's
// directory name when there is no package.json.

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const SRC = join(ROOT, 'ai-docs', 'src')
const OUT = join(ROOT, 'LLMS.md')

// Files are read with LF endings whatever the checkout used, so the output is
// the same on every platform.
/**
 * Read a UTF-8 file and normalize CRLF line endings to LF.
 *
 * @param {string} path - Absolute path to the source file.
 * @returns {string} File contents using LF line endings only.
 */
const read = (path) => readFileSync(path, 'utf8').replace(/\r\n/g, '\n')
// Reads a file, or null when it does not exist: read first, no exists check to race.
/**
 * Read a normalized UTF-8 file or return `null` when it does not exist.
 *
 * @param {string} path - Absolute path to the file to read.
 * @returns {string | null} Normalized file text, or `null` when `ENOENT` occurs.
 */
const readIfExists = (path) => {
  try {
    return read(path)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

/**
 * Print a prefixed error message to stderr and terminate the process with exit code 1.
 *
 * @param {string} message - Human-readable diagnostic describing the generation or check failure.
 * @returns {never} Does not return because the process exits immediately.
 */
const fail = (message) => {
  console.error(`ai-docs: ${message}`)
  process.exit(1)
}

/**
 * Strip a leading numeric ordering prefix such as `05_` or `10_` from a file or section name.
 *
 * @param {string} name - File or directory name that may start with digits and an underscore.
 * @returns {string} The name without its leading numeric prefix.
 */
const unprefixed = (name) => name.replace(/^\d+_/, '')

/**
 * Resolve the document heading from `package.json` `name` or fall back to the repository directory name.
 *
 * @returns {string} Non-empty title string for the generated `LLMS.md` heading.
 */
const title = () => {
  const manifest = join(ROOT, 'package.json')
  const text = readIfExists(manifest)
  if (text !== null) {
    const name = JSON.parse(text).name
    if (typeof name === 'string' && name.trim() !== '') return name.trim()
  }
  return basename(ROOT)
}

const marker = /^\s*<!--\s*house:(?:managed:begin|managed:end|local)(?![\w:-]).*-->\s*$/
/**
 * Remove house sync HTML comment markers from markdown prose while preserving surrounding lines.
 *
 * @param {string} text - Raw markdown text read from a section `index.md`.
 * @returns {string} Markdown text with `house:managed` and `house:local` marker lines removed.
 */
const withoutMarkers = (text) =>
  text
    .split('\n')
    .filter(
      /**
       * Exclude lines matching a house sync HTML marker comment.
       *
       * @param {string} line - One line from a section `index.md` file.
       * @returns {boolean} Whether the line should remain in the rendered markdown.
       */
      (line) => !marker.test(line),
    )
    .join('\n')

// Splits an example into its title, the text above the code and the code. The
// JSDoc header is not repeated in the code block, because the reader has just
// seen it as the heading and the text above it.
/**
 * Extract the heading, prose description, and runnable TypeScript body from an example file.
 *
 * @param {string} source - Full UTF-8 TypeScript example source with LF endings.
 * @param {string} fallback - Default heading used when no `@title` JSDoc tag is present.
 * @returns {{ title: string, description: string, body: string }} Parsed heading, prose above the fence, and code body.
 */
const splitExample = (source, fallback) => {
  // Leading block comments without a @title are licence headers, whichever
  // opener they use (the house header starts with /** @file), so they go.
  let code = source
  for (let comment; (comment = /^\/\*[\s\S]*?\*\/\s*/.exec(code)) !== null && !comment[0].includes('@title'); ) {
    code = code.slice(comment[0].length)
  }
  const match = /^\/\*\*([\s\S]*?)\*\/\n/.exec(code)
  if (match === null) return { title: fallback, description: '', body: code.trim() }

  const lines = match[1]
    .split('\n')
    .map(
      /**
       * Strip the leading JSDoc asterisk gutter and trailing spaces from one comment line.
       *
       * @param {string} line - Raw line inside the example's leading JSDoc block.
       * @returns {string} Cleaned comment line ready for `@title` and prose extraction.
       */
      (line) => line.replace(/^\s*\*\s?/, '').trimEnd(),
    )
  let heading = fallback
  const description = []
  for (const line of lines) {
    const tag = /^@title\s+(.*)$/.exec(line)
    if (tag !== null) heading = tag[1].trim()
    else if (!line.startsWith('@')) description.push(line)
  }
  return {
    title: heading,
    description: description.join('\n').trim(),
    body: code.slice(match[0].length).trim(),
  }
}

/**
 * Test whether a filesystem path exists and points to a directory without throwing on missing entries.
 *
 * @param {string} path - Absolute filesystem path to inspect.
 * @returns {boolean} Whether the path exists and is a directory.
 */
const isDirectory = (path) => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true

// Orders by the numeric prefix (so 100_ follows 20_), then by name.
/**
 * Parse the leading numeric sort prefix from a section or example name.
 *
 * @param {string} name - Directory or file name to inspect.
 * @returns {number} Parsed integer prefix, or `Infinity` when unprefixed.
 */
const prefix = (name) => {
  const match = /^(\d+)_/.exec(name)
  return match === null ? Number.POSITIVE_INFINITY : Number(match[1])
}
/**
 * Compare two section or example names numerically by prefix, breaking ties lexicographically.
 *
 * @param {string} a - First entry name to compare.
 * @param {string} b - Second entry name to compare.
 * @returns {number} Negative when `a` precedes `b`, positive when `b` precedes `a`, or `0` when equal.
 */
const byPrefix = (a, b) => prefix(a) - prefix(b) || (a < b ? -1 : a > b ? 1 : 0)

// Collapses runs of blank lines in prose only; example code is kept exactly.
/**
 * Normalize prose spacing by collapsing three or more consecutive newlines into a single blank line.
 *
 * @param {string} text - Markdown prose block to normalize.
 * @returns {string} Trimmed markdown with excess blank lines collapsed.
 */
const prose = (text) => text.replace(/\n{3,}/g, '\n\n').trim()

// A fence longer than any run of backticks in the code, so none closes it early.
/**
 * Build a Markdown backtick fence longer than any consecutive backtick run inside the snippet.
 *
 * @param {string} code - Example source code to wrap inside a fenced block.
 * @returns {string} Backtick delimiter string of at least three characters.
 */
const fence = (code) =>
  '`'.repeat(
    Math.max(
      3,
      ...(code.match(/`+/g) ?? []).map(
        /**
         * Compute the minimum fence length needed to safely wrap one backtick run.
         *
         * @param {string} run - Consecutive backtick sequence found inside the code snippet.
         * @returns {number} Length of the run plus one additional backtick.
         */
        (run) => run.length + 1,
      ),
    ),
  )

/**
 * Assemble the complete `LLMS.md` document from all ordered sections and TypeScript examples under `ai-docs/src`.
 *
 * @returns {{ content: string, sections: number, examples: number }} Generated markdown text and section/example counts.
 */
const generate = () => {
  if (!isDirectory(SRC)) fail('no ai-docs/src directory')

  const sections = readdirSync(SRC, { withFileTypes: true })
    .filter(
      /**
       * Select immediate section subdirectories under `ai-docs/src`, excluding shared `fixtures`.
       *
       * @param {import('node:fs').Dirent} entry - Direct child entry inside `ai-docs/src`.
       * @returns {boolean} Whether the entry is a renderable section directory.
       */
      (entry) => entry.isDirectory() && entry.name !== 'fixtures',
    )
    .map(
      /**
       * Extract the directory name from each matched section entry.
       *
       * @param {import('node:fs').Dirent} entry - Verified section directory entry.
       * @returns {string} Section folder name used for ordering and path construction.
       */
      (entry) => entry.name,
    )
    .sort(byPrefix)
  if (sections.length === 0) fail('no sections under ai-docs/src')

  const parts = [
    '<!--',
    '  Generated from ai-docs/src by tools/ai-docs/docgen.mjs. Do not edit by hand:',
    '  edit the sources and run `node tools/ai-docs/docgen.mjs`.',
    '-->',
    '',
    `# ${title()} for agents`,
    '',
    'Guidance for an AI agent working on or with this repository, assembled into one',
    'file so it can be read in a single pass. Each example is a real file under',
    '`ai-docs/src`, kept compiling by the repository type check. The people-facing',
    'documentation covers the same ground in plain words; see the README.',
    '',
  ]
  let examples = 0

  for (const section of sections) {
    const dir = join(SRC, section)
    const index = join(dir, 'index.md')
    if (!existsSync(index)) fail(`ai-docs/src/${section} has no index.md`)
    parts.push('---', '', prose(withoutMarkers(read(index))), '')

    const files = readdirSync(dir, { withFileTypes: true })
      .filter(
        /**
         * Select immediate TypeScript example files inside a section directory.
         *
         * @param {import('node:fs').Dirent} entry - Directory entry inside one section folder.
         * @returns {boolean} Whether the entry is a regular `.ts` file.
         */
        (entry) => entry.isFile() && entry.name.endsWith('.ts'),
      )
      .map(
        /**
         * Extract the file name from each matched TypeScript example entry.
         *
         * @param {import('node:fs').Dirent} entry - Verified TypeScript file entry.
         * @returns {string} Example file name used for ordering and reading.
         */
        (entry) => entry.name,
      )
      .sort(byPrefix)
    for (const file of files) {
      const example = splitExample(read(join(dir, file)), unprefixed(file).replace(/\.ts$/, ''))
      examples += 1
      parts.push(`### ${example.title}`, '')
      if (example.description !== '') parts.push(prose(example.description), '')
      const marks = fence(example.body)
      parts.push(`${marks}ts`, example.body, marks, '')
    }
  }

  return {
    content: `${parts.join('\n').trim()}\n`,
    sections: sections.length,
    examples,
  }
}

const { content, sections, examples } = generate()
if (process.argv.includes('--check')) {
  const current = readIfExists(OUT)
  if (current !== content) {
    fail(`LLMS.md is ${current === null ? 'missing' : 'out of date'}: run node tools/ai-docs/docgen.mjs and commit the result`)
  }
  console.log('LLMS.md is up to date.')
} else {
  writeFileSync(OUT, content)
  console.log(`LLMS.md written from ${sections} section(s) and ${examples} example(s).`)
}
