/**
 * @file packages/contracts/src/invoice.ts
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

import { type Cause, Context, Data, type Effect, Schema } from 'effect';
import { define, RateLimits } from './action.ts';
import { SubjectId } from './ids.ts';
import { UuidV7 } from './storage.ts';

const strict = { parseOptions: { onExcessProperty: 'error' } } as const;
const amount = Schema.String.pipe(Schema.pattern(/^(0|[1-9][0-9]{0,29})$/));
const text = Schema.NonEmptyTrimmedString.pipe(Schema.maxLength(200));
const line = Schema.Struct({
    description: text,
    quantity: Schema.Int.pipe(Schema.between(1, 1_000_000)),
    unitNetMinor: amount,
    taxMinor: amount,
}).annotations(strict);
const lineCount = Schema.declare(
    /**
     * Bound decoding work by the documented line limit: only the array's length is read here, so a list past the
     * limit is refused before any line is decoded. The element schema composed after this guard checks every line.
     * The parameter takes its type from `Schema.declare`, which hands the guard raw input.
     *
     * @param input - The raw `lines` value.
     * @returns Whether it is an array of 1 to 1000 entries.
     */
    (input): input is ReadonlyArray<typeof line.Encoded> =>
        Array.isArray(input) && input.length >= 1 && input.length <= 1000,
    {
        identifier: 'InvoiceLineCount',
        /**
         * Fixed text: the refusal never repeats the submitted list, which could be large or carry amounts.
         *
         * @returns The refusal message.
         */
        message: () => 'lines must hold 1 to 1000 items',
    }
);

/**
 * A revision's tax-inclusive total uses exact minor-unit integers; tax calculation belongs to accounting. Amounts
 * are unsigned decimal strings of at most 30 digits without leading zeros, quantities are integers from 1 to
 * 1000000, a revision has 1 to 1000 lines, `currency` is three upper-case letters, descriptions are trimmed text of 1
 * to 200 UTF-16 code units, and unknown fields are rejected. The line count is checked, by the check named
 * `InvoiceLineCount`, before any line is decoded.
 * Decoding checks with `BigInt` that `totalMinor` equals the sum of each line's `quantity * unitNetMinor + taxMinor`
 * and then that `commissionMinor` does not exceed it, and refuses rather than corrects a mismatch: a wrong total fails
 * the `InvoiceTotal` check at `totalMinor` with `totalMinor must equal the exact line sum`, an excess commission fails
 * the `InvoiceCommission` check at `commissionMinor` with `commissionMinor must not exceed totalMinor`, and neither
 * message carries an amount. The check names appear in the failure's tree output and on its issues' schemas. Lines whose exact sum needs
 * more than 30 digits have no writable total and are refused. Identifiers accept any UUID, not only UUIDv7, so
 * existing provider references stay valid.
 *
 * @since 0.0.1
 * @example
 * const revision = yield* Schema.decodeUnknown(InvoiceRevision)({ invoice, revision: 1, supplier, customer, currency: 'GBP', lines: [{ description: 'Hire', quantity: 2, unitNetMinor: '500', taxMinor: '200' }], totalMinor: '1200', commissionMinor: '0' });
 */
