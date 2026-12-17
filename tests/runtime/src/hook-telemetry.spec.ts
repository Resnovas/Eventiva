/**
 * @file tests/runtime/src/hook-telemetry.spec.ts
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

import { expect, it } from '@effect/vitest';
import { Flags } from '@eventiva/contracts/flags';
import {
    HookClaim,
    HookDeclaration,
    HookDenied,
    HookObserverFailure,
    HookOutbox,
    HookOutboxFailure,
    HookReleasePolicy,
    type HookSettlement,
} from '@eventiva/contracts/hook';
import { TelemetryRecord, TelemetrySink } from '@eventiva/contracts/observability';
import { HookDispatcher, HookDispatcherLive, HookSink } from '@eventiva/runtime/hook';
import { TelemetryControl, telemetryLayer } from '@eventiva/runtime/telemetry';
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Ref, Schema, TestClock } from 'effect';

/** Produce deterministic UUID-shaped canaries whose appearance in telemetry would expose private identifiers. */
const uuid = (n: number) => `019b0000-0000-7000-8000-${n.toString().padStart(12, '0')}`;
const owner = { module: 'private-module', version: '1.2.3', generation: 7 };
const declaration = Schema.decodeUnknownSync(HookDeclaration)({
    format: 1,
    pin: { tenant: uuid(1), owner, hook: 'private.observe', revision: 1 },
    delivery: 'post-commit',
    target: 'declarative',
    capability: { kind: 'observation' },
    observations: ['domain.change'],
    profiles: ['baseline'],
    maxAttempts: 2,
    retryDelayMs: 10,
    timeoutMs: 100,
    concurrency: 1,
    capacity: 4,
});
/** Decode a fixed private envelope with the selected attempt so exhaustion uses the same event and lease. */
const claim = (attempt: number) =>
    Schema.decodeUnknownSync(HookClaim)({
        pin: declaration.pin,
        lease: uuid(2),
        idempotencyKey: uuid(3),
        attempt,
        event: {
            format: 1,
            id: uuid(4),
            tenant: uuid(1),
            commit: uuid(5),
            resource: 'private.record',
            resourceId: uuid(6),
            purpose: 'private.notify',
            profile: 'baseline',
            operation: 'ordinary',
            sequence: 1,
            projection: { kind: 'domain.change', identity: owner, change: 'updated', revision: 1 },
        },
    });
const messages = {
    'hook.dispatch': 'Hook dispatch.',
    'hook.claim': 'Hook claim.',
    'hook.release': 'Hook release.',
    'hook.deliver': 'Hook delivery.',
    'hook.settle': 'Hook settlement.',
};
const outcomes = [
    'unloaded',
    'disabled',
    'empty',
    'delivered',
    'retry',
    'dead-letter',
    'succeeded',
    'failed',
    'interrupted',
    'timeout',
    'claimed',
    'settled',
];

const scenarios = [
    'delivered',
    'retry',
    'exhausted',
    'disabled',
    'empty',
    'unloaded',
    'denied',
    'timeout',
    'release-timeout',
    'interrupted',
    'release-interrupted',
    'defect',
    'settlement-failed',
] as const;
/** One worker outcome scenario exercised end to end. */
type Scenario = (typeof scenarios)[number];
/** Per-scenario adapter state observed independently of emitted telemetry. */
type WorkerProbe = {
    readonly scenario: Scenario;
    readonly calls: Ref.Ref<ReadonlyArray<string>>;
    readonly settlements: Ref.Ref<ReadonlyArray<HookSettlement>>;
    readonly blocked: Effect.Effect<never>;
};

/**
 * Choose the release policy behaviour for a scenario: denial, a blocked phase or success.
 *
 * @param scenario - The outcome scenario under test.
 * @param blocked - The effect that signals phase entry and never completes.
 * @returns The effect the release policy runs after recording its entry.
 */
const releaseBehaviour = (scenario: Scenario, blocked: Effect.Effect<never>) =>
    scenario === 'denied'
        ? Effect.fail(new HookDenied({ reason: 'policy-denied' }))
        : scenario === 'release-timeout' || scenario === 'release-interrupted'
          ? blocked
          : Effect.void;

/**
 * Choose the observer behaviour for a scenario: a typed failure, a blocked phase, a defect or success.
 *
 * @param scenario - The outcome scenario under test.
 * @param blocked - The effect that signals phase entry and never completes.
 * @returns The effect the sink runs after recording delivery entry.
 */
const deliverBehaviour = (scenario: Scenario, blocked: Effect.Effect<never>) =>
    scenario === 'retry' || scenario === 'exhausted'
        ? Effect.fail(new HookObserverFailure())
        : scenario === 'timeout' || scenario === 'interrupted'
          ? blocked
          : scenario === 'defect'
            ? Effect.dieMessage('SECRET_WORKER_CAUSE')
            : Effect.void;

