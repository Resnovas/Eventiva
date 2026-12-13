/**
 * @file tests/contracts/src/invoice-command.oracle.spec.ts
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
import { oracleProperty, type Observation } from '@tanstack/oracles';
import { Schema } from 'effect';
import fc from 'fast-check';
import {
    applyEdit,
    decisionOf,
    excessModes,
    fixedSeeds,
    hasExactKeys,
    isAmount,
    isExactRevision,
    isIntWithin,
    isRecord,
    isText,
    isUuid,
    judgeDecision,
    oracleIds,
    outcomeOf,
    parseOptionsOf,
    refused,
    revisionDraws,
    runs,
    threw,
    uuidV4,
    withValue,
    wireRevision,
    type Decision,
    type Edit,
    type Excess,
    type Observe,
    type Outcome,
    type RevisionDraw,
} from './invoice-oracle-kit.ts';

/**
 * This oracle owns the decisions `Schema.decodeUnknown(InvoiceMapping)` and `Schema.decodeUnknown(InvoiceCommand)`
 * make: accepted unchanged, or refused. It owns `packages/contracts/src/invoice.ts#InvoiceMapping` and
 * `#InvoiceCommand`, judged on the returned `Either`.
 *
 * ```ts
 * decode(InvoiceMapping)({ connection, invoice, revision: 1, reference: 'INV-1' }) // -> accepted, value unchanged
 * decode(InvoiceMapping)({ ...that, revision: 0 }) // -> refused
 * decode(InvoiceCommand)({ operation: 'read', mapping }) // -> accepted
 * decode(InvoiceCommand)({ operation: 'read', mapping, key }) // -> refused: a read carries only a mapping
 * decode(InvoiceCommand)({ operation: 'refund', mapping, key, amountMinor: '01' }) // -> refused
 * ```
 *
 * Mapping decision: a mapping is accepted exactly when its own keys are `connection`, `invoice`, `revision` and
 * `reference`, both identities are UUIDs of any version, `revision` is an integer from 1 to `Number.MAX_SAFE_INTEGER`
 * and `reference` is trimmed text of 1 to 200 UTF-16 code units, whatever `onExcessProperty` the caller passes.
 * Command decision: a command is accepted exactly when it is one of three shapes and nothing else. `issue` carries
 * exactly `operation`, `connection`, `key`, a `method` of `card` or `bank-transfer` and a valid `invoice` revision;
 * `read` carries exactly `operation` and a valid `mapping`; `refund` carries exactly `operation`, a valid `mapping`,
 * a UUID `key` and a canonical `amountMinor`. A field of one operation under another operation's name is an unknown
 * field, so it is refused. Accepted values decode to their input.
 *
 * The models decide from the input alone, with the key-set, UUID, text, integer and amount rules of
 * `invoice-oracle-kit.ts` and an exact `BigInt` line sum for the nested revision, so they share no code with the
 * schemas. Each history draws a valid value from a revision, a method and an amount, then applies one edit from a
 * table: none, one field replaced by a candidate, one field removed, one unknown key added, or the whole value
 * replaced. Constructed histories reach each declared state. The driver loads the contract module itself and records
 * the `Either` at `decode`, or a throw.
 *
 * Limits. One edit is applied at a time. A nested revision is either exact or has a total one above its line sum; the
 * full revision decision is judged by `invoice-revision.oracle.spec.ts`. Structural refusal messages are Effect's and
 * are not compared. Provider behaviour behind a decoded command (idempotency, refund bounds, read-back) is the fake
 * provider's contract, not this schema's.
 */
const contract =
    'packages/contracts/src/invoice.ts (InvoiceMapping, InvoiceCommand JSDoc) and docs/payments.md (canonical invoice and local fake-provider sandbox, slice 2)';
const mappingKeys = ['connection', 'invoice', 'revision', 'reference'] as const;
const largestAmount = '9'.repeat(30);

/** The public invoice contract module, which each driver loads itself. */
type Invoice = typeof InvoiceContract;
/** One edit from a law's table, with the state a history enters by taking it. */
interface LabelledEdit {
    readonly state: string;
    readonly edit: Edit;
}
/** The concrete decoding a driver performs and the declared states the history enters. */
interface DecodePlan {
    readonly input: unknown;
    readonly excess: Excess;
    readonly marks: ReadonlyArray<string>;
}

