/**
 * @file packages/runtime/src/telemetry.ts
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

import { TelemetryRecord, TelemetrySink, TelemetrySinkFailure } from '@eventiva/contracts/observability';
import {
    Cause,
    Config,
    Context,
    Deferred,
    Effect,
    Exit,
    Fiber,
    FiberRef,
    FiberRefs,
    HashMap,
    HashSet,
    Layer,
    Logger,
    Option,
    Queue,
    Schema,
    Tracer,
} from 'effect';

/** Trusted static deployment declarations, not user text or remotely supplied templates. */
export const TelemetryPolicy = Schema.Struct({
    messages: Schema.Record({ key: TelemetryRecord.fields.code, value: TelemetryRecord.fields.text }).pipe(
        Schema.filter(
            /** Bound the number of static code-to-message declarations rather than accepting an unbounded lookup policy. */ (
                messages
            ) => Object.keys(messages).length <= 128
        )
    ),
    attributes: Schema.Record({
        key: TelemetryRecord.fields.code,
        value: Schema.Array(Schema.String.pipe(Schema.maxLength(96), Schema.pattern(/^[a-zA-Z0-9._-]*$/))).pipe(
            Schema.maxItems(32)
        ),
    }).pipe(
        Schema.filter(
            /** Limit approved attribute dimensions independently of each dimension's allowed values. */ (attributes) =>
                Object.keys(attributes).length <= 16
        )
    ),
});
export type TelemetryPolicy = typeof TelemetryPolicy.Type;

export const telemetryConfig = Config.all({
    enabled: Config.boolean('enabled').pipe(Config.withDefault(true)),
    capacity: Config.integer('capacity').pipe(
        Config.withDefault(256),
        Config.validate({
            message: 'invalid capacity',
            /** Bound queued minimized records to the supported memory budget. */
            validation: (n) => n >= 1 && n <= 4096,
        })
    ),
    timeoutMs: Config.integer('timeoutMs').pipe(
        Config.withDefault(1000),
        Config.validate({
            message: 'invalid timeout',
            /** Bound sink waits so telemetry cannot indefinitely delay lifecycle cleanup. */
            validation: (n) => n >= 1 && n <= 10000,
        })
    ),
}).pipe(Config.nested('telemetry'));

/** Layer-local delivery counters; completion includes failed writes and shutdown failure is reported separately. */
export interface TelemetryHealth {
    readonly accepted: number;
    readonly completed: number;
    readonly dropped: number;
    readonly failed: number;
    readonly closed: boolean;
    readonly shutdownFailed: boolean;
}

/** Flush accepted records and observe bounded delivery health without exposing queued payloads or the raw exporter. */
export class TelemetryControl extends Context.Tag('@eventiva/runtime/TelemetryControl/v1')<
    TelemetryControl,
    {
        readonly flush: Effect.Effect<void, TelemetrySinkFailure>;
        readonly health: Effect.Effect<TelemetryHealth>;
    }
>() {}

const bootstrapPolicy: TelemetryPolicy = {
    messages: {
        'bootstrap.failure': 'Bootstrap failed; configuration or required service acquisition was rejected.',
        'bootstrap.config-rejected': 'Bootstrap configuration was rejected.',
        'bootstrap.service-failed': 'A required bootstrap service failed acquisition.',
        'bootstrap.activation-failed': 'Required module activation failed; readiness was not published.',
    },
    attributes: {},
};

/** Private wrapper identity prevents nested installations from chaining exporters. */
class CentralTracer implements Tracer.Tracer {
    readonly [Tracer.TracerTypeId]: Tracer.TracerTypeId = Tracer.TracerTypeId;
    /** Execute in the current context without adding a vendor-specific ambient context manager. */
    readonly context: Tracer.Tracer['context'] = (f) => f();
    readonly original: Tracer.Tracer;
    readonly span: Tracer.Tracer['span'];
    /** Retain the original native tracer and the minimizing span factory so nested installations unwrap instead of chaining exporters. */
    constructor(original: Tracer.Tracer, span: Tracer.Tracer['span']) {
        this.original = original;
        this.span = span;
    }
}

/** The validated delivery bounds a telemetry layer runs with. */
interface TelemetrySettings {
    readonly enabled: boolean;
    readonly capacity: number;
    readonly timeoutMs: number;
}

