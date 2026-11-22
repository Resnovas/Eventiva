/**
 * @file packages/contracts/src/hook.ts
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

import { Context, Effect, Layer, Schema } from 'effect';
import { TenantId } from './ids.ts';
import { SecurityProfile } from './security.ts';

const strict = { parseOptions: { onExcessProperty: 'error' as const } };
const Name = Schema.String.pipe(Schema.pattern(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)*$/), Schema.maxLength(128));
const Version = Schema.Int.pipe(Schema.between(1, Number.MAX_SAFE_INTEGER));
const Time = Schema.Int.pipe(Schema.between(0, Number.MAX_SAFE_INTEGER));

/**
 * Schema for trusted module lifecycle or receipt identity; producers must verify provenance rather than synthesizing generation increments.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { HookModuleIdentity } from '@eventiva/contracts/hook';
 * const id = Schema.decodeUnknownSync(HookModuleIdentity)({ module: 'crm', version: '1.0.0', generation: 1 });
 */
export const HookModuleIdentity = Schema.Struct({
    module: Name,
    version: Schema.String.pipe(Schema.pattern(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)),
    generation: Time,
}).annotations(strict);
/**
 * Schema pinning one tenant observer hook to its exact owning module, semantic version, positive serving generation, and hook revision.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { HookPin } from '@eventiva/contracts/hook';
 * const decodePin = Schema.decodeUnknownSync(HookPin);
 */
export const HookPin = Schema.Struct({
    tenant: TenantId,
    // Serving pins require a verified active/ready generation; positivity alone is NOT that verification.
    owner: HookModuleIdentity.pipe(
        Schema.filter(
            /**
             * Exclude non-serving generation zero; provenance and readiness still require independent verification.
             *
             * @param identity - Candidate owning `HookModuleIdentity` attached to the hook pin.
             * @returns `true` when `identity.generation > 0`.
             */
            (identity) => identity.generation > 0
        )
    ),
    hook: Name,
    revision: Version,
}).annotations(strict);
/**
 * Immutable observer pin captured when staging a post-commit hook delivery.
 *
 * @since 0.0.1
 * @example
 * import type { HookPin } from '@eventiva/contracts/hook';
 * const hookName = (pin: HookPin) => pin.hook;
 */
export type HookPin = typeof HookPin.Type;

/** Observation, never a guard. Absence after unregister is represented by null. */
const ModuleState = Schema.NullOr(
    Schema.Literal('registered', 'validated', 'installed', 'active', 'ready', 'inactive', 'failed', 'retired')
);
const ModuleLifecycleObservation = Schema.Struct({
    kind: Schema.Literal('module.lifecycle'),
    operation: Schema.Literal(
        'register',
        'validate',
        'install',
        'activate',
        'ready',
        'deactivate',
        'unregister',
        'retire',
        'update',
        'recover'
    ),
    identity: HookModuleIdentity,
    from: ModuleState,
    to: ModuleState,
}).annotations(strict);

const PlatformReadyObservation = Schema.Struct({
    kind: Schema.Literal('platform.ready'),
    runtimeId: Schema.UUID,
    generation: Version,
}).annotations(strict);

/**
 * Schema union of minimized core observations emitted on `HookEvent` (`module.lifecycle`, `platform.ready`, `execution`, `step`, or `domain.change`).
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { HookObservation } from '@eventiva/contracts/hook';
 * const decodeObs = Schema.decodeUnknownSync(HookObservation);
 */
export const HookObservation = Schema.Union(
    ModuleLifecycleObservation,
    PlatformReadyObservation,
    Schema.Struct({
        kind: Schema.Literal('execution', 'step'),
        phase: Schema.Literal('start', 'finish', 'fail', 'retry', 'cancel', 'pause', 'resume'),
        identity: HookModuleIdentity,
        execution: Schema.UUID,
        step: Schema.NullOr(Name),
    })
        .annotations(strict)
        .pipe(
            Schema.filter(
                /**
                 * Require a non-null step name only for `'step'` observations, and `null` for whole-`'execution'` observations.
                 *
                 * @param value - Decoded execution or step observation candidate.
                 * @returns `true` when `step` presence matches `value.kind === 'step'`.
                 */
                (value) => (value.kind === 'step') === (value.step !== null)
            )
        ),
    Schema.Struct({
        kind: Schema.Literal('domain.change'),
        identity: HookModuleIdentity,
        change: Schema.Literal('created', 'updated', 'deleted'),
        revision: Version,
    }).annotations(strict)
);
/**
 * Discriminated union of minimized lifecycle, execution, and domain-change observations carried by a `HookEvent`.
 *
 * @since 0.0.1
 * @example
 * import type { HookObservation } from '@eventiva/contracts/hook';
 * const kindOf = (obs: HookObservation) => obs.kind;
 */
