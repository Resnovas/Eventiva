/**
 * @file tests/contracts/src/invoice-draft-actions.oracle.spec.ts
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
import { differs, oracleProperty, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import { type Either, Option, type ParseResult, Schema } from 'effect';
import fc from 'fast-check';
import {
    applyEdit,
    decisionOf,
    excessModes,
    fixedSeeds,
    hasExactKeys,
    hasOnlyKeys,
    isExactRevision,
    isIntWithin,
    isRecord,
    isUuid,
    isUuidV7,
    judgeDecision,
    oracleIds,
    outcomeOf,
    parseOptionsOf,
    revisionDraws,
    runs,
    threw,
    upperV7,
    uuidV4,
    valueAt,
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
 * This oracle owns the declared contract of the four invoice draft actions and the decisions their schemas make. It
 * owns `packages/contracts/src/invoice.ts#invoiceDraft`, `#invoiceUpdate`, `#invoiceGet`, `#invoiceList`,
 * `#invoiceDraftActions`, `#InvoiceDraft`, `#invoiceDraftFlag` and the shared metadata `#draftCommon`,
 * `#draftWrite` and `#draftRead`.
 *
 * ```ts
 * invoiceDraft // -> { name: 'accounting.invoice.draft', version: 1, permission: 'accounting.invoice.write', sideEffect: 'write', offline: 'online-only', sensitive: true, flag: Some('accounting.f11-accounting'), ... }
 * invoiceGet // -> { permission: 'accounting.read', sideEffect: 'read', ... }
 * decode(invoiceList.input)({}) // -> accepted: after and limit are optional
 * decode(invoiceList.input)({ after: undefined }) // -> refused: a present key holds a value
 * decode(invoiceUpdate.input)({ expectedRevision: 2147483647, snapshot }) // -> refused
 * decode(invoiceGet.output)({ ...draft, state: 'issued' }) // -> refused: a draft is only ever a draft
 * ```
 *
 * Declaration: each action carries its documented name, version 1, a non-blank description, its documented
 * permission and side effect (`accounting.invoice.write` and `write` for draft and update, `accounting.read` and
 * `read` for get and list), the write rate-limit tier (120 per caller, 1,200 per tenant each minute) for draft
 * and update and the read tier (600 and 6,000) for get and list, `online-only`, approval `none`, risk `routine`,
 * `sensitive` true, the flag
 * `accounting.f11-accounting`, and an error schema that decodes exactly the seven documented draft failure reasons;
 * `invoiceDraftActions` lists them in that canonical order. Flag: `invoiceDraftFlag` has key
 * `accounting.f11-accounting`, a non-blank owner and description, and safe default `false`. Input decision and output
 * decision: each schema accepts a candidate, unchanged, exactly when the documented rules accept it, whatever
 * `onExcessProperty` the caller passes.
 *
 * The models restate the documents in tables and the rules of `invoice-oracle-kit.ts`; they never read production
 * values. Declaration and flag histories are enumerated: every action, and the one flag. Decision histories draw a
 * valid input or output and apply one edit from a table; constructed histories reach each declared state. Drivers load
 * the contract module themselves from a fixed specifier, select the action by an explicit `switch`, and record the
 * declaration, the flag or the decode `Either` as data, or a throw.
 *
 * Limits. Registration, authorization, idempotency, flag evaluation, storage and the runtime's own checks (a UUIDv7
 * invoice identity and revision 1 on draft, the next revision on update, the default limit of 50) are runtime
 * contracts, not schema decisions, and are not judged; the draft input accepts any valid revision, as its JSDoc says.
 * Nested revisions are exact or have a total one above their line sum. The list output's item count has no schema
 * bound (R3 for schemas is pending under EVE-385); pages of 0 to 3 items are drawn. Description text is judged as
 * non-blank only.
 */
const contract =
    'packages/contracts/src/invoice.ts (invoiceDraft, invoiceUpdate, invoiceGet, invoiceList, InvoiceDraft and invoiceDraftFlag JSDoc) and docs/payments.md (durable preparation-only invoice drafts)';
const actionContract = 'packages/contracts/src/action.ts (ActionSpec, define, SideEffect, Risk)';
const flagKey = 'accounting.f11-accounting';
const draftReasons = ['invalid', 'limit', 'not-found', 'reference', 'conflict', 'denied', 'unavailable'] as const;
const reasonCandidates = [...draftReasons, 'paid', 'Conflict', ''] as const;
const draftKeys = ['id', 'revision', 'state', 'createdBy', 'owner', 'snapshot'] as const;
const largestRevision = 2147483647;

/** The public invoice contract module, which each driver loads itself. */
type Invoice = typeof InvoiceContract;
/** The documented name of one invoice draft action. */
type ActionName =
    'accounting.invoice.draft' | 'accounting.invoice.update' | 'accounting.invoice.get' | 'accounting.invoice.list';
/** The specification of one draft action as the module exports it. */
type DraftSpec = Invoice['invoiceDraftActions'][number];

const actionNames: ReadonlyArray<ActionName> = [
    'accounting.invoice.draft',
    'accounting.invoice.update',
    'accounting.invoice.get',
    'accounting.invoice.list',
];

/**
 * Loads the public invoice contract inside a driver, from a fixed specifier, so a module that fails to load is a
 * recorded throw rather than a file that never runs.
 *
 * @returns The loaded contract module.
 */
const loadInvoice = (): Promise<Invoice> => import('@eventiva/contracts/invoice');

/**
 * Selects an action's specification by its documented name with direct property reads.
 *
 * @param invoice - The loaded contract module.
 * @param name - The documented action name.
 * @returns The exported specification.
 */
const specOf = (invoice: Invoice, name: ActionName): DraftSpec => {
    switch (name) {
        case 'accounting.invoice.draft':
            return invoice.invoiceDraft;
        case 'accounting.invoice.update':
            return invoice.invoiceUpdate;
        case 'accounting.invoice.get':
            return invoice.invoiceGet;
        case 'accounting.invoice.list':
            return invoice.invoiceList;
    }
};

/** The declared contract of one action as data, with the description reduced to whether it is non-blank. */
interface Declaration {
    readonly tag: unknown;
    readonly name: unknown;
    readonly version: unknown;
    readonly describes: boolean;
    readonly permission: unknown;
    readonly sideEffect: unknown;
    readonly offline: unknown;
    readonly approval: unknown;
    readonly risk: unknown;
    readonly sensitive: unknown;
    readonly rateLimit: unknown;
    readonly flag: unknown;
    readonly reasons: ReadonlyArray<string> | null;
    readonly position: number;
}

/**
 * Lists the candidate reasons that a declared error schema decodes as an `InvoiceDraftFailure`.
 *
 * @param error - The specification's optional error schema.
 * @returns The decoded reasons in candidate order, or null when the action declares no error.
 */
