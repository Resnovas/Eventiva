/**
 * @file tools/verification/run.test.mjs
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

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseRegistry, redact, selectFeatures, summarizeProof } from './run.mjs';
import { fixture } from './run-fixture.mjs';

const menu =
    '| menu | apps/menu/;packages/contracts/src/menu.ts | web | / then Open menu | keyboard focus and dismissal | `["pnpm","nx","test","menu","--skip-nx-cache"]` | native unverified |';
const billing =
    '| billing | apps/billing/ | HTTP | authenticated invoice action | durable receipt replay | `["pnpm","nx","test","billing","--skip-nx-cache"]` | synthetic fixture only |';

await test('affected paths select their own public proof and explicit shared dependencies, not unrelated UI', /** Changed paths select only the features that declare them or depend on them. */ () => {
    const registry = parseRegistry(`${menu}\n${billing}`);
    assert.deepEqual(
        selectFeatures(registry, ['apps/billing/create.ts']).map(
            /**
             * Keep a selected feature's ID.
             *
             * @param {{ id: string }} entry - One selected feature.
             * @returns {string} Its ID.
             */
            (entry) => entry.id
        ),
        ['billing']
    );
    assert.deepEqual(
        selectFeatures(registry, ['packages/contracts/src/menu.ts']).map(
            /**
             * Keep a selected feature's ID.
             *
             * @param {{ id: string }} entry - One selected feature.
             * @returns {string} Its ID.
             */
            (entry) => entry.id
        ),
        ['menu']
    );
    assert.deepEqual(selectFeatures(registry, ['docs/notes.md']), []);
    assert.deepEqual(
        selectFeatures(
            registry,
            ['packages/contracts/src/menu.ts'],
            [
                ['apps/billing/create.ts', 'packages/contracts/src/menu.ts'],
                ['apps/billing/index.ts', 'apps/billing/create.ts'],
            ]
        ).map(
            /**
             * Keep a selected feature's ID.
             *
             * @param {{ id: string }} entry - One selected feature.
             * @returns {string} Its ID.
             */
            (entry) => entry.id
        ),
        ['menu', 'billing']
    );
    assert.throws(
        /** Expect the call to throw. */ () => {
            selectFeatures(registry, ['apps/menu-other/index.ts']);
        },
        /Map affected application paths/
    );
});

await test('malformed, duplicate and executable-shell registry rows fail before executing any proof', /** Bad registry rows are refused at parse time. */ () => {
    assert.throws(
        /** Expect the call to throw. */ () => {
            parseRegistry(`${menu}\n${menu}`);
        },
        /duplicate/
    );
    assert.throws(
        /** Expect the call to throw. */ () => {
            parseRegistry(menu.replace('apps/menu/', '../private/'));
        },
        /traversal/
    );
    assert.throws(
        /** Expect the call to throw. */ () => {
            parseRegistry(menu.replace('"pnpm"', '"sh"'));
        },
        /argument array/
    );
    assert.throws(
        /** Expect the call to throw. */ () => {
            parseRegistry(menu.replace('keyboard focus and dismissal', ''));
        },
        /Invalid/
    );
    assert.equal(parseRegistry(menu)[0].reach, '/ then Open menu');
    for (const override of ['--parallel=2', '--parallel', '--parallel=3'])
        assert.throws(
            /** Expect the parallel override to be refused. */ () => {
                parseRegistry(menu.replace('"--skip-nx-cache"', `"--skip-nx-cache","${override}"`));
            },
            /evidence runs Nx serially/
        );
});

await test('fixture log redaction preserves useful failure information while replacing credentials', /** Redaction keeps the failure text but hides credentials. */ () => {
    assert.equal(
        redact('connect postgres://user:abc@localhost/db failed: abc', ['abc']),
        'connect postgres://[REDACTED]@localhost/db failed: [REDACTED]'
    );
    assert.equal(redact('assertion: expected 4, received 3'), 'assertion: expected 4, received 3');
});

await test('report outcomes distinguish passed, failed, skipped and empty execution', /** Only reports with at least one passing test and no failures count as proof. */ () => {
    const result = summarizeProof(
        {
            testResults: [
                {
                    assertionResults: [
                        { fullName: 'ready', status: 'passed' },
                        { fullName: 'failed', status: 'failed' },
                        { fullName: 'not exercised', status: 'pending' },
                    ],
                },
            ],
        },
        ''
    );
    assert.equal(result.count, 3);
    assert.equal(result.passed, 1);
    assert.equal(summarizeProof(undefined, 'command exited successfully').count, 0);
    assert.equal(summarizeProof(undefined, '# tests 2\n# pass 1\n').passed, 1);
    const browser = summarizeProof(
        {
            suites: [
                {
                    specs: [
                        {
                            title: 'shell',
                            tests: [
                                { expectedStatus: 'passed', status: 'expected', results: [{ status: 'passed' }] },
                                { expectedStatus: 'passed', status: 'skipped', results: [] },
                            ],
                        },
                    ],
                },
            ],
        },
        ''
    );
    assert.equal(browser.count, 2);
    assert.equal(browser.passed, 1);
});

