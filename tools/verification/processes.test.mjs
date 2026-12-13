/**
 * @file tools/verification/processes.test.mjs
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
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const runner = pathToFileURL(join(import.meta.dirname, 'processes.mjs')).href;

await test('concurrent gate commands all run, replay output in order and report every failure', /** Run the runner in a child so its replayed output can be read back. */ () => {
    const directory = mkdtempSync(join(tmpdir(), 'eventiva-processes-'));
    try {
        const script = `
import { describeFailures, runConcurrently } from ${JSON.stringify(runner)};
const node = process.execPath;
const failures = await runConcurrently([
    { label: 'slow', argv: [node, '-e', "setTimeout(() => { console.log('SLOW_OUT'); console.error('SLOW_ERR'); }, 300)"] },
    { label: 'fails', argv: [node, '-e', "console.log('FAIL_OUT'); process.exit(4)"] },
    { label: 'reads', argv: [node, '-e', "process.stdin.on('data', (d) => console.log('READ_' + d.toString().trim()))"], input: 'staged-path\\n' },
    { label: 'late', argv: [node, '-e', "setTimeout(() => require('node:fs').writeFileSync(process.env.LATE_FILE, 'ran'), 600)"] },
    { label: 'shell', argv: ['exit 5'], shell: true },
], { cwd: ${JSON.stringify(directory)}, env: process.env });
console.log('FAILURES ' + describeFailures(failures));
`;
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
            encoding: 'utf8',
            env: { ...process.env, LATE_FILE: join(directory, 'late') },
        });
        assert.equal(result.status, 0, result.stderr);
        const lines = result.stdout.trim().split('\n');
        assert.deepEqual(lines, ['SLOW_OUT', 'FAIL_OUT', 'READ_staged-path', 'FAILURES fails (4); shell (5)'], 'Blocks replay in the given order, not completion order.');
        assert.equal(result.stderr.trim(), 'SLOW_ERR', 'Standard error stays on standard error.');
        assert.equal(readFileSync(join(directory, 'late'), 'utf8'), 'ran', 'A failure never cuts a sibling off half way through.');
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