/**
 * Loads the public invoice contract inside a driver, from a fixed specifier, so a module that fails to load is a
 * recorded throw rather than a file that never runs.
 *
 * @returns The loaded contract module.
 */
const loadInvoice = (): Promise<Invoice> => import('@eventiva/contracts/invoice');

/**
 * Decides a mapping: the exact key set, UUID identities of any version, the revision range and trimmed reference text.
 *
 * @param value - Any candidate.
 * @returns Whether `InvoiceMapping` owes acceptance.
 */
const isMapping = (value: unknown): boolean =>
    hasExactKeys(value, mappingKeys) &&
    isUuid(value.connection) &&
    isUuid(value.invoice) &&
    isIntWithin(value.revision, 1, Number.MAX_SAFE_INTEGER) &&
    isText(value.reference, 200);

/**
 * Lists the states a plan enters: the edit's state, and a relaxed excess option when the edit adds an unknown key.
 *
 * @param pick - The labelled edit the history took.
 * @param excess - The caller's excess option.
 * @returns The entered states.
 */
const marksOf = (pick: LabelledEdit, excess: Excess): ReadonlyArray<string> =>
    pick.edit.kind === 'extra' && excess !== 'default' ? [pick.state, 'caller relaxes excess'] : [pick.state];

/**
 * Reads the states the resolver recorded on the plan.
 *
 * @param plan - A resolved plan.
 * @returns Its entered states.
 */
const reachedOf = (plan: DecodePlan): ReadonlyArray<string> => plan.marks;

/** Every mapping edit, by name, so constructed histories can take one directly. */
const mappingEdit = {
    unchanged: { state: 'unchanged', edit: { kind: 'none' } },
    v4Connection: { state: 'any-version uuid', edit: { kind: 'replace', field: 'connection', value: uuidV4 } },
    v4Invoice: { state: 'any-version uuid', edit: { kind: 'replace', field: 'invoice', value: uuidV4 } },
    textConnection: { state: 'malformed uuid', edit: { kind: 'replace', field: 'connection', value: 'not-a-uuid' } },
    emptyInvoice: { state: 'malformed uuid', edit: { kind: 'replace', field: 'invoice', value: '' } },
    numberInvoice: { state: 'wrong type', edit: { kind: 'replace', field: 'invoice', value: 42 } },
    revisionOne: { state: 'revision at a limit', edit: { kind: 'replace', field: 'revision', value: 1 } },
    revisionTop: {
        state: 'revision at a limit',
        edit: { kind: 'replace', field: 'revision', value: Number.MAX_SAFE_INTEGER },
    },
    revisionZero: { state: 'revision past a limit', edit: { kind: 'replace', field: 'revision', value: 0 } },
    revisionAbove: {
        state: 'revision past a limit',
        edit: { kind: 'replace', field: 'revision', value: Number.MAX_SAFE_INTEGER + 1 },
    },
    revisionFraction: { state: 'revision past a limit', edit: { kind: 'replace', field: 'revision', value: 1.5 } },
    revisionText: { state: 'wrong type', edit: { kind: 'replace', field: 'revision', value: '1' } },
    referenceLongest: {
        state: 'reference at a limit',
        edit: { kind: 'replace', field: 'reference', value: 'R'.repeat(200) },
    },
    referenceAstral: {
        state: 'reference at a limit',
        edit: { kind: 'replace', field: 'reference', value: '\u{1F3A4}'.repeat(100) },
    },
    referenceLong: {
        state: 'reference past a limit',
        edit: { kind: 'replace', field: 'reference', value: 'R'.repeat(201) },
    },
    referenceAstralLong: {
        state: 'reference past a limit',
        edit: { kind: 'replace', field: 'reference', value: '\u{1F3A4}'.repeat(101) },
    },
    referencePadded: { state: 'untrimmed reference', edit: { kind: 'replace', field: 'reference', value: ' INV-1' } },
    referenceEmpty: { state: 'untrimmed reference', edit: { kind: 'replace', field: 'reference', value: '' } },
    dropConnection: { state: 'missing key', edit: { kind: 'drop', field: 'connection' } },
    dropInvoice: { state: 'missing key', edit: { kind: 'drop', field: 'invoice' } },
    dropRevision: { state: 'missing key', edit: { kind: 'drop', field: 'revision' } },
    dropReference: { state: 'missing key', edit: { kind: 'drop', field: 'reference' } },
    extraNote: { state: 'unknown key', edit: { kind: 'extra', key: 'note' } },
    extraProto: { state: 'unknown key', edit: { kind: 'extra', key: '__proto__' } },
    extraMapping: { state: 'unknown key', edit: { kind: 'extra', key: 'mapping' } },
    wholeNull: { state: 'not an object', edit: { kind: 'whole', value: null } },
    wholeText: { state: 'not an object', edit: { kind: 'whole', value: 'INV-1' } },
} as const satisfies Readonly<Record<string, LabelledEdit>>;

