/**
 * @file packages/contracts/src/inventory-product.ts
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

import { Schema } from 'effect';
import { define, RateLimits } from './action.ts';
import { UuidV7 } from './storage.ts';

const text = Schema.NonEmptyTrimmedString.pipe(Schema.maxLength(200));
const revision = Schema.Int.pipe(Schema.between(1, 2147483646));
const strict = { parseOptions: { onExcessProperty: 'error' } } as const;

/**
 * A private product describes a kind of equipment, never ownership, opening quantity or availability. Each text
 * field is trimmed, non-empty and at most 200 characters, `tracking` is `serialised`, `bulk` or `consumable`, and
 * unknown fields are rejected.
 *
 * @since 0.0.1
 * @example
 * const fields = yield* Schema.decodeUnknown(ProductFields)({ name: 'Moving head', sku: 'MH-1', category: 'lighting', tracking: 'serialised', unit: 'each' });
 */
export const ProductFields = Schema.Struct({
    name: text,
    sku: text,
    category: text,
    tracking: Schema.Literal('serialised', 'bulk', 'consumable'),
    unit: text,
}).annotations(strict);
/**
 * The decoded editable metadata that create and update accept for one product.
 *
 * @since 0.0.1
 * @example
 * const fields: ProductFields = { name: 'Moving head', sku: 'MH-1', category: 'lighting', tracking: 'serialised', unit: 'each' };
 */
export type ProductFields = typeof ProductFields.Type;

/**
 * Product identity and revision are tenant-private and separate from public manufacturer/model reference identities.
 * A product adds a UUIDv7 `id`, a `revision` from 1 to 2147483647 and an `archived` flag to `ProductFields`.
 *
 * @since 0.0.1
 * @example
 * const product = yield* Schema.decodeUnknown(Product)(output);
 */
export const Product = Schema.Struct({
    id: UuidV7,
    revision: Schema.Int.pipe(Schema.between(1, 2147483647)),
    ...ProductFields.fields,
    archived: Schema.Boolean,
}).annotations(strict);
/**
 * A decoded tenant-private product as the product actions return it.
 *
 * @since 0.0.1
 * @example
 * const active: ReadonlyArray<Product> = page.products.filter((product) => !product.archived);
 */
export type Product = typeof Product.Type;

/**
 * Match import duplicate handling exactly: ignore case, retaining punctuation and internal spaces. Only
 * `toLowerCase` is applied, so `AV-1` and `av-1` collide while `AV 1` and `AV1` stay distinct.
 *
 * @since 0.0.1
 * @param sku - The SKU as the caller supplied it.
 * @returns The lower-cased SKU used as the duplicate key.
 * @example
 * const key = canonicalSku('AV-1');
 */
export const canonicalSku = (sku: string): string => sku.toLowerCase();

/**
 * Map the legacy issue label f6-inventory to a valid dotted key without changing the shared flag grammar. It is
 * off by default, and the product, kit and location actions all declare it.
 *
 * @since 0.0.1
 * @example
 * const enabled = (yield* (yield* Flags).evaluate(inventoryFlag)).value;
 */
export const inventoryFlag = {
    key: 'inventory.f6-inventory',
    description: 'Tenant-private product catalogue; issue label f6-inventory. Keep off until separately enabled.',
    owner: 'inventory',
    safeDefault: false,
};

/**
 * Fixed public failures never disclose a competing product, private SKU or database diagnostic. Each member is an
 * empty tagged struct: `DuplicateSku`, `ProductNotFound`, `ProductArchived`, `RevisionConflict` or `ProductUnavailable`.
 *
 * @since 0.0.1
 * @example
 * const failure = yield* Schema.decodeUnknown(ProductFailure)({ _tag: 'DuplicateSku' });
 */
export const ProductFailure = Schema.Union(
    Schema.TaggedStruct('DuplicateSku', {}),
    Schema.TaggedStruct('ProductNotFound', {}),
    Schema.TaggedStruct('ProductArchived', {}),
    Schema.TaggedStruct('RevisionConflict', {}),
    Schema.TaggedStruct('ProductUnavailable', {})
);
/**
 * One decoded product action failure, identified by its `_tag` alone.
 *
 * @since 0.0.1
 * @example
 * const missing: ProductFailure = { _tag: 'ProductNotFound' };
 */
export type ProductFailure = typeof ProductFailure.Type;

const shared = {
    version: 1,
    error: ProductFailure,
    offline: 'online-only',
    sensitive: true,
    flag: inventoryFlag.key,
} as const;

