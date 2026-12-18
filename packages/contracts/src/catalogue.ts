/**
 * @file packages/contracts/src/catalogue.ts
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

import { type Cause, Context, Data, Effect, Schema } from 'effect';
import { define, RateLimits } from './action.ts';
import { SubjectId, TenantId } from './ids.ts';
import { ProductFields } from './inventory-product.ts';
import { JsonDocument, type JsonValue, UuidV7 } from './storage.ts';

const strict = { parseOptions: { onExcessProperty: 'error' } } as const;
const name = Schema.NonEmptyTrimmedString.pipe(Schema.maxLength(200));

/**
 * Public model identity only; supplier SKUs, quantities, prices and serials must never enter this reference.
 * Manufacturer, model and a non-null variant must already be trimmed, non-empty and at most 200 characters.
 * Decoding rejects excess properties, so a private field beside the identity fails rather than being dropped.
 *
 * @since 0.0.1
 * @example
 * const reference = Schema.decodeUnknownSync(ProductReference)({ id: '11111111-1111-4111-8111-111111111111', manufacturer: 'Fixture Audio', model: 'A-10', variant: null });
 */
export const ProductReference = Schema.Struct({
    id: Schema.UUID,
    manufacturer: name,
    model: name,
    variant: Schema.NullOr(name),
}).annotations(strict);
/**
 * A decoded public model identity that carries no tenant stock data; `variant` is `null` for an unvaried model.
 *
 * @since 0.0.1
 * @example
 * const reference: ProductReference = { id: '11111111-1111-4111-8111-111111111111', manufacturer: 'Fixture Audio', model: 'A-10', variant: null };
 */
export type ProductReference = typeof ProductReference.Type;

/**
 * Tenant-private mapped bulk row; serialized assets and kits require their own later import contracts.
 * The quantity must be a non-negative safe integer, and excess properties such as prices are rejected.
 *
 * @since 0.0.1
 * @example
 * const row = Schema.decodeUnknownSync(StockImportRow)({ supplierSku: 'S-01', manufacturer: 'Fixture Audio', model: 'A-10', variant: null, quantity: 3 });
 */
export const StockImportRow = Schema.Struct({
    supplierSku: name,
    manufacturer: name,
    model: name,
    variant: Schema.NullOr(name),
    quantity: Schema.Number.pipe(Schema.int(), Schema.between(0, Number.MAX_SAFE_INTEGER)),
}).annotations(strict);
/**
 * A decoded bulk row; it is tenant-private and must not leave its tenant.
 *
 * @since 0.0.1
 * @example
 * const row: StockImportRow = { supplierSku: 'S-01', manufacturer: 'Fixture Audio', model: 'A-10', variant: null, quantity: 3 };
 */
export type StockImportRow = typeof StockImportRow.Type;

const timestamp = Schema.Int.pipe(Schema.between(0, Number.MAX_SAFE_INTEGER));

/**
 * Reviewed rights for one private-stock source; an artifact reference is not itself proof of a licence or consent.
 * `reviewedAt` and `validUntil` are epoch milliseconds. Decoding checks shape only: whether the evidence is
 * revoked, current or recent enough is decided against the clock each time it is used.
 *
 * @since 0.0.1
 * @example
 * const evidence = Schema.decodeUnknownSync(StockImportEvidence)({ id, artifact, reviewer, basis: 'synthetic', purpose: 'private-stock-import', reviewedAt, validUntil, revoked: false });
 */
export const StockImportEvidence = Schema.Struct({
    id: Schema.UUID,
    artifact: Schema.UUID,
    reviewer: SubjectId,
    basis: Schema.Literal('synthetic', 'supplier-permission', 'licence'),
    purpose: Schema.Literal('private-stock-import'),
    reviewedAt: timestamp,
    validUntil: timestamp,
    revoked: Schema.Boolean,
}).annotations(strict);
/**
 * A decoded rights review, identifying its reviewer by subject ID only.
 *
 * @since 0.0.1
 * @example
 * const evidence: StockImportEvidence = source.evidence;
 */
export type StockImportEvidence = typeof StockImportEvidence.Type;

/**
 * Immutable source lookup result: the trusted loader must bind these exact CSV contents to the reviewed evidence.
 * Decoding checks shape only; the caller must still compare `id` and `tenant` with the source it asked for and
 * the current tenant before using the contents.
 *
 * @since 0.0.1
 * @example
 * const source = yield* Schema.decodeUnknown(StockImportSource)(yield* sources.load(tenant, id));
 */
