#!/usr/bin/env node
// Synced from Resnovas/.github templates/tools/dev/surfaces.mjs. Edit it there,
// not here: the next house sync overwrites local edits.
//
// Keeps the one-click surfaces that editors and agent apps cannot read from
// the repository in step with it (house standard project-dev-surfaces).
//
//   node tools/dev/surfaces.mjs sync      write the agent commands and MCP configs
//   node tools/dev/surfaces.mjs check     exit 1 if either is out of date
//   node tools/dev/surfaces.mjs install   link .claude/skills, register actions and prompts in Orca and
//                                         OpenChamber, and fetch externals/ submodules (tools/dev/externals.mjs)
//   node tools/dev/surfaces.mjs install --dry-run
//
// `.agents/surfaces.jsonc` (JSON with comments) lists the actions: the synced
// `house` list and the repository's own `actions`. Each runs a package script
// through `node --run`, or a `command`. `agents` get a button per prompt.
// `.agents/prompts/<id>.md` holds each prompt once, the house ones synced and
// the repository's own beside them; `sync` writes it to `.claude/commands` and
// `.cursor/commands`, which this tool owns outright.
//
// `.agents/mcp.jsonc` (JSON with comments) lists the MCP servers: the synced
// `house` servers and the repository's own `servers`. `sync` writes them to
// each host's config, which this tool also owns outright, since those formats
// cannot carry the house:managed markers. Secrets stay in the environment:
// every host gets a reference to the variable, never its value.
//
// Orca keeps quick commands, and OpenChamber keeps project actions, in
// per-user settings rather than in the repository, so `install` writes them
// there for this checkout. It only touches entries whose id starts with the
// repository's name, so it never removes anything added by hand. It reads Orca's
// runtime token from Orca's own metadata file at run time and never stores it.

import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { installPreCommit } from './pre-commit.mjs'
import { checkExternals, syncExternals } from './externals.mjs'




const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
// JSON with comments and trailing commas, as editors write it. Strings are
// copied whole, so a `//` inside one is kept.
const parseJsonc = (text) => {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === '"') {
      let end = i + 1
      while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1
      out += text.slice(i, end + 1)
      i = end
    } else if (char === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
      out += '\n'
    } else out += char
  }
  return JSON.parse(out.replace(/,(\s*[\]}])/g, '$1'))
}

const [command, ...flags] = process.argv.slice(2)
const dryRun = flags.includes('--dry-run')

// Sources that moved to .jsonc, so editors read their comments as valid.
// The house sync adds the new file beside the old one; `sync` keeps the
// repository's own lines from the old file, moves them into the new one and
// deletes the old one, and `check` reports it until then.
const renamedSources = [['.agents/surfaces.json', '.agents/surfaces.jsonc']]

