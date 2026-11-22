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
 * Schema for cross-tenant marketplace exchange scope carrying opaque identifiers and purpose only, with no pricing, messages, or operational payloads.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ExchangeScope } from '@eventiva/contracts/marketplace';
 * const decodeScope = Schema.decodeUnknownSync(ExchangeScope);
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
             * Require an exchange to cross distinct tenant identities rather than represent an internal transfer.
             *
             * @param scope - Decoded exchange scope candidate whose owner and recipient tenants are compared.
             * @returns `true` when `scope.ownerTenant !== scope.recipientTenant`.
             */
            (scope) => scope.ownerTenant !== scope.recipientTenant
        )
    );
/**
 * Validated cross-tenant exchange scope identifying owner, recipient, resource, and declared purpose.
 *
 * @since 0.0.1
 * @example
 * import type { ExchangeScope } from '@eventiva/contracts/marketplace';
 * const purposeOf = (scope: ExchangeScope) => scope.purpose;
 */
export type ExchangeScope = typeof ExchangeScope.Type;
/**
 * Schema for the two permitted participant marketplace actions (`read` and `stage`).
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ExchangeAction } from '@eventiva/contracts/marketplace';
 * const action = Schema.decodeUnknownSync(ExchangeAction)('read');
 */
export const ExchangeAction = Schema.Literal('read', 'stage');
/**
 * Participant action literal (`'read'` or `'stage'`) authorized under a `ParticipantGrant`.
 *
 * @since 0.0.1
 * @example
 * import type { ExchangeAction } from '@eventiva/contracts/marketplace';
 * const action: ExchangeAction = 'stage';
 */
export type ExchangeAction = typeof ExchangeAction.Type;
/**
 * Schema for a scoped, time-bounded, revocable participant grant authorizing one subject to read or stage within an `ExchangeScope`.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ParticipantGrant } from '@eventiva/contracts/marketplace';
 * const decodeGrant = Schema.decodeUnknownSync(ParticipantGrant);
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
 * Decoded marketplace participant grant evaluated inside `MarketplaceStore.transaction`.
 *
 * @since 0.0.1
 * @example
 * import type { ParticipantGrant } from '@eventiva/contracts/marketplace';
 * const isRevoked = (grant: ParticipantGrant) => grant.revoked;
 */
export type ParticipantGrant = typeof ParticipantGrant.Type;
/**
 * Schema for an immutable classified snapshot reference; still classified metadata, never a public listing or permission to fetch the source record.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { SnapshotReference } from '@eventiva/contracts/marketplace';
 * const decodeRef = Schema.decodeUnknownSync(SnapshotReference);
 */
export const SnapshotReference = Schema.Struct({
    id: Schema.UUID,
    scope: ExchangeScope,
    sourceRecord: Schema.UUID,
    sourceVersion: Version,
    classification: SecurityProfile.pipe(
        Schema.filter(
            /**
             * Admit only classified (`sensitive` or `restricted`) references; neither `baseline` publication nor `vault` release is represented here.
             *
             * @param profile - Candidate `SecurityProfile` attached to the snapshot reference.
             * @returns `true` when `profile` is `'sensitive'` or `'restricted'`.
             */
            (profile) => profile === 'sensitive' || profile === 'restricted'
        )
    ),
}).annotations(strict);
/**
 * Immutable classified snapshot reference shared across a marketplace `ExchangeScope`.
 *
 * @since 0.0.1
 * @example
 * import type { SnapshotReference } from '@eventiva/contracts/marketplace';
 * const versionOf = (ref: SnapshotReference) => ref.sourceVersion;
 */
export type SnapshotReference = typeof SnapshotReference.Type;
/**
 * Schema for requesting a classified `SnapshotReference` read using a participant grant and exchange scope.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ReadSnapshot } from '@eventiva/contracts/marketplace';
 * const decodeRead = Schema.decodeUnknownSync(ReadSnapshot);
 */
export const ReadSnapshot = Schema.Struct({
    grant: Schema.UUID,
    snapshot: Schema.UUID,
    scope: ExchangeScope,
}).annotations(strict);
/**
 * Validated request payload for reading a classified marketplace snapshot reference.
 *
 * @since 0.0.1
 * @example
 * import type { ReadSnapshotRequest } from '@eventiva/contracts/marketplace';
 * const snapshotId = (request: ReadSnapshotRequest) => request.snapshot;
 */
export type ReadSnapshotRequest = typeof ReadSnapshot.Type;
/**
 * Schema for staging a local marketplace exchange intent against an expected snapshot version under a deduplicated command UUID.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { StageExchange } from '@eventiva/contracts/marketplace';
 * const decodeStage = Schema.decodeUnknownSync(StageExchange);
 */
