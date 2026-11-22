#!/usr/bin/env node
// Synced from Resnovas/.github templates/tools/license/check-headers.mjs. Edit
// it there, not here: the next house sync overwrites local edits.
//
// Checks that every source file starts with the licence header in
// tools/license/header.txt, identical except for its @file line and the year,
// which is always the current year (house standard coding-preferences,
// references/licensing.md).
//
//   node tools/license/check-headers.mjs          report files without the header, or with an old year
//   node tools/license/check-headers.mjs --fix    add or correct the header
//
// Skipped: generated and vendored directories, .d.ts files, and files synced
// from the house (a "Synced from Resnovas/.github" line near the top), which
// carry no header because the sync would overwrite one. A repository lists
// further paths to skip in tools/license/ignore, one regular expression a line,
// matched against the path from the repository root.
//
// Runs on any Node and needs no dependencies and no build step.

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SOURCE = /\.(ts|mts|cts|js|mjs|cjs|tsx|jsx)$/
// Generated or vendored: a top-level directory, a nested build directory, or a typing.
const GENERATED_ROOT = /^(?:graphify-out|node_modules|dist|externals|coverage|test-output|out-tsc|release|tmp|\.nx)\//
const GENERATED_NESTED = /\/(?:dist|node_modules|coverage|test-output|out-tsc)\//
const TYPING = /\.d\.ts$/
/**
 * Decide whether a repository-relative path belongs to generated, vendored, or declaration output.
 *
 * @param {string} file - Repository-relative path using forward slashes.
 * @returns {boolean} Whether the file should be excluded from licence header checks.
 */
const generated = (file) => GENERATED_ROOT.test(file) || GENERATED_NESTED.test(file) || TYPING.test(file)
const SYNCED = /Synced from Resnovas\/\.github/
// A header already present, possibly for another file name or year.
const EXISTING = /^\/\*\*\r?\n \* @file [^\n]*\n[\s\S]*?DELETING THIS NOTICE AUTOMATICALLY VOIDS YOUR LICENSE\.\r?\n \*\/\r?\n?/
const IGNORED_DIRECTORIES = new Set(['.git', '.nx', 'node_modules', 'dist', 'release', 'coverage', 'out-tsc', 'test-output', 'tmp', 'externals', 'graphify-out'])

/**
 * The header a file must start with.
 *
 * @since 0.0.1
 * @param {string} template - The contents of header.txt.
 * @param {string} file - The path from the repository root.
 * @param {string} year - The current year.
 * @returns {string} The rendered licence header block for the target file and year.
 * @example
 * const header = headerFor(template, 'tools/example.mjs', '2026')
 */
export const headerFor = (template, file, year) => template.trimEnd().replace('__FILE__', file).replace('__YEAR__', year)

/**
 * Checks, and with fix rewrites, the source files under root.
 *
 * @since 0.0.1
 * @param {string} root - The repository root.
 * @param {{ fix?: boolean, year?: string, files?: string[] }} [options] - Configuration controlling header rewriting, target year, and candidate file list.
 * @returns {{ checked: number, wrong: string[] }} The files without the current header.
 * @example
 * const report = checkHeaders(process.cwd(), { fix: false })
 */
