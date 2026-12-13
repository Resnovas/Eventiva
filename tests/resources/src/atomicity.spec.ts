/**
 * @file tests/resources/src/atomicity.spec.ts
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
import { Context, Effect, Layer, Ref, Schema } from 'effect';
import { HookDeclaration, HookEvent } from '@eventiva/contracts/hook';
import { CurrentTenant, Storage } from '@eventiva/contracts/storage';
import { migrateResources, resourceHookProvider } from '@eventiva/integrations.sql/resource';
import { Integrity } from '@eventiva/runtime/invocation';
import { durable } from '@eventiva/runtime/storage';
import type { Dialect } from '@eventiva/integrations.sql/migrations';
import {
    auth,
    base,
    bind,
    caller,
    data,
    dialects,
    id,
    identity,
    policy,
    rows,
    tenant,
    withDatabase,
} from './fixture.ts';

const participants = [
    'resource_record',
    'resource_revision',
    'command_outbox',
    'action_commit',
    'action_receipt',
    'hook_feed_head',
    'hook_event',
    'hook_subscription',
    'hook_delivery',
] as const;
const failures = {
    resource_record: { _tag: 'ResourceFailure', reason: 'storage' },
    resource_revision: { _tag: 'ResourceFailure', reason: 'storage' },
    command_outbox: { _tag: 'AuditUnavailable' },
    action_commit: { _tag: 'AuditUnavailable' },
    action_receipt: { _tag: 'AuditUnavailable' },
    hook_feed_head: { _tag: 'HookOutboxFailure', reason: 'unavailable' },
    hook_event: { _tag: 'HookOutboxFailure', reason: 'unavailable' },
    hook_subscription: { _tag: 'HookOutboxFailure', reason: 'unavailable' },
    hook_delivery: { _tag: 'HookOutboxFailure', reason: 'unavailable' },
} as const;
const observer = Schema.decodeUnknownSync(HookDeclaration)({
    format: 1,
    pin: {
        tenant,
        owner: { module: 'app.notify', version: '1.0.0', generation: 1 },
        hook: 'crm.notify',
        revision: 1,
    },
    delivery: 'post-commit',
    target: 'declarative',
    capability: { kind: 'observation' },
    observations: ['domain.change'],
    profiles: ['baseline'],
    maxAttempts: 2,
    retryDelayMs: 10,
    timeoutMs: 100,
    concurrency: 1,
    capacity: 4,
});

/**
 * Describe one durable commit set: its idempotency request, resource record, outbox command and hook fact.
 *
 * @param n - The set ordinal, which is also the hook fact's per-resource sequence.
 * @param resource - The resource id the hook fact names.
 * @returns The request, receipt and participant identities for that set.
 */
const set = (n: number, resource: string) => {
    const key = `atomic-commit-${n}`;
    const request = { key, inputHash: `atomic-input-${n}`, caller, action: 'resource.write', version: 1 };
    return {
        key,
        request,
        receipt: {
            id: key,
            caller,
            action: request.action,
            version: request.version,
            inputHash: request.inputHash,
            outcome: 'succeeded',
            startedAt: 1,
            durationMs: 1,
        } as const,
        record: id(100 + n),
        outbox: `atomic-outbox-${n}`,
        event: Schema.decodeUnknownSync(HookEvent)({
            format: 1,
            id: id(200 + n),
            tenant,
            commit: id(300 + n),
            resource,
            resourceId: id(100 + n),
            purpose: 'crm.notify',
            profile: 'baseline',
            operation: 'ordinary',
            sequence: n,
            projection: {
                kind: 'domain.change',
                identity: { module: 'app.crm', version: '1.0.0', generation: 1 },
                change: 'created',
                revision: 1,
            },
        }),
    };
};

/**
 * Record one more real execution of the commit body.
 *
 * @param count - The executions so far.
 * @returns The incremented count.
 */
const increment = (count: number) => count + 1;