const decodedReasons = (error: DraftSpec['error']): ReadonlyArray<string> | null =>
    Option.match(error, {
        /**
         * Reports a missing error declaration.
         *
         * @returns Null.
         */
        onNone: () => null,
        /**
         * Tries every candidate reason against the declared schema.
         *
         * @param schema - The declared error schema.
         * @returns The reasons it accepts.
         */
        onSome: (schema) =>
            reasonCandidates.filter(
                /**
                 * Keeps a reason the schema decodes.
                 *
                 * @param reason - A candidate reason.
                 * @returns Whether decoding accepted it.
                 */
                (reason) => Schema.decodeUnknownEither(schema)({ _tag: 'InvoiceDraftFailure', reason })._tag === 'Right'
            ),
    });

/**
 * Reads one declaration as data; a missing or malformed flag is reported as its own value.
 *
 * @param spec - The exported specification.
 * @param actions - The exported canonical list.
 * @returns Each declared field as plain data, with the position of the action in that list.
 */
const declarationOf = (spec: DraftSpec, actions: Invoice['invoiceDraftActions']): Declaration => ({
    tag: spec._tag,
    name: spec.name,
    version: spec.version,
    describes: typeof spec.description === 'string' && spec.description.trim().length > 0,
    permission: spec.permission,
    sideEffect: spec.sideEffect,
    offline: spec.offline,
    approval: spec.approval,
    risk: spec.risk,
    sensitive: spec.sensitive,
    rateLimit: spec.rateLimit,
    flag: Option.isOption(spec.flag) ? Option.getOrNull(spec.flag) : 'not an option',
    reasons: Option.isOption(spec.error) ? decodedReasons(spec.error) : null,
    position: actions.indexOf(spec),
});

/** The documented write tier: 120 calls per caller and 1,200 per tenant each minute. */
const writeLimit = {
    caller: { requests: 120, windowMillis: 60_000 },
    tenant: { requests: 1_200, windowMillis: 60_000 },
};
/** The documented read tier: 600 calls per caller and 6,000 per tenant each minute. */
const readLimit = {
    caller: { requests: 600, windowMillis: 60_000 },
    tenant: { requests: 6_000, windowMillis: 60_000 },
};

/** The documented permission, side effect, rate limit and canonical position of each action. */
const documented: Readonly<
    Record<
        ActionName,
        {
            readonly permission: string;
            readonly sideEffect: string;
            readonly rateLimit: typeof writeLimit;
            readonly position: number;
        }
    >
> = {
    'accounting.invoice.draft': {
        permission: 'accounting.invoice.write',
        sideEffect: 'write',
        rateLimit: writeLimit,
        position: 0,
    },
    'accounting.invoice.update': {
        permission: 'accounting.invoice.write',
        sideEffect: 'write',
        rateLimit: writeLimit,
        position: 1,
    },
    'accounting.invoice.get': { permission: 'accounting.read', sideEffect: 'read', rateLimit: readLimit, position: 2 },
    'accounting.invoice.list': { permission: 'accounting.read', sideEffect: 'read', rateLimit: readLimit, position: 3 },
};

/**
 * Restates the documented declaration of one action.
 *
 * @param name - The documented action name.
 * @returns What the documents say every field of that action holds.
 */
const owedDeclaration = (name: ActionName): Declaration => ({
    tag: 'ActionSpec',
    name,
    version: 1,
    describes: true,
    permission: documented[name].permission,
    sideEffect: documented[name].sideEffect,
    offline: 'online-only',
    approval: 'none',
    risk: 'routine',
    sensitive: true,
    rateLimit: documented[name].rateLimit,
    flag: flagKey,
    reasons: draftReasons,
    position: documented[name].position,
});

/**
 * Loads the contract and reads one action's declaration.
 *
 * @param name - The documented action name.
 * @returns The declaration, or the message of a throw.
 */
const declarationOutcome = async (name: ActionName): Promise<Declaration | Outcome> => {
    try {
        const invoice = await loadInvoice();
        return declarationOf(specOf(invoice, name), invoice.invoiceDraftActions);
    } catch (error) {
        return threw(error);
    }
};

/**
 * Compares the recorded declaration with the documented one.
 *
 * @param observations - The trace.
 * @param expected - The owed declaration.
 * @returns The verdict under the declaration law.
 */
const judgeDeclaration = (observations: ReadonlyArray<Observation>, expected: Declaration): Verdict =>
    differs(
        'declaration',
        'declaration',
        valueAt(observations, 'declaration'),
        expected,
        'the declaration differs from the documented one'
    ) ?? pass;

/**
 * Replaces one field of the recorded declaration, for a calibration's wrong answer.
 *
 * @param trace - The clean trace.
 * @param field - The declaration field to corrupt.
 * @param value - The wrong value.
 * @returns The corrupted trace.
 */
const withDeclared = (
    trace: ReadonlyArray<Observation>,
    field: keyof Declaration,
    value: unknown
): ReadonlyArray<Observation> => {
    const recorded = valueAt(trace, 'declaration');
    return withValue(trace, 'declaration', isRecord(recorded) ? { ...recorded, [field]: value } : recorded);
};

