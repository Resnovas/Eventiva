/**
 * @file tests/contracts/src/invoice-revision.oracle.spec.ts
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
import { Either, Option, ParseResult, Schema } from 'effect';
import { getIdentifierAnnotation, type ParseOptions } from 'effect/SchemaAST';
import fc from 'fast-check';

/**
 * This oracle owns the decision `Schema.decodeUnknown(InvoiceRevision)` makes about an invoice revision: accepted
 * unchanged, or refused with a typed failure that names the money field at fault. It owns
 * `packages/contracts/src/invoice.ts#InvoiceRevision`, judged on the returned `Either` and on `Schema.encode`.
 *
 * ```ts
 * decode({ ...revision, lines: [{ description: 'Hire', quantity: 2, unitNetMinor: '500', taxMinor: '200' }], totalMinor: '1200', commissionMinor: '0' }) // -> accepted, value unchanged
 * decode({ ...that, totalMinor: '1201' }) // -> refused at ['totalMinor']: 'totalMinor must equal the exact line sum'
 * decode({ ...that, commissionMinor: '1201' }) // -> refused at ['commissionMinor']: 'commissionMinor must not exceed totalMinor'
 * decode({ ...that, lines: Array(1001).fill(line) }) // -> refused before any line is read
 * encode(decode(x)) // -> x, for every accepted x
 * ```
 *
 * One line of quantity 1, unit net `'9'.repeat(30)` and tax `'1'` sums to 10^30, a 31-digit total that no 30-digit
 * `totalMinor` can state, so every total refuses that line: the arithmetic is exact, the amount width is not.
 *
 * Three parts decide. The line count is checked before any line is decoded. The line sum is an exact `BigInt` sum of
 * `quantity * unitNetMinor + taxMinor`. The commission bound is checked only on a revision whose total is exact.
 *
 * Exact total: for every revision valid apart from `totalMinor`, decoding accepts it only when the total equals the
 * line sum, and otherwise refuses with one issue at `totalMinor` in fixed text from the check named `InvoiceTotal`.
 * Commission bound: for every revision with an exact total, decoding accepts it if and only if
 * `commissionMinor <= totalMinor`, and otherwise refuses with one issue at `commissionMinor` from `InvoiceCommission`. Canonical amounts: an amount is `'0'` or 1 to 30 ASCII digits without a leading
 * zero, never a number. Limits: quantities are integers from 1 to 1000000, a revision has 1 to 1000 lines, `currency`
 * is three upper-case ASCII letters, `revision` runs from 1 to `Number.MAX_SAFE_INTEGER`, and a description is trimmed
 * text of 1 to 200 UTF-16 code units. Strict shape: an unknown field at the top or in a line is refused, also inside a
 * draft, the draft action inputs and an issue command, whatever `onExcessProperty` the caller passes. Refuse, never
 * correct: an accepted revision decodes to its input and encodes back to it. No throw: every input returns an
 * `Either`. Line count first: a revision of more than 1000 lines is refused by `InvoiceLineCount` without reading one
 * line.
 *
 * The model decides from the input alone: exact key sets, the limits, a per-character digit check and a `BigInt` sum
 * over the decimal strings, so it shares no code with the schema. Each law draws its own histories: a total or a
 * commission shifted from the exact one, one amount replaced by candidate text, one limit set to a boundary value, one
 * unknown key in one of five wrappers, valid revisions, arbitrary values, and line lists past the limit. Each driver
 * loads the contract module itself, so a module that fails to load is a recorded throw, not a file that never runs. The
 * driver records the `Either` (the accepted value, or the failure's tag, its `ArrayFormatter` issues and the
 * identifier on the schema behind its first issue) or a throw; the count law wraps the line list and each line in
 * proxies that count reads. Structural refusals are compared as refusals
 * only: their messages come from Effect, not from these laws.
 *
 * Limits. A set of valid lines whose exact sum needs 31 or more digits has no writable total and is refused under the
 * exact total law. Description length counts UTF-16 code units, so 101 astral emoji are refused. Identifiers are
 * always valid UUIDs here, so their checks are not judged. Accessors that throw are outside these histories, which
 * hold data only.
 */
const owner = 'Decision by Jonathan Stevens (GitHub TGTGamer), 2026-12-10';
const contract =
    'packages/contracts/src/invoice.ts (InvoiceRevision) and docs/payments.md (canonical invoice, slice 2)';
const largestAmount = 10n ** 30n - 1n;
const totalText = 'totalMinor must equal the exact line sum';
const commissionText = 'commissionMinor must not exceed totalMinor';
const topKeys = [
    'invoice',
    'revision',
    'supplier',
    'customer',
    'currency',
    'lines',
    'totalMinor',
    'commissionMinor',
] as const;
const lineKeys = ['description', 'quantity', 'unitNetMinor', 'taxMinor'] as const;
const fieldNames: ReadonlySet<string> = new Set<string>([...topKeys, ...lineKeys]);
const ids = {
    invoice: '019b0000-0000-7000-8000-000000000001',
    supplier: '019b0000-0000-7000-8000-000000000002',
    customer: '019b0000-0000-7000-8000-000000000003',
    draft: '019b0000-0000-7000-8000-000000000004',
    subject: '019b0000-0000-7000-8000-000000000005',
    connection: '019b0000-0000-7000-8000-000000000006',
    key: '019b0000-0000-7000-8000-000000000007',
} as const;
const runs = 100;
const fixedSeeds = [20261210] as const;
const issueDepth = 32;
const descriptions = ['Hire', 'Stage crew', 'Caf\u00E9 catering', '\u{1F3A4} hire', 'Lighting rig'] as const;

/** One drawn invoice line; its amounts stay integers until a plan writes them as decimal text. */
interface LineDraw {
    readonly description: string;
    readonly quantity: number;
    readonly unitNet: bigint;
    readonly tax: bigint;
}
/** One drawn revision; identifiers are fixed, and the total is derived from the lines when a plan is resolved. */
interface RevisionDraw {
    readonly revision: number;
    readonly currency: string;
    readonly lines: ReadonlyArray<LineDraw>;
    readonly commission: bigint;
}
/** A line as the wire carries it: amounts are decimal strings. */
interface WireLine {
    readonly description: string;
    readonly quantity: number;
    readonly unitNetMinor: string;
    readonly taxMinor: string;
}
/** A revision as the wire carries it, before any edit replaces one of its values. */
interface WireRevision {
    readonly invoice: string;
    readonly revision: number;
    readonly supplier: string;
    readonly customer: string;
    readonly currency: string;
    readonly lines: ReadonlyArray<WireLine>;
    readonly totalMinor: string;
    readonly commissionMinor: string;
}
/** Whether decoding stops at the first issue or reports every issue it finds. */
type Errors = 'first' | 'all';
/** The `onExcessProperty` option a caller passes, or none. */
type Excess = 'default' | 'ignore' | 'preserve' | 'error';
/** The public schema that carries the revision: alone, inside a draft, a draft action input or an issue command. */
type Wrapper = 'bare' | 'draft' | 'draft input' | 'update input' | 'issue command';
/** The concrete decoding the driver performs and the declared states the history enters. */
interface DecodePlan {
    readonly input: unknown;
    readonly wrapper: Wrapper;
    readonly errors: Errors;
    readonly excess: Excess;
    readonly marks: ReadonlyArray<string>;
}
/** The public invoice contract module, which each driver loads itself. */
type Invoice = typeof InvoiceContract;
/** The named check a money refusal or a line-count refusal comes from. */
type Check = 'InvoiceLineCount' | 'InvoiceTotal' | 'InvoiceCommission';
/** One issue of a refusal as `ArrayFormatter` reports it, without its tag. */
interface Issue {
    readonly path: ReadonlyArray<PropertyKey>;
    readonly message: string;
}
/** The owed decision: accepted, refused for structure, or refused by a named money check with its exact issues. */
type Decision =
    | { readonly verdict: 'accepted' }
    | { readonly verdict: 'refused' }
    | { readonly verdict: 'refused'; readonly issues: ReadonlyArray<Issue>; readonly check: Check };
/**
 * What one decode or encode returned: the value; the failure's tag, issues and the name of the check its first issue
 * comes from; or the message of a throw.
 */
type Outcome =
    | { readonly result: 'accepted'; readonly value: unknown }
    | {
          readonly result: 'refused';
          readonly tag: string;
          readonly issues: ReadonlyArray<Issue>;
          readonly check: string | undefined;
      }
    | { readonly result: 'threw'; readonly message: string };
/**
 * The recorder a driver reports each public fact to.
 *
 * @param checkpoint - The name the fact is recorded under.
 * @param value - The fact.
 */
type Observe = (checkpoint: string, value: unknown) => void;
/** A mutable read counter that the count law's proxies share within one decode. */
interface Reads {
    count: number;
}

const accepted: Decision = { verdict: 'accepted' };
const refused: Decision = { verdict: 'refused' };

/**
 * Checks the exact key set; the revision and each line annotate `onExcessProperty: 'error'`, so a missing or an extra
 * own key is a refusal.
 *
 * @param value - Any decoded candidate.
 * @param keys - The names the contract requires, no more and no fewer.
 * @returns Whether the value is an object whose own enumerable keys are exactly those names.
 */
const hasExactKeys = (value: unknown, keys: ReadonlyArray<string>): value is Readonly<Record<string, unknown>> => {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const own = new Set(Object.keys(value));
    return own.size === keys.length && keys.every(own.has, own);
};

/**
 * Reads an amount character by character, never through a pattern, so the model shares no regular expression with
 * the schema: `'0'`, or 1 to 30 ASCII digits whose first digit is not zero.
 *
 * @param value - A candidate amount.
 * @returns Whether the value is canonical amount text.
 */
const isAmount = (value: unknown): value is string => {
    if (typeof value !== 'string' || value.length < 1 || value.length > 30) {
        return false;
    }
    for (const character of value) {
        if (character < '0' || character > '9') {
            return false;
        }
    }
    return value === '0' || !value.startsWith('0');
};

/**
 * Bounds an integer field; `Number.isInteger` refuses fractions, infinities and non-numbers.
 *
 * @param value - A candidate integer.
 * @param lowest - The smallest allowed value.
 * @param highest - The largest allowed value.
 * @returns Whether the value is an integer between the bounds, both included.
 */
