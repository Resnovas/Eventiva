// Synced from Resnovas/.github templates/tools/skills-audit/lib/placement.mjs. Edit it there.
// Where a skill may live, and how its description must read (RES-95). A skill
// belongs in exactly one of three places:
//   1. this computer: ~/.agents/skills, for skills unique to the machine;
//      every other agent folder on the machine only links into it;
//   2. the house: Resnovas/.github templates/.agents/skills, synced into
//      repositories and never installed globally; coding preferences are
//      references inside the single coding-preferences skill;
//   3. this repository: its own .agents/skills, for skills only it uses, often.
// Anything else is a problem the tool reports like a linter, and on the machine
// `--collapse` fixes by moving, linking or archiving. Nothing is deleted.

import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The one house skill that holds every coding preference as a reference file. */
export const CODING_PREFERENCES = 'coding-preferences'

/** The house skill list shipped with the tool, for repositories that have no house templates folder. */
export const HOUSE_LIST = join(dirname(dirname(fileURLToPath(import.meta.url))), 'house-skills.json')

/**
 * Names of the house skills and of the coding preferences held inside `coding-preferences`.
 * In Resnovas/.github they come from the templates folder; a synced repository reads the list
 * written beside the tool, because it has no templates folder.
 *
 * @param directory - A house `templates/.agents/skills` folder.
 * @param list - JSON `{ names, preferences }` to fall back on when the folder is missing.
 * @returns `names` of house skills and `preferences`, the basenames of the coding preference references.
 * @example
 * houseSkills('/src/Resnovas/.github/templates/.agents/skills').names.has('commit')
 */
export function houseSkills(directory, list = HOUSE_LIST) {
  if (!existsSync(directory) && existsSync(list)) {
    const saved = JSON.parse(readFileSync(list, 'utf8'))
    return { names: new Set(saved.names), preferences: new Set(saved.preferences) }
  }
  const names = new Set(existsSync(directory) ? readdirSync(directory).filter((name) => existsSync(join(directory, name, 'SKILL.md'))) : [])
  const references = join(directory, CODING_PREFERENCES, 'references')
  const preferences = new Set(existsSync(references) ? readdirSync(references).filter((name) => name.endsWith('.md')).map((name) => name.slice(0, -3)) : [])
  return { names, preferences }
}

/**
 * The house list as written to `house-skills.json`, sorted so the file only changes when the list does.
 *
 * @param house - Result of {@link houseSkills}.
 * @returns JSON text ending in a newline.
 * @example
 * writeFileSync(HOUSE_LIST, houseList(houseSkills(dir)))
 */
export const houseList = (house) => `${JSON.stringify({ names: [...house.names].sort(), preferences: [...house.preferences].sort() }, null, 2)}\n`

// A description must say when to trigger, in one of the shapes used across the house:
// "Trigger this if the user says 'catch up'", "<What it does>. Use when ...",
// "... when the user asks to ...", "Load it whenever you ..." or "only when explicitly requested".
// For the first four, the words after the trigger must name something concrete.
const triggers = [
  /\btrigger (?:this|it|me)?\s*(?:skill\s*)?(?:if|when|whenever|on)\b(.*)/i,
  /\buse (?:this|it)?\s*(?:skill\s*)?(?:when|whenever|if|before|after|for|to|on)\b(.*)/i,
  /\b(?:when|whenever|if) (?:the )?user (?:says|asks|types|requests|wants|mentions|is)\b(.*)/i,
  /\b(?:load|read|apply|invoke|run) (?:this|it)?\s*(?:skill\s*)?(?:by default\s*)?(?:when|whenever|if|before|after)\b(.*)/i,
]
// Front matter keys the Agent Skills specification and the agents that load skills understand.
const knownKeys = new Set(['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools', 'disable-model-invocation', 'user-invocable', 'argument-hint', 'model', 'effort', 'context', 'agent', 'hooks', 'paths', 'shell', 'when_to_use', 'version'])
/**
 * Whether a skill is a house skill. The sync writes each one to a folder named after its
 * template folder, so the folder name decides; the front-matter name is a fallback for
 * copies kept under another folder name.
 *
 * @param house - Result of {@link houseSkills}.
 * @param skill - A discovered skill with `path` and `name`.
 * @returns True when the skill came from the house templates.
 * @example
 * isHouseSkill(houseSkills(dir), { path: '/repo/.agents/skills/commit', name: 'commit' })
 */
export const isHouseSkill = (house, skill) => house.names.has(basename(skill.path)) || house.names.has(skill.name)

/** Descriptions are loaded on every turn, so the house keeps them to this many characters. */
export const MAX_DESCRIPTION = 120
const requested = /\bwhen (?:explicitly |directly |specifically )?(?:requested|asked for)\b/i
const vague = /^\W*(?:needed|necessary|appropriate|relevant|useful|helpful|required|applicable|possible)\b/i

