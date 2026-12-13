/**
 * @file tests/contracts/src/invoice-oracle-kit.ts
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

import { differs, pass, violation, type Observation, type Verdict } from '@tanstack/oracles';
import { Either, type ParseResult } from 'effect';
import type { ParseOptions } from 'effect/SchemaAST';
import fc from 'fast-check';

/**
 * Shared test-side pieces of the invoice command, draft action and failure oracles: the wire values they decode, the
 * independent rules their models apply, and the recording and judging of one decode. Nothing here imports production
 * code, so a model built from these rules shares no code with the schemas it judges. The rules restate documented
 * contracts: `Schema.UUID` accepts any UUID, `UuidV7` only lower-case version 7 with the RFC variant
 * (`packages/contracts/src/storage.ts`), text fields are trimmed and 1 to 200 UTF-16 code units, and amounts are `'0'`
 * or 1 to 30 ASCII digits without a leading zero (`docs/payments.md`, slice 2).
 */

/**
 * The run budget of each generated campaign, scaled by the framework's run multiplier.
 *
 * @since 0.0.1
 * @example
 * const histories = { arbitrary, runs, fixedSeeds };
 */
export const runs = 100;

/**
 * The fixed seed every generated campaign of these oracles also runs, the seed the gate passes.
 *
 * @since 0.0.1
 * @example
 * const histories = { arbitrary, runs, fixedSeeds };
 */
export const fixedSeeds = [20261210] as const;

/**
 * Fixed lower-case UUIDv7 identities for the wire values, so identifiers satisfy both `Schema.UUID` and `UuidV7`.
 *
 * @since 0.0.1
 * @example
 * const mapping = { connection: oracleIds.connection, invoice: oracleIds.invoice, revision: 1, reference: 'INV-1' };
 */
export const oracleIds = {
    invoice: '019b0000-0000-7000-8000-000000000001',
    supplier: '019b0000-0000-7000-8000-000000000002',
    customer: '019b0000-0000-7000-8000-000000000003',
    draft: '019b0000-0000-7000-8000-000000000004',
    subject: '019b0000-0000-7000-8000-000000000005',
    connection: '019b0000-0000-7000-8000-000000000006',
    key: '019b0000-0000-7000-8000-000000000007',
    later: '019b0000-0000-7000-8000-0000000000ff',
} as const;

/**
 * A lower-case version 4 UUID: a UUID for `Schema.UUID`, never a `UuidV7`.
 *
 * @since 0.0.1
 * @example
 * isUuid(uuidV4) && !isUuidV7(uuidV4); // true
 */
export const uuidV4 = '0f8fad5b-d9cb-469f-a165-70867728950e';

/**
 * An upper-case spelling of a version 7 UUID, which `UuidV7` refuses by its documented lower-case rule.
 *
 * @since 0.0.1
 * @example
 * isUuidV7(upperV7); // false
 */
export const upperV7 = '019B0000-0000-7000-8000-0000000000AB';

/**
 * The `onExcessProperty` option a caller passes, or none. A strict schema refuses unknown keys under every one.
 *
 * @since 0.0.1
 * @example
 * const excess: Excess = 'preserve';
 */
export type Excess = 'default' | 'ignore' | 'preserve';

/**
 * The excess options a history may draw.
 *
 * @since 0.0.1
 * @example
 * const draws = { excess: excessModes };
 */
export const excessModes: fc.Arbitrary<Excess> = fc.constantFrom<Excess>('default', 'ignore', 'preserve');

/**
 * Turns a caller's excess option into Effect parse options, reporting every issue.
 *
 * @since 0.0.1
 * @param excess - The caller's option.
 * @returns The options Effect reads.
 * @example
 * Schema.decodeUnknownEither(schema, parseOptionsOf('ignore'))(input);
 */
export const parseOptionsOf = (excess: Excess): ParseOptions =>
    excess === 'default' ? { errors: 'all' } : { errors: 'all', onExcessProperty: excess };