const isIntegerWithin = (value: unknown, lowest: number, highest: number): value is number =>
    typeof value === 'number' && Number.isInteger(value) && value >= lowest && value <= highest;

/**
 * Checks currency syntax by code point: exactly three characters from `A` to `Z`, not an ISO registry.
 *
 * @param value - A candidate currency.
 * @returns Whether the value is three upper-case ASCII letters.
 */
const isCurrency = (value: unknown): value is string => {
    if (typeof value !== 'string' || value.length !== 3) {
        return false;
    }
    for (const character of value) {
        if (character < 'A' || character > 'Z') {
            return false;
        }
    }
    return true;
};

/**
 * Checks a description: trimmed, and 1 to 200 UTF-16 code units, the unit the owner chose for "characters".
 *
 * @param value - A candidate description.
 * @returns Whether the value is trimmed text of 1 to 200 code units.
 */
const isDescription = (value: unknown): value is string =>
    typeof value === 'string' && value.length >= 1 && value.length <= 200 && value.trim() === value;

/**
 * Checks one line against its exact key set and its field limits.
 *
 * @param value - A candidate line.
 * @returns Whether the value is a valid line.
 */
const isLine = (value: unknown): value is WireLine =>
    hasExactKeys(value, lineKeys) &&
    isDescription(value['description']) &&
    isIntegerWithin(value['quantity'], 1, 1_000_000) &&
    isAmount(value['unitNetMinor']) &&
    isAmount(value['taxMinor']);

/**
 * Checks the line list: an array of 1 to 1000 valid lines.
 *
 * @param value - A candidate line list.
 * @returns Whether every line is valid and the count is within the limit.
 */
const isLines = (value: unknown): value is ReadonlyArray<WireLine> =>
    Array.isArray(value) && value.length >= 1 && value.length <= 1000 && value.every(isLine);

/**
 * Sums the decimal strings as integers; a line owes `quantity * unitNetMinor + taxMinor`, with tax for the whole line.
 *
 * @param lines - Valid lines.
 * @returns The exact line sum.
 */
const lineSum = (lines: ReadonlyArray<WireLine>): bigint => {
    let sum = 0n;
    for (const line of lines) {
        sum += BigInt(line.quantity) * BigInt(line.unitNetMinor) + BigInt(line.taxMinor);
    }
    return sum;
};

/**
 * Refuses by a named money check: one issue at the field, in the fixed text that `docs/payments.md` documents.
 *
 * @param field - The money field at fault.
 * @param message - The fixed text, which never carries an amount.
 * @param check - The name of the check that refuses.
 * @returns The owed refusal with its one issue and its check.
 */
const refusedAt = (field: 'totalMinor' | 'commissionMinor', message: string, check: Check): Decision => ({
    verdict: 'refused',
    issues: [{ path: [field], message }],
    check,
});

/**
 * The shared model: structure first, then the exact total, then the commission bound, which is judged only once the
 * total is exact.
 *
 * @param input - The revision a plan decodes, unwrapped.
 * @returns The owed decision for that revision.
 */
const decide = (input: unknown): Decision => {
    if (!hasExactKeys(input, topKeys)) {
        return refused;
    }
    const { revision, currency, lines, totalMinor, commissionMinor } = input;
    if (
        !isIntegerWithin(revision, 1, Number.MAX_SAFE_INTEGER) ||
        !isCurrency(currency) ||
        !isLines(lines) ||
        !isAmount(totalMinor) ||
        !isAmount(commissionMinor)
    ) {
        return refused;
    }
    if (BigInt(totalMinor) !== lineSum(lines)) {
        return refusedAt('totalMinor', totalText, 'InvoiceTotal');
    }
    if (BigInt(commissionMinor) > BigInt(totalMinor)) {
        return refusedAt('commissionMinor', commissionText, 'InvoiceCommission');
    }
    return accepted;
};

/**
 * Draws lines whose amounts stay below the given bounds, so a law can keep every exact sum writable.
 *
 * @param unitMax - The largest unit net amount.
 * @param taxMax - The largest line tax.
 * @returns The line grammar.
 */
const lineDraws = (unitMax: bigint, taxMax: bigint): fc.Arbitrary<LineDraw> =>
    fc.record({
        description: fc.constantFrom(...descriptions),
        quantity: fc.integer({ min: 1, max: 1_000_000 }),
        unitNet: fc.bigInt({ min: 0n, max: unitMax }),
        tax: fc.bigInt({ min: 0n, max: taxMax }),
    });

/**
 * Draws a revision of 1 to 4 lines; a law that needs more lines repeats them.
 *
 * @param unitMax - The largest unit net amount.
 * @param taxMax - The largest line tax.
 * @returns The revision grammar.
 */
const revisionDraws = (unitMax: bigint, taxMax: bigint): fc.Arbitrary<RevisionDraw> =>
    fc.record({
        revision: fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
        currency: fc.constantFrom('GBP', 'EUR', 'USD', 'JPY'),
        lines: fc.array(lineDraws(unitMax, taxMax), { minLength: 1, maxLength: 4 }),
        commission: fc.bigInt({ min: 0n, max: largestAmount }),
    });

const anyRevision = revisionDraws(largestAmount, largestAmount);
const writableRevision = revisionDraws(10n ** 23n, 10n ** 29n);
const countableRevision = revisionDraws(10n ** 20n, 10n ** 20n);
const errorModes = fc.constantFrom<Errors>('first', 'all');

/**
 * Converts a drawn quantity for the grammar's own sum; an invalid quantity counts as zero, since structure refuses it.
 *
 * @param quantity - A drawn quantity, possibly invalid.
 * @returns The quantity as an integer, or zero.
 */
const quantityOf = (quantity: number): bigint => (Number.isSafeInteger(quantity) ? BigInt(quantity) : 0n);

/**
 * Sums drawn lines so a plan can state the exact total; this is grammar, independent of the model's text sum.
 *
 * @param lines - Drawn lines, whose quantity may be invalid when a limit edit set it.
 * @returns The exact sum of the drawn lines.
 */
const drawnSum = (lines: ReadonlyArray<LineDraw>): bigint => {
    let sum = 0n;
    for (const line of lines) {
        sum += quantityOf(line.quantity) * line.unitNet + line.tax;
    }
    return sum;
};

/**
 * Clamps an amount into the 30-digit range, so every stated amount is canonical text.
 *
 * @param amount - Any integer amount.
 * @returns The nearest amount that 30 digits can write.
 */
const writable = (amount: bigint): bigint => {
    if (amount < 0n) {
        return 0n;
    }
    return amount > largestAmount ? largestAmount : amount;
};

/**
 * Writes a drawn line as wire text.
 *
 * @param line - A drawn line.
 * @returns The line with decimal-string amounts.
 */
const wireLine = (line: LineDraw): WireLine => ({
    description: line.description,
    quantity: line.quantity,
    unitNetMinor: String(line.unitNet),
    taxMinor: String(line.tax),
});

/**
 * Writes a drawn revision as wire text with the given lines, total and commission.
 *
 * @param draw - The drawn revision.
 * @param lines - The lines to carry, which may differ from the drawn ones.
 * @param total - The stated total.
 * @param commission - The stated commission.
 * @returns The revision with fixed identifiers and decimal-string amounts.
 */
const wireRevision = (
    draw: RevisionDraw,
    lines: ReadonlyArray<LineDraw>,
    total: bigint,
    commission: bigint
): WireRevision => ({
    invoice: ids.invoice,
    revision: draw.revision,
    supplier: ids.supplier,
    customer: ids.customer,
    currency: draw.currency,
    lines: lines.map(wireLine),
    totalMinor: String(total),
    commissionMinor: String(commission),
});

/**
 * Writes a drawn revision with its exact total, clamped to 30 digits, and a commission that does not exceed it.
 *
 * @param draw - The drawn revision.
 * @param lines - The lines to carry.
 * @returns The wire revision.
 */
const exactRevision = (draw: RevisionDraw, lines: ReadonlyArray<LineDraw>): WireRevision => {
    const total = writable(drawnSum(lines));
    return wireRevision(draw, lines, total, draw.commission % (total + 1n));
};

/**
 * Shrinks a line so a thousand of them still sum below 10^30, and gives it tax so the sum is never zero.
 *
 * @param line - A drawn line.
 * @returns The line with amounts below 10^20 and tax of at least 1.
 */
const smallLine = (line: LineDraw): LineDraw => ({
    ...line,
    unitNet: line.unitNet % 10n ** 20n,
    tax: (line.tax % 10n ** 20n) + 1n,
});

/**
 * Shrinks every line of a drawn revision.
 *
 * @param draw - The drawn revision.
 * @returns The revision with small, non-zero lines.
 */
const shrunk = (draw: RevisionDraw): RevisionDraw => ({ ...draw, lines: draw.lines.map(smallLine) });

/**
 * Repeats drawn lines to a given count; the loop is bounded by that count.
 *
 * @param lines - The drawn lines, at least one.
 * @param count - The number of lines wanted.
 * @returns The lines repeated in order to the count.
 */
const cycled = (lines: ReadonlyArray<LineDraw>, count: number): ReadonlyArray<LineDraw> => {
    const result: Array<LineDraw> = [];
    for (let index = 0; index < count; index += 1) {
        const line = lines[index % lines.length];
        if (line !== undefined) {
            result.push(line);
        }
    }
    return result;
};

/**
 * Names the declared states a history enters, from a table of conditions on its plan.
 *
 * @param conditions - Each state name and whether the plan enters it.
 * @returns The names whose condition holds.
 */
const marksWhere = (conditions: Readonly<Record<string, boolean>>): ReadonlyArray<string> => {
    const names: Array<string> = [];
    for (const [name, entered] of Object.entries(conditions)) {
        if (entered) {
            names.push(name);
        }
    }
    return names;
};

/**
 * Builds a plain decoding of a bare revision.
 *
 * @param input - The revision to decode.
 * @param errors - The error mode the caller passes.
 * @param marks - The states the history enters.
 * @returns A plan with no wrapper and no `onExcessProperty` option.
 */
const barePlan = (input: unknown, errors: Errors, marks: ReadonlyArray<string>): DecodePlan => ({
    input,
    wrapper: 'bare',
    errors,
    excess: 'default',
    marks,
});

