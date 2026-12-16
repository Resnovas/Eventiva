/**
 * @file tests/telemetry/src/telemetry.spec.ts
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

import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import * as FileSystem from '@effect/platform/FileSystem';
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
import { describe, expect, expectTypeOf, it } from '@effect/vitest';
import { TelemetryRecord, TelemetrySink, TelemetrySinkFailure } from '@eventiva/contracts/observability';
import {
    Cause,
    Config,
    ConfigProvider,
    Context,
    Data,
    Deferred,
    Effect,
    Exit,
    Fiber,
    Layer,
    Option,
    Redacted,
    Ref,
    Schema,
    TestClock,
    Tracer,
} from 'effect';
import ts from 'typescript';
import {
    consoleLoggerLayer,
    formatConsoleRecord,
    serverLoggerConfig,
    serverLoggerLayer,
    type ServerLoggerOptions,
} from '@eventiva/integrations.telemetry.server/logger';
import {
    bootstrapTelemetryLayer,
    TelemetryControl,
    telemetryConfig,
    telemetryLayer,
    type TelemetryPolicy,
} from '@eventiva/runtime/telemetry';

const policy: TelemetryPolicy = {
    messages: {
        'app.ready': 'Application ready.',
        'module.start': 'Module starting.',
        'action.run': 'Action running.',
        'resource.write': 'Resource transaction.',
        'hook.deliver': 'Observer delivery.',
        'banner.fixture':
            '\n \u2588\u2588\u2588\u2557  \u2588\u2588\u2557\n \u255a\u2550\u2550\u255d  \u255a\u2550\u255d',
    },
    attributes: {
        'eventiva.module.id': ['inventory'],
        'eventiva.execution.id': ['exec-01'],
        'eventiva.step.id': ['step-02'],
        'eventiva.tenant.id': ['test-tenant'],
    },
};
/**
 * Inject queue, opt-out and timeout limits without depending on process configuration.
 *
 * @param capacity - Queue capacity; defaults to 256.
 * @param enabled - Whether telemetry export is on; defaults to true.
 * @param timeoutMs - Exporter timeout in milliseconds; defaults to 1000.
 * @returns A config that always succeeds with these limits.
 */
const config = (capacity = 256, enabled = true, timeoutMs = 1000) => Config.succeed({ enabled, capacity, timeoutMs });
const collector = Effect.gen(
    /**
     * Capture exported records in emission order for privacy and correlation assertions.
     *
     * Keep observations in a Ref outside the exporter scope so final drain remains visible after disposal.
     */ function* () {
        const records = yield* Ref.make<ReadonlyArray<TelemetryRecord>>([]);
        const sink = Layer.succeed(TelemetrySink, {
            /**
             * Retain one projected record without introducing exporter failures.
             *
             * @param record - Projected record handed to the sink.
             * @returns An effect that appends the record to the captured list.
             */
            write: (record) =>
                Ref.update(
                    records,
                    /**
                     * Append without mutating earlier snapshots.
                     *
                     * @param all - Records captured so far.
                     * @returns A new list with the record appended.
                     */
                    (all) => [...all, record]
                ),
            flush: Effect.void,
        });
        return { records, sink };
    }
);
const record: TelemetryRecord = {
    version: 1,
    signal: 'log',
    timestamp: '2026-11-15T23:59:59.999Z',
    level: 'INFO',
    code: 'app.ready',
    text: 'Application ready.',
    profile: 'baseline',
    traceId: '',
    spanId: '',
    parentSpanId: '',
    attributes: {},
    durationMs: 0,
    outcome: 'none',
};
/**
 * Supply small deterministic rotation limits and a redacted disposable directory.
 *
 * @param directory - Absolute path of the disposable log directory.
 * @returns Logger options with a redacted directory, 1 KiB files, three files and two days of retention.
 */
const fileOptions = (directory: string): ServerLoggerOptions => ({
    directory: Redacted.make(directory),
    maxFileBytes: 1024,
    maxFiles: 3,
    retentionDays: 2,
});
/** Carry an explicitly private payload through failure projection tests. */
class CanaryFailure extends Data.TaggedError('CanaryFailure')<{ readonly payload: string }> {}

/**
 * Emit nested synchronous and forked observer work.
 *
 * @returns The scenario that emits nested and forked spans and checks their trace ancestry.
 */
const correlateActionResourceObserver = () =>
    Effect.gen(
        /**
         * Verify logs and spans share trace ancestry across the asynchronous handoff.
         *
         * Capture outside the provided telemetry scope so assertions include its final module-span drain.
         */ function* () {
            const capture = yield* collector;
            yield* Effect.gen(
                /**
                 * Emit resource and observer descendants under one module span.
                 *
                 * Explicitly join the observer before flush; otherwise missing ancestry could be an unfinished child.
                 */ function* () {
                    yield* Effect.logInfo('app.ready').pipe(
                        Effect.withSpan('resource.write'),
                        Effect.withSpan('action.run')
                    );
                    yield* Effect.fork(Effect.logInfo('app.ready').pipe(Effect.withSpan('hook.deliver'))).pipe(
                        Effect.flatMap(Fiber.join),
                        Effect.withSpan('action.run')
                    );
                    yield* (yield* TelemetryControl).flush;
                }
            ).pipe(
                Effect.withSpan('module.start'),
                Effect.provide(telemetryLayer(policy).pipe(Layer.provide(capture.sink)))
            );
            const records = yield* Ref.get(capture.records);
            const spans = records.filter(
                /**
                 * Exclude logs when checking completion-order span ancestry.
                 *
                 * @param entry - One exported telemetry record.
                 * @returns Whether the record is a span.
                 */
                (entry) => entry.signal === 'span'
            );
            expect(
                spans.map(
                    /**
                     * Compare only the operation completion sequence.
                     *
                     * @param entry - One exported telemetry record.
                     * @returns The record code.
                     */
                    (entry) => entry.code
                )
            ).toEqual(['resource.write', 'action.run', 'hook.deliver', 'action.run', 'module.start']);
            expect(
                new Set(
                    records.map(
                        /**
                         * Collect trace identities across both record signals.
                         *
                         * @param entry - One exported telemetry record.
                         * @returns The trace identifier of the record.
                         */
                        (entry) => entry.traceId
                    )
                ).size
            ).toBe(1);
            const root = spans.find(
                /**
                 * Locate the module ancestor shared by action spans.
                 *
                 * @param entry - One exported telemetry record.
                 * @returns Whether the record is the module span.
                 */
                (entry) => entry.code === 'module.start'
            );
            expect(root?.traceId).toMatch(/^[a-f0-9]{32}$/);
            const resource = spans[0];
            expect(resource?.parentSpanId).toBe(spans[1]?.spanId);
            expect(spans[2]?.parentSpanId).toBe(spans[3]?.spanId);
            expect(
                records
                    .filter(
                        /**
                         * Select emitted logs rather than span summaries.
                         *
                         * @param entry - One exported telemetry record.
                         * @returns Whether the record is a log.
                         */
                        (entry) => entry.signal === 'log'
                    )
                    .map(
                        /**
                         * Check each log retains its innermost active span.
                         *
                         * @param entry - One exported telemetry record.
                         * @returns The span identifier the log was written under.
                         */
                        (entry) => entry.spanId
                    )
            ).toEqual([resource?.spanId, spans[2]?.spanId]);
            expect(
                spans
                    .filter(
                        /**
                         * Select both action invocations for shared-parent checks.
                         *
                         * @param entry - One exported telemetry record.
                         * @returns Whether the record is an action span.
                         */
                        (entry) => entry.code === 'action.run'
                    )
                    .every(
                        /**
                         * Require each action to remain under the module root.
                         *
                         * @param entry - One exported telemetry record.
                         * @returns Whether the record sits directly under the module span.
                         */
                        (entry) => entry.parentSpanId === root?.spanId
                    )
            ).toBe(true);
        }
    );

/**
 * Inject private canaries through every supported telemetry surface.
 *
 * @returns The scenario that logs and traces private canaries and checks the projected records.
 */
