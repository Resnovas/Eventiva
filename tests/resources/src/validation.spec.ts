/**
 * @file tests/resources/src/validation.spec.ts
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

import { SqlClient } from '@effect/sql';
import { describe, expect, it } from '@effect/vitest';
import { Effect } from 'effect';
import {
    contributeFields,
    type ResourceDefinition,
    type ResourceFailure,
    type ResourceMigrationPolicy,
    type ResourceScope,
} from '@eventiva/contracts/resource';
import { migrateResources, resourceHookProvider, resourceProvider } from '@eventiva/integrations.sql/resource';
import {
    auth,
    base,
    bind,
    counting,
    data,
    dialects,
    id,
    identity,
    observed,
    policy,
    tenant,
    withDatabase,
} from './fixture.ts';

const declared = { transactions: true, compareAndSet: true, appendOnlyLedger: true, device: false };

/**
 * Reduce a page of records to their ids in returned order.
 *
 * @param page - The records one query returned.
 * @returns Their record ids, in the driver's order.
 */
const ids = (page: ReadonlyArray<{ readonly id: string }>) =>
    page.map(
        /**
         * Keep only the record identity so ordering is compared exactly.
         *
         * @param row - One returned record.
         * @returns Its id.
         */
        (row) => row.id
    );

for (const dialect of dialects)
    describe(
        `${dialect} resource validation, pagination and preflight`,
        /** Register request-validation, cursor and migration-preflight negatives per dialect. */ () => {
            it.effect(
                'rejects wrong-typed equality, out-of-range limits, malformed cursors and out-of-range revisions before the driver',
                /**
                 * Verify each malformed request is `invalid-value` with no driver call or SQL statement, while boundary values pass validation.
                 *
                 * @returns The Effect that runs these assertions.
                 */
                () =>
                    withDatabase(
                        dialect,
                        auth(
                            Effect.gen(
                                /** Send dynamically typed and out-of-range inputs, then contrast them with the nearest valid inputs. */ function* () {
                                    const resource = yield* base();
                                    yield* migrateResources(dialect, tenant, [resource], policy);
                                    const sql = yield* SqlClient.SqlClient;
                                    const statements = counting(sql);
                                    const watched = observed(
                                        yield* resourceProvider(dialect, tenant, identity, [resource]).pipe(
                                            Effect.provideService(SqlClient.SqlClient, statements.client)
                                        )
                                    );
                                    const api = yield* bind(watched.provider);
                                    yield* api.create(resource, id(1), data);
                                    const dynamic: ResourceDefinition = resource;
                                    const invalid: ReadonlyArray<
                                        readonly [string, Effect.Effect<void, ResourceFailure, ResourceScope>]
                                    > = [
                                        [
                                            'integer equals text',
                                            api
                                                .query(dynamic, {
                                                    where: { field: 'seats', equals: 'seven' },
                                                    limit: 1,
                                                })
                                                .pipe(Effect.asVoid),
                                        ],
                                        [
                                            'integer equals fraction',
                                            api
                                                .query(dynamic, { where: { field: 'seats', equals: 7.5 }, limit: 1 })
                                                .pipe(Effect.asVoid),
                                        ],
                                        [
                                            'boolean equals number',
                                            api
                                                .query(dynamic, { where: { field: 'active', equals: 1 }, limit: 1 })
                                                .pipe(Effect.asVoid),
                                        ],
                                        [
                                            'decimal equals number',
                                            api
                                                .query(dynamic, { where: { field: 'amount', equals: 1.5 }, limit: 1 })
                                                .pipe(Effect.asVoid),
                                        ],
                                        [
                                            'uuid equals text',
                                            api
                                                .query(dynamic, {
                                                    where: { field: 'external', equals: 'not-a-uuid' },
                                                    limit: 1,
                                                })
                                                .pipe(Effect.asVoid),
                                        ],
                                        [
                                            'timestamp equals text',
                                            api
                                                .query(dynamic, {
                                                    where: { field: 'occurred', equals: 'today' },
                                                    limit: 1,
                                                })
                                                .pipe(Effect.asVoid),
                                        ],
                                        [
                                            'text equals boolean',
                                            api
                                                .query(dynamic, { where: { field: 'name', equals: false }, limit: 1 })
                                                .pipe(Effect.asVoid),
                                        ],
                                        ['limit zero', api.query(resource, { limit: 0 }).pipe(Effect.asVoid)],
                                        ['limit above page', api.query(resource, { limit: 101 }).pipe(Effect.asVoid)],
                                        ['fractional limit', api.query(resource, { limit: 1.5 }).pipe(Effect.asVoid)],
                                        [
                                            'malformed cursor',
                                            api.query(resource, { after: 'not-a-uuid', limit: 1 }).pipe(Effect.asVoid),
                                        ],
                                        [
                                            'non-v7 cursor',
                                            api
                                                .query(resource, {
                                                    after: '00000000-0000-4000-8000-000000000001',
                                                    limit: 1,
                                                })
                                                .pipe(Effect.asVoid),
                                        ],
                                        [
                                            'empty cursor',
                                            api.query(resource, { after: '', limit: 1 }).pipe(Effect.asVoid),
                                        ],
                                        [
                                            'revision zero',
                                            api.update(resource, id(1), 0, { seats: 1 }).pipe(Effect.asVoid),
                                        ],
                                        [
                                            'negative revision',
                                            api.update(resource, id(1), -1, { seats: 1 }).pipe(Effect.asVoid),
                                        ],
                                        [
                                            'maximum revision',
                                            api.update(resource, id(1), 2147483647, { seats: 1 }).pipe(Effect.asVoid),
                                        ],
                                        [
                                            'fractional revision',
                                            api.update(resource, id(1), 1.5, { seats: 1 }).pipe(Effect.asVoid),
                                        ],
                                    ];
                                    for (const [name, request] of invalid) {
                                        const driver = watched.calls.driver;
                                        const count = statements.counter.statements;
                                        expect(yield* Effect.either(request), name).toMatchObject({
                                            _tag: 'Left',
                                            left: { reason: 'invalid-value' },
                                        });
                                        expect(watched.calls.driver, name).toBe(driver);
                                        expect(statements.counter.statements, name).toBe(count);
                                    }
                                    const driver = watched.calls.driver;
                                    expect(
                                        yield* Effect.either(api.update(resource, id(1), 2147483646, { seats: 1 }))
                                    ).toMatchObject({
                                        _tag: 'Left',
                                        left: { reason: 'conflict' },
                                    });
                                    expect(watched.calls.driver).toBeGreaterThan(driver);
                                    for (const limit of [1, 100])
                                        expect(ids(yield* api.query(resource, { limit }))).toEqual([id(1)]);
                                    expect(
                                        ids(
                                            yield* api.query(dynamic, {
                                                where: { field: 'seats', equals: 7 },
                                                limit: 1,
                                            })
                                        )
                                    ).toEqual([id(1)]);
                                }
                            )
                        )
                    ),
                30000
            );

            it.effect(
                'pages five unsorted records to exhaustion by id and combines an equality filter with the cursor while unordered scans run against id order',
                /**
                 * Verify keyset pages are id-ordered, disjoint and complete, with and without a filter, when the engine's natural scan order is not id order.
                 *
                 * @returns The Effect that runs these assertions.
                 */
                () =>
                    withDatabase(
                        dialect,
                        auth(
                            Effect.gen(
                                /** Insert ids out of order and invert the unordered scan order, since both engines otherwise scan the (resource, id) key in id order and would hide a missing ORDER BY; then walk every two-record page and the filtered subset. */ function* () {
                                    const resource = yield* base();
                                    yield* migrateResources(dialect, tenant, [resource], policy);
                                    const provider = yield* resourceProvider(dialect, tenant, identity, [resource]);
                                    const api = yield* bind(provider);
                                    for (const n of [5, 2, 4, 1, 3])
                                        yield* api.create(resource, id(n), {
                                            ...data,
                                            name: `page-${(n * 3) % 5}`,
                                            seats: 10 - n,
                                            active: n !== 2 && n !== 5,
                                        });
                                    const sql = yield* SqlClient.SqlClient;
                                    if (dialect === 'sqlite') yield* sql`PRAGMA reverse_unordered_selects = ON`;
                                    yield* provider.storage.transaction(
                                        Effect.gen(
                                            /** Force heap or reversed scans for this owned transaction, prove the inversion took effect, then page. */ function* () {
                                                if (dialect === 'postgres')
                                                    for (const setting of [
                                                        'enable_indexscan',
                                                        'enable_bitmapscan',
                                                        'enable_indexonlyscan',
                                                    ])
                                                        yield* sql`SELECT set_config(${setting}, 'off', true)`;
                                                const unordered = yield* sql<{
                                                    readonly id: string;
                                                }>`SELECT id FROM resource_record WHERE resource = ${resource.id} AND id > ${''} LIMIT 2`;
                                                expect(ids(unordered)).not.toEqual([id(1), id(2)]);
                                                const pages: Array<ReadonlyArray<string>> = [];
                                                let after: string | undefined;
                                                for (let step = 0; step < 4; step++) {
                                                    const page = ids(
                                                        yield* api.query(resource, {
                                                            limit: 2,
                                                            ...(after === undefined ? {} : { after }),
                                                        })
                                                    );
                                                    pages.push(page);
                                                    after = page.at(-1) ?? after;
                                                }
                                                expect(pages).toEqual([[id(1), id(2)], [id(3), id(4)], [id(5)], []]);
                                                const filtered: Array<ReadonlyArray<string>> = [];
                                                let cursor: string | undefined;
                                                for (let step = 0; step < 4; step++) {
                                                    const page = ids(
                                                        yield* api.query(resource, {
                                                            where: { field: 'active', equals: true },
                                                            limit: 1,
                                                            ...(cursor === undefined ? {} : { after: cursor }),
                                                        })
                                                    );
                                                    filtered.push(page);
                                                    cursor = page.at(-1) ?? cursor;
                                                }
                                                expect(filtered).toEqual([[id(1)], [id(3)], [id(4)], []]);
                                                expect(
                                                    ids(
                                                        yield* api.query(resource, {
                                                            where: { field: 'active', equals: false },
                                                            after: id(2),
                                                            limit: 100,
                                                        })
                                                    )
                                                ).toEqual([id(5)]);
                                            }
                                        )
                                    );
                                }
                            )
                        )
                    ),
                30000
            );

            it.effect(
                'returns restart-required or unsafe-migration through migrateResources before any SQL statement and declares the storage capabilities',
                /**
                 * Verify every incompatible admission stops before the counted client is touched, while a valid history uses it.
                 *
                 * @returns The Effect that runs these assertions.
                 */
                () =>
                    withDatabase(
                        dialect,
                        auth(
                            Effect.gen(
                                /** Run each refused history through the real migrator on a counted client, then migrate and bind successfully. */ function* () {
                                    const resource = yield* base();
                                    const extended = yield* contributeFields(resource, {
                                        owner: 'app.marketing',
                                        moduleVersion: '2.3.4',
                                        fields: { campaign: { type: 'text', optional: true } },
                                    });
                                    const sql = yield* SqlClient.SqlClient;
                                    const statements = counting(sql);
                                    const restarts: ReadonlyArray<
                                        readonly [
                                            string,
                                            ReadonlyArray<ResourceDefinition>,
                                            ResourceMigrationPolicy,
                                            string,
                                        ]
                                    > = [
                                        [
                                            'staged policy',
                                            [resource, extended],
                                            { ...policy, kind: 'staged' },
                                            'migration',
                                        ],
                                        [
                                            'declared restart',
                                            [resource, extended],
                                            { ...policy, restartRequired: true },
                                            'declared',
                                        ],
                                        [
                                            'retained generation',
                                            [resource, extended],
                                            { ...policy, retainedGenerations: 1 },
                                            'active-generations',
                                        ],
                                        [
                                            'retyped field',
                                            [
                                                resource,
                                                {
                                                    ...extended,
                                                    fields: {
                                                        ...extended.fields,
                                                        name: { type: 'integer', optional: false },
                                                    },
                                                },
                                            ],
                                            policy,
                                            'migration',
                                        ],
                                        [
                                            'removed field',
                                            [
                                                resource,
                                                {
                                                    ...extended,
                                                    fields: { campaign: extended.fields.campaign },
                                                    owners: { campaign: { module: 'app.marketing', version: '2.3.4' } },
                                                },
                                            ],
                                            policy,
                                            'migration',
                                        ],
                                        [
                                            'changed owner',
                                            [resource, { ...extended, owner: 'app.other' }],
                                            policy,
                                            'migration',
                                        ],
                                        [
                                            'skipped version',
                                            [resource, { ...extended, version: 3 }],
                                            policy,
                                            'migration',
                                        ],
                                        [
                                            'required addition',
                                            [
                                                resource,
                                                {
                                                    ...extended,
                                                    fields: {
                                                        ...extended.fields,
                                                        campaign: { type: 'text', optional: false },
                                                    },
                                                },
                                            ],
                                            policy,
                                            'migration',
                                        ],
                                    ];
                                    for (const [name, history, admission, reason] of restarts)
                                        expect(
                                            yield* migrateResources(dialect, tenant, history, admission).pipe(
                                                Effect.provideService(SqlClient.SqlClient, statements.client)
                                            ),
                                            name
                                        ).toEqual({ status: 'restart-required', reason });
                                    expect(
                                        yield* Effect.either(
                                            migrateResources(dialect, tenant, [extended], policy).pipe(
                                                Effect.provideService(SqlClient.SqlClient, statements.client)
                                            )
                                        )
                                    ).toMatchObject({ _tag: 'Left', left: { reason: 'unsafe-migration' } });
                                    expect(statements.counter.statements).toBe(0);
                                    expect(
                                        yield* Effect.either(sql`SELECT resource FROM resource_schema`)
                                    ).toMatchObject({
                                        _tag: 'Left',
                                    });
                                    expect(
                                        yield* migrateResources(dialect, tenant, [resource, extended], policy).pipe(
                                            Effect.provideService(SqlClient.SqlClient, statements.client)
                                        )
                                    ).toMatchObject({ status: 'applied', migrations: [{ to: 1 }, { to: 2 }] });
                                    expect(statements.counter.statements).toBeGreaterThan(0);
                                    const provider = yield* resourceProvider(dialect, tenant, identity, [extended]);
                                    const hooked = yield* resourceHookProvider(dialect, tenant, identity, [extended]);
                                    expect(provider.storage.capabilities).toStrictEqual(declared);
                                    expect(hooked.storage.capabilities).toStrictEqual(declared);
                                }
                            )
                        )
                    ),
                30000
            );
        }
    );
