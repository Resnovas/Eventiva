/**
 * @file packages/contracts/src/marketplace-policy.ts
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

import { Schema } from 'effect';

/**
 * Concrete EVE-250 marketplace freshness, retention, recovery, compensation and
 * reconciliation parameters `eventiva.marketplace.v1`, approved by Jonathan on
 * 2026-11-18 (docs/planning/decisions.md, "Concrete trust and marketplace
 * parameters"). These are sealed floors: a tenant may shorten a freshness window
 * or lengthen a legally required retention period, never the reverse.
 * Region placement, lawful bases and staff access to private records stay open.
 */

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

/**
 * Saga steps that rely on a supplier's own availability, stock or price assertion, decoded from their wire names.
 *
 * @since 0.0.1
 * @example
 * const step = Schema.decodeUnknownSync(FreshnessStep)('award');
 */
export const FreshnessStep = Schema.Literal('quote-send', 'award', 'contract-acceptance', 'payment');
/**
 * One of the four supplier-assertion steps, from sending a quote through taking payment.
 *
 * @since 0.0.1
 * @example
 * const step: FreshnessStep = 'contract-acceptance';
 */
export type FreshnessStep = typeof FreshnessStep.Type;

/**
 * Maximum assertion age per step, and whether the step must recheck the supplier synchronously first. A quote may be
 * sent on an assertion up to 24 hours old without a recheck; an award allows 15 minutes, and contract acceptance and
 * payment one minute, each with a synchronous supplier recheck.
 *
 * @since 0.0.1
 * @example
 * const { maxAgeMs, synchronousRecheck } = freshnessPolicy.award;
 */
export const freshnessPolicy: Readonly<
    Record<FreshnessStep, { readonly maxAgeMs: number; readonly synchronousRecheck: boolean }>
> = {
    'quote-send': { maxAgeMs: 24 * hour, synchronousRecheck: false },
    award: { maxAgeMs: 15 * minute, synchronousRecheck: true },
    'contract-acceptance': { maxAgeMs: minute, synchronousRecheck: true },
    payment: { maxAgeMs: minute, synchronousRecheck: true },
};

/**
 * Quote validity when the supplier states none (14 days), and the longest validity a supplier may state (90 days),
 * in milliseconds. Only the bounds are declared here: callers apply the default and cap a stated validity.
 *
 * @since 0.0.1
 * @example
 * const expiresAt = sentAt + Math.min(statedMs ?? quoteValidity.defaultMs, quoteValidity.maximumMs);
 */
export const quoteValidity = { defaultMs: 14 * day, maximumMs: 90 * day } as const;

/**
 * A supplier-owned assertion about availability, stock or price, as the marketplace last received it. `asOf` is when
 * the supplier observed it and `expiresAt` when it lapses, both in epoch milliseconds.
 *
 * @since 0.0.1
 * @example
 * const assertion: FreshnessAssertion = { asOf: receivedAt, expiresAt: receivedAt + 3_600_000 };
 */
export interface FreshnessAssertion {
    readonly asOf: number;
    readonly expiresAt: number;
}
/**
 * How far a cached assertion can be trusted for one step: `verified` may be shown, `stale` has expired or is too old,
 * and `unknown` is missing or dated in the future.
 *
 * @since 0.0.1
 * @example
 * const freshness: Freshness = assessFreshness(assertion, 'award', Date.now());
 */
export type Freshness = 'verified' | 'stale' | 'unknown';

/**
 * Classify an assertion for a step. Missing or future-dated assertions are unknown, never verified;
 * expired or over-age assertions are stale. An assertion exactly the step's maximum age is still verified, while one
 * at its `expiresAt` is already stale. A step that requires a synchronous recheck must still
 * perform it: `verified` here means only that the cached assertion may be shown, not that it may commit.
 *
 * @since 0.0.1
 * @param assertion - The supplier's last assertion, or `undefined` when none was received.
 * @param step - The saga step whose maximum age in `freshnessPolicy` applies.
 * @param now - The current time in epoch milliseconds, supplied by the caller so the check stays pure.
 * @returns `verified`, `stale` or `unknown` for this step at `now`.
 * @example
 * const freshness = assessFreshness({ asOf: now - 60_000, expiresAt: now + 3_600_000 }, 'award', now);
 */
