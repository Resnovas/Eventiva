/**
 * @file packages/runtime/src/approval.ts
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

import {
    ApprovalBinding,
    ApprovalEvents,
    ApprovalEventScope,
    ApprovalFailure,
    ApprovalPreparation,
    ApprovalRecord,
    ApprovalSettings,
    ApprovalStore,
    approvalRetentionEnd,
    cancelApprovalsPermission,
} from '@eventiva/contracts/approval';
import { Authorizer, Caller, type CallerIdentity } from '@eventiva/contracts/caller';
import { IdentityStore } from '@eventiva/contracts/identity';
import { Json, type JsonValue } from '@eventiva/contracts/storage';
import { Clock, Context, Effect, Layer, Option, Schema } from 'effect';
import type { ActionBinding } from './action.ts';
import { Approvals, ExecutionPolicy, IdentityResolver, InputDigest, InvocationDenied } from './invocation.ts';

/**
 * Re-export approval retention calculation helper from contracts.
 *
 * @since 0.0.1
 * @example
 * ```ts
 * import { approvalRetentionEnd } from '@eventiva/runtime/approval';
 * ```
 */
export { approvalRetentionEnd } from '@eventiva/contracts/approval';

/**
 * Convert foreign failures into a fixed approval denial without leaking schema, policy or SQL diagnostics.
 *
 * @returns An ApprovalFailure with reason set to denied.
 */
const denied = () => new ApprovalFailure({ reason: 'denied' });

/**
 * Validate service-boundary arguments too; typed server callers are not a persistence validation exemption.
 *
 * @param schema - Schema used to decode the submitted value strictly.
 * @param value - Unvalidated encoded payload supplied at the service boundary.
 * @returns Effect producing the decoded value or failing with an invalid ApprovalFailure.
 */
const decode = <A, I>(schema: Schema.Schema<A, I>, value: NoInfer<I>) =>
    Schema.decode(schema)(value, { onExcessProperty: 'error' }).pipe(
        Effect.mapError(
            /**
             * Never expose the rejected decision content in diagnostics.
             *
             * @returns An invalid ApprovalFailure without decoded payload details.
             */
            () => new ApprovalFailure({ reason: 'invalid' })
        )
    );

/**
 * Derive bounded review data without invoking a handler; the host supplies the live registered binding and refreshed caller.
 *
 * @template Wire - Encoded input shape accepted by the action binding.
 * @param action - Registered runtime action binding being prepared for consent.
 * @param input - Wire payload submitted by the caller.
 * @param caller - Live resolved caller identity requesting approval preparation.
 * @param writeKey - Caller idempotency write key bound to this prepared mutation.
 * @returns Effect resolving to bounded ApprovalPreparation data or failing with ApprovalFailure.
 * @since 0.0.1
 * @example
 * ```ts
 * import { prepareApproval } from '@eventiva/runtime/approval';
 * ```
 */
export const prepareApproval = <Wire>(action: ActionBinding, input: Wire, caller: CallerIdentity, writeKey: string) =>
    Effect.gen(
        /** Authorize decoded targets and derive limits from live server policy, never from transport-supplied hash/bounds. */
        function* () {
            // Preparation shares the invocation codec so transformed wire inputs cannot acquire a different consent hash.
            if (caller.tenant === undefined) return yield* denied();
            const authorizer = yield* Authorizer;
            const policy = yield* ExecutionPolicy;
            const digest = yield* InputDigest;
            yield* authorizer.canInvoke(caller, action.spec);
            const prepared = yield* action.prepare(input);
            yield* prepared.authorize(authorizer, caller);
            const live = yield* prepared.inspect(policy, caller, { idempotencyKey: writeKey });
            if (live.stepUp) return yield* new ApprovalFailure({ reason: 'step-up' });
            const binding = yield* decode(ApprovalBinding, {
                tenant: caller.tenant,
                principal: caller.subject,
                action: action.spec.name,
                version: action.spec.version,
                inputHash: yield* digest.digest(yield* prepared.canonicalInput),
                writeKey,
            });
            const events = yield* Effect.serviceOption(ApprovalEvents);
            const resolved = Option.isSome(events)
                ? yield* events.value.resolve(binding, yield* Schema.decode(Json)(yield* prepared.canonicalInput))
                : undefined;
            const eventScope = resolved === undefined ? undefined : yield* decode(ApprovalEventScope, resolved);
            // Decode into detached data so a retained policy map cannot mutate the review after it is shown.
            return yield* decode(ApprovalPreparation, {
                binding,
                limits: live.bounds,
                ...(eventScope === undefined ? {} : { eventScope }),
            });
        }
    ).pipe(
        Effect.mapError(
            /**
             * Keep the explicit unavailable-step-up category while hiding target-policy failures.
             *
             * @param error - Upstream preparation or policy failure.
             * @returns The preserved ApprovalFailure or a sanitized denied failure.
             */
            (error) => (error._tag === 'ApprovalFailure' ? error : denied())
        )
    );

