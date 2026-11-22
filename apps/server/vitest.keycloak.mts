/**
 * @file apps/server/vitest.keycloak.mts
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

import { testProject } from '../../vitest.shared.ts';

// Live Keycloak lane: needs the pinned fixture from docs/identity-oidc.md and OIDC_TEST_ISSUER. Not part of `test`.
const config = testProject('server-keycloak', [], import.meta.url);
const keycloakConfig: ReturnType<typeof testProject> = {
    ...config,
    test: { ...config.test, include: ['tests/**/*.conformance.ts'] },
};
/**
 * Vitest configuration for live Keycloak conformance tests under `apps/server/tests`.
 *
 * @example
 * export default keycloakConfig;
 */
export default keycloakConfig;