/**
 * What one decode returned, as data: the accepted value, a refusal with its failure tag, or the message of a throw.
 * Structural refusal messages come from Effect, not from these laws, so only the tag is kept.
 *
 * @since 0.0.1
 * @example
 * const outcome: Outcome = { result: 'refused', tag: 'ParseError' };
 */
export type Outcome =
    | { readonly result: 'accepted'; readonly value: unknown }
    | { readonly result: 'refused'; readonly tag: string }
    | { readonly result: 'threw'; readonly message: string };

/**
 * The owed decision: accepted with the decoded value equal to the input, or refused.
 *
 * @since 0.0.1
 * @example
 * const owed: Decision = { verdict: 'accepted', value: input };
 */
export type Decision = { readonly verdict: 'accepted'; readonly value: unknown } | { readonly verdict: 'refused' };

/**
 * The refusal every model owes for an input it does not accept.
 *
 * @since 0.0.1
 * @example
 * const owed = accepts ? { verdict: 'accepted', value: input } : refused;
 */
export const refused: Decision = { verdict: 'refused' };

/**
 * Builds the owed decision from a model's verdict: accepted inputs decode to themselves, since no field is rounded,
 * inferred or corrected.
 *
 * @since 0.0.1
 * @param input - The decoded input.
 * @param accepts - Whether the model accepts it.
 * @returns The owed decision.
 * @example
 * decisionOf(input, isMapping(input));
 */
export const decisionOf = (input: unknown, accepts: boolean): Decision =>
    accepts ? { verdict: 'accepted', value: input } : refused;

/**
 * The recorder a driver reports each public fact to.
 *
 * @since 0.0.1
 * @param checkpoint - The name the fact is recorded under.
 * @param value - The fact.
 * @example
 * const driver = async (plan: Plan, observe: Observe) => observe('decode', await outcomeFor(plan));
 */
export type Observe = (checkpoint: string, value: unknown) => void;

/**
 * Records an `Either` from a decode as data.
 *
 * @since 0.0.1
 * @param result - What the decode returned.
 * @returns The accepted value, or the refusal's tag.
 * @example
 * outcomeOf(Schema.decodeUnknownEither(schema)(input));
 */
export const outcomeOf = (result: Either.Either<unknown, ParseResult.ParseError>): Outcome =>
    Either.isRight(result) ? { result: 'accepted', value: result.right } : { result: 'refused', tag: result.left._tag };

/**
 * Records a throw as an outcome, so a law, not the runner, judges a module that fails to load or a schema that throws.
 *
 * @since 0.0.1
 * @param error - What was thrown.
 * @returns The outcome that names the throw.
 * @example
 * try { return outcomeOf(decode()); } catch (error) { return threw(error); }
 */
export const threw = (error: unknown): Outcome => ({
    result: 'threw',
    message: error instanceof Error ? error.message : String(error),
});

/**
 * Finds the last value recorded at a checkpoint; a trace cut short has none.
 *
 * @since 0.0.1
 * @param observations - The trace.
 * @param checkpoint - The checkpoint name.
 * @returns The value, or undefined.
 * @example
 * valueAt([{ checkpoint: 'decode', value: 1 }], 'decode'); // 1
 */
export const valueAt = (observations: ReadonlyArray<Observation>, checkpoint: string): unknown =>
    observations.findLast(
        /**
         * Keeps an observation recorded at the checkpoint.
         *
         * @param entry - One observation.
         * @returns Whether it was recorded there.
         */
        (entry) => entry.checkpoint === checkpoint
    )?.value;

/**
 * Narrows a recorded value to an outcome.
 *
 * @param value - A recorded observation value.
 * @returns Whether it has an outcome's shape.
 */
const isOutcome = (value: unknown): value is Outcome =>
    typeof value === 'object' && value !== null && 'result' in value;

