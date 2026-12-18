/**
 * @file packages/runtime/src/execution.ts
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

import type { ActionSpec, ApprovalPolicy } from '@eventiva/contracts/action';
import { Authorizer, Caller, type CallerIdentity } from '@eventiva/contracts/caller';
import { type ActionFailed, type PlatformError, RateLimited } from '@eventiva/contracts/errors';
import { CurrentRunFence, JsonDocument, JsonDocumentText, type JsonValue } from '@eventiva/contracts/storage';
import { Cause, Clock, Effect, Either, Exit, Option, Random, Schema } from 'effect';
import type { ActionBinding } from './action.ts';
import {
    Approvals,
    Audit,
    AuditUnavailable,
    ExecutionPolicy,
    type ExecutionRequirements,
    IdentityResolver,
    InputDigest,
    Integrity,
    InvocationDenied,
    type InvocationResult,
    type InvokeOptions,
    type PreparedAction,
    type Receipt,
    type Approval,
    type ApprovalTarget,
    canonicalJson,
} from './invocation.ts';
import { actionQuotas, makeRateLimiterMemory, RateLimiter } from './rate-limit.ts';
import { recheckResourceAccess, recordResourceAccess, ResourceAccess } from './resource.ts';

export type InvocationError = PlatformError | InvocationDenied | AuditUnavailable;

/** What a mutation stores for replay: its output and the Resource authorizations its handler passed. */
const ReplayRecord = Schema.Struct({
    format: Schema.Literal(1),
    output: JsonDocument,
    resources: Schema.Array(ResourceAccess),
});

/** Captured action binding whose availability must remain valid across live rechecks and transaction waits. */
export interface Executable extends ActionBinding {
    readonly available: Effect.Effect<void, PlatformError>;
}

const Intent = Schema.Struct({
    idempotencyKey: Schema.optional(Schema.NonEmptyString.pipe(Schema.maxLength(512))),
    approvalId: Schema.optional(Schema.NonEmptyString.pipe(Schema.maxLength(512))),
    mode: Schema.optional(Schema.Literal('online', 'offline-intent', 'scheduled')),
    notBefore: Schema.optional(Schema.NonNegative.pipe(Schema.finite())),
    deadline: Schema.optional(Schema.NonNegative.pipe(Schema.finite())),
    expectedVersion: Schema.optional(Schema.NonEmptyString),
    expectedState: Schema.optional(Schema.NonEmptyString),
});

const rank: Readonly<Record<ApprovalPolicy, number>> = { none: 0, confirm: 1, always: 2 };
/** Identify agent principals subject to stricter routine-mutation and independent human-approval floors. */
const agent = (caller: CallerIdentity) => caller.kind === 'first-party-agent' || caller.kind === 'external-agent';

/** One live execution check: the refreshed caller, the action, decoded intent, live policy, input hash and instant. */
interface ExecutionCheck {
    readonly caller: CallerIdentity;
    readonly spec: ActionSpec;
    readonly intent: InvokeOptions;
    readonly live: ExecutionRequirements;
    readonly hash: string;
    readonly now: number;
    readonly approvals: typeof Approvals.Service;
    readonly target: Effect.Effect<ApprovalTarget>;
    /** Commit checks omit only business preconditions the admitted mutation may consume. */
    readonly phase?: 'admission' | 'commit';
}

/**
 * Reject an execution window that is not yet open, already closed, unbounded for a scheduled call or deadline-free
 * for live production.
 *
 * Offline and scheduled intent cannot relax live state checks or manufacture a valid execution window.
 *
 * @param spec - The action specification.
 * @param intent - The decoded caller intent.
 * @param now - The current time.
 * @returns The denial reason, or undefined when the window allows execution now.
 */
const windowDenial = (spec: ActionSpec, intent: InvokeOptions, now: number): string | undefined => {
    if (intent.notBefore !== undefined && now < intent.notBefore) return 'not-before';
    if (intent.deadline !== undefined && now >= intent.deadline) return 'expired';
    if (intent.mode === 'scheduled' && (intent.notBefore === undefined || intent.deadline === undefined))
        return 'schedule-window-required';
    if (spec.risk === 'live-production' && intent.deadline === undefined) return 'deadline-required';
    return undefined;
};

