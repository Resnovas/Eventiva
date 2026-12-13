/**
 * @file tests/contracts/vitest.oracle.config.mts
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

const config = testProject('contracts-oracles', [], import.meta.url);
/**
 * The contract oracles alone, without coverage or the database-backed specs, for the oracle gap check. The main
 * contracts config also runs these files in CI.
 *
 * @since 0.0.1
 * @example
 * pnpm exec oracle-gaps --package . --source packages/contracts/src/invoice.ts --config tests/contracts/vitest.oracle.config.mts --seed 20261210
 */
export default defineConfig({
    ...config,
    test: { ...config.test, include: ['src/**/*.oracle.spec.ts'] },
});
