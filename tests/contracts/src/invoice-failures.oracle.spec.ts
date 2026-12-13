/**
 * @file tests/contracts/src/invoice-failures.oracle.spec.ts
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

import type * as InvoiceContract from '@eventiva/contracts/invoice';
import { differs, oracleProperty, pass, type Observation, type Verdict } from '@tanstack/oracles';
import { Cause, Effect, Either, Exit, Option, Schema } from 'effect';
import { oracleIds, threw, valueAt, withValue, type Observe } from './invoice-oracle-kit.ts';

/**
 * This oracle owns the bounded failures and the provider port of `packages/contracts/src/invoice.ts`: the
 * `InvoiceDraftFailure` and `InvoiceProviderFailure` classes, the `failureBase` constructor and the `InvoiceProvider`
 * tag. The classes declare no members of their own, so they are not units the gate can name; this file owns the whole
 * source, which is the only owner the gate accepts for their mutants.
 *
 * ```ts
 * decode(InvoiceDraftFailure)({ _tag: 'InvoiceDraftFailure', reason: 'conflict' }) // -> accepted: own keys _tag, reason
 * decode(InvoiceDraftFailure)({ _tag: 'InvoiceDraftFailure', reason: 'paid' }) // -> refused
 * new InvoiceProviderFailure({ reason: 'unavailable' }) // -> an Error whose own keys are _tag and reason; yielding it fails with it
 * Effect.flatMap(InvoiceProvider, (provider) => provider.execute(command)) // -> the provided implementation's result, unchanged
 * ```
 *
 * Draft failure: `InvoiceDraftFailure` accepts a reason exactly when it is one of the seven documented categories,
 * and an accepted failure is an `Error` that keeps only `_tag` and `reason` and encodes to them. Provider failure: an
 * `InvoiceProviderFailure` of each documented reason is an `Error` tagged `InvoiceProviderFailure` that keeps only
 * `_tag` and `reason`, and yielding it fails with that same failure. Provider port: a program that asks for
 * `InvoiceProvider` receives the implementation that was provided, so its result or its bounded failure arrives
 * unchanged, with no gating of its own.
 *
 * The models restate the JSDoc in tables; they never read production values. Every history is enumerated: each
 * candidate reason, each provider reason, and each port outcome. Drivers load the contract module themselves from a
 * fixed specifier and record plain data, or a throw.
 *
 * Limits. Telemetry redaction, the meaning of each reason to an operator and real provider adapters are not judged:
 * the port law uses a stub, so it shows only that the tag carries the provided service unchanged. Reasons are judged
 * from the documented list and the near misses in the tables.
 */
const contract =
    'packages/contracts/src/invoice.ts (InvoiceDraftFailure, InvoiceProviderFailure and InvoiceProvider JSDoc)';
const draftReasons: ReadonlyArray<unknown> = [
    'invalid',
    'limit',
    'not-found',
    'reference',
    'conflict',
    'denied',
    'unavailable',
];
const draftCandidates: ReadonlyArray<unknown> = [
    ...draftReasons,
    'Invalid',
    'denied ',
    '',
    'paid',
    'issued',
    3,
    null,
    undefined,
];
/** One documented reason of a provider failure. */
type ProviderReason = 'invalid' | 'unsupported' | 'unavailable' | 'not-found' | 'conflict';
const providerReasons: ReadonlyArray<ProviderReason> = [
    'invalid',
    'unsupported',
    'unavailable',
    'not-found',
    'conflict',
];
const failureKeys = ['_tag', 'reason'];

/** The public invoice contract module, which each driver loads itself. */
type Invoice = typeof InvoiceContract;

/**
 * Loads the public invoice contract inside a driver, from a fixed specifier, so a module that fails to load is a
 * recorded throw rather than a file that never runs.
 *
 * @returns The loaded contract module.
 */
const loadInvoice = (): Promise<Invoice> => import('@eventiva/contracts/invoice');

/**
 * Lists an object's own enumerable keys in a stable order.
 *
 * @param value - A failure instance.
 * @returns Its own keys, sorted.
 */
