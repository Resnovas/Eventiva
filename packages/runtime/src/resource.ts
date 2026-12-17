/**
 * @file packages/runtime/src/resource.ts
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

import { Caller, type CallerIdentity } from '@eventiva/contracts/caller';
import { CurrentTenant, StorageFailure, UuidV7 } from '@eventiva/contracts/storage';
import {
    canonicalDefinition,
    decodeResource,
    resourceFieldSchema,
    validateDefinition,
    ResourceFailure,
    ResourceProviderIdentity,
    Resources,
    type Fields,
    type Resource,
    type ResourceDefinition,
    type ResourceOperation,
    type ResourceProvider,
    type ResourceQuery,
    type ResourceRecord,
    type ResourceValue,
} from '@eventiva/contracts/resource';
import { Effect, FiberRef, Layer, Option, Redacted, Ref, Schema } from 'effect';

/** Expose bounded resource diagnostics while keeping an optional underlying error redacted. */
const failure = (reason: ResourceFailure['reason'], detail: string, cause?: Error) =>
    new ResourceFailure({ reason, detail, ...(cause ? { cause: Redacted.make(cause) } : {}) });
/** Strictly decode resource-boundary values and retain validation causes only in the redacted failure field. */
const decode = <A, I>(schema: Schema.Schema<A, I>, input: I) =>
    Schema.decodeUnknown(schema)(input, { onExcessProperty: 'error' }).pipe(
        Effect.mapError(
            /** Keep rejected values and schema internals out of the public resource diagnostic. */ (cause) =>
                failure('invalid-value', 'Schema validation failed', cause)
        )
    );

/** Authorize a current tenant caller for a resource operation; transaction scope uses the explicit wildcard target. */
type ResourceAuthorize = (
    caller: CallerIdentity,
    resource: string,
    operation: ResourceOperation
) => Effect.Effect<void, ResourceFailure>;

/** The composed provider routing, live policy and validated active catalogue every resource operation is checked against. */
interface ResourceContext {
    /** Tenant and provider key that names this policy in stored replay evidence, independent of provider version. */
    readonly key: string;
    readonly tenant: ResourceProvider['tenant'];
    readonly driver: ResourceProvider['driver'];
    readonly storage: ResourceProvider['storage'];
    readonly authorize: ResourceAuthorize;
    readonly catalog: ReadonlyMap<string, ResourceDefinition>;
}

/**
 * One Resource authorization a mutation handler passed, stored with its idempotent result so replay can ask again.
 *
 * @since 0.0.1
 * @example
 * const access = Schema.decodeUnknownSync(ResourceAccess)({ provider: '["t","m","i"]', resource: '*', operation: 'transaction' });
 */
export const ResourceAccess = Schema.Struct({
    provider: Schema.String,
    resource: Schema.String,
    operation: Schema.Literal('read', 'write', 'history', 'transaction'),
});
/**
 * A stored Resource authorization: provider key, resource identifier or transaction wildcard, and operation.
 *
 * @since 0.0.1
 */
export type ResourceAccess = typeof ResourceAccess.Type;

/** The open recording, if any, that collects Resource checks the current handler passes. */
const accessLog = FiberRef.unsafeMake<Option.Option<Ref.Ref<ReadonlyArray<ResourceAccess>>>>(Option.none());

/** Composed providers by stored key; more than one live composition of a key must all allow a replayed access. */
const liveProviders = new Map<string, Set<ResourceContext>>();

/**
 * Validate every active definition once and reject duplicate identifiers.
 *
 * @param provider - The composed provider whose active definitions are admitted.
 * @returns The active-definition catalogue keyed by resource identifier.
 */
const activeCatalog = (provider: ResourceProvider) =>
    Effect.gen(
        /** A named provider may expose only its validated active composed definitions. */ function* () {
            const catalog = new Map<string, ResourceDefinition>();
            for (const input of provider.definitions) {
                const definition = yield* validateDefinition(input);
                if (catalog.has(definition.id))
                    return yield* failure('invalid-definition', 'Duplicate active resource');
                catalog.set(definition.id, definition);
            }
            return catalog;
        }
    );