/** A valid mapping drawn from its revision and reference, with one edit and the caller's excess option. */
interface MappingHistory {
    readonly revision: number;
    readonly reference: string;
    readonly pick: LabelledEdit;
    readonly excess: Excess;
}

/**
 * Writes the history's valid mapping and applies its edit.
 *
 * @param history - The drawn history.
 * @returns The plan and its states.
 */
const mappingPlan = (history: MappingHistory): DecodePlan => ({
    input: applyEdit(
        {
            connection: oracleIds.connection,
            invoice: oracleIds.invoice,
            revision: history.revision,
            reference: history.reference,
        },
        history.pick.edit
    ),
    excess: history.excess,
    marks: marksOf(history.pick, history.excess),
});

/**
 * Loads the contract and decodes the plan's input as an `InvoiceMapping`.
 *
 * @param plan - A resolved plan.
 * @returns The outcome, or the message of a throw while loading or decoding.
 */
const mappingOutcome = async (plan: DecodePlan): Promise<Outcome> => {
    try {
        const { InvoiceMapping } = await loadInvoice();
        return outcomeOf(Schema.decodeUnknownEither(InvoiceMapping, parseOptionsOf(plan.excess))(plan.input));
    } catch (error) {
        return threw(error);
    }
};

/**
 * Sets the edit and the excess option of a drawn mapping history.
 *
 * @param generated - A drawn history.
 * @param pick - The edit to take.
 * @param excess - The caller's option.
 * @returns The history.
 */
const mappingWith = (generated: MappingHistory, pick: LabelledEdit, excess: Excess): MappingHistory => ({
    ...generated,
    pick,
    excess,
});