/**
 * Install a trigger that rejects every insert into one participant table.
 *
 * @param sql - The fixture database client.
 * @param dialect - The fixture database dialect.
 * @param table - The participant table whose inserts fail.
 * @returns The Effect that installs the trigger.
 */
const rejectInserts = (sql: SqlClient.SqlClient, dialect: Dialect, table: (typeof participants)[number]) =>
    dialect === 'postgres'
        ? Effect.zipRight(
              sql.unsafe(
                  `CREATE OR REPLACE FUNCTION fixture_reject_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture rejects participant insert'; END $$`
              ),
              sql`CREATE TRIGGER fixture_reject_insert BEFORE INSERT ON ${sql(table)} FOR EACH ROW EXECUTE FUNCTION fixture_reject_insert()`
          )
        : sql`CREATE TRIGGER fixture_reject_insert BEFORE INSERT ON ${sql(table)} BEGIN SELECT RAISE(ABORT, 'fixture rejects participant insert'); END`;

/**
 * Drop the insert-rejecting trigger from one participant table.
 *
 * @param sql - The fixture database client.
 * @param dialect - The fixture database dialect.
 * @param table - The participant table whose inserts succeed again.
 * @returns The Effect that drops the trigger.
 */
const allowInserts = (sql: SqlClient.SqlClient, dialect: Dialect, table: (typeof participants)[number]) =>
    dialect === 'postgres'
        ? sql`DROP TRIGGER fixture_reject_insert ON ${sql(table)}`
        : sql`DROP TRIGGER fixture_reject_insert`;

/**
 * Expect each identity-bearing participant table to hold exactly one row naming this set.
 *
 * @param after - Serialized rows of every participant table, keyed by table.
 * @param entry - The committed set.
 */
const expectOneRowPerParticipant = (
    after: Readonly<Record<string, ReadonlyArray<string>>>,
    entry: ReturnType<typeof set>
) => {
    for (const [table, token] of [
        ['resource_record', entry.record],
        ['resource_revision', entry.record],
        ['command_outbox', entry.outbox],
        ['action_commit', entry.key],
        ['action_receipt', entry.key],
        ['hook_event', entry.event.id],
        ['hook_delivery', entry.event.id],
    ] as const)
        expect(
            after[table]?.filter(
                /**
                 * Keep the rows written for this set.
                 *
                 * @param row - One serialized table row.
                 * @returns Whether the row names this set's participant identity.
                 */
                (row) => row.includes(token)
            ),
            `${table} ${entry.key}`
        ).toHaveLength(1);
};

/**
 * Count the rows a participant table holds after two committed sets: shared per-resource tables hold one.
 *
 * @param table - One participant table.
 * @returns One for the feed head and subscription tables, otherwise two.
 */
const committedRows = (table: (typeof participants)[number]) =>
    table === 'hook_feed_head' || table === 'hook_subscription' ? 1 : 2;

