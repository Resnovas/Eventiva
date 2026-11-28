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
 * The owning module's identity in a pin or an observation: a dotted lower-case module name, an exact
 * `major.minor.patch` version with no range or pre-release suffix, and a nonnegative generation. The generation
 * must come from a trusted receipt, lease or future lifecycle envelope, never an inferred snapshot field: the
 * current KernelSnapshot has no generation, so producers verify provenance instead of synthesizing increments.
 * Decoding rejects unknown fields, and a valid value proves neither readiness nor durable publication.
 *
 * @since 0.0.1
 * @example
 * const identity = Schema.decodeUnknownSync(HookModuleIdentity)({ module: 'fixture', version: '1.2.3', generation: 4 });
 */
export const HookModuleIdentity = Schema.Struct({
    module: Name,
    version: Schema.String.pipe(Schema.pattern(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)),
    generation: Time,
}).annotations(strict);
/**
 * The exact observer a delivery belongs to: tenant, owning module identity, hook name and a positive revision.
 * The owner's generation must be positive, because generation zero never serves. Positivity alone is not that
 * verification: a serving pin also needs a verified active or ready generation from trusted provenance, which this
 * schema cannot check. Decoding rejects unknown fields.
 *
 * @since 0.0.1
 * @example
 * const pin = Schema.decodeUnknownSync(HookPin)({ tenant, owner: { module: 'fixture', version: '1.2.3', generation: 4 }, hook: 'fixture.observe', revision: 1 });
 */
export const HookPin = Schema.Struct({
    tenant: TenantId,
    owner: HookModuleIdentity.pipe(
        Schema.filter(
            /**
             * Exclude non-serving generation zero; provenance and readiness still require independent verification.
             *
             * @param identity - The decoded owner identity.
             * @returns Whether the owner's generation is above zero.
             */
            (identity) => identity.generation > 0
        )
    ),
    hook: Name,
    revision: Version,
}).annotations(strict);
/**
 * A decoded observer pin. Outboxes and dispatchers compare every field, so a new module version, generation or hook
 * revision is a different observer with its own deliveries.
 *
 * @since 0.0.1
 * @example
 * const owner: HookPin['owner'] = { module: 'fixture', version: '1.2.3', generation: 4 };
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
 * The metadata-only projection a hook event carries, discriminated by `kind`: a module lifecycle operation with the
 * owner identity and its from and to states (null when absent, as after unregister); platform readiness for one
 * runtime at a positive generation; an execution or step phase, where only `step` names a step; or a domain create,
 * update or delete with its revision. No variant has a slot for inputs, outputs, errors or other payloads, and
 * decoding rejects unknown fields. Lifecycle states are observations, never guards or proof that a transition was
 * legal.
 *
 * @since 0.0.1
 * @example
 * const observation = Schema.decodeUnknownSync(HookObservation)({ kind: 'domain.change', identity, change: 'updated', revision: 1 });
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
                 * Require a step name only for step observations, never for whole-execution observations.
                 *
                 * @param value - The decoded execution or step observation.
                 * @returns Whether `step` is set exactly when `kind` is `step`.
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
 * A decoded hook observation; narrow on `kind` before reading variant fields.
 *
 * @since 0.0.1
 * @example
 * const isStep = (observation: HookObservation) => observation.kind === 'step';
 */
export type HookObservation = typeof HookObservation.Type;

/**
 * A committed fact staged for hook delivery, in wire format 1: event id, tenant, commit, resource name and id,
 * purpose, security profile, operation class, a positive sequence that orders events per resource name, and the
 * observation projection. Only core-produced, policy-minimized metadata crosses this boundary: no values, errors,
 * keys or secrets, and decoding rejects unknown fields. Identifiers can still be sensitive, so a trusted release
 * policy must approve every delivery. A `platform.ready` projection is staged only with a durable ReadyReceipt,
 * never inferred from a local Scope.
 *
 * @since 0.0.1
 * @example
 * const event = Schema.decodeUnknownSync(HookEvent)({ format: 1, id, tenant, commit, resource: 'fixture.record', resourceId, purpose: 'fixture.notify', profile: 'restricted', operation: 'protected', sequence: 1, projection });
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
 * A decoded hook event: the fact that release policies, sinks and observer callbacks receive.
 *
 * @since 0.0.1
 * @example
 * const fact: HookEvent = Schema.decodeUnknownSync(HookEvent)(wire);
 */