/**
 * Require matching ambient caller/tenant scope before consulting the composition-supplied live policy.
 *
 * @param context - The provider routing and live policy.
 * @param id - The resource identifier, or the transaction wildcard.
 * @param operation - The requested resource operation.
 * @returns Success when the ambient caller and tenant match the provider and policy allows the operation.
 */
const check = (context: ResourceContext, id: string, operation: ResourceOperation) =>
    Effect.gen(
        /**
         * Reject absent or cross-tenant context before resource authorization can grant access.
         *
         * Provider routing is fixed at composition; neither ambient service may select another tenant's driver.
         */ function* () {
            const caller = yield* Effect.serviceOption(Caller);
            const current = yield* Effect.serviceOption(CurrentTenant);
            if (
                Option.isNone(caller) ||
                caller.value.tenant !== context.tenant ||
                Option.isNone(current) ||
                current.value.id !== context.tenant
            )
                return yield* failure('denied', 'Authenticated tenant scope does not match this resource provider');
            yield* context.authorize(caller.value, id, operation);
            const log = yield* FiberRef.get(accessLog);
            if (Option.isSome(log))
                yield* Ref.update(
                    log.value,
                    /** Append the passed check under this provider's stored key. */ (entries) => [
                        ...entries,
                        { provider: context.key, resource: id, operation },
                    ]
                );
        }
    );

/**
 * Run an effect and collect, without duplicates, every Resource authorization it passes.
 *
 * @param effect - The handler run whose Resource checks a later replay must repeat.
 * @returns The effect's value and the Resource authorizations it passed.
 * @since 0.0.1
 * @example
 * const { value, accesses } = yield* recordResourceAccess(prepared.run);
 */
export const recordResourceAccess = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(
        /** Scope a fresh log to this run so nested mutations keep their own evidence. */ function* () {
            const log = yield* Ref.make<ReadonlyArray<ResourceAccess>>([]);
            const value = yield* Effect.locally(effect, accessLog, Option.some(log));
            const unique = new Map(
                (yield* Ref.get(log)).map(
                    /** Key each access by its whole value so repeated checks are stored once. */ (access) => [
                        JSON.stringify(access),
                        access,
                    ]
                )
            );
            return { value, accesses: [...unique.values()] };
        }
    );

/**
 * Ask each live provider policy again for a stored Resource authorization, as a fresh handler run would.
 *
 * @param caller - The freshly resolved caller replaying the stored result.
 * @param accesses - The Resource authorizations the original handler passed.
 * @returns Success only when every provider is still composed and still allows every access.
 * @since 0.0.1
 * @example
 * yield* recheckResourceAccess(caller, record.resources);
 */
export const recheckResourceAccess = (caller: CallerIdentity, accesses: ReadonlyArray<ResourceAccess>) =>
    Effect.forEach(
        accesses,
        /** A replay never outlives the provider or policy that admitted the original handler. */ (access) =>
            Effect.gen(
                /** Fail closed when the provider is gone or its tenant no longer matches the caller. */ function* () {
                    const contexts = [...(liveProviders.get(access.provider) ?? [])];
                    if (contexts.length === 0) return yield* failure('denied', 'Resource provider is not composed');
                    for (const context of contexts) {
                        if (caller.tenant !== context.tenant)
                            return yield* failure('denied', 'Caller tenant does not match this resource provider');
                        yield* context.authorize(caller, access.resource, access.operation);
                    }
                }
            ),
        { discard: true }
    );
/**
 * Authorize access only through the exact currently composed definition, including its ownership/version pins.
 *
 * @param context - The provider routing, policy and active catalogue.
 * @param input - The requested resource declaration.
 * @param operation - The requested resource operation.
 * @returns The detached validated request, once it matches the active canonical declaration.
 */
