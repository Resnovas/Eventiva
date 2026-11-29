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
 * Request to provision one immutable snapshot reference and its participant grant, deduplicated by the `request` id.
 * Decoding checks shape and rejects unknown properties; `MarketplaceAdministration.provision` rejects mismatched
 * scopes, revoked or expired grants and participants outside the scope.
 *
 * @since 0.0.1
 * @example
 * const input = Schema.decodeUnknownSync(ProvisionExchange)({ request, snapshot, grant });
 */
export const ProvisionExchange = Schema.Struct({
    request: Schema.UUID,
    snapshot: SnapshotReference,
    grant: ParticipantGrant,
}).annotations(strict);
/**
 * A decoded provisioning request: its retry key, the snapshot reference and the grant to create.
 *
 * @since 0.0.1
 * @example
 * yield* (yield* MarketplaceAdministration).provision({ request, snapshot, grant });
 */
export type ProvisionExchange = typeof ProvisionExchange.Type;
/**
 * Request to revoke one participant grant within `scope`, deduplicated by the `request` id. Decoding rejects unknown
 * properties. Revocation is one-way: no request re-enables a grant.
 *
 * @since 0.0.1
 * @example
 * const input = Schema.decodeUnknownSync(RevokeParticipant)({ request, scope, grant: grantId });
 */
export const RevokeParticipant = Schema.Struct({
    request: Schema.UUID,
    scope: ExchangeScope,
    grant: Schema.UUID,
}).annotations(strict);
/**
 * A decoded revocation request: its retry key, the exchange scope and the grant id to revoke.
 *
 * @since 0.0.1
 * @example
 * yield* (yield* MarketplaceAdministration).revoke({ request, scope, grant: grantId });
 */
export type RevokeParticipant = typeof RevokeParticipant.Type;
/**
 * Query for the audit events of one exact exchange scope, at most `limit` of them, where `limit` is an integer from 1
 * to 100. There is no cross-scope listing. Decoding rejects unknown properties.
 *
 * @since 0.0.1
 * @example
 * const query = Schema.decodeUnknownSync(MarketplaceAuditQuery)({ scope, limit: 100 });
 */
export const MarketplaceAuditQuery = Schema.Struct({
    scope: ExchangeScope,
    limit: Schema.Int.pipe(Schema.between(1, 100)),
}).annotations(strict);
/**
 * A decoded audit query: the exact scope and the page size.
 *
 * @since 0.0.1
 * @example
 * const events = yield* (yield* MarketplaceAdministration).audit({ scope, limit: 100 });
 */
export type MarketplaceAuditQuery = typeof MarketplaceAuditQuery.Type;
/**
 * One audit record: the subject in `actor` performed `operation` at `at`, on the grant named by `reference` for
 * `provision` and `revoke`, or on the staged command it names for every other operation. It holds identifiers and
 * times only, never record contents. Decoding rejects unknown properties.
 *
 * @since 0.0.1
 * @example
 * const event = Schema.decodeUnknownSync(Schema.parseJson(MarketplaceAuditEvent))(row.body);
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
 * A decoded audit event, as `MarketplaceAdministration.audit` returns it.
 *
 * @since 0.0.1
 * @example
 * const [first]: ReadonlyArray<MarketplaceAuditEvent> = yield* administration.audit({ scope, limit: 1 });
 */
export type MarketplaceAuditEvent = typeof MarketplaceAuditEvent.Type;

/**
 * Independent live identity/operator gate, including delegated human and workload assurance.
 * Called inside the serialized transaction even on identical replay. No accepting production layer.
 * Whatever it allows, administration and outbox calls still require a participant tenant, and the owner tenant for
 * `provision` and `revoke`.
 *
 * @since 0.0.1
 * @example
 * yield* (yield* MarketplaceOperatorPolicy).authorize(caller, 'audit', scope);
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
 * Closed default that refuses every operator operation, so administration and outbox calls fail with `denied` until a
 * trusted live policy is composed.
 *
 * @since 0.0.1
 * @example
 * const denied = administration.audit({ scope, limit: 10 }).pipe(Effect.provide(MarketplaceOperatorPolicyDeny));
 */