const ownKeys = (value: object): ReadonlyArray<string> => Object.keys(value).toSorted();

/**
 * Compares the value recorded at a checkpoint with the owed one.
 *
 * @param checkpoint - Where the driver recorded the value.
 * @param law - Which law a difference is reported under.
 * @param observations - The trace.
 * @param expected - The owed value.
 * @returns The verdict under that law.
 */
const judgeAt = (
    checkpoint: string,
    law: string,
    observations: ReadonlyArray<Observation>,
    expected: unknown
): Verdict =>
    differs(
        checkpoint,
        law,
        valueAt(observations, checkpoint),
        expected,
        'the recorded facts differ from the owed ones'
    ) ?? pass;

/**
 * Replaces one field of the record at a checkpoint, for a calibration's wrong answer.
 *
 * @param trace - The clean trace.
 * @param checkpoint - The checkpoint to corrupt.
 * @param field - The field to replace.
 * @param value - The wrong value.
 * @returns The corrupted trace.
 */
const withField = (
    trace: ReadonlyArray<Observation>,
    checkpoint: string,
    field: string,
    value: unknown
): ReadonlyArray<Observation> => {
    const recorded = valueAt(trace, checkpoint);
    return withValue(
        trace,
        checkpoint,
        typeof recorded === 'object' && recorded !== null ? { ...recorded, [field]: value } : recorded
    );
};

/** What decoding a draft failure shows: refused, or an accepted failure's public facts. */
type DraftFacts =
    | { readonly verdict: 'refused' }
    | {
          readonly verdict: 'accepted';
          readonly tag: unknown;
          readonly reason: unknown;
          readonly keys: ReadonlyArray<string>;
          readonly isError: boolean;
          readonly encoded: unknown;
      };

/**
 * Loads the contract, decodes one candidate reason as a draft failure, and reduces the result to data.
 *
 * @param reason - The candidate reason.
 * @returns The facts, or the message of a throw.
 */
const draftOutcome = async (reason: unknown): Promise<DraftFacts | Readonly<Record<string, unknown>>> => {
    try {
        const { InvoiceDraftFailure } = await loadInvoice();
        const decoded = Schema.decodeUnknownEither(InvoiceDraftFailure)({ _tag: 'InvoiceDraftFailure', reason });
        return Either.isLeft(decoded)
            ? { verdict: 'refused' }
            : {
                  verdict: 'accepted',
                  tag: decoded.right._tag,
                  reason: decoded.right.reason,
                  keys: ownKeys(decoded.right),
                  isError: decoded.right instanceof Error,
                  encoded: Schema.encodeSync(InvoiceDraftFailure)(decoded.right),
              };
    } catch (error) {
        return threw(error);
    }
};