const redactRawValues = () =>
    Effect.gen(
        /**
         * Verify projection excludes payloads while preserving only profile-allowlisted metadata.
         *
         * Reuse one canary across logs, errors, causes and spans so any serialization route exposes the leak.
         */ function* () {
            const capture = yield* collector;
            const canary = 'SECRET_CANARY_4739';
            yield* Effect.gen(
                /**
                 * Exercise raw logging, profile annotations and failed-span redaction in one exporter scope.
                 *
                 * Unknown raw messages must redact independently of profile-approved catalog entries.
                 */ function* () {
                    yield* Effect.logInfo(canary, new Error(canary), Redacted.make(canary), {
                        payload: canary,
                    });
                    yield* Effect.logError(Cause.fail(new Error(canary)));
                    yield* Effect.logInfo('app.ready').pipe(
                        Effect.annotateLogs({ password: canary, 'eventiva.module.id': canary })
                    );
                    for (const profile of ['baseline', 'sensitive', 'restricted', 'vault']) {
                        yield* Effect.logInfo('app.ready').pipe(
                            Effect.annotateLogs({
                                'eventiva.profile': profile,
                                'eventiva.module.id': 'inventory',
                                'eventiva.execution.id': 'exec-01',
                                'eventiva.step.id': 'step-02',
                                'eventiva.tenant.id': 'test-tenant',
                            })
                        );
                    }
                    yield* Effect.gen(
                        /**
                         * Place private values in span annotations, events and a typed failure.
                         *
                         * Span events and failure causes are separate leak routes from ordinary span attributes.
                         */ function* () {
                            yield* Effect.annotateCurrentSpan('secret', canary);
                            const span = yield* Effect.currentSpan;
                            span.event(canary, 0n, { payload: canary });
                            return yield* Effect.fail(new CanaryFailure({ payload: canary }));
                        }
                    ).pipe(Effect.withSpan('action.run', { attributes: { payload: canary } }), Effect.ignore);
                    yield* Effect.logInfo(`${canary}\n2026-01-01 INFO forged\u001b[2J`);
                    yield* (yield* TelemetryControl).flush;
                }
            ).pipe(Effect.provide(telemetryLayer(policy).pipe(Layer.provide(capture.sink))));
            const records = yield* Ref.get(capture.records);
            expect(JSON.stringify(records)).not.toContain(canary);
            expect(JSON.stringify(records)).not.toContain('forged');
            expect(records[0]?.text).toBe('[redacted]');
            expect(
                records
                    .filter(
                        /**
                         * Select records using the least restrictive profile.
                         *
                         * @param entry - One exported telemetry record.
                         * @returns Whether the record uses the baseline profile.
                         */
                        (entry) => entry.profile === 'baseline'
                    )
                    .some(
                        /**
                         * Require explicitly allowlisted module metadata to survive redaction.
                         *
                         * @param entry - One exported telemetry record.
                         * @returns Whether the record kept the allowlisted module identifier.
                         */
                        (entry) => entry.attributes['eventiva.module.id'] === 'inventory'
                    )
            ).toBe(true);
            expect(
                records.find(
                    /**
                     * Locate the sensitive-profile projection.
                     *
                     * @param entry - One exported telemetry record.
                     * @returns Whether the record uses the sensitive profile.
                     */
                    (entry) => entry.profile === 'sensitive'
                )?.attributes['eventiva.step.id']
            ).toBe('step-02');
            expect(
                records.find(
                    /**
                     * Locate restricted metadata suppression.
                     *
                     * @param entry - One exported telemetry record.
                     * @returns Whether the record uses the restricted profile.
                     */
                    (entry) => entry.profile === 'restricted'
                )?.attributes
            ).toEqual({});
            expect(
                records.find(
                    /**
                     * Locate vault metadata suppression.
                     *
                     * @param entry - One exported telemetry record.
                     * @returns Whether the record uses the vault profile.
                     */
                    (entry) => entry.profile === 'vault'
                )?.attributes
            ).toEqual({});
            expect(
                records.find(
                    /**
                     * Locate the failed span without inspecting its private failure payload.
                     *
                     * @param entry - One exported telemetry record.
                     * @returns Whether the record is a span.
                     */
                    (entry) => entry.signal === 'span'
                )?.outcome
            ).toBe('failed');
        }
    );

/**
 * Observe the boundary to an existing ambient tracer.
 *
 * @returns The scenario that wraps the native tracer and inspects the context and parent it receives.
 */
const withholdOpaqueContext = () =>
    Effect.gen(
        /**
         * Verify ambient tracing receives only sanitized context and external parent identity.
         *
         * Inspect tracer arguments directly because exporter redaction alone would miss an ambient-context leak.
         */ function* () {
            /** Mark an opaque service value that must never reach the ambient tracer. */
            class Secret extends Context.Tag('test/TelemetrySecret')<Secret, string>() {}
            const capture = yield* collector;
            const native = yield* Effect.tracer;
            const canary = 'SECRET_CONTEXT_CANARY';
            const context = Context.make(Secret, canary);
            let calls = 0;
            const observing = Tracer.make({
                /**
                 * Run tracer context work without introducing another context carrier.
                 *
                 * @param f - Work the tracer runs in its context.
                 * @returns Whatever the work returns.
                 */
                context: (f) => f(),
                /**
                 * Inspect sanitized tracer inputs before delegating native span construction.
                 *
                 * Check before native delegation: later exporter redaction cannot undo an ambient tracer's access.
                 *
                 * @param args - The native span arguments in order: operation name, optional parent span,
                 * supplied context, links to other spans (expected to be empty here), start time in nanoseconds,
                 * span kind and remaining span options.
                 * @returns The span built by the native tracer.
                 */
                span: (...args: Parameters<Tracer.Tracer['span']>) => {
                    const [name, parent, supplied, links] = args;
                    calls++;
                    expect(Option.isNone(Context.getOption(supplied, Secret))).toBe(true);
                    expect(links).toEqual([]);
                    expect(name).toBe('action.run');
                    expect(Option.isSome(parent)).toBe(true);
                    if (Option.isSome(parent)) {
                        expect(parent.value._tag).toBe('ExternalSpan');
                        expect(Option.isNone(Context.getOption(parent.value.context, Secret))).toBe(true);
                        expect(parent.value.spanId).toBe('1234567890abcdef');
                    }
                    return native.span(...args);
                },
            });
            yield* Effect.logInfo('app.ready').pipe(
                Effect.withSpan('action.run', { context, attributes: { secret: canary } }),
                Effect.withParentSpan(
                    Tracer.externalSpan({
                        traceId: '1234567890abcdef1234567890abcdef',
                        spanId: '1234567890abcdef',
                        context,
                    })
                ),
                Effect.provide(telemetryLayer(policy).pipe(Layer.provide(capture.sink))),
                Effect.withTracer(observing)
            );
            expect(calls).toBe(1);
            expect(JSON.stringify(yield* Ref.get(capture.records))).not.toContain(canary);
        }
    );

/**
 * Trace profile projection under a known external parent and virtual clock.
 *
 * @returns The scenario that emits one span per profile under an external parent and checks metadata and duration.
 */
const retainSafeSpanMetadata = () =>
    Effect.gen(
        /**
         * Verify safe ancestry, deterministic duration and fail-closed invalid profiles.
         *
         * Synchronize before advancing virtual time so the action's duration includes exactly the intended sleep.
         */ function* () {
            const capture = yield* collector;
            const rootTrace = '1234567890abcdef1234567890abcdef';
            const external = Tracer.externalSpan({ traceId: rootTrace, spanId: '1234567890abcdef' });
            const started = yield* Deferred.make<void>();
            const fiber = yield* Effect.gen(
                /**
                 * Emit one child per profile, then hold the parent open for a measured interval.
                 *
                 * Signal only after all profile variants emit, giving TestClock a deterministic duration boundary.
                 */ function* () {
                    for (const profile of ['baseline', 'sensitive', 'restricted', 'vault', 'invalid']) {
                        yield* Effect.logInfo('app.ready').pipe(
                            Effect.annotateLogs({
                                'eventiva.profile': profile,
                                'eventiva.module.id': 'inventory',
                            }),
                            Effect.withSpan('hook.deliver', {
                                attributes: {
                                    'eventiva.profile': profile,
                                    'eventiva.module.id': 'inventory',
                                    confidential: 'SECRET',
                                },
                            })
                        );
                    }
                    yield* Deferred.succeed(started, undefined);
                    yield* Effect.sleep('37 millis');
                }
            ).pipe(
                Effect.withSpan('action.run'),
                Effect.withParentSpan(external),
                Effect.provide(telemetryLayer(policy).pipe(Layer.provide(capture.sink))),
                Effect.fork
            );
            yield* Deferred.await(started);
            yield* TestClock.adjust('37 millis');
            yield* Fiber.join(fiber);
            const records = yield* Ref.get(capture.records);
            expect(
                records.every(
                    /**
                     * Require all descendants to retain the handoff trace identity.
                     *
                     * @param entry - One exported telemetry record.
                     * @returns Whether the record kept the external trace identifier.
                     */
                    (entry) => entry.traceId === rootTrace
                )
            ).toBe(true);
            const action = records.find(
                /**
                 * Locate the parent whose duration spans the virtual-clock sleep.
                 *
                 * @param entry - One exported telemetry record.
                 * @returns Whether the record is the action span.
                 */
                (entry) => entry.code === 'action.run'
            );
            expect(action).toMatchObject({ durationMs: 37, parentSpanId: external.spanId });
            const spans = records.filter(
                /**
                 * Select the profile-specific child spans.
                 *
                 * @param entry - One exported telemetry record.
                 * @returns Whether the record is a profile child span.
                 */
                (entry) => entry.code === 'hook.deliver'
            );
            expect(
                spans.map(
                    /**
                     * Compare invalid-profile fallback with the explicit profile sequence.
                     *
                     * @param entry - One exported telemetry record.
                     * @returns The profile of the record.
                     */
                    (entry) => entry.profile
                )
            ).toEqual(['baseline', 'sensitive', 'restricted', 'vault', 'vault']);
            expect(
                spans.map(
                    /**
                     * Compare profile-specific metadata visibility.
                     *
                     * @param entry - One exported telemetry record.
                     * @returns The attributes kept on the record.
                     */
                    (entry) => entry.attributes
                )
            ).toEqual([{ 'eventiva.module.id': 'inventory' }, { 'eventiva.module.id': 'inventory' }, {}, {}, {}]);
            expect(JSON.stringify(records)).not.toContain('SECRET');
        }
    );