/**
 * Lint a skill's front matter like a linter would: agent-invokable, a valid name that matches
 * its folder, and a description that says when to trigger it.
 *
 * @param skill - Skill record with `fields`, `description`, `path` and `frontMatter` (false when SKILL.md has no front matter block).
 * @param options - `maxDescription`, the longest description allowed; {@link MAX_DESCRIPTION} by default.
 * @returns Problems with rule ID and message; empty when the skill passes.
 * @example
 * lintSkill({ path: '/s/commit', fields: { name: 'commit' }, description: 'Commit work. Use when the user asks to commit.' })
 */
export function lintSkill(skill, { maxDescription = MAX_DESCRIPTION } = {}) {
  const problems = []
  const error = (rule, message) => problems.push({ severity: 'error', rule, message })
  if (skill.frontMatter === false) {
    error('front-matter', 'SKILL.md must start with a --- front matter block holding at least name and description')
    return problems
  }
  for (const key of Object.keys(skill.fields).filter((key) => !knownKeys.has(key))) problems.push({ severity: 'warning', rule: 'front-matter-key', message: `"${key}" is not a skill front matter key; agents ignore it, so remove it or move it under metadata` })
  const folder = basename(skill.path)
  const name = skill.fields.name ?? ''
  const description = skill.description.trim()
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64) error('name-format', `name "${name}" must be lower-case words joined by hyphens, at most 64 characters`)
  else if (name !== folder) error('name-folder', `name "${name}" must match its folder "${folder}"`)
  if (/^(?:true|yes)$/i.test(skill.fields['disable-model-invocation'] ?? '')) error('agent-invokable', 'disable-model-invocation is set; every skill must be invokable by the agent')
  if (!description) {
    error('description-missing', 'add a description that says what the skill does and when to trigger it')
    return problems
  }
  if (description.length > maxDescription) error('description-length', `description is ${description.length} characters; keep it to ${maxDescription}: what the skill does and when to trigger it, with detail in the body`)
  if (/^(?:I|I'm|I'll|We|We'll|You|You'll)\b/.test(description)) error('description-person', 'write the description in the third person, not "I", "we" or "you"')
  const clause = triggers.map((pattern) => pattern.exec(description)).find(Boolean)
  if (!clause && requested.test(description)) return problems
  if (!clause) {
    error('description-trigger', 'say when to trigger the skill, e.g. "Use when the user asks to ..." or "Trigger this if the user says \'...\'"')
  } else if (vague.test(clause[1]) || clause[1].trim().split(/\s+/).filter((word) => /\w/.test(word)).length < 2) {
    error('description-trigger-vague', `the trigger "${clause[0].trim()}" is too vague; name the request, phrase or situation that triggers it`)
  }
  return problems
}

const descriptionLine = (path) => {
  const file = join(path, 'SKILL.md')
  const index = readFileSync(file, 'utf8').split('\n').findIndex((line) => line.startsWith('description:'))
  return { file, line: index + 1 || 1 }
}

const inside = (path, directory) => path === directory || path.startsWith(`${directory}${sep}`)
const realOf = (path) => (existsSync(path) ? realpathSync(path) : path)

/**
 * Check every skill against the three locations and lint its description.
 *
 * @param options - `mode`, `home`, `cwd`, discovered `skills`, `house` from {@link houseSkills}, `uses`, a name-to-count map or `undefined` when no usage data exists, and `maxDescription`.
 * @returns Problems with severity, rule, file, line, message and, for machine fixes, an `action`.
 * @example
 * placementProblems({ mode: 'machine', home, cwd, skills, house, uses: undefined })
 */
