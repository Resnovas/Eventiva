/**
 * @file packages/runtime/src/hook.ts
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
    HookClaim,
    HookDeclaration,
    HookDenied,
    HookEvent,
    HookObserverFailure,
    HookOutboxFailure,
    HookOutbox,
    HookReleasePolicy,
    hookReleaseRequirements,
    hookFlag,
    type HookPin,
    type HookSettlement,
} from '@eventiva/contracts/hook';
import { Flags } from '@eventiva/contracts/flags';
import { Cause, Clock, Context, Effect, Exit, Layer, Option, Ref, Schema, type Scope } from 'effect';

/** Trusted dispatcher, not a plugin callback or decryption service. Additive requests MUST go through the
 * canonical ActionHost with a scoped service principal, fresh resource policy and ALL normal human approvals.
 * Never impersonate the event's originator or treat a commit/idempotency key as authorization.
 * The sink must deduplicate by key; return only after durable acceptance. No raw action input is released.
 */
export class HookSink extends Context.Tag('@eventiva/runtime/HookSink')<
    HookSink,
    {
        /** Accept sanitized committed facts durably and deduplicate their key; additive work still needs fresh host authorization. */
        readonly deliver: (
            declaration: HookDeclaration,
            event: HookEvent,
            key: string
        ) => Effect.Effect<void, HookObserverFailure>;
    }
>() {}
/** Refuse delivery until composition supplies a trusted durable sink, rather than acknowledge dropped facts. */
export const HookSinkUnavailable = Layer.succeed(HookSink, {
    /** Leave delivery unsuccessful so the dispatcher applies its bounded retry/dead-letter policy. */
    deliver: () => Effect.fail(new HookObserverFailure()),
});

/** Observe a released sanitized fact in trusted isolated composition; deduplicate the supplied durable delivery key. */
type Callback = (event: HookEvent, idempotencyKey: string) => Effect.Effect<void, HookObserverFailure>;
/** Distinguish exact tenant/module-version/generation/hook-revision owners without delimiter ambiguity. */
const keyOf = (pin: HookPin): string =>
    JSON.stringify([pin.tenant, pin.owner.module, pin.owner.version, pin.owner.generation, pin.hook, pin.revision]);
type DispatchResult = 'unloaded' | 'disabled' | 'empty' | 'delivered' | 'retry' | 'dead-letter';
type WorkerOutcome = DispatchResult | 'succeeded' | 'failed' | 'interrupted' | 'timeout' | 'claimed' | 'settled';

/**
 * Trace worker completion using closed outcome codes, never event payloads, keys or arbitrary failure messages.
 *
 * Static codes only. Central telemetry sanitizes Exit causes before forwarding to an exporter.
 */
const workerSpan = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    name: 'hook.dispatch' | 'hook.claim' | 'hook.release' | 'hook.deliver' | 'hook.settle',
    /** Map a successful result to the bounded worker vocabulary without releasing its underlying value. */
    outcome: (value: A) => WorkerOutcome
) =>
    effect.pipe(
        Effect.onExit(
            /** Record interruption distinctly from ordinary failure without inspecting sensitive cause details. */ (
                exit
            ) =>
                Effect.annotateCurrentSpan(
                    'eventiva.hook.outcome',
                    Exit.isSuccess(exit)
                        ? outcome(exit.value)
                        : Cause.isInterruptedOnly(exit.cause)
                          ? 'interrupted'
                          : 'failed'
                )
        ),
        Effect.withSpan(name, { captureStackTrace: false })
    );

/** Own scoped hook registrations and bounded post-commit dispatch; never participate in an originating mutation. */
export class HookDispatcher extends Context.Tag('@eventiva/runtime/HookDispatcher')<
    HookDispatcher,
    {
        /** Scope closure stops admission and drains in-flight deliveries; durable pending rows remain pinned.
         * Executable callbacks require separately isolated/trusted code at composition, never upload-and-eval.
         */
        readonly register: (
            declaration: HookDeclaration,
            callback?: Callback
        ) => Effect.Effect<
            {
                readonly dispatch: Effect.Effect<DispatchResult, HookOutboxFailure>;
                readonly drain: Effect.Effect<void>;
            },
            HookDenied,
            Scope.Scope
        >;
    }
>() {}

/** Trusted services one dispatcher layer captures once, with its registry map and registration lock. */
interface HookServices {
    readonly outbox: Context.Tag.Service<typeof HookOutbox>;
    readonly policy: Context.Tag.Service<typeof HookReleasePolicy>;
    readonly sink: Context.Tag.Service<typeof HookSink>;
    readonly flags: Context.Tag.Service<typeof Flags>;
    readonly entries: Ref.Ref<ReadonlyMap<string, Ref.Ref<boolean>>>;
    readonly registry: Effect.Semaphore;
}

