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
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(import.meta.dirname, '../..');
const WHOLE_LINT = 'nx run-many -t lint typecheck';

/**
 * The commit gate's static stage: every `verify:static` command, with lint and typecheck narrowed
 * to the projects the staged paths affect.
 *
 * Building every package stays whole-workspace, because the boundary audits read every emitted
 * declaration and unchanged builds replay from the Nx cache. The boundary audits and the security
 * scan stay whole-workspace too: they check graph-wide and repository-wide properties. Deriving the
 * list from `verify:static` means a check added there reaches the hook without a second edit.
 *
 * @since 0.0.1
 * @param {string} script - The `verify:static` script, commands joined by ` && `.
 * @returns {Array<{ command: string, stdin: boolean }>} Commands to run in order; `stdin` ones read the staged paths.
 * @example
 * stagedStatic('nx run-many -t build && nx run-many -t lint typecheck').map((step) => step.command);
 * // ['nx run-many -t build', 'nx affected -t lint typecheck --stdin']
 */
export const stagedStatic = (script) =>
    script.split(' && ').map(
        /**
         * Narrow the whole-workspace lint and typecheck to the affected projects.
         *
         * @param {string} command - One `verify:static` command.
         * @returns {{ command: string, stdin: boolean }} The command the hook runs.
         */
        (command) =>
            command === WHOLE_LINT
                ? { command: 'nx affected -t lint typecheck --stdin', stdin: true }
                : { command, stdin: false }
    );

/**
 * Run the staged static stage and stop at the first failure.
 *
 * @returns {void} Nothing; a failed command throws.
 */
const main = () => {
    const paths = execFileSync('git', ['diff', '--cached', '--name-only', '--no-renames', '-z'], {
        cwd: root,
        encoding: 'utf8',
    })
        .split('\0')
        .filter(Boolean);
    const script = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts['verify:static'];
    const env = { ...process.env, PATH: [join(root, 'node_modules/.bin'), process.env.PATH].join(delimiter) };
    for (const { command, stdin } of stagedStatic(script)) {
        const result = spawnSync(command, {
            cwd: root,
            env,
            shell: true,
            stdio: [stdin ? 'pipe' : 'ignore', 'inherit', 'inherit'],
            input: stdin ? `${paths.join('\n')}\n` : undefined,
        });
        if (result.status !== 0 || result.error)
            throw new Error(
                `Static verification failed: ${command} (${result.error?.message ?? result.signal ?? result.status}). Fix the reported source; do not bypass the gate.`
            );
    }
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
