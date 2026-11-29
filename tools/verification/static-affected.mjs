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
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeFailures, runConcurrently } from './processes.mjs';

const root = resolve(import.meta.dirname, '../..');
const WHOLE_LINT = 'nx run-many -t lint typecheck';

/**
 * How many Nx tasks the commit gate's static commands run at once: half the machine.
 *
 * Builds, lint and typecheck carry no timing contracts, so they may use far more than the two
 * workers `nx.json` grants every run; half the cores leaves room for the checks running beside
 * them and for other work on the machine. Tests keep the `nx.json` limit (see `affected.mjs`).
 *
 * @since 0.0.1
 * @param {number} [cores] - The cores available; defaults to this machine's.
 * @returns {number} The `--parallel` value, never below the `nx.json` default of 2.
 * @example
 * staticParallelism(24); // 12
 */
export const staticParallelism = (cores = availableParallelism()) => Math.max(2, Math.floor(cores / 2));

/**
 * The commit gate's static stage: every `verify:static` command, with lint and typecheck narrowed
 * to the projects the staged paths affect and every Nx command given `parallel` workers.
 *
 * Building every package stays whole-workspace, because the boundary audits read every emitted
 * declaration and unchanged builds replay from the Nx cache. The boundary audits and the security
 * scan stay whole-workspace too: they check graph-wide and repository-wide properties. Deriving the
 * list from `verify:static` means a check added there reaches the hook without a second edit.
 *
 * @since 0.0.1
 * @param {string} script - The `verify:static` script, commands joined by ` && `.
 * @param {{ parallel?: number }} [options] - `parallel` is appended to every Nx command when given.
 * @returns {Array<{ command: string, stdin: boolean }>} Commands in `verify:static` order; `stdin` ones read the staged paths.
 * @example
 * stagedStatic('nx run-many -t build && nx run-many -t lint typecheck', { parallel: 12 }).map((step) => step.command);
 * // ['nx run-many -t build --parallel=12', 'nx affected -t lint typecheck --stdin --parallel=12']
 */
export const stagedStatic = (script, { parallel } = {}) =>
    script.split(' && ').map(
        /**
         * Narrow the whole-workspace lint and typecheck to the affected projects.
         *
         * @param {string} command - One `verify:static` command.
         * @returns {{ command: string, stdin: boolean }} The command the hook runs.
         */
        (command) => {
            const step =
                command === WHOLE_LINT
                    ? { command: 'nx affected -t lint typecheck --stdin', stdin: true }
                    : { command, stdin: false };
            return parallel && step.command.startsWith('nx ') ? { ...step, command: `${step.command} --parallel=${parallel}` } : step;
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
 * Run the staged static stage: the first `verify:static` command alone, then every other one at once.
 *
 * The first command builds every package, and each later command reads what it emitted (the
 * boundary audits read the declarations; lint and typecheck depend on the builds), so it runs first
 * and on its own. The later commands only read, so they run concurrently, which bounds the stage by
 * the slowest of them rather than their sum. `static-affected.test.mjs` pins that the build comes first.
 *
 * @returns {Promise<void>} Resolves when every command passed; a failure rejects.
 */
const main = async () => {
    const paths = stagedPaths(root);
    const script = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts['verify:static'];
    const env = { ...process.env, PATH: [join(root, 'node_modules/.bin'), process.env.PATH].join(delimiter) };
    const input = `${paths.join('\n')}\n`;
    const [first, ...rest] = stagedStatic(script, { parallel: staticParallelism() });
    const built = spawnSync(first.command, {
        cwd: root,
        env,
        shell: true,
        stdio: [first.stdin ? 'pipe' : 'ignore', 'inherit', 'inherit'],
        input: first.stdin ? input : undefined,
    });
    if (built.status !== 0 || built.error)
        throw new Error(
            `Static verification failed: ${first.command} (${built.error?.message ?? built.signal ?? built.status}). Fix the reported source; do not bypass the gate.`
        );
    const failures = await runConcurrently(
        rest.map(
            /**
             * Describe one later command for the concurrent runner.
             *
             * @param {{ command: string, stdin: boolean }} step - One staged static command.
             * @returns {{ label: string, argv: Array<string>, shell: boolean, input?: string }} The job.
             */
            (step) => ({ label: step.command, argv: [step.command], shell: true, ...(step.stdin ? { input } : {}) })
        ),
        { cwd: root, env }
    );
    if (failures.length)
        throw new Error(`Static verification failed: ${describeFailures(failures)}. Fix the reported source; do not bypass the gate.`);
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