export type HookObservation = typeof HookObservation.Type;

/**
 * Schema for core-produced, policy-minimized hook event facts omitting field values, errors, keys, and secrets.
 *
 * Identifiers remain potentially sensitive and require live `HookReleasePolicy` approval before every delivery; `platform.ready` is staged only from a durable `ReadyReceipt`.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { HookEvent } from '@eventiva/contracts/hook';
 * const decodeEvent = Schema.decodeUnknownSync(HookEvent);
 */
export const HookEvent = Schema.Struct({
    format: Schema.Literal(1),
    id: Schema.UUID,
    tenant: TenantId,
    commit: Schema.UUID,
    resource: Name,
    resourceId: Schema.UUID,
    purpose: Name,
    profile: SecurityProfile,
    operation: Schema.Literal('ordinary', 'protected', 'financial', 'emergency', 'decrypting'),
    sequence: Version,
    projection: HookObservation,
}).annotations(strict);
/**
 * Decoded policy-minimized post-commit hook event staged in `HookOutbox` and `HookChangeFeed`.
 *
 * @since 0.0.1
 * @example
 * import type { HookEvent } from '@eventiva/contracts/hook';
 * const seqOf = (event: HookEvent) => event.sequence;
 */
export type HookEvent = typeof HookEvent.Type;

/**
 * Schema distinguishing observation-only hooks (no command authority) from declarative additive hooks that request one separately authorized action.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { HookCapability } from '@eventiva/contracts/hook';
 * const cap = Schema.decodeUnknownSync(HookCapability)({ kind: 'observation' });
 */
export const HookCapability = Schema.Union(
    Schema.Struct({ kind: Schema.Literal('observation') }).annotations(strict),
    Schema.Struct({ kind: Schema.Literal('additive'), action: Name, version: Version }).annotations(strict)
);
/**
 * Schema declaring one post-commit observer hook's pin, target, capability, subscribed observation kinds, security profiles, and bounded retry/capacity parameters.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { HookDeclaration } from '@eventiva/contracts/hook';
 * const decodeDecl = Schema.decodeUnknownSync(HookDeclaration);
 */
export const HookDeclaration = Schema.Struct({
    format: Schema.Literal(1),
    pin: HookPin,
    delivery: Schema.Literal('post-commit'),
    target: Schema.Literal('declarative', 'executable'),
    capability: HookCapability,
    observations: Schema.Array(
        Schema.Literal('module.lifecycle', 'platform.ready', 'execution', 'step', 'domain.change')
    ).pipe(Schema.minItems(1), Schema.maxItems(5)),
    profiles: Schema.Array(SecurityProfile).pipe(Schema.minItems(1), Schema.maxItems(4)),
    maxAttempts: Schema.Int.pipe(Schema.between(1, 20)),
    retryDelayMs: Schema.Int.pipe(Schema.between(1, 86_400_000)),
    timeoutMs: Schema.Int.pipe(Schema.between(1, 300_000)),
    concurrency: Schema.Int.pipe(Schema.between(1, 32)),
    capacity: Schema.Int.pipe(Schema.between(1, 10_000)),
})
    .annotations(strict)
    .pipe(
        Schema.filter(
            /**
             * Keep additive action requests declarative so executable callbacks receive observation authority only.
             *
             * @param d - Decoded `HookDeclaration` candidate whose `capability` and `target` are checked.
             * @returns `true` when the capability is `'observation'` or the target is `'declarative'`.
             */
            (d) => d.capability.kind === 'observation' || d.target === 'declarative'
        )
    );
/**
 * Validated post-commit hook observer declaration.
 *
 * @since 0.0.1
 * @example
 * import type { HookDeclaration } from '@eventiva/contracts/hook';
 * const pinOf = (decl: HookDeclaration) => decl.pin;
 */