export type HookEvent = typeof HookEvent.Type;

/**
 * What a declaration may do with an observation. `observation` carries no command authority; `additive` only names
 * one action and version to request, and that request still needs separate authorization. Decoding rejects unknown
 * fields.
 *
 * @since 0.0.1
 * @example
 * const capability = Schema.decodeUnknownSync(HookCapability)({ kind: 'additive', action: 'fixture.write', version: 1 });
 */
export const HookCapability = Schema.Union(
    Schema.Struct({ kind: Schema.Literal('observation') }).annotations(strict),
    Schema.Struct({ kind: Schema.Literal('additive'), action: Name, version: Version }).annotations(strict)
);
/**
 * One observer's registration in wire format 1, with no field defaults: the exact pin, `post-commit` delivery, a
 * `declarative` or `executable` target, the capability, 1 to 5 observation kinds, 1 to 4 security profiles, 1 to 20
 * attempts, a retry delay of 1 ms to 24 hours, a timeout of 1 ms to 5 minutes per release or delivery call, 1 to 32
 * concurrent dispatches per registration and a capacity of 1 to 10,000 nonterminal deliveries per pin. Decoding
 * rejects unknown fields, and an additive capability is accepted only on a declarative target.
 *
 * @since 0.0.1
 * @example
 * const declaration = Schema.decodeUnknownSync(HookDeclaration)({ format: 1, pin, delivery: 'post-commit', target: 'declarative', capability: { kind: 'observation' }, observations: ['domain.change'], profiles: ['baseline'], maxAttempts: 3, retryDelayMs: 10, timeoutMs: 100, concurrency: 2, capacity: 10 });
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
             * Keep additive action requests declarative; executable callbacks receive observation authority only.
             *
             * @param d - The decoded declaration.
             * @returns Whether the capability is `observation` or the target is `declarative`.
             */
            (d) => d.capability.kind === 'observation' || d.target === 'declarative'
        )
    );
/**
 * A decoded hook declaration, as passed to the outbox, the release policy, recovery and dispatcher registration.
 *
 * @since 0.0.1
 * @example
 * const retryable = (declaration: HookDeclaration, attempt: number) => attempt < declaration.maxAttempts;
 */
export type HookDeclaration = typeof HookDeclaration.Type;

/**
 * Derive the provider-neutral requirements a release policy must check before one event is released. Every
 * release needs the `hooks.release` tenant capability, a resource and purpose policy decision and the
 * `metadata-only.v1` projection. Attestation depends on the profile: `none` for `baseline`, `workload` for
 * `sensitive`, `confidential-workload` for `restricted` and `client-authorized-release` for `vault`; broker evidence
 * is required for every profile except `baseline`. The result lists requirements only: it is not attestation,
 * broker evidence or authority to decrypt, so `grantsDecryption` is always false.
 *
 * @since 0.0.1
 * @param event - The decoded event whose profile selects the requirements.
 * @returns The constant requirement record for the event's profile.
 * @example
 * yield* policy.authorize(declaration, event, hookReleaseRequirements(event));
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
 * A bounded admission or release refusal with reason `disabled`, `invalid`, `duplicate`, `unavailable` or
 * `policy-denied`. It never carries the rejected declaration or policy details.
 *
 * @since 0.0.1
 * @example
 * const denial = new HookDenied({ reason: 'policy-denied' });
 */
export class HookDenied extends Schema.TaggedError<HookDenied>()('HookDenied', {
    reason: Schema.Literal('disabled', 'invalid', 'duplicate', 'unavailable', 'policy-denied'),
}) {}
/**
 * A safe durable-journal, transaction or lease failure. `unavailable` means storage could not be used, `capacity` a
 * full observer, `conflict` changed content or state, `lease-lost` an expired, replaced or differently settled
 * lease, `invalid` malformed input or stored rows, `transaction-required` staging outside the owning transaction
 * and `transaction-active` a worker or feed call inside an ambient transaction. No database diagnostics or event
 * payloads escape.
 *
 * @since 0.0.1
 * @example
 * const failure = new HookOutboxFailure({ reason: 'unavailable' });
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
 * An opaque observer or sink failure. It has no fields, so it cannot retain callback causes or released metadata;
 * the dispatcher settles it as a retry, or as an exhausted dead letter after the last attempt.
 *
 * @since 0.0.1
 * @example
 * const refused = Effect.fail(new HookObserverFailure());
 */
