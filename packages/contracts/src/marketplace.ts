/**
 * @file packages/contracts/src/marketplace.ts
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

import { type Cause, Context, Data, Effect, Layer, Schema } from 'effect';
import type { CallerIdentity } from './caller.ts';
import { SubjectId, TenantId } from './ids.ts';
import { SecurityProfile } from './security.ts';
import { EpochMillis, Version } from './storage.ts';

const strict = { parseOptions: { onExcessProperty: 'error' } } as const;
/**
 * Opaque identifiers only. No arbitrary metadata, messages, pricing or operational values. It names one exchange
 * between an owner tenant and a different recipient tenant about one resource, for a non-empty, already trimmed
 * purpose of at most 100 characters. Decoding rejects unknown properties and a scope whose two tenants are the same.
 *
 * @since 0.0.1
 * @example
 * const scope = Schema.decodeUnknownSync(ExchangeScope)({ exchange, ownerTenant, recipientTenant, resource, purpose: 'quote' });
 */
export const ExchangeScope = Schema.Struct({
    exchange: Schema.UUID,
    ownerTenant: TenantId,
    recipientTenant: TenantId,
    resource: Schema.UUID,
    purpose: Schema.NonEmptyTrimmedString.pipe(Schema.maxLength(100)),
})
    .annotations(strict)
    .pipe(
        Schema.filter(
            /**
             * Require an exchange to cross tenant identities rather than describe an internal transfer.
             *
             * @param scope - The scope fields after their own checks have passed.
             * @returns Whether the owner and recipient tenants differ.
             */
            (scope) => scope.ownerTenant !== scope.recipientTenant
        )
    );
/**
 * A decoded exchange scope; every grant, snapshot and request must carry the same five fields to match it.
 *
 * @since 0.0.1
 * @example
 * const scope: ExchangeScope = grant.scope;
 */
export type ExchangeScope = typeof ExchangeScope.Type;
/**
 * The two actions a participant grant can permit: `read` a classified snapshot reference, or `stage` a local intent
 * on it.
 *
 * @since 0.0.1
 * @example
 * const action = Schema.decodeUnknownSync(ExchangeAction)('read');
 */
export const ExchangeAction = Schema.Literal('read', 'stage');
/**
 * Either `read` or `stage`. A grant names exactly one, so a read grant cannot stage and a stage grant cannot read.
 *
 * @since 0.0.1
 * @example
 * const action: ExchangeAction = 'stage';
 */
export type ExchangeAction = typeof ExchangeAction.Type;
/**
 * Permission for one subject of one participant tenant to perform one `action` within `scope` until `expiresAt`.
 * Decoding checks shape only and rejects unknown properties; callers such as `readSnapshot` and `stageExchange` check
 * the live grant's revocation, expiry, participant, subject, action and scope on every call.
 *
 * @since 0.0.1
 * @example
 * const grant = Schema.decodeUnknownSync(ParticipantGrant)(storedGrant);
 */
export const ParticipantGrant = Schema.Struct({
    id: Schema.UUID,
    scope: ExchangeScope,
    participantTenant: TenantId,
    subject: SubjectId,
    action: ExchangeAction,
    expiresAt: EpochMillis,
    revoked: Schema.Boolean,
}).annotations(strict);
/**
 * A decoded participant grant; `revoked` and `expiresAt` are as last read and must be checked again before use.
 *
 * @since 0.0.1
 * @example
 * const usable = !grant.revoked && grant.expiresAt > now;
 */
export type ParticipantGrant = typeof ParticipantGrant.Type;
/**
 * Still classified: a reference is not a public listing or permission to fetch the source record. It pins one source
 * record at `sourceVersion` within `scope`, and decoding admits only the `sensitive` and `restricted` profiles and
 * rejects unknown properties.
 *
 * @since 0.0.1
 * @example
 * const snapshot = Schema.decodeUnknownSync(SnapshotReference)({ id, scope, sourceRecord, sourceVersion: 3, classification: 'restricted' });
 */
export const SnapshotReference = Schema.Struct({
    id: Schema.UUID,
    scope: ExchangeScope,
    sourceRecord: Schema.UUID,
    sourceVersion: Version,
    classification: SecurityProfile.pipe(
        Schema.filter(
            /**
             * Admit only classified references; neither baseline publication nor vault release is represented here.
             *
             * @param profile - The reference's sealed security profile.
             * @returns Whether the profile is `sensitive` or `restricted`.
             */
            (profile) => profile === 'sensitive' || profile === 'restricted'
        )
    ),
}).annotations(strict);
/**
 * A decoded classified snapshot reference; it carries identifiers and a version, never source-record contents.
 *
 * @since 0.0.1
 * @example
 * const snapshot: SnapshotReference = yield* readSnapshot(request);
 */