/** One layer's decoded policy, bounded queue, sink and mutable delivery counters; never shared between layers. */
interface TelemetryPipeline {
    readonly policy: TelemetryPolicy;
    readonly config: TelemetrySettings;
    readonly sink: typeof TelemetrySink.Service;
    readonly queue: Queue.Queue<TelemetryRecord>;
    health: TelemetryHealth;
    changed: Deferred.Deferred<void>;
}

/**
 * Also validate injected Config values, not only the environment descriptor.
 *
 * @param config - The resolved telemetry settings.
 * @returns True when capacity and timeout are integers within their supported bounds.
 */
const settingsValid = (config: TelemetrySettings) =>
    Number.isInteger(config.capacity) &&
    config.capacity >= 1 &&
    config.capacity <= 4096 &&
    Number.isInteger(config.timeoutMs) &&
    config.timeoutMs >= 1 &&
    config.timeoutMs <= 10000;
/**
 * Enqueue an already minimized record synchronously, dropping on capacity rather than blocking application logging.
 *
 * Logger/tracer callbacks cannot await backpressure; overflow is a counted drop, not a second unbounded buffer.
 *
 * @param pipeline - The layer whose queue and counters change.
 * @param record - The minimized record.
 */
const offer = (pipeline: TelemetryPipeline, record: TelemetryRecord): void => {
    if (!pipeline.config.enabled || pipeline.health.closed) return;
    if (pipeline.queue.unsafeOffer(record))
        pipeline.health = { ...pipeline.health, accepted: pipeline.health.accepted + 1 };
    else pipeline.health = { ...pipeline.health, dropped: pipeline.health.dropped + 1 };
};
/**
 * Deliver one minimized record with a bounded wait and notify flush waiters even when the write fails.
 *
 * @param pipeline - The layer whose queue is drained.
 * @returns Success once the record's queue position is complete.
 */
const deliverOne = (pipeline: TelemetryPipeline) =>
    Effect.gen(
        /**
         * Deliver one minimized record with a bounded wait and notify flush waiters even when the write fails.
         *
         * Failed writes still complete their queue position so flush can finish with a failure rather than wait
         * forever.
         */ function* () {
            const record = yield* Queue.take(pipeline.queue);
            const result = yield* pipeline.sink.write(record).pipe(
                Effect.timeoutFail({
                    duration: pipeline.config.timeoutMs,
                    /** Report a fixed timeout reason without retaining sink details. */
                    onTimeout: () => new TelemetrySinkFailure({ reason: 'timeout' }),
                }),
                Effect.exit
            );
            pipeline.health = {
                ...pipeline.health,
                completed: pipeline.health.completed + 1,
                failed: pipeline.health.failed + (Exit.isFailure(result) ? 1 : 0),
            };
            const previous = pipeline.changed;
            pipeline.changed = yield* Deferred.make<void>();
            yield* Deferred.succeed(previous, undefined);
        }
    );
/**
 * Wait for completion of an accepted-record count snapshot, not for an ever-moving empty-queue condition.
 * Each worker notification marks one more completed record, so at most target rounds reach the snapshot.
 *
 * @param pipeline - The layer whose completion counter is observed.
 * @param target - The accepted-count snapshot to wait for.
 * @returns Success once that many records have completed.
 */
const waitFor = (pipeline: TelemetryPipeline, target: number): Effect.Effect<void> =>
    Effect.gen(
        /** Reobserve the current completion signal after each worker notification to avoid capturing an obsolete Deferred. */ function* () {
            for (let round = 0; round <= target; round += 1) {
                if (pipeline.health.completed >= target) return;
                yield* pipeline.changed;
            }
            return yield* Effect.dieMessage('Telemetry flush waited past its accepted-record bound.');
        }
    );
/**
 * Drain the accepted-count snapshot and sink, failing if writes failed or the bounded flush is interrupted.
 *
 * @param pipeline - The layer to flush.
 * @returns Success once accepted records and the sink are flushed without write failures.
 */
