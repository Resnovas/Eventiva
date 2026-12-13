/**
 * @file tests/contracts/src/decisions.oracle.spec.ts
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

import { transition } from '@eventiva/contracts/machine';
import {
    assessFreshness,
    reconcileInvoice,
    FreshnessStep,
    freshnessPolicy,
    RetentionClass,
    retentionPolicy,
    quoteValidity,
    SagaStep,
    destructionDueAt,
    retryPolicy,
    recoveryAction,
} from '@eventiva/contracts/marketplace-policy';
import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles';
import { Effect, Either } from 'effect';
import type { LazyArg } from 'effect/Function';
import fc from 'fast-check';
import { fixedSeeds, runs, valueAt, withValue } from './invoice-oracle-kit.ts';

/**
 * Compare a named public decision with the independent model, including the refusal category.
 *
 * @param _input - The history, already reflected in the expected decision.
 * @param trace - The single decision recorded by the driver.
 * @param expected - The public result required by this history.
 * @returns The verdict for the decision.
 */
const judge = (_input: unknown, trace: ReadonlyArray<Observation>, expected: unknown) =>
    differs('decision', 'decision', valueAt(trace, 'decision'), expected) ?? pass;

/**
 * Observe a thrown defect as a distinct outcome. No documented decision permits an exception.
 *
 * @param run - One synchronous public call.
 * @returns Its decision or an explicit defect marker for the law to reject.
 */
const outcome = (run: LazyArg<unknown>): unknown => {
    try {
        return run();
    } catch (error) {
        return { defect: error instanceof Error ? error.name : 'non-error' };
    }
};

const clockCases = ['valid', 'current', 'expired', 'future', 'too old', 'missing', 'asOf', 'expiresAt', 'now'] as const;
/** One boundary condition on a supplier assertion. */
type ClockCase = (typeof clockCases)[number];
/** A synthetic reference time and a non-finite replacement for one timestamp. */
interface Clock {
    readonly kind: ClockCase;
    readonly time: number;
    readonly invalid: number;
}

oracleProperty<Clock, string>({
    id: 'marketplace/payment-clock',
    owns: ['packages/contracts/src/marketplace-policy.ts#assessFreshness'],
    law: {
        statement:
            'Only finite assertions no older than one minute and strictly before expiry can be verified for payment.',
        authority:
            'The payment row of freshnessPolicy and the inclusive age and exclusive expiry contract of assessFreshness.',
        limits: 'One payment decision at a time, with one absent, invalid or displaced timestamp.',
    },
    histories: {
        arbitrary: fc.record({
            kind: fc.constantFrom(...clockCases),
            time: fc.integer({ min: 100_000, max: 2_000_000_000 }),
            invalid: fc.constantFrom(NaN, Infinity, -Infinity),
        }),
        runs,
        fixedSeeds,
        states: clockCases,
        constructed: clockCases.map(
            /**
             * Force every boundary independently of the drawn clock.
             *
             * @param kind - Required payment boundary.
             * @returns A construction that reaches this boundary.
             */ (kind) => ({
                name: kind,
                enters: [kind],
                /**
                 * Keep the generated time and force a specific clock defect.
                 *
                 * @param base - Generated time and invalid replacement.
                 * @returns The clock with this boundary selected.
                 */
                build: (base: Clock) => ({ ...base, kind }),
            })
        ),
    },
    /**
     * Name the clock case reached by construction.
     *
     * @param clock - Constructed or generated assertion history.
     * @returns The scenario reached.
     */
    reached: (clock) => [clock.kind],
    /**
     * Classify the scenario independently of production's timestamps.
     *
     * @param clock - One payment observation.
     * @returns The expected freshness classification.
     */
    model: (clock) => {
        const { kind } = clock;
        if (kind === 'valid' || kind === 'current') return 'verified';
        return kind === 'expired' || kind === 'too old' ? 'stale' : 'unknown';
    },
    /**
     * Present a single clock perturbation at the age or expiry boundary.
     *
     * @param clock - Scenario and timestamps.
     * @param observe - Records the public classification.
     */
    driver: (clock, observe) => {
        const { kind, time, invalid } = clock;
        const asOf = kind === 'future' ? time + 1 : time - (kind === 'too old' ? 60_001 : 60_000);
        const assertion = {
            asOf: kind === 'asOf' ? invalid : kind === 'current' ? time : asOf,
            expiresAt: kind === 'expiresAt' ? invalid : time + (kind === 'expired' ? 0 : 1),
        };
        observe(
            'decision',
            outcome(
                /**
                 * Classify the perturbed clock.
                 *
                 * @returns The public freshness label.
                 */
                () =>
                    assessFreshness(
                        kind === 'missing' ? undefined : assertion,
                        'payment',
                        kind === 'now' ? invalid : time
                    )
            )
        );
    },
    check: judge,
    calibrations: [
        {
            name: 'invalid clock verified',
            law: 'decision',
            history: { constructed: 'now' },
            /**
             * Simulate treating unordered comparisons as a positive decision.
             *
             * @param trace - Clean refusal.
             * @returns The same trace with a false verification.
             */
            corrupt: (trace) => withValue(trace, 'decision', 'verified'),
        },
    ],
});