oracleProperty<ActionName, Declaration, ActionName>({
    id: 'invoice-draft-actions/declaration',
    law: {
        statement:
            'Each invoice draft action declares its documented name, version 1, a non-blank description, permission accounting.invoice.write with side effect write for draft and update and accounting.read with read for get and list, offline online-only, approval none, risk routine, sensitive true, flag accounting.f11-accounting, and an error schema that decodes exactly the reasons invalid, limit, not-found, reference, conflict, denied and unavailable; invoiceDraftActions lists draft, update, get and list in that order.',
        authority: `${contract}: "Like every draft action it is sensitive, online-only, version 1 and gated by invoiceDraftFlag"; "The four sensitive actions are online-only under accounting.f11-accounting"; "Draft/update require accounting.invoice.write; get/list require accounting.read"; "Preparation approval is none"; InvoiceDraftFailure: "reason is invalid, limit, not-found, reference, conflict, denied or unavailable". ${actionContract}: the runtime requires an idempotency key for anything other than read, which the draft and update examples supply; every risk except routine requires approval.`,
        limits: 'The declaration is read, not registered or invoked. Description text is judged only as non-blank. Error reasons are tried from the seven documented ones and three near misses.',
    },
    owns: [
        'packages/contracts/src/invoice.ts#invoiceDraft',
        'packages/contracts/src/invoice.ts#invoiceUpdate',
        'packages/contracts/src/invoice.ts#invoiceGet',
        'packages/contracts/src/invoice.ts#invoiceList',
        'packages/contracts/src/invoice.ts#invoiceDraftActions',
        'packages/contracts/src/invoice.ts#draftCommon',
        'packages/contracts/src/invoice.ts#draftWrite',
        'packages/contracts/src/invoice.ts#draftRead',
    ],
    histories: actionNames,
    /**
     * Names each enumerated history by its action.
     *
     * @param name - The documented action name.
     * @returns The test name.
     */
    label: (name) => name,
    model: owedDeclaration,
    /**
     * Records the action's declaration at `declaration`.
     *
     * @param name - The documented action name.
     * @param observe - The recorder of public facts.
     */
    driver: async (name, observe: Observe) => {
        observe('declaration', await declarationOutcome(name));
    },
    /**
     * Compares the declaration with the documented one.
     *
     * @param _name - The action, which the comparison does not need.
     * @param observations - The trace.
     * @param expected - The owed declaration.
     * @returns The verdict under the declaration law.
     */
    check: (_name, observations, expected) => judgeDeclaration(observations, expected),
    calibrations: [
        {
            name: 'a draft action without its flag',
            law: 'declaration',
            history: { enumerated: 0 },
            /**
             * Claims a draft action that no flag gates.
             *
             * @param trace - The clean trace.
             * @returns The corrupted trace.
             */
            corrupt: (trace) => withDeclared(trace, 'flag', null),
        },
        {
            name: 'an update that is not sensitive',
            law: 'declaration',
            history: { enumerated: 1 },
            /**
             * Claims the define default for sensitivity.
             *
             * @param trace - The clean trace.
             * @returns The corrupted trace.
             */
            corrupt: (trace) => withDeclared(trace, 'sensitive', false),
        },
        {
            name: 'a get that needs the write permission',
            law: 'declaration',
            history: { enumerated: 2 },
            /**
             * Claims a read action declared with the write permission.
             *
             * @param trace - The clean trace.
             * @returns The corrupted trace.
             */
            corrupt: (trace) => withDeclared(trace, 'permission', 'accounting.invoice.write'),
        },
        {
            name: 'a list that declares no error',
            law: 'declaration',
            history: { enumerated: 3 },
            /**
             * Claims a list action whose own failures are undeclared.
             *
             * @param trace - The clean trace.
             * @returns The corrupted trace.
             */
            corrupt: (trace) => withDeclared(trace, 'reasons', null),
        },
    ],
});

/** The documented facts of the flag as data: its key, safe default, and whether owner and description are text. */
interface FlagFacts {
    readonly key: unknown;
    readonly safeDefault: unknown;
    readonly ownerNamed: boolean;
    readonly described: boolean;
}

/**
 * Non-blank text after trimming, as the flag definition requires of `owner` and `description`.
 *
 * @param value - Any candidate.
 * @returns Whether it is such text.
 */
const isNonBlank = (value: unknown): boolean => typeof value === 'string' && value.trim().length > 0;

/**
 * Loads the contract and records the flag's own fields, with absent fields as null.
 *
 * @returns The fields, or the message of a throw.
 */
const flagOutcome = async (): Promise<Readonly<Record<string, unknown>> | Outcome> => {
    try {
        const { invoiceDraftFlag } = await loadInvoice();
        return {
            key: invoiceDraftFlag.key ?? null,
            owner: invoiceDraftFlag.owner ?? null,
            description: invoiceDraftFlag.description ?? null,
            safeDefault: invoiceDraftFlag.safeDefault ?? null,
        };
    } catch (error) {
        return threw(error);
    }
};

/**
 * Reduces the recorded flag fields to the documented facts.
 *
 * @param recorded - The value at `flag`.
 * @returns The facts, or undefined when no fields were recorded.
 */
const flagFactsOf = (recorded: unknown): FlagFacts | undefined =>
    isRecord(recorded) && !('result' in recorded)
        ? {
              key: recorded.key,
              safeDefault: recorded.safeDefault,
              ownerNamed: isNonBlank(recorded.owner),
              described: isNonBlank(recorded.description),
          }
        : undefined;

oracleProperty<'invoiceDraftFlag', FlagFacts, 'invoiceDraftFlag'>({
    id: 'invoice-draft-flag/declaration',
    law: {
        statement:
            'invoiceDraftFlag has key accounting.f11-accounting, an owner and a description that are non-blank after trimming, and safe default false.',
        authority: `${contract}: "It is off by default, and every invoice draft action declares it"; "online-only under accounting.f11-accounting, whose safe default is false". packages/contracts/src/flags.ts (FlagDefinition): "description and owner must be non-blank after trimming".`,
        limits: 'The declaration is read, not evaluated: flag sources, targeting and evaluation belong to the Flags service.',
    },
    owns: ['packages/contracts/src/invoice.ts#invoiceDraftFlag'],
    histories: ['invoiceDraftFlag'],
    /**
     * Names the one enumerated history.
     *
     * @param name - The flag's export name.
     * @returns The test name.
     */
    label: (name) => name,
    /**
     * Restates the documented flag facts.
     *
     * @returns The owed facts.
     */
    model: (): FlagFacts => ({ key: flagKey, safeDefault: false, ownerNamed: true, described: true }),
    /**
     * Records the flag's fields at `flag`.
     *
     * @param _name - The flag's export name, which the driver does not need.
     * @param observe - The recorder of public facts.
     */
    driver: async (_name, observe: Observe) => {
        observe('flag', await flagOutcome());
    },
    /**
     * Compares the documented facts of the recorded flag with the owed ones.
     *
     * @param _name - The flag's export name, which the comparison does not need.
     * @param observations - The trace.
     * @param expected - The owed facts.
     * @returns The verdict under the flag law.
     */
    check: (_name, observations, expected) => {
        const facts = flagFactsOf(valueAt(observations, 'flag'));
        return facts === undefined
            ? violation('flag', 'the driver recorded no flag fields', 'flag', {
                  actual: valueAt(observations, 'flag'),
                  expected,
              })
            : (differs('flag', 'flag', facts, expected, 'the flag differs from its documented declaration') ?? pass);
    },
    calibrations: [
        {
            name: 'a flag that is on by default',
            law: 'flag',
            history: { enumerated: 0 },
            /**
             * Claims a flag whose safe default enables draft preparation.
             *
             * @param trace - The clean trace.
             * @returns The corrupted trace.
             */
            corrupt: (trace) => {
                const recorded = valueAt(trace, 'flag');
                return withValue(trace, 'flag', isRecord(recorded) ? { ...recorded, safeDefault: true } : recorded);
            },
        },
        {
            name: 'a flag without an owner',
            law: 'flag',
            history: { enumerated: 0 },
            /**
             * Claims a flag whose owner is blank.
             *
             * @param trace - The clean trace.
             * @returns The corrupted trace.
             */
            corrupt: (trace) => {
                const recorded = valueAt(trace, 'flag');
                return withValue(trace, 'flag', isRecord(recorded) ? { ...recorded, owner: '  ' } : recorded);
            },
        },
    ],
});

