/**
 * @file packages/runtime/src/payment-sandbox.ts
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

import {
    InvoiceCommand,
    type InvoiceMapping,
    InvoiceProvider,
    InvoiceProviderFailure,
    type ProviderInvoice,
} from '@eventiva/contracts/invoice';
import { Context, Effect, Layer, Schema } from 'effect';

/** Test controls are deliberately separate from the neutral port and must never be registered as business actions. */
export class PaymentSandbox extends Context.Tag('@eventiva/runtime/PaymentSandbox')<
    PaymentSandbox,
    {
        /** Simulate provider-confirmed payment, without a card, credential, network request or real money. */
        readonly settle: (mapping: InvoiceMapping) => Effect.Effect<ProviderInvoice, InvoiceProviderFailure>;
        /** Inject an outage into issue/read/refund/settle; recovery preserves previously observed state. */
        readonly availability: (available: boolean) => Effect.Effect<void>;
    }
>() {}

/** An issue command and the invoice snapshot it carries. */
type IssueCommand = Extract<InvoiceCommand, { operation: 'issue' }>;
/** A refund command against one exact stored mapping. */
type RefundCommand = Extract<InvoiceCommand, { operation: 'refund' }>;

/** One acquisition's private merchant records, idempotency snapshots and simulated availability. */
interface SandboxMerchant {
    readonly connection: string;
    readonly supplier: string;
    readonly records: Map<string, { readonly invoice: IssueCommand['invoice']; readonly value: ProviderInvoice }>;
    readonly commands: Map<string, { readonly input: string; readonly result: ProviderInvoice }>;
    available: boolean;
}

/** Return detached scalar state so callers cannot rewrite retained mapping or refund totals. */
const copyInvoice = (value: ProviderInvoice): ProviderInvoice => ({ ...value, mapping: { ...value.mapping } });

/**
 * Inspect only this merchant's exact historical mapping, refusing stale revisions and forged references.
 *
 * @param merchant - The acquisition's private state.
 * @param mapping - The mapping to look up.
 * @returns The stored record, or undefined when the mapping is not this merchant's current exact mapping.
 */
const lookupRecord = (merchant: SandboxMerchant, mapping: InvoiceMapping) => {
    const record = merchant.records.get(mapping.invoice);
    return mapping.connection === merchant.connection &&
        record?.value.mapping.revision === mapping.revision &&
        record.value.mapping.reference === mapping.reference
        ? record
        : undefined;
};

/**
 * Validate and publish a new open invoice for this merchant's supplier.
 *
 * @param merchant - The acquisition's private state.
 * @param command - The issue command.
 * @returns The new provider invoice, or the bounded refusal.
 */
const issueInvoice = (merchant: SandboxMerchant, command: IssueCommand): ProviderInvoice | InvoiceProviderFailure => {
    if (command.invoice.supplier !== merchant.supplier) return new InvoiceProviderFailure({ reason: 'unsupported' });
    if (merchant.records.has(command.invoice.invoice)) return new InvoiceProviderFailure({ reason: 'conflict' });
    if (command.invoice.totalMinor === '0') return new InvoiceProviderFailure({ reason: 'unsupported' });
    const value: ProviderInvoice = {
        mapping: {
            connection: merchant.connection,
            invoice: command.invoice.invoice,
            revision: command.invoice.revision,
            reference: `sandbox-${command.invoice.invoice}`,
        },
        state: 'open',
        totalMinor: command.invoice.totalMinor,
        refundedMinor: '0',
        commissionMinor: command.invoice.commissionMinor,
        refundedCommissionMinor: '0',
    };
    merchant.records.set(command.invoice.invoice, { invoice: command.invoice, value });
    return value;
};

/**
 * Validate and publish one cumulative refund against a paid or partially refunded invoice.
 *
 * Cumulative integer allocation makes split refunds converge; the final refund returns the exact full fee.
 *
 * @param merchant - The acquisition's private state.
 * @param command - The refund command.
 * @returns The refunded provider invoice, or the bounded refusal.
 */
const refundInvoice = (merchant: SandboxMerchant, command: RefundCommand): ProviderInvoice | InvoiceProviderFailure => {
    const record = lookupRecord(merchant, command.mapping);
    if (!record) return new InvoiceProviderFailure({ reason: 'not-found' });
    const refunded = BigInt(record.value.refundedMinor) + BigInt(command.amountMinor);
    const total = BigInt(record.value.totalMinor);
    if (
        (record.value.state !== 'paid' && record.value.state !== 'partially-refunded') ||
        command.amountMinor === '0' ||
        refunded > total
    )
        return new InvoiceProviderFailure({ reason: 'conflict' });
    const value: ProviderInvoice = {
        ...record.value,
        state: refunded === total ? 'refunded' : 'partially-refunded',
        refundedMinor: refunded.toString(),
        refundedCommissionMinor: ((BigInt(record.value.commissionMinor) * refunded) / total).toString(),
    };
    merchant.records.set(command.mapping.invoice, { ...record, value });
    return value;
};