export function placementProblems({ mode, home, cwd, skills, house, uses, maxDescription = MAX_DESCRIPTION }) {
  const problems = []
  const add = (problem) => problems.push({ line: 1, ...problem })
  const linted = new Set()
  const lint = (skill, file, severity, note = '') => {
    // Links and identical copies are one skill: report its problems once.
    if (linted.has(skill.hash)) return
    linted.add(skill.hash)
    const location = descriptionLine(dirname(file))
    for (const problem of lintSkill(skill, { maxDescription })) add({ ...problem, severity: problem.severity === 'warning' ? 'warning' : severity, ...location, message: `${problem.message}${note}` })
  }
  if (mode === 'machine') {
    const global = join(home, '.agents/skills')
    const globalReal = realOf(global)
    const claimed = new Map()
    for (const skill of skills) {
      const file = join(skill.path, 'SKILL.md')
      if (skill.managed) {
        continue
      } else if (isHouseSkill(house, skill)) {
        add({ severity: 'error', rule: 'house-in-global', file, message: 'house skills are synced into repositories and never installed on a computer; --collapse archives this copy', action: { type: 'archive', from: skill.path, platform: skill.platform } })
      } else if (!inside(skill.realPath, globalReal)) {
        const target = join(global, basename(skill.path))
        // The first copy moves into ~/.agents/skills; any later copy of the same name links to it.
        const kept = claimed.get(target) ?? (existsSync(target) ? skills.find((other) => other.path === target)?.hash : undefined)
        const action = kept !== undefined || existsSync(target) ? { type: 'archive-and-link', from: skill.path, platform: skill.platform, link: target } : { type: 'move-and-link', from: skill.path, to: target }
        if (action.type === 'move-and-link') claimed.set(target, skill.hash)
        const differs = action.type === 'archive-and-link' && kept !== skill.hash
        add({ severity: 'error', rule: 'outside-global', file, message: `skills unique to this computer live in ~/.agents/skills; --collapse ${action.type === 'move-and-link' ? 'moves it there' : 'archives this copy'} and links it back${differs ? '; this copy differs from the one in ~/.agents/skills, so compare them first' : ''}`, action })
        lint(skill, file, 'error')
      } else {
        lint(skill, file, 'error')
      }
    }
    // One warning per plugin, not per skill: a plugin is installed or removed as a whole.
    const plugins = Map.groupBy(skills.filter((skill) => skill.managed), (skill) => skill.root)
    for (const [root, members] of plugins) {
      const [first] = members
      add({ severity: 'warning', rule: 'plugin-skill', file: root, message: `${first.platform} plugin "${first.plugin}"${first.enabled === false ? ' (not enabled)' : ''} brings ${members.length} skills from outside the three locations; uninstall it, or adopt the skills you use on this computer, in the house or in a repository` })
    }
    for (const root of new Set([...skills.filter((skill) => !skill.managed).map((skill) => skill.root), global])) {
      for (const name of existsSync(root) ? readdirSync(root).filter((entry) => !entry.startsWith('.')) : []) {
        const path = join(root, name)
        if (lstatSync(path).isSymbolicLink() && !existsSync(path)) add({ severity: 'error', rule: 'dangling-link', file: path, message: 'link points nowhere; --collapse removes it', action: { type: 'remove-link', from: path } })
        else if (root === global && statSync(path).isDirectory() && !existsSync(join(path, 'SKILL.md'))) add({ severity: 'warning', rule: 'not-a-skill', file: path, message: 'folder in ~/.agents/skills without a SKILL.md; agents ignore it, so move it out' })
      }
    }
    return problems
  }
  const isHouse = existsSync(join(cwd, 'templates/.agents/skills'))
  const sources = new Map(skills.filter((skill) => skill.platform === 'agents').map((skill) => [skill.name, skill]))
  for (const skill of skills) {
    const file = join(skill.path, 'SKILL.md')
    if (skill.platform !== 'agents') {
      const source = sources.get(skill.name)
      if (!source) add({ severity: 'error', rule: 'host-only', file, message: 'host skill folders are generated; add the skill to .agents/skills and run `node tools/dev/surfaces.mjs sync`' })
      else if (source.hash !== skill.hash) add({ severity: 'error', rule: 'host-drift', file, message: 'differs from its .agents/skills source; edit the source and run `node tools/dev/surfaces.mjs sync`' })
      continue
    }
    if (isHouseSkill(house, skill)) {
      // A synced copy is only here because of the sync: Resnovas/.github lints and reviews
      // it at its template, so a downstream repository reports nothing about it.
      if (!isHouse) continue
      const template = join(cwd, 'templates/.agents/skills', basename(skill.path), 'SKILL.md')
      lint(skill, template, 'error')
      if (house.preferences.has(skill.name)) add({ severity: 'error', rule: 'preference-skill', file: template, message: `coding preferences are never their own skill; fold this into ${CODING_PREFERENCES}/references/${skill.name}.md` })
      continue
    }
    lint(skill, file, 'error')
    if (uses && !uses.get(skill.name.toLowerCase())) add({ severity: 'warning', rule: 'repo-skill-unused', file, message: 'repository skills must be used often; this one was not used in the window, so archive it or make it a house skill' })
  }
  if (isHouse) {
    const extra = join(cwd, 'skills')
    for (const name of existsSync(extra) ? readdirSync(extra).filter((entry) => existsSync(join(extra, entry, 'SKILL.md'))) : []) {
      add({ severity: 'warning', rule: 'extra-location', file: join(extra, name, 'SKILL.md'), message: 'skills/ is not one of the three locations; move it to templates/.agents/skills (house) or .agents/skills (this repository), or remove it' })
    }
  }
  return problems
}