/** One edit from a decision law's table, with the state a history enters by taking it. */
interface LabelledEdit {
    readonly state: string;
    readonly edit: Edit;
}
/** The concrete decoding a driver performs and the declared states the history enters. */
interface DecodePlan {
    readonly action: ActionName;
    readonly input: unknown;
    readonly excess: Excess;
    readonly marks: ReadonlyArray<string>;
}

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

/**
 * Compares the recorded decision with the owed one under a named law.
 *
 * @param law - Which decision law a failed comparison is reported under.
 * @returns A check that compares the recorded outcome at `decode` with the owed one.
 */
const decisionCheck =
    (law: string) =>
    /**
     * Applies the shared comparison at `decode`.
     *
     * @param _plan - The resolved plan, which the comparison does not need.
     * @param observations - The trace.
     * @param expected - The owed decision.
     * @returns The verdict.
     */
    (_plan: DecodePlan, observations: ReadonlyArray<Observation>, expected: Decision): Verdict =>
        judgeDecision(law, observations, expected);

/**
 * Claims that a refused value was accepted as it stood.
 *
 * @param trace - The clean trace.
 * @param plan - The resolved plan.
 * @returns The corrupted trace.
 */
const acceptedAnyway = (trace: ReadonlyArray<Observation>, plan: DecodePlan): ReadonlyArray<Observation> =>
    withValue(trace, 'decode', { result: 'accepted', value: plan.input });

/**
 * Claims that an accepted value was refused.
 *
 * @param trace - The clean trace.
 * @returns The corrupted trace.
 */
const refusedAnyway = (trace: ReadonlyArray<Observation>): ReadonlyArray<Observation> =>
    withValue(trace, 'decode', { result: 'refused', tag: 'ParseError' });

/** An input edit of one action; a snapshot edit may also shift the total or restate the revision number. */
interface InputEdit extends LabelledEdit {
    readonly action: ActionName;
    readonly totalShift: bigint;
    readonly snapshotRevision: number | undefined;
}

/**
 * Builds an input edit; most edits leave the nested snapshot exact at its drawn revision.
 *
 * @param action - The action whose valid input the edit changes.
 * @param state - The state a history enters by taking it.
 * @param edit - The change to the input.
 * @param snapshot - How the nested snapshot departs from the drawn one.
 * @param snapshot.totalShift - The amount added to the snapshot's exact total.
 * @param snapshot.revision - The revision number the snapshot states instead of the drawn one.
 * @returns The labelled edit.
 */
const inputEdit = (
    action: ActionName,
    state: string,
    edit: Edit,
    snapshot: { readonly totalShift?: bigint; readonly revision?: number } = {}
): InputEdit => ({
    action,
    state,
    edit,
    totalShift: snapshot.totalShift ?? 0n,
    snapshotRevision: snapshot.revision,
});

/** Every input edit, by name, so constructed histories can take one directly. */
const inputEdits = {
    draftUnchanged: inputEdit('accounting.invoice.draft', 'draft accepted', { kind: 'none' }),
    draftLater: inputEdit('accounting.invoice.draft', 'later revision snapshot', { kind: 'none' }, { revision: 3 }),
    draftWrongTotal: inputEdit('accounting.invoice.draft', 'wrong total', { kind: 'none' }, { totalShift: 1n }),
    draftNoSnapshot: inputEdit('accounting.invoice.draft', 'missing key', { kind: 'drop', field: 'snapshot' }),
    draftNote: inputEdit('accounting.invoice.draft', 'unknown key', { kind: 'extra', key: 'note' }),
    draftExpected: inputEdit('accounting.invoice.draft', 'unknown key', { kind: 'extra', key: 'expectedRevision' }),
    draftNull: inputEdit('accounting.invoice.draft', 'wrong type', {
        kind: 'replace',
        field: 'snapshot',
        value: null,
    }),
    updateUnchanged: inputEdit('accounting.invoice.update', 'update accepted', { kind: 'none' }),
    updateOne: inputEdit('accounting.invoice.update', 'revision at a limit', {
        kind: 'replace',
        field: 'expectedRevision',
        value: 1,
    }),
    updateTop: inputEdit('accounting.invoice.update', 'revision at a limit', {
        kind: 'replace',
        field: 'expectedRevision',
        value: largestRevision - 1,
    }),
    updateZero: inputEdit('accounting.invoice.update', 'revision past a limit', {
        kind: 'replace',
        field: 'expectedRevision',
        value: 0,
    }),
    updateAbove: inputEdit('accounting.invoice.update', 'revision past a limit', {
        kind: 'replace',
        field: 'expectedRevision',
        value: largestRevision,
    }),
    updateFraction: inputEdit('accounting.invoice.update', 'revision past a limit', {
        kind: 'replace',
        field: 'expectedRevision',
        value: 1.5,
    }),
    updateText: inputEdit('accounting.invoice.update', 'wrong type', {
        kind: 'replace',
        field: 'expectedRevision',
        value: '1',
    }),
    updateWrongTotal: inputEdit('accounting.invoice.update', 'wrong total', { kind: 'none' }, { totalShift: 1n }),
    updateNoExpected: inputEdit('accounting.invoice.update', 'missing key', {
        kind: 'drop',
        field: 'expectedRevision',
    }),
    updateNoSnapshot: inputEdit('accounting.invoice.update', 'missing key', { kind: 'drop', field: 'snapshot' }),
    updateId: inputEdit('accounting.invoice.update', 'unknown key', { kind: 'extra', key: 'id' }),
    getUnchanged: inputEdit('accounting.invoice.get', 'get accepted', { kind: 'none' }),
    getLater: inputEdit('accounting.invoice.get', 'get accepted', {
        kind: 'replace',
        field: 'id',
        value: oracleIds.later,
    }),
    getV4: inputEdit('accounting.invoice.get', 'not a UUIDv7', { kind: 'replace', field: 'id', value: uuidV4 }),
    getUpper: inputEdit('accounting.invoice.get', 'not a UUIDv7', { kind: 'replace', field: 'id', value: upperV7 }),
    getText: inputEdit('accounting.invoice.get', 'not a UUIDv7', { kind: 'replace', field: 'id', value: 'draft-1' }),
    getNoId: inputEdit('accounting.invoice.get', 'missing key', { kind: 'drop', field: 'id' }),
    getSnapshot: inputEdit('accounting.invoice.get', 'unknown key', { kind: 'extra', key: 'snapshot' }),
    listUnchanged: inputEdit('accounting.invoice.list', 'list accepted', { kind: 'none' }),
    listNoAfter: inputEdit('accounting.invoice.list', 'optional key absent', { kind: 'drop', field: 'after' }),
    listNoLimit: inputEdit('accounting.invoice.list', 'optional key absent', { kind: 'drop', field: 'limit' }),
    listEmpty: inputEdit('accounting.invoice.list', 'optional key absent', { kind: 'whole', value: {} }),
    listAfterUndefined: inputEdit('accounting.invoice.list', 'explicit undefined', {
        kind: 'replace',
        field: 'after',
        value: undefined,
    }),
    listLimitUndefined: inputEdit('accounting.invoice.list', 'explicit undefined', {
        kind: 'replace',
        field: 'limit',
        value: undefined,
    }),
    listAfterV4: inputEdit('accounting.invoice.list', 'not a UUIDv7', {
        kind: 'replace',
        field: 'after',
        value: uuidV4,
    }),
    listAfterUpper: inputEdit('accounting.invoice.list', 'not a UUIDv7', {
        kind: 'replace',
        field: 'after',
        value: upperV7,
    }),
    listLimitOne: inputEdit('accounting.invoice.list', 'limit at a bound', {
        kind: 'replace',
        field: 'limit',
        value: 1,
    }),
    listLimitTop: inputEdit('accounting.invoice.list', 'limit at a bound', {
        kind: 'replace',
        field: 'limit',
        value: 100,
    }),
    listLimitZero: inputEdit('accounting.invoice.list', 'limit past a bound', {
        kind: 'replace',
        field: 'limit',
        value: 0,
    }),
    listLimitAbove: inputEdit('accounting.invoice.list', 'limit past a bound', {
        kind: 'replace',
        field: 'limit',
        value: 101,
    }),
    listLimitFraction: inputEdit('accounting.invoice.list', 'limit past a bound', {
        kind: 'replace',
        field: 'limit',
        value: 50.5,
    }),
    listLimitText: inputEdit('accounting.invoice.list', 'wrong type', { kind: 'replace', field: 'limit', value: '50' }),
    listCursor: inputEdit('accounting.invoice.list', 'unknown key', { kind: 'extra', key: 'cursor' }),
    listNull: inputEdit('accounting.invoice.list', 'not an object', { kind: 'whole', value: null }),
} as const satisfies Readonly<Record<string, InputEdit>>;

