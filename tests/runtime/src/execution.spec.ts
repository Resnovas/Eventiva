/**
 * @file tests/runtime/src/execution.spec.ts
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

import { type ActionSpec, define, type Risk, type SideEffect, RateLimits } from '@eventiva/contracts/action';
import { Authorizer, Caller, type CallerIdentity } from '@eventiva/contracts/caller';
import { FlagsSafeDefaults } from '@eventiva/contracts/flags';
import { SessionId, SubjectId, TenantId } from '@eventiva/contracts/ids';
import { TelemetrySink, TelemetrySinkFailure } from '@eventiva/contracts/observability';
import type { JsonValue } from '@eventiva/contracts/storage';
import { implement } from '@eventiva/runtime/action';
import { ActionHost, ActionHostLive } from '@eventiva/runtime/host';
import {
    type Approval,
    canonicalJson,
    ExecutionPolicy,
    type InvocationResult,
    type InvokeOptions,
} from '@eventiva/runtime/invocation';
import { telemetryLayer } from '@eventiva/runtime/telemetry';
import { makeTestOnlyHarness, testOnlyDigest } from '@eventiva/runtime/testing';
import { describe, expect, it } from '@effect/vitest';
import {
    Cause,
    Clock,
    Config,
    Context,
    Deferred,
    Effect,
    Either,
    Exit,
    Fiber,
    Layer,
    Option,
    Ref,
    Schema,
    TestClock,
} from 'effect';

it(
    'canonicalizes JSON without executing object or array getters or Proxy get traps',
    /**
     * Probe hostile accessors and malformed JSON without permitting user-code execution.
     *
     * Accessor canaries distinguish descriptor inspection from executing untrusted property access.
     */ () => {
        let reads = 0;
        /** Count forbidden getter/trap execution and expose a recognizable canary if called. */
        const getter = () => {
            reads += 1;
            return 'getter-secret';
        };
        const object = Object.defineProperty({}, 'secret', { enumerable: true, get: getter });
        const array = Object.defineProperty([0], '0', { enumerable: true, get: getter });
        const proxied = new Proxy({ value: 7 }, { get: getter });
        expect(canonicalJson(object)).toEqual(Either.left('non-json-input'));
        expect(canonicalJson(array)).toEqual(Either.left('non-json-input'));
        expect(canonicalJson(proxied)).toEqual(Either.right('{"value":7}'));
        expect(reads).toBe(0);
        const cyclic: Array<JsonValue> = [];
        cyclic.push(cyclic);
        for (const value of [undefined, new Date(0), Number.NaN, { nested: undefined }, cyclic, new Array<number>(1)])
            expect(canonicalJson(value)).toEqual(Either.left('non-json-input'));
        expect(canonicalJson({ z: [3, null, true], a: { b: 'x' } })).toEqual(
            Either.right('{"a":{"b":"x"},"z":[3,null,true]}')
        );
    }
);

/** Build distinct humans sharing tenant/session fixtures for approval-binding checks. */
const person = (id: string): CallerIdentity => ({
    subject: SubjectId.make(`0193a4f0-0000-7000-8000-${id.padStart(12, '0')}`),
    kind: 'human',
    tenant: TenantId.make('0193a4f0-0000-7000-8000-0000000000aa'),
    session: SessionId.make('0193a4f0-0000-7000-8000-0000000000bb'),
});
const human = person('1');
const approver = person('2');
const agent: CallerIdentity = { ...person('3'), kind: 'external-agent', onBehalfOf: human.subject };

/** Declare the handler's allowed failure channel separately from defects and interruption. */
class Rejected extends Schema.TaggedError<Rejected>()('Rejected', { reason: Schema.String }) {}

const Input = Schema.Struct({
    items: Schema.Array(Schema.String),
    amount: Schema.Number,
    behavior: Schema.optional(Schema.Literal('fail', 'defect', 'interrupt', 'outage', 'wait')),
});
const input = { items: ['ticket-a', 'ticket-b'], amount: 20 };
/** Create an action whose side-effect class and policy overrides select host controls. */
const spec = (
    sideEffect: SideEffect,
    extra: Partial<Pick<ActionSpec, 'risk' | 'approval' | 'sensitive' | 'offline'>> = {}
) =>
    define(`fixture.${sideEffect}`, {
        version: 2,
        description: `Representative ${sideEffect} fixture.`,
        input: Input,
        output: Schema.Struct({ count: Schema.Number }),
        error: Rejected,
        permission: `fixture.${sideEffect}`,
        sideEffect,
        rateLimit: RateLimits.write,
        offline: 'queued',
        ...extra,
    });

type Harness = Effect.Effect.Success<ReturnType<typeof makeTestOnlyHarness>>;
type FixtureSpec = ReturnType<typeof spec>;

/** Count handler entries even when their transaction later rolls back. */
const increment = (n: number) => n + 1;

/** Register controllable handlers on a volatile integrity harness, not a durable adapter. */
const setup = (
    specs: ReadonlyArray<FixtureSpec> = [spec('read'), spec('write'), spec('external')],
    /** Observe policy intent without replacing the fixture's fresh live requirements. */
    inspectIntent?: (intent: InvokeOptions) => Effect.Effect<void>
) =>
    Effect.gen(
        /**
         * Allocate isolated ledger state and expose caller-bound execute/invoke entry points.
         *
         * All observable writes use one harness ledger so rollback and visibility share a transaction boundary.
         */ function* () {
            const h = yield* makeTestOnlyHarness(human);
            const calls = yield* Ref.make(0);
            const entered = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const context = yield* Layer.build(
                ActionHostLive.pipe(
                    Layer.provide(
                        Layer.succeed(ExecutionPolicy, {
                            /** Expose the adapter view before reading current requirements, including after waits and replay. */
                            inspect: (_caller, _spec, _input, intent) =>
                                (inspectIntent?.(intent) ?? Effect.void).pipe(Effect.zipRight(Ref.get(h.policy))),
                        })
                    ),
                    Layer.provide(h.TestOnly),
                    Layer.provide(FlagsSafeDefaults)
                )
            );
            const host = Context.get(context, ActionHost);
            yield* host.register({
                manifest: {
                    format: 1,
                    id: 'fixtures',
                    version: '1.0.0',
                    description: 'Test fixtures.',
                    actions: specs.map(
                        /** Declare exactly the actions implemented by this fixture. */ (action) => action.name
                    ),
                    flags: [],
                },
                actions: specs.map(
                    /** Bind each policy variant to controllable transactional behavior. */ (action) =>
                        implement(
                            action,
                            /** Accept decoded input and defer mutation/failure injection to execution. */ (decoded) =>
                                Effect.gen(
                                    /**
                                     * Stage representative writes before injecting a requested failure or wait.
                                     *
                                     * Stage before failing so rollback proves more than rejection before work began.
                                     */ function* () {
                                        yield* Ref.update(calls, increment);
                                        if (action.sideEffect !== 'read') {
                                            yield* h.ledger.stage('domain', decoded);
                                            yield* h.ledger.stage('history', {
                                                action: action.name,
                                                transition: 'committed',
                                            });
                                            if (action.sideEffect === 'external')
                                                yield* h.ledger.stage('outbox', { command: decoded });
                                        }
                                        if (decoded.behavior === 'wait') {
                                            yield* Deferred.succeed(entered, undefined);
                                            yield* Deferred.await(release);
                                        }
                                        if (decoded.behavior === 'fail')
                                            return yield* new Rejected({ reason: 'fixture-failure' });
                                        if (decoded.behavior === 'defect')
                                            return yield* Effect.dieMessage('fixture-defect');
                                        if (decoded.behavior === 'interrupt') return yield* Effect.interrupt;
                                        if (decoded.behavior === 'outage') yield* Ref.set(h.auditOnline, false);
                                        return { count: decoded.items.length };
                                    }
                                )
                        )
                ),
            });
            /** Present a fixed human while allowing the resolver fixture to refresh live identity. */
            const execute = (
                action: string,
                value: JsonValue = input,
                options: InvokeOptions = { idempotencyKey: 'key' }
            ) => host.execute(action, value, options).pipe(Effect.provideService(Caller, human));
            /** Use the output-only projection with the same caller and default mutation key as execute. */
            const invoke = (
                action: string,
                value: JsonValue = input,
                options: InvokeOptions = { idempotencyKey: 'key' }
            ) => host.invoke(action, value, options).pipe(Effect.provideService(Caller, human));
            return { h, calls, entered, release, execute, invoke };
        }
    );

/** Seed a human confirmation for current resolved authority and input, with negative-case overrides. */
const approve = (h: Harness, action = 'fixture.write', value: unknown = input, patch: Partial<Approval> = {}) =>
    Effect.gen(
        /**
         * Derive exact approval binding and lifetime from the current identity and test clock.
         *
         * Overrides apply last so invalid cases can isolate a single approval constraint.
         */ function* () {
            const now = yield* Clock.currentTimeMillis;
            const caller = yield* Ref.get(h.identity);
            const canonical = canonicalJson(value);
            expect(Either.isRight(canonical)).toBe(true);
            const approval: Approval = {
                principal: caller.subject,
                tenant: caller.tenant,
                action,
                version: 2,
                inputHash: testOnlyDigest(
                    Either.getOrElse(
                        canonical,
                        /** Distinguish malformed fixture input from canonical JSON. */ () => '<invalid-fixture>'
                    )
                ),
                limits: { amount: 20, count: 2 },
                approver,
                issuedAt: now,
                expiresAt: now + 10_000,
                stepUp: true,
                ...patch,
            };
            yield* Ref.set(h.approvals, new Map([['approval', approval]]));
        }
    );

