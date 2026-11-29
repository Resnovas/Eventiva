/**
 * @file tests/storage/src/contention.spec.ts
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
import type { SqlError } from '@effect/sql/SqlError';
import { Caller, type CallerIdentity } from '@eventiva/contracts/caller';
import { SessionId, SubjectId, TenantId } from '@eventiva/contracts/ids';
import type { Receipt } from '@eventiva/contracts/receipt';
import {
    Conflict,
    CurrentTenant,
    type GuardedCommand,
    RoutingDenied,
    Storage,
    TenantRouter,
} from '@eventiva/contracts/storage';
import { load, migrate, type Dialect } from '@eventiva/integrations.sql/migrations';
import { client } from '@eventiva/integrations.sql/postgres';
import { router, sqlRouter } from '@eventiva/integrations.sql/router';
import { memory } from '@eventiva/integrations.sql/sqlite';
import { storage } from '@eventiva/integrations.sql/storage';
import { Integrity } from '@eventiva/runtime/invocation';
import { durable } from '@eventiva/runtime/storage';
import { describe, expect, it } from '@effect/vitest';
import { Clock, ConfigProvider, Context, Deferred, Effect, Either, Fiber, Layer, Schema, TestClock } from 'effect';

/** Produce ordered UUIDv7-shaped fixture identifiers without a database extension. */
const id = (n: number) => `019b0000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
/** Fixed test-clock origin: every deadline below derives from the effect clock, never from wall time. */
const instant = 1794700000123;
/** A wide pool keeps every contender and the lock observer on its own connection, so acquisition never serializes. */
const pool = 16;
const machine = { pending: ['confirmed'], confirmed: ['closed'], closed: [] };
/** Seed an unversioned pending operational record. */
const record = (n: number) => ({ id: id(n), state: 'pending', version: 0, payload: { n }, leaseUntil: null });
/** Build a live pending-state CAS command a minute ahead of the supplied clock instant, varying one guard at a time. */
const command = (n: number, now: number, overrides: Partial<GuardedCommand> = {}): GuardedCommand => ({
    id: id(n),
    expectedVersion: 0,
    expectedState: 'pending',
    idempotencyKey: `command-${n}`,
    clientMutationId: id(n + 10000),
    deadline: now + 60000,
    ...overrides,
});

const local = process.env['STORAGE_TEST_POSTGRES_URL'] ?? 'postgres://postgres@127.0.0.1:5432/eventiva_test';
const target = new URL(local);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) || target.pathname !== '/eventiva_test')
    throw new Error('Contention conformance requires a disposable loopback eventiva_test database');
/** Configure a PostgreSQL client for a validated disposable endpoint, optionally widening its connection pool. */
const pg = (url: string, size?: number) => {
    const entries: Array<readonly [string, string]> = [['DATABASE_URL', url]];
    if (size !== undefined) entries.push(['DATABASE_POOL_SIZE', String(size)]);
    return client.pipe(Layer.provide(Layer.setConfigProvider(ConfigProvider.fromMap(new Map(entries)))));
};
/**
 * Supply fresh migrated storage and SQL services on an isolated database, releasing them with the test scope.
 *
 * @template A - Scenario result type.
 * @template E - Scenario failure type.
 * @template R - Scenario requirements other than the supplied Storage and SqlClient.
 * @param dialect - SQL dialect whose migrations and client back the scenario.
 * @param effect - Scenario run against the fresh store.
 * @returns The scoped scenario with storage, SQL and the pinned test clock provided.
 */
const withStore = <A, E, R>(dialect: Dialect, effect: Effect.Effect<A, E, R | Storage | SqlClient.SqlClient>) =>
    Effect.scoped(
        Effect.gen(
            /** Allocate a unique PostgreSQL database or a scoped in-memory SQLite database and pin the test clock. */ function* () {
                yield* TestClock.setTime(instant);
                let connection;
                if (dialect === 'postgres') {
                    const admin = Context.get(yield* Layer.build(pg(local)), SqlClient.SqlClient);
                    const database = `contention_${randomUUID().replaceAll('-', '')}`;
                    yield* admin`CREATE DATABASE ${admin(database)} TEMPLATE template0`;
                    yield* Effect.addFinalizer(
                        /** Terminate only this role's remaining sessions, then drop only this fixture database. */ () =>
                            admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${database} AND usename = current_user AND pid <> pg_backend_pid()`.pipe(
                                Effect.zipRight(admin`DROP DATABASE ${admin(database)}`),
                                Effect.orDie
                            )
                    );
                    const url = new URL(local);
                    url.pathname = `/${database}`;
                    connection = yield* Layer.build(pg(url.toString(), pool));
                } else connection = yield* Layer.build(memory());
                const sql = Context.get(connection, SqlClient.SqlClient);
                const migrations = yield* load(
                    fileURLToPath(new URL(`../../../storage/migrations/${dialect}`, import.meta.url))
                );
                yield* migrate(dialect, migrations).pipe(Effect.provideService(SqlClient.SqlClient, sql));
                return yield* effect.pipe(
                    Effect.provide(storage(dialect)),
                    Effect.provideService(SqlClient.SqlClient, sql)
                );
            }
        )
    );