/** One pinned registration: its detached declaration, optional isolated callback, exact pin key and admission state. */
interface HookRegistration {
    readonly services: HookServices;
    readonly declaration: HookDeclaration;
    readonly callback: Callback | undefined;
    readonly id: string;
    readonly active: Ref.Ref<boolean>;
    readonly permits: Effect.Semaphore;
}

/** Run an inner effect interruptibly from inside an uninterruptible region. */
type Restore = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

/**
 * Persist the settlement under its validated claim identity and expose only a closed telemetry outcome.
 *
 * @param services - The dispatcher's captured services.
 * @param claim - The validated claim to settle.
 * @param settlement - The delivery outcome to persist.
 * @returns Success once the outbox records the settlement.
 */
const settleClaim = (services: HookServices, claim: HookClaim, settlement: HookSettlement) =>
    workerSpan(
        services.outbox.settle(claim, settlement),
        'hook.settle',
        /** Discard settlement details at the telemetry boundary. */ () => 'settled'
    );

/**
 * Stop admission and wait for every acquired delivery permit before removing this registration.
 *
 * @param registration - The registration to drain.
 * @returns An effect that closes admission and removes only this registration's ownership.
 */
const drainRegistration = (registration: HookRegistration) =>
    Ref.set(registration.active, false).pipe(
        Effect.zipRight(
            registration.permits.withPermits(registration.declaration.concurrency)(
                Ref.update(
                    registration.services.entries,
                    /** Remove only this registration's ownership, never a newer replacement with the same pin. */ (
                        all
                    ) =>
                        all.get(registration.id) !== registration.active
                            ? all
                            : new Map(
                                  [...all].filter(
                                      /** Retain all registrations with a different exact pin. */ ([key]) =>
                                          key !== registration.id
                                  )
                              )
                )
            )
        )
    );

/**
 * Admit at most one live registration for the exact generation pin under the registry lock.
 *
 * @param registration - The registration to publish.
 * @returns Success once published, or a duplicate denial.
 */
const publishRegistration = (registration: HookRegistration) =>
    registration.services.registry.withPermits(1)(
        Effect.gen(
            /**
             * Admit at most one live registration for the exact generation pin under the registry lock.
             *
             * The duplicate check and publication must share one permit to prevent concurrent duplicate owners.
             */ function* () {
                const { entries } = registration.services;
                if ((yield* Ref.get(entries)).has(registration.id))
                    return yield* new HookDenied({ reason: 'duplicate' });
                yield* Ref.update(
                    entries,
                    /** Publish a fresh map while retaining every unrelated registration. */ (all) =>
                        new Map([...all, [registration.id, registration.active]])
                );
            }
        )
    );

/**
 * Freeze a validated leased event and its projection so release and delivery observe one immutable fact.
 *
 * @param event - The decoded leased event.
 * @returns The same event, frozen.
 */
const freezeEvent = (event: HookEvent): HookEvent => {
    if ('identity' in event.projection) Object.freeze(event.projection.identity);
    Object.freeze(event.projection);
    return Object.freeze(event);
};

/**
 * Decide whether a claim falls outside this registration's pin, tenant, observations, profiles or attempt budget.
 *
 * @param registration - The registration the claim was leased for.
 * @param claim - The validated claim.
 * @returns True when the claim does not belong to this registration.
 */
const claimInvalid = (registration: HookRegistration, claim: HookClaim) => {
    const { declaration } = registration;
    const event = claim.event;
    return (
        keyOf(claim.pin) !== registration.id ||
        event.tenant !== declaration.pin.tenant ||
        !declaration.observations.includes(event.projection.kind) ||
        !declaration.profiles.includes(event.profile) ||
        claim.attempt > declaration.maxAttempts
    );
};

/**
 * Decide whether a fact may never reach this registration: decrypting or emergency facts, protected facts for
 * executable targets, and financial facts for additive capabilities.
 *
 * @param declaration - The registration's declaration.
 * @param event - The leased event.
 * @returns True when release is forbidden.
 */
const claimForbidden = (declaration: HookDeclaration, event: HookEvent) => {
    const protectedEvent =
        event.profile === 'restricted' || event.profile === 'vault' || event.operation !== 'ordinary';
    return (
        event.operation === 'decrypting' ||
        event.operation === 'emergency' ||
        (protectedEvent && declaration.target === 'executable') ||
        (event.operation === 'financial' && declaration.capability.kind === 'additive')
    );
};