/**
 * Distinguish trusted multiline messages from unsafe catalog and configuration input.
 *
 * @returns The scenario that exports a trusted multiline banner and rejects unsafe catalog text and configuration.
 */
const preserveTrustedMultilineBytes = () =>
    Effect.gen(
        /**
         * Verify byte-preserving trusted text and private acquisition failures.
         *
         * Trusted newlines must survive formatting while terminal controls and oversized catalogs fail before use.
         */ function* () {
            const capture = yield* collector;
            yield* Effect.gen(
                /** Export the trusted banner before comparing stored and rendered bytes. */ function* () {
                    yield* Effect.logInfo('banner.fixture');
                    yield* (yield* TelemetryControl).flush;
                }
            ).pipe(Effect.provide(telemetryLayer(policy).pipe(Layer.provide(capture.sink))));
            const records = yield* Ref.get(capture.records);
            expect(records[0]?.text).toBe(
                '\n \u2588\u2588\u2588\u2557  \u2588\u2588\u2557\n \u255a\u2550\u2550\u255d  \u255a\u2550\u255d'
            );
            expect(
                formatConsoleRecord(records[0] ?? record)
                    .split('\n')
                    .slice(1)
                    .join('\n')
            ).toBe(policy.messages['banner.fixture']);
            for (const text of ['bad\rforged', 'bad\u001b[2J', 'bad\u202e', 'x'.repeat(8193)]) {
                const failed = yield* Effect.void.pipe(
                    Effect.provide(
                        telemetryLayer({ messages: { bad: text }, attributes: {} }).pipe(Layer.provide(capture.sink))
                    ),
                    Effect.exit
                );
                expect(Exit.isFailure(failed)).toBe(true);
            }
            const invalid = yield* Effect.void.pipe(
                Effect.provide(telemetryLayer(policy).pipe(Layer.provide(capture.sink))),
                Effect.withConfigProvider(ConfigProvider.fromMap(new Map([['telemetry.capacity', 'SECRET_INVALID']]))),
                Effect.exit
            );
            expect(Exit.isFailure(invalid)).toBe(true);
            expect(JSON.stringify(invalid)).not.toContain('SECRET_INVALID');
        }
    );

/**
 * Saturate a bounded queue while its worker is blocked.
 *
 * @returns The scenario that floods a blocked exporter from concurrent producers and checks queue health.
 */
const boundConcurrentProducers = () =>
    Effect.gen(
        /**
         * Verify producers complete with bounded acceptance and counted drops.
         *
         * A barrier-held sink makes queue saturation deterministic without timing producer latency.
         */ function* () {
            const started = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const sink = Layer.succeed(TelemetrySink, {
                /**
                 * Signal that the worker holds one record, then block until assertions release it.
                 *
                 * @returns An effect that signals entry and then waits for release.
                 */
                write: () => Deferred.succeed(started, undefined).pipe(Effect.zipRight(Deferred.await(release))),
                flush: Effect.void,
            });
            yield* Effect.gen(
                /**
                 * Separate the worker-held record from the three queue slots before concurrent saturation.
                 *
                 * Waiting for worker entry makes accepted=4 deterministic: one in flight plus three queued.
                 */ function* () {
                    yield* Effect.logInfo('app.ready');
                    yield* Deferred.await(started);
                    yield* Effect.forEach(
                        Array.from({ length: 40 }).keys(),
                        /**
                         * Emit independently without waiting for exporter progress.
                         *
                         * @returns An effect that logs one ready record.
                         */
                        () => Effect.logInfo('app.ready'),
                        {
                            concurrency: 'unbounded',
                            discard: true,
                        }
                    );
                    const control = yield* TelemetryControl;
                    expect(yield* control.health).toMatchObject({ accepted: 4, completed: 0, dropped: 37 });
                    yield* Deferred.succeed(release, undefined);
                    yield* control.flush;
                    expect(yield* control.health).toMatchObject({ completed: 4, failed: 0 });
                }
            ).pipe(Effect.provide(telemetryLayer(policy, config(3)).pipe(Layer.provide(sink))));
        }
    );

/**
 * Exercise typed exporter failures and defects through the same boundary.
 *
 * @returns The scenario that injects a typed exporter failure and a defect and checks drain health.
 */
const reportSinkErrors = () =>
    Effect.gen(
        /**
         * Verify failed drain diagnostics are bounded and do not fail the logging producer.
         *
         * Typed failure and defect must share the same containment boundary, not merely the same sanitized text.
         */ function* () {
            for (const failure of [
                Effect.fail(new TelemetrySinkFailure({ reason: 'unavailable' })),
                Effect.die(new Error('SECRET_DEFECT')),
            ]) {
                const sink = Layer.succeed(TelemetrySink, {
                    /**
                     * Inject the selected sink failure on every write.
                     *
                     * @returns The selected failing effect.
                     */
                    write: () => failure,
                    flush: Effect.void,
                });
                yield* Effect.gen(
                    /**
                     * Observe explicit drain failure separately from successful business logging.
                     *
                     * Only explicit control.flush is expected to fail; the producer must remain usable despite exporter
                     * faults.
                     */ function* () {
                        yield* Effect.logInfo('app.ready');
                        const control = yield* TelemetryControl;
                        const flush = yield* Effect.exit(control.flush);
                        expect(Exit.isFailure(flush)).toBe(true);
                        expect(JSON.stringify(flush)).not.toContain('SECRET_DEFECT');
                        expect(yield* control.health).toMatchObject({ accepted: 1, completed: 1, failed: 1 });
                    }
                ).pipe(Effect.provide(telemetryLayer(policy).pipe(Layer.provide(sink))));
            }
        }
    );

/**
 * Close a telemetry scope with a permanently stalled exporter.
 *
 * @returns The scenario that closes a scope over a stalled exporter and checks interruption and health.
 */
const interruptStalledExporter = () =>
    Effect.gen(
        /**
         * Verify bounded shutdown interrupts writes and retains failed-drain health.
         *
         * Keep control outside the scope so shutdown health can be inspected after its worker is finalized.
         */ function* () {
            const interrupted = yield* Ref.make(false);
            let saved: Context.Tag.Service<typeof TelemetryControl> | undefined;
            const sink = Layer.succeed(TelemetrySink, {
                /**
                 * Stall writes while recording cancellation by timeout or scope cleanup.
                 *
                 * @returns An effect that never completes and records its interruption.
                 */
                write: () =>
                    Effect.never.pipe(
                        Effect.onInterrupt(
                            /**
                             * Record that shutdown canceled the blocked exporter.
                             *
                             * @returns An effect that marks the write as interrupted.
                             */
                            () => Ref.set(interrupted, true)
                        )
                    ),
                flush: Effect.never,
            });
            const fiber = yield* Effect.gen(
                /** Return from business logging with work still pending at scope closure. */ function* () {
                    saved = yield* TelemetryControl;
                    yield* Effect.logInfo('app.ready');
                }
            ).pipe(Effect.provide(telemetryLayer(policy, config(2, true, 20)).pipe(Layer.provide(sink))), Effect.fork);
            yield* TestClock.adjust('100 millis');
            yield* Fiber.join(fiber);
            expect(yield* Ref.get(interrupted)).toBe(true);
            expect(saved === undefined ? undefined : yield* saved.health).toMatchObject({
                closed: true,
                shutdownFailed: true,
            });
        }
    );

/**
 * Interrupt a live telemetry scope after a log has been submitted.
 *
 * @returns The scenario that interrupts a scope after a log and checks the drained record.
 */
