/**
 * @file tests/resources/src/retention.spec.ts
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
import { migrateResources, resourceProvider } from '@eventiva/integrations.sql/resource';
import { auth, base, bind, data, dialects, id, identity, policy, rows, tenant, withDatabase } from './fixture.ts';

const tables = ['resource_record', 'resource_revision', 'resource_schema', 'resource_tenant'];

for (const dialect of dialects)
    describe(
        `${dialect} resource record retention`,
        /** Register the no-delete record retention proof per dialect. */ () => {
            it.effect(
                'refuses every record delete and PostgreSQL truncate in the database while writes continue, and exposes no delete operation',
                /**
                 * Verify the migrated resource schema keeps current records, history, schemas and the tenant binding even against direct SQL deletes and truncates.
                 *
                 * @returns The Effect that runs these assertions.
                 */
                () =>
                    withDatabase(
                        dialect,
                        auth(
                            Effect.gen(
                                /** Seed records, including one without history so foreign keys cannot mask a missing trigger, then attempt deletes and, on PostgreSQL where row triggers skip TRUNCATE, truncates that would each empty their tables. */ function* () {
                                    const resource = yield* base();
                                    yield* migrateResources(dialect, tenant, [resource], policy);
                                    const api = yield* bind(
                                        yield* resourceProvider(dialect, tenant, identity, [resource])
                                    );
                                    expect(Object.keys(api).sort()).toEqual([
                                        'create',
                                        'get',
                                        'history',
                                        'query',
                                        'transaction',
                                        'update',
                                    ]);
                                    yield* api.create(resource, id(1), data);
                                    yield* api.create(resource, id(2), { ...data, seats: 2 });
                                    yield* api.update(resource, id(1), 1, { seats: 8 });
                                    const sql = yield* SqlClient.SqlClient;
                                    yield* sql`INSERT INTO resource_record (resource, id, revision, schema_version, payload) VALUES (${resource.id}, ${id(3)}, 1, 1, ${JSON.stringify({ ...data, seats: 3 })})`;
                                    const retained = yield* rows(sql, tables);
                                    expect(retained['resource_record']).toHaveLength(3);
                                    if (dialect === 'sqlite') yield* sql`PRAGMA foreign_keys = OFF`;
                                    for (const repeat of [false, true]) {
                                        if (repeat)
                                            expect(
                                                yield* migrateResources(dialect, tenant, [resource], policy)
                                            ).toEqual({
                                                status: 'applied',
                                                migrations: [],
                                            });
                                        for (const remove of [
                                            sql`DELETE FROM resource_record WHERE id = ${id(3)}`,
                                            sql`DELETE FROM resource_record WHERE id = ${id(1)}`,
                                            sql`DELETE FROM resource_record WHERE resource = ${resource.id}`,
                                            sql`DELETE FROM resource_record`,
                                        ])
                                            expect(yield* Effect.either(remove)).toMatchObject({ _tag: 'Left' });
                                        if (dialect === 'postgres')
                                            for (const truncate of [
                                                sql`TRUNCATE resource_revision`,
                                                sql`TRUNCATE resource_record, resource_revision`,
                                                sql`TRUNCATE resource_schema CASCADE`,
                                                sql`TRUNCATE resource_tenant`,
                                            ])
                                                expect(yield* Effect.either(truncate)).toMatchObject({ _tag: 'Left' });
                                        expect(yield* rows(sql, tables)).toEqual(retained);
                                    }
                                    if (dialect === 'sqlite') yield* sql`PRAGMA foreign_keys = ON`;
                                    expect(yield* api.get(resource, id(3))).toMatchObject({
                                        revision: 1,
                                        value: { seats: 3 },
                                    });
                                    expect(yield* api.get(resource, id(1))).toMatchObject({
                                        revision: 2,
                                        value: { seats: 8 },
                                    });
                                    expect(yield* api.update(resource, id(2), 1, { seats: 3 })).toMatchObject({
                                        revision: 2,
                                        value: { seats: 3 },
                                    });
                                    expect(yield* api.history(resource, id(2))).toHaveLength(2);
                                }
                            )
                        )
                    ),
                30000
            );
        }
    );
