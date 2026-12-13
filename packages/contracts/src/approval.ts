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
 * A configured duration in days, or a calendar period; six months is not silently rounded to 180 days. The calendar
 * periods are `six-months` and `two-years`; a day count is a whole number from 90 to 730.
 *
 * @since 0.0.1
 * @example
 * const retention = Schema.decodeUnknownSync(ApprovalRetention)(365);
 */
export const ApprovalRetention = Schema.Union(
    Schema.Literal('six-months', 'two-years'),
    Schema.Number.pipe(Schema.int(), Schema.between(90, 730))
);
/**
 * A decoded retention window, either calendar period or day count.
 *
 * @since 0.0.1
 * @example
 * const retention: ApprovalRetention = 'two-years';
 */
export type ApprovalRetention = typeof ApprovalRetention.Type;

/**
 * Compute calendar retention with end-of-month clamping; fixed tenant day windows use exact UTC days. A calendar
 * period keeps the UTC time of day and clamps to the target month's final day, so August 31 plus six months is the
 * last day of February, never March. Neither argument is validated: pass decoded values.
 *
 * @since 0.0.1
 * @param at - The epoch-millisecond lifecycle anchor: the proof's use, revocation or expiry time.
 * @param retention - The tenant's calendar period or day count.
 * @returns The epoch-millisecond time from which the evidence may be deleted.
 * @example
 * approvalRetentionEnd(Date.parse('2026-08-31T12:34:56Z'), 'six-months') === Date.parse('2027-02-28T12:34:56Z');
 */
export const approvalRetentionEnd = (at: number, retention: ApprovalRetention): number => {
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
 * Trusted tenant policy: no session maximum is inferred from the one-hour OIDC test fixture. Both lifetimes are whole
 * milliseconds of at least five minutes, the approval lifetime cannot exceed the session lifetime, and `retention`
 * defaults to `six-months`.
 *
 * @since 0.0.1
 * @example
 * const settings = Schema.decodeUnknownSync(ApprovalSettings)({ sessionLifetimeMs: 7_200_000, lifetimeMs: 300_000 });
 */
export const ApprovalSettings = Schema.Struct({
    sessionLifetimeMs: Schema.Number.pipe(Schema.int(), Schema.between(300_000, Number.MAX_SAFE_INTEGER)),
    lifetimeMs: Schema.Number.pipe(Schema.int(), Schema.between(300_000, Number.MAX_SAFE_INTEGER)),
    retention: Schema.optionalWith(ApprovalRetention, {
        /**
         * Use the approved calendar default only when the tenant has not configured another accepted window.
         *
         * @returns The `six-months` calendar period.
         */
        default: () => 'six-months' as const,
    }),
}).pipe(
    Schema.filter(
        /**
         * Tenant consent cannot outlive the configured authentication policy, even before actual-session capping.
         *
         * @param value - The decoded session and approval lifetimes.
         * @returns Whether the approval lifetime fits within the session lifetime.
         */
        (value) => value.lifetimeMs <= value.sessionLifetimeMs
    )
);
/**
 * Decoded approval policy; `retention` is always present once the default applies.
 *
 * @since 0.0.1
 * @example
 * const deadline = now + settings.lifetimeMs;
 */
export type ApprovalSettings = typeof ApprovalSettings.Type;

/**
 * Exact invocation identity; a new write key or changed canonical input always needs another consent. It names the
 * tenant, the executing principal, the action name and positive version, the canonical input digest and a non-blank
 * write key of at most 512 characters.
 *
 * @since 0.0.1
 * @example
 * const binding = Schema.decodeUnknownSync(ApprovalBinding)({ tenant, principal, action, version: 1, inputHash, writeKey });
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
 * A decoded binding; a proof applies only when every field equals the current invocation's binding.
 *
 * @since 0.0.1
 * @example
 * const same = JSON.stringify(record.binding) === JSON.stringify(review.binding);
 */
export type ApprovalBinding = typeof ApprovalBinding.Type;

/**
 * Trusted event association plus its stable target reference; neither value is accepted from a cancellation request.
 * `ApprovalEvents.resolve` supplies it during preparation; each value is non-blank and at most 512 characters.
 *
 * @since 0.0.1
 * @example
 * const scope = Schema.decodeUnknownSync(ApprovalEventScope)({ event: eventId, resource: ticketId });
 */
export const ApprovalEventScope = Schema.Struct({
    event: Schema.NonEmptyTrimmedString.pipe(Schema.maxLength(512)),
    resource: Schema.NonEmptyTrimmedString.pipe(Schema.maxLength(512)),
});
/**
 * A decoded event scope captured on an approval.
 *
 * @since 0.0.1
 * @example
 * const scope: ApprovalEventScope | undefined = record.eventScope;
 */
export type ApprovalEventScope = typeof ApprovalEventScope.Type;

/**
 * A review projection derived from a registered codec and live policy; it carries no handler, raw input or grant.
 * `limits` maps each live policy bound to a finite, non-negative amount.
 *
 * @since 0.0.1
 * @example
 * const review = yield* host.prepareApproval(profileSet.name, input, 'job-17');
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
 * A decoded review, shown to the human before consent and matched again on completion.
 *
 * @since 0.0.1
 * @example
 * const { binding, limits } = review;
 */
export type ApprovalPreparation = typeof ApprovalPreparation.Type;

/**
 * Whether a recorded approver is an undelegated human acting inside the tenant the proof is bound to.
 *
 * @param approver - The identity recorded as approving the action.
 * @param tenant - The tenant named by the proof's binding.
 * @returns True only for a human without a delegator in that same tenant.
 */
const isBoundHumanApprover = (approver: CallerIdentity, tenant: CallerIdentity['tenant']) =>
    approver.kind === 'human' && approver.onBehalfOf === undefined && approver.tenant === tenant;

/**
 * Whether an instant falls inside a proof's half-open validity window, from issue up to but excluding expiry.
 *
 * @param at - The use or revocation instant being checked.
 * @param issuedAt - When the proof was issued.
 * @param expiresAt - When the proof stops being valid.
 * @returns True when the instant is at or after issue and strictly before expiry.
 */
const withinValidity = (at: number, issuedAt: number, expiresAt: number) => at >= issuedAt && at < expiresAt;

/**
 * Whether a proof records a use or a revocation, never both, and each recorded instant lies inside its validity window.
 *
 * @param value - The lifecycle timestamps of a decoded proof record.
 * @param value.issuedAt - When the proof was issued.
 * @param value.expiresAt - When the proof stops being valid.
 * @param value.usedAt - When the proof was consumed, or null while unused.
 * @param value.revokedAt - When the proof was revoked, or null while not revoked.
 * @returns True when the use and revocation timestamps are mutually exclusive and in range.
 */
const hasExclusiveUseOrRevocation = (value: {
    readonly issuedAt: number;
    readonly expiresAt: number;
    readonly usedAt: number | null;
    readonly revokedAt: number | null;
}) =>
    (value.usedAt === null || withinValidity(value.usedAt, value.issuedAt, value.expiresAt)) &&
    (value.revokedAt === null ||
        (value.usedAt === null && withinValidity(value.revokedAt, value.issuedAt, value.expiresAt)));

/**
 * Minimal first-party decision evidence. No token, raw input, inferred assurance or mutable role snapshot is stored.
 * Revision 0 is the issued proof; use or cancellation advances it once.
 *
 * @since 0.0.1
 * @example
 * const record = yield* host.completeApproval(profileSet.name, input, principal, review, expiresAt, settings);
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
         * Reject persisted contradictory human provenance and impossible lifecycle timestamps, not merely malformed JSON.
         * The approver must be an undelegated human in the bound tenant, `retainUntil` must follow from the use,
         * revocation or expiry time, and a use or a revocation, never both, must fall inside the validity window.
         *
         * @param value - The decoded proof record.
         * @returns Whether its provenance and lifecycle timestamps are consistent.
         */
        (value) =>
            isBoundHumanApprover(value.approver, value.binding.tenant) &&
            value.expiresAt > value.issuedAt &&
            value.retainUntil ===
                approvalRetentionEnd(value.usedAt ?? value.revokedAt ?? value.expiresAt, value.retention) &&
            hasExclusiveUseOrRevocation(value)
    )
);
/**
 * A decoded proof record whose provenance and lifecycle invariants hold.
 *
 * @since 0.0.1
 * @example
 * const pending = record.usedAt === null && record.revokedAt === null;
 */
