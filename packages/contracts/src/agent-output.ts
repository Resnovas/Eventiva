/**
 * @file packages/contracts/src/agent-output.ts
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
import { CurrentTenant, UuidV7 } from './storage.ts';
import type { TenantId } from './ids.ts';

/**
 * Only explicitly released text or completion metadata enters the log, never implicit prompts/tool results. `Text`
 * carries at most 4096 characters; `StepCompleted` carries the positive index of the finished step.
 *
 * @since 0.0.1
 * @example
 * const payload = Schema.decodeUnknownSync(OutputPayload)({ _tag: 'Text', text: 'Drafted the run sheet.' });
 */
export const OutputPayload = Schema.Union(
    Schema.Struct({ _tag: Schema.Literal('Text'), text: Schema.String.pipe(Schema.maxLength(4096)) }),
    Schema.Struct({
        _tag: Schema.Literal('StepCompleted'),
        stepIndex: Schema.Number.pipe(Schema.int(), Schema.positive()),
    })
);
/**
 * A decoded payload: released text or a step-completion marker.
 *
 * @since 0.0.1
 * @example
 * const payload: OutputPayload = { _tag: 'StepCompleted', stepIndex: 1 };
 */
export type OutputPayload = typeof OutputPayload.Type;
/**
 * Safe integer offsets start at zero; -1 is reserved for the initial exclusive read cursor.
 *
 * @since 0.0.1
 * @example
 * const offset = Schema.decodeUnknownSync(OutputOffset)(Number(row.offset));
 */
export const OutputOffset = Schema.Number.pipe(Schema.int(), Schema.between(0, Number.MAX_SAFE_INTEGER - 1));
/**
 * Identity belongs to the logical producer, not its process, attempt or transport request. `eventId` is 1 to 128
 * characters and unique within the run, so a retried append with the same id and payload is deduplicated.
 *
 * @since 0.0.1
 * @example
 * const append = Schema.decodeUnknownSync(OutputAppend)({ runId, eventId: 'step:1:complete', payload });
 */
export const OutputAppend = Schema.Struct({
    runId: UuidV7,
    eventId: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(128)),
    payload: OutputPayload,
});
/**
 * A decoded append request for one run's output log.
 *
 * @since 0.0.1
 * @example
 * const append: OutputAppend = { runId, eventId: 'step:1:text:0', payload: { _tag: 'Text', text: 'Done.' } };
 */
export type OutputAppend = typeof OutputAppend.Type;
/**
 * Pages are ordered, bounded and strictly after the supplied last-consumed offset. Pass `after: -1` for the first
 * page; `limit` is 1 to 100.
 *
 * @since 0.0.1
 * @example
 * const read = Schema.decodeUnknownSync(OutputRead)({ runId, after: -1, limit: 100 });
 */
export const OutputRead = Schema.Struct({
    runId: UuidV7,
    after: Schema.Number.pipe(Schema.int(), Schema.between(-1, Number.MAX_SAFE_INTEGER - 1)),
    limit: Schema.Number.pipe(Schema.int(), Schema.between(1, 100)),
});
/**
 * A decoded read request: the run, the last consumed offset and the page size.
 *
 * @since 0.0.1
 * @example
 * const next: OutputRead = { runId, after: last.offset, limit: 100 };
 */
export type OutputRead = typeof OutputRead.Type;
/**
 * An immutable committed event carries its exact tenant/run identity and allocation offset.
 *
 * @since 0.0.1
 * @example
 * const events: ReadonlyArray<OutputEvent> = yield* log.read({ runId, after: -1, limit: 100 });
 */
export interface OutputEvent extends OutputAppend {
    readonly tenant: TenantId;
    readonly offset: number;
}
/** Bounded diagnostics omit prompt, payload, event identity and driver failures. */
interface OutputFailureFields {
    readonly reason: 'invalid' | 'conflict' | 'unavailable';
}
/** Keep the public constructor exact rather than exposing the vendor's open generic. */
const failureBase: new (fields: OutputFailureFields) => Cause.YieldableError &
    OutputFailureFields & {
        readonly _tag: 'AgentOutputFailure';
    } = Data.TaggedError('AgentOutputFailure');
/**
 * Changed logical-event content conflicts; ambiguous database outcomes are safe to retry with the same identity.
 * `invalid` marks malformed input or stored rows, `conflict` an event id reused with a different payload, and
 * `unavailable` a storage, run-fence or offset-allocation failure.
 *
 * @since 0.0.1
 * @example
 * const failure = new AgentOutputFailure({ reason: 'conflict' });
 */
export class AgentOutputFailure extends failureBase {}

/**
 * Privileged persistence port, not public authorization. The run boundary must supply a trusted tenant route.
 *
 * @since 0.0.1
 * @example
 * const event = yield* (yield* AgentOutputLog).append({ runId, eventId: 'step:1:complete', payload });
 */
export class AgentOutputLog extends Context.Tag('@eventiva/contracts/AgentOutputLog')<
    AgentOutputLog,
    {
        /** Commit before returning; a retry of identical logical content returns the original event without allocating again. */
        readonly append: (input: OutputAppend) => Effect.Effect<OutputEvent, AgentOutputFailure, CurrentTenant>;
        /** Return committed events only; callers may poll at 200 ms and resume from their last consumed offset. */
        readonly read: (
            input: OutputRead
        ) => Effect.Effect<ReadonlyArray<OutputEvent>, AgentOutputFailure, CurrentTenant>;
    }
>() {}