/**
 * Compares the outcome at `decode` with the owed decision: a throw, a missing outcome, a wrong verdict or an accepted
 * value that differs from the input are violations under the named law.
 *
 * @since 0.0.1
 * @param law - The law that owns the comparison.
 * @param observations - The trace.
 * @param expected - The owed decision.
 * @returns The verdict.
 * @example
 * check: (_plan, observations, expected) => judgeDecision('mapping decision', observations, expected),
 */
export const judgeDecision = (law: string, observations: ReadonlyArray<Observation>, expected: Decision): Verdict => {
    const observed = valueAt(observations, 'decode');
    if (!isOutcome(observed)) {
        return violation('decode', 'the driver recorded no decoding outcome', law);
    }
    if (observed.result === 'threw') {
        return violation('decode', 'decoding threw instead of returning an Either', law, {
            actual: observed,
            expected,
        });
    }
    const actual: Decision = observed.result === 'accepted' ? { verdict: 'accepted', value: observed.value } : refused;
    return differs('decode', law, actual, expected, 'the decision differs from the owed one') ?? pass;
};

/**
 * Replaces the value at one checkpoint, for a calibration's wrong answer.
 *
 * @since 0.0.1
 * @param trace - The clean trace.
 * @param checkpoint - The checkpoint to corrupt.
 * @param value - The wrong value.
 * @returns The corrupted trace.
 * @example
 * corrupt: (trace) => withValue(trace, 'decode', { result: 'refused', tag: 'ParseError' }),
 */
export const withValue = (
    trace: ReadonlyArray<Observation>,
    checkpoint: string,
    value: unknown
): ReadonlyArray<Observation> =>
    trace.map(
        /**
         * Keeps every other checkpoint as recorded.
         *
         * @param entry - One observation.
         * @returns The observation, or its replacement.
         */
        (entry) => (entry.checkpoint === checkpoint ? { checkpoint, value } : entry)
    );

/**
 * Lists the names whose condition holds, in declaration order, as the states a plan enters.
 *
 * @since 0.0.1
 * @param conditions - Each state name and whether the history enters it.
 * @returns The entered state names.
 * @example
 * marksWhere({ accepted: true, 'unknown key': false }); // ['accepted']
 */
export const marksWhere = (conditions: Readonly<Record<string, boolean>>): ReadonlyArray<string> =>
    Object.entries(conditions)
        .filter(
            /**
             * Keeps a state whose condition holds.
             *
             * @param entry - A state name and its condition.
             * @returns Whether the history enters it.
             */
            (entry) => entry[1]
        )
        .map(
            /**
             * Keeps the state's name.
             *
             * @param entry - A state name and its condition.
             * @returns The name.
             */
            (entry) => entry[0]
        );

/**
 * One change to a valid wire record: none, a field removed, an unknown key added, one field's value replaced, or the
 * whole value replaced.
 *
 * @since 0.0.1
 * @example
 * const edit: Edit = { kind: 'replace', field: 'revision', value: 0 };
 */
export type Edit =
    | { readonly kind: 'none' }
    | { readonly kind: 'drop'; readonly field: string }
    | { readonly kind: 'extra'; readonly key: string }
    | { readonly kind: 'replace'; readonly field: string; readonly value: unknown }
    | { readonly kind: 'whole'; readonly value: unknown };

/**
 * Applies one edit to a record, keeping the order of the other keys. `Object.fromEntries` makes even a `__proto__`
 * key an own key.
 *
 * @since 0.0.1
 * @param record - The valid wire record.
 * @param edit - The change to make.
 * @returns The record after the change.
 * @example
 * applyEdit({ id: oracleIds.draft }, { kind: 'drop', field: 'id' }); // {}
 */
