/**
 * @file packages/contracts/src/marketplace-durable.ts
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

import { Caller, type CallerIdentity } from './caller.ts';
import { SubjectId } from './ids.ts';
import {
    ExchangeScope,
    MarketplaceAuthority,
    MarketplaceFailure,
    ParticipantGrant,
    SnapshotReference,
} from './marketplace.ts';
import { CurrentTenant, EpochMillis } from './storage.ts';
import { Context, Effect, Layer, Schema } from 'effect';

const strict = { parseOptions: { onExcessProperty: 'error' } } as const;
/**
 * Schema for provisioning an immutable marketplace exchange snapshot reference and participant grant under a retry-safe request UUID.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ProvisionExchange } from '@eventiva/contracts/marketplace-durable';
 * const decodeProvision = Schema.decodeUnknownSync(ProvisionExchange);
 */
export const ProvisionExchange = Schema.Struct({
    request: Schema.UUID,
    snapshot: SnapshotReference,
    grant: ParticipantGrant,
}).annotations(strict);
/**
 * Validated request payload for `MarketplaceAdministration.provision`.
 *
 * @since 0.0.1
 * @example
 * import type { ProvisionExchange } from '@eventiva/contracts/marketplace-durable';
 * const requestOf = (input: ProvisionExchange) => input.request;
 */
export type ProvisionExchange = typeof ProvisionExchange.Type;
/**
 * Schema for revoking a scoped participant grant under a deduplicated request UUID.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { RevokeParticipant } from '@eventiva/contracts/marketplace-durable';
 * const decodeRevoke = Schema.decodeUnknownSync(RevokeParticipant);
 */
export const RevokeParticipant = Schema.Struct({
    request: Schema.UUID,
    scope: ExchangeScope,
    grant: Schema.UUID,
}).annotations(strict);
/**
 * Validated request payload for `MarketplaceAdministration.revoke`.
 *
 * @since 0.0.1
 * @example
 * import type { RevokeParticipant } from '@eventiva/contracts/marketplace-durable';
 * const grantId = (input: RevokeParticipant) => input.grant;
 */
export type RevokeParticipant = typeof RevokeParticipant.Type;
/**
 * Schema for querying bounded marketplace audit events within one exchange scope.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { MarketplaceAuditQuery } from '@eventiva/contracts/marketplace-durable';
 * const decodeQuery = Schema.decodeUnknownSync(MarketplaceAuditQuery);
 */
export const MarketplaceAuditQuery = Schema.Struct({
    scope: ExchangeScope,
    limit: Schema.Int.pipe(Schema.between(1, 100)),
}).annotations(strict);
/**
 * Validated audit query bounding the scope and page size for `MarketplaceAdministration.audit`.
 *
 * @since 0.0.1
 * @example
 * import type { MarketplaceAuditQuery } from '@eventiva/contracts/marketplace-durable';
 * const limitOf = (query: MarketplaceAuditQuery) => query.limit;
 */
export type MarketplaceAuditQuery = typeof MarketplaceAuditQuery.Type;
/**
 * Schema for one classified marketplace audit record capturing actor, timestamp, operation, and reference UUID without private payload contents.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { MarketplaceAuditEvent } from '@eventiva/contracts/marketplace-durable';
 * const decodeEvent = Schema.decodeUnknownSync(MarketplaceAuditEvent);
 */
export const MarketplaceAuditEvent = Schema.Struct({
    id: Schema.String,
    scope: ExchangeScope,
    actor: SubjectId,
    at: EpochMillis,
    operation: Schema.Literal('provision', 'revoke', 'stage', 'claim', 'retry', 'recorded', 'blocked', 'exhausted'),
    reference: Schema.UUID,
}).annotations(strict);
/**
 * Decoded marketplace audit event returned from `MarketplaceAdministration.audit`.
 *
 * @since 0.0.1
 * @example
 * import type { MarketplaceAuditEvent } from '@eventiva/contracts/marketplace-durable';
 * const operationOf = (event: MarketplaceAuditEvent) => event.operation;
 */
export type MarketplaceAuditEvent = typeof MarketplaceAuditEvent.Type;

/**
 * Independent live identity and operator authorization gate, including delegated human and workload assurance.
 *
 * Evaluated inside the serialized transaction even on identical replay; no permissive production layer is shipped.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { MarketplaceOperatorPolicy } from '@eventiva/contracts/marketplace-durable';
 * const policy = Effect.serviceOption(MarketplaceOperatorPolicy);
 */
export class MarketplaceOperatorPolicy extends Context.Tag('@eventiva/contracts/MarketplaceOperatorPolicy')<
    MarketplaceOperatorPolicy,
    {
        /** Recheck this caller's operator authority for the exact exchange scope, including identical retries. */
        readonly authorize: (
            caller: CallerIdentity,
            operation: 'provision' | 'revoke' | 'audit' | 'process',
            scope: ExchangeScope
        ) => Effect.Effect<void, MarketplaceFailure>;
    }
>() {}
/**
 * Fail-closed `MarketplaceOperatorPolicy` layer denying every operator action until a live policy implementation is composed.
 *
 * @since 0.0.1
 * @example
 * import { MarketplaceOperatorPolicyDeny } from '@eventiva/contracts/marketplace-durable';
 * const defaultLayer = MarketplaceOperatorPolicyDeny;
 */