const flushOf = (pipeline: TelemetryPipeline) =>
    Effect.suspend(
        /** Drain the accepted-count snapshot and sink, failing if writes failed or the bounded flush is interrupted. */ () =>
            waitFor(pipeline, pipeline.health.accepted).pipe(
                Effect.zipRight(pipeline.sink.flush),
                Effect.zipRight(
                    Effect.suspend(
                        /** Report accumulated write failure after sink flushing rather than silently acknowledging dropped delivery attempts. */ () =>
                            pipeline.health.failed > 0
                                ? Effect.fail(new TelemetrySinkFailure({ reason: 'write' }))
                                : Effect.void
                    )
                ),
                Effect.interruptible,
                Effect.timeoutFail({
                    duration: pipeline.config.timeoutMs,
                    /** Bound flush completion independently of the worker's per-write timeout. */
                    onTimeout: () => new TelemetrySinkFailure({ reason: 'timeout' }),
                }),
                Effect.catchAllCause(
                    /** Collapse interruption, defects and typed sink errors to the closed flush-failure reason. */ () =>
                        Effect.fail(new TelemetrySinkFailure({ reason: 'flush' }))
                )
            )
    );
/**
 * Close admission before flushing and stopping this layer's worker/queue.
 *
 * @param pipeline - The layer being shut down.
 * @param worker - The delivery worker fiber.
 * @param flush - The layer's bounded flush.
 * @returns Success once the worker is interrupted and the queue shut down.
 */
const shutdown = (
    pipeline: TelemetryPipeline,
    worker: Fiber.RuntimeFiber<never, never>,
    flush: Effect.Effect<void, TelemetrySinkFailure>
) =>
    Effect.gen(
        /**
         * Record final flush failure without preventing worker interruption and queue shutdown.
         *
         * Stop accepting records first; teardown must drain a fixed set instead of racing new application logs.
         */ function* () {
            pipeline.health = { ...pipeline.health, closed: true };
            const result = yield* Effect.exit(flush);
            pipeline.health = { ...pipeline.health, shutdownFailed: Exit.isFailure(result) };
            yield* Fiber.interrupt(worker);
            yield* Queue.shutdown(pipeline.queue);
        }
    );
/**
 * Check one attribute against the static allowlist of dimensions and values.
 *
 * @template Value - The candidate's type, opaque when it comes from a vendor span callback.
 * @param policy - The decoded telemetry policy.
 * @param key - The attribute dimension.
 * @param value - The candidate value.
 * @returns True when the value is an allowlisted string for that dimension.
 */
const allowed = <Value>(policy: TelemetryPolicy, key: string, value: Value): value is Value & string =>
    typeof value === 'string' &&
    Object.hasOwn(policy.attributes, key) &&
    policy.attributes[key]?.includes(value) === true;
/**
 * Copy only statically allowlisted string key/value pairs; arbitrary annotations never become exporter attributes.
 *
 * Validate both dimension and value; checking a key alone would leak user-controlled annotation strings.
 *
 * @param policy - The decoded telemetry policy.
 * @param entries - The candidate key/value pairs.
 * @returns The allowlisted attributes.
 */
const attributes = (
    policy: TelemetryPolicy,
    entries: Iterable<readonly [string, string]>
): Readonly<Record<string, string>> => {
    const safe: Record<string, string> = {};
    for (const [key, value] of entries) {
        if (allowed(policy, key, value)) safe[key] = value;
    }
    return safe;
};
/**
 * Resolve trusted static display text only; unrecognized codes never become fallback message text.
 *
 * @param policy - The decoded telemetry policy.
 * @param code - The candidate message code.
 * @returns The declared text, or the redaction marker.
 */
const text = (policy: TelemetryPolicy, code: string): string =>
    Object.hasOwn(policy.messages, code) ? (policy.messages[code] ?? '[redacted]') : '[redacted]';
/**
 * Emit only declared message codes or the fixed redaction marker, never an arbitrary log/span name.
 *
 * @param policy - The decoded telemetry policy.
 * @param code - The candidate message code.
 * @returns The declared code, or the redaction marker.
 */
const safeCode = (policy: TelemetryPolicy, code: string): string =>
    Object.hasOwn(policy.messages, code) ? code : 'redacted';
/**
 * Retain only exact-length lowercase hexadecimal trace identifiers; invalid identifiers become empty.
 *
 * @param value - The candidate identifier.
 * @param size - The required hexadecimal length.
 * @returns The identifier, or an empty string when invalid.
 */
