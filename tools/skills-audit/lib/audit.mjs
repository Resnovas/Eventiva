// Synced from Resnovas/.github templates/tools/skills-audit/lib/audit.mjs. Edit it there.
// Cross-agent skills audit (RES-95). Every score here is a heuristic over text and
// local logs, modelled on the claude-md-improver rubric. It finds candidates for a
// human to review; it does not judge whether a skill's advice is correct.

import { createHash } from 'node:crypto'
import { appendFileSync, closeSync, existsSync, fstatSync, openSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { formatProblems, houseSkills, isHouseSkill, lintSkill, MAX_DESCRIPTION, moveEntry, placementCandidates, placementProblems } from './placement.mjs'

/** Paths are shown with forward slashes on every platform, so output reads the same everywhere. */
const slashes = (path) => path.replaceAll('\\', '/')

/** Agent Skills spec limit for one description, in characters. */
export const DESCRIPTION_CAP = 1024

/** Default total description budget per platform. Override with --budget when a platform documents its own cap. */
export const DEFAULT_BUDGET = 15000

const day = 24 * 60 * 60 * 1000

/**
 * Skill folders to scan, in precedence order: an earlier root of the same platform shadows a later one.
 *
 * @param options - `mode` is `machine` or `repo`; `home` and `cwd` anchor the paths.
 * @returns Root descriptors with platform label and whether a plugin manager owns them.
 * @example
 * skillRoots({ mode: 'repo', home: '/home/me', cwd: '/work/repo' })
 */
export function skillRoots({ mode, home, cwd }) {
  if (mode === 'repo') {
    return [['agents', '.agents/skills'], ['claude', '.claude/skills'], ['cursor', '.cursor/skills'], ['opencode', '.opencode/skills']]
      .map(([platform, path]) => ({ platform, path: join(cwd, path), managed: false }))
  }
  const roots = [
    ['agents', '.agents/skills'], ['agents', '.config/agents/skills'], ['amp', '.config/amp/skills'], ['claude', '.claude/skills'],
    ['codex', '.codex/skills'], ['gemini', '.gemini/config/skills'], ['cursor', '.cursor/skills'], ['opencode', '.config/opencode/skills'],
    ['copilot', '.copilot/skills'],
  ].map(([platform, path]) => ({ platform, path: join(home, path), managed: false }))
  return [...roots, ...pluginRoots(home)]
}

const folders = (directory) => (existsSync(directory) ? readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith('.')).map((entry) => join(directory, entry.name)) : [])
const newest = (directories) => directories.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]
const manifestName = (directory) => {
  for (const file of ['.claude-plugin/plugin.json', 'plugin.json', '.codex-plugin/plugin.json', '.cursor-plugin/plugin.json']) {
    try {
      const name = JSON.parse(readFileSync(join(directory, file), 'utf8')).name
      if (name) return name
    } catch {
      // No manifest of this kind; try the next.
    }
  }
  return undefined
}