oracleProperty<MappingHistory, Decision, DecodePlan>({
    id: 'invoice-mapping/decision',
    law: {
        statement:
            'For every mapping candidate, decoding InvoiceMapping accepts it, unchanged, exactly when its own keys are connection, invoice, revision and reference, connection and invoice are UUIDs of any version, revision is an integer from 1 to Number.MAX_SAFE_INTEGER and reference is trimmed text of 1 to 200 UTF-16 code units, whatever onExcessProperty the caller passes; otherwise it refuses.',
        authority: `${contract}: "connection names the merchant connection, and reference is the provider's trimmed text of 1 to 200 UTF-16 code units"; "Identifiers accept any UUID, not only UUIDv7"; "unknown fields are rejected"; "No field is rounded, inferred or corrected".`,
        limits: 'One edit at a time on a mapping with fixed lower-case identities. Refusal messages are not compared.',
    },
    owns: ['packages/contracts/src/invoice.ts#InvoiceMapping'],
    histories: {
        arbitrary: fc.record({
            revision: fc.oneof(fc.constantFrom(1, Number.MAX_SAFE_INTEGER), fc.integer({ min: 1, max: 1_000_000 })),
            reference: fc.constantFrom('INV-1', 'ref 42', 'R', 'Caf\u00e9-7'),
            pick: fc.constantFrom<LabelledEdit>(...Object.values(mappingEdit)),
            excess: excessModes,
        }),
        states: [
            'unchanged',
            'any-version uuid',
            'revision at a limit',
            'revision past a limit',
            'reference past a limit',
            'missing key',
            'unknown key',
            'caller relaxes excess',
        ],
        measured: ['malformed uuid', 'wrong type', 'reference at a limit', 'untrimmed reference', 'not an object'],
        runs,
        fixedSeeds,
        constructed: [
            {
                name: 'valid mapping',
                enters: ['unchanged'],
                /**
                 * Decodes the drawn mapping as it is.
                 *
                 * @param generated - A drawn history.
                 * @returns The history with no edit.
                 */
                build: (generated): MappingHistory => mappingWith(generated, mappingEdit.unchanged, 'default'),
            },
            {
                name: 'version 4 connection',
                enters: ['any-version uuid'],
                /**
                 * States a version 4 merchant connection, which any-UUID identities accept.
                 *
                 * @param generated - A drawn history.
                 * @returns The history with a version 4 connection.
                 */
                build: (generated): MappingHistory => mappingWith(generated, mappingEdit.v4Connection, 'default'),
            },
            {
                name: 'largest safe revision',
                enters: ['revision at a limit'],
                /**
                 * States the largest safe integer revision.
                 *
                 * @param generated - A drawn history.
                 * @returns The history at the upper revision limit.
                 */
                build: (generated): MappingHistory => mappingWith(generated, mappingEdit.revisionTop, 'default'),
            },
            {
                name: 'revision zero',
                enters: ['revision past a limit'],
                /**
                 * States revision zero, one below the range.
                 *
                 * @param generated - A drawn history.
                 * @returns The history below the revision range.
                 */
                build: (generated): MappingHistory => mappingWith(generated, mappingEdit.revisionZero, 'default'),
            },
            {
                name: '101 astral emoji reference',
                enters: ['reference past a limit'],
                /**
                 * States a reference of 202 UTF-16 code units in 101 characters.
                 *
                 * @param generated - A drawn history.
                 * @returns The history past the reference limit.
                 */
                build: (generated): MappingHistory =>
                    mappingWith(generated, mappingEdit.referenceAstralLong, 'default'),
            },
            {
                name: 'missing reference',
                enters: ['missing key'],
                /**
                 * Removes the reference, which has no default.
                 *
                 * @param generated - A drawn history.
                 * @returns The history without a reference.
                 */
                build: (generated): MappingHistory => mappingWith(generated, mappingEdit.dropReference, 'default'),
            },
            {
                name: 'unknown key, caller preserves',
                enters: ['unknown key', 'caller relaxes excess'],
                /**
                 * Adds an unknown key under the preserve option.
                 *
                 * @param generated - A drawn history.
                 * @returns The history with an extra key.
                 */
                build: (generated): MappingHistory => mappingWith(generated, mappingEdit.extraNote, 'preserve'),
            },
        ],
    },
    resolve: mappingPlan,
    /**
     * Applies the mapping rules to the plan's input alone.
     *
     * @param plan - A resolved plan.
     * @returns The owed decision.
     */
    model: (plan) => decisionOf(plan.input, isMapping(plan.input)),
    reached: reachedOf,
    /**
     * Decodes once and records the outcome at `decode`.
     *
     * @param plan - A resolved plan.
     * @param observe - The recorder of public facts.
     */
    driver: async (plan, observe: Observe) => {
        observe('decode', await mappingOutcome(plan));
    },
    /**
     * Compares the recorded decision with the owed one.
     *
     * @param _plan - The resolved plan, which the comparison does not need.
     * @param observations - The trace.
     * @param expected - The owed decision.
     * @returns The verdict under the mapping decision law.
     */
    check: (_plan, observations, expected) => judgeDecision('mapping decision', observations, expected),
    calibrations: [
        {
            name: 'revision zero accepted',
            law: 'mapping decision',
            history: { constructed: 'revision zero' },
            /**
             * Claims that a mapping to revision zero was accepted.
             *
             * @param trace - The clean trace.
             * @param plan - The resolved plan.
             * @returns The corrupted trace.
             */
            corrupt: (trace, plan) => withValue(trace, 'decode', { result: 'accepted', value: plan.input }),
        },
        {
            name: 'unknown key kept under preserve',
            law: 'mapping decision',
            history: { constructed: 'unknown key, caller preserves' },
            /**
             * Claims that the caller's preserve option let the unknown key through.
             *
             * @param trace - The clean trace.
             * @param plan - The resolved plan.
             * @returns The corrupted trace.
             */
            corrupt: (trace, plan) => withValue(trace, 'decode', { result: 'accepted', value: plan.input }),
        },
        {
            name: 'a version 4 connection refused',
            law: 'mapping decision',
            history: { constructed: 'version 4 connection' },
            /**
             * Claims a UUIDv7-only refusal of an any-version identity.
             *
             * @param trace - The clean trace.
             * @returns The corrupted trace.
             */
            corrupt: (trace) => withValue(trace, 'decode', { result: 'refused', tag: 'ParseError' }),
        },
        {
            name: 'a corrected reference',
            law: 'mapping decision',
            history: { constructed: 'valid mapping' },
            /**
             * Claims an accepted mapping whose reference was rewritten.
             *
             * @param trace - The clean trace.
             * @param plan - The resolved plan.
             * @returns The corrupted trace.
             */
            corrupt: (trace, plan) =>
                withValue(trace, 'decode', {
                    result: 'accepted',
                    value: isRecord(plan.input) ? { ...plan.input, reference: 'corrected' } : plan.input,
                }),
        },
    ],
});