/**
 * Reports a plan's states; reach is a property of the history, never a side effect of the model.
 *
 * @param plan - A resolved plan.
 * @returns The states it enters.
 */
const marksOf = (plan: DecodePlan): ReadonlyArray<string> => plan.marks;

/**
 * Applies the model to the plan's unwrapped revision; a wrapper adds only valid fields.
 *
 * @param plan - A resolved plan.
 * @returns The owed decision.
 */
const decisionModel = (plan: DecodePlan): Decision => decide(plan.input);

/**
 * Turns the caller's options into Effect parse options, omitting `onExcessProperty` when the caller passes none.
 *
 * @param plan - A resolved plan.
 * @returns The options Effect reads, with `errors` always set.
 */
const parseOptions = (plan: DecodePlan): ParseOptions =>
    plan.excess === 'default' ? { errors: plan.errors } : { errors: plan.errors, onExcessProperty: plan.excess };

/**
 * Loads the public invoice contract inside a driver, from a fixed specifier. A module whose top-level schemas fail to
 * build rejects here, so the driver records a throw for the laws to judge instead of the file failing before any law
 * runs.
 *
 * @returns The loaded contract module.
 */
const loadInvoice = (): Promise<Invoice> => import('@eventiva/contracts/invoice');

/**
 * Decodes through the public schema the plan names, with every other wrapper field valid.
 *
 * @param invoice - The loaded contract module.
 * @param plan - A resolved plan.
 * @returns The `Either` that the public schema returns.
 */
const decodeIn = (invoice: Invoice, plan: DecodePlan): Either.Either<unknown, ParseResult.ParseError> => {
    const { InvoiceCommand, InvoiceDraft, InvoiceRevision, invoiceDraft, invoiceUpdate } = invoice;
    const options = parseOptions(plan);
    switch (plan.wrapper) {
        case 'bare':
            return Schema.decodeUnknownEither(InvoiceRevision, options)(plan.input);
        case 'draft':
            return Schema.decodeUnknownEither(
                InvoiceDraft,
                options
            )({
                id: ids.draft,
                revision: 1,
                state: 'draft',
                createdBy: ids.subject,
                owner: ids.subject,
                snapshot: plan.input,
            });
        case 'draft input':
            return Schema.decodeUnknownEither(invoiceDraft.input, options)({ snapshot: plan.input });
        case 'update input':
            return Schema.decodeUnknownEither(
                invoiceUpdate.input,
                options
            )({ expectedRevision: 1, snapshot: plan.input });
        case 'issue command':
            return Schema.decodeUnknownEither(
                InvoiceCommand,
                options
            )({
                operation: 'issue',
                connection: ids.connection,
                key: ids.key,
                method: 'card',
                invoice: plan.input,
            });
    }
};

/**
 * Copies one formatted issue as data.
 *
 * @param issue - An `ArrayFormatter` issue.
 * @returns Its path and message.
 */
const issueOf = (issue: ParseResult.ArrayFormatterIssue): Issue => ({ path: [...issue.path], message: issue.message });

/**
 * Steps from one parse issue to its first nested issue.
 *
 * @param issue - A parse issue.
 * @returns Its first nested issue, or undefined at a leaf.
 */
const firstNested = (issue: ParseResult.ParseIssue): ParseResult.ParseIssue | undefined => {
    switch (issue._tag) {
        case 'Pointer':
        case 'Refinement':
        case 'Transformation':
            return issue.issue;
        case 'Composite':
            return '_tag' in issue.issues ? issue.issues : issue.issues[0];
        default:
            return undefined;
    }
};

/**
 * Names the check a refusal comes from: the identifier on the schema of its first leaf issue. The walk follows one
 * branch and stops at `issueDepth` steps, so an unexpectedly deep refusal names no check.
 *
 * @param error - The refusal.
 * @returns The identifier, or undefined when that schema has none.
 */
const checkOf = (error: ParseResult.ParseError): string | undefined => {
    let issue: ParseResult.ParseIssue = error.issue;
    for (let step = 0; step < issueDepth; step += 1) {
        const nested = firstNested(issue);
        if (nested === undefined) {
            return 'ast' in issue ? Option.getOrUndefined(getIdentifierAnnotation(issue.ast)) : undefined;
        }
        issue = nested;
    }
    return undefined;
};

/**
 * Records an `Either` as data: the value, or the failure's tag, formatted issues and the name of its check.
 *
 * @param result - What decode or encode returned.
 * @returns The accepted value, or the refusal as data.
 */
const outcomeOf = (result: Either.Either<unknown, ParseResult.ParseError>): Outcome =>
    Either.isRight(result)
        ? { result: 'accepted', value: result.right }
        : {
              result: 'refused',
              tag: result.left._tag,
              issues: ParseResult.ArrayFormatter.formatErrorSync(result.left).map(issueOf),
              check: checkOf(result.left),
          };

/**
 * Records a throw as an outcome, so the check, not the runner, judges it.
 *
 * @param error - What was thrown.
 * @returns The outcome that names the throw.
 */
const threw = (error: unknown): Outcome => ({
    result: 'threw',
    message: error instanceof Error ? error.message : String(error),
});

/**
 * Loads the contract, decodes a plan and records what came back, including a throw while loading or decoding.
 *
 * @param plan - A resolved plan.
 * @returns The returned outcome, or the message of a throw.
 */
const decodeOutcome = async (plan: DecodePlan): Promise<Outcome> => {
    try {
        return outcomeOf(decodeIn(await loadInvoice(), plan));
    } catch (error) {
        return threw(error);
    }
};

/**
 * The driver of the decision laws: one public decode, observed at `decode`.
 *
 * @param plan - A resolved plan.
 * @param observe - The recorder of public facts.
 */
const decodeDriver = async (plan: DecodePlan, observe: Observe): Promise<void> => {
    observe('decode', await decodeOutcome(plan));
};

/**
 * Narrows a recorded value to an outcome.
 *
 * @param value - A recorded observation value.
 * @returns Whether it has an outcome's shape.
 */
const isOutcome = (value: unknown): value is Outcome =>
    typeof value === 'object' && value !== null && 'result' in value;

/**
 * Finds the last value recorded at a checkpoint; a trace cut short has none.
 *
 * @param observations - The trace.
 * @param checkpoint - The checkpoint name.
 * @returns The value, or undefined.
 */
const valueAt = (observations: ReadonlyArray<Observation>, checkpoint: string): unknown => {
    let found: unknown;
    for (const entry of observations) {
        if (entry.checkpoint === checkpoint) {
            found = entry.value;
        }
    }
    return found;
};

/**
 * Finds the outcome recorded at a checkpoint.
 *
 * @param observations - The trace.
 * @param checkpoint - The checkpoint name.
 * @returns The outcome, or undefined when none was recorded.
 */
const outcomeAt = (observations: ReadonlyArray<Observation>, checkpoint: string): Outcome | undefined => {
    const value = valueAt(observations, checkpoint);
    return isOutcome(value) ? value : undefined;
};

/**
 * Finds the name of the check behind the refusal recorded at `decode`.
 *
 * @param observations - The trace.
 * @returns The check's name, or undefined when decoding did not refuse or the check has no name.
 */
const decodeCheck = (observations: ReadonlyArray<Observation>): string | undefined => {
    const observed = outcomeAt(observations, 'decode');
    return observed?.result === 'refused' ? observed.check : undefined;
};

/**
 * Compares a decode with the owed decision; issues are compared only where a named money check owes them.
 *
 * @param law - The law that owns the comparison.
 * @param observations - The trace.
 * @param expected - The owed decision.
 * @returns The verdict.
 */
const judgeDecision = (law: string, observations: ReadonlyArray<Observation>, expected: Decision): Verdict => {
    const observed = outcomeAt(observations, 'decode');
    if (observed === undefined) {
        return violation('decode', 'the driver recorded no decoding outcome', law);
    }
    if (observed.result === 'threw') {
        return violation('decode', 'decoding threw instead of returning an Either', law, {
            actual: observed,
            expected,
        });
    }
    const refusal = observed.result === 'refused' ? observed : undefined;
    const actual =
        'issues' in expected
            ? { verdict: observed.result, issues: refusal?.issues, check: refusal?.check }
            : { verdict: observed.result };
    return differs('decode', law, actual, expected, 'the decision differs from the owed one') ?? pass;
};

/**
 * Replaces the value at one checkpoint, for a calibration's wrong answer.
 *
 * @param trace - The clean trace.
 * @param checkpoint - The checkpoint to corrupt.
 * @param value - The wrong value.
 * @returns The corrupted trace.
 */
const withValue = (trace: ReadonlyArray<Observation>, checkpoint: string, value: unknown): ReadonlyArray<Observation> =>
    trace.map(
        /**
         * Keeps every other checkpoint as recorded.
         *
         * @param entry - One observation.
         * @returns The observation, or its replacement.
         */
        (entry) => (entry.checkpoint === checkpoint ? { checkpoint, value } : entry)
    );

/** A total shifted from the exact line sum by `shift`, clamped to what 30 digits can write. */
interface TotalHistory {
    readonly draw: RevisionDraw;
    readonly shift: bigint;
    readonly errors: Errors;
}

/**
 * States a total near the exact sum; the commission stays at or below both, so only the total can be at fault.
 *
 * @param history - The drawn history.
 * @returns The plan and its states.
 */
const totalPlan = (history: TotalHistory): DecodePlan => {
    const exact = drawnSum(history.draw.lines);
    const stated = writable(exact + history.shift);
    const ceiling = stated < exact ? stated : exact;
    const input = wireRevision(history.draw, history.draw.lines, stated, history.draw.commission % (ceiling + 1n));
    return barePlan(
        input,
        history.errors,
        marksWhere({
            'exact total': stated === exact,
            'off by one': stated - exact === 1n || exact - stated === 1n,
            'unwritable sum': exact > largestAmount,
        })
    );
};