const resolve = (context: ResourceContext, input: Resource, operation: ResourceOperation) =>
    Effect.gen(
        /**
         * Validate requested structure and policy before comparing it with the provider's active canonical declaration.
         *
         * Matching an id alone cannot permit an older or independently altered field schema to reach the driver.
         * Give drivers the detached validated request, never the catalogue that admits later calls.
         */ function* () {
            const requested = yield* validateDefinition(input);
            yield* check(context, requested.id, operation);
            const definition = context.catalog.get(requested.id);
            if (!definition || canonicalDefinition(definition) !== canonicalDefinition(requested))
                return yield* failure('schema-mismatch', 'Only the active composed declaration can access resources');
            return requested;
        }
    );
/**
 * Join the provider's storage transaction, sanitizing storage errors while preserving domain failures.
 * The SQL owner reports a foreign or unowned ambient transaction as the `resource-provider-boundary`
 * operation; that refusal is a denial, as on the driver's own read checks, not a storage outage.
 *
 * @param context - The provider whose storage owns the transaction.
 * @param effect - The effect to run inside the transaction.
 * @returns The effect's result, with infrastructure failures translated to resource failures.
 */
const transaction = <A, E, R>(context: ResourceContext, effect: Effect.Effect<A, E, R>) =>
    context.storage
        .transaction(effect)
        .pipe(
            Effect.mapError(
                /** Translate only infrastructure failure; caller effects retain their declared error contract. */ (
                    cause
                ) =>
                    cause instanceof StorageFailure
                        ? cause.operation === 'resource-provider-boundary'
                            ? failure('denied', 'Resource operation cannot inherit an unowned SQL transaction')
                            : failure('storage', 'Resource transaction failed', cause)
                        : cause
            )
        );
/**
 * Revalidate driver data through the requested active field types while preserving stored record metadata.
 *
 * @param resource - The requested active resource.
 * @param row - The stored driver row.
 * @returns The row with its value decoded to the resource's typed representation.
 */
const record = <F extends Fields>(resource: Resource<F>, row: ResourceRecord<Fields>) =>
    decodeResource(resource, row.value).pipe(
        Effect.map(
            /** Replace only the untyped stored value with its decoded typed representation. */ (
                value
            ): ResourceRecord<F> => ({ ...row, value })
        )
    );
/**
 * Require portable UUIDv7 record identity before invoking the persistence driver.
 *
 * @param id - The record identifier.
 * @returns The decoded UUIDv7.
 */
const recordId = (id: string) => decode(UuidV7, id);
/**
 * Read one authorized active-schema record, returning absence without fabricating a row.
 *
 * @param context - The provider routing, policy and active catalogue.
 * @param resource - The requested active resource.
 * @param id - The record identifier.
 * @returns The typed record, or undefined when it does not exist.
 */
const getRecord = <F extends Fields>(context: ResourceContext, resource: Resource<F>, id: string) =>
    Effect.gen(
        /**
         * Check policy and identifier before reading, then validate any stored value against the active resource.
         *
         * Authorization precedes lookup so record existence cannot bypass tenant/resource policy.
         */ function* () {
            yield* resolve(context, resource, 'read');
            yield* recordId(id);
            const row = yield* context.driver.get(resource.id, id);
            return row ? yield* record(resource, row) : undefined;
        }
    ).pipe(Effect.withSpan('resource.get', { captureStackTrace: false }));
/** The bounded equality/cursor/limit request shape accepted from callers. */
const QueryRequest = Schema.Struct({
    where: Schema.optionalWith(
        Schema.Struct({
            field: Schema.String,
            equals: Schema.Union(Schema.String, Schema.Number, Schema.Boolean),
        }),
        { exact: true }
    ),
    after: Schema.optionalWith(UuidV7, { exact: true }),
    limit: Schema.Number.pipe(Schema.int(), Schema.between(1, 100)),
});
/**
 * Execute a bounded equality/page query after validating filter values against the active field schema.
 *
 * @param context - The provider routing, policy and active catalogue.
 * @param resource - The requested active resource.
 * @param query - The caller's equality, cursor and limit.
 * @returns One page of typed records in the driver's order.
 */