export const MarketplaceOperatorPolicyDeny = Layer.succeed(MarketplaceOperatorPolicy, {
    /**
     * Refuse operator operations until a trusted live policy is composed.
     *
     * @returns An Effect that never succeeds.
     * @fails {MarketplaceFailure} With `denied` on every call, whatever the caller, operation or scope.
     */
    authorize: () => Effect.fail(new MarketplaceFailure({ reason: 'denied' })),
});

/** Services every administration and outbox call requires: the caller, the routed tenant and the live operator policy. */
type OperatorContext = Caller | CurrentTenant | MarketplaceOperatorPolicy;
/**
 * Tenant-routed control plane for classified references and grants, independent of participant read/stage authority.
 * Only the owner tenant may provision or revoke; any participant tenant may read its scope's audit events. Requests
 * are retry-safe: an identical repeat by the same caller is authorized and checked again but writes nothing new, and
 * a reused `request` id with a different body or caller conflicts.
 *
 * @since 0.0.1
 * @example
 * yield* (yield* MarketplaceAdministration).revoke({ request, scope, grant: grantId });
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
 * Request to lease one staged command for local processing for `leaseMs`, within an attempt budget of `maxAttempts`.
 * Both are explicit positive safe integers with no defaults; the first claim pins the budget, and a later claim with a
 * different `maxAttempts` conflicts. Decoding rejects unknown properties.
 *
 * @since 0.0.1
 * @example
 * const claim = yield* (yield* MarketplaceOutbox).claim({ command, leaseMs: 30_000, maxAttempts: 3 });
 */
export const ClaimExchange = Schema.Struct({
    command: Schema.UUID,
    leaseMs: Schema.Int.pipe(Schema.positive(), Schema.lessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
    maxAttempts: Schema.Int.pipe(Schema.positive(), Schema.lessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
}).annotations(strict);
/**
 * A decoded claim request: the command, the lease length in milliseconds and the attempt budget.
 *
 * @since 0.0.1
 * @example
 * const input: ClaimExchange = { command, leaseMs: 30_000, maxAttempts: 3 };
 */
export type ClaimExchange = typeof ClaimExchange.Type;
/**
 * A fence for local metadata processing only. Not a token to release private records. `lease` is a fresh UUID per
 * claim and `attempt` counts claims from 1; settlement accepts it only while that lease is current and unexpired.
 *
 * @since 0.0.1
 * @example
 * const claim = Schema.decodeUnknownSync(ExchangeClaim)({ command, lease, attempt: 1 });
 */
export const ExchangeClaim = Schema.Struct({
    command: Schema.UUID,
    lease: Schema.UUID,
    attempt: Schema.Int.pipe(Schema.positive()),
}).annotations(strict);
/**
 * The lease fence `MarketplaceOutbox.claim` returns when a command is eligible.
 *
 * @since 0.0.1
 * @example
 * const claim: ExchangeClaim | undefined = yield* outbox.claim(input);
 */
export type ExchangeClaim = typeof ExchangeClaim.Type;
/**
 * Settlement of one claim. `recorded` stores local completion evidence only; `retry` makes the command claimable
 * again from `availableAt`, a non-negative epoch millisecond, and is recorded as `exhausted` once the attempt budget is
 * spent. Decoding rejects unknown properties at every level.
 *
 * @since 0.0.1
 * @example
 * const input = Schema.decodeUnknownSync(SettleExchange)({ claim, outcome: { state: 'retry', availableAt: now + 60_000 } });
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
 * A decoded settlement: the claim being settled and its `recorded` or `retry` outcome.
 *
 * @since 0.0.1
 * @example
 * yield* outbox.settle({ claim, outcome: { state: 'recorded' } });
 */
export type SettleExchange = typeof SettleExchange.Type;
/**
 * SQL-backed local delivery evidence. No remote invocation, saga effects or private payloads. Each call needs the
 * operator services plus a live `MarketplaceAuthority` for the intent's original snapshot, and only the subject that
 * staged a command, under the same tenant and delegation, may claim or settle it.
 *
 * @since 0.0.1
 * @example
 * const claim = yield* (yield* MarketplaceOutbox).claim({ command, leaseMs: 30_000, maxAttempts: 3 });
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
