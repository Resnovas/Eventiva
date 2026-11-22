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
import { define } from './action.ts';
import { SubjectId } from './ids.ts';
import { UuidV7 } from './storage.ts';

const strict = { parseOptions: { onExcessProperty: 'error' } } as const;
const amount = Schema.String.pipe(Schema.pattern(/^(0|[1-9][0-9]{0,29})$/));
const text = Schema.NonEmptyTrimmedString.pipe(Schema.maxLength(200));

/**
 * Schema for an immutable invoice revision whose tax-inclusive total uses exact minor-unit integers; tax calculation belongs to accounting.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { InvoiceRevision } from '@eventiva/contracts/invoice';
 * const decodeRevision = Schema.decodeUnknownSync(InvoiceRevision);
 */
export const InvoiceRevision = Schema.Struct({
    invoice: Schema.UUID,
    revision: Schema.Int.pipe(Schema.between(1, Number.MAX_SAFE_INTEGER)),
    supplier: Schema.UUID,
    customer: Schema.UUID,
    currency: Schema.String.pipe(Schema.pattern(/^[A-Z]{3}$/)),
    lines: Schema.Array(
        Schema.Struct({
            description: text,
            quantity: Schema.Int.pipe(Schema.between(1, 1_000_000)),
            unitNetMinor: amount,
            taxMinor: amount,
        }).annotations(strict)
    ).pipe(Schema.minItems(1), Schema.maxItems(1000)),
    totalMinor: amount,
    commissionMinor: amount,
})
    .annotations(strict)
    .pipe(
        Schema.filter(
            /**
             * Reject inconsistent snapshots rather than recalculating or correcting a monetary amount behind the approver's back.
             *
             * @param value - Decoded invoice revision candidate whose line totals and commission are checked with exact `BigInt` math.
             * @returns `true` when `totalMinor` equals the exact sum of line net-plus-tax totals and `commissionMinor <= totalMinor`.
             */
            (value) =>
                value.totalMinor ===
                    value.lines
                        .reduce(
                            /**
                             * Accumulate exact minor-unit line totals without rounding through JavaScript numbers; `taxMinor` is the complete line tax.
                             *
                             * @param total - Running minor-unit sum across preceding invoice lines.
                             * @param line - Current line item supplying quantity, unit net minor units, and total line tax minor units.
                             * @returns Updated running `BigInt` total in minor currency units.
                             */
                            (total, line) =>
                                total + BigInt(line.quantity) * BigInt(line.unitNetMinor) + BigInt(line.taxMinor),
                            0n
                        )
                        .toString() && BigInt(value.commissionMinor) <= BigInt(value.totalMinor)
        )
    );
/**
 * Validated invoice revision snapshot with exact minor-unit totals verified by `BigInt` arithmetic.
 *
 * @since 0.0.1
 * @example
 * import type { InvoiceRevision } from '@eventiva/contracts/invoice';
 * const currencyOf = (revision: InvoiceRevision) => revision.currency;
 */
export type InvoiceRevision = typeof InvoiceRevision.Type;

/**
 * Schema mapping an external provider reference back to a canonical invoice and revision without turning the reference into the invoice's identity.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { InvoiceMapping } from '@eventiva/contracts/invoice';
 * const decodeMapping = Schema.decodeUnknownSync(InvoiceMapping);
 */
export const InvoiceMapping = Schema.Struct({
    connection: Schema.UUID,
    invoice: Schema.UUID,
    revision: Schema.Int.pipe(Schema.between(1, Number.MAX_SAFE_INTEGER)),
    reference: text,
}).annotations(strict);
/**
 * Decoded correlation record linking a provider connection reference to an invoice UUID and revision.
 *
 * @since 0.0.1
 * @example
 * import type { InvoiceMapping } from '@eventiva/contracts/invoice';
 * const externalRef = (mapping: InvoiceMapping) => mapping.reference;
 */
export type InvoiceMapping = typeof InvoiceMapping.Type;

/**
 * Read-back projection returned by `InvoiceProvider`; no credentials, customer contact fields, or provider SDK objects cross this port.
 *
 * @since 0.0.1
 * @example
 * import type { ProviderInvoice } from '@eventiva/contracts/invoice';
 * const isPaid = (invoice: ProviderInvoice) => invoice.state === 'paid';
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
 * Bounded invoice provider error; a failed capability, state, or availability check never implies that money moved.
 *
 * @since 0.0.1
 * @example
 * import { InvoiceProviderFailure } from '@eventiva/contracts/invoice';
 * const unavailable = new InvoiceProviderFailure({ reason: 'unavailable' });
 */
export class InvoiceProviderFailure extends failureBase {}

/**
 * Schema union of canonical `InvoiceProvider` commands (`issue`, `read`, `refund`); fresh authorization, approval, and online gating belong to the action runtime.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { InvoiceCommand } from '@eventiva/contracts/invoice';
 * const decodeCommand = Schema.decodeUnknownSync(InvoiceCommand);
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
 * Discriminated union of issue, read, and refund commands accepted by `InvoiceProvider.execute`.
 *
 * @since 0.0.1
 * @example
 * import type { InvoiceCommand } from '@eventiva/contracts/invoice';
 * const operationOf = (command: InvoiceCommand) => command.operation;
 */