const releaseWorkerOnInterruption = () =>
    Effect.gen(
        /**
         * Verify scope interruption drains its accepted record before returning.
         *
         * The barrier proves the record was submitted before cancellation rather than racing logger acquisition.
         */ function* () {
            const capture = yield* collector;
            const started = yield* Deferred.make<void>();
            const fiber = yield* Effect.logInfo('app.ready').pipe(
                Effect.zipRight(Deferred.succeed(started, undefined)),
                Effect.zipRight(Effect.never),
                Effect.provide(telemetryLayer(policy).pipe(Layer.provide(capture.sink))),
                Effect.fork
            );
            yield* Deferred.await(started);
            yield* Fiber.interrupt(fiber);
            expect(
                (yield* Ref.get(capture.records)).map(
                    /**
                     * Compare exactly the records drained during interruption cleanup.
                     *
                     * @param entry - One exported telemetry record.
                     * @returns The record code.
                     */
                    (entry) => entry.code
                )
            ).toEqual(['app.ready']);
        }
    );

/**
 * Install shared, nested and sequential telemetry scopes.
 *
 * @returns The scenario that merges, nests and reacquires one layer and checks for duplicate records.
 */
const avoidDuplicateRecords = () =>
    Effect.gen(
        /**
         * Verify layer memoization and logger restoration avoid duplicate export.
         *
         * Merge the identical layer instance, then nest and reacquire it to cover distinct ownership patterns.
         */ function* () {
            const capture = yield* collector;
            const live = telemetryLayer(policy).pipe(Layer.provide(capture.sink));
            yield* Effect.logInfo('app.ready').pipe(Effect.provide(Layer.merge(live, live)));
            const nested = Effect.logInfo('app.ready').pipe(Effect.withSpan('action.run'), Effect.provide(live));
            yield* nested.pipe(Effect.provide(live));
            yield* Effect.logInfo('app.ready').pipe(Effect.provide(live));
            expect(
                (yield* Ref.get(capture.records)).map(
                    /**
                     * Compare the exact sequence without discarding duplicate codes.
                     *
                     * @param entry - One exported telemetry record.
                     * @returns The record code.
                     */
                    (entry) => entry.code
                )
            ).toEqual(['app.ready', 'app.ready', 'action.run', 'app.ready']);
        }
    );

/**
 * Fail both configuration and a required dependency under bootstrap telemetry.
 *
 * @returns The scenario that fails configuration and a required dependency under bootstrap telemetry.
 */
const surviveBootstrapFailure = () =>
    Effect.gen(
        /**
         * Verify startup failures remain visible without leaking configuration names or readiness signals.
         *
         * Install bootstrap independently of the failing acquisition so its logger survives main-layer failure.
         */ function* () {
            const capture = yield* collector;
            const acquisitions: ReadonlyArray<Effect.Effect<void, TelemetrySinkFailure>> = [
                Config.string('MISSING_SECRET').pipe(
                    Effect.asVoid,
                    Effect.mapError(
                        /**
                         * Replace private configuration diagnostics with a bounded sink failure.
                         *
                         * @returns A sink failure with the configuration reason.
                         */
                        () => new TelemetrySinkFailure({ reason: 'configuration' })
                    )
                ),
                Effect.fail(new TelemetrySinkFailure({ reason: 'unavailable' })),
            ];
            for (const acquisition of acquisitions) {
                const result = yield* acquisition.pipe(
                    Effect.tapErrorCause(
                        /**
                         * Emit only the allowlisted startup-failure code, never the underlying cause.
                         *
                         * @returns An effect that logs the bootstrap failure code.
                         */
                        () => Effect.logError('bootstrap.failure')
                    ),
                    Effect.provide(bootstrapTelemetryLayer().pipe(Layer.provide(capture.sink))),
                    Effect.withConfigProvider(ConfigProvider.fromMap(new Map())),
                    Effect.exit
                );
                expect(Exit.isFailure(result)).toBe(true);
            }
            const records = yield* Ref.get(capture.records);
            expect(
                records.map(
                    /**
                     * Compare one bounded failure diagnostic per attempted acquisition.
                     *
                     * @param entry - One exported telemetry record.
                     * @returns The record code.
                     */
                    (entry) => entry.code
                )
            ).toEqual(['bootstrap.failure', 'bootstrap.failure']);
            expect(JSON.stringify(records)).not.toContain('SECRET');
            expect(JSON.stringify(records)).not.toContain('ready');
        }
    );

/**
 * Acquire the main file logger with deliberately missing configuration.
 *
 * @returns The scenario that acquires the file logger without configuration under a console bootstrap.
 */
const installConsoleOnlyBootstrap = () =>
    Effect.gen(
        /**
         * Verify an independent console bootstrap reports acquisition failure.
         *
         * Bootstrap must be outside file-layer acquisition because the file logger cannot report its own missing
         * Config.
         */ function* () {
            const output = yield* Ref.make<ReadonlyArray<string>>([]);
            const bootstrap = bootstrapTelemetryLayer().pipe(
                Layer.provide(
                    consoleLoggerLayer(
                        /**
                         * Capture rendered bootstrap text without a live terminal dependency.
                         *
                         * @param text - Rendered console text.
                         * @returns An effect that appends the text to the captured output.
                         */
                        (text) =>
                            Ref.update(
                                output,
                                /**
                                 * Preserve console emission order.
                                 *
                                 * @param all - Console output captured so far.
                                 * @returns A new list with the text appended.
                                 */
                                (all) => [...all, text]
                            )
                    )
                )
            );
            const result = yield* Effect.void.pipe(
                Effect.provide(serverLoggerLayer()),
                Effect.tapErrorCause(
                    /**
                     * Report acquisition failure without serializing its cause.
                     *
                     * @returns An effect that logs the bootstrap failure code.
                     */
                    () => Effect.logError('bootstrap.failure')
                ),
                Effect.provide(bootstrap),
                Effect.withConfigProvider(ConfigProvider.fromMap(new Map())),
                Effect.exit
            );
            expect(Exit.isFailure(result)).toBe(true);
            expect((yield* Ref.get(output))[0]).toContain('Bootstrap failed;');
            const consoleLayer = consoleLoggerLayer();
            yield* Effect.gen(
                /** Smoke-test the default console writer independently of the capture fixture. */ function* () {
                    yield* (yield* TelemetrySink).write(record);
                }
            ).pipe(Effect.provide(consoleLayer));
        }
    ).pipe(Effect.provide(NodeFileSystem.layer));

/**
 * Inject boundary and fractional queue/timeout limits.
 *
 * @returns The scenario that acquires telemetry with each invalid limit and expects failure.
 */
const rejectInvalidLimits = () =>
    Effect.gen(
        /**
         * Verify invalid configuration fails acquisition without exporting records.
         *
         * Keep a valid sink available; an unrelated sink failure must not masquerade as limit validation.
         */ function* () {
            const capture = yield* collector;
            for (const invalid of [config(0), config(4097), config(1, true, 0), config(1, true, 10001), config(1.5)]) {
                const result = yield* Effect.void.pipe(
                    Effect.provide(telemetryLayer(policy, invalid).pipe(Layer.provide(capture.sink))),
                    Effect.exit
                );
                expect(Exit.isFailure(result)).toBe(true);
            }
            expect(yield* Ref.get(capture.records)).toEqual([]);
        }
    );

/**
 * Vary optional telemetry while mandatory audit remains unavailable.
 *
 * @returns The scenario that runs a failing audit with telemetry off and on and expects failure.
 */
const keepMandatoryAudit = () =>
    Effect.gen(
        /**
         * Verify observability opt-out cannot make failing mandatory audit succeed.
         *
         * Audit is a separate required service; test its failure under both telemetry enablement modes.
         */ function* () {
            /** Represent mandatory persistence independently of optional telemetry export. */
            class MandatoryAudit extends Context.Tag('test/MandatoryAudit')<
                MandatoryAudit,
                { readonly persist: Effect.Effect<void, 'audit-unavailable'> }
            >() {}
            const capture = yield* collector;
            for (const enabled of [false, true]) {
                const result = yield* Effect.gen(
                    /** Log optionally, then require the independently failing audit operation. */ function* () {
                        yield* Effect.logInfo('app.ready');
                        yield* (yield* MandatoryAudit).persist;
                    }
                ).pipe(
                    Effect.provide(telemetryLayer(policy, config(8, enabled)).pipe(Layer.provide(capture.sink))),
                    Effect.provideService(MandatoryAudit, {
                        persist: Effect.fail<'audit-unavailable'>('audit-unavailable'),
                    }),
                    Effect.exit
                );
                expect(Exit.isFailure(result)).toBe(true);
            }
            expect((yield* Ref.get(capture.records)).length).toBe(1);
            const noOp = Layer.succeed(TelemetrySink, {
                /**
                 * Discard telemetry records without supplying audit persistence.
                 *
                 * @returns An effect that discards the record.
                 */
                write: () => Effect.void,
                flush: Effect.void,
            });
            yield* Effect.logInfo('app.ready').pipe(Effect.provide(telemetryLayer(policy).pipe(Layer.provide(noOp))));
        }
    );