/** One of the three provider operations. */
type Operation = 'issue' | 'read' | 'refund';
/** A labelled edit of one operation's command; an issue edit may also shift its revision's total. */
interface CommandEdit extends LabelledEdit {
    readonly operation: Operation;
    readonly totalShift: bigint;
}

/**
 * Builds a command edit; most edits leave the nested revision exact.
 *
 * @param operation - The operation whose valid command the edit changes.
 * @param state - The state a history enters by taking it.
 * @param edit - The change to the command.
 * @param totalShift - How far an issue's stated total is from its line sum.
 * @returns The labelled edit.
 */
const commandEdit = (operation: Operation, state: string, edit: Edit, totalShift = 0n): CommandEdit => ({
    operation,
    state,
    edit,
    totalShift,
});

const validMapping = {
    connection: oracleIds.connection,
    invoice: oracleIds.invoice,
    revision: 1,
    reference: 'INV-1',
} as const;

/** Every command edit, by name, so constructed histories can take one directly. */
const commandEdits = {
    issueUnchanged: commandEdit('issue', 'issue accepted', { kind: 'none' }),
    issueWrongTotal: commandEdit('issue', 'wrong total', { kind: 'none' }, 1n),
    issueCash: commandEdit('issue', 'unknown method', { kind: 'replace', field: 'method', value: 'cash' }),
    issueCapital: commandEdit('issue', 'unknown method', { kind: 'replace', field: 'method', value: 'Card' }),
    issueV4Key: commandEdit('issue', 'any-version uuid', { kind: 'replace', field: 'key', value: uuidV4 }),
    issueBadKey: commandEdit('issue', 'malformed uuid', { kind: 'replace', field: 'key', value: 'key-1' }),
    issueBadConnection: commandEdit('issue', 'malformed uuid', { kind: 'replace', field: 'connection', value: 'c' }),
    issueNullInvoice: commandEdit('issue', 'wrong type', { kind: 'replace', field: 'invoice', value: null }),
    issueNoOperation: commandEdit('issue', 'missing key', { kind: 'drop', field: 'operation' }),
    issueNoConnection: commandEdit('issue', 'missing key', { kind: 'drop', field: 'connection' }),
    issueNoKey: commandEdit('issue', 'missing key', { kind: 'drop', field: 'key' }),
    issueNoMethod: commandEdit('issue', 'missing key', { kind: 'drop', field: 'method' }),
    issueNoInvoice: commandEdit('issue', 'missing key', { kind: 'drop', field: 'invoice' }),
    issueNote: commandEdit('issue', 'unknown key', { kind: 'extra', key: 'note' }),
    issueMappingKey: commandEdit('issue', 'unknown key', { kind: 'extra', key: 'mapping' }),
    issueAsRead: commandEdit('issue', 'operation swapped', { kind: 'replace', field: 'operation', value: 'read' }),
    issueAsRefund: commandEdit('issue', 'operation swapped', { kind: 'replace', field: 'operation', value: 'refund' }),
    issueVoid: commandEdit('issue', 'unknown operation', { kind: 'replace', field: 'operation', value: 'void' }),
    issueUpper: commandEdit('issue', 'unknown operation', { kind: 'replace', field: 'operation', value: 'ISSUE' }),
    readUnchanged: commandEdit('read', 'read accepted', { kind: 'none' }),
    readV4Mapping: commandEdit('read', 'any-version uuid', {
        kind: 'replace',
        field: 'mapping',
        value: { ...validMapping, connection: uuidV4 },
    }),
    readRevisionZero: commandEdit('read', 'invalid mapping', {
        kind: 'replace',
        field: 'mapping',
        value: { ...validMapping, revision: 0 },
    }),
    readExtraMapping: commandEdit('read', 'invalid mapping', {
        kind: 'replace',
        field: 'mapping',
        value: { ...validMapping, note: 'x' },
    }),
    readPaddedReference: commandEdit('read', 'invalid mapping', {
        kind: 'replace',
        field: 'mapping',
        value: { ...validMapping, reference: ' INV-1' },
    }),
    readNoMapping: commandEdit('read', 'missing key', { kind: 'drop', field: 'mapping' }),
    readWithKey: commandEdit('read', 'unknown key', { kind: 'extra', key: 'key' }),
    readWithAmount: commandEdit('read', 'unknown key', { kind: 'extra', key: 'amountMinor' }),
    readAsRefund: commandEdit('read', 'operation swapped', { kind: 'replace', field: 'operation', value: 'refund' }),
    readAsIssue: commandEdit('read', 'operation swapped', { kind: 'replace', field: 'operation', value: 'issue' }),
    refundUnchanged: commandEdit('refund', 'refund accepted', { kind: 'none' }),
    refundZero: commandEdit('refund', 'amount at a limit', { kind: 'replace', field: 'amountMinor', value: '0' }),
    refundLargest: commandEdit('refund', 'amount at a limit', {
        kind: 'replace',
        field: 'amountMinor',
        value: largestAmount,
    }),
    refundWide: commandEdit('refund', 'non-canonical amount', {
        kind: 'replace',
        field: 'amountMinor',
        value: `1${'0'.repeat(30)}`,
    }),
    refundLeadingZero: commandEdit('refund', 'non-canonical amount', {
        kind: 'replace',
        field: 'amountMinor',
        value: '01',
    }),
    refundNegative: commandEdit('refund', 'non-canonical amount', {
        kind: 'replace',
        field: 'amountMinor',
        value: '-1',
    }),
    refundDecimal: commandEdit('refund', 'non-canonical amount', {
        kind: 'replace',
        field: 'amountMinor',
        value: '1.5',
    }),
    refundExponent: commandEdit('refund', 'non-canonical amount', {
        kind: 'replace',
        field: 'amountMinor',
        value: '1e3',
    }),
    refundNumber: commandEdit('refund', 'non-canonical amount', { kind: 'replace', field: 'amountMinor', value: 500 }),
    refundV4Key: commandEdit('refund', 'any-version uuid', { kind: 'replace', field: 'key', value: uuidV4 }),
    refundBadKey: commandEdit('refund', 'malformed uuid', { kind: 'replace', field: 'key', value: 7 }),
    refundBadMapping: commandEdit('refund', 'invalid mapping', {
        kind: 'replace',
        field: 'mapping',
        value: { ...validMapping, revision: 1.5 },
    }),
    refundNoMapping: commandEdit('refund', 'missing key', { kind: 'drop', field: 'mapping' }),
    refundNoKey: commandEdit('refund', 'missing key', { kind: 'drop', field: 'key' }),
    refundNoAmount: commandEdit('refund', 'missing key', { kind: 'drop', field: 'amountMinor' }),
    refundWithMethod: commandEdit('refund', 'unknown key', { kind: 'extra', key: 'method' }),
    refundAsRead: commandEdit('refund', 'operation swapped', { kind: 'replace', field: 'operation', value: 'read' }),
    refundAsIssue: commandEdit('refund', 'operation swapped', { kind: 'replace', field: 'operation', value: 'issue' }),
    wholeNull: commandEdit('read', 'not an object', { kind: 'whole', value: null }),
    wholeList: commandEdit('refund', 'not an object', { kind: 'whole', value: [] }),
} as const satisfies Readonly<Record<string, CommandEdit>>;