export type ApprovalRecord = typeof ApprovalRecord.Type;

/**
 * Closed public failure vocabulary; no SQL diagnostics, rejected payloads or private grant details escape. `binding`
 * means the proof no longer matches the current action, input, write key, event scope or limits; `step-up` means live
 * policy demands step-up authentication, which an approval never satisfies.
 *
 * @since 0.0.1
 * @example
 * const failure = new ApprovalFailure({ reason: 'expired' });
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
 * Feature-owned trusted association seam; absence denies resource cancellation without disabling own/tenant cancellation.
 *
 * @since 0.0.1
 * @example
 * const events = Layer.succeed(ApprovalEvents, {
 *     resolve: () => Effect.succeed(undefined),
 *     canCancel: () => Effect.fail(new ApprovalFailure({ reason: 'denied' })),
 * });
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
 * Trusted persistence capability, not a transport API; all services must share the routed tenant SQL client.
 *
 * @since 0.0.1
 * @example
 * const record = yield* (yield* ApprovalStore).get(approvalId);
 */
export class ApprovalStore extends Context.Tag('@eventiva/contracts/ApprovalStore')<
    ApprovalStore,
    {
        /** Captured route identity; `save` denies and `get` rejects a record bound to any other tenant. */
        readonly tenant: TenantId;
        /** Allocate a fresh proof id, which must be a UUIDv7 for the issued `ApprovalRecord` to decode. */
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
 * Independent permission; tenant scope is explicitly framed and never inferred from a role's display name. A grant on
 * resource `tenant:<tenant id>` cancels any pending approval in that tenant; a grant on an approval's
 * `eventScope.resource` cancels it only while `ApprovalEvents.canCancel` confirms the association. The consenting
 * human needs no grant to cancel their own approval.
 *
 * @since 0.0.1
 * @example
 * const grant = { permission: cancelApprovalsPermission, resources: [`tenant:${tenant}`] };
 */
export const cancelApprovalsPermission = 'approvals.cancel';