export type SnapshotReference = typeof SnapshotReference.Type;
/**
 * Request to read one snapshot reference under one grant. Decoding rejects unknown properties; `readSnapshot` denies
 * the read unless `scope` matches both the grant's and the snapshot's scope exactly.
 *
 * @since 0.0.1
 * @example
 * const request = Schema.decodeUnknownSync(ReadSnapshot)({ grant, snapshot, scope });
 */
export const ReadSnapshot = Schema.Struct({
    grant: Schema.UUID,
    snapshot: Schema.UUID,
    scope: ExchangeScope,
}).annotations(strict);
/**
 * The input `readSnapshot` accepts: a grant id, a snapshot id and the exchange scope both must match.
 *
 * @since 0.0.1
 * @example
 * const snapshot = yield* readSnapshot({ grant, snapshot: snapshotId, scope });
 */
export type ReadSnapshotRequest = typeof ReadSnapshot.Type;
/**
 * Request to stage a local intent: the `ReadSnapshot` fields plus a `command` id that deduplicates retries and an
 * `expectedVersion` that must equal the snapshot's `sourceVersion`. The version check concerns the immutable source
 * record, not quote freshness. Decoding rejects unknown properties.
 *
 * @since 0.0.1
 * @example
 * const request = Schema.decodeUnknownSync(StageExchange)({ grant, snapshot, scope, command, expectedVersion: 3 });
 */
export const StageExchange = Schema.Struct({
    ...ReadSnapshot.fields,
    command: Schema.UUID,
    expectedVersion: Version,
}).annotations(strict);
/**
 * The input `stageExchange` accepts; a version that differs from the snapshot's fails with `conflict`.
 *
 * @since 0.0.1
 * @example
 * const intent = yield* stageExchange({ grant, snapshot: snapshotId, scope, command, expectedVersion: 3 });
 */
export type StageExchangeRequest = typeof StageExchange.Type;
/**
 * Pending local intent only, never proof of a remote commitment, invoice, payment or stock hold. It binds the command,
 * grant, tenant, subject, the delegating human in `onBehalfOf` (or `null`) and the full classified snapshot, and
 * `pending` is its only state. Decoding rejects unknown properties.
 *
 * @since 0.0.1
 * @example
 * const intent = Schema.decodeUnknownSync(ExchangeIntent)(storedIntent);
 */
export const ExchangeIntent = Schema.Struct({
    command: Schema.UUID,
    grant: Schema.UUID,
    tenant: TenantId,
    subject: SubjectId,
    onBehalfOf: Schema.NullOr(SubjectId),
    snapshot: SnapshotReference,
    state: Schema.Literal('pending'),
}).annotations(strict);
/**
 * A decoded pending intent, as `stageExchange` returns it for a new command or an identical retry.
 *
 * @since 0.0.1
 * @example
 * const intent: ExchangeIntent = yield* stageExchange(request);
 */
export type ExchangeIntent = typeof ExchangeIntent.Type;

/** Closed failure categories that can cross the marketplace boundary without disclosing classified context. */
interface MarketplaceFailureFields {
    readonly reason: 'invalid' | 'denied' | 'conflict' | 'unavailable' | 'disabled' | 'trust-unapproved';
}
/** Construct a yieldable marketplace error without leaking the vendor's generic constructor into declarations. */
const FailureBase: new (
    fields: MarketplaceFailureFields
) => Cause.YieldableError & MarketplaceFailureFields & { readonly _tag: 'MarketplaceFailure' } =
    Data.TaggedError('MarketplaceFailure');
/**
 * Safe closed reasons only. Never include classified identifiers, rejected values or vendor errors. `invalid` means
 * input or stored data failed to decode, `denied` that live authority is missing, `conflict` that a version or retry
 * binding differs, `unavailable` that the durable store is missing or failed, `disabled` that the marketplace flag is
 * off, and `trust-unapproved` that private release is refused.
 *
 * @since 0.0.1
 * @example
 * const failure = new MarketplaceFailure({ reason: 'denied' });
 */
export class MarketplaceFailure extends FailureBase {}

/**
 * Feature flag for classified reference reads and local intent staging. It is off by default: `readSnapshot` and
 * `stageExchange` fail with `disabled` until the trusted flag evaluation turns it on.
 *
 * @since 0.0.1
 * @example
 * const enabled = (yield* (yield* Flags).evaluate(marketplaceFlag)).value;
 */
export const marketplaceFlag = {
    key: 'marketplace.foundation-enabled',
    owner: 'marketplace',
    description: 'Enable classified marketplace reference authorization and local intent staging.',
    safeDefault: false,
};