/** A valid command of the edit's operation, drawn from a revision, a method and an amount, then edited once. */
interface CommandHistory {
    readonly draw: RevisionDraw;
    readonly method: 'card' | 'bank-transfer';
    readonly amount: bigint;
    readonly pick: CommandEdit;
    readonly excess: Excess;
}

/**
 * Writes the valid command of the edit's operation; an issue carries the drawn revision with the edit's total shift.
 *
 * @param history - The drawn history.
 * @returns The command before its edit.
 */
const baseCommand = (history: CommandHistory): Readonly<Record<string, unknown>> => {
    const mapping = { ...validMapping, revision: history.draw.revision, reference: `INV-${history.draw.revision}` };
    switch (history.pick.operation) {
        case 'issue':
            return {
                operation: 'issue',
                connection: oracleIds.connection,
                key: oracleIds.key,
                method: history.method,
                invoice: wireRevision(history.draw, history.pick.totalShift),
            };
        case 'read':
            return { operation: 'read', mapping };
        case 'refund':
            return { operation: 'refund', mapping, key: oracleIds.key, amountMinor: history.amount.toString() };
    }
};

/**
 * Builds the command decoding of one history.
 *
 * @param history - The drawn history.
 * @returns The plan and its states.
 */
const commandPlan = (history: CommandHistory): DecodePlan => ({
    input: applyEdit(baseCommand(history), history.pick.edit),
    excess: history.excess,
    marks: marksOf(history.pick, history.excess),
});

