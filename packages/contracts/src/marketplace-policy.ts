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
 * Schema for marketplace saga steps that depend on a supplier's availability, stock, or price assertion.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { FreshnessStep } from '@eventiva/contracts/marketplace-policy';
 * const step = Schema.decodeUnknownSync(FreshnessStep)('award');
 */
export const FreshnessStep = Schema.Literal('quote-send', 'award', 'contract-acceptance', 'payment');
/**
 * Closed union of marketplace steps governed by `freshnessPolicy`.
 *
 * @since 0.0.1
 * @example
 * import type { FreshnessStep } from '@eventiva/contracts/marketplace-policy';
 * const step: FreshnessStep = 'payment';
 */
export type FreshnessStep = typeof FreshnessStep.Type;

/**
 * Sealed maximum assertion age (in milliseconds) and synchronous recheck requirement for each `FreshnessStep`.
 *
 * @since 0.0.1
 * @example
 * import { freshnessPolicy } from '@eventiva/contracts/marketplace-policy';
 * const awardMaxAge = freshnessPolicy.award.maxAgeMs;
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
 * Default (14 days) and maximum (90 days) supplier quote validity durations in milliseconds.
 *
 * @since 0.0.1
 * @example
 * import { quoteValidity } from '@eventiva/contracts/marketplace-policy';
 * const maxMs = quoteValidity.maximumMs;
 */
export const quoteValidity = { defaultMs: 14 * day, maximumMs: 90 * day } as const;

/**
 * Supplier-owned assertion timestamp (`asOf`) and expiry (`expiresAt`) in UTC epoch milliseconds as last received by the marketplace.
 *
 * @since 0.0.1
 * @example
 * import type { FreshnessAssertion } from '@eventiva/contracts/marketplace-policy';
 * const assertion: FreshnessAssertion = { asOf: 1_700_000_000_000, expiresAt: 1_700_003_600_000 };
 */
export interface FreshnessAssertion {
    readonly asOf: number;
    readonly expiresAt: number;
}
/**
 * Freshness classification returned by `assessFreshness` (`verified`, `stale`, or `unknown`).
 *
 * @since 0.0.1
 * @example
 * import type { Freshness } from '@eventiva/contracts/marketplace-policy';
 * const status: Freshness = 'stale';
 */
export type Freshness = 'verified' | 'stale' | 'unknown';

/**
 * Classify a cached supplier assertion for a marketplace step at instant `now`.
 *
 * Missing or future-dated assertions return `'unknown'`, expired or over-age assertions return `'stale'`, and `'verified'` means only that the cached assertion may be shown (steps requiring a synchronous recheck must still perform it before commit).
 *
 * @since 0.0.1
 * @param assertion - Last recorded supplier assertion, or `undefined` when none has been received.
 * @param step - Marketplace step whose `maxAgeMs` ceiling applies.
 * @param now - Current evaluation timestamp in UTC epoch milliseconds.
 * @returns `'verified'`, `'stale'`, or `'unknown'`.
 * @example
 * import { assessFreshness } from '@eventiva/contracts/marketplace-policy';
 * const state = assessFreshness({ asOf: 1000, expiresAt: 60_000 }, 'payment', 20_000);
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
 * Schema for marketplace record categories carrying independent retention schedules.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { RetentionClass } from '@eventiva/contracts/marketplace-policy';
 * const cls = Schema.decodeUnknownSync(RetentionClass)('audit');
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
 * Closed union of marketplace retention classes indexed by `retentionPolicy`.
 *
 * @since 0.0.1
 * @example
 * import type { RetentionClass } from '@eventiva/contracts/marketplace-policy';
 * const cls: RetentionClass = 'contract-evidence';
 */
export type RetentionClass = typeof RetentionClass.Type;

/**
 * Sealed minimum retention durations (in milliseconds) after each record class's closing event.
 *
 * Seven years covers the six-year UK limitation and HMRC record periods with margin; jurisdictions requiring longer extend the floor, while separable personal data is erased at the shorter class limit.
 *
 * @since 0.0.1
 * @example
 * import { retentionPolicy } from '@eventiva/contracts/marketplace-policy';
 * const auditMs = retentionPolicy.audit;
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
 * Inputs evaluated by `destructionDueAt` to decide when a marketplace record may be deleted or crypto-shredded.
 *
 * @since 0.0.1
 * @example
 * import type { RetentionState } from '@eventiva/contracts/marketplace-policy';
 * const state: RetentionState = { recordClass: 'audit', closedAt: 0, legalHold: false, participantObligationsEndAt: 0 };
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
 * Compute the earliest UTC epoch millisecond at which a record may be destroyed, or `undefined` while a legal hold applies.
 *
 * @since 0.0.1
 * @param state - Closing timestamp, record class, optional longer jurisdiction floor, legal-hold flag, and participant obligations end.
 * @returns Earliest permissible destruction timestamp in UTC epoch milliseconds, or `undefined` when `state.legalHold` is `true`.
 * @example
 * import { destructionDueAt } from '@eventiva/contracts/marketplace-policy';
 * const due = destructionDueAt({ recordClass: 'replay-nonce', closedAt: 1000, legalHold: false, participantObligationsEndAt: 1000 });
 */