// Reads a file, or returns null when it does not exist. Reading straight away,
// rather than testing existsSync first, leaves no window for the file to change
// between the test and the read.
const readIfExists = (path, encoding = 'utf8') => {
  try {
    return readFileSync(path, encoding)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

const splitManaged = (text) => {
  const lines = text.split('\n')
  const at = (name) => lines.findIndex((line) => new RegExp(`^\\s*//\\s*house:managed:${name}(?![\\w:-])`).test(line))
  const begin = at('begin')
  const end = at('end')
  return begin === -1 || end < begin ? null : { before: lines.slice(0, begin), block: lines.slice(begin, end + 1), after: lines.slice(end + 1) }
}

const migrateSources = (write) => {
  const stale = []
  for (const [legacy, current] of renamedSources) {
    const legacyPath = join(root, legacy)
    if (!existsSync(legacyPath)) continue
    stale.push(legacy)
    if (!write) continue
    const currentPath = join(root, current)
    let next = readFileSync(legacyPath, 'utf8')
    const existing = readIfExists(currentPath)
    if (existing !== null) {
      const fresh = splitManaged(existing)
      const kept = splitManaged(next)
      if (fresh === null || kept === null) throw new Error(`Move the local entries from ${legacy} into ${current} by hand, then delete ${legacy}.`)
      next = [...fresh.before, ...fresh.block, ...kept.after].join('\n')
    }
    writeFileSync(currentPath, next)
    rmSync(legacyPath)
  }
  return stale
}

const migrated = command === 'sync' ? migrateSources(true) : []
const sourcePath = (current) => {
  const renamed = renamedSources.find(([, name]) => name === current)
  return renamed !== undefined && !existsSync(join(root, current)) && existsSync(join(root, renamed[0])) ? renamed[0] : current
}

const manifest = parseJsonc(readFileSync(join(root, sourcePath('.agents/surfaces.jsonc')), 'utf8'))
const actions = [...(manifest.house ?? []), ...(manifest.actions ?? [])]
// Every entry this tool writes starts with the repository's name, so it only
// ever replaces or removes its own.
const prefix = `${manifest.repository.split('/').pop()}:`
const commandOf = (action) => action.command ?? `node --run ${action.script}`
const agentNames = {
  claude: 'Claude',
  codex: 'Codex',
  gemini: 'Gemini',
  cursor: 'Cursor',
}

// --- Prompts -----------------------------------------------------------------

const readPrompts = () => {
  const directory = join(root, '.agents/prompts')
  return readdirSync(directory)
    .filter((file) => file.endsWith('.md'))
    .sort()
    .map((file) => {
      const text = readFileSync(join(directory, file), 'utf8')
      const match = /^---\n([\s\S]*?)\n---\n+([\s\S]*)$/.exec(text)
      if (match === null) throw new Error(`.agents/prompts/${file} has no frontmatter.`)
      const fields = new Map(
        (match[1] ?? '').split('\n').flatMap((line) => {
          const colon = line.indexOf(':')
          return colon === -1 ? [] : [[line.slice(0, colon).trim(), line.slice(colon + 1).trim()]]
        }),
      )
      const id = file.slice(0, -'.md'.length)
      return {
        id,
        label: fields.get('label') ?? id,
        description: fields.get('description') ?? '',
        argumentHint: fields.get('argument-hint'),
        body: (match[2] ?? '').trimEnd() + '\n',
      }
    })
}

const frontmatter = (fields) => {
  const lines = fields.flatMap(([key, value]) => (value === undefined || value === '' ? [] : [`${key}: ${value}`]))
  return lines.length === 0 ? '' : `---\n${lines.join('\n')}\n---\n\n`
}

// Each agent command directory maps a prompt to that tool's file format.
const targets = [
  {
    directory: '.claude/commands',
    render: (prompt) =>
      frontmatter([
        ['description', prompt.description],
        ['argument-hint', prompt.argumentHint],
      ]) + prompt.body,
  },
  { directory: '.cursor/commands', render: (prompt) => prompt.body },
]

// Command directories the house no longer writes. `sync` deletes what this
// tool left in them, and `check` reports it until then.
const retired = ['.opencode/commands']

// Returns the files that differ from what the prompts produce.
const syncPrompts = (write) => {
  const prompts = readPrompts()
  const stale = []
  for (const target of targets) {
    const directory = join(root, target.directory)
    const wanted = new Map(prompts.map((prompt) => [`${prompt.id}.md`, target.render(prompt)]))
    const present = existsSync(directory) ? readdirSync(directory).filter((file) => file.endsWith('.md')) : []
    for (const file of present) {
      if (wanted.has(file)) continue
      stale.push(`${target.directory}/${file}`)
      if (write) rmSync(join(directory, file))
    }
    for (const [file, content] of wanted) {
      const path = join(directory, file)
      if (readIfExists(path) === content) continue
      stale.push(`${target.directory}/${file}`)
      if (write) {
        mkdirSync(directory, { recursive: true })
        writeFileSync(path, content)
      }
    }
  }
  for (const retiredDirectory of retired) {
    const directory = join(root, retiredDirectory)
    if (!existsSync(directory)) continue
    for (const file of readdirSync(directory).filter((file) => file.endsWith('.md'))) {
      stale.push(`${retiredDirectory}/${file}`)
      if (write) rmSync(join(directory, file))
    }
    if (write && readdirSync(directory).length === 0) {
      rmSync(directory, { recursive: true })
      const parent = dirname(directory)
      if (readdirSync(parent).length === 0) rmSync(parent, { recursive: true })
    }
  }
  return stale
}

// --- Skills ------------------------------------------------------------------

// `.agents/skills/<name>/` holds each skill once, the house ones synced and
// the repository's own beside them. `sync` resets `.claude/skills`, which
// this tool owns outright, to one link per skill, exactly as a fresh install
// leaves it: `.claude/skills/<name>` -> `../../.agents/skills/<name>`. Claude
// Code then reads the same files as every other host, and no second copy can
// drift. Windows gets a directory junction, which needs no symlink privilege.

const skillTargets = ['.claude/skills']

// What a skill's host entry must point at, in the form `symlinkSync` writes.
const skillLink = (name) =>
  process.platform === 'win32' ? join(root, '.agents/skills', name) : `../../.agents/skills/${name}`

// The link an entry holds, or null for anything that is not a link.
const linkOf = (path) => {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : null
  } catch {
    return null
  }
}

// Returns the host entries that differ from the fresh-install layout.
const syncSkills = (write) => {
  const source = join(root, '.agents/skills')
  const names = existsSync(source)
    ? readdirSync(source, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(join(source, entry.name, 'SKILL.md')))
      .map((entry) => entry.name)
      .sort()
    : []
  const stale = []
  for (const target of skillTargets) {
    const directory = join(root, target)
    // A copied file or folder from an older sync, or a link to a removed skill, goes.
    const present = existsSync(directory) ? readdirSync(directory).sort() : []
    for (const entry of present) {
      if (names.includes(entry) && linkOf(join(directory, entry)) !== null) continue
      stale.push(`${target}/${entry}`)
      if (write) rmSync(join(directory, entry), { recursive: true, force: true })
    }
    for (const name of names) {
      const path = join(directory, name)
      const want = skillLink(name)
      const have = linkOf(path)
      if (have !== null && resolve(directory, have) === resolve(directory, want)) continue
      if (!stale.includes(`${target}/${name}`)) stale.push(`${target}/${name}`)
      if (write) {
        mkdirSync(directory, { recursive: true })
        rmSync(path, { recursive: true, force: true })
        symlinkSync(want, path, process.platform === 'win32' ? 'junction' : 'dir')
      }
    }
    if (write && names.length === 0 && existsSync(directory) && readdirSync(directory).length === 0) rmSync(directory, { recursive: true })
  }
  return stale
}

// --- MCP servers -------------------------------------------------------------

const readServers = () => {
  const path = join(root, '.agents/mcp.jsonc')
  if (!existsSync(path)) return null
  const source = parseJsonc(readFileSync(path, 'utf8'))
  const house = source.house ?? {}
  const local = source.servers ?? {}
  const clash = Object.keys(local).filter((name) => name in house)
  if (clash.length > 0) throw new Error(`.agents/mcp.jsonc: local servers reuse house names: ${clash.join(', ')}`)
  return Object.entries({ ...house, ...local })
}

const generatedNotice = 'Generated from .agents/mcp.jsonc by tools/dev/surfaces.mjs sync. Edit that file, not this one.'

// A stdio argument naming a file in the repository, for hosts that do not
// start servers in the workspace folder.
const inWorkspace = (arg) => (existsSync(join(root, arg)) ? `\${workspaceFolder}/${arg}` : arg)

// Claude Code, Cursor and VS Code share a JSON shape with small differences:
// the top-level key, how a variable is referenced, and whether `type` is set.
const jsonConfig = ({ key, variable, typed, workspaceArgs }) => (servers) => {
  const out = {}
  for (const [name, server] of servers) {
    if (server.url !== undefined) {
      out[name] = {
        ...(typed ? { type: 'http' } : {}),
        url: server.url,
        ...(server.bearerEnv === undefined ? {} : { headers: { Authorization: `Bearer ${variable(server.bearerEnv)}` } }),
      }
    } else {
      out[name] = {
        ...(typed ? { type: 'stdio' } : {}),
        command: server.command,
        args: (server.args ?? []).map(workspaceArgs ? inWorkspace : (arg) => arg),
        ...(server.envPassthrough === undefined
          ? {}
          : { env: Object.fromEntries(server.envPassthrough.map((name) => [name, variable(name)])) }),
      }
    }
  }
  return `${JSON.stringify({ [key]: out }, null, 2)}\n`
}

const tomlString = (value) => JSON.stringify(value)
const tomlKey = (key) => (/^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key))