/** Extract typed failure only; successful and defect-only exits have no typed error here. */
const failure = (result: InvocationResult) =>
    Exit.isFailure(result.result) ? Option.getOrUndefined(Cause.failureOption(result.result.cause)) : undefined;
/**
 * Require both denial accounting and a typed reason, not merely an unsuccessful handler exit.
 *
 * A failed handler is not a preflight denial; require accounting and the bounded reason to agree.
 */
const denied = (result: InvocationResult, reason: string) => {
    expect(result.receipt.outcome).toBe('denied');
    expect(failure(result)).toMatchObject({ reason });
};

describe(
    'A1: transaction integrity through ActionHost',
    /**
     * Register host transaction, replay and rollback cases.
     *
     * Apply the same failure matrix to writes and external intents so outbox staging cannot escape rollback coverage.
     */ () => {
        for (const sideEffect of ['write', 'external'] as const) {
            it.scoped(
                `commits ${sideEffect} state/history/outbox/receipt/dedup once under concurrent replay`,
                /** Submit concurrent identical mutations against one scoped host. */ () =>
                    Effect.gen(
                        /**
                         * Require one committed execution but a distinct receipt for every request.
                         *
                         * Only domain work is deduplicated; every concurrent caller still receives a receipt.
                         */ function* () {
                            const t = yield* setup();
                            const results = yield* Effect.all(
                                Array.from(
                                    { length: 12 },
                                    /** Submit identical intent without waiting for earlier requests. */ () =>
                                        t.execute(`fixture.${sideEffect}`)
                                ),
                                { concurrency: 'unbounded' }
                            );
                            expect(
                                results.every(
                                    /** Require original and replay requests alike to succeed. */ (result) =>
                                        Exit.isSuccess(result.result)
                                )
                            ).toBe(true);
                            expect(
                                results.filter(
                                    /** Identify the sole request that actually committed work. */ (result) =>
                                        !result.replayed
                                )
                            ).toHaveLength(1);
                            expect(yield* Ref.get(t.calls)).toBe(1);
                            const state = yield* Ref.get(t.h.state);
                            expect(state.domain).toEqual([input]);
                            expect(state.history).toHaveLength(1);
                            expect(state.outbox).toHaveLength(sideEffect === 'external' ? 1 : 0);
                            expect(state.dedup.size).toBe(1);
                            expect(state.receipts).toHaveLength(12);
                            expect(
                                new Set(
                                    state.receipts.map(
                                        /** Compare request identities independently of shared domain work. */ (
                                            receipt
                                        ) => receipt.id
                                    )
                                ).size
                            ).toBe(12);
                            for (const result of results) expect(state.receipts).toContainEqual(result.receipt);
                        }
                    )
            );

            for (const behavior of ['fail', 'defect', 'interrupt'] as const) {
                it.scoped(
                    `rolls back ${sideEffect} staged writes and dedup on handler ${behavior}`,
                    /** Exercise rollback for the selected handler failure channel. */ () =>
                        Effect.gen(
                            /**
                             * Require failure to discard staged work without consuming the mutation key.
                             *
                             * A failed key was not consumed, so a corrected attempt may succeed.
                             */ function* () {
                                const t = yield* setup();
                                const result = yield* t.execute(`fixture.${sideEffect}`, { ...input, behavior });
                                expect(result.receipt.outcome).toBe(
                                    behavior === 'fail' ? 'failed' : behavior === 'interrupt' ? 'interrupted' : 'defect'
                                );
                                const state = yield* Ref.get(t.h.state);
                                expect(state.domain).toEqual([]);
                                expect(state.history).toEqual([]);
                                expect(state.outbox).toEqual([]);
                                expect(state.dedup.size).toBe(0);
                                expect(state.receipts).toEqual([result.receipt]);
                                expect(Exit.isSuccess((yield* t.execute(`fixture.${sideEffect}`)).result)).toBe(true);
                            }
                        )
                );
            }
        }

        it.scoped(
            'keeps staged writes invisible until commit, including an external outbox command',
            /** Pause a mutation between staging and commit. */ () =>
                Effect.gen(
                    /**
                     * Inspect committed state during the wait, then require publication after release.
                     *
                     * The entry barrier proves staging occurred before inspecting visibility.
                     */ function* () {
                        const t = yield* setup();
                        const pending = yield* t
                            .execute('fixture.external', { ...input, behavior: 'wait' })
                            .pipe(Effect.fork);
                        yield* Deferred.await(t.entered);
                        expect(yield* Ref.get(t.h.state)).toMatchObject({
                            domain: [],
                            history: [],
                            outbox: [],
                            receipts: [],
                        });
                        yield* Deferred.succeed(t.release, undefined);
                        expect(Exit.isSuccess((yield* Fiber.join(pending)).result)).toBe(true);
                        expect((yield* Ref.get(t.h.state)).outbox).toHaveLength(1);
                    }
                )
        );

        it.scoped(
            'rolls back an interrupted in-flight transaction and releases the key lock',
            /** Interrupt only after the handler has staged work. */ () =>
                Effect.gen(
                    /**
                     * Require rollback and key-lock cleanup to allow a corrected same-key attempt.
                     *
                     * Await entry so cancellation exercises transaction cleanup, not merely preflight interruption.
                     */ function* () {
                        const t = yield* setup();
                        const pending = yield* t
                            .execute('fixture.external', { ...input, behavior: 'wait' })
                            .pipe(Effect.fork);
                        yield* Deferred.await(t.entered);
                        yield* Fiber.interrupt(pending);
                        const state = yield* Ref.get(t.h.state);
                        expect(state.domain).toEqual([]);
                        expect(state.history).toEqual([]);
                        expect(state.outbox).toEqual([]);
                        expect(state.dedup.size).toBe(0);
                        expect(
                            state.receipts.map(
                                /** Compare interruption accounting independently of generated receipt IDs. */ (
                                    receipt
                                ) => receipt.outcome
                            )
                        ).toEqual(['interrupted']);
                        expect(Exit.isSuccess((yield* t.execute('fixture.external')).result)).toBe(true);
                    }
                )
        );

        it.scoped(
            'rejects changed input under a committed key without rerunning the handler',
            /** Reuse a committed key with changed batch content. */ () =>
                Effect.gen(
                    /**
                     * Require conflict rather than executing substituted intent or overwriting committed state.
                     *
                     * Change batch membership after a real commit; a missing-key refusal would not exercise
                     * deduplication.
                     */ function* () {
                        const t = yield* setup();
                        yield* t.execute('fixture.write');
                        denied(
                            yield* t.execute('fixture.write', { ...input, items: ['ticket-c'] }),
                            'idempotency-conflict'
                        );
                        expect(yield* Ref.get(t.calls)).toBe(1);
                        expect((yield* Ref.get(t.h.state)).domain).toEqual([input]);
                    }
                )
        );

        it.scoped(
            'requires a mutation key but not a read key, and invoke projects execute results',
            /** Compare read and mutation requirements through both host entry points. */ () =>
                Effect.gen(
                    /**
                     * Require mutation keys while allowing unkeyed reads and output-only invocation.
                     *
                     * Invocation accounting includes the refused mutation, not just the two successful results.
                     */ function* () {
                        const t = yield* setup();
                        denied(yield* t.execute('fixture.write', input, {}), 'idempotency-key-required');
                        expect(yield* t.invoke('fixture.read', input, {})).toEqual({ count: 2 });
                        expect(yield* t.invoke('fixture.write')).toEqual({ count: 2 });
                        expect((yield* Ref.get(t.h.state)).receipts).toHaveLength(3);
                    }
                )
        );
    }
);

/** One trusted adapter the isolation cases deliberately corrupt. */
type IsolationAdapter = 'control' | 'authorizer' | 'policy';

/** Build the nested transformed financial target schema; the wire amount is a string the schema decodes to a number. */
const isolationTargetSchema = () =>
    Schema.Struct({
        targets: Schema.Array(
            Schema.Struct({
                amount: Schema.NumberFromString,
                items: Schema.Array(Schema.Struct({ id: Schema.String })),
            })
        ),
    });
/** The decoded isolation target. */
type IsolationTarget = Schema.Schema.Type<ReturnType<typeof isolationTargetSchema>>;

/** Declare the exact financial target binding action over one case's target schema. */
const isolationAction = (Target: ReturnType<typeof isolationTargetSchema>) =>
    define('fixture.write', {
        version: 2,
        description: 'Test exact financial target binding without a payment provider.',
        input: Target,
        output: Target,
        permission: 'fixture.write',
        sideEffect: 'write',
        rateLimit: RateLimits.write,
        offline: 'online-only',
        risk: 'financial',
    });

/** Retain or corrupt a typed decoded target seen by one adapter. */
type Observe = <Value>(value: Value, selected: boolean) => Effect.Effect<void>;

/**
 * Corrupt both nested objects and array membership without a compile-time mutable cast.
 *
 * Deliberately model a broken trusted adapter, not a real authorization implementation.
 */
