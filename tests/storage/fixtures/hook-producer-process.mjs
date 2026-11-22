/**
 * @file tests/storage/fixtures/hook-producer-process.mjs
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
import { fileURLToPath } from 'node:url';
import { SqlClient } from '@effect/sql';
import { SqliteClient } from '@effect/sql-sqlite-node';
import { HookChangeFeed, HookProducer, HookProducerPolicy } from '@eventiva/contracts/hook';
import { TenantId } from '@eventiva/contracts/ids';
import { CurrentTenant } from '@eventiva/contracts/storage';
import { hookStorage } from '@eventiva/integrations.sql/hook';
import { hookProducer } from '@eventiva/integrations.sql/hook-producer';
import { load, migrate } from '@eventiva/integrations.sql/migrations';
import { client } from '@eventiva/integrations.sql/postgres';
import { ConfigProvider, Context, Deferred, Effect, Exit, Layer, Scope } from 'effect';

// Trusted synthetic mutation owner and authoritative status source, NOT automatic
// Kernel production, a production release policy, or arbitrary exactly-once effects.
const tenant = TenantId.make('019b0000-0000-7000-8000-000000000001');
const request = '019b0000-0000-7000-8000-000000000002';
const intent = { kind: 'module.lifecycle', module: 'fixture', operation: 'install' };
/**
 * Build a Postgres client layer configured with the given fixture database URL.
 *
 * @param {string} url - Connection string pointing to a local Postgres database.
 * @returns {object} An Effect layer providing a configured Postgres SQL client.
 */
const pg = (url) =>
    client.pipe(Layer.provide(Layer.setConfigProvider(ConfigProvider.fromMap(new Map([['DATABASE_URL', url]])))));
/**
 * Validate that a Postgres fixture URL targets loopback and an allowed database name.
 *
 * @param {string} value - Candidate Postgres connection string to inspect.
 * @param {boolean} [admin=false] - Whether to require the administrative `/eventiva_test` database instead of an ephemeral producer database.
 * @returns {URL} The validated loopback Postgres URL.
 */
const checked = (value, admin = false) => {
    const url = new URL(value);
    assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
    assert.ok(admin ? url.pathname === '/eventiva_test' : /^\/producer_process_[a-f0-9]+$/.test(url.pathname));
    return url;
};
const [role, dialect, target] = process.argv.slice(2);
assert.ok(['sqlite', 'postgres'].includes(dialect));
const scope = await Effect.runPromise(Scope.make());
/**
 * Execute a scoped Effect within the fixture's shared top-level lifetime scope.
 *
 * @param {object} effect - The scoped Effect program to evaluate.
 * @returns {Promise<unknown>} Promise resolving to the Effect's output value.
 */
const run = (effect) => Effect.runPromise(effect.pipe(Scope.extend(scope)));
/**
 * Open a scoped SQL client context for either the SQLite file or validated Postgres URL.
 *
 * @param {string} database - SQLite filename or loopback Postgres connection string.
 * @returns {object} Scoped Effect yielding a context containing `SqlClient`.
 */
const connect = (database) =>
    Layer.build(dialect === 'sqlite' ? SqliteClient.layer({ filename: database }) : pg(checked(database).href));
/**
 * Build a storage or producer layer backed by the given SQL client and fixture tenant.
 *
 * @param {object} layer - The Effect layer requiring `SqlClient` and `CurrentTenant`.
 * @param {object} sql - Live SQL client instance for the active dialect.
 * @returns {object} Scoped Effect yielding the built service context.
 */
const provide = (layer, sql) =>
    Layer.build(
        layer.pipe(
            Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
            Layer.provide(Layer.succeed(CurrentTenant, { id: tenant }))
        )
    );

