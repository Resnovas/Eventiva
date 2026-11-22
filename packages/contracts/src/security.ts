/**
 * @file packages/contracts/src/security.ts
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

import { Schema } from 'effect';

/**
 * Security profiles: a closed, ordered classification for data. Fields and
 * resources declare one; storage, sync, telemetry and agent context apply the
 * handling each profile requires. A profile can be raised, never lowered.
 */

/**
 * Ordered data security profiles, from least restrictive (`baseline`) to most restrictive (`vault`).
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { SecurityProfile } from '@eventiva/contracts/security';
 * const profile = Schema.decodeUnknownSync(SecurityProfile)('restricted');
 */
export const SecurityProfile = Schema.Literal('baseline', 'sensitive', 'restricted', 'vault');
/**
 * Closed classification level attached to fields and resources to control storage, sync, telemetry, and agent exposure.
 *
 * @since 0.0.1
 * @example
 * import type { SecurityProfile } from '@eventiva/contracts/security';
 * const floor: SecurityProfile = 'sensitive';
 */
export type SecurityProfile = typeof SecurityProfile.Type;

/**
 * Use the closed profile order as a protection rank; callers must supply a validated profile.
 *
 * @param profile - Validated security profile whose ordinal rank is looked up.
 * @returns Zero-based protection rank from `0` (`baseline`) to `3` (`vault`).
 */
const rank = (profile: SecurityProfile): number => SecurityProfile.literals.indexOf(profile);

/**
 * Determine whether `profile` provides less protection than the required `floor`.
 *
 * @since 0.0.1
 * @param profile - Candidate security profile being checked against the floor.
 * @param floor - Minimum security profile required by the caller or policy.
 * @returns `true` when `profile` ranks below `floor`, and `false` when it meets or exceeds `floor`.
 * @example
 * import { isWeaker } from '@eventiva/contracts/security';
 * const weaker = isWeaker('baseline', 'restricted');
 */
export const isWeaker = (profile: SecurityProfile, floor: SecurityProfile): boolean => rank(profile) < rank(floor);
