#!/usr/bin/env node
// Synced from Resnovas/.github templates/tools/dev/surfaces.mjs. Edit it there,
// not here: the next house sync overwrites local edits.
//
// Keeps the one-click surfaces that editors and agent apps cannot read from
// the repository in step with it (house standard project-dev-surfaces).
//
//   node tools/dev/surfaces.mjs sync      write the agent commands and MCP configs
//   node tools/dev/surfaces.mjs check     exit 1 if either is out of date
//   node tools/dev/surfaces.mjs install   register actions and prompts in Orca and OpenChamber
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
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'




const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
// JSON with comments and trailing commas, as editors write it. Strings are
// copied whole, so a `//` inside one is kept.
/**
 * Strip single-line comments and trailing commas from JSONC text and parse the resulting JSON document.
 *
 * @param {string} text - Raw JSONC source text containing optional `//` comments and trailing commas.
 * @returns {any} Parsed JavaScript value produced by `JSON.parse`.
 */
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
/**
 * Read a file synchronously, returning `null` if the path does not exist on disk.
 *
 * @param {string} path - Filesystem path to read.
 * @param {BufferEncoding | null} [encoding='utf8'] - Character encoding for string output, or `null` to read a raw Buffer.
 * @returns {string | Buffer | null} File contents in the requested format, or `null` on ENOENT.
 */
