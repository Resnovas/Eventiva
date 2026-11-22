/**
 * @file tests/storage/fixtures/hook-process.mjs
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

import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { SqlClient } from '@effect/sql';
import { SqliteClient } from '@effect/sql-sqlite-node';
import { Flags } from '@eventiva/contracts/flags';
import {
    HookChangeFeed,
    HookDeclaration,
    HookDenied,
    HookEvent,
    HookOperatorPolicy,
    HookOutbox,
    HookRecovery,
    HookReleasePolicy,
} from '@eventiva/contracts/hook';
import { TenantId } from '@eventiva/contracts/ids';
import { CurrentTenant, Storage } from '@eventiva/contracts/storage';
import { hookStorage } from '@eventiva/integrations.sql/hook';
import { load, migrate } from '@eventiva/integrations.sql/migrations';
import { client } from '@eventiva/integrations.sql/postgres';
import { HookDispatcher, HookDispatcherLive, HookSink } from '@eventiva/runtime/hook';
import { Cause, ConfigProvider, Context, Deferred, Effect, Exit, FiberSet, Layer, Schema, Scope } from 'effect';

// Reviewed synthetic SQL sink only. This is not a production accepting sink,
// principal registry, or substitute for canonical ActionHost authorization.
// Its deduplication is not a general exactly-once delivery guarantee.
/**
 * Generate a deterministic UUIDv7-shaped identifier from a small integer sequence number.
 *
 * @param {number} n - Non-negative integer encoded into the trailing 12 hexadecimal digits.
 * @returns {string} Deterministic synthetic UUID string for fixture records.
 */