export type HookDeclaration = typeof HookDeclaration.Type;

/**
 * Derive provider-neutral release requirements for a `HookEvent` from its `SecurityProfile`; expresses required attestation and broker checks only, never decryption authority.
 *
 * @since 0.0.1
 * @param event - Minimized `HookEvent` whose `profile` determines attestation and broker-evidence floors.
 * @returns Readonly release requirement descriptor passed to `HookReleasePolicy.authorize`.
 * @example
 * import { hookReleaseRequirements } from '@eventiva/contracts/hook';
 * const reqs = hookReleaseRequirements(event);
 */
export const hookReleaseRequirements = (event: HookEvent) =>
    ({
        tenantCapability: 'hooks.release',
        resourcePurposePolicy: true,
        projection: 'metadata-only.v1',
        profile: event.profile,
        attestation:
            event.profile === 'restricted'
                ? 'confidential-workload'
                : event.profile === 'sensitive'
                  ? 'workload'
                  : event.profile === 'vault'
                    ? 'client-authorized-release'
                    : 'none',
        brokerEvidence: event.profile !== 'baseline',
        grantsDecryption: false,
    }) as const;

/**
 * Bounded hook admission, release, or operator authorization refusal omitting rejected declarations and policy internals.
 *
 * @since 0.0.1
 * @example
 * import { HookDenied } from '@eventiva/contracts/hook';
 * const denied = new HookDenied({ reason: 'policy-denied' });
 */
export class HookDenied extends Schema.TaggedError<HookDenied>()('HookDenied', {
    reason: Schema.Literal('disabled', 'invalid', 'duplicate', 'unavailable', 'policy-denied'),
}) {}
/**
 * Bounded durable-outbox, transaction, capacity, or lease failure omitting database diagnostics and event payloads.
 *
 * @since 0.0.1
 * @example
 * import { HookOutboxFailure } from '@eventiva/contracts/hook';
 * const lost = new HookOutboxFailure({ reason: 'lease-lost' });
 */
export class HookOutboxFailure extends Schema.TaggedError<HookOutboxFailure>()('HookOutboxFailure', {
    reason: Schema.Literal(
        'unavailable',
        'capacity',
        'conflict',
        'lease-lost',
        'invalid',
        'transaction-required',
        'transaction-active'
    ),
}) {}
/**
 * Opaque observer execution failure that retains neither callback causes nor released metadata.
 *
 * @since 0.0.1
 * @example
 * import { HookObserverFailure } from '@eventiva/contracts/hook';
 * const err = new HookObserverFailure({});
 */
export class HookObserverFailure extends Schema.TaggedError<HookObserverFailure>()('HookObserverFailure', {}) {}

/**
 * Trusted internal release policy port rechecking live grants and provider evidence on every delivery retry for the exact tenant, resource, purpose, profile, pin, and projection.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { HookReleasePolicy, hookReleaseRequirements } from '@eventiva/contracts/hook';
 * const check = Effect.flatMap(HookReleasePolicy, (policy) => policy.authorize(declaration, event, hookReleaseRequirements(event)));
 */
export class HookReleasePolicy extends Context.Tag('@eventiva/contracts/HookReleasePolicy')<
    HookReleasePolicy,
    {
        /** Recheck exact event/pin binding, live grants and required provider evidence on every delivery attempt. */
        readonly authorize: (
            declaration: HookDeclaration,
            event: HookEvent,
            requirements: ReturnType<typeof hookReleaseRequirements>
        ) => Effect.Effect<void, HookDenied>;
    }
>() {}
/**
 * Fail-closed `HookReleasePolicy` layer denying metadata release until a live release policy is composed.
 *
 * @since 0.0.1
 * @example
 * import { HookReleaseDeny } from '@eventiva/contracts/hook';
 * const defaultLayer = HookReleaseDeny;
 */
export const HookReleaseDeny = Layer.succeed(HookReleasePolicy, {
    /**
     * Refuse metadata release when no trusted live release policy is composed.
     *
     * @returns A failing Effect carrying `HookDenied` (`policy-denied`).
     */
    authorize: () => Effect.fail(new HookDenied({ reason: 'policy-denied' })),
});