oracleProperty<TotalHistory, Decision, DecodePlan>({
    id: 'invoice-revision/exact-total',
    law: {
        statement:
            'For every revision valid apart from totalMinor, decoding accepts it only when totalMinor equals the exact sum of quantity * unitNetMinor + taxMinor over its lines, and otherwise refuses it with one issue at totalMinor whose text is "totalMinor must equal the exact line sum", from the check named InvoiceTotal.',
        authority: `${contract}: "Total must equal the sum of quantity times unit net plus whole-line tax". ${owner}: a wrong total is refused by its own named check at totalMinor in fixed text without amounts, and lines whose exact sum needs 31 digits stay refused.`,
        limits: 'Identifiers are fixed valid UUIDs. Lines have 1 to 4 entries. Messages of structural refusals are not compared.',
    },
    owns: ['packages/contracts/src/invoice.ts#InvoiceRevision'],
    histories: {
        arbitrary: fc.record({
            draw: fc.oneof(writableRevision, anyRevision),
            shift: fc.oneof(fc.constantFrom(0n, 1n, -1n), fc.bigInt({ min: -largestAmount, max: largestAmount })),
            errors: errorModes,
        }),
        states: ['exact total', 'off by one', 'unwritable sum'],
        runs,
        fixedSeeds,
        constructed: [
            {
                name: 'exact total',
                enters: ['exact total'],
                /**
                 * States the exact sum of small lines.
                 *
                 * @param generated - A drawn history.
                 * @returns The history with no shift.
                 */
                build: (generated): TotalHistory => ({ ...generated, draw: shrunk(generated.draw), shift: 0n }),
            },
            {
                name: 'total one above',
                enters: ['off by one'],
                /**
                 * States one more than the exact sum.
                 *
                 * @param generated - A drawn history.
                 * @returns The history shifted up by one.
                 */
                build: (generated): TotalHistory => ({ ...generated, draw: shrunk(generated.draw), shift: 1n }),
            },
            {
                name: 'total one below',
                enters: ['off by one'],
                /**
                 * States one less than a non-zero exact sum.
                 *
                 * @param generated - A drawn history.
                 * @returns The history shifted down by one.
                 */
                build: (generated): TotalHistory => ({ ...generated, draw: shrunk(generated.draw), shift: -1n }),
            },
            {
                name: 'unwritable sum',
                enters: ['unwritable sum'],
                /**
                 * Carries one line that sums to 10^30, which no 30-digit total can state.
                 *
                 * @param generated - A drawn history.
                 * @returns The history with that single line.
                 */
                build: (generated): TotalHistory => ({
                    ...generated,
                    draw: {
                        ...generated.draw,
                        lines: [{ description: 'Hire', quantity: 1, unitNet: largestAmount, tax: 1n }],
                    },
                }),
            },
        ],
    },
    resolve: totalPlan,
    model: decisionModel,
    reached: marksOf,
    driver: decodeDriver,
    /**
     * Compares the decision, and the total issue where one is owed.
     *
     * @param _plan - The resolved plan, which the comparison does not need.
     * @param observations - The trace.
     * @param expected - The owed decision.
     * @returns The verdict under the exact total law.
     */
    check: (_plan, observations, expected) => judgeDecision('exact total', observations, expected),
    calibrations: [
        {
            name: 'a wrong total accepted',
            law: 'exact total',
            history: { constructed: 'total one above' },
            /**
             * Claims that a total one above the sum was accepted.
             *
             * @param trace - The clean trace.
             * @param plan - The resolved plan.
             * @returns The corrupted trace.
             */
            corrupt: (trace, plan) => withValue(trace, 'decode', { result: 'accepted', value: plan.input }),
        },
        {
            name: 'a refusal that does not name the total',
            law: 'exact total',
            history: { constructed: 'total one below' },
            /**
             * Claims the anonymous refusal at the root that one combined money predicate gives.
             *
             * @param trace - The clean trace.
             * @returns The corrupted trace.
             */
            corrupt: (trace) =>
                withValue(trace, 'decode', {
                    result: 'refused',
                    tag: 'ParseError',
                    issues: [{ path: [], message: 'Expected InvoiceRevision' }],
                    check: undefined,
                }),
        },
        {
            name: 'the total issue from an unnamed check',
            law: 'exact total',
            history: { constructed: 'total one above' },
            /**
             * Claims the right issue from a check that carries no name.
             *
             * @param trace - The clean trace.
             * @returns The corrupted trace.
             */
            corrupt: (trace) =>
                withValue(trace, 'decode', {
                    result: 'refused',
                    tag: 'ParseError',
                    issues: [{ path: ['totalMinor'], message: totalText }],
                    check: undefined,
                }),
        },
    ],
});

/** A commission shifted from an exact, writable total by `shift`. */
interface CommissionHistory {
    readonly draw: RevisionDraw;
    readonly shift: bigint;
    readonly errors: Errors;
}

/**
 * States the exact total, which the bounded grammar keeps below 10^30, and a commission near it.
 *
 * @param history - The drawn history.
 * @returns The plan and its states.
 */
const commissionPlan = (history: CommissionHistory): DecodePlan => {
    const total = writable(drawnSum(history.draw.lines));
    const commission = writable(total + history.shift);
    return barePlan(
        wireRevision(history.draw, history.draw.lines, total, commission),
        history.errors,
        marksWhere({
            'commission at the total': commission === total && total > 0n,
            'commission one above': commission - total === 1n,
        })
    );
};

oracleProperty<CommissionHistory, Decision, DecodePlan>({
    id: 'invoice-revision/commission-bound',
    law: {
        statement:
            'For every revision with an exact total, decoding accepts it if and only if commissionMinor <= totalMinor, equality allowed, and otherwise refuses it with one issue at commissionMinor whose text is "commissionMinor must not exceed totalMinor", from the check named InvoiceCommission.',
        authority: `${contract}: "commission cannot exceed total". ${owner}: an excess commission is refused by its own named check at commissionMinor in fixed text without amounts.`,
        limits: 'Exact totals stay below 4.4 * 10^29, since each line is bounded to keep the total writable. Identifiers are fixed valid UUIDs.',
    },
    owns: ['packages/contracts/src/invoice.ts#InvoiceRevision'],
    histories: {
        arbitrary: fc.record({
            draw: writableRevision,
            shift: fc.oneof(fc.constantFrom(0n, 1n, -1n), fc.bigInt({ min: -largestAmount, max: largestAmount })),
            errors: errorModes,
        }),
        states: ['commission at the total', 'commission one above'],
        runs,
        fixedSeeds,
        constructed: [
            {
                name: 'commission at the total',
                enters: ['commission at the total'],
                /**
                 * States a commission equal to a non-zero total.
                 *
                 * @param generated - A drawn history.
                 * @returns The history with no shift.
                 */
                build: (generated): CommissionHistory => ({ ...generated, draw: shrunk(generated.draw), shift: 0n }),
            },
            {
                name: 'commission one above',
                enters: ['commission one above'],
                /**
                 * States a commission one above the total.
                 *
                 * @param generated - A drawn history.
                 * @returns The history shifted up by one.
                 */
                build: (generated): CommissionHistory => ({ ...generated, draw: shrunk(generated.draw), shift: 1n }),
            },
        ],
    },
    resolve: commissionPlan,
    model: decisionModel,
    reached: marksOf,
    driver: decodeDriver,
    /**
     * Compares the decision, and the commission issue where one is owed.
     *
     * @param _plan - The resolved plan, which the comparison does not need.
     * @param observations - The trace.
     * @param expected - The owed decision.
     * @returns The verdict under the commission bound law.
     */
    check: (_plan, observations, expected) => judgeDecision('commission bound', observations, expected),
    calibrations: [
        {
            name: 'an excess commission accepted',
            law: 'commission bound',
            history: { constructed: 'commission one above' },
            /**
             * Claims that a commission above the total was accepted.
             *
             * @param trace - The clean trace.
             * @param plan - The resolved plan.
             * @returns The corrupted trace.
             */
            corrupt: (trace, plan) => withValue(trace, 'decode', { result: 'accepted', value: plan.input }),
        },
        {
            name: 'a commission refusal blamed on the total',
            law: 'commission bound',
            history: { constructed: 'commission one above' },
            /**
             * Claims the total issue for a commission fault.
             *
             * @param trace - The clean trace.
             * @returns The corrupted trace.
             */
            corrupt: (trace) =>
                withValue(trace, 'decode', {
                    result: 'refused',
                    tag: 'ParseError',
                    issues: [{ path: ['totalMinor'], message: totalText }],
                    check: 'InvoiceTotal',
                }),
        },
        {
            name: 'the commission issue from an unnamed check',
            law: 'commission bound',
            history: { constructed: 'commission one above' },
            /**
             * Claims the right issue from a check that carries no name.
             *
             * @param trace - The clean trace.
             * @returns The corrupted trace.
             */
            corrupt: (trace) =>
                withValue(trace, 'decode', {
                    result: 'refused',
                    tag: 'ParseError',
                    issues: [{ path: ['commissionMinor'], message: commissionText }],
                    check: undefined,
                }),
        },
    ],
});

/** The amount field whose text a law 3 history replaces. */
type AmountField = 'unitNetMinor' | 'taxMinor' | 'totalMinor' | 'commissionMinor';
/** One amount replaced by candidate text, with the total following the lines whenever the candidate is digits. */
interface AmountHistory {
    readonly draw: RevisionDraw;
    readonly field: AmountField;
    readonly candidate: string | number;
    readonly errors: Errors;
}

const amountEdges = [
    '0',
    '00',
    '01',
    '1',
    '+1',
    '-1',
    ' 1',
    '1 ',
    '1.0',
    '1e3',
    '0x1',
    '\u0661',
    '\uFF19',
    '',
    '9'.repeat(30),
    '9'.repeat(31),
    `1${'0'.repeat(29)}`,
    `1${'0'.repeat(30)}`,
] as const;

/**
 * Reads digit text as an integer so the grammar can keep the total exact; anything else keeps the drawn amount.
 *
 * @param candidate - The candidate amount.
 * @returns Its value when it is ASCII digits only, or undefined.
 */
const digitValue = (candidate: string | number): bigint | undefined =>
    typeof candidate === 'string' && /^[0-9]+$/u.test(candidate) ? BigInt(candidate) : undefined;

/**
 * Counts a line amount candidate in the grammar's sum.
 *
 * @param line - The first drawn line.
 * @param field - The field the candidate replaces.
 * @param value - The candidate's value.
 * @returns The line as the total should count it.
 */
const countedLine = (line: LineDraw, field: AmountField, value: bigint): LineDraw => {
    if (field === 'unitNetMinor') {
        return { ...line, unitNet: value };
    }
    return field === 'taxMinor' ? { ...line, tax: value } : line;
};