// Codex reads MCP servers from a trusted project's .codex/config.toml. It
// forwards named variables to a stdio server and reads a bearer token from a
// variable itself, so neither needs interpolation. The file also holds the
// project's other Codex settings, so sync owns only the block between the
// markers, written last because TOML keys after a table belong to it.
const codexBegin = `# house:mcp:begin - ${generatedNotice}`
const codexEnd = '# house:mcp:end'
const codexConfig = (servers) => {
  const lines = [codexBegin]
  for (const [name, server] of servers) {
    lines.push('', `[mcp_servers.${tomlKey(name)}]`)
    if (server.url !== undefined) {
      lines.push(`url = ${tomlString(server.url)}`)
      if (server.bearerEnv !== undefined) lines.push(`bearer_token_env_var = ${tomlString(server.bearerEnv)}`)
    } else {
      lines.push(`command = ${tomlString(server.command)}`)
      lines.push(`args = [${(server.args ?? []).map(tomlString).join(', ')}]`)
      if (server.envPassthrough !== undefined) lines.push(`env_vars = [${server.envPassthrough.map(tomlString).join(', ')}]`)
    }
  }
  lines.push(codexEnd)
  return `${lines.join('\n')}\n`
}

// Keeps everything outside the managed block. A file this tool wrote whole,
// before the markers, is replaced; any other file gets the block appended.
const mergeCodexConfig = (existing, block) => {
  if (existing === null || existing.startsWith(`# ${generatedNotice}`)) return block
  const begin = existing.indexOf(codexBegin)
  const end = existing.indexOf(codexEnd)
  if (begin !== -1 && end > begin) return existing.slice(0, begin) + block + existing.slice(end + codexEnd.length + 1)
  return `${existing.trimEnd()}\n\n${block}`
}

