/**
 * @file packages/contracts/src/approval.ts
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

import { Context, type Effect, Schema } from 'effect';
import { ActionName } from './action.ts';
import { CallerIdentity } from './caller.ts';
import { SubjectId, TenantId } from './ids.ts';
import { EpochMillis, type JsonValue, UuidV7, Version } from './storage.ts';

/**
 * Schema for an approval-proof retention window: either a named calendar period (`six-months`, `two-years`) or a fixed integer count of 90 to 730 days; six months is never silently rounded to 180 days.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ApprovalRetention } from '@eventiva/contracts/approval';
 * const window = Schema.decodeUnknownSync(ApprovalRetention)('six-months');
 */
export const ApprovalRetention = Schema.Union(
    Schema.Literal('six-months', 'two-years'),
    Schema.Number.pipe(Schema.int(), Schema.between(90, 730))
);
/**
 * Validated approval-proof retention setting (`'six-months'`, `'two-years'`, or 90-730 days).
 *
 * @since 0.0.1
 * @example
 * import type { ApprovalRetention } from '@eventiva/contracts/approval';
 * const retention: ApprovalRetention = 180;
 */
export type ApprovalRetention = typeof ApprovalRetention.Type;

/**
 * Compute the UTC epoch-millisecond retention expiry for an approval anchor instant, applying end-of-month clamping for calendar periods and exact 86,400,000 ms UTC days for numeric windows.
 *
 * @since 0.0.1
 * @param at - UTC epoch-millisecond anchor timestamp (approval use, revocation, or expiry time).
 * @param retention - Calendar period (`'six-months'` or `'two-years'`) or integer day count (90 to 730).
 * @returns UTC epoch milliseconds at which the approval proof becomes eligible for deletion.
 * @example
 * import { approvalRetentionEnd } from '@eventiva/contracts/approval';
 * const retainUntil = approvalRetentionEnd(Date.UTC(2026, 7, 31), 'six-months');
 */
export const approvalRetentionEnd = (at: number, retention: ApprovalRetention): number => {
    // Preserve time of day and clamp August 31 plus six months to February's final day, not March.
    if (typeof retention === 'number') return at + retention * 86_400_000;
    const date = new Date(at);
    const day = date.getUTCDate();
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() + (retention === 'six-months' ? 6 : 24));
    const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    date.setUTCDate(Math.min(day, last));
    return date.getTime();
};

/**
 * Schema for trusted tenant approval policy bounds; no session maximum is inferred from the one-hour OIDC test fixture.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ApprovalSettings } from '@eventiva/contracts/approval';
 * const decodeSettings = Schema.decodeUnknownSync(ApprovalSettings);
 */
export const ApprovalSettings = Schema.Struct({
    sessionLifetimeMs: Schema.Number.pipe(Schema.int(), Schema.between(300_000, Number.MAX_SAFE_INTEGER)),
    lifetimeMs: Schema.Number.pipe(Schema.int(), Schema.between(300_000, Number.MAX_SAFE_INTEGER)),
    retention: Schema.optionalWith(ApprovalRetention, {
        /**
         * Supply the approved `'six-months'` calendar default when the tenant has not configured another retention window.
         *
         * @returns The default calendar retention literal `'six-months'`.
         */
        default: () => 'six-months' as const,
    }),
}).pipe(
    Schema.filter(
        /**
         * Enforce that tenant consent cannot outlive the configured authentication session policy even before per-session capping.
         *
         * @param value - Decoded tenant approval settings candidate.
         * @returns `true` when `lifetimeMs <= sessionLifetimeMs`.
         */
        (value) => value.lifetimeMs <= value.sessionLifetimeMs
    )
);
/**
 * Validated tenant approval lifetime and proof-retention policy.
 *
 * @since 0.0.1
 * @example
 * import type { ApprovalSettings } from '@eventiva/contracts/approval';
 * const lifetime = (settings: ApprovalSettings) => settings.lifetimeMs;
 */
export type ApprovalSettings = typeof ApprovalSettings.Type;

/**
 * Schema for exact action-invocation approval identity; a new write key or changed canonical input always requires a new consent.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ApprovalBinding } from '@eventiva/contracts/approval';
 * const decodeBinding = Schema.decodeUnknownSync(ApprovalBinding);
 */