describe(
    'central Effect telemetry',
    /** Register central projection, isolation and lifecycle regression cases. */ () => {
        it.effect(
            'correlates action -> resource -> asynchronous observer without feature exporters',
            correlateActionResourceObserver
        );

        it.effect('redacts raw values, errors, Cause, span attributes/events and all four profiles', redactRawValues);

        it.effect('does not forward opaque context or rich parent spans to an ambient tracer', withholdOpaqueContext);

        it.effect(
            'retains safe span metadata, durations and an explicit asynchronous handoff parent',
            retainSafeSpanMetadata
        );

        it.effect(
            'preserves trusted multiline bytes and rejects control-bearing catalog/config',
            preserveTrustedMultilineBytes
        );

        it.effect('bounds concurrent producers and never waits on an unavailable exporter', boundConcurrentProducers);

        it.effect('reports sink errors/defects without serializing them or failing business work', reportSinkErrors);

        it.effect(
            'timeouts and scope shutdown interrupt a stalled exporter and expose failed drain',
            interruptStalledExporter
        );

        it.effect(
            'flush on interruption releases the worker and restores the previous logger',
            releaseWorkerOnInterruption
        );

        it.effect('repeated acquisition and nested installation do not duplicate records', avoidDuplicateRecords);

        it.effect(
            'bootstrap failure diagnostics survive main Config and required-layer failure',
            surviveBootstrapFailure
        );

        it.effect('installs a console-only bootstrap before even file Config acquisition', installConsoleOnlyBootstrap);

        it.effect('rejects invalid injected limits without acquiring a worker', rejectInvalidLimits);

        it.effect('telemetry opt-out and no-op exporter do not provide or disable mandatory audit', keepMandatoryAudit);
    }
);

/**
 * Exercise clock-driven and concurrent size-driven file rotation.
 *
 * @returns The scenario that crosses midnight and writes under size pressure, then checks rotation, retention and permissions.
 */
const rotateAtUtcMidnight = () =>
    Effect.gen(
        /**
         * Verify bounded private JSONL files, retention cleanup and directory-lock release.
         *
         * Cross UTC midnight by one millisecond before size pressure, isolating date rotation from volume rotation.
         */ function* () {
            const fs = yield* FileSystem.FileSystem;
            const directory = yield* fs.makeTempDirectoryScoped();
            const output = yield* Ref.make<ReadonlyArray<string>>([]);
            yield* TestClock.setTime(new Date('2026-11-15T23:59:59.999Z'));
            yield* Effect.gen(
                /**
                 * Inspect rotation while the logger owns its directory and apply retention before shutdown.
                 *
                 * Concurrent writes must retain complete decodable records within both count and byte bounds.
                 */ function* () {
                    const sink = yield* TelemetrySink;
                    yield* sink.write(record);
                    yield* TestClock.adjust('1 millis');
                    yield* sink.write({ ...record, text: policy.messages['banner.fixture'] ?? '' });
                    expect(
                        (yield* fs.readDirectory(directory)).filter(
                            /**
                             * Exclude the active lock when checking date rotation.
                             *
                             * @param file - One entry name from the temporary log directory.
                             * @returns Whether the entry is a log file.
                             */
                            (file) => file.endsWith('.jsonl')
                        )
                    ).toEqual(['2026-11-15.000000.jsonl', '2026-11-16.000000.jsonl']);
                    yield* Effect.forEach(
                        Array.from({ length: 20 }).keys(),
                        /**
                         * Produce distinguishable records large enough to trigger size rotation.
                         *
                         * @param index - Position of the record in the burst.
                         * @returns An effect that writes one large record coded with its position.
                         */
                        (index) => sink.write({ ...record, code: `item.${index}`, text: 'X'.repeat(300) }),
                        { concurrency: 'unbounded', discard: true }
                    );
                    const files = (yield* fs.readDirectory(directory))
                        .filter(
                            /**
                             * Count only retained log files, not coordination metadata.
                             *
                             * @param file - One entry name from the temporary log directory.
                             * @returns Whether the entry is a log file.
                             */
                            (file) => file.endsWith('.jsonl')
                        )
                        .sort();
                    expect(files.length).toBe(3);
                    for (const file of files) {
                        const stat = yield* fs.stat(`${directory}/${file}`);
                        expect(Number(stat.size)).toBeLessThanOrEqual(1024);
                        expect(stat.mode & 0o777).toBe(0o600);
                        const lines = (yield* fs.readFileString(`${directory}/${file}`)).trimEnd().split('\n');
                        for (const line of lines) {
                            const decoded = yield* Schema.decode(Schema.parseJson(TelemetryRecord))(line);
                            expect(decoded.version).toBe(1);
                        }
                    }
                    yield* TestClock.adjust('2 days');
                    yield* sink.write(record);
                    expect(
                        (yield* fs.readDirectory(directory)).filter(
                            /**
                             * Compare log retention after advancing beyond the day limit.
                             *
                             * @param file - One entry name from the temporary log directory.
                             * @returns Whether the entry is a log file.
                             */
                            (file) => file.endsWith('.jsonl')
                        )
                    ).toEqual(['2026-11-18.000000.jsonl']);
                    yield* sink.flush;
                }
            ).pipe(
                Effect.provide(
                    serverLoggerLayer(
                        Config.succeed(fileOptions(directory)),
                        /**
                         * Capture console output alongside persisted records.
                         *
                         * @param text - Rendered console text.
                         * @returns An effect that appends the text to the captured output.
                         */
                        (text) =>
                            Ref.update(
                                output,
                                /**
                                 * Retain rendered banner bytes in write order.
                                 *
                                 * @param all - Console output captured so far.
                                 * @returns A new list with the text appended.
                                 */
                                (all) => [...all, text]
                            )
                    )
                )
            );
            expect((yield* Ref.get(output))[1]?.split('\n').slice(1).join('\n')).toBe(
                policy.messages['banner.fixture']
            );
            expect(yield* fs.exists(`${directory}/.eventiva-telemetry.lock`)).toBe(false);
        }
    ).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer));

/**
 * Inject oversized writes, a disk path collision and unsafe permissions.
 *
 * @returns The scenario that writes an oversized record, replaces the log file with a directory and loosens permissions.
 */
const preserveConsoleOnDiskOutage = () =>
    Effect.gen(
        /**
         * Verify console continuity and private file-layer failures under separate disk hazards.
         *
         * Replace only the active log file with a directory so the next write fails after logger acquisition succeeds.
         */ function* () {
            const fs = yield* FileSystem.FileSystem;
            const directory = yield* fs.makeTempDirectoryScoped();
            const output = yield* Ref.make<ReadonlyArray<string>>([]);
            yield* Effect.gen(
                /**
                 * Compare rejected disk writes with independently captured console attempts.
                 *
                 * Force a path-type collision after one successful write, keeping acquisition and runtime outage
                 * failures distinct.
                 */ function* () {
                    const sink = yield* TelemetrySink;
                    expect(Exit.isFailure(yield* Effect.exit(sink.write({ ...record, text: 'X'.repeat(2000) })))).toBe(
                        true
                    );
                    yield* sink.write(record);
                    const file = (yield* fs.readDirectory(directory)).find(
                        /**
                         * Locate the active file to replace with an unwritable path shape.
                         *
                         * @param name - One entry name from the temporary log directory.
                         * @returns Whether the entry is a log file.
                         */
                        (name) => name.endsWith('.jsonl')
                    );
                    if (file === undefined) return yield* Effect.dieMessage('expected fixture file');
                    yield* fs.remove(`${directory}/${file}`);
                    yield* fs.makeDirectory(`${directory}/${file}`);
                    expect(Exit.isFailure(yield* Effect.exit(sink.write(record)))).toBe(true);
                }
            ).pipe(
                Effect.provide(
                    serverLoggerLayer(
                        Config.succeed(fileOptions(directory)),
                        /**
                         * Capture console attempts even when the disk side rejects records.
                         *
                         * @param text - Rendered console text.
                         * @returns An effect that appends the text to the captured output.
                         */
                        (text) =>
                            Ref.update(
                                output,
                                /**
                                 * Preserve all attempted console emissions.
                                 *
                                 * @param all - Console output captured so far.
                                 * @returns A new list with the text appended.
                                 */
                                (all) => [...all, text]
                            )
                    )
                )
            );
            expect((yield* Ref.get(output)).length).toBe(3);
            yield* fs.chmod(directory, 0o755);
            const invalid = yield* Effect.void.pipe(
                Effect.provide(serverLoggerLayer(Config.succeed(fileOptions(directory)))),
                Effect.exit
            );
            expect(Exit.isFailure(invalid)).toBe(true);
            expect(JSON.stringify(invalid)).not.toContain(directory);
        }
    ).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer));