/**
 * Simulate one validated command atomically; no Effect suspension occurs between checking and publishing state.
 *
 * @param merchant - The acquisition's private state.
 * @param command - The decoded command.
 * @returns The detached provider invoice, or the bounded refusal.
 */
const applyCommand = (
    merchant: SandboxMerchant,
    command: InvoiceCommand
): Effect.Effect<ProviderInvoice, InvoiceProviderFailure> =>
    Effect.suspend(
        /**
         * Keep read-back, replay and transition checks in the same synchronous critical section.
         *
         * Decoding canonicalizes property order before fingerprinting; keys bind the operation and complete payload.
         */
        () => {
            if (!merchant.available) return Effect.fail(new InvoiceProviderFailure({ reason: 'unavailable' }));
            const scopedConnection = command.operation === 'issue' ? command.connection : command.mapping.connection;
            if (scopedConnection !== merchant.connection)
                return Effect.fail(new InvoiceProviderFailure({ reason: 'not-found' }));
            if (command.operation === 'read') {
                const record = lookupRecord(merchant, command.mapping);
                return record
                    ? Effect.succeed(copyInvoice(record.value))
                    : Effect.fail(new InvoiceProviderFailure({ reason: 'not-found' }));
            }
            const input = JSON.stringify(command);
            const previous = merchant.commands.get(command.key);
            if (previous)
                return previous.input === input
                    ? Effect.succeed(copyInvoice(previous.result))
                    : Effect.fail(new InvoiceProviderFailure({ reason: 'conflict' }));
            const value =
                command.operation === 'issue' ? issueInvoice(merchant, command) : refundInvoice(merchant, command);
            if (value instanceof InvoiceProviderFailure) return Effect.fail(value);
            merchant.commands.set(command.key, { input, result: value });
            return Effect.succeed(copyInvoice(value));
        }
    );

/**
 * Repeated confirmations converge and cannot reverse an already refunded payment.
 *
 * @param merchant - The acquisition's private state.
 * @param mapping - The exact mapping to confirm.
 * @returns The detached settled invoice, or the bounded refusal.
 */
const settleInvoice = (merchant: SandboxMerchant, mapping: InvoiceMapping) =>
    Effect.suspend(
        /**
         * A fake confirmation changes only one exact stored mapping, never the issue snapshot.
         *
         * Only open invoices advance to paid; repeated confirmation must preserve refunded state.
         */
        () => {
            if (!merchant.available) return Effect.fail(new InvoiceProviderFailure({ reason: 'unavailable' }));
            const record = lookupRecord(merchant, mapping);
            if (!record) return Effect.fail(new InvoiceProviderFailure({ reason: 'not-found' }));
            const value: ProviderInvoice =
                record.value.state === 'open' ? { ...record.value, state: 'paid' } : record.value;
            merchant.records.set(mapping.invoice, { ...record, value });
            return Effect.succeed(copyInvoice(value));
        }
    );

/**
 * Create one isolated, volatile fake merchant connection. Both card and bank-transfer are simulations only.
 * Issue/refund keys are connection-scoped; changed-input replay refuses and successful replay returns its original result.
 * No persistence, webhook signature proof, accounting event or application registration is provided.
 */
export const fakeInvoiceProviderLayer = (merchant: { readonly connection: string; readonly supplier: string }) =>
    Layer.effectContext(
        Effect.sync(
            /**
             * Own private records and idempotency snapshots for this Layer acquisition only.
             *
             * Each acquired fake isolates merchant records and replay results; no state survives a new layer
             * acquisition.
             */
            () => {
                const state: SandboxMerchant = {
                    connection: merchant.connection,
                    supplier: merchant.supplier,
                    records: new Map(),
                    commands: new Map(),
                    available: true,
                };
                return Context.make(InvoiceProvider, {
                    /** Decode a detached snapshot and sanitize schema failures before touching private provider state. */
                    execute: (command) =>
                        Schema.decodeUnknown(InvoiceCommand)(command).pipe(
                            Effect.mapError(
                                /** Never expose submitted invoice contents through parser diagnostics. */ () =>
                                    new InvoiceProviderFailure({ reason: 'invalid' })
                            ),
                            Effect.flatMap(
                                /** Apply only the decoded snapshot against this acquisition's state. */ (decoded) =>
                                    applyCommand(state, decoded)
                            )
                        ),
                }).pipe(
                    Context.add(PaymentSandbox, {
                        /** Repeated confirmations converge and cannot reverse an already refunded payment. */
                        settle: (mapping) => settleInvoice(state, mapping),
                        /** Change only the isolated fixture's availability; this is not a runtime rollout toggle. */
                        availability: (value) =>
                            Effect.sync(
                                /** Preserve retained records and replay results across a simulated outage. */ () => {
                                    state.available = value;
                                }
                            ),
                    })
                );
            }
        )
    );