export const assessFreshness = (
    assertion: FreshnessAssertion | undefined,
    step: FreshnessStep,
    now: number
): Freshness => {
    if (assertion === undefined || assertion.asOf > now) return 'unknown';
    if (assertion.expiresAt <= now || now - assertion.asOf > freshnessPolicy[step].maxAgeMs) return 'stale';
    return 'verified';
};

/**
 * Record classes with independent retention schedules, decoded from their wire names.
 *
 * @since 0.0.1
 * @example
 * const recordClass = Schema.decodeUnknownSync(RetentionClass)('payment-evidence');
 */
export const RetentionClass = Schema.Literal(
    'message',
    'unawarded-quote',
    'contract-evidence',
    'payment-evidence',
    'audit',
    'replay-nonce',
    'public-tombstone',
    'offline-cache'
);
/**
 * One of the eight record classes that `retentionPolicy` assigns a retention period.
 *
 * @since 0.0.1
 * @example
 * const recordClass: RetentionClass = 'audit';
 */
export type RetentionClass = typeof RetentionClass.Type;

/**
 * Default retention after the record's closing event (thread closed, award decided, contract ended,
 * payment settled, event recorded). Seven years covers the six-year UK limitation and HMRC record
 * periods with margin; jurisdictions that require longer (for example ten-year invoice keeping) extend
 * it. Personal data that is separable from evidence is erased or anonymized at the shorter class limit.
 * Values are milliseconds, counting a year as 365 days: two years for messages and unawarded quotes, seven
 * for contract evidence, payment evidence and audit records, seven days for replay nonces, 30 days for public
 * tombstones and 15 minutes for offline caches.
 *
 * @since 0.0.1
 * @example
 * const periodMs = retentionPolicy['contract-evidence'];
 */
export const retentionPolicy: Readonly<Record<RetentionClass, number>> = {
    message: 2 * 365 * day,
    'unawarded-quote': 2 * 365 * day,
    'contract-evidence': 7 * 365 * day,
    'payment-evidence': 7 * 365 * day,
    audit: 7 * 365 * day,
    'replay-nonce': 7 * day,
    'public-tombstone': 30 * day,
    'offline-cache': 15 * minute,
};

/**
 * Inputs that decide whether a record may be deleted or crypto-shredded now. `closedAt` and
 * `participantObligationsEndAt` are epoch milliseconds.
 *
 * @since 0.0.1
 * @example
 * const state: RetentionState = { recordClass: 'audit', closedAt, legalHold: false, participantObligationsEndAt: 0 };
 */
export interface RetentionState {
    readonly recordClass: RetentionClass;
    readonly closedAt: number;
    /** Longer jurisdiction-specific minimum, if one applies; shorter values are ignored. */
    readonly jurisdictionMinimumMs?: number;
    readonly legalHold: boolean;
    /** Every participant's independently held retention obligation must also have ended. */
    readonly participantObligationsEndAt: number;
}

/**
 * Earliest time the record may be destroyed, or `undefined` while a legal hold applies. The class period in
 * `retentionPolicy` is a sealed default that a jurisdiction minimum may only lengthen, never shorten, so a shorter
 * minimum is ignored. The result is never before `participantObligationsEndAt`. It computes the time only and
 * destroys nothing.
 *
 * @since 0.0.1
 * @param state - The record's class, closing time, any jurisdiction minimum, legal hold and participant obligations.
 * @returns The epoch millisecond from which destruction may proceed, or `undefined` under a legal hold.
 * @example
 * const dueAt = destructionDueAt({ recordClass: 'contract-evidence', closedAt, legalHold: false, participantObligationsEndAt: 0 });
 */
export const destructionDueAt = (state: RetentionState): number | undefined => {
    if (state.legalHold) return undefined;
    const period = Math.max(retentionPolicy[state.recordClass], state.jurisdictionMinimumMs ?? 0);
    return Math.max(state.closedAt + period, state.participantObligationsEndAt);
};

