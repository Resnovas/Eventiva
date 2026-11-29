/**
 * @file tests/resources/src/failure-typing.spec.ts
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

import { SqlClient, type SqlError } from '@effect/sql';
import { describe, expect, it } from '@effect/vitest';
import { Effect, Either } from 'effect';
import type {
    ResourceFailure,
    ResourceMigrationPolicy,
    ResourceProviderIdentity,
    ResourceScope,
} from '@eventiva/contracts/resource';
import type { StorageFailure } from '@eventiva/contracts/storage';
import {
    migrateResources,
    planResourceMigrations,
    resourceHookProvider,
    resourceProvider,
} from '@eventiva/integrations.sql/resource';
import {
    auth,
    base,
    bind,
    counting,
    data,
    dialects,
    id,
    identity,
    policy,
    rows,
    tenant,
    withDatabase,
} from './fixture.ts';

const unowned = { reason: 'denied', detail: 'Resource operation cannot inherit an unowned SQL transaction' } as const;
const tables = ['resource_record', 'resource_revision', 'command_outbox'];
const extraPolicy = { ...policy, extra: true };
const policies: ReadonlyArray<ResourceMigrationPolicy> = [
    { ...policy, retainedGenerations: -1 },
    { ...policy, retainedGenerations: 1.5 },
    { ...policy, retainedGenerations: Number.MAX_SAFE_INTEGER + 1 },
    extraPolicy,
];
const extraIdentity = { ...identity, extra: true };
const identities: ReadonlyArray<ResourceProviderIdentity> = [
    { ...identity, key: { module: 'eventiva.sql', instance: '../secret' } },
    { ...identity, version: '^1.0.0' },
    { ...identity, key: { module: 'Eventiva', instance: 'primary' } },
    extraIdentity,
];

for (const dialect of dialects)
    describe(
        `${dialect} resource failure typing`,
        /** Register boundary-refusal and composition-input failure reasons per dialect. */ () => {
            it.effect(
                'every operation under a foreign or unowned ambient transaction is denied, while owned nesting and real storage loss keep their reasons',
                /**
                 * Verify writes and transactions report the same `denied` boundary refusal as reads, with no cause and no rows.
                 *
                 * @returns The Effect that runs these assertions.
                 */
                () =>
                    withDatabase(
                        dialect,
                        auth(
                            Effect.gen(
                                /** Nest each public operation in another root's transaction and in a raw SQL transaction. */ function* () {
                                    const resource = yield* base();
                                    yield* migrateResources(dialect, tenant, [resource], policy);
                                    const provider = yield* resourceProvider(dialect, tenant, identity, [resource]);
                                    const api = yield* bind(provider);
                                    const foreign = yield* resourceProvider(dialect, tenant, identity, [resource]);
                                    const sql = yield* SqlClient.SqlClient;
                                    yield* api.create(resource, id(1), data);
                                    const before = yield* rows(sql, tables);
                                    const operations: ReadonlyArray<
                                        readonly [string, Effect.Effect<void, ResourceFailure, ResourceScope>]
                                    > = [
                                        ['get', api.get(resource, id(1)).pipe(Effect.asVoid)],
                                        ['query', api.query(resource, { limit: 10 }).pipe(Effect.asVoid)],
                                        ['history', api.history(resource, id(1)).pipe(Effect.asVoid)],
                                        ['create', api.create(resource, id(2), data).pipe(Effect.asVoid)],
                                        ['update', api.update(resource, id(1), 1, { seats: 8 }).pipe(Effect.asVoid)],
                                        [
                                            'transaction',
                                            api.transaction(api.create(resource, id(3), data)).pipe(Effect.asVoid),
                                        ],
                                    ];
                                    for (const [name, operation] of operations) {
                                        const nestings: ReadonlyArray<
                                            readonly [
                                                string,
                                                Effect.Effect<
                                                    void,
                                                    ResourceFailure | StorageFailure | SqlError.SqlError,
                                                    ResourceScope
                                                >,
                                            ]
                                        > = [
                                            ['foreign root', foreign.storage.transaction(operation)],
                                            ['raw SQL', sql.withTransaction(operation)],
                                        ];
                                        for (const [outer, nested] of nestings) {
                                            const refused = yield* Effect.either(nested);
                                            expect(refused, `${name} in ${outer}`).toMatchObject({
                                                _tag: 'Left',
                                                left: unowned,
                                            });
                                            if (Either.isLeft(refused))
                                                expect(refused.left, `${name} in ${outer}`).not.toHaveProperty('cause');
                                            expect(yield* rows(sql, tables), `${name} in ${outer}`).toEqual(before);
                                        }
                                    }
                                    const owned = yield* provider.storage.transaction(
                                        api
                                            .create(resource, id(4), data)
                                            .pipe(Effect.zipRight(api.update(resource, id(1), 1, { seats: 9 })))
                                    );
                                    expect(owned).toMatchObject({ id: id(1), revision: 2, value: { seats: 9 } });
                                    yield* sql`DROP TABLE command_outbox`;
                                    expect(
                                        yield* Effect.either(api.transaction(provider.storage.enqueue('lost', null)))
                                    ).toMatchObject({
                                        _tag: 'Left',
                                        left: { reason: 'storage', detail: 'Resource transaction failed' },
                                    });
                                }
                            )
                        )
                    ),
                30000
            );

            it.effect(
                'malformed migration policy and provider identity are invalid definitions before any SQL statement',
                /**
                 * Verify composition inputs fail as `invalid-definition` with a fixed detail, not as storage loss.
                 *
                 * @returns The Effect that runs these assertions.
                 */
                () =>
                    withDatabase(
                        dialect,
                        auth(
                            Effect.gen(
                                /** Probe each malformed policy through planning and migration, and each identity through both providers. */ function* () {
                                    const resource = yield* base();
                                    const sql = yield* SqlClient.SqlClient;
                                    const statements = counting(sql);
                                    for (const candidate of policies) {
                                        const planned = yield* Effect.either(
                                            planResourceMigrations([resource], candidate)
                                        );
                                        const migrated = yield* Effect.either(
                                            migrateResources(dialect, tenant, [resource], candidate).pipe(
                                                Effect.provideService(SqlClient.SqlClient, statements.client)
                                            )
                                        );
                                        for (const result of [planned, migrated])
                                            expect(result, JSON.stringify(candidate)).toMatchObject({
                                                _tag: 'Left',
                                                left: {
                                                    reason: 'invalid-definition',
                                                    detail: 'Invalid resource migration policy',
                                                },
                                            });
                                    }
                                    expect(statements.counter.statements).toBe(0);
                                    expect(
                                        yield* Effect.either(sql`SELECT resource FROM resource_schema`)
                                    ).toMatchObject({
                                        _tag: 'Left',
                                    });
                                    yield* migrateResources(dialect, tenant, [resource], policy).pipe(
                                        Effect.provideService(SqlClient.SqlClient, statements.client)
                                    );
                                    expect(statements.counter.statements).toBeGreaterThan(0);
                                    for (const candidate of identities)
                                        for (const bound of [
                                            resourceProvider(dialect, tenant, candidate, [resource]),
                                            resourceHookProvider(dialect, tenant, candidate, [resource]),
                                        ])
                                            expect(
                                                yield* Effect.either(bound),
                                                JSON.stringify(candidate)
                                            ).toMatchObject({
                                                _tag: 'Left',
                                                left: {
                                                    reason: 'invalid-definition',
                                                    detail: 'Invalid resource provider identity',
                                                },
                                            });
                                    expect(
                                        yield* Effect.either(resourceProvider(dialect, tenant, identity, [resource]))
                                    ).toMatchObject({ _tag: 'Right' });
                                }
                            )
                        )
                    ),
                30000
            );
        }
    );