const amounts = [
    'exact',
    'fraction',
    'overflow',
    'schedule only',
    'mismatch',
    'duplicate',
    'extra',
    'missing',
] as const;
/** An invoice comparison with a single intentional change or an exact match. */
type Amount = (typeof amounts)[number];
oracleProperty<Amount, object>({
    id: 'marketplace/minor-units',
    owns: ['packages/contracts/src/marketplace-policy.ts#reconcileInvoice'],
    law: {
        statement:
            'An exact schedule match requires a safe integer per line, no duplicate provider lines and the same line set.',
        authority: 'reconcileInvoice compares exact minor units and reports each disagreeing name once, sorted.',
        limits: 'One schedule entry with an optional second entry in the provider invoice.',
    },
    histories: amounts,
    /**
     * Name the amount or shape change under test.
     *
     * @param kind - Invoice scenario.
     * @returns The stable scenario name.
     */
    label: (kind) => kind,
    /**
     * A single extra charge disagrees only on its own name.
     *
     * @param kind - Line-set or amount change.
     * @returns Exact match or sorted discrepancy names.
     */
    model: (kind) =>
        kind === 'exact'
            ? { state: 'matched' }
            : { state: 'discrepancy', lines: [kind === 'extra' ? 'extra' : 'hire'] },
    /**
     * Construct equal rounded amounts from distinct integers and vary the submitted line set.
     *
     * @param kind - Change applied to the schedule or invoice.
     * @param observe - Records the reconciliation result.
     */
    driver: (kind, observe) => {
        const unsafe = kind === 'overflow' || kind === 'schedule only';
        const amountMinor = unsafe ? Number(2n ** 53n + 1n) : kind === 'fraction' ? 0.5 : Number.MAX_SAFE_INTEGER;
        const entry = { line: 'hire', amountMinor };
        const reported = kind === 'overflow' ? 2 ** 53 : amountMinor;
        const lines = kind === 'missing' ? [] : [{ ...entry, amountMinor: kind === 'mismatch' ? 0 : reported }];
        if (kind === 'extra') lines.push({ ...entry, line: 'extra' });
        if (kind === 'duplicate') lines.push(entry);
        observe(
            'decision',
            outcome(
                /**
                 * Compare the provider report with its contract line.
                 *
                 * @returns The full reconciliation result.
                 */
                () => reconcileInvoice([entry], kind === 'schedule only' ? {} : { 'provider-invoice': lines })
            )
        );
    },
    check: judge,
    calibrations: [
        {
            name: 'rounded equality',
            law: 'decision',
            history: { enumerated: 2 },
            /**
             * Simulate comparing rounded doubles alone.
             *
             * @param trace - Clean discrepancy.
             * @returns A false exact match.
             */
            corrupt: (trace) => withValue(trace, 'decision', { state: 'matched' }),
        },
    ],
});

