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
import { define } from './action.ts';
import { inventoryFlag } from './inventory-product.ts';
import { UuidV7 } from './storage.ts';

const strict = { parseOptions: { onExcessProperty: 'error' } } as const;

/**
 * Schema for one ordered kit component entry: counted units only, without substitution, rounding, or implied stock.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { KitComponent } from '@eventiva/contracts/inventory-kit';
 * const decodeComponent = Schema.decodeUnknownSync(KitComponent);
 */
export const KitComponent = Schema.Struct({
    product: UuidV7,
    quantity: Schema.Int.pipe(Schema.between(1, 1000000)),
    optional: Schema.Boolean,
}).annotations(strict);
/**
 * Decoded kit component pairing a component product UUID with a positive integer quantity and optionality flag.
 *
 * @since 0.0.1
 * @example
 * import type { KitComponent } from '@eventiva/contracts/inventory-kit';
 * const isRequired = (component: KitComponent) => !component.optional;
 */
export type KitComponent = typeof KitComponent.Type;

/**
 * Bounded list of kit components (at most 100 entries); an empty list explicitly defines a leaf kit and omission is never treated as empty.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { KitComponents } from '@eventiva/contracts/inventory-kit';
 * const leaf = Schema.decodeUnknownSync(KitComponents)([]);
 */
export const KitComponents = Schema.Array(KitComponent).pipe(Schema.maxItems(100));

/**
 * Schema for a product's kit composition; the product keeps its identity while this independent positive revision tracks only its composition.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { Kit } from '@eventiva/contracts/inventory-kit';
 * const decodeKit = Schema.decodeUnknownSync(Kit);
 */
export const Kit = Schema.Struct({
    id: UuidV7,
    revision: Schema.Int.pipe(Schema.between(1, 2147483647)),
    components: KitComponents,
}).annotations(strict);
/**
 * Persisted kit composition record keyed by product UUID and composition revision.
 *
 * @since 0.0.1
 * @example
 * import type { Kit } from '@eventiva/contracts/inventory-kit';
 * const componentCount = (kit: Kit) => kit.components.length;
 */
export type Kit = typeof Kit.Type;

/**
 * Closed union of kit action errors omitting private conflicting rows, product metadata, and storage diagnostics.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { KitFailure } from '@eventiva/contracts/inventory-kit';
 * const cycle = Schema.decodeUnknownSync(KitFailure)({ _tag: 'KitCycle' });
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
 * Tagged failure union returned by kit definition and lookup actions.
 *
 * @since 0.0.1
 * @example
 * import type { KitFailure } from '@eventiva/contracts/inventory-kit';
 * const tagOf = (failure: KitFailure) => failure._tag;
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
 * Action specification replacing an entire kit component list at a composition revision; revision zero creates, and positive revisions compare-and-set.
 *
 * @since 0.0.1
 * @example
 * import { DefineKit } from '@eventiva/contracts/inventory-kit';
 * const actionName = DefineKit.name;
 */
export const DefineKit = define('inventory.kit.define', {
    ...shared,
    description: 'Replace an existing private product kit composition without changing stock.',
    permission: 'inventory.catalogue.write',
    sideEffect: 'write',
    input: Schema.Struct({
        id: UuidV7,
        revision: Schema.Int.pipe(Schema.between(0, 2147483646)),
        components: KitComponents,
    }).annotations(strict),
    output: Kit,
});

/**
 * Action specification reading a recorded kit composition even after product archival; makes no stock or fulfilment claim.
 *
 * @since 0.0.1
 * @example
 * import { GetKit } from '@eventiva/contracts/inventory-kit';
 * const actionName = GetKit.name;
 */
export const GetKit = define('inventory.kit.get', {
    ...shared,
    description: 'Read a recorded tenant-private kit composition, not available stock.',
    permission: 'inventory.catalogue.read',
    sideEffect: 'read',
    input: Schema.Struct({ id: UuidV7 }).annotations(strict),
    output: Kit,
});
