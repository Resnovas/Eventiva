/**
 * @file apps/server/tests/backend.spec.ts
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
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer';
import { SqlClient } from '@effect/sql';
import { describe, expect, it } from '@effect/vitest';
import { define, RateLimits } from '@eventiva/contracts/action';
import { FlagsSafeDefaults } from '@eventiva/contracts/flags';
import { SessionId, SubjectId, TenantId } from '@eventiva/contracts/ids';
import { CurrentTenant, RoutingDenied, Storage } from '@eventiva/contracts/storage';
import { client } from '@eventiva/integrations.sql/postgres';
import { load, migrate } from '@eventiva/integrations.sql/migrations';
import { sqlRouter } from '@eventiva/integrations.sql/router';
import { implement } from '@eventiva/runtime/action';
import { ActionHost, InvalidModule } from '@eventiva/runtime/host';
import { makeTestOnlyHarness } from '@eventiva/runtime/testing';
import { ConfigProvider, Context, Effect, Layer, Ref, Schedule, Schema } from 'effect';
import { backend } from '../src/backend.ts';
import { ClusterActions } from '../src/cluster-actions.ts';
import { DeploymentProfile } from '../src/cluster-profile.ts';
import { ClusterStatus } from '../src/cluster.ts';

/** Derive stable UUID-shaped fixture identifiers so SQL records and caller claims can be compared exactly. */
const id = (n: number) => `019b0000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const caller = {
    subject: SubjectId.make(id(1)),
    session: SessionId.make(id(2)),
    tenant: TenantId.make(id(3)),
    kind: 'human' as const,
};

/**
 * Persist one operational row in the host transaction and return the unchanged input.
 *
 * @param s - The routed tenant storage the handler writes through.
 * @returns The fixture action handler.
 */
const persistPending =
    (s: Context.Tag.Service<typeof Storage>) =>
    /**
     * Create the fixed pending record carrying this value, dying on any storage failure.
     *
     * @param value - The action input stored as the record payload.
     * @returns The unchanged input once the record is created.
     */
    (value: number) =>
        s
            .create({
                id: id(4),
                state: 'pending',
                version: 0,
                payload: value,
                leaseUntil: null,
            })
            .pipe(Effect.as(value), Effect.orDie);

/**
 * Require matching registrations from both heartbeating runners with stale claims and new claims pending a heartbeat.
 * An unreadable claim contributes no entity names, but still counts as a conflicting runner.
 *
 * @param sql - Private coordination database shared by the runners.
 * @param join - Attempt to register a peer in its own scope.
 * @returns The assertions for conflicting and missing registrations.
 */
const verifyRegistration = <E, R>(sql: SqlClient.SqlClient, join: Effect.Effect<void, E, R>) =>
    Effect.gen(
        /** Alter membership evidence while the original runner is still serving. */
        function* () {
            yield* sql`UPDATE eventiva_cluster_registrations SET fingerprint = 'different', entity_types = '["OtherWorkflow"]', claimed_at = 0`;
            yield* sql`INSERT INTO eventiva_cluster_registrations (address, fingerprint, entity_types, claimed_at)
                VALUES ('pending:1', 'other', 'bad-json', (EXTRACT(EPOCH FROM now()) * 1000)::bigint)`;
            const mismatch = yield* Effect.flip(join);
            expect(mismatch).toMatchObject({
                _tag: 'ClusterRegistrationMismatch',
                differentRunners: 2,
                unrecordedRunners: 0,
                missingEntityTypes: ['OtherWorkflow'],
            });
            yield* sql`DELETE FROM eventiva_cluster_registrations`;
            expect(yield* Effect.flip(join)).toMatchObject({
                differentRunners: 0,
                unrecordedRunners: 1,
                extraEntityTypes: [],
            });
        }
    );

/** Create an isolated migrated database whose lifetime surrounds every listener in the scenario. */
const coordinationDatabase = Effect.gen(
    /** Restrict the administrative connection to the loopback fixture and dispose of only the generated database. */
    function* () {
        const target = new URL(
            process.env['STORAGE_TEST_POSTGRES_URL'] ?? 'postgres://postgres@127.0.0.1:5432/eventiva_test'
        );
        expect(['127.0.0.1', 'localhost', '[::1]']).toContain(target.hostname);
        expect(target.pathname).toBe('/eventiva_test');
        /** Bind an explicit database URL without changing the process-wide configuration provider. */
        const pg = (url: string) =>
            client.pipe(
                Layer.provide(Layer.setConfigProvider(ConfigProvider.fromMap(new Map([['DATABASE_URL', url]]))))
            );
        const admin = Context.get(yield* Layer.build(pg(target.toString())), SqlClient.SqlClient);
        const database = `cluster_test_${randomUUID().replaceAll('-', '')}_a`;
        yield* admin`CREATE DATABASE ${admin(database)} TEMPLATE template0`;
        yield* Effect.addFinalizer(
            /** Terminate only our remaining sessions, leaving roleless autovacuum cleanup to plain DROP. */ () =>
                admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${database} AND usename = current_user AND pid <> pg_backend_pid()`.pipe(
                    Effect.zipRight(admin`DROP DATABASE ${admin(database)}`),
                    Effect.orDie
                )
        );
        target.pathname = `/${database}`;
        const connection = yield* Layer.build(pg(target.toString()));
        const sql = Context.get(connection, SqlClient.SqlClient);
        yield* migrate(
            'postgres',
            yield* load(fileURLToPath(new URL('../../../storage/migrations/postgres', import.meta.url)))
        ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
        return { sql, connection };
    }
);

