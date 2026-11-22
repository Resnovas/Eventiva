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
 * Version-one fulfilment calibration schema; qualifying for a maturity level requires a separate verified maturity assessment.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { FulfilmentAssessment } from '@eventiva/contracts/payment';
 * const decodeAssessment = Schema.decodeUnknownSync(FulfilmentAssessment);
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
             * Enforce that buyer acceptance cannot precede the supplier's fulfilment evidence for this obligation.
             *
             * @param value - Decoded fulfilment assessment candidate whose timestamps are being checked.
             * @returns `true` when `confirmedAt` is absent or occurs at or after a non-null `fulfilledAt`.
             */
            (value) =>
                value.confirmedAt === null || (value.fulfilledAt !== null && value.confirmedAt >= value.fulfilledAt)
        )
    );
/**
 * Validated version-one fulfilment assessment record passed to `assessFulfilment`.
 *
 * @since 0.0.1
 * @example
 * import type { FulfilmentAssessment } from '@eventiva/contracts/payment';
 * const maturityOf = (assessment: FulfilmentAssessment) => assessment.maturity;
 */
export type FulfilmentAssessment = typeof FulfilmentAssessment.Type;

/**
 * Advisory local fulfilment decision, never a provider release instruction or proof that funds moved.
 *
 * @since 0.0.1
 * @example
 * import type { FulfilmentDecision } from '@eventiva/contracts/payment';
 * const isBlocked = (decision: FulfilmentDecision) => decision.state === 'blocked';
 */
export type FulfilmentDecision =
    | {
          readonly state: 'blocked';
          readonly reason: 'unsupported-hold' | 'disputed' | 'unfulfilled' | 'reminders-required';
      }
    | { readonly state: 'pending' | 'eligible'; readonly eligibleAt: number };

/**
 * Assess one obligation using the Effect clock and policy v1 (14/7/3 days).
 *
 * Input is trusted evidence supplied by a future authorized action, not buyer-editable policy. Provider capabilities, authorization, and disputes must be rechecked before any online release.
 *
 * @since 0.0.1
 * @param input - Wire JSON payload expected to conform to `FulfilmentAssessment`.
 * @returns An Effect yielding an advisory `FulfilmentDecision`, or failing with `ParseError` if `input` does not decode.
 * @fails {ParseError} When `input` fails `FulfilmentAssessment` schema or timestamp validation.
 * @example
 * import { assessFulfilment } from '@eventiva/contracts/payment';
 * const decisionEffect = assessFulfilment(evidence);
 */
export const assessFulfilment = (input: JsonValue) =>
    Effect.gen(
        /** Decode evidence before computing a clock-relative advisory result; no external command is emitted. */ function* () {
            const assessment = yield* Schema.decodeUnknown(FulfilmentAssessment)(input);
            const now = yield* Clock.currentTimeMillis;
            // Never substitute a local timer for a missing provider hold or override a contractual dispute.
            if (!assessment.providerHoldSupported) return { state: 'blocked', reason: 'unsupported-hold' } as const;
            if (assessment.openDispute) return { state: 'blocked', reason: 'disputed' } as const;
            if (assessment.fulfilledAt === null || assessment.fulfilledAt > now)
                return { state: 'blocked', reason: 'unfulfilled' } as const;
            if (assessment.confirmedAt === null && !assessment.remindersSent)
                return { state: 'blocked', reason: 'reminders-required' } as const;

            // A late supplier declaration cannot make the no-response route mature before actual fulfilment.
            const eligibility =
                assessment.confirmedAt ??
                Math.max(assessment.contractedCompletionAt + 14 * day, assessment.fulfilledAt);
            const delay = assessment.maturity === 'new' ? 14 : assessment.maturity === 'established' ? 7 : 3;
            const eligibleAt = eligibility + delay * day;
            return { state: now >= eligibleAt ? 'eligible' : 'pending', eligibleAt } as const;
        }
    );