const readIfExists = (path, encoding = 'utf8') => {
  try {
    return readFileSync(path, encoding)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

// The permission bits of a file, or null when it does not exist.
/**
 * Inspect the POSIX permission bits of a file, returning `null` when the file is absent.
 *
 * @param {string} path - Filesystem path to stat.
 * @returns {number | null} Lower nine permission bits (`mode & 0o777`), or `null` on ENOENT.
 */
const modeOf = (path) => {
  try {
    return statSync(path).mode & 0o777
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

/**
 * Partition text around the `house:managed:begin` and `house:managed:end` comment markers.
 *
 * @param {string} text - Full file text to split into unmanaged and managed line slices.
 * @returns {{ before: string[], block: string[], after: string[] } | null} Line slices before, inside and after the markers, or `null` if either marker is missing or out of order.
 */
const splitManaged = (text) => {
  const lines = text.split('\n')
  /**
   * Locate the line index of a named `house:managed:<name>` comment marker.
   *
   * @param {string} name - Marker suffix such as `begin` or `end`.
   * @returns {number} Zero-based index of the matching marker line, or `-1` when not found.
   */
  const at = (name) =>
    lines.findIndex(
      /**
       * Check whether a line contains the requested `house:managed` comment marker.
       *
       * @param {string} line - One line from the file being inspected.
       * @returns {boolean} True when the line is the target managed marker comment.
       */
      (line) => new RegExp(`^\\s*//\\s*house:managed:${name}(?![\\w:-])`).test(line),
    )
  const begin = at('begin')
  const end = at('end')
  return begin === -1 || end < begin ? null : { before: lines.slice(0, begin), block: lines.slice(begin, end + 1), after: lines.slice(end + 1) }
}

/**
 * Find legacy source manifest paths and optionally merge their local entries into the current `.jsonc` replacements.
 *
 * @param {boolean} write - Whether to write merged files and delete legacy paths rather than only reporting them.
 * @returns {string[]} Repository-relative legacy paths that still existed on disk.
 */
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
/**
 * Resolve a manifest path, falling back to its legacy filename when the renamed file has not yet been migrated.
 *
 * @param {string} current - Canonical repository-relative manifest path to look up.
 * @returns {string} Legacy path when the canonical file is absent and the legacy path exists, otherwise the canonical path.
 */
const sourcePath = (current) => {
  const renamed = renamedSources.find(
    /**
     * Match a legacy-to-current rename pair against the requested canonical path.
     *
     * @param {string[]} root0 - Tuple of `[legacyPath, currentPath]`.
     * @param {string} root0.1 - Canonical path in the rename mapping.
     * @returns {boolean} True when the pair targets the requested canonical path.
     */
    ([, name]) => name === current,
  )
  return renamed !== undefined && !existsSync(join(root, current)) && existsSync(join(root, renamed[0])) ? renamed[0] : current
}

const manifest = parseJsonc(readFileSync(join(root, sourcePath('.agents/surfaces.jsonc')), 'utf8'))
const actions = [...(manifest.house ?? []), ...(manifest.actions ?? [])]
// Every entry this tool writes starts with the repository's name, so it only
// ever replaces or removes its own.
const prefix = `${manifest.repository.split('/').pop()}:`
/**
 * Build the shell command string executed for a manifest action entry.
 *
 * @param {{ command?: string, script?: string }} action - Surface action definition from `.agents/surfaces.jsonc`.
 * @returns {string} Explicit shell command when provided, otherwise `node --run <script>`.
 */
const commandOf = (action) => action.command ?? `node --run ${action.script}`
const agentNames = {
  claude: 'Claude',
  codex: 'Codex',
  gemini: 'Gemini',
  cursor: 'Cursor',
}

// --- Prompts -----------------------------------------------------------------

/**
 * Load and parse all Markdown prompt files from `.agents/prompts` in sorted filename order.
 *
 * @returns {Array<{ id: string, label: string, description: string, argumentHint: string | undefined, body: string }>} Parsed prompt descriptors with frontmatter fields and normalized body text.
 */
const readPrompts = () => {
  const directory = join(root, '.agents/prompts')
  return readdirSync(directory)
    .filter(
      /**
       * Keep only Markdown prompt files from the prompts directory listing.
       *
       * @param {string} file - Entry filename inside `.agents/prompts`.
       * @returns {boolean} True when the filename ends with `.md`.
       */
      (file) => file.endsWith('.md'),
    )
    .sort()
    .map(
      /**
       * Parse frontmatter metadata and Markdown body from a single prompt file.
       *
       * @param {string} file - Markdown filename inside `.agents/prompts`.
       * @returns {{ id: string, label: string, description: string, argumentHint: string | undefined, body: string }} Structured prompt record derived from the file contents.
       */
      (file) => {
        const text = readFileSync(join(directory, file), 'utf8')
        const match = /^---\n([\s\S]*?)\n---\n+([\s\S]*)$/.exec(text)
        if (match === null) throw new Error(`.agents/prompts/${file} has no frontmatter.`)
        const fields = new Map(
          (match[1] ?? '').split('\n').flatMap(
            /**
             * Parse a single YAML-like `key: value` frontmatter line into a key-value pair.
             *
             * @param {string} line - Raw line from the prompt frontmatter block.
             * @returns {Array<[string, string]>} One trimmed `[key, value]` pair, or an empty array if no colon is present.
             */
            (line) => {
              const colon = line.indexOf(':')
              return colon === -1 ? [] : [[line.slice(0, colon).trim(), line.slice(colon + 1).trim()]]
            },
          ),
        )
        const id = file.slice(0, -'.md'.length)
        return {
          id,
          label: fields.get('label') ?? id,
          description: fields.get('description') ?? '',
          argumentHint: fields.get('argument-hint'),
          body: (match[2] ?? '').trimEnd() + '\n',
        }
      },
    )
}

/**
 * Serialize non-empty `[key, value]` metadata entries into a YAML frontmatter header block.
 *
 * @param {Array<[string, string | undefined]>} fields - Ordered frontmatter key-value pairs to format.
 * @returns {string} Delimited frontmatter block followed by a blank line, or an empty string when no values are present.
 */
const frontmatter = (fields) => {
  const lines = fields.flatMap(
    /**
     * Format one frontmatter entry when its value is present and non-empty.
     *
     * @param {[string, string | undefined]} root0 - Frontmatter entry tuple of `[key, value]`.
     * @param {string} root0.0 - Frontmatter field name.
     * @param {string | undefined} root0.1 - Optional frontmatter field value.
     * @returns {string[]} Single `key: value` line, or an empty array when the value is blank or undefined.
     */
    ([key, value]) => (value === undefined || value === '' ? [] : [`${key}: ${value}`]),
  )
  return lines.length === 0 ? '' : `---\n${lines.join('\n')}\n---\n\n`
}

// Each agent command directory maps a prompt to that tool's file format.
const targets = [
  {
    directory: '.claude/commands',
    /**
     * Render a prompt with Claude Code frontmatter fields prepended to its body.
     *
     * @param {{ description: string, argumentHint: string | undefined, body: string }} prompt - Parsed prompt descriptor.
     * @returns {string} Markdown command file content for `.claude/commands`.
     */
    render: (prompt) =>
      frontmatter([
        ['description', prompt.description],
        ['argument-hint', prompt.argumentHint],
      ]) + prompt.body,
  },
  { directory: '.cursor/commands', render: /**
                                            * Render a prompt as raw Markdown body text for Cursor commands.
                                            *
                                            * @param {{ body: string }} prompt - Parsed prompt descriptor.
                                            * @returns {string} Prompt body text without frontmatter for `.cursor/commands`.
                                            */ (prompt) => prompt.body },
]

// Command directories the house no longer writes. `sync` deletes what this
// tool left in them, and `check` reports it until then.
const retired = ['.opencode/commands']

// Returns the files that differ from what the prompts produce.
/**
 * Compare rendered prompt command files against disk across active and retired target directories, optionally updating them.
 *
 * @param {boolean} write - Whether to write missing or changed files and delete stale or retired command files.
 * @returns {string[]} Repository-relative paths of command files that differed from the rendered prompt definitions.
 */
const syncPrompts = (write) => {
  const prompts = readPrompts()
  const stale = []
  for (const target of targets) {
    const directory = join(root, target.directory)
    const wanted = new Map(
      prompts.map(
        /**
         * Map a parsed prompt to its target command filename and rendered file contents.
         *
         * @param {{ id: string, description: string, argumentHint: string | undefined, body: string }} prompt - Parsed prompt descriptor.
         * @returns {[string, string]} Tuple of `<id>.md` filename and rendered Markdown content.
         */
        (prompt) => [`${prompt.id}.md`, target.render(prompt)],
      ),
    )
    const present = existsSync(directory) ? readdirSync(directory).filter(
      /**
       * Select existing Markdown command files in an active command target directory.
       *
       * @param {string} file - Filename found in the command target directory.
       * @returns {boolean} True when the filename ends with `.md`.
       */
      (file) => file.endsWith('.md'),
    ) : []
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
    for (
      const file of readdirSync(directory).filter(
        /**
         * Select leftover Markdown command files inside a retired command directory.
         *
         * @param {string} file - Filename found inside the retired directory.
         * @returns {boolean} True when the filename ends with `.md`.
         */
        (file) => file.endsWith('.md'),
      )
    ) {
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
// the repository's own beside them; `sync` mirrors the whole directory to
// `.claude/skills`, which this tool owns outright, so Claude Code reads the
// same files as every other host.

// Every file under a directory, as paths relative to it, in a stable order.
/**
 * Recursively list all files beneath a directory as POSIX-style relative paths in deterministic locale order.
 *
 * @param {string} directory - Absolute directory path to traverse.
 * @param {string} [prefix=''] - Accumulated relative path prefix for nested recursion calls.
 * @returns {string[]} Sorted relative file paths under the given directory.
 */
const listFiles = (directory, prefix = '') =>
  readdirSync(directory, { withFileTypes: true })
    .sort(
      /**
       * Order directory entries lexicographically by filename for deterministic traversal.
       *
       * @param {import('node:fs').Dirent} a - First directory entry to compare.
       * @param {import('node:fs').Dirent} b - Second directory entry to compare.
       * @returns {number} Negative, zero or positive locale comparison order between entry names.
       */
      (a, b) => a.name.localeCompare(b.name),
    )
    .flatMap(
      /**
       * Expand subdirectories recursively or emit the prefixed relative path for regular files.
       *
       * @param {import('node:fs').Dirent} entry - Single directory entry within the traversed directory.
       * @returns {string[]} Relative file paths discovered at or beneath this entry.
       */
      (entry) =>
        entry.isDirectory()
          ? listFiles(join(directory, entry.name), `${prefix}${entry.name}/`)
          : [`${prefix}${entry.name}`],
    )

// Removes a directory once it is empty, and its empty parents up to `stop`.
/**
 * Remove an empty directory and recursively prune empty ancestor directories until reaching a stop boundary.
 *
 * @param {string} directory - Deepest directory path to inspect for emptiness.
 * @param {string} stop - Ancestor directory path that must not be deleted.
 */
const pruneEmpty = (directory, stop) => {
  let current = directory
  while (current !== stop && existsSync(current) && readdirSync(current).length === 0) {
    rmSync(current, { recursive: true })
    current = dirname(current)
  }
}

const skillTargets = ['.claude/skills']

// Returns the files that differ from the skills in .agents/skills.
/**
 * Compare mirrored skill target directories against `.agents/skills` for content and permission drift, optionally syncing them.
 *
 * @param {boolean} write - Whether to copy updated files, preserve modes and remove stale target files.
 * @returns {string[]} Repository-relative paths of mirrored skill files that differed from `.agents/skills`.
 */
const syncSkills = (write) => {
  const source = join(root, '.agents/skills')
  const files = existsSync(source) ? listFiles(source) : []
  const stale = []
  for (const target of skillTargets) {
    const directory = join(root, target)
    const present = existsSync(directory) ? listFiles(directory) : []
    for (const file of present) {
      if (files.includes(file)) continue
      stale.push(`${target}/${file}`)
      if (write) {
        rmSync(join(directory, file))
        pruneEmpty(dirname(join(directory, file)), root)
      }
    }
    for (const file of files) {
      const from = join(source, file)
      const to = join(directory, file)
      const content = readFileSync(from)
      const mode = statSync(from).mode & 0o777
      const existing = readIfExists(to, null)
      if (existing !== null && existing.equals(content) && modeOf(to) === mode) continue
      stale.push(`${target}/${file}`)
      if (write) {
        mkdirSync(dirname(to), { recursive: true })
        writeFileSync(to, content)
        chmodSync(to, mode)
      }
    }
  }
  return stale
}

// --- MCP servers -------------------------------------------------------------

/**
 * Load and merge house and repository-local MCP server definitions from `.agents/mcp.jsonc`.
 *
 * @returns {Array<[string, Record<string, any>]> | null} Merged `[name, server]` entries, or `null` when `.agents/mcp.jsonc` does not exist.
 */
const readServers = () => {
  const path = join(root, '.agents/mcp.jsonc')
  if (!existsSync(path)) return null
  const source = parseJsonc(readFileSync(path, 'utf8'))
  const house = source.house ?? {}
  const local = source.servers ?? {}
  const clash = Object.keys(local).filter(
    /**
     * Detect local MCP server names that collide with synced house server names.
     *
     * @param {string} name - Local server key declared under `servers`.
     * @returns {boolean} True when the same key also exists in `house`.
     */
    (name) => name in house,
  )
  if (clash.length > 0) throw new Error(`.agents/mcp.jsonc: local servers reuse house names: ${clash.join(', ')}`)
  return Object.entries({ ...house, ...local })
}

const generatedNotice = 'Generated from .agents/mcp.jsonc by tools/dev/surfaces.mjs sync. Edit that file, not this one.'

// A stdio argument naming a file in the repository, for hosts that do not
// start servers in the workspace folder.
/**
 * Prefix a stdio argument with `${workspaceFolder}/` when it resolves to an existing path in the repository.
 *
 * @param {string} arg - Command-line argument configured for a stdio MCP server.
 * @returns {string} Workspace-qualified path when the argument exists under the repository root, otherwise the original argument.
 */
const inWorkspace = (arg) => (existsSync(join(root, arg)) ? `\${workspaceFolder}/${arg}` : arg)

// Claude Code, Cursor and VS Code share a JSON shape with small differences:
// the top-level key, how a variable is referenced, and whether `type` is set.
/**
 * Build a JSON MCP configuration renderer tailored to a specific host's schema and environment variable syntax.
 *
 * @param {{ key: string, variable: (name: string) => string, typed?: boolean, workspaceArgs?: boolean }} root0 - Host formatting options for the generated JSON file.
 * @param {string} root0.key - Top-level JSON property name holding the server map.
 * @param {(name: string) => string} root0.variable - Formatter turning an environment variable name into the host's placeholder syntax.
 * @param {boolean} [root0.typed] - Whether to include explicit `type: 'http'` or `type: 'stdio'` fields on server entries.
 * @param {boolean} [root0.workspaceArgs] - Whether to prefix repository-relative stdio arguments with `${workspaceFolder}/`.
 * @returns {(servers: Array<[string, Record<string, any>]>) => string} Renderer function that serializes MCP servers into formatted JSON.
 */
const jsonConfig = ({ key, variable, typed, workspaceArgs }) =>
  /**
   * Serialize merged MCP server definitions into a formatted JSON string for the configured host.
   *
   * @param {Array<[string, Record<string, any>]>} servers - Ordered `[name, config]` server entries from `.agents/mcp.jsonc`.
   * @returns {string} Pretty-printed JSON configuration ending with a trailing newline.
   */
  (servers) => {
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
          args: (server.args ?? []).map(
            /**
             * Pass a stdio server argument through unchanged when workspace qualification is disabled.
             *
             * @param {string} arg - Raw command-line argument string.
             * @returns {string} Unmodified argument string.
             */
            workspaceArgs ? inWorkspace : (arg) => arg,
          ),
          ...(server.envPassthrough === undefined
            ? {}
            : { env: Object.fromEntries(server.envPassthrough.map(
                /**
                 * Pair an environment variable name with its host-specific variable reference string.
                 *
                 * @param {string} name - Environment variable name to forward to the server.
                 * @returns {[string, string]} Tuple of variable name and interpolated host reference.
                 */
                (name) => [name, variable(name)],
              )) }),
        }
      }
    }
    return `${JSON.stringify({ [key]: out }, null, 2)}\n`
  }

/**
 * Encode a string value as a double-quoted TOML basic string literal.
 *
 * @param {string} value - Raw string value to quote for TOML output.
 * @returns {string} Escaped double-quoted TOML string literal.
 */
const tomlString = (value) => JSON.stringify(value)
/**
 * Format a TOML table key as a bare key when safe, or as a quoted TOML string otherwise.
 *
 * @param {string} key - Server identifier used as a TOML subtable key.
 * @returns {string} Bare TOML key or quoted string literal.
 */
const tomlKey = (key) => (/^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key))

// Codex reads MCP servers from a trusted project's .codex/config.toml. It
// forwards named variables to a stdio server and reads a bearer token from a
// variable itself, so neither needs interpolation. The file also holds the
// project's other Codex settings, so sync owns only the block between the
// markers, written last because TOML keys after a table belong to it.
const codexBegin = `# house:mcp:begin - ${generatedNotice}`
const codexEnd = '# house:mcp:end'
/**
 * Render the managed TOML block declaring all MCP servers for `.codex/config.toml`.
 *
 * @param {Array<[string, Record<string, any>]>} servers - Ordered `[name, config]` server entries from `.agents/mcp.jsonc`.
 * @returns {string} Marker-delimited TOML configuration block ending with a trailing newline.
 */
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
/**
 * Splice or append the managed Codex MCP block into an existing `.codex/config.toml` file without disturbing other settings.
 *
 * @param {string | null} existing - Current file contents on disk, or `null` if the file does not exist yet.
 * @param {string} block - Newly rendered marker-delimited MCP TOML block.
 * @returns {string} Complete `.codex/config.toml` contents with the managed block updated in place or appended.
 */
const mergeCodexConfig = (existing, block) => {
  if (existing === null || existing.startsWith(`# ${generatedNotice}`)) return block
  const begin = existing.indexOf(codexBegin)
  const end = existing.indexOf(codexEnd)
  if (begin !== -1 && end > begin) return existing.slice(0, begin) + block + existing.slice(end + codexEnd.length + 1)
  return `${existing.trimEnd()}\n\n${block}`
}

const mcpTargets = [
  // Claude Code fails to load the file over an unset variable without a default.
  { path: '.mcp.json', render: jsonConfig({ key: 'mcpServers', variable: /**
                                                                          * Format an environment variable reference with an empty fallback for Claude Code `.mcp.json`.
                                                                          *
                                                                          * @param {string} name - Environment variable name.
                                                                          * @returns {string} Shell-style variable placeholder with empty default (`${NAME:-}`).
                                                                          */ (name) => `\${${name}:-}`, typed: true }) },
  { path: '.cursor/mcp.json', render: jsonConfig({ key: 'mcpServers', variable: /**
                                                                                 * Format an environment variable reference using Cursor's `${env:NAME}` syntax.
                                                                                 *
                                                                                 * @param {string} name - Environment variable name.
                                                                                 * @returns {string} Cursor environment variable placeholder string.
                                                                                 */ (name) => `\${env:${name}}`, workspaceArgs: true }) },
  { path: '.vscode/mcp.json', render: jsonConfig({ key: 'servers', variable: /**
                                                                              * Format an environment variable reference using VS Code's `${env:NAME}` syntax.
                                                                              *
                                                                              * @param {string} name - Environment variable name.
                                                                              * @returns {string} VS Code environment variable placeholder string.
                                                                              */ (name) => `\${env:${name}}`, typed: true, workspaceArgs: true }) },
  { path: '.codex/config.toml', render: codexConfig, merge: mergeCodexConfig },
]

// Returns the files that differ from what .agents/mcp.jsonc produces.
/**
 * Compare generated host MCP configuration files against disk across all configured targets, optionally writing updates.
 *
 * @param {boolean} write - Whether to write out-of-date host MCP config files to disk.
 * @returns {string[]} Repository-relative paths of MCP config files that differed from `.agents/mcp.jsonc`.
 */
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



/**
 * Resolve the platform-specific directory where Orca stores its runtime metadata file.
 *
 * @returns {string} Absolute path to the Orca user data directory for the current host platform.
 */
const orcaUserData = () => {
  if (process.env.ORCA_USER_DATA_PATH) return process.env.ORCA_USER_DATA_PATH
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'orca')
  if (process.platform === 'win32') return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'orca')
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'orca')
}

