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
import { define } from './action.ts';
import { UuidV7 } from './storage.ts';

const text = Schema.NonEmptyTrimmedString.pipe(Schema.maxLength(200));
const revision = Schema.Int.pipe(Schema.between(1, 2147483646));
const strict = { parseOptions: { onExcessProperty: 'error' } } as const;

/**
 * Schema for tenant-private product metadata describing a kind of equipment, never ownership, opening quantity, or availability.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ProductFields } from '@eventiva/contracts/inventory-product';
 * const decodeFields = Schema.decodeUnknownSync(ProductFields);
 */
export const ProductFields = Schema.Struct({
    name: text,
    sku: text,
    category: text,
    tracking: Schema.Literal('serialised', 'bulk', 'consumable'),
    unit: text,
}).annotations(strict);
/**
 * Editable fields describing one tenant-private product definition.
 *
 * @since 0.0.1
 * @example
 * import type { ProductFields } from '@eventiva/contracts/inventory-product';
 * const skuOf = (fields: ProductFields) => fields.sku;
 */
export type ProductFields = typeof ProductFields.Type;

/**
 * Schema for a persisted tenant-private product; identity and revision remain separate from public manufacturer/model reference records.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { Product } from '@eventiva/contracts/inventory-product';
 * const decodeProduct = Schema.decodeUnknownSync(Product);
 */
export const Product = Schema.Struct({
    id: UuidV7,
    revision: Schema.Int.pipe(Schema.between(1, 2147483647)),
    ...ProductFields.fields,
    archived: Schema.Boolean,
}).annotations(strict);
/**
 * Persisted tenant-private product record with positive revision and archive flag.
 *
 * @since 0.0.1
 * @example
 * import type { Product } from '@eventiva/contracts/inventory-product';
 * const isActive = (product: Product) => !product.archived;
 */
export type Product = typeof Product.Type;

/**
 * Normalize a SKU for case-insensitive duplicate detection while retaining punctuation and internal spaces to match catalogue import behavior.
 *
 * @since 0.0.1
 * @param sku - Raw product SKU string supplied by a caller or import row.
 * @returns Lowercased SKU key used for tenant-local uniqueness checks.
 * @example
 * import { canonicalSku } from '@eventiva/contracts/inventory-product';
 * const key = canonicalSku('MIC-SM58 A');
 */
export const canonicalSku = (sku: string): string => sku.toLowerCase();

/**
 * Feature flag descriptor mapping the legacy `f6-inventory` label onto the dotted flag grammar; defaults off until explicitly enabled.
 *
 * @since 0.0.1
 * @example
 * import { inventoryFlag } from '@eventiva/contracts/inventory-product';
 * const flagKey = inventoryFlag.key;
 */
export const inventoryFlag = {
    key: 'inventory.f6-inventory',
    description: 'Tenant-private product catalogue; issue label f6-inventory. Keep off until separately enabled.',
    owner: 'inventory',
    safeDefault: false,
};

/**
 * Schema union of fixed public product errors omitting competing products, private SKUs, and database diagnostics.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ProductFailure } from '@eventiva/contracts/inventory-product';
 * const dup = Schema.decodeUnknownSync(ProductFailure)({ _tag: 'DuplicateSku' });
 */
export const ProductFailure = Schema.Union(
    Schema.TaggedStruct('DuplicateSku', {}),
    Schema.TaggedStruct('ProductNotFound', {}),
    Schema.TaggedStruct('ProductArchived', {}),
    Schema.TaggedStruct('RevisionConflict', {}),
    Schema.TaggedStruct('ProductUnavailable', {})
);
/**
 * Tagged failure union returned by tenant-private product actions.
 *
 * @since 0.0.1
 * @example
 * import type { ProductFailure } from '@eventiva/contracts/inventory-product';
 * const tagOf = (failure: ProductFailure) => failure._tag;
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
 * Action specification creating a tenant-private product under a client-generated UUIDv7; the action host owns approval, authorization, and durable replay.
 *
 * @since 0.0.1
 * @example
 * import { CreateProduct } from '@eventiva/contracts/inventory-product';
 * const name = CreateProduct.name;
 */
export const CreateProduct = define('inventory.product.create', {
    ...shared,
    description: 'Create a tenant-private product without adding stock.',
    permission: 'inventory.catalogue.write',
    sideEffect: 'write',
    input: Schema.Struct({ id: UuidV7, product: ProductFields }).annotations(strict),
    output: Product,
});

/**
 * Action specification replacing editable product metadata at an expected revision; archive state and identity cannot be changed here.
 *
 * @since 0.0.1
 * @example
 * import { UpdateProduct } from '@eventiva/contracts/inventory-product';
 * const name = UpdateProduct.name;
 */
export const UpdateProduct = define('inventory.product.update', {
    ...shared,
    description: 'Update tenant-private product metadata at the expected revision.',
    permission: 'inventory.catalogue.write',
    sideEffect: 'write',
    input: Schema.Struct({ id: UuidV7, revision, product: ProductFields }).annotations(strict),
    output: Product,
});

/**
 * Action specification archiving a product while preserving its identity and reserving its SKU so hidden SKU reuse cannot occur.
 *
 * @since 0.0.1
 * @example
 * import { ArchiveProduct } from '@eventiva/contracts/inventory-product';
 * const name = ArchiveProduct.name;
 */
export const ArchiveProduct = define('inventory.product.archive', {
    ...shared,
    description: 'Archive a tenant-private product while retaining its identity and SKU.',
    permission: 'inventory.catalogue.write',
    sideEffect: 'write',
    input: Schema.Struct({ id: UuidV7, revision }).annotations(strict),
    output: Product,
});

/**
 * Action specification fetching a single tenant-private product, including archived records for authorized historical inspection.
 *
 * @since 0.0.1
 * @example
 * import { GetProduct } from '@eventiva/contracts/inventory-product';
 * const name = GetProduct.name;
 */
export const GetProduct = define('inventory.product.get', {
    ...shared,
    description: 'Get a tenant-private product, including its archive state.',
    permission: 'inventory.catalogue.read',
    sideEffect: 'read',
    input: Schema.Struct({ id: UuidV7 }).annotations(strict),
    output: Product,
});

/**
 * Action specification paging through authorized products; archive filtering may yield an empty page alongside a continuation cursor.
 *
 * @since 0.0.1
 * @example
 * import { ListProducts } from '@eventiva/contracts/inventory-product';
 * const name = ListProducts.name;
 */
export const ListProducts = define('inventory.product.list', {
    ...shared,
    description: 'List tenant-private products by optional exact category and archive visibility.',
    permission: 'inventory.catalogue.read',
    sideEffect: 'read',
    input: Schema.Struct({
        category: Schema.optional(text),
        after: Schema.optional(UuidV7),
        limit: Schema.Int.pipe(Schema.between(1, 100)),
        includeArchived: Schema.Boolean,
    }).annotations(strict),
    output: Schema.Struct({ products: Schema.Array(Product), next: Schema.NullOr(UuidV7) }).annotations(strict),
});

/**
 * Canonical specification tuple driving product module registration and action-inventory parity without registering kit or stock actions.
 *
 * @since 0.0.1
 * @example
 * import { productActions } from '@eventiva/contracts/inventory-product';
 * const names = productActions.map((spec) => spec.name);
 */
export const productActions = [CreateProduct, UpdateProduct, ArchiveProduct, ListProducts, GetProduct] as const;