export const MarketplaceOperatorPolicyDeny = Layer.succeed(MarketplaceOperatorPolicy, {
    /**
     * Refuse operator operations until a trusted live policy is composed.
     *
     * @returns A failing Effect carrying `MarketplaceFailure` with reason `denied`.
     */
    authorize: () => Effect.fail(new MarketplaceFailure({ reason: 'denied' })),
});

/** Authenticated tenant, caller, and live operator-policy services required by marketplace administration and outbox operations. */
type OperatorContext = Caller | CurrentTenant | MarketplaceOperatorPolicy;
/**
 * Tenant-routed administration port for classified marketplace references, participant grants, and bounded audit reads, independent of participant authority.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { MarketplaceAdministration } from '@eventiva/contracts/marketplace-durable';
 * const audit = Effect.flatMap(MarketplaceAdministration, (admin) => admin.audit(query));
 */
export class MarketplaceAdministration extends Context.Tag('@eventiva/contracts/MarketplaceAdministration')<
    MarketplaceAdministration,
    {
        /** Atomically provision an immutable reference and grant under a retry-safe request and live operator checks. */
        readonly provision: (input: ProvisionExchange) => Effect.Effect<void, MarketplaceFailure, OperatorContext>;
        /** Revoke the scoped participant grant with request deduplication and fresh operator authorization. */
        readonly revoke: (input: RevokeParticipant) => Effect.Effect<void, MarketplaceFailure, OperatorContext>;
        /** Release only bounded classified audit metadata for an authorized exchange scope. */
        readonly audit: (
            input: MarketplaceAuditQuery
        ) => Effect.Effect<ReadonlyArray<MarketplaceAuditEvent>, MarketplaceFailure, OperatorContext>;
    }
>() {}

/**
 * Schema for requesting a lease over a due local marketplace outbox command.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ClaimExchange } from '@eventiva/contracts/marketplace-durable';
 * const decodeClaim = Schema.decodeUnknownSync(ClaimExchange);
 */
export const ClaimExchange = Schema.Struct({
    command: Schema.UUID,
    leaseMs: Schema.Int.pipe(Schema.positive(), Schema.lessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
    maxAttempts: Schema.Int.pipe(Schema.positive(), Schema.lessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
}).annotations(strict);
/**
 * Validated claim request specifying command identity, lease duration in milliseconds, and attempt ceiling.
 *
 * @since 0.0.1
 * @example
 * import type { ClaimExchange } from '@eventiva/contracts/marketplace-durable';
 * const leaseMs = (input: ClaimExchange) => input.leaseMs;
 */
export type ClaimExchange = typeof ClaimExchange.Type;
/**
 * Schema for a local metadata-processing lease fence; never a token to release private records.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ExchangeClaim } from '@eventiva/contracts/marketplace-durable';
 * const decodeFence = Schema.decodeUnknownSync(ExchangeClaim);
 */
export const ExchangeClaim = Schema.Struct({
    command: Schema.UUID,
    lease: Schema.UUID,
    attempt: Schema.Int.pipe(Schema.positive()),
}).annotations(strict);
/**
 * Active lease fence pairing a claimed outbox command UUID, unique lease UUID, and 1-based attempt number.
 *
 * @since 0.0.1
 * @example
 * import type { ExchangeClaim } from '@eventiva/contracts/marketplace-durable';
 * const attemptOf = (claim: ExchangeClaim) => claim.attempt;
 */
export type ExchangeClaim = typeof ExchangeClaim.Type;
/**
 * Schema for settling a claimed marketplace outbox command as `recorded` or scheduling a `retry` at `availableAt`.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { SettleExchange } from '@eventiva/contracts/marketplace-durable';
 * const decodeSettle = Schema.decodeUnknownSync(SettleExchange);
 */
export const SettleExchange = Schema.Struct({
    claim: ExchangeClaim,
    outcome: Schema.Union(
        Schema.Struct({ state: Schema.Literal('recorded') }).annotations(strict),
        Schema.Struct({
            state: Schema.Literal('retry'),
            availableAt: EpochMillis.pipe(Schema.nonNegative()),
        }).annotations(strict)
    ),
}).annotations(strict);
/**
 * Validated settlement input binding an `ExchangeClaim` fence to its recorded or retry outcome.
 *
 * @since 0.0.1
 * @example
 * import type { SettleExchange } from '@eventiva/contracts/marketplace-durable';
 * const outcomeState = (input: SettleExchange) => input.outcome.state;
 */
export type SettleExchange = typeof SettleExchange.Type;
/**
 * SQL-backed local marketplace outbox port recording delivery evidence without remote invocation, saga effects, or private payloads.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { MarketplaceOutbox } from '@eventiva/contracts/marketplace-durable';
 * const claim = Effect.flatMap(MarketplaceOutbox, (outbox) => outbox.claim(request));
 */
export class MarketplaceOutbox extends Context.Tag('@eventiva/contracts/MarketplaceOutbox')<
    MarketplaceOutbox,
    {
        /** Lease due local intent with a fresh fence after operator and classified-reference authorization; absence is not delivery. */
        readonly claim: (
            input: ClaimExchange
        ) => Effect.Effect<ExchangeClaim | undefined, MarketplaceFailure, OperatorContext | MarketplaceAuthority>;
        /** Record local completion or retry against the exact lease fence, reauthorizing completed retries as well. */
        readonly settle: (
            input: SettleExchange
        ) => Effect.Effect<void, MarketplaceFailure, OperatorContext | MarketplaceAuthority>;
    }
>() {}