/**
 * Hold a row lock inside an open storage transaction until the returned effect releases and commits it.
 *
 * @template E - Failure type of the locking statement.
 * @param lock - Statement that locks the contended row without changing it.
 * @returns An effect yielding the release effect, which commits the holder and awaits its completion.
 */
const hold = <E>(lock: Effect.Effect<unknown, E>) =>
    Effect.gen(
        /** Fork the holder and wait until it owns the lock, failing instead of hanging if it ends first. */ function* () {
            const s = yield* Storage;
            const locked = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const holder = yield* Effect.fork(
                s.transaction(
                    lock.pipe(
                        Effect.zipRight(Deferred.succeed(locked, undefined)),
                        Effect.zipRight(Deferred.await(release))
                    )
                )
            );
            yield* Deferred.await(locked).pipe(Effect.raceFirst(Fiber.join(holder)));
            return Deferred.succeed(release, undefined).pipe(Effect.zipRight(Fiber.join(holder)));
        }
    );

/**
 * Poll PostgreSQL until enough of this database's sessions wait on a lock at a statement prefix.
 *
 * @param sql - Client for the observation queries; it never joins the contended transactions.
 * @param statement - Leading text of the statement the contenders are blocked in.
 * @param expected - Number of simultaneous waiters required before returning early.
 * @returns The largest number of simultaneous waiters observed within the bounded attempts.
 */
const waiters = (sql: SqlClient.SqlClient, statement: string, expected: number) =>
    Effect.gen(
        /** Bound observation by attempts so a regression fails its assertion instead of hanging. */ function* () {
            let peak = 0;
            for (let attempt = 0; attempt < 2000 && peak < expected; attempt++) {
                const rows =
                    yield* sql`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE ${`${statement}%`}`;
                peak = Math.max(peak, rows.length);
                yield* Effect.yieldNow();
            }
            return peak;
        }
    );

/**
 * Read one resource's quantity ledger as identifier and delta pairs in code-unit order, independent of collation.
 *
 * @param sql - Client reading the committed ledger.
 * @param resource - Stock resource whose entries are returned.
 * @returns An effect yielding the ledger entries with numeric deltas.
 */
const ledger = (sql: SqlClient.SqlClient, resource: string) =>
    sql<{
        id: string;
        delta: string | number;
    }>`SELECT id, delta FROM quantity_ledger WHERE resource = ${resource}`.pipe(
        Effect.map(
            /** Normalize driver integers and sort without relying on database text ordering. */ (rows) =>
                rows
                    .map(
                        /** Convert one driver row to its exact ledger entry. */ (row) => ({
                            id: row.id,
                            delta: Number(row.delta),
                        })
                    )
                    .sort(
                        /** Order entries by identifier code units. */ (a, b) =>
                            a.id < b.id ? -1 : a.id > b.id ? 1 : 0
                    )
        )
    );

/**
 * Sum a resource's ledger deltas in SQL, the projection that available stock must equal.
 *
 * @param sql - Client reading the committed ledger.
 * @param resource - Stock resource whose deltas are summed.
 * @returns An effect yielding the integer sum of every retained delta.
 */
const total = (sql: SqlClient.SqlClient, resource: string) =>
    sql<{
        total: string | number | null;
    }>`SELECT SUM(delta) AS total FROM quantity_ledger WHERE resource = ${resource}`.pipe(
        Effect.map(
            /** Normalize the driver aggregate; an absent ledger sums to zero. */ (rows) => Number(rows[0]?.total ?? 0)
        )
    );

/**
 * Run a raw statement that must be refused and expose its driver message for assertion.
 *
 * @param statement - Raw SQL expected to violate a constraint or append-only trigger.
 * @returns An effect yielding the refused statement's driver message.
 */
const refusal = (statement: Effect.Effect<unknown, SqlError>) =>
    Effect.flip(statement).pipe(
        Effect.map(
            /** Render only the driver cause, which names the violated constraint or trigger. */ (error) =>
                String(error.cause)
        )
    );