/**
 * Reauthorize this sanitized fact against current release policy within the registration's deadline.
 *
 * @param registration - The registration releasing the fact.
 * @param restore - Restores interruptibility for the bounded external call.
 * @param event - The leased event.
 * @returns The release exit; a timeout succeeds with none.
 */
const releaseEvent = (registration: HookRegistration, restore: Restore, event: HookEvent) =>
    restore(
        Effect.suspend(
            /** Reauthorize this sanitized fact against current release policy rather than reuse producer authority. */ () =>
                registration.services.policy.authorize(registration.declaration, event, hookReleaseRequirements(event))
        )
    ).pipe(
        Effect.timeoutOption(registration.declaration.timeoutMs),
        /** Observe the bounded release result without replacing its failure or timeout semantics. */ (effect) =>
            workerSpan(
                effect,
                'hook.release',
                /** Distinguish a completed release check from its timeout without exposing policy data. */ (result) =>
                    Option.isSome(result) ? 'succeeded' : 'timeout'
            ),
        Effect.exit
    );

/**
 * Deliver a released fact to the trusted sink or the isolated callback within the registration's deadline.
 *
 * @param registration - The registration delivering the fact.
 * @param restore - Restores interruptibility for the bounded external call.
 * @param claim - The validated claim whose event and key to deliver.
 * @returns The delivery exit; a timeout succeeds with none.
 */
const deliverEvent = (registration: HookRegistration, restore: Restore, claim: HookClaim) =>
    restore(
        Effect.suspend(
            /** Choose the trusted sink or explicitly supplied isolated callback only after release authorization succeeds. */ () =>
                registration.callback === undefined
                    ? registration.services.sink.deliver(registration.declaration, claim.event, claim.idempotencyKey)
                    : registration.callback(claim.event, claim.idempotencyKey)
        )
    ).pipe(
        Effect.timeoutOption(registration.declaration.timeoutMs),
        /** Trace bounded delivery while preserving its Exit for durable retry/dead-letter settlement. */ (effect) =>
            workerSpan(
                effect,
                'hook.deliver',
                /** Expose only whether delivery completed within its configured deadline. */ (result) =>
                    Option.isSome(result) ? 'succeeded' : 'timeout'
            ),
        Effect.exit
    );

/**
 * Settle an undelivered claim: dead-letter once attempts are exhausted, otherwise schedule a retry.
 *
 * @param registration - The registration that attempted delivery.
 * @param claim - The validated claim.
 * @returns The settled state.
 */
const settleUndelivered = (registration: HookRegistration, claim: HookClaim) =>
    Effect.gen(
        /** Delivery may already have occurred before a failure/timeout; retries reuse its deduplication key. */ function* () {
            const { declaration } = registration;
            const settlement =
                claim.attempt >= declaration.maxAttempts
                    ? {
                          state: 'dead-letter' as const,
                          reason: 'exhausted' as const,
                      }
                    : {
                          state: 'retry' as const,
                          availableAt: (yield* Clock.currentTimeMillis) + declaration.retryDelayMs,
                      };
            yield* settleClaim(registration.services, claim, settlement);
            return settlement.state;
        }
    );

/**
 * Validate the leased fact, authorize its release, then settle the observed delivery outcome.
 *
 * @param registration - The registration whose work to claim.
 * @param restore - Restores interruptibility for bounded external release and delivery.
 * @returns The dispatch result.
 */
const processClaim = (registration: HookRegistration, restore: Restore) =>
    Effect.gen(
        /**
         * Validate the leased fact, authorize its release, then settle the observed delivery outcome.
         *
         * No validated lease identity exists: fail closed, never settle an invalid envelope.
         */ function* () {
            const { services, declaration } = registration;
            const now = yield* Clock.currentTimeMillis;
            const leased = yield* workerSpan(
                services.outbox.claim(declaration, now),
                'hook.claim',
                /** Report lease presence only; never attach the claim or event to a span. */ (lease) =>
                    lease === undefined ? 'empty' : 'claimed'
            );
            if (leased === undefined) return 'empty' as const;
            const decoded = yield* Schema.decodeUnknown(HookClaim)(leased).pipe(Effect.either);
            if (decoded._tag === 'Left') {
                return yield* new HookOutboxFailure({ reason: 'invalid' });
            }
            const claim = decoded.right;
            const event = freezeEvent(claim.event);
            const invalid = claimInvalid(registration, claim);
            if (invalid || claimForbidden(declaration, event)) {
                yield* settleClaim(services, claim, {
                    state: 'dead-letter',
                    reason: invalid ? 'invalid' : 'denied',
                });
                return 'dead-letter' as const;
            }
            const released = yield* releaseEvent(registration, restore, event);
            if (Exit.isFailure(released) || Option.isNone(released.value)) {
                yield* settleClaim(services, claim, {
                    state: 'dead-letter',
                    reason: 'denied',
                });
                return 'dead-letter' as const;
            }
            const delivered = yield* deliverEvent(registration, restore, claim);
            if (Exit.isSuccess(delivered) && Option.isSome(delivered.value)) {
                yield* settleClaim(services, claim, { state: 'delivered' });
                return 'delivered' as const;
            }
            return yield* settleUndelivered(registration, claim);
        }
    );