/**
 * Trusted independent resource/purpose/profile release gate, NOT caller-supplied claims or crypto authority.
 * Refresh live permissions and required workload/broker assurance for classified METADATA on every call.
 * Use the existing sealed security profiles; restricted metadata is not downgraded to public identifiers.
 * No implementation or provider selection is supplied; `MarketplaceAuthorityDeny` is the only layer here.
 * Success never permits private payload processing.
 *
 * @since 0.0.1
 * @example
 * yield* (yield* MarketplaceAuthority).authorize(caller, snapshot, 'read');
 */
export class MarketplaceAuthority extends Context.Tag('@eventiva/contracts/MarketplaceAuthority')<
    MarketplaceAuthority,
    {
        /** Verify live release authority for this exact classified reference and action; success never releases its payload. */
        readonly authorize: (
            caller: CallerIdentity,
            snapshot: SnapshotReference,
            action: ExchangeAction
        ) => Effect.Effect<void, MarketplaceFailure>;
    }
>() {}
/**
 * Closed default that denies every classified-metadata authorization, so nothing is released until an independent
 * trusted authority replaces it.
 *
 * @since 0.0.1
 * @example
 * const denied = stageExchange(request).pipe(Effect.provide(MarketplaceAuthorityDeny));
 */
export const MarketplaceAuthorityDeny = Layer.succeed(MarketplaceAuthority, {
    /**
     * Deny classified metadata release until independent trusted authority is supplied.
     *
     * @returns An Effect that never succeeds.
     * @fails {MarketplaceFailure} With `denied` on every call, whatever the caller, reference or action.
     */
    authorize: () => Effect.fail(new MarketplaceFailure({ reason: 'denied' })),
});

/**
 * Backend-only transaction capability. No raw tenant SQL or canonical-record fetch/write capability. Use it only
 * inside the `MarketplaceStore.transaction` callback that receives it.
 *
 * @since 0.0.1
 * @example
 * const grant = yield* transaction.grant(request.grant);
 */
export interface MarketplaceTransaction {
    /** Read the routed tenant's current grant inside the serialization boundary shared with revocation. */
    readonly grant: (id: string) => Effect.Effect<ParticipantGrant | undefined, MarketplaceFailure>;
    /** Read an immutable classified reference, not the underlying private record. */
    readonly snapshot: (id: string) => Effect.Effect<SnapshotReference | undefined, MarketplaceFailure>;
    /** Look up an existing command for exact replay/conflict validation before staging another intent. */
    readonly intent: (command: string) => Effect.Effect<ExchangeIntent | undefined, MarketplaceFailure>;
    /** Persist local pending intent within the owning transaction; this does not establish a remote commitment. */
    readonly insertIntent: (intent: ExchangeIntent) => Effect.Effect<void, MarketplaceFailure>;
    /** Stage local processing alongside its intent so either both commit or neither does. */
    readonly enqueue: (intent: ExchangeIntent) => Effect.Effect<void, MarketplaceFailure>;
}
/**
 * Must serialize live grant checks with revocations and deduplication, committing intent + outbox atomically.
 * Roll back on typed failure, defect or interruption. Never acknowledge before durable commit. No external IO
 * in callbacks except trusted live policy checks. Snapshot references are immutable, including classification.
 * Grant/snapshot creation and grant revocation belong to an independently authorized control plane.
 *
 * @since 0.0.1
 * @example
 * const snapshot = yield* (yield* MarketplaceStore).transaction((tx) => tx.snapshot(request.snapshot));
 */
export class MarketplaceStore extends Context.Tag('@eventiva/contracts/MarketplaceStore')<
    MarketplaceStore,
    {
        /** Run a tenant-bound callback with atomic intent/outbox writes and grant-revocation serialization. */
        readonly transaction: <A, E, R>(
            /** Use only this transaction's reference/intent capabilities and trusted live policy checks, never external effects. */
            use: (transaction: MarketplaceTransaction) => Effect.Effect<A, E, R>
        ) => Effect.Effect<A, E | MarketplaceFailure, R>;
    }
>() {}
/**
 * Closed default for when no durable marketplace store is composed: every transaction fails before its callback runs.
 *
 * @since 0.0.1
 * @example
 * const unavailable = stageExchange(request).pipe(Effect.provide(MarketplaceStoreUnavailable));
 */
export const MarketplaceStoreUnavailable = Layer.succeed(MarketplaceStore, {
    /**
     * Reject admission without evaluating the callback when no durable marketplace store is composed.
     *
     * @returns An Effect that never succeeds.
     * @fails {MarketplaceFailure} With `unavailable` on every call.
     */
    transaction: () => Effect.fail(new MarketplaceFailure({ reason: 'unavailable' })),
});