/**
 * Issue only at trusted explicit human-consent completion using the authoritative registered binding, never a public mint API.
 *
 * @param action - Registered runtime action binding being consented to.
 * @param input - Canonical JSON input reviewed for the action.
 * @param principal - Executing caller identity receiving consent authority.
 * @param writeKey - Idempotency key binding consent to one write operation.
 * @param settings - Encoded retention and lifetime settings for the approval record.
 * @param reviewedExpiresAt - Optional reviewed expiration timestamp that may shorten the live policy cap.
 * @returns Effect resolving to the persisted ApprovalRecord or failing with ApprovalFailure.
 * @since 0.0.1
 * @example
 * ```ts
 * import { issueApproval } from '@eventiva/runtime/approval';
 * ```
 */
export const issueApproval = (
    action: ActionBinding,
    input: JsonValue,
    principal: CallerIdentity,
    writeKey: string,
    settings: typeof ApprovalSettings.Encoded,
    /** Preserve the exact deadline reviewed by the human; trusted completions may shorten, never extend, the live cap. */
    reviewedExpiresAt?: number
) =>
    Effect.gen(
        /** Compute and persist one exact human decision under the shared identity/proof transaction guard. */
        function* () {
            // Select the routed provider before acquiring its authority guard, never from an untrusted tenant field.
            const store = yield* ApprovalStore;
            return yield* store.transaction(
                Effect.gen(
                    /** Resolve both the interactive human and executing principal before deriving server-owned evidence. */
                    function* () {
                        const identity = yield* IdentityResolver;
                        const identities = yield* IdentityStore;
                        const human = yield* identity.resolve(yield* Caller);
                        const actor = yield* identity.resolve(principal);
                        if (
                            human.kind !== 'human' ||
                            human.onBehalfOf !== undefined ||
                            human.tenant !== store.tenant ||
                            actor.tenant !== store.tenant ||
                            identities.tenant !== store.tenant ||
                            (actor.subject !== human.subject &&
                                (!['first-party-agent', 'external-agent'].includes(actor.kind) ||
                                    actor.onBehalfOf !== human.subject))
                        )
                            return yield* denied();
                        const configured = yield* decode(ApprovalSettings, settings);
                        // Both parties need live target authority; consent does not grant the agent otherwise missing permissions.
                        yield* prepareApproval(action, input, human, writeKey);
                        const target = yield* prepareApproval(action, input, actor, writeKey);
                        const session = (yield* identities.get('session', human.session))?.value;
                        const now = yield* Clock.currentTimeMillis;
                        if (
                            !session?.active ||
                            session.subject !== human.subject ||
                            session.delegation !== null ||
                            session.expiresAt <= now
                        )
                            return yield* denied();
                        const policyDeadline = now + configured.lifetimeMs;
                        if (!Number.isSafeInteger(policyDeadline))
                            return yield* new ApprovalFailure({ reason: 'invalid' });
                        const cap = Math.min(policyDeadline, session.expiresAt);
                        const expiresAt = reviewedExpiresAt ?? cap;
                        if (!Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > cap)
                            return yield* new ApprovalFailure({ reason: 'expired' });
                        const record = yield* decode(ApprovalRecord, {
                            schemaVersion: 1,
                            id: yield* store.nextId,
                            revision: 0,
                            binding: target.binding,
                            ...(target.eventScope === undefined ? {} : { eventScope: target.eventScope }),
                            approver: human,
                            issuedAt: now,
                            expiresAt,
                            limits: target.limits,
                            stepUp: false,
                            retention: configured.retention,
                            retainUntil: approvalRetentionEnd(expiresAt, configured.retention),
                            usedAt: null,
                            revokedAt: null,
                        });
                        yield* store.save(record, human, 'issued');
                        return record;
                    }
                )
            );
        }
    ).pipe(
        Effect.mapError(
            /**
             * Loss of live identity is a bounded refusal, not a reason to trust the presented principal.
             *
             * @param error - Failure emitted while verifying identity or saving consent.
             * @returns The preserved ApprovalFailure or a sanitized denied failure.
             */
            (error) => (error._tag === 'ApprovalFailure' ? error : denied())
        )
    );