const id = (value: string, size: number): string => (new RegExp(`^[a-f0-9]{${size}}$`).test(value) ? value : '');
/**
 * Select the logging profile from its annotation; invalid profile evidence selects the most restrictive mode.
 *
 * @template Value - Effect's opaque annotation value type.
 * @param annotations - The log annotations.
 * @returns The validated profile, vault for invalid evidence, or baseline when absent.
 */
const logProfile = <Value>(annotations: HashMap.HashMap<string, Value>): TelemetryRecord['profile'] => {
    const profileValue = HashMap.get(annotations, 'eventiva.profile');
    if (Option.isNone(profileValue)) return 'baseline';
    return Schema.is(TelemetryRecord.fields.profile)(profileValue.value) ? profileValue.value : 'vault';
};
/**
 * Collect allowlisted annotation dimensions only for profiles that may export attributes.
 *
 * @template Value - Effect's opaque annotation value type.
 * @param policy - The decoded telemetry policy.
 * @param profile - The record's profile.
 * @param annotations - The log annotations.
 * @returns The candidate string annotations for allowlisted dimensions.
 */
const logAnnotations = <Value>(
    policy: TelemetryPolicy,
    profile: TelemetryRecord['profile'],
    annotations: HashMap.HashMap<string, Value>
) => {
    const approved: Array<readonly [string, string]> = [];
    if (profile !== 'baseline' && profile !== 'sensitive') return approved;
    for (const key of Object.keys(policy.attributes)) {
        const value = HashMap.get(annotations, key);
        if (Option.isSome(value) && typeof value.value === 'string') approved.push([key, value.value]);
    }
    return approved;
};
/**
 * Minimize opaque Effect logging input into a closed record without stringifying arbitrary messages or causes.
 *
 * A recognized single code selects static text; neither user message objects nor Cause payloads are traversed.
 *
 * @template Message - Effect's opaque log message type.
 * @param pipeline - The layer receiving the record.
 * @param options - The opaque Effect log input.
 */
const logRecord = <Message>(pipeline: TelemetryPipeline, options: Logger.Logger.Options<Message>): void => {
    const rawCode = Schema.is(Schema.Tuple(TelemetryRecord.fields.code))(options.message) ? options.message[0] : '';
    const context = FiberRefs.getOrDefault(options.context, FiberRef.currentContext);
    const span = Context.getOption(context, Tracer.ParentSpan);
    const profile = logProfile(options.annotations);
    offer(pipeline, {
        version: 1,
        signal: 'log',
        timestamp: options.date.toISOString(),
        level: options.logLevel.label,
        code: safeCode(pipeline.policy, rawCode),
        text: text(pipeline.policy, rawCode),
        profile,
        traceId: Option.isSome(span) ? id(span.value.traceId, 32) : '',
        spanId: Option.isSome(span) ? id(span.value.spanId, 16) : '',
        parentSpanId: '',
        attributes: attributes(pipeline.policy, logAnnotations(pipeline.policy, profile, options.annotations)),
        durationMs: 0,
        outcome: Cause.isEmpty(options.cause) ? 'none' : 'failed',
    });
};

/** What a minimized span has captured from its caller: allowlisted attributes, profile and whether it ended. */
interface SpanCapture {
    readonly approved: Map<string, string>;
    profile: TelemetryRecord['profile'];
    ended: boolean;
}
/** The span's identity and timing needed to emit its minimized record when it ends. */
interface SpanOrigin {
    readonly name: string;
    readonly parent: Option.Option<Tracer.AnySpan>;
    readonly start: bigint;
    readonly capture: SpanCapture;
}

/**
 * Retain only allowlisted strings and a validated profile; invalid profile evidence selects the most restrictive mode.
 *
 * @param policy - The decoded telemetry policy.
 * @param capture - The span's captured state.
 * @returns The span attribute callback.
 */
const captureAttribute =
    (policy: TelemetryPolicy, capture: SpanCapture): Tracer.Span['attribute'] =>
    /**
     * Record one span attribute into the private capture: `eventiva.profile` sets the profile, falling back to `vault`
     * when invalid, and any other key is kept only when it is an allowlisted string value. Nothing reaches the native
     * span.
     *
     * Profile is control metadata, not an exportable free-text attribute; arbitrary vendor values remain private.
     *
     * @param key - The attribute key the caller set.
     * @param value - The caller's untrusted attribute value.
     */
    (key, value) => {
        if (key === 'eventiva.profile')
            capture.profile = Schema.is(TelemetryRecord.fields.profile)(value) ? value : 'vault';
        else if (allowed(policy, key, value)) capture.approved.set(key, value);
    };