/**
 * Send one authenticated JSON-line RPC request to the local Orca socket and resolve with its result payload.
 *
 * @param {{ authToken: string, transports: Array<{ kind: string, endpoint: string }> }} metadata - Runtime discovery payload loaded from `orca-runtime.json`.
 * @param {string} method - RPC method name exposed by the Orca daemon.
 * @param {any} params - JSON-serializable parameters payload for the RPC call.
 * @returns {Promise<any>} Promise resolving to the RPC `result` field or rejecting on socket error, timeout or daemon rejection.
 */
const orcaCall = (metadata, method, params) =>
  new Promise(
    /**
     * Open a local IPC socket connection to Orca, send the RPC frame and settle the promise on reply or error.
     *
     * @param {(value: any) => void} resolve - Promise fulfillment callback invoked with the RPC response result.
     * @param {(reason: unknown) => void} reject - Promise rejection callback invoked on transport or protocol errors.
     */
    (resolve, reject) => {
      const transport = metadata.transports.find(
        /**
         * Select a local Unix domain socket or Windows named pipe transport advertised by Orca.
         *
         * @param {{ kind: string, endpoint: string }} entry - Transport descriptor from Orca runtime metadata.
         * @returns {boolean} True when the transport uses a local Unix socket or named pipe.
         */
        (entry) => entry.kind === 'unix' || entry.kind === 'named-pipe',
      )
      if (transport === undefined) {
        reject(new Error('Orca exposes no local socket.'))
        return
      }
      const id = randomUUID()
      const socket = createConnection(transport.endpoint)
      let buffer = ''
      const timer = setTimeout(
        /**
         * Abort the socket connection and reject the RPC promise if Orca does not respond within fifteen seconds.
         */
        () => {
          socket.destroy()
          reject(new Error(`Orca did not answer ${method}.`))
        },
        15_000,
      )
      socket.setEncoding('utf8')
      socket.once(
        'error',
        /**
         * Cancel the timeout timer and reject the RPC promise when the socket emits an I/O error.
         *
         * @param {Error} error - Underlying socket connection or read/write error.
         */
        (error) => {
          clearTimeout(timer)
          reject(error)
        },
      )
      socket.on(
        'data',
        /**
         * Buffer incoming UTF-8 chunks, split newline-delimited JSON frames and settle the promise for the matching request id.
         *
         * @param {string} chunk - UTF-8 text chunk received from the Orca IPC socket.
         */
        (chunk) => {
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
        },
      )
      socket.on(
        'connect',
        /**
         * Write the authenticated newline-delimited JSON RPC frame once the IPC socket connects.
         */
        () => {
          socket.write(`${JSON.stringify({ id, authToken: metadata.authToken, method, params })}\n`)
        },
      )
    },
  )