const corruptTarget = (value: IsolationTarget) => {
    for (const target of value.targets) {
        Object.defineProperty(target, 'amount', { value: 999, configurable: true });
        for (const item of target.items)
            Object.defineProperty(item, 'id', { value: 'substituted', configurable: true });
        Object.defineProperty(target.items, '2', {
            value: { id: 'extra' },
            configurable: true,
        });
    }
};

/**
 * Build a host whose authorizer and policy expose their admitted input to the observer before delegating to the harness.
 *
 * @param h - The test-only harness.
 * @param action - The financial target binding action.
 * @param observe - Records, retains or corrupts what one adapter sees.
 * @param adapter - Which adapter the case corrupts.
 * @returns An effect producing the registered host and its handler entry count.
 */
const isolationHost = (
    h: Harness,
    action: ReturnType<typeof isolationAction>,
    observe: Observe,
    adapter: IsolationAdapter
) =>
    Effect.gen(
        /** Register a handler that stages and returns exactly the decoded target it receives. */ function* () {
            const services = yield* Layer.build(h.TestOnly);
            const authorizer = Context.get(services, Authorizer);
            const policy = Context.get(services, ExecutionPolicy);
            const context = yield* Layer.build(
                ActionHostLive.pipe(
                    Layer.provide(
                        Layer.succeed(Authorizer, {
                            ...authorizer,
                            /** Delegate actual permission after exposing only this callback's input to corruption. */
                            check: (caller, actionSpec, value) =>
                                observe(value, adapter === 'authorizer').pipe(
                                    Effect.zipRight(authorizer.check(caller, actionSpec, value))
                                ),
                        })
                    ),
                    Layer.provide(
                        Layer.succeed(ExecutionPolicy, {
                            /** Return existing live fixture policy after the deliberate target-substitution attempt. */
                            inspect: (caller, actionSpec, value, intent) =>
                                observe(value, adapter === 'policy').pipe(
                                    Effect.zipRight(policy.inspect(caller, actionSpec, value, intent))
                                ),
                        })
                    ),
                    Layer.provide(h.TestOnly),
                    Layer.provide(FlagsSafeDefaults)
                )
            );
            const host = Context.get(context, ActionHost);
            const calls = yield* Ref.make(0);
            yield* host.register({
                manifest: {
                    format: 1,
                    id: 'binding',
                    version: '1.0.0',
                    description: 'Volatile binding fixture.',
                    actions: [action.name],
                    flags: [],
                },
                actions: [
                    implement(
                        action,
                        /** Stage and return exactly the decoded target that the handler actually receives. */ (
                            value
                        ) =>
                            Effect.gen(
                                /**
                                 * Count real work separately from receipts and replay release.
                                 *
                                 * Stage the actual handler argument so substitution cannot hide behind an unrelated
                                 * success value.
                                 */ function* () {
                                    yield* Ref.update(
                                        calls,
                                        /** Count only handler entry, never replay. */ (count) => count + 1
                                    );
                                    yield* h.ledger.stage('domain', value);
                                    return value;
                                }
                            )
                    ),
                ],
            });
            return { host, calls };
        }
    );

/**
 * Seed fixed approval bytes and observers, then build the corrupting host for one adapter and timing.
 *
 * @param adapter - Which adapter the case corrupts.
 * @param late - Whether corruption waits for a retained reference instead of happening immediately.
 * @returns An effect producing the case fixture.
 */
const isolationSetup = (adapter: IsolationAdapter, late: boolean) =>
    Effect.gen(
        /**
         * Exercise the public host with independently fixed approval bytes and a deterministic transaction barrier.
         *
         * The wire amount is a string; each observer must still receive the schema's decoded number.
         */ function* () {
            const Target = isolationTargetSchema();
            const wire = {
                targets: [{ amount: '20', items: [{ id: 'ticket-a' }, { id: 'ticket-b' }] }],
            };
            const admitted = {
                targets: [{ amount: 20, items: [{ id: 'ticket-a' }, { id: 'ticket-b' }] }],
            };
            const expectedHash = testOnlyDigest(
                '{"targets":[{"amount":"20","items":[{"id":"ticket-a"},{"id":"ticket-b"}]}]}'
            );
            const action = isolationAction(Target);
            const h = yield* makeTestOnlyHarness(agent);
            yield* Ref.update(
                h.policy,
                /** Keep the deliberately corrupting fixture's claimed bound fixed at twenty. */ (p) => ({
                    ...p,
                    bounds: { amount: 20 },
                })
            );
            yield* approve(h, action.name, wire, { inputHash: expectedHash, limits: { amount: 20 } });
            const retained = yield* Ref.make<Option.Option<IsolationTarget>>(Option.none());
            const observations = yield* Ref.make<ReadonlyArray<IsolationTarget>>([]);
            /** Retain only this action's typed decoded target and optionally corrupt it before returning. */
            const observe: Observe = (value, selected) =>
                Effect.gen(
                    /**
                     * Record an independent value copy so later retained-reference writes cannot rewrite evidence.
                     *
                     * Preserve entry-state evidence before retaining or corrupting the adapter's view.
                     */ function* () {
                        if (Schema.is(Target)(value)) {
                            yield* Ref.update(
                                observations,
                                /** Preserve each observer's entry state as decoded data. */ (seen) => [
                                    ...seen,
                                    Schema.decodeSync(Schema.parseJson(Target))(
                                        Schema.encodeSync(Schema.parseJson(Target))(value)
                                    ),
                                ]
                            );
                            if (selected) {
                                yield* Ref.set(retained, Option.some(value));
                                if (!late) corruptTarget(value);
                            }
                        }
                    }
                );
            const { host, calls } = yield* isolationHost(h, action, observe, adapter);
            /** Execute with fixed approval and a case-local independent idempotency key. */
            const execute = (value = wire) =>
                host
                    .execute(action.name, value, {
                        idempotencyKey: `${adapter}-${late}`,
                        approvalId: 'approval',
                    })
                    .pipe(Effect.provideService(Caller, agent));
            return { h, wire, admitted, expectedHash, retained, observations, calls, execute };
        }
    );

/**
 * Run the original and replayed execution, corrupting a retained reference mid-admission when late, then prove substitution is denied.
 *
 * @param f - The case fixture.
 * @param late - Whether corruption waits for a retained reference instead of happening immediately.
 * @returns An effect running the assertions.
 */
const isolationRuns = (f: Effect.Effect.Success<ReturnType<typeof isolationSetup>>, late: boolean) =>
    Effect.gen(
        /**
         * Approval, hash, handler and domain state stay tied to the original asymmetric target.
         *
         * Also mutate caller-owned arrays while preparation is suspended in transaction admission.
         */ function* () {
            const { h, wire, admitted, expectedHash, retained, observations, calls, execute } = f;
            for (const replay of [false, true]) {
                const entered = yield* Deferred.make<void>();
                const release = yield* Deferred.make<void>();
                if (late)
                    yield* Ref.set(
                        h.beforeIntegrity,
                        Deferred.succeed(entered, undefined).pipe(Effect.zipRight(Deferred.await(release)))
                    );
                const pending = yield* execute().pipe(Effect.fork);
                if (late) {
                    yield* Deferred.await(entered);
                    const reference = yield* Ref.get(retained);
                    if (Option.isSome(reference)) corruptTarget(reference.value);
                    wire.targets[0]?.items.push({ id: 'caller-extra' });
                    yield* Deferred.succeed(release, undefined);
                }
                const result = yield* Fiber.join(pending);
                expect(result.result).toEqual(
                    Exit.succeed({
                        targets: [{ amount: '20', items: [{ id: 'ticket-a' }, { id: 'ticket-b' }] }],
                    })
                );
                expect(result.receipt.inputHash).toBe(expectedHash);
                expect(result.replayed).toBe(replay);
                expect((yield* Ref.get(h.state)).domain).toEqual([admitted]);
                expect(yield* Ref.get(calls)).toBe(1);
                wire.targets[0]?.items.splice(2);
            }
            const seen = yield* Ref.get(observations);
            expect(seen.length).toBeGreaterThan(0);
            for (const value of seen) expect(value).toEqual(admitted);
            yield* Ref.set(h.beforeIntegrity, Effect.void);
            denied(
                yield* execute({
                    targets: [{ amount: '999', items: [{ id: 'ticket-a' }, { id: 'ticket-b' }] }],
                }),
                'approval-binding'
            );
            expect(yield* Ref.get(calls)).toBe(1);
        }
    );

describe(
    'A1/A2: admitted input isolation',
    /**
     * Register corrupting trusted-adapter controls, not external exploit scenarios.
     *
     * Cross immediate and retained-reference corruption with independent adapters; either may expose a shared snapshot.
     */ () => {
        for (const adapter of ['control', 'authorizer', 'policy'] as const) {
            for (const late of [false, true]) {
                it.scoped(
                    `binds nested transformed input through ${adapter} ${late ? 'retained-reference wait' : 'immediate mutation'} and replay`,
                    /** Keep approval, hash, handler and volatile domain state tied to the original asymmetric target. */ () =>
                        isolationSetup(adapter, late).pipe(
                            Effect.flatMap(
                                /** Drive the original and replayed execution. */ (f) => isolationRuns(f, late)
                            )
                        )
                );
            }
        }
    }
);