/**
 * Schema for a leased post-commit hook delivery carrying its fencing lease UUID, stable idempotency key, captured pin, event, and 1-based attempt number.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { HookClaim } from '@eventiva/contracts/hook';
 * const decodeClaim = Schema.decodeUnknownSync(HookClaim);
 */
export const HookClaim = Schema.Struct({
    lease: Schema.UUID,
    idempotencyKey: Schema.UUID,
    pin: HookPin,
    event: HookEvent,
    attempt: Version,
}).annotations(strict);
/**
 * Active fenced delivery claim leased from `HookOutbox.claim`.
 *
 * @since 0.0.1
 * @example
 * import type { HookClaim } from '@eventiva/contracts/hook';
 * const leaseOf = (claim: HookClaim) => claim.lease;
 */
export type HookClaim = typeof HookClaim.Type;
/**
 * Schema for fenced settlement outcomes (`delivered`, `retry` at `availableAt`, or terminal `dead-letter`).
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { HookSettlement } from '@eventiva/contracts/hook';
 * const done = Schema.decodeUnknownSync(HookSettlement)({ state: 'delivered' });
 */
export const HookSettlement = Schema.Union(
    Schema.Struct({ state: Schema.Literal('delivered') }).annotations(strict),
    Schema.Struct({ state: Schema.Literal('retry'), availableAt: Time }).annotations(strict),
    Schema.Struct({
        state: Schema.Literal('dead-letter'),
        reason: Schema.Literal('denied', 'invalid', 'exhausted'),
    }).annotations(strict)
);
/**
 * Discriminated union describing how a claimed hook delivery settles in `HookOutbox.settle`.
 *
 * @since 0.0.1
 * @example
 * import type { HookSettlement } from '@eventiva/contracts/hook';
 * const settlement: HookSettlement = { state: 'delivered' };
 */
export type HookSettlement = typeof HookSettlement.Type;
/**
 * Schema for durable delivery states tracked per `(event, pin)` entry in `HookOutbox`.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { HookDeliveryState } from '@eventiva/contracts/hook';
 * const state = Schema.decodeUnknownSync(HookDeliveryState)('pending');
 */
export const HookDeliveryState = Schema.Literal('pending', 'running', 'retry', 'delivered', 'dead-letter');

/**
 * Durable post-commit hook outbox port providing transactional staging, per-`(pin, resource)` head-of-line leasing, fenced idempotent settlement, and at-least-once delivery.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { HookOutbox } from '@eventiva/contracts/hook';
 * const claim = Effect.flatMap(HookOutbox, (outbox) => outbox.claim(declaration, Date.now()));
 */
export class HookOutbox extends Context.Tag('@eventiva/contracts/HookOutbox')<
    HookOutbox,
    {
        /** Atomically stage minimized event facts and exact observer pins inside the originating transaction, rejecting overflow or changed replay. */
        readonly stage: (
            event: HookEvent,
            observers: ReadonlyArray<HookDeclaration>
        ) => Effect.Effect<void, HookOutboxFailure>;
        /** Lease a due stream head under a fence; adapters must decide eligibility using authoritative time after serialization. */
        readonly claim: (
            declaration: HookDeclaration,
            now: number
        ) => Effect.Effect<HookClaim | undefined, HookOutboxFailure>;
        /** Settle only the matching lease fence; identical settlement replay is safe and terminal outcomes unblock the stream. */
        readonly settle: (claim: HookClaim, settlement: HookSettlement) => Effect.Effect<void, HookOutboxFailure>;
    }
>() {}
/**
 * Fail-closed `HookOutbox` layer reporting `unavailable` on `stage`, `claim`, and `settle` rather than substituting volatile storage.
 *
 * @since 0.0.1
 * @example
 * import { HookOutboxUnavailable } from '@eventiva/contracts/hook';
 * const defaultLayer = HookOutboxUnavailable;
 */
export const HookOutboxUnavailable = Layer.succeed(HookOutbox, {
    /**
     * Reject staging rather than substitute a volatile production outbox.
     *
     * @returns A failing Effect carrying `HookOutboxFailure` (`unavailable`).
     */
    stage: () => Effect.fail(new HookOutboxFailure({ reason: 'unavailable' })),
    /**
     * Report unavailable durable storage rather than pretending the delivery queue is empty.
     *
     * @returns A failing Effect carrying `HookOutboxFailure` (`unavailable`).
     */
    claim: () => Effect.fail(new HookOutboxFailure({ reason: 'unavailable' })),
    /**
     * Refuse to acknowledge delivery without persisting its fenced settlement.
     *
     * @returns A failing Effect carrying `HookOutboxFailure` (`unavailable`).
     */
    settle: () => Effect.fail(new HookOutboxFailure({ reason: 'unavailable' })),
});