export const applyEdit = (record: Readonly<Record<string, unknown>>, edit: Edit): unknown => {
    const entries = Object.entries(record);
    switch (edit.kind) {
        case 'none':
            return record;
        case 'drop':
            return Object.fromEntries(
                entries.filter(
                    /**
                     * Keeps every key but the dropped field.
                     *
                     * @param entry - One key and its value.
                     * @returns Whether the key stays.
                     */
                    (entry) => entry[0] !== edit.field
                )
            );
        case 'extra':
            return Object.fromEntries([...entries, [edit.key, 'extra']]);
        case 'replace':
            return Object.fromEntries(
                entries.map(
                    /**
                     * Swaps in the candidate value at the edited field only.
                     *
                     * @param entry - One key and its value.
                     * @returns The key with its value after the edit.
                     */
                    (entry): [string, unknown] => [entry[0], entry[0] === edit.field ? edit.value : entry[1]]
                )
            );
        case 'whole':
            return edit.value;
    }
};

/**
 * Narrows a value to a plain record whose own keys can be read.
 *
 * @since 0.0.1
 * @param value - Any candidate.
 * @returns Whether it is a non-null, non-array object.
 * @example
 * isRecord({}); // true
 */
export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Checks the exact own key set that a strict schema requires: no key missing, none extra.
 *
 * @since 0.0.1
 * @param value - Any candidate.
 * @param keys - The names the contract requires.
 * @returns Whether the value is a record with exactly those own keys.
 * @example
 * hasExactKeys({ id: 'x' }, ['id']); // true
 */
export const hasExactKeys = (value: unknown, keys: ReadonlyArray<string>): value is Readonly<Record<string, unknown>> =>
    isRecord(value) &&
    Object.keys(value).length === keys.length &&
    keys.every(
        /**
         * Requires one named key as an own key.
         *
         * @param key - A required name.
         * @returns Whether the record holds it.
         */
        (key) => Object.hasOwn(value, key)
    );

/**
 * Checks that a record holds only allowed keys, for strict schemas with optional fields.
 *
 * @since 0.0.1
 * @param value - Any candidate.
 * @param keys - Every name the contract allows.
 * @returns Whether the value is a record whose own keys are all allowed.
 * @example
 * hasOnlyKeys({}, ['after', 'limit']); // true
 */
export const hasOnlyKeys = (value: unknown, keys: ReadonlyArray<string>): value is Readonly<Record<string, unknown>> =>
    isRecord(value) &&
    Object.keys(value).every(
        /**
         * Requires one own key to be an allowed name.
         *
         * @param key - An own key of the record.
         * @returns Whether the contract allows it.
         */
        (key) => keys.includes(key)
    );

/**
 * Any UUID in the 8-4-4-4-12 hexadecimal form, of any version, as `Schema.UUID` documents.
 *
 * @since 0.0.1
 * @param value - Any candidate.
 * @returns Whether it is a UUID string.
 * @example
 * isUuid(uuidV4); // true
 */
export const isUuid = (value: unknown): value is string =>
    typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(value);

/**
 * A lower-case version 7 UUID with the RFC variant, as `UuidV7` documents; other versions and upper case are refused.
 *
 * @since 0.0.1
 * @param value - Any candidate.
 * @returns Whether it is a UUIDv7 string.
 * @example
 * isUuidV7(oracleIds.draft); // true
 */
export const isUuidV7 = (value: unknown): value is string =>
    typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value);

/**
 * Trimmed text of 1 to `most` UTF-16 code units, the invoice description and reference rule.
 *
 * @since 0.0.1
 * @param value - Any candidate.
 * @param most - The largest length in UTF-16 code units.
 * @returns Whether it is such text.
 * @example
 * isText('INV-1', 200); // true
 */
export const isText = (value: unknown, most: number): value is string =>
    typeof value === 'string' && value.trim() === value && value.length >= 1 && value.length <= most;

/**
 * An integer within inclusive bounds; a numeric string is not a number.
 *
 * @since 0.0.1
 * @param value - Any candidate.
 * @param lowest - The smallest allowed value.
 * @param highest - The largest allowed value.
 * @returns Whether it is such an integer.
 * @example
 * isIntWithin(1, 1, 100); // true
 */