/**
 * Reject offline intent for online-only or high-risk actions, and unguarded offline intent for non-routine actions.
 *
 * @param spec - The action specification.
 * @param intent - The decoded caller intent.
 * @returns The denial reason, or undefined when the intent is not offline or is acceptable offline.
 */
const offlineDenial = (spec: ActionSpec, intent: InvokeOptions): string | undefined => {
    if (intent.mode !== 'offline-intent') return undefined;
    if (spec.offline === 'online-only' || spec.risk === 'financial' || spec.risk === 'live-production')
        return 'online-only';
    if (
        spec.risk !== 'routine' &&
        (intent.expectedVersion === undefined || intent.expectedState === undefined || intent.deadline === undefined)
    )
        return 'guarded-intent-required';
    return undefined;
};

/**
 * Reject admission when the live resource state, dependencies or capacity differ from what the caller expects.
 *
 * These are pre-mutation assertions, not postconditions: the handler may legitimately advance or consume them.
 *
 * @param intent - The decoded caller intent.
 * @param live - The trusted live policy observation.
 * @param phase - Admission checks state; commit does not, because the handler may consume it.
 * @returns The denial reason, or undefined when the live state allows execution.
 */
const stateDenial = (
    intent: InvokeOptions,
    live: ExecutionRequirements,
    phase: 'admission' | 'commit'
): string | undefined => {
    if (phase !== 'admission') return undefined;
    if (intent.expectedVersion !== undefined && intent.expectedVersion !== live.currentVersion)
        return 'version-conflict';
    if (intent.expectedState !== undefined && intent.expectedState !== live.currentState) return 'state-conflict';
    if (!live.dependenciesReady) return 'dependency-conflict';
    if (!live.capacityAvailable) return 'capacity-conflict';
    return undefined;
};

/**
 * Apply every gate that precedes approval, in order: window, offline intent, live state, then the write key.
 *
 * @param check - The live execution check.
 * @returns The first denial reason, or undefined when approval is the only remaining gate.
 */
const preApprovalDenial = (check: ExecutionCheck): string | undefined =>
    windowDenial(check.spec, check.intent, check.now) ??
    offlineDenial(check.spec, check.intent) ??
    stateDenial(check.intent, check.live, check.phase ?? 'admission') ??
    (check.spec.sideEffect !== 'read' && check.intent.idempotencyKey === undefined
        ? 'idempotency-key-required'
        : undefined);

/**
 * Approval is the strictest of specification, risk/agent floor and live tenant policy, never the caller's choice.
 *
 * @param check - The live execution check.
 * @returns The required approval rank; zero means no approval is required.
 */
const requiredApproval = (check: ExecutionCheck): number => {
    const { spec, caller, live } = check;
    const floor: ApprovalPolicy =
        spec.risk !== 'routine'
            ? 'always'
            : spec.sideEffect !== 'read' && agent(caller) && !live.routinePreauthorized
              ? 'confirm'
              : 'none';
    return Math.max(rank[spec.approval], rank[floor], rank[live.approval]);
};

/**
 * Human evidence authorizes this principal, tenant, action version and canonical input, not an interchangeable request.
 *
 * @param check - The live execution check.
 * @param approval - The approval evidence looked up for this target.
 * @returns True when the evidence is bound to exactly this caller, action version and input hash.
 */
const approvalBound = (check: ExecutionCheck, approval: Approval) =>
    approval.principal === check.caller.subject &&
    approval.tenant === check.caller.tenant &&
    approval.approver.tenant === check.caller.tenant &&
    approval.action === check.spec.name &&
    approval.version === check.spec.version &&
    approval.inputHash === check.hash;

/**
 * Decide whether approval evidence has a finite validity window that contains the current instant.
 *
 * @param approval - The approval evidence.
 * @param now - The current time.
 * @returns True when the evidence is valid now.
 */
const approvalCurrent = (approval: Approval, now: number) =>
    Number.isFinite(approval.issuedAt) &&
    Number.isFinite(approval.expiresAt) &&
    approval.issuedAt <= now &&
    approval.expiresAt > now &&
    approval.expiresAt > approval.issuedAt;