/**
 * Register invalid approval, bounded batch and exact-approval cases.
 *
 * Vary one authority constraint at a time; equal batch totals must not substitute for exact approved intent.
 */
const registerApprovalBindingCases = (): void => {
    const invalidApprovals: ReadonlyArray<readonly [string, Partial<Approval>, string]> = [
        ['agent self approval', { approver: agent }, 'human-approval-required'],
        ['human sharing the agent subject', { approver: { ...agent, kind: 'human' } }, 'human-approval-required'],
        ['wrong principal', { principal: human.subject }, 'approval-binding'],
        ['wrong tenant', { tenant: 'other-tenant' }, 'approval-binding'],
        [
            'wrong approver tenant',
            { approver: { ...approver, tenant: TenantId.make('0193a4f0-0000-7000-8000-0000000000cc') } },
            'approval-binding',
        ],
        ['wrong action', { action: 'fixture.external' }, 'approval-binding'],
        ['stale action version', { version: 1 }, 'approval-binding'],
        ['wrong hash', { inputHash: 'not-the-input' }, 'approval-binding'],
        ['expired', { expiresAt: 0 }, 'approval-expired'],
        ['future issuance', { issuedAt: 10_000 }, 'approval-expired'],
        ['invalid lifetime', { issuedAt: 0, expiresAt: 0 }, 'approval-expired'],
        ['nonfinite expiry', { expiresAt: Infinity }, 'approval-expired'],
        ['nonfinite issuance', { issuedAt: NaN }, 'approval-expired'],
    ];
    for (const [name, patch, reason] of invalidApprovals) {
        it.scoped(
            `denies ${name} before handler execution`,
            /** Isolate one invalid confirmation constraint. */ () =>
                Effect.gen(
                    /**
                     * Require a denial receipt without handler entry for invalid human approval.
                     *
                     * A genuine agent invocation forces confirmation validation rather than routine-human bypass.
                     */ function* () {
                        const t = yield* setup();
                        yield* Ref.set(t.h.identity, agent);
                        yield* approve(t.h, 'fixture.write', input, patch);
                        denied(
                            yield* t.execute('fixture.write', input, { idempotencyKey: 'key', approvalId: 'approval' }),
                            reason
                        );
                        expect(yield* Ref.get(t.calls)).toBe(0);
                        expect((yield* Ref.get(t.h.state)).receipts).toHaveLength(1);
                    }
                )
        );
    }

    it.scoped(
        'binds the exact batch, not just equal count and aggregate amount',
        /** Present approval for a different batch with equal aggregate limits. */ () =>
            Effect.gen(
                /**
                 * Require canonical payload binding to reject substituted batch members.
                 *
                 * Keep count and amount unchanged so only canonical content binding can catch the substitution.
                 */ function* () {
                    const t = yield* setup();
                    yield* Ref.set(t.h.identity, agent);
                    yield* approve(t.h);
                    denied(
                        yield* t.execute(
                            'fixture.write',
                            { ...input, items: ['ticket-a', 'ticket-c'] },
                            { idempotencyKey: 'key', approvalId: 'approval' }
                        ),
                        'approval-binding'
                    );
                    expect(yield* Ref.get(t.calls)).toBe(0);
                }
            )
    );

    for (const bounds of [
        { amount: 21 },
        { count: 3 },
        { missing: 1 },
        { amount: -1 },
        { amount: Infinity },
        { amount: NaN },
    ]) {
        it.scoped(
            `rejects invalid or exceeded live approval bounds ${JSON.stringify(bounds)}`,
            /** Apply one invalid or over-limit live bound to approved agent work. */ () =>
                Effect.gen(
                    /**
                     * Require valid bounded authority before the agent handler may execute.
                     *
                     * Supply otherwise valid confirmation to isolate live policy bounds from missing approval.
                     */ function* () {
                        const t = yield* setup();
                        yield* Ref.set(t.h.identity, agent);
                        yield* Ref.update(
                            t.h.policy,
                            /** Replace only the bounds under test, preserving other policy controls. */ (p) => ({
                                ...p,
                                bounds,
                            })
                        );
                        yield* approve(t.h);
                        denied(
                            yield* t.execute('fixture.write', input, { idempotencyKey: 'key', approvalId: 'approval' }),
                            'approval-limit'
                        );
                        expect(yield* Ref.get(t.calls)).toBe(0);
                    }
                )
        );
    }
};

/** Register risk, confirmation-mode and approval replay cases. */
const registerRiskAndReplayCases = (): void => {
    it.scoped(
        'permits routine human writes and a bounded preauthorized agent but not an unapproved agent',
        /** Compare routine human, preauthorized-agent and explicitly approved mutation paths. */ () =>
            Effect.gen(
                /**
                 * Require agent authority to come from bounded preauthorization or a bound human confirmation.
                 *
                 * Keep routine intent constant while changing only the source of authority.
                 */ function* () {
                    const t = yield* setup();
                    expect(Exit.isSuccess((yield* t.execute('fixture.write')).result)).toBe(true);
                    yield* Ref.set(t.h.identity, agent);
                    denied(yield* t.execute('fixture.write'), 'approval-required');
                    yield* Ref.update(
                        t.h.policy,
                        /** Grant routine-only preauthorization with concrete count and amount limits. */ (p) => ({
                            ...p,
                            routinePreauthorized: true,
                            bounds: { amount: 20, count: 2 },
                        })
                    );
                    expect(Exit.isSuccess((yield* t.execute('fixture.write')).result)).toBe(true);
                    yield* Ref.update(
                        t.h.policy,
                        /** Remove preauthorization before testing the independent approval path. */ (p) => ({
                            ...p,
                            routinePreauthorized: false,
                        })
                    );
                    yield* approve(t.h);
                    expect(
                        Exit.isSuccess(
                            (yield* t.execute('fixture.write', input, {
                                idempotencyKey: 'approved',
                                approvalId: 'approval',
                            })).result
                        )
                    ).toBe(true);
                }
            )
    );

    for (const risk of [
        'irreversible',
        'financial',
        'permission',
        'capacity',
        'stock',
        'live-production',
    ] as const satisfies ReadonlyArray<Risk>) {
        it.scoped(
            `never lowers the ${risk} approval floor for a preauthorized agent`,
            /** Combine routine preauthorization with a higher-risk action. */ () =>
                Effect.gen(
                    /**
                     * Require explicit confirmation despite routine preauthorization for the selected risk.
                     *
                     * The confirmed retry keeps the same risk and preauthorization, ruling out blanket risk refusal.
                     */ function* () {
                        const t = yield* setup([spec('write', { risk })]);
                        yield* Ref.set(t.h.identity, agent);
                        yield* Ref.update(
                            t.h.policy,
                            /** Enable routine preauthorization without changing the action's risk floor. */ (p) => ({
                                ...p,
                                routinePreauthorized: true,
                            })
                        );
                        const options = { idempotencyKey: 'key', deadline: 10_000 };
                        denied(yield* t.execute('fixture.write', input, options), 'approval-required');
                        yield* approve(t.h);
                        expect(
                            Exit.isSuccess(
                                (yield* t.execute('fixture.write', input, { ...options, approvalId: 'approval' }))
                                    .result
                            )
                        ).toBe(true);
                    }
                )
        );
    }

    for (const approval of ['confirm', 'always'] as const) {
        it.scoped(
            `honors specification approval ${approval} even for a routine human action`,
            /** Exercise explicit specification approval with a human caller. */ () =>
                Effect.gen(
                    /**
                     * Require confirmation even though routine human mutations otherwise need none.
                     *
                     * Follow denial with a confirmed success to rule out unconditional rejection of the specification.
                     */ function* () {
                        const t = yield* setup([spec('write', { approval })]);
                        denied(yield* t.execute('fixture.write'), 'approval-required');
                        yield* approve(t.h);
                        expect(
                            Exit.isSuccess(
                                (yield* t.execute('fixture.write', input, {
                                    idempotencyKey: 'key',
                                    approvalId: 'approval',
                                })).result
                            )
                        ).toBe(true);
                    }
                )
        );
    }
};