/**
 * Look up exact proof with live identity/delegation/permissions; callers must use the currently registered binding each time.
 *
 * @param id - Stored approval record identifier.
 * @param action - Registered runtime action binding expected to match the approval.
 * @param input - Canonical JSON input presented for authorization.
 * @param writeKey - Idempotency key matching the consented write.
 * @returns Effect resolving to the verified ApprovalRecord or failing with ApprovalFailure.
 * @since 0.0.1
 * @example
 * ```ts
 * import { lookupApproval } from '@eventiva/runtime/approval';
 * ```
 */
export const lookupApproval = (id: string, action: ActionBinding, input: JsonValue, writeKey: string) =>
    Effect.gen(
        /** Join the authoritative transaction when called at admission/commit; never cache accepting proof state. */
        function* () {
            // Nested provider transactions retain the same fiber's tenant SQL connection and authority lock.
            const store = yield* ApprovalStore;
            return yield* store.transaction(
                Effect.gen(
                    /** Refresh both actor and consenting human, then compare canonical input and write identity. */
                    function* () {
                        // Repeating live resolution matters on replay even when the mutation's original receipt is immutable.
                        const identity = yield* IdentityResolver;
                        const record = yield* store.get(id);
                        if (!record) return yield* new ApprovalFailure({ reason: 'missing' });
                        if (record.revokedAt !== null) return yield* new ApprovalFailure({ reason: 'revoked' });
                        const now = yield* Clock.currentTimeMillis;
                        if (record.issuedAt > now || record.expiresAt <= now)
                            return yield* new ApprovalFailure({ reason: 'expired' });
                        const caller = yield* identity.resolve(yield* Caller);
                        const human = yield* identity.resolve(record.approver);
                        if (
                            caller.tenant !== store.tenant ||
                            human.kind !== 'human' ||
                            human.tenant !== store.tenant ||
                            (['first-party-agent', 'external-agent'].includes(caller.kind) &&
                                caller.onBehalfOf !== human.subject)
                        )
                            return yield* denied();
                        yield* prepareApproval(action, input, human, writeKey);
                        const target = yield* prepareApproval(action, input, caller, writeKey);
                        if (
                            JSON.stringify(record.binding) !== JSON.stringify(target.binding) ||
                            JSON.stringify(record.eventScope) !== JSON.stringify(target.eventScope)
                        )
                            return yield* new ApprovalFailure({ reason: 'binding' });
                        for (const [key, amount] of Object.entries(target.limits)) {
                            const limit = record.limits[key];
                            if (!Number.isFinite(amount) || amount < 0 || limit === undefined || limit < amount)
                                return yield* new ApprovalFailure({ reason: 'binding' });
                        }
                        return record;
                    }
                )
            );
        }
    ).pipe(
        Effect.mapError(
            /**
             * Preserve closed approval categories; foreign live-authority failures remain denied.
             *
             * @param error - Failure raised during lookup or live preparation.
             * @returns The preserved ApprovalFailure or a sanitized denied failure.
             */
            (error) => (error._tag === 'ApprovalFailure' ? error : denied())
        )
    );

/**
 * Mark successful use INSIDE Integrity's transaction after its live gates; never consume pending consent during initial lookup.
 *
 * @param id - Stored approval record identifier.
 * @param action - Registered runtime action binding consuming the approval.
 * @param input - Canonical JSON input bound to the consumed approval.
 * @param writeKey - Idempotency key matching the consented write.
 * @returns Effect resolving to the updated ApprovalRecord or failing with ApprovalFailure.
 * @since 0.0.1
 * @example
 * ```ts
 * import { useApproval } from '@eventiva/runtime/approval';
 * ```
 */
export const useApproval = (id: string, action: ActionBinding, input: JsonValue, writeKey: string) =>
    Effect.gen(
        /** Failed mutation or audit must roll this lifecycle change back with the domain change. */
        function* () {
            // Lifecycle use is separate from lookup so a denied or rolled-back attempt remains cancellable.
            const store = yield* ApprovalStore;
            return yield* store.transaction(
                Effect.gen(
                    /** Revalidate again rather than trusting a proof record retained by a handler. */
                    function* () {
                        const record = yield* lookupApproval(id, action, input, writeKey);
                        if (record.usedAt !== null) return record;
                        const now = yield* Clock.currentTimeMillis;
                        const used = {
                            ...record,
                            revision: record.revision + 1,
                            usedAt: now,
                            retainUntil: approvalRetentionEnd(now, record.retention),
                        };
                        // Keep immutable human consent provenance separate from the live principal that actually used it.
                        yield* store.save(used, yield* Caller, 'used');
                        return used;
                    }
                )
            );
        }
    );

