/**
 * @file packages/contracts/src/payment.ts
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

import { Clock, Effect, Schema } from 'effect';
import { EpochMillis, type JsonValue } from './storage.ts';

const day = 86_400_000;
const strict = { parseOptions: { onExcessProperty: 'error' } } as const;

/**
 * Version-one calibration only; qualifying for a level requires a separate verified maturity assessment. Times are
 * integer epoch milliseconds, unknown fields are rejected, and a buyer confirmation is accepted only at or after a
 * recorded fulfilment.
 *
 * @since 0.0.1
 * @example
 * const assessment = yield* Schema.decodeUnknown(FulfilmentAssessment)(input);
 */
export const FulfilmentAssessment = Schema.Struct({
    policyVersion: Schema.Literal(1),
    obligation: Schema.UUID,
    maturity: Schema.Literal('new', 'established', 'proven'),
    contractedCompletionAt: EpochMillis,
    fulfilledAt: Schema.NullOr(EpochMillis),
    confirmedAt: Schema.NullOr(EpochMillis),
    remindersSent: Schema.Boolean,
    openDispute: Schema.Boolean,
    providerHoldSupported: Schema.Boolean,
})
    .annotations(strict)
    .pipe(
        Schema.filter(
            /**
             * Buyer acceptance cannot precede the supplier's fulfilment evidence for this obligation.
             *
             * @param value - The structurally decoded evidence.
             * @returns Whether the evidence has no confirmation, or a confirmation at or after a recorded fulfilment.
             */
            (value) =>
                value.confirmedAt === null || (value.fulfilledAt !== null && value.confirmedAt >= value.fulfilledAt)
        )
    );
/**
 * Decoded version-one evidence for one fulfilment obligation.
 *
 * @since 0.0.1
 * @example
 * const evidence: FulfilmentAssessment = { policyVersion: 1, obligation, maturity: 'new', contractedCompletionAt, fulfilledAt: null, confirmedAt: null, remindersSent: false, openDispute: false, providerHoldSupported: true };
 */
export type FulfilmentAssessment = typeof FulfilmentAssessment.Type;

/**
 * Advisory local result, never a provider release instruction or proof that funds moved. `blocked` names the first
 * gate that failed; `pending` and `eligible` carry the epoch-millisecond time `eligibleAt`.
 *
 * @since 0.0.1
 * @example
 * const decision: FulfilmentDecision = { state: 'blocked', reason: 'disputed' };
 */
export type FulfilmentDecision =
    | {
          readonly state: 'blocked';
          readonly reason: 'unsupported-hold' | 'disputed' | 'unfulfilled' | 'reminders-required';
      }
    | { readonly state: 'pending' | 'eligible'; readonly eligibleAt: number };

/**
 * The first gate that blocks an obligation, in policy order: unsupported provider hold, open dispute, missing or
 * future fulfilment, then an unconfirmed obligation whose reminders were not sent.
 *
 * @param assessment - Decoded version-one evidence.
 * @param now - The current Effect clock time in epoch milliseconds.
 * @returns The blocking reason, or undefined when every gate passes.
 */
const blockingReason = (
    assessment: typeof FulfilmentAssessment.Type,
    now: number
): Extract<FulfilmentDecision, { readonly state: 'blocked' }>['reason'] | undefined => {
    if (!assessment.providerHoldSupported) return 'unsupported-hold';
    if (assessment.openDispute) return 'disputed';
    if (assessment.fulfilledAt === null || assessment.fulfilledAt > now) return 'unfulfilled';
    if (assessment.confirmedAt === null && !assessment.remindersSent) return 'reminders-required';
    return undefined;
};

/**
 * Assess one obligation using the Effect clock and policy v1 (14/7/3 days).
 * Input is trusted evidence supplied by a future authorized action, not buyer-editable policy.
 * Provider capabilities, authorization and disputes must be checked again before any online release.
 * Gates apply in order. An unsupported provider hold blocks first and an open dispute next, so a local timer
 * never substitutes for a missing provider hold or overrides a contractual dispute. A missing or future fulfilment
 * blocks, then an unconfirmed obligation whose reminders were not sent. Eligibility starts at the confirmation or,
 * with none, at the later of the contracted completion plus 14 days and the actual fulfilment, so a late supplier
 * declaration cannot mature the no-response route early. It then waits 14, 7 or 3 days for `new`, `established`
 * or `proven` maturity.
 *
 * @since 0.0.1
 * @param input - JSON evidence, decoded against `FulfilmentAssessment` before any gate runs.
 * @returns An Effect that succeeds with a `FulfilmentDecision`, `eligible` once the clock reaches `eligibleAt`.
 * @fails {ParseError} When the input does not decode as version-one evidence.
 * @example
 * const decision = yield* assessFulfilment(evidence);
 */
export const assessFulfilment = (input: JsonValue) =>
    Effect.gen(
        /** Decode evidence before computing a clock-relative advisory result; no external command is emitted. */ function* () {
            const assessment = yield* Schema.decodeUnknown(FulfilmentAssessment)(input);
            const now = yield* Clock.currentTimeMillis;
            const blocked = blockingReason(assessment, now);
            if (blocked !== undefined) return { state: 'blocked', reason: blocked } as const;
            if (assessment.fulfilledAt === null) return { state: 'blocked', reason: 'unfulfilled' } as const;

            const eligibility =
                assessment.confirmedAt ??
                Math.max(assessment.contractedCompletionAt + 14 * day, assessment.fulfilledAt);
            const delay = assessment.maturity === 'new' ? 14 : assessment.maturity === 'established' ? 7 : 3;
            const eligibleAt = eligibility + delay * day;
            return { state: now >= eligibleAt ? 'eligible' : 'pending', eligibleAt } as const;
        }
    );