if (role !== 'proof') {
    const sql = Context.get(await run(connect(target)), SqlClient.SqlClient);
    const producer = Context.get(await run(provide(hookProducer(dialect, 'fixture.runtime'), sql)), HookProducer);
    const policy = HookProducerPolicy.of({
        /**
         * Produce the fixed synthetic lifecycle projection metadata for fixture install intents.
         *
         * @returns {object} Effect succeeding with the bound lifecycle projection descriptor.
         */
        bind: () =>
            Effect.succeed({
                purpose: 'fixture.lifecycle',
                profile: 'restricted',
                operation: 'protected',
                projection: {
                    kind: 'module.lifecycle',
                    operation: 'install',
                    identity: { module: 'fixture', version: '2.0.0', generation: 7 },
                    from: 'validated',
                    to: 'installed',
                },
            }),
        /**
         * Permit all synthetic fixture producer mutations without external authorization checks.
         *
         * @returns {object} Succeeding void Effect granting synthetic test authorization.
         */
        authorize: () => Effect.void,
        /**
         * Check the synthetic callback table to decide whether an attempt already committed.
         *
         * @param {object} attempt - Producer attempt record carrying the request identifier.
         * @returns {object} Effect resolving to `'committed'` when the callback row exists or `'unresolved'` otherwise.
         */
        reconcile: (attempt) =>
            sql`SELECT request FROM producer_callback WHERE request = ${attempt.id}`.pipe(
                Effect.map(
                    /**
                     * Translate the callback lookup row count into a producer reconciliation status.
                     *
                     * @param {Array<object>} rows - Matching rows from `producer_callback`.
                     * @returns {string} `'committed'` when exactly one callback row exists, otherwise `'unresolved'`.
                     */
                    (rows) => (rows.length === 1 ? 'committed' : 'unresolved')
                )
            ),
    });
    const task = Effect.gen(
        /**
         * Run the assigned worker phase (`callback`, `reconcile`, or `retry`) and wait at the IPC barrier for SIGKILL.
         */
        function* () {
            const begun = yield* producer.begin(request, intent);
            if (role === 'callback') {
                assert.equal(begun.fresh, true);
                yield* sql`INSERT INTO producer_callback (request) VALUES (${request})`;
                // Callback committed, but producer confirmation has not even started.
            } else {
                assert.equal(begun.fresh, false);
                assert.equal(begun.attempt.incarnation === producer.runtime.incarnation, false);
                if (role === 'reconcile') {
                    assert.equal(begun.status, 'unresolved');
                    assert.equal((yield* Effect.either(producer.confirm(request)))._tag, 'Left');
                } else assert.equal(begun.status, 'committed');
                assert.equal(yield* producer.reconcile(request), 'committed');
            }
            process.send({ role, incarnation: producer.runtime.incarnation, original: begun.attempt.incarnation });
            yield* Deferred.await(yield* Deferred.make());
        }
    ).pipe(Effect.provideService(HookProducerPolicy, policy));
    await run(task);
} else {
    const children = [];
    /**
     * Terminate a forked worker process with SIGKILL and wait until it exits.
     *
     * @param {object} child - Child process handle spawned by `launch`.
     * @returns {Promise<void>} Resolves once the worker process has terminated.
     */
    const stop = (child) =>
        new Promise(
            /**
             * Register the exit listener and send SIGKILL unless the worker already exited.
             *
             * @param {Function} resolve - Promise fulfillment callback invoked after exit.
             * @returns {void} Returns early when the child is already stopped.
             */
            (resolve) => {
                if (child.exitCode !== null || child.signalCode !== null) return resolve();
                child.once('exit', resolve);
                child.kill('SIGKILL');
            }
        );
    /**
     * Fork a worker process for a named recovery phase and wait for its IPC barrier message.
     *
     * @param {string} phase - Worker role argument (`callback`, `reconcile`, or `retry`).
     * @param {string} database - Shared SQLite file path or Postgres URL for the proof run.
     * @returns {Promise<object>} Resolves with the child process handle and its barrier payload.
     */
    const launch = (phase, database) =>
        new Promise(
            /**
             * Spawn the worker process and wire timeout, stderr, exit, and IPC handlers.
             *
             * @param {Function} resolve - Fulfillment callback receiving `{ child, message }`.
             * @param {Function} reject - Rejection callback invoked on spawn error, timeout, or early exit.
             */
            (resolve, reject) => {
                const child = fork(fileURLToPath(import.meta.url), [phase, dialect, database], {
                    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
                });
                children.push(child);
                let stderr = '';
                child.stderr.on(
                    'data',
                    /**
                     * Buffer stderr chunks so premature worker exits report diagnostics.
                     *
                     * @param {string | Buffer} chunk - Incoming stderr bytes from the worker.
                     */
                    (chunk) => {
                        stderr += chunk;
                    }
                );
                const timer = setTimeout(
                    /**
                     * Reject the launch promise when the worker fails to reach its barrier in time.
                     *
                     * @returns {void} Invokes `reject` with a timeout error.
                     */
                    () => reject(new Error(`Producer worker ${phase} timed out`)),
                    15000
                );
                child.once(
                    'error',
                    /**
                     * Cancel the launch timer and reject when Node reports a child process error.
                     *
                     * @param {Error} error - Process spawn or IPC error emitted by the child.
                     */
                    (error) => {
                        clearTimeout(timer);
                        reject(error);
                    }
                );
                child.once(
                    'exit',
                    /**
                     * Cancel the launch timer and fail when the worker exits before posting its barrier message.
                     *
                     * @param {number | null} code - Exit status code, or null if terminated by signal.
                     * @param {string | null} signal - Terminating signal name, or null if exited normally.
                     */
                    (code, signal) => {
                        clearTimeout(timer);
                        reject(new Error(`Producer worker exited before barrier: ${code}/${signal}: ${stderr}`));
                    }
                );
                child.once(
                    'message',
                    /**
                     * Cancel the launch timer and resolve with the worker handle and IPC message.
                     *
                     * @param {object} message - Incarnation payload reported by the worker at its barrier.
                     */
                    (message) => {
                        clearTimeout(timer);
                        resolve({ child, message });
                    }
                );
            }
        );
    try {
        const directory = await run(
            Effect.acquireRelease(
                Effect.sync(
                    /**
                     * Create a disposable temporary directory for the SQLite fixture database.
                     *
                     * @returns {string} Absolute path to the newly created temporary directory.
                     */
                    () => mkdtempSync(join(tmpdir(), 'producer-process-'))
                ),
                /**
                 * Register cleanup that recursively removes the temporary SQLite directory on scope close.
                 *
                 * @param {string} path - Temporary directory path acquired for the proof run.
                 * @returns {object} Synchronous Effect that deletes the directory tree.
                 */
                (path) =>
                    Effect.sync(
                        /**
                         * Delete the temporary fixture directory and all files inside it.
                         *
                         * @returns {void} Removes the directory recursively without throwing if already absent.
                         */
                        () => rmSync(path, { recursive: true, force: true })
                    )
            )
        );
        let database = join(directory, 'producer.sqlite');
        if (dialect === 'postgres') {
            const url = checked(
                process.env.STORAGE_TEST_POSTGRES_URL ?? 'postgres://postgres@127.0.0.1:5432/eventiva_test',
                true
            );
            const admin = Context.get(await run(Layer.build(pg(url.href))), SqlClient.SqlClient);
            const name = `producer_process_${randomUUID().replaceAll('-', '')}`;
            await run(admin`CREATE DATABASE ${admin(name)} TEMPLATE template0`);
            await run(
                Effect.addFinalizer(
                    /**
                     * Drop the ephemeral Postgres database when the proof scope closes.
                     *
                     * @returns {object} Effect executing `DROP DATABASE` for the temporary test database.
                     */
                    () => admin`DROP DATABASE ${admin(name)}`.pipe(Effect.orDie)
                )
            );
            url.pathname = `/${name}`;
            database = url.href;
        }
        const sql = Context.get(await run(connect(database)), SqlClient.SqlClient);
        await run(
            migrate(
                dialect,
                await run(load(fileURLToPath(new URL(`../../../storage/migrations/${dialect}`, import.meta.url))))
            ).pipe(Effect.provideService(SqlClient.SqlClient, sql))
        );
        await run(sql`CREATE TABLE producer_callback (request text PRIMARY KEY)`);
        const feed = Context.get(await run(provide(hookStorage(dialect), sql)), HookChangeFeed);
        const first = await launch('callback', database);
        assert.equal((await run(feed.read(0, 10))).events.length, 0);
        const [unresolved] = await run(
            sql`SELECT state FROM hook_producer_attempt WHERE tenant = ${tenant} AND request = ${request}`
        );
        assert.equal(unresolved.state, 'unresolved');
        await stop(first.child);
        const second = await launch('reconcile', database);
        const committed = await run(feed.read(0, 10));
        assert.equal(committed.cursor, 1);
        assert.equal(committed.events.length, 1);
        assert.equal(committed.events[0].event.resourceId, first.message.incarnation);
        assert.equal(committed.events[0].event.id, request);
        assert.equal(committed.events[0].event.profile, 'restricted');
        assert.equal(committed.events[0].event.operation, 'protected');
        await stop(second.child); // Durable confirmation committed; acknowledgement deliberately lost.
        const third = await launch('retry', database);
        assert.deepEqual(await run(feed.read(0, 10)), committed);
        assert.equal((await run(sql`SELECT request FROM producer_callback`)).length, 1);
        assert.equal((await run(sql`SELECT incarnation FROM hook_runtime WHERE tenant = ${tenant}`)).length, 3);
        assert.equal(
            new Set([first.message.incarnation, second.message.incarnation, third.message.incarnation]).size,
            3
        );
        assert.equal(second.message.original, first.message.incarnation);
        assert.equal(third.message.original, first.message.incarnation);
        assert.equal(
            new Set(
                children.map(
                    /**
                     * Extract the OS process identifier from each forked worker handle.
                     *
                     * @param {object} child - Spawned worker process tracked in `children`.
                     * @returns {number} Numeric process identifier of the worker.
                     */
                    (child) => child.pid
                )
            ).size,
            3
        );
        console.log(
            JSON.stringify({
                event: 'hook-producer-process-passed',
                dialect,
                processes: 3,
                distinctIncarnations: 3,
                unresolvedBeforeReconcile: true,
                callbackExecutions: 1,
                committedFacts: committed.events.length,
                confirmationAcknowledgementLost: true,
                automaticKernelProduction: false,
                productionRelease: false,
            })
        );
    } finally {
        await Promise.all(children.map(stop));
        await run(Scope.close(scope, Exit.void));
    }
}