/**
 * Decide whether every live policy bound is finite, non-negative and within the approved limit for its key.
 *
 * @param bounds - The live policy bounds.
 * @param limits - The approved limits.
 * @returns True when every bound is covered.
 */
const withinApprovedLimits = (bounds: Readonly<Record<string, number>>, limits: Readonly<Record<string, number>>) =>
    Object.entries(bounds).every(
        /** Each live bound needs a finite approved limit at least as large. */ ([key, value]) => {
            const limit = limits[key];
            return (
                Number.isFinite(value) && value >= 0 && limit !== undefined && Number.isFinite(limit) && limit >= value
            );
        }
    );

/**
 * Check looked-up approval evidence in order: human approver, binding, validity window, step-up, then limits.
 *
 * @param check - The live execution check.
 * @param approval - The approval evidence.
 * @returns The first denial reason, or undefined when the evidence authorizes this execution.
 */
const approvalDenial = (check: ExecutionCheck, approval: Approval): string | undefined => {
    if (
        approval.approver.kind !== 'human' ||
        (agent(check.caller) && approval.approver.subject === check.caller.subject)
    )
        return 'human-approval-required';
    if (!approvalBound(check, approval)) return 'approval-binding';
    if (!approvalCurrent(approval, check.now)) return 'approval-expired';
    if (check.live.stepUp && !approval.stepUp) return 'step-up-required';
    if (!withinApprovedLimits(check.live.bounds, approval.limits)) return 'approval-limit';
    return undefined;
};

/** Enforce fresh authority constraints; commit checks omit only business preconditions the admitted mutation may consume. */
const checkExecution = (check: ExecutionCheck): Effect.Effect<boolean, InvocationDenied> =>
    Effect.gen(
        /** Reject intent or approval that cannot justify execution at this instant, including replay revalidation. */ function* () {
            /** Retain only a safe gate identifier and action name in public denial evidence. */
            const deny = (reason: string) => new InvocationDenied({ action: check.spec.name, reason });
            const early = preApprovalDenial(check);
            if (early !== undefined) return yield* deny(early);
            if (requiredApproval(check) === 0) return false;
            if (check.intent.approvalId === undefined) return yield* deny('approval-required');
            if (check.intent.idempotencyKey === undefined) return yield* deny('approval-write-key-required');
            const approval = yield* check.approvals
                .get(check.intent.approvalId, yield* check.target)
                .pipe(Effect.provideService(Caller, check.caller));
            const late = approvalDenial(check, approval);
            if (late !== undefined) return yield* deny(late);
            return true;
        }
    );

/**
 * Classify execution for receipts without exposing handler payloads, arbitrary defects or cause text.
 *
 * Only typed declared handler failures are business failures; untyped causes remain defects and gates are denials.
 */
const outcome = <A>(exit: Exit.Exit<A, InvocationError>): Receipt['outcome'] => {
    if (Exit.isSuccess(exit)) return 'succeeded';
    if (Cause.isInterruptedOnly(exit.cause)) return 'interrupted';
    const error = Cause.failureOption(exit.cause);
    if (Option.isNone(error)) return 'defect';
    return error.value._tag === 'ActionFailed' ? 'failed' : 'denied';
};

/** The host's trusted execution services, captured once per executor. */
interface ExecutorServices {
    readonly identity: typeof IdentityResolver.Service;
    readonly authorizer: typeof Authorizer.Service;
    readonly policy: typeof ExecutionPolicy.Service;
    readonly approvals: typeof Approvals.Service;
    readonly audit: typeof Audit.Service;
    readonly integrity: typeof Integrity.Service;
    readonly digest: typeof InputDigest.Service;
    readonly limiter: typeof RateLimiter.Service;
}

/** One invocation's request and the trusted receipt metadata it accumulates as gates pass. */
interface Invocation {
    readonly services: ExecutorServices;
    readonly action: string;
    readonly input: JsonValue;
    readonly lookup: Effect.Effect<Executable, PlatformError>;
    readonly options: InvokeOptions;
    readonly presented: CallerIdentity;
    readonly id: string;
    readonly startedAt: number;
    caller: CallerIdentity;
    spec: ActionSpec | undefined;
    inputHash: string;
    committed: { readonly receipt: Receipt; readonly replayed: boolean } | undefined;
    approvalProtected: boolean;
}