/**
 * Contend two distinct logger layers for one disposable directory.
 *
 * @returns The scenario that acquires a second owner while the first holds the directory, then reacquires.
 */
const rejectSecondDirectoryOwner = () =>
    Effect.gen(
        /**
         * Verify exclusive directory ownership is released for later reacquisition.
         *
         * Separate layer instances prevent memoization from masking a real second-owner acquisition.
         */ function* () {
            const fs = yield* FileSystem.FileSystem;
            const directory = yield* fs.makeTempDirectoryScoped();
            const first = serverLoggerLayer(
                Config.succeed(fileOptions(directory)),
                /**
                 * Silence the first owner's console without affecting disk ownership.
                 *
                 * @returns An effect that writes nothing.
                 */
                () => Effect.void
            );
            const second = serverLoggerLayer(
                Config.succeed(fileOptions(directory)),
                /**
                 * Silence the competing owner's console independently.
                 *
                 * @returns An effect that writes nothing.
                 */
                () => Effect.void
            );
            yield* Effect.gen(
                /**
                 * Attempt competing acquisition while the first owner remains usable.
                 *
                 * A failed competitor must neither steal nor release the first scope's directory ownership.
                 */ function* () {
                    const result = yield* Effect.void.pipe(Effect.provide(second), Effect.exit);
                    expect(Exit.isFailure(result)).toBe(true);
                    yield* (yield* TelemetrySink).write(record);
                }
            ).pipe(Effect.provide(first));
            yield* Effect.gen(
                /** Reacquire the same directory only after the first scope releases its lock. */ function* () {
                    yield* (yield* TelemetrySink).write(record);
                }
            ).pipe(Effect.provide(second));
            expect(
                (yield* fs.readDirectory(directory)).filter(
                    /**
                     * Count files written by the two sequential owners.
                     *
                     * @param file - One entry name from the temporary log directory.
                     * @returns Whether the entry is a log file.
                     */
                    (file) => file.endsWith('.jsonl')
                ).length
            ).toBe(2);
        }
    ).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer));

/**
 * Decode private path and malformed numeric configuration.
 *
 * @returns The scenario that decodes a private path and malformed numbers and checks every rendering.
 */
const useRedactedPathConfig = () =>
    Effect.gen(
        /**
         * Verify configuration values and failures remain private under JSON, string and inspection rendering.
         *
         * Check both failed acquisition and successful Config decoding because either diagnostic path can reveal
         * secrets.
         */ function* () {
            const provider = ConfigProvider.fromMap(
                new Map([
                    ['telemetryFile.directory', '/SECRET_PATH'],
                    ['telemetryFile.maxFiles', 'SECRET_NUMBER'],
                ])
            );
            const result = yield* Effect.void.pipe(
                Effect.provide(serverLoggerLayer()),
                Effect.withConfigProvider(provider),
                Effect.exit
            );
            expect(Exit.isFailure(result)).toBe(true);
            expect(JSON.stringify(result)).not.toContain('SECRET');
            const value = yield* serverLoggerConfig.pipe(
                Effect.withConfigProvider(
                    ConfigProvider.fromMap(new Map([['telemetryFile.directory', '/SECRET_PATH']]))
                )
            );
            expect(JSON.stringify(value)).not.toContain('SECRET_PATH');
            expect(String(value.directory)).not.toContain('SECRET_PATH');
            expect(inspect(value)).not.toContain('SECRET_PATH');
            expect(inspect(result)).not.toContain('SECRET');
        }
    ).pipe(Effect.provide(NodeFileSystem.layer));

/**
 * Exercise record validation, retention on restart and exhausted file sequence bounds.
 *
 * @returns The scenario that rejects invalid records, a failing console and exhausted restart sequences.
 */
const decodeInvalidExporterRecords = () =>
    Effect.gen(
        /**
         * Verify local sink failures preserve unsafe existing files rather than silently truncating them.
         *
         * Seed restart state explicitly to distinguish retention cleanup from oversized-file and sequence-exhaustion
         * rejection.
         */ function* () {
            const fs = yield* FileSystem.FileSystem;
            const directory = yield* fs.makeTempDirectoryScoped();
            yield* fs.writeFileString(`${directory}/1970-01-01.000000.jsonl`, 'old', { mode: 0o600 });
            yield* TestClock.setTime(new Date('2026-11-15T12:00:00Z'));
            const live = serverLoggerLayer(Config.succeed(fileOptions(directory)));
            yield* Effect.gen(
                /**
                 * Check invalid record rejection and startup retention before a valid disk write.
                 *
                 * Retention is an acquisition duty; it must not depend on the first record passing validation.
                 */ function* () {
                    const sink = yield* TelemetrySink;
                    expect(Exit.isFailure(yield* Effect.exit(sink.write({ ...record, text: 'bad\rFORGED' })))).toBe(
                        true
                    );
                    expect(yield* fs.exists(`${directory}/1970-01-01.000000.jsonl`)).toBe(false);
                    yield* sink.write(record);
                }
            ).pipe(Effect.provide(live));
            const brokenConsole = consoleLoggerLayer(
                /**
                 * Fail console output through the typed exporter error channel.
                 *
                 * @returns An effect that fails as unavailable.
                 */
                () => Effect.fail(new TelemetrySinkFailure({ reason: 'unavailable' }))
            );
            yield* Effect.gen(
                /**
                 * Verify console write failure and unsafe control text rejection without a file layer.
                 *
                 * A payload-free flush remains valid despite the console writer's typed failure.
                 */ function* () {
                    const sink = yield* TelemetrySink;
                    expect(Exit.isFailure(yield* Effect.exit(sink.write(record)))).toBe(true);
                    expect(Exit.isFailure(yield* Effect.exit(sink.write({ ...record, text: '\u001b[2J' })))).toBe(true);
                    yield* sink.flush;
                }
            ).pipe(Effect.provide(brokenConsole));
            yield* fs.writeFileString(`${directory}/2026-11-15.999999.jsonl`, 'x'.repeat(1025), {
                mode: 0o600,
            });
            expect(Exit.isFailure(yield* Effect.void.pipe(Effect.provide(live), Effect.exit))).toBe(true);
            expect((yield* fs.readFileString(`${directory}/2026-11-15.999999.jsonl`)).length).toBe(1025);
            yield* fs.remove(`${directory}/2026-11-15.999999.jsonl`);
            yield* fs.writeFileString(`${directory}/2026-11-15.999999.jsonl`, '', { mode: 0o600 });
            yield* Effect.gen(
                /** Reject rollover when the greatest permitted sequence already exists. */ function* () {
                    expect(Exit.isFailure(yield* Effect.exit((yield* TelemetrySink).write(record)))).toBe(true);
                }
            ).pipe(Effect.provide(live));
        }
    ).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer));

describe(
    'Node local sink',
    /** Register disposable filesystem regression cases for local telemetry persistence. */ () => {
        it.effect('rotates at UTC midnight; enforces days, size, count and private permissions', rotateAtUtcMidnight);

        it.effect(
            'preserves console on disk outage, bounds oversized records and rejects unsafe directories',
            preserveConsoleOnDiskOutage
        );

        it.effect('rejects a second directory owner and supports clean reacquisition', rejectSecondDirectoryOwner);

        it.effect('uses redacted path Config with safe errors for malformed numeric inputs', useRedactedPathConfig);

        it.effect(
            'decodes invalid exporter records, reports console failure and enforces restart bounds',
            decodeInvalidExporterRecords
        );
    }
);