/**
 * Host-only operator authorization gate for dead-letter inspection and explicit redrive; redrive never bypasses `HookReleasePolicy`.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { HookOperatorPolicy } from '@eventiva/contracts/hook';
 * const check = Effect.flatMap(HookOperatorPolicy, (policy) => policy.authorize(pin, 'inspect'));
 */
export class HookOperatorPolicy extends Context.Tag('@eventiva/contracts/HookOperatorPolicy')<
    HookOperatorPolicy,
    {
        /** Authorize metadata inspection or redrive of an exact pin using live host-only operator policy. */
        readonly authorize: (pin: HookPin, operation: 'inspect' | 'replay') => Effect.Effect<void, HookDenied>;
    }
>() {}
/**
 * Fail-closed `HookOperatorPolicy` layer denying inspection and redrive until independent host authority is composed.
 *
 * @since 0.0.1
 * @example
 * import { HookOperatorDeny } from '@eventiva/contracts/hook';
 * const defaultLayer = HookOperatorDeny;
 */
export const HookOperatorDeny = Layer.succeed(HookOperatorPolicy, {
    /**
     * Deny operator inspection and redrive until independent host authority is supplied.
     *
     * @returns A failing Effect carrying `HookDenied` (`policy-denied`).
     */
    authorize: () => Effect.fail(new HookDenied({ reason: 'policy-denied' })),
});

/**
 * Schema for minimized dead-letter metadata omitting payload and error bodies; full retained facts stay behind the separate release boundary.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { HookDeadLetter } from '@eventiva/contracts/hook';
 * const decodeDlq = Schema.decodeUnknownSync(HookDeadLetter);
 */
export const HookDeadLetter = Schema.Struct({
    idempotencyKey: Schema.UUID,
    eventId: Schema.UUID,
    attempt: Version,
    reason: Schema.Literal('denied', 'invalid', 'exhausted'),
}).annotations(strict);
/**
 * Decoded dead-letter summary entry returned by `HookRecovery.deadLetters`.
 *
 * @since 0.0.1
 * @example
 * import type { HookDeadLetter } from '@eventiva/contracts/hook';
 * const reasonOf = (entry: HookDeadLetter) => entry.reason;
 */
export type HookDeadLetter = typeof HookDeadLetter.Type;

/**
 * Authorized dead-letter inspection and idempotent operator redrive port; never grants observer release authority.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { HookRecovery } from '@eventiva/contracts/hook';
 * const list = Effect.flatMap(HookRecovery, (recovery) => recovery.deadLetters(declaration, null, 20));
 */
export class HookRecovery extends Context.Tag('@eventiva/contracts/HookRecovery')<
    HookRecovery,
    {
        /** List bounded dead-letter metadata after an exclusive delivery-key cursor; authorize the exact declaration before reading. */
        readonly deadLetters: (
            declaration: HookDeclaration,
            after: string | null,
            limit: number
        ) => Effect.Effect<ReadonlyArray<HookDeadLetter>, HookOutboxFailure | HookDenied, HookOperatorPolicy>;
        /**
         * Redrive one terminal dead-letter entry idempotently under a fresh request UUID while preserving the original delivery key and pin; returns `false` when the request was already accepted.
         */
        readonly replay: (
            declaration: HookDeclaration,
            idempotencyKey: string,
            requestId: string
        ) => Effect.Effect<boolean, HookOutboxFailure | HookDenied, HookOperatorPolicy>;
    }
>() {}

/**
 * Trusted host capability reading committed minimized tenant facts in commit order independent of observers; never a direct client subscription or release grant.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { HookChangeFeed } from '@eventiva/contracts/hook';
 * const page = Effect.flatMap(HookChangeFeed, (feed) => feed.read(0, 50));
 */