/**
 * Decides an issue: exact keys, UUID connection and key, a documented method and a valid revision.
 *
 * @param value - A record whose operation is `issue`.
 * @returns Whether the issue shape accepts it.
 */
const isIssue = (value: Readonly<Record<string, unknown>>): boolean =>
    hasExactKeys(value, ['operation', 'connection', 'key', 'method', 'invoice']) &&
    isUuid(value.connection) &&
    isUuid(value.key) &&
    (value.method === 'card' || value.method === 'bank-transfer') &&
    isExactRevision(value.invoice);

/**
 * Decides a refund: exact keys, a valid mapping, a UUID key and a canonical amount.
 *
 * @param value - A record whose operation is `refund`.
 * @returns Whether the refund shape accepts it.
 */
const isRefund = (value: Readonly<Record<string, unknown>>): boolean =>
    hasExactKeys(value, ['operation', 'mapping', 'key', 'amountMinor']) &&
    isMapping(value.mapping) &&
    isUuid(value.key) &&
    isAmount(value.amountMinor);

/**
 * Decides a command by its operation; any other operation, or a value that is not a record, is refused.
 *
 * @param value - Any candidate.
 * @returns Whether `InvoiceCommand` owes acceptance.
 */
const isCommand = (value: unknown): boolean => {
    if (!isRecord(value)) {
        return false;
    }
    switch (value.operation) {
        case 'issue':
            return isIssue(value);
        case 'read':
            return hasExactKeys(value, ['operation', 'mapping']) && isMapping(value.mapping);
        case 'refund':
            return isRefund(value);
        default:
            return false;
    }
};

/**
 * Loads the contract and decodes the plan's input as an `InvoiceCommand`.
 *
 * @param plan - A resolved plan.
 * @returns The outcome, or the message of a throw while loading or decoding.
 */
const commandOutcome = async (plan: DecodePlan): Promise<Outcome> => {
    try {
        const { InvoiceCommand } = await loadInvoice();
        return outcomeOf(Schema.decodeUnknownEither(InvoiceCommand, parseOptionsOf(plan.excess))(plan.input));
    } catch (error) {
        return threw(error);
    }
};

/**
 * Sets the edit and the excess option of a drawn command history.
 *
 * @param generated - A drawn history.
 * @param pick - The edit to take.
 * @param excess - The caller's option.
 * @returns The history.
 */
const commandWith = (generated: CommandHistory, pick: CommandEdit, excess: Excess): CommandHistory => ({
    ...generated,
    pick,
    excess,
});

/**
 * Names a constructed command history that takes one edit under the default excess option.
 *
 * @param name - The history's name.
 * @param pick - The edit it takes.
 * @returns The constructed history.
 */
const constructedCommand = (name: string, pick: CommandEdit) => ({
    name,
    enters: [pick.state],
    /**
     * Takes the named edit on the drawn command.
     *
     * @param generated - A drawn history.
     * @returns The history with that edit.
     */
    build: (generated: CommandHistory): CommandHistory => commandWith(generated, pick, 'default'),
});

/**
 * Claims that a refused command was accepted as it stood.
 *
 * @param trace - The clean trace.
 * @param plan - The resolved plan.
 * @returns The corrupted trace.
 */
const acceptedAnyway = (trace: ReadonlyArray<Observation>, plan: DecodePlan): ReadonlyArray<Observation> =>
    withValue(trace, 'decode', { result: 'accepted', value: plan.input });

