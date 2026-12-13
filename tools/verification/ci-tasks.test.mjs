/**
 * @file tools/verification/ci-tasks.test.mjs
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
import test from 'node:test';
import { explainedProjects, restrict } from './ci-tasks.mjs';

await test('a job runs only its own projects, and the catch-all job none of the others', /** Every project lands in exactly one test job. */ () => {
    const all = ['@eventiva/client', '@eventiva/server', '@eventiva/storage-tests', '@eventiva/client'];
    assert.deepEqual(restrict(all, { projects: ['@eventiva/server'], exclude: [] }), ['@eventiva/server']);
    assert.deepEqual(restrict(all, { projects: [], exclude: ['@eventiva/server', '@eventiva/storage-tests'] }), [
        '@eventiva/client',
    ]);
    assert.deepEqual(restrict(['@eventiva/client'], { projects: ['@eventiva/server'], exclude: [] }), []);
});

await test('affected task ids map to their projects, and an empty report to none', /** Read Nx's own explain output. */ () => {
    const report =
        'NX note\n{"affected":{"@eventiva/server:test":[],"@eventiva/server:cluster-conformance":[],"@eventiva/client:lint":[]}}';
    assert.deepEqual(explainedProjects(report), ['@eventiva/server', '@eventiva/server', '@eventiva/client']);
    assert.deepEqual(explainedProjects('{"affected":{}}'), []);
    assert.deepEqual(explainedProjects('{}'), []);
});
