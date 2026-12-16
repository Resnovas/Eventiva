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

import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { databaseSuites } from './database-suites.mjs';
import { stagedPaths } from './static-affected.mjs';

const root = resolve(import.meta.dirname, '../..');

/**
 * The affected tests for a set of changed paths, in two independent parts.
 *
 * `nx` runs the affected Nx test targets one at a time, leaving the PostgreSQL suites to CI: a single
 * suite such as the boundary tests holds 1.5 GB, so two side by side can double the peak. `tooling` runs every
 * root tooling test when a path is at the root or under tools, scripts or the workflows, since
 * those tests read root configuration and each other's modules. The tooling test files run one at
 * a time: several of them build the Nx project graph or TypeScript programs, and Node's default of
 * one file per core held several gigabytes at once. The commit gate runs each part as its own stage.
 *
 * @since 0.0.1
 * @param {Array<string>} paths - The changed paths, repository relative.
 * @param {Array<string>} toolingTests - Every root tooling test file, repository relative.
 * @returns {{ nx: Array<string> | null, tooling: Array<string> | null }} Node arguments for each part; null when the part has nothing to run.
 * @example
 * affectedPlan(['package.json'], ['tools/a.test.mjs']).tooling; // ['--test', '--test-concurrency=1', 'tools/a.test.mjs']
 * affectedPlan(['apps/server/src/main.ts'], ['tools/a.test.mjs']).tooling; // null
 */
export const affectedPlan = (paths, toolingTests) => {
    if (!paths.length) return { nx: null, tooling: null };
    const nx = ['node_modules/nx/dist/bin/nx.js', 'affected', '-t', 'test', '--stdin', `--exclude=${databaseSuites.join(',')}`, '--parallel=1'];
    const touchesTooling = paths.some(
        /**
         * Detect a root, tooling, script or workflow change, which can affect the root tooling tests.
         *
         * @param {string} path - One changed path.
         * @returns {boolean} Whether it is at the root or under tools, scripts or the workflows.
         */
        (path) => !path.includes('/') || /^(tools|scripts|\.github\/workflows)\//.test(path)
    );
    return { nx, tooling: touchesTooling && toolingTests.length ? ['--test', '--test-concurrency=1', ...toolingTests] : null };
};

/**
 * The commands an affected plan runs, in order. Only the Nx part reads the staged paths, from stdin; `node --test`
 * never reads stdin, so it gets none, because piping a large path list into it fails with EPIPE once it exits.
 *
 * @since 0.0.1
 * @param {{ nx: Array<string> | null, tooling: Array<string> | null }} plan - The plan from `affectedPlan`.
 * @param {Array<string>} paths - The staged paths.
 * @param {string | undefined} only - `nx`, `tooling` or undefined for both.
 * @returns {Array<{ argv: Array<string>, input?: string }>} Node arguments, with stdin for the Nx part.
 * @example
 * affectedSteps({ nx: null, tooling: ['--test', 'a.test.mjs'] }, ['package.json'], 'tooling'); // [{ argv: ['--test', 'a.test.mjs'] }]
 */
export const affectedSteps = (plan, paths, only) => [
    ...(only !== 'tooling' && plan.nx ? [{ argv: plan.nx, input: `${paths.join('\n')}\n` }] : []),
    ...(only !== 'nx' && plan.tooling ? [{ argv: plan.tooling }] : []),
];

/**
 * Read the `--only=` part selector, rejecting anything but `nx` or `tooling`.
 *
 * @param {Array<string>} argv - This script's arguments.
 * @returns {string | undefined} `nx`, `tooling` or undefined for both parts.
 */
const onlyPart = (argv) => {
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
    return only;
};

/**
 * Run one affected-test step and reject when it fails to start or exits unsuccessfully.
 *
 * @param {{ argv: Array<string>, input?: string }} step - The Node arguments, with stdin for the Nx part.
 * @returns {void} Nothing; a failed step throws.
 */
const runStep = (step) => {
    const result = spawnSync(process.execPath, step.argv, {
        cwd: root,
        stdio: [step.input === undefined ? 'ignore' : 'pipe', 'inherit', 'inherit'],
        input: step.input,
    });
    if (result.status !== 0 || result.error)
        throw new Error(
            `Affected tests failed: node ${step.argv.join(' ')} (${result.error?.message ?? result.signal ?? result.status}). Fix the affected test; do not replace it with full verification or bypass it.`
        );
};

/**
 * Run the affected tests for the staged paths: both parts by default, or one with `--only=nx` or `--only=tooling`.
 *
 * @param {Array<string>} argv - This script's arguments.
 * @returns {void} Nothing; a failed part throws.
 */
const main = (argv) => {
    const only = onlyPart(argv);
    const paths = stagedPaths(root);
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
    if (only !== 'tooling') console.log(`Affected tests: CI runs the PostgreSQL suites (${databaseSuites.join(', ')}).`);
    for (const step of affectedSteps(plan, paths, only)) runStep(step);
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
