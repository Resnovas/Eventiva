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
import { define } from './action.ts';
import { SubjectId, TenantId } from './ids.ts';
import { ProductFields } from './inventory-product.ts';
import { JsonValue, UuidV7 } from './storage.ts';

const strict = { parseOptions: { onExcessProperty: 'error' } } as const;
const name = Schema.NonEmptyTrimmedString.pipe(Schema.maxLength(200));

/**
 * Schema for public equipment model identity only; supplier SKUs, quantities, prices, and serial numbers must never enter this reference.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ProductReference } from '@eventiva/contracts/catalogue';
 * const decodeRef = Schema.decodeUnknownSync(ProductReference);
 */
export const ProductReference = Schema.Struct({
    id: Schema.UUID,
    manufacturer: name,
    model: name,
    variant: Schema.NullOr(name),
}).annotations(strict);
/**
 * Decoded public catalogue reference identifying one manufacturer, model, and optional variant.
 *
 * @since 0.0.1
 * @example
 * import type { ProductReference } from '@eventiva/contracts/catalogue';
 * const modelOf = (ref: ProductReference) => ref.model;
 */
export type ProductReference = typeof ProductReference.Type;

/**
 * Schema for one tenant-private mapped bulk-stock CSV row; serialized assets and kits require separate import contracts.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { StockImportRow } from '@eventiva/contracts/catalogue';
 * const decodeRow = Schema.decodeUnknownSync(StockImportRow);
 */
export const StockImportRow = Schema.Struct({
    supplierSku: name,
    manufacturer: name,
    model: name,
    variant: Schema.NullOr(name),
    quantity: Schema.Number.pipe(Schema.int(), Schema.between(0, Number.MAX_SAFE_INTEGER)),
}).annotations(strict);
/**
 * Validated bulk-stock import row pairing a supplier SKU, public catalogue identity, and non-negative integer quantity.
 *
 * @since 0.0.1
 * @example
 * import type { StockImportRow } from '@eventiva/contracts/catalogue';
 * const skuOf = (row: StockImportRow) => row.supplierSku;
 */
export type StockImportRow = typeof StockImportRow.Type;

const timestamp = Schema.Int.pipe(Schema.between(0, Number.MAX_SAFE_INTEGER));

/**
 * Schema for reviewed rights metadata covering one private-stock import source; an artifact UUID alone is not proof of a licence or consent.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { StockImportEvidence } from '@eventiva/contracts/catalogue';
 * const decodeEvidence = Schema.decodeUnknownSync(StockImportEvidence);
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
 * Decoded rights-review attestation bound to a `StockImportSource`.
 *
 * @since 0.0.1
 * @example
 * import type { StockImportEvidence } from '@eventiva/contracts/catalogue';
 * const isRevoked = (evidence: StockImportEvidence) => evidence.revoked;
 */
export type StockImportEvidence = typeof StockImportEvidence.Type;

/**
 * Schema for an immutable source lookup binding exact CSV contents to tenant identity and reviewed rights evidence.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { StockImportSource } from '@eventiva/contracts/catalogue';
 * const decodeSource = Schema.decodeUnknownSync(StockImportSource);
 */
export const StockImportSource = Schema.Struct({
    id: Schema.UUID,
    tenant: TenantId,
    csv: Schema.String,
    evidence: StockImportEvidence,
}).annotations(strict);
/**
 * Trusted server-loaded stock import source pairing CSV text with its `StockImportEvidence`.
 *
 * @since 0.0.1
 * @example
 * import type { StockImportSource } from '@eventiva/contracts/catalogue';
 * const evidenceOf = (source: StockImportSource) => source.evidence;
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
 * Bounded source-loading or preparation failure; never grants permission to write, publish, or train on supplier data.
 *
 * @since 0.0.1
 * @example
 * import { StockImportFailure } from '@eventiva/contracts/catalogue';
 * const denied = new StockImportFailure({ reason: 'denied' });
 */
export class StockImportFailure extends failureBase {}

/**
 * Server-owned stock import source authority; clients cannot supply a consent flag alongside arbitrary CSV payloads.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { StockImportSources } from '@eventiva/contracts/catalogue';
 * const loadSource = Effect.flatMap(StockImportSources, (sources) => sources.load(tenantId, sourceId));
 */
export class StockImportSources extends Context.Tag('@eventiva/contracts/StockImportSources')<
    StockImportSources,
    {
        /** Reauthorize the trusted tenant and load current rights plus their exact source together, refusing inaccessible IDs. */
        readonly load: (tenant: TenantId, source: string) => Effect.Effect<StockImportSource, StockImportFailure>;
    }