await test('CLI serializes real Nx prerequisite processes sharing an exclusive synthetic resource', /** Feature commands run one at a time against a shared exclusive resource. */ () => {
    const { cwd, git, run } = fixture();
    symlinkSync(resolve(import.meta.dirname, '../../node_modules'), join(cwd, 'node_modules'), 'dir');
    writeFileSync(join(cwd, 'apps/billing/input'), 'after\n');
    writeFileSync(join(cwd, '.gitignore'), 'test-output/\nnode_modules/\n.nx/\n');
    writeFileSync(join(cwd, 'nx.json'), '{}');
    writeFileSync(join(cwd, 'pnpm-workspace.yaml'), 'packages:\n  - .\n');
    writeFileSync(
        join(cwd, 'exclusive.mjs'),
        `import { openSync, closeSync, unlinkSync, appendFileSync } from 'node:fs';
const directory = process.env.EVE_EVIDENCE_DIR;
const id = process.argv[2];
const lock = directory + '/exclusive.lock';
const fd = openSync(lock, 'wx');
appendFileSync(directory + '/events.log', id + ':start\\n');
setTimeout(() => {
    appendFileSync(directory + '/events.log', id + ':end\\n');
    closeSync(fd);
    unlinkSync(lock);
}, 2000);
`
    );
    writeFileSync(
        join(cwd, 'project.json'),
        JSON.stringify({
            name: 'synthetic-proof',
            targets: {
                first: { executor: 'nx:run-commands', options: { command: 'node exclusive.mjs first' } },
                second: { executor: 'nx:run-commands', options: { command: 'node exclusive.mjs second' } },
                test: {
                    executor: 'nx:run-commands',
                    dependsOn: ['first', 'second'],
                    options: { command: 'node --test --test-reporter=tap proof.test.mjs' },
                },
            },
        })
    );
    writeFileSync(
        join(cwd, 'proof.test.mjs'),
        `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
test('exclusive resource was released before the next prerequisite', () => {
    const events = readFileSync(process.env.EVE_EVIDENCE_DIR + '/events.log', 'utf8').trim().split('\\n');
    const [first, second] = [events[0].split(':')[0], events[2].split(':')[0]];
    assert.notEqual(first, second);
    assert.deepEqual(events, [first + ':start', first + ':end', second + ':start', second + ':end']);
});
`
    );
    writeFileSync(
        join(cwd, 'docs/verification/registry.md'),
        billing.replace(
            '["pnpm","nx","test","billing","--skip-nx-cache"]',
            JSON.stringify([
                'node',
                resolve(import.meta.dirname, '../../node_modules/nx/dist/bin/nx.js'),
                'test',
                'synthetic-proof',
                '--skip-nx-cache',
            ])
        )
    );
    git('add', '.');
    const result = run('run');
    const directory = join(cwd, 'test-output/verification', readdirSync(join(cwd, 'test-output/verification'))[0]);
    const log = readFileSync(join(directory, 'billing/command.log'), 'utf8');
    assert.equal(result.status, 0, `${result.stderr}\n${log}`);
    const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'));
    assert.equal(manifest.results[0].testCount, 1);
    assert.equal(
        manifest.results[0].assertions[0].name,
        'exclusive resource was released before the next prerequisite'
    );
    assert.deepEqual(manifest.execution, { featureConcurrency: 1, nxParallel: 1 });
});

await test('CLI retains real assertion evidence and fails empty or malformed proof even after exit zero', /** Evidence keeps real assertions and fails empty or malformed reports. */ () => {
    const { cwd, run } = fixture();
    writeFileSync(join(cwd, 'apps/billing/input'), 'after\n');
    for (const [script, expected] of [
        ['console.log("ok 1 - receipt replay\\n# tests 1\\n# pass 1")', 'passed'],
        ['console.log("zero selected tests")', 'failed'],
        ['require("node:fs").writeFileSync(process.env.EVE_EVIDENCE_DIR + "/test-results.json", "{bad")', 'failed'],
        [
            'require("node:fs").writeFileSync("apps/billing/input", "changed during proof"); console.log("ok 1 - receipt replay\\n# tests 1\\n# pass 1")',
            'failed',
        ],
    ]) {
        writeFileSync(
            join(cwd, 'docs/verification/registry.md'),
            billing.replace('["pnpm","nx","test","billing","--skip-nx-cache"]', JSON.stringify(['node', '-e', script]))
        );
        const result = run('run');
        assert.equal(result.status, expected === 'passed' ? 0 : 1, result.stderr);
        const manifests = readdirSync(join(cwd, 'test-output/verification')).map(
            /**
             * Read one run's manifest.
             *
             * @param {string} id - One evidence directory name.
             * @returns {object} Its parsed manifest.
             */
            (id) => JSON.parse(readFileSync(join(cwd, 'test-output/verification', id, 'manifest.json'), 'utf8'))
        );
        const manifest = manifests
            .sort(
                /**
                 * Order manifests by start time.
                 *
                 * @param {{ startedAt: string }} a - One manifest.
                 * @param {{ startedAt: string }} b - Another manifest.
                 * @returns {number} Their start-time comparison.
                 */
                (a, b) => a.startedAt.localeCompare(b.startedAt)
            )
            .at(-1);
        assert.equal(manifest.status, expected);
        assert.deepEqual(manifest.affectedFeatures, ['billing']);
        assert.match(manifest.committedTree, /^[a-f0-9]{40}$/);
        assert.ok(
            manifest.results[0].files.some(
                /**
                 * Find the feature's command log among its evidence files.
                 *
                 * @param {{ path: string }} file - One evidence file.
                 * @returns {boolean} Whether it is the billing command log.
                 */
                (file) => file.path === 'billing/command.log'
            )
        );
        if (expected === 'passed') assert.equal(manifest.results[0].assertions[0].name, 'receipt replay');
    }
});