it(
    'keeps exact typed exporter, environment and layer boundaries',
    /**
     * Lock public exporter requirements and typed failures with compile-time assertions.
     *
     * Compose the real layers as a type witness without running filesystem-dependent production acquisition.
     */ () => {
        expectTypeOf<Parameters<typeof telemetryLayer>[0]>().toEqualTypeOf<TelemetryPolicy>();
        expectTypeOf<ReturnType<typeof telemetryLayer>>().toEqualTypeOf<
            Layer.Layer<TelemetryControl, TelemetrySinkFailure, TelemetrySink>
        >();
        expectTypeOf<ReturnType<typeof bootstrapTelemetryLayer>>().toEqualTypeOf<
            Layer.Layer<TelemetryControl, TelemetrySinkFailure, TelemetrySink>
        >();
        expectTypeOf<ReturnType<typeof serverLoggerLayer>>().toEqualTypeOf<
            Layer.Layer<TelemetrySink, TelemetrySinkFailure, FileSystem.FileSystem>
        >();
        expectTypeOf<ReturnType<Context.Tag.Service<typeof TelemetrySink>['write']>>().toEqualTypeOf<
            Effect.Effect<void, TelemetrySinkFailure>
        >();
        expectTypeOf<TelemetrySinkFailure>().toExtend<Cause.YieldableError>();
        expectTypeOf<TelemetrySinkFailure['reason']>().toEqualTypeOf<
            'configuration' | 'unavailable' | 'write' | 'flush' | 'timeout' | 'invalid-record'
        >();
        expectTypeOf<TelemetrySinkFailure['_tag']>().toEqualTypeOf<'TelemetrySinkFailure'>();
        expectTypeOf<Context.Tag.Service<typeof TelemetryControl>['health']>().toEqualTypeOf<
            Effect.Effect<import('@eventiva/runtime/telemetry').TelemetryHealth>
        >();
        expectTypeOf<Config.Config.Success<typeof telemetryConfig>>().toEqualTypeOf<{
            enabled: boolean;
            capacity: number;
            timeoutMs: number;
        }>();
        expectTypeOf<{
            /** Deliberately incompatible string-only writer used as a negative type witness. */ write: (
                input: string
            ) => Effect.Effect<void>;
            flush: Effect.Effect<void>;
        }>().not.toExtend<Context.Tag.Service<typeof TelemetrySink>>();
        expectTypeOf<{ version: 2 }>().not.toExtend<TelemetryRecord>();
        const Bootstrap = bootstrapTelemetryLayer().pipe(Layer.provide(consoleLoggerLayer()));
        const Local = telemetryLayer(policy).pipe(
            Layer.provide(serverLoggerLayer()),
            Layer.provide(NodeFileSystem.layer)
        );
        const program = Effect.logInfo('app.ready').pipe(
            Effect.withSpan('module.start'),
            Effect.provide(Local),
            Effect.fork,
            Effect.flatMap(Fiber.await),
            Effect.flatten,
            Effect.catchAllCause(
                /**
                 * Replace service failure with a bounded bootstrap diagnostic and typed error.
                 *
                 * @returns An effect that logs the service failure code and then fails as unavailable.
                 */
                () =>
                    Effect.logError('bootstrap.service-failed').pipe(
                        Effect.zipRight(Effect.fail(new TelemetrySinkFailure({ reason: 'unavailable' })))
                    )
            ),
            Effect.provide(Bootstrap)
        );
        expectTypeOf(program).toEqualTypeOf<Effect.Effect<void, TelemetrySinkFailure>>();
    }
);

/** Upper bound on local sources one import graph may hold; a larger graph fails loudly instead of being truncated. */
const maxGraphSources = 10_000;
/** Upper bound on syntax nodes scanned in one source; a larger source fails loudly instead of being truncated. */
const maxSourceNodes = 1_000_000;

/**
 * List every syntax node of one source in depth-first pre-order, the order a recursive walk visits them, using an
 * explicit stack and failing with an Error when the source holds more than {@link maxSourceNodes} nodes.
 *
 * @param source - Parsed source file to walk.
 * @returns The source and all its descendants, parents before children and siblings in source order.
 */
const preorder = (source: ts.SourceFile): Array<ts.Node> => {
    const nodes: Array<ts.Node> = [];
    const pending: Array<ts.Node> = [source];
    for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
        if (nodes.length >= maxSourceNodes)
            throw new Error(`${source.fileName} has more than ${maxSourceNodes} syntax nodes`);
        nodes.push(node);
        const children: Array<ts.Node> = [];
        ts.forEachChild(
            node,
            /**
             * Collect one child without stopping the iteration.
             *
             * @param child - A direct child of the current node.
             */
            (child) => {
                children.push(child);
            }
        );
        pending.push(...children.reverse());
    }
    return nodes;
};

/**
 * Return the string specifier of a static import or export declaration.
 *
 * @param node - Syntax node to inspect.
 * @returns The specifier text, or undefined when the node is not such a declaration with a literal specifier.
 */
const declarationSpecifier = (node: ts.Node): string | undefined =>
    (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
    node.moduleSpecifier !== undefined &&
    ts.isStringLiteral(node.moduleSpecifier)
        ? node.moduleSpecifier.text
        : undefined;

/**
 * Return the string specifier of an `import('...')` type.
 *
 * @param node - Syntax node to inspect.
 * @returns The specifier text, or undefined when the node is not an import type with a literal argument.
 */
const importTypeSpecifier = (node: ts.Node): string | undefined =>
    ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)
        ? node.argument.literal.text
        : undefined;

/**
 * Return the string specifier of a literal dynamic `import('...')` call.
 *
 * @param node - Syntax node to inspect.
 * @returns The specifier text, or undefined when the node is not a dynamic import with a literal argument.
 */
const dynamicImportSpecifier = (node: ts.Node): string | undefined => {
    if (!ts.isCallExpression(node) || node.expression.kind !== ts.SyntaxKind.ImportKeyword) return undefined;
    const argument = node.arguments[0];
    return argument !== undefined && ts.isStringLiteral(argument) ? argument.text : undefined;
};

/**
 * Discover static import/export, import-type and literal dynamic-import module specifiers in source order.
 *
 * @param source - Parsed source file to scan.
 * @returns The specifier texts, in the order a depth-first walk meets them.
 */
const moduleSpecifiers = (source: ts.SourceFile): Array<string> => {
    const specifiers: Array<string> = [];
    for (const node of preorder(source)) {
        const specifier = declarationSpecifier(node) ?? importTypeSpecifier(node) ?? dynamicImportSpecifier(node);
        if (specifier !== undefined) specifiers.push(specifier);
    }
    return specifiers;
};

/** One source on the active resolution path: its edge set, its specifiers and the next specifier to resolve. */
interface GraphFrame {
    readonly file: string;
    readonly targets: Set<string>;
    readonly specifiers: ReadonlyArray<string>;
    next: number;
}

/**
 * Resolve all reachable local source edges, excluding built-in and installed dependency implementations. Sources are
 * added depth first in the order a recursive walk would add them, using an explicit stack, and the walk fails with
 * an Error when the graph would hold more than {@link maxGraphSources} sources.
 *
 * Register each source before following its edges so cyclic positive controls terminate and retain their back edge.
 *
 * @param roots - Entry source files to start from.
 * @param options - Compiler options used for module resolution.
 * @param host - Host that reads files and resolves modules.
 * @returns Each reached local source mapped to the local sources it imports.
 */
const graphFor = (
    roots: ReadonlyArray<string>,
    options: ts.CompilerOptions,
    host: ts.ModuleResolutionHost
): ReadonlyMap<string, ReadonlySet<string>> => {
    const graph = new Map<string, Set<string>>();
    const frames: Array<GraphFrame> = [];
    /**
     * Add one local source and queue its imported, reexported and import-type specifiers for resolution.
     *
     * Mark visited before following dependencies; this graph must represent cycles without looping forever.
     *
     * @param file - Absolute path of the source to add.
     */
    const addSource = (file: string): void => {
        if (graph.has(file) || file.includes('/node_modules/')) return;
        if (graph.size >= maxGraphSources) throw new Error(`import graph exceeds ${maxGraphSources} sources`);
        const text = host.readFile(file);
        expect(text, `unresolved source ${file}`).toBeDefined();
        const source = ts.createSourceFile(file, text ?? '', ts.ScriptTarget.Latest, true);
        const targets = new Set<string>();
        graph.set(file, targets);
        frames.push({ file, targets, specifiers: moduleSpecifiers(source), next: 0 });
    };
    /**
     * Resolve one specifier through the compiler host so aliases and type-only cycles obey real project semantics.
     *
     * @param frame - The importing source.
     * @param specifier - Module specifier text found in that source.
     */
    const follow = (frame: GraphFrame, specifier: string): void => {
        if (specifier.startsWith('node:')) return;
        const target = ts.resolveModuleName(specifier, frame.file, options, host).resolvedModule?.resolvedFileName;
        expect(target, `unresolved import ${specifier}`).toBeDefined();
        if (target === undefined || target.includes('/node_modules/')) return;
        frame.targets.add(target);
        addSource(target);
    };
    for (const root of roots) {
        addSource(root);
        for (let top = frames.at(-1); top !== undefined; top = frames.at(-1)) {
            const specifier = top.specifiers[top.next];
            if (specifier === undefined) frames.pop();
            else {
                top.next += 1;
                follow(top, specifier);
            }
        }
    }
    return graph;
};