oracleProperty<unknown, DraftFacts, unknown>({
    id: 'invoice-failures/draft-failure',
    law: {
        statement:
            'InvoiceDraftFailure accepts a reason exactly when it is invalid, limit, not-found, reference, conflict, denied or unavailable; an accepted failure is an Error tagged InvoiceDraftFailure whose own keys are only _tag and reason, and it encodes to exactly those two fields.',
        authority: `${contract}: "Fixed refusal categories never retain amounts, parties, descriptions or storage diagnostics. reason is invalid, limit, not-found, reference, conflict, denied or unavailable".`,
        limits: 'Candidates are the seven documented reasons and near misses in case, spacing, type and payment vocabulary; other strings are not enumerated.',
    },
    owns: ['packages/contracts/src/invoice.ts'],
    histories: draftCandidates,
    /**
     * Names each enumerated history by its candidate reason.
     *
     * @param reason - The candidate reason.
     * @returns The test name.
     */
    label: (reason) => `reason ${JSON.stringify(reason) ?? 'undefined'}`,
    /**
     * Restates the documented decision for one candidate reason.
     *
     * @param reason - The candidate reason.
     * @returns The owed facts.
     */
    model: (reason): DraftFacts =>
        draftReasons.includes(reason)
            ? {
                  verdict: 'accepted',
                  tag: 'InvoiceDraftFailure',
                  reason,
                  keys: failureKeys,
                  isError: true,
                  encoded: { _tag: 'InvoiceDraftFailure', reason },
              }
            : { verdict: 'refused' },
    /**
     * Records the decoding facts at `failure`.
     *
     * @param reason - The candidate reason.
     * @param observe - The recorder of public facts.
     */
    driver: async (reason, observe: Observe) => {
        observe('failure', await draftOutcome(reason));
    },
    /**
     * Compares the recorded facts with the documented ones.
     *
     * @param _reason - The candidate, which the comparison does not need.
     * @param observations - The trace.
     * @param expected - The owed facts.
     * @returns The verdict under the draft failure law.
     */
    check: (_reason, observations, expected) => judgeAt('failure', 'draft failure', observations, expected),
    calibrations: [
        {
            name: 'a payment state accepted as a reason',
            law: 'draft failure',
            history: { enumerated: 10 },
            /**
             * Claims that the schema took `paid` as a draft failure reason.
             *
             * @param trace - The clean trace.
             * @returns The corrupted trace.
             */
            corrupt: (trace) =>
                withValue(trace, 'failure', {
                    verdict: 'accepted',
                    tag: 'InvoiceDraftFailure',
                    reason: 'paid',
                    keys: failureKeys,
                    isError: true,
                    encoded: { _tag: 'InvoiceDraftFailure', reason: 'paid' },
                }),
        },
        {
            name: 'a failure that keeps a diagnostic',
            law: 'draft failure',
            history: { enumerated: 4 },
            /**
             * Claims that an accepted failure keeps an extra field.
             *
             * @param trace - The clean trace.
             * @returns The corrupted trace.
             */
            corrupt: (trace) => withField(trace, 'failure', 'keys', ['_tag', 'detail', 'reason']),
        },
        {
            name: 'a documented reason refused',
            law: 'draft failure',
            history: { enumerated: 0 },
            /**
             * Claims that `invalid` was refused.
             *
             * @param trace - The clean trace.
             * @returns The corrupted trace.
             */
            corrupt: (trace) => withValue(trace, 'failure', { verdict: 'refused' }),
        },
    ],
});

/** The public facts of one constructed provider failure. */
interface ProviderFacts {
    readonly tag: unknown;
    readonly reason: unknown;
    readonly keys: ReadonlyArray<string>;
    readonly isError: boolean;
    readonly failsWithItself: boolean;
}

/**
 * Runs a failure as an effect and reports whether it failed with that same failure.
 *
 * @param failure - A constructed provider failure.
 * @returns Whether its exit fails with exactly that failure.
 */
const failsWithItself = (failure: InvoiceContract.InvoiceProviderFailure): boolean => {
    const exit = Effect.runSyncExit(failure);
    return Exit.isFailure(exit) && Option.getOrNull(Cause.failureOption(exit.cause)) === failure;
};

/**
 * Loads the contract, constructs one provider failure, and reduces it to data.
 *
 * @param reason - A documented provider reason.
 * @returns The facts, or the message of a throw.
 */
const providerOutcome = async (reason: ProviderReason): Promise<ProviderFacts | Readonly<Record<string, unknown>>> => {
    try {
        const { InvoiceProviderFailure } = await loadInvoice();
        const failure = new InvoiceProviderFailure({ reason });
        return {
            tag: failure._tag,
            reason: failure.reason,
            keys: ownKeys(failure),
            isError: failure instanceof Error,
            failsWithItself: failsWithItself(failure),
        };
    } catch (error) {
        return threw(error);
    }
};