const queryRecords = <F extends Fields>(context: ResourceContext, resource: Resource<F>, query: ResourceQuery<F>) =>
    Effect.gen(
        /**
         * Reject unknown fields, invalid filter values and out-of-range paging before asking the driver.
         *
         * The portable field codec, not a driver's coercion behavior, defines legal equality values.
         */ function* () {
            const definition = yield* resolve(context, resource, 'read');
            const request = yield* decode(QueryRequest, query);
            if (request.where) {
                const field = definition.fields[request.where.field];
                if (!field) return yield* failure('invalid-value', 'Unknown query field');
                yield* decode(resourceFieldSchema(field), request.where.equals);
            }
            const rows = yield* context.driver.query(definition, request);
            return yield* Effect.forEach(
                rows,
                /** Validate each returned row without changing the driver's page order. */ (row) =>
                    record(resource, row)
            );
        }
    ).pipe(Effect.withSpan('resource.query', { captureStackTrace: false }));
/**
 * Create a fully decoded value with revision zero as the absence precondition, within the provider transaction.
 *
 * @param context - The provider routing, policy and active catalogue.
 * @param resource - The requested active resource.
 * @param id - The new record identifier.
 * @param value - The complete record value.
 * @returns The created typed record.
 */
const createRecord = <F extends Fields>(
    context: ResourceContext,
    resource: Resource<F>,
    id: string,
    value: ResourceValue<F>
) =>
    Effect.gen(
        /**
         * Authorize and validate before atomically writing a new record and decoding its stored result.
         *
         * Revision zero is a creation precondition; the driver must reject replacement of an existing record.
         */ function* () {
            const definition = yield* resolve(context, resource, 'write');
            yield* recordId(id);
            const data = yield* decodeResource(resource, value);
            return yield* transaction(
                context,
                context.driver
                    .write(definition, id, 0, data)
                    .pipe(
                        Effect.flatMap(
                            /** Validate the persisted result before allowing the creation transaction to finish. */ (
                                row
                            ) => record(resource, row)
                        )
                    )
            );
        }
    ).pipe(Effect.withSpan('resource.create', { captureStackTrace: false }));
/** An optimistic partial change: the expected current revision and the fields it replaces. */
interface RecordChange<F extends Fields> {
    readonly revision: number;
    readonly patch: Partial<ResourceValue<F>>;
}
/**
 * Apply a validated partial patch only at the expected revision; validate the merged full record atomically.
 *
 * @param context - The provider routing, policy and active catalogue.
 * @param resource - The requested active resource.
 * @param id - The record identifier.
 * @param change - The expected revision and partial patch.
 * @returns The updated typed record.
 */
const updateRecord = <F extends Fields>(
    context: ResourceContext,
    resource: Resource<F>,
    id: string,
    change: RecordChange<F>
) =>
    Effect.gen(
        /**
         * Validate mutation intent before entering the provider transaction's read/merge/compare-and-set boundary.
         *
         * Patch decoding permits omitted required fields, but never makes the final stored value a partial record.
         */ function* () {
            const definition = yield* resolve(context, resource, 'write');
            yield* recordId(id);
            yield* decode(Schema.Number.pipe(Schema.int(), Schema.between(1, 2147483646)), change.revision);
            const changes = yield* decodeResource(resource, change.patch, true);
            return yield* transaction(
                context,
                Effect.gen(
                    /**
                     * Reject stale/missing rows and validate the complete merged value before the revision-checked
                     * write.
                     *
                     * Read/merge/write share a transaction; the write's revision precondition still guards concurrent
                     * changes.
                     */ function* () {
                        const previous = yield* context.driver.get(resource.id, id);
                        if (!previous || previous.revision !== change.revision)
                            return yield* failure('conflict', 'Missing record or stale revision');
                        const value = yield* decodeResource(resource, {
                            ...previous.value,
                            ...changes,
                        });
                        return yield* record(
                            resource,
                            yield* context.driver.write(definition, id, change.revision, value)
                        );
                    }
                )
            );
        }
    ).pipe(Effect.withSpan('resource.update', { captureStackTrace: false }));
