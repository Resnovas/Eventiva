/**
 * @file apps/server/tests/module-run-handover.mjs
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
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Effect, Exit, Scope } from 'effect';
import { caller, id, prepare } from './module-run-fixture.mjs';

const run = Effect.runPromise;
const scope = await run(Scope.make());
const fixture = await run(
    prepare.pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.onError(
            /**
             * Close the fixture SQL scope if initial preparation fails.
             *
             * @returns Effect releasing allocated test PostgreSQL databases.
             */
            () => Scope.close(scope, Exit.void)
        )
    )
);
const children = new Set();
const events = [];
let sequence = 0;
/**
 * Poll a reader periodically until its value satisfies the caller predicate or timeout expires.
 *
 * @param read - Asynchronous sampling callback returning the candidate state.
 * @param predicate - Predicate returning true once convergence has occurred.
 * @returns Matched sample returned by `read`.
 */
const until = async (read, predicate) => {
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
        const value = await read();
        if (predicate(value)) return value;
        await delay(100);
    }
    throw new Error('Module run convergence timed out');
};
/**
 * Fork a child module-run worker listening on the requested port and wait until it signals ready.
 *
 * @param port - Cluster RPC port assigned to this runner process.
 * @param options - Extra environment variable overrides passed to the worker process.
 * @returns Spawned Node `ChildProcess` handle once ready.
 */