export class HookChangeFeed extends Context.Tag('@eventiva/contracts/HookChangeFeed')<
    HookChangeFeed,
    {
        /** Page committed tenant facts after an exclusive commit-order cursor; an empty page retains the supplied cursor. */
        readonly read: (
            after: number,
            limit: number
        ) => Effect.Effect<
            {
                readonly cursor: number;
                readonly events: ReadonlyArray<{ readonly cursor: number; readonly event: HookEvent }>;
            },
            HookOutboxFailure
        >;
    }
>() {}

/**
 * Feature flag descriptor gating authorized post-commit metadata observations and additive hook dispatch; defaults off.
 *
 * @since 0.0.1
 * @example
 * import { hookFlag } from '@eventiva/contracts/hook';
 * const flagKey = hookFlag.key;
 */
export const hookFlag = {
    key: 'hooks.foundation-enabled',
    owner: 'runtime',
    safeDefault: false,
    description: 'Enable authorized post-commit metadata observations and additive dispatch.',
};

/**
 * Schema for trusted producer transition intent (`module.lifecycle` or `platform.ready`), never evidence that the callback or transition committed.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { HookProducerTarget } from '@eventiva/contracts/hook';
 * const target = Schema.decodeUnknownSync(HookProducerTarget)({ kind: 'platform.ready', generation: 1 });
 */
export const HookProducerTarget = Schema.Union(
    Schema.Struct({
        kind: Schema.Literal('module.lifecycle'),
        module: Name,
        operation: Schema.Literal(
            'register',
            'validate',
            'install',
            'activate',
            'ready',
            'deactivate',
            'unregister',
            'retire',
            'update',
            'recover'
        ),
    }).annotations(strict),
    Schema.Struct({ kind: Schema.Literal('platform.ready'), generation: Version }).annotations(strict)
);
/**
 * Discriminated union naming the lifecycle or platform-ready transition targeted by a `HookProducer` attempt.
 *
 * @since 0.0.1
 * @example
 * import type { HookProducerTarget } from '@eventiva/contracts/hook';
 * const kindOf = (target: HookProducerTarget) => target.kind;
 */
export type HookProducerTarget = typeof HookProducerTarget.Type;
/**
 * Schema for core-derived provenance classification and observation projection bound to a producer attempt.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { HookProducerBinding } from '@eventiva/contracts/hook';
 * const decodeBinding = Schema.decodeUnknownSync(HookProducerBinding);
 */
export const HookProducerBinding = Schema.Struct({
    purpose: Name,
    profile: SecurityProfile,
    operation: HookEvent.fields.operation,
    projection: Schema.Union(ModuleLifecycleObservation, PlatformReadyObservation),
}).annotations(strict);
/**
 * Decoded core-owned provenance binding returned by `HookProducerPolicy.bind`.
 *
 * @since 0.0.1
 * @example
 * import type { HookProducerBinding } from '@eventiva/contracts/hook';
 * const profileOf = (binding: HookProducerBinding) => binding.profile;
 */
export type HookProducerBinding = typeof HookProducerBinding.Type;
/**
 * Schema for a persisted producer transition attempt pinning request UUID, tenant, logical runtime, incarnation UUID, target, and binding.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { HookProducerAttempt } from '@eventiva/contracts/hook';
 * const decodeAttempt = Schema.decodeUnknownSync(HookProducerAttempt);
 */
export const HookProducerAttempt = Schema.Struct({
    id: Schema.UUID,
    tenant: TenantId,
    runtime: Name,
    incarnation: Schema.UUID,
    target: HookProducerTarget,
    binding: HookProducerBinding,
}).annotations(strict);
/**
 * Immutable persisted producer attempt record managed by `HookProducer`.
 *
 * @since 0.0.1
 * @example
 * import type { HookProducerAttempt } from '@eventiva/contracts/hook';
 * const incarnationOf = (attempt: HookProducerAttempt) => attempt.incarnation;
 */
export type HookProducerAttempt = typeof HookProducerAttempt.Type;
/**
 * Schema for the lifecycle status of a persisted producer attempt (`unresolved`, `committed`, or `abandoned`).
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { HookProducerStatus } from '@eventiva/contracts/hook';
 * const status = Schema.decodeUnknownSync(HookProducerStatus)('unresolved');
 */
export const HookProducerStatus = Schema.Literal('unresolved', 'committed', 'abandoned');
/**
 * Closed lifecycle state of a durable `HookProducerAttempt`.
 *
 * @since 0.0.1
 * @example
 * import type { HookProducerStatus } from '@eventiva/contracts/hook';
 * const status: HookProducerStatus = 'committed';
 */