export const checkHeaders = (root, { fix = false, year = String(new Date().getFullYear()), files } = {}) => {
  const template = readFileSync(join(root, 'tools/license/header.txt'), 'utf8')
  const ignore = join(root, 'tools/license/ignore')
  const extra = existsSync(ignore)
    ? readFileSync(ignore, 'utf8')
        .split('\n')
        .map(
          /**
           * Trim surrounding whitespace from one line of the ignore file.
           *
           * @param {string} line - Raw line read from `tools/license/ignore`.
           * @returns {string} The trimmed pattern or comment line.
           */
          (line) => line.trim(),
        )
        .filter(
          /**
           * Discard blank lines and `#`-prefixed comments from the ignore rules.
           *
           * @param {string} line - Trimmed line from `tools/license/ignore`.
           * @returns {boolean} Whether the line contains an active regular expression pattern.
           */
          (line) => line !== '' && !line.startsWith('#'),
        )
        .map(
          /**
           * Compile one ignore-file line into a regular expression matched against relative paths.
           *
           * @param {string} line - Non-empty ignore pattern string.
           * @returns {RegExp} Compiled regular expression for path exclusion.
           */
          (line) => new RegExp(line),
        )
    : []
  /**
   * Check whether a candidate path matches generated exclusions or custom ignore patterns.
   *
   * @param {string} file - Repository-relative path to evaluate.
   * @returns {boolean} Whether the file must be skipped by the licence check.
   */
  const skip = (file) => generated(file) || extra.some(
    /**
     * Test whether one custom ignore pattern matches the candidate file path.
     *
     * @param {RegExp} pattern - Compiled regular expression from `tools/license/ignore`.
     * @returns {boolean} Whether the pattern matches `file`.
     */
    (pattern) => pattern.test(file),
  )
  const candidates = (files ?? listFiles(root)).filter(
    /**
     * Retain only non-skipped source files that require licence header verification.
     *
     * @param {string} file - Repository-relative candidate path.
     * @returns {boolean} Whether the file is a source file that is not excluded.
     */
    (file) => SOURCE.test(file) && !skip(file),
  )
  const wrong = []
  let checked = 0
  for (const file of candidates) {
    // A deleted file stays in the index until committed, so a missing one is skipped, not read.
    const text = readIfExists(join(root, file))
    if (text === null) continue
    const shebang = text.startsWith('#!') ? text.slice(0, text.indexOf('\n') + 1) : ''
    const body = text.slice(shebang.length)
    if (SYNCED.test(body.split('\n').slice(0, 6).join('\n'))) continue
    checked += 1
    const header = headerFor(template, file, year)
    if (body.replaceAll('\r\n', '\n').startsWith(`${header}\n`)) continue
    wrong.push(file)
    if (fix) {
      const rest = body.replace(EXISTING, '').replace(/^\n+/, '')
      writeFileSync(join(root, file), `${shebang}${header}\n\n${rest}`)
    }
  }
  return { checked, wrong }
}

// Walks the tree when there is no git checkout, skipping what git would ignore.
/**
 * Read a UTF-8 file from disk or return `null` when it does not exist.
 *
 * @param {string} path - Absolute path to the file to read.
 * @returns {string | null} File contents, or `null` when the file is missing (`ENOENT`).
 */
const readIfExists = (path) => {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

/**
 * Recursively list repository-relative file paths while skipping ignored directories.
 *
 * @param {string} root - Absolute path to the repository root.
 * @param {string} directory - Relative subdirectory currently being traversed, or `''` at root.
 * @returns {string[]} Repository-relative file paths found under `directory`.
 */
const walk = (root, directory) =>
  readdirSync(join(root, directory), { withFileTypes: true }).flatMap(
    /**
     * Expand subdirectories recursively and collect regular files as relative paths.
     *
     * @param {import('node:fs').Dirent} entry - Directory entry inside the current folder.
     * @returns {string[]} Relative file paths yielded by this entry.
     */
    (entry) => {
      const path = directory === '' ? entry.name : `${directory}/${entry.name}`
      if (entry.isDirectory()) return IGNORED_DIRECTORIES.has(entry.name) ? [] : walk(root, path)
      return entry.isFile() ? [path] : []
    },
  )

/**
 * List tracked and unignored repository files via `git ls-files`, falling back to a directory walk.
 *
 * @param {string} root - Absolute path to the repository root.
 * @returns {string[]} Repository-relative file paths to inspect.
 */
const listFiles = (root) => {
  try {
    return execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).split('\n')
  } catch {
    return walk(root, '')
  }
}

/**
 * Execute the licence header CLI against the repository root and report status to stdout or stderr.
 *
 * @returns {number} Exit status code (`0` on success or `--fix`, `1` when headers are missing or outdated).
 */
const main = () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
  const fix = process.argv.includes('--fix')
  const { checked, wrong } = checkHeaders(root, { fix })
  if (fix) {
    console.log(`Headers written to ${wrong.length} file(s).`)
    return 0
  }
  if (wrong.length > 0) {
    console.error(`Missing or outdated licence header (run: node tools/license/check-headers.mjs --fix):\n  ${wrong.join('\n  ')}`)
    return 1
  }
  console.log(`All ${checked} source files carry the licence header for ${new Date().getFullYear()}.`)
  return 0
}

if (process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  process.exit(main())
}