/**
 * Recheck live admission and the safe-default flag before obtaining durable work.
 *
 * @param registration - The registration to dispatch for.
 * @returns The dispatch result, holding one delivery permit throughout.
 */
const dispatchOnce = (registration: HookRegistration) =>
    registration.permits.withPermits(1)(
        Effect.gen(
            /**
             * Recheck live admission and the safe-default flag before obtaining durable work.
             *
             * Disabled or drained registrations must not claim a row and consume its delivery attempt.
             */ function* () {
                if (!(yield* Ref.get(registration.active))) return 'unloaded' as const;
                if (
                    !(yield* registration.services.flags.evaluate(hookFlag, {
                        targetingKey: registration.declaration.pin.tenant,
                    })).value
                )
                    return 'disabled' as const;
                return yield* Effect.uninterruptibleMask(
                    /** Keep claim/settlement atomic to interruption while allowing bounded external release and delivery to cancel. */ (
                        restore
                    ) => processClaim(registration, restore)
                );
            }
        )
    );

/**
 * Validate and pin one registration; its scope owns admission and drains in-flight delivery on release.
 *
 * @param services - The dispatcher's captured services.
 * @param raw - The caller's declaration, detached by decoding.
 * @param callback - The isolated callback for an executable target.
 * @returns The scoped dispatch and drain capabilities.
 */
const registerHook = (services: HookServices, raw: HookDeclaration, callback?: Callback) =>
    Effect.gen(
        /**
         * Detach caller declarations before publishing the scoped dispatch capability.
         *
         * Decoding copies the declaration: callers cannot change pins/policy after registration.
         */ function* () {
            const declaration = yield* Schema.decodeUnknown(HookDeclaration)(raw).pipe(
                Effect.mapError(
                    /** Hide invalid declaration contents behind the bounded registration denial. */ () =>
                        new HookDenied({ reason: 'invalid' })
                )
            );
            Object.freeze(declaration.pin.owner);
            Object.freeze(declaration.pin);
            Object.freeze(declaration.capability);
            Object.freeze(declaration.observations);
            Object.freeze(declaration.profiles);
            Object.freeze(declaration);
            if ((declaration.target === 'executable') !== (callback !== undefined))
                return yield* new HookDenied({ reason: 'invalid' });
            const registration: HookRegistration = {
                services,
                declaration,
                callback,
                id: keyOf(declaration.pin),
                active: yield* Ref.make(true),
                permits: yield* Effect.makeSemaphore(declaration.concurrency),
            };
            const drain = drainRegistration(registration);
            yield* Effect.acquireRelease(
                publishRegistration(registration),
                /** Stop admission and wait for every acquired delivery permit before removing this registration. */ () =>
                    drain
            );
            return {
                dispatch: workerSpan(
                    dispatchOnce(registration),
                    'hook.dispatch',
                    /** Dispatch results already use the closed telemetry vocabulary. */ (result) => result
                ),
                drain,
            };
        }
    );

/** Dispatch-only: deliberately accepts no originating operation, transaction, raw inputs, results or key handles.
 * Nothing here runs in the decrypting/emergency path. Core stages sanitized facts after that path commits.
 * No lifecycle guards, veto, before hooks, or policy-extension registry exists.
 */
export const HookDispatcherLive = Layer.effect(
    HookDispatcher,
    Effect.gen(
        /**
         * Capture trusted services once and share the registration lock within this layer instance.
         *
         * Registry ownership is local to this dispatcher; durable delivery ownership remains with the outbox lease.
         */ function* () {
            const services: HookServices = {
                outbox: yield* HookOutbox,
                policy: yield* HookReleasePolicy,
                sink: yield* HookSink,
                flags: yield* Flags,
                entries: yield* Ref.make<ReadonlyMap<string, Ref.Ref<boolean>>>(new Map()),
                registry: yield* Effect.makeSemaphore(1),
            };
            return HookDispatcher.of({
                /** Validate and pin one registration; its scope owns admission and drains in-flight delivery on release. */
                register: (raw, callback) => registerHook(services, raw, callback),
            });
        }
    )
);