/** A valid input of the edit's action, drawn from a revision, an expected revision and a page limit, edited once. */
interface InputHistory {
    readonly draw: RevisionDraw;
    readonly expected: number;
    readonly limit: number;
    readonly pick: InputEdit;
    readonly excess: Excess;
}

/**
 * Writes the valid input of the edit's action; a draft snapshot states revision 1, as the runtime requires, unless
 * the edit restates it.
 *
 * @param history - The drawn history.
 * @returns The input before its edit.
 */
const baseInput = (history: InputHistory): Readonly<Record<string, unknown>> => {
    const { pick } = history;
    switch (pick.action) {
        case 'accounting.invoice.draft':
            return { snapshot: wireRevision(history.draw, pick.totalShift, pick.snapshotRevision ?? 1) };
        case 'accounting.invoice.update':
            return { expectedRevision: history.expected, snapshot: wireRevision(history.draw, pick.totalShift) };
        case 'accounting.invoice.get':
            return { id: oracleIds.draft };
        case 'accounting.invoice.list':
            return { after: oracleIds.draft, limit: history.limit };
    }
};

/**
 * Builds the input decoding of one history.
 *
 * @param history - The drawn history.
 * @returns The plan and its states.
 */
const inputPlan = (history: InputHistory): DecodePlan => ({
    action: history.pick.action,
    input: applyEdit(baseInput(history), history.pick.edit),
    excess: history.excess,
    marks: marksOf(history.pick, history.excess),
});

/**
 * Decides a list input: only `after` and `limit`, each absent or holding a valid value. A present key holding
 * `undefined` is not absent, since exact optional property types and the schema must agree.
 *
 * @param value - Any candidate.
 * @returns Whether the list input schema owes acceptance.
 */
const isListInput = (value: unknown): boolean =>
    hasOnlyKeys(value, ['after', 'limit']) &&
    (!Object.hasOwn(value, 'after') || isUuidV7(value.after)) &&
    (!Object.hasOwn(value, 'limit') || isIntWithin(value.limit, 1, 100));

/**
 * Decides one action's input by the documented rules.
 *
 * @param action - The action whose input schema decodes.
 * @param value - Any candidate.
 * @returns Whether that input schema owes acceptance.
 */
const isInput = (action: ActionName, value: unknown): boolean => {
    switch (action) {
        case 'accounting.invoice.draft':
            return hasExactKeys(value, ['snapshot']) && isExactRevision(value.snapshot);
        case 'accounting.invoice.update':
            return (
                hasExactKeys(value, ['expectedRevision', 'snapshot']) &&
                isIntWithin(value.expectedRevision, 1, largestRevision - 1) &&
                isExactRevision(value.snapshot)
            );
        case 'accounting.invoice.get':
            return hasExactKeys(value, ['id']) && isUuidV7(value.id);
        case 'accounting.invoice.list':
            return isListInput(value);
    }
};

/**
 * Decodes the plan's input with the named action's input schema.
 *
 * @param invoice - The loaded contract module.
 * @param plan - A resolved plan.
 * @returns The `Either` that the input schema returns.
 */
const inputEither = (invoice: Invoice, plan: DecodePlan): Either.Either<unknown, ParseResult.ParseError> => {
    const options = parseOptionsOf(plan.excess);
    switch (plan.action) {
        case 'accounting.invoice.draft':
            return Schema.decodeUnknownEither(invoice.invoiceDraft.input, options)(plan.input);
        case 'accounting.invoice.update':
            return Schema.decodeUnknownEither(invoice.invoiceUpdate.input, options)(plan.input);
        case 'accounting.invoice.get':
            return Schema.decodeUnknownEither(invoice.invoiceGet.input, options)(plan.input);
        case 'accounting.invoice.list':
            return Schema.decodeUnknownEither(invoice.invoiceList.input, options)(plan.input);
    }
};

/**
 * Loads the contract and decodes the plan's input.
 *
 * @param plan - A resolved plan.
 * @returns The outcome, or the message of a throw while loading or decoding.
 */
const inputOutcome = async (plan: DecodePlan): Promise<Outcome> => {
    try {
        return outcomeOf(inputEither(await loadInvoice(), plan));
    } catch (error) {
        return threw(error);
    }
};

/**
 * Names a constructed input history that takes one edit under the given excess option.
 *
 * @param name - The history's name.
 * @param pick - The edit it takes.
 * @param excess - The caller's option.
 * @returns The constructed history.
 */