/**
 * Cancel pending evidence as its consenting human, or with a live exact tenant/resource cancellation grant.
 *
 * @param id - Stored approval record identifier to revoke.
 * @returns Effect resolving to the revoked ApprovalRecord or failing with ApprovalFailure.
 * @since 0.0.1
 * @example
 * ```ts
 * import { cancelApproval } from '@eventiva/runtime/approval';
 * ```
 */
export const cancelApproval = (id: string) =>
    Effect.gen(
        /** Refresh current role/team grants in the same transaction; role names and untrusted event IDs confer nothing. */
        function* () {
            // Cancellation shares proof-use ordering instead of racing a second connection's unguarded update.
            const store = yield* ApprovalStore;
            return yield* store.transaction(
                Effect.gen(
                    /** Resolve cancellation authority without requiring the target action's now-possibly-revoked permission. */
                    function* () {
                        const identity = yield* IdentityResolver;
                        const identities = yield* IdentityStore;
                        const caller = yield* identity.resolve(yield* Caller);
                        if (
                            caller.kind !== 'human' ||
                            caller.tenant !== store.tenant ||
                            identities.tenant !== store.tenant
                        )
                            return yield* denied();
                        const record = yield* store.get(id);
                        if (!record) return yield* new ApprovalFailure({ reason: 'missing' });
                        if (caller.subject !== record.approver.subject) {
                            const membership = (yield* identities.get('membership', caller.subject))?.value;
                            const teams = yield* identities.teams(caller.subject);
                            const roles = [
                                ...new Set([
                                    ...(membership?.roles ?? []),
                                    ...teams.flatMap(
                                        /**
                                         * Read inherited roles live; a team name is not a security-admin assertion.
                                         *
                                         * @param team - Team membership entry assigned to the caller.
                                         * @returns Role identifiers granted by the team.
                                         */
                                        (team) => team.roles
                                    ),
                                ]),
                            ];
                            const records = yield* Effect.forEach(
                                roles,
                                /**
                                 * Revoked role definitions must immediately remove cancellation authority.
                                 *
                                 * @param role - Role identifier held by the caller.
                                 * @returns Effect resolving to the current role record if present.
                                 */
                                (role) => identities.get('role', role)
                            );
                            const grants = records.flatMap(
                                /**
                                 * Current team/role records are the only source of independent cancellation grants.
                                 *
                                 * @param role - Decoded role record retrieved from the identity store.
                                 * @returns Grant entries defined on the role, or an empty array when absent.
                                 */
                                (role) => role?.value.grants ?? []
                            );
                            const allowed = grants.some(
                                /**
                                 * Exact framed tenant scope prevents a grant for another tenant/event becoming global authority.
                                 *
                                 * @param grant - Permission grant evaluated against tenant cancellation rights.
                                 * @returns True when the grant authorizes cancelling approvals in this tenant.
                                 */
                                (grant) =>
                                    grant.permission === cancelApprovalsPermission &&
                                    grant.resources.includes(`tenant:${store.tenant}`)
                            );
                            if (!allowed) {
                                const events = yield* Effect.serviceOption(ApprovalEvents);
                                const scope = record.eventScope;
                                // A shared event never broadens one resource grant; the adapter independently verifies continued association.
                                if (
                                    scope === undefined ||
                                    Option.isNone(events) ||
                                    !grants.some(
                                        /**
                                         * Match the trusted preparation-captured resource exactly, never a role name or event-wide shortcut.
                                         *
                                         * @param grant - Permission grant checked against the scoped resource target.
                                         * @returns True when the grant allows cancelling approvals for this resource.
                                         */
                                        (grant) =>
                                            grant.permission === cancelApprovalsPermission &&
                                            grant.resources.includes(scope.resource)
                                    )
                                )
                                    return yield* denied();
                                yield* events.value.canCancel(caller, record.binding, scope);
                            }
                        }
                        if (record.revokedAt !== null) return record;
                        const now = yield* Clock.currentTimeMillis;
                        if (record.usedAt !== null) return yield* new ApprovalFailure({ reason: 'conflict' });
                        if (record.expiresAt <= now) return yield* new ApprovalFailure({ reason: 'expired' });
                        const cancelled = {
                            ...record,
                            revision: record.revision + 1,
                            revokedAt: now,
                            retainUntil: approvalRetentionEnd(now, record.retention),
                        };
                        yield* store.save(cancelled, caller, 'cancelled');
                        return cancelled;
                    }
                )
            );
        }
    ).pipe(
        Effect.mapError(
            /**
             * Identity-store failure cannot preserve stale cancellation permissions.
             *
             * @param error - Failure encountered while checking cancellation authority or updating the record.
             * @returns The preserved ApprovalFailure or a sanitized denied failure.
             */
            (error) => (error._tag === 'ApprovalFailure' ? error : denied())
        )
    );

