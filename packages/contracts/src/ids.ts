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
 * The tenant a call acts in, as a UUID branded `TenantId`. Each tenant has its own database, so domain rows carry
 * no tenant id. Decoding checks the UUID shape only; routing and authorization decide whether the tenant exists and
 * whether the caller may act in it.
 *
 * @since 0.0.1
 * @example
 * const tenant = TenantId.make('019b0000-0000-7000-8000-000000000901');
 */
export const TenantId = Schema.UUID.pipe(Schema.brand('TenantId'));
/**
 * A UUID already checked and branded as a tenant id, so a plain string or a subject or session id does not
 * type-check in its place.
 *
 * @since 0.0.1
 * @example
 * const tenant: TenantId = Schema.decodeUnknownSync(TenantId)(header);
 */
export type TenantId = typeof TenantId.Type;

/**
 * A person, agent or service that can act, as a UUID branded `SubjectId`. Decoding checks the UUID shape only, not
 * that the subject exists or holds any permission.
 *
 * @since 0.0.1
 * @example
 * const subject = SubjectId.make('0193a4f0-0000-7000-8000-000000000001');
 */
export const SubjectId = Schema.UUID.pipe(Schema.brand('SubjectId'));
/**
 * A UUID already checked and branded as a subject id, distinct at compile time from tenant and session ids.
 *
 * @since 0.0.1
 * @example
 * const subject: SubjectId = Schema.decodeUnknownSync(SubjectId)(claims.subject);
 */
export type SubjectId = typeof SubjectId.Type;

/**
 * One signed-in or delegated session of a subject, as a UUID branded `SessionId`. Decoding checks the UUID shape
 * only, not that the session is live or belongs to a given subject.
 *
 * @since 0.0.1
 * @example
 * const session = SessionId.make('0193a4f0-0000-7000-8000-000000000002');
 */
export const SessionId = Schema.UUID.pipe(Schema.brand('SessionId'));
/**
 * A UUID already checked and branded as a session id, distinct at compile time from tenant and subject ids.
 *
 * @since 0.0.1
 * @example
 * const session: SessionId = Schema.decodeUnknownSync(SessionId)(claims.session);
 */
export type SessionId = typeof SessionId.Type;