const mcpTargets = [
  // Claude Code fails to load the file over an unset variable without a default.
  { path: '.mcp.json', render: jsonConfig({ key: 'mcpServers', variable: (name) => `\${${name}:-}`, typed: true }) },
  { path: '.cursor/mcp.json', render: jsonConfig({ key: 'mcpServers', variable: (name) => `\${env:${name}}`, workspaceArgs: true }) },
  { path: '.vscode/mcp.json', render: jsonConfig({ key: 'servers', variable: (name) => `\${env:${name}}`, typed: true, workspaceArgs: true }) },
  { path: '.codex/config.toml', render: codexConfig, merge: mergeCodexConfig },
]

// Returns the files that differ from what .agents/mcp.jsonc produces.
const syncServers = (write) => {
  const servers = readServers()
  if (servers === null) return []
  const stale = []
  for (const target of mcpTargets) {
    const path = join(root, target.path)
    const existing = readIfExists(path)
    const rendered = target.render(servers)
    const content = target.merge === undefined ? rendered : target.merge(existing, rendered)
    if (existing === content) continue
    stale.push(target.path)
    if (write) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, content)
    }
  }
  return stale
}

// --- Orca ----------------------------------------------------------------------



const orcaUserData = () => {
  if (process.env.ORCA_USER_DATA_PATH) return process.env.ORCA_USER_DATA_PATH
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'orca')
  if (process.platform === 'win32') return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'orca')
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'orca')
}

