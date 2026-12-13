/**
 * @file tools/verification/static-affected.test.mjs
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
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { affectedPlan, affectedSteps } from './affected.mjs';
import { stagedPaths, stagedStatic, staticParallelism } from './static-affected.mjs';

const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

await test('the commit gate keeps every verify:static command and narrows only lint and typecheck', /** A gate added to verify:static must reach the hook unchanged. */ () => {
    const full = manifest.scripts['verify:static'].split(' && ');
    const staged = stagedStatic(manifest.scripts['verify:static']);
    assert.equal(staged.length, full.length, 'No verify:static command is dropped from the hook.');
    for (const [index, step] of staged.entries()) {
        if (full[index] === 'nx run-many -t lint typecheck')
            assert.deepEqual(step, { command: 'nx affected -t lint typecheck --stdin', stdin: true });
        else assert.deepEqual(step, { command: full[index], stdin: false }, 'Builds, boundary audits and the security scan stay whole-workspace.');
    }
    assert.ok(
        staged.some(
            /**
             * Find the narrowed command.
             *
             * @param {{ stdin: boolean }} step - One staged static command.
             * @returns {boolean} Whether it reads the staged paths.
             */
            (step) => step.stdin
        ),
        'The real verify:static narrows lint and typecheck.'
    );
});

await test('the commit gate builds first and gives only Nx commands the wider parallelism', /** Later commands read the build's output, and only Nx accepts --parallel. */ () => {
    const script = manifest.scripts['verify:static'];
    const [first, ...rest] = script.split(' && ');
    assert.equal(first, 'nx run-many -t build', 'The hook runs the first command alone, so it must be the build every later command reads.');
    const staged = stagedStatic(script, { parallel: 12 });
    assert.equal(staged[0].command, 'nx run-many -t build --parallel=12');
    for (const [index, command] of rest.entries()) {
        const step = staged[index + 1];
        if (command === 'nx run-many -t lint typecheck') assert.equal(step.command, 'nx affected -t lint typecheck --stdin --parallel=12');
        else if (command.startsWith('nx ')) assert.equal(step.command, `${command} --parallel=12`);
        else assert.equal(step.command, command, 'Node scripts take no --parallel flag.');
    }
    assert.deepEqual(stagedStatic(script), stagedStatic(script, {}), 'Without a parallel value the commands are unchanged.');
    assert.equal(staticParallelism(24), 12);
    assert.equal(staticParallelism(3), 2, 'Never below the nx.json default.');
});

await test('the commit gate reads more than 1 MiB of staged path names', /** A commit removing a large tree once overflowed the default buffer. */ () => {
    const root = mkdtempSync(join(tmpdir(), 'staged-paths-'));
    try {
        execFileSync('git', ['init', '--quiet'], { cwd: root });
        const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: root, input: '' }).toString().trim();
        const names = Array.from(
            { length: 12_000 },
            /**
             * Name one staged file with a long path.
             *
             * @param {unknown} _ - Unused.
             * @param {number} index - The file's position.
             * @returns {string} The path.
             */
            (_, index) => `externals/upstream/${'deep/'.repeat(18)}${String(index).padStart(5, '0')}.ts`
        );
        execFileSync('git', ['update-index', '--add', '--index-info'], {
            cwd: root,
            input: names.map(
                /**
                 * Write one index entry.
                 *
                 * @param {string} name - The path.
                 * @returns {string} The `--index-info` line.
                 */
                (name) => `100644 ${blob}\t${name}`
            ).join('\n'),
        });
        assert.ok(names.join('\0').length > 1024 * 1024, 'The fixture exceeds the default buffer.');
        assert.deepEqual(stagedPaths(root), [...names].sort());
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

await test('every verification script reads staged paths through stagedPaths', /** A second reader with the default buffer broke the same commit. */ () => {
    const directory = new URL('.', import.meta.url);
    const readers = readdirSync(directory)
        .filter(
            /**
             * Keep the verification scripts, not their tests or the helper itself.
             *
             * @param {string} name - A file in tools/verification.
             * @returns {boolean} Whether it is a script to inspect.
             */
            (name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs') && name !== 'static-affected.mjs'
        )
        .filter(
            /**
             * Find scripts that list staged paths themselves.
             *
             * @param {string} name - A verification script.
             * @returns {boolean} Whether it runs its own `git diff --cached`.
             */
            (name) => /'diff',\s*'--cached'/.test(readFileSync(new URL(name, directory), 'utf8'))
        );
    assert.deepEqual(readers, [], 'Import stagedPaths from static-affected.mjs instead.');
});

await test('affected tests give the staged paths only to Nx, never to node --test', /** The test runner exits without reading stdin, so a large list failed with EPIPE. */ () => {
    const paths = ['package.json', 'tools/verification/affected.mjs'];
    const plan = affectedPlan(paths, ['tools/verification/static-affected.test.mjs']);
    const [nx, tooling] = affectedSteps(plan, paths, undefined);
    assert.deepEqual(nx, { argv: plan.nx, input: 'package.json\ntools/verification/affected.mjs\n' });
    assert.deepEqual(tooling, { argv: plan.tooling });
    assert.deepEqual(affectedSteps(plan, paths, 'tooling'), [{ argv: plan.tooling }]);
    assert.deepEqual(affectedSteps(plan, paths, 'nx'), [nx]);
});
