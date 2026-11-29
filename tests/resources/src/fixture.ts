/**
 * @file tests/resources/src/fixture.ts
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

import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SqlClient } from '@effect/sql';
import { ConfigProvider, Context, Effect, FiberRef, Layer, Schema } from 'effect';
import { Caller, type CallerIdentity } from '@eventiva/contracts/caller';
import { SessionId, SubjectId, TenantId } from '@eventiva/contracts/ids';
import {
    declareResource,
    ResourceFailure,
    Resources,
    type ResourceDriver,
    type ResourceProvider,
    type ResourceScope,
} from '@eventiva/contracts/resource';
import { CurrentTenant, type CommitRequest, type CommitResult } from '@eventiva/contracts/storage';
import { load, migrate, type Dialect } from '@eventiva/integrations.sql/migrations';
import { client } from '@eventiva/integrations.sql/postgres';
import { memory } from '@eventiva/integrations.sql/sqlite';
import { resourceRuntime } from '@eventiva/runtime/resource';

/**
 * Produce stable UUIDv7-shaped record, tenant and caller references whose sort order follows the ordinal.
 *
 * @param n - A small fixture ordinal encoded into the final UUID segment.
 * @returns A deterministic UUIDv7 string unique to that ordinal.
 * @since 0.0.1
 * @example
 * const record = id(1);
 */