oracleProperty<CommandHistory, Decision, DecodePlan>({
    id: 'invoice-command/decision',
    law: {
        statement:
            'For every command candidate, decoding InvoiceCommand accepts it, unchanged, exactly when it is an issue of exactly operation, connection, key, method card or bank-transfer and a valid invoice revision; a read of exactly operation and a valid mapping; or a refund of exactly operation, a valid mapping, a UUID key and a canonical amountMinor, whatever onExcessProperty the caller passes; otherwise it refuses.',
        authority: `${contract}: "issue carries a full revision and a card or bank-transfer method, read only a mapping, and refund a mapping and a minor-unit amount. issue and refund carry a UUID key for replay; unknown fields are rejected"; "Monetary values are canonical nonnegative integer strings of at most 30 digits".`,
        limits: 'One edit at a time. A nested revision is exact or has a total one above its line sum; the full revision decision belongs to invoice-revision.oracle.spec.ts. Provider-side refund bounds and idempotency are not judged.',
    },
    owns: ['packages/contracts/src/invoice.ts#InvoiceCommand'],
    histories: {
        arbitrary: fc.record({
            draw: revisionDraws,
            method: fc.constantFrom<'card' | 'bank-transfer'>('card', 'bank-transfer'),
            amount: fc.oneof(fc.constantFrom(0n, 10n ** 30n - 1n), fc.bigInt({ min: 0n, max: 10n ** 12n })),
            pick: fc.constantFrom<CommandEdit>(...Object.values(commandEdits)),
            excess: excessModes,
        }),
        states: [
            'issue accepted',
            'read accepted',
            'refund accepted',
            'operation swapped',
            'missing key',
            'unknown key',
            'wrong total',
            'invalid mapping',
            'non-canonical amount',
            'unknown method',
            'caller relaxes excess',
        ],
        measured: [
            'any-version uuid',
            'malformed uuid',
            'unknown operation',
            'wrong type',
            'amount at a limit',
            'not an object',
        ],
        runs,
        fixedSeeds,
        constructed: [
            constructedCommand('valid issue', commandEdits.issueUnchanged),
            constructedCommand('valid read', commandEdits.readUnchanged),
            constructedCommand('valid refund', commandEdits.refundUnchanged),
            constructedCommand('refund named read', commandEdits.refundAsRead),
            constructedCommand('refund without key', commandEdits.refundNoKey),
            constructedCommand('read carrying a key', commandEdits.readWithKey),
            constructedCommand('issue with a wrong total', commandEdits.issueWrongTotal),
            constructedCommand('read of revision zero', commandEdits.readRevisionZero),
            constructedCommand('refund of 01', commandEdits.refundLeadingZero),
            constructedCommand('issue paid in cash', commandEdits.issueCash),
            {
                name: 'issue with an unknown key, caller ignores',
                enters: ['unknown key', 'caller relaxes excess'],
                /**
                 * Adds an unknown key to an issue under the ignore option.
                 *
                 * @param generated - A drawn history.
                 * @returns The history with an extra key.
                 */
                build: (generated): CommandHistory => commandWith(generated, commandEdits.issueNote, 'ignore'),
            },
        ],
    },
    resolve: commandPlan,
    /**
     * Applies the per-operation rules to the plan's input alone.
     *
     * @param plan - A resolved plan.
     * @returns The owed decision.
     */
    model: (plan) => (isCommand(plan.input) ? decisionOf(plan.input, true) : refused),
    reached: reachedOf,
    /**
     * Decodes once and records the outcome at `decode`.
     *
     * @param plan - A resolved plan.
     * @param observe - The recorder of public facts.
     */
    driver: async (plan, observe: Observe) => {
        observe('decode', await commandOutcome(plan));
    },
    /**
     * Compares the recorded decision with the owed one.
     *
     * @param _plan - The resolved plan, which the comparison does not need.
     * @param observations - The trace.
     * @param expected - The owed decision.
     * @returns The verdict under the command decision law.
     */
    check: (_plan, observations, expected) => judgeDecision('command decision', observations, expected),
    calibrations: [
        {
            name: 'a refund accepted under the read name',
            law: 'command decision',
            history: { constructed: 'refund named read' },
            corrupt: acceptedAnyway,
        },
        {
            name: 'an issue with a wrong total accepted',
            law: 'command decision',
            history: { constructed: 'issue with a wrong total' },
            corrupt: acceptedAnyway,
        },
        {
            name: 'a read carrying a key accepted',
            law: 'command decision',
            history: { constructed: 'read carrying a key' },
            corrupt: acceptedAnyway,
        },
        {
            name: 'a valid refund refused',
            law: 'command decision',
            history: { constructed: 'valid refund' },
            /**
             * Claims that a valid refund was refused.
             *
             * @param trace - The clean trace.
             * @returns The corrupted trace.
             */
            corrupt: (trace) => withValue(trace, 'decode', { result: 'refused', tag: 'ParseError' }),
        },
    ],
});