export const ApprovalBinding = Schema.Struct({
    tenant: TenantId,
    principal: SubjectId,
    action: ActionName,
    version: Schema.Number.pipe(Schema.int(), Schema.positive()),
    inputHash: Schema.NonEmptyString,
    writeKey: Schema.NonEmptyTrimmedString.pipe(Schema.maxLength(512)),
});
/**
 * Exact invocation fingerprint binding an approval proof to one tenant, principal, action version, input hash, and write key.
 *
 * @since 0.0.1
 * @example
 * import type { ApprovalBinding } from '@eventiva/contracts/approval';
 * const keyOf = (binding: ApprovalBinding) => binding.writeKey;
 */
export type ApprovalBinding = typeof ApprovalBinding.Type;

/**
 * Schema pairing a trusted event association with its stable target resource reference; never accepted from a cancellation request.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ApprovalEventScope } from '@eventiva/contracts/approval';
 * const scope = Schema.decodeUnknownSync(ApprovalEventScope)({ event: 'evt-1', resource: 'inv-1' });
 */
export const ApprovalEventScope = Schema.Struct({
    event: Schema.NonEmptyTrimmedString.pipe(Schema.maxLength(512)),
    resource: Schema.NonEmptyTrimmedString.pipe(Schema.maxLength(512)),
});
/**
 * Trusted event and resource association captured when preparing an approval.
 *
 * @since 0.0.1
 * @example
 * import type { ApprovalEventScope } from '@eventiva/contracts/approval';
 * const eventIdOf = (scope: ApprovalEventScope) => scope.event;
 */
export type ApprovalEventScope = typeof ApprovalEventScope.Type;

/**
 * Schema for a review projection derived from a registered codec and live policy carrying no handler, raw input, or grant.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ApprovalPreparation } from '@eventiva/contracts/approval';
 * const decodePrep = Schema.decodeUnknownSync(ApprovalPreparation);
 */
export const ApprovalPreparation = Schema.Struct({
    binding: ApprovalBinding,
    eventScope: Schema.optional(ApprovalEventScope),
    limits: Schema.Record({
        key: Schema.NonEmptyString,
        value: Schema.Number.pipe(Schema.finite(), Schema.nonNegative()),
    }),
});
/**
 * Decoded pre-approval review summary binding limits and optional event scope to an `ApprovalBinding`.
 *
 * @since 0.0.1
 * @example
 * import type { ApprovalPreparation } from '@eventiva/contracts/approval';
 * const limitsOf = (prep: ApprovalPreparation) => prep.limits;
 */
export type ApprovalPreparation = typeof ApprovalPreparation.Type;

/**
 * Schema for minimal first-party human approval evidence omitting tokens, raw input, inferred assurance, and mutable role snapshots.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ApprovalRecord } from '@eventiva/contracts/approval';
 * const decodeRecord = Schema.decodeUnknownSync(ApprovalRecord);
 */
export const ApprovalRecord = Schema.Struct({
    schemaVersion: Schema.Literal(1),
    id: UuidV7,
    revision: Version,
    binding: ApprovalBinding,
    eventScope: Schema.optional(ApprovalEventScope),
    approver: CallerIdentity,
    issuedAt: EpochMillis,
    expiresAt: EpochMillis,
    limits: Schema.Record({
        key: Schema.NonEmptyString,
        value: Schema.Number.pipe(Schema.finite(), Schema.nonNegative()),
    }),
    stepUp: Schema.Literal(false),
    retention: ApprovalRetention,
    retainUntil: EpochMillis,
    usedAt: Schema.NullOr(EpochMillis),
    revokedAt: Schema.NullOr(EpochMillis),
}).pipe(
    Schema.filter(
        /**
         * Reject persisted contradictory human provenance and impossible lifecycle timestamps beyond raw JSON syntax checks.
         *
         * @param value - Decoded approval record candidate being verified for human provenance, window bounds, and retention math.
         * @returns `true` when the approver is an undelegated tenant human and every lifecycle/retention timestamp is consistent.
         */
        (value) =>
            value.approver.kind === 'human' &&
            value.approver.onBehalfOf === undefined &&
            value.approver.tenant === value.binding.tenant &&
            value.expiresAt > value.issuedAt &&
            value.retainUntil ===
                approvalRetentionEnd(value.usedAt ?? value.revokedAt ?? value.expiresAt, value.retention) &&
            (value.usedAt === null || (value.usedAt >= value.issuedAt && value.usedAt < value.expiresAt)) &&
            (value.revokedAt === null ||
                (value.usedAt === null && value.revokedAt >= value.issuedAt && value.revokedAt < value.expiresAt))
    )
);
/**
 * Validated persisted approval decision record stored in `ApprovalStore`.
 *
 * @since 0.0.1
 * @example
 * import type { ApprovalRecord } from '@eventiva/contracts/approval';
 * const isUsed = (record: ApprovalRecord) => record.usedAt !== null;
 */
