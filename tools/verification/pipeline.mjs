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
        'tools/resources/types-checked.test.mjs',
        'tools/verification/run.test.mjs',
        'tools/verification/hook.test.mjs',
        'tools/verification/affected-inputs.test.mjs',
        'tools/verification/ci-scope.test.mjs',
        'tools/verification/ci-tasks.test.mjs',
        'tools/verification/format-scope.test.mjs',
        'tools/verification/static-affected.test.mjs',
        'tools/verification/typecheck-inputs.test.mjs',
        'tools/function-telemetry/structure.test.mjs',
    ],
    ['node_modules/nx/dist/bin/nx.js', 'run-many', '-t', 'test', 'build', 'parity'],
    ['node_modules/nx/dist/bin/nx.js', 'run-many', '-t', 'smoke'],
    ['--run', 'verify:features'],
];

/**
 * The commit gate's stages for the staged tree, run one after another.
 *
 * The static gate runs first, then the root tooling tests, then the Nx affected tests. Each stage
 * runs alone: the static gate's lint and typecheck, the tooling tests' Nx graph and TypeScript
 * probes and the Nx tests each hold up to about 1 GB, and running the first two side by side once
 * exhausted a 7 GB machine. Running alone also keeps timing-sensitive suites, such as the telemetry
 * child-process budgets, off a busy machine. Both parts of `test:affected` keep going through the
 * package script, so removing it fails the gate rather than silently skipping tests.
 *
 * @since 0.0.1
 * @example
 * stagedStages.map((argv) => argv.join(' '));
 */
export const stagedStages = [
    ['tools/verification/static-affected.mjs'],
    ['--run', 'test:affected', '--', '--only=tooling'],
    ['--run', 'test:affected', '--', '--only=nx'],
];

/**
 * The default after-stage hook: a full local run has no staged snapshot to re-check.
 *
 * @returns {undefined} Nothing.
 */
const noStageCheck = () => undefined;

/**
 * Name why a stage failed: it could not start, a signal stopped it, or its exit code.
 *
 * @param {{ error?: Error, signal: string | null, status: number | null }} result - The stage's `spawnSync` result.
 * @returns {string | number | null} The spawn error message, the signal name or the exit code.
 */
const exitReason = (result) => result.error?.message ?? result.signal ?? result.status;

/**
 * Run the stages in order and stop at the first failed stage or snapshot barrier; no caller can skip static verification.
 *
 * The snapshot barrier is checked after every stage, before its failure is reported, because a
 * changed staged tree invalidates every result.
 *
 * @since 0.0.1
 * @param {{ env?: object, afterStage?: () => void, staged?: boolean }} [options] - How to run the stages.
 * @param {object} [options.env] - The environment for each stage; defaults to this process's.
 * @param {() => void} [options.afterStage] - Called after each stage, for example to check the staged tree is unchanged.
 * @param {boolean} [options.staged] - Run only the affected static gate and the affected tests that need no database, for commit admission.
 * @returns {void} Nothing; a failed stage throws.
 * @example
 * runVerification({ staged: true });
 */
export function runVerification({ env = process.env, afterStage = noStageCheck, staged = false } = {}) {
    for (const argv of staged ? stagedStages : verificationStages) {
        const result = spawnSync(process.execPath, argv, { cwd: root, stdio: 'inherit', env });
        afterStage();
        if (result.status !== 0 || result.error)
            throw new Error(`Verification failed: node ${argv.join(' ')} (${exitReason(result)}). Fix the reported source or public-path proof; do not bypass the gate.`);
    }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runVerification();