/**
 * Build inside the routed identity/proof scope; every lookup/use receives its actual registered invocation rather than a captured fixture target.
 *
 * @since 0.0.1
 * @example
 * ```ts
 * import { approvalServices } from '@eventiva/runtime/approval';
 * ```
 */
export const approvalServices = Layer.effect(
    Approvals,
    Effect.gen(
        /** Capture only routed services while keeping the executor's canonical Caller live at every operation. */
        function* () {
            // Capturing Caller here would bind subsequent use/replay to the layer's construction identity.
            const routed = (yield* Effect.context<
                ApprovalStore | IdentityResolver | Authorizer | ExecutionPolicy | InputDigest
            >()).pipe(Context.pick(ApprovalStore, IdentityResolver, Authorizer, ExecutionPolicy, InputDigest));
            const events = yield* Effect.serviceOption(ApprovalEvents);
            const dependencies = Option.isSome(events) ? Context.add(routed, ApprovalEvents, events.value) : routed;
            const store = yield* ApprovalStore;
            return Approvals.of({
                /**
                 * Decode and reauthorize exact proof against this invocation's live binding/input/target key without consuming it.
                 *
                 * @param id - Approval identifier presented with the invocation.
                 * @param target - Live registered action binding, canonical input and write key.
                 * @returns Effect resolving to validated approval evidence or failing with InvocationDenied.
                 */
                get: (id, target) =>
                    lookupApproval(id, target.action, target.input, target.writeKey).pipe(
                        Effect.provide(dependencies),
                        Effect.map(
                            /**
                             * Preserve independent executor validation while keeping lifecycle persistence behind the provider.
                             *
                             * @param record - Verified persistent approval record.
                             * @returns Projection of binding and approval limits for the executor.
                             */
                            (record) => ({
                                ...record.binding,
                                approver: record.approver,
                                issuedAt: record.issuedAt,
                                expiresAt: record.expiresAt,
                                limits: record.limits,
                                stepUp: record.stepUp,
                            })
                        ),
                        Effect.mapError(
                            /**
                             * Hide SQL, private identity and proof-state diagnostics at the public invocation boundary.
                             *
                             * @returns An InvocationDenied failure for the target action.
                             */
                            () => new InvocationDenied({ action: target.action.spec.name, reason: 'approval-denied' })
                        )
                    ),
                /**
                 * Recheck live evidence and write its first use on the accepting fiber's same routed SQL transaction.
                 *
                 * @param id - Approval identifier to mark as consumed.
                 * @param target - Live registered action binding, canonical input and write key.
                 * @returns Effect completing on successful use or failing with InvocationDenied.
                 */
                use: (id, target) =>
                    useApproval(id, target.action, target.input, target.writeKey).pipe(
                        Effect.provide(dependencies),
                        Effect.asVoid,
                        Effect.mapError(
                            /**
                             * A failed lifecycle write is an accepting denial, never an acknowledged partial success.
                             *
                             * @returns An InvocationDenied failure indicating approval refusal.
                             */
                            () => new InvocationDenied({ action: target.action.spec.name, reason: 'approval-denied' })
                        )
                    ),
                /**
                 * Approved reads need a real transaction for use and successful audit; mutation use already joins Integrity.
                 *
                 * @param effect - Operation executed inside the approval store transaction.
                 * @returns Effect wrapping the store transaction with mapped unavailable denials.
                 */
                transaction: (effect) =>
                    store.transaction(effect).pipe(
                        Effect.mapError(
                            /**
                             * Preserve the callback's own typed failure, sanitizing only the provider transaction failure.
                             *
                             * @param error - Underlying approval or handler failure from the transaction.
                             * @returns Sanitized InvocationDenied for store failures, or the original error.
                             */
                            (error) =>
                                error instanceof ApprovalFailure
                                    ? new InvocationDenied({ action: '<approval>', reason: 'approval-unavailable' })
                                    : error
                        )
                    ),
            });
        }
    )
);