export const StockImportSource = Schema.Struct({
    id: Schema.UUID,
    tenant: TenantId,
    csv: Schema.String,
    evidence: StockImportEvidence,
}).annotations(strict);
/**
 * A decoded tenant-private source whose CSV text is not yet parsed or bounded.
 *
 * @since 0.0.1
 * @example
 * const source: StockImportSource = { id, tenant, csv, evidence };
 */
export type StockImportSource = typeof StockImportSource.Type;

/** Bounded diagnostics never include private source contents, grant documents or schema parser context. */
interface StockImportFailureFields {
    readonly reason: 'invalid' | 'denied' | 'unavailable' | 'invalid-csv';
}
/** Preserve an exact public constructor without exposing vendor open generic error fields. */
const failureBase: new (fields: StockImportFailureFields) => Cause.YieldableError &
    StockImportFailureFields & {
        readonly _tag: 'StockImportFailure';
    } = Data.TaggedError('StockImportFailure');
/**
 * An unsuccessful preparation never grants permission to write, publish or train on supplier data.
 * `reason` is `invalid` for malformed requests or source data, `denied` for missing or lapsed rights,
 * `unavailable` when a loader cannot reach the source, and `invalid-csv` for CSV that is malformed or over its bounds.
 *
 * @since 0.0.1
 * @example
 * const failure = new StockImportFailure({ reason: 'denied' });
 */
export class StockImportFailure extends failureBase {}

/**
 * Server-owned source authority; clients cannot submit a consent flag beside arbitrary CSV contents.
 * A loader refuses with `StockImportFailure`; callers still decode its result and recheck tenant, identity and rights.
 *
 * @since 0.0.1
 * @example
 * const source = yield* (yield* StockImportSources).load(tenant, id);
 */
export class StockImportSources extends Context.Tag('@eventiva/contracts/StockImportSources')<
    StockImportSources,
    {
        /** Reauthorize the trusted tenant and load current rights plus their exact source together, refusing inaccessible IDs. */
        readonly load: (tenant: TenantId, source: string) => Effect.Effect<StockImportSource, StockImportFailure>;
    }
>() {}

/**
 * One-based input row position and bounded disposition; no row is persisted or silently fuzzy-matched.
 * Only a `matched` entry carries the public reference ID and the decoded stock row.
 *
 * @since 0.0.1
 * @example
 * const preview: StockImportPreview = { row: 1, state: 'matched', reference: reference.id, stock };
 */
export type StockImportPreview =
    | { readonly row: number; readonly state: 'invalid' | 'duplicate-sku' | 'unmatched' | 'ambiguous' }
    | { readonly row: number; readonly state: 'matched'; readonly reference: string; readonly stock: StockImportRow };

/**
 * Compare catalog identities case-insensitively, but never discard punctuation, variants or model revision suffixes.
 *
 * @param value - A manufacturer, model, variant or supplier SKU.
 * @returns The value in lower case and otherwise unchanged.
 */
const key = (value: string): string => value.toLowerCase();

/**
 * Preview at most 1,000 mapped bulk-stock rows against at most 10,000 authorized public references.
 * Exact manufacturer/model/variant identity is required; duplicate supplier SKUs reject every colliding row.
 * SKUs are counted case-insensitively across the whole valid batch before any row is matched, so input order never
 * lets the first or last duplicate win. Invalid rows remain in the preview for correction. Nothing mutates inventory
 * or publishes private supplier data.
 *
 * @since 0.0.1
 * @param rows - Untrusted mapped rows; each element is decoded on its own as a `StockImportRow`.
 * @param references - Untrusted public references, each decoded strictly as a `ProductReference`.
 * @returns An Effect with one `StockImportPreview` per input row, in input order.
 * @fails {ParseError} When `rows` is not an array of at most 1,000 JSON values, or `references` is not an array of at most 10,000 valid references.
 * @example
 * const preview = yield* previewStockImport([{ supplierSku: 'S-01', manufacturer: 'Fixture Audio', model: 'A-10', variant: null, quantity: 3 }], [reference]);
 */