const origins = [
    'pending',
    'closed',
    'constructor',
    'toString',
    '__proto__',
    'absent',
    'declared constructor',
] as const;
oracleProperty<(typeof origins)[number], string>({
    id: 'machine/own-edges',
    owns: ['packages/contracts/src/machine.ts#transition'],
    law: {
        statement:
            'Only an own edge to the target succeeds. Every other source returns a typed conflict for the given record.',
        authority: 'The public transition contract requires illegal-transition for an undeclared edge.',
        limits: 'One target and ordinary records, including a deliberately declared prototype-named state.',
    },
    histories: origins,
    /**
     * Preserve the spelling of the source state.
     *
     * @param origin - State spelling or declared alias.
     * @returns The replay label.
     */
    label: (origin) => origin,
    /**
     * Only the two explicitly connected states have edges to closed.
     *
     * @param origin - Source state in the proposed graph.
     * @returns The target or complete typed conflict.
     */
    model: (origin) =>
        origin === 'pending' || origin === 'declared constructor' ? 'closed' : 'StorageConflict:row:illegal-transition',
    /**
     * Run the Effect and record typed failure details. A thrown defect fails the history.
     *
     * @param origin - State or alias selected by the history.
     * @param observe - Records the resulting state or conflict.
     */
    driver: (origin, observe) => {
        const declared = origin === 'declared constructor';
        const edges: Readonly<Record<string, ReadonlyArray<string>>> = declared
            ? { constructor: ['closed'], closed: [] }
            : { pending: ['closed'], closed: [] };
        observe(
            'decision',
            outcome(
                /**
                 * Execute the requested edge in the synthetic graph.
                 *
                 * @returns The target or the exact conflict identity and reason.
                 */
                () => {
                    const result = Effect.runSync(
                        Effect.either(transition(edges, 'row', declared ? 'constructor' : origin, 'closed'))
                    );
                    return Either.isRight(result)
                        ? result.right
                        : [result.left._tag, result.left.id, result.left.reason].join(':');
                }
            )
        );
    },
    check: judge,
    calibrations: [
        {
            name: 'inherited state granted',
            law: 'decision',
            history: { enumerated: 2 },
            /**
             * Simulate an undeclared edge succeeding.
             *
             * @param trace - Refused transition.
             * @returns A false successful transition.
             */
            corrupt: (trace) => withValue(trace, 'decision', 'closed'),
        },
    ],
});

const policies = ['windows', 'retention', 'recovery'] as const;
const stages = ['hold-stock', 'create-contract', 'schedule-payment', 'collect-payment'] as const;
const expiry = {
    message: 63072000000,
    'unawarded-quote': 63072000000,
    'contract-evidence': 220752000000,
    'payment-evidence': 220752000000,
    audit: 220752000000,
    'replay-nonce': 604800000,
    'public-tombstone': 2592000000,
    'offline-cache': 900000,
} as const;

/**
 * State the approved outcomes as tables, independently of the implementation's time arithmetic and compensation walk.
 *
 * @param policy - The part of the profile being checked.
 * @returns Public policy values and decisions in the order the driver requests them.
 */
