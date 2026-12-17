/**
 * @file tools/verification/ci-scope.mjs
 *
 * Copyright 2026 Jonathan Stevens trading as Resnovas. All rights reserved.
 * Licensed under the Fair Core License, Version 1.0, MIT Future License
 * (FCL-1.0-MIT); see LICENSE. You may not move, change, disable or circumvent
 * the licence key functionality, or modify any part of the software that the
 * licence key protects.
 *
 * Contributions are made under the Developer Certificate of Origin (DCO.md) and
 * the Contributing Guidelines (CONTRIBUTING.md), subject to the Code of Conduct
 * (CODE_OF_CONDUCT.md) and the Cooperation Commitment (COOPERATION_COMMITMENT.md).
 *
 * DELETING THIS NOTICE AUTOMATICALLY VOIDS YOUR LICENSE.
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Directories whose Markdown is read by code, tests or generators, so a change there is never docs-only.
 */
const CODE_DIRECTORIES = new Set([
    'apps',
    'packages',
    'tests',
    'tools',
    'ai-docs',
    'storage',
    'scripts',
    'examples',
    'externals',
]);

/**
 * Documentation files that a CI tool parses as data rather than prose.
 * The verification registry drives `tools/verification/run.mjs`.
 */
const MACHINE_READ_DOCS = new Set(['docs/verification/registry.md']);

/**
 * Changes that must run everything even on a pull request: the CI definition itself and the Nx
 * Cloud Workers configuration under `.nx/workflows/`, which Nx affected cannot see, and the
 * workspace manifest, whose catalogue and overrides reach every project without changing their own
 * manifests.
 *
 * @since 0.0.1
 * @param {string} path - A repository-relative path from `git diff --name-only`.
 * @returns {boolean} Whether the path forces a full run.
 * @example
 * forcesFullRun('.github/workflows/ci.yml'); // true
 */
export const forcesFullRun = (path) =>
    path === '.github/workflows/ci.yml' ||
    path.startsWith('.github/actions/') ||
    path.startsWith('.nx/workflows/') ||
    path === 'pnpm-workspace.yaml';

/**
 * Whether one changed path cannot affect any CI job other than the always-run checks.
 *
 * Prose outside the code directories, everything under `docs/` except machine-read files, and
 * GitHub's issue and pull request templates qualify. Workflow and action definitions never do,
 * because a pull request changing CI must exercise the changed CI.
 *
 * @since 0.0.1
 * @param {string} path - A repository-relative path from `git diff --name-only`.
 * @returns {boolean} Whether the path is documentation only.
 * @example
 * isDocsOnlyPath('docs/foundation.md'); // true
 * isDocsOnlyPath('apps/server/README.md'); // false
 */
export const isDocsOnlyPath = (path) => {
    if (MACHINE_READ_DOCS.has(path)) return false;
    if (path.startsWith('.github/workflows/') || path.startsWith('.github/actions/')) return false;
    if (path.startsWith('docs/')) return true;
    if (path.startsWith('.github/ISSUE_TEMPLATE/') || path.startsWith('.github/images/')) return true;
    const top = path.includes('/') ? path.slice(0, path.indexOf('/')) : '';
    return path.endsWith('.md') && !CODE_DIRECTORIES.has(top);
};

/**
 * Decide how much of CI one event must run.
 *
 * Pushes, merge queue groups, manual and scheduled runs are the safety net and always run
 * everything. A pull request runs only what its changes affect, and nothing beyond the always-run
 * checks when every change is documentation. A pull request that changes CI itself, or whose
 * changed paths are unknown, runs everything rather than guessing.
 *
 * @since 0.0.1
 * @param {string} event - The GitHub event name.
 * @param {Array<string> | null} paths - The pull request's changed paths, or null when unknown.
 * @returns {'full' | 'affected' | 'docs'} The CI scope.
 * @example
 * classify('pull_request', ['docs/storage.md']); // 'docs'
 * classify('merge_group', ['docs/storage.md']); // 'full'
 */
export const classify = (event, paths) => {
    if (event !== 'pull_request' || paths === null || paths.some(forcesFullRun)) return 'full';
    return paths.every(isDocsOnlyPath) ? 'docs' : 'affected';
};

/**
 * Read the paths a pull request merge commit changes against its base, its first parent.
 *
 * @param {string} cwd - The checkout to inspect.
 * @returns {Array<string> | null} The changed paths, or null when the first parent is missing.
 */
const changedPaths = (cwd) => {
    try {
        const output = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', 'HEAD^1', 'HEAD'], {
            cwd,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        return output.split('\0').filter(Boolean);
    } catch {
        return null;
    }
};

/**
 * Classify the current GitHub Actions event and publish `scope`, `nx-base` and `nx-head` outputs.
 *
 * `nx-base` is the merge commit's first parent on every pull request, so jobs can diff the change
 * even when the scope is full; it is empty for other events.
 *
 * @param {NodeJS.ProcessEnv} env - The process environment: GITHUB_EVENT_NAME and GITHUB_OUTPUT.
 * @returns {string} The scope written.
 */
const main = (env) => {
    const root = resolve(import.meta.dirname, '../..');
    const event = env.GITHUB_EVENT_NAME ?? '';
    const paths = event === 'pull_request' ? changedPaths(root) : null;
    const scope = classify(event, paths);
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    const base = paths === null ? '' : execFileSync('git', ['rev-parse', 'HEAD^1'], { cwd: root, encoding: 'utf8' }).trim();
    const lines = [`scope=${scope}`, `nx-base=${base}`, `nx-head=${head}`];
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
    console.log(`CI scope for ${event}: ${scope}`);
    if (paths !== null) console.log(`${paths.length} changed path(s):\n  ${paths.join('\n  ')}`);
    return scope;
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.env);