export const previewStockImport = (rows: JsonValue, references: JsonValue) =>
    Effect.gen(
        /** Validate bounded containers before deriving row-local correction outcomes without writes. */ function* () {
            const input = yield* Schema.decodeUnknown(Schema.Array(JsonDocument).pipe(Schema.maxItems(1000)))(rows);
            const catalogue = yield* Schema.decodeUnknown(Schema.Array(ProductReference).pipe(Schema.maxItems(10000)))(
                references
            );
            const decoded = input.map(
                /**
                 * Decode only the row value; Array.map's index is not a parser-options argument.
                 *
                 * @param row - One untrusted input element.
                 * @returns The decoded row, or the parse failure that marks the row invalid.
                 */
                (row) => Schema.decodeUnknownEither(StockImportRow)(row)
            );
            const counts = new Map<string, number>();
            for (const entry of decoded) {
                if (entry._tag === 'Right') {
                    const sku = key(entry.right.supplierSku);
                    counts.set(sku, (counts.get(sku) ?? 0) + 1);
                }
            }
            return decoded.map(
                /**
                 * Emit correction-only outcomes for invalid or repeated supplier rows before considering a match, so
                 * neither inherits a catalogue reference; ambiguity never selects an arbitrary reference.
                 *
                 * @param entry - The row's decode result.
                 * @param index - The row's zero-based input position.
                 * @returns The row's preview at its one-based position.
                 */
                (entry, index): StockImportPreview => {
                    const row = index + 1;
                    if (entry._tag === 'Left') return { row, state: 'invalid' };
                    const stock = entry.right;
                    if ((counts.get(key(stock.supplierSku)) ?? 0) > 1) return { row, state: 'duplicate-sku' };
                    const matches = catalogue.filter(
                        /**
                         * Keep variant-null distinct from an explicit revision even when manufacturer and model agree.
                         *
                         * @param reference - One public reference from the decoded catalogue.
                         * @returns Whether its manufacturer, model and variant equal the stock row's, ignoring case.
                         */
                        (reference) =>
                            key(reference.manufacturer) === key(stock.manufacturer) &&
                            key(reference.model) === key(stock.model) &&
                            (reference.variant === null
                                ? stock.variant === null
                                : stock.variant !== null && key(reference.variant) === key(stock.variant))
                    );
                    const match = matches[0];
                    if (matches.length > 1) return { row, state: 'ambiguous' };
                    if (!match) return { row, state: 'unmatched' };
                    return { row, state: 'matched', reference: match.id, stock };
                }
            );
        }
    );

/**
 * Independently gated synthetic metadata import; enabling products alone never enables source intake.
 * It is off by default, and every import action declares it as the flag that switches it on.
 *
 * @since 0.0.1
 * @example
 * const enabled = (yield* flags.evaluate(stockImportFlag)).value;
 */
export const stockImportFlag = {
    key: 'inventory.import.enabled',
    description: 'Reviewed tenant-private metadata imports only; quantities remain unapplied.',
    owner: 'inventory-import',
    safeDefault: false,
};

/**
 * Review must explicitly supply fields absent from CSV; SKU can only come from the evidence-bound source.
 * `row` is the one-based preview position (1 to 1,000); `id` is the stable row identity and `product` the
 * identity of the product the row creates, both UUIDv7.
 *
 * @since 0.0.1
 * @example
 * const review = Schema.decodeUnknownSync(ImportReview)({ row: 1, id: row, product, name: 'Reviewed lead', category: 'cables', tracking: 'bulk', unit: 'each' });
 */
export const ImportReview = Schema.Struct({
    row: Schema.Int.pipe(Schema.between(1, 1000)),
    id: UuidV7,
    product: UuidV7,
    name: ProductFields.fields.name,
    category: ProductFields.fields.category,
    tracking: ProductFields.fields.tracking,
    unit: ProductFields.fields.unit,
}).annotations(strict);

/**
 * Durable row status is metadata only, never a stock, ownership or availability assertion.
 * `sku`, `reference` and `quantity` come from the matched source row, and `quantityStatus` is always `not-applied`.
 *
 * @since 0.0.1
 * @example
 * const row = yield* Schema.decodeUnknown(ImportRow)(value);
 */
export const ImportRow = Schema.Struct({
    ...ImportReview.fields,
    revision: Schema.Int,
    sku: name,
    reference: Schema.UUID,
    quantity: StockImportRow.fields.quantity,
    quantityStatus: Schema.Literal('not-applied'),
    state: Schema.Literal('pending', 'metadata-applied'),
    stock: Schema.Literal('stock-pending'),
}).annotations(strict);

/**
 * Immutable reviewed plan with optimistic revision and explicit partial progress; cancellation never undoes products.
 * It holds at most 1,000 rows and carries the reviewed evidence and digests it was staged against.
 *
 * @since 0.0.1
 * @example
 * const plan = yield* Schema.decodeUnknown(ImportPlan)(yield* host.invoke(GetImport.name, { id: planId }));
 */
export const ImportPlan = Schema.Struct({
    id: UuidV7,
    revision: Schema.Int,
    source: Schema.UUID,
    evidence: StockImportEvidence,
    sourceDigest: Schema.String,
    planDigest: Schema.String,
    state: Schema.Literal('staged', 'cancelled', 'metadata-applied'),
    rows: Schema.Array(ImportRow).pipe(Schema.maxItems(1000)),
}).annotations(strict);

