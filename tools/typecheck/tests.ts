// Synced from Resnovas/.github templates/tools/typecheck/tests.ts. Edit it there,
// not here: the next house sync overwrites local edits.
//
// Type-checks every test project.
//
//   node tools/typecheck/tests.ts
//
// Nx turns off the inferred typecheck target for the test projects, because
// they set noEmit, so without this their type errors would only show up at
// run time, if at all. Runs on Node's built-in TypeScript support.

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const tsc = join(root, 'node_modules', '.bin', 'tsc')

const projects = readdirSync(join(root, 'tests'), { withFileTypes: true })
  .filter(
    /**
     * Select immediate test directories with an explicit TypeScript project configuration.
     *
     * @param entry - One directory entry directly under `tests`.
     * @returns Whether the entry is a directory containing a `tsconfig.json` file.
     */
    (entry) => entry.isDirectory() && existsSync(join(root, 'tests', entry.name, 'tsconfig.json')),
  )
  .map(
    /**
     * Keep compiler project paths workspace-relative for portable diagnostics.
     *
     * @param entry - A verified test project directory entry under `tests`.
     * @returns The workspace-relative path to that test project directory.
     */
    (entry) => `tests/${entry.name}`,
  )

// The test projects reference the packages' declaration output, so build
// everything first; Nx serves unchanged projects from its cache.
const build = spawnSync(
  join(root, 'node_modules', '.bin', 'nx'),
  ['run-many', '-t', 'build', '--output-style=static'],
  {
    cwd: root,
    stdio: ['ignore', 'ignore', 'inherit'],
  },
)
if (build.status !== 0) {
  console.error('The build failed, so the tests cannot be type-checked.')
  process.exit(1)
}

const failed: string[] = []
for (const project of projects) {
  // The base config's declaration output does not apply to a project that emits nothing.
  const result = spawnSync(
    tsc,
    ['-p', `${project}/tsconfig.json`, '--noEmit', '--declaration', 'false', '--declarationMap', 'false'],
    {
      cwd: root,
      stdio: 'inherit',
    },
  )
  if (result.status !== 0) failed.push(project)
}

if (failed.length > 0) {
  console.error(`Type errors in: ${failed.join(', ')}`)
  process.exit(1)
}
console.log(`All ${projects.length} test projects type-check.`)