const constructedInput = (name: string, pick: InputEdit, excess: Excess = 'default') => ({
    name,
    enters: marksOf(pick, excess),
    /**
     * Takes the named edit on the drawn input.
     *
     * @param generated - A drawn history.
     * @returns The history with that edit.
     */
    build: (generated: InputHistory): InputHistory => ({ ...generated, pick, excess }),
});

oracleProperty<InputHistory, Decision, DecodePlan>({
    id: 'invoice-draft-actions/input-decision',
    law: {
        statement:
            'For every input candidate, the input schema of invoiceDraft accepts it, unchanged, exactly when it holds only a valid snapshot; invoiceUpdate when it holds only an integer expectedRevision from 1 to 2147483646 and a valid snapshot; invoiceGet when it holds only a lower-case UUIDv7 id; invoiceList when it holds only an optional UUIDv7 after and an optional integer limit from 1 to 100, a present key holding a value; whatever onExcessProperty the caller passes. Otherwise it refuses.',
        authority: `${contract}: "The input is only snapshot"; "expectedRevision, from 1 to 2147483646, is the draft's current revision"; "by its UUIDv7 id"; "after is the last id already seen, and limit runs from 1 to 100"; "No field is rounded, inferred or corrected". packages/contracts/src/storage.ts (UuidV7): other versions and upper-case spellings are rejected. docs/architecture/modular-platform.md: exactOptionalPropertyTypes holds and schema/runtime and inferred types must agree.`,
        limits: 'One edit at a time. Snapshots are exact or have a total one above their line sum. The runtime checks behind each input (revision 1 on draft, the next revision on update, the default limit) are not schema decisions and are not judged.',
    },
    owns: [
        'packages/contracts/src/invoice.ts#invoiceDraft',
        'packages/contracts/src/invoice.ts#invoiceUpdate',
        'packages/contracts/src/invoice.ts#invoiceGet',
        'packages/contracts/src/invoice.ts#invoiceList',
    ],
    histories: {
        arbitrary: fc.record({
            draw: revisionDraws,
            expected: fc.oneof(fc.constantFrom(1, largestRevision - 1), fc.integer({ min: 1, max: 1_000_000 })),
            limit: fc.integer({ min: 1, max: 100 }),
            pick: fc.constantFrom<InputEdit>(...Object.values(inputEdits)),
            excess: excessModes,
        }),
        states: [
            'draft accepted',
            'update accepted',
            'get accepted',
            'list accepted',
            'later revision snapshot',
            'wrong total',
            'revision past a limit',
            'not a UUIDv7',
            'optional key absent',
            'explicit undefined',
            'limit past a bound',
            'missing key',
            'unknown key',
            'caller relaxes excess',
        ],
        measured: ['revision at a limit', 'limit at a bound', 'wrong type', 'not an object'],
        runs,
        fixedSeeds,
        constructed: [
            constructedInput('valid draft input', inputEdits.draftUnchanged),
            constructedInput('valid update input', inputEdits.updateUnchanged),
            constructedInput('valid get input', inputEdits.getUnchanged),
            constructedInput('valid list input', inputEdits.listUnchanged),
            constructedInput('draft of revision 3', inputEdits.draftLater),
            constructedInput('update with a wrong total', inputEdits.updateWrongTotal),
            constructedInput('update expecting 2147483647', inputEdits.updateAbove),
            constructedInput('get by an upper-case id', inputEdits.getUpper),
            constructedInput('empty list input', inputEdits.listEmpty),
            constructedInput('list after undefined', inputEdits.listAfterUndefined),
            constructedInput('list limit 101', inputEdits.listLimitAbove),
            constructedInput('draft without a snapshot', inputEdits.draftNoSnapshot),
            constructedInput('list with a cursor, caller preserves', inputEdits.listCursor, 'preserve'),
        ],
    },
    resolve: inputPlan,
    /**
     * Applies the named action's input rules to the plan's input alone.
     *
     * @param plan - A resolved plan.
     * @returns The owed decision.
     */
    model: (plan) => decisionOf(plan.input, isInput(plan.action, plan.input)),
    reached: reachedOf,
    /**
     * Decodes once and records the outcome at `decode`.
     *
     * @param plan - A resolved plan.
     * @param observe - The recorder of public facts.
     */
    driver: async (plan, observe: Observe) => {
        observe('decode', await inputOutcome(plan));
    },
    check: decisionCheck('input decision'),
    calibrations: [
        {
            name: 'an explicit undefined after accepted',
            law: 'input decision',
            history: { constructed: 'list after undefined' },
            corrupt: acceptedAnyway,
        },
        {
            name: 'an update expecting 2147483647 accepted',
            law: 'input decision',
            history: { constructed: 'update expecting 2147483647' },
            corrupt: acceptedAnyway,
        },
        {
            name: 'an upper-case id accepted',
            law: 'input decision',
            history: { constructed: 'get by an upper-case id' },
            corrupt: acceptedAnyway,
        },
        {
            name: 'a later snapshot refused by the input schema',
            law: 'input decision',
            history: { constructed: 'draft of revision 3' },
            corrupt: refusedAnyway,
        },
    ],
});

/** Whether an output edit changes a draft projection or a list page. */
type OutputShape = 'draft' | 'page';
/** An output edit of one shape; a page edit may replace its items by one invalid draft. */
interface OutputEdit extends LabelledEdit {
    readonly shape: OutputShape;
    readonly totalShift: bigint;
    readonly badItem: boolean;
}

/**
 * Builds an output edit; most edits keep every nested snapshot exact and every item valid.
 *
 * @param shape - Whether the edit changes a draft projection or a list page.
 * @param state - The state a history enters by taking it.
 * @param edit - The change to the output.
 * @param nested - How the nested values depart from valid ones.
 * @param nested.totalShift - The amount added to each snapshot's exact total.
 * @param nested.badItem - Whether a page carries one issued projection instead of its drawn items.
 * @returns The labelled edit.
 */
const outputEdit = (
    shape: OutputShape,
    state: string,
    edit: Edit,
    nested: { readonly totalShift?: bigint; readonly badItem?: boolean } = {}
): OutputEdit => ({ shape, state, edit, totalShift: nested.totalShift ?? 0n, badItem: nested.badItem ?? false });

/**
 * Builds a draft projection edit that replaces one field.
 *
 * @param state - The state a history enters by taking it.
 * @param field - The projection field to replace.
 * @param value - The candidate value.
 * @returns The labelled edit.
 */
const draftField = (state: string, field: string, value: unknown): OutputEdit =>
    outputEdit('draft', state, { kind: 'replace', field, value });