export type ApprovalRecord = typeof ApprovalRecord.Type;

/**
 * Closed public failure vocabulary for approval preparation, verification, cancellation, and storage; omits SQL diagnostics, rejected payloads, and grant details.
 *
 * @since 0.0.1
 * @example
 * import { ApprovalFailure } from '@eventiva/contracts/approval';
 * const expired = new ApprovalFailure({ reason: 'expired' });
 */
export class ApprovalFailure extends Schema.TaggedError<ApprovalFailure>()('ApprovalFailure', {
    reason: Schema.Literal(
        'unavailable',
        'invalid',
        'missing',
        'conflict',
        'denied',
        'expired',
        'revoked',
        'binding',
        'step-up'
    ),
}) {}

/**
 * Feature-owned trusted event-association seam; absence denies resource-scoped cancellation without disabling own or tenant cancellation.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { ApprovalEvents } from '@eventiva/contracts/approval';
 * const resolveScope = Effect.flatMap(ApprovalEvents, (events) => events.resolve(binding, input));
 */
export class ApprovalEvents extends Context.Tag('@eventiva/contracts/ApprovalEvents')<
    ApprovalEvents,
    {
        /** Resolve the live event and exact grant resource reference after registered canonical input/target validation; never accept cancellation-request association. */
        readonly resolve: (
            binding: ApprovalBinding,
            input: JsonValue
        ) => Effect.Effect<ApprovalEventScope | undefined, ApprovalFailure>;
        /** Recheck the captured resource's continued tenant-local event association, denying changed/unavailable targets; runtime checks exact approvals.cancel grants independently, never inferred lead roles. */
        readonly canCancel: (
            caller: CallerIdentity,
            binding: ApprovalBinding,
            scope: ApprovalEventScope
        ) => Effect.Effect<void, ApprovalFailure>;
    }
>() {}

/**
 * Trusted approval persistence port sharing the routed tenant SQL client; not a public transport API.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { ApprovalStore } from '@eventiva/contracts/approval';
 * const lookup = Effect.flatMap(ApprovalStore, (store) => store.get(approvalId));
 */
export class ApprovalStore extends Context.Tag('@eventiva/contracts/ApprovalStore')<
    ApprovalStore,
    {
        readonly tenant: TenantId;
        readonly nextId: Effect.Effect<string, ApprovalFailure>;
        /** Serialize identity, proof and audit work in the SAME transaction as authoritative mutation when nested. */
        readonly transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | ApprovalFailure, R>;
        /** Decode fresh authoritative state on every lookup; missing evidence never grants permission. */
        readonly get: (id: string) => Effect.Effect<ApprovalRecord | undefined, ApprovalFailure>;
        /** Create or advance one revision with atomic audit: human actor for issue/cancel, bound executing principal for use; never reinstate consent. */
        readonly save: (
            record: ApprovalRecord,
            actor: CallerIdentity,
            kind: 'issued' | 'used' | 'cancelled'
        ) => Effect.Effect<void, ApprovalFailure>;
    }
>() {}

/**
 * Explicit permission key (`approvals.cancel`) governing cancellation of other users' approvals; tenant scope is framed separately and never inferred from role names.
 *
 * @since 0.0.1
 * @example
 * import { cancelApprovalsPermission } from '@eventiva/contracts/approval';
 * const permission = cancelApprovalsPermission;
 */
export const cancelApprovalsPermission = 'approvals.cancel';
