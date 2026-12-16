/**
 * @file tools/verification/static-affected.mjs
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

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { delimiter, join, matchesGlob, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(import.meta.dirname, '../..');
const WHOLE_LINT = 'nx run-many -t lint typecheck';
const SERIAL = '--parallel=1';
const LINTABLE = /\.[cm]?[jt]sx?$/;

/**
 * Whether a staged change alters what every lint run reads, so linting only the staged files would miss findings.
 *
 * The lint target's shared inputs (`lintTooling` and the file entries of `sharedGlobals` in `nx.json`) configure
 * ESLint and the TypeScript programs its type-aware rules build, and the lockfile pins the plugins. A change to any
 * of them can create a finding in a file that did not change.
 *
 * @since 0.0.1
 * @param {Array<string>} paths - The staged paths, repository relative.
 * @param {{ namedInputs: Record<string, Array<unknown>> }} nxJson - The parsed `nx.json`.
 * @returns {boolean} Whether a staged path is a shared lint input.
 * @example
 * lintToolingChanged(['eslint.config.mjs'], nxJson); // true
 * lintToolingChanged(['packages/contracts/src/action.ts'], nxJson); // false
 */
export const lintToolingChanged = (paths, nxJson) => {
    const globs = [...nxJson.namedInputs.lintTooling, ...nxJson.namedInputs.sharedGlobals]
        .filter(
            /**
             * Keep the workspace file patterns, not environment or runtime inputs.
             *
             * @param {unknown} input - One named input entry.
             * @returns {boolean} Whether it names workspace files.
             */
            (input) => typeof input === 'string' && input.startsWith('{workspaceRoot}/')
        )
        .map(
            /**
             * Make one pattern repository relative.
             *
             * @param {string} input - A `{workspaceRoot}/` pattern.
             * @returns {string} The glob.
             */
            (input) => input.slice('{workspaceRoot}/'.length)
        );
    return paths.some(
        /**
         * Match one staged path against the shared lint inputs.
         *
         * @param {string} path - One staged path.
         * @returns {boolean} Whether it is the lockfile or matches a shared input.
         */
        (path) =>
            path === 'pnpm-lock.yaml' ||
            globs.some(
                /**
                 * Match one glob.
                 *
                 * @param {string} glob - One shared input pattern.
                 * @returns {boolean} Whether the path matches it.
                 */
                (glob) => matchesGlob(path, glob)
            )
    );
};

/**
 * The paths each Nx `lint` target passes to ESLint, repository relative. Every target runs `eslint <paths>` from its
 * project root with the one root configuration, so these are exactly the files CI lints.
 *
 * @since 0.0.1
 * @param {{ nodes: Record<string, { data: { root: string, targets?: Record<string, { options?: { command?: string } }> } }> }} graph - The `graph` of `nx graph --file=stdout`.
 * @returns {Array<string>} Each linted path; `.` for the whole repository.
 * @example
 * lintScopes({ nodes: { a: { data: { root: 'apps/a', targets: { lint: { options: { command: 'eslint .' } } } } } } }); // ['apps/a']
 */
export const lintScopes = (graph) =>
    Object.values(graph.nodes).flatMap(
        /**
         * Read the paths one project's lint target covers.
         *
         * @param {{ data: { root: string, targets?: object } }} node - One project node.
         * @returns {Array<string>} The repository-relative paths, or none without a lint target.
         */
        (node) =>
            (node.data.targets?.lint?.options?.command?.split(/\s+/).slice(1) ?? [])
                .filter(
                    /**
                     * Drop ESLint flags.
                     *
                     * @param {string} argument - One command argument.
                     * @returns {boolean} Whether it is a path.
                     */
                    (argument) => argument && !argument.startsWith('-')
                )
                .map(
                    /**
                     * Resolve one path against the project root.
                     *
                     * @param {string} path - A path relative to the project root.
                     * @returns {string} The repository-relative path.
                     */
                    (path) => posix.normalize(posix.join(node.data.root, path))
                )
    );

/**
 * The staged files a lint target covers: source files inside a lint scope.
 *
 * @since 0.0.1
 * @param {Array<string>} paths - The staged paths that still exist.
 * @param {Array<string>} scopes - The paths from `lintScopes`.
 * @returns {Array<string>} The files to lint.
 * @example
 * lintedFiles(['apps/a/src/b.ts', 'apps/a/README.md', 'scripts/c.mjs'], ['apps/a']); // ['apps/a/src/b.ts']
 */
export const lintedFiles = (paths, scopes) =>
    paths.filter(
        /**
         * Keep a source file inside a lint scope.
         *
         * @param {string} path - One staged path.
         * @returns {boolean} Whether a lint target lints it.
         */
        (path) =>
            LINTABLE.test(path) &&
            scopes.some(
                /**
                 * Check one scope.
                 *
                 * @param {string} scope - A linted path.
                 * @returns {boolean} Whether the path is that file or inside that directory.
                 */
                (scope) => scope === '.' || path === scope || path.startsWith(`${scope}/`)
            )
    );

/**
 * Quote one argument for `/bin/sh`.
 *
 * @param {string} value - The argument.
 * @returns {string} The single-quoted argument.
 */