/**
 * End once using a payload-free native Exit, then emit only minimized timing, identifiers and outcome.
 *
 * @param pipeline - The layer receiving the record.
 * @param span - The native span.
 * @param origin - The span's name, parent, start time and captured state.
 * @returns The span end callback.
 */
const spanEnd =
    (pipeline: TelemetryPipeline, span: Tracer.Span, origin: SpanOrigin): Tracer.Span['end'] =>
    /**
     * End the span at most once: later calls do nothing. The native span always receives a void Exit, and the offered
     * record carries only the success bit of `exit`, never its value or cause.
     *
     * Native end must never inspect the action's Exit value/cause; only its success bit enters our record.
     *
     * @param end - The end clock reading, in nanoseconds.
     * @param exit - The traced effect's Exit, read only for success or failure.
     */
    (end, exit) => {
        const capture = origin.capture;
        if (capture.ended) return;
        capture.ended = true;
        span.end(end, Exit.void);
        offer(pipeline, {
            version: 1,
            signal: 'span',
            timestamp: new Date(Number(end / 1000000n)).toISOString(),
            level: 'INFO',
            code: safeCode(pipeline.policy, origin.name),
            text: text(pipeline.policy, origin.name),
            profile: capture.profile,
            traceId: id(span.traceId, 32),
            spanId: id(span.spanId, 16),
            parentSpanId: Option.isSome(origin.parent) ? id(origin.parent.value.spanId, 16) : '',
            attributes:
                capture.profile === 'baseline' || capture.profile === 'sensitive'
                    ? attributes(pipeline.policy, capture.approved)
                    : {},
            durationMs: Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Number(end - origin.start) / 1000000)),
            outcome: Exit.isSuccess(exit) ? 'succeeded' : 'failed',
        });
    };
/**
 * Wrap native spans with minimized identifiers, bounded attributes and payload-free completion.
 *
 * @param pipeline - The layer receiving span records.
 * @param native - The unwrapped native tracer.
 * @returns The minimizing span factory.
 */
const minimizedSpan =
    (pipeline: TelemetryPipeline, native: Tracer.Tracer): Tracer.Tracer['span'] =>
    /**
     * Open a native span from minimized inputs only: a sanitized name, a parent rebuilt from validated identifiers, an
     * empty context and no links. The returned span captures attributes privately and drops caller events and links.
     *
     * Only minimized identifiers may reach an ambient vendor tracer, never a parent object (attributes/status/Exit) or
     * a caller-supplied Context carrying secrets.
     * Vendor callback values are narrowed here, never exposed on the service boundary.
     * No untrusted attributes/events/links or Exit payload reach the underlying tracer/exporter.
     *
     * @param args - Effect's span arguments: name, parent, context, links, start time, kind and options.
     * @returns The minimized span wrapping the native one.
     */
    (...args) => {
        const [name, parent, , , start, kind, options] = args;
        const safeParent = Option.map(
            parent,
            /** Rebuild an external parent from validated identifiers, not its potentially sensitive status/attributes. */ (
                external
            ) => Tracer.externalSpan({ traceId: id(external.traceId, 32), spanId: id(external.spanId, 16) })
        );
        const span = native.span(safeCode(pipeline.policy, name), safeParent, Context.empty(), [], start, kind, {
            captureStackTrace: false,
        });
        const capture: SpanCapture = { approved: new Map<string, string>(), profile: 'baseline', ended: false };
        const attribute = captureAttribute(pipeline.policy, capture);
        if (options?.attributes !== undefined) {
            attribute('eventiva.profile', options.attributes['eventiva.profile'] ?? 'baseline');
            for (const key of Object.keys(pipeline.policy.attributes)) attribute(key, options.attributes[key]);
        }
        return {
            ...span,
            /** Reflect the native span's status without accepting caller-controlled status mutation. */
            get status() {
                return span.status;
            },
            attribute,
            /** Discard caller events so opaque event payloads never reach the native tracer. */
            event: () => undefined,
            /** Discard caller links rather than forward arbitrary linked span context. */
            addLinks: () => undefined,
            end: spanEnd(pipeline, span, { name, parent, start, capture }),
        };
    };
