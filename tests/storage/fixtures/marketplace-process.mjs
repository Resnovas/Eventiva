/**
 * @file tests/storage/fixtures/marketplace-process.mjs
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
import { Caller, CallerIdentity } from '@eventiva/contracts/caller';
import { Flags } from '@eventiva/contracts/flags';
import {
    MarketplaceAdministration,
    MarketplaceOperatorPolicy,
    MarketplaceOutbox,
} from '@eventiva/contracts/marketplace-durable';
import {
    MarketplaceAuthority,
    MarketplaceStore,
    ParticipantGrant,
    SnapshotReference,
} from '@eventiva/contracts/marketplace';
import { CurrentTenant } from '@eventiva/contracts/storage';
import { marketplace } from '@eventiva/integrations.sql/marketplace';
import { load, migrate } from '@eventiva/integrations.sql/migrations';
import { client } from '@eventiva/integrations.sql/postgres';
import { IdentityResolver } from '@eventiva/runtime/invocation';
import { stageExchange } from '@eventiva/runtime/marketplace';
import { Cause, ConfigProvider, Context, Deferred, Effect, Exit, FiberSet, Layer, Schema, Scope } from 'effect';

// Synthetic live policy only. This fixture neither releases payloads nor invokes a remote sink.
const namespace = Number(process.argv[5] ?? 0);
/**
 * Generate a deterministic UUIDv7-shaped identifier offset by the worker's numeric namespace.
 *
 * @param {number} n - Non-negative offset added to the worker namespace to form the trailing counter.
 * @returns {string} Deterministic synthetic UUID string scoped to the active namespace.
 */
const id = (n) => `019b0000-0000-7000-8000-${(namespace + n).toString(16).padStart(12, '0')}`;
const caller = Schema.decodeUnknownSync(CallerIdentity)({
    subject: id(1),
    session: id(2),
    tenant: id(3),
    kind: 'human',
});
const snapshot = Schema.decodeUnknownSync(SnapshotReference)({
    id: id(4),
    scope: {
        exchange: id(5),
        ownerTenant: caller.tenant,
        recipientTenant: id(6),
        resource: id(7),
        purpose: 'quote-review',
    },
    sourceRecord: id(8),
    sourceVersion: 3,
    classification: 'restricted',
});
const provision = {
    request: id(9),
    snapshot,
    grant: Schema.decodeUnknownSync(ParticipantGrant)({
        id: id(10),
        scope: snapshot.scope,
        participantTenant: caller.tenant,
        subject: caller.subject,
        action: 'stage',
        expiresAt: 4102444800000,
        revoked: false,
    }),
};
const command = {
    command: id(11),
    snapshot: snapshot.id,
    scope: snapshot.scope,
    grant: provision.grant.id,
    expectedVersion: 3,
};
const claimRequest = { command: command.command, leaseMs: 2000, maxAttempts: 3 };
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
 * Validate that a Postgres fixture URL targets loopback and an allowed marketplace test database name.
 *
 * @param {string} value - Candidate Postgres connection string to inspect.
 * @param {boolean} [admin=false] - Whether to require the administrative `/eventiva_test` database instead of an ephemeral marketplace database.
 * @returns {URL} The validated loopback Postgres URL.
 */
const checked = (value, admin = false) => {
    const url = new URL(value);
    assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
    assert.ok(admin ? url.pathname === '/eventiva_test' : /^\/marketplace_process_[a-f0-9]+$/.test(url.pathname));
    return url;
};
const scope = await Effect.runPromise(Scope.make());
/**
 * Execute a scoped Effect within the fixture's shared top-level lifetime scope.
 *
 * @param {object} effect - The scoped Effect program to evaluate.
 * @returns {Promise<unknown>} Promise resolving to the Effect's output value.
 */
const run = (effect) => Effect.runPromise(effect.pipe(Scope.extend(scope)));
/**
 * Open a scoped SQL client context for the requested dialect and database target.
 *
 * @param {string} dialect - Storage engine dialect (`'sqlite'` or `'postgres'`).
 * @param {string} target - SQLite file path or loopback Postgres connection string.
 * @returns {object} Scoped Effect yielding a context containing `SqlClient`.
 */
const connect = (dialect, target) =>
    Layer.build(dialect === 'sqlite' ? SqliteClient.layer({ filename: target }) : pg(checked(target).href));
/**
 * Build the marketplace storage service context for the active dialect and SQL client.
 *
 * @param {string} dialect - Storage engine dialect (`'sqlite'` or `'postgres'`).
 * @param {object} sql - Live SQL client instance backing the marketplace store.
 * @returns {object} Scoped Effect yielding the marketplace service context.
 */
const services = (dialect, sql) =>
    Layer.build(marketplace(dialect).pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, sql))));