/** One source on the cycle search path and the index of its next dependency to follow. */
interface CycleFrame {
    readonly dependencies: ReadonlyArray<string>;
    readonly node: string;
    next: number;
}

/**
 * Detect a back edge on the current traversal path rather than rejecting shared acyclic dependencies. The search
 * keeps the path on an explicit stack and finishes each source once, so it visits at most every source of the graph.
 *
 * @param edges - Dependency graph to search.
 * @param start - Source to start from.
 * @returns Whether a back edge is reachable from the source.
 */
const cycle = (edges: ReadonlyMap<string, ReadonlySet<string>>, start: string): boolean => {
    const onPath = new Set<string>([start]);
    const finished = new Set<string>();
    const frames: Array<CycleFrame> = [{ node: start, dependencies: [...(edges.get(start) ?? [])], next: 0 }];
    for (let top = frames.at(-1); top !== undefined; top = frames.at(-1)) {
        const dependency = top.dependencies[top.next];
        if (dependency === undefined) {
            frames.pop();
            onPath.delete(top.node);
            finished.add(top.node);
        } else if (onPath.has(dependency)) return true;
        else {
            top.next += 1;
            if (!finished.has(dependency)) {
                onPath.add(dependency);
                frames.push({ node: dependency, dependencies: [...(edges.get(dependency) ?? [])], next: 0 });
            }
        }
    }
    return false;
};

/**
 * List the local sources one source imports, in the order they were first resolved.
 *
 * @param graph - Import graph to read.
 * @param file - Source whose edges are listed, or undefined for none.
 * @returns The imported sources, empty when the source is absent from the graph.
 */
const edgesOf = (graph: ReadonlyMap<string, ReadonlySet<string>>, file: string | undefined) => [
    ...(graph.get(file ?? '') ?? []),
];

/**
 * Collect type escape hatches from both authored sources and generated declarations.
 *
 * Inspect emitted declarations too, since source-level type safety must survive the exported API surface.
 *
 * @param file - Path of the source, authored or emitted.
 * @param text - Source text to inspect.
 */
const expectNoTypeEscapes = (file: string, text: string) => {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const prohibited = preorder(source)
        .filter(
            /**
             * Select keyword escapes, assertions and non-null expressions.
             *
             * @param node - Syntax node to inspect.
             * @returns Whether the node weakens the type surface.
             */
            (node) =>
                node.kind === ts.SyntaxKind.AnyKeyword ||
                node.kind === ts.SyntaxKind.UnknownKeyword ||
                ts.isAsExpression(node) ||
                ts.isTypeAssertionExpression(node) ||
                ts.isNonNullExpression(node)
        )
        .map(
            /**
             * Report the offending source text.
             *
             * @param node - A prohibited syntax node.
             * @returns Its text.
             */
            (node) => node.getText(source)
        );
    expect(prohibited).toEqual([]);
    expect(source.text).not.toMatch(/(?:\/\/|\/\*)\s*(?:@ts-|eslint-disable)/);
};

it(
    'resolves all local import/type/reexport edges and proves the telemetry diamond is acyclic',
    /**
     * Validate source and declaration boundaries using the actual TypeScript resolver.
     *
     * Compiler resolution includes type-only and reexport edges that a text import scan could miss.
     * Real compiler resolution positive control: type-only alias -> reexport -> import-type cycle.
     */ () => {
        const root = fileURLToPath(new URL('../../../', import.meta.url));
        /**
         * Resolve fixture paths relative to the repository rather than the test process working directory.
         *
         * @param paths - Path segments relative to the repository root.
         * @returns The absolute path.
         */
        const resolve = (...paths: ReadonlyArray<string>) => resolvePath(root, ...paths);
        const parsed = ts.getParsedCommandLineOfConfigFile(
            resolve('tests/telemetry/tsconfig.json'),
            {},
            {
                ...ts.sys,
                /**
                 * Fail the test if compiler configuration cannot be loaded.
                 *
                 * @param diagnostic - Diagnostic reported by the compiler.
                 * @returns Nothing; the assertion fails the test.
                 */
                onUnRecoverableConfigFileDiagnostic: (diagnostic) => expect(diagnostic.code).toBe(0),
            }
        );
        expect(parsed).toBeDefined();
        const options = parsed?.options ?? {};
        const files = [
            'packages/runtime/src/telemetry.ts',
            'packages/integrations/telemetry.server/src/logger.ts',
            'packages/contracts/src/observability.ts',
        ].map(
            /**
             * Convert each telemetry diamond entry point to a compiler-resolvable absolute path.
             *
             * @param file - Repository-relative entry point.
             * @returns The absolute path.
             */
            (file) => resolve(file)
        );
        const graph = graphFor(files, options, ts.sys);
        expect(graph.size).toBe(3);
        const contracts = files[2] ?? '';
        expect(edgesOf(graph, files[0])).toEqual([contracts]);
        expect(edgesOf(graph, files[1])).toEqual([contracts]);
        expect(edgesOf(graph, contracts)).toEqual([]);
        expect(
            files.some(
                /**
                 * Search each telemetry entry point for a dependency back edge.
                 *
                 * @param file - Telemetry entry point.
                 * @returns Whether a cycle is reachable from it.
                 */
                (file) => cycle(graph, file)
            )
        ).toBe(false);
        const composition = graphFor([resolve('apps/server/src/main.ts')], options, ts.sys);
        expect(composition.size).toBeGreaterThan(graph.size);
        expect(
            [...composition.keys()].some(
                /**
                 * Include every reachable server source in cycle detection.
                 *
                 * @param file - Reachable server source.
                 * @returns Whether a cycle is reachable from it.
                 */
                (file) => cycle(composition, file)
            )
        ).toBe(false);
        for (const file of files) expect(composition.get(file)).toEqual(graph.get(file));
        const virtual = new Map([
            ['/virtual/feature.ts', "import type { Port } from '@port'; export type Feature = Port;"],
            ['/virtual/port.ts', "export type { Backend as Port } from './bridge.ts';"],
            ['/virtual/bridge.ts', "export type Backend = import('./feature.ts').Feature;"],
        ]);
        const bad = graphFor(
            ['/virtual/feature.ts'],
            { ...options, paths: { '@port': ['/virtual/port.ts'] } },
            {
                /**
                 * Restrict compiler file existence checks to the virtual cycle fixture.
                 *
                 * @param file - Path the compiler checks.
                 * @returns Whether the path is one of the virtual sources.
                 */
                fileExists: (file) => virtual.has(file),
                /**
                 * Read virtual source without falling back to the real filesystem.
                 *
                 * @param file - Path the compiler reads.
                 * @returns The virtual source text, or nothing for other paths.
                 */
                readFile: (file) => virtual.get(file),
                /**
                 * Expose only the fixture directory to module resolution.
                 *
                 * @param directory - Directory the compiler checks.
                 * @returns Whether the directory is the virtual fixture directory.
                 */
                directoryExists: (directory) => directory === '/virtual',
                /**
                 * Anchor relative virtual imports in their synthetic directory.
                 *
                 * @returns The virtual fixture directory.
                 */
                getCurrentDirectory: () => '/virtual',
            }
        );
        expect(bad.size).toBe(3);
        expect(cycle(bad, '/virtual/feature.ts')).toBe(true);
        const declarations = new Map<string, string>();
        const program = ts.createProgram(files, {
            ...options,
            noEmit: false,
            emitDeclarationOnly: true,
            rootDir: resolve('.'),
        });
        expect(ts.getPreEmitDiagnostics(program)).toHaveLength(0);
        const emitted = program.emit(
            undefined,
            /**
             * Capture declaration output in memory without writing build artifacts.
             *
             * Only consumer-visible declarations belong in the surface audit, not incidental JavaScript output.
             *
             * @param file - Path of the emitted output.
             * @param text - Emitted output text.
             */
            (file, text) => {
                if (file.endsWith('.d.ts')) declarations.set(file, text);
            }
        );
        expect(emitted.emitSkipped).toBe(false);
        expect(emitted.diagnostics).toHaveLength(0);
        expect(declarations.size).toBe(3);
        const authored = [
            ...files,
            resolve('apps/server/src/main.ts'),
            resolve('tests/telemetry/src/telemetry.spec.ts'),
            resolve('tests/telemetry/src/server.spec.ts'),
            resolve('tests/telemetry/vitest.config.mts'),
        ].map(
            /**
             * Load each authored boundary source alongside its path for AST diagnostics.
             *
             * @param file - Absolute path of the authored source.
             * @returns The path paired with the file contents.
             */
            (file) => [file, readFileSync(file, 'utf8')]
        );
        for (const [file = '', text = ''] of [...authored, ...declarations]) expectNoTypeEscapes(file, text);
    },
    15000
);