export class HookObserverFailure extends Schema.TaggedError<HookObserverFailure>()('HookObserverFailure', {}) {}

/**
 * Trusted internal release policy, never supplied by a plugin. It rechecks live grants and provider evidence on
 * every delivery attempt, including retries, and binds that evidence to the tenant, resource and resource id,
 * purpose, profile, exact pin and projection. Registration grants nothing.
 *
 * @since 0.0.1
 * @example
 * yield* (yield* HookReleasePolicy).authorize(declaration, event, hookReleaseRequirements(event));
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
 * The safe-default release policy: every authorization fails with reason `policy-denied`, so no metadata is
 * released until a trusted live release policy is composed instead.
 *
 * @since 0.0.1
 * @example
 * const isolated = HookDispatcherLive.pipe(Layer.provide(HookReleaseDeny));
 */
export const HookReleaseDeny = Layer.succeed(HookReleasePolicy, {
    /**
     * Refuse metadata release when no trusted live release policy is composed.
     *
     * @returns An Effect that fails without releasing anything.
     * @fails {HookDenied} Always, with reason `policy-denied`.
     */
    authorize: () => Effect.fail(new HookDenied({ reason: 'policy-denied' })),
});

/**
 * One leased delivery: the lease fence, the stable idempotency key, the observer pin, the event and a positive
 * attempt number. Settlement must present the same claim. Decoding rejects unknown fields.
 *
 * @since 0.0.1
 * @example
 * const claim = Schema.decodeUnknownSync(HookClaim)(leased);
 */
export const HookClaim = Schema.Struct({
    lease: Schema.UUID,
    idempotencyKey: Schema.UUID,
    pin: HookPin,
    event: HookEvent,
    attempt: Version,
}).annotations(strict);
/**
 * A decoded claim, returned by `HookOutbox.claim` and passed back unchanged to `HookOutbox.settle`.
 *
 * @since 0.0.1
 * @example
 * const acknowledge = (claim: HookClaim) => outbox.settle(claim, { state: 'delivered' });
 */
export type HookClaim = typeof HookClaim.Type;
/**
 * The outcome a worker records for a claim: `delivered`; `retry` with the nonnegative epoch-millisecond time it is
 * next available; or `dead-letter` with reason `denied`, `invalid` or `exhausted`. Decoding rejects unknown fields.
 *
 * @since 0.0.1
 * @example
 * const settlement = Schema.decodeUnknownSync(HookSettlement)({ state: 'retry', availableAt: now + declaration.retryDelayMs });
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
 * A decoded settlement; the terminal `delivered` and `dead-letter` states unblock later sequences in the stream.
 *
 * @since 0.0.1
 * @example
 * const settlement: HookSettlement = { state: 'dead-letter', reason: 'exhausted' };
 */
export type HookSettlement = typeof HookSettlement.Type;
/**
 * The durable states of one delivery: `pending` after staging or redrive, `running` while leased, `retry` until its
 * next available time, and the terminal `delivered` and `dead-letter`.
 *
 * @since 0.0.1
 * @example
 * const terminal = (state: typeof HookDeliveryState.Type) => state === 'delivered' || state === 'dead-letter';
 */
export const HookDeliveryState = Schema.Literal('pending', 'running', 'retry', 'delivered', 'dead-letter');

