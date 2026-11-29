// Synced from Resnovas/.github templates/tools/dev/externals.mjs. Edit it there.
//
// Reference source under externals/ is one Git submodule per upstream
// repository, pinned to an exact commit. .gitmodules declares each one:
//
//   [submodule "typescript"]
//     path = externals/typescript
//     url = https://github.com/microsoft/TypeScript
//     update = none          required: a recursive clone never pulls the whole upstream
//     sparse = /src/         optional, repeatable: the only paths checked out
//
//   node tools/dev/externals.mjs sync [--dry-run]   fetch every submodule at its pin
//   node tools/dev/externals.mjs check              fail while one is missing or stale
//
// sync fetches only the pinned commit (depth 1) without file contents
// (blob:none), then checks out the sparse paths, so a monorepo costs only the
// directories agents read. `git submodule update` cannot do that in one step,
// which is why every externals/ submodule says update = none and setup runs
// sync instead. CI checkouts leave submodules out; check reports that and
// passes there, and fails on a developer's or an agent's checkout.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

// git config exits 1 when a key is absent; that is an empty answer, not an error.
const config = (root, args) => {
  try {
    return git(root, ['config', '-f', '.gitmodules', ...args])
  } catch (error) {
    if (error.status === 1) return ''
    throw error
  }
}

const isExternal = (path) => /(^|\/)externals\//.test(path)

/** Every submodule under an externals/ directory, as .gitmodules and the index declare it. */
export function listExternals(root) {
  if (!existsSync(join(root, '.gitmodules'))) return []
  return config(root, ['--get-regexp', '^submodule\\..*\\.path$'])
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const space = line.indexOf(' ')
      return { name: line.slice('submodule.'.length, space - '.path'.length), path: line.slice(space + 1) }
    })
    .filter(({ path }) => isExternal(path))
    .map(({ name, path }) => {
      const entry = git(root, ['ls-files', '--stage', '--', path])
      const [mode, pin] = entry.split(/\s+/)
      return {
        name,
        path,
        url: config(root, ['--get', `submodule.${name}.url`]),
        update: config(root, ['--get', `submodule.${name}.update`]),
        sparse: config(root, ['--get-all', `submodule.${name}.sparse`]).split('\n').filter(Boolean),
        pin: mode === '160000' ? pin : undefined,
      }
    })
}

const populated = (root, { path }) => existsSync(join(root, path, '.git'))

const head = (root, { path }) => {
  try {
    return git(resolve(root, path), ['rev-parse', 'HEAD'])
  } catch {
    return undefined
  }
}

const sparseOf = (root, { path }) => {
  const directory = resolve(root, path)
  if (git(directory, ['config', '--bool', '--default', 'false', 'core.sparseCheckout']) !== 'true') return []
  return git(directory, ['sparse-checkout', 'list']).split('\n').filter(Boolean)
}

const sameSparse = (root, external) => {
  const actual = sparseOf(root, external)
  return actual.length === external.sparse.length && external.sparse.every((pattern) => actual.includes(pattern))
}

/** What is wrong with each externals/ submodule; `ci` treats a missing checkout as expected. */
export function checkExternals(root, { ci = false } = {}) {
  const problems = []
  const notes = []
  for (const external of listExternals(root)) {
    const { name, path, url, update, pin } = external
    if (!pin) problems.push(`${path}: declared in .gitmodules but not committed as a submodule`)
    if (!url) problems.push(`${path}: submodule.${name}.url is missing`)
    if (update !== 'none') problems.push(`${path}: set submodule.${name}.update = none, so a recursive clone never pulls the whole upstream`)
    if (!pin) continue
    if (!populated(root, external)) {
      if (ci) notes.push(`${path}: not checked out (CI leaves externals out)`)
      else problems.push(`${path}: not checked out; run node --run setup`)
      continue
    }
    const current = head(root, external)
    if (current !== pin) problems.push(`${path}: at ${current?.slice(0, 12) ?? 'nothing'}, pinned to ${pin.slice(0, 12)}; run node --run setup`)
    else if (!sameSparse(root, external)) problems.push(`${path}: sparse paths differ from .gitmodules; run node --run setup`)
  }
  return { problems, notes }
}

/** Fetch and check out every externals/ submodule at its pin, with only its sparse paths. */
export function syncExternals(root, { dryRun = false } = {}) {
  const lines = []
  for (const external of listExternals(root)) {
    const { name, path, url, sparse, pin } = external
    if (!pin || !url) {
      lines.push(`${path}: skipped, not a committed submodule with a url`)
      continue
    }
    const directory = resolve(root, path)
    const present = populated(root, external)
    if (present && head(root, external) === pin && sameSparse(root, external)) {
      lines.push(`${path}: up to date at ${pin.slice(0, 12)}`)
      continue
    }
    if (!present && existsSync(directory) && readdirSync(directory).length > 0) {
      throw new Error(`${path} holds files but is not a checkout; move them away before setup replaces it with the pinned submodule.`)
    }
    if (dryRun) {
      lines.push(`${path}: would fetch ${pin.slice(0, 12)}${sparse.length ? ` (${sparse.join(' ')})` : ''}`)
      continue
    }
    git(root, ['submodule', 'init', '--', path])
    if (!present) {
      git(root, ['init', '--quiet', directory])
      git(directory, ['remote', 'add', 'origin', url])
      // A promisor remote lets checkout fetch only the blobs it needs.
      git(directory, ['config', 'remote.origin.promisor', 'true'])
      git(directory, ['config', 'remote.origin.partialclonefilter', 'blob:none'])
    }
    git(directory, ['fetch', '--quiet', '--depth', '1', '--filter=blob:none', 'origin', pin])
    if (sparse.length > 0) git(directory, ['sparse-checkout', 'set', '--no-cone', ...sparse])
    else if (sparseOf(root, external).length > 0) git(directory, ['sparse-checkout', 'disable'])
    git(directory, ['-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--detach', pin])
    if (!present) git(root, ['submodule', 'absorbgitdirs', '--', path])
    lines.push(`${path}: fetched ${pin.slice(0, 12)}${sparse.length ? ` (${sparse.join(' ')})` : ''} for ${name}`)
  }
  return lines
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const root = git(process.cwd(), ['rev-parse', '--show-toplevel'])
  const [command, flag] = process.argv.slice(2)
  if (command === 'sync') {
    for (const line of syncExternals(root, { dryRun: flag === '--dry-run' })) console.log(line)
  } else if (command === 'check') {
    const { problems, notes } = checkExternals(root, { ci: process.env['CI'] !== undefined })
    for (const note of notes) console.log(note)
    if (problems.length > 0) {
      console.error(`Reference source under externals/ is not ready:\n  ${problems.join('\n  ')}`)
      process.exit(1)
    }
    console.log('Reference source under externals/ is checked out at its pins.')
  } else {
    console.error('usage: node tools/dev/externals.mjs sync [--dry-run] | check')
    process.exit(2)
  }
}