/**
 * Attach synthetic caller, tenant, feature flag, identity, and policy services to a marketplace context.
 *
 * @param {object} context - Base service context returned by `services`.
 * @returns {object} Augmented Effect context ready to execute marketplace operations.
 */
const authorized = (context) =>
    context.pipe(
        Context.add(Caller, caller),
        Context.add(CurrentTenant, { id: snapshot.scope.ownerTenant }),
        Context.add(Flags, {
            /**
             * Enable every feature flag checked by the marketplace runtime during the proof.
             *
             * @param {object} flag - Feature flag descriptor being evaluated.
             * @returns {object} Effect succeeding with an enabled test flag evaluation result.
             */
            evaluate: (flag) => Effect.succeed({ flag: flag.key, value: true, fallback: false, reason: 'TEST' }),
        }),
        Context.add(IdentityResolver, {
            /**
             * Accept the presented synthetic caller identity without remote lookup.
             *
             * @param {object} presented - Caller identity supplied to the marketplace runtime.
             * @returns {object} Effect succeeding with the unchanged caller identity.
             */
            resolve: (presented) => Effect.succeed(presented),
        }),
        Context.add(MarketplaceOperatorPolicy, {
            /**
             * Permit synthetic operator actions in the local marketplace proof fixture.
             *
             * @returns {object} Succeeding void Effect granting synthetic operator authorization.
             */
            authorize: () => Effect.void,
        }),
        Context.add(MarketplaceAuthority, {
            /**
             * Permit synthetic participant authority checks in the local marketplace proof fixture.
             *
             * @returns {object} Succeeding void Effect granting synthetic participant authorization.
             */
            authorize: () => Effect.void,
        })
    );
const [role, dialect, target] = process.argv.slice(2);
assert.ok(['sqlite', 'postgres'].includes(dialect));