/** Register refreshed identity, permission, target and approval authority cases. */
const registerRefreshedAuthorityCases = (): void => {
    it.scoped(
        'raises tenant policy and step-up requirements on replay',
        /** Tighten live policy after committing a mutation. */ () =>
            Effect.gen(
                /**
                 * Require replay to satisfy new approval and step-up without repeating domain work.
                 *
                 * Cached success is not cached authority; current policy still controls release of replay results.
                 */ function* () {
                    const t = yield* setup();
                    yield* t.execute('fixture.write');
                    yield* Ref.update(
                        t.h.policy,
                        /** Raise approval and step-up while retaining all other policy fields. */ (p) => ({
                            ...p,
                            approval: 'always' as const,
                            stepUp: true,
                        })
                    );
                    denied(yield* t.execute('fixture.write'), 'approval-required');
                    yield* approve(t.h, 'fixture.write', input, { stepUp: false });
                    denied(
                        yield* t.execute('fixture.write', input, { idempotencyKey: 'key', approvalId: 'approval' }),
                        'step-up-required'
                    );
                    yield* approve(t.h);
                    expect(
                        (yield* t.execute('fixture.write', input, { idempotencyKey: 'key', approvalId: 'approval' }))
                            .replayed
                    ).toBe(true);
                    expect(yield* Ref.get(t.calls)).toBe(1);
                }
            )
    );

    it.scoped(
        'expires an approval on replay at the exact expiry boundary',
        /** Advance time to the confirmation's exclusive expiry boundary. */ () =>
            Effect.gen(
                /**
                 * Require previously authorized replay to fail after approval expiry.
                 *
                 * The fixture expires at now + 10,000; equality must deny even a previously committed key.
                 */ function* () {
                    const t = yield* setup();
                    yield* Ref.set(t.h.identity, agent);
                    yield* approve(t.h);
                    const options = { idempotencyKey: 'key', approvalId: 'approval' };
                    expect(Exit.isSuccess((yield* t.execute('fixture.write', input, options)).result)).toBe(true);
                    yield* TestClock.adjust(10_000);
                    denied(yield* t.execute('fixture.write', input, options), 'approval-expired');
                    expect(yield* Ref.get(t.calls)).toBe(1);
                }
            )
    );

    it.scoped(
        'applies the same routine mutation approval control to a first-party agent',
        /** Resolve the presented caller to a first-party agent for mutation checks. */ () =>
            Effect.gen(
                /**
                 * Require independent human confirmation even for platform-owned agents.
                 *
                 * Change only agent kind, then prove the same operation succeeds with independent confirmation.
                 */ function* () {
                    const t = yield* setup();
                    yield* Ref.set(t.h.identity, { ...agent, kind: 'first-party-agent' as const });
                    denied(yield* t.execute('fixture.external'), 'approval-required');
                    yield* approve(t.h, 'fixture.external');
                    expect(
                        Exit.isSuccess(
                            (yield* t.execute('fixture.external', input, {
                                idempotencyKey: 'key',
                                approvalId: 'approval',
                            })).result
                        )
                    ).toBe(true);
                }
            )
    );

    for (const revoked of ['identity', 'permission', 'target', 'approval'] as const) {
        it.scoped(
            `denies committed replays after ${revoked} revocation`,
            /** Revoke one live authority source after an approved commit. */ () =>
                Effect.gen(
                    /**
                     * Require replay denial and fresh accounting without another handler entry.
                     *
                     * Establish a committed result before revocation to isolate release-time reauthorization.
                     */ function* () {
                        const t = yield* setup();
                        yield* Ref.set(t.h.identity, agent);
                        yield* approve(t.h);
                        const options = { idempotencyKey: 'key', approvalId: 'approval' };
                        yield* t.execute('fixture.write', input, options);
                        if (revoked === 'identity') yield* Ref.set(t.h.identityActive, false);
                        if (revoked === 'permission') yield* Ref.set(t.h.authorization, { invoke: false, input: true });
                        if (revoked === 'target') yield* Ref.set(t.h.authorization, { invoke: true, input: false });
                        if (revoked === 'approval') yield* Ref.set(t.h.approvals, new Map());
                        const result = yield* t.execute('fixture.write', input, options);
                        expect(result.receipt.outcome).toBe('denied');
                        expect(result.replayed).toBe(false);
                        expect(yield* Ref.get(t.calls)).toBe(1);
                        expect((yield* Ref.get(t.h.state)).receipts).toHaveLength(2);
                    }
                )
        );
    }

    it.scoped(
        'uses refreshed identity and delegation rather than the presented session claims',
        /** Change resolved authority without changing presented caller claims. */ () =>
            Effect.gen(
                /**
                 * Require live delegated identity to determine replay approval and receipt attribution.
                 *
                 * Discard earlier observations so presented session claims cannot masquerade as fresh resolution.
                 */ function* () {
                    const t = yield* setup();
                    yield* t.execute('fixture.write');
                    expect(yield* Ref.get(t.h.resolved)).toContainEqual(human);
                    yield* Ref.set(t.h.resolved, []);
                    yield* Ref.set(t.h.identity, agent);
                    const result = yield* t.execute('fixture.write');
                    denied(result, 'approval-required');
                    expect(result.receipt.caller).toEqual(agent);
                    expect(yield* Ref.get(t.h.resolved)).toEqual([agent]);
                    expect(yield* Ref.get(t.calls)).toBe(1);
                }
            )
    );
};

describe(
    'A2: live authority and exact human approval',
    /** Register approval-binding and refreshed-authority cases, including replay. */ () => {
        registerApprovalBindingCases();
        registerRiskAndReplayCases();
        registerRefreshedAuthorityCases();
    }
);

/** One admitted intent field a retained-reference attack rewrites. */
type RetainedChange = 'deadline' | 'notBefore' | 'state' | 'version' | 'references';
/** The volatile fixture one execution case drives. */
type Setup = Effect.Effect.Success<ReturnType<typeof setup>>;

/**
 * Rewrite one retained policy view, or the caller's own options, to match the changed live gates.
 *
 * @param intent - The retained or caller-owned intent to rewrite in place.
 * @param change - Which admitted field the attack targets.
 */
const rewriteIntent = (intent: InvokeOptions, change: RetainedChange) => {
    if (change === 'deadline') Object.assign(intent, { deadline: 10_000 });
    if (change === 'notBefore') Object.assign(intent, { notBefore: 10_000 });
    if (change === 'state') Object.assign(intent, { expectedState: 'closed' });
    if (change === 'version') Object.assign(intent, { expectedVersion: 'v2' });
    if (change === 'references')
        Object.assign(intent, {
            idempotencyKey: 'redirected',
            approvalId: 'missing',
            mode: 'offline-intent',
            notBefore: 10_000,
            deadline: 0,
            expectedState: 'closed',
            expectedVersion: 'v2',
        });
};

/**
 * Require the original admitted intent to decide the outcome: unaffected changes commit once, live gate changes deny.
 *
 * @param t - The volatile fixture.
 * @param result - The released execution's result.
 * @param change - Which admitted field the attack targeted.
 * @param replay - Whether the original work had already committed.
 * @returns An effect running the outcome assertions.
 */
const expectRetainedOutcome = (t: Setup, result: InvocationResult, change: RetainedChange, replay: boolean) =>
    Effect.gen(
        /**
         * Count handler work, history and dedup entries against an independently derived expectation.
         *
         * A clean same-key retry must replay the original commit, not create redirected work.
         */ function* () {
            if (change === 'references' || change === 'notBefore') {
                expect(result.result).toEqual(Exit.succeed({ count: 2 }));
                expect(result.replayed).toBe(replay);
                yield* Ref.set(t.h.beforeIntegrity, Effect.void);
                const original = yield* t.execute('fixture.write', input, {
                    idempotencyKey: 'key',
                    approvalId: 'approval',
                    mode: 'scheduled',
                    notBefore: 0,
                    deadline: 100,
                    expectedState: 'open',
                    expectedVersion: 'v1',
                });
                expect(original.result).toEqual(Exit.succeed({ count: 2 }));
                expect(original.replayed).toBe(true);
            } else
                denied(
                    result,
                    {
                        deadline: 'expired',
                        state: 'state-conflict',
                        version: 'version-conflict',
                    }[change]
                );
            const writes = change === 'references' || change === 'notBefore' || replay ? 1 : 0;
            expect(yield* Ref.get(t.calls)).toBe(writes);
            const state = yield* Ref.get(t.h.state);
            expect(state.domain).toEqual(writes === 0 ? [] : [input]);
            expect(state.history).toHaveLength(writes);
            expect(state.dedup.size).toBe(writes);
        }
    );

/**
 * Register immediate scalar substitution and deadline preservation cases.
 *
 * Include unchanged and replay controls so a denial cannot merely reflect an invalid fixture or a cache miss.
 */