export type HookProducerStatus = typeof HookProducerStatus.Type;

/**
 * Core-owned provenance and status reconciliation authority; never falls back to plugin classification and never invokes callbacks during reconciliation.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { HookProducerPolicy } from '@eventiva/contracts/hook';
 * const reconcile = Effect.flatMap(HookProducerPolicy, (policy) => policy.reconcile(attempt));
 */
export class HookProducerPolicy extends Context.Tag('@eventiva/contracts/HookProducerPolicy')<
    HookProducerPolicy,
    {
        /** Bind captured tenant/runtime identity to a transition derived from authoritative core state. */
        readonly bind: (
            tenant: TenantId,
            runtime: string,
            incarnation: string,
            target: HookProducerTarget
        ) => Effect.Effect<HookProducerBinding, HookDenied>;
        /** Recheck current access to an immutable retained attempt before releasing metadata or settling it. */
        readonly authorize: (
            attempt: HookProducerAttempt,
            operation: 'inspect' | 'confirm' | 'reconcile'
        ) => Effect.Effect<void, HookDenied>;
        /** Query status by retained idempotency key without invoking the original callback. */
        readonly reconcile: (attempt: HookProducerAttempt) => Effect.Effect<HookProducerStatus, HookDenied>;
    }
>() {}
/**
 * Fail-closed `HookProducerPolicy` layer refusing `bind`, `authorize`, and `reconcile` until live core provenance authority is supplied.
 *
 * @since 0.0.1
 * @example
 * import { HookProducerDeny } from '@eventiva/contracts/hook';
 * const defaultLayer = HookProducerDeny;
 */
export const HookProducerDeny = Layer.succeed(HookProducerPolicy, {
    /**
     * Refuse callback intent admission when no core provenance authority is composed.
     *
     * @returns A failing Effect carrying `HookDenied` (`policy-denied`).
     */
    bind: () => Effect.fail(new HookDenied({ reason: 'policy-denied' })),
    /**
     * Keep retained attempts private until a live core authority is supplied.
     *
     * @returns A failing Effect carrying `HookDenied` (`policy-denied`).
     */
    authorize: () => Effect.fail(new HookDenied({ reason: 'policy-denied' })),
    /**
     * Refuse to turn missing status evidence into a replay or committed fact.
     *
     * @returns A failing Effect carrying `HookDenied` (`policy-denied`).
     */
    reconcile: () => Effect.fail(new HookDenied({ reason: 'policy-denied' })),
});

/**
 * Durable producer intent and confirmation port recording unresolved intent before mutation callbacks, confirming from the owning incarnation only, and reconciling after crashes without blind replay.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { HookProducer } from '@eventiva/contracts/hook';
 * const inspect = Effect.flatMap(HookProducer, (producer) => producer.inspect(requestId));
 */
export class HookProducer extends Context.Tag('@eventiva/contracts/HookProducer')<
    HookProducer,
    {
        readonly runtime: { readonly logical: string; readonly incarnation: string };
        /** Persist unresolved intent; only fresh:true authorizes its first callback invocation. */
        readonly begin: (
            request: string,
            target: HookProducerTarget
        ) => Effect.Effect<
            { readonly fresh: boolean; readonly attempt: HookProducerAttempt; readonly status: HookProducerStatus },
            HookDenied | HookOutboxFailure,
            HookProducerPolicy
        >;
        /** Return retained status after live authorization, without inferring a callback outcome. */
        readonly inspect: (
            request: string
        ) => Effect.Effect<
            { readonly attempt: HookProducerAttempt; readonly status: HookProducerStatus },
            HookDenied | HookOutboxFailure,
            HookProducerPolicy
        >;
        /** Atomically publish the mutation owner's confirmed transition from this incarnation only. */
        readonly confirm: (
            request: string
        ) => Effect.Effect<HookProducerStatus, HookDenied | HookOutboxFailure, HookProducerPolicy>;
        /** Settle authoritative status evidence without replay, including after incarnation loss. */
        readonly reconcile: (
            request: string
        ) => Effect.Effect<HookProducerStatus, HookDenied | HookOutboxFailure, HookProducerPolicy>;
    }
>() {}