const launch = async (port, options = {}) => {
    const child = fork(fileURLToPath(new URL('./module-run-process.mjs', import.meta.url)), [], {
        env: {
            ...process.env,
            ...fixture.env,
            ...options,
            EVENTIVA_CLUSTER_PROFILE: JSON.stringify({
                edition: 'community',
                expectedRunners: 1,
                shards: 24,
                port,
                assignmentRefreshMs: 250,
                healthCheckMs: 250,
                lockRefreshMs: 500,
                lockExpiryMs: 2500,
                drainMs: 1000,
            }),
        },
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    children.add(child);
    child.on(
        'message',
        /**
         * Record IPC events emitted by the child worker for barrier coordination.
         *
         * @param event - Message object sent over IPC from the worker.
         * @returns New length of the shared `events` array.
         */
        (event) => events.push({ pid: child.pid, ...event })
    );
    child.once(
        'exit',
        /**
         * Untrack the worker process from `children` upon exit.
         *
         * @returns True if the child process was present in `children`.
         */
        () => children.delete(child)
    );
    await until(
        /**
         * Return the accumulated IPC event stream for readiness polling.
         *
         * @returns Promise resolving to recorded child worker events.
         */
        () => Promise.resolve(events),
        /**
         * Check whether the newly spawned child process has signaled ready.
         *
         * @param all - Recorded worker IPC event entries.
         * @returns True when a ready message matching `child.pid` is present.
         */
        (all) =>
            all.some(
                /**
                 * Match the ready signal belonging to `child`.
                 *
                 * @param event - Single IPC event record from `events`.
                 * @returns Whether `event` is the child's readiness notification.
                 */
                (event) => event.pid === child.pid && event.ready
            )
    );
    return child;
};
/**
 * Send one correlated IPC command request to a child runner and await its reply or exit.
 *
 * @param child - Running child worker process handle.
 * @param command - Worker command identifier to dispatch.
 * @param input - Request argument object passed to the worker handler.
 * @returns Promise resolving to the command response payload.
 */
const request = (child, command, input) =>
    new Promise(
        /**
         * Wire IPC listeners and timeout handling for the correlated request.
         *
         * @param resolve - Promise fulfillment callback accepting the response value.
         * @param reject - Promise rejection callback accepting failure Errors.
         */
        (resolve, reject) => {
            const key = ++sequence;
            /** Detach request-scoped IPC listeners and clear the watchdog timeout. */
            const cleanup = () => {
                clearTimeout(timer);
                child.off('message', message);
                child.off('exit', exit);
            };
            /**
             * Match correlated child IPC replies by sequence key.
             *
             * @param value - Incoming IPC message emitted by `child`.
             */
            const message = (value) => {
                if (value.id !== key) return;
                cleanup();
                if (value.error) reject(new Error(value.error));
                else resolve(value.value);
            };
            /** Reject the in-flight request immediately if the child worker exits unexpectedly. */
            const exit = () => {
                cleanup();
                reject(new Error('Module runner exited during request'));
            };
            const timer = setTimeout(
                /** Reject if the worker does not respond within the 90-second request budget. */
                () => {
                    cleanup();
                    reject(new Error('Module runner response timed out'));
                },
                90000
            );
            child.on('message', message);
            child.once('exit', exit);
            child.send({ id: key, command, request: input });
        }
    );
/**
 * Terminate a child worker process immediately with SIGKILL and wait for exit.
 *
 * @param child - Target child process handle to kill.
 * @returns Promise resolving once the process emits `exit`.
 */
const stop = (child) =>
    new Promise(
        /**
         * Resolve when the killed worker emits `exit`.
         *
         * @param resolve - Promise callback notified on child termination.
         */
        (resolve) => {
            child.once('exit', resolve);
            child.kill('SIGKILL');
        }
    );
/**
 * Construct a two-step `module-v1` agent run specification from an integer fixture seed.
 *
 * @param n - Base integer used to derive unique run and step record identifiers.
 * @returns Module-pinned `AgentRunInput` payload with two chained action steps.
 */
const input = (n) => ({
    caller: caller(),
    runId: id(n),
    definition: 'module-v1',
    steps: [
        {
            _tag: 'Action',
            action: 'fixture.pinned',
            entityKey: `module:${n}:1`,
            input: { _tag: 'Literal', value: { id: id(n + 1), value: 13 } },
        },
        { _tag: 'Action', action: 'fixture.pinned', entityKey: `module:${n}:2`, input: { _tag: 'Previous' } },
    ],
});
/**
 * Read the current owner and epoch columns for `runId` from tenant A SQL storage.
 *
 * @param runId - Logical run identifier queried in `module_run_owner`.
 * @returns Promise resolving to the owner/epoch row if present.
 */
const owner = async (runId) =>
    (await run(fixture.sql.a`SELECT owner, epoch FROM module_run_owner WHERE run_id = ${runId}`))[0];
/**
 * Set the test barrier gate in compute SQL controlling step-2 pause behavior for `runId`.
 *
 * @param runId - Logical run identifier gated at step 2.
 * @param enabled - Whether step 2 pauses at the test barrier.
 * @returns Promise resolving when the upsert completes.
 */
const gate = (runId, enabled) =>
    run(
        fixture.sql
            .c`INSERT INTO fixture_run_gate VALUES (${runId}, 2, ${enabled}) ON CONFLICT (run_id) DO UPDATE SET enabled = ${enabled}`
    );

try {
    let a = await launch(34671);
    const accepted = input(9100);
    await gate(accepted.runId, true);
    await request(a, 'start', accepted);
    await until(
        /**
         * Read accumulated IPC events to detect the mid-run step barrier.
         *
         * @returns Promise resolving to the shared `events` array.
         */
        () => Promise.resolve(events),
        /**
         * Wait until runner `a` signals `module-between` for `accepted.runId`.
         *
         * @param all - Recorded worker IPC event stream.
         * @returns True once the target barrier event has arrived.
         */
        (all) =>
            all.some(
                /**
                 * Match the expected `module-between` barrier for the active run.
                 *
                 * @param event - Recorded IPC message entry.
                 * @returns Whether `event` marks the expected mid-run barrier.
                 */
                (event) => event.barrier === 'module-between' && event.runId === accepted.runId
            )
    );
    const firstOwner = await owner(accepted.runId);
    assert.equal(Number(firstOwner.epoch), 1);
    const snapshot = (
        await run(fixture.sql.a`SELECT snapshot FROM module_run_snapshot WHERE run_id = ${accepted.runId}`)
    )[0].snapshot;
    assert.equal((await run(fixture.sql.a`SELECT * FROM action_commit WHERE result IS NOT NULL`)).length, 1);
    const originalPid = a.pid;
    await stop(a);
    // A completely separate process has a newer default but retains the old executable and provider configuration.
    const b = await launch(34672, { MODULE_RUN_NEW_DEFAULT: 'true' });
    await until(
        /**
         * Poll persisted ownership row in tenant A SQL for failover takeover.
         *
         * @returns Promise resolving to the current owner and epoch row.
         */
        () => owner(accepted.runId),
        /**
         * Wait until runner `b` advances the ownership epoch past 1.
         *
         * @param row - Ownership row fetched from `module_run_owner`.
         * @returns True once `row.epoch` exceeds 1.
         */
        (row) => Number(row?.epoch) > 1
    );
    await gate(accepted.runId, false);
    const reference = { caller: caller(), runId: accepted.runId };
    const result = await until(
        /**
         * Poll run completion status from runner `b`.
         *
         * @returns Promise resolving to the workflow status snapshot.
         */
        () => request(b, 'poll', reference),
        /**
         * Wait until the run leaves the `'pending'` state.
         *
         * @param value - Polled workflow status object.
         * @returns True once the workflow has succeeded or failed.
         */
        (value) => value.state !== 'pending'
    );
    assert.deepEqual(result, { state: 'succeeded', output: { id: id(9103), value: 121 } });
    assert.equal(
        (await run(fixture.sql.a`SELECT snapshot FROM module_run_snapshot WHERE run_id = ${accepted.runId}`))[0]
            .snapshot,
        snapshot
    );
    const entries = await run(fixture.sql.c`SELECT * FROM module_entry ORDER BY value`);
    assert.deepEqual(
        entries.map(
            /**
             * Project executed step entries to PID, version and input value tuples.
             *
             * @param entry - Recorded row from `module_entry`.
             * @returns Three-element assertion tuple `[pid, version, value]`.
             */
            (entry) => [entry.pid, entry.version, entry.value]
        ),
        [
            [originalPid, '1.0.0', 13],
            [b.pid, '1.0.0', 40],
        ]
    );
    assert.equal((await run(fixture.sql.a`SELECT * FROM transition_history`)).length, 2);
    assert.equal((await run(fixture.sql.a`SELECT * FROM command_outbox`)).length, 2);
    assert.equal((await run(fixture.sql.a`SELECT * FROM action_commit WHERE result IS NOT NULL`)).length, 2);
    assert.equal((await run(fixture.sql.a`SELECT * FROM agent_output_event`)).length, 2);
    await request(b, 'start', accepted);
    await assert.rejects(
        request(b, 'start', {
            ...accepted,
            steps: [{ ...accepted.steps[0], input: { _tag: 'Literal', value: { id: id(9101), value: 17 } } }],
        })
    );
    assert.equal((await run(fixture.sql.c`SELECT * FROM module_entry`)).length, 2);
    console.log(
        JSON.stringify({
            event: 'exact-old-artifact-recovered-under-new-default',
            pids: [originalPid, b.pid],
            output: result.output,
            epoch: Number((await owner(accepted.runId)).epoch),
        })
    );

    // Both processes remain alive for explicit tenant transfer; no membership-change fence is presumed.
    a = await launch(34671, { MODULE_RUN_NEW_DEFAULT: 'true' });
    const retained = await owner(accepted.runId);
    const oldFence = {
        tenant: caller().tenant,
        runId: accepted.runId,
        owner: retained.owner,
        epoch: Number(retained.epoch),
    };
    const current = await request(a, 'claim', {
        runId: accepted.runId,
        epoch: oldFence.epoch,
        owner: `explicit:${a.pid}`,
    });
    const invocation = {
        caller: caller(),
        entityKey: accepted.steps[0].entityKey,
        action: 'fixture.pinned',
        input: accepted.steps[0].input.value,
        intent: { idempotencyKey: `${accepted.runId}:1` },
        fence: current,
    };
    assert.equal((await request(a, 'stale', invocation)).output.value, 40);
    // Prime the persisted transport reply, then transfer again. An identical transport request must now fail too.
    const latest = await request(b, 'claim', {
        runId: accepted.runId,
        epoch: current.epoch,
        owner: `explicit:${b.pid}`,
    });
    await assert.rejects(request(a, 'stale', invocation), /stale-attempt/);
    await assert.rejects(
        request(a, 'stale', { ...invocation, entityKey: 'fresh-mailbox', fence: oldFence }),
        /stale-attempt/
    );
    await assert.rejects(
        request(a, 'output', {
            event: { runId: accepted.runId, eventId: 'stale-output', payload: { _tag: 'StepCompleted', stepIndex: 3 } },
            fence: current,
        })
    );
    assert.equal((await request(b, 'stale', { ...invocation, fence: latest })).output.value, 40);
    assert.equal((await run(fixture.sql.a`SELECT * FROM action_commit WHERE result IS NOT NULL`)).length, 2);
    assert.equal((await run(fixture.sql.c`SELECT * FROM module_entry`)).length, 2);
    console.log(
        JSON.stringify({
            event: 'live-independent-old-owner-and-cached-transport-fenced',
            pids: [a.pid, b.pid],
            epoch: latest.epoch,
        })
    );
    await Promise.all([...children].map(stop));
    for (const [index, missing] of [
        'MODULE_RUN_MISSING',
        'MODULE_RUN_PROVIDER_MISMATCH',
        'MODULE_RUN_SCHEMA_MISMATCH',
    ].entries()) {
        const before = await launch(34671);
        const candidate = input(9200 + index * 100);
        await gate(candidate.runId, true);
        await request(before, 'start', candidate);
        await until(
            /**
             * Read accumulated worker events while waiting for the failure scenario barrier.
             *
             * @returns Promise resolving to recorded child worker IPC events.
             */
            () => Promise.resolve(events),
            /**
             * Wait until `before` reaches the `module-between` barrier for `candidate.runId`.
             *
             * @param all - Recorded worker IPC event stream.
             * @returns True once the candidate's barrier event is present.
             */
            (all) =>
                all.some(
                    /**
                     * Match `module-between` notifications for `candidate.runId`.
                     *
                     * @param event - Recorded IPC message entry.
                     * @returns Whether `event` marks the candidate's mid-run barrier.
                     */
                    (event) => event.barrier === 'module-between' && event.runId === candidate.runId
                )
        );
        const rawCount = (await run(fixture.sql.c`SELECT * FROM module_entry`)).length;
        const pinned = (
            await run(fixture.sql.a`SELECT snapshot FROM module_run_snapshot WHERE run_id = ${candidate.runId}`)
        )[0].snapshot;
        await stop(before);
        const after = await launch(34672, { MODULE_RUN_NEW_DEFAULT: 'true', [missing]: 'true' });
        const refused = await until(
            /**
             * Poll recovery status on the restarted runner lacking the retained artifact.
             *
             * @returns Promise resolving to the workflow status snapshot.
             */
            () => request(after, 'poll', { caller: caller(), runId: candidate.runId }),
            /**
             * Wait until recovery refusal resolves out of `'pending'`.
             *
             * @param value - Polled workflow status object.
             * @returns True once the run reaches a terminal state.
             */
            (value) => value.state !== 'pending'
        );
        assert.deepEqual(refused, { state: 'failed' });
        await assert.rejects(request(after, 'start', candidate), /recovery-required/);
        assert.equal(Number((await owner(candidate.runId)).epoch), 1);
        assert.equal((await run(fixture.sql.c`SELECT * FROM module_entry`)).length, rawCount);
        assert.equal(
            (await run(fixture.sql.a`SELECT snapshot FROM module_run_snapshot WHERE run_id = ${candidate.runId}`))[0]
                .snapshot,
            pinned
        );
        console.log(
            JSON.stringify({
                event: 'restart-recovery-required-no-repin',
                reason: missing,
                pids: [before.pid, after.pid],
                epoch: 1,
            })
        );
        await stop(after);
    }
    console.log(JSON.stringify({ event: 'module-run-conformance-passed' }));
} finally {
    await Promise.all([...children].map(stop));
    await run(Scope.close(scope, Exit.void));
}