describe(
    'SQL backend composition',
    /** Register real PostgreSQL composition coverage; this suite requires the disposable local test database. */ () => {
        it.scopedLive(
            'routes the same handler Storage and durable Integrity through the cluster, never a local executor',
            /** Exercise Cluster dispatch and durable replay against isolated SQL storage rather than a local executor. */ () =>
                Effect.gen(
                    /** Acquire a disposable database, register a tenant handler and verify failure boundaries after successful replay. */ function* () {
                        const { sql, connection } = yield* coordinationDatabase;
                        const h = yield* makeTestOnlyHarness(caller);
                        const failInitialization = yield* Ref.make(false);
                        const socket = yield* NodeSocketServer.make({ host: '127.0.0.1', port: 0 });
                        const profile = yield* Schema.decodeUnknown(DeploymentProfile)({
                            edition: 'community',
                            shards: 24,
                            assignmentRefreshMs: 50,
                        });
                        /** Register a handler using the router-selected tenant storage, or inject a controlled setup failure. */
                        const initialize = (host: ActionHost['Type']) =>
                            Effect.gen(
                                /**
                                 * Assert the live tenant binding before capturing storage for the fixture handler.
                                 *
                                 * Initialization runs per request, so toggling this fault must also block a previously
                                 * committed replay.
                                 */ function* () {
                                    if (yield* Ref.get(failInitialization))
                                        return yield* new InvalidModule({ module: 'fixture', reason: 'unavailable' });
                                    const current = yield* CurrentTenant;
                                    expect(current.id).toBe(caller.tenant);
                                    const s = yield* Storage;
                                    const action = define('fixture.change', {
                                        version: 1,
                                        description: 'Real SQL composition.',
                                        input: Schema.Number,
                                        output: Schema.Number,
                                        permission: 'fixture.change',
                                        sideEffect: 'write',
                                        rateLimit: RateLimits.write,
                                        offline: 'queued',
                                    });
                                    yield* host.register({
                                        manifest: {
                                            format: 1,
                                            id: 'fixture',
                                            version: '1.0.0',
                                            description: 'Fixture.',
                                            actions: [action.name],
                                            flags: [],
                                        },
                                        actions: [implement(action, persistPending(s))],
                                    });
                                }
                            );
                        /**
                         * Give each runner a separate listener and layer scope while sharing the disposable coordination database.
                         *
                         * A process bootstrap scope must never override the live request's authenticated tenant or
                         * transaction binding.
                         *
                         * @param listener - Loopback socket owned by this runner.
                         * @returns A backend over the fixture's SQL client and test-only dependencies.
                         */
                        const runner = (listener: typeof socket) =>
                            backend(profile, initialize, Effect.void, {
                                security: h.TestOnly,
                                preboundSocket: listener,
                            }).pipe(
                                Layer.provide(
                                    sqlRouter(
                                        'postgres',
                                        /** Reject every tenant other than the fixture's authorized route. */ (
                                            tenant
                                        ) =>
                                            tenant === caller.tenant
                                                ? Effect.succeed(sql)
                                                : Effect.fail(new RoutingDenied({ reason: 'unknown tenant' })),
                                        /** Allow route authorization only in this isolated composition fixture. */ () =>
                                            Effect.void
                                    )
                                ),
                                Layer.provide(h.TestOnly),
                                Layer.provide(FlagsSafeDefaults),
                                Layer.provide(Layer.succeed(CurrentTenant, { id: TenantId.make(id(99)) })),
                                Layer.provide(Layer.succeedContext(connection))
                            );
                        const unsupported = runner({
                            ...socket,
                            address: { _tag: 'UnixAddress', path: '/fixture.sock' },
                        });
                        expect(yield* Effect.flip(Effect.scoped(Layer.build(unsupported)))).toMatchObject({
                            _tag: 'SocketServerError',
                            reason: 'Open',
                            cause: 'Cluster transport requires TCP',
                        });
                        const context = yield* Layer.build(runner(socket));
                        expect(Context.getOption(context, ActionHost)._tag).toBe('None');
                        const status = Context.get(context, ClusterStatus);
                        yield* status.snapshot.pipe(
                            Effect.repeat({
                                schedule: Schedule.spaced('25 millis'),
                                /** Wait for real shard ownership before dispatching. */ until: (s) =>
                                    s.status === 'healthy',
                            }),
                            Effect.timeout('10 seconds')
                        );
                        expect((yield* status.snapshot).ownedShards).toHaveLength(24);
                        const actions = Context.get(context, ClusterActions);
                        const request = {
                            caller,
                            entityKey: 'one',
                            action: 'fixture.change',
                            input: 37,
                            intent: { idempotencyKey: 'one' },
                        };
                        expect((yield* actions.execute(request)).output).toBe(37);
                        expect((yield* actions.execute(request)).replayed).toBe(true);
                        expect(yield* sql`SELECT * FROM operational_record`).toHaveLength(1);
                        expect(yield* sql`SELECT * FROM action_commit WHERE result IS NOT NULL`).toHaveLength(1);
                        yield* Ref.set(failInitialization, true);
                        expect(yield* Effect.either(actions.execute(request))).toMatchObject({
                            _tag: 'Left',
                            left: { reason: 'audit-unavailable' },
                        });
                        yield* Ref.set(failInitialization, false);
                        yield* Ref.set(h.identity, { ...caller, tenant: undefined });
                        expect(
                            yield* Effect.either(
                                actions.execute({ ...request, caller: { ...caller, tenant: undefined } })
                            )
                        ).toMatchObject({ _tag: 'Left', left: { reason: 'audit-unavailable' } });
                        const join = Effect.scoped(
                            Effect.gen(
                                /** Always release the candidate listener and its registration on failure. */ function* () {
                                    const peer = yield* NodeSocketServer.make({ host: '127.0.0.1', port: 0 });
                                    yield* Layer.build(runner(peer));
                                }
                            )
                        );
                        yield* verifyRegistration(sql, join);
                    }
                ),
            30000
        );
    }
);
