/**
 * @file packages/runtime/src/inventory-product.ts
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

import type { ActionSpec, Input } from '@eventiva/contracts/action';
import { Authorizer, Caller, type CallerIdentity } from '@eventiva/contracts/caller';
import { Flags } from '@eventiva/contracts/flags';
import {
    ArchiveProduct,
    canonicalSku,
    CreateProduct,
    GetProduct,
    inventoryFlag,
    ListProducts,
    Product,
    ProductFailure,
    productActions,
    UpdateProduct,
} from '@eventiva/contracts/inventory-product';
import { declareResource, Resources, type ResourceRecord } from '@eventiva/contracts/resource';
import { CurrentTenant } from '@eventiva/contracts/storage';
import { type Context, Data, Effect, Option, Schema } from 'effect';
import { implement } from './action.ts';
import { IdentityResolver } from './invocation.ts';

/** Declare the private product and serialization guard together; only common product actions may mutate either resource. */
export const productResources = Effect.gen(
    /**
     * Retain canonical SKU separately from presentation; the guard's revision is the lock, not its boolean payload.
     *
     * Existing Resources has no unique-field contract; a separate guard must serialize uniqueness reads.
     */ function* () {
        const products = yield* declareResource({
            id: 'inventory.product',
            owner: 'inventory',
            moduleVersion: '1.0.0',
            fields: {
                name: { type: 'text', optional: false },
                sku: { type: 'text', optional: false },
                skuKey: { type: 'text', optional: false },
                category: { type: 'text', optional: false },
                tracking: { type: 'text', optional: false },
                unit: { type: 'text', optional: false },
                archived: { type: 'boolean', optional: false },
            },
        });
        const guard = yield* declareResource({
            id: 'inventory.product-guard',
            owner: 'inventory',
            moduleVersion: '1.0.0',
            fields: { marker: { type: 'boolean', optional: false } },
        });
        return { products, guard };
    }
);
const guardId = '019b0000-0000-7000-8000-000000000001';
/** Only a failed guard create/CAS permits retry; product revision errors and infrastructure failures do not. */
class GuardConflict extends Data.TaggedError('ProductGuardConflict') {}

/** Trusted tenant infrastructure one product module captures; caller authority stays per-invocation and revocable. */
interface ProductContext {
    readonly resources: Context.Tag.Service<typeof Resources>;
    readonly tenant: Context.Tag.Service<typeof CurrentTenant>;
    readonly identity: Context.Tag.Service<typeof IdentityResolver>;
    readonly authorizer: Context.Tag.Service<typeof Authorizer>;
    readonly flags: Context.Tag.Service<typeof Flags>;
    readonly products: Effect.Effect.Success<typeof productResources>['products'];
    readonly guard: Effect.Effect.Success<typeof productResources>['guard'];
}

/** One product invocation: its exact action specification, detached decoded input and whether it takes the guard. */
interface ProductRequest<S extends ActionSpec> {
    readonly spec: S & { readonly input: Schema.Schema<Input<S>, Schema.Schema.Encoded<S['input']>> };
    readonly input: Input<S>;
    readonly write?: boolean;
}

/**
 * Decode stored metadata and deliberately omit the internal canonical SKU column from public output.
 *
 * @param row - One stored product row.
 * @returns The public product projection.
 */
const output = (row: ResourceRecord<ProductContext['products']['fields']>) =>
    Schema.decodeUnknown(Product)({
        id: row.id,
        revision: row.revision,
        name: row.value.name,
        sku: row.value.sku,
        category: row.value.category,
        tracking: row.value.tracking,
        unit: row.value.unit,
        archived: row.value.archived,
    });

/**
 * Decide whether a refreshed identity changed any security dimension of the presented caller or left the route.
 *
 * @param caller - The freshly resolved caller.
 * @param presented - The caller as presented on this invocation.
 * @param tenant - The composed tenant id.
 * @returns True when the refreshed identity must be refused.
 */
