/**
 * @file packages/contracts/src/inventory-kit.ts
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
import { inventoryFlag } from './inventory-product.ts';
import { UuidV7 } from './storage.ts';

const strict = { parseOptions: { onExcessProperty: 'error' } } as const;

/**
 * Ordered composition metadata: counted units only, without substitution, rounding or implied stock. `product` is a
 * UUIDv7 product id, `quantity` an integer from 1 to 1000000, `optional` must be stated, and unknown fields are rejected.
 *
 * @since 0.0.1
 * @example
 * const component = yield* Schema.decodeUnknown(KitComponent)({ product, quantity: 2, optional: false });
 */
export const KitComponent = Schema.Struct({
    product: UuidV7,
    quantity: Schema.Int.pipe(Schema.between(1, 1000000)),
    optional: Schema.Boolean,
}).annotations(strict);
/**
 * One decoded counted component of a kit.
 *
 * @since 0.0.1
 * @example
 * const component: KitComponent = { product, quantity: 2, optional: false };
 */
export type KitComponent = typeof KitComponent.Type;

/**
 * Empty explicitly defines a leaf kit; omission is never an implicit empty replacement. At most 100 components,
 * kept in caller order. Duplicate products and cycles depend on other kits, so the runtime checks them, not this schema.
 *
 * @since 0.0.1
 * @example
 * const components = yield* Schema.decodeUnknown(KitComponents)([{ product, quantity: 2, optional: false }]);
 */
export const KitComponents = Schema.Array(KitComponent).pipe(Schema.maxItems(100));

/**
 * The product keeps its identity; this independent positive revision belongs only to its composition. `id` is the
 * kit product's UUIDv7 id, and `revision` runs from 1 to 2147483647.
 *
 * @since 0.0.1
 * @example
 * const kit = yield* Schema.decodeUnknown(Kit)(output);
 */
export const Kit = Schema.Struct({
    id: UuidV7,
    revision: Schema.Int.pipe(Schema.between(1, 2147483647)),
    components: KitComponents,
}).annotations(strict);
/**
 * A decoded kit composition as the kit actions return it.
 *
 * @since 0.0.1
 * @example
 * const required: ReadonlyArray<KitComponent> = kit.components.filter((component) => !component.optional);
 */
export type Kit = typeof Kit.Type;

/**
 * Fixed errors omit private conflicting rows, product metadata and storage diagnostics. Each member is an empty
 * tagged struct: `KitCycle`, `DuplicateComponent`, `KitNotFound`, `ProductNotFound`, `ProductArchived`,
 * `UnsupportedKitUnit`, `RevisionConflict`, `KitLimit` or `KitUnavailable`.
 *
 * @since 0.0.1
 * @example
 * const failure = yield* Schema.decodeUnknown(KitFailure)({ _tag: 'KitCycle' });
 */
export const KitFailure = Schema.Union(
    Schema.TaggedStruct('KitCycle', {}),
    Schema.TaggedStruct('DuplicateComponent', {}),
    Schema.TaggedStruct('KitNotFound', {}),
    Schema.TaggedStruct('ProductNotFound', {}),
    Schema.TaggedStruct('ProductArchived', {}),
    Schema.TaggedStruct('UnsupportedKitUnit', {}),
    Schema.TaggedStruct('RevisionConflict', {}),
    Schema.TaggedStruct('KitLimit', {}),
    Schema.TaggedStruct('KitUnavailable', {})
);
/**
 * One decoded kit action failure, identified by its `_tag` alone.
 *
 * @since 0.0.1
 * @example
 * const conflict: KitFailure = { _tag: 'RevisionConflict' };
 */
export type KitFailure = typeof KitFailure.Type;

const shared = {
    version: 1,
    sensitive: true,
    offline: 'online-only',
    flag: inventoryFlag.key,
    error: KitFailure,
} as const;

/**
 * Replace the entire list at a composition revision; zero creates, positive revisions compare-and-set. `id` is the
 * kit product, and `revision` runs from 0 to 2147483646. Like every kit action it is sensitive, online-only,
 * version 1, gated by `inventoryFlag` and fails with a `KitFailure`.
 *
 * @since 0.0.1
 * @access inventory.catalogue.write
 * @example
 * const kit = yield* host.invoke(DefineKit.name, { id, revision: 0, components }, { idempotencyKey });
 */
export const DefineKit = define('inventory.kit.define', {
    ...shared,
    description: 'Replace an existing private product kit composition without changing stock.',
    permission: 'inventory.catalogue.write',
    sideEffect: 'write',
    rateLimit: RateLimits.write,
    input: Schema.Struct({
        id: UuidV7,
        revision: Schema.Int.pipe(Schema.between(0, 2147483646)),
        components: KitComponents,
    }).annotations(strict),
    output: Kit,
});

/**
 * Read the recorded composition even after product archival; the result makes no fulfilment claim.
 *
 * @since 0.0.1
 * @access inventory.catalogue.read
 * @example
 * const kit = yield* host.invoke(GetKit.name, { id });
 */
export const GetKit = define('inventory.kit.get', {
    ...shared,
    description: 'Read a recorded tenant-private kit composition, not available stock.',
    permission: 'inventory.catalogue.read',
    sideEffect: 'read',
    rateLimit: RateLimits.read,
    input: Schema.Struct({ id: UuidV7 }).annotations(strict),
    output: Kit,
});