export const isIntWithin = (value: unknown, lowest: number, highest: number): value is number =>
    typeof value === 'number' && Number.isInteger(value) && value >= lowest && value <= highest;

/**
 * A canonical minor-unit amount: `'0'` or 1 to 30 ASCII digits without a leading zero, never a number.
 *
 * @since 0.0.1
 * @param value - Any candidate.
 * @returns Whether it is a canonical amount string.
 * @example
 * isAmount('500'); // true
 */
export const isAmount = (value: unknown): value is string =>
    typeof value === 'string' && (value === '0' || /^[1-9][0-9]{0,29}$/u.test(value));

/**
 * One drawn invoice line; amounts stay integers until a revision is written as wire text.
 *
 * @since 0.0.1
 * @example
 * const line: LineDraw = { description: 'Hire', quantity: 2, unitNet: 500n, tax: 200n };
 */
export interface LineDraw {
    readonly description: string;
    readonly quantity: number;
    readonly unitNet: bigint;
    readonly tax: bigint;
}

/**
 * One drawn revision; identifiers are fixed and the total is derived from the lines when it is written.
 *
 * @since 0.0.1
 * @example
 * const draw: RevisionDraw = { revision: 1, currency: 'GBP', lines: [line], commission: 0n };
 */
export interface RevisionDraw {
    readonly revision: number;
    readonly currency: string;
    readonly lines: ReadonlyArray<LineDraw>;
    readonly commission: bigint;
}

/**
 * Valid revisions of 1 to 3 small lines, whose exact totals are always writable.
 *
 * @since 0.0.1
 * @example
 * fc.record({ draw: revisionDraws });
 */
export const revisionDraws: fc.Arbitrary<RevisionDraw> = fc.record({
    revision: fc.integer({ min: 1, max: 1000 }),
    currency: fc.constantFrom('GBP', 'EUR', 'USD', 'JPY'),
    lines: fc.array(
        fc.record({
            description: fc.constantFrom('Hire', 'Stage crew', 'Caf\u00e9 catering', 'Lighting rig'),
            quantity: fc.integer({ min: 1, max: 1000 }),
            unitNet: fc.bigInt({ min: 0n, max: 1_000_000n }),
            tax: fc.bigInt({ min: 0n, max: 10_000n }),
        }),
        { minLength: 1, maxLength: 3 }
    ),
    commission: fc.bigInt({ min: 0n, max: 1_000_000_000n }),
});

/**
 * The exact sum of `quantity * unitNet + tax` over drawn lines.
 *
 * @since 0.0.1
 * @param lines - The lines of one drawn revision.
 * @returns Their exact total in minor units.
 * @example
 * drawnSum([{ description: 'Hire', quantity: 2, unitNet: 500n, tax: 200n }]); // 1200n
 */
export const drawnSum = (lines: ReadonlyArray<LineDraw>): bigint =>
    lines.reduce(
        /**
         * Adds one line's net amount and its whole-line tax, exactly.
         *
         * @param total - The running total of the earlier lines.
         * @param line - The next line.
         * @returns The running total including this line.
         */
        (total, line) => total + BigInt(line.quantity) * line.unitNet + line.tax,
        0n
    );

/**
 * Writes a drawn revision as the wire carries it, with the total shifted from the exact sum by `shift`. The commission
 * never exceeds the exact sum, so a shift of zero is a valid revision and any other shift faults only the total.
 *
 * @since 0.0.1
 * @param draw - The drawn revision.
 * @param shift - How far the stated total is from the exact sum.
 * @param revision - The revision number to state, or the drawn one.
 * @returns The revision with decimal-string amounts.
 * @example
 * wireRevision(draw, 1n); // a revision whose total is one above the line sum
 */