>() {}

/**
 * One-based input row position and bounded preview disposition (`invalid`, `duplicate-sku`, `unmatched`, `ambiguous`, or `matched`); no row is persisted or fuzzy-matched.
 *
 * @since 0.0.1
 * @example
 * import type { StockImportPreview } from '@eventiva/contracts/catalogue';
 * const isMatched = (item: StockImportPreview) => item.state === 'matched';
 */
export type StockImportPreview =
    | { readonly row: number; readonly state: 'invalid' | 'duplicate-sku' | 'unmatched' | 'ambiguous' }
    | { readonly row: number; readonly state: 'matched'; readonly reference: string; readonly stock: StockImportRow };

/**
 * Normalize a catalog identifier or SKU for case-insensitive matching without stripping punctuation, variants, or model suffixes.
 *
 * @param value - Raw SKU, manufacturer, model, or variant text.
 * @returns Lowercased comparison key.
 */
const key = (value: string): string => value.toLowerCase();

/**
 * Preview up to 1,000 mapped bulk-stock rows against up to 10,000 authorized public `ProductReference` entries without mutating inventory.
 *
 * Exact case-insensitive manufacturer, model, and variant equality is required; duplicate supplier SKUs reject every colliding row, and invalid rows remain visible in the preview for correction.
 *
 * @since 0.0.1
 * @param rows - JSON array of up to 1,000 raw candidate stock rows to decode and classify.
 * @param references - JSON array of up to 10,000 authorized `ProductReference` objects.
 * @returns An Effect yielding one `StockImportPreview` per input row in original order, or failing with `ParseError` if either outer container exceeds bounds or `references` fails schema validation.
 * @fails {ParseError} When `rows` or `references` is not a valid bounded array or a catalogue reference fails `ProductReference` decoding.
 * @example
 * import { previewStockImport } from '@eventiva/contracts/catalogue';
 * const preview = previewStockImport(rawRows, catalogueReferences);
 */
