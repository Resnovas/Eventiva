/**
 * @file packages/contracts/src/observability.ts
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

import { type Cause, Context, Data, Effect, Schema } from 'effect';

/**
 * The versioned local telemetry wire record for one log line or span; never an audit receipt or an OTLP envelope.
 * `text` holds at most 8192 UTF-16 code units; it allows line feeds but rejects other C0 controls, DEL and C1 controls,
 * U+2028 to U+202E and the U+2066 to U+2069 isolates. `code` and attribute keys start with a lower-case letter and use
 * only `[a-z0-9._-]`, attribute values use only `[a-zA-Z0-9._-]`, each is at most 96 characters, and a record has at
 * most 16 attributes. An empty trace or span ID means none.
 *
 * @since 0.0.1
 * @example
 * const record = yield* Schema.decode(TelemetryRecord)(input, { onExcessProperty: 'error' });
 */
export const TelemetryRecord = Schema.Struct({
    version: Schema.Literal(1),
    signal: Schema.Literal('log', 'span'),
    timestamp: Schema.String.pipe(Schema.pattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)),
    level: Schema.Literal('ALL', 'FATAL', 'ERROR', 'WARN', 'INFO', 'DEBUG', 'TRACE', 'OFF'),
    code: Schema.String.pipe(Schema.maxLength(96), Schema.pattern(/^[a-z][a-z0-9._-]*$/)),
    text: Schema.String.pipe(
        Schema.maxLength(8192),
        Schema.filter(
            /**
             * Permit multiline diagnostic text only when every code point meets the local wire restrictions.
             *
             * @param text - The candidate diagnostic text.
             * @returns Whether every code point is allowed.
             */
            (text) =>
                Array.from(text).every(
                    /**
                     * Reject terminal controls and directional formatting that can disguise diagnostic content.
                     *
                     * @param character - One code point of the diagnostic text.
                     * @returns Whether it is a line feed or at least U+0020 and outside U+007F to U+009F, U+2028 to U+202E and U+2066 to U+2069.
                     */
                    (character) => {
                        const code = character.codePointAt(0) ?? 0;
                        return (
                            code === 10 ||
                            (code >= 32 &&
                                !(code >= 127 && code <= 159) &&
                                !(code >= 0x2028 && code <= 0x202e) &&
                                !(code >= 0x2066 && code <= 0x2069))
                        );
                    }
                )
        )
    ),
    profile: Schema.Literal('baseline', 'sensitive', 'restricted', 'vault'),
    traceId: Schema.String.pipe(Schema.pattern(/^(?:|[a-f0-9]{32})$/)),
    spanId: Schema.String.pipe(Schema.pattern(/^(?:|[a-f0-9]{16})$/)),
    parentSpanId: Schema.String.pipe(Schema.pattern(/^(?:|[a-f0-9]{16})$/)),
    attributes: Schema.Record({
        key: Schema.String.pipe(Schema.maxLength(96), Schema.pattern(/^[a-z][a-z0-9._-]*$/)),
        value: Schema.String.pipe(Schema.maxLength(96), Schema.pattern(/^[a-zA-Z0-9._-]*$/)),
    }).pipe(
        Schema.filter(
            /**
             * Bound wire metadata cardinality independently of each attribute's length constraint.
             *
             * @param attributes - The decoded attribute record.
             * @returns Whether the record carries at most 16 attributes.
             */
            (attributes) => Object.keys(attributes).length <= 16
        )
    ),
    durationMs: Schema.Number.pipe(Schema.between(0, Number.MAX_SAFE_INTEGER)),
    outcome: Schema.Literal('none', 'succeeded', 'failed'),
});
/**
 * A decoded `TelemetryRecord`, the value every `TelemetrySink` and export provider receives.
 *
 * @since 0.0.1
 * @example
 * const record: TelemetryRecord = {
 *     version: 1,
 *     signal: 'log',
 *     timestamp: '2026-11-17T01:02:03.004Z',
 *     level: 'INFO',
 *     code: 'sample.completed',
 *     text: 'Completed.',
 *     profile: 'baseline',
 *     traceId: '',
 *     spanId: '',
 *     parentSpanId: '',
 *     attributes: {},
 *     durationMs: 0,
 *     outcome: 'none',
 * };
 */
export type TelemetryRecord = typeof TelemetryRecord.Type;

/** Closed sink failure categories safe to expose without paths, driver diagnostics or record contents. */
interface TelemetrySinkFailureFields {
    readonly reason: 'configuration' | 'unavailable' | 'write' | 'flush' | 'timeout' | 'invalid-record';
}

/** Keep Data.TaggedError's open vendor generic out of emitted public declarations through an exact constructor. */
const failureBase: new (
    fields: TelemetrySinkFailureFields
) => Cause.YieldableError & TelemetrySinkFailureFields & { readonly _tag: 'TelemetrySinkFailure' } = Data.TaggedError(
    'TelemetrySinkFailure'
)<TelemetrySinkFailureFields>;

/**
 * A telemetry sink, export or correlation failure whose `reason` is one closed category. It deliberately excludes
 * filesystem paths, driver errors, record contents and arbitrary causes.
 *
 * @since 0.0.1
 * @example
 * return yield* new TelemetrySinkFailure({ reason: 'unavailable' });
 */
export class TelemetrySinkFailure extends failureBase {}

/**
 * The composition-only asynchronous exporter port. Implementations must be scoped, interruptible and bounded.
 * Features log and trace through `Effect.log` and `Effect.withSpan`, not this port.
 *
 * @since 0.0.1
 * @example
 * yield* (yield* TelemetrySink).write(record);
 */
export class TelemetrySink extends Context.Tag('@eventiva/contracts/TelemetrySink/v1')<
    TelemetrySink,
    {
        /** Write one validated local record through the scoped sink; fail with a sanitized bounded reason. */
        readonly write: (record: TelemetryRecord) => Effect.Effect<void, TelemetrySinkFailure>;
        /** Complete a flush barrier for this sink; fail with a sanitized bounded reason. */
        readonly flush: Effect.Effect<void, TelemetrySinkFailure>;
    }
>() {}