/**
 * Places the candidate text in its field, at the top or in the first line.
 *
 * @param revision - The wire revision.
 * @param field - The field to replace.
 * @param candidate - The candidate amount.
 * @returns The revision carrying the candidate.
 */
const withCandidate = (revision: WireRevision, field: AmountField, candidate: string | number): unknown => {
    const [first, ...rest] = revision.lines;
    switch (field) {
        case 'totalMinor':
        case 'commissionMinor':
            return { ...revision, [field]: candidate };
        case 'unitNetMinor':
        case 'taxMinor':
            return { ...revision, lines: [{ ...first, [field]: candidate }, ...rest] };
    }
};

/**
 * Replaces one amount and recomputes the total from the lines, so the law judges the text, not the arithmetic.
 *
 * @param history - The drawn history.
 * @returns The plan and its states.
 */
const amountPlan = (history: AmountHistory): DecodePlan => {
    const value = digitValue(history.candidate);
    const [first, ...rest] = history.draw.lines;
    const counted =
        first === undefined || value === undefined
            ? history.draw.lines
            : [countedLine(first, history.field, value), ...rest];
    const total = writable(drawnSum(counted));
    const revision = wireRevision(history.draw, history.draw.lines, total, history.draw.commission % (total + 1n));
    const text = typeof history.candidate === 'string' ? history.candidate : '';
    return barePlan(
        withCandidate(revision, history.field, history.candidate),
        history.errors,
        marksWhere({
            'thirty digits': /^[0-9]{30}$/u.test(text),
            'thirty-one digits': /^[0-9]{31}$/u.test(text),
            'leading zero': /^0[0-9]/u.test(text),
            'not text': typeof history.candidate !== 'string',
        })
    );
};

oracleProperty<AmountHistory, Decision, DecodePlan>({
    id: 'invoice-revision/canonical-amounts',
    law: {
        statement:
            'For every amount field, decoding accepts only "0" or 1 to 30 ASCII digits without a leading zero; signs, spaces, decimal points, exponents, other digit scripts, empty text and numbers are refused.',
        authority: `${contract}: "Monetary values are canonical nonnegative integer strings of at most 30 digits, never floating-point numbers".`,
        limits: 'Candidates replace one amount at a time, in the first line or at the top. Messages of structural refusals are not compared.',
    },
    owns: ['packages/contracts/src/invoice.ts#InvoiceRevision'],
    histories: {
        arbitrary: fc.record({
            draw: writableRevision,
            field: fc.constantFrom<AmountField>('unitNetMinor', 'taxMinor', 'totalMinor', 'commissionMinor'),
            candidate: fc.oneof(
                fc.constantFrom<string>(...amountEdges),
                fc.string({ unit: fc.constantFrom('0', '1', '9', '+', '-', ' ', '.', 'e'), maxLength: 32 }),
                fc.integer({ min: 0, max: 1000 })
            ),
            errors: errorModes,
        }),
        states: ['thirty digits', 'thirty-one digits', 'leading zero', 'not text'],
        runs,
        fixedSeeds,
        constructed: [
            {
                name: 'thirty digits',
                enters: ['thirty digits'],
                /**
                 * States a 30-digit line tax that keeps the total writable.
                 *
                 * @param generated - A drawn history.
                 * @returns The history with that candidate.
                 */
                build: (generated): AmountHistory => ({
                    ...generated,
                    draw: shrunk(generated.draw),
                    field: 'taxMinor',
                    candidate: `1${'0'.repeat(29)}`,
                }),
            },
            {
                name: 'thirty-one digits',
                enters: ['thirty-one digits'],
                /**
                 * States a 31-digit unit net amount.
                 *
                 * @param generated - A drawn history.
                 * @returns The history with that candidate.
                 */
                build: (generated): AmountHistory => ({
                    ...generated,
                    field: 'unitNetMinor',
                    candidate: `1${'0'.repeat(30)}`,
                }),
            },
            {
                name: 'leading zero',
                enters: ['leading zero'],
                /**
                 * States a total with a leading zero.
                 *
                 * @param generated - A drawn history.
                 * @returns The history with that candidate.
                 */
                build: (generated): AmountHistory => ({ ...generated, field: 'totalMinor', candidate: '01' }),
            },
            {
                name: 'number for text',
                enters: ['not text'],
                /**
                 * States a commission as the number zero.
                 *
                 * @param generated - A drawn history.
                 * @returns The history with that candidate.
                 */
                build: (generated): AmountHistory => ({ ...generated, field: 'commissionMinor', candidate: 0 }),
            },
        ],
    },
    resolve: amountPlan,
    model: decisionModel,
    reached: marksOf,
    driver: decodeDriver,
    /**
     * Compares the decision.
     *
     * @param _plan - The resolved plan, which the comparison does not need.
     * @param observations - The trace.
     * @param expected - The owed decision.
     * @returns The verdict under the canonical amounts law.
     */
    check: (_plan, observations, expected) => judgeDecision('canonical amounts', observations, expected),
    calibrations: [
        {
            name: 'a leading zero accepted',
            law: 'canonical amounts',
            history: { constructed: 'leading zero' },
            /**
             * Claims that a total of "01" was accepted.
             *
             * @param trace - The clean trace.
             * @param plan - The resolved plan.
             * @returns The corrupted trace.
             */
            corrupt: (trace, plan) => withValue(trace, 'decode', { result: 'accepted', value: plan.input }),
        },
    ],
});

/** One limit set to a candidate value: a quantity, the line count, the currency, the revision or a description. */
type LimitEdit =
    | { readonly limit: 'quantity'; readonly value: number }
    | { readonly limit: 'lines'; readonly value: number }
    | { readonly limit: 'currency'; readonly value: string }
    | { readonly limit: 'revision'; readonly value: number }
    | { readonly limit: 'description'; readonly value: string };
/** A valid revision with one limit edited. */
interface LimitHistory {
    readonly draw: RevisionDraw;
    readonly edit: LimitEdit;
    readonly errors: Errors;
}

const descriptionEdges = [
    'Hire',
    '',
    ' Hire',
    'Hire ',
    '\tHire',
    'a'.repeat(200),
    'a'.repeat(201),
    '\u00E9'.repeat(200),
    'e\u0301'.repeat(100),
    'e\u0301'.repeat(101),
    '\u{1F3A4}'.repeat(100),
    '\u{1F3A4}'.repeat(101),
] as const;

const limitEdits: fc.Arbitrary<LimitEdit> = fc.oneof(
    fc.record({
        limit: fc.constant('quantity' as const),
        value: fc.oneof(
            fc.constantFrom(0, 1, 1_000_000, 1_000_001, -1, 1.5, -0),
            fc.integer({ min: -2, max: 1_000_002 })
        ),
    }),
    fc.record({
        limit: fc.constant('lines' as const),
        value: fc.oneof(fc.constantFrom(0, 1, 1000, 1001), fc.integer({ min: 0, max: 1001 })),
    }),
    fc.record({
        limit: fc.constant('currency' as const),
        value: fc.oneof(fc.constantFrom('GBP', 'gbp', 'GB', 'GBPX', 'G1P', '\u00C9UR'), fc.string({ maxLength: 4 })),
    }),
    fc.record({
        limit: fc.constant('revision' as const),
        value: fc.oneof(
            fc.constantFrom(0, 1, Number.MAX_SAFE_INTEGER, 2 ** 53, -1, 1.5),
            fc.integer({ min: -2, max: 2 ** 31 })
        ),
    }),
    fc.record({
        limit: fc.constant('description' as const),
        value: fc.oneof(fc.constantFrom<string>(...descriptionEdges), fc.string({ unit: 'binary', maxLength: 205 })),
    })
);

/**
 * Applies one limit edit to a drawn revision.
 *
 * @param draw - The drawn revision.
 * @param edit - The limit and its candidate value.
 * @returns The edited revision.
 */
const edited = (draw: RevisionDraw, edit: LimitEdit): RevisionDraw => {
    const [first, ...rest] = draw.lines;
    switch (edit.limit) {
        case 'quantity':
            return first === undefined ? draw : { ...draw, lines: [{ ...first, quantity: edit.value }, ...rest] };
        case 'description':
            return first === undefined ? draw : { ...draw, lines: [{ ...first, description: edit.value }, ...rest] };
        case 'lines':
            return { ...draw, lines: cycled(draw.lines, edit.value) };
        case 'currency':
            return { ...draw, currency: edit.value };
        case 'revision':
            return { ...draw, revision: edit.value };
    }
};

/**
 * Names the boundary a limit edit sits on.
 *
 * @param edit - The limit and its candidate value.
 * @returns The states the edit enters.
 */
const limitMarks = (edit: LimitEdit): ReadonlyArray<string> => {
    switch (edit.limit) {
        case 'quantity':
            return marksWhere({
                'largest quantity': edit.value === 1_000_000,
                'quantity past the limit': edit.value === 1_000_001,
            });
        case 'lines':
            return marksWhere({ 'thousand lines': edit.value === 1000, 'line past the limit': edit.value === 1001 });
        case 'currency':
            return marksWhere({ 'lower-case currency': /[a-z]/u.test(edit.value) });
        case 'revision':
            return marksWhere({ 'largest revision': edit.value === Number.MAX_SAFE_INTEGER });
        case 'description':
            return marksWhere({
                'description at 200 units': edit.value.length === 200,
                'astral description': /[\u{10000}-\u{10FFFF}]/u.test(edit.value),
            });
    }
};

/**
 * Edits one limit and states the exact total of the edited lines.
 *
 * @param history - The drawn history.
 * @returns The plan and its states.
 */
const limitPlan = (history: LimitHistory): DecodePlan => {
    const draw = edited(history.draw, history.edit);
    return barePlan(exactRevision(draw, draw.lines), history.errors, limitMarks(history.edit));
};

/**
 * Sets one limit edit on a drawn history.
 *
 * @param generated - A drawn history.
 * @param edit - The edit to set.
 * @returns The history with that edit.
 */
const atLimit = (generated: LimitHistory, edit: LimitEdit): LimitHistory => ({ ...generated, edit });