/**
 * Determine the root directory of the primary git checkout that owns the shared `.git` directory.
 *
 * @returns {string} Absolute path to the main working tree directory.
 */
const mainCheckout = () => {
  const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: root,
    encoding: 'utf8',
  }).trim()
  return dirname(common)
}

/**
 * Compare two filesystem paths for equality after normalizing slashes, trailing separators and Windows casing.
 *
 * @param {string} left - First filesystem path to compare.
 * @param {string} right - Second filesystem path to compare.
 * @returns {boolean} True when both paths refer to the same normalized location.
 */
const samePath = (left, right) => {
  /**
   * Convert backslashes to forward slashes and trim trailing slashes from a path string.
   *
   * @param {string} path - Raw filesystem path to canonicalize.
   * @returns {string} Slash-normalized path without trailing directory separators.
   */
  const normalise = (path) => path.replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32'
    ? normalise(left).toLowerCase() === normalise(right).toLowerCase()
    : normalise(left) === normalise(right)
}

/**
 * Register repository terminal actions and argument-free agent prompts as Orca quick commands for this checkout.
 *
 * @param {Array<{ id: string, label: string, body: string }>} prompts - Parsed repository prompt descriptors from `.agents/prompts`.
 * @returns {Promise<string>} Human-readable status summary describing what was installed, removed or skipped.
 */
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
  const repo = repos.find(
    /**
     * Match an Orca repository entry against either the main checkout or the current worktree root.
     *
     * @param {{ id: string, path: string }} entry - Registered repository record returned by Orca.
     * @returns {boolean} True when the Orca repository points to this checkout or worktree.
     */
    (entry) => samePath(entry.path, checkout) || samePath(entry.path, root),
  )
  if (repo === undefined) return `Orca: ${checkout} is not added to Orca, skipped. Add it, then run this again.`

  const scope = { type: 'repo', repoId: repo.id }
  const wanted = [
    ...actions.map(
      /**
       * Convert a manifest surface action into a repo-scoped Orca terminal quick command payload.
       *
       * @param {{ id: string, label: string, command?: string, script?: string }} action - Surface action definition.
       * @returns {{ id: string, label: string, action: string, command: string, appendEnter: boolean, scope: { type: string, repoId: string } }} Orca terminal quick command record.
       */
      (action) => ({
        id: `${prefix}${action.id}`,
        label: action.label,
        action: 'terminal-command',
        command: commandOf(action),
        appendEnter: true,
        scope,
      }),
    ),
    // Orca launches a prompt as-is, so prompts that need arguments stay in the editors.
    ...prompts
      .filter(
        /**
         * Exclude prompts that require `$ARGUMENTS` substitution since Orca executes prompts verbatim.
         *
         * @param {{ body: string }} prompt - Parsed prompt descriptor.
         * @returns {boolean} True when the prompt body contains no `$ARGUMENTS` placeholder.
         */
        (prompt) => !prompt.body.includes('$ARGUMENTS'),
      )
      .flatMap(
        /**
         * Expand an argument-free prompt into one Orca agent-prompt quick command per configured agent.
         *
         * @param {{ id: string, label: string, body: string }} prompt - Argument-free prompt descriptor.
         * @returns {Array<{ id: string, label: string, action: string, agent: string, prompt: string, scope: { type: string, repoId: string } }>} Orca quick command records across all manifest agents.
         */
        (prompt) =>
          manifest.agents.map(
            /**
             * Build an Orca agent-prompt quick command targeting a specific agent runtime.
             *
             * @param {string} agent - Agent identifier from `manifest.agents`.
             * @returns {{ id: string, label: string, action: string, agent: string, prompt: string, scope: { type: string, repoId: string } }} Orca quick command record for this prompt and agent.
             */
            (agent) => ({
              id: `${prefix}prompt:${prompt.id}:${agent}`,
              label: `${prompt.label} (${agentNames[agent] ?? agent})`,
              action: 'agent-prompt',
              agent,
              prompt: prompt.body.trimEnd(),
              scope,
            }),
          ),
      ),
  ]
  const existing = (await orcaCall(metadata, 'settings.getTerminalQuickCommands', null)).terminalQuickCommands
  /**
   * Check whether an existing Orca quick command belongs to this repository and tool prefix.
   *
   * @param {{ id: string, scope?: { repoId?: string } }} entry - Existing quick command record from Orca settings.
   * @returns {boolean} True when the entry uses this repository's prefix and targets the matched repo id.
   */
  const ours = (entry) => entry.id.startsWith(prefix) && entry.scope?.repoId === repo.id
  const removed = existing.filter(
    /**
     * Identify managed quick commands for this repository that are no longer present in the desired list.
     *
     * @param {{ id: string, scope?: { repoId?: string } }} entry - Existing quick command record from Orca.
     * @returns {boolean} True when the entry is managed by this tool and absent from `wanted`.
     */
    (entry) => ours(entry) && !wanted.some(
      /**
       * Check whether a desired quick command carries the same identifier as an existing entry.
       *
       * @param {{ id: string }} want - Desired quick command record.
       * @returns {boolean} True when the identifiers match.
       */
      (want) => want.id === entry.id,
    ),
  )
  const others = existing.filter(
    /**
     * Count quick commands owned by other repositories or created manually by the user.
     *
     * @param {{ id: string, scope?: { repoId?: string } }} entry - Existing quick command record from Orca.
     * @returns {boolean} True when the entry is not managed by this repository's surface installer.
     */
    (entry) => !ours(entry),
  ).length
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