export const InvoiceRevision = Schema.Struct({
    invoice: Schema.UUID,
    revision: Schema.Int.pipe(Schema.between(1, Number.MAX_SAFE_INTEGER)),
    supplier: Schema.UUID,
    customer: Schema.UUID,
    currency: Schema.String.pipe(Schema.pattern(/^[A-Z]{3}$/)),
    lines: Schema.compose(lineCount, Schema.Array(line).pipe(Schema.minItems(1), Schema.maxItems(1000))),
    totalMinor: amount,
    commissionMinor: amount,
})
    .annotations(strict)
    .pipe(
        Schema.filter(
            /**
             * Reject an inconsistent snapshot rather than correct a monetary amount behind the approver's back, and
             * name the field so a caller knows which amount to fix.
             *
             * @param value - The structurally decoded revision.
             * @returns True when the stated total equals the exact line sum, otherwise the issue at `totalMinor`.
             */
            (value) =>
                value.totalMinor ===
                    value.lines
                        .reduce(
                            /**
                             * Tax is the complete line tax, not a per-unit rate; never round through a JavaScript number.
                             *
                             * @param total - The exact running total of the lines already added.
                             * @param entry - The next invoice line.
                             * @returns The running total plus this line's net amount and its tax.
                             */
                            (total, entry) =>
                                total + BigInt(entry.quantity) * BigInt(entry.unitNetMinor) + BigInt(entry.taxMinor),
                            0n
                        )
                        .toString() || { path: ['totalMinor'], message: 'totalMinor must equal the exact line sum' },
            { identifier: 'InvoiceTotal' }
        ),
        Schema.filter(
            /**
             * Judge the commission only against a total already proven exact, and name the field at fault.
             *
             * @param value - A revision whose total equals its line sum.
             * @returns True when the commission does not exceed the total, otherwise the issue at `commissionMinor`.
             */
            (value) =>
                BigInt(value.commissionMinor) <= BigInt(value.totalMinor) || {
                    path: ['commissionMinor'],
                    message: 'commissionMinor must not exceed totalMinor',
                },
            { identifier: 'InvoiceCommission' }
        )
    );
/**
 * A decoded invoice revision whose total and commission were checked exactly.
 *
 * @since 0.0.1
 * @example
 * const snapshot: InvoiceRevision = yield* Schema.decodeUnknown(InvoiceRevision)(input);
 */
export type InvoiceRevision = typeof InvoiceRevision.Type;

/**
 * A provider reference maps back to a canonical invoice/revision; it never becomes the invoice's identity.
 * `connection` names the merchant connection, and `reference` is the provider's trimmed text of 1 to 200 UTF-16
 * code units.
 *
 * @since 0.0.1
 * @example
 * const mapping = yield* Schema.decodeUnknown(InvoiceMapping)({ connection, invoice, revision: 1, reference: 'INV-1' });
 */
export const InvoiceMapping = Schema.Struct({
    connection: Schema.UUID,
    invoice: Schema.UUID,
    revision: Schema.Int.pipe(Schema.between(1, Number.MAX_SAFE_INTEGER)),
    reference: text,
}).annotations(strict);
/**
 * A decoded link from one canonical invoice revision to its provider reference.
 *
 * @since 0.0.1
 * @example
 * const mapping: InvoiceMapping = issued.mapping;
 */
export type InvoiceMapping = typeof InvoiceMapping.Type;

/**
 * Read-back projection; no credentials, customer contact fields or provider SDK objects cross this port. Amounts are
 * minor-unit decimal strings, and `state` is `open`, `paid`, `partially-refunded` or `refunded`.
 *
 * @since 0.0.1
 * @example
 * const invoice: ProviderInvoice = yield* provider.execute({ operation: 'read', mapping });
 */
export interface ProviderInvoice {
    readonly mapping: InvoiceMapping;
    readonly state: 'open' | 'paid' | 'partially-refunded' | 'refunded';
    readonly totalMinor: string;
    readonly refundedMinor: string;
    readonly commissionMinor: string;
    readonly refundedCommissionMinor: string;
}

/** Bounded diagnostic only; provider responses and rejected financial inputs must not enter error telemetry. */
interface InvoiceProviderFailureFields {
    readonly reason: 'invalid' | 'unsupported' | 'unavailable' | 'not-found' | 'conflict';
}
/** Keep the exact public error constructor free of vendor open generics. */
const failureBase: new (fields: InvoiceProviderFailureFields) => Cause.YieldableError &
    InvoiceProviderFailureFields & {
        readonly _tag: 'InvoiceProviderFailure';
    } = Data.TaggedError('InvoiceProviderFailure');
/**
 * A failed capability, state or availability check never implies that money moved. `reason` is `invalid`,
 * `unsupported`, `unavailable`, `not-found` or `conflict`; no provider response or rejected input is kept.
 *
 * @since 0.0.1
 * @example
 * const failure = new InvoiceProviderFailure({ reason: 'unavailable' });
 */
export class InvoiceProviderFailure extends failureBase {}