const orcaCall = (metadata, method, params) =>
  new Promise((resolve, reject) => {
    const transport = metadata.transports.find((entry) => entry.kind === 'unix' || entry.kind === 'named-pipe')
    if (transport === undefined) {
      reject(new Error('Orca exposes no local socket.'))
      return
    }
    const id = randomUUID()
    const socket = createConnection(transport.endpoint)
    let buffer = ''
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`Orca did not answer ${method}.`))
    }, 15_000)
    socket.setEncoding('utf8')
    socket.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    socket.on('data', (chunk) => {
      buffer += chunk
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
        if (line === '') continue
        const frame = JSON.parse(line)
        if (frame.id !== id) continue
        clearTimeout(timer)
        socket.end()
        if (frame.ok === false) reject(new Error(`Orca rejected ${method}: ${JSON.stringify(frame.error)}`))
        else resolve(frame.result)
        return
      }
    })
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ id, authToken: metadata.authToken, method, params })}\n`)
    })
  })

const mainCheckout = () => {
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: root,
    encoding: 'utf8',
  }).trim()
  return dirname(common)
}

const samePath = (left, right) => {
  const normalise = (path) => path.replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32'
    ? normalise(left).toLowerCase() === normalise(right).toLowerCase()
    : normalise(left) === normalise(right)
}

const installOrca = async (prompts) => {
  const metadataPath = join(orcaUserData(), 'orca-runtime.json')
  if (!existsSync(metadataPath)) return 'Orca: not installed or never started, skipped.'
  const metadata = JSON.parse(readFileSync(metadataPath, 'utf8'))
  let repos
  try {
    repos = (await orcaCall(metadata, 'repo.list', null)).repos
  } catch {
    return 'Orca: not running, skipped. Start Orca and run this again.'
  }
  const checkout = mainCheckout()
  const repo = repos.find((entry) => samePath(entry.path, checkout) || samePath(entry.path, root))
  if (repo === undefined) return `Orca: ${checkout} is not added to Orca, skipped. Add it, then run this again.`

  const scope = { type: 'repo', repoId: repo.id }
  const wanted = [
    ...actions.map((action) => ({
      id: `${prefix}${action.id}`,
      label: action.label,
      action: 'terminal-command',
      command: commandOf(action),
      appendEnter: true,
      scope,
    })),
    // Orca launches a prompt as-is, so prompts that need arguments stay in the editors.
    ...prompts
      .filter((prompt) => !prompt.body.includes('$ARGUMENTS'))
      .flatMap((prompt) =>
        manifest.agents.map((agent) => ({
          id: `${prefix}prompt:${prompt.id}:${agent}`,
          label: `${prompt.label} (${agentNames[agent] ?? agent})`,
          action: 'agent-prompt',
          agent,
          prompt: prompt.body.trimEnd(),
          scope,
        })),
      ),
  ]
  const existing = (await orcaCall(metadata, 'settings.getTerminalQuickCommands', null)).terminalQuickCommands
  const ours = (entry) => entry.id.startsWith(prefix) && entry.scope?.repoId === repo.id
  const removed = existing.filter((entry) => ours(entry) && !wanted.some((want) => want.id === entry.id))
  const others = existing.filter((entry) => !ours(entry)).length
  if (others + wanted.length > 40) {
    return `Orca: holds at most 40 quick commands and ${others} belong to other repos or were added by hand, so ${wanted.length} more do not fit. Nothing changed.`
  }
  if (!dryRun) {
    for (const entry of removed) {
      await orcaCall(metadata, 'settings.updateTerminalQuickCommands', { mutation: { type: 'delete', id: entry.id } })
    }
    for (const entry of wanted) {
      await orcaCall(metadata, 'settings.updateTerminalQuickCommands', { mutation: { type: 'upsert', command: entry } })
    }
  }
  return `Orca: ${wanted.length} quick commands for ${checkout}${removed.length > 0 ? `, ${removed.length} removed` : ''}.`
}

// --- OpenChamber -------------------------------------------------------------

const installOpenChamber = () => {
  const directory = join(homedir(), '.config', 'openchamber')
  if (!existsSync(directory)) return 'OpenChamber: not installed, skipped.'
  const checkouts = [...new Set([root, mainCheckout()].map((path) => path.replace(/\\/g, '/').replace(/\/+$/, '')))]
  for (const checkout of checkouts) {
    // OpenChamber names a project's settings file after its path.
    const file = join(directory, 'projects', `path_${Buffer.from(checkout, 'utf8').toString('base64url')}.json`)
    const text = readIfExists(file)
    const current = text === null ? {} : JSON.parse(text)
    const kept = (Array.isArray(current.projectActions) ? current.projectActions : []).filter((entry) => !entry.id.startsWith(prefix))
    const projectActions = actions.map((action) => ({
      id: `${prefix}${action.id}`,
      name: action.label,
      command: commandOf(action),
      ...(action.url === undefined ? {} : { autoOpenUrl: true, openUrl: action.url }),
    }))
    const primary = actions.find((action) => action.primary === true)
    const next = {
      ...current,
      ...(current.version === undefined ? { version: 1 } : {}),
      projectActions: [...kept, ...projectActions],
      ...(primary !== undefined && current.projectActionsPrimaryId === undefined
        ? { projectActionsPrimaryId: `${prefix}${primary.id}` }
        : {}),
      projectPath: checkout,
    }
    if (!dryRun) {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`)
    }
  }
  return `OpenChamber: ${actions.length} project actions for ${checkouts.join(' and ')}.`
}