/**
 * Fixed failures omit source bytes, competing products, grant contents and SQL diagnostics.
 * `conflict` reports a stale revision or an existing identity, and `cancelled` an apply against a cancelled plan.
 *
 * @since 0.0.1
 * @example
 * const refusal = Schema.decodeUnknownSync(ImportFailure)({ _tag: 'ImportFailure', reason: 'conflict' });
 */
export const ImportFailure = Schema.TaggedStruct('ImportFailure', {
    reason: Schema.Literal('denied', 'invalid', 'conflict', 'unavailable', 'cancelled'),
}).annotations(strict);
/**
 * A decoded import refusal that carries only its closed reason.
 *
 * @since 0.0.1
 * @example
 * const refusal: ImportFailure = { _tag: 'ImportFailure', reason: 'cancelled' };
 */
export type ImportFailure = typeof ImportFailure.Type;

const importShared = {
    version: 1,
    error: ImportFailure,
    offline: 'online-only',
    sensitive: true,
    flag: stockImportFlag.key,
} as const;

/**
 * Stage exact reviewed identities and mappings, not arbitrary CSV plus a consent boolean. No row applies implicitly.
 *
 * @since 0.0.1
 * @access inventory.catalogue.write
 * @example
 * yield* host.invoke(StageImport.name, { id: planId, source, references, reviews, acknowledgement: 'metadata-only-no-stock' }, { idempotencyKey: planId });
 */
export const StageImport = define('inventory.import.stage', {
    ...importShared,
    permission: 'inventory.catalogue.write',
    description: 'Stage an evidence-bound private metadata plan without applying stock.',
    sideEffect: 'write',
    rateLimit: RateLimits.write,
    input: Schema.Struct({
        id: UuidV7,
        source: Schema.UUID,
        references: Schema.Array(ProductReference).pipe(Schema.maxItems(10000)),
        reviews: Schema.Array(ImportReview).pipe(Schema.minItems(1), Schema.maxItems(1000)),
        acknowledgement: Schema.Literal('metadata-only-no-stock'),
    }).annotations(strict),
    output: ImportPlan,
});

/**
 * Read accepted review and partial progress only while source rights and both runtime gates remain current.
 *
 * @since 0.0.1
 * @access inventory.catalogue.read
 * @example
 * const plan = yield* host.invoke(GetImport.name, { id: planId });
 */
export const GetImport = define('inventory.import.get', {
    ...importShared,
    permission: 'inventory.catalogue.read',
    description: 'Read a private reviewed metadata import plan.',
    sideEffect: 'read',
    rateLimit: RateLimits.read,
    input: Schema.Struct({ id: UuidV7 }).annotations(strict),
    output: ImportPlan,
});

const expectedRevision = Schema.Int.pipe(Schema.between(1, 2147483646));

/**
 * Cancel future row application at the expected plan revision; committed products remain untouched.
 *
 * @since 0.0.1
 * @access inventory.catalogue.write
 * @example
 * yield* host.invoke(CancelImport.name, { id: planId, revision: 2 }, { idempotencyKey: cancelKey });
 */
export const CancelImport = define('inventory.import.cancel', {
    ...importShared,
    permission: 'inventory.catalogue.write',
    description: 'Cancel unapplied metadata rows without undoing existing products.',
    sideEffect: 'write',
    rateLimit: RateLimits.write,
    input: Schema.Struct({ id: UuidV7, revision: expectedRevision }).annotations(strict),
    output: ImportPlan,
});

/**
 * Confirm one create-only row with stable row UUID as host idempotency key; expected revisions never mean upsert.
 *
 * @since 0.0.1
 * @access inventory.catalogue.write
 * @example
 * yield* host.invoke(ApplyImportRow.name, { id: planId, revision: 1, row, rowRevision: 1, acknowledgement: 'metadata-only-no-stock' }, { idempotencyKey: row });
 */
export const ApplyImportRow = define('inventory.import.apply-row', {
    ...importShared,
    permission: 'inventory.catalogue.write',
    description: 'Apply one reviewed product metadata row; stock stays pending.',
    sideEffect: 'write',
    rateLimit: RateLimits.write,
    input: Schema.Struct({
        id: UuidV7,
        revision: expectedRevision,
        row: UuidV7,
        rowRevision: expectedRevision,
        acknowledgement: Schema.Literal('metadata-only-no-stock'),
    }).annotations(strict),
    output: ImportPlan,
});

/**
 * One registration list preserves the portable action identities without installing a runtime importer.
 * Every entry is version 1, sensitive and online-only, fails with `ImportFailure` and is gated by `stockImportFlag`.
 *
 * @since 0.0.1
 * @example
 * const names = importActions.map((action) => action.name);
 */
export const importActions = [StageImport, GetImport, CancelImport, ApplyImportRow] as const;
