/**
 * @file tools/verification/database-suites.mjs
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

/**
 * The Nx projects whose tests need the disposable PostgreSQL fixture.
 *
 * The pre-commit hook leaves them to CI (Jonathan's 2026-11-29 decision for EVE-395): they take
 * minutes, need a fixture started by hand and carry CPU-timing contracts a busy workstation breaks.
 * CI runs each on its own runner with its own fixture on every pull request, and uncached in the
 * merge queue, so a commit never lands without them. Their targets replay a cached pass only when the
 * migrations, the digest-pinned fixture and their code are unchanged (EVE-412). `pipeline.test.mjs` proves every entry is a
 * CI test group, so the hook can only skip what CI runs.
 *
 * @since 0.0.1
 * @example
 * databaseSuites.includes('@eventiva/storage-tests'); // true
 */
export const databaseSuites = Object.freeze([
    '@eventiva/storage-tests',
    '@eventiva/runtime-tests',
    '@eventiva/contracts-tests',
    '@eventiva/resource-tests',
    '@eventiva/server',
]);