// --- Commit hook -------------------------------------------------------------

// The commit-msg hook runs tools/dev/commit-check.mjs, so a commit that breaks
// the house commit rules never exists. Installed into this checkout's hooks
// directory (a worktree has its own); a hook someone wrote by hand is left
// alone and reported.
const HOOK_MARKER = '# house:commit-check'
const commitHook = `#!/bin/sh\n${HOOK_MARKER} - installed by tools/dev/surfaces.mjs install. Runs the house commit rules; see tools/dev/commit-check.mjs.\nexec node "$(git rev-parse --show-toplevel)/tools/dev/commit-check.mjs" "$1"\n`

const installCommitHook = () => {
  if (!existsSync(join(root, 'tools/dev/commit-check.mjs'))) return 'Commit hook: tools/dev/commit-check.mjs is missing, nothing installed.'
  let hooks
  try {
    hooks = execFileSync('git', ['rev-parse', '--git-path', 'hooks'], { cwd: root, encoding: 'utf8' }).trim()
  } catch {
    return 'Commit hook: not a git checkout, nothing installed.'
  }
  const path = resolve(root, hooks, 'commit-msg')
  const current = readIfExists(path)
  if (current !== null) {
    if (current === commitHook) return 'Commit hook: already installed.'
    if (!current.includes(HOOK_MARKER)) return `Commit hook: ${hooks}/commit-msg exists and is not the house hook; add "node tools/dev/commit-check.mjs \\"$1\\"" to it yourself.`
  }
  if (!dryRun) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, commitHook)
    chmodSync(path, 0o755)
  }
  return `Commit hook: ${dryRun ? 'would install' : 'installed'} ${hooks}/commit-msg.`
}

// The hook is per checkout, so a fresh clone has none until setup runs. On a
// developer's or an agent's machine, check says so; CI never commits and has
// no hook to install.
const missingCommitHook = () => {
  if (process.env['CI'] !== undefined) return []
  try {
    const hooks = execFileSync('git', ['rev-parse', '--git-path', 'hooks'], { cwd: root, encoding: 'utf8' }).trim()
    const path = resolve(root, hooks, 'commit-msg')
    const current = readIfExists(path)
    return current !== null && current.includes(HOOK_MARKER) ? [] : [`${hooks}/commit-msg (run node --run setup)`]
  } catch {
    return []
  }
}