oracleProperty<LimitHistory, Decision, DecodePlan>({
    id: 'invoice-revision/limits',
    law: {
        statement:
            'For every revision, decoding accepts quantities that are integers from 1 to 1000000, 1 to 1000 lines, a currency of three upper-case ASCII letters, a revision from 1 to Number.MAX_SAFE_INTEGER and trimmed descriptions of 1 to 200 UTF-16 code units, and refuses every value past those bounds.',
        authority: `${contract}: one to 1,000 lines, quantity 1-1,000,000, uppercase three-letter currency, positive revision integer, trimmed description. ${owner}: description length counts UTF-16 code units.`,
        limits: 'One limit is edited at a time, on the first line where it is a line limit. Line amounts stay at or below 10^20, so even 1001 lines keep a writable exact total. Messages of structural refusals are not compared.',
    },
    owns: ['packages/contracts/src/invoice.ts#InvoiceRevision'],
    histories: {
        arbitrary: fc.record({ draw: countableRevision, edit: limitEdits, errors: errorModes }),
        states: [
            'largest quantity',
            'quantity past the limit',
            'thousand lines',
            'line past the limit',
            'lower-case currency',
            'largest revision',
            'description at 200 units',
            'astral description',
        ],
        runs,
        fixedSeeds,
        constructed: [
            {
                name: 'largest quantity',
                enters: ['largest quantity'],
                /**
                 * Sets the first quantity to 1000000.
                 *
                 * @param generated - A drawn history.
                 * @returns The edited history.
                 */
                build: (generated): LimitHistory => atLimit(generated, { limit: 'quantity', value: 1_000_000 }),
            },
            {
                name: 'quantity past the limit',
                enters: ['quantity past the limit'],
                /**
                 * Sets the first quantity to 1000001.
                 *
                 * @param generated - A drawn history.
                 * @returns The edited history.
                 */
                build: (generated): LimitHistory => atLimit(generated, { limit: 'quantity', value: 1_000_001 }),
            },
            {
                name: 'thousand lines',
                enters: ['thousand lines'],
                /**
                 * Repeats lines to exactly 1000, which still sum below 10^30.
                 *
                 * @param generated - A drawn history.
                 * @returns The edited history.
                 */
                build: (generated): LimitHistory => atLimit(generated, { limit: 'lines', value: 1000 }),
            },
            {
                name: 'line past the limit',
                enters: ['line past the limit'],
                /**
                 * Repeats lines to 1001.
                 *
                 * @param generated - A drawn history.
                 * @returns The edited history.
                 */
                build: (generated): LimitHistory => atLimit(generated, { limit: 'lines', value: 1001 }),
            },
            {
                name: 'lower-case currency',
                enters: ['lower-case currency'],
                /**
                 * Writes the currency in lower case.
                 *
                 * @param generated - A drawn history.
                 * @returns The edited history.
                 */
                build: (generated): LimitHistory => atLimit(generated, { limit: 'currency', value: 'gbp' }),
            },
            {
                name: 'largest revision',
                enters: ['largest revision'],
                /**
                 * Sets the revision to the largest safe integer.
                 *
                 * @param generated - A drawn history.
                 * @returns The edited history.
                 */
                build: (generated): LimitHistory =>
                    atLimit(generated, { limit: 'revision', value: Number.MAX_SAFE_INTEGER }),
            },
            {
                name: 'description at 200 units',
                enters: ['description at 200 units'],
                /**
                 * Writes 200 precomposed accented letters, which are 200 code units.
                 *
                 * @param generated - A drawn history.
                 * @returns The edited history.
                 */
                build: (generated): LimitHistory =>
                    atLimit(generated, { limit: 'description', value: '\u00E9'.repeat(200) }),
            },
            {
                name: 'astral description',
                enters: ['astral description'],
                /**
                 * Writes 101 astral emoji: 101 characters, but 202 code units.
                 *
                 * @param generated - A drawn history.
                 * @returns The edited history.
                 */
                build: (generated): LimitHistory =>
                    atLimit(generated, { limit: 'description', value: '\u{1F3A4}'.repeat(101) }),
            },
        ],
    },
    resolve: limitPlan,
    model: decisionModel,
    reached: marksOf,
    driver: decodeDriver,
    /**
     * Compares the decision.
     *
     * @param _plan - The resolved plan, which the comparison does not need.
     * @param observations - The trace.
     * @param expected - The owed decision.
     * @returns The verdict under the limits law.
     */
    check: (_plan, observations, expected) => judgeDecision('limits', observations, expected),
    calibrations: [
        {
            name: 'a thousand-and-one lines accepted',
            law: 'limits',
            history: { constructed: 'line past the limit' },
            /**
             * Claims that 1001 lines were accepted.
             *
             * @param trace - The clean trace.
             * @param plan - The resolved plan.
             * @returns The corrupted trace.
             */
            corrupt: (trace, plan) => withValue(trace, 'decode', { result: 'accepted', value: plan.input }),
        },
        {
            name: 'a 200-unit description refused',
            law: 'limits',
            history: { constructed: 'description at 200 units' },
            /**
             * Claims that a description of exactly 200 code units was refused.
             *
             * @param trace - The clean trace.
             * @returns The corrupted trace.
             */
            corrupt: (trace) =>
                withValue(trace, 'decode', { result: 'refused', tag: 'ParseError', issues: [], check: undefined }),
        },
    ],
});

/** Where a strict-shape history adds an unknown key: nowhere, at the top, or in the first line. */
type ExtraAt = 'none' | 'top' | 'line';
/** A valid revision, possibly with one unknown key, decoded through one wrapper with the caller's options. */
interface ShapeHistory {
    readonly draw: RevisionDraw;
    readonly at: ExtraAt;
    readonly key: string;
    readonly wrapper: Wrapper;
    readonly excess: Excess;
    readonly errors: Errors;
}

/**
 * Adds one own key; a key that names a real field gets a suffix, so it is always unknown. `Object.fromEntries`
 * makes even `__proto__` an own key.
 *
 * @param record - The object to extend.
 * @param key - The unknown key.
 * @returns A copy with the extra key.
 */
const withExtra = (record: object, key: string): Readonly<Record<string, unknown>> =>
    Object.fromEntries([...Object.entries(record), [fieldNames.has(key) ? `${key}_extra` : key, 'extra']]);

/**
 * Places the unknown key, if any.
 *
 * @param revision - The valid wire revision.
 * @param history - The drawn history.
 * @returns The revision as the history decodes it.
 */
const shaped = (revision: WireRevision, history: ShapeHistory): unknown => {
    const [first, ...rest] = revision.lines;
    switch (history.at) {
        case 'none':
            return revision;
        case 'top':
            return withExtra(revision, history.key);
        case 'line':
            return { ...revision, lines: [withExtra(first ?? {}, history.key), ...rest] };
    }
};

/**
 * Builds a strict-shape decoding: the revision is valid except for the extra key.
 *
 * @param history - The drawn history.
 * @returns The plan and its states.
 */
const shapePlan = (history: ShapeHistory): DecodePlan => {
    const extra = history.at !== 'none';
    return {
        input: shaped(exactRevision(history.draw, history.draw.lines), history),
        wrapper: history.wrapper,
        errors: history.errors,
        excess: history.excess,
        marks: marksWhere({
            'top-level extra': history.at === 'top',
            'line extra': history.at === 'line',
            'caller ignores excess': extra && history.excess === 'ignore',
            'caller preserves excess': extra && history.excess === 'preserve',
            'in a draft': extra && history.wrapper === 'draft',
            'in draft input': extra && history.wrapper === 'draft input',
            'in update input': extra && history.wrapper === 'update input',
            'in an issue command': extra && history.wrapper === 'issue command',
        }),
    };
};

/**
 * Sets where the extra key goes and how the revision is decoded.
 *
 * @param generated - A drawn history.
 * @param placement - Where the key goes, the unknown key, the carrying schema and the caller's option.
 * @returns The history.
 */
const extraIn = (
    generated: ShapeHistory,
    placement: Pick<ShapeHistory, 'at' | 'key' | 'wrapper' | 'excess'>
): ShapeHistory => ({
    ...generated,
    at: placement.at,
    key: placement.key,
    wrapper: placement.wrapper,
    excess: placement.excess,
});