/**
 * Canonical provider commands; fresh authorization, approval and online gating belong to the common action runtime.
 * `issue` carries a full revision and a `card` or `bank-transfer` method, `read` only a mapping, and `refund` a
 * mapping and a minor-unit amount. `issue` and `refund` carry a UUID `key` for replay; unknown fields are rejected.
 *
 * @since 0.0.1
 * @example
 * const refund = yield* Schema.decodeUnknown(InvoiceCommand)({ operation: 'refund', mapping, key, amountMinor: '500' });
 */
export const InvoiceCommand = Schema.Union(
    Schema.Struct({
        operation: Schema.Literal('issue'),
        connection: Schema.UUID,
        key: Schema.UUID,
        method: Schema.Literal('card', 'bank-transfer'),
        invoice: InvoiceRevision,
    }).annotations(strict),
    Schema.Struct({ operation: Schema.Literal('read'), mapping: InvoiceMapping }).annotations(strict),
    Schema.Struct({
        operation: Schema.Literal('refund'),
        mapping: InvoiceMapping,
        key: Schema.UUID,
        amountMinor: amount,
    }).annotations(strict)
);
/**
 * One decoded provider command, discriminated by `operation`.
 *
 * @since 0.0.1
 * @example
 * const read: InvoiceCommand = { operation: 'read', mapping };
 */
export type InvoiceCommand = typeof InvoiceCommand.Type;

/**
 * Provider-neutral invoice boundary; implementation must validate commands and preserve historical mappings.
 * The port itself performs no authorization, approval or online gating.
 *
 * @since 0.0.1
 * @example
 * const invoice = yield* (yield* InvoiceProvider).execute({ operation: 'read', mapping });
 */
export class InvoiceProvider extends Context.Tag('@eventiva/contracts/InvoiceProvider')<
    InvoiceProvider,
    {
        /** Issue, read back or refund without accepting payment credentials; failures are bounded and explicit. */
        readonly execute: (command: InvoiceCommand) => Effect.Effect<ProviderInvoice, InvoiceProviderFailure>;
    }
>() {}

/**
 * Optional internal preparation only; enabling this flag grants neither invoice issue nor merchant authority.
 * It is off by default, and every invoice draft action declares it.
 *
 * @since 0.0.1
 * @example
 * const enabled = (yield* (yield* Flags).evaluate(invoiceDraftFlag)).value;
 */
export const invoiceDraftFlag = {
    key: 'accounting.f11-accounting',
    owner: 'accounting',
    description: 'Enable private online invoice draft preparation.',
    safeDefault: false,
};

/**
 * Fixed refusal categories never retain amounts, parties, descriptions or storage diagnostics. `reason` is
 * `invalid`, `limit`, `not-found`, `reference`, `conflict`, `denied` or `unavailable`.
 *
 * @since 0.0.1
 * @example
 * const failure = new InvoiceDraftFailure({ reason: 'conflict' });
 */
export class InvoiceDraftFailure extends Schema.TaggedError<InvoiceDraftFailure>()('InvoiceDraftFailure', {
    reason: Schema.Literal('invalid', 'limit', 'not-found', 'reference', 'conflict', 'denied', 'unavailable'),
}) {}

/**
 * Internal draft projection; this is not an issued invoice, legal snapshot, number or payment state. `id` is a
 * UUIDv7, `revision` runs from 1 to 2147483647, and `snapshot` is the complete canonical `InvoiceRevision`.
 *
 * @since 0.0.1
 * @example
 * const draft = yield* Schema.decodeUnknown(InvoiceDraft)(output);
 */
export const InvoiceDraft = Schema.Struct({
    id: UuidV7,
    revision: Schema.Int.pipe(Schema.between(1, 2147483647)),
    state: Schema.Literal('draft'),
    createdBy: SubjectId,
    owner: SubjectId,
    snapshot: InvoiceRevision,
}).annotations(strict);
/**
 * A decoded preparation draft as the invoice draft actions return it.
 *
 * @since 0.0.1
 * @example
 * const next: InvoiceDraft['revision'] = draft.revision + 1;
 */