/**
 * Replace scoped tracer/logger together and expose flush and detached health counters.
 *
 * @param pipeline - The layer whose health is observed.
 * @param tracer - The minimizing tracer.
 * @param flush - The layer's bounded flush.
 * @returns The installed signal layer and its control service.
 */
const installedLayer = (
    pipeline: TelemetryPipeline,
    tracer: CentralTracer,
    flush: Effect.Effect<void, TelemetrySinkFailure>
) => {
    const logger = Logger.make(
        /** Minimize opaque Effect logging input into a closed record without stringifying arbitrary messages or causes. */ (
            options
        ) => logRecord(pipeline, options)
    );
    return Layer.mergeAll(
        Layer.scopedDiscard(
            Effect.gen(
                /**
                 * Replace scoped tracer/logger together so all signals in this scope pass the same minimizing policy.
                 *
                 * Both FiberRefs share this scope; restoring only one would leave a different policy on another signal
                 * path.
                 */ function* () {
                    yield* Effect.withTracerScoped(tracer);
                    yield* Effect.locallyScoped(FiberRef.currentLoggers, HashSet.make(logger));
                }
            )
        ),
        Layer.succeed(TelemetryControl, {
            flush,
            health: Effect.sync(
                /** Return a detached counter snapshot rather than the mutable internal health object. */ () => ({
                    ...pipeline.health,
                })
            ),
        })
    );
};

/**
 * Only these private callbacks see Effect's opaque vendor messages/annotations.
 * It never inspects objects, calls toString, or traverses Cause/config/errors.
 */
export const telemetryLayer = (
    policy: TelemetryPolicy,
    configuration: Config.Config<{
        readonly enabled: boolean;
        readonly capacity: number;
        readonly timeoutMs: number;
    }> = telemetryConfig
): Layer.Layer<TelemetryControl, TelemetrySinkFailure, TelemetrySink> =>
    Layer.unwrapScoped(
        Effect.gen(
            /** Install a bounded worker, minimizing logger/tracer and scoped shutdown around the supplied sink. */ function* () {
                const decoded = yield* Schema.decode(TelemetryPolicy)(policy).pipe(
                    Effect.mapError(
                        /** Reject policy shape without retaining the rejected static text in diagnostics. */ () =>
                            new TelemetrySinkFailure({ reason: 'configuration' })
                    )
                );
                const config = yield* configuration.pipe(
                    Effect.mapError(
                        /** Keep configuration parse details and environment contents out of telemetry errors. */ () =>
                            new TelemetrySinkFailure({ reason: 'configuration' })
                    )
                );
                if (!settingsValid(config)) return yield* new TelemetrySinkFailure({ reason: 'configuration' });
                const sink = yield* TelemetrySink;
                const queue = yield* Queue.dropping<TelemetryRecord>(config.capacity);
                const pipeline: TelemetryPipeline = {
                    policy: decoded,
                    config,
                    sink,
                    queue,
                    health: {
                        accepted: 0,
                        completed: 0,
                        dropped: 0,
                        failed: 0,
                        closed: false,
                        shutdownFailed: false,
                    },
                    changed: yield* Deferred.make<void>(),
                };
                const worker = yield* Effect.forever(deliverOne(pipeline)).pipe(
                    Effect.interruptible,
                    Effect.forkScoped
                );
                const flush = flushOf(pipeline);
                yield* Effect.addFinalizer(
                    /** Close admission before flushing and stopping this layer's worker/queue. */ () =>
                        shutdown(pipeline, worker, flush)
                );
                const installed = yield* Effect.tracer;
                const native = installed instanceof CentralTracer ? installed.original : installed;
                return installedLayer(pipeline, new CentralTracer(native, minimizedSpan(pipeline, native)), flush);
            }
        )
    );

/** Install around acquisition of the main Config/Layer, not alongside it. Needs no application Config. */
export const bootstrapTelemetryLayer = (): Layer.Layer<TelemetryControl, TelemetrySinkFailure, TelemetrySink> =>
    telemetryLayer(bootstrapPolicy, Config.succeed({ enabled: true, capacity: 32, timeoutMs: 1000 }));
