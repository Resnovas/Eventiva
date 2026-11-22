/**
 * @file tests/storage/vitest.config.mts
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

import { defineConfig } from 'vitest/config';
import { testProject } from '../../vitest.shared.ts';
const config = testProject('storage-tests', ['packages/integrations/sql/src/**'], import.meta.url);
/**
 * Vitest project for the storage test suites, measuring coverage over SQL integration sources and including resource and run-fencing conformance specs.
 *
 * @since 0.0.1
 * @example
 * pnpm nx run @eventiva/storage-tests:test
 */
export default defineConfig({
    ...config,
    test: {
        ...config.test,
        include: ['src/**/*.spec.ts', '../resources/src/**/*.spec.ts', '../runtime/src/run-fencing.spec.ts'],
    },
});