const registerScalarIntentCases = (): void => {
    for (const field of ['idempotencyKey', 'approvalId', 'mode'] as const) {
        it.scoped(
            `rejects immediate ${field} substitution`,
            /** Keep deduplication, approval lookup and schedule completeness bound to admitted scalar values. */ () =>
                Effect.gen(
                    /**
                     * Distinguish substitution from normal execution with an independently constructed retry.
                     *
                     * Retry the independently supplied original key without corruption to expose redirected dedup
                     * identity.
                     */ function* () {
                        let corrupt = true;
                        const t = yield* setup(
                            undefined,
                            /** Attempt one reference or schedule substitution before the executor enforces intent. */ (
                                intent
                            ) =>
                                Effect.sync(
                                    /**
                                     * Change only the selected field so another gate cannot mask the regression.
                                     *
                                     * The unchanged adapter is the control for the same admitted scalar intent.
                                     */ () => {
                                        if (corrupt)
                                            Object.assign(intent, {
                                                [field]:
                                                    field === 'idempotencyKey'
                                                        ? 'redirected'
                                                        : field === 'approvalId'
                                                          ? 'approval'
                                                          : 'online',
                                            });
                                    }
                                )
                        );
                        yield* Ref.update(
                            t.h.policy,
                            /** Require approval only when testing an attempted replacement of a missing reference. */ (
                                p
                            ) => ({ ...p, approval: field === 'approvalId' ? ('always' as const) : ('none' as const) })
                        );
                        yield* approve(t.h);
                        const options: InvokeOptions = {
                            idempotencyKey: 'key',
                            ...(field === 'approvalId' ? { approvalId: 'missing' } : {}),
                            ...(field === 'mode' ? { mode: 'scheduled' } : {}),
                        };
                        const result = yield* t.execute('fixture.write', input, options);
                        if (field === 'idempotencyKey') {
                            expect(result.result).toEqual(Exit.succeed({ count: 2 }));
                            corrupt = false;
                            const retry = yield* t.execute('fixture.write', input, { idempotencyKey: 'key' });
                            expect(retry.result).toEqual(Exit.succeed({ count: 2 }));
                            expect(retry.replayed).toBe(true);
                        } else denied(result, field === 'approvalId' ? 'approval-revoked' : 'schedule-window-required');
                        const writes = field === 'idempotencyKey' ? 1 : 0;
                        expect(yield* Ref.get(t.calls)).toBe(writes);
                        const state = yield* Ref.get(t.h.state);
                        expect(state.domain).toEqual(writes === 0 ? [] : [input]);
                        expect(state.dedup.size).toBe(writes);
                    }
                )
        );
    }

    for (const corrupt of [false, true]) {
        for (const deadline of [0, 100]) {
            it.scoped(
                `preserves deadline ${deadline} with ${corrupt ? 'deleting' : 'unchanged'} policy`,
                /** Compare the expired refusal with a future-deadline control under identical policy requirements. */ () =>
                    Effect.gen(
                        /**
                         * Require no handler or successful dedup entry for expired admitted intent.
                         *
                         * A future deadline must succeed in both adapter modes; blanket denial cannot satisfy this
                         * matrix.
                         */ function* () {
                            const t = yield* setup(
                                undefined,
                                /** Deliberately corrupt only the adapter's deadline view. */ (intent) =>
                                    Effect.sync(
                                        /**
                                         * Model an in-process adapter error, not an external dispatch exploit.
                                         *
                                         * Deletion probes whether later checks reread the mutable view instead of
                                         * admitted intent.
                                         */ () => {
                                            if (corrupt) Reflect.deleteProperty(intent, 'deadline');
                                        }
                                    )
                            );
                            const result = yield* t.execute('fixture.write', input, {
                                idempotencyKey: 'key',
                                deadline,
                            });
                            if (deadline === 0) denied(result, 'expired');
                            else expect(result.result).toEqual(Exit.succeed({ count: 2 }));
                            expect(yield* Ref.get(t.calls)).toBe(deadline === 0 ? 0 : 1);
                            const state = yield* Ref.get(t.h.state);
                            expect(state.domain).toEqual(deadline === 0 ? [] : [input]);
                            expect(state.dedup.size).toBe(deadline === 0 ? 0 : 1);
                        }
                    )
            );
        }
    }
};

/** Register retained policy reference cases on new work and replay. */
const registerRetainedIntentCases = (): void => {
    for (const replay of [false, true]) {
        for (const change of ['deadline', 'notBefore', 'state', 'version', 'references'] as const) {
            it.scoped(
                `preserves ${change} through retained policy references on ${replay ? 'replay' : 'new work'}`,
                /** Mutate admitted views only after preflight reaches a deterministic integrity barrier. */ () =>
                    Effect.gen(
                        /**
                         * Keep original timing, state and reference bindings while live requirements remain fresh.
                         *
                         * Change live gates and try to rewrite the policy-retained expectation to match them.
                         */ function* () {
                            const retained: Array<InvokeOptions> = [];
                            const t = yield* setup(
                                undefined,
                                /** Retain every inspection view, including earlier invocations and transaction revalidation. */ (
                                    intent
                                ) =>
                                    Effect.sync(
                                        /** Capture the adapter-owned reference for the barrier attack. */ () => {
                                            retained.push(intent);
                                        }
                                    )
                            );
                            yield* Ref.update(
                                t.h.policy,
                                /** Require the original approval and version so reference substitution is observable. */ (
                                    p
                                ) => ({ ...p, approval: 'always' as const, currentVersion: 'v1' })
                            );
                            yield* approve(t.h);
                            const options = {
                                idempotencyKey: 'key',
                                approvalId: 'approval',
                                mode: 'scheduled' as const,
                                notBefore: 0,
                                deadline: 100,
                                expectedState: 'open',
                                expectedVersion: 'v1',
                            };
                            if (replay)
                                expect((yield* t.execute('fixture.write', input, options)).result).toEqual(
                                    Exit.succeed({ count: 2 })
                                );
                            yield* Ref.set(
                                t.h.beforeIntegrity,
                                Deferred.succeed(t.entered, undefined).pipe(Effect.zipRight(Deferred.await(t.release)))
                            );
                            const pending = yield* t.execute('fixture.write', input, options).pipe(Effect.fork);
                            yield* Deferred.await(t.entered);
                            if (change === 'deadline') yield* TestClock.adjust(100);
                            if (change === 'state' || change === 'version')
                                yield* Ref.update(
                                    t.h.policy,
                                    /** Revoke only the selected state/version while leaving all other gates satisfied. */ (
                                        p
                                    ) => ({
                                        ...p,
                                        ...(change === 'state' ? { currentState: 'closed' } : { currentVersion: 'v2' }),
                                    })
                                );
                            for (const intent of [...retained, options]) rewriteIntent(intent, change);
                            yield* Deferred.succeed(t.release, undefined);
                            const result = yield* Fiber.join(pending);
                            yield* expectRetainedOutcome(t, result, change, replay);
                        }
                    )
            );
        }
    }
};

describe(
    'A3: admitted intent isolation',
    /** Exercise policy substitution through public execution, not a private snapshot helper. */ () => {
        registerScalarIntentCases();
        registerRetainedIntentCases();
    }
);

/** One execution prerequisite revoked during an Integrity wait. */
type WaitChange = 'identity' | 'permission' | 'approval' | 'deadline' | 'state' | 'dependency' | 'capacity';

/**
 * Revoke exactly one execution prerequisite while admission is blocked at the Integrity barrier.
 *
 * @param t - The volatile fixture.
 * @param change - The prerequisite to revoke.
 * @returns An effect applying the change.
 */
const applyWaitChange = (t: Setup, change: WaitChange) =>
    Effect.gen(
        /** Leave every other gate satisfied so the denial reason has exactly one cause. */ function* () {
            if (change === 'identity') yield* Ref.set(t.h.identity, approver);
            if (change === 'permission') yield* Ref.set(t.h.authorization, { invoke: false, input: true });
            if (change === 'approval') yield* Ref.set(t.h.approvals, new Map());
            if (change === 'deadline') yield* TestClock.adjust(100);
            if (change === 'state')
                yield* Ref.update(
                    t.h.policy,
                    /** Invalidate expected state during the admission wait. */ (p) => ({
                        ...p,
                        currentState: 'closed',
                    })
                );
            if (change === 'dependency')
                yield* Ref.update(
                    t.h.policy,
                    /** Revoke dependency readiness during admission. */ (p) => ({
                        ...p,
                        dependenciesReady: false,
                    })
                );
            if (change === 'capacity')
                yield* Ref.update(
                    t.h.policy,
                    /** Revoke available capacity during admission. */ (p) => ({
                        ...p,
                        capacityAvailable: false,
                    })
                );
        }
    );

/**
 * Register post-Integrity-wait revalidation cases on new work and replay.
 *
 * Repeat delayed revocation against new work and committed replay; cached success must not bypass live guards.
 */
const registerWaitRevalidationCases = (): void => {
    for (const replay of [false, true]) {
        for (const change of [
            'identity',
            'permission',
            'approval',
            'deadline',
            'state',
            'dependency',
            'capacity',
        ] as const) {
            it.scoped(
                `revalidates ${change} after an Integrity wait on ${replay ? 'replay' : 'new work'}`,
                /** Pause integrity admission before changing one execution prerequisite. */ () =>
                    Effect.gen(
                        /**
                         * Require post-wait revalidation for both new work and committed replay.
                         *
                         * Change authority or state only after admission blocks, exposing time-of-check/time-of-use
                         * gaps.
                         */ function* () {
                            const t = yield* setup();
                            yield* Ref.update(
                                t.h.policy,
                                /** Require approval so revocation is meaningful in every wait scenario. */ (p) => ({
                                    ...p,
                                    approval: 'always' as const,
                                })
                            );
                            yield* approve(t.h);
                            const options: InvokeOptions = {
                                idempotencyKey: 'key',
                                approvalId: 'approval',
                                deadline: 100,
                                expectedState: 'open',
                            };
                            if (replay)
                                expect(Exit.isSuccess((yield* t.execute('fixture.write', input, options)).result)).toBe(
                                    true
                                );
                            yield* Ref.set(
                                t.h.beforeIntegrity,
                                Deferred.succeed(t.entered, undefined).pipe(Effect.zipRight(Deferred.await(t.release)))
                            );
                            const pending = yield* t.execute('fixture.write', input, options).pipe(Effect.fork);
                            yield* Deferred.await(t.entered);
                            yield* applyWaitChange(t, change);
                            yield* Deferred.succeed(t.release, undefined);
                            const reasons = {
                                identity: 'identity-changed',
                                permission: 'permission-revoked',
                                approval: 'approval-revoked',
                                deadline: 'expired',
                                state: 'state-conflict',
                                dependency: 'dependency-conflict',
                                capacity: 'capacity-conflict',
                            };
                            denied(yield* Fiber.join(pending), reasons[change]);
                            expect(yield* Ref.get(t.calls)).toBe(replay ? 1 : 0);
                            const state = yield* Ref.get(t.h.state);
                            expect(state.domain).toHaveLength(replay ? 1 : 0);
                            expect(state.history).toHaveLength(replay ? 1 : 0);
                            expect(state.dedup.size).toBe(replay ? 1 : 0);
                            expect(state.receipts).toHaveLength(replay ? 2 : 1);
                        }
                    )
            );
        }
    }
};

