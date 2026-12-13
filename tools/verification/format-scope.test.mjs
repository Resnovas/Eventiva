/**
 * @file tools/verification/format-scope.test.mjs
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
import { mustStayFormatted } from './format-scope.mjs';

await test('formatting debt never grows: new and already-clean files stay clean, legacy debt may remain', /** Pin the ratchet's rule. */ () => {
    assert.equal(mustStayFormatted({ existedAtBase: false, formattedAtBase: false }), true, 'A new file is formatted.');
    assert.equal(mustStayFormatted({ existedAtBase: true, formattedAtBase: true }), true, 'A clean file stays clean.');
    assert.equal(
        mustStayFormatted({ existedAtBase: true, formattedAtBase: false }),
        false,
        'Touching a file that already carried debt does not force a whole-file reformat.'
    );
});