/**
 * The durable hook outbox. A durable adapter is required; no volatile production implementation is supplied.
 * `stage` runs in the same originating transaction, after mandatory internal checks. Atomic capacity reservation
 * rejects overflow before commit; replaying the same event and pin deduplicates, and changed content conflicts.
 * Pins capture the exact module, version, generation and hook revision at commit, never the latest loaded observer.
 * `claim` atomically leases a due head in each (pin, resource) stream; a retry blocks later sequences in that
 * stream but not other observers or streams. Leases are fenced, expire after worker loss and survive process
 * restart. The stable event-and-pin idempotency key survives retries and reclaim. `settle` is a compare-and-set on
 * the lease and idempotent on replay. Terminal dead letters unblock the stream, remain inspectable and need
 * explicit authorized redrive. Delivery is at-least-once, not exactly-once, so sinks must deduplicate to recover
 * from a crash after a side effect.
 *
 * @since 0.0.1
 * @example
 * yield* store.transaction((yield* HookOutbox).stage(event, observers));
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
 * The safe-default outbox for compositions without durable storage: staging, claiming and settling all fail with
 * reason `unavailable` instead of queueing facts in memory or reporting an empty queue.
 *
 * @since 0.0.1
 * @example
 * const staged = Effect.flatMap(HookOutbox, (outbox) => outbox.stage(event, [declaration])).pipe(Effect.provide(HookOutboxUnavailable));
 */
export const HookOutboxUnavailable = Layer.succeed(HookOutbox, {
    /**
     * Reject staging rather than substitute a volatile production outbox.
     *
     * @returns An Effect that fails without staging anything.
     * @fails {HookOutboxFailure} Always, with reason `unavailable`.
     */
    stage: () => Effect.fail(new HookOutboxFailure({ reason: 'unavailable' })),
    /**
     * Report unavailable durable storage rather than pretend the delivery queue is empty.
     *
     * @returns An Effect that fails without leasing anything.
     * @fails {HookOutboxFailure} Always, with reason `unavailable`.
     */
    claim: () => Effect.fail(new HookOutboxFailure({ reason: 'unavailable' })),
    /**
     * Refuse to acknowledge delivery without persisting its fenced settlement.
     *
     * @returns An Effect that fails without recording a settlement.
     * @fails {HookOutboxFailure} Always, with reason `unavailable`.
     */
    settle: () => Effect.fail(new HookOutboxFailure({ reason: 'unavailable' })),
});

/**
 * Host-only operator authority for dead-letter recovery. Inspection itself releases metadata, so it needs fresh
 * authorization, and redrive grants no delivery authority: every redriven attempt still passes the live release
 * policy.
 *
 * @since 0.0.1
 * @example
 * yield* (yield* HookOperatorPolicy).authorize(declaration.pin, 'inspect');
 */
export class HookOperatorPolicy extends Context.Tag('@eventiva/contracts/HookOperatorPolicy')<
    HookOperatorPolicy,
    {
        /** Authorize metadata inspection or redrive of an exact pin using live host-only operator policy. */
        readonly authorize: (pin: HookPin, operation: 'inspect' | 'replay') => Effect.Effect<void, HookDenied>;
    }
>() {}
/**
 * The safe-default operator policy: inspection and redrive both fail with reason `policy-denied` until the host
 * supplies independent operator authority.
 *
 * @since 0.0.1
 * @example
 * const page = recovery.deadLetters(declaration, null, 25).pipe(Effect.provide(HookOperatorDeny));
 */
export const HookOperatorDeny = Layer.succeed(HookOperatorPolicy, {
    /**
     * Deny operator inspection and redrive until independent host authority is supplied.
     *
     * @returns An Effect that fails without authorizing the operation.
     * @fails {HookDenied} Always, with reason `policy-denied`.
     */
    authorize: () => Effect.fail(new HookDenied({ reason: 'policy-denied' })),
});

/**
 * The inspectable summary of one terminal delivery: its stable delivery key, event id, last attempt and sealed
 * reason `denied`, `invalid` or `exhausted`. There is no payload or error projection; the full retained facts stay
 * behind the separate release boundary. Decoding rejects unknown fields.
 *
 * @since 0.0.1
 * @example
 * const summary = Schema.decodeUnknownSync(HookDeadLetter)({ idempotencyKey, eventId, attempt: 3, reason: 'exhausted' });
 */