/**
 * Compose the real dispatcher over recording outbox, release policy, sink and flag adapters.
 *
 * @param probe - The scenario and the refs that observe adapter entry and acknowledged settlements.
 * @returns The dispatcher layer for one scenario.
 */
const workerLayer = ({ scenario, calls, settlements, blocked }: WorkerProbe) => {
    /** Observe actual adapter entry order independently of the tracing implementation. */
    const recordCall = (name: string) =>
        Ref.update(calls, /** Append the entered protocol phase without deduplication. */ (all) => [...all, name]);
    return HookDispatcherLive.pipe(
        Layer.provide(
            Layer.mergeAll(
                Layer.succeed(HookOutbox, {
                    /** Accept unused staging calls; this fixture starts with a predetermined lease. */
                    stage: () => Effect.void,
                    /** Supply an empty queue or selected attempt after recording claim admission. */
                    claim: () =>
                        recordCall('claim').pipe(
                            Effect.as(scenario === 'empty' ? undefined : claim(scenario === 'exhausted' ? 2 : 1))
                        ),
                    /** Observe lease settlement and optionally simulate a lost durable acknowledgement. */
                    settle: (leased, settlement) =>
                        Effect.gen(
                            /**
                             * Validate exact lease ownership before recording only acknowledged settlements.
                             *
                             * Failed acknowledgement must not appear in the successful settlement history.
                             */ function* () {
                                expect(leased).toEqual(claim(scenario === 'exhausted' ? 2 : 1));
                                yield* recordCall('settle');
                                if (scenario === 'settlement-failed')
                                    return yield* new HookOutboxFailure({ reason: 'lease-lost' });
                                yield* Ref.update(
                                    settlements,
                                    /** Preserve acknowledged settlements for comparison with worker outcomes. */ (
                                        all
                                    ) => [...all, settlement]
                                );
                            }
                        ),
                }),
                Layer.succeed(HookReleasePolicy, {
                    /** Model release denial or a blocked policy phase independently from observer delivery. */
                    authorize: () => recordCall('release').pipe(Effect.zipRight(releaseBehaviour(scenario, blocked))),
                }),
                Layer.succeed(HookSink, {
                    /** Inject the selected observer failure, defect or wait after recording delivery entry. */
                    deliver: () => recordCall('deliver').pipe(Effect.zipRight(deliverBehaviour(scenario, blocked))),
                }),
                Layer.succeed(Flags, {
                    /** Enable the worker except in the explicit disabled scenario. */
                    evaluate: (flag) =>
                        Effect.succeed({
                            flag: flag.key,
                            value: scenario !== 'disabled',
                            reason: 'TEST',
                            fallback: false,
                        }),
                })
            )
        )
    );
};

/**
 * Name the outcome a completed dispatch reports, before interruption or acknowledgement loss are considered.
 *
 * @param scenario - The outcome scenario under test.
 * @returns The expected dispatch outcome.
 */
const dispatchOutcome = (scenario: Scenario) =>
    scenario === 'exhausted' || scenario === 'denied' || scenario === 'release-timeout'
        ? 'dead-letter'
        : scenario === 'timeout' || scenario === 'defect'
          ? 'retry'
          : scenario;

/**
 * Assert the dispatch exit: interruption, lost acknowledgement or the scenario's settled outcome.
 *
 * @param scenario - The outcome scenario under test.
 * @param result - The exit of the dispatch fiber.
 */
const expectDispatchResult = (scenario: Scenario, result: Exit.Exit<unknown, unknown>) => {
    if (scenario === 'interrupted' || scenario === 'release-interrupted') {
        expect(Exit.isFailure(result) && Cause.isInterruptedOnly(result.cause)).toBe(true);
    } else if (scenario === 'settlement-failed') {
        expect(result).toEqual(Exit.fail(new HookOutboxFailure({ reason: 'lease-lost' })));
    } else {
        expect(result).toEqual(Exit.succeed(dispatchOutcome(scenario)));
    }
};

/**
 * Drive dispatch to completion, interruption or virtual timeout before flushing spans.
 *
 * @param scenario - The outcome scenario under test.
 * @param worker - The dispatcher layer composed for this scenario.
 * @param started - Completed when a blocked phase is entered.
 * @returns An effect that asserts the dispatch exit and flushes telemetry.
 */