const identityChanged = (caller: CallerIdentity, presented: CallerIdentity, tenant: string) =>
    caller.subject !== presented.subject ||
    caller.session !== presented.session ||
    caller.tenant !== presented.tenant ||
    caller.tenant !== tenant ||
    caller.kind !== presented.kind ||
    caller.onBehalfOf !== presented.onBehalfOf;

/**
 * Recheck on transaction entry and after lock waits; no admitted policy snapshot grants lasting access.
 *
 * @param context - The module's trusted infrastructure.
 * @param spec - The action being authorized.
 * @param presented - The presented caller.
 * @param encoded - The detached encoded input policy decodes its own target from.
 * @returns The refreshed caller once every check passes.
 */
const refreshProductAuthority = <S extends ActionSpec>(
    context: ProductContext,
    spec: ProductRequest<S>['spec'],
    presented: CallerIdentity,
    encoded: string
) =>
    Effect.gen(
        /**
         * Recheck on transaction entry and after lock waits; no admitted policy snapshot grants lasting access.
         *
         * Waiting for a guard or retry can outlive a grant, so admission alone is insufficient.
         */ function* () {
            const caller = yield* context.identity.resolve(presented);
            if (identityChanged(caller, presented, context.tenant.id))
                return yield* Effect.fail({ _tag: 'ProductUnavailable' } as const);
            if (!(yield* context.flags.evaluate(inventoryFlag)).value)
                return yield* Effect.fail({ _tag: 'ProductUnavailable' } as const);
            yield* context.authorizer.canInvoke(caller, spec);
            yield* context.authorizer.check(caller, spec, yield* Schema.decode(Schema.parseJson(spec.input))(encoded));
            return caller;
        }
    );

/**
 * Always acquire the tenant singleton before any product read/write, including first initialization.
 *
 * @param context - The module's trusted infrastructure.
 * @returns Success once the guard row is created or advanced; a guard conflict becomes a retryable GuardConflict.
 */
const lockProducts = (context: ProductContext) =>
    Effect.gen(
        /** Every mutation uses guard-first ordering; uniqueness reads cannot precede it. */ function* () {
            const { resources, guard } = context;
            const previous = yield* resources.get(guard, guardId);
            yield* (
                previous
                    ? resources.update(guard, guardId, previous.revision, {
                          marker: true,
                      })
                    : resources.create(guard, guardId, { marker: true })
            ).pipe(
                Effect.mapError(
                    /** Retry only a recognized guard CAS/initialization conflict, after the enclosing transaction rolls back. */ (
                        error
                    ) => (error.reason === 'conflict' ? new GuardConflict() : error)
                )
            );
        }
    );

/**
 * Authorize fresh identity inside each transaction before taking the guard; arbitrary failures never become retryable conflicts.
 *
 * Only CAS conflicts retry a complete transaction, at most four total attempts. Storage/deadlock failures fail closed.
 *
 * @param context - The module's trusted infrastructure.
 * @param request - The invocation's specification, input and write mode.
 * @param work - The handler body.
 * @returns The handler result, or only a declared product failure.
 */
const runProduct = <S extends ActionSpec, A, E>(
    context: ProductContext,
    request: ProductRequest<S>,
    work: Effect.Effect<A, E, Caller | CurrentTenant>
) =>
    Effect.gen(
        /**
         * Refuse session or tenant changes rather than redirect a captured provider to a newly resolved tenant.
         *
         * Policy observers receive disposable decoded targets, never the metadata subsequently persisted.
         */ function* () {
            const ambient = yield* Effect.serviceOption(Caller);
            if (Option.isNone(ambient)) return yield* Effect.fail({ _tag: 'ProductUnavailable' } as const);
            const presented = ambient.value;
            const encoded = yield* Schema.encode(Schema.parseJson(request.spec.input))(request.input);
            const authorize = refreshProductAuthority(context, request.spec, presented, encoded);
            const caller = yield* authorize;
            return yield* context.resources
                .transaction(
                    Effect.gen(
                        /**
                         * Always acquire the tenant singleton before any product read/write, including first
                         * initialization.
                         *
                         * Every mutation uses guard-first ordering; uniqueness reads cannot precede it.
                         */ function* () {
                            if (request.write === true) yield* lockProducts(context);
                            yield* authorize;
                            return yield* work;
                        }
                    )
                )
                .pipe(Effect.provideService(Caller, caller), Effect.provideService(CurrentTenant, context.tenant));
        }
    ).pipe(
        Effect.retry({
            times: 3,
            /** Never retry policy, domain or arbitrary storage failure. */
            while: (error) => error instanceof GuardConflict,
        }),
        Effect.mapError(
            /** Preserve declared domain outcomes, hiding all policy/storage/decoder diagnostics. */ (
                error
            ): ProductFailure => (Schema.is(ProductFailure)(error) ? error : { _tag: 'ProductUnavailable' })
        )
    );

