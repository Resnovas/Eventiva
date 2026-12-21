#!/usr/bin/env node
// Synced from Resnovas/.github templates/tools/skills-audit/skills-audit.mjs. Edit it there.
// Command-line front end for the cross-agent skills audit. See docs/skills-audit.md.

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { applyArchive, archivePlan, audit, DEFAULT_BUDGET, display, formatInventory, formatReport, inventory, logUsage } from './lib/audit.mjs'
import { decide, LOCATIONS, reviewPlacement, runProgram } from './lib/drex.mjs'
import { applyCollapse, collapsePlan, formatProblems, houseList, houseSkills, MAX_DESCRIPTION } from './lib/placement.mjs'

const usage = `Usage:
  node tools/skills-audit/skills-audit.mjs [lint] [--repo <dir>] [--personal-only] [--since <days>] [--budget <chars>] [--json] [--no-drex] [--collapse | --archive] [--yes]
  node tools/skills-audit/skills-audit.mjs check [--staged] [--repo <dir>]   (the pre-commit check)
  node tools/skills-audit/skills-audit.mjs decide <skill folder> <${Object.keys(LOCATIONS).join('|')}> --reason <text> [--repo <dir>]
  node tools/skills-audit/skills-audit.mjs list [--csv] [--max-description <chars>]   (every distinct skill this computer can load, plus the house's)
  node tools/skills-audit/skills-audit.mjs house-list [--write]
  node tools/skills-audit/skills-audit.mjs log-usage   (Claude Code PostToolUse hook; reads the event on stdin)

Without --repo it audits this computer's skill folders and user-level rule files.
lint prints only placement and description problems, like a linter. Any error exits 1.
Drex reviews where each new or changed skill belongs; --no-drex skips it.
Descriptions may be at most --max-description characters (default 120), because agents load them every turn.
check lints this repository's skills (with --staged, only those staged for commit).
decide settles a placement Drex was unsure of, and teaches Drex the answer.
--collapse fixes placement on this computer: house skills are archived, and skills
elsewhere move into ~/.agents/skills and are linked back. --archive moves the audit's
"archive" candidates. Both go to ~/.agents/skills-archive/<date>/ after confirmation
and only work in machine mode.`

const home = process.env.SKILLS_AUDIT_HOME || homedir()
// In Resnovas/.github the house list is its templates folder; elsewhere, house-skills.json beside this tool.
const houseDir = process.env.SKILLS_AUDIT_HOUSE || fileURLToPath(new URL('../../templates/.agents/skills', import.meta.url))

if (process.argv[2] === 'log-usage') {
  // A hook must never block the agent: log what it can and always exit 0.
  try {
    logUsage(readFileSync(0, 'utf8'), { home, now: Date.now() })
  } catch (error) {
    console.error(`skills-audit log-usage: ${error.message}`)
  }
  process.exit(0)
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  allowNegative: true,
  options: {
    repo: { type: 'string' }, 'personal-only': { type: 'boolean' }, since: { type: 'string', default: '90' },
    budget: { type: 'string', default: String(DEFAULT_BUDGET) }, json: { type: 'boolean' }, archive: { type: 'boolean' }, collapse: { type: 'boolean' },
    yes: { type: 'boolean' }, help: { type: 'boolean' }, drex: { type: 'boolean', default: true }, staged: { type: 'boolean' }, reason: { type: 'string' },
    write: { type: 'boolean' }, csv: { type: 'boolean' }, 'max-description': { type: 'string', default: String(MAX_DESCRIPTION) },
  },
})
if (values.help) {
  console.log(usage)
  process.exit(0)
}
const command = positionals[0] ?? 'report'
const sinceDays = Number(values.since)
const budget = Number(values.budget)
const maxDescription = Number(values['max-description'])
const arity = { report: 0, lint: 1, check: 1, decide: 3, 'house-list': 1, list: 1 }
if (!(sinceDays > 0) || !(budget > 0) || !(maxDescription > 0) || arity[command] !== positionals.length || (values.archive && values.collapse) || (command === 'decide' && !values.reason)) {
  console.error(`Invalid arguments.\n\n${usage}`)
  process.exit(2)
}
if ((values.archive || values.collapse) && (values.repo || command === 'check')) {
  console.error('--archive and --collapse work in machine mode only. Repository skills are rendered or committed: change them at their source instead.')
  process.exit(2)
}

if (command === 'list') {
  process.stdout.write(formatInventory(inventory({ home, houseDir, maxDescription }), values.csv ? 'csv' : 'md', home))
  process.exit(0)
}