for (const dialect of ['postgres', 'sqlite'] as const)
    describe(
        `${dialect} storage contention and evidence`,
        /** Register identical contention and evidence scenarios for both SQL dialects. */ () => {
            it.effect(
                'blocked asymmetric reservations admit a maximal set and keep the ledger equal to stock',
                /**
                 * Verify contended reservations cannot oversell, reject only unavailable demand and conserve ledger evidence.
                 *
                 * The wake order may never ask for exactly the remainder, so the scenario then reserves the exact
                 * remainder and one more unit: an admission check that refuses exact fits cannot pass either way.
                 */ () =>
                    withStore(
                        dialect,
                        Effect.gen(
                            /** Block every contender behind one stock lock before any of them can decide. */ function* () {
                                const s = yield* Storage;
                                const sql = yield* SqlClient.SqlClient;
                                const resource = id(100);
                                const capacity = 10;
                                yield* s.stock(resource, capacity);
                                const now = yield* Clock.currentTimeMillis;
                                const attempts = [6, 1, 5, 2, 4, 3, 7].map(
                                    /** Give each unequal quantity its own reservation identity. */ (quantity, i) => ({
                                        quantity,
                                        reservation: id(101 + i),
                                    })
                                );
                                const release = yield* hold(
                                    sql`UPDATE stock SET available = available WHERE id = ${resource}`
                                );
                                const race = yield* Effect.fork(
                                    Effect.all(
                                        attempts.map(
                                            /** Pair each outcome with the quantity it requested. */ ({
                                                quantity,
                                                reservation,
                                            }) =>
                                                Effect.either(
                                                    s.reserve(reservation, resource, quantity, now + 60000)
                                                ).pipe(
                                                    Effect.map(
                                                        /** Retain the requested quantity beside its result. */ (
                                                            result
                                                        ) => ({
                                                            quantity,
                                                            result,
                                                        })
                                                    )
                                                )
                                        ),
                                        { concurrency: 'unbounded' }
                                    )
                                );
                                if (dialect === 'postgres')
                                    expect(
                                        yield* waiters(
                                            sql,
                                            'UPDATE stock SET available = available WHERE',
                                            attempts.length
                                        )
                                    ).toBe(attempts.length);
                                yield* release;
                                const outcomes = yield* Fiber.join(race);
                                const admitted = outcomes.filter(
                                    /** Select reservations that debited stock. */ (outcome) =>
                                        Either.isRight(outcome.result)
                                );
                                const rejected = outcomes.filter(
                                    /** Select reservations that were refused. */ (outcome) =>
                                        Either.isLeft(outcome.result)
                                );
                                expect(admitted.length).toBeGreaterThan(0);
                                expect(rejected.length).toBeGreaterThan(0);
                                for (const outcome of rejected)
                                    expect(outcome.result).toMatchObject({
                                        left: { _tag: 'StorageConflict', reason: 'unavailable' },
                                    });
                                const consumed = admitted.reduce(
                                    /** Sum admitted demand only. */ (sum, outcome) => sum + outcome.quantity,
                                    0
                                );
                                const available = yield* s.available(resource);
                                expect(available).toBe(capacity - consumed);
                                for (const outcome of rejected) expect(outcome.quantity).toBeGreaterThan(available);
                                expect(yield* total(sql, resource)).toBe(available);
                                expect(yield* ledger(sql, resource)).toHaveLength(1 + admitted.length);
                                const [pending] = yield* sql<{
                                    count: string | number;
                                    held: string | number | null;
                                }>`SELECT COUNT(*) AS count, SUM(quantity) AS held FROM reservation WHERE resource = ${resource} AND state = 'pending'`;
                                expect(Number(pending?.count)).toBe(admitted.length);
                                expect(Number(pending?.held)).toBe(consumed);
                                if (available > 0) yield* s.reserve(id(108), resource, available, now + 60000);
                                expect(yield* s.available(resource)).toBe(0);
                                expect(yield* total(sql, resource)).toBe(0);
                                expect(yield* ledger(sql, resource)).toHaveLength(
                                    1 + admitted.length + (available > 0 ? 1 : 0)
                                );
                                expect(
                                    yield* Effect.either(s.reserve(id(109), resource, 1, now + 60000))
                                ).toMatchObject({ left: { _tag: 'StorageConflict', reason: 'unavailable' } });
                                expect(yield* s.available(resource)).toBe(0);
                                expect(yield* total(sql, resource)).toBe(0);
                            }
                        )
                    ),
                30000
            );

            it.effect(
                'a duplicate reservation id is a typed conflict that leaves stock, ledger and the first hold unchanged',
                /** Verify identifier reuse rolls back the debit it would otherwise have applied, on the same or another resource. */ () =>
                    withStore(
                        dialect,
                        Effect.gen(
                            /** Reuse one reservation identity after its first hold succeeds. */ function* () {
                                const s = yield* Storage;
                                const sql = yield* SqlClient.SqlClient;
                                const [first, second, reservation] = [id(200), id(201), id(202)];
                                const now = yield* Clock.currentTimeMillis;
                                yield* s.stock(first, 10);
                                yield* s.stock(second, 10);
                                yield* s.reserve(reservation, first, 3, now + 60000);
                                const before = yield* ledger(sql, first);
                                for (const resource of [first, second])
                                    expect(
                                        yield* Effect.either(s.reserve(reservation, resource, 2, now + 60000))
                                    ).toMatchObject({
                                        left: { _tag: 'StorageConflict', id: reservation, reason: 'duplicate' },
                                    });
                                expect(yield* s.available(first)).toBe(7);
                                expect(yield* s.available(second)).toBe(10);
                                expect(yield* ledger(sql, first)).toEqual(before);
                                expect(yield* ledger(sql, second)).toEqual([{ id: `${second}:initial`, delta: 10 }]);
                                const rows = yield* sql<{
                                    resource: string;
                                    quantity: string | number;
                                    state: string;
                                }>`SELECT resource, quantity, state FROM reservation`;
                                expect(
                                    rows.map(
                                        /** Normalize the driver quantity. */ (row) => ({
                                            ...row,
                                            quantity: Number(row.quantity),
                                        })
                                    )
                                ).toEqual([{ resource: first, quantity: 3, state: 'pending' }]);
                            }
                        )
                    ),
                30000
            );

            it.effect(
                'the stock CHECK constraint refuses a negative raw balance',
                /** Verify the database itself, not only the storage port, forbids negative availability. */ () =>
                    withStore(
                        dialect,
                        Effect.gen(
                            /** Bypass storage with a raw update and confirm the balance survives. */ function* () {
                                const s = yield* Storage;
                                const sql = yield* SqlClient.SqlClient;
                                yield* s.stock(id(250), 4);
                                expect(
                                    yield* refusal(sql`UPDATE stock SET available = -1 WHERE id = ${id(250)}`)
                                ).toMatch(/check constraint/i);
                                expect(yield* s.available(id(250))).toBe(4);
                            }
                        )
                    ),
                30000
            );

            it.effect(
                'every stock transition appends exact ledger evidence and evidence tables refuse raw rewrites',
                /** Verify stock, reserve, release, confirm and expiry each leave exact deltas whose sum equals availability. */ () =>
                    withStore(
                        dialect,
                        Effect.gen(
                            /** Walk one resource through each transition, checking exact rows after every step. */ function* () {
                                const s = yield* Storage;
                                const sql = yield* SqlClient.SqlClient;
                                const resource = id(300);
                                const [released, confirmed, expired] = [id(301), id(302), id(303)];
                                /**
                                 * Compare the exact ledger, the recorded balance and the SQL delta sum.
                                 *
                                 * @param expected - Exact ledger entries as identifier and delta pairs.
                                 * @param available - Expected recorded available stock.
                                 * @returns An effect asserting the evidence for the current step.
                                 */
                                const step = (expected: ReadonlyArray<readonly [string, number]>, available: number) =>
                                    Effect.gen(
                                        /** Read the ledger and both balance projections for this step. */ function* () {
                                            expect(yield* ledger(sql, resource)).toEqual(
                                                expected
                                                    .map(
                                                        /** Shape one expected entry like a ledger row. */ ([
                                                            key,
                                                            delta,
                                                        ]) => ({
                                                            id: key,
                                                            delta,
                                                        })
                                                    )
                                                    .sort(
                                                        /** Order expected entries like the ledger reader. */ (a, b) =>
                                                            a.id < b.id ? -1 : a.id > b.id ? 1 : 0
                                                    )
                                            );
                                            expect(yield* s.available(resource)).toBe(available);
                                            expect(yield* total(sql, resource)).toBe(available);
                                        }
                                    );
                                const now = yield* Clock.currentTimeMillis;
                                yield* s.stock(resource, 10);
                                const evidence: Array<readonly [string, number]> = [[`${resource}:initial`, 10]];
                                yield* step(evidence, 10);
                                yield* s.reserve(released, resource, 3, now + 60000);
                                evidence.push([`${released}:reserve`, -3]);
                                yield* step(evidence, 7);
                                yield* s.settle(released, 'released');
                                evidence.push([`${released}:release`, 3]);
                                yield* step(evidence, 10);
                                yield* s.reserve(confirmed, resource, 4, now + 60000);
                                evidence.push([`${confirmed}:reserve`, -4]);
                                yield* step(evidence, 6);
                                yield* s.settle(confirmed, 'confirmed');
                                yield* step(evidence, 6);
                                yield* s.reserve(expired, resource, 2, now + 1000);
                                evidence.push([`${expired}:reserve`, -2]);
                                yield* step(evidence, 4);
                                yield* TestClock.adjust('2 seconds');
                                yield* s.expire;
                                evidence.push([`${expired}:expired`, 2]);
                                yield* step(evidence, 6);
                                yield* s.expire;
                                yield* step(evidence, 6);
                                const later = yield* Clock.currentTimeMillis;
                                yield* s.create(record(310));
                                yield* s.compareAndSet(command(310, later), 'confirmed', null, machine);
                                const history = yield* sql`SELECT * FROM transition_history`;
                                expect(history).toHaveLength(1);
                                for (const statement of [
                                    sql`UPDATE quantity_ledger SET delta = 0 WHERE resource = ${resource}`,
                                    sql`DELETE FROM quantity_ledger WHERE resource = ${resource}`,
                                    sql`UPDATE transition_history SET next_state = 'closed'`,
                                    sql`DELETE FROM transition_history`,
                                ])
                                    expect(yield* refusal(statement)).toMatch(/append-only evidence/);
                                yield* step(evidence, 6);
                                expect(yield* sql`SELECT * FROM transition_history`).toEqual(history);
                            }
                        )
                    ),
                30000
            );

            it.effect(
                'compareAndSet decides its deadline after a proven lock wait and writes no history',
                /** Verify a lock wait cannot extend a guarded command's deadline. */ () =>
                    withStore(
                        dialect,
                        Effect.gen(
                            /** Advance the clock only after the waiter is observably blocked on the record lock. */ function* () {
                                const s = yield* Storage;
                                const sql = yield* SqlClient.SqlClient;
                                yield* s.create(record(400));
                                const now = yield* Clock.currentTimeMillis;
                                const release = yield* hold(
                                    sql`UPDATE operational_record SET state = state WHERE id = ${id(400)}`
                                );
                                const waiter = yield* Effect.fork(
                                    Effect.either(
                                        s.compareAndSet(
                                            command(400, now, { deadline: now + 1000 }),
                                            'confirmed',
                                            null,
                                            machine
                                        )
                                    )
                                );
                                if (dialect === 'postgres')
                                    expect(yield* waiters(sql, 'SELECT * FROM operational_record WHERE id =', 1)).toBe(
                                        1
                                    );
                                yield* TestClock.adjust('2 seconds');
                                yield* release;
                                expect(yield* Fiber.join(waiter)).toMatchObject({
                                    left: { _tag: 'StorageConflict', reason: 'expired' },
                                });
                                expect(yield* s.get(id(400))).toEqual(record(400));
                                expect(yield* sql`SELECT * FROM transition_history`).toHaveLength(0);
                            }
                        )
                    ),
                30000
            );

            it.effect(
                'reserve decides its expiry after a proven stock lock wait and debits nothing',
                /** Verify a lock wait cannot admit a hold whose expiry passed while it waited. */ () =>
                    withStore(
                        dialect,
                        Effect.gen(
                            /** Advance the clock only after the reservation is observably blocked on the stock lock. */ function* () {
                                const s = yield* Storage;
                                const sql = yield* SqlClient.SqlClient;
                                const resource = id(410);
                                yield* s.stock(resource, 5);
                                const now = yield* Clock.currentTimeMillis;
                                const release = yield* hold(
                                    sql`UPDATE stock SET available = available WHERE id = ${resource}`
                                );
                                const waiter = yield* Effect.fork(
                                    Effect.either(s.reserve(id(411), resource, 2, now + 1000))
                                );
                                if (dialect === 'postgres')
                                    expect(yield* waiters(sql, 'UPDATE stock SET available = available WHERE', 1)).toBe(
                                        1
                                    );
                                yield* TestClock.adjust('2 seconds');
                                yield* release;
                                expect(yield* Fiber.join(waiter)).toMatchObject({
                                    left: { _tag: 'StorageConflict', id: id(411), reason: 'expired' },
                                });
                                expect(yield* s.available(resource)).toBe(5);
                                expect(yield* ledger(sql, resource)).toEqual([{ id: `${resource}:initial`, delta: 5 }]);
                                expect(yield* sql`SELECT * FROM reservation`).toHaveLength(0);
                            }
                        )
                    ),
                30000
            );

            it.effect(
                'settle decides expiry after a proven reservation lock wait and releases nothing',
                /** Verify a lock wait cannot settle a hold that expired while it waited. */ () =>
                    withStore(
                        dialect,
                        Effect.gen(
                            /** Advance the clock only after settlement is observably blocked on the reservation lock. */ function* () {
                                const s = yield* Storage;
                                const sql = yield* SqlClient.SqlClient;
                                const [resource, reservation] = [id(420), id(421)];
                                yield* s.stock(resource, 5);
                                const now = yield* Clock.currentTimeMillis;
                                yield* s.reserve(reservation, resource, 2, now + 1000);
                                const before = yield* ledger(sql, resource);
                                const release = yield* hold(
                                    sql`UPDATE reservation SET state = state WHERE id = ${reservation}`
                                );
                                const waiter = yield* Effect.fork(Effect.either(s.settle(reservation, 'released')));
                                if (dialect === 'postgres')
                                    expect(yield* waiters(sql, 'SELECT * FROM reservation WHERE id =', 1)).toBe(1);
                                yield* TestClock.adjust('2 seconds');
                                yield* release;
                                expect(yield* Fiber.join(waiter)).toMatchObject({
                                    left: { _tag: 'StorageConflict', id: reservation, reason: 'expired' },
                                });
                                expect(yield* sql`SELECT state FROM reservation`).toEqual([{ state: 'pending' }]);
                                expect(yield* s.available(resource)).toBe(3);
                                expect(yield* ledger(sql, resource)).toEqual(before);
                            }
                        )
                    ),
                30000
            );

            it.effect(
                'a contended CAS race leaves exactly the winner transition history row',
                /** Verify history records the winning client mutation id, edge, version and decision time. */ () =>
                    withStore(
                        dialect,
                        Effect.gen(
                            /** Block three distinct mutations on one record, then release them together. */ function* () {
                                const s = yield* Storage;
                                const sql = yield* SqlClient.SqlClient;
                                yield* s.create(record(500));
                                const now = yield* Clock.currentTimeMillis;
                                const release = yield* hold(
                                    sql`UPDATE operational_record SET state = state WHERE id = ${id(500)}`
                                );
                                const race = yield* Effect.fork(
                                    Effect.all(
                                        [0, 1, 2].map(
                                            /** Give each contender its own client mutation id and payload. */ (i) => {
                                                const guarded = command(500, now, { clientMutationId: id(5000 + i) });
                                                return Effect.either(
                                                    s.compareAndSet(guarded, 'confirmed', { winner: i }, machine)
                                                ).pipe(
                                                    Effect.map(
                                                        /** Keep the command and payload marker beside the result. */ (
                                                            result
                                                        ) => ({ guarded, i, result })
                                                    )
                                                );
                                            }
                                        ),
                                        { concurrency: 'unbounded' }
                                    )
                                );
                                if (dialect === 'postgres')
                                    expect(yield* waiters(sql, 'SELECT * FROM operational_record WHERE id =', 3)).toBe(
                                        3
                                    );
                                yield* release;
                                const outcomes = yield* Fiber.join(race);
                                const winners = outcomes.filter(
                                    /** Select the transition that committed. */ (outcome) =>
                                        Either.isRight(outcome.result)
                                );
                                expect(winners).toHaveLength(1);
                                for (const outcome of outcomes)
                                    if (Either.isLeft(outcome.result))
                                        expect(outcome.result).toMatchObject({ left: { reason: 'stale' } });
                                const [winner] = winners;
                                if (!winner) return yield* Effect.dieMessage('Expected one committed transition');
                                const rows = yield* sql<{
                                    command_id: string;
                                    record_id: string;
                                    previous_state: string;
                                    next_state: string;
                                    version: string | number;
                                    occurred_at: Date | number;
                                }>`SELECT command_id, record_id, previous_state, next_state, version, occurred_at FROM transition_history`;
                                expect(
                                    rows.map(
                                        /** Normalize driver integers and timestamps to exact epoch values. */ (
                                            row
                                        ) => ({
                                            ...row,
                                            version: Number(row.version),
                                            occurred_at:
                                                row.occurred_at instanceof Date
                                                    ? row.occurred_at.getTime()
                                                    : Number(row.occurred_at),
                                        })
                                    )
                                ).toEqual([
                                    {
                                        command_id: winner.guarded.clientMutationId,
                                        record_id: id(500),
                                        previous_state: 'pending',
                                        next_state: 'confirmed',
                                        version: 1,
                                        occurred_at: now,
                                    },
                                ]);
                                expect(yield* s.get(id(500))).toEqual({
                                    ...record(500),
                                    state: 'confirmed',
                                    version: 1,
                                    payload: { winner: winner.i },
                                });
                            }
                        )
                    ),
                30000
            );

            it.effect(
                'reusing a client mutation id on another record is a typed duplicate that rolls the update back',
                /** Verify the transition history key cannot be reused across records, even while its first use is uncommitted. */ () =>
                    withStore(
                        dialect,
                        Effect.gen(
                            /** Reuse one id after commit, then race a second use against an uncommitted first use. */ function* () {
                                const s = yield* Storage;
                                const sql = yield* SqlClient.SqlClient;
                                for (const n of [600, 601, 602, 603, 604]) yield* s.create(record(n));
                                const now = yield* Clock.currentTimeMillis;
                                const reused = id(6000);
                                yield* s.compareAndSet(
                                    command(600, now, { clientMutationId: reused }),
                                    'confirmed',
                                    null,
                                    machine
                                );
                                expect(
                                    yield* Effect.either(
                                        s.compareAndSet(
                                            command(600, now, { clientMutationId: reused }),
                                            'confirmed',
                                            null,
                                            machine
                                        )
                                    )
                                ).toMatchObject({ left: { id: id(600), reason: 'stale' } });
                                for (const [overrides, reason] of [
                                    [{ expectedVersion: 3 }, 'stale'],
                                    [{ deadline: now }, 'expired'],
                                    [{}, 'duplicate'],
                                ] as const)
                                    expect(
                                        yield* Effect.either(
                                            s.compareAndSet(
                                                command(601, now, { ...overrides, clientMutationId: reused }),
                                                'confirmed',
                                                null,
                                                machine
                                            )
                                        )
                                    ).toMatchObject({
                                        left: {
                                            _tag: 'StorageConflict',
                                            id: reason === 'duplicate' ? reused : id(601),
                                            reason,
                                        },
                                    });
                                expect(yield* s.get(id(601))).toEqual(record(601));
                                for (const [holder, contender, outcome] of [
                                    [602, 603, 'commit'],
                                    [604, 601, 'rollback'],
                                ] as const) {
                                    const shared = id(7000 + holder);
                                    const locked = yield* Deferred.make<void>();
                                    const release = yield* Deferred.make<void>();
                                    const first = yield* Effect.fork(
                                        Effect.either(
                                            s.transaction(
                                                Effect.gen(
                                                    /** Keep the first use's history row uncommitted until released. */ function* () {
                                                        yield* s.compareAndSet(
                                                            command(holder, now, { clientMutationId: shared }),
                                                            'confirmed',
                                                            null,
                                                            machine
                                                        );
                                                        yield* Deferred.succeed(locked, undefined);
                                                        yield* Deferred.await(release);
                                                        if (outcome === 'rollback')
                                                            return yield* new Conflict({ id: shared, reason: 'stale' });
                                                    }
                                                )
                                            )
                                        )
                                    );
                                    yield* Deferred.await(locked);
                                    const second = yield* Effect.fork(
                                        Effect.either(
                                            s.compareAndSet(
                                                command(contender, now, { clientMutationId: shared }),
                                                'confirmed',
                                                null,
                                                machine
                                            )
                                        )
                                    );
                                    if (dialect === 'postgres')
                                        expect(yield* waiters(sql, 'INSERT INTO transition_history', 1)).toBe(1);
                                    yield* Deferred.succeed(release, undefined);
                                    expect(Either.isRight(yield* Fiber.join(first))).toBe(outcome === 'commit');
                                    const result = yield* Fiber.join(second);
                                    if (outcome === 'commit') {
                                        expect(result).toMatchObject({ left: { id: shared, reason: 'duplicate' } });
                                        expect(yield* s.get(id(contender))).toEqual(record(contender));
                                        expect(yield* s.get(id(holder))).toMatchObject({ version: 1 });
                                    } else {
                                        expect(Either.isRight(result)).toBe(true);
                                        expect(yield* s.get(id(contender))).toMatchObject({ version: 1 });
                                        expect(yield* s.get(id(holder))).toEqual(record(holder));
                                    }
                                }
                                const history = yield* sql<{
                                    command_id: string;
                                    record_id: string;
                                }>`SELECT command_id, record_id FROM transition_history`;
                                expect(
                                    [...history].sort(
                                        /** Order rows by command id code units. */ (a, b) =>
                                            a.command_id < b.command_id ? -1 : a.command_id > b.command_id ? 1 : 0
                                    )
                                ).toEqual([
                                    { command_id: reused, record_id: id(600) },
                                    { command_id: id(7602), record_id: id(602) },
                                    { command_id: id(7604), record_id: id(601) },
                                ]);
                            }
                        )
                    ),
                30000
            );

            it.effect(
                'stale, expired and illegal commands through Integrity.commit surface typed denials and roll back',
                /** Verify the durable action path maps each CAS conflict and leaves every evidence table unchanged. */ () =>
                    withStore(
                        dialect,
                        Effect.gen(
                            /** Commit one transition, then submit three guarded commands that each fail after earlier writes. */ function* () {
                                const s = yield* Storage;
                                const sql = yield* SqlClient.SqlClient;
                                const tenant = Schema.decodeUnknownSync(TenantId)(id(801));
                                const caller: CallerIdentity = {
                                    subject: Schema.decodeUnknownSync(SubjectId)(id(800)),
                                    kind: 'human',
                                    tenant,
                                    session: Schema.decodeUnknownSync(SessionId)(id(802)),
                                };
                                const receipt: Receipt = {
                                    id: 'success',
                                    caller,
                                    action: 'test.write',
                                    version: 1,
                                    inputHash: 'hash',
                                    outcome: 'succeeded',
                                    startedAt: instant,
                                    durationMs: 1,
                                };
                                /**
                                 * Count the rows of one participant table.
                                 *
                                 * @param table - Table whose committed rows are counted.
                                 * @returns An effect yielding the row count.
                                 */
                                const count = (table: string) =>
                                    sql<{ count: string | number }>`SELECT COUNT(*) AS count FROM ${sql(table)}`.pipe(
                                        Effect.map(
                                            /** Normalize the driver aggregate. */ (rows) => Number(rows[0]?.count)
                                        )
                                    );
                                const tables = [
                                    'action_commit',
                                    'transition_history',
                                    'action_receipt',
                                    'command_outbox',
                                    'operational_record',
                                ];
                                yield* Effect.gen(
                                    /** Use the durable runtime services inside the authenticated tenant scope. */ function* () {
                                        const integrity = yield* Integrity;
                                        const now = yield* Clock.currentTimeMillis;
                                        yield* s.create(record(810));
                                        /**
                                         * Build one action whose handler writes first and then applies a guarded transition.
                                         *
                                         * @param n - Fixture number of the record and client mutation id this invocation writes.
                                         * @param guarded - Guarded command applied after the handler's earlier writes.
                                         * @param next - Requested next state.
                                         * @returns The Integrity commit effect for this invocation.
                                         */
                                        const act = (n: number, guarded: GuardedCommand, next: string) =>
                                            integrity.commit(
                                                {
                                                    key: `action-${n}`,
                                                    inputHash: 'hash',
                                                    caller,
                                                    action: 'test.write',
                                                    version: 1,
                                                },
                                                Effect.gen(
                                                    /** Stage outbox and record writes that must roll back with a later conflict. */ function* () {
                                                        yield* s.enqueue(`outbox-${n}`, { n });
                                                        yield* s.create(record(n));
                                                        yield* s.compareAndSet(
                                                            { ...guarded, clientMutationId: id(n + 10000) },
                                                            next,
                                                            { n },
                                                            machine
                                                        );
                                                        return {
                                                            output: { n },
                                                            receipt: { ...receipt, id: `receipt-${n}` },
                                                        };
                                                    }
                                                )
                                            );
                                        expect((yield* act(811, command(810, now), 'confirmed')).replayed).toBe(false);
                                        const before = yield* Effect.all(tables.map(count));
                                        expect(before).toEqual([1, 1, 1, 1, 2]);
                                        const confirmed = { expectedState: 'confirmed', expectedVersion: 1 } as const;
                                        for (const [n, guarded, next, reason] of [
                                            [
                                                812,
                                                command(810, now, { ...confirmed, expectedVersion: 0 }),
                                                'closed',
                                                'stale',
                                            ],
                                            [
                                                813,
                                                command(810, now, { ...confirmed, deadline: now }),
                                                'closed',
                                                'expired',
                                            ],
                                            [814, command(810, now, confirmed), 'pending', 'illegal-transition'],
                                        ] as const)
                                            expect(yield* Effect.either(act(n, guarded, next))).toMatchObject({
                                                left: { _tag: 'InvocationDenied', action: 'test.write', reason },
                                            });
                                        expect(yield* Effect.all(tables.map(count))).toEqual(before);
                                        expect(yield* s.get(id(810))).toMatchObject({ state: 'confirmed', version: 1 });
                                    }
                                ).pipe(Effect.provide(durable), Effect.provideService(CurrentTenant, { id: tenant }));
                            }
                        )
                    ),
                30000
            );

            it.effect(
                'a revoked authorization is refused before the tenant resolver runs, including on route reuse',
                /** Verify both routers authorize before resolution, so revocation never reaches database selection. */ () =>
                    withStore(
                        dialect,
                        Effect.gen(
                            /** Count resolver calls across authorized, revoked and nested-revoked routes. */ function* () {
                                const s = yield* Storage;
                                const sql = yield* SqlClient.SqlClient;
                                yield* s.create(record(900));
                                const tenant = Schema.decodeUnknownSync(TenantId)(id(901));
                                const who: CallerIdentity = {
                                    subject: Schema.decodeUnknownSync(SubjectId)(id(902)),
                                    kind: 'human',
                                    tenant,
                                    session: Schema.decodeUnknownSync(SessionId)(id(903)),
                                };
                                const read = Effect.flatMap(
                                    TenantRouter,
                                    /** Read through the router-selected store only. */ (r) =>
                                        r.run(
                                            tenant,
                                            Effect.flatMap(
                                                Storage,
                                                /** Read the seeded record from the routed store. */ (store) =>
                                                    store.get(id(900))
                                            )
                                        )
                                );
                                const state = { allowed: true, resolutions: 0 };
                                /** Consult mutable permission state on every routing attempt. */
                                const authorize = () =>
                                    state.allowed ? Effect.void : Effect.fail(new RoutingDenied({ reason: 'revoked' }));
                                const layers = [
                                    router(
                                        /** Count resolution before returning the fixture store. */ () =>
                                            Effect.sync(
                                                /** Record that database selection was reached. */ () => {
                                                    state.resolutions++;
                                                    return s;
                                                }
                                            ),
                                        authorize
                                    ),
                                    sqlRouter(
                                        dialect,
                                        /** Count resolution before returning the fixture client. */ () =>
                                            Effect.sync(
                                                /** Record that client selection was reached. */ () => {
                                                    state.resolutions++;
                                                    return sql;
                                                }
                                            ),
                                        authorize
                                    ),
                                ];
                                for (const layer of layers) {
                                    state.allowed = true;
                                    state.resolutions = 0;
                                    /**
                                     * Provide the router under test and the authenticated caller.
                                     *
                                     * @template A - Routed result type.
                                     * @template E - Routed failure type.
                                     * @param effect - Effect that resolves storage through TenantRouter.
                                     * @returns The effect with routing and caller identity provided.
                                     */
                                    const routed = <A, E>(effect: Effect.Effect<A, E, TenantRouter>) =>
                                        effect.pipe(Effect.provide(layer), Effect.provideService(Caller, who));
                                    expect(yield* routed(read)).toMatchObject({ id: id(900) });
                                    expect(state.resolutions).toBe(1);
                                    state.allowed = false;
                                    expect(yield* Effect.either(routed(read))).toMatchObject({
                                        left: { _tag: 'RoutingDenied', reason: 'revoked' },
                                    });
                                    expect(state.resolutions).toBe(1);
                                    state.allowed = true;
                                    const nested = Effect.flatMap(
                                        TenantRouter,
                                        /** Revoke inside an authorized route, then reuse the same tenant route. */ (
                                            r
                                        ) =>
                                            r.run(
                                                tenant,
                                                Effect.suspend(
                                                    /** Revoke only after the outer route was admitted and resolved. */ () => {
                                                        state.allowed = false;
                                                        return Effect.either(read);
                                                    }
                                                )
                                            )
                                    );
                                    expect(yield* routed(nested)).toMatchObject({
                                        left: { _tag: 'RoutingDenied', reason: 'revoked' },
                                    });
                                    expect(state.resolutions).toBe(2);
                                }
                            }
                        )
                    ),
                30000
            );
        }
    );