const driveDispatch = (scenario: Scenario, worker: ReturnType<typeof workerLayer>, started: Deferred.Deferred<void>) =>
    Effect.gen(
        /**
         * Drive dispatch to completion, interruption or virtual timeout before flushing spans.
         *
         * Await actual phase entry before advancing time or interrupting, avoiding scheduler-dependent assertions.
         */ function* () {
            const dispatcher = Context.get(yield* Layer.build(worker), HookDispatcher);
            const handle = yield* dispatcher.register(declaration);
            if (scenario === 'unloaded') yield* handle.drain;
            const fiber = yield* Effect.fork(handle.dispatch);
            if (scenario === 'timeout' || scenario === 'release-timeout') {
                yield* Deferred.await(started);
                yield* TestClock.adjust(100);
            }
            const result =
                scenario === 'interrupted' || scenario === 'release-interrupted'
                    ? yield* Deferred.await(started).pipe(Effect.zipRight(Fiber.interrupt(fiber)))
                    : yield* Fiber.await(fiber);
            expectDispatchResult(scenario, result);
            yield* (yield* TelemetryControl).flush;
        }
    );

/**
 * List the settlements a scenario must acknowledge; refused, empty and unacknowledged work records none.
 *
 * @param scenario - The outcome scenario under test.
 * @returns The expected acknowledged settlements in order.
 */
const expectedSettlements = (scenario: Scenario): ReadonlyArray<object> => {
    if (['disabled', 'empty', 'unloaded', 'settlement-failed'].includes(scenario)) return [];
    if (['retry', 'timeout', 'interrupted', 'defect'].includes(scenario))
        return [{ state: 'retry', availableAt: scenario === 'timeout' ? 110 : 10 }];
    if (['denied', 'release-timeout', 'release-interrupted'].includes(scenario))
        return [{ state: 'dead-letter', reason: 'denied' }];
    if (scenario === 'exhausted') return [{ state: 'dead-letter', reason: 'exhausted' }];
    return [{ state: 'delivered' }];
};

/**
 * List the adapter phases a scenario must enter, in order.
 *
 * @param scenario - The outcome scenario under test.
 * @returns The expected protocol phase names.
 */
const expectedOrder = (scenario: Scenario) =>
    ['disabled', 'unloaded'].includes(scenario)
        ? []
        : scenario === 'empty'
          ? ['claim']
          : ['denied', 'release-timeout', 'release-interrupted'].includes(scenario)
            ? ['claim', 'release', 'settle']
            : ['claim', 'release', 'deliver', 'settle'];

/**
 * Read the outcome attribute of the first span with a phase code.
 *
 * @param spans - The emitted spans in completion order.
 * @param code - The phase code to locate; absent phases yield undefined.
 * @returns The span's outcome attribute, or undefined when the phase never ran.
 */
const phaseOutcome = (spans: ReadonlyArray<TelemetryRecord>, code: string) =>
    spans.find(/** Locate the phase span without assuming every scenario enters it. */ (entry) => entry.code === code)
        ?.attributes['eventiva.hook.outcome'];

/**
 * Name the claim span outcome, absent when the worker is disabled or unloaded.
 *
 * @param scenario - The outcome scenario under test.
 * @returns The expected claim outcome.
 */
const claimOutcome = (scenario: Scenario) =>
    ['disabled', 'unloaded'].includes(scenario) ? undefined : scenario === 'empty' ? 'empty' : 'claimed';

/**
 * Name the settlement span outcome, including a failed durable acknowledgement.
 *
 * @param scenario - The outcome scenario under test.
 * @returns The expected settlement outcome.
 */
const settleOutcome = (scenario: Scenario) =>
    ['disabled', 'unloaded', 'empty'].includes(scenario)
        ? undefined
        : scenario === 'settlement-failed'
          ? 'failed'
          : 'settled';

/**
 * Name the release span outcome, absent when admission or claiming short-circuits.
 *
 * @param scenario - The outcome scenario under test.
 * @returns The expected release outcome.
 */
const releaseOutcome = (scenario: Scenario) =>
    ['disabled', 'unloaded', 'empty'].includes(scenario)
        ? undefined
        : scenario === 'release-timeout'
          ? 'timeout'
          : scenario === 'release-interrupted'
            ? 'interrupted'
            : scenario === 'denied'
              ? 'failed'
              : 'succeeded';

/**
 * Name the delivery span outcome, present only when release allowed observer entry.
 *
 * @param scenario - The outcome scenario under test.
 * @returns The expected delivery outcome.
 */
const deliverOutcome = (scenario: Scenario) =>
    ['disabled', 'unloaded', 'empty', 'denied', 'release-timeout', 'release-interrupted'].includes(scenario)
        ? undefined
        : scenario === 'timeout'
          ? 'timeout'
          : scenario === 'interrupted'
            ? 'interrupted'
            : ['retry', 'exhausted', 'defect'].includes(scenario)
              ? 'failed'
              : 'succeeded';