/**
 * Resolve one exact tenant record; missing identity and stale revision remain distinct public outcomes.
 *
 * @param context - The module's trusted infrastructure.
 * @param id - The product id.
 * @param revision - The current revision an edit requires, or undefined for a historical read.
 * @returns The stored product row.
 */
const existing = (context: ProductContext, id: string, revision?: number) =>
    Effect.gen(
        /**
         * Archive is terminal in this slice and cannot be changed through metadata replacement.
         *
         * Edits require a current revision, while historical reads intentionally retain archived access.
         */ function* () {
            const row = yield* context.resources.get(context.products, id);
            if (!row) return yield* Effect.fail({ _tag: 'ProductNotFound' } as const);
            if (revision !== undefined && row.revision !== revision)
                return yield* Effect.fail({ _tag: 'RevisionConflict' } as const);
            if (revision !== undefined && row.value.archived)
                return yield* Effect.fail({ _tag: 'ProductArchived' } as const);
            return row;
        }
    );

/**
 * Query only after guard acquisition; archived records retain their key and rename may keep its own key.
 *
 * @param context - The module's trusted infrastructure.
 * @param sku - The SKU to reserve.
 * @param own - The product being renamed, which may keep its own key.
 * @returns Success when no other product owns the canonical SKU.
 */
const unique = (context: ProductContext, sku: string, own?: string) =>
    context.resources
        .query(context.products, { where: { field: 'skuKey', equals: canonicalSku(sku) }, limit: 2 })
        .pipe(
            Effect.flatMap(
                /** A competing identity, even archived, owns this key until a separately authorized future policy changes it. */ (
                    rows
                ) =>
                    rows.some(/** Ignore only the exact product being renamed. */ (row) => row.id !== own)
                        ? Effect.fail({ _tag: 'DuplicateSku' } as const)
                        : Effect.void
            )
        );

/**
 * Preserve client identity without permitting replacement.
 *
 * @param context - The module's trusted infrastructure.
 * @param input - The new product.
 * @returns The created product.
 */
const createProduct = (context: ProductContext, input: Input<typeof CreateProduct>) =>
    Effect.gen(
        /**
         * Preserve client identity without permitting replacement.
         *
         * Even a matching SKU cannot turn create into replacement of an existing identity.
         */ function* () {
            if (yield* context.resources.get(context.products, input.id))
                return yield* Effect.fail({ _tag: 'RevisionConflict' } as const);
            yield* unique(context, input.product.sku);
            return yield* output(
                yield* context.resources.create(context.products, input.id, {
                    ...input.product,
                    skuKey: canonicalSku(input.product.sku),
                    archived: false,
                })
            );
        }
    );

/**
 * A failed duplicate rename rolls back the guard as well as the product.
 *
 * @param context - The module's trusted infrastructure.
 * @param input - The replacement metadata at its revision.
 * @returns The updated product.
 */
const updateProduct = (context: ProductContext, input: Input<typeof UpdateProduct>) =>
    Effect.gen(
        /**
         * A failed duplicate rename rolls back the guard as well as the product.
         *
         * Revision and new-key checks share the guard so a stale rename cannot displace another product.
         */ function* () {
            yield* existing(context, input.id, input.revision);
            yield* unique(context, input.product.sku, input.id);
            return yield* output(
                yield* context.resources.update(context.products, input.id, input.revision, {
                    ...input.product,
                    skuKey: canonicalSku(input.product.sku),
                })
            );
        }
    );

