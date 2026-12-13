/**
 * @file tools/verification/oracle-gate.test.mjs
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
import { dirname, join } from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { oracleGateFailures } from './oracle-gate.mjs';

const root = join(import.meta.dirname, '../..');
const full = { provisional: false, options: { seed: '1' }, baseline: [{ file: 'a.oracle.spec.ts', failed: 0 }] };

await test('a full run where a law killed every owned mutant passes', /** The only accepted shape. */ () => {
    const results = [
        { id: 'src/a.ts:M1', outcome: 'killed' },
        { id: 'src/a.ts:M2', outcome: 'survived', probeGuard: true },
    ];
    assert.deepEqual(oracleGateFailures({ ...full, results }), []);
});

await test('a gap, an unowned mutant or an empty run fails', /** The CLI exits 0 for all three, so the gate must not. */ () => {
    const results = [
        { id: 'src/a.ts:M1', outcome: 'killed' },
        { id: 'src/a.ts:M2', outcome: 'survived' },
        { id: 'src/a.ts:M3', outcome: 'unowned' },
        { id: 'src/a.ts:M4', outcome: 'crashed' },
    ];
    assert.deepEqual(oracleGateFailures({ ...full, results }), [
        'survived: src/a.ts:M2',
        'unowned: src/a.ts:M3',
        'crashed: src/a.ts:M4',
    ]);
    assert.deepEqual(oracleGateFailures({ ...full, results: [{ id: 'g', outcome: 'killed', probeGuard: true }] }), [
        'no mutants were judged: check --source names the owned code',
    ]);
});

await test('a partial, provisional, refused or broken run fails', /** A run that judged less than everything proves nothing. */ () => {
    const results = [{ id: 'src/a.ts:M1', outcome: 'killed' }];
    assert.deepEqual(oracleGateFailures({ ...full, options: { sample: 5 }, results }), [
        'partial run (sample): the gate needs every mutant',
    ]);
    assert.deepEqual(
        oracleGateFailures({ ...full, provisional: true, baseline: [{ file: 'a.oracle.spec.ts', failed: 2 }], results }),
        [
            'provisional run: an oracle file failed its baseline, so its laws judged nothing',
            'baseline: a.oracle.spec.ts has 2 failing test(s)',
        ]
    );
    assert.deepEqual(oracleGateFailures({ status: 'refused', cause: 'no owner', directive: 'add owns' }), [
        'refused: no owner (fix: add owns)',
    ]);
    assert.deepEqual(oracleGateFailures({ status: 'internal-error', message: 'boom' }), ['oracle-gaps failed: boom']);
    assert.deepEqual(oracleGateFailures({}), ['results.json carries no results']);
});

await test('every suite with an oracle file runs the oracle gate', /** A new oracle cannot land outside the gate. */ () => {
    const files = execFileSync('git', ['ls-files', '*.oracle.spec.ts'], { cwd: root, encoding: 'utf8' })
        .split('\n')
        .filter(Boolean);
    assert.notEqual(files.length, 0);
    for (const file of files) {
        const suite = dirname(dirname(file));
        const project = JSON.parse(readFileSync(join(root, suite, 'project.json'), 'utf8'));
        const command = project.targets?.['oracle-gaps']?.options?.command ?? '';
        assert.match(command, /tools\/verification\/oracle-gate\.mjs/, `${suite} needs an oracle-gaps target`);
    }
});