export const id = (n: number) => `019b0000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;

/**
 * The single tenant every fixture database and provider is bound to.
 *
 * @since 0.0.1
 * @example
 * const scope = { id: tenant };
 */
export const tenant = Schema.decodeUnknownSync(TenantId)(id(900));

/**
 * A second tenant that no fixture provider is bound to, used to prove cross-tenant refusal.
 *
 * @since 0.0.1
 * @example
 * const foreign = { ...caller, tenant: otherTenant };
 */
export const otherTenant = Schema.decodeUnknownSync(TenantId)(id(901));

/**
 * A caller authenticated within a tenant, so its tenant can also become the ambient CurrentTenant.
 *
 * @since 0.0.1
 * @example
 * const who: TenantCaller = { ...caller, tenant };
 */
export type TenantCaller = CallerIdentity & { readonly tenant: TenantId };

/**
 * The authenticated human caller that fixture policies grant by default.
 *
 * @since 0.0.1
 * @example
 * const program = Effect.provideService(effect, Caller, caller);
 */
export const caller: TenantCaller = {
    subject: Schema.decodeUnknownSync(SubjectId)(id(902)),
    kind: 'human',
    tenant,
    session: Schema.decodeUnknownSync(SessionId)(id(903)),
};

/**
 * A different principal in the same tenant, which subject-scoped fixture policies never grant.
 *
 * @since 0.0.1
 * @example
 * const denial = auth(api.get(resource, id(1)), stranger);
 */
export const stranger: TenantCaller = {
    subject: Schema.decodeUnknownSync(SubjectId)(id(904)),
    kind: 'human',
    tenant,
    session: Schema.decodeUnknownSync(SessionId)(id(905)),
};

/**
 * The named provider identity shared by fixture providers.
 *
 * @since 0.0.1
 * @example
 * const provider = yield* resourceProvider('sqlite', tenant, identity, [resource]);
 */
export const identity = { key: { module: 'eventiva.sql', instance: 'primary' }, version: '1.0.0' };

/**
 * The additive, online migration admission policy used unless a test probes another policy.
 *
 * @since 0.0.1
 * @example
 * const result = yield* migrateResources('sqlite', tenant, [resource], policy);
 */
export const policy = { kind: 'additive', restartRequired: false, retainedGenerations: 0 } as const;

/**
 * The SQL dialects every database-backed resource proof runs against.
 *
 * @since 0.0.1
 * @example
 * for (const dialect of dialects) describe(dialect, () => {});
 */
export const dialects = ['postgres', 'sqlite'] as const;

/**
 * Declare the initial contact schema with every supported portable scalar family.
 *
 * @returns An Effect that validates and yields the version-one contact declaration.
 * @since 0.0.1
 * @example
 * const resource = yield* base();
 */
export const base = () =>
    declareResource({
        id: 'crm.contact',
        owner: 'app.crm',
        moduleVersion: '1.0.0',
        fields: {
            name: { type: 'text', optional: false },
            seats: { type: 'integer', optional: false },
            active: { type: 'boolean', optional: false },
            amount: { type: 'decimal', optional: false },
            occurred: { type: 'timestamp', optional: true },
            external: { type: 'uuid', optional: true },
        },
    });

/**
 * A complete contact value whose text and decimal fields carry SQL metacharacters and exact scale.
 *
 * @since 0.0.1
 * @example
 * const record = yield* api.create(resource, id(1), data);
 */
export const data = {
    name: "O'Reilly %_",
    seats: 7,
    active: true,
    amount: '9007199254740993.1200',
    occurred: 1794700000123,
    external: id(7),
};

/**
 * Supply a caller and its own tenant as the ambient resource scope without changing any provider binding.
 *
 * @template A - The program's success type.
 * @template E - The program's error type.
 * @template R - The program's remaining requirements.
 * @param effect - The resource program that needs caller and tenant scope.
 * @param who - The caller to provide; its tenant becomes the CurrentTenant.
 * @returns The same program with that caller and tenant provided.
 * @since 0.0.1
 * @example
 * const record = yield* auth(api.get(resource, id(1)));
 */
export const auth = <A, E, R>(effect: Effect.Effect<A, E, R | ResourceScope>, who: TenantCaller = caller) =>
    effect.pipe(Effect.provideService(Caller, who), Effect.provideService(CurrentTenant, { id: who.tenant }));

/**
 * Construct a controlled policy denial whose detail is fixed fixture text, never request data.
 *
 * @param detail - A fixture-safe explanation carried by the failure.
 * @returns A denied ResourceFailure with that detail.
 * @since 0.0.1
 * @example
 * const refuse = () => Effect.fail(denied('revoked'));
 */
export const denied = (detail: string) => new ResourceFailure({ reason: 'denied', detail });

/**
 * The live per-operation policy `resourceRuntime` consults, given the caller, resource id or transaction wildcard, and operation class.
 */
type Policy = Parameters<typeof resourceRuntime>[1];

/**
 * Permit every request so only the runtime's own scope and schema checks apply.
 *
 * @returns An Effect that always permits the request.
 */
const permit = () => Effect.void;

/**
 * Bind a provider to the resource runtime with a supplied live policy, permissive by default.
 *
 * @param provider - The SQL resource provider, possibly wrapped by a test observer.
 * @param authorize - The live per-operation policy; the default permits so runtime scope checks stay isolated.
 * @returns A scoped Effect yielding the bound resource service.
 * @since 0.0.1
 * @example
 * const api = yield* bind(provider);
 */
export const bind = (provider: ResourceProvider, authorize: Policy = permit) =>
    Layer.build(resourceRuntime(provider, authorize)).pipe(
        Effect.map(
            /**
             * Extract the callable resource port from this provider's scoped layer.
             *
             * @param context - The context built from the resource runtime layer.
             * @returns The Resources service from that context.
             */
            (context) => Context.get(context, Resources)
        )
    );

/**
 * Remove every ambient service inside the effect while keeping its requirements for type-safe outer provision.
 *
 * @template A - The program's success type.
 * @template E - The program's error type.
 * @template R - The program's remaining requirements.
 * @param effect - The program whose ambient services are removed.
 * @returns The same program run with an empty context.
 * @since 0.0.1
 * @example
 * const missing = auth(absent(api.get(resource, id(1))));
 */
export const absent = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.locally(FiberRef.currentContext, Context.empty()));

const local = process.env['STORAGE_TEST_POSTGRES_URL'] ?? 'postgres://postgres@127.0.0.1:5432/eventiva_test';
/**
 * Configure a scoped PostgreSQL connection for an already validated disposable fixture URL.
 *
 * @param url - A disposable PostgreSQL connection string.
 * @returns A layer providing a PostgreSQL SQL client for that URL.
 */
const pg = (url: string) =>
    client.pipe(Layer.provide(Layer.setConfigProvider(ConfigProvider.fromMap(new Map([['DATABASE_URL', url]])))));

/**
 * Migrate fresh base storage and provide its SQL client for the lifetime of one isolated resource test.
 *
 * @template A - The program's success type.
 * @template E - The program's error type.
 * @template R - The program's remaining requirements.
 * @param dialect - The SQL backend to allocate and migrate.
 * @param effect - The test program that needs the migrated SQL client.
 * @returns A scoped Effect yielding the test program's result.
 * @fails {ResourceFailure} With `denied` when the PostgreSQL fixture is not the disposable loopback database.
 * @since 0.0.1
 * @example
 * it.effect('works', () => withDatabase('sqlite', program));
 */
export const withDatabase = <A, E, R>(dialect: Dialect, effect: Effect.Effect<A, E, R | SqlClient.SqlClient>) =>
    Effect.scoped(
        Effect.gen(
            /** Refuse non-disposable PostgreSQL targets before allocating or later dropping a fixture database. */ function* () {
                let connection: Context.Context<SqlClient.SqlClient>;
                if (dialect === 'postgres') {
                    const target = new URL(local);
                    if (
                        !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) ||
                        target.pathname !== '/eventiva_test'
                    )
                        return yield* denied('Resource conformance requires disposable loopback eventiva_test');
                    const admin = Context.get(yield* Layer.build(pg(local)), SqlClient.SqlClient);
                    const database = `resource_${randomUUID().replaceAll('-', '')}`;
                    yield* admin`CREATE DATABASE ${admin(database)} TEMPLATE template0`;
                    yield* Effect.addFinalizer(
                        /**
                         * Drop only this fixture's database after its scoped clients close.
                         *
                         * @returns An Effect that drops the fixture database and dies on failure.
                         */
                        () => admin`DROP DATABASE ${admin(database)}`.pipe(Effect.orDie)
                    );
                    target.pathname = '/' + database;
                    connection = yield* Layer.build(pg(target.toString()));
                } else connection = yield* Layer.build(memory());
                const sql = Context.get(connection, SqlClient.SqlClient);
                const migrations = yield* load(
                    fileURLToPath(new URL(`../../../storage/migrations/${dialect}`, import.meta.url))
                );
                yield* migrate(dialect, migrations).pipe(Effect.provideService(SqlClient.SqlClient, sql));
                return yield* effect.pipe(Effect.provideService(SqlClient.SqlClient, sql));
            }
        )
    );

/**
 * The client methods that start a raw statement or a transaction without the tagged-template call.
 */
const starting = ['unsafe', 'withTransaction'] as const;

/**
 * Recognize a property read that names a statement-starting client method.
 *
 * @param key - The property being read from the client.
 * @returns Whether the key names one of the counted methods.
 */
const startsStatement = (key: string | symbol): key is (typeof starting)[number] =>
    starting.some(
        /**
         * Compare one counted method name with the read property.
         *
         * @param method - One counted method name.
         * @returns Whether it is the read property.
         */
        (method) => method === key
    );

/**
 * Wrap a SQL client so every statement, raw statement and transaction it starts is counted.
 *
 * Supply the wrapped client when constructing a provider or migration, so its driver and paired storage capture it.
 *
 * @param sql - The real client every counted call is delegated to unchanged.
 * @returns The counting client and the mutable counter it increments.
 * @since 0.0.1
 * @example
 * const { client, counter } = counting(sql);
 */
export const counting = (sql: SqlClient.SqlClient) => {
    const counter = { statements: 0 };
    const counted = new Proxy(sql, {
        /**
         * Count a tagged-template statement or identifier call before delegating it.
         *
         * @param target - The real client function.
         * @param receiver - The call receiver, typed as the receiver the client's call signature declares.
         * @param args - The template strings and interpolated values, or identifier parts.
         * @returns The real client's statement or fragment.
         */
        apply: (target, receiver: ThisParameterType<typeof target>, args) => {
            counter.statements++;
            return Reflect.apply(target, receiver, args);
        },
        /**
         * Count raw statements and transactions that bypass the tagged-template call.
         *
         * @param target - The real client function.
         * @param key - The property being read.
         * @returns The real property, wrapped with a counter for statement-starting methods.
         */
        get: (target, key) => {
            if (!startsStatement(key)) return Reflect.get(target, key);
            return new Proxy(target[key], {
                /**
                 * Count the method call before delegating it with the real client as receiver.
                 *
                 * @param method - The real client method.
                 * @param _receiver - The proxy receiver, replaced by the real client.
                 * @param args - The method arguments, passed unchanged.
                 * @returns The real method's result.
                 */
                apply: (method, _receiver: ThisParameterType<typeof method>, args) => {
                    counter.statements++;
                    return Reflect.apply(method, target, args);
                },
            });
        },
    });
    return { client: counted, counter };
};

/**
 * Wrap a provider so every driver call, storage transaction and storage commit it starts is counted.
 *
 * Counting happens when the runtime calls the port, before the returned effect runs, so constructing a driver effect early is also visible.
 *
 * @param provider - The real provider every counted call is delegated to unchanged.
 * @returns The counting provider and the mutable counters it increments.
 * @since 0.0.1
 * @example
 * const { provider: watched, calls } = observed(provider);
 */
export const observed = (provider: ResourceProvider) => {
    const calls = { driver: 0, transactions: 0, commits: 0 };
    const { driver, storage } = provider;
    const counted: ResourceDriver = {
        /**
         * Count a current-record read before delegating it.
         *
         * @param resource - The resource id.
         * @param record - The record id.
         * @returns The real driver's read.
         */
        get: (resource, record) => {
            calls.driver++;
            return driver.get(resource, record);
        },
        /**
         * Count a page query before delegating it.
         *
         * @param resource - The validated declaration.
         * @param query - The validated query.
         * @returns The real driver's page.
         */
        query: (resource, query) => {
            calls.driver++;
            return driver.query(resource, query);
        },
        /**
         * Count a create or compare-and-set write before delegating it.
         *
         * @param resource - The validated declaration.
         * @param record - The record id.
         * @param revision - The expected revision, zero to create.
         * @param value - The decoded value.
         * @returns The real driver's write.
         */
        write: (resource, record, revision, value) => {
            calls.driver++;
            return driver.write(resource, record, revision, value);
        },
        /**
         * Count a history read before delegating it.
         *
         * @param resource - The resource id.
         * @param record - The record id.
         * @returns The real driver's history.
         */
        history: (resource, record) => {
            calls.driver++;
            return driver.history(resource, record);
        },
    };
    return {
        calls,
        provider: {
            ...provider,
            driver: counted,
            storage: {
                ...storage,
                /**
                 * Count a storage transaction before delegating it.
                 *
                 * @template A - The body's success type.
                 * @template E - The body's error type.
                 * @template R - The body's requirements.
                 * @param effect - The transaction body.
                 * @returns The real storage transaction.
                 */
                transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => {
                    calls.transactions++;
                    return storage.transaction(effect);
                },
                /**
                 * Count an idempotent storage commit before delegating it.
                 *
                 * @template E - The commit body's error type.
                 * @template R - The commit body's requirements.
                 * @param request - The idempotent commit request.
                 * @param execute - The commit body.
                 * @returns The real storage commit.
                 */
                commit: <E, R>(request: CommitRequest, execute: Effect.Effect<CommitResult, E, R>) => {
                    calls.commits++;
                    return storage.commit(request, execute);
                },
            },
        } satisfies ResourceProvider,
    };
};

/**
 * Read the complete contents of the named tables as sorted JSON rows, independent of physical row order.
 *
 * @param sql - The uncounted client used for the observation.
 * @param tables - The tables to read.
 * @returns An Effect yielding each table's sorted JSON rows.
 * @since 0.0.1
 * @example
 * const before = yield* rows(sql, ['resource_record']);
 */
export const rows = (sql: SqlClient.SqlClient, tables: ReadonlyArray<string>) =>
    Effect.forEach(
        tables,
        /**
         * Read one table and serialize each row with bigint-safe JSON.
         *
         * @param table - The table to read.
         * @returns The table name and its sorted serialized rows.
         */
        (table) =>
            sql`SELECT * FROM ${sql(table)}`.pipe(
                Effect.map(
                    /**
                     * Serialize and sort rows so comparisons ignore physical scan order.
                     *
                     * @param found - The table's rows.
                     * @returns The table name paired with its sorted JSON rows.
                     */
                    (found) =>
                        [
                            table,
                            found
                                .map(
                                    /**
                                     * Serialize one row, rendering 64-bit integers as decimal text.
                                     *
                                     * @param row - One table row.
                                     * @returns The row as JSON text.
                                     */
                                    (row) =>
                                        JSON.stringify(
                                            row,
                                            /**
                                             * Render bigint columns as text because JSON has no bigint form.
                                             *
                                             * @template V - The property value's type.
                                             * @param _key - The property name.
                                             * @param value - The property value.
                                             * @returns The value, with bigints converted to text.
                                             */
                                            <V>(_key: string, value: V) =>
                                                typeof value === 'bigint' ? value.toString() : value
                                        )
                                )
                                .sort(),
                        ] as const
                )
            )
    ).pipe(
        Effect.map(
            /**
             * Key each table's sorted rows by its name.
             *
             * @param entries - Each table name paired with its sorted rows.
             * @returns The rows keyed by table name.
             */
            (entries): Readonly<Record<string, ReadonlyArray<string>>> => Object.fromEntries(entries)
        )
    );