for (const dialect of dialects)
    describe(
        `${dialect} same-owner resource, outbox, receipt and hook atomicity`,
        /** Register the shared-owner participant rollback and replay proof per dialect. */ () => {
            it.effect(
                `rolls back every participant when any one insert fails, then commits, replays and ${dialect === 'postgres' ? 'arbitrates two racing identical commits exactly once' : 'replays a second identical commit that its single connection serializes'}`,
                /**
                 * Verify one Integrity commit spanning a resource create, an outbox command and a staged hook fact is all-or-nothing.
                 *
                 * @returns The Effect that runs these assertions.
                 */
                () =>
                    withDatabase(
                        dialect,
                        auth(
                            Effect.gen(
                                /** Fail each participant's insert in turn, require every table empty, then prove success and replay counts; SQLite's one client connection serializes the duplicate pair, so only PostgreSQL makes the database arbitrate a real race. */ function* () {
                                    const resource = yield* base();
                                    yield* migrateResources(dialect, tenant, [resource], policy);
                                    const provider = yield* resourceHookProvider(dialect, tenant, identity, [resource]);
                                    const api = yield* bind(provider);
                                    const integrity = Context.get(
                                        yield* Layer.build(
                                            durable.pipe(
                                                Layer.provide(Layer.succeed(Storage, provider.storage)),
                                                Layer.provide(Layer.succeed(CurrentTenant, { id: tenant }))
                                            )
                                        ),
                                        Integrity
                                    );
                                    const sql = yield* SqlClient.SqlClient;
                                    const runs = yield* Ref.make(0);
                                    /**
                                     * Commit one set's resource create, outbox command and hook fact through durable Integrity.
                                     *
                                     * @param entry - The set to commit.
                                     * @returns The commit result, including whether it was replayed.
                                     */
                                    const commit = (entry: ReturnType<typeof set>) =>
                                        integrity.commit(
                                            entry.request,
                                            auth(
                                                Effect.gen(
                                                    /** Count this execution, then write every participant inside the single owner transaction. */ function* () {
                                                        yield* Ref.update(runs, increment);
                                                        const created = yield* api.create(resource, entry.record, data);
                                                        yield* provider.storage.enqueue(entry.outbox, {
                                                            record: entry.record,
                                                        });
                                                        yield* provider.outbox.stage(entry.event, [observer]);
                                                        return { output: { id: created.id }, receipt: entry.receipt };
                                                    }
                                                )
                                            )
                                        );
                                    const empty = Object.fromEntries(
                                        participants.map(
                                            /**
                                             * Expect no row in a participant table.
                                             *
                                             * @param table - One participant table.
                                             * @returns The table paired with an empty row list.
                                             */
                                            (table) => [table, []]
                                        )
                                    );
                                    expect(yield* rows(sql, participants)).toEqual(empty);
                                    const first = set(1, resource.id);
                                    for (const table of participants) {
                                        yield* rejectInserts(sql, dialect, table);
                                        const before = yield* Ref.get(runs);
                                        const failed = yield* Effect.either(commit(first));
                                        expect(failed, table).toMatchObject({ _tag: 'Left', left: failures[table] });
                                        expect(yield* Ref.get(runs), table).toBe(
                                            table === 'action_commit' ? before : before + 1
                                        );
                                        expect(yield* rows(sql, participants), table).toEqual(empty);
                                        expect(yield* provider.feed.read(0, 100), table).toEqual({
                                            cursor: 0,
                                            events: [],
                                        });
                                        yield* allowInserts(sql, dialect, table);
                                    }
                                    const committed = yield* commit(first);
                                    expect(committed).toMatchObject({ replayed: false, output: { id: first.record } });
                                    const executions = yield* Ref.get(runs);
                                    const replayed = yield* commit(first);
                                    expect(replayed).toEqual({ ...committed, replayed: true });
                                    expect(yield* Ref.get(runs)).toBe(executions);
                                    const second = set(2, resource.id);
                                    const raced = yield* Effect.all([commit(second), commit(second)], {
                                        concurrency: 'unbounded',
                                    });
                                    expect(
                                        raced
                                            .map(
                                                /**
                                                 * Compare replay flags independently of which racer won.
                                                 *
                                                 * @param result - One racer's commit result.
                                                 * @returns Whether that racer replayed.
                                                 */
                                                (result) => result.replayed
                                            )
                                            .sort()
                                    ).toEqual([false, true]);
                                    expect(raced[0]?.output).toEqual(raced[1]?.output);
                                    expect(yield* Ref.get(runs)).toBe(executions + 1);
                                    const after = yield* rows(sql, participants);
                                    for (const entry of [first, second]) expectOneRowPerParticipant(after, entry);
                                    for (const table of participants)
                                        expect(after[table], table).toHaveLength(committedRows(table));
                                    expect(yield* provider.feed.read(0, 100)).toEqual({
                                        cursor: 2,
                                        events: [
                                            { cursor: 1, event: first.event },
                                            { cursor: 2, event: second.event },
                                        ],
                                    });
                                }
                            )
                        )
                    ),
                60000
            );
        }
    );