export const HookDeadLetter = Schema.Struct({
    idempotencyKey: Schema.UUID,
    eventId: Schema.UUID,
    attempt: Version,
    reason: Schema.Literal('denied', 'invalid', 'exhausted'),
}).annotations(strict);
/**
 * A decoded dead-letter summary, one entry of a `HookRecovery.deadLetters` page.
 *
 * @since 0.0.1
 * @example
 * const nextAfter = (page: ReadonlyArray<HookDeadLetter>) => page.at(-1)?.idempotencyKey ?? null;
 */
export type HookDeadLetter = typeof HookDeadLetter.Type;

/**
 * Authorized dead-letter inspection and explicit, retry-safe redrive for trusted hosts, never an observer release
 * grant. Both operations require `HookOperatorPolicy` in their environment; compose `HookOperatorDeny` until the
 * host supplies real operator authority.
 *
 * @since 0.0.1
 * @example
 * const page = yield* (yield* HookRecovery).deadLetters(declaration, null, 25);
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
         * Redrive one dead letter. A fresh request UUID per deliberate redrive makes operator retry idempotent, and
         * the same delivery key and pin survive the redrive. Returns false for an already accepted request; only
         * terminal dead letters may be redriven.
         */
        readonly replay: (
            declaration: HookDeclaration,
            idempotencyKey: string,
            requestId: string
        ) => Effect.Effect<boolean, HookOutboxFailure | HookDenied, HookOperatorPolicy>;
    }
>() {}

/**
 * Trusted host capability that reads committed, minimized facts for the captured authenticated tenant,
 * independently of observers. It is not a client or plugin subscription or an authorization grant: a transport
 * must apply live resource, purpose and profile policy before releasing even the existence of an event. Cursors
 * are tenant-local commit order, not source sequence, time or delivery acknowledgement.
 *
 * @since 0.0.1
 * @example
 * const page = yield* (yield* HookChangeFeed).read(savedCursor, 50);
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
 * The runtime-owned feature flag `hooks.foundation-enabled`, which gates authorized post-commit metadata
 * observations and additive dispatch. Its safe default is off, and the dispatcher evaluates it for the pin's tenant
 * before claiming any delivery.
 *
 * @since 0.0.1
 * @example
 * const enabled = (yield* flags.evaluate(hookFlag, { targetingKey: declaration.pin.tenant })).value;
 */
export const hookFlag = {
    key: 'hooks.foundation-enabled',
    owner: 'runtime',
    safeDefault: false,
    description: 'Enable authorized post-commit metadata observations and additive dispatch.',
};

/**
 * What a trusted producer intends to publish: one lifecycle operation on a named module, or platform readiness at
 * a positive generation. It is intent, not evidence that the callback or transition committed. Decoding rejects
 * unknown fields.
 *
 * @since 0.0.1
 * @example
 * const target = Schema.decodeUnknownSync(HookProducerTarget)({ kind: 'module.lifecycle', module: 'fixture', operation: 'activate' });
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
 * A decoded producer target, as passed to `HookProducer.begin` and `HookProducerPolicy.bind`.
 *
 * @since 0.0.1
 * @example
 * const target: HookProducerTarget = { kind: 'platform.ready', generation: 1 };
 */
export type HookProducerTarget = typeof HookProducerTarget.Type;
/**
 * The release binding a producer policy derives from authoritative core state for one attempt: purpose, security
 * profile, operation class and the lifecycle or readiness projection the confirmed fact will carry. Decoding
 * rejects unknown fields.
 *
 * @since 0.0.1
 * @example
 * const binding = Schema.decodeUnknownSync(HookProducerBinding)({ purpose: 'platform.lifecycle', profile: 'baseline', operation: 'ordinary', projection });
 */
export const HookProducerBinding = Schema.Struct({
    purpose: Name,
    profile: SecurityProfile,
    operation: HookEvent.fields.operation,
    projection: Schema.Union(ModuleLifecycleObservation, PlatformReadyObservation),
}).annotations(strict);
/**
 * A decoded producer binding; its `projection` is the exact observation the confirmed fact publishes.
 *
 * @since 0.0.1
 * @example
 * const projection: HookProducerBinding['projection'] = { kind: 'platform.ready', runtimeId: incarnation, generation: 1 };
 */