export type InvoiceDraft = typeof InvoiceDraft.Type;

const draftCommon = {
    version: 1,
    sensitive: true,
    offline: 'online-only',
    flag: invoiceDraftFlag.key,
    error: InvoiceDraftFailure,
} as const;
const draftWrite = {
    ...draftCommon,
    permission: 'accounting.invoice.write',
    sideEffect: 'write',
    rateLimit: RateLimits.write,
} as const;
const draftRead = {
    ...draftCommon,
    permission: 'accounting.read',
    sideEffect: 'read',
    rateLimit: RateLimits.read,
} as const;

/**
 * Persist revision one of an explicit canonical preparation snapshot; it never issues an invoice. Like every draft
 * action it is sensitive, online-only, version 1 and gated by `invoiceDraftFlag`. The input is only `snapshot`;
 * the runtime also requires a UUIDv7 `snapshot.invoice` and `snapshot.revision` 1.
 *
 * @since 0.0.1
 * @access accounting.invoice.write
 * @example
 * const draft = yield* host.invoke(invoiceDraft.name, { snapshot }, { idempotencyKey: 'draft-v1' });
 */
export const invoiceDraft = define('accounting.invoice.draft', {
    ...draftWrite,
    description: 'Persist revision one of an explicit canonical preparation snapshot, never issue an invoice.',
    input: Schema.Struct({ snapshot: InvoiceRevision }).annotations(strict),
    output: InvoiceDraft,
});
/**
 * Replace a draft with its exact next revision, preserving invoice and party identities. `expectedRevision`, from 1
 * to 2147483646, is the draft's current revision, and the whole `snapshot` replaces the stored one.
 *
 * @since 0.0.1
 * @access accounting.invoice.write
 * @example
 * const revised = yield* host.invoke(invoiceUpdate.name, { expectedRevision: 1, snapshot }, { idempotencyKey: 'draft-v2' });
 */
export const invoiceUpdate = define('accounting.invoice.update', {
    ...draftWrite,
    description: 'Replace a draft with its exact next revision, preserving invoice and party identities.',
    input: Schema.Struct({
        expectedRevision: Schema.Int.pipe(Schema.between(1, 2147483646)),
        snapshot: InvoiceRevision,
    }).annotations(strict),
    output: InvoiceDraft,
});
/**
 * Read one currently authorized tenant preparation draft by its UUIDv7 `id`, not provider state.
 *
 * @since 0.0.1
 * @access accounting.read
 * @example
 * const current = yield* host.invoke(invoiceGet.name, { id });
 */
export const invoiceGet = define('accounting.invoice.get', {
    ...draftRead,
    description: 'Read one currently authorized tenant preparation draft, not provider state.',
    input: Schema.Struct({ id: UuidV7 }).annotations(strict),
    output: InvoiceDraft,
});
/**
 * Read an exclusive ID-ordered draft page. `after` is the last id already seen, and `limit` runs from 1 to 100;
 * the runtime defaults it to 50 and returns the page's last id as `after` when the page is not empty.
 *
 * @since 0.0.1
 * @access accounting.read
 * @example
 * const page = yield* host.invoke(invoiceList.name, { limit: 25 });
 */
export const invoiceList = define('accounting.invoice.list', {
    ...draftRead,
    description: 'Read an exclusive ID-ordered draft page, default 50 and maximum 100.',
    input: Schema.Struct({
        after: Schema.optionalWith(UuidV7, { exact: true }),
        limit: Schema.optionalWith(Schema.Int.pipe(Schema.between(1, 100)), { exact: true }),
    }).annotations(strict),
    output: Schema.Struct({
        items: Schema.Array(InvoiceDraft),
        after: Schema.optionalWith(UuidV7, { exact: true }),
    }).annotations(strict),
});
/**
 * The four invoice draft specifications in canonical order, for module registration and definition checks.
 *
 * @since 0.0.1
 * @example
 * yield* validateDefinitions(invoiceDraftActions);
 */
export const invoiceDraftActions = [invoiceDraft, invoiceUpdate, invoiceGet, invoiceList];