oracleProperty<ProviderReason, ProviderFacts, ProviderReason>({
    id: 'invoice-failures/provider-failure',
    law: {
        statement:
            'For each documented reason, an InvoiceProviderFailure is an Error tagged InvoiceProviderFailure that keeps that reason and no other own key than _tag and reason, and yielding it as an effect fails with that same failure.',
        authority: `${contract}: "A failed capability, state or availability check never implies that money moved. reason is invalid, unsupported, unavailable, not-found or conflict; no provider response or rejected input is kept"; InvoiceProvider: "failures are bounded and explicit".`,
        limits: 'The constructor is typed to the five reasons and does not validate at run time, so only documented reasons are constructed.',
    },
    owns: ['packages/contracts/src/invoice.ts#failureBase', 'packages/contracts/src/invoice.ts'],
    histories: providerReasons,
    /**
     * Names each enumerated history by its reason.
     *
     * @param reason - A documented provider reason.
     * @returns The test name.
     */
    label: (reason) => `reason ${reason}`,
    /**
     * Restates the documented facts of a failure with that reason.
     *
     * @param reason - A documented provider reason.
     * @returns The owed facts.
     */
    model: (reason): ProviderFacts => ({
        tag: 'InvoiceProviderFailure',
        reason,
        keys: failureKeys,
        isError: true,
        failsWithItself: true,
    }),
    /**
     * Records the failure's facts at `failure`.
     *
     * @param reason - A documented provider reason.
     * @param observe - The recorder of public facts.
     */
    driver: async (reason, observe: Observe) => {
        observe('failure', await providerOutcome(reason));
    },
    /**
     * Compares the recorded facts with the documented ones.
     *
     * @param _reason - The reason, which the comparison does not need.
     * @param observations - The trace.
     * @param expected - The owed facts.
     * @returns The verdict under the provider failure law.
     */
    check: (_reason, observations, expected) => judgeAt('failure', 'provider failure', observations, expected),
    calibrations: [
        {
            name: 'a failure that keeps the provider response',
            law: 'provider failure',
            history: { enumerated: 3 },
            /**
             * Claims that a failure keeps a provider response.
             *
             * @param trace - The clean trace.
             * @returns The corrupted trace.
             */
            corrupt: (trace) => withField(trace, 'failure', 'keys', ['_tag', 'reason', 'response']),
        },
        {
            name: 'a failure that cannot be yielded',
            law: 'provider failure',
            history: { enumerated: 2 },
            /**
             * Claims that yielding the failure did not fail with it.
             *
             * @param trace - The clean trace.
             * @returns The corrupted trace.
             */
            corrupt: (trace) => withField(trace, 'failure', 'failsWithItself', false),
        },
    ],
});

/** One outcome of the stub provider: a read-back, or a bounded failure with a reason. */
type PortCase =
    | { readonly kind: 'read' }
    | { readonly kind: 'refund' }
    | { readonly kind: 'failure'; readonly reason: ProviderReason };

const portCases: ReadonlyArray<PortCase> = [
    { kind: 'read' },
    { kind: 'refund' },
    { kind: 'failure', reason: 'unavailable' },
    { kind: 'failure', reason: 'conflict' },
];

const mapping = { connection: oracleIds.connection, invoice: oracleIds.invoice, revision: 1, reference: 'INV-1' };

/**
 * Writes the command a history sends through the port.
 *
 * @param portCase - The history.
 * @returns A refund of 500 minor units for the refund history, otherwise a read of the mapping.
 */
const commandOf = (portCase: PortCase): InvoiceContract.InvoiceCommand =>
    portCase.kind === 'refund'
        ? { operation: 'refund', mapping, key: oracleIds.key, amountMinor: '500' }
        : { operation: 'read', mapping };

/**
 * Writes the read-back the stub returns for a command; it echoes the operation in its state so the result shows which
 * command reached the stub.
 *
 * @param command - The command the stub received.
 * @returns The provider invoice.
 */
const readBack = (command: InvoiceContract.InvoiceCommand): InvoiceContract.ProviderInvoice => ({
    mapping,
    state: command.operation === 'refund' ? 'partially-refunded' : 'open',
    totalMinor: '1200',
    refundedMinor: command.operation === 'refund' ? '500' : '0',
    commissionMinor: '0',
    refundedCommissionMinor: '0',
});

/**
 * Restates what the caller owes to observe: the stub's read-back for the command, or its failure's tag and reason.
 *
 * @param portCase - The history.
 * @returns The owed outcome.
 */
