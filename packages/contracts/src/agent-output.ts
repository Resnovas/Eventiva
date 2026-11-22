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
 * Schema for explicitly released agent output entries; only released text or step-completion metadata enters the log, never implicit prompts or tool results.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { OutputPayload } from '@eventiva/contracts/agent-output';
 * const payload = Schema.decodeUnknownSync(OutputPayload)({ _tag: 'Text', text: 'Done' });
 */
export const OutputPayload = Schema.Union(
    Schema.Struct({ _tag: Schema.Literal('Text'), text: Schema.String.pipe(Schema.maxLength(4096)) }),
    Schema.Struct({
        _tag: Schema.Literal('StepCompleted'),
        stepIndex: Schema.Number.pipe(Schema.int(), Schema.positive()),
    })
);
/**
 * Tagged union of released agent output payloads stored in `AgentOutputLog`.
 *
 * @since 0.0.1
 * @example
 * import type { OutputPayload } from '@eventiva/contracts/agent-output';
 * const payload: OutputPayload = { _tag: 'StepCompleted', stepIndex: 1 };
 */
export type OutputPayload = typeof OutputPayload.Type;
/**
 * Safe integer offset schema starting at zero; `-1` is reserved for the initial exclusive read cursor.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { OutputOffset } from '@eventiva/contracts/agent-output';
 * const first = Schema.decodeUnknownSync(OutputOffset)(0);
 */
export const OutputOffset = Schema.Number.pipe(Schema.int(), Schema.between(0, Number.MAX_SAFE_INTEGER - 1));
/**
 * Schema for appending one logical output event; identity belongs to the logical producer rather than its process, attempt, or transport request.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { OutputAppend } from '@eventiva/contracts/agent-output';
 * const decodeAppend = Schema.decodeUnknownSync(OutputAppend);
 */
export const OutputAppend = Schema.Struct({
    runId: UuidV7,
    eventId: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(128)),
    payload: OutputPayload,
});
/**
 * Validated append request carrying logical run/event identity and released payload.
 *
 * @since 0.0.1
 * @example
 * import type { OutputAppend } from '@eventiva/contracts/agent-output';
 * const eventIdOf = (input: OutputAppend) => input.eventId;
 */
export type OutputAppend = typeof OutputAppend.Type;
/**
 * Schema for reading one ordered, bounded page of committed events strictly after the last-consumed offset.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { OutputRead } from '@eventiva/contracts/agent-output';
 * const decodeRead = Schema.decodeUnknownSync(OutputRead);
 */
export const OutputRead = Schema.Struct({
    runId: UuidV7,
    after: Schema.Number.pipe(Schema.int(), Schema.between(-1, Number.MAX_SAFE_INTEGER - 1)),
    limit: Schema.Number.pipe(Schema.int(), Schema.between(1, 100)),
});
/**
 * Validated cursor-based read request for a run's committed agent output log.
 *
 * @since 0.0.1
 * @example
 * import type { OutputRead } from '@eventiva/contracts/agent-output';
 * const pageLimit = (input: OutputRead) => input.limit;
 */
export type OutputRead = typeof OutputRead.Type;
/**
 * Immutable committed output event carrying its exact tenant, run identity, and allocated monotonic offset.
 *
 * @since 0.0.1
 * @example
 * import type { OutputEvent } from '@eventiva/contracts/agent-output';
 * const nextCursor = (event: OutputEvent) => event.offset;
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
 * Bounded agent output persistence failure; changed logical-event content reports `conflict`, while `unavailable` outcomes are safe to retry with the same identity.
 *
 * @since 0.0.1
 * @example
 * import { AgentOutputFailure } from '@eventiva/contracts/agent-output';
 * const conflict = new AgentOutputFailure({ reason: 'conflict' });
 */
export class AgentOutputFailure extends failureBase {}

/**
 * Privileged persistence port for released agent output, not a public authorization surface; the run boundary must supply a trusted tenant route.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { AgentOutputLog } from '@eventiva/contracts/agent-output';
 * const readEvents = Effect.flatMap(AgentOutputLog, (log) => log.read(query));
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