const id = (n) => `019b0000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const tenant = TenantId.make(id(1));
const consumer = 'trusted-synthetic-consumer';
const identity = { module: 'fixture', version: '1.0.0', generation: 1 };
const declaration = Schema.decodeUnknownSync(HookDeclaration)({
    format: 1,
    pin: { tenant, owner: identity, hook: 'fixture.process', revision: 1 },
    delivery: 'post-commit',
    target: 'declarative',
    capability: { kind: 'observation' },
    observations: ['domain.change'],
    profiles: ['baseline'],
    maxAttempts: 4,
    retryDelayMs: 10,
    timeoutMs: 1000,
    concurrency: 1,
    capacity: 1,
});
const event = Schema.decodeUnknownSync(HookEvent)({
    format: 1,
    id: id(11),
    tenant,
    commit: id(21),
    resource: 'fixture.record',
    resourceId: id(5),
    purpose: 'fixture.notify',
    profile: 'baseline',
    operation: 'ordinary',
    sequence: 1,
    projection: { kind: 'domain.change', identity, change: 'updated', revision: 1 },
});
/**
 * Build a Postgres client layer configured with the fixture database URL and a two-connection pool.
 *
 * @param {string} url - Connection string pointing to a local Postgres database.
 * @returns {object} An Effect layer providing a configured Postgres SQL client.
 */
const pg = (url) =>
    client.pipe(
        Layer.provide(
            Layer.setConfigProvider(
                ConfigProvider.fromMap(
                    new Map([
                        ['DATABASE_URL', url],
                        ['DATABASE_POOL_SIZE', '2'],
                    ])
                )
            )
        )
    );
/**
 * Validate that a Postgres fixture URL targets loopback and an allowed hook-process test database name.
 *
 * @param {string} value - Candidate Postgres connection string to inspect.
 * @param {boolean} [admin=false] - Whether to require the administrative `/eventiva_test` database instead of an ephemeral hook database.
 * @returns {URL} The validated loopback Postgres URL.
 */
const checked = (value, admin = false) => {
    const url = new URL(value);
    assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
    assert.ok(admin ? url.pathname === '/eventiva_test' : /^\/hook_process_[a-f0-9]+$/.test(url.pathname));
    return url;
};
/**
 * Open a scoped SQL client context for the requested dialect and database target.
 *
 * @param {string} dialect - Storage engine dialect (`'sqlite'` or `'postgres'`).
 * @param {string} target - SQLite filename or loopback Postgres connection string.
 * @returns {object} Scoped Effect yielding a context containing `SqlClient`.
 */
const connect = (dialect, target) =>
    Layer.build(dialect === 'sqlite' ? SqliteClient.layer({ filename: target }) : pg(checked(target).href));
/**
 * Build the hook storage service context backed by the given SQL client and fixture tenant.
 *
 * @param {string} dialect - Storage engine dialect (`'sqlite'` or `'postgres'`).
 * @param {object} sql - Live SQL client instance for the active dialect.
 * @returns {object} Scoped Effect yielding the hook storage service context.
 */
const services = (dialect, sql) =>
    Layer.build(
        hookStorage(dialect).pipe(
            Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
            Layer.provide(Layer.succeed(CurrentTenant, { id: tenant }))
        )
    );
const scope = await Effect.runPromise(Scope.make());
/**
 * Execute a scoped Effect within the fixture's shared top-level lifetime scope.
 *
 * @param {object} effect - The scoped Effect program to evaluate.
 * @returns {Promise<unknown>} Promise resolving to the Effect's output value.
 */
const run = (effect) => Effect.runPromise(effect.pipe(Scope.extend(scope)));
const [role, dialect, target] = process.argv.slice(2);
assert.ok(['sqlite', 'postgres'].includes(dialect));

if (role === 'worker') {
    const sql = Context.get(await run(connect(dialect, target)), SqlClient.SqlClient);
    const context = await run(services(dialect, sql));
    const outbox = Context.get(context, HookOutbox);
    const recovery = Context.get(context, HookRecovery);
    const feed = Context.get(context, HookChangeFeed);
    const tasks = await run(FiberSet.make());
    const runFork = await run(FiberSet.runtime(tasks)());
    // Fixture state is shared by independent connections, not captured in a
    // worker's registration or claim. It grants no production release authority.
    const releasePolicy = {
        /**
         * Read and retain the current synthetic decision on every dispatcher attempt.
         *
         * @param {object} selected - Registered hook declaration selected for dispatch.
         * @param {object} fact - Committed hook event being checked for release.
         * @returns {object} Effect succeeding when allowed or failing with `HookDenied` when revoked.
         */
        authorize: (selected, fact) =>
            Effect.gen(
                /**
                 * Query the synthetic release policy table, record the check, and deny delivery when disallowed.
                 */
                function* () {
                    assert.deepEqual(selected.pin, declaration.pin);
                    assert.equal(fact.tenant, tenant);
                    const [permission] =
                        yield* sql`SELECT allowed FROM hook_process_release_policy WHERE event_id = ${fact.id}`;
                    const allowed = permission !== undefined && Number(permission.allowed) === 1;
                    yield* sql`INSERT INTO hook_process_release_check (event_id, allowed) VALUES (${fact.id}, ${allowed ? 1 : 0})`;
                    if (!allowed) return yield* new HookDenied({ reason: 'policy-denied' });
                }
            ),
    };
    /**
     * Announce a named crash boundary over IPC and suspend forever until the parent sends SIGKILL.
     *
     * @param {string} name - Barrier identifier awaited by the parent proof coordinator.
     * @param {unknown} value - Claim, cursor, or replay payload transmitted with the barrier notice.
     * @returns {object} Non-terminating Effect that parks the worker fiber after posting the IPC message.
     */
    const barrier = (name, value) =>
        Effect.gen(
            /**
             * Notify the coordinator of the barrier and await an unfulfilled deferred.
             */
            function* () {
                process.send({ barrier: name, value, pid: process.pid });
                // Only SIGKILL releases these barriers. No delivery/ack can run ahead
                // of the parent proving durable state at the named crash boundary.
                yield* Deferred.await(yield* Deferred.make());
            }
        );
    // Trusted host synthetic consumer only: no lifecycle producer, transport
    // authorization, production/native release or general exactly-once claim.
    /**
     * Read the next single-event page from the change feed and checkpoint it with optional crash barriers.
     *
     * @param {string} phase - Crash phase selector (`'before-commit'`, `'after-commit'`, or `'finish'`).
     * @returns {object} Effect resolving to the consumer page summary including cursor and applied count.
     */
    const consume = (phase) =>
        Effect.gen(
            /**
             * Load the checkpoint cursor, read one change-feed page, apply idempotently inside SQL, and honor barriers.
             */
            function* () {
                const [checkpoint] =
                    yield* sql`SELECT cursor FROM hook_process_consumer_cursor WHERE tenant = ${tenant} AND consumer = ${consumer}`;
                const after = checkpoint === undefined ? 0 : Number(checkpoint.cursor);
                // Public feed.read must run outside an ambient SQL transaction.
                // Only the subsequent local metadata sink uses this exact client.
                const page = yield* feed.read(after, 1);
                const result = {
                    after,
                    cursor: page.cursor,
                    eventIds: page.events.map(
                        /**
                         * Extract the event identifier from a change-feed entry.
                         *
                         * @param {object} root0 - Change-feed entry returned by `feed.read`.
                         * @param {object} root0.event - Committed hook event stored on the entry.
                         * @returns {string} Identifier of the committed hook event.
                         */
                        ({ event }) => event.id
                    ),
                    applied: 0,
                };
                if (page.events.length === 0) return result;
                yield* sql.withTransaction(
                    Effect.gen(
                        /**
                         * Insert idempotent consumer application rows, advance the checkpoint cursor, and optionally pause before commit.
                         */
                        function* () {
                            for (const entry of page.events) {
                                assert.equal(entry.event.tenant, tenant);
                                assert.equal(entry.event.projection.kind, 'domain.change');
                                const inserted =
                                    yield* sql`INSERT INTO hook_process_consumer_application (tenant, consumer, event_id, cursor) VALUES (${tenant}, ${consumer}, ${entry.event.id}, ${entry.cursor}) ON CONFLICT (tenant, consumer, event_id) DO NOTHING RETURNING event_id`;
                                result.applied += inserted.length;
                            }
                            yield* sql`INSERT INTO hook_process_consumer_cursor (tenant, consumer, cursor) VALUES (${tenant}, ${consumer}, ${page.cursor}) ON CONFLICT (tenant, consumer) DO UPDATE SET cursor = excluded.cursor`;
                            if (phase === 'before-commit') yield* barrier('consumer-before-commit', result);
                        }
                    )
                );
                // The cursor and idempotent application marker committed together;
                // the coordinator may kill this process before its IPC acknowledgement.
                if (phase === 'after-commit') yield* barrier('consumer-committed', result);
                return result;
            }
        );
    /**
     * Build a scoped hook dispatcher wired to the synthetic SQL sink and run one dispatch cycle.
     *
     * @param {string} phase - Crash boundary selector (`'claim'`, `'sink'`, or `'finish'`).
     * @returns {object} Scoped Effect resolving to the dispatcher's outcome string.
     */
    const dispatch = (phase) =>
        Effect.gen(
            /**
             * Assemble the live dispatcher layer with barrier hooks on `claim` and `settle` and execute one dispatch.
             */
            function* () {
                const dispatcher = Context.get(
                    yield* Layer.build(
                        HookDispatcherLive.pipe(
                            Layer.provide(
                                Layer.mergeAll(
                                    Layer.succeed(HookOutbox, {
                                        ...outbox,
                                        /**
                                         * Delegate outbox claiming while notifying or parking the worker after a lease is acquired.
                                         *
                                         * @param {object} d - Registered hook declaration requesting work.
                                         * @param {number} now - Caller-supplied timestamp forwarded to the outbox.
                                         * @returns {object} Effect yielding the claimed delivery or undefined after barrier hooks.
                                         */
                                        claim: (d, now) =>
                                            outbox.claim(d, now).pipe(
                                                Effect.tap(
                                                    /**
                                                     * Park on `claimed` during the claim crash phase or announce `reclaimed` over IPC.
                                                     *
                                                     * @param {object | undefined} claim - Claimed delivery record, or undefined if the queue is empty.
                                                     * @returns {object} Void, barrier, or IPC notification Effect.
                                                     */
                                                    (claim) =>
                                                        claim === undefined
                                                            ? Effect.void
                                                            : phase === 'claim'
                                                              ? barrier('claimed', claim)
                                                              : Effect.sync(
                                                                    /**
                                                                     * Notify the coordinator that this worker reclaimed an expired delivery lease.
                                                                     *
                                                                     * @returns {boolean} IPC send status returned by `process.send`.
                                                                     */
                                                                    () =>
                                                                        process.send({
                                                                            barrier: 'reclaimed',
                                                                            value: claim,
                                                                            pid: process.pid,
                                                                        })
                                                                )
                                                )
                                            ),
                                        // Pause after the sink returns, outside its timeout, but
                                        // before the real public settlement can acknowledge it.
                                        /**
                                         * Intercept settlement to pause at the `accepted` barrier during the sink crash phase.
                                         *
                                         * @param {object} claim - Active delivery claim being settled.
                                         * @param {object} settlement - Outcome descriptor reported by the dispatcher.
                                         * @returns {object} Barrier Effect during `phase === 'sink'` delivery, otherwise the real settlement Effect.
                                         */
                                        settle: (claim, settlement) =>
                                            phase === 'sink' && settlement.state === 'delivered'
                                                ? barrier('accepted', { key: claim.idempotencyKey })
                                                : outbox.settle(claim, settlement),
                                    }),
                                    Layer.succeed(Flags, {
                                        /**
                                         * Enable every feature flag consulted by the hook dispatcher during the fixture run.
                                         *
                                         * @param {object} flag - Feature flag descriptor being evaluated.
                                         * @returns {object} Effect succeeding with an enabled test flag result.
                                         */
                                        evaluate: (flag) =>
                                            Effect.succeed({
                                                flag: flag.key,
                                                value: true,
                                                reason: 'TEST',
                                                fallback: false,
                                            }),
                                    }),
                                    Layer.succeed(HookReleasePolicy, releasePolicy),
                                    Layer.succeed(HookSink, {
                                        /**
                                         * Record a delivery attempt and idempotent sink row inside a single SQL transaction.
                                         *
                                         * @param {object} _d - Registered hook declaration (unused by the synthetic sink).
                                         * @param {object} fact - Committed hook event delivered to the sink.
                                         * @param {string} key - Stable delivery idempotency key deduplicating sink writes.
                                         * @returns {object} Effect persisting both attempt and deduplicated sink rows.
                                         */
                                        deliver: (_d, fact, key) =>
                                            Effect.gen(
                                                /**
                                                 * Execute the transactional attempt and sink inserts, escalating unexpected SQL failures as defects.
                                                 */
                                                function* () {
                                                    yield* sql
                                                        .withTransaction(
                                                            Effect.gen(
                                                                /**
                                                                 * Append an attempt row and upsert the idempotent sink marker for the delivery key.
                                                                 */
                                                                function* () {
                                                                    yield* sql`INSERT INTO hook_process_attempt (key) VALUES (${key})`;
                                                                    yield* sql`INSERT INTO hook_process_sink (key, event_id) VALUES (${key}, ${fact.id}) ON CONFLICT (key) DO NOTHING`;
                                                                }
                                                            )
                                                        )
                                                        .pipe(Effect.orDie);
                                                }
                                            ),
                                    })
                                )
                            )
                        )
                    ),
                    HookDispatcher
                );
                return yield* (yield* dispatcher.register(declaration)).dispatch;
            }
        ).pipe(Effect.scoped);
    process.on(
        'message',
        /**
         * Execute a coordinator IPC command (`dispatch`, `claim`, `replay`, `settle`, or `consume`) and reply over IPC.
         *
         * @param {object} message - Sequenced command payload sent by the proof coordinator.
         */
        (message) => {
            const operation =
                message.command === 'dispatch'
                    ? dispatch(message.phase)
                    : message.command === 'claim'
                      ? outbox.claim(declaration, 0)
                      : message.command === 'replay'
                        ? recovery.replay(message.declaration ?? declaration, message.key, message.requestId).pipe(
                              Effect.provideService(HookOperatorPolicy, {
                                  // Synthetic trusted operator authority, not a production principal registry.
                                  /**
                                   * Verify that the replay targets the fixture hook pin and authorize the synthetic operator request.
                                   *
                                   * @param {object} pin - Hook declaration pin submitted for operator replay.
                                   * @param {string} operation - Operator action name expected to equal `'replay'`.
                                   * @returns {object} Synchronous Effect asserting the fixture pin and action name.
                                   */
                                  authorize: (pin, operation) =>
                                      Effect.sync(
                                          /**
                                           * Assert the operator replay targets the fixture pin and `'replay'` operation.
                                           */
                                          () => {
                                              assert.deepEqual(pin, declaration.pin);
                                              assert.equal(operation, 'replay');
                                          }
                                      ),
                              }),
                              // Public replay has returned only after its transaction committed.
                              // Hold the IPC acknowledgement until the coordinator kills this worker.
                              Effect.tap(
                                  /**
                                   * Pause at the `replayed` barrier after commit when testing lost replay acknowledgements.
                                   *
                                   * @param {boolean} accepted - Whether the operator replay transitioned the delivery to pending.
                                   * @returns {object} Barrier Effect when `message.phase === 'commit'`, otherwise void.
                                   */
                                  (accepted) =>
                                      message.phase === 'commit' ? barrier('replayed', { accepted }) : Effect.void
                              ),
                              Effect.catchAll(
                                  /**
                                   * Surface typed replay conflicts or denials by returning their reason string.
                                   *
                                   * @param {object} error - Typed hook recovery failure carrying a `reason` property.
                                   * @returns {object} Effect succeeding with the failure reason string.
                                   */
                                  (error) => Effect.succeed(error.reason)
                              )
                          )
                        : message.command === 'settle'
                          ? outbox.settle(message.claim, message.settlement ?? { state: 'delivered' }).pipe(
                                Effect.match({
                                    /**
                                     * Convert typed settlement failures into their reason string for coordinator assertions.
                                     *
                                     * @param {object} error - Typed outbox settlement failure carrying a `reason` property.
                                     * @returns {string} Failure reason string such as `'lease-lost'`.
                                     */
                                    onFailure: (error) => error.reason,
                                    /**
                                     * Return the `'settled'` marker when outbox settlement succeeds.
                                     *
                                     * @returns {string} Constant string `'settled'`.
                                     */
                                    onSuccess: () => 'settled',
                                })
                            )
                          : message.command === 'consume'
                            ? consume(message.phase)
                            : Effect.die('Unknown process proof command');
            runFork(
                operation.pipe(
                    Effect.matchCause({
                        /**
                         * Send formatted fiber failure causes back to the coordinator under the request id.
                         *
                         * @param {object} cause - Effect failure or defect cause produced by the command.
                         * @returns {boolean} IPC send status returned by `process.send`.
                         */
                        onFailure: (cause) => process.send({ id: message.id, error: Cause.pretty(cause) }),
                        /**
                         * Send the successful command output back to the coordinator under the request id.
                         *
                         * @param {unknown} value - Command result returned by the worker operation.
                         * @returns {boolean} IPC send status returned by `process.send`.
                         */
                        onSuccess: (value) => process.send({ id: message.id, value }),
                    })
                )
            );
        }
    );
    // A failed/timed-out coordinator must not leave fixture workers behind.
    process.once(
        'disconnect',
        /**
         * Self-terminate immediately with SIGKILL when the coordinator IPC channel closes.
         *
         * @returns {boolean} Signal delivery result from `process.kill`.
         */
        () => process.kill(process.pid, 'SIGKILL')
    );
    process.send({ ready: true, pid: process.pid });
} else {
    assert.equal(role, 'proof');
    const children = new Set();
    const messages = [];
    const listeners = new Set();
    let sequence = 0;
    /**
     * Wait until a specific worker emits an IPC message satisfying the given predicate.
     *
     * @param {object} child - Forked worker process handle to observe.
     * @param {Function} predicate - Matcher returning true for the desired IPC message payload.
     * @returns {Promise<object>} Resolves with the first matching IPC message payload.
     */
    const waitFor = (child, predicate) =>
        new Promise(
            /**
             * Check buffered IPC messages and register exit, error, timeout, and live-message listeners.
             *
             * @param {Function} resolve - Fulfillment callback invoked with the matched IPC payload.
             * @param {Function} reject - Rejection callback invoked on worker exit, IPC error, or timeout.
             */
            (resolve, reject) => {
                /**
                 * Detach listeners, cancel the deadline timer, and settle the pending wait promise.
                 *
                 * @param {Error | undefined} error - Failure reason, or undefined when fulfilling with `value`.
                 * @param {object} [value] - Matched IPC payload when `error` is undefined.
                 */
                const finish = (error, value) => {
                    clearTimeout(timer);
                    listeners.delete(check);
                    child.off('exit', exit);
                    child.off('error', fail);
                    if (error) reject(error);
                    else resolve(value);
                };
                /**
                 * Scan buffered worker messages for an entry matching both child and predicate.
                 */
                const check = () => {
                    const found = messages.find(
                        /**
                         * Match buffered IPC records belonging to `child` and satisfying `predicate`.
                         *
                         * @param {object} entry - Buffered `{ child, value }` IPC record.
                         * @returns {boolean} True when the entry satisfies the pending waiter.
                         */
                        (entry) => entry.child === child && predicate(entry.value)
                    );
                    if (found) finish(undefined, found.value);
                };
                /**
                 * Reject the pending wait when the worker exits before posting the expected IPC message.
                 *
                 * @param {number | null} code - Exit status code, or null if terminated by signal.
                 * @param {string | null} signal - Terminating signal name, or null if exited normally.
                 * @returns {void} Calls `finish` with a barrier-exit error.
                 */
                const exit = (code, signal) => finish(new Error(`Worker exited at IPC barrier: ${code}/${signal}`));
                /**
                 * Reject the pending wait when the child process emits a Node `error` event.
                 *
                 * @param {Error} error - Process or IPC error emitted by the child handle.
                 * @returns {void} Forwards the error to `finish`.
                 */
                const fail = (error) => finish(error);
                const timer = setTimeout(
                    /**
                     * Reject the pending wait if no matching IPC message arrives within 15 seconds.
                     *
                     * @returns {void} Calls `finish` with a deadline-exceeded error.
                     */
                    () => finish(new Error('Process proof IPC deadline exceeded')),
                    15000
                );
                child.once('exit', exit);
                child.once('error', fail);
                listeners.add(check);
                check();
            }
        );
    /**
     * Fork a hook worker process against the given database and wait until it signals readiness.
     *
     * @param {string} database - SQLite file path or Postgres URL for the worker.
     * @returns {Promise<object>} Resolves with the ready worker child process handle.
     */
    const launch = async (database) => {
        const child = fork(fileURLToPath(import.meta.url), ['worker', dialect, database], {
            execArgv: [],
            stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
        });
        children.add(child);
        child.on(
            'message',
            /**
             * Record each worker IPC message and trigger all active waiter checks.
             *
             * @param {object} value - IPC payload received from the worker process.
             */
            (value) => {
                messages.push({ child, value });
                for (const check of [...listeners]) check();
            }
        );
        await waitFor(
            child,
            /**
             * Recognize the worker's startup readiness IPC message.
             *
             * @param {object} value - Incoming IPC message payload from the worker.
             * @returns {boolean} True when `value.ready` is truthy.
             */
            (value) => value.ready
        );
        return child;
    };
    /**
     * Send a sequenced command to a worker process and await its correlated IPC response.
     *
     * @param {object} child - Target worker child process handle.
     * @param {object} command - Command payload transmitted alongside the assigned request id.
     * @returns {Promise<unknown>} Resolves with the unwrapped worker response value.
     */
    const request = (child, command) => {
        const id = ++sequence;
        const response = waitFor(
            child,
            /**
             * Match the IPC reply carrying this request's sequence identifier.
             *
             * @param {object} value - Incoming IPC message payload from the worker.
             * @returns {boolean} True when `value.id` matches the dispatched request id.
             */
            (value) => value.id === id
        ).then(
            /**
             * Assert the worker reply succeeded and unwrap its value property.
             *
             * @param {object} reply - Correlated IPC response object from the worker.
             * @returns {unknown} Command result returned by the worker.
             */
            (reply) => {
                assert.equal(reply.error, undefined, reply.error);
                return reply.value;
            }
        );
        child.send({ id, ...command });
        return response;
    };
    /**
     * Force-kill a worker process with SIGKILL and wait until its exit event confirms termination.
     *
     * @param {object} child - Worker child process handle to terminate.
     * @returns {Promise<void>} Resolves once the worker exits with SIGKILL or was already stopped.
     */
    const stop = (child) =>
        new Promise(
            /**
             * Send SIGKILL and enforce a 10-second deadline waiting for the child exit event.
             *
             * @param {Function} resolve - Fulfillment callback invoked after confirmed SIGKILL exit.
             * @param {Function} reject - Rejection callback invoked if the exit deadline expires.
             * @returns {void} Returns early when the child process has already terminated.
             */
            (resolve, reject) => {
                if (child.exitCode !== null || child.signalCode !== null) return resolve();
                const timer = setTimeout(
                    /**
                     * Reject when the worker fails to exit within 10 seconds of receiving SIGKILL.
                     *
                     * @returns {void} Invokes `reject` with a SIGKILL deadline error.
                     */
                    () => reject(new Error('SIGKILL exit deadline exceeded')),
                    10000
                );
                child.once(
                    'exit',
                    /**
                     * Clear the kill timer, untrack the child, assert SIGKILL termination, and resolve.
                     *
                     * @param {number | null} _code - Exit code reported by Node (unused for signal termination).
                     * @param {string | null} signal - Terminating signal name expected to equal `'SIGKILL'`.
                     */
                    (_code, signal) => {
                        clearTimeout(timer);
                        children.delete(child);
                        assert.equal(signal, 'SIGKILL');
                        resolve();
                    }
                );
                child.kill('SIGKILL');
            }
        );
    try {
        const directory = mkdtempSync(join(tmpdir(), 'eventiva-hook-process-'));
        await run(
            Effect.addFinalizer(
                /**
                 * Schedule recursive removal of the temporary SQLite directory when the proof scope closes.
                 *
                 * @returns {object} Synchronous Effect deleting the disposable directory tree.
                 */
                () =>
                    Effect.sync(
                        /**
                         * Delete the temporary hook-process directory and its contents.
                         *
                         * @returns {void} Removes the directory recursively without throwing if already gone.
                         */
                        () => rmSync(directory, { recursive: true, force: true })
                    )
            )
        );
        let database = join(directory, 'outbox.sqlite');
        if (dialect === 'postgres') {
            const adminUrl = checked(
                process.env.STORAGE_TEST_POSTGRES_URL ?? 'postgres://postgres@127.0.0.1:5432/eventiva_test',
                true
            );
            const admin = Context.get(await run(Layer.build(pg(adminUrl.href))), SqlClient.SqlClient);
            const name = `hook_process_${randomUUID().replaceAll('-', '')}`;
            await run(admin`CREATE DATABASE ${admin(name)} TEMPLATE template0`);
            // FORCE also checks roleless autovacuum workers; signal only sessions owned by this fixture role.
            await run(
                Effect.addFinalizer(
                    /**
                     * Terminate fixture-owned Postgres sessions and drop the ephemeral test database on scope close.
                     *
                     * @returns {object} Effect terminating active role sessions then dropping the database.
                     */
                    () =>
                        admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${name} AND usename = current_user AND pid <> pg_backend_pid()`.pipe(
                            Effect.zipRight(admin`DROP DATABASE ${admin(name)}`),
                            Effect.orDie
                        )
                )
            );
            adminUrl.pathname = `/${name}`;
            database = adminUrl.href;
        }
        const sql = Context.get(await run(connect(dialect, database)), SqlClient.SqlClient);
        await run(
            load(fileURLToPath(new URL(`../../../storage/migrations/${dialect}`, import.meta.url))).pipe(
                Effect.flatMap(
                    /**
                     * Execute the loaded SQL migrations for the active dialect against the test database.
                     *
                     * @param {Array<object>} files - Ordered migration file descriptors returned by `load`.
                     * @returns {object} Effect running the dialect's migration applier.
                     */
                    (files) => migrate(dialect, files)
                ),
                Effect.provideService(SqlClient.SqlClient, sql)
            )
        );
        const context = await run(services(dialect, sql));
        const store = Context.get(context, Storage);
        const outbox = Context.get(context, HookOutbox);
        await run(sql`CREATE TABLE hook_process_origin (id text PRIMARY KEY)`);
        await run(sql`CREATE TABLE hook_process_sink (key text PRIMARY KEY, event_id text NOT NULL)`);
        await run(sql`CREATE TABLE hook_process_attempt (key text NOT NULL)`);
        await run(sql`CREATE TABLE hook_process_release_policy (event_id text PRIMARY KEY, allowed integer NOT NULL)`);
        await run(sql`CREATE TABLE hook_process_release_check (event_id text NOT NULL, allowed integer NOT NULL)`);
        await run(sql`INSERT INTO hook_process_release_policy (event_id, allowed) VALUES (${event.id}, 1)`);
        const origin = store.commit(
            { key: 'process-origin', inputHash: 'one' },
            Effect.gen(
                /**
                 * Insert the synthetic origin record and stage the initial hook event inside one durable commit.
                 */
                function* () {
                    yield* sql`INSERT INTO hook_process_origin (id) VALUES ('one')`;
                    yield* outbox.stage(event, [declaration]);
                    return { output: null, receipt: { committed: true } };
                }
            )
        );
        assert.equal((await run(origin)).replayed, false);
        const [a, b] = await Promise.all([launch(database), launch(database)]);
        assert.notEqual(a.pid, b.pid);
        assert.notEqual(a.pid, process.pid);
        assert.notEqual(b.pid, process.pid);
        const racing = [a, b].map(
            /**
             * Ask a racing worker to attempt a claim-phase dispatch and capture either its value or failure.
             *
             * @param {object} child - Forked worker handle participating in the claim race.
             * @returns {Promise<object>} Promise resolving to `{ value }` or `{ error }`.
             */
            (child) =>
                request(child, { command: 'dispatch', phase: 'claim' }).then(
                    /**
                     * Wrap a fulfilled dispatch result so the losing worker's `'empty'` outcome can be asserted.
                     *
                     * @param {unknown} value - Dispatch status returned by the non-winning worker.
                     * @returns {object} Wrapper object containing `value`.
                     */
                    (value) => ({ value }),
                    /**
                     * Wrap the winning worker's SIGKILL rejection so the racing promise does not reject unhandled.
                     *
                     * @param {Error} error - Rejection raised when the winning worker is killed at its barrier.
                     * @returns {object} Wrapper object containing `error`.
                     */
                    (error) => ({ error })
                )
        );
        const first = await Promise.race(
            [a, b].map(
                /**
                 * Wait for a racing worker to claim the delivery and report its `claimed` barrier message.
                 *
                 * @param {object} child - Forked worker handle participating in the claim race.
                 * @returns {Promise<object>} Resolves with `{ child, message }` for whichever worker wins the claim.
                 */
                (child) =>
                    waitFor(
                        child,
                        /**
                         * Match the worker IPC announcement indicating the initial claim succeeded.
                         *
                         * @param {object} value - Incoming IPC message payload from the worker.
                         * @returns {boolean} True when `value.barrier` equals `'claimed'`.
                         */
                        (value) => value.barrier === 'claimed'
                    ).then(
                        /**
                         * Pair the winning worker handle with its `claimed` barrier payload.
                         *
                         * @param {object} message - Barrier IPC payload carrying the acquired claim.
                         * @returns {object} Record pairing `child` and `message`.
                         */
                        (message) => ({ child, message })
                    )
            )
        );
        const winner = first.child;
        const survivor = winner === a ? b : a;
        const claim1 = first.message.value;
        assert.equal((await racing[winner === a ? 1 : 0]).value, 'empty');
        assert.equal(claim1.attempt, 1);
        assert.equal((await run(sql`SELECT * FROM hook_process_sink`)).length, 0);
        const running = await run(sql`SELECT state, lease, attempt FROM hook_delivery`);
        assert.deepEqual(
            running.map(
                /**
                 * Coerce each running delivery row's attempt counter to a JavaScript number.
                 *
                 * @param {object} row - Database row from `hook_delivery`.
                 * @returns {object} Copy of the row with a numeric `attempt` field.
                 */
                (row) => ({ ...row, attempt: Number(row.attempt) })
            ),
            [{ state: 'running', lease: claim1.lease, attempt: 1 }]
        );
        await stop(winner);
        // Wait on the database's own clock, never update lease/due state. A
        // forged future caller timestamp also must not steal a current lease.
        assert.equal(await run(outbox.claim(declaration, Number.MAX_SAFE_INTEGER)), undefined);
        /**
         * Poll the database's own wall clock until the active running delivery lease expires.
         *
         * @returns {Promise<void>} Resolves once database time reaches or exceeds `lease_until`.
         */
        const expire = async () => {
            const deadline = Date.now() + 10000;
            while (Date.now() < deadline) {
                const [row] = await run(
                    dialect === 'postgres'
                        ? sql`SELECT lease_until, CAST(EXTRACT(EPOCH FROM clock_timestamp()) * 1000 AS bigint) AS now FROM hook_delivery WHERE state = 'running'`
                        : sql`SELECT lease_until, CAST((julianday('now') - 2440587.5) * 86400000 AS integer) AS now FROM hook_delivery WHERE state = 'running'`
                );
                if (Number(row.now) >= Number(row.lease_until)) return;
                await delay(20);
            }
            assert.fail('Real database lease expiry deadline exceeded');
        };
        await expire();
        assert.equal(await request(survivor, { command: 'settle', claim: claim1 }), 'lease-lost');
        const secondDispatch = request(survivor, { command: 'dispatch', phase: 'sink' }).catch(
            /**
             * Capture the rejection when `survivor` is killed after sink acceptance before settlement.
             *
             * @param {Error} error - Rejection raised when `survivor` exits at the `accepted` barrier.
             * @returns {object} Wrapper object containing `error`.
             */
            (error) => ({ error })
        );
        const claim2 = (
            await waitFor(
                survivor,
                /**
                 * Wait until `survivor` announces that it reclaimed the expired delivery lease.
                 *
                 * @param {object} value - Incoming IPC message payload from `survivor`.
                 * @returns {boolean} True when `value.barrier` equals `'reclaimed'`.
                 */
                (value) => value.barrier === 'reclaimed'
            )
        ).value;
        await waitFor(
            survivor,
            /**
             * Wait until `survivor` commits its synthetic sink write and pauses before settlement.
             *
             * @param {object} value - Incoming IPC message payload from `survivor`.
             * @returns {boolean} True when `value.barrier` equals `'accepted'`.
             */
            (value) => value.barrier === 'accepted'
        );
        assert.equal(claim2.idempotencyKey, claim1.idempotencyKey);
        assert.notEqual(claim2.lease, claim1.lease);
        assert.equal(claim2.attempt, 2);
        assert.deepEqual(await run(sql`SELECT key, event_id FROM hook_process_sink`), [
            { key: claim1.idempotencyKey, event_id: event.id },
        ]);
        assert.equal((await run(sql`SELECT state FROM hook_delivery`))[0].state, 'running');
        assert.equal((await run(outbox.settle(claim1, { state: 'delivered' }).pipe(Effect.flip))).reason, 'lease-lost');
        await stop(survivor);
        await secondDispatch;
        await expire();
        const replacement = await launch(database);
        assert.notEqual(replacement.pid, survivor.pid);
        assert.equal(await request(replacement, { command: 'settle', claim: claim2 }), 'lease-lost');
        assert.equal(await request(replacement, { command: 'dispatch', phase: 'finish' }), 'delivered');
        const claim3 = (
            await waitFor(
                replacement,
                /**
                 * Read the `reclaimed` barrier notice recorded when `replacement` acquired the third attempt.
                 *
                 * @param {object} value - Incoming IPC message payload from `replacement`.
                 * @returns {boolean} True when `value.barrier` equals `'reclaimed'`.
                 */
                (value) => value.barrier === 'reclaimed'
            )
        ).value;
        assert.equal(claim3.idempotencyKey, claim1.idempotencyKey);
        assert.equal(claim3.attempt, 3);
        assert.notEqual(claim3.lease, claim2.lease);
        for (const claim of [claim1, claim2])
            assert.equal(await request(replacement, { command: 'settle', claim }), 'lease-lost');
        assert.equal(await request(replacement, { command: 'dispatch', phase: 'finish' }), 'empty');
        assert.equal((await run(sql`SELECT * FROM hook_process_sink`)).length, 1);
        assert.deepEqual(
            (await run(sql`SELECT key FROM hook_process_attempt`)).map(
                /**
                 * Extract the idempotency key recorded on each synthetic sink delivery attempt row.
                 *
                 * @param {object} row - Database row from `hook_process_attempt`.
                 * @returns {string} Delivery idempotency key recorded for that attempt.
                 */
                (row) => row.key
            ),
            [claim1.idempotencyKey, claim1.idempotencyKey]
        );
        assert.equal((await run(origin)).replayed, true);
        assert.equal((await run(sql`SELECT * FROM hook_process_origin`)).length, 1);
        assert.equal((await run(sql`SELECT * FROM action_commit WHERE key = 'process-origin'`)).length, 1);
        assert.deepEqual(
            (await run(sql`SELECT state, attempt FROM hook_delivery`)).map(
                /**
                 * Normalize each delivery row's attempt counter to a JavaScript number for assertion.
                 *
                 * @param {object} row - Database row from `hook_delivery`.
                 * @returns {object} Object containing the delivery `state` and numeric `attempt`.
                 */
                (row) => ({
                    state: row.state,
                    attempt: Number(row.attempt),
                })
            ),
            [{ state: 'delivered', attempt: 3 }]
        );

        // Exhaust a second staged event through public claims/settlements only.
        // No lease, attempt, due time or terminal state is rewritten by the proof.
        const replayEvent = { ...event, id: id(12), commit: id(22), sequence: 2 };
        await run(store.transaction(outbox.stage(replayEvent, [declaration])));
        let terminalClaim;
        for (let attempt = 1; attempt <= declaration.maxAttempts; attempt++) {
            terminalClaim = await request(replacement, { command: 'claim' });
            assert.ok(terminalClaim);
            assert.equal(terminalClaim.attempt, attempt);
            assert.equal(terminalClaim.event.id, replayEvent.id);
            assert.equal(
                await request(replacement, {
                    command: 'settle',
                    claim: terminalClaim,
                    settlement:
                        attempt === declaration.maxAttempts
                            ? { state: 'dead-letter', reason: 'exhausted' }
                            : { state: 'retry', availableAt: 0 },
                }),
                'settled'
            );
        }
        /**
         * Query the current `hook_delivery` rows for the dead-lettered replay test event.
         *
         * @returns {Promise<Array<object>>} Matching rows from `hook_delivery`.
         */
        const delivery = () =>
            run(sql`SELECT * FROM hook_delivery WHERE idempotency_key = ${terminalClaim.idempotencyKey}`);
        /**
         * Query all recorded operator redrive audit rows from `hook_redrive`.
         *
         * @returns {Promise<Array<object>>} All rows currently stored in `hook_redrive`.
         */
        const history = () => run(sql`SELECT * FROM hook_redrive`);
        assert.equal((await delivery())[0].state, 'dead-letter');
        assert.deepEqual(await history(), []);
        const operator = await launch(database);
        assert.notEqual(operator.pid, replacement.pid);
        const replayRequest = { command: 'replay', key: terminalClaim.idempotencyKey, requestId: id(90) };
        const lostAcknowledgement = request(operator, { ...replayRequest, phase: 'commit' }).catch(
            /**
             * Capture the rejection when `operator` is killed after committing replay before replying.
             *
             * @param {Error} error - Rejection raised when `operator` exits at the `replayed` barrier.
             * @returns {object} Wrapper object containing `error`.
             */
            (error) => ({
                error,
            })
        );
        const replayMessageId = sequence;
        assert.deepEqual(
            (
                await waitFor(
                    operator,
                    /**
                     * Wait until `operator` commits the replay transaction and parks at its barrier.
                     *
                     * @param {object} value - Incoming IPC message payload from `operator`.
                     * @returns {boolean} True when `value.barrier` equals `'replayed'`.
                     */
                    (value) => value.barrier === 'replayed'
                )
            ).value,
            {
                accepted: true,
            }
        );
        const [pending] = await delivery();
        assert.equal(pending.state, 'pending');
        assert.equal(Number(pending.attempt), 0);
        assert.equal(pending.lease, null);
        const committedHistory = await history();
        assert.equal(committedHistory.length, 1);
        assert.equal(committedHistory[0].request_id, replayRequest.requestId);
        assert.equal(committedHistory[0].idempotency_key, terminalClaim.idempotencyKey);
        assert.equal(Number(committedHistory[0].attempt), declaration.maxAttempts);
        assert.equal(committedHistory[0].reason, 'exhausted');
        assert.equal(
            messages.some(
                /**
                 * Check whether the killed `operator` ever sent a correlated reply for `replayMessageId`.
                 *
                 * @param {object} entry - Buffered `{ child, value }` IPC record.
                 * @returns {boolean} True if `operator` emitted a reply with `replayMessageId`.
                 */
                (entry) => entry.child === operator && entry.value.id === replayMessageId
            ),
            false
        );
        await stop(operator);
        assert.match((await lostAcknowledgement).error.message, /Worker exited at IPC barrier: null\/SIGKILL/);
        assert.equal(
            messages.some(
                /**
                 * Confirm after SIGKILL that no correlated reply for `replayMessageId` arrived from `operator`.
                 *
                 * @param {object} entry - Buffered `{ child, value }` IPC record.
                 * @returns {boolean} True if `operator` emitted a reply with `replayMessageId`.
                 */
                (entry) => entry.child === operator && entry.value.id === replayMessageId
            ),
            false
        );

        const operatorReplacement = await launch(database);
        assert.notEqual(operatorReplacement.pid, operator.pid);
        assert.notEqual(operatorReplacement.pid, replacement.pid);
        const freshFirst = await request(replacement, { command: 'claim' });
        assert.equal(freshFirst.idempotencyKey, terminalClaim.idempotencyKey);
        assert.deepEqual(freshFirst.event, terminalClaim.event);
        assert.equal(freshFirst.attempt, 1);
        assert.notEqual(freshFirst.lease, terminalClaim.lease);
        assert.equal(
            await request(replacement, {
                command: 'settle',
                claim: freshFirst,
                settlement: { state: 'retry', availableAt: 0 },
            }),
            'settled'
        );
        const fresh = await request(replacement, { command: 'claim' });
        assert.equal(fresh.attempt, 2);
        assert.notEqual(fresh.lease, freshFirst.lease);
        const runningReplay = await delivery();
        assert.equal(runningReplay[0].state, 'running');
        assert.equal(runningReplay[0].lease, fresh.lease);
        assert.equal(Number(runningReplay[0].attempt), 2);
        const retryAccepted = await request(operatorReplacement, replayRequest);
        assert.equal(retryAccepted, false);
        // Same UUID with changed delivery or declaration must conflict, not alias the accepted request.
        assert.equal(await request(operatorReplacement, { ...replayRequest, key: claim1.idempotencyKey }), 'conflict');
        assert.equal(
            await request(operatorReplacement, {
                ...replayRequest,
                declaration: { ...declaration, maxAttempts: declaration.maxAttempts + 1 },
            }),
            'conflict'
        );
        assert.equal(await request(operatorReplacement, { ...replayRequest, requestId: id(91) }), 'conflict');
        for (const claim of [terminalClaim, freshFirst])
            assert.equal(await request(operatorReplacement, { command: 'settle', claim }), 'lease-lost');
        // Byte-for-byte row equality includes the live lease deadline and remaining attempt budget.
        assert.deepEqual(await delivery(), runningReplay);
        assert.deepEqual(await history(), committedHistory);
        assert.equal(await request(replacement, { command: 'settle', claim: fresh }), 'settled');
        assert.equal(await request(operatorReplacement, replayRequest), false);
        assert.equal((await delivery())[0].state, 'delivered');
        assert.deepEqual(await history(), committedHistory);
        // This direct outbox/recovery scenario never calls the synthetic accepting sink.
        assert.equal((await run(sql`SELECT * FROM hook_process_sink`)).length, 1);
        assert.equal((await run(sql`SELECT * FROM hook_process_attempt`)).length, 2);

        // Consume the already committed synthetic domain.change facts, without
        // inventing lifecycle producers or treating observation as release authority.
        // These two tables contain metadata only, never projected domain payloads.
        await run(
            sql`CREATE TABLE hook_process_consumer_cursor (tenant text NOT NULL, consumer text NOT NULL, cursor integer NOT NULL, PRIMARY KEY (tenant, consumer))`
        );
        await run(
            sql`CREATE TABLE hook_process_consumer_application (tenant text NOT NULL, consumer text NOT NULL, event_id text NOT NULL, cursor integer NOT NULL, PRIMARY KEY (tenant, consumer, event_id))`
        );
        /**
         * Snapshot the synthetic consumer's durable cursor and applied event tables with numeric cursors.
         *
         * @returns {Promise<object>} Object containing normalized `cursors` and ordered `applications` rows.
         */
        const consumerState = async () => ({
            cursors: (await run(sql`SELECT tenant, consumer, cursor FROM hook_process_consumer_cursor`)).map(
                /**
                 * Convert the stored consumer cursor value to a JavaScript number.
                 *
                 * @param {object} row - Database row from `hook_process_consumer_cursor`.
                 * @returns {object} Copy of the row with a numeric `cursor` property.
                 */
                (row) => ({
                    ...row,
                    cursor: Number(row.cursor),
                })
            ),
            applications: (
                await run(
                    sql`SELECT tenant, consumer, event_id, cursor FROM hook_process_consumer_application ORDER BY cursor`
                )
            ).map(
                /**
                 * Convert the stored application cursor value to a JavaScript number.
                 *
                 * @param {object} row - Database row from `hook_process_consumer_application`.
                 * @returns {object} Copy of the row with a numeric `cursor` property.
                 */
                (row) => ({ ...row, cursor: Number(row.cursor) })
            ),
        });
        const consumerFirst = await launch(database);
        assert.notEqual(consumerFirst.pid, process.pid);
        const consumerLostAck = request(consumerFirst, { command: 'consume', phase: 'after-commit' }).catch(
            /**
             * Capture the rejection when `consumerFirst` is killed after committing its first checkpoint.
             *
             * @param {Error} error - Rejection raised when `consumerFirst` exits at `consumer-committed`.
             * @returns {object} Wrapper object containing `error`.
             */
            (error) => ({ error })
        );
        const consumerCommitMessageId = sequence;
        const firstPage = { after: 0, cursor: 1, eventIds: [event.id], applied: 1 };
        assert.deepEqual(
            (
                await waitFor(
                    consumerFirst,
                    /**
                     * Wait until `consumerFirst` commits its first page and pauses before replying.
                     *
                     * @param {object} value - Incoming IPC message payload from `consumerFirst`.
                     * @returns {boolean} True when `value.barrier` equals `'consumer-committed'`.
                     */
                    (value) => value.barrier === 'consumer-committed'
                )
            ).value,
            firstPage
        );
        const firstConsumerState = {
            cursors: [{ tenant, consumer, cursor: 1 }],
            applications: [{ tenant, consumer, event_id: event.id, cursor: 1 }],
        };
        assert.deepEqual(await consumerState(), firstConsumerState);
        assert.equal(
            messages.some(
                /**
                 * Check whether `consumerFirst` emitted a correlated reply before being killed.
                 *
                 * @param {object} entry - Buffered `{ child, value }` IPC record.
                 * @returns {boolean} True if `consumerFirst` replied to `consumerCommitMessageId`.
                 */
                (entry) => entry.child === consumerFirst && entry.value.id === consumerCommitMessageId
            ),
            false
        );
        await stop(consumerFirst);
        assert.match((await consumerLostAck).error.message, /Worker exited at IPC barrier: null\/SIGKILL/);
        assert.equal(
            messages.some(
                /**
                 * Confirm after SIGKILL that `consumerFirst` never acknowledged `consumerCommitMessageId`.
                 *
                 * @param {object} entry - Buffered `{ child, value }` IPC record.
                 * @returns {boolean} True if `consumerFirst` replied to `consumerCommitMessageId`.
                 */
                (entry) => entry.child === consumerFirst && entry.value.id === consumerCommitMessageId
            ),
            false
        );

        const consumerBeforeCommit = await launch(database);
        assert.notEqual(consumerBeforeCommit.pid, consumerFirst.pid);
        assert.notEqual(consumerBeforeCommit.pid, process.pid);
        const consumerRolledBack = request(consumerBeforeCommit, { command: 'consume', phase: 'before-commit' }).catch(
            /**
             * Capture the rejection when `consumerBeforeCommit` is killed inside its uncommitted transaction.
             *
             * @param {Error} error - Rejection raised when `consumerBeforeCommit` exits at `consumer-before-commit`.
             * @returns {object} Wrapper object containing `error`.
             */
            (error) => ({ error })
        );
        const consumerRollbackMessageId = sequence;
        const secondPage = { after: 1, cursor: 2, eventIds: [replayEvent.id], applied: 1 };
        // A distinct process reopened at the committed cursor, not at event one.
        assert.deepEqual(
            (
                await waitFor(
                    consumerBeforeCommit,
                    /**
                     * Wait until `consumerBeforeCommit` writes page two inside its open transaction and pauses.
                     *
                     * @param {object} value - Incoming IPC message payload from `consumerBeforeCommit`.
                     * @returns {boolean} True when `value.barrier` equals `'consumer-before-commit'`.
                     */
                    (value) => value.barrier === 'consumer-before-commit'
                )
            ).value,
            secondPage
        );
        assert.deepEqual(await consumerState(), firstConsumerState);
        await stop(consumerBeforeCommit);
        assert.match((await consumerRolledBack).error.message, /Worker exited at IPC barrier: null\/SIGKILL/);
        assert.equal(
            messages.some(
                /**
                 * Confirm that `consumerBeforeCommit` never emitted a correlated reply before SIGKILL.
                 *
                 * @param {object} entry - Buffered `{ child, value }` IPC record.
                 * @returns {boolean} True if `consumerBeforeCommit` replied to `consumerRollbackMessageId`.
                 */
                (entry) => entry.child === consumerBeforeCommit && entry.value.id === consumerRollbackMessageId
            ),
            false
        );
        assert.deepEqual(await consumerState(), firstConsumerState);

        const consumerRetry = await launch(database);
        assert.notEqual(consumerRetry.pid, consumerBeforeCommit.pid);
        assert.notEqual(consumerRetry.pid, consumerFirst.pid);
        assert.notEqual(consumerRetry.pid, process.pid);
        assert.deepEqual(await request(consumerRetry, { command: 'consume', phase: 'finish' }), secondPage);
        assert.deepEqual(await request(consumerRetry, { command: 'consume', phase: 'finish' }), {
            after: 2,
            cursor: 2,
            eventIds: [],
            applied: 0,
        });
        const finalConsumerState = await consumerState();
        assert.deepEqual(finalConsumerState, {
            cursors: [{ tenant, consumer, cursor: 2 }],
            applications: [
                { tenant, consumer, event_id: event.id, cursor: 1 },
                { tenant, consumer, event_id: replayEvent.id, cursor: 2 },
            ],
        });

        // A permitted committed fact is claimed, then revoked through the
        // parent's independent connection before SIGKILL. Neither reclaim nor
        // explicitly authorized operator replay may reuse the earlier permission.
        const revokedEvent = { ...event, id: id(13), commit: id(23), sequence: 3 };
        await run(sql`INSERT INTO hook_process_release_policy (event_id, allowed) VALUES (${revokedEvent.id}, 1)`);
        const revokedOrigin = store.commit(
            { key: 'revoked-origin', inputHash: 'three' },
            Effect.gen(
                /**
                 * Insert the third origin record and stage the soon-to-be-revoked hook event atomically.
                 */
                function* () {
                    yield* sql`INSERT INTO hook_process_origin (id) VALUES ('three')`;
                    yield* outbox.stage(revokedEvent, [declaration]);
                    return { output: null, receipt: { committed: true } };
                }
            )
        );
        assert.equal((await run(revokedOrigin)).replayed, false);
        const retainedFacts = await run(sql`SELECT * FROM hook_event ORDER BY cursor`);
        const retainedOrigins = await run(sql`SELECT * FROM hook_process_origin ORDER BY id`);
        const retainedReceipts = await run(sql`SELECT * FROM action_commit ORDER BY key`);
        const revokedWorker = await launch(database);
        const lostRevokedClaim = request(revokedWorker, { command: 'dispatch', phase: 'claim' }).catch(
            /**
             * Capture the rejection when `revokedWorker` is killed after claiming the third event.
             *
             * @param {Error} error - Rejection raised when `revokedWorker` exits at the `claimed` barrier.
             * @returns {object} Wrapper object containing `error`.
             */
            (error) => ({
                error,
            })
        );
        const revokedClaim = (
            await waitFor(
                revokedWorker,
                /**
                 * Wait until `revokedWorker` acquires the initial claim for `revokedEvent`.
                 *
                 * @param {object} value - Incoming IPC message payload from `revokedWorker`.
                 * @returns {boolean} True when `value.barrier` equals `'claimed'`.
                 */
                (value) => value.barrier === 'claimed'
            )
        ).value;
        assert.equal(revokedClaim.event.id, revokedEvent.id);
        assert.equal(revokedClaim.attempt, 1);
        assert.equal(
            Number(
                (await run(sql`SELECT allowed FROM hook_process_release_policy WHERE event_id = ${revokedEvent.id}`))[0]
                    .allowed
            ),
            1
        );
        assert.deepEqual(
            await run(sql`SELECT * FROM hook_process_release_check WHERE event_id = ${revokedEvent.id}`),
            []
        );
        await run(sql`UPDATE hook_process_release_policy SET allowed = 0 WHERE event_id = ${revokedEvent.id}`);
        assert.equal(
            Number(
                (await run(sql`SELECT allowed FROM hook_process_release_policy WHERE event_id = ${revokedEvent.id}`))[0]
                    .allowed
            ),
            0
        );
        /**
         * Query `hook_delivery` rows for the revoked event's delivery idempotency key.
         *
         * @returns {Promise<Array<object>>} Matching rows from `hook_delivery`.
         */
        const revokedDelivery = () =>
            run(sql`SELECT * FROM hook_delivery WHERE idempotency_key = ${revokedClaim.idempotencyKey}`);
        assert.equal((await revokedDelivery())[0].lease, revokedClaim.lease);
        await stop(revokedWorker);
        assert.match((await lostRevokedClaim).error.message, /Worker exited at IPC barrier: null\/SIGKILL/);
        await expire();

        const deniedWorker = await launch(database);
        assert.notEqual(deniedWorker.pid, revokedWorker.pid);
        assert.equal(await request(deniedWorker, { command: 'dispatch', phase: 'finish' }), 'dead-letter');
        const deniedClaim = (
            await waitFor(
                deniedWorker,
                /**
                 * Read the `reclaimed` barrier notice emitted when `deniedWorker` reclaimed the revoked delivery.
                 *
                 * @param {object} value - Incoming IPC message payload from `deniedWorker`.
                 * @returns {boolean} True when `value.barrier` equals `'reclaimed'`.
                 */
                (value) => value.barrier === 'reclaimed'
            )
        ).value;
        assert.equal(deniedClaim.idempotencyKey, revokedClaim.idempotencyKey);
        assert.notEqual(deniedClaim.lease, revokedClaim.lease);
        assert.equal(deniedClaim.attempt, 2);
        const [denied] = await revokedDelivery();
        assert.equal(denied.state, 'dead-letter');
        assert.deepEqual(JSON.parse(denied.settlement), { state: 'dead-letter', reason: 'denied' });
        assert.equal(Number(denied.attempt), 2);
        assert.equal(await request(deniedWorker, { command: 'settle', claim: revokedClaim }), 'lease-lost');

        // Operator authorization permits redrive, never metadata release. Keep
        // the retained denied attempt and exact fact while resetting its budget.
        const revokedReplay = { command: 'replay', key: revokedClaim.idempotencyKey, requestId: id(92) };
        assert.equal(await request(operatorReplacement, revokedReplay), true);
        const deniedHistory = await run(
            sql`SELECT * FROM hook_redrive WHERE idempotency_key = ${revokedClaim.idempotencyKey}`
        );
        assert.equal(deniedHistory.length, 1);
        assert.equal(deniedHistory[0].request_id, id(92));
        assert.equal(deniedHistory[0].reason, 'denied');
        assert.equal(Number(deniedHistory[0].attempt), 2);
        const [redriven] = await revokedDelivery();
        assert.equal(redriven.state, 'pending');
        assert.equal(Number(redriven.attempt), 0);
        assert.equal(redriven.lease, null);
        await stop(deniedWorker);
        const replayWorker = await launch(database);
        assert.notEqual(replayWorker.pid, deniedWorker.pid);
        assert.equal(await request(replayWorker, { command: 'dispatch', phase: 'finish' }), 'dead-letter');
        const replayClaim = (
            await waitFor(
                replayWorker,
                /**
                 * Read the `reclaimed` barrier notice emitted when `replayWorker` picked up the redriven revoked event.
                 *
                 * @param {object} value - Incoming IPC message payload from `replayWorker`.
                 * @returns {boolean} True when `value.barrier` equals `'reclaimed'`.
                 */
                (value) => value.barrier === 'reclaimed'
            )
        ).value;
        assert.equal(replayClaim.idempotencyKey, revokedClaim.idempotencyKey);
        assert.deepEqual(replayClaim.event, revokedEvent);
        assert.equal(replayClaim.attempt, 1);
        assert.notEqual(replayClaim.lease, deniedClaim.lease);
        const terminalRevoked = await revokedDelivery();
        assert.equal(terminalRevoked[0].state, 'dead-letter');
        assert.deepEqual(JSON.parse(terminalRevoked[0].settlement), { state: 'dead-letter', reason: 'denied' });
        assert.equal(Number(terminalRevoked[0].attempt), 1);
        assert.equal(await request(operatorReplacement, revokedReplay), false);
        assert.deepEqual(await revokedDelivery(), terminalRevoked);
        assert.deepEqual(
            await run(sql`SELECT * FROM hook_redrive WHERE idempotency_key = ${revokedClaim.idempotencyKey}`),
            deniedHistory
        );
        assert.deepEqual(
            (await run(sql`SELECT allowed FROM hook_process_release_check WHERE event_id = ${revokedEvent.id}`)).map(
                /**
                 * Convert each release-policy audit row's `allowed` flag to a number for comparison.
                 *
                 * @param {object} row - Database row from `hook_process_release_check`.
                 * @returns {number} Numeric decision flag (`0` for denied, `1` for allowed).
                 */
                (row) => Number(row.allowed)
            ),
            [0, 0]
        );
        assert.deepEqual(
            await run(sql`SELECT * FROM hook_process_attempt WHERE key = ${revokedClaim.idempotencyKey}`),
            []
        );
        assert.deepEqual(await run(sql`SELECT * FROM hook_process_sink WHERE event_id = ${revokedEvent.id}`), []);
        assert.equal((await run(revokedOrigin)).replayed, true);
        assert.deepEqual(await run(sql`SELECT * FROM hook_event ORDER BY cursor`), retainedFacts);
        assert.deepEqual(await run(sql`SELECT * FROM hook_process_origin ORDER BY id`), retainedOrigins);
        assert.deepEqual(await run(sql`SELECT * FROM action_commit ORDER BY key`), retainedReceipts);
        const feed = Context.get(context, HookChangeFeed);
        assert.deepEqual(await run(feed.read(2, 10)), { cursor: 3, events: [{ cursor: 3, event: revokedEvent }] });

        // The independent allowed control already lost its sink acknowledgement
        // and retried with the same stable key. Recheck its retained evidence
        // after revocation to rule out a fixture that simply denies everything.
        assert.deepEqual(await run(sql`SELECT key, event_id FROM hook_process_sink`), [
            { key: claim1.idempotencyKey, event_id: event.id },
        ]);
        assert.deepEqual(
            (await run(sql`SELECT key FROM hook_process_attempt`)).map(
                /**
                 * Extract the idempotency key from each retained control delivery attempt row.
                 *
                 * @param {object} row - Database row from `hook_process_attempt`.
                 * @returns {string} Delivery idempotency key recorded for that attempt.
                 */
                (row) => row.key
            ),
            [claim1.idempotencyKey, claim1.idempotencyKey]
        );
        assert.deepEqual(
            (await run(sql`SELECT allowed FROM hook_process_release_check WHERE event_id = ${event.id}`)).map(
                /**
                 * Convert each retained control release-policy check row's `allowed` flag to a number.
                 *
                 * @param {object} row - Database row from `hook_process_release_check`.
                 * @returns {number} Numeric decision flag (`1` for allowed).
                 */
                (row) => Number(row.allowed)
            ),
            [1, 1]
        );
        assert.deepEqual(await consumerState(), finalConsumerState);
        console.log(
            JSON.stringify({
                event: 'hook-process-recovery-passed',
                dialect,
                pids: [a.pid, b.pid, replacement.pid],
                attempts: 3,
                applied: 1,
                originRuns: 1,
                operatorReplay: {
                    pids: [operator.pid, operatorReplacement.pid],
                    acknowledgementLost: true,
                    retryAccepted,
                    historyRecords: committedHistory.length,
                    terminalAttempts: terminalClaim.attempt,
                    preservedAttempt: fresh.attempt,
                },
                trustedSyntheticConsumer: {
                    scope: 'trusted synthetic consumer proof only',
                    pids: [consumerFirst.pid, consumerBeforeCommit.pid, consumerRetry.pid],
                    acknowledgementLost: true,
                    resumedAfter: secondPage.after,
                    beforeCommitRollback: true,
                    retriedEvent: replayEvent.id,
                    cursor: finalConsumerState.cursors[0].cursor,
                    applied: finalConsumerState.applications.length,
                    duplicateApplications: finalConsumerState.applications.length - 2,
                    metadataOnly: true,
                    productionNativeRelease: false,
                    generalExactlyOnce: false,
                },
            })
        );
    } finally {
        await Promise.all([...children].map(stop));
        await run(Scope.close(scope, Exit.void));
    }
}