export const wireRevision = (
    draw: RevisionDraw,
    shift: bigint,
    revision = draw.revision
): Readonly<Record<string, unknown>> => {
    const exact = drawnSum(draw.lines);
    return {
        invoice: oracleIds.invoice,
        revision,
        supplier: oracleIds.supplier,
        customer: oracleIds.customer,
        currency: draw.currency,
        lines: draw.lines.map(
            /**
             * Writes one line's amounts as decimal strings.
             *
             * @param line - One drawn line.
             * @returns The line as the wire carries it.
             */
            (line) => ({
                description: line.description,
                quantity: line.quantity,
                unitNetMinor: line.unitNet.toString(),
                taxMinor: line.tax.toString(),
            })
        ),
        totalMinor: (exact + shift).toString(),
        commissionMinor: (draw.commission % (exact + 1n)).toString(),
    };
};

/** One canonical wire line: text, a positive integer quantity and two minor-unit amounts. */
interface WireLine {
    readonly description: string;
    readonly quantity: number;
    readonly unitNetMinor: string;
    readonly taxMinor: string;
}

/**
 * Narrows a candidate line to a canonical wire line: the exact keys, text up to 200 characters, an integer quantity
 * from 1 to 1000000 and canonical minor-unit amounts.
 *
 * @param line - Any candidate line.
 * @returns Whether the line is canonical.
 */
const isWireLine = (line: unknown): line is WireLine =>
    hasExactKeys(line, ['description', 'quantity', 'unitNetMinor', 'taxMinor']) &&
    isText(line.description, 200) &&
    isIntWithin(line.quantity, 1, 1_000_000) &&
    isAmount(line.unitNetMinor) &&
    isAmount(line.taxMinor);

/**
 * The exact line sum of a wire revision's lines, or undefined when a line is not a canonical wire line.
 *
 * @param lines - The revision's `lines` value.
 * @returns The exact sum, or undefined.
 */
const wireSum = (lines: unknown): bigint | undefined => {
    if (!Array.isArray(lines) || lines.length < 1 || lines.length > 1000) {
        return undefined;
    }
    let total = 0n;
    for (const line of lines) {
        if (!isWireLine(line)) {
            return undefined;
        }
        total += BigInt(line.quantity) * BigInt(line.unitNetMinor) + BigInt(line.taxMinor);
    }
    return total;
};

/**
 * Checks a revision's own fields apart from its lines and money: exact keys, UUID identities, revision range and
 * three upper-case currency letters.
 *
 * @param value - Any candidate.
 * @returns Whether those fields are valid.
 */
const hasRevisionFields = (value: unknown): value is Readonly<Record<string, unknown>> =>
    hasExactKeys(value, [
        'invoice',
        'revision',
        'supplier',
        'customer',
        'currency',
        'lines',
        'totalMinor',
        'commissionMinor',
    ]) &&
    isUuid(value.invoice) &&
    isUuid(value.supplier) &&
    isUuid(value.customer) &&
    isIntWithin(value.revision, 1, Number.MAX_SAFE_INTEGER) &&
    typeof value.currency === 'string' &&
    /^[A-Z]{3}$/u.test(value.currency);

/**
 * Decides an invoice revision as `docs/payments.md` slice 2 describes it: valid fields, an exact total and a
 * commission that does not exceed it. The full revision decision is judged by `invoice-revision.oracle.spec.ts`;
 * here it decides the revisions these oracles nest in commands and drafts.
 *
 * @since 0.0.1
 * @param value - Any candidate.
 * @returns Whether the revision is valid.
 * @example
 * isExactRevision(wireRevision(draw, 0n)); // true
 */
export const isExactRevision = (value: unknown): boolean => {
    if (!hasRevisionFields(value) || !isAmount(value.totalMinor) || !isAmount(value.commissionMinor)) {
        return false;
    }
    const sum = wireSum(value.lines);
    return (
        sum !== undefined &&
        sum.toString() === value.totalMinor &&
        BigInt(value.commissionMinor) <= BigInt(value.totalMinor)
    );
};