/**
 * Retry schedule for transient saga failures. Delays start at one second and double per failed attempt, capped at
 * five minutes; `recoveryAction` schedules at most seven retries, then compensates, or hands a payment collection to
 * manual recovery.
 *
 * @since 0.0.1
 * @example
 * const delayMs = Math.min(retryPolicy.maxDelayMs, retryPolicy.baseDelayMs * retryPolicy.factor ** (attempt - 1));
 */
export const retryPolicy = { baseDelayMs: 1_000, factor: 2, maxDelayMs: 5 * minute, maxAttempts: 8 } as const;

/**
 * Per-supplier saga steps in order. Each supplier leg of a mixed award runs independently. `recoveryAction` reads
 * this literal order to decide which earlier steps to compensate, so reordering it changes compensation.
 *
 * @since 0.0.1
 * @example
 * const step = Schema.decodeUnknownSync(SagaStep)('create-contract');
 */
export const SagaStep = Schema.Literal('hold-stock', 'create-contract', 'schedule-payment', 'collect-payment');
/**
 * One step of a supplier leg, from holding stock through collecting payment.
 *
 * @since 0.0.1
 * @example
 * const step: SagaStep = 'schedule-payment';
 */
export type SagaStep = typeof SagaStep.Type;
/**
 * How a step failed: transient may retry, permanent will not succeed, ambiguous may already have taken effect.
 *
 * @since 0.0.1
 * @example
 * const failure: SagaFailure = 'ambiguous';
 */
export type SagaFailure = 'transient' | 'permanent' | 'ambiguous';
/**
 * Undo actions, each idempotent and recorded as a new event; evidence is voided, never deleted. There is no undo
 * action for a collected payment.
 *
 * @since 0.0.1
 * @example
 * const undo: Compensation = 'release-stock-hold';
 */
export type Compensation = 'release-stock-hold' | 'void-contract-snapshot' | 'cancel-payment-schedule';

/**
 * The next action for one supplier leg: retry after `delayMs`, reconcile against the authoritative status, run the
 * listed compensations in order, or hand the leg to a person for manual recovery.
 *
 * @since 0.0.1
 * @example
 * const next: RecoveryAction = recoveryAction('create-contract', 'permanent', 1);
 */
export type RecoveryAction =
    | { readonly kind: 'retry'; readonly delayMs: number }
    | { readonly kind: 'reconcile' }
    | { readonly kind: 'compensate'; readonly undo: ReadonlyArray<Compensation> }
    | { readonly kind: 'manual-recovery' };

/**
 * Compensation for every completed step before `step`, in reverse order. The failed step never completed, so only its
 * predecessors are unwound, newest first, and `collect-payment` maps to no undo action rather than an invented payment
 * reversal.
 *
 * @param step - The failed step; only the steps before it in `SagaStep` order are unwound.
 * @returns The undo actions for the completed predecessors, newest first; empty for the first step.
 */
const undoBefore = (step: SagaStep): ReadonlyArray<Compensation> => {
    const undo: Record<SagaStep, Compensation | undefined> = {
        'hold-stock': 'release-stock-hold',
        'create-contract': 'void-contract-snapshot',
        'schedule-payment': 'cancel-payment-schedule',
        'collect-payment': undefined,
    };
    const done = SagaStep.literals.slice(0, SagaStep.literals.indexOf(step));
    return done
        .map(
            /**
             * Map each completed step to its undo action.
             *
             * @param completed - A step that finished before the failure.
             * @returns Its undo action, or `undefined` when it has none.
             */
            (completed) => undo[completed]
        )
        .filter(
            /**
             * Drop steps with no undo.
             *
             * @param action - The undo action looked up for one completed step.
             * @returns Whether an undo action exists.
             */
            (action): action is Compensation => action !== undefined
        )
        .reverse();
};