/** Every output edit, by name, so constructed histories can take one directly. */
const outputEdits = {
    draftUnchanged: outputEdit('draft', 'draft projection accepted', { kind: 'none' }),
    draftV4: draftField('not a UUIDv7', 'id', uuidV4),
    draftUpper: draftField('not a UUIDv7', 'id', upperV7),
    draftOne: draftField('revision at a limit', 'revision', 1),
    draftTop: draftField('revision at a limit', 'revision', largestRevision),
    draftZero: draftField('revision past a limit', 'revision', 0),
    draftAbove: draftField('revision past a limit', 'revision', largestRevision + 1),
    draftFraction: draftField('revision past a limit', 'revision', 1.5),
    draftIssued: draftField('not a draft state', 'state', 'issued'),
    draftCapital: draftField('not a draft state', 'state', 'Draft'),
    draftCreatorV4: draftField('any-version subject', 'createdBy', uuidV4),
    draftCreatorText: draftField('malformed subject', 'createdBy', 'creator'),
    draftOwnerText: draftField('malformed subject', 'owner', 'owner'),
    draftWrongTotal: outputEdit('draft', 'wrong total', { kind: 'none' }, { totalShift: 1n }),
    draftNoId: outputEdit('draft', 'missing key', { kind: 'drop', field: 'id' }),
    draftNoRevision: outputEdit('draft', 'missing key', { kind: 'drop', field: 'revision' }),
    draftNoState: outputEdit('draft', 'missing key', { kind: 'drop', field: 'state' }),
    draftNoCreator: outputEdit('draft', 'missing key', { kind: 'drop', field: 'createdBy' }),
    draftNoOwner: outputEdit('draft', 'missing key', { kind: 'drop', field: 'owner' }),
    draftNoSnapshot: outputEdit('draft', 'missing key', { kind: 'drop', field: 'snapshot' }),
    draftNumber: outputEdit('draft', 'unknown key', { kind: 'extra', key: 'number' }),
    draftPayment: outputEdit('draft', 'unknown key', { kind: 'extra', key: 'payment' }),
    pageUnchanged: outputEdit('page', 'list page accepted', { kind: 'none' }),
    pageLast: outputEdit('page', 'last page without after', { kind: 'drop', field: 'after' }),
    pageEmpty: outputEdit('page', 'empty page', { kind: 'replace', field: 'items', value: [] }),
    pageNoItems: outputEdit('page', 'missing key', { kind: 'drop', field: 'items' }),
    pageNext: outputEdit('page', 'unknown key', { kind: 'extra', key: 'next' }),
    pageAfterUndefined: outputEdit('page', 'explicit undefined', { kind: 'replace', field: 'after', value: undefined }),
    pageAfterV4: outputEdit('page', 'not a UUIDv7', { kind: 'replace', field: 'after', value: uuidV4 }),
    pageItemsText: outputEdit('page', 'wrong type', { kind: 'replace', field: 'items', value: 'items' }),
    pageBadItem: outputEdit('page', 'invalid item', { kind: 'none' }, { badItem: true }),
    pageWrongTotal: outputEdit('page', 'wrong total', { kind: 'none' }, { totalShift: 1n }),
} as const satisfies Readonly<Record<string, OutputEdit>>;

/** The draft-shaped actions whose output is one `InvoiceDraft`. */
type DraftAction = Exclude<ActionName, 'accounting.invoice.list'>;
/** A valid output drawn from a revision, a draft revision and a page size, edited once. */
interface OutputHistory {
    readonly draftAction: DraftAction;
    readonly draw: RevisionDraw;
    readonly revision: number;
    readonly count: number;
    readonly pick: OutputEdit;
    readonly excess: Excess;
}

/**
 * Writes one draft projection, numbered so page items have distinct UUIDv7 ids; the owner is a version 4 UUID, which
 * a subject identity accepts.
 *
 * @param history - The drawn history.
 * @param index - The item's position, or 0 for a single projection.
 * @returns A valid projection in state draft at the drawn revision.
 */
const projection = (history: OutputHistory, index: number): Readonly<Record<string, unknown>> => ({
    id: `019b0000-0000-7000-8000-0000000001${index.toString().padStart(2, '0')}`,
    revision: history.revision,
    state: 'draft',
    createdBy: oracleIds.subject,
    owner: uuidV4,
    snapshot: wireRevision(history.draw, history.pick.totalShift),
});

/**
 * Writes the valid list page: the drawn number of projections, or one projection in state `issued` for a bad-item
 * edit, and the last id as `after`.
 *
 * @param history - The drawn history.
 * @returns The page before its edit.
 */
const basePage = (history: OutputHistory): Readonly<Record<string, unknown>> => ({
    items: history.pick.badItem
        ? [{ ...projection(history, 0), state: 'issued' }]
        : Array.from(
              { length: history.count },
              /**
               * Writes the projection at one position.
               *
               * @param _slot - The unused array slot.
               * @param index - The item's position.
               * @returns The projection.
               */
              (_slot, index) => projection(history, index)
          ),
    after: oracleIds.later,
});

/**
 * Builds the output decoding of one history: a page edit decodes the list output, a draft edit the drawn draft-shaped
 * action's output.
 *
 * @param history - The drawn history.
 * @returns The plan and its states.
 */
const outputPlan = (history: OutputHistory): DecodePlan => ({
    action: history.pick.shape === 'page' ? 'accounting.invoice.list' : history.draftAction,
    input: applyEdit(history.pick.shape === 'page' ? basePage(history) : projection(history, 0), history.pick.edit),
    excess: history.excess,
    marks: marksOf(history.pick, history.excess),
});

/**
 * Decides a draft projection: the exact key set, a UUIDv7 id, the durable revision range, state `draft`, subject UUIDs
 * and a valid snapshot.
 *
 * @param value - Any candidate.
 * @returns Whether `InvoiceDraft` owes acceptance.
 */
const isDraftProjection = (value: unknown): boolean =>
    hasExactKeys(value, draftKeys) &&
    isUuidV7(value.id) &&
    isIntWithin(value.revision, 1, largestRevision) &&
    value.state === 'draft' &&
    isUuid(value.createdBy) &&
    isUuid(value.owner) &&
    isExactRevision(value.snapshot);

/**
 * Decides a list page: required `items` of valid projections and an optional UUIDv7 `after`, nothing else.
 *
 * @param value - Any candidate.
 * @returns Whether the list output schema owes acceptance.
 */
const isPage = (value: unknown): boolean =>
    hasOnlyKeys(value, ['items', 'after']) &&
    Array.isArray(value.items) &&
    value.items.every(
        /**
         * Requires each item to be a valid projection.
         *
         * @param item - One page item.
         * @returns Whether it is a valid draft projection.
         */
        (item) => isDraftProjection(item)
    ) &&
    (!Object.hasOwn(value, 'after') || isUuidV7(value.after));

/**
 * Decodes the plan's value with the named action's output schema.
 *
 * @param invoice - The loaded contract module.
 * @param plan - A resolved plan.
 * @returns The `Either` that the output schema returns.
 */