/**
 * Archive uses the same lock order as creation and rename.
 *
 * @param context - The module's trusted infrastructure.
 * @param input - The product to archive at its revision.
 * @returns The archived product.
 */
const archiveProduct = (context: ProductContext, input: Input<typeof ArchiveProduct>) =>
    Effect.gen(
        /**
         * Archive uses the same lock order as creation and rename.
         *
         * Retain the row and canonical key to prevent misleading reuse after archival.
         */ function* () {
            yield* existing(context, input.id, input.revision);
            return yield* output(
                yield* context.resources.update(context.products, input.id, input.revision, { archived: true })
            );
        }
    );

/**
 * Exact category uses the existing single-field portable query; never invent SQL predicates.
 *
 * @param context - The module's trusted infrastructure.
 * @param input - The page request and filters.
 * @returns One page of visible products and its raw-row continuation cursor.
 */
const listProducts = (context: ProductContext, input: Input<typeof ListProducts>) =>
    Effect.gen(
        /**
         * Exact category uses the existing single-field portable query; never invent SQL predicates.
         *
         * Advance by raw rows, not visible rows, or an archive-filtered page could lose its continuation.
         */ function* () {
            const rows = yield* context.resources.query(context.products, {
                limit: input.limit,
                ...(input.after ? { after: input.after } : {}),
                ...(input.category ? { where: { field: 'category' as const, equals: input.category } } : {}),
            });
            const visible = rows.filter(
                /** Archived products appear only on explicit authorized request. */ (row) =>
                    input.includeArchived || !row.value.archived
            );
            return {
                products: yield* Effect.forEach(visible, output),
                next: rows.length === input.limit ? (rows.at(-1)?.id ?? null) : null,
            };
        }
    );

/**
 * Compose inside an authenticated tenant/session route with its Resources provider and live policy services.
 * Tenant routing is pinned, never selectable by product input. Refresh identity and authorization on every attempt.
 * Register the returned module on that route's common ActionHost; this is not an alternate invocation surface.
 */
export const productModule = Effect.gen(
    /**
     * Capture trusted routing capabilities, not caller-supplied tenant or backend selection.
     *
     * Capture infrastructure only: caller authority must remain per-invocation and revocable.
     */ function* () {
        const resources = yield* Resources;
        const tenant = yield* CurrentTenant;
        const identity = yield* IdentityResolver;
        const authorizer = yield* Authorizer;
        const flags = yield* Flags;
        const { products, guard } = yield* productResources;
        const context: ProductContext = { resources, tenant, identity, authorizer, flags, products, guard };
        return {
            manifest: {
                format: 1,
                id: 'inventory',
                version: '1.0.0',
                description: 'Tenant-private product metadata, without stock.',
                flags: [inventoryFlag],
                actions: productActions.map(/** Register the exact portable action list. */ (action) => action.name),
            },
            actions: [
                implement(
                    CreateProduct,
                    /** Creation and uniqueness share the guard transaction. */ (input) =>
                        runProduct(context, { spec: CreateProduct, input, write: true }, createProduct(context, input))
                ),
                implement(
                    UpdateProduct,
                    /** Replace metadata at the caller's revision, never archive state. */ (input) =>
                        runProduct(context, { spec: UpdateProduct, input, write: true }, updateProduct(context, input))
                ),
                implement(
                    ArchiveProduct,
                    /** Archive retains both private identity and reserved SKU. */ (input) =>
                        runProduct(
                            context,
                            { spec: ArchiveProduct, input, write: true },
                            archiveProduct(context, input)
                        )
                ),
                implement(
                    GetProduct,
                    /** Historical inspection may return archived products. */ (input) =>
                        runProduct(
                            context,
                            { spec: GetProduct, input },
                            existing(context, input.id).pipe(Effect.flatMap(output))
                        )
                ),
                implement(
                    ListProducts,
                    /** Bound scans before archive filtering; preserve cursor even when a page filters empty. */ (
                        input
                    ) => runProduct(context, { spec: ListProducts, input }, listProducts(context, input))
                ),
            ],
        };
    }
);
