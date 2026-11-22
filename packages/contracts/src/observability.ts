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
 * Schema for a versioned local telemetry wire record; never an audit receipt or an OTLP envelope.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { TelemetryRecord } from '@eventiva/contracts/observability';
 * const decodeRecord = Schema.decodeUnknownSync(TelemetryRecord);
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
             * @param text - Candidate diagnostic message string being validated.
             * @returns `true` when every code point is newline or a safe printable character.
             */
            (text) =>
                Array.from(text).every(
                    /**
                     * Reject terminal controls and directional formatting that can disguise diagnostic content.
                     *
                     * @param character - Single Unicode code point from the diagnostic text.
                     * @returns `true` when the character is LF or a safe non-control, non-bidi code point.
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
             * @param attributes - Decoded key-value attribute map attached to the telemetry record.
             * @returns `true` when the map has at most 16 entries.
             */
            (attributes) => Object.keys(attributes).length <= 16
        )
    ),
    durationMs: Schema.Number.pipe(Schema.between(0, Number.MAX_SAFE_INTEGER)),
    outcome: Schema.Literal('none', 'succeeded', 'failed'),
});
/**
 * Decoded local telemetry log or span record emitted through `TelemetrySink`.
 *
 * @since 0.0.1
 * @example
 * import type { TelemetryRecord } from '@eventiva/contracts/observability';
 * const codeOf = (record: TelemetryRecord) => record.code;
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
 * Bounded sink error deliberately excluding filesystem paths, driver diagnostics, and arbitrary causes.
 *
 * @since 0.0.1
 * @example
 * import { TelemetrySinkFailure } from '@eventiva/contracts/observability';
 * const err = new TelemetrySinkFailure({ reason: 'timeout' });
 */
export class TelemetrySinkFailure extends failureBase {}

/**
 * Composition-only asynchronous exporter port.
 *
 * Implementations must be scoped, interruptible, and bounded. Feature modules use `Effect.log` and `Effect.withSpan` rather than calling this port directly.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { TelemetrySink } from '@eventiva/contracts/observability';
 * const flush = Effect.flatMap(TelemetrySink, (sink) => sink.flush);
 */
export class TelemetrySink extends Context.Tag('@eventiva/contracts/TelemetrySink/v1')<
    TelemetrySink,
    {
        /** Write one validated local record through the scoped sink; fail with a sanitized bounded reason. */
        readonly write: (record: TelemetryRecord) => Effect.Effect<void, TelemetrySinkFailure>;
        readonly flush: Effect.Effect<void, TelemetrySinkFailure>;
    }
>() {}