if (role === 'worker') {
    const sql = Context.get(await run(connect(dialect, target)), SqlClient.SqlClient);
    const context = authorized(await run(services(dialect, sql)));
    const store = Context.get(context, MarketplaceStore);
    const outbox = Context.get(context, MarketplaceOutbox);
    const admin = Context.get(context, MarketplaceAdministration);
    const tasks = await run(FiberSet.make());
    const runFork = await run(FiberSet.runtime(tasks)());
    /**
     * Announce a named crash boundary over IPC and suspend forever until the parent sends SIGKILL.
     *
     * @param {string} name - Barrier identifier awaited by the parent proof coordinator.
     * @param {unknown} value - Diagnostic or claim payload transmitted with the barrier notice.
     * @returns {object} Non-terminating Effect that parks the worker fiber after posting the IPC message.
     */
    const barrier = (name, value) =>
        Effect.gen(
            /**
             * Send the barrier notification to the coordinator and await an unfulfilled deferred.
             */
            function* () {
                process.send({ barrier: name, value });
                yield* Deferred.await(yield* Deferred.make());
            }
        );
    process.on(
        'message',
        /**
         * Dispatch a coordinator IPC command against the marketplace services and reply with its outcome.
         *
         * @param {object} message - Command request sent by the parent proof coordinator.
         */
        (message) => {
            let operation;
            if (message.command === 'stage') {
                const wrapped = MarketplaceStore.of({
                    /**
                     * Intercept marketplace transactions to inject a pre-commit crash barrier after enqueueing.
                     *
                     * @param {Function} use - Callback receiving the wrapped transaction handle.
                     * @returns {object} Effect running the caller's transactional workflow with the barrier hook.
                     */
                    transaction: (use) =>
                        store.transaction(
                            /**
                             * Wrap the underlying transaction's `enqueue` method with the `before-commit` barrier.
                             *
                             * @param {object} tx - Underlying marketplace store transaction handle.
                             * @returns {object} Effect returned by `use` against the wrapped transaction.
                             */
                            (tx) =>
                                use({
                                    ...tx,
                                    /**
                                     * Enqueue the exchange intent and immediately pause at the `before-commit` barrier.
                                     *
                                     * @param {object} intent - Exchange intent record to insert within the open transaction.
                                     * @returns {object} Effect that inserts the intent and parks before commit.
                                     */
                                    enqueue: (intent) =>
                                        tx.enqueue(intent).pipe(Effect.zipRight(barrier('before-commit', undefined))),
                                })
                        ),
                });
                operation = stageExchange(command).pipe(
                    Effect.provide(
                        message.phase === 'before' ? context.pipe(Context.add(MarketplaceStore, wrapped)) : context
                    ),
                    Effect.tap(
                        /**
                         * Hold the worker after commit when exercising the lost stage-acknowledgement boundary.
                         *
                         * @param {object} value - Staged exchange record returned after commit.
                         * @returns {object} Barrier Effect when `message.phase === 'after'`, otherwise void.
                         */
                        (value) => (message.phase === 'after' ? barrier('after-commit', value) : Effect.void)
                    )
                );
            } else if (message.command === 'claim') {
                operation = outbox.claim({ ...claimRequest, leaseMs: message.leaseMs ?? claimRequest.leaseMs }).pipe(
                    Effect.provide(context),
                    Effect.tap(
                        /**
                         * Pause at the `claimed` barrier when requested so the parent can kill the lease holder.
                         *
                         * @param {object | undefined} value - Claimed delivery record, or undefined if none was available.
                         * @returns {object} Barrier Effect when `message.pause` is enabled, otherwise void.
                         */
                        (value) => (message.pause ? barrier('claimed', value) : Effect.void)
                    ),
                    Effect.catchAll(
                        /**
                         * Map typed outbox claim failures to their reason string for IPC reporting.
                         *
                         * @param {object} error - Typed marketplace failure carrying a `reason` property.
                         * @returns {object} Effect succeeding with the failure reason string.
                         */
                        (error) => Effect.succeed(error.reason)
                    )
                );
            } else if (message.command === 'settle') {
                operation = outbox.settle(message.input).pipe(
                    Effect.provide(context),
                    Effect.as('settled'),
                    Effect.tap(
                        /**
                         * Pause after settlement commits when testing lost settlement acknowledgements.
                         *
                         * @param {string} value - Settlement status string (`'settled'`).
                         * @returns {object} Barrier Effect when `message.pause` is enabled, otherwise void.
                         */
                        (value) => (message.pause ? barrier('settled', value) : Effect.void)
                    ),
                    Effect.catchAll(
                        /**
                         * Map typed settlement failures to their reason string for IPC assertions.
                         *
                         * @param {object} error - Typed marketplace settlement failure carrying a `reason` field.
                         * @returns {object} Effect succeeding with the failure reason string.
                         */
                        (error) => Effect.succeed(error.reason)
                    )
                );
            } else if (message.command === 'revoke') {
                operation = admin
                    .revoke({ request: id(12), grant: provision.grant.id, scope: snapshot.scope })
                    .pipe(Effect.provide(context), Effect.as('revoked'));
            } else if (message.command === 'provision') {
                operation = admin.provision(provision).pipe(Effect.provide(context), Effect.as('provisioned'));
            } else if (message.command === 'inspect') {
                // Raw reads are fixture evidence only, never a participant-facing access path.
                operation = Effect.gen(
                    /**
                     * Read ordered snapshots of all marketplace SQL tables for fixture state assertions.
                     */
                    function* () {
                        const rows = {};
                        for (const table of [
                            'marketplace_snapshot',
                            'marketplace_grant',
                            'marketplace_request',
                            'marketplace_intent',
                            'marketplace_delivery',
                            'marketplace_audit',
                            'marketplace_settlement',
                        ])
                            rows[table] = yield* sql`SELECT * FROM ${sql(table)} ORDER BY 1`;
                        return rows;
                    }
                );
            } else operation = Effect.die('Unknown marketplace proof command');
            runFork(
                operation.pipe(
                    Effect.matchCause({
                        /**
                         * Forward any unexpected fiber failure cause back to the coordinator over IPC.
                         *
                         * @param {object} cause - Effect failure or defect cause captured from the command.
                         * @returns {boolean} IPC send status returned by `process.send`.
                         */
                        onFailure: (cause) => process.send({ id: message.id, error: Cause.pretty(cause) }),
                        /**
                         * Forward the successful command output back to the coordinator over IPC.
                         *
                         * @param {unknown} value - Command result produced by the worker operation.
                         * @returns {boolean} IPC send status returned by `process.send`.
                         */
                        onSuccess: (value) => process.send({ id: message.id, value }),
                    })
                )
            );
        }
    );
    process.once(
        'disconnect',
        /**
         * Self-terminate immediately if the parent IPC channel disconnects unexpectedly.
         *
         * @returns {boolean} Signal delivery result from `process.kill`.
         */
        () => process.kill(process.pid, 'SIGKILL')
    );
    process.send({ ready: true });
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
     * @param {Function} predicate - Matcher returning true for the expected IPC payload.
     * @returns {Promise<object>} Resolves with the first matching IPC message payload.
     */
    const waitFor = (child, predicate) =>
        new Promise(
            /**
             * Scan buffered messages and register exit, timeout, and future-message checks.
             *
             * @param {Function} resolve - Fulfillment callback invoked with the matching payload.
             * @param {Function} reject - Rejection callback invoked on early worker exit or timeout.
             */
            (resolve, reject) => {
                /**
                 * Detach listeners, clear the deadline timer, and settle the pending wait promise.
                 *
                 * @param {Error | undefined} error - Failure reason, or undefined when resolving normally.
                 * @param {object} [value] - Matched IPC payload when `error` is undefined.
                 */
                const finish = (error, value) => {
                    clearTimeout(timer);
                    listeners.delete(check);
                    child.off('exit', exited);
                    if (error) reject(error);
                    else resolve(value);
                };
                /**
                 * Search buffered worker messages for an entry matching both child and predicate.
                 */
                const check = () => {
                    const message = messages.find(
                        /**
                         * Match buffered messages belonging to the target worker and satisfying `predicate`.
                         *
                         * @param {object} entry - Buffered `{ child, value }` IPC record.
                         * @returns {boolean} Whether the buffered entry satisfies the waiter.
                         */
                        (entry) => entry.child === child && predicate(entry.value)
                    );
                    if (message) finish(undefined, message.value);
                };
                /**
                 * Fail the pending wait when the worker terminates before sending the expected IPC message.
                 *
                 * @param {number | null} code - Exit status code, or null if terminated by signal.
                 * @param {string | null} signal - Terminating signal name, or null if exited normally.
                 * @returns {void} Calls `finish` with a barrier-exit error.
                 */
                const exited = (code, signal) => finish(new Error(`Worker exited at IPC barrier: ${code}/${signal}`));
                const timer = setTimeout(
                    /**
                     * Fail the pending wait when no matching IPC message arrives within 15 seconds.
                     *
                     * @returns {void} Calls `finish` with a deadline error.
                     */
                    () => finish(new Error('Marketplace IPC deadline exceeded')),
                    15000
                );
                child.once('exit', exited);
                listeners.add(check);
                check();
            }
        );
    const workerPids = new Set();
    /**
     * Fork a marketplace worker process for the given database and namespace and await readiness.
     *
     * @param {string} database - SQLite file path or Postgres URL for the worker.
     * @param {number} [namespace=0] - Numeric offset isolating synthetic IDs across proof scenarios.
     * @returns {Promise<object>} Resolves with the ready worker child process handle.
     */
    const launch = async (database, namespace = 0) => {
        const child = fork(fileURLToPath(import.meta.url), ['worker', dialect, database, String(namespace)], {
            stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        });
        assert.notEqual(child.pid, process.pid);
        assert.equal(workerPids.has(child.pid), false);
        workerPids.add(child.pid);
        children.add(child);
        child.on(
            'message',
            /**
             * Append each incoming worker IPC message to the log and notify active waiters.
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
             * Recognize the worker's initial startup readiness announcement.
             *
             * @param {object} value - Incoming IPC message payload from the worker.
             * @returns {boolean} True when the message carries the `ready` flag.
             */
            (value) => value.ready
        );
        return child;
    };
    /**
     * Send a sequenced command payload to a worker process and await its correlated IPC reply.
     *
     * @param {object} child - Target worker child process handle.
     * @param {object} payload - Command fields to transmit alongside the generated request id.
     * @returns {Promise<unknown>} Resolves with the command result after asserting no worker error occurred.
     */
    const request = (child, payload) => {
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
             * Verify the worker reply reported no error and unwrap its value field.
             *
             * @param {object} reply - Correlated IPC response object from the worker.
             * @returns {unknown} The unwrapped command return value.
             */
            (reply) => {
                assert.equal(reply.error, undefined, reply.error);
                return reply.value;
            }
        );
        child.send({ id, ...payload });
        return response;
    };
    /**
     * Force-kill a worker process with SIGKILL and wait until its exit event confirms termination.
     *
     * @param {object} child - Worker child process handle to terminate.
     * @returns {Promise<void>} Resolves once the worker has exited with SIGKILL or was already stopped.
     */
    const stop = (child) =>
        new Promise(
            /**
             * Send SIGKILL and enforce a 10-second deadline for the child exit event.
             *
             * @param {Function} resolve - Fulfillment callback invoked after confirmed SIGKILL exit.
             * @param {Function} reject - Rejection callback invoked if the exit deadline expires.
             * @returns {void} Returns early when the worker has already terminated.
             */
            (resolve, reject) => {
                if (child.exitCode !== null || child.signalCode !== null) {
                    children.delete(child);
                    return resolve();
                }
                const timer = setTimeout(
                    /**
                     * Reject when the killed worker does not exit within the 10-second SIGKILL budget.
                     *
                     * @returns {void} Invokes `reject` with a SIGKILL deadline error.
                     */
                    () => reject(new Error('SIGKILL deadline exceeded')),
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
        const directory = mkdtempSync(join(tmpdir(), 'eventiva-marketplace-process-'));
        await run(
            Effect.addFinalizer(
                /**
                 * Schedule removal of the disposable SQLite working directory when the proof scope closes.
                 *
                 * @returns {object} Synchronous Effect deleting the temporary directory tree.
                 */
                () =>
                    Effect.sync(
                        /**
                         * Delete the temporary marketplace fixture directory recursively.
                         *
                         * @returns {void} Removes the directory without failing if already deleted.
                         */
                        () => rmSync(directory, { recursive: true, force: true })
                    )
            )
        );
        let database = join(directory, 'marketplace.sqlite');
        if (dialect === 'postgres') {
            const adminUrl = checked(
                process.env.STORAGE_TEST_POSTGRES_URL ?? 'postgres://postgres@127.0.0.1:5432/eventiva_test',
                true
            );
            const admin = Context.get(await run(Layer.build(pg(adminUrl.href))), SqlClient.SqlClient);
            const name = `marketplace_process_${randomUUID().replaceAll('-', '')}`;
            await run(admin`CREATE DATABASE ${admin(name)} TEMPLATE template0`);
            // FORCE also checks roleless autovacuum workers; signal only sessions owned by this fixture role.
            await run(
                Effect.addFinalizer(
                    /**
                     * Terminate fixture-owned sessions and drop the temporary Postgres database on scope close.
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
                     * Apply all loaded SQL migrations for the active dialect against the test database.
                     *
                     * @param {Array<object>} files - Ordered migration file descriptors returned by `load`.
                     * @returns {object} Effect executing the dialect's migration runner.
                     */
                    (files) => migrate(dialect, files)
                ),
                Effect.provideService(SqlClient.SqlClient, sql)
            )
        );
        const context = authorized(await run(services(dialect, sql)));
        await run(Context.get(context, MarketplaceAdministration).provision(provision).pipe(Effect.provide(context)));
        const a = await launch(database);
        const before = request(a, { command: 'stage', phase: 'before' }).catch(
            /**
             * Capture the IPC rejection message when the worker is killed at the pre-commit barrier.
             *
             * @param {Error} error - Rejection raised when the worker exits before replying.
             * @returns {string} Error message text asserted to reference SIGKILL.
             */
            (error) => error.message
        );
        await waitFor(
            a,
            /**
             * Wait until worker `a` pauses inside its transaction before committing the staged intent.
             *
             * @param {object} value - Incoming IPC message payload from worker `a`.
             * @returns {boolean} True when the barrier equals `'before-commit'`.
             */
            (value) => value.barrier === 'before-commit'
        );
        await stop(a);
        assert.match(await before, /SIGKILL/);
        for (const table of ['marketplace_intent', 'marketplace_delivery'])
            assert.equal((await run(sql`SELECT * FROM ${sql(table)}`)).length, 0);
        assert.equal((await run(sql`SELECT * FROM marketplace_audit`)).length, 1);
        const b = await launch(database);
        const after = request(b, { command: 'stage', phase: 'after' }).catch(
            /**
             * Capture the IPC rejection message when worker `b` is killed after commit.
             *
             * @param {Error} error - Rejection raised when worker `b` dies at the post-commit barrier.
             * @returns {string} Error message text asserted to reference SIGKILL.
             */
            (error) => error.message
        );
        await waitFor(
            b,
            /**
             * Wait until worker `b` commits the staged exchange and pauses before replying.
             *
             * @param {object} value - Incoming IPC message payload from worker `b`.
             * @returns {boolean} True when the barrier equals `'after-commit'`.
             */
            (value) => value.barrier === 'after-commit'
        );
        await stop(b);
        assert.match(await after, /SIGKILL/);
        assert.equal((await run(sql`SELECT * FROM marketplace_intent`)).length, 1);
        assert.equal((await run(sql`SELECT * FROM marketplace_delivery`)).length, 1);
        const c = await launch(database);
        const d = await launch(database);
        assert.deepEqual(await request(c, { command: 'stage' }), {
            command: command.command,
            grant: command.grant,
            tenant: caller.tenant,
            subject: caller.subject,
            onBehalfOf: null,
            snapshot,
            state: 'pending',
        });
        assert.equal((await run(sql`SELECT * FROM marketplace_audit`)).length, 2);
        const claimed = request(c, { command: 'claim', pause: true }).catch(
            /**
             * Capture the IPC rejection message when worker `c` is killed while holding a claim lease.
             *
             * @param {Error} error - Rejection raised when worker `c` dies at the claim barrier.
             * @returns {string} Error message text asserted to reference SIGKILL.
             */
            (error) => error.message
        );
        const first = (
            await waitFor(
                c,
                /**
                 * Wait until worker `c` acquires the first outbox claim and parks at its barrier.
                 *
                 * @param {object} value - Incoming IPC message payload from worker `c`.
                 * @returns {boolean} True when the barrier equals `'claimed'`.
                 */
                (value) => value.barrier === 'claimed'
            )
        ).value;
        assert.equal(first.attempt, 1);
        assert.equal(await request(d, { command: 'claim' }), undefined);
        // Only database time expires the explicitly bounded lease; no test rewrites its deadline.
        /**
         * Poll the database clock until the specified delivery command's lease deadline has elapsed.
         *
         * @param {string} [key=command.command] - Delivery command identifier whose `lease_until` timestamp is monitored.
         * @returns {Promise<void>} Resolves once database time reaches or passes `lease_until`.
         */
        const expire = async (key = command.command) => {
            const deadline = Date.now() + 10000;
            while (Date.now() < deadline) {
                const [row] = await run(
                    dialect === 'postgres'
                        ? sql`SELECT lease_until, CAST(EXTRACT(EPOCH FROM clock_timestamp()) * 1000 AS bigint) AS now FROM marketplace_delivery WHERE command = ${key}`
                        : sql`SELECT lease_until, CAST((julianday('now') - 2440587.5) * 86400000 AS integer) AS now FROM marketplace_delivery WHERE command = ${key}`
                );
                if (Number(row.now) >= Number(row.lease_until)) return;
                await delay(10);
            }
            assert.fail('Database lease did not expire');
        };
        await stop(c);
        assert.match(await claimed, /SIGKILL/);
        await expire();
        const second = await request(d, { command: 'claim' });
        assert.equal(second.command, first.command);
        assert.notEqual(second.lease, first.lease);
        assert.equal(second.attempt, 2);
        assert.equal(
            await request(d, { command: 'settle', input: { claim: first, outcome: { state: 'recorded' } } }),
            'conflict'
        );
        const settlement = { claim: second, outcome: { state: 'recorded' } };
        const settled = request(d, { command: 'settle', input: settlement, pause: true }).catch(
            /**
             * Capture the IPC rejection message when worker `d` dies before acknowledging settlement.
             *
             * @param {Error} error - Rejection raised when worker `d` exits at the settlement barrier.
             * @returns {string} Error message text asserted to reference SIGKILL.
             */
            (error) => error.message
        );
        await waitFor(
            d,
            /**
             * Wait until worker `d` commits settlement and pauses before replying.
             *
             * @param {object} value - Incoming IPC message payload from worker `d`.
             * @returns {boolean} True when the barrier equals `'settled'`.
             */
            (value) => value.barrier === 'settled'
        );
        await stop(d);
        assert.match(await settled, /SIGKILL/);
        const e = await launch(database);
        assert.equal(await request(e, { command: 'settle', input: settlement }), 'settled');
        assert.equal(
            await request(e, {
                command: 'settle',
                input: { ...settlement, outcome: { state: 'retry', availableAt: 0 } },
            }),
            'conflict'
        );
        assert.equal(await request(e, { command: 'claim' }), undefined);
        assert.equal((await run(sql`SELECT * FROM marketplace_settlement`)).length, 1);
        assert.equal((await run(sql`SELECT * FROM marketplace_audit`)).length, 5);
        assert.deepEqual(
            (await run(sql`SELECT state, attempt FROM marketplace_delivery`)).map(
                /**
                 * Normalize each delivery row's attempt count to a JavaScript number for deep comparison.
                 *
                 * @param {object} row - Database row from `marketplace_delivery`.
                 * @returns {object} Object containing the delivery `state` and numeric `attempt`.
                 */
                (row) => ({
                    state: row.state,
                    attempt: Number(row.attempt),
                })
            ),
            [{ state: 'recorded', attempt: 2 }]
        );
        assert.equal(await request(e, { command: 'revoke' }), 'revoked');
        await stop(e);
        const f = await launch(database);
        assert.equal(await request(f, { command: 'settle', input: settlement }), 'denied');
        assert.equal((await run(sql`SELECT * FROM marketplace_settlement`)).length, 1);
        assert.equal((await run(sql`SELECT * FROM marketplace_intent`)).length, 1);
        assert.equal((await run(sql`SELECT * FROM marketplace_audit`)).length, 6);
        await stop(f);

        // Separate grants/commands retain the original six-worker report and expose collateral denial.
        for (const [base, phase] of [
            [100, 'pending'],
            [200, 'expired-running'],
            [300, 'live-running'],
        ]) {
            const key = id(base + 11);
            const staged = await launch(database, base);
            assert.equal(await request(staged, { command: 'provision' }), 'provisioned');
            assert.equal((await request(staged, { command: 'stage' })).command, key);
            const before = await request(staged, { command: 'inspect' });
            const delivery = before.marketplace_delivery.find(
                /**
                 * Locate the newly staged delivery row matching the scenario command key.
                 *
                 * @param {object} row - Delivery row from the inspected table snapshot.
                 * @returns {boolean} True when the row belongs to `key`.
                 */
                (row) => row.command === key
            );
            assert.equal(delivery.state, 'pending');
            assert.equal(Number(delivery.attempt), 0);
            let oldClaim;
            if (phase !== 'pending') {
                const claimed = request(staged, {
                    command: 'claim',
                    pause: true,
                    leaseMs: phase === 'live-running' ? 30000 : 2000,
                }).catch(
                    /**
                     * Capture the IPC rejection message when the claiming worker is terminated by SIGKILL.
                     *
                     * @param {Error} error - Rejection raised after the worker exits at the claim barrier.
                     * @returns {string} Error message text asserted to reference SIGKILL.
                     */
                    (error) => error.message
                );
                oldClaim = (
                    await waitFor(
                        staged,
                        /**
                         * Wait until the staged worker holds the active claim lease at the barrier.
                         *
                         * @param {object} value - Incoming IPC message payload from the staged worker.
                         * @returns {boolean} True when the barrier equals `'claimed'`.
                         */
                        (value) => value.barrier === 'claimed'
                    )
                ).value;
                assert.equal(oldClaim.command, key);
                assert.equal(oldClaim.attempt, 1);
                await stop(staged);
                assert.match(await claimed, /SIGKILL/);
            } else await stop(staged);

            // Revocation is committed by a different process/connection from the killed owner.
            const revoker = await launch(database, base);
            const prior = await request(revoker, { command: 'inspect' });
            assert.equal(
                prior.marketplace_delivery.find(
                    /**
                     * Locate the scenario delivery row before revocation executes.
                     *
                     * @param {object} row - Delivery row from the pre-revocation snapshot.
                     * @returns {boolean} True when the row belongs to `key`.
                     */
                    (row) => row.command === key
                ).state,
                phase === 'pending' ? 'pending' : 'running'
            );
            for (const table of [
                'marketplace_snapshot',
                'marketplace_grant',
                'marketplace_request',
                'marketplace_intent',
                'marketplace_settlement',
            ])
                assert.deepEqual(prior[table], before[table]);
            assert.equal(await request(revoker, { command: 'revoke' }), 'revoked');
            const revoked = await request(revoker, { command: 'inspect' });
            assert.deepEqual(revoked.marketplace_intent, prior.marketplace_intent);
            assert.deepEqual(revoked.marketplace_delivery, prior.marketplace_delivery);
            assert.deepEqual(revoked.marketplace_settlement, prior.marketplace_settlement);
            assert.deepEqual(
                revoked.marketplace_grant,
                prior.marketplace_grant.map(
                    /**
                     * Mark only the scenario's revoked grant row as revoked for snapshot comparison.
                     *
                     * @param {object} row - Grant row from the pre-revocation snapshot.
                     * @returns {object} Copy with `revoked: 1` for the revoked grant, or the original row.
                     */
                    (row) => (row.id === id(base + 10) ? { ...row, revoked: 1 } : row)
                )
            );
            const addedAudit = revoked.marketplace_audit.filter(
                /**
                 * Keep only audit rows inserted by the revocation command.
                 *
                 * @param {object} row - Audit row from the post-revocation snapshot.
                 * @returns {boolean} True when no pre-revocation audit row shares the same id.
                 */
                (row) =>
                    !prior.marketplace_audit.some(
                        /**
                         * Compare an earlier audit row id against a post-revocation audit row id.
                         *
                         * @param {object} old - Audit row present before revocation.
                         * @returns {boolean} True when the ids match.
                         */
                        (old) => old.id === row.id
                    )
            );
            assert.equal(addedAudit.length, 1);
            assert.equal(JSON.parse(addedAudit[0].body).operation, 'revoke');
            await stop(revoker);

            const restarted = await launch(database, base);
            assert.deepEqual(await request(restarted, { command: 'inspect' }), revoked);
            if (phase === 'expired-running') {
                await expire(key);
                // Fence validation precedes live authorization once the actual database lease expires.
                assert.equal(
                    await request(restarted, {
                        command: 'settle',
                        input: { claim: oldClaim, outcome: { state: 'recorded' } },
                    }),
                    'conflict'
                );
                assert.deepEqual(await request(restarted, { command: 'inspect' }), revoked);
            }
            if (phase === 'live-running') {
                // A still-live fence reaches authorization and is denied, rather than timing out.
                assert.equal(
                    await request(restarted, {
                        command: 'settle',
                        input: { claim: oldClaim, outcome: { state: 'recorded' } },
                    }),
                    'denied'
                );
            } else assert.equal(await request(restarted, { command: 'claim' }), 'denied');
            const blocked = await request(restarted, { command: 'inspect' });
            assert.deepEqual(
                blocked.marketplace_delivery,
                revoked.marketplace_delivery.map(
                    /**
                     * Project the expected blocked delivery state with cleared lease fields for `key`.
                     *
                     * @param {object} row - Delivery row from the pre-denial snapshot.
                     * @returns {object} Blocked copy for the scenario command, or the unchanged row.
                     */
                    (row) => (row.command === key ? { ...row, state: 'blocked', lease: null, lease_until: null } : row)
                )
            );
            for (const table of [
                'marketplace_snapshot',
                'marketplace_grant',
                'marketplace_request',
                'marketplace_intent',
                'marketplace_settlement',
            ])
                assert.deepEqual(blocked[table], revoked[table]);
            const transition = blocked.marketplace_audit.filter(
                /**
                 * Keep only audit rows added when the delivery transitioned to `'blocked'`.
                 *
                 * @param {object} row - Audit row from the post-denial snapshot.
                 * @returns {boolean} True when the row did not exist before denial.
                 */
                (row) =>
                    !revoked.marketplace_audit.some(
                        /**
                         * Match an audit row from the pre-denial snapshot by identifier.
                         *
                         * @param {object} old - Audit row present immediately after revocation.
                         * @returns {boolean} True when the ids match.
                         */
                        (old) => old.id === row.id
                    )
            );
            assert.equal(transition.length, 1);
            assert.equal(JSON.parse(transition[0].body).operation, 'blocked');
            assert.equal(JSON.parse(transition[0].body).reference, key);
            assert.deepEqual(
                blocked.marketplace_audit.filter(
                    /**
                     * Exclude the single newly recorded `'blocked'` audit row to verify prior history stayed intact.
                     *
                     * @param {object} row - Audit row from the post-denial snapshot.
                     * @returns {boolean} True for every audit entry except the new transition entry.
                     */
                    (row) => row.id !== transition[0].id
                ),
                revoked.marketplace_audit
            );
            await stop(restarted);

            const retained = await launch(database, base);
            assert.deepEqual(await request(retained, { command: 'inspect' }), blocked);
            for (let repeat = 0; repeat < 2; repeat++) {
                assert.equal(await request(retained, { command: 'claim' }), 'denied');
                assert.equal(await request(retained, { command: 'revoke' }), 'revoked');
                if (oldClaim)
                    assert.equal(
                        await request(retained, {
                            command: 'settle',
                            input: { claim: oldClaim, outcome: { state: 'recorded' } },
                        }),
                        'conflict'
                    );
                assert.deepEqual(await request(retained, { command: 'inspect' }), blocked);
            }
            await stop(retained);
        }
        const control = await launch(database, 400);
        const beforeControl = await request(control, { command: 'inspect' });
        assert.equal(await request(control, { command: 'provision' }), 'provisioned');
        assert.equal((await request(control, { command: 'stage' })).command, id(411));
        const allowed = await request(control, { command: 'claim' });
        assert.equal(allowed.command, id(411));
        assert.equal(allowed.attempt, 1);
        assert.equal(
            await request(control, {
                command: 'settle',
                input: { claim: allowed, outcome: { state: 'recorded' } },
            }),
            'settled'
        );
        const accepted = await request(control, { command: 'inspect' });
        // Successful unrelated work cannot rewrite any revoked or previously accepted evidence.
        for (const [table, rows] of Object.entries(beforeControl)) {
            const key =
                table === 'marketplace_delivery' ? 'command' : table === 'marketplace_settlement' ? 'lease' : 'id';
            for (const row of rows)
                assert.deepEqual(
                    accepted[table].find(
                        /**
                         * Find the corresponding post-control row by the table's primary key column.
                         *
                         * @param {object} value - Row from the post-control snapshot of `table`.
                         * @returns {boolean} True when the primary key matches the earlier row.
                         */
                        (value) => value[key] === row[key]
                    ),
                    row
                );
        }
        assert.equal(
            accepted.marketplace_delivery.find(
                /**
                 * Locate the control scenario's delivery row to verify it settled as `'recorded'`.
                 *
                 * @param {object} row - Delivery row from the post-control snapshot.
                 * @returns {boolean} True when the row belongs to control command `id(411)`.
                 */
                (row) => row.command === id(411)
            ).state,
            'recorded'
        );
        assert.deepEqual(
            accepted.marketplace_settlement
                .map(
                    /**
                     * Extract the settled command identifier from each marketplace settlement row.
                     *
                     * @param {object} row - Settlement row from the final database snapshot.
                     * @returns {string} Command UUID recorded on the settlement row.
                     */
                    (row) => row.command
                )
                .sort(),
            [command.command, id(411)].sort()
        );
        await stop(control);
        const reopened = await launch(database, 400);
        assert.deepEqual(await request(reopened, { command: 'inspect' }), accepted);
        await stop(reopened);
        console.log(
            JSON.stringify({
                event: 'marketplace-process-recovery-passed',
                dialect,
                pids: [a.pid, b.pid, c.pid, d.pid, e.pid, f.pid],
                beforeCommitRolledBack: true,
                stageAcknowledgementLost: true,
                settlementAcknowledgementLost: true,
                staleFenceRejected: true,
                revocationSurvived: true,
                intents: 1,
                settlements: 1,
                localOnly: true,
            })
        );
    } finally {
        await Promise.all([...children].map(stop));
        await run(Scope.close(scope, Exit.void));
    }
}
