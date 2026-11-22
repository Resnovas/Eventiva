/**
 * @file packages/contracts/src/ids.ts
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
 * Canonical identifiers. Every id is a UUID (RFC 9562) branded with its kind,
 * so a tenant id cannot be passed where a subject id is expected. Generating
 * ids is a platform capability (secure randomness differs on Hermes), so it
 * belongs to a service in an integration, never to a contract.
 */

/**
 * Branded UUID schema identifying the tenant a call acts in; each tenant has its own database, so domain rows carry no tenant column.
 *
 * @since 0.0.1
 * @example
 * import { TenantId } from '@eventiva/contracts/ids';
 * const tenant = TenantId.make('019b0000-0000-7000-8000-000000000001');
 */
export const TenantId = Schema.UUID.pipe(Schema.brand('TenantId'));
/**
 * Branded UUID string representing a single tenant boundary.
 *
 * @since 0.0.1
 * @example
 * import type { TenantId } from '@eventiva/contracts/ids';
 * const isSameTenant = (a: TenantId, b: TenantId) => a === b;
 */
export type TenantId = typeof TenantId.Type;

/**
 * Branded UUID schema identifying a person, agent, or service that can invoke actions.
 *
 * @since 0.0.1
 * @example
 * import { SubjectId } from '@eventiva/contracts/ids';
 * const subject = SubjectId.make('019b0000-0000-7000-8000-000000000002');
 */
export const SubjectId = Schema.UUID.pipe(Schema.brand('SubjectId'));
/**
 * Branded UUID string representing an acting subject.
 *
 * @since 0.0.1
 * @example
 * import type { SubjectId } from '@eventiva/contracts/ids';
 * const isSameSubject = (a: SubjectId, b: SubjectId) => a === b;
 */
export type SubjectId = typeof SubjectId.Type;

/**
 * Branded UUID schema identifying one signed-in or delegated session of a subject.
 *
 * @since 0.0.1
 * @example
 * import { SessionId } from '@eventiva/contracts/ids';
 * const session = SessionId.make('019b0000-0000-7000-8000-000000000003');
 */
export const SessionId = Schema.UUID.pipe(Schema.brand('SessionId'));
/**
 * Branded UUID string representing an authenticated or delegated caller session.
 *
 * @since 0.0.1
 * @example
 * import type { SessionId } from '@eventiva/contracts/ids';
 * const isSameSession = (a: SessionId, b: SessionId) => a === b;
 */
export type SessionId = typeof SessionId.Type;