/** An admitted invocation: the live entry, private decoded intent, prepared target and approval state. */
interface Admitted {
    readonly entry: Executable;
    readonly intent: typeof Intent.Type;
    readonly prepared: PreparedAction;
    readonly approvalTarget: Effect.Effect<ApprovalTarget>;
    /** The handler bound to the admitted caller, not the caller presented to a replacing resolver. */
    readonly run: Effect.Effect<JsonValue, ActionFailed>;
    proofRequired: boolean;
}

/**
 * Snapshot receipt metadata using the latest trusted caller/spec/hash, never raw input or failure details.
 *
 * @param invocation - The invocation whose metadata to record.
 * @param exit - The execution exit to classify.
 * @param ended - When execution ended.
 * @returns The receipt.
 */
const receiptFor = <A>(invocation: Invocation, exit: Exit.Exit<A, InvocationError>, ended: number): Receipt => ({
    id: invocation.id,
    caller: invocation.caller,
    action: invocation.action,
    version: invocation.spec?.version ?? null,
    inputHash: invocation.inputHash,
    outcome: outcome(exit),
    startedAt: invocation.startedAt,
    durationMs: Math.max(0, ended - invocation.startedAt),
});

/**
 * Resolve current authority before preparation, then authorize the decoded target before execution.
 *
 * @param invocation - The invocation to admit; its caller, spec, hash and protection are updated as gates pass.
 * @returns The admitted invocation.
 */
const admit = (invocation: Invocation) =>
    Effect.gen(
        /**
         * Resolve current authority before preparation, then authorize the decoded target before execution.
         *
         * Intent contains only decoded scalars. Keep it private: each policy inspection receives a disposable view,
         * never the values we enforce.
         * Reparse private canonical bytes for each provider call; it cannot mutate a later lookup's target.
         */ function* () {
            const { services, action } = invocation;
            invocation.caller = yield* services.identity.resolve(invocation.presented);
            const entry = yield* invocation.lookup;
            const spec = entry.spec;
            invocation.spec = spec;
            yield* entry.available;
            yield* services.authorizer.canInvoke(invocation.caller, spec);
            yield* services.limiter
                .consume(actionQuotas(invocation.caller, spec))
                .pipe(
                    Effect.mapError(
                        /** Report only when to retry; the refused input is never decoded. */ ({ retryAfterMillis }) =>
                            new RateLimited({ action, retryAfterMillis })
                    )
                );
            const intent = yield* Schema.decodeUnknown(Intent)(invocation.options).pipe(
                Effect.mapError(
                    /** Hide untrusted intent decoding diagnostics behind a bounded public denial. */ () =>
                        new InvocationDenied({ action, reason: 'invalid-intent' })
                )
            );
            const prepared = yield* entry.prepare(invocation.input);
            yield* prepared.authorize(services.authorizer, invocation.caller);
            const canonical = yield* prepared.canonicalInput;
            invocation.inputHash = yield* services.digest.digest(canonical, action);
            const live = yield* prepared.inspect(services.policy, invocation.caller, { ...intent });
            const approvalTarget = Schema.decode(JsonDocumentText)(canonical).pipe(
                Effect.orDie,
                Effect.map(
                    /** Supply exact registered wire input and the target key, never the consent transport key. */
                    (wire) => ({
                        action: entry,
                        input: wire,
                        writeKey: intent.idempotencyKey ?? '',
                    })
                )
            );
            invocation.approvalProtected =
                spec.approval !== 'none' || live.approval !== 'none' || spec.risk !== 'routine';
            const proofRequired = yield* checkExecution({
                caller: invocation.caller,
                spec,
                intent,
                live,
                hash: invocation.inputHash,
                now: yield* Clock.currentTimeMillis,
                approvals: services.approvals,
                target: approvalTarget,
            });
            if (spec.sideEffect !== 'read' || spec.sensitive || invocation.approvalProtected)
                yield* services.audit.ready(action);
            const run = prepared.run.pipe(Effect.provideService(Caller, invocation.caller));
            return { entry, intent, prepared, approvalTarget, run, proofRequired } satisfies Admitted;
        }
    );