/** Register stale, incomplete, gated and scheduled-window intent cases. */
const registerStaleIntentCases = (): void => {
    const cases: ReadonlyArray<readonly [string, InvokeOptions, string]> = [
        ['future schedule', { mode: 'scheduled', notBefore: 1, deadline: 100 }, 'not-before'],
        ['missing schedule window', { mode: 'scheduled' }, 'schedule-window-required'],
        ['missing schedule deadline', { mode: 'scheduled', notBefore: 0 }, 'schedule-window-required'],
        ['expired deadline', { deadline: 0 }, 'expired'],
        ['version conflict', { expectedVersion: 'old' }, 'version-conflict'],
        ['state conflict', { expectedState: 'closed' }, 'state-conflict'],
        ['malformed intent', { deadline: NaN }, 'invalid-intent'],
    ];
    for (const [name, options, reason] of cases) {
        it.scoped(
            `rejects ${name}, including a previously committed key`,
            /** Apply stale or incomplete intent to an already committed key. */ () =>
                Effect.gen(
                    /**
                     * Require intent validation rather than unconditional release of cached success.
                     *
                     * Commit first under the same key so each refusal exercises replay validation, not fresh admission
                     * only.
                     */ function* () {
                        const t = yield* setup();
                        yield* t.execute('fixture.write');
                        denied(yield* t.execute('fixture.write', input, { idempotencyKey: 'key', ...options }), reason);
                        expect(yield* Ref.get(t.calls)).toBe(1);
                    }
                )
        );
    }

    for (const gate of ['dependenciesReady', 'capacityAvailable'] as const) {
        it.scoped(
            `rechecks live ${gate} on replay and recovery`,
            /** Toggle one operational gate after external work commits. */ () =>
                Effect.gen(
                    /**
                     * Require replay denial until the gate reopens, without repeating external work.
                     *
                     * Recovery reuses committed intent; reopening a gate must not rerun its side effect.
                     */ function* () {
                        const t = yield* setup();
                        yield* t.execute('fixture.external');
                        yield* Ref.update(
                            t.h.policy,
                            /** Close only the selected operational prerequisite. */ (p) => ({ ...p, [gate]: false })
                        );
                        denied(
                            yield* t.execute('fixture.external'),
                            gate === 'dependenciesReady' ? 'dependency-conflict' : 'capacity-conflict'
                        );
                        expect(yield* Ref.get(t.calls)).toBe(1);
                        yield* Ref.update(
                            t.h.policy,
                            /** Restore the same prerequisite without changing committed intent. */ (p) => ({
                                ...p,
                                [gate]: true,
                            })
                        );
                        expect((yield* t.execute('fixture.external')).replayed).toBe(true);
                    }
                )
        );
    }

    it.scoped(
        'accepts an open scheduled window with current state and version',
        /** Supply a complete currently valid scheduled intent. */ () =>
            Effect.gen(
                /**
                 * Establish a positive control for schedule, deadline, state and version checks.
                 *
                 * Use an open window at the current fixture time to distinguish valid scheduling from blanket denial.
                 */ function* () {
                    const t = yield* setup();
                    expect(
                        Exit.isSuccess(
                            (yield* t.execute('fixture.write', input, {
                                idempotencyKey: 'scheduled',
                                mode: 'scheduled',
                                notBefore: 0,
                                deadline: 100,
                                expectedVersion: '1',
                                expectedState: 'open',
                            })).result
                        )
                    ).toBe(true);
                }
            )
    );

    it.scoped(
        'revalidates scheduled state, version and deadline after initial success',
        /** Change scheduled-intent constraints after a successful commit. */ () =>
            Effect.gen(
                /**
                 * Require version, state and expiry validation even for cached scheduled results.
                 *
                 * Restore each previous constraint before testing the next to isolate its denial reason.
                 */ function* () {
                    const t = yield* setup();
                    const options: InvokeOptions = {
                        idempotencyKey: 'scheduled',
                        mode: 'scheduled',
                        notBefore: 0,
                        deadline: 100,
                        expectedVersion: '1',
                        expectedState: 'open',
                    };
                    expect(Exit.isSuccess((yield* t.execute('fixture.write', input, options)).result)).toBe(true);
                    yield* Ref.update(
                        t.h.policy,
                        /** Advance live version beyond the scheduled expectation. */ (p) => ({
                            ...p,
                            currentVersion: '2',
                        })
                    );
                    denied(yield* t.execute('fixture.write', input, options), 'version-conflict');
                    yield* Ref.update(
                        t.h.policy,
                        /** Restore version while making expected state stale. */ (p) => ({
                            ...p,
                            currentVersion: '1',
                            currentState: 'closed',
                        })
                    );
                    denied(yield* t.execute('fixture.write', input, options), 'state-conflict');
                    yield* Ref.update(
                        t.h.policy,
                        /** Restore state before testing deadline expiry alone. */ (p) => ({
                            ...p,
                            currentState: 'open',
                        })
                    );
                    yield* TestClock.adjust(100);
                    denied(yield* t.execute('fixture.write', input, options), 'expired');
                    expect(yield* Ref.get(t.calls)).toBe(1);
                }
            )
    );
};

/** Register guarded offline intent, online-only and risk cases. */
const registerOfflineIntentCases = (): void => {
    it.scoped(
        'requires guarded offline intent for risky work and a deadline for live production',
        /** Compare incomplete risky intent with a fully guarded approved mutation. */ () =>
            Effect.gen(
                /**
                 * Require explicit offline guards and production deadlines before risky execution.
                 *
                 * Complete the stock guards after refusal to separate missing intent from an unsupported offline mode.
                 */ function* () {
                    const t = yield* setup([
                        spec('write', { risk: 'stock' }),
                        spec('external', { risk: 'live-production' }),
                    ]);
                    denied(
                        yield* t.execute('fixture.write', input, { idempotencyKey: 'key', mode: 'offline-intent' }),
                        'guarded-intent-required'
                    );
                    denied(yield* t.execute('fixture.external'), 'deadline-required');
                    yield* approve(t.h);
                    expect(
                        Exit.isSuccess(
                            (yield* t.execute('fixture.write', input, {
                                idempotencyKey: 'key',
                                approvalId: 'approval',
                                mode: 'offline-intent',
                                deadline: 100,
                                expectedVersion: '1',
                                expectedState: 'open',
                            })).result
                        )
                    ).toBe(true);
                }
            )
    );

    it.scoped(
        'rejects offline execution for an online-only action',
        /** Present offline intent to an explicitly online-only action. */ () =>
            Effect.gen(
                /**
                 * Require mode rejection before external handler entry.
                 *
                 * Handler count distinguishes a preflight refusal from executing work and rejecting its result.
                 */ function* () {
                    const t = yield* setup([spec('external', { offline: 'online-only' })]);
                    denied(
                        yield* t.execute('fixture.external', input, { idempotencyKey: 'key', mode: 'offline-intent' }),
                        'online-only'
                    );
                    expect(yield* Ref.get(t.calls)).toBe(0);
                }
            )
    );

    for (const risk of ['financial', 'live-production'] as const) {
        it.scoped(
            `never relaxes the ${risk} online-only floor through queued metadata`,
            /** Combine queued metadata with a mandatory online risk floor. */ () =>
                Effect.gen(
                    /**
                     * Require risk-level restrictions to override otherwise complete approved offline intent.
                     *
                     * Complete approval and guards isolate the mandatory risk floor from missing offline prerequisites.
                     */ function* () {
                        const t = yield* setup([spec('write', { risk, offline: 'queued' })]);
                        yield* approve(t.h);
                        denied(
                            yield* t.execute('fixture.write', input, {
                                idempotencyKey: 'key',
                                approvalId: 'approval',
                                mode: 'offline-intent',
                                deadline: 100,
                                expectedVersion: '1',
                                expectedState: 'open',
                            }),
                            'online-only'
                        );
                        expect(yield* Ref.get(t.calls)).toBe(0);
                    }
                )
        );
    }
};

describe(
    'A3: delayed and guarded intent revalidation',
    /** Register wait-boundary, schedule and offline-intent safety cases. */ () => {
        registerWaitRevalidationCases();
        registerStaleIntentCases();
        registerOfflineIntentCases();
    }
);

/**
 * Register fail-closed audit outage, bounded recovery and receipt classification cases.
 *
 * Sensitive reads share the fail-closed matrix; only the separate routine-read case may use bounded spooling.
 */