/**
 * The skills whose placement Drex reviews, each with the location it sits in now:
 * `computer`, `house` or `repository`. Plugin skills, host copies and house skills synced
 * into a repository are left out: they are reviewed where they are made.
 *
 * @param options - `mode`, `cwd`, discovered `skills` and `house` from {@link houseSkills}.
 * @returns `{ skill, location, file, line }`, one per distinct skill text.
 * @example
 * placementCandidates({ mode: 'repo', cwd, skills, house })
 */
export function placementCandidates({ mode, cwd, skills, house }) {
  const isHouse = existsSync(join(cwd, 'templates/.agents/skills'))
  const seen = new Set()
  const out = []
  for (const skill of skills) {
    if (skill.managed || seen.has(skill.hash)) continue
    let location
    let file = join(skill.path, 'SKILL.md')
    if (mode === 'machine') {
      if (isHouseSkill(house, skill)) continue
      location = 'computer'
    } else if (skill.platform !== 'agents') {
      continue
    } else if (isHouseSkill(house, skill)) {
      if (!isHouse) continue
      location = 'house'
      file = join(cwd, 'templates/.agents/skills', basename(skill.path), 'SKILL.md')
    } else {
      location = 'repository'
    }
    seen.add(skill.hash)
    out.push({ skill, location, ...descriptionLine(dirname(file)) })
  }
  return out
}

/**
 * Problems as linter lines: `file:line: severity [rule] message`, then a count.
 *
 * @param problems - Result of {@link placementProblems}.
 * @param cwd - Paths under it are shown relative.
 * @returns Lines ending in a newline, or an empty string when there are no problems.
 * @example
 * process.stderr.write(formatProblems(problems, process.cwd()))
 */
export function formatProblems(problems, cwd) {
  if (!problems.length) return ''
  const shown = (path) => (inside(path, cwd) ? relative(cwd, path) : path).replaceAll('\\', '/')
  const errors = problems.filter((problem) => problem.severity === 'error').length
  const lines = problems.map((problem) => `${shown(problem.file)}:${problem.line}: ${problem.severity} [${problem.rule}] ${problem.message}`)
  return `${lines.join('\n')}\n\n${errors} errors, ${problems.length - errors} warnings.\n`
}

/**
 * Concrete steps `--collapse` would take on this computer, from the problems' actions.
 *
 * @param problems - Result of {@link placementProblems} in machine mode.
 * @param options - `home` and `date` (YYYY-MM-DD) for the archive folder.
 * @returns Steps with their source, destination and reason.
 * @example
 * collapsePlan(problems, { home: '/home/me', date: '2026-12-17' })
 */
export function collapsePlan(problems, { home, date }) {
  const taken = new Set()
  const archiveTarget = (platform, from) => {
    const base = join(home, '.agents/skills-archive', date, platform, basename(from))
    let target = base
    for (let suffix = 2; taken.has(target) || existsSync(target); suffix++) target = `${base}-${suffix}`
    taken.add(target)
    return target
  }
  return problems.filter((problem) => problem.action).map(({ action, rule, message }) => {
    const reason = `${rule}: ${message.split(';')[0]}`
    if (action.type === 'archive' || action.type === 'archive-and-link') return { ...action, to: archiveTarget(action.platform, action.from), reason }
    return { ...action, reason }
  })
}

/**
 * Move a skill folder or link, creating the destination's parent. Across file systems it copies
 * then removes, keeping a link as a link.
 *
 * @param from - Existing folder or link.
 * @param to - Destination path, which must not exist.
 * @example
 * moveEntry('/home/me/.claude/skills/x', '/home/me/.agents/skills/x')
 */
export function moveEntry(from, to) {
  mkdirSync(dirname(to), { recursive: true })
  try {
    renameSync(from, to)
  } catch (error) {
    if (error.code !== 'EXDEV') throw error
    cpSync(from, to, { recursive: true, verbatimSymlinks: true })
    rmSync(from, { recursive: true })
  }
}

/**
 * Carry out a collapse plan, recording every step in the archive's `manifest.jsonl`.
 * Moved skills are linked back to where they were, so every agent still finds them.
 *
 * @param steps - Result of {@link collapsePlan}.
 * @param options - `home` and `date`, matching the plan.
 * @returns The steps performed.
 * @example
 * applyCollapse(collapsePlan(problems, { home, date }), { home, date })
 */
export function applyCollapse(steps, { home, date }) {
  const manifest = join(home, '.agents/skills-archive', date, 'manifest.jsonl')
  for (const step of steps) {
    if (step.type === 'remove-link') {
      unlinkSync(step.from)
    } else {
      moveEntry(step.from, step.to)
      if (step.type === 'move-and-link') symlinkSync(step.to, step.from)
      if (step.type === 'archive-and-link') symlinkSync(step.link, step.from)
    }
    mkdirSync(dirname(manifest), { recursive: true })
    appendFileSync(manifest, `${JSON.stringify({ ...step, at: new Date().toISOString() })}\n`)
  }
  return steps
}