/**
 * Decide whether a refreshed identity is still the admitted principal, session, tenant, kind and delegation.
 *
 * @param current - The refreshed identity.
 * @param admitted - The admitted identity.
 * @returns True when nothing but grants has changed.
 */
const sameIdentity = (current: CallerIdentity, admitted: CallerIdentity) =>
    current.subject === admitted.subject &&
    current.session === admitted.session &&
    current.tenant === admitted.tenant &&
    current.kind === admitted.kind &&
    current.onBehalfOf === admitted.onBehalfOf;

/**
 * Refresh common authority at admission/replay or before committing new effects, without reapplying consumed preconditions.
 *
 * @param invocation - The admitted invocation.
 * @param admitted - Its admission state; proof becomes required if either check requires it.
 * @param phase - The transaction boundary being checked.
 * @returns The refreshed caller, once identity, availability, grants, target policy and audit readiness still hold.
 */
const revalidate = (invocation: Invocation, admitted: Admitted, phase: 'admission' | 'commit') =>
    Effect.gen(
        /**
         * Recheck captured action, identity and current policy at the selected transaction boundary.
         *
         * A refreshed grant may change, but it cannot silently substitute another principal, tenant or session.
         * A policy relaxation cannot erase consent that already authorized this accepting attempt.
         */ function* () {
            const { services, action } = invocation;
            const currentCaller = yield* services.identity.resolve(invocation.presented);
            if (!sameIdentity(currentCaller, invocation.caller))
                return yield* new InvocationDenied({
                    action,
                    reason: 'identity-changed',
                });
            yield* admitted.entry.available;
            yield* services.authorizer.canInvoke(currentCaller, admitted.entry.spec);
            yield* admitted.prepared.authorize(services.authorizer, currentCaller);
            const current = yield* admitted.prepared.inspect(services.policy, currentCaller, {
                ...admitted.intent,
            });
            const required = yield* checkExecution({
                caller: currentCaller,
                spec: admitted.entry.spec,
                intent: admitted.intent,
                live: current,
                hash: invocation.inputHash,
                now: yield* Clock.currentTimeMillis,
                approvals: services.approvals,
                target: admitted.approvalTarget,
                phase,
            });
            admitted.proofRequired = required || admitted.proofRequired;
            yield* services.audit.ready(action);
            return currentCaller;
        }
    );

/**
 * Only accepting work consumes proof; fresh replay lookup does not create another lifecycle decision.
 *
 * @param invocation - The admitted invocation.
 * @param admitted - Its admission state.
 * @returns Success once required proof is marked used.
 */
const consumeProof = (invocation: Invocation, admitted: Admitted) =>
    Effect.gen(
        /**
         * Only accepting work consumes proof; fresh replay lookup does not create another lifecycle decision.
         *
         * A failed use remains inside the paired transaction and rolls back domain and success evidence.
         */
        function* () {
            if (admitted.proofRequired && admitted.intent.approvalId !== undefined)
                yield* invocation.services.approvals
                    .use(admitted.intent.approvalId, yield* admitted.approvalTarget)
                    .pipe(Effect.provideService(Caller, invocation.caller));
        }
    );

/**
 * Approved reads have no dedup replay, but proof use and their successful audit still commit together.
 *
 * @param invocation - The admitted invocation.
 * @param admitted - Its admission state.
 * @returns The output with its durable successful receipt.
 */
const acceptApprovedRead = (invocation: Invocation, admitted: Admitted) =>
    Effect.gen(
        /**
         * Approved reads have no dedup replay, but proof use and their successful audit still commit together.
         *
         * Neither handler waits nor a failed audit may consume a pending human consent.
         */
        function* () {
            yield* revalidate(invocation, admitted, 'admission');
            const output = yield* admitted.run;
            yield* revalidate(invocation, admitted, 'commit');
            yield* consumeProof(invocation, admitted);
            const successful = receiptFor(invocation, Exit.succeed(output), yield* Clock.currentTimeMillis);
            if ((yield* invocation.services.audit.record(successful, false)) !== 'durable')
                return yield* new AuditUnavailable({ action: invocation.action });
            return { output, receipt: successful, replayed: false };
        }
    );

/**
 * Run a read directly, or inside the approval transaction when proof is required.
 *
 * @param invocation - The admitted invocation.
 * @param admitted - Its admission state.
 * @returns The read output.
 */