// project-dev-surfaces: a project with a package.json ships one idempotent
// scripts/agent-setup that every surface calls, and a machine-only
// AGENT-SETUP.md for cloud agents. check names what is missing.
const missingProjectSurfaces = () =>
  existsSync(join(root, 'package.json'))
    ? ['scripts/agent-setup', 'AGENT-SETUP.md'].filter((file) => !existsSync(join(root, file)))
    : []

// --- Commands ----------------------------------------------------------------

if (command === 'sync' || command === 'check') {
  const stale = [
    ...(command === 'sync' ? migrated : migrateSources(false)),
    ...syncPrompts(command === 'sync'),
    ...syncSkills(command === 'sync'),
    ...syncServers(command === 'sync'),
  ]
  const missingHook = command === 'check' ? missingCommitHook() : []
  const missingSurfaces = command === 'check' ? missingProjectSurfaces() : []
  // Reference source is part of the workspace: setup fetches it, and check
  // fails while it is missing or stale, except on CI, which leaves it out.
  const externals = command === 'check' ? checkExternals(root, { ci: process.env['CI'] !== undefined }) : { problems: [], notes: [] }
  for (const note of externals.notes) console.log(note)
  if (command === 'check' && (stale.length > 0 || missingHook.length > 0 || missingSurfaces.length > 0 || externals.problems.length > 0)) {
    if (stale.length > 0)
      console.error(
        `Agent commands, skills or MCP configs are out of date with .agents (run node tools/dev/surfaces.mjs sync):\n  ${stale.join('\n  ')}`,
      )
    if (missingHook.length > 0) console.error(`The house commit hook is not installed in this checkout:\n  ${missingHook.join('\n  ')}`)
    if (missingSurfaces.length > 0)
      console.error(
        `The project setup files every project ships are missing (house standard project-dev-surfaces):\n  ${missingSurfaces.join('\n  ')}`,
      )
    if (externals.problems.length > 0) console.error(`Reference source under externals/ is not ready:\n  ${externals.problems.join('\n  ')}`)
    process.exit(1)
  }
  console.log(
    stale.length === 0
      ? 'Agent commands, skills and MCP configs are up to date.'
      : `Updated ${stale.length} agent command, skill and MCP config files.`,
  )
} else if (command === 'install') {
  // A fresh install links every skill into .claude/skills; the other host outputs stay a sync decision.
  const relinked = syncSkills(!dryRun)
  if (relinked.length > 0) console.log(`Skills: ${dryRun ? 'would link' : 'linked'} ${relinked.length} .claude/skills entries to .agents/skills; commit them.`)
  if (
    migrateSources(false).length > 0 ||
    syncPrompts(false).length > 0 ||
    (dryRun && relinked.length > 0) ||
    syncServers(false).length > 0
  ) {
    console.warn('Agent commands, skills or MCP configs are out of date; run node tools/dev/surfaces.mjs sync.')
  }
  const prompts = readPrompts()
  console.log(installCommitHook())
  for (const line of syncExternals(root, { dryRun })) console.log(`Externals: ${line}`)
  // A sync cannot invent a repository's staged affected-test selection or move CI work into commits.
  const packagePath = join(root, 'package.json')
  const scripts = existsSync(packagePath) ? JSON.parse(readFileSync(packagePath, 'utf8')).scripts : {}
  if (manifest.preCommit !== undefined || (scripts?.['verify:static'] && scripts?.['test:affected'])) console.log(installPreCommit(root, dryRun, manifest.preCommit))
  console.log(await installOrca(prompts))
  console.log(installOpenChamber())
  if (dryRun) console.log('Dry run: nothing was written.')
} else {
  console.error('usage: node tools/dev/surfaces.mjs sync | check | install [--dry-run]')
  process.exit(2)
}