oracleProperty<ShapeHistory, Decision, DecodePlan>({
    id: 'invoice-revision/strict-shape',
    law: {
        statement:
            'For every revision, an unknown field at the top level or in any line is refused, also where the revision is nested in InvoiceDraft, the invoiceDraft and invoiceUpdate inputs and an InvoiceCommand issue, whatever onExcessProperty option the caller passes.',
        authority: `${contract}: "unknown fields are rejected"; the revision and each line annotate onExcessProperty "error".`,
        limits: 'One unknown key is added at a time. Wrapper fields other than the revision are always valid.',
    },
    owns: ['packages/contracts/src/invoice.ts#InvoiceRevision'],
    histories: {
        arbitrary: fc.record({
            draw: writableRevision,
            at: fc.constantFrom<ExtraAt>('none', 'top', 'line'),
            key: fc.oneof(
                fc.constantFrom('note', 'Description', 'totalminor', '__proto__', 'constructor', ''),
                fc.string({ maxLength: 8 })
            ),
            wrapper: fc.constantFrom<Wrapper>('bare', 'draft', 'draft input', 'update input', 'issue command'),
            excess: fc.constantFrom<Excess>('default', 'ignore', 'preserve', 'error'),
            errors: errorModes,
        }),
        states: [
            'top-level extra',
            'line extra',
            'caller ignores excess',
            'caller preserves excess',
            'in a draft',
            'in draft input',
            'in update input',
            'in an issue command',
        ],
        runs,
        fixedSeeds,
        constructed: [
            {
                name: 'top-level extra, caller preserves',
                enters: ['top-level extra', 'caller preserves excess'],
                /**
                 * Adds a top-level key under the preserve option.
                 *
                 * @param generated - A drawn history.
                 * @returns The history.
                 */
                build: (generated): ShapeHistory =>
                    extraIn(generated, { at: 'top', key: 'note', wrapper: 'bare', excess: 'preserve' }),
            },
            {
                name: 'line extra in a draft, caller ignores',
                enters: ['line extra', 'in a draft', 'caller ignores excess'],
                /**
                 * Adds a line key inside a draft under the ignore option.
                 *
                 * @param generated - A drawn history.
                 * @returns The history.
                 */
                build: (generated): ShapeHistory =>
                    extraIn(generated, { at: 'line', key: 'note', wrapper: 'draft', excess: 'ignore' }),
            },
            {
                name: 'own __proto__ line key in draft input',
                enters: ['line extra', 'in draft input', 'caller preserves excess'],
                /**
                 * Adds an own `__proto__` key to a line inside the draft action input.
                 *
                 * @param generated - A drawn history.
                 * @returns The history.
                 */
                build: (generated): ShapeHistory =>
                    extraIn(generated, { at: 'line', key: '__proto__', wrapper: 'draft input', excess: 'preserve' }),
            },
            {
                name: 'top-level extra in update input',
                enters: ['top-level extra', 'in update input', 'caller ignores excess'],
                /**
                 * Adds a near-miss field name inside the update action input.
                 *
                 * @param generated - A drawn history.
                 * @returns The history.
                 */
                build: (generated): ShapeHistory =>
                    extraIn(generated, { at: 'top', key: 'totalminor', wrapper: 'update input', excess: 'ignore' }),
            },
            {
                name: 'line extra in an issue command',
                enters: ['line extra', 'in an issue command'],
                /**
                 * Adds a capitalised near-miss line key inside an issue command.
                 *
                 * @param generated - A drawn history.
                 * @returns The history.
                 */
                build: (generated): ShapeHistory =>
                    extraIn(generated, { at: 'line', key: 'Description', wrapper: 'issue command', excess: 'error' }),
            },
        ],
    },
    resolve: shapePlan,
    model: decisionModel,
    reached: marksOf,
    driver: decodeDriver,
    /**
     * Compares the decision.
     *
     * @param _plan - The resolved plan, which the comparison does not need.
     * @param observations - The trace.
     * @param expected - The owed decision.
     * @returns The verdict under the strict shape law.
     */
    check: (_plan, observations, expected) => judgeDecision('strict shape', observations, expected),
    calibrations: [
        {
            name: 'an unknown line field accepted',
            law: 'strict shape',
            history: { constructed: 'line extra in a draft, caller ignores' },
            /**
             * Claims that the draft with an unknown line key was accepted.
             *
             * @param trace - The clean trace.
             * @param plan - The resolved plan.
             * @returns The corrupted trace.
             */
            corrupt: (trace, plan) => withValue(trace, 'decode', { result: 'accepted', value: plan.input }),
        },
    ],
});

/** A valid revision for the round trip. */
interface RoundTripHistory {
    readonly draw: RevisionDraw;
}
/** The valid wire revision a round trip decodes, and the states it enters. */
interface RoundTripPlan {
    readonly input: WireRevision;
    readonly marks: ReadonlyArray<string>;
}
/** The owed values: the decoded value and the encoded value both equal the input. */
interface RoundTrip {
    readonly decoded: WireRevision;
    readonly encoded: WireRevision;
}

/**
 * Tells whether any description leaves ASCII, where normalisation or re-encoding would show.
 *
 * @param lines - Drawn lines.
 * @returns Whether a description has a character past U+007F.
 */
const hasNonAscii = (lines: ReadonlyArray<LineDraw>): boolean => {
    for (const line of lines) {
        if (/[\u0080-\u{10FFFF}]/u.test(line.description)) {
            return true;
        }
    }
    return false;
};

oracleProperty<RoundTripHistory, RoundTrip, RoundTripPlan>({
    id: 'invoice-revision/refuse-never-correct',
    law: {
        statement:
            'For every accepted revision, the decoded value equals the input, so no field is rounded, inferred or corrected, and encoding the decoded value gives the input back.',
        authority: `${contract}: InvoiceRevision "refuses rather than corrects a mismatch"; docs/payments.md: "No field is rounded, inferred or corrected". Decode and encode form a parser and serializer pair.`,
        limits: 'Histories are valid revisions of 1 to 4 lines with fixed identifiers.',
    },
    owns: ['packages/contracts/src/invoice.ts#InvoiceRevision'],
    histories: {
        arbitrary: fc.record({ draw: writableRevision }),
        states: ['several lines', 'non-ASCII description'],
        runs,
        fixedSeeds,
        constructed: [
            {
                name: 'several lines with non-ASCII text',
                enters: ['several lines', 'non-ASCII description'],
                /**
                 * Carries two lines with an accented and an astral description.
                 *
                 * @param generated - A drawn history.
                 * @returns The history.
                 */
                build: (generated): RoundTripHistory => {
                    const [first] = generated.draw.lines;
                    if (first === undefined) {
                        return generated;
                    }
                    const lines = [
                        { ...first, description: 'Caf\u00E9 catering' },
                        { ...first, description: '\u{1F3A4} hire' },
                    ];
                    return { draw: { ...generated.draw, lines } };
                },
            },
        ],
    },
    /**
     * Writes the valid revision with its exact total.
     *
     * @param history - The drawn history.
     * @returns The plan and its states.
     */
    resolve: (history) => ({
        input: exactRevision(history.draw, history.draw.lines),
        marks: marksWhere({
            'several lines': history.draw.lines.length >= 2,
            'non-ASCII description': hasNonAscii(history.draw.lines),
        }),
    }),
    /**
     * Owes the input itself, twice: once decoded and once encoded back.
     *
     * @param plan - The resolved plan.
     * @returns The owed values.
     */
    model: (plan) => ({ decoded: plan.input, encoded: plan.input }),
    /**
     * Reports the plan's states.
     *
     * @param plan - The resolved plan.
     * @returns The states it enters.
     */
    reached: (plan) => plan.marks,
    /**
     * Decodes the revision, then encodes what decoding returned.
     *
     * @param plan - The resolved plan.
     * @param observe - The recorder of public facts.
     */
    driver: async (plan, observe) => {
        try {
            const { InvoiceRevision } = await loadInvoice();
            const decoded = Schema.decodeUnknownEither(InvoiceRevision)(plan.input);
            observe('decode', outcomeOf(decoded));
            if (Either.isRight(decoded)) {
                observe('encode', outcomeOf(Schema.encodeEither(InvoiceRevision)(decoded.right)));
            }
        } catch (error) {
            observe('decode', threw(error));
        }
    },
    /**
     * Compares the decoded value and the encoded value with the input.
     *
     * @param _plan - The resolved plan, which the comparison does not need.
     * @param observations - The trace.
     * @param expected - The owed values.
     * @returns The verdict under the refuse, never correct law.
     */
    check: (_plan, observations, expected) =>
        differs(
            'decode',
            'refuse, never correct',
            outcomeAt(observations, 'decode'),
            { result: 'accepted', value: expected.decoded },
            'decoding refused or changed a valid revision'
        ) ??
        differs(
            'encode',
            'refuse, never correct',
            outcomeAt(observations, 'encode'),
            { result: 'accepted', value: expected.encoded },
            'encoding did not give the input back'
        ) ??
        pass,
    calibrations: [
        {
            name: 'a dropped line',
            law: 'refuse, never correct',
            history: { constructed: 'several lines with non-ASCII text' },
            /**
             * Claims a decoded value that lost its second line.
             *
             * @param trace - The clean trace.
             * @param plan - The resolved plan.
             * @returns The corrupted trace.
             */
            corrupt: (trace, plan) =>
                withValue(trace, 'decode', {
                    result: 'accepted',
                    value: { ...plan.input, lines: plan.input.lines.slice(0, 1) },
                }),
        },
        {
            name: 'an encoding that differs',
            law: 'refuse, never correct',
            history: { constructed: 'several lines with non-ASCII text' },
            /**
             * Claims an encoded value with another currency.
             *
             * @param trace - The clean trace.
             * @param plan - The resolved plan.
             * @returns The corrupted trace.
             */
            corrupt: (trace, plan) =>
                withValue(trace, 'encode', { result: 'accepted', value: { ...plan.input, currency: 'XXX' } }),
        },
    ],
});

/** The part of a revision that a no-throw history replaces with an arbitrary value, or the whole input. */
type Target =
    'whole' | 'invoice' | 'revision' | 'currency' | 'lines' | 'line' | 'quantity' | 'totalMinor' | 'commissionMinor';
/** A revision with one part replaced by an arbitrary value. */
interface ThrowHistory {
    readonly draw: RevisionDraw;
    readonly target: Target;
    readonly value: unknown;
    readonly errors: Errors;
}
/** The owed fact of the no-throw law: decoding returns, and a refusal carries this failure tag. */
interface Returns {
    readonly refusalTag: 'ParseError';
}

/**
 * Replaces the targeted part of a valid revision with the drawn value.
 *
 * @param revision - The valid wire revision.
 * @param history - The drawn history.
 * @returns The input to decode.
 */
const replaced = (revision: WireRevision, history: ThrowHistory): unknown => {
    const [first, ...rest] = revision.lines;
    switch (history.target) {
        case 'whole':
            return history.value;
        case 'lines':
            return { ...revision, lines: history.value };
        case 'line':
            return { ...revision, lines: [history.value, ...rest] };
        case 'quantity':
            return { ...revision, lines: [{ ...first, quantity: history.value }, ...rest] };
        case 'invoice':
        case 'revision':
        case 'currency':
        case 'totalMinor':
        case 'commissionMinor':
            return { ...revision, [history.target]: history.value };
    }
};

