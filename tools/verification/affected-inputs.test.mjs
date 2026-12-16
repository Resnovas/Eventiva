/**
 * @file tools/verification/affected-inputs.test.mjs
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

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const root = resolve(import.meta.dirname, '../..');
const run = promisify(execFile);
/** How many `nx affected` processes run at once; each builds the whole project graph with its own plugin workers. */
const GRAPHS_AT_ONCE = 2;
const targets = [
    'lint',
    'typecheck',
    'test',
    'parity',
    'migration-proof',
    'cluster-conformance',
    'module-run-conformance',
    'smoke',
];

/**
 * Ask the installed Nx which tasks one changed file selects, the same way CI's `nx affected` does.
 *
 * Nx 24 selects affected tasks by matching changed files against each task's declared inputs, so a
 * file a task reads but does not declare silently drops that task from pull request runs and lets a
 * shared cache replay a stale pass. This asks Nx itself, never a copied input list.
 *
 * @param {string} file - A workspace-relative path to treat as the only change.
 * @returns {Promise<Set<string>>} The selected `project:target` task identifiers.
 */
const selected = async (file) => {
    const { stdout } = await run(
        process.execPath,
        ['node_modules/nx/dist/bin/nx.js', 'affected', '-t', ...targets, `--files=${file}`, '--explain=stdout'],
        {
            cwd: root,
            maxBuffer: 16 * 1024 * 1024,
            env: { ...process.env, NX_DAEMON: 'false', NX_NO_CLOUD: 'true', NX_TUI: 'false' },
        }
    );
    return new Set(Object.keys(JSON.parse(stdout.slice(stdout.indexOf('{'))).affected ?? {}));
};

/**
 * Each canary is a file a task really reads but once left out of its inputs, with the tasks that must run.
 * The docs canary is the negative control: an over-broad input would make every docs change a full run.
 */
const canaries = [
    {
        file: 'storage/migrations/postgres/0001.sql',
        tasks: [
            '@eventiva/resource-tests:test',
            '@eventiva/runtime-tests:test',
            '@eventiva/contracts-tests:test',
            '@eventiva/storage-tests:test',
            '@eventiva/storage-tests:migration-proof',
            '@eventiva/server:test',
            '@eventiva/server:cluster-conformance',
            '@eventiva/server:module-run-conformance',
        ],
    },
    {
        file: '.github/actions/postgres/action.yml',
        tasks: ['@eventiva/resource-tests:test', '@eventiva/storage-tests:test', '@eventiva/server:test'],
    },
    {
        file: 'tools/comments/ratchet.json',
        tasks: ['@eventiva/contracts:lint', '@eventiva/server:lint', '@eventiva/client:lint', '@eventiva/boundaries-tests:test'],
    },
    { file: 'tools/lint/security.mjs', tasks: ['@eventiva/runtime:lint', '@eventiva/client-e2e:lint'] },
    { file: 'tests/boundaries/fixtures/core-library/src/schema.ts', tasks: ['@eventiva/boundaries-tests:test'] },
    { file: 'apps/client/src/App.tsx', tasks: ['@eventiva/boundaries-tests:test'] },
    {
        file: 'apps/server/src/main.ts',
        tasks: ['@eventiva/telemetry-tests:test', '@eventiva/runtime-tests:test', '@eventiva/contracts-tests:test'],
    },
    { file: 'tests/resources/src/crm-organisation.spec.ts', tasks: ['@eventiva/storage-tests:test'] },
    { file: 'tests/runtime/src/run-fencing.spec.ts', tasks: ['@eventiva/storage-tests:test'] },
    { file: 'ai-docs/src/18_resources/01_resource.ts', tasks: ['@eventiva/resource-tests:typecheck'] },
    { file: 'ai-docs/src/13_storage/01_transaction.ts', tasks: ['@eventiva/storage-tests:typecheck'] },
    { file: 'docs/foundation.md', tasks: [] },
];

await test('every file a task reads selects that task in nx affected, and docs select none', /** Guard the real task graph so pull request scoping cannot silently drop a gate. */ async () => {
    const results = [];
    for (let index = 0; index < canaries.length; index += GRAPHS_AT_ONCE)
        results.push(
            ...(await Promise.all(
                canaries.slice(index, index + GRAPHS_AT_ONCE).map(
                    /**
                     * Resolve one canary's selection.
                     *
                     * @param {{ file: string, tasks: Array<string> }} canary - The changed file and the tasks it must select.
                     * @returns {Promise<{ canary: object, tasks: Set<string> }>} The canary with Nx's selection.
                     */
                    async (canary) => ({ canary, tasks: await selected(canary.file) })
                )
            ))
        );
    for (const { canary, tasks } of results) {
        if (canary.tasks.length === 0) {
            assert.deepEqual([...tasks], [], `${canary.file} must select no Nx task; keep inputs to the files tasks read.`);
            continue;
        }
        const missing = canary.tasks.filter(
            /**
             * Keep a required task Nx did not select.
             *
             * @param {string} task - One required `project:target` identifier.
             * @returns {boolean} Whether Nx left it out.
             */
            (task) => !tasks.has(task)
        );
        assert.deepEqual(
            missing,
            [],
            `${canary.file} changed, but Nx affected skipped ${missing.join(', ')}. Declare the file as an input of those targets.`
        );
    }
});
