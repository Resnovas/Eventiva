/**
 * @file tools/verification/affected.mjs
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
import { globSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { databaseSuites } from './database-suites.mjs';

const root = resolve(import.meta.dirname, '../..');

/**
 * The affected tests for a set of changed paths, in two independent parts.
 *
 * `nx` runs the affected Nx test targets, leaving the PostgreSQL suites to CI. `tooling` runs every
 * root tooling test when a path is at the root or under tools, scripts or the workflows, since
 * those tests read root configuration and each other's modules. The parts share nothing, so the
 * commit gate runs the tooling tests beside the static checks and the Nx tests last, on a quieter
 * machine, because suites such as the telemetry child-process budgets are timing sensitive.
 *
 * @since 0.0.1
 * @param {Array<string>} paths - The changed paths, repository relative.
 * @param {Array<string>} toolingTests - Every root tooling test file, repository relative.
 * @returns {{ nx: Array<string> | null, tooling: Array<string> | null }} Node arguments for each part; null when the part has nothing to run.
 * @example
 * affectedPlan(['package.json'], ['tools/a.test.mjs']).tooling; // ['--test', 'tools/a.test.mjs']
 * affectedPlan(['apps/server/src/main.ts'], ['tools/a.test.mjs']).tooling; // null
 */
export const affectedPlan = (paths, toolingTests) => {
    if (!paths.length) return { nx: null, tooling: null };
    const nx = ['node_modules/nx/dist/bin/nx.js', 'affected', '-t', 'test', '--stdin', `--exclude=${databaseSuites.join(',')}`];
    const touchesTooling = paths.some(
        /**
         * Detect a root, tooling, script or workflow change, which can affect the root tooling tests.
         *
         * @param {string} path - One changed path.
         * @returns {boolean} Whether it is at the root or under tools, scripts or the workflows.
         */
        (path) => !path.includes('/') || /^(tools|scripts|\.github\/workflows)\//.test(path)
    );
    return { nx, tooling: touchesTooling && toolingTests.length ? ['--test', ...toolingTests] : null };
};

/**
 * Run the affected tests for the staged paths: both parts by default, or one with `--only=nx` or `--only=tooling`.
 *
 * @param {Array<string>} argv - This script's arguments.
 * @returns {void} Nothing; a failed part throws.
 */
const main = (argv) => {
    const only = argv.find(
        /**
         * Find the part selector.
         *
         * @param {string} argument - One argument.
         * @returns {boolean} Whether it selects a part.
         */
        (argument) => argument.startsWith('--only=')
    )?.slice('--only='.length);
    if (only !== undefined && only !== 'nx' && only !== 'tooling')
        throw new Error(`Unknown --only=${only}; use --only=nx or --only=tooling.`);
    const paths = execFileSync('git', ['diff', '--cached', '--name-only', '--no-renames', '-z'], {
        cwd: root,
        encoding: 'utf8',
    })
        .split('\0')
        .filter(Boolean);
    if (
        paths.some(
            /**
             * Detect a path Nx's line-based stdin cannot carry.
             *
             * @param {string} path - One changed path.
             * @returns {boolean} Whether it contains a newline.
             */
            (path) => path.includes('\n')
        )
    )
        throw new Error('Rename newline-containing paths before testing; Nx stdin accepts one path per line.');
    if (!paths.length) {
        console.log('Affected tests: no staged paths.');
        return;
    }
    const plan = affectedPlan(paths, globSync('tools/**/*.test.mjs', { cwd: root }).sort());
    const commands = [];
    if (only !== 'tooling') {
        console.log(`Affected tests: CI runs the PostgreSQL suites (${databaseSuites.join(', ')}).`);
        commands.push(plan.nx);
    }
    if (only !== 'nx' && plan.tooling) commands.push(plan.tooling);
    for (const command of commands) {
        const result = spawnSync(process.execPath, command, {
            cwd: root,
            stdio: ['pipe', 'inherit', 'inherit'],
            input: paths.join('\n') + '\n',
        });
        if (result.status !== 0 || result.error)
            throw new Error(
                `Affected tests failed: node ${command.join(' ')} (${result.error?.message ?? result.signal ?? result.status}). Fix the affected test; do not replace it with full verification or bypass it.`
            );
    }
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