const executeRead = (invocation: Invocation, admitted: Admitted) =>
    Effect.gen(
        /** An unapproved read runs once; an approved read commits proof use with its audit. */ function* () {
            if (!admitted.proofRequired) return yield* admitted.run;
            const accepted = yield* invocation.services.approvals.transaction(acceptApprovedRead(invocation, admitted));
            invocation.committed = accepted;
            return accepted.output;
        }
    );

/**
 * Produce mutation output and success evidence inside the integrity adapter's atomic transaction.
 *
 * @param invocation - The admitted invocation.
 * @param admitted - Its admission state.
 * @returns The output and its successful receipt.
 */
const mutationBody = (invocation: Invocation, admitted: Admitted) =>
    Effect.gen(
        /**
         * Produce mutation output and success evidence inside the integrity adapter's atomic transaction.
         *
         * Revalidate at admission inside the transaction callback, because waiting for its lock can expire earlier
         * authority. Revalidate again at commit, because handler waits can outlive approval, grants or deadlines; a denial
         * at commit rolls back the paired transaction.
         */ function* () {
            yield* revalidate(invocation, admitted, 'admission');
            const { value: output, accesses } = yield* recordResourceAccess(admitted.run);
            yield* revalidate(invocation, admitted, 'commit');
            yield* consumeProof(invocation, admitted);
            return {
                output: { format: 1, output, resources: accesses } satisfies typeof ReplayRecord.Type,
                receipt: receiptFor(invocation, Exit.succeed(output), yield* Clock.currentTimeMillis),
            };
        }
    );

/**
 * Commit a mutation through Integrity, revalidating a replay before returning its saved output.
 *
 * @param invocation - The admitted invocation.
 * @param admitted - Its admission state.
 * @returns The committed or replayed output, re-canonicalized as JSON.
 */
const executeMutation = (invocation: Invocation, admitted: Admitted) =>
    Effect.gen(
        /** Deduplicate on tenant, principal, action version and write key; a replay is a new, revalidated invocation. */ function* () {
            const { caller, action } = invocation;
            const spec = admitted.entry.spec;
            const fence = yield* Effect.serviceOption(CurrentRunFence);
            const saved = yield* invocation.services.integrity.commit(
                {
                    key: JSON.stringify([
                        caller.tenant ?? null,
                        caller.subject,
                        action,
                        spec.version,
                        admitted.intent.idempotencyKey,
                    ]),
                    inputHash: invocation.inputHash,
                    caller,
                    action,
                    version: spec.version,
                    ...(Option.isSome(fence) ? { fence: fence.value } : {}),
                },
                mutationBody(invocation, admitted)
            );
            const record = yield* Schema.decodeUnknown(ReplayRecord)(saved.output).pipe(
                Effect.mapError(
                    /** A stored result without its Resource evidence cannot prove a replay is still allowed. */ () =>
                        new InvocationDenied({ action, reason: 'replay-record-invalid' })
                )
            );
            if (saved.replayed) {
                const current = yield* revalidate(invocation, admitted, 'admission');
                yield* recheckResourceAccess(current, record.resources).pipe(
                    Effect.mapError(
                        /** Keep provider policy detail out of the public denial. */ () =>
                            new InvocationDenied({ action, reason: 'resource-denied' })
                    )
                );
            }
            invocation.committed = saved;
            return yield* canonicalJson(record.output).pipe(
                Effect.flatMap(Schema.decode(JsonDocumentText)),
                Effect.orDie
            );
        }
    );

/**
 * Admit, then execute as a read or a mutation, sanitizing arbitrary implementation defects.
 *
 * @param invocation - The invocation to execute.
 * @returns The action output.
 */
const executeInvocation = (invocation: Invocation) =>
    Effect.gen(
        /** Resolve current authority before preparation, then authorize the decoded target before execution. */ function* () {
            const admitted = yield* admit(invocation);
            if (admitted.entry.spec.sideEffect === 'read') return yield* executeRead(invocation, admitted);
            return yield* executeMutation(invocation, admitted);
        }
    ).pipe(
        Effect.catchAllDefect(
            /** Sanitize arbitrary implementation defects before retaining the execution Exit. */ () =>
                Effect.dieMessage('Action execution defect.')
        )
    );