oracleProperty<ThrowHistory, Returns, DecodePlan>({
    id: 'invoice-revision/no-throw',
    law: {
        statement:
            'For every input, valid or not, decoding returns a value or a typed ParseError failure and never throws, with default options and with errors "all".',
        authority: `${owner}: decoding returns a value or a typed failure for every input and never throws, with default options and with errors "all".`,
        limits: 'Inputs are data: objects with accessors that throw are outside these histories.',
    },
    owns: ['packages/contracts/src/invoice.ts#InvoiceRevision'],
    histories: {
        arbitrary: fc.record({
            draw: writableRevision,
            target: fc.constantFrom<Target>(
                'whole',
                'invoice',
                'revision',
                'currency',
                'lines',
                'line',
                'quantity',
                'totalMinor',
                'commissionMinor'
            ),
            value: fc.oneof(
                fc.constantFrom<unknown>(null, undefined, true, -0, Number.NaN, Number.POSITIVE_INFINITY, '', 'lines'),
                fc.string({ maxLength: 8 }),
                fc.double(),
                fc.bigInt({ min: -(2n ** 64n), max: 2n ** 64n }),
                fc.anything({ maxDepth: 2 })
            ),
            errors: errorModes,
        }),
        states: ['not a revision', 'one part replaced'],
        runs,
        fixedSeeds,
        constructed: [
            {
                name: 'null input',
                enters: ['not a revision'],
                /**
                 * Decodes `null`.
                 *
                 * @param generated - A drawn history.
                 * @returns The history.
                 */
                build: (generated): ThrowHistory => ({ ...generated, target: 'whole', value: null }),
            },
            {
                name: 'lines as text',
                enters: ['one part replaced'],
                /**
                 * Replaces the line list with text.
                 *
                 * @param generated - A drawn history.
                 * @returns The history.
                 */
                build: (generated): ThrowHistory => ({ ...generated, target: 'lines', value: 'lines' }),
            },
        ],
    },
    /**
     * Replaces one part and decodes the result bare.
     *
     * @param history - The drawn history.
     * @returns The plan and its states.
     */
    resolve: (history) =>
        barePlan(
            replaced(exactRevision(history.draw, history.draw.lines), history),
            history.errors,
            marksWhere({
                'not a revision': history.target === 'whole',
                'one part replaced': history.target !== 'whole',
            })
        ),
    /**
     * Owes a return for every input, and the `ParseError` tag on every refusal.
     *
     * @returns The owed fact.
     */
    model: () => ({ refusalTag: 'ParseError' }),
    reached: marksOf,
    driver: decodeDriver,
    /**
     * Rejects a throw, a missing outcome and a refusal that is not a `ParseError`.
     *
     * @param _plan - The resolved plan, which the comparison does not need.
     * @param observations - The trace.
     * @param expected - The owed fact.
     * @returns The verdict under the no-throw law.
     */
    check: (_plan, observations, expected) => {
        const observed = outcomeAt(observations, 'decode');
        if (observed === undefined || observed.result === 'threw') {
            return violation('decode', 'decoding threw or returned nothing', 'no throw', {
                actual: observed,
                expected: 'a returned Either',
            });
        }
        return observed.result === 'refused'
            ? (differs('decode', 'no throw', observed.tag, expected.refusalTag, 'the refusal is not a ParseError') ??
                  pass)
            : pass;
    },
    calibrations: [
        {
            name: 'a thrown decode',
            law: 'no throw',
            history: { constructed: 'null input' },
            /**
             * Claims that decoding `null` threw.
             *
             * @param trace - The clean trace.
             * @returns The corrupted trace.
             */
            corrupt: (trace) => withValue(trace, 'decode', { result: 'threw', message: 'Cannot read properties' }),
        },
        {
            name: 'an untyped refusal',
            law: 'no throw',
            history: { constructed: 'lines as text' },
            /**
             * Claims a refusal whose failure is a plain error.
             *
             * @param trace - The clean trace.
             * @returns The corrupted trace.
             */
            corrupt: (trace) =>
                withValue(trace, 'decode', { result: 'refused', tag: 'Error', issues: [], check: undefined }),
        },
    ],
});

/** A line list past the limit, built by repeating drawn lines. */
interface CountHistory {
    readonly draw: RevisionDraw;
    readonly count: number;
    readonly errors: Errors;
}
/** The owed facts of the count law: the owed decision, the count check's name, and no line read. */
interface CountFirst {
    readonly decision: Decision;
    readonly check: 'InvoiceLineCount';
    readonly reads: 0;
}

/**
 * Counts every index read of the line list; `length` and symbol keys are not lines.
 *
 * @param reads - The shared counter.
 * @returns The list's proxy handler.
 */
const listReads = (reads: Reads): ProxyHandler<Array<unknown>> => ({
    /**
     * Counts a read of one element.
     *
     * @param target - The real list.
     * @param key - The property read.
     * @param receiver - The proxy.
     * @returns The real value.
     */
    get: (target, key, receiver) => {
        if (typeof key === 'string' && /^[0-9]+$/u.test(key)) {
            reads.count += 1;
        }
        return Reflect.get(target, key, receiver) as unknown;
    },
});

/**
 * Counts every way decoding can inspect a line object.
 *
 * @param reads - The shared counter.
 * @returns The line's proxy handler.
 */
const lineReads = (reads: Reads): ProxyHandler<object> => ({
    /**
     * Counts a property read.
     *
     * @param target - The real line.
     * @param key - The property read.
     * @param receiver - The proxy.
     * @returns The real value.
     */
    get: (target, key, receiver) => {
        reads.count += 1;
        return Reflect.get(target, key, receiver) as unknown;
    },
    /**
     * Counts a key test.
     *
     * @param target - The real line.
     * @param key - The key tested.
     * @returns Whether the line has the key.
     */
    has: (target, key) => {
        reads.count += 1;
        return Reflect.has(target, key);
    },
    /**
     * Counts a key listing.
     *
     * @param target - The real line.
     * @returns The line's own keys.
     */
    ownKeys: (target) => {
        reads.count += 1;
        return Reflect.ownKeys(target);
    },
    /**
     * Counts a descriptor read, which an own-key test makes.
     *
     * @param target - The real line.
     * @param key - The key described.
     * @returns The real descriptor.
     */
    getOwnPropertyDescriptor: (target, key) => {
        reads.count += 1;
        return Reflect.getOwnPropertyDescriptor(target, key);
    },
});

/**
 * Wraps the line list and every line in counting proxies.
 *
 * @param revision - The wire revision.
 * @param reads - The shared counter.
 * @returns The revision whose lines count their reads.
 */
const counted = (revision: WireRevision, reads: Reads): WireRevision => {
    const lines: Array<unknown> = [];
    for (const line of revision.lines) {
        lines.push(new Proxy(line, lineReads(reads)));
    }
    return { ...revision, lines: new Proxy(lines, listReads(reads)) as ReadonlyArray<WireLine> };
};

oracleProperty<CountHistory, CountFirst, RoundTripPlan & { readonly errors: Errors }>({
    id: 'invoice-revision/line-count-first',
    law: {
        statement:
            'For every revision of more than 1000 lines, decoding refuses it from the check named InvoiceLineCount without reading any element of the line list or any field of a line.',
        authority: `${owner}: the line count is checked before any line is decoded, so refusing an over-long list costs no line decodes. ${contract}: the count check is named InvoiceLineCount.`,
        limits: 'Reads are counted through proxies on the list and on each line; work inside Effect that touches neither is not counted.',
    },
    owns: ['packages/contracts/src/invoice.ts#InvoiceRevision'],
    histories: {
        arbitrary: fc.record({
            draw: writableRevision,
            count: fc.integer({ min: 1001, max: 3000 }),
            errors: errorModes,
        }),
        states: ['one past the limit', 'twice the limit or more'],
        runs,
        fixedSeeds,
        constructed: [
            {
                name: 'one line past the limit',
                enters: ['one past the limit'],
                /**
                 * Repeats lines to 1001.
                 *
                 * @param generated - A drawn history.
                 * @returns The history.
                 */
                build: (generated): CountHistory => ({ ...generated, count: 1001 }),
            },
            {
                name: 'twice the limit',
                enters: ['twice the limit or more'],
                /**
                 * Repeats lines to 2000.
                 *
                 * @param generated - A drawn history.
                 * @returns The history.
                 */
                build: (generated): CountHistory => ({ ...generated, count: 2000 }),
            },
        ],
    },
    /**
     * Repeats the drawn lines to the count and states their exact total.
     *
     * @param history - The drawn history.
     * @returns The plan and its states.
     */
    resolve: (history) => {
        const lines = cycled(history.draw.lines, history.count);
        return {
            input: exactRevision(history.draw, lines),
            errors: history.errors,
            marks: marksWhere({
                'one past the limit': history.count === 1001,
                'twice the limit or more': history.count >= 2000,
            }),
        };
    },
    /**
     * Owes the shared model's decision, a refusal from the count check, and no read at all.
     *
     * @param plan - The resolved plan.
     * @returns The owed facts.
     */
    model: (plan) => ({ decision: decide(plan.input), check: 'InvoiceLineCount', reads: 0 }),
    /**
     * Reports the plan's states.
     *
     * @param plan - The resolved plan.
     * @returns The states it enters.
     */
    reached: (plan) => plan.marks,
    /**
     * Decodes the counted revision, then records how many reads decoding made.
     *
     * @param plan - The resolved plan.
     * @param observe - The recorder of public facts.
     */
    driver: async (plan, observe) => {
        const reads: Reads = { count: 0 };
        const input = counted(plan.input, reads);
        observe('decode', await decodeOutcome(barePlan(input, plan.errors, plan.marks)));
        observe('line reads', reads.count);
    },
    /**
     * Compares the decision, then the read count.
     *
     * @param _plan - The resolved plan, which the comparison does not need.
     * @param observations - The trace.
     * @param expected - The owed facts.
     * @returns The verdict under the line count first law.
     */
    check: (_plan, observations, expected) =>
        differs(
            'decode',
            'line count first',
            outcomeAt(observations, 'decode')?.result,
            expected.decision.verdict,
            'an over-long line list was not refused'
        ) ??
        differs(
            'decode',
            'line count first',
            decodeCheck(observations),
            expected.check,
            'the over-long line list was not refused by the count check'
        ) ??
        differs(
            'line reads',
            'line count first',
            valueAt(observations, 'line reads'),
            expected.reads,
            'lines were read before the count refused them'
        ) ??
        pass,
    calibrations: [
        {
            name: 'lines decoded before the count',
            law: 'line count first',
            history: { constructed: 'one line past the limit' },
            /**
             * Claims that every line was read once before the refusal.
             *
             * @param trace - The clean trace.
             * @param plan - The resolved plan.
             * @returns The corrupted trace.
             */
            corrupt: (trace, plan) => withValue(trace, 'line reads', plan.input.lines.length),
        },
        {
            name: 'the count refused by an unnamed check',
            law: 'line count first',
            history: { constructed: 'twice the limit' },
            /**
             * Claims the count issue from a check that carries no name.
             *
             * @param trace - The clean trace.
             * @returns The corrupted trace.
             */
            corrupt: (trace) =>
                withValue(trace, 'decode', {
                    result: 'refused',
                    tag: 'ParseError',
                    issues: [{ path: ['lines'], message: 'lines must hold 1 to 1000 items' }],
                    check: undefined,
                }),
        },
    ],
});