const expectedProfile = (policy: (typeof policies)[number]): unknown => {
    if (policy === 'windows')
        return [
            ['quote-send', 'award', 'contract-acceptance', 'payment'],
            {
                'quote-send': { maxAgeMs: 86400000, synchronousRecheck: false },
                award: { maxAgeMs: 900000, synchronousRecheck: true },
                'contract-acceptance': { maxAgeMs: 60000, synchronousRecheck: true },
                payment: { maxAgeMs: 60000, synchronousRecheck: true },
            },
            { defaultMs: 1209600000, maximumMs: 7776000000 },
        ];
    if (policy === 'retention') return [Object.keys(expiry), expiry, 900005, 2000005, 3000000, 'held'];
    const actions: object[] = [];
    const exhausted = [
        { kind: 'compensate', undo: [] },
        { kind: 'compensate', undo: ['release-stock-hold'] },
        { kind: 'compensate', undo: ['void-contract-snapshot', 'release-stock-hold'] },
        { kind: 'manual-recovery' },
    ];
    for (const final of exhausted) {
        actions.push({ kind: 'reconcile' }, final);
        for (const delayMs of [1000, 2000, 4000, 8000, 16000, 32000, 64000]) actions.push({ kind: 'retry', delayMs });
        actions.push(final);
    }
    return [stages, { baseDelayMs: 1000, factor: 2, maxDelayMs: 300000, maxAttempts: 8 }, actions];
};

/**
 * Exercise all retry decisions and retention precedence without a live supplier, timer or storage engine.
 *
 * @param policy - Profile table and public decisions to observe.
 * @returns Ordered observations, including the literal schema values.
 */
const publicProfile = (policy: (typeof policies)[number]): unknown => {
    if (policy === 'windows') return [FreshnessStep.literals, freshnessPolicy, quoteValidity];
    if (policy === 'retention') {
        const state = {
            recordClass: 'offline-cache',
            closedAt: 5,
            legalHold: false,
            participantObligationsEndAt: 1,
        } as const;
        return [
            RetentionClass.literals,
            retentionPolicy,
            destructionDueAt(state),
            destructionDueAt({ ...state, jurisdictionMinimumMs: 2000000 }),
            destructionDueAt({ ...state, participantObligationsEndAt: 3000000 }),
            destructionDueAt({ ...state, legalHold: true }) ?? 'held',
        ];
    }
    const actions: object[] = [];
    for (const step of stages) {
        actions.push(recoveryAction(step, 'ambiguous', 1), recoveryAction(step, 'permanent', 1));
        for (let attempt = 1; attempt <= 8; attempt += 1) actions.push(recoveryAction(step, 'transient', attempt));
    }
    return [SagaStep.literals, retryPolicy, actions];
};

oracleProperty<(typeof policies)[number], unknown>({
    id: 'marketplace/profile',
    owns: ['packages/contracts/src/marketplace-policy.ts'],
    law: {
        statement:
            'The published marketplace profile fixes windows, rechecks, retention floors and the action for each payment saga failure.',
        authority:
            'docs/trust-profile.md, eventiva.marketplace.v1 and the public recoveryAction and destructionDueAt contracts.',
        limits: 'Every stage and all eight attempts. Retention precedence uses the offline-cache class with synthetic absolute times.',
    },
    histories: policies,
    /**
     * Name the public table in replay output.
     *
     * @param policy - Selected profile.
     * @returns The table name.
     */
    label: (policy) => policy,
    model: expectedProfile,
    /**
     * Collect the decisions for one part of the profile.
     *
     * @param policy - Selected profile.
     * @param observe - Records the full decision table.
     */
    driver: (policy, observe) => {
        observe(
            'decision',
            outcome(
                /**
                 * Read the exported profile and run its examples.
                 *
                 * @returns The observable constants and decisions.
                 */
                () => publicProfile(policy)
            )
        );
    },
    check: judge,
    calibrations: [
        {
            name: 'retention lost during legal hold',
            law: 'decision',
            history: { enumerated: 1 },
            /**
             * Substitute a concrete expiry for an active legal hold.
             *
             * @param trace - Correct retention observations.
             * @returns A trace claiming an expiry despite the hold.
             */
            corrupt: (trace) =>
                withValue(trace, 'decision', [Object.keys(expiry), expiry, 900005, 2000005, 3000000, 900005]),
        },
    ],
});