if (command === 'house-list') {
  // Written into the template beside this tool, so synced repositories know which skills are the house's.
  if (!existsSync(houseDir)) {
    console.error('house-list runs in Resnovas/.github, which holds templates/.agents/skills.')
    process.exit(2)
  }
  const text = houseList(houseSkills(houseDir, ''))
  if (values.write) writeFileSync(join(dirname(dirname(houseDir)), 'tools/skills-audit/house-skills.json'), text)
  process.stdout.write(text)
  process.exit(0)
}

const cwd = resolve(values.repo ?? process.cwd())
const real = (path) => (existsSync(path) ? realpathSync(path) : resolve(path))
const inside = (path, folder) => path === folder || path.startsWith(`${folder}${sep}`)

if (command === 'decide') {
  const folder = real(positionals[1].endsWith('SKILL.md') ? dirname(positionals[1]) : positionals[1])
  const mode = values.repo ? 'repo' : inside(folder, real(join(home, '.agents/skills'))) ? 'machine' : 'repo'
  const report = audit({ mode, home, cwd, now: Date.now(), sinceDays, budget, personalOnly: false, houseDir })
  const found = report.candidates.find((candidate) => real(candidate.skill.path) === folder || real(dirname(candidate.file)) === folder)
  if (!found) {
    console.error(`No reviewable skill at ${positionals[1]}. Give the skill's folder in ~/.agents/skills, this repository's .agents/skills or, in Resnovas/.github, templates/.agents/skills.`)
    process.exit(2)
  }
  decide({ home, skill: found.skill, location: found.location, verdict: positionals[2], reason: values.reason })
  console.log(`Recorded: ${found.skill.name} belongs in ${positionals[2]}. Drex will see this as a precedent from now on.`)
  process.exit(0)
}

const mode = values.repo || command === 'check' ? 'repo' : 'machine'
const report = audit({ mode, home, cwd, now: Date.now(), sinceDays, budget, personalOnly: Boolean(values['personal-only']), houseDir, maxDescription })
let { candidates, problems } = { candidates: report.candidates, problems: report.problems }
if (command === 'check' && values.staged) {
  // Only skills staged for this commit, so the hook asks Drex about what is new or changed.
  const names = execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR'], { cwd, encoding: 'utf8' }).split('\n')
  const folders = [...new Set(names.flatMap((path) => {
    const match = /^((?:.*\/)?(?:\.agents\/skills|skills))\/([^/]+)\//.exec(path)
    return match ? [join(cwd, match[1], match[2])] : []
  }))]
  const staged = (file) => folders.some((folder) => inside(file, folder))
  problems = problems.filter((problem) => staged(problem.file))
  candidates = candidates.filter((candidate) => staged(candidate.file) || staged(join(candidate.skill.path, 'SKILL.md')))
}
const review = values.drex && candidates.length ? await reviewPlacement(candidates, { home, env: process.env, fetch: globalThis.fetch, run: runProgram }) : undefined
if (review) problems = [...problems, ...review.problems]
report.problems = problems
const errors = problems.filter((problem) => problem.severity === 'error').length
if (command !== 'report') process.stdout.write(values.json ? `${JSON.stringify(problems, null, 2)}\n` : formatProblems(problems, report.cwd) || 'No skill problems.\n')
else process.stdout.write(values.json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report))
if (review && !values.json) console.error(`Drex placement review: ${review.asked} asked, ${review.local} by the local model, ${review.cached} from cache, ${review.escalated} settled by an agent.`)

const date = new Date().toISOString().slice(0, 10)
const plan = values.collapse ? collapsePlan(report.problems, { home, date }) : values.archive ? archivePlan(report, { home, date }) : undefined
if (plan) {
  if (!plan.length) {
    console.log('\nNothing to move.')
  } else {
    console.log(`\n${values.collapse ? 'Collapse' : 'Archive'} plan:`)
    for (const step of plan) console.log(`  ${step.type ?? 'archive'}: ${display(step.from, home)}${step.to ? ` -> ${display(step.to, home)}` : ''}  (${step.reason})`)
    let confirmed = values.yes
    if (!confirmed) {
      if (!process.stdin.isTTY) {
        console.error('Refusing to move skills without a terminal to confirm. Review the plan, then rerun with --yes.')
        process.exit(1)
      }
      const prompt = createInterface({ input: process.stdin, output: process.stdout })
      confirmed = /^y(?:es)?$/i.test((await prompt.question(`Carry out ${plan.length} steps? [y/N] `)).trim())
      prompt.close()
    }
    if (confirmed) {
      const done = values.collapse ? applyCollapse(plan, { home, date }) : applyArchive(plan)
      console.log(`Done: ${done.length} steps. Each is recorded in the archive's manifest.jsonl. Rerun the audit to check what is left.`)
    } else {
      console.log('Cancelled; nothing moved.')
    }
  }
}
// Problems fail the run like a linter, so an agent running the tool knows to fix them.
process.exitCode = errors && !plan ? 1 : 0