/**
 * Write managed project actions into OpenChamber's per-checkout JSON settings files while preserving user-defined entries.
 *
 * @returns {string} Human-readable status summary indicating whether OpenChamber was updated or skipped.
 */
const installOpenChamber = () => {
  const directory = join(homedir(), '.config', 'openchamber')
  if (!existsSync(directory)) return 'OpenChamber: not installed, skipped.'
  const checkouts = [...new Set([root, mainCheckout()].map(
    /**
     * Normalize checkout paths to forward slashes without trailing separators for OpenChamber filename hashing.
     *
     * @param {string} path - Checkout root directory path.
     * @returns {string} Normalized POSIX-style checkout path.
     */
    (path) => path.replace(/\\/g, '/').replace(/\/+$/, ''),
  ))]
  for (const checkout of checkouts) {
    // OpenChamber names a project's settings file after its path.
    const file = join(directory, 'projects', `path_${Buffer.from(checkout, 'utf8').toString('base64url')}.json`)
    const text = readIfExists(file)
    const current = text === null ? {} : JSON.parse(text)
    const kept = (Array.isArray(current.projectActions) ? current.projectActions : []).filter(
      /**
       * Retain user-defined OpenChamber actions that do not use this repository's managed id prefix.
       *
       * @param {{ id: string }} entry - Existing OpenChamber project action record.
       * @returns {boolean} True when the action is not owned by this tool.
       */
      (entry) => !entry.id.startsWith(prefix),
    )
    const projectActions = actions.map(
      /**
       * Convert a surface manifest action into an OpenChamber project action entry.
       *
       * @param {{ id: string, label: string, command?: string, script?: string, url?: string }} action - Surface action definition.
       * @returns {{ id: string, name: string, command: string, autoOpenUrl?: boolean, openUrl?: string }} OpenChamber project action payload.
       */
      (action) => ({
        id: `${prefix}${action.id}`,
        name: action.label,
        command: commandOf(action),
        ...(action.url === undefined ? {} : { autoOpenUrl: true, openUrl: action.url }),
      }),
    )
    const primary = actions.find(
      /**
       * Locate the first manifest action flagged as the project's primary action.
       *
       * @param {{ primary?: boolean }} action - Surface action definition.
       * @returns {boolean} True when the action has `primary === true`.
       */
      (action) => action.primary === true,
    )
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

/**
 * Install or verify the house `commit-msg` git hook for the current checkout without overwriting custom user hooks.
 *
 * @returns {string} Human-readable status message describing whether the hook was installed, already current or skipped.
 */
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
/**
 * Check whether the house `commit-msg` hook is missing from the current non-CI git checkout.
 *
 * @returns {string[]} Single diagnostic message when the hook is absent outside CI, or an empty array otherwise.
 */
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
/**
 * List required project bootstrap files missing from a repository that contains a `package.json`.
 *
 * @returns {string[]} Relative paths of missing required setup files, or an empty array when all exist or no `package.json` is present.
 */
const missingProjectSurfaces = () =>
  existsSync(join(root, 'package.json'))
    ? ['scripts/agent-setup', 'AGENT-SETUP.md'].filter(
        /**
         * Determine whether a required project surface file is absent from the repository root.
         *
         * @param {string} file - Repository-relative path of a required bootstrap file.
         * @returns {boolean} True when the file does not exist on disk.
         */
        (file) => !existsSync(join(root, file)),
      )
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
  if (command === 'check' && (stale.length > 0 || missingHook.length > 0 || missingSurfaces.length > 0)) {
    if (stale.length > 0)
      console.error(
        `Agent commands, skills or MCP configs are out of date with .agents (run node tools/dev/surfaces.mjs sync):\n  ${stale.join('\n  ')}`,
      )
    if (missingHook.length > 0) console.error(`The house commit hook is not installed in this checkout:\n  ${missingHook.join('\n  ')}`)
    if (missingSurfaces.length > 0)
      console.error(
        `The project setup files every project ships are missing (house standard project-dev-surfaces):\n  ${missingSurfaces.join('\n  ')}`,
      )
    process.exit(1)
  }
  console.log(
    stale.length === 0
      ? 'Agent commands, skills and MCP configs are up to date.'
      : `Updated ${stale.length} agent command, skill and MCP config files.`,
  )
} else if (command === 'install') {
  if (
    migrateSources(false).length > 0 ||
    syncPrompts(false).length > 0 ||
    syncSkills(false).length > 0 ||
    syncServers(false).length > 0
  ) {
    console.warn('Agent commands, skills or MCP configs are out of date; run node tools/dev/surfaces.mjs sync.')
  }
  const prompts = readPrompts()
  console.log(installCommitHook())
  console.log(await installOrca(prompts))
  console.log(installOpenChamber())
  if (dryRun) console.log('Dry run: nothing was written.')
} else {
  console.error('usage: node tools/dev/surfaces.mjs sync | check | install [--dry-run]')
  process.exit(2)
}