export const destructionDueAt = (state: RetentionState): number | undefined => {
    if (state.legalHold) return undefined;
    // A jurisdiction may only lengthen the sealed default, never shorten it.
    const period = Math.max(retentionPolicy[state.recordClass], state.jurisdictionMinimumMs ?? 0);
    return Math.max(state.closedAt + period, state.participantObligationsEndAt);
};

/**
 * Exponential backoff schedule for transient marketplace saga failures before escalating to compensation or manual recovery.
 *
 * @since 0.0.1
 * @example
 * import { retryPolicy } from '@eventiva/contracts/marketplace-policy';
 * const attempts = retryPolicy.maxAttempts;
 */
export const retryPolicy = { baseDelayMs: 1_000, factor: 2, maxDelayMs: 5 * minute, maxAttempts: 8 } as const;

/**
 * Schema for ordered per-supplier saga steps; each supplier leg of a mixed award runs independently.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { SagaStep } from '@eventiva/contracts/marketplace-policy';
 * const step = Schema.decodeUnknownSync(SagaStep)('hold-stock');
 */
export const SagaStep = Schema.Literal('hold-stock', 'create-contract', 'schedule-payment', 'collect-payment');
/**
 * Closed union of ordered supplier saga steps.
 *
 * @since 0.0.1
 * @example
 * import type { SagaStep } from '@eventiva/contracts/marketplace-policy';
 * const step: SagaStep = 'create-contract';
 */
export type SagaStep = typeof SagaStep.Type;
/**
 * Failure classification for a saga step: `transient` may retry, `permanent` will not succeed, and `ambiguous` may already have taken effect.
 *
 * @since 0.0.1
 * @example
 * import type { SagaFailure } from '@eventiva/contracts/marketplace-policy';
 * const failure: SagaFailure = 'ambiguous';
 */
export type SagaFailure = 'transient' | 'permanent' | 'ambiguous';
/**
 * Idempotent compensation step recorded as a new event (voiding evidence rather than deleting it).
 *
 * @since 0.0.1
 * @example
 * import type { Compensation } from '@eventiva/contracts/marketplace-policy';
 * const undo: Compensation = 'release-stock-hold';
 */
export type Compensation = 'release-stock-hold' | 'void-contract-snapshot' | 'cancel-payment-schedule';

/**
 * Next recovery directive computed by `recoveryAction` for one supplier saga leg.
 *
 * @since 0.0.1
 * @example
 * import type { RecoveryAction } from '@eventiva/contracts/marketplace-policy';
 * const action: RecoveryAction = { kind: 'reconcile' };
 */
export type RecoveryAction =
    | { readonly kind: 'retry'; readonly delayMs: number }
    | { readonly kind: 'reconcile' }
    | { readonly kind: 'compensate'; readonly undo: ReadonlyArray<Compensation> }
    | { readonly kind: 'manual-recovery' };

/**
 * Compute the reverse-ordered compensation sequence for every step completed strictly before `step`.
 *
 * @param step - Failed saga step whose completed predecessors must be unwound.
 * @returns Ordered list of idempotent `Compensation` actions, newest completed step first.
 */
const undoBefore = (step: SagaStep): ReadonlyArray<Compensation> => {
    // The failed step never completed; unwind only its predecessors, newest first, without inventing a payment reversal.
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
             * Map one completed saga step to its corresponding compensation action, if any.
             *
             * @param completed - Earlier saga step that completed before the failing step.
             * @returns The matching `Compensation` literal or `undefined`.
             */
            (completed) => undo[completed]
        )
        .filter(
            /**
             * Narrow out steps that have no automated compensation action.
             *
             * @param action - Optional compensation entry produced from `undo`.
             * @returns `true` when `action` is a defined `Compensation`.
             */
            (action): action is Compensation => action !== undefined
        )
        .reverse();
};