/**
 * Decide the next action for one supplier leg after `attempt` failed attempts (1-based).
 * Ambiguous outcomes always reconcile by idempotency key against the authoritative status first, at any step and
 * attempt. A transient failure retries with the `retryPolicy` backoff while `attempt` is below its `maxAttempts`.
 * Otherwise, once money may have moved at `collect-payment`, a person decides: collected payments are never
 * compensated automatically, and refunds go through manual recovery and the provider. Any earlier step undoes its
 * completed predecessors. A failing leg never rolls back another supplier's leg.
 *
 * @since 0.0.1
 * @param step - The saga step that failed; it decides which completed steps are compensated.
 * @param failure - Whether the failure was transient, permanent or ambiguous.
 * @param attempt - How many attempts have failed so far, counting from 1; it is not validated, so callers pass a positive integer.
 * @returns A retry with its delay, a reconcile, a compensation list or manual recovery.
 * @example
 * const next = recoveryAction('schedule-payment', 'transient', 3);
 */
export const recoveryAction = (step: SagaStep, failure: SagaFailure, attempt: number): RecoveryAction => {
    if (failure === 'ambiguous') return { kind: 'reconcile' };
    if (failure === 'transient' && attempt < retryPolicy.maxAttempts) {
        const delayMs = Math.min(retryPolicy.maxDelayMs, retryPolicy.baseDelayMs * retryPolicy.factor ** (attempt - 1));
        return { kind: 'retry', delayMs };
    }
    if (step === 'collect-payment') return { kind: 'manual-recovery' };
    return { kind: 'compensate', undo: undoBefore(step) };
};

/**
 * Line sources compared during invoice reconciliation; `contract-schedule` is the baseline the others must match.
 *
 * @since 0.0.1
 * @example
 * const source: InvoiceSource = 'provider-invoice';
 */
export type InvoiceSource = 'contract-schedule' | 'provider-invoice' | 'supplier-accounting';
/**
 * One named invoice line and its amount in minor units, as one source reports it. Lines are matched by `line` name and
 * compared by exact amount.
 *
 * @since 0.0.1
 * @example
 * const line: ReconciliationLine = { line: 'deposit', amountMinor: 50_000 };
 */
export interface ReconciliationLine {
    readonly line: string;
    readonly amountMinor: number;
}
/**
 * Either every compared source matches the schedule, or a discrepancy listing each disagreeing line name once, sorted.
 *
 * @since 0.0.1
 * @example
 * const result: ReconciliationResult = { state: 'discrepancy', lines: ['balance', 'deposit'] };
 */
export type ReconciliationResult =
    { readonly state: 'matched' } | { readonly state: 'discrepancy'; readonly lines: ReadonlyArray<string> };

/**
 * Compare provider and supplier lines against the immutable Eventiva contract schedule, which is the
 * baseline. Any missing, extra or different line is a discrepancy for manual review; nothing is adjusted. A line
 * repeated within one source is a discrepancy as well, because a repeat would otherwise hide a double charge behind one
 * matching entry. A source left out of `others` is not compared, and schedule lines are assumed unique: a repeated
 * schedule line keeps only its last amount.
 *
 * @since 0.0.1
 * @param schedule - The contract schedule lines that every other source must match exactly.
 * @param others - The provider invoice and supplier accounting lines, by source; either may be omitted.
 * @returns `matched`, or `discrepancy` with each disagreeing line name once, sorted.
 * @example
 * const result = reconcileInvoice(schedule, { 'provider-invoice': providerLines, 'supplier-accounting': supplierLines });
 */
export const reconcileInvoice = (
    schedule: ReadonlyArray<ReconciliationLine>,
    others: Readonly<Partial<Record<Exclude<InvoiceSource, 'contract-schedule'>, ReadonlyArray<ReconciliationLine>>>>
): ReconciliationResult => {
    const expected = new Map(
        schedule.map(
            /**
             * Index baseline lines.
             *
             * @param l - One contract schedule line.
             * @returns The line name paired with its amount.
             */
            (l) => [l.line, l.amountMinor]
        )
    );
    const bad = new Set<string>();
    for (const lines of Object.values(others)) {
        const seen = new Map<string, number>();
        for (const { line, amountMinor } of lines) {
            if (seen.has(line)) bad.add(line);
            seen.set(line, amountMinor);
        }
        for (const [line, amount] of expected) if (seen.get(line) !== amount) bad.add(line);
        for (const line of seen.keys()) if (!expected.has(line)) bad.add(line);
    }
    return bad.size === 0 ? { state: 'matched' } : { state: 'discrepancy', lines: [...bad].sort() };
};
