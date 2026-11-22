/**
 * @file apps/server/src/agent-output.ts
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

import { AgentOutputLog, OutputRead } from '@eventiva/contracts/agent-output';
import { Caller } from '@eventiva/contracts/caller';
import { TenantRouter } from '@eventiva/contracts/storage';
import { Effect, Schema } from 'effect';
import { AgentRunDenied, AgentRunReference, authorizeAgentOutput } from './agent-run.ts';

/**
 * Explicit limits and exclusive cursor are mandatory; initial callers use after:-1, reconnects their last consumed offset.
 *
 * @since 0.0.1
 * @example
 * const req: AgentOutputRead = { caller, runId, after: -1, limit: 50 };
 */
export const AgentOutputRead = Schema.Struct({
    ...AgentRunReference.fields,
    after: OutputRead.fields.after,
    limit: OutputRead.fields.limit,
});
/**
 * Validated request shape for cursor-based reads from a persisted agent run output log.
 *
 * @since 0.0.1
 * @example
 * const req: AgentOutputRead = { caller, runId, after: -1, limit: 50 };
 */
export type AgentOutputRead = typeof AgentOutputRead.Type;

/**
 * Poll this bounded durable read at 200 ms; only a successfully consumed event advances the client's cursor.
 *
 * @since 0.0.1
 * @param input - Caller identity, run identifier, exclusive offset and page size limit.
 * @returns An Effect yielding ordered output events after `input.after`, or fails with `AgentRunDenied`.
 * @example
 * const events = yield* readAgentOutput({ caller, runId, after: -1, limit: 50 });
 */
export const readAgentOutput = (input: AgentOutputRead) =>
    Effect.gen(
        /** Decode before authority lookup, then refresh run ownership on every page without caching transport replies. */ function* () {
            // Persisted output is confidential even after completion; live ownership must precede the tenant-routed read.
            const value = yield* Schema.decodeUnknown(AgentOutputRead)(input, { onExcessProperty: 'error' });
            yield* authorizeAgentOutput(value);
            const tenant = value.caller.tenant;
            if (tenant === undefined) return yield* new AgentRunDenied({ reason: 'denied' });
            const log = yield* AgentOutputLog;
            return yield* (yield* TenantRouter)
                .run(tenant, log.read({ runId: value.runId, after: value.after, limit: value.limit }))
                .pipe(Effect.provideService(Caller, value.caller));
        }
    ).pipe(
        Effect.catchTags({
            /**
             * Invalid cursors and bounds never expose parser input.
             *
             * @returns Failing Effect with an opaque `'invalid'` denial reason.
             */
            ParseError: () => Effect.fail(new AgentRunDenied({ reason: 'invalid' })),
            /**
             * SQL failures omit diagnostics and release no partial page.
             *
             * @returns Failing Effect with an opaque `'unavailable'` denial reason.
             */
            AgentOutputFailure: () => Effect.fail(new AgentRunDenied({ reason: 'unavailable' })),
            /**
             * Routing remains independently live after the run ownership check.
             *
             * @returns Failing Effect with an opaque `'denied'` denial reason.
             */
            RoutingDenied: () => Effect.fail(new AgentRunDenied({ reason: 'denied' })),
        })
    );

/**
 * Wait for one nonempty bounded page at 200 ms cadence; interruption stops polling, and every retry reauthorizes.
 *
 * @since 0.0.1
 * @param input - Caller identity, run identifier, exclusive offset and page size limit.
 * @returns An Effect resolving once at least one output event becomes readable.
 * @example
 * const events = yield* pollAgentOutput({ caller, runId, after: -1, limit: 50 });
 */
export const pollAgentOutput = (input: AgentOutputRead) =>
    Effect.gen(
        /** Empty pages are not terminal; every attempt reads committed data through fresh authorization. */ function* () {
            // Do not retain an authorization result across the wait: revocation must also stop an otherwise empty poll.
            while (true) {
                const events = yield* readAgentOutput(input);
                if (events.length > 0) return events;
                yield* Effect.sleep('200 millis');
            }
        }
    );