/**
 * Decide whether a failed or unaccepted invocation's receipt may fall back to the bounded durable spool.
 *
 * @param invocation - The finished invocation.
 * @returns True only for an unprotected, non-sensitive routine read.
 */
const spoolAllowed = (invocation: Invocation) => {
    const spec = invocation.spec;
    return (
        spec !== undefined &&
        spec.sideEffect === 'read' &&
        !invocation.approvalProtected &&
        !spec.sensitive &&
        spec.risk === 'routine'
    );
};

/**
 * Persist the invocation receipt unless an accepting commit already persisted it.
 *
 * @param invocation - The finished invocation.
 * @param exit - The execution exit.
 * @returns The invocation result with its receipt and audit durability.
 */
const finalizeInvocation = <A>(invocation: Invocation, exit: Exit.Exit<A, InvocationError>) =>
    Effect.gen(
        /**
         * Retain bounded invocation evidence even when lookup, execution or interruption prevents a normal result.
         *
         * An accepting mutation or approved read already committed its successful receipt with proof use. A replay is a
         * new invocation and needs a new audit record after live revalidation.
         */ function* () {
            const committed = invocation.committed;
            const accepted = committed !== undefined && !committed.replayed && Exit.isSuccess(exit);
            const current =
                accepted && committed !== undefined
                    ? committed.receipt
                    : receiptFor(invocation, exit, yield* Clock.currentTimeMillis);
            const persisted = accepted
                ? ('durable' as const)
                : yield* invocation.services.audit.record(current, spoolAllowed(invocation));
            return {
                result: exit,
                receipt: current,
                replayed: committed?.replayed ?? false,
                audit: persisted,
            } satisfies InvocationResult<InvocationError, A>;
        }
    );

/** One engine for every surface; invoke is only a convenience projection of execute. */
export const makeExecutor = Effect.gen(
    /** Capture the host's trusted execution services once; identity and policy observations remain per invocation. */ function* () {
        const services: ExecutorServices = {
            identity: yield* IdentityResolver,
            authorizer: yield* Authorizer,
            policy: yield* ExecutionPolicy,
            approvals: yield* Approvals,
            audit: yield* Audit,
            integrity: yield* Integrity,
            digest: yield* InputDigest,
            /** A composed shared limiter wins; otherwise this executor counts in process, so no action is unlimited. */
            limiter: yield* Effect.serviceOption(RateLimiter).pipe(
                Effect.flatMap(
                    /** Fall back to a fresh in-process limiter owned by this executor. */ (option) =>
                        Option.match(option, { onNone: () => makeRateLimiterMemory, onSome: Effect.succeed })
                )
            ),
        };

        return /** Execute untrusted wire input through refreshed authority and durable receipt handling; audit failure stays on the outer channel. */ (
            action: string,
            input: JsonValue,
            lookup: Effect.Effect<Executable, PlatformError>,
            options: InvokeOptions = {}
        ) =>
            Effect.uninterruptibleMask(
                /** Keep receipt finalization masked while allowing the execution body to inherit caller interruption. */ (
                    restore
                ) =>
                    Effect.gen(
                        /** Retain bounded invocation evidence even when lookup, execution or interruption prevents a normal handler result. */ function* () {
                            const presented = yield* Caller;
                            const startedAt = yield* Clock.currentTimeMillis;
                            const id = `${startedAt}-${yield* Random.nextInt}-${yield* Random.nextInt}`;
                            const inputHash = yield* services.digest.digest(
                                Either.getOrElse(
                                    canonicalJson(input),
                                    /** Hash a fixed marker for rejected non-JSON wire input rather than coercing arbitrary values. */ () =>
                                        '<non-json>'
                                ),
                                action
                            );
                            const invocation: Invocation = {
                                services,
                                action,
                                input,
                                lookup,
                                options,
                                presented,
                                id,
                                startedAt,
                                caller: presented,
                                spec: undefined,
                                inputHash,
                                committed: undefined,
                                approvalProtected: false,
                            };
                            const exit = yield* Effect.exit(restore(executeInvocation(invocation)));
                            return yield* finalizeInvocation(invocation, exit);
                        }
                    )
            );
    }
);
