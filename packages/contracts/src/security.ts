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
 * The four profiles, weakest first. Their declaration order is the protection rank that `isWeaker` compares, so a
 * new profile must be placed at its rank in this list.
 *
 * @since 0.0.1
 * @example
 * const profile = Schema.decodeUnknownSync(SecurityProfile)('restricted');
 */
export const SecurityProfile = Schema.Literal('baseline', 'sensitive', 'restricted', 'vault');
/**
 * One decoded profile name: `baseline`, `sensitive`, `restricted` or `vault`.
 *
 * @since 0.0.1
 * @example
 * const floor: SecurityProfile = 'sensitive';
 */
export type SecurityProfile = typeof SecurityProfile.Type;

/**
 * Use the closed profile order as a protection rank; callers must supply a validated profile.
 *
 * @param profile - A profile already decoded by `SecurityProfile`; an unknown string would rank -1.
 * @returns Its zero-based position, from 0 for `baseline` to 3 for `vault`.
 */
const rank = (profile: SecurityProfile): number => SecurityProfile.literals.indexOf(profile);

/**
 * True when `profile` gives less protection than `floor`. Schema composition uses it to reject a field whose
 * profile is weaker than its resource's.
 *
 * @since 0.0.1
 * @param profile - The profile being checked, such as a field's declared profile.
 * @param floor - The minimum profile it must meet, such as its resource's profile.
 * @returns True when `profile` ranks below `floor`; an equal or stronger profile returns false.
 * @example
 * const tooWeak = isWeaker(field.security, resource.security);
 */
export const isWeaker = (profile: SecurityProfile, floor: SecurityProfile): boolean => rank(profile) < rank(floor);