export const previewStockImport = (rows: JsonValue, references: JsonValue) =>
    Effect.gen(
        /** Validate bounded containers before deriving row-local correction outcomes without writes. */ function* () {
            const input = yield* Schema.decodeUnknown(Schema.Array(JsonValue).pipe(Schema.maxItems(1000)))(rows);
            const catalogue = yield* Schema.decodeUnknown(Schema.Array(ProductReference).pipe(Schema.maxItems(10000)))(
                references
            );
            const decoded = input.map(
                /**
                 * Decode one raw row without passing `Array.map`'s index as parser options.
                 *
                 * @param row - Single JSON element from the bounded input row array.
                 * @returns `Either<StockImportRow, ParseError>` capturing row-level validity.
                 */
                (row) => Schema.decodeUnknownEither(StockImportRow)(row)
            );
            const counts = new Map<string, number>();
            // Count the entire valid batch first: neither the first nor last duplicate may win by input order.
            for (const entry of decoded) {
                if (entry._tag === 'Right') {
                    const sku = key(entry.right.supplierSku);
                    counts.set(sku, (counts.get(sku) ?? 0) + 1);
                }
            }
            return decoded.map(
                /**
                 * Classify each decoded row into a correction-only outcome or exact single-reference match without picking arbitrarily among ambiguous references.
                 *
                 * @param entry - Decoded `Either` result for the current row.
                 * @param index - Zero-based row position converted into the 1-based `row` number.
                 * @returns Bounded `StockImportPreview` disposition for this row.
                 */
                (entry, index): StockImportPreview => {
                    // Reject invalid or repeated supplier rows before matching; neither may inherit a catalogue reference.
                    const row = index + 1;
                    if (entry._tag === 'Left') return { row, state: 'invalid' };
                    const stock = entry.right;
                    if ((counts.get(key(stock.supplierSku)) ?? 0) > 1) return { row, state: 'duplicate-sku' };
                    const matches = catalogue.filter(
                        /**
                         * Match manufacturer, model, and variant case-insensitively while keeping `null` variant distinct from any explicit revision string.
                         *
                         * @param reference - Candidate public `ProductReference` from `catalogue`.
                         * @returns `true` when manufacturer, model, and variant all match `stock` exactly.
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
 * Feature flag descriptor gating reviewed tenant-private metadata imports independently of core product actions; defaults off.
 *
 * @since 0.0.1
 * @example
 * import { stockImportFlag } from '@eventiva/contracts/catalogue';
 * const flagKey = stockImportFlag.key;
 */
export const stockImportFlag = {
    key: 'inventory.import.enabled',
    description: 'Reviewed tenant-private metadata imports only; quantities remain unapplied.',
    owner: 'inventory-import',
    safeDefault: false,
};

/**
 * Schema for one reviewer-supplied row mapping adding fields absent from CSV; SKU is always taken from the evidence-bound source.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ImportReview } from '@eventiva/contracts/catalogue';
 * const decodeReview = Schema.decodeUnknownSync(ImportReview);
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
 * Schema for one durable staged import row tracking metadata application status only, never stock, ownership, or availability.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ImportRow } from '@eventiva/contracts/catalogue';
 * const decodeImportRow = Schema.decodeUnknownSync(ImportRow);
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
 * Schema for a reviewed metadata import plan with optimistic revision and per-row progress; cancellation never undoes already-created products.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ImportPlan } from '@eventiva/contracts/catalogue';
 * const decodePlan = Schema.decodeUnknownSync(ImportPlan);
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
 * Schema for fixed public import action failures omitting source bytes, competing products, grant documents, and SQL diagnostics.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ImportFailure } from '@eventiva/contracts/catalogue';
 * const conflict = Schema.decodeUnknownSync(ImportFailure)({ _tag: 'ImportFailure', reason: 'conflict' });
 */
export const ImportFailure = Schema.TaggedStruct('ImportFailure', {
    reason: Schema.Literal('denied', 'invalid', 'conflict', 'unavailable', 'cancelled'),
}).annotations(strict);
/**
 * Tagged failure value returned by metadata import staging, lookup, cancellation, and row-application actions.
 *
 * @since 0.0.1
 * @example
 * import type { ImportFailure } from '@eventiva/contracts/catalogue';
 * const reasonOf = (failure: ImportFailure) => failure.reason;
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
 * Action specification staging an evidence-bound private metadata import plan without applying any product rows or stock implicitly.
 *
 * @since 0.0.1
 * @example
 * import { StageImport } from '@eventiva/contracts/catalogue';
 * const name = StageImport.name;
 */
export const StageImport = define('inventory.import.stage', {
    ...importShared,
    permission: 'inventory.catalogue.write',
    description: 'Stage an evidence-bound private metadata plan without applying stock.',
    sideEffect: 'write',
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
 * Action specification reading an accepted import plan and its partial row progress while source rights and runtime gates remain active.
 *
 * @since 0.0.1
 * @example
 * import { GetImport } from '@eventiva/contracts/catalogue';
 * const name = GetImport.name;
 */
export const GetImport = define('inventory.import.get', {
    ...importShared,
    permission: 'inventory.catalogue.read',
    description: 'Read a private reviewed metadata import plan.',
    sideEffect: 'read',
    input: Schema.Struct({ id: UuidV7 }).annotations(strict),
    output: ImportPlan,
});

const expectedRevision = Schema.Int.pipe(Schema.between(1, 2147483646));

/**
 * Action specification cancelling unapplied rows on a staged plan at its expected revision without undoing already-committed products.
 *
 * @since 0.0.1
 * @example
 * import { CancelImport } from '@eventiva/contracts/catalogue';
 * const name = CancelImport.name;
 */
export const CancelImport = define('inventory.import.cancel', {
    ...importShared,
    permission: 'inventory.catalogue.write',
    description: 'Cancel unapplied metadata rows without undoing existing products.',
    sideEffect: 'write',
    input: Schema.Struct({ id: UuidV7, revision: expectedRevision }).annotations(strict),
    output: ImportPlan,
});

/**
 * Action specification applying one create-only reviewed metadata row using its stable row UUID as host idempotency key while leaving stock pending.
 *
 * @since 0.0.1
 * @example
 * import { ApplyImportRow } from '@eventiva/contracts/catalogue';
 * const name = ApplyImportRow.name;
 */
export const ApplyImportRow = define('inventory.import.apply-row', {
    ...importShared,
    permission: 'inventory.catalogue.write',
    description: 'Apply one reviewed product metadata row; stock stays pending.',
    sideEffect: 'write',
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
 * Canonical tuple of all catalogue metadata import action specifications for registration and action-inventory parity.
 *
 * @since 0.0.1
 * @example
 * import { importActions } from '@eventiva/contracts/catalogue';
 * const names = importActions.map((spec) => spec.name);
 */
export const importActions = [StageImport, GetImport, CancelImport, ApplyImportRow] as const;