export type HookProducerBinding = typeof HookProducerBinding.Type;
/**
 * One immutable, retained producer attempt: request id, tenant, logical runtime name, runtime incarnation, target
 * and policy binding. Policies recheck access to it before releasing its metadata or settling it. Decoding rejects
 * unknown fields.
 *
 * @since 0.0.1
 * @example
 * const attempt = Schema.decodeUnknownSync(HookProducerAttempt)({ id: request, tenant, runtime: 'platform.primary', incarnation, target, binding });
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
 * A decoded producer attempt, as returned by `HookProducer.begin` and `HookProducer.inspect`.
 *
 * @since 0.0.1
 * @example
 * const ownIncarnation = (attempt: HookProducerAttempt) => attempt.incarnation === producer.runtime.incarnation;
 */
export type HookProducerAttempt = typeof HookProducerAttempt.Type;
/**
 * The resolution of a producer attempt: `unresolved` until the mutation owner confirms it as `committed` or
 * reconciliation settles it as `committed` or `abandoned` from authoritative evidence.
 *
 * @since 0.0.1
 * @example
 * const status = Schema.decodeUnknownSync(HookProducerStatus)(row.state);
 */
export const HookProducerStatus = Schema.Literal('unresolved', 'committed', 'abandoned');
/**
 * A decoded producer status; only `unresolved` still needs confirmation or reconciliation.
 *
 * @since 0.0.1
 * @example
 * const settled = (status: HookProducerStatus) => status !== 'unresolved';
 */
export type HookProducerStatus = typeof HookProducerStatus.Type;

/**
 * Core-owned provenance and status authority for producer attempts, with no plugin- or caller-supplied
 * classification fallback. Reconciliation queries authoritative idempotency or status evidence and must never
 * invoke the callback. A failed callback is not by itself evidence of no side effect, and the default is denial,
 * never replay.
 *
 * @since 0.0.1
 * @example
 * const binding = yield* (yield* HookProducerPolicy).bind(tenant, 'platform.primary', incarnation, target);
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
 * The safe-default producer policy: binding, authorization and reconciliation all fail with reason
 * `policy-denied`, so no callback intent is admitted and no ambiguous attempt is replayed or marked committed.
 *
 * @since 0.0.1
 * @example
 * const reconciliation = (yield* HookProducer).reconcile(request).pipe(Effect.provide(HookProducerDeny));
 */
export const HookProducerDeny = Layer.succeed(HookProducerPolicy, {
    /**
     * Missing core provenance authority never admits a callback intent.
     *
     * @returns An Effect that fails without producing a binding.
     * @fails {HookDenied} Always, with reason `policy-denied`.
     */
    bind: () => Effect.fail(new HookDenied({ reason: 'policy-denied' })),
    /**
     * Retained attempts remain private until a live core authority is supplied.
     *
     * @returns An Effect that fails without authorizing access.
     * @fails {HookDenied} Always, with reason `policy-denied`.
     */
    authorize: () => Effect.fail(new HookDenied({ reason: 'policy-denied' })),
    /**
     * Missing status evidence never turns ambiguity into a replay or committed fact.
     *
     * @returns An Effect that fails without resolving the attempt.
     * @fails {HookDenied} Always, with reason `policy-denied`.
     */
    reconcile: () => Effect.fail(new HookDenied({ reason: 'policy-denied' })),
});

/**
 * The durable producer journal a host needs before publishing lifecycle or readiness facts. Building a fresh
 * layer persists a fresh incarnation and never resumes an earlier one. `begin` commits unresolved intent before
 * the callback runs, and only `fresh: true` permits its first invocation; a duplicate request must be inspected or
 * reconciled, never blindly re-executed, even after restart. `confirm` is for the trusted mutation owner after
 * commit, not a wrapper around a successful public method: it atomically confirms the attempt and stages the
 * policy-bound fact in the existing outbox and feed. These operations do not reconstruct kernel state, invoke
 * callbacks or grant observer release authority.
 *
 * @since 0.0.1
 * @example
 * const attempt = yield* (yield* HookProducer).begin(request, target);
 */
export class HookProducer extends Context.Tag('@eventiva/contracts/HookProducer')<
    HookProducer,
    {
        /** The logical runtime name and the fresh incarnation UUID that this layer build persisted. */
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