/**
 * Build the Resources service over one provider's routing, policy and active catalogue.
 *
 * @param context - The provider routing, policy and active catalogue.
 * @returns The Resources service.
 */
const resourcesOf = (context: ResourceContext) =>
    Resources.of({
        /** Read one authorized active-schema record, returning absence without fabricating a row. */
        get: (resource, id) => getRecord(context, resource, id),
        /** Execute a bounded equality/page query after validating filter values against the active field schema. */
        query: (resource, query) => queryRecords(context, resource, query),
        /** Create a fully decoded value with revision zero as the absence precondition, within the provider transaction. */
        create: (resource, id, value) => createRecord(context, resource, id, value),
        /** Apply a validated partial patch only at the expected revision; validate the merged full record atomically. */
        update: (resource, id, revision, patch) => updateRecord(context, resource, id, { revision, patch }),
        /** Return authorized append-only history as stored, without decoding old values through today's field schema. */
        history: (resource, id) =>
            Effect.gen(
                /**
                 * Require history-specific policy and a valid id before exposing driver history.
                 *
                 * History is not a current-record read: historical entries retain the schemas/version pins that wrote
                 * them.
                 */ function* () {
                    yield* resolve(context, resource, 'history');
                    yield* recordId(id);
                    return yield* context.driver.history(resource.id, id);
                }
            ).pipe(Effect.withSpan('resource.history', { captureStackTrace: false })),
        /** Authorize wildcard transaction scope and run the supplied effect under this provider's atomic storage owner. */
        transaction: (effect) =>
            Effect.gen(
                /**
                 * Require transaction authority before entering the provider's storage transaction.
                 *
                 * Check the wildcard transaction capability before the driver can reuse or acquire a transaction.
                 */ function* () {
                    yield* check(context, '*', 'transaction');
                    return yield* transaction(context, effect);
                }
            ).pipe(Effect.withSpan('resource.transaction', { captureStackTrace: false })),
    });

/** App/kernel composition supplies a named provider and live policy; integrations never depend on runtime. */
export const resourceRuntime = (
    provider: ResourceProvider,
    /** Authorize this provider's current tenant caller for a resource operation; transaction scope uses the explicit wildcard target. */
    authorize: (
        caller: CallerIdentity,
        resource: string,
        operation: ResourceOperation
    ) => Effect.Effect<void, ResourceFailure>
) =>
    Layer.scoped(
        Resources,
        Effect.gen(
            /**
             * Build a validated active-definition catalogue and enforce tenant/policy checks before driver access.
             *
             * A named provider may expose only its validated active composed definitions, never arbitrary
             * caller-supplied schemas.
             */ function* () {
                const identity = yield* decode(ResourceProviderIdentity, provider.identity);
                const { tenant, driver, storage } = provider;
                const catalog = yield* activeCatalog(provider);
                const key = JSON.stringify([tenant, identity.key.module, identity.key.instance]);
                const context: ResourceContext = { key, tenant, driver, storage, authorize, catalog };
                yield* Effect.acquireRelease(
                    Effect.sync(
                        /** Join the live compositions of this key. */ () =>
                            liveProviders.set(key, (liveProviders.get(key) ?? new Set()).add(context))
                    ),
                    /** Forget this composition so a stored access cannot reach a released policy. */ () =>
                        Effect.sync(
                            /** Drop the key once no composition of it remains. */ () => {
                                const contexts = liveProviders.get(key);
                                contexts?.delete(context);
                                if (contexts?.size === 0) liveProviders.delete(key);
                            }
                        )
                );
                return resourcesOf(context);
            }
        )
    );