/**
 * Assert every span shares the dispatch trace, parents to its root and carries only the bounded outcome attribute.
 *
 * @param spans - The emitted spans in completion order.
 * @param order - The adapter phases independently observed for this scenario.
 */
const expectSpanShape = (spans: ReadonlyArray<TelemetryRecord>, order: ReadonlyArray<string>) => {
    expect(spans.map(/** Compare emitted phase codes in completion order. */ (entry) => entry.code)).toEqual([
        ...order.map(
            /** Derive expected span codes from independently observed adapter calls. */ (name) => `hook.${name}`
        ),
        'hook.dispatch',
    ]);
    const root = spans.at(-1);
    for (const span of spans) {
        expect(span.signal).toBe('span');
        expect(span.traceId).toBe(root?.traceId);
        if (span !== root) expect(span.parentSpanId).toBe(root?.spanId);
        expect(Object.keys(span.attributes)).toEqual(['eventiva.hook.outcome']);
        expect(outcomes).toContain(span.attributes['eventiva.hook.outcome']);
    }
};

/**
 * Assert each phase span, the root span and any timed-out phase report the scenario's outcome.
 *
 * @param scenario - The outcome scenario under test.
 * @param spans - The emitted spans in completion order.
 */
const expectPhaseOutcomes = (scenario: Scenario, spans: ReadonlyArray<TelemetryRecord>) => {
    expect(phaseOutcome(spans, 'hook.claim')).toBe(claimOutcome(scenario));
    expect(phaseOutcome(spans, 'hook.release')).toBe(releaseOutcome(scenario));
    expect(phaseOutcome(spans, 'hook.deliver')).toBe(deliverOutcome(scenario));
    expect(phaseOutcome(spans, 'hook.settle')).toBe(settleOutcome(scenario));
    expect(spans.at(-1)?.attributes['eventiva.hook.outcome']).toBe(
        scenario === 'interrupted' || scenario === 'release-interrupted'
            ? 'interrupted'
            : scenario === 'settlement-failed'
              ? 'failed'
              : dispatchOutcome(scenario)
    );
    if (scenario === 'timeout' || scenario === 'release-timeout')
        expect(
            spans.find(
                /** Select the phase deliberately blocked for the virtual timeout measurement. */ (entry) =>
                    entry.code === (scenario === 'timeout' ? 'hook.deliver' : 'hook.release')
            )
        ).toMatchObject({ durationMs: 100, attributes: { 'eventiva.hook.outcome': 'timeout' } });
};

for (const scenario of scenarios) {
    it.scoped(
        `emits real bounded worker spans and preserves ${scenario} settlement`,
        /** Supply isolated scoped worker and telemetry state for this outcome scenario. */ () =>
            Effect.gen(
                /**
                 * Assert telemetry reflects real worker order without changing settlement or disclosing private data.
                 *
                 * Separate durable-protocol observations from emitted spans so telemetry cannot stand in for settlement
                 * proof.
                 */ function* () {
                    const records = yield* Ref.make<ReadonlyArray<TelemetryRecord>>([]);
                    const settlements = yield* Ref.make<ReadonlyArray<HookSettlement>>([]);
                    const calls = yield* Ref.make<ReadonlyArray<string>>([]);
                    const started = yield* Deferred.make<void>();
                    const telemetry = telemetryLayer({
                        messages,
                        attributes: { 'eventiva.hook.outcome': outcomes },
                    }).pipe(
                        Layer.provide(
                            Layer.succeed(TelemetrySink, {
                                /** Capture emitted records in arrival order for parentage and privacy assertions. */
                                write: (record) =>
                                    Ref.update(
                                        records,
                                        /** Retain every emitted record without rewriting its attributes. */ (all) => [
                                            ...all,
                                            record,
                                        ]
                                    ),
                                flush: Effect.void,
                            })
                        )
                    );
                    const blocked = Deferred.succeed(started, undefined).pipe(Effect.zipRight(Effect.never));
                    const worker = workerLayer({ scenario, calls, settlements, blocked });
                    yield* driveDispatch(scenario, worker, started).pipe(Effect.provide(telemetry));
                    expect(yield* Ref.get(settlements)).toEqual(expectedSettlements(scenario));
                    const spans = yield* Ref.get(records);
                    const order = yield* Ref.get(calls);
                    expect(order).toEqual(expectedOrder(scenario));
                    expectSpanShape(spans, order);
                    expectPhaseOutcomes(scenario, spans);
                    for (const canary of [
                        'SECRET_WORKER_CAUSE',
                        'private-module',
                        'private.record',
                        'private.notify',
                        'private.observe',
                        ...[1, 2, 3, 4, 5, 6].map(uuid),
                    ])
                        expect(JSON.stringify(spans)).not.toContain(canary);
                }
            )
    );
}