export type InvoiceCommand = typeof InvoiceCommand.Type;

/**
 * Provider-neutral invoice integration port; implementations must validate commands and preserve historical invoice mappings.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { InvoiceProvider } from '@eventiva/contracts/invoice';
 * const execute = Effect.flatMap(InvoiceProvider, (provider) => provider.execute(command));
 */
export class InvoiceProvider extends Context.Tag('@eventiva/contracts/InvoiceProvider')<
    InvoiceProvider,
    {
        /** Issue, read back or refund without accepting payment credentials; failures are bounded and explicit. */
        readonly execute: (command: InvoiceCommand) => Effect.Effect<ProviderInvoice, InvoiceProviderFailure>;
    }
>() {}

/**
 * Feature flag descriptor for private online invoice draft preparation; enabling it grants neither invoice issue nor merchant authority.
 *
 * @since 0.0.1
 * @example
 * import { invoiceDraftFlag } from '@eventiva/contracts/invoice';
 * const flagKey = invoiceDraftFlag.key;
 */
export const invoiceDraftFlag = {
    key: 'accounting.f11-accounting',
    owner: 'accounting',
    description: 'Enable private online invoice draft preparation.',
    safeDefault: false,
};

/**
 * Fixed refusal categories for invoice draft actions omitting amounts, parties, descriptions, and storage diagnostics.
 *
 * @since 0.0.1
 * @example
 * import { InvoiceDraftFailure } from '@eventiva/contracts/invoice';
 * const conflict = new InvoiceDraftFailure({ reason: 'conflict' });
 */
export class InvoiceDraftFailure extends Schema.TaggedError<InvoiceDraftFailure>()('InvoiceDraftFailure', {
    reason: Schema.Literal('invalid', 'limit', 'not-found', 'reference', 'conflict', 'denied', 'unavailable'),
}) {}

/**
 * Schema for an internal invoice draft projection; this is not an issued invoice, legal snapshot, sequential number, or payment state.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { InvoiceDraft } from '@eventiva/contracts/invoice';
 * const decodeDraft = Schema.decodeUnknownSync(InvoiceDraft);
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
 * Decoded tenant-private invoice preparation draft record.
 *
 * @since 0.0.1
 * @example
 * import type { InvoiceDraft } from '@eventiva/contracts/invoice';
 * const totalOf = (draft: InvoiceDraft) => draft.snapshot.totalMinor;
 */
export type InvoiceDraft = typeof InvoiceDraft.Type;

const draftCommon = {
    version: 1,
    sensitive: true,
    offline: 'online-only',
    flag: invoiceDraftFlag.key,
    error: InvoiceDraftFailure,
} as const;
const draftWrite = { ...draftCommon, permission: 'accounting.invoice.write', sideEffect: 'write' } as const;
const draftRead = { ...draftCommon, permission: 'accounting.read', sideEffect: 'read' } as const;

/**
 * Action specification persisting revision one of a canonical invoice preparation snapshot without issuing an invoice.
 *
 * @since 0.0.1
 * @example
 * import { invoiceDraft } from '@eventiva/contracts/invoice';
 * const name = invoiceDraft.name;
 */
export const invoiceDraft = define('accounting.invoice.draft', {
    ...draftWrite,
    description: 'Persist revision one of an explicit canonical preparation snapshot, never issue an invoice.',
    input: Schema.Struct({ snapshot: InvoiceRevision }).annotations(strict),
    output: InvoiceDraft,
});
/**
 * Action specification replacing an existing invoice draft with its exact next revision while preserving invoice and party identities.
 *
 * @since 0.0.1
 * @example
 * import { invoiceUpdate } from '@eventiva/contracts/invoice';
 * const name = invoiceUpdate.name;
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
 * Action specification reading one authorized tenant invoice preparation draft rather than external provider state.
 *
 * @since 0.0.1
 * @example
 * import { invoiceGet } from '@eventiva/contracts/invoice';
 * const name = invoiceGet.name;
 */
export const invoiceGet = define('accounting.invoice.get', {
    ...draftRead,
    description: 'Read one currently authorized tenant preparation draft, not provider state.',
    input: Schema.Struct({ id: UuidV7 }).annotations(strict),
    output: InvoiceDraft,
});
/**
 * Action specification reading an exclusive ID-ordered page of tenant invoice preparation drafts (default 50, maximum 100).
 *
 * @since 0.0.1
 * @example
 * import { invoiceList } from '@eventiva/contracts/invoice';
 * const name = invoiceList.name;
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
 * Ordered list of all accounting invoice draft action specifications for module registration and parity checks.
 *
 * @since 0.0.1
 * @example
 * import { invoiceDraftActions } from '@eventiva/contracts/invoice';
 * const names = invoiceDraftActions.map((spec) => spec.name);
 */
export const invoiceDraftActions = [invoiceDraft, invoiceUpdate, invoiceGet, invoiceList];