/**
 * Decide the next recovery action for one supplier leg after `attempt` failed attempts (1-based).
 *
 * Ambiguous outcomes always reconcile by idempotency key first; collected payments never compensate automatically and escalate to manual recovery; a failing leg never rolls back another supplier's leg.
 *
 * @since 0.0.1
 * @param step - Supplier saga step that failed.
 * @param failure - Whether the failure was `transient`, `permanent`, or `ambiguous`.
 * @param attempt - One-based count of failed attempts completed so far.
 * @returns A `RecoveryAction` directing retry, reconcile, reverse compensation, or manual recovery.
 * @example
 * import { recoveryAction } from '@eventiva/contracts/marketplace-policy';
 * const next = recoveryAction('schedule-payment', 'permanent', 1);
 */
export const recoveryAction = (step: SagaStep, failure: SagaFailure, attempt: number): RecoveryAction => {
    if (failure === 'ambiguous') return { kind: 'reconcile' };
    if (failure === 'transient' && attempt < retryPolicy.maxAttempts) {
        const delayMs = Math.min(retryPolicy.maxDelayMs, retryPolicy.baseDelayMs * retryPolicy.factor ** (attempt - 1));
        return { kind: 'retry', delayMs };
    }
    // Once money may have moved, a person decides; otherwise undo the completed earlier steps.
    if (step === 'collect-payment') return { kind: 'manual-recovery' };
    return { kind: 'compensate', undo: undoBefore(step) };
};

/**
 * Line sources compared during marketplace invoice reconciliation.
 *
 * @since 0.0.1
 * @example
 * import type { InvoiceSource } from '@eventiva/contracts/marketplace-policy';
 * const source: InvoiceSource = 'provider-invoice';
 */
export type InvoiceSource = 'contract-schedule' | 'provider-invoice' | 'supplier-accounting';
/**
 * One line item identifier and integer minor-unit amount compared against the contract schedule baseline.
 *
 * @since 0.0.1
 * @example
 * import type { ReconciliationLine } from '@eventiva/contracts/marketplace-policy';
 * const item: ReconciliationLine = { line: 'stage-lighting', amountMinor: 25000 };
 */
export interface ReconciliationLine {
    readonly line: string;
    readonly amountMinor: number;
}
/**
 * Outcome of `reconcileInvoice`: either `'matched'` or `'discrepancy'` listing every mismatched, missing, extra, or duplicated line identifier in sorted order.
 *
 * @since 0.0.1
 * @example
 * import type { ReconciliationResult } from '@eventiva/contracts/marketplace-policy';
 * const ok: ReconciliationResult = { state: 'matched' };
 */
export type ReconciliationResult =
    { readonly state: 'matched' } | { readonly state: 'discrepancy'; readonly lines: ReadonlyArray<string> };

/**
 * Compare provider and supplier invoice lines against the immutable Eventiva contract schedule baseline without adjusting any amount.
 *
 * @since 0.0.1
 * @param schedule - Authoritative contract-schedule line amounts acting as the reconciliation baseline.
 * @param others - External line lists keyed by non-baseline `InvoiceSource` (`provider-invoice`, `supplier-accounting`).
 * @returns `{ state: 'matched' }` when every supplied source matches `schedule` with no duplicate lines, or `{ state: 'discrepancy', lines }` sorted lexicographically.
 * @example
 * import { reconcileInvoice } from '@eventiva/contracts/marketplace-policy';
 * const result = reconcileInvoice([{ line: 'fee', amountMinor: 500 }], { 'provider-invoice': [{ line: 'fee', amountMinor: 500 }] });
 */
export const reconcileInvoice = (
    schedule: ReadonlyArray<ReconciliationLine>,
    others: Readonly<Partial<Record<Exclude<InvoiceSource, 'contract-schedule'>, ReadonlyArray<ReconciliationLine>>>>
): ReconciliationResult => {
    const expected = new Map(
        schedule.map(
            /**
             * Project one baseline schedule line into a `[line, amountMinor]` map entry.
             *
             * @param l - Baseline contract-schedule line item.
             * @returns Key-value tuple indexing the expected minor-unit amount by line identifier.
             */
            (l) => [l.line, l.amountMinor]
        )
    );
    const bad = new Set<string>();
    for (const lines of Object.values(others)) {
        const seen = new Map<string, number>();
        for (const { line, amountMinor } of lines) {
            // A repeated line would otherwise hide a double charge behind one matching entry.
            if (seen.has(line)) bad.add(line);
            seen.set(line, amountMinor);
        }
        for (const [line, amount] of expected) if (seen.get(line) !== amount) bad.add(line);
        for (const line of seen.keys()) if (!expected.has(line)) bad.add(line);
    }
    return bad.size === 0 ? { state: 'matched' } : { state: 'discrepancy', lines: [...bad].sort() };
};