export const StageExchange = Schema.Struct({
    ...ReadSnapshot.fields,
    command: Schema.UUID,
    expectedVersion: Version,
}).annotations(strict);
/**
 * Validated request payload for staging a local marketplace exchange intent.
 *
 * @since 0.0.1
 * @example
 * import type { StageExchangeRequest } from '@eventiva/contracts/marketplace';
 * const commandId = (request: StageExchangeRequest) => request.command;
 */
export type StageExchangeRequest = typeof StageExchange.Type;
/**
 * Schema for pending local exchange intent only; never proof of a remote commitment, invoice, payment, or stock hold.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ExchangeIntent } from '@eventiva/contracts/marketplace';
 * const decodeIntent = Schema.decodeUnknownSync(ExchangeIntent);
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
 * Persisted pending local marketplace intent staged alongside an outbox entry.
 *
 * @since 0.0.1
 * @example
 * import type { ExchangeIntent } from '@eventiva/contracts/marketplace';
 * const commandOf = (intent: ExchangeIntent) => intent.command;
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
 * Closed marketplace boundary error carrying only safe reason codes, never classified identifiers, rejected inputs, or vendor diagnostics.
 *
 * @since 0.0.1
 * @example
 * import { MarketplaceFailure } from '@eventiva/contracts/marketplace';
 * const denied = new MarketplaceFailure({ reason: 'denied' });
 */
export class MarketplaceFailure extends FailureBase {}

/**
 * Feature flag descriptor gating classified marketplace reference authorization and local intent staging; defaults off.
 *
 * @since 0.0.1
 * @example
 * import { marketplaceFlag } from '@eventiva/contracts/marketplace';
 * const flagKey = marketplaceFlag.key;
 */
export const marketplaceFlag = {
    key: 'marketplace.foundation-enabled',
    owner: 'marketplace',
    description: 'Enable classified marketplace reference authorization and local intent staging.',
    safeDefault: false,
};

/**
 * Trusted independent resource, purpose, and profile release gate for classified metadata (never caller-supplied claims or crypto authority).
 *
 * Refreshes live permissions and required workload/broker assurance on every call under the sealed security profiles; success never permits private payload processing.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { MarketplaceAuthority } from '@eventiva/contracts/marketplace';
 * const check = Effect.flatMap(MarketplaceAuthority, (auth) => auth.authorize(caller, snapshot, 'read'));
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
 * Fail-closed `MarketplaceAuthority` layer denying classified metadata release until an independent live authority is composed.
 *
 * @since 0.0.1
 * @example
 * import { MarketplaceAuthorityDeny } from '@eventiva/contracts/marketplace';
 * const defaultLayer = MarketplaceAuthorityDeny;
 */
export const MarketplaceAuthorityDeny = Layer.succeed(MarketplaceAuthority, {
    /**
     * Deny classified metadata release until independent trusted authority is supplied.
     *
     * @returns A failing Effect carrying `MarketplaceFailure` with reason `denied`.
     */
    authorize: () => Effect.fail(new MarketplaceFailure({ reason: 'denied' })),
});

/**
 * Backend-only transaction capability exposed inside `MarketplaceStore.transaction`, without raw tenant SQL or canonical-record fetch/write access.
 *
 * @since 0.0.1
 * @example
 * import type { MarketplaceTransaction } from '@eventiva/contracts/marketplace';
 * const readGrant = (tx: MarketplaceTransaction, id: string) => tx.grant(id);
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
 * Durable marketplace persistence port serializing live grant checks with revocations and command deduplication while committing intent and outbox atomically.
 *
 * Implementations roll back on typed failure, defect, or interruption, never acknowledge before commit, and disallow external I/O inside callbacks except trusted live policy checks.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { MarketplaceStore } from '@eventiva/contracts/marketplace';
 * const runTx = Effect.flatMap(MarketplaceStore, (store) => store.transaction((tx) => tx.grant(grantId)));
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
 * Fail-closed `MarketplaceStore` layer reporting `unavailable` without invoking callbacks when no durable store is composed.
 *
 * @since 0.0.1
 * @example
 * import { MarketplaceStoreUnavailable } from '@eventiva/contracts/marketplace';
 * const defaultLayer = MarketplaceStoreUnavailable;
 */
export const MarketplaceStoreUnavailable = Layer.succeed(MarketplaceStore, {
    /**
     * Reject transaction admission without evaluating the callback when no durable marketplace store is composed.
     *
     * @returns A failing Effect carrying `MarketplaceFailure` with reason `unavailable`.
     */
    transaction: () => Effect.fail(new MarketplaceFailure({ reason: 'unavailable' })),
});
