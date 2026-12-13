/**
 * @file tools/verification/pipeline.mjs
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
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeFailures, runConcurrently } from './processes.mjs';

const root = resolve(import.meta.dirname, '../..');

/**
 * Full acceptance remains available locally and required in CI, separate from commit admission.
 *
 * @since 0.0.1
 * @example
 * for (const argv of verificationStages) spawnSync(process.execPath, argv);
 */
export const verificationStages = [
    ['--run', 'verify:static'],
    ['--run', 'check'],
    ['tests/telemetry/benchmark/check.mjs'],
    [
        '--test',
        'tools/resources/boundaries.test.mjs',
        'tools/resources/types.test.mjs',
        'tools/verification/run.test.mjs',
        'tools/verification/hook.test.mjs',
        'tools/verification/affected-inputs.test.mjs',
        'tools/verification/ci-scope.test.mjs',
        'tools/verification/ci-tasks.test.mjs',
        'tools/verification/format-scope.test.mjs',
        'tools/verification/static-affected.test.mjs',
        'tools/verification/processes.test.mjs',
        'tools/verification/typecheck-inputs.test.mjs',
        'tools/function-telemetry/structure.test.mjs',
    ],
    ['node_modules/nx/dist/bin/nx.js', 'run-many', '-t', 'test', 'build', 'parity'],
    ['node_modules/nx/dist/bin/nx.js', 'run-many', '-t', 'smoke'],
    ['--run', 'verify:features'],
];

/**
 * The commit gate's stages for the staged tree. The commands within a stage run at the same time.
 *
 * The first stage runs the static gate beside the root tooling tests: both only read the tree, and
 * neither carries a timing contract, so together they take as long as the slower of them. The Nx
 * affected tests run last and alone, because suites such as the telemetry child-process budgets are
 * timing sensitive and a machine busy with lint and typecheck workers would make them flaky. Both
 * parts of `test:affected` keep going through the package script, so removing it fails the gate
 * rather than silently skipping tests.
 *
 * @since 0.0.1
 * @example
 * stagedStages.flat().map((argv) => argv.join(' '));
 */
export const stagedStages = [
    [['tools/verification/static-affected.mjs'], ['--run', 'test:affected', '--', '--only=tooling']],
    [['--run', 'test:affected', '--', '--only=nx']],
];

/**
 * The default after-stage hook: a full local run has no staged snapshot to re-check.
 *
 * @returns {undefined} Nothing.
 */
const noStageCheck = () => undefined;

/**
 * Run one stage: a single command streams its output; several run concurrently and replay each command's output.
 *
 * @param {Array<Array<string>>} stage - The stage's commands, each as Node arguments.
 * @param {object} env - The environment for each command.
 * @returns {Promise<Array<object>>} The stage's failures, empty when every command passed.
 */
const runStage = async (stage, env) => {
    if (stage.length === 1) {
        const [argv] = stage;
        const result = spawnSync(process.execPath, argv, { cwd: root, stdio: 'inherit', env });
        return result.status !== 0 || result.error
            ? [{ label: `node ${argv.join(' ')}`, status: result.status, signal: result.signal, error: result.error }]
            : [];
    }
    return runConcurrently(
        stage.map(
            /**
             * Describe one stage command for the concurrent runner.
             *
             * @param {Array<string>} argv - The command's Node arguments.
             * @returns {{ label: string, argv: Array<string> }} The job.
             */
            (argv) => ({ label: `node ${argv.join(' ')}`, argv: [process.execPath, ...argv] })
        ),
        { cwd: root, env }
    );
};

/**
 * Stop at the first failed stage or snapshot barrier; no caller can skip static verification.
 *
 * A stage with one command streams its output; a stage with several runs them concurrently and
 * replays each command's output as a block. The snapshot barrier is checked after every stage,
 * before its failures are reported, because a changed staged tree invalidates every result.
 *
 * @since 0.0.1
 * @param {{ env?: object, afterStage?: () => void, staged?: boolean }} [options] - How to run the stages.
 * @param {object} [options.env] - The environment for each stage; defaults to this process's.
 * @param {() => void} [options.afterStage] - Called after each stage, for example to check the staged tree is unchanged.
 * @param {boolean} [options.staged] - Run only the affected static gate and the affected tests that need no database, for commit admission.
 * @returns {Promise<void>} Resolves when every stage passed; a failure rejects.
 * @example
 * await runVerification({ staged: true });
 */
export async function runVerification({ env = process.env, afterStage = noStageCheck, staged = false } = {}) {
    const stages = staged
        ? stagedStages
        : verificationStages.map(
              /**
               * Run each full-verification command as its own stage, in order.
               *
               * @param {Array<string>} argv - One command's Node arguments.
               * @returns {Array<Array<string>>} A stage holding only that command.
               */
              (argv) => [argv]
          );
    for (const stage of stages) {
        const failures = await runStage(stage, env);
        afterStage();
        if (failures.length)
            throw new Error(
                `Verification failed: ${describeFailures(failures)}. Fix the reported source or public-path proof; do not bypass the gate.`
            );
    }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await runVerification();
