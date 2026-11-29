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
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { stagedStatic, staticParallelism } from './static-affected.mjs';

const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

test('the commit gate keeps every verify:static command and narrows only lint and typecheck', /** A gate added to verify:static must reach the hook unchanged. */ () => {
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

test('the commit gate builds first and gives only Nx commands the wider parallelism', /** Later commands read the build's output, and only Nx accepts --parallel. */ () => {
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