const registerAuditOutageCases = (): void => {
    for (const sideEffect of ['write', 'external', 'read'] as const) {
        it.scoped(
            `fails closed during audit outage for ${sideEffect === 'read' ? 'sensitive read' : sideEffect}`,
            /** Disable audit before invoking work ineligible for routine-read spooling. */ () =>
                Effect.gen(
                    /**
                     * Require unavailable audit to prevent handler entry and volatile fallback for protected work.
                     *
                     * Sensitive reads, like writes and external work, must not enter the routine-read spool fallback.
                     */ function* () {
                        const t = yield* setup([spec(sideEffect, { sensitive: sideEffect === 'read' })]);
                        yield* Ref.set(t.h.auditOnline, false);
                        const error = yield* Effect.flip(t.execute(`fixture.${sideEffect}`));
                        expect(error._tag).toBe('AuditUnavailable');
                        expect(yield* Ref.get(t.calls)).toBe(0);
                        expect((yield* Ref.get(t.h.state)).domain).toEqual([]);
                        expect((yield* Ref.get(t.h.state)).spool).toEqual([]);
                    }
                )
        );
    }

    it.scoped(
        'rolls back staged mutation if audit fails after preflight',
        /** Lose audit from inside the handler after transactional staging. */ () =>
            Effect.gen(
                /**
                 * Require commit-time audit failure to roll back domain, history, outbox and dedup together.
                 *
                 * Lose audit after handler staging so preflight alone cannot satisfy the rollback assertions.
                 */ function* () {
                    const t = yield* setup();
                    expect(
                        (yield* Effect.flip(t.execute('fixture.external', { ...input, behavior: 'outage' })))._tag
                    ).toBe('AuditUnavailable');
                    const state = yield* Ref.get(t.h.state);
                    expect(state.domain).toEqual([]);
                    expect(state.history).toEqual([]);
                    expect(state.outbox).toEqual([]);
                    expect(state.dedup.size).toBe(0);
                }
            )
    );

    it.scoped(
        'spools routine reads only within capacity and recovers each receipt exactly once',
        /** Exercise bounded read fallback and concurrent receipt recovery. */ () =>
            Effect.gen(
                /**
                 * Require spool exhaustion to fail closed and recovery to persist each receipt exactly once.
                 *
                 * Racing recoveries share one spool; repeated recovery must neither duplicate nor lose receipts.
                 */ function* () {
                    const t = yield* setup();
                    yield* Ref.set(t.h.auditOnline, false);
                    yield* Ref.set(t.h.spoolCapacity, 2);
                    const a = yield* t.execute('fixture.read');
                    const b = yield* t.execute('fixture.read');
                    expect(a.audit).toBe('spooled');
                    expect(b.audit).toBe('spooled');
                    expect((yield* Ref.get(t.h.state)).spool).toEqual([a.receipt, b.receipt]);
                    expect((yield* Effect.flip(t.execute('fixture.read')))._tag).toBe('AuditUnavailable');
                    expect((yield* Ref.get(t.h.state)).spool).toHaveLength(2);
                    expect((yield* Effect.flip(t.h.recover))._tag).toBe('AuditUnavailable');
                    yield* Ref.set(t.h.auditOnline, true);
                    yield* Effect.all([t.h.recover, t.h.recover], { concurrency: 'unbounded' });
                    yield* t.h.recover;
                    const recovered = yield* Ref.get(t.h.state);
                    expect(recovered.spool).toEqual([]);
                    expect(recovered.receipts).toEqual([a.receipt, b.receipt]);
                    const c = yield* t.execute('fixture.read');
                    expect(c.audit).toBe('durable');
                    expect((yield* Ref.get(t.h.state)).receipts).toHaveLength(3);
                }
            )
    );

    it.scoped(
        'records unknown, invalid, forbidden, declared failure, defect and successful outcomes',
        /** Exercise accounting across preflight rejection and handler outcome channels. */ () =>
            Effect.gen(
                /**
                 * Require one attributed receipt per attempt while preserving distinct public outcomes.
                 *
                 * Include pre-handler denials as well as executed failures so accounting cannot depend on handler
                 * entry.
                 */ function* () {
                    const t = yield* setup();
                    const results = [
                        yield* t.execute('fixture.missing'),
                        yield* t.execute('fixture.read', { amount: 'invalid' }),
                        yield* t.execute('fixture.read', { ...input, behavior: 'fail' }),
                        yield* t.execute('fixture.read', { ...input, behavior: 'defect' }),
                        yield* t.execute('fixture.read'),
                    ] as const;
                    yield* Ref.set(t.h.authorization, { invoke: false, input: true });
                    const all = [...results, yield* t.execute('fixture.read')];
                    expect(
                        all.map(
                            /** Compare public receipt classification in request order. */ (result) =>
                                result.receipt.outcome
                        )
                    ).toEqual(['denied', 'denied', 'failed', 'defect', 'succeeded', 'denied']);
                    expect(failure(results[0])).toMatchObject({ _tag: 'UnknownAction' });
                    expect(failure(results[1])).toMatchObject({ _tag: 'InvalidInput' });
                    expect(failure(results[2])).toMatchObject({
                        _tag: 'ActionFailed',
                        error: { _tag: 'Rejected', reason: 'fixture-failure' },
                    });
                    const receipts = (yield* Ref.get(t.h.state)).receipts;
                    for (const result of all) {
                        expect(receipts).toContainEqual(result.receipt);
                        expect(result.receipt.durationMs).toBeGreaterThanOrEqual(0);
                        expect(result.receipt.inputHash).toMatch(/^TEST-ONLY:/);
                        expect(result.receipt.caller).toEqual(human);
                    }
                    expect(receipts).toHaveLength(6);
                    expect(yield* Ref.get(t.calls)).toBe(3);
                }
            )
    );
};

/** Register durable receipt cases under failing optional telemetry. */
const registerOptionalTelemetryCases = (): void => {
    it.scopedLive(
        'keeps durable receipts and outage denial when optional telemetry is off, failing, dying or saturated',
        /** Vary only the optional telemetry pipeline around real host execution, first with working audit and then without it (EVE-21). */ () =>
            Effect.gen(
                /** Require the same receipts and the same fail-closed denial whatever happens to optional telemetry. */ function* () {
                    const blocked = yield* Deferred.make<void>();
                    const modes = [
                        { name: 'opted out', enabled: false, capacity: 16, write: Effect.void },
                        {
                            name: 'failing',
                            enabled: true,
                            capacity: 16,
                            write: Effect.fail(new TelemetrySinkFailure({ reason: 'unavailable' })),
                        },
                        { name: 'dying', enabled: true, capacity: 16, write: Effect.dieMessage('telemetry-defect') },
                        { name: 'saturated', enabled: true, capacity: 1, write: Deferred.await(blocked) },
                    ] as const;
                    for (const mode of modes) {
                        const t = yield* setup([spec('write'), spec('read', { sensitive: true })]);
                        const attempts = yield* Ref.make(0);
                        const sink = Layer.succeed(TelemetrySink, {
                            /**
                             * Count every delivery attempt, then apply this mode's optional-telemetry behaviour.
                             *
                             * @returns The mode's write outcome after recording the attempt.
                             */
                            write: () =>
                                Ref.update(attempts, /** Add one attempted record. */ (n) => n + 1).pipe(
                                    Effect.zipRight(mode.write)
                                ),
                            flush: Effect.void,
                        });
                        const telemetry = telemetryLayer(
                            {
                                messages: { 'action.fixture.write': 'Write.', 'action.fixture.read': 'Read.' },
                                attributes: {},
                            },
                            Config.succeed({ enabled: mode.enabled, capacity: mode.capacity, timeoutMs: 100 })
                        ).pipe(Layer.provide(sink));
                        yield* Effect.gen(
                            /** Execute protected work inside this mode's telemetry scope, which closes before the next mode. */ function* () {
                                const write = yield* t.execute('fixture.write');
                                const read = yield* t.execute('fixture.read');
                                for (const result of [write, read]) {
                                    expect(Exit.isSuccess(result.result), mode.name).toBe(true);
                                    expect(result.audit, mode.name).toBe('durable');
                                    expect(result.receipt.outcome, mode.name).toBe('succeeded');
                                }
                                const state = yield* Ref.get(t.h.state);
                                expect(state.receipts, mode.name).toEqual([write.receipt, read.receipt]);
                                expect(state.spool, mode.name).toEqual([]);
                                yield* Ref.set(t.h.auditOnline, false);
                                const refusals = [
                                    yield* Effect.flip(t.execute('fixture.write', input, { idempotencyKey: 'outage' })),
                                    yield* Effect.flip(t.execute('fixture.read')),
                                ];
                                expect(
                                    refusals.map(
                                        /**
                                         * Compare the fail-closed tag, not the message.
                                         *
                                         * @param error - One typed execution failure.
                                         * @returns Its tag.
                                         */
                                        (error) => error._tag
                                    ),
                                    mode.name
                                ).toEqual(['AuditUnavailable', 'AuditUnavailable']);
                                expect(yield* Ref.get(t.calls), mode.name).toBe(2);
                                expect((yield* Ref.get(t.h.state)).domain, mode.name).toHaveLength(1);
                            }
                        ).pipe(Effect.provide(telemetry), Effect.scoped);
                        const attempted = yield* Ref.get(attempts);
                        if (mode.enabled) expect(attempted, mode.name).toBeGreaterThan(0);
                        else expect(attempted, mode.name).toBe(0);
                    }
                }
            )
    );
};

describe(
    'A4: receipts, fail-closed audit and bounded recovery',
    /** Register audit availability, bounded recovery and receipt classification cases. */ () => {
        registerAuditOutageCases();
        registerOptionalTelemetryCases();
    }
);