// Plugin skills each agent loads. Only the live copy counts: Claude Code's installed plugins and the
// newest generation (`<id>~gN`) of each plugin synced from claude.ai, and the newest cached version of
// each Codex and Cursor plugin. Marketplace clones, staging and trash folders are never loaded.
const pluginRoots = (home) => {
  const roots = []
  const add = (platform, path, plugin, extra = {}) => roots.push({ platform, path, managed: true, recursive: true, plugin, ...extra })
  const installedFile = join(home, '.claude/plugins/installed_plugins.json')
  const installed = existsSync(installedFile) ? JSON.parse(readFileSync(installedFile, 'utf8')).plugins ?? {} : {}
  for (const [id, installs] of Object.entries(installed)) for (const install of installs) add('claude', install.installPath, id.split('@')[0])
  for (const account of folders(join(home, '.claude/plugins/synced'))) {
    const generations = new Map()
    for (const directory of folders(account)) {
      const [, base, generation = '1'] = /^(.*?)(?:~g(\d+))?$/.exec(basename(directory))
      if (!generations.has(base) || Number(generation) > generations.get(base).generation) generations.set(base, { directory, generation: Number(generation) })
    }
    for (const { directory } of generations.values()) add('claude', directory, manifestName(directory) ?? 'claude.ai', { source: 'claude.ai sync' })
  }
  const codexConfig = join(home, '.codex/config.toml')
  const enabled = new Set(existsSync(codexConfig) ? [...readFileSync(codexConfig, 'utf8').matchAll(/^\[plugins\."([^"]+)"\]\s*\nenabled\s*=\s*true/gm)].map((match) => match[1].split('@')[0]) : [])
  for (const [platform, cache] of [['codex', '.codex/plugins/cache'], ['cursor', '.cursor/plugins/cache']]) {
    for (const market of folders(join(home, cache))) {
      for (const plugin of folders(market)) {
        const version = newest(folders(plugin))
        if (version) add(platform, version, manifestName(version) ?? basename(plugin), platform === 'codex' ? { enabled: enabled.has(basename(plugin)) } : {})
      }
    }
  }
  if (existsSync(join(home, '.gemini/antigravity-cli/builtin/skills'))) add('gemini', join(home, '.gemini/antigravity-cli/builtin/skills'), 'antigravity')
  return roots
}

/**
 * Instruction files read on every session: user-level files in machine mode, root files in repo mode.
 *
 * @param options - Same `mode`, `home` and `cwd` as {@link skillRoots}.
 * @returns Existing rule file paths.
 * @example
 * ruleFiles({ mode: 'repo', home: '/home/me', cwd: '/work/repo' })
 */
export function ruleFiles({ mode, home, cwd }) {
  const candidates = mode === 'repo'
    ? ['AGENTS.md', 'CLAUDE.md'].map((name) => join(cwd, name))
    : ['.claude/CLAUDE.md', '.agents/AGENTS.md', '.codex/AGENTS.md', '.config/amp/AGENTS.md', '.gemini/GEMINI.md'].map((path) => join(home, path))
  return candidates.filter((path) => existsSync(path))
}

/**
 * Read YAML-style front matter well enough for `name` and `description`, including quoted and folded values.
 *
 * @param text - Whole SKILL.md text.
 * @returns Front matter fields, the remaining body and whether a front matter block was `present`.
 * @example
 * parseFrontMatter('---\nname: x\n---\nBody').fields.name // 'x'
 */
export function parseFrontMatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  if (!match) return { fields: {}, body: text, present: false }
  const fields = {}
  let key
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^([\w-]+):\s*(.*)$/.exec(line)
    if (pair) {
      key = pair[1]
      fields[key] = /^[>|][+-]?$/.test(pair[2]) ? '' : pair[2].replace(/^(['"])(.*)\1$/, '$2')
    } else if (key && /^\s+\S/.test(line)) {
      fields[key] = `${fields[key]} ${line.trim()}`.trim()
    }
  }
  return { fields, body: text.slice(match[0].length), present: true }
}

// Agents load only `<root>/<name>/SKILL.md`; deeper copies, such as upstream catalogs, are not live skills.
const skillFiles = (root) => (existsSync(root) ? readdirSync(root).filter((name) => !name.startsWith('.')).map((name) => join(root, name, 'SKILL.md')).filter((path) => existsSync(path)) : [])
// Plugins nest skills in category folders (skills/<group>/<name>/SKILL.md) or keep one at their root.
// A folder with a SKILL.md is one skill: nothing inside it is searched.
const nestedSkillFiles = (directory, depth = 4) => {
  if (!existsSync(directory)) return []
  if (existsSync(join(directory, 'SKILL.md'))) return [join(directory, 'SKILL.md')]
  return depth ? folders(directory).filter((path) => basename(path) !== 'node_modules').flatMap((path) => nestedSkillFiles(path, depth - 1)) : []
}

const hash = (text) => createHash('sha256').update(text.replace(/\r\n/g, '\n').trim()).digest('hex')

/**
 * Find every SKILL.md under the given roots and read its metadata.
 *
 * @param roots - Root descriptors from {@link skillRoots}.
 * @returns One record per skill folder, with real path and content hash for duplicate detection.
 * @example
 * discoverSkills(skillRoots({ mode: 'repo', home, cwd }))
 */
export function discoverSkills(roots) {
  return roots.flatMap((root) => (root.recursive ? nestedSkillFiles(root.path) : skillFiles(root.path)).map((file) => {
    const text = readFileSync(file, 'utf8')
    const { fields, body, present } = parseFrontMatter(text)
    const directory = dirname(file)
    const name = fields.name || basename(directory)
    return {
      name: root.plugin ? `${root.plugin}:${name}` : name,
      description: fields.description ?? '',
      fields,
      frontMatter: present,
      path: directory,
      root: root.path,
      link: lstatSync(directory).isSymbolicLink(),
      realPath: realpathSync(directory),
      platform: root.platform,
      managed: root.managed,
      plugin: root.plugin,
      source: root.source,
      enabled: root.enabled,
      hash: hash(text),
      body,
      extraFiles: readdirSync(directory).filter((entry) => entry !== 'SKILL.md' && !entry.startsWith('.')).length,
    }
  }))
}

const pathish = /^(?:\.{1,2}\/)?[\w.@-]+(?:\/[\w.@-]+)*(?:\.(?:md|mjs|cjs|js|ts|tsx|json|jsonc|ya?ml|sh|py|toml)|\/)$/

/**
 * File references in Markdown that do not exist relative to any of the given bases.
 * Only backticked paths with a known extension or a trailing slash, and `@` imports, are checked.
 *
 * @param text - Markdown to inspect.
 * @param bases - Directories a relative reference may resolve against.
 * @returns Missing references, deduplicated.
 * @example
 * brokenPaths('See `docs/missing.md`.', ['/repo']) // ['docs/missing.md']
 */
export function brokenPaths(text, bases) {
  const references = [
    ...[...text.matchAll(/`([^`\s]+)`/g)].map((match) => match[1]),
    ...[...text.matchAll(/^@(\S+)$/gm)].map((match) => match[1]),
  ].filter((reference) => pathish.test(reference))
  return [...new Set(references)].filter((reference) => !bases.some((base) => existsSync(resolve(base, reference))))
}

const fillerPatterns = [/follow best practices/i, /write clean code/i, /\bbe careful\b/i, /\bas needed\b/i, /\bTODO\b/, /lorem ipsum/i, /replace this/i, /\{\{\s*\w+\s*\}\}/]

/**
 * Generic filler and template boilerplate phrases found in the text.
 *
 * @param text - Markdown to inspect.
 * @returns The matching patterns' source strings.
 * @example
 * fillerPhrases('Always follow best practices.') // ['follow best practices']
 */
export function fillerPhrases(text) {
  return fillerPatterns.filter((pattern) => pattern.test(text)).map((pattern) => pattern.source.replace(/\\b|\\s\*|\\w\+/g, ''))
}

const stopwords = new Set(['this', 'that', 'with', 'when', 'from', 'your', 'into', 'have', 'will', 'only', 'used', 'uses', 'skill', 'should', 'about', 'their', 'them', 'they', 'what', 'which', 'also', 'more', 'than', 'then'])
const tokens = (text) => new Set(text.toLowerCase().match(/[a-z][a-z0-9-]{3,}/g)?.filter((word) => !stopwords.has(word)) ?? [])

/**
 * Jaccard similarity of two descriptions' content words; 0 when either has fewer than four.
 *
 * @param left - First description.
 * @param right - Second description.
 * @returns Similarity from 0 to 1.
 * @example
 * overlap('Deploy apps to Vercel', 'Deploy apps to Vercel') // 1
 */
export function overlap(left, right) {
  const a = tokens(left)
  const b = tokens(right)
  if (a.size < 4 || b.size < 4) return 0
  const shared = [...a].filter((word) => b.has(word)).length
  return shared / (a.size + b.size - shared)
}

/**
 * Relationships between skills. Within one platform: identical copies (`duplicate`) and same-name
 * shadows (`shadowed`). Across platforms: identical host copies (`mirror`, expected) and same-name
 * copies whose content differs (`diverged`). Any pair: overlapping trigger descriptions (`overlap`).
 *
 * @param skills - Records from {@link discoverSkills}, in root precedence order.
 * @returns Flags keyed by skill path.
 * @example
 * relateSkills(skills).get('/home/me/.claude/skills/x')
 */
export function relateSkills(skills) {
  const flags = new Map(skills.map((skill) => [skill.path, []]))
  const add = (skill, flag) => flags.get(skill.path).push(flag)
  const links = new Map()
  for (const skill of skills) links.set(skill.realPath, (links.get(skill.realPath) ?? 0) + 1)
  skills.forEach((skill, index) => {
    for (const earlier of skills.slice(0, index)) {
      // Symlinked installs, such as `npx skills` links, are one skill seen twice.
      if (earlier.realPath === skill.realPath) continue
      const same = earlier.platform === skill.platform
      // Keep the copy other roots link to, so archiving the duplicate never breaks a link.
      const [copy, kept] = same && links.get(skill.realPath) > links.get(earlier.realPath) ? [earlier, skill] : [skill, earlier]
      if (earlier.hash === skill.hash) add(copy, { kind: same ? 'duplicate' : 'mirror', of: kept.path })
      else if (earlier.name === skill.name) add(skill, { kind: same ? 'shadowed' : 'diverged', of: earlier.path })
      else if (overlap(earlier.description, skill.description) >= 0.5) add(skill, { kind: 'overlap', of: earlier.path })
    }
  })
  return flags
}

/**
 * Total description length per platform against its budget.
 *
 * @param skills - Records from {@link discoverSkills}.
 * @param budget - Maximum total description characters per platform.
 * @returns One entry per platform, with `over` true when the total exceeds the budget.
 * @example
 * descriptionBudget(skills, 15000)
 */
export function descriptionBudget(skills, budget) {
  const totals = new Map()
  const seen = new Set()
  for (const skill of skills) {
    const key = `${skill.platform}\0${skill.realPath}`
    if (seen.has(key)) continue
    seen.add(key)
    totals.set(skill.platform, (totals.get(skill.platform) ?? 0) + skill.description.length)
  }
  return [...totals].map(([platform, total]) => ({ platform, total, budget, over: total > budget }))
}

/**
 * Lint errors for each platform whose descriptions together exceed the budget. Agents load
 * every description on every turn, so the total is capped as well as each description.
 *
 * @param budgets - Result of {@link descriptionBudget}.
 * @param file - Path the problem is reported against, usually the repository's skill folder.
 * @returns One `description-budget` error per platform over its budget.
 * @example
 * budgetProblems([{ platform: 'agents', total: 16000, budget: 15000, over: true }], '/repo/.agents/skills')
 */
export function budgetProblems(budgets, file) {
  return budgets.filter((entry) => entry.over).map((entry) => ({
    severity: 'error', rule: 'description-budget', file, line: 1,
    message: `${entry.platform} skill descriptions total ${entry.total} characters, over the ${entry.budget} budget; shorten descriptions or remove skills`,
  }))
}

const tier = (value, steps) => steps.find(([minimum]) => value >= minimum)?.[1] ?? 0

/**
 * Score one skill from 0 to 100 on the claude-md-improver-style rubric and recommend an action.
 *
 * @param skill - Record from {@link discoverSkills}.
 * @param context - `flags` from {@link relateSkills}, `uses` in the window (`undefined` when no usage data exists) and `bases` for path checks.
 * @returns Criterion scores, total, findings and a `keep`, `fold` or `archive` recommendation with its reason.
 * @example
 * scoreSkill(skill, { flags: [], uses: 3, bases: [skill.path] })
 */
export function scoreSkill(skill, { flags, uses, bases }) {
  const lines = skill.body.split('\n').filter((line) => line.trim()).length
  const broken = brokenPaths(skill.body, bases)
  const filler = fillerPhrases(`${skill.description}\n${skill.body}`)
  const copy = flags.find((flag) => ['duplicate', 'shadowed'].includes(flag.kind))
  const scores = {
    trigger: (skill.description ? 8 : 0) + (skill.description.length >= 40 && skill.description.length <= DESCRIPTION_CAP ? 6 : 0)
      + (/\b(?:use (?:this |it )?(?:when|for|before|after|to)|when (?:the|a|you)|trigger)/i.test(skill.description) ? 6 : 0),
    nonOverlap: copy ? 0 : flags.some((flag) => flag.kind === 'overlap') ? 7 : 15,
    usage: uses === undefined ? 10 : tier(uses, [[3, 20], [1, 12]]),
    conciseness: tier(-lines, [[-200, 15], [-500, 8]]),
    currency: Math.max(0, 15 - 5 * broken.length),
    actionability: (/```|^\s*\d+\.\s/m.test(skill.body) ? 10 : 0) + (filler.length ? 0 : 5),
  }
  const total = Object.values(scores).reduce((sum, value) => sum + value, 0)
  const unused = uses === 0
  let recommendation = ['keep', 'scored well enough to keep']
  if (copy) recommendation = ['archive', `${copy.kind} copy of ${copy.of}`]
  else if (unused && total < 50) recommendation = ['archive', `unused in the window and scored ${total}`]
  else if (lines < 20 && skill.extraFiles === 0) recommendation = ['fold', 'short rule with no supporting files; fold into AGENTS.md']
  return { scores, total, broken, filler, flags, uses, recommendation: recommendation[0], reason: recommendation[1] }
}

const commandish = /\b(?:npm|npx|node|git|pnpm|yarn|but|make|cargo|python3?|bash|gh|uv)\s/

/**
 * Score an AGENTS.md or CLAUDE.md file from 0 to 100 on the claude-md-improver criteria.
 *
 * @param text - File content.
 * @param context - `bases` for path checks and `others`, the other rule files' text, for duplicate lines.
 * @returns Criterion scores, total and findings.
 * @example
 * scoreRuleFile(readFileSync('AGENTS.md', 'utf8'), { bases: ['/repo'], others: [] })
 */
export function scoreRuleFile(text, { bases, others }) {
  const lines = text.split('\n')
  const references = new Set([...text.matchAll(/`([^`\s]+)`/g)].map((match) => match[1]).filter((reference) => pathish.test(reference)))
  const broken = brokenPaths(text, bases)
  const filler = fillerPhrases(text)
  const otherLines = new Set(others.flatMap((other) => other.split('\n').map((line) => line.trim())))
  const duplicates = lines.filter((line) => line.trim().length >= 40 && otherLines.has(line.trim())).length
  const scores = {
    commands: tier(lines.filter((line) => commandish.test(line)).length, [[3, 20], [1, 10]]),
    architecture: tier(references.size - broken.filter((reference) => references.has(reference)).length, [[3, 20], [1, 10]]),
    nonObvious: tier(lines.filter((line) => /\b(?:never|do not|don't|must|because)\b/i.test(line)).length, [[3, 15], [1, 8]]),
    conciseness: tier(-lines.length, [[-150, 15], [-300, 8]]),
    currency: Math.max(0, 15 - 5 * broken.length),
    actionability: Math.max(0, tier(lines.filter((line) => /^\s*(?:[-*]|\d+\.)\s/.test(line)).length, [[5, 15], [1, 8]]) - 5 * filler.length),
  }
  return { scores, total: Object.values(scores).reduce((sum, value) => sum + value, 0), broken, filler, duplicates }
}

const files = (directory, depth) => {
  if (depth < 0 || !existsSync(directory)) return []
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    return entry.isDirectory() ? files(path, depth - 1) : entry.name.endsWith('.jsonl') ? [path] : []
  })
}

const recent = (since) => (path) => statSync(path).mtimeMs >= since
const json = (line) => {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

const claudeEvents = (path) => readFileSync(path, 'utf8').split('\n').flatMap((line) => {
  if (!line.includes('"Skill"') && !line.includes('command-name>')) return []
  const entry = json(line)
  const content = entry?.message?.content
  const items = Array.isArray(content) ? content : [{ type: 'text', text: content }]
  return items.flatMap((item) => {
    if (item?.type === 'tool_use' && item.name === 'Skill' && item.input?.skill) return [{ skill: item.input.skill, ts: entry.timestamp, id: item.id, source: 'claude-code' }]
    const command = /<command-name>\/?([^<\s]+)<\/command-name>/.exec(typeof item?.text === 'string' ? item.text : '')
    return command ? [{ skill: command[1], ts: entry.timestamp, source: 'claude-code' }] : []
  })
})

// Codex and Antigravity load a skill by reading its SKILL.md; one event per session file and skill.
const readEvents = (source) => (path) => {
  // One descriptor for the time and the text, so both come from the same file.
  const fd = openSync(path, 'r')
  let fallback
  let text
  try {
    fallback = new Date(fstatSync(fd).mtimeMs).toISOString()
    text = readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
  const found = new Map()
  for (const line of text.split('\n')) {
    // Windows paths arrive with backslashes, doubled when the line is JSON.
    for (const match of line.matchAll(/skills(?:\/|\\+)([\w.-]+)(?:\/|\\+)SKILL\.md/g)) {
      if (!found.has(match[1])) found.set(match[1], { skill: match[1], ts: json(line)?.timestamp ?? fallback, source })
    }
  }
  return [...found.values()]
}

/**
 * Local skill invocations from agent transcripts and the hook log, newer than `since`.
 * Claude Code events seen in both its transcript and the hook log count once.
 *
 * @param options - `home` and `since` (epoch milliseconds).
 * @returns Invocation events with skill name, ISO timestamp and source.
 * @example
 * usageEvents({ home: '/home/me', since: Date.now() - 90 * 86400000 })
 */
export function usageEvents({ home, since }) {
  const state = join(home, '.local/state/skills-audit/usage.jsonl')
  const antigravity = existsSync(join(home, '.gemini'))
    ? readdirSync(join(home, '.gemini')).filter((name) => name.startsWith('antigravity')).flatMap((name) => files(join(home, '.gemini', name, 'brain'), 2).filter((path) => basename(path) === 'transcript.jsonl'))
    : []
  const events = [
    ...files(join(home, '.claude/projects'), 3).filter(recent(since)).flatMap(claudeEvents),
    ...files(join(home, '.codex/sessions'), 4).filter(recent(since)).flatMap(readEvents('codex')),
    ...antigravity.filter(recent(since)).flatMap(readEvents('antigravity')),
    ...(existsSync(state) ? readFileSync(state, 'utf8').split('\n').map(json).filter((entry) => entry?.skill).map((entry) => ({ skill: entry.skill, ts: entry.ts, id: entry.tool_use_id, source: 'hook' })) : []),
  ]
  const ids = new Set()
  return events.filter((event) => Date.parse(event.ts) >= since).filter((event) => {
    if (!event.id) return true
    if (ids.has(event.id)) return false
    ids.add(event.id)
    return true
  })
}

/**
 * Skill names owned by an upstream installer lockfile, excluded by `--personal-only`.
 *
 * @param home - Home directory.
 * @returns Locked skill names.
 * @example
 * lockedSkills('/home/me')
 */
export function lockedSkills(home) {
  return ['.agents/.skill-lock.json', '.agents/skills-lock.json'].map((path) => join(home, path)).filter((path) => existsSync(path)).flatMap((path) => {
    const skills = JSON.parse(readFileSync(path, 'utf8')).skills ?? {}
    return Array.isArray(skills) ? skills.map((skill) => skill.name) : Object.keys(skills)
  })
}

/**
 * Run the whole audit and return a report object.
 *
 * @param options - `mode`, `home`, `cwd`, `now`, `sinceDays`, `budget`, `personalOnly`, `houseDir`, the house `templates/.agents/skills` folder, and `maxDescription`.
 * @returns Skills with scores and recommendations, rule files with scores, budgets, usage totals and placement and lint problems, plus a hidden `candidates` list for the Drex review.
 * @example
 * audit({ mode: 'machine', home: os.homedir(), cwd: process.cwd(), now: Date.now(), sinceDays: 90, budget: 15000, personalOnly: false, houseDir })
 */
export function audit({ mode, home, cwd, now, sinceDays, budget, personalOnly, houseDir, maxDescription }) {
  const locked = new Set(personalOnly ? lockedSkills(home) : [])
  const roots = skillRoots({ mode, home, cwd }).filter((root) => !(personalOnly && root.managed))
  const skills = discoverSkills(roots).filter((skill) => !locked.has(skill.name))
  const events = usageEvents({ home, since: now - sinceDays * day })
  const counts = new Map()
  for (const event of events) counts.set(event.skill.toLowerCase(), (counts.get(event.skill.toLowerCase()) ?? 0) + 1)
  const flags = relateSkills(skills)
  const rules = ruleFiles({ mode, home, cwd })
  const texts = new Map(rules.map((path) => [path, readFileSync(path, 'utf8')]))
  const house = houseSkills(houseDir)
  // A repository that receives the house sync does not own those skills: Resnovas/.github scores them.
  const synced = mode === 'repo' && !existsSync(join(cwd, 'templates/.agents/skills'))
  const syncedOnly = { recommendation: 'keep', reason: 'synced from Resnovas/.github, which audits it' }
  const budgets = descriptionBudget(skills, budget)
  const report = {
    mode,
    sinceDays,
    usageEvents: events.length,
    skills: skills.map((skill) => ({
      name: skill.name, path: skill.path, platform: skill.platform, managed: skill.managed, descriptionLength: skill.description.length,
      ...scoreSkill(skill, { flags: flags.get(skill.path), uses: events.length ? counts.get(skill.name.toLowerCase()) ?? 0 : undefined, bases: [skill.path, cwd] }),
      ...(synced && isHouseSkill(house, skill) ? syncedOnly : {}),
    })),
    rules: rules.map((path) => ({ path, ...scoreRuleFile(texts.get(path), { bases: [dirname(path), cwd], others: rules.filter((other) => other !== path).map((other) => texts.get(other)) }) })),
    budgets,
    // Only a repository gates on the total: it decides which skills it ships.
    problems: [
      ...placementProblems({ mode, home, cwd, skills, house, uses: events.length ? counts : undefined, maxDescription }),
      ...(mode === 'repo' ? budgetProblems(budgets, join(cwd, '.agents/skills')) : []),
    ],
    cwd,
  }
  // The Drex review needs whole skill texts; keep them off the JSON report.
  Object.defineProperty(report, 'candidates', { value: placementCandidates({ mode, home, cwd, skills, house }) })
  return report
}

/**
 * Plain-text report for a terminal.
 *
 * @param report - Result of {@link audit}.
 * @returns Report text ending in a newline.
 * @example
 * console.log(formatReport(audit(options)))
 */
export function formatReport(report) {
  const usage = report.usageEvents ? `${report.usageEvents} invocations in the last ${report.sinceDays} days` : 'no usage data found; usage scored as unknown'
  const out = [`skills-audit (${report.mode} mode): ${report.skills.length} skills, ${report.rules.length} rule files, ${usage}.`, '', 'Skills (score, recommendation, name, reason):']
  for (const skill of [...report.skills].sort((a, b) => a.total - b.total)) {
    out.push(`  ${String(skill.total).padStart(3)}  ${skill.recommendation.padEnd(7)}  ${skill.name} [${skill.platform}]  ${skill.reason}`)
    if (skill.broken.length) out.push(`         broken paths: ${skill.broken.join(', ')}`)
    if (skill.filler.length) out.push(`         filler: ${skill.filler.join(', ')}`)
    for (const flag of skill.flags.filter((item) => !['duplicate', 'shadowed', 'mirror'].includes(item.kind))) out.push(`         ${flag.kind} with ${flag.of}`)
  }
  out.push('', 'Rule files (score, path):')
  for (const rule of report.rules) {
    out.push(`  ${String(rule.total).padStart(3)}  ${rule.path}`)
    if (rule.broken.length) out.push(`         broken paths: ${rule.broken.join(', ')}`)
    if (rule.filler.length) out.push(`         filler: ${rule.filler.join(', ')}`)
    if (rule.duplicates) out.push(`         ${rule.duplicates} lines duplicated in another rule file`)
  }
  out.push('', 'Description budget per platform:')
  for (const entry of report.budgets) out.push(`  ${entry.platform}: ${entry.total}/${entry.budget}${entry.over ? '  OVER BUDGET' : ''}`)
  const problems = formatProblems(report.problems, report.cwd)
  if (problems) out.push('', 'Problems (placement and description lint):', problems.trimEnd())
  return `${out.join('\n')}\n`
}

/**
 * Skills `--archive` would move, with their destinations. Plugin-managed skills are excluded:
 * remove those by uninstalling the plugin.
 *
 * @param report - Result of {@link audit}.
 * @param options - `home` and `date` (YYYY-MM-DD).
 * @returns Moves from skill path to archive path.
 * @example
 * archivePlan(report, { home: '/home/me', date: '2026-12-17' })
 */
export function archivePlan(report, { home, date }) {
  const taken = new Set()
  return report.skills.filter((skill) => skill.recommendation === 'archive' && !skill.managed).map((skill) => {
    const base = join(home, '.agents/skills-archive', date, skill.platform, basename(skill.path))
    let target = base
    for (let suffix = 2; taken.has(target) || existsSync(target); suffix++) target = `${base}-${suffix}`
    taken.add(target)
    return { from: skill.path, to: target, reason: skill.reason }
  })
}

/**
 * Move planned skills into the archive and record where each came from in `manifest.jsonl`.
 * A symlinked skill moves as the link, leaving its target untouched.
 *
 * @param plan - Moves from {@link archivePlan}.
 * @returns The moves performed.
 * @example
 * applyArchive(archivePlan(report, { home, date }))
 */
export function applyArchive(plan) {
  for (const move of plan) {
    moveEntry(move.from, move.to)
    appendFileSync(join(dirname(dirname(move.to)), 'manifest.jsonl'), `${JSON.stringify({ ...move, archivedAt: new Date().toISOString() })}\n`)
  }
  return plan
}

/**
 * Append one Claude Code `PostToolUse` event for the `Skill` tool to the usage log,
 * so usage survives transcript cleanup. Input that is not a Skill call is ignored.
 *
 * @param input - Hook payload text from stdin.
 * @param options - `home` and `now` (epoch milliseconds).
 * @returns The appended entry, or `undefined` when nothing was logged.
 * @example
 * logUsage('{"tool_name":"Skill","tool_input":{"skill":"commit"}}', { home, now: Date.now() })
 */
export function logUsage(input, { home, now }) {
  const event = json(input)
  if (event?.tool_name !== 'Skill' || !event.tool_input?.skill) return undefined
  const entry = { ts: new Date(now).toISOString(), agent: 'claude-code', skill: event.tool_input.skill, session: event.session_id, tool_use_id: event.tool_use_id, cwd: event.cwd }
  const file = join(home, '.local/state/skills-audit/usage.jsonl')
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, `${JSON.stringify(entry)}\n`)
  return entry
}

/** Relative display path, for messages that would otherwise repeat a long home prefix. */
export const display = (path, home) => slashes(path.startsWith(home) ? `~/${relative(home, path)}` : path)


/**
 * Every distinct skill this computer can load, plus the house skills, for a person to sort through.
 * Identical copies are one row listing every place they come from.
 *
 * @param options - `home`, `houseDir` (house `templates/.agents/skills`, skipped when missing) and `maxDescription`.
 * @returns Rows with `name`, `description`, `length`, `sources`, `flags` (lint rules failed) and `path`, ordered by first source.
 * @example
 * inventory({ home: os.homedir(), houseDir, maxDescription: 120 }).length
 */
export function inventory({ home, houseDir, maxDescription = MAX_DESCRIPTION }) {
  const roots = [{ platform: 'house', path: houseDir, managed: false }, ...skillRoots({ mode: 'machine', home, cwd: home })]
  const label = (skill) => {
    if (skill.platform === 'house') return 'house'
    if (skill.managed) return `${skill.platform} plugin ${skill.plugin}${skill.source ? ` (${skill.source})` : ''}${skill.enabled === false ? ' (not enabled)' : ''}`
    return `${skill.platform} ${display(skill.root, home)}`
  }
  const rows = new Map()
  for (const skill of discoverSkills(roots)) {
    const row = rows.get(skill.hash)
    if (row) {
      if (!row.sources.includes(label(skill))) row.sources.push(label(skill))
      continue
    }
    const flags = [...new Set(lintSkill({ ...skill, path: skill.managed ? join(dirname(skill.path), skill.fields.name ?? basename(skill.path)) : skill.path }, { maxDescription }).map((problem) => problem.rule))]
    rows.set(skill.hash, { name: skill.name, description: skill.description, length: skill.description.length, sources: [label(skill)], flags, path: skill.path })
  }
  return [...rows.values()]
}

const cell = (text) => String(text).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim()
const csvCell = (text) => `"${String(text).replace(/"/g, '""')}"`

/**
 * The inventory as Markdown, one table per first source, or as CSV with an empty `decision` column to fill in.
 *
 * @param rows - Result of {@link inventory}.
 * @param format - `md` or `csv`.
 * @param home - Paths under it are shown with `~`.
 * @returns The document text.
 * @example
 * formatInventory(inventory({ home, houseDir }), 'csv', home)
 */
export function formatInventory(rows, format, home) {
  if (format === 'csv') {
    const lines = [['decision', 'skill', 'source', 'also_in', 'chars', 'flags', 'description', 'path'].join(',')]
    for (const row of rows) lines.push(['', row.name, row.sources[0], row.sources.slice(1).join('; '), row.length, row.flags.join(' '), row.description, display(row.path, home)].map(csvCell).join(','))
    return `${lines.join('\n')}\n`
  }
  const groups = Map.groupBy(rows, (row) => row.sources[0])
  const out = [`# Skills inventory\n\n${rows.length} distinct skills from ${groups.size} sources. Flags are lint rules the skill fails.\n`]
  for (const [source, members] of groups) {
    out.push(`## ${source} (${members.length})\n\n| Skill | Chars | Flags | Also in | Description |\n| --- | --- | --- | --- | --- |`)
    for (const row of members.sort((a, b) => a.name.localeCompare(b.name))) out.push(`| ${cell(row.name)} | ${row.length} | ${row.flags.join(' ')} | ${cell(row.sources.slice(1).join('; '))} | ${cell(row.description)} |`)
    out.push('')
  }
  return `${out.join('\n')}\n`
}