const outputEither = (invoice: Invoice, plan: DecodePlan): Either.Either<unknown, ParseResult.ParseError> => {
    const options = parseOptionsOf(plan.excess);
    switch (plan.action) {
        case 'accounting.invoice.draft':
            return Schema.decodeUnknownEither(invoice.invoiceDraft.output, options)(plan.input);
        case 'accounting.invoice.update':
            return Schema.decodeUnknownEither(invoice.invoiceUpdate.output, options)(plan.input);
        case 'accounting.invoice.get':
            return Schema.decodeUnknownEither(invoice.invoiceGet.output, options)(plan.input);
        case 'accounting.invoice.list':
            return Schema.decodeUnknownEither(invoice.invoiceList.output, options)(plan.input);
    }
};

/**
 * Loads the contract and decodes the plan's value as an output.
 *
 * @param plan - A resolved plan.
 * @returns The outcome, or the message of a throw while loading or decoding.
 */
const outputOutcome = async (plan: DecodePlan): Promise<Outcome> => {
    try {
        return outcomeOf(outputEither(await loadInvoice(), plan));
    } catch (error) {
        return threw(error);
    }
};

/**
 * Names a constructed output history that takes one edit under the given excess option.
 *
 * @param name - The history's name.
 * @param pick - The edit it takes.
 * @param excess - The caller's option.
 * @returns The constructed history.
 */
const constructedOutput = (name: string, pick: OutputEdit, excess: Excess = 'default') => ({
    name,
    enters: marksOf(pick, excess),
    /**
     * Takes the named edit on the drawn output.
     *
     * @param generated - A drawn history.
     * @returns The history with that edit.
     */
    build: (generated: OutputHistory): OutputHistory => ({ ...generated, pick, excess }),
});

oracleProperty<OutputHistory, Decision, DecodePlan>({
    id: 'invoice-draft-actions/output-decision',
    law: {
        statement:
            'For every output candidate, InvoiceDraft and the draft, update and get output schemas accept it, unchanged, exactly when its own keys are id, revision, state, createdBy, owner and snapshot, id is a lower-case UUIDv7, revision an integer from 1 to 2147483647, state draft, createdBy and owner UUIDs and snapshot a valid revision; the list output accepts exactly a required items list of such drafts and an optional UUIDv7 after, a present key holding a value; whatever onExcessProperty the caller passes. Otherwise it refuses.',
        authority: `${contract}: "this is not an issued invoice, legal snapshot, number or payment state. id is a UUIDv7, revision runs from 1 to 2147483647, and snapshot is the complete canonical InvoiceRevision"; "state is always draft"; "ID-ordered items, last row after". packages/contracts/src/ids.ts (SubjectId): decoding checks the UUID shape only. docs/architecture/modular-platform.md: exactOptionalPropertyTypes holds and schema/runtime and inferred types must agree.`,
        limits: 'One edit at a time. Pages hold 0 to 3 items, since the schema bounds no item count. Item order and uniqueness are runtime facts and are not judged.',
    },
    owns: [
        'packages/contracts/src/invoice.ts#InvoiceDraft',
        'packages/contracts/src/invoice.ts#invoiceDraft',
        'packages/contracts/src/invoice.ts#invoiceUpdate',
        'packages/contracts/src/invoice.ts#invoiceGet',
        'packages/contracts/src/invoice.ts#invoiceList',
    ],
    histories: {
        arbitrary: fc.record({
            draftAction: fc.constantFrom<DraftAction>(
                'accounting.invoice.draft',
                'accounting.invoice.update',
                'accounting.invoice.get'
            ),
            draw: revisionDraws,
            revision: fc.oneof(fc.constantFrom(1, largestRevision), fc.integer({ min: 1, max: 1_000_000 })),
            count: fc.integer({ min: 0, max: 3 }),
            pick: fc.constantFrom<OutputEdit>(...Object.values(outputEdits)),
            excess: excessModes,
        }),
        states: [
            'draft projection accepted',
            'list page accepted',
            'last page without after',
            'not a draft state',
            'revision past a limit',
            'not a UUIDv7',
            'any-version subject',
            'wrong total',
            'explicit undefined',
            'invalid item',
            'missing key',
            'unknown key',
            'caller relaxes excess',
        ],
        measured: ['revision at a limit', 'malformed subject', 'empty page', 'wrong type'],
        runs,
        fixedSeeds,
        constructed: [
            constructedOutput('valid draft projection', outputEdits.draftUnchanged),
            constructedOutput('valid list page', outputEdits.pageUnchanged),
            constructedOutput('last page', outputEdits.pageLast),
            constructedOutput('issued projection', outputEdits.draftIssued),
            constructedOutput('projection at revision 2147483648', outputEdits.draftAbove),
            constructedOutput('projection with a version 4 id', outputEdits.draftV4),
            constructedOutput('projection by a version 4 creator', outputEdits.draftCreatorV4),
            constructedOutput('projection with a wrong total', outputEdits.draftWrongTotal),
            constructedOutput('page after undefined', outputEdits.pageAfterUndefined),
            constructedOutput('page with an issued item', outputEdits.pageBadItem),
            constructedOutput('page without items', outputEdits.pageNoItems),
            constructedOutput('projection with a number, caller ignores', outputEdits.draftNumber, 'ignore'),
        ],
    },
    resolve: outputPlan,
    /**
     * Applies the projection or page rules to the plan's value alone.
     *
     * @param plan - A resolved plan.
     * @returns The owed decision.
     */
    model: (plan) =>
        decisionOf(
            plan.input,
            plan.action === 'accounting.invoice.list' ? isPage(plan.input) : isDraftProjection(plan.input)
        ),
    reached: reachedOf,
    /**
     * Decodes once and records the outcome at `decode`.
     *
     * @param plan - A resolved plan.
     * @param observe - The recorder of public facts.
     */
    driver: async (plan, observe: Observe) => {
        observe('decode', await outputOutcome(plan));
    },
    check: decisionCheck('output decision'),
    calibrations: [
        {
            name: 'an issued projection accepted',
            law: 'output decision',
            history: { constructed: 'issued projection' },
            corrupt: acceptedAnyway,
        },
        {
            name: 'an explicit undefined after accepted',
            law: 'output decision',
            history: { constructed: 'page after undefined' },
            corrupt: acceptedAnyway,
        },
        {
            name: 'a page with an issued item accepted',
            law: 'output decision',
            history: { constructed: 'page with an issued item' },
            corrupt: acceptedAnyway,
        },
        {
            name: 'a valid projection refused',
            law: 'output decision',
            history: { constructed: 'valid draft projection' },
            corrupt: refusedAnyway,
        },
    ],
});