/**
 * Create identity is client-generated UUIDv7; the action host owns mutation approval, authorization and durable replay.
 * The input is the new `id` and its `product` fields, and no stock is added. Like every product action it is
 * sensitive, online-only, version 1, gated by `inventoryFlag` and fails with a `ProductFailure`.
 *
 * @since 0.0.1
 * @access inventory.catalogue.write
 * @example
 * const product = yield* host.invoke(CreateProduct.name, { id, product: fields }, { idempotencyKey });
 */
export const CreateProduct = define('inventory.product.create', {
    ...shared,
    description: 'Create a tenant-private product without adding stock.',
    permission: 'inventory.catalogue.write',
    sideEffect: 'write',
    rateLimit: RateLimits.write,
    input: Schema.Struct({ id: UuidV7, product: ProductFields }).annotations(strict),
    output: Product,
});

/**
 * Replace editable product metadata only at the expected revision; archive and identity are not editable fields.
 * `revision` is the product's current revision, from 1 to 2147483646, and `product` replaces every editable field.
 *
 * @since 0.0.1
 * @access inventory.catalogue.write
 * @example
 * const renamed = yield* host.invoke(UpdateProduct.name, { id, revision: 1, product: fields }, { idempotencyKey });
 */
export const UpdateProduct = define('inventory.product.update', {
    ...shared,
    description: 'Update tenant-private product metadata at the expected revision.',
    permission: 'inventory.catalogue.write',
    sideEffect: 'write',
    rateLimit: RateLimits.write,
    input: Schema.Struct({ id: UuidV7, revision, product: ProductFields }).annotations(strict),
    output: Product,
});

/**
 * Archive preserves product identity and reserves its SKU; it never deletes stock or permits hidden SKU reuse.
 * The input is the product `id` and its current `revision`.
 *
 * @since 0.0.1
 * @access inventory.catalogue.write
 * @example
 * const archived = yield* host.invoke(ArchiveProduct.name, { id, revision: 2 }, { idempotencyKey });
 */
export const ArchiveProduct = define('inventory.product.archive', {
    ...shared,
    description: 'Archive a tenant-private product while retaining its identity and SKU.',
    permission: 'inventory.catalogue.write',
    sideEffect: 'write',
    rateLimit: RateLimits.write,
    input: Schema.Struct({ id: UuidV7, revision }).annotations(strict),
    output: Product,
});

/**
 * Get may return an archived product for authorized historical inspection, but never looks across tenants.
 *
 * @since 0.0.1
 * @access inventory.catalogue.read
 * @example
 * const product = yield* host.invoke(GetProduct.name, { id });
 */
export const GetProduct = define('inventory.product.get', {
    ...shared,
    description: 'Get a tenant-private product, including its archive state.',
    permission: 'inventory.catalogue.read',
    sideEffect: 'read',
    rateLimit: RateLimits.read,
    input: Schema.Struct({ id: UuidV7 }).annotations(strict),
    output: Product,
});

/**
 * Page through authorized products; archive filtering may yield an empty page with a continuation cursor.
 * `category` matches exactly, `after` resumes from a previous `next`, `limit` from 1 to 100 is required, and
 * `includeArchived` must be stated. The runtime returns `next` after a full scan of `limit` rows, otherwise `null`.
 *
 * @since 0.0.1
 * @access inventory.catalogue.read
 * @example
 * const page = yield* host.invoke(ListProducts.name, { limit: 50, includeArchived: false });
 */
export const ListProducts = define('inventory.product.list', {
    ...shared,
    description: 'List tenant-private products by optional exact category and archive visibility.',
    permission: 'inventory.catalogue.read',
    sideEffect: 'read',
    rateLimit: RateLimits.read,
    input: Schema.Struct({
        category: Schema.optional(text),
        after: Schema.optional(UuidV7),
        limit: Schema.Int.pipe(Schema.between(1, 100)),
        includeArchived: Schema.Boolean,
    }).annotations(strict),
    output: Schema.Struct({ products: Schema.Array(Product), next: Schema.NullOr(UuidV7) }).annotations(strict),
});

/**
 * One canonical specification list drives module registration and action-inventory parity. No kit or stock action is registered.
 *
 * @since 0.0.1
 * @example
 * const inventory = yield* validateInventory(productActions);
 */
export const productActions = [CreateProduct, UpdateProduct, ArchiveProduct, ListProducts, GetProduct] as const;