const owedPort = (portCase: PortCase): Readonly<Record<string, unknown>> =>
    portCase.kind === 'failure'
        ? { result: 'failed', tag: 'InvoiceProviderFailure', reason: portCase.reason }
        : { result: 'succeeded', value: readBack(commandOf(portCase)) };

/**
 * Loads the contract, provides a stub provider, asks for the port, and runs the command through it.
 *
 * @param portCase - The history.
 * @returns The outcome as data, or the message of a throw.
 */
const portOutcome = async (portCase: PortCase): Promise<Readonly<Record<string, unknown>>> => {
    try {
        const { InvoiceProvider, InvoiceProviderFailure } = await loadInvoice();
        const stub = {
            /**
             * Answers a command with the history's outcome.
             *
             * @param command - The command the port received.
             * @returns The read-back, or the history's bounded failure.
             */
            execute: (command: InvoiceContract.InvoiceCommand) =>
                portCase.kind === 'failure'
                    ? Effect.fail(new InvoiceProviderFailure({ reason: portCase.reason }))
                    : Effect.succeed(readBack(command)),
        };
        const program = Effect.flatMap(
            InvoiceProvider,
            /**
             * Sends the history's command through the resolved port.
             *
             * @param provider - The provided implementation.
             * @returns The port's result.
             */
            (provider) => provider.execute(commandOf(portCase))
        );
        const result = Effect.runSync(Effect.either(Effect.provideService(program, InvoiceProvider, stub)));
        return Either.isLeft(result)
            ? { result: 'failed', tag: result.left._tag, reason: result.left.reason }
            : { result: 'succeeded', value: result.right };
    } catch (error) {
        return threw(error);
    }
};

oracleProperty<PortCase, Readonly<Record<string, unknown>>, PortCase>({
    id: 'invoice-failures/provider-port',
    law: {
        statement:
            'A program that asks for InvoiceProvider and runs a command through it receives the provided implementation, so the implementation result or its bounded InvoiceProviderFailure arrives unchanged; the port adds no gating of its own.',
        authority: `${contract}: "Provider-neutral invoice boundary; implementation must validate commands and preserve historical mappings. The port itself performs no authorization, approval or online gating"; execute: "Issue, read back or refund without accepting payment credentials; failures are bounded and explicit".`,
        limits: 'The implementation is a stub; real adapters, command validation inside an implementation and the action runtime around the port are not judged.',
    },
    owns: ['packages/contracts/src/invoice.ts'],
    histories: portCases,
    /**
     * Names each enumerated history by its outcome.
     *
     * @param portCase - The history.
     * @returns The test name.
     */
    label: (portCase) => (portCase.kind === 'failure' ? `failure ${portCase.reason}` : portCase.kind),
    model: owedPort,
    /**
     * Records the port's outcome at `port`.
     *
     * @param portCase - The history.
     * @param observe - The recorder of public facts.
     */
    driver: async (portCase, observe: Observe) => {
        observe('port', await portOutcome(portCase));
    },
    /**
     * Compares the recorded outcome with the stub's own answer.
     *
     * @param _portCase - The history, which the comparison does not need.
     * @param observations - The trace.
     * @param expected - The owed outcome.
     * @returns The verdict under the provider port law.
     */
    check: (_portCase, observations, expected) => judgeAt('port', 'provider port', observations, expected),
    calibrations: [
        {
            name: 'a refund read back as untouched',
            law: 'provider port',
            history: { enumerated: 1 },
            /**
             * Claims that the port answered a refund with an open invoice.
             *
             * @param trace - The clean trace.
             * @returns The corrupted trace.
             */
            corrupt: (trace) =>
                withValue(trace, 'port', { result: 'succeeded', value: readBack(commandOf({ kind: 'read' })) }),
        },
        {
            name: 'a failure that changed its reason',
            law: 'provider port',
            history: { enumerated: 2 },
            /**
             * Claims that the port reported a different reason.
             *
             * @param trace - The clean trace.
             * @returns The corrupted trace.
             */
            corrupt: (trace) => withField(trace, 'port', 'reason', 'invalid'),
        },
    ],
});