const quote = (value) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * The commit gate's static stage: every `verify:static` command, run one at a time with Nx limited to one task.
 *
 * Builds, the boundary audits and the security scan stay whole-workspace: unchanged builds replay from the Nx cache,
 * and the audits check graph-wide and repository-wide properties. Typecheck narrows to the affected projects. Lint
 * narrows further, to the staged files themselves: a project's `eslint .` builds a type-aware program for every file
 * in it (2 GB for the server), while ESLint on a few files stays near 600 MB. When a shared lint input changes, every
 * file may gain a finding, so lint falls back to the affected projects. CI lints every affected project in full.
 * Deriving the list from `verify:static` means a check added there reaches the hook without a second edit.
 *
 * @since 0.0.1
 * @param {string} script - The `verify:static` script, commands joined by ` && `.
 * @param {Array<string> | 'affected'} lint - The staged files to lint, or `affected` to lint the affected projects.
 * @returns {Array<{ command: string, stdin: boolean }>} Commands in `verify:static` order; `stdin` ones read the staged paths.
 * @example
 * stagedStatic('nx run-many -t build && nx run-many -t lint typecheck', ['a.ts']).map((step) => step.command);
 * // ['nx run-many -t build --parallel=1', 'nx affected -t typecheck --stdin --parallel=1', "eslint --max-warnings=0 --no-warn-ignored 'a.ts'"]
 */
export const stagedStatic = (script, lint) =>
    script.split(' && ').flatMap(
        /**
         * Serialize Nx and narrow the whole-workspace lint and typecheck.
         *
         * @param {string} command - One `verify:static` command.
         * @returns {Array<{ command: string, stdin: boolean }>} The commands the hook runs for it.
         */
        (command) => {
            if (command !== WHOLE_LINT)
                return [{ command: command.startsWith('nx ') ? `${command} ${SERIAL}` : command, stdin: false }];
            const typecheck = { command: `nx affected -t typecheck --stdin ${SERIAL}`, stdin: true };
            if (lint === 'affected') return [typecheck, { command: `nx affected -t lint --stdin ${SERIAL}`, stdin: true }];
            if (!lint.length) return [typecheck];
            return [typecheck, { command: `eslint --max-warnings=0 --no-warn-ignored ${lint.map(quote).join(' ')}`, stdin: false }];
        }
    );

/**
 * The staged paths in a repository. A commit that deletes or adds a large tree stages tens of thousands of paths,
 * whose names exceed `execFileSync`'s default 1 MiB output buffer, so the buffer is sized for that.
 *
 * @since 0.0.1
 * @param {string} cwd - The repository root.
 * @returns {Array<string>} Every staged path, renames shown as a delete and an add.
 * @example
 * stagedPaths(process.cwd()); // ['tools/verification/static-affected.mjs']
 */
export const stagedPaths = (cwd) =>
    execFileSync('git', ['diff', '--cached', '--name-only', '--no-renames', '-z'], {
        cwd,
        encoding: 'utf8',
        maxBuffer: 1024 * 1024 * 1024,
    })
        .split('\0')
        .filter(Boolean);

/**
 * Choose what the hook lints: the affected projects when a shared lint input changed, otherwise the staged files a
 * lint target covers, found from the project graph Nx prints.
 *
 * @param {Array<string>} paths - The staged paths.
 * @param {object} env - The environment for Nx.
 * @returns {Array<string> | 'affected'} The files to lint, or `affected`.
 */
const lintSelection = (paths, env) => {
    if (lintToolingChanged(paths, JSON.parse(readFileSync(join(root, 'nx.json'), 'utf8')))) return 'affected';
    const candidates = paths.filter(
        /**
         * Keep a source file that still exists; deleted files have nothing to lint.
         *
         * @param {string} path - One staged path.
         * @returns {boolean} Whether to consider it.
         */
        (path) => LINTABLE.test(path) && existsSync(join(root, path))
    );
    if (!candidates.length) return [];
    const printed = execFileSync('nx', ['graph', '--file=stdout'], { cwd: root, env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    return lintedFiles(candidates, lintScopes(JSON.parse(printed.slice(printed.indexOf('{'))).graph));
};

/**
 * Run the staged static stage one command at a time, stopping at the first failure.
 *
 * The first command builds every package, and each later command reads what it emitted. Running one command at a
 * time, each with one Nx task, keeps the stage's peak memory at its largest single process instead of their sum:
 * together they once exhausted a 7 GB machine.
 *
 * @returns {void} Nothing; a failed command throws.
 */
const main = () => {
    const paths = stagedPaths(root);
    const script = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts['verify:static'];
    const env = { ...process.env, PATH: [join(root, 'node_modules/.bin'), process.env.PATH].join(delimiter) };
    const input = `${paths.join('\n')}\n`;
    const lint = script.split(' && ').includes(WHOLE_LINT) ? lintSelection(paths, env) : [];
    for (const step of stagedStatic(script, lint)) {
        const result = spawnSync(step.command, {
            cwd: root,
            env,
            shell: true,
            stdio: [step.stdin ? 'pipe' : 'ignore', 'inherit', 'inherit'],
            input: step.stdin ? input : undefined,
        });
        if (result.status !== 0 || result.error)
            throw new Error(
                `Static verification failed: ${step.command.slice(0, 200)} (${result.error?.message ?? result.signal ?? result.status}). Fix the reported source; do not bypass the gate.`
            );
    }
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
