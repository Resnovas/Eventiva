/**
 * @file apps/server/tests/two-runners.mjs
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
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Effect, Exit, Scope } from 'effect';
import { caller, id, prepare } from './sql-fixture.mjs';

// A real process/IPC harness, not actors or two layers in the parent VM.
// Intentionally not a passing CI placeholder: no bootstrap is a hard failure.
const bootstrap = fileURLToPath(new URL('./sql-fixture.mjs', import.meta.url));
await access(resolve(bootstrap));
const children = new Set();
const events = [];
let sequence = 0;
const scope = await Effect.runPromise(Scope.make());
const fixture = await Effect.runPromise(
    prepare.pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.onError(
            /**
             * Close the fixture setup scope when preparation fails.
             *
             * @returns Effect closing the shared test resource scope.
             */
            () => Scope.close(scope, Exit.void)
        )
    )
);
const run = Effect.runPromise;

/**
 * Fork a clustered runner child process and wait until it signals readiness.
 *
 * @param port - TCP port bound by the spawned cluster runner.
 * @param edition - Cluster deployment profile edition passed to the child runner.
 * @returns Promise resolving with the ready Node child process handle.
 */
const launch = (port, edition = 'cloud') => {
    const child = fork(fileURLToPath(new URL('./runner-process.mjs', import.meta.url)), [resolve(bootstrap)], {
        env: {
            ...process.env,
            ...fixture.env,
            EVENTIVA_CLUSTER_PROFILE: JSON.stringify({
                edition,
                expectedRunners: edition === 'cloud' ? 2 : 1,
                shards: 24,
                port,
                assignmentRefreshMs: 250,
                healthCheckMs: 250,
                lockRefreshMs: 1000,
                lockExpiryMs: 4000,
                drainMs: 2000,
            }),
        },
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    children.add(child);
    child.on(
        'message',
        /**
         * Record emitted barrier telemetry events from the child runner over IPC.
         *
         * @param event - IPC payload sent by the child process.
         */
        (event) => {
            if (event?.barrier) events.push(event);
        }
    );
    child.once(
        'exit',
        /**
         * Remove the exited runner process from the tracked children set.
         *
         * @returns Whether the child handle was removed from the active set.
         */
        () => children.delete(child)
    );
    return new Promise(
        /**
         * Wait for the ready IPC signal or fail fast if startup times out or crashes.
         *
         * @param resolveReady - Callback invoked once the runner signals readiness.
         * @param reject - Callback invoked on startup failure or timeout.
         */
        (resolveReady, reject) => {
            const timer = setTimeout(
                /**
                 * Tear down startup listeners and reject after the readiness deadline expires.
                 */
                () => {
                    cleanup();
                    reject(new Error('Runner startup timed out'));
                },
                30000
            );
            /**
             * Clear startup timeout and detach one-time readiness listeners.
             */
            const cleanup = () => {
                clearTimeout(timer);
                child.off('message', message);
                child.off('exit', exit);
                child.off('error', error);
            };
            /**
             * Resolve when the child emits its readiness message.
             *
             * @param value - Incoming IPC message from the child runner.
             */
            const message = (value) => {
                if (value?.ready) {
                    cleanup();
                    resolveReady(child);
                }
            };
            /**
             * Reject if the runner exits before signaling readiness.
             *
             * @param code - Process exit code if terminated normally.
             * @param signal - POSIX termination signal name if killed.
             */
            const exit = (code, signal) => {
                cleanup();
                reject(new Error(`Runner exited before ready: ${code}/${signal}`));
            };
            /**
             * Reject startup if the child process emits a spawn or IPC error.
             *
             * @param cause - Error emitted by the child process handle.
             */
            const error = (cause) => {
                cleanup();
                reject(cause);
            };
            child.on('message', message);
            child.once('exit', exit);
            child.once('error', error);
        }
    );
};

/**
 * Send one correlated IPC command to a child runner and await its reply.
 *
 * @param child - Running child process handle receiving the command.
 * @param command - Command payload object dispatched over IPC.
 * @returns Promise resolving with the command result or rejecting on runner error/exit.
 */
const request = (child, command) =>
    new Promise(
        /**
         * Register correlated message/exit handlers and dispatch the IPC command.
         *
         * @param resolveReply - Callback invoked with the matching response value.
         * @param reject - Callback invoked on IPC timeout, process exit, or command error.
         */
        (resolveReply, reject) => {
            const id = ++sequence;
            /**
             * Clear the response timer and detach IPC listeners once settled.
             */
            const cleanup = () => {
                clearTimeout(timer);
                child.off('message', message);
                child.off('exit', exit);
            };
            const timer = setTimeout(
                /**
                 * Fail the pending IPC request if the runner does not answer before the deadline.
                 */
                () => {
                    cleanup();
                    reject(new Error('Runner response timed out'));
                },
                90000
            );
            /**
             * Resolve or reject once the child sends a response with the matching request ID.
             *
             * @param value - Incoming IPC response message from the child runner.
             */
            const message = (value) => {
                if (value?.id !== id) return;
                cleanup();
                if (value.error) reject(new Error(value.error));
                else resolveReply(value.value);
            };
            /**
             * Reject the pending command if the target runner exits mid-request.
             */
            const exit = () => {
                cleanup();
                reject(new Error('Runner exited during request'));
            };
            child.on('message', message);
            child.once('exit', exit);
            child.send(
                { id, ...command },
                /**
                 * Reject immediately if writing the IPC frame to the child process fails.
                 *
                 * @param error - Optional IPC send error from Node.js child_process.
                 */
                (error) => {
                    if (error) {
                        cleanup();
                        reject(error);
                    }
                }
            );
        }
    );

/**
 * Poll an asynchronous reader every 200ms until the predicate returns true.
 *
 * @param read - Asynchronous function sampling current test state.
 * @param predicate - Condition evaluating whether the sampled state satisfies expectations.
 * @returns Promise resolving to the first sampled value matching the predicate.
 */
const until = async (read, predicate) => {
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
        const value = await read();
        if (predicate(value)) return value;
        await delay(200);
    }
    throw new Error('Shard convergence deadline exceeded');
};
/**
 * Send a signal to a runner process and wait until it exits or reject on timeout.
 *
 * @param child - Runner child process handle to terminate.
 * @param signal - Termination signal delivered to the child process.
 * @returns Promise settling once the process has exited.
 */
const stop = (child, signal) =>
    new Promise(
        /**
         * Wait for the runner exit event after sending the termination signal.
         *
         * @param resolveExit - Callback invoked once the child process exits.
         * @param reject - Callback invoked if termination does not finish within the timeout.
         */
        (resolveExit, reject) => {
            if (child.exitCode !== null || child.signalCode !== null) {
                resolveExit();
                return;
            }
            const timer = setTimeout(
                /**
                 * Fail shutdown if the runner remains alive past the termination deadline.
                 */
                () => {
                    child.off('exit', exit);
                    reject(new Error(`${signal} exit timed out`));
                },
                30000
            );
            /**
             * Clear the shutdown timer, untrack the process, and resolve shutdown.
             */
            const exit = () => {
                clearTimeout(timer);
                children.delete(child);
                resolveExit();
            };
            child.once('exit', exit);
            child.kill(signal);
        }
    );
/**
 * Fetch live cluster status snapshots from all supplied runner processes.
 *
 * @param runners - Runner child process handles to query in parallel.
 * @returns Promise resolving with the ordered array of runner status snapshots.
 */
const snapshots = (...runners) =>
    Promise.all(
        runners.map(
            /**
             * Request current cluster status from a single runner child process.
             *
             * @param runner - Target runner child process handle.
             * @returns Promise resolving with the runner's status payload.
             */
            (runner) => request(runner, { command: 'status' })
        )
    );
/**
 * Verify two runners form a healthy disjoint partition covering all 24 shards.
 *
 * @param states - Status snapshot pair returned by both cluster runners.
 * @returns True when both runners are healthy with disjoint non-empty shards summing to 24.
 */
const distributed = (states) =>
    states.every(
        /**
         * Confirm healthy two-runner cluster membership with non-empty shard ownership.
         *
         * @param s - Runner status snapshot under check.
         * @returns True when the runner reports healthy status with shards assigned.
         */
        (s) => s.status === 'healthy' && s.healthyRunners === 2 && s.ownedShards.length > 0
    ) &&
    states[0].ownedShards.every(
        /**
         * Confirm no shard owned by the first runner also belongs to the second runner.
         *
         * @param id - Shard identifier held by the first runner.
         * @returns True when the second runner does not own the shard.
         */
        (id) => !states[1].ownedShards.includes(id)
    ) &&
    states[0].ownedShards.length + states[1].ownedShards.length === 24;

try {
    const pending = launch(34561);
    await until(
        /**
         * Return the current buffer of captured IPC barrier events.
         *
         * @returns Promise resolving with the accumulated child barrier events.
         */
        () => Promise.resolve(events),
        /**
         * Check whether the first runner reached the registration startup barrier.
         *
         * @param values - Collected IPC barrier events emitted by runners.
         * @returns True once a registration barrier event is present.
         */
        (values) =>
            values.some(
                /**
                 * Match the registration barrier tag on a captured IPC event.
                 *
                 * @param event - Captured runner IPC event payload.
                 * @returns True when the event represents the registration barrier.
                 */
                (event) => event.barrier === 'registration'
            )
    );
    assert.equal((await run(fixture.sql.c`SELECT * FROM cluster_runners`)).length, 0);
    assert.equal((await run(fixture.sql.c`SELECT * FROM cluster_locks`)).length, 0);
    await delay(350);
    assert.equal((await run(fixture.sql.c`SELECT * FROM cluster_runners`)).length, 0);
    await run(fixture.set('registration', false));
    let a = await pending;
    let b = await launch(34562);
    assert.notEqual(a.pid, b.pid);
    assert.notEqual(a.pid, process.pid);
    const distribution = await until(
        /**
         * Poll current snapshots from both launched cluster runners.
         *
         * @returns Promise resolving with runner status snapshots.
         */
        () => snapshots(a, b),
        distributed
    );
    console.log(JSON.stringify({ event: 'distribution', pids: [a.pid, b.pid], states: distribution }));
    console.log(JSON.stringify({ event: 'registration-barrier-passed' }));
    let record = 100;
    let lastWorkflow;
    let lastAgent;
    /**
     * Build a deterministic fixture action invocation request for one tenant.
     *
     * @param n - Sequence integer generating distinct record IDs, values and idempotency keys.
     * @param tenant - Synthetic tenant index selecting the caller identity.
     * @returns Wire action invocation payload accepted by cluster runners.
     */
    const invocation = (n, tenant = 1) => ({
        caller: caller(tenant),
        entityKey: `order:${n}`,
        action: 'fixture.change',
        input: { id: id(n), value: n + 7 },
        intent: { idempotencyKey: `business:${n}` },
    });
    /**
     * Assert that one action execution persisted matching state, history, outbox and audit records in PostgreSQL.
     *
     * @param request - Original invocation payload asserted against database tables.
     * @param cell - Target fixture database cell key.
     * @returns Promise settling once all durable SQL assertions pass.
     */
    const verifyCommitted = async (request, cell = 'a') => {
        const sql = fixture.sql[cell];
        const recordId = request.input.id;
        const rows = await run(sql`SELECT state, version, payload FROM operational_record WHERE id = ${recordId}`);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].state, 'confirmed');
        assert.equal(Number(rows[0].version), 1);
        assert.deepEqual(JSON.parse(rows[0].payload), { value: request.input.value });
        assert.equal((await run(sql`SELECT * FROM transition_history WHERE record_id = ${recordId}`)).length, 1);
        assert.equal((await run(sql`SELECT * FROM command_outbox WHERE id = ${recordId}`)).length, 1);
        const commits = (await run(sql`SELECT key, result FROM action_commit WHERE result IS NOT NULL`))
            .filter(
                /**
                 * Select commit rows matching the invocation's business idempotency key.
                 *
                 * @param root0 - Action commit row containing serialized key and result JSON.
                 * @param root0.key - Serialized compound idempotency key string.
                 * @returns True when the row key ends with the requested business idempotency key.
                 */
                ({ key }) => JSON.parse(JSON.parse(key).at(-1)).at(-1) === request.intent.idempotencyKey
            )
            .map(
                /**
                 * Decode persisted JSON commit envelopes into result objects.
                 *
                 * @param root0 - Action commit row containing the serialized result field.
                 * @param root0.result - Serialized commit result JSON string.
                 * @returns Parsed commit result record containing output and receipt.
                 */
                ({ result }) => JSON.parse(result)
            )
            .filter(
                /**
                 * Confirm the persisted output matches the submitted value and tenant.
                 *
                 * @param root0 - Parsed commit result object.
                 * @param root0.output - Action execution output payload.
                 * @returns True when output value and tenant match the submitted invocation.
                 */
                ({ output }) => output.value === request.input.value && output.tenant === request.caller.tenant
            );
        assert.equal(commits.length, 1);
        const receipt = commits[0].receipt;
        assert.equal(receipt.outcome, 'succeeded');
        assert.deepEqual(receipt.caller, request.caller);
        assert.equal(
            (await run(sql`SELECT * FROM action_receipt WHERE receipt::jsonb = ${JSON.stringify(receipt)}::jsonb`))
                .length,
            1
        );
    };
    /**
     * Wait for a child runner to emit a named barrier IPC event matching the target record ID.
     *
     * @param barrier - Barrier identifier expected on the runner IPC event.
     * @param request - Invocation payload supplying the target record ID.
     * @param failure - Optional callback returning an observed in-flight failure to abort polling.
     * @returns Promise resolving to the matching barrier event payload.
     */
    const eventFor = (
        barrier,
        request,
        /**
         * Default no-failure probe used when no concurrent rejection is tracked.
         *
         * @returns Always undefined when no failure callback was supplied.
         */
        failure = () => undefined
    ) =>
        until(
            /**
             * Abort on observed failure or resolve the current barrier event list.
             *
             * @returns Promise resolving with captured runner barrier events.
             */
            () => {
                assert.ifError(failure());
                return Promise.resolve(events);
            },
            /**
             * Check whether any captured event matches the expected barrier and record identifier.
             *
             * @param values - Collected IPC barrier events.
             * @returns True when a matching barrier event has arrived.
             */
            (values) =>
                values.some(
                    /**
                     * Match an individual event against the requested barrier and record ID.
                     *
                     * @param event - Captured runner IPC event.
                     * @returns True when barrier name and record ID match.
                     */
                    (event) => event.barrier === barrier && event.recordId === request.input.id
                )
        ).then(
            /**
             * Extract the matched barrier event from the satisfied event collection.
             *
             * @param values - Event array containing the matched barrier entry.
             * @returns Matching barrier event record.
             */
            (values) =>
                values.find(
                    /**
                     * Locate the exact barrier event for the requested record identifier.
                     *
                     * @param event - Captured runner IPC event.
                     * @returns True when barrier name and record ID match.
                     */
                    (event) => event.barrier === barrier && event.recordId === request.input.id
                )
        );
    /**
     * Construct a three-step scripted agent-run request for two-runner tests.
     *
     * @param n - Sequence integer deriving run ID, record ID and action entity key.
     * @param tenant - Synthetic tenant index selecting the caller identity.
     * @returns Valid AgentRun input envelope targeting the scripted definition.
     */
    const agentInput = (n, tenant = 1) => ({
        caller: caller(tenant),
        runId: id(n + 10000),
        definition: 'scripted-v1',
        steps: [
            { _tag: 'Model', input: { _tag: 'Literal', value: { id: id(n), seed: 11 } } },
            { _tag: 'Action', action: 'fixture.change', entityKey: `agent:${n}`, input: { _tag: 'Previous' } },
            { _tag: 'Model', input: { _tag: 'Previous' } },
        ],
    });
    /**
     * Wait until an agent-run reaches the inter-step barrier on an optional runner PID.
     *
     * @param input - AgentRun request whose run ID is matched in emitted events.
     * @param pid - Optional process identifier restricting which runner emitted the barrier event.
     * @returns Promise resolving with the matched agent-between barrier event.
     */
    const agentEvent = (input, pid) =>
        until(
            /**
             * Return the current captured barrier event buffer.
             *
             * @returns Promise resolving with accumulated runner IPC events.
             */
            () => Promise.resolve(events),
            /**
             * Check whether any captured event reflects the agent-between barrier for the target run.
             *
             * @param values - Collected IPC barrier events.
             * @returns True when the expected agent-between event is present.
             */
            (values) =>
                values.some(
                    /**
                     * Match an individual event against the run ID and optional runner PID.
                     *
                     * @param event - Captured runner IPC event.
                     * @returns True when barrier type, run ID and optional PID match.
                     */
                    (event) =>
                        event.barrier === 'agent-between' &&
                        event.runId === input.runId &&
                        (pid === undefined || event.pid === pid)
                )
        ).then(
            /**
             * Extract the matching agent-between event once polling succeeds.
             *
             * @param values - Satisfied barrier event collection.
             * @returns Matching agent-between barrier event record.
             */
            (values) =>
                values.find(
                    /**
                     * Locate the event matching the target run ID and optional runner PID.
                     *
                     * @param event - Captured runner IPC event.
                     * @returns True when barrier type, run ID and optional PID match.
                     */
                    (event) =>
                        event.barrier === 'agent-between' &&
                        event.runId === input.runId &&
                        (pid === undefined || event.pid === pid)
                )
        );
    /**
     * Enable the database gate pausing execution of a scripted agent run at the specified step.
     *
     * @param input - AgentRun request whose run ID is gated in SQL.
     * @param step - Step index where execution pauses until released.
     * @returns Promise settling once the gate row is inserted.
     */
    const gateAgent = (input, step = 3) =>
        run(fixture.sql.c`INSERT INTO fixture_run_gate VALUES (${input.runId}, ${step}, true)`);
    /**
     * Disable the database execution gate so a paused scripted agent run resumes.
     *
     * @param input - AgentRun request whose run gate row is cleared.
     * @returns Promise settling once the gate row is updated.
     */
    const releaseAgent = (input) =>
        run(fixture.sql.c`UPDATE fixture_run_gate SET enabled = false WHERE run_id = ${input.runId}`);
    /**
     * Query ordered step entry telemetry persisted in PostgreSQL for one scripted agent run.
     *
     * @param input - AgentRun request providing caller tenant and run identifier.
     * @returns Promise resolving with ordered step entry rows.
     */
    const agentEntries = (input) =>
        run(
            fixture.sql
                .c`SELECT step, pid, business_key FROM fixture_agent_entry WHERE tenant = ${input.caller.tenant} AND run_id = ${input.runId} ORDER BY sequence`
        );
    /**
     * Count persisted execution entries across workflow steps 1, 2 and 3.
     *
     * @param entries - Raw database step entry records for one run.
     * @returns Three-element array of invocation counts per workflow step.
     */
    const counts = (entries) =>
        [1, 2, 3].map(
            /**
             * Count entries recorded for a single workflow step index.
             *
             * @param step - One-based workflow step index.
             * @returns Number of database entry rows recorded for that step.
             */
            (step) =>
                entries.filter(
                    /**
                     * Match an entry row belonging to the target workflow step.
                     *
                     * @param entry - Persisted agent entry row.
                     * @returns True when the row step matches the target index.
                     */
                    (entry) => entry.step === step
                ).length
        );
    /**
     * Fetch one cursor-paginated slice of agent output chunks from a cluster runner.
     *
     * @param runner - Target runner child process queried over IPC.
     * @param input - AgentRun request providing caller and run ID.
     * @param after - Exclusive output offset cursor from which subsequent chunks are read.
     * @param limit - Maximum number of output chunks requested per page.
     * @returns Promise resolving with decoded output chunk records.
     */
    const page = (runner, input, after = -1, limit = 2) =>
        request(runner, {
            command: 'agentOutput',
            request: { caller: input.caller, runId: input.runId, after, limit },
        });
    const expectedOutput = [
        { _tag: 'Text', text: 'scripted:1:0' },
        { _tag: 'Text', text: 'scripted:1:1' },
        { _tag: 'StepCompleted', stepIndex: 1 },
        { _tag: 'StepCompleted', stepIndex: 2 },
        { _tag: 'Text', text: 'scripted:3:0' },
        { _tag: 'Text', text: 'scripted:3:1' },
        { _tag: 'StepCompleted', stepIndex: 3 },
    ];
    /**
     * Drain remaining output pages after an optional consumed prefix and verify full stream invariants.
     *
     * @param runner - Target runner child process queried for paginated output chunks.
     * @param input - AgentRun request identifying tenant and run stream.
     * @param consumed - Previously fetched prefix output events retained before failover.
     * @returns Promise resolving with the complete reconstructed output event array.
     */
    const reconstruct = async (runner, input, consumed = []) => {
        const result = [...consumed];
        for (;;) {
            const events = await page(runner, input, result.at(-1)?.offset ?? -1);
            assert.ok(events.length <= 2);
            if (events.length === 0) break;
            result.push(...events);
        }
        assert.deepEqual(
            result.map(
                /**
                 * Extract the zero-based offset from each output event.
                 *
                 * @param root0 - Persisted agent output event record.
                 * @param root0.offset - Monotonic zero-based sequence offset.
                 * @returns Numeric chunk offset.
                 */
                ({ offset }) => offset
            ),
            [0, 1, 2, 3, 4, 5, 6]
        );
        assert.equal(
            new Set(
                result.map(
                    /**
                     * Extract the unique event identifier for deduplication verification.
                     *
                     * @param root0 - Persisted agent output event record.
                     * @param root0.eventId - Unique persisted event identifier.
                     * @returns Event identifier string.
                     */
                    ({ eventId }) => eventId
                )
            ).size,
            7
        );
        assert.deepEqual(
            result.map(
                /**
                 * Project only public payload objects for comparison against expected output.
                 *
                 * @param root0 - Persisted agent output event record.
                 * @param root0.payload - Public output payload object.
                 * @returns Public chunk payload.
                 */
                ({ payload }) => payload
            ),
            expectedOutput
        );
        for (const event of result) {
            assert.equal(event.runId, input.runId);
            assert.equal(event.tenant, input.caller.tenant);
        }
        assert.ok(!JSON.stringify(result).includes('raw-prompt-canary'));
        return result;
    };
    /**
     * Poll an agent run to completion and verify step counts, business side effects and output stream.
     *
     * @param runner - Target runner child process queried over IPC.
     * @param input - AgentRun request under assertion.
     * @param expected - Expected execution counts per workflow step.
     * @returns Promise resolving with the terminal agent run status payload.
     */
    const assertAgent = async (runner, input, expected = [1, 1, 1]) => {
        const result = await until(
            /**
             * Fetch current public agent status from the runner over IPC.
             *
             * @returns Promise resolving with current run status snapshot.
             */
            () => request(runner, { command: 'agentStatus', request: input }),
            /**
             * Stop polling once the agent run leaves the pending state.
             *
             * @param value - Polled run status payload.
             * @returns True when the run status is terminal.
             */
            (value) => value.state !== 'pending'
        );
        assert.deepEqual(result, { state: 'succeeded', output: { answer: 172, tenant: input.caller.tenant } });
        const entries = await agentEntries(input);
        assert.deepEqual(counts(entries), expected);
        assert.deepEqual(
            entries.map(
                /**
                 * Extract recorded workflow step numbers in execution order.
                 *
                 * @param root0 - Persisted step entry record.
                 * @param root0.step - One-based workflow step number.
                 * @returns Step index number.
                 */
                ({ step }) => step
            ),
            expected.flatMap(
                /**
                 * Expand expected execution counts into the corresponding ordered step sequence.
                 *
                 * @param count - Number of entries expected for one step.
                 * @param index - Zero-based step index converted to one-based step numbering.
                 * @returns Array repeating the one-based step index.
                 */
                (count, index) => Array(count).fill(index + 1)
            )
        );
        for (const entry of entries) assert.equal(entry.business_key, `${input.runId}:${entry.step}`);
        await verifyCommitted({
            caller: input.caller,
            input: { id: input.steps[0].input.value.id, value: 34 },
            intent: { idempotencyKey: `${input.runId}:2` },
        });
        await reconstruct(runner, input);
        return result;
    };
    /**
     * Wait for step 2 action completion and verify the durable Cluster Activity reply exists in SQL.
     *
     * @param input - AgentRun request running toward the step 3 barrier.
     * @param executionId - Cluster workflow execution identifier for SQL reply inspection.
     * @returns Promise resolving with the captured agent-between barrier event.
     */
    const checkpoint = async (input, executionId) => {
        const event = await agentEvent(input);
        assert.deepEqual(counts(await agentEntries(input)), [1, 1, 0]);
        // Inspect the actual SQL-backed Activity reply, not just business dedup or an IPC log.
        const replies = await run(
            fixture.sql
                .c`SELECT r.payload FROM cluster_messages m JOIN cluster_replies r ON r.id = m.last_reply_id WHERE m.entity_type = 'Workflow/EventivaAgentRun-v1' AND m.entity_id = ${executionId} AND m.tag = 'activity' AND m.payload::jsonb ->> 'name' = 'step:2:Action'`
        );
        assert.equal(replies.length, 1);
        assert.equal(JSON.parse(replies[0].payload)._tag, 'Success');
        assert.equal(JSON.parse(replies[0].payload).value._tag, 'Complete');
        assert.equal(JSON.parse(replies[0].payload).value.exit._tag, 'Success');
        return event;
    };
    const control = agentInput(++record);
    const controlId = await request(b, { command: 'agentStart', request: control });
    const noFault = await assertAgent(b, control);
    assert.equal(await request(a, { command: 'agentStart', request: control }), controlId);
    assert.deepEqual(counts(await agentEntries(control)), [1, 1, 1]);
    await assert.rejects(
        request(a, {
            command: 'agentStart',
            request: {
                ...control,
                steps: [{ _tag: 'Model', input: { _tag: 'Literal', value: -1 } }],
            },
        }),
        /conflict/
    );
    await assert.rejects(
        request(a, { command: 'agentStatus', request: { ...control, caller: { ...caller(), tenant: id(2) } } }),
        /denied/
    );
    await assert.rejects(request(a, { command: 'agentStatus', request: { ...control, caller: caller(2) } }), /missing/);
    await assert.rejects(
        request(a, {
            command: 'agentStart',
            request: { ...agentInput(++record), steps: [{ _tag: 'Model', input: { _tag: 'Previous' } }] },
        }),
        /invalid/
    );
    await assert.rejects(
        request(a, { command: 'agentStart', request: { ...agentInput(++record), definition: 'module-latest' } })
    );
    await assert.rejects(
        request(a, {
            command: 'agentStart',
            request: { ...agentInput(++record), steps: [{ _tag: 'Action', action: '', input: {} }] },
        })
    );
    // Kill the actual model Activity owner after two committed chunks, before its durable Activity reply.
    const midOutput = agentInput(++record);
    midOutput.steps[0].input.value.prompt = 'raw-prompt-canary';
    await run(fixture.sql.c`INSERT INTO fixture_output_gate VALUES (${midOutput.runId}, true)`);
    const midExecution = await request(b, { command: 'agentStart', request: midOutput });
    /**
     * Poll runner IPC events until the output persistence barrier fires for the mid-output run.
     *
     * @param pid - Optional child process identifier restricting which runner emitted the barrier event.
     * @returns Promise resolving with the matched output-persisted barrier event.
     */
    const outputBarrier = async (pid) =>
        (
            await until(
                /**
                 * Return the accumulated IPC barrier events buffer.
                 *
                 * @returns Promise resolving with captured runner barrier events.
                 */
                () => Promise.resolve(events),
                /**
                 * Check whether any captured event reflects the agent-output-persisted barrier.
                 *
                 * @param values - Collected IPC barrier events.
                 * @returns True when the expected persistence barrier event has arrived.
                 */
                (values) =>
                    values.some(
                        /**
                         * Match an individual event against the mid-output run ID and optional runner PID.
                         *
                         * @param event - Captured runner IPC event.
                         * @returns True when barrier tag, run ID and optional PID match.
                         */
                        (event) =>
                            event.barrier === 'agent-output-persisted' &&
                            event.runId === midOutput.runId &&
                            (pid === undefined || event.pid === pid)
                    )
            )
        ).find(
            /**
             * Locate the exact agent-output-persisted event in the matched collection.
             *
             * @param event - Captured runner IPC event.
             * @returns True when barrier tag, run ID and optional PID match.
             */
            (event) =>
                event.barrier === 'agent-output-persisted' &&
                event.runId === midOutput.runId &&
                (pid === undefined || event.pid === pid)
        );
    const outputPersisted = await outputBarrier();
    const prefix = await page(b, midOutput);
    assert.deepEqual(
        prefix.map(
            /**
             * Extract the numeric chunk offset from each persisted prefix event.
             *
             * @param root0 - Persisted agent output event record.
             * @param root0.offset - Zero-based chunk offset in the stream.
             * @returns Numeric chunk offset.
             */
            ({ offset }) => offset
        ),
        [0, 1]
    );
    assert.deepEqual(
        prefix.map(
            /**
             * Extract public output payload entries from the persisted prefix events.
             *
             * @param root0 - Persisted agent output event record.
             * @param root0.payload - Public output payload object.
             * @returns Public chunk payload.
             */
            ({ payload }) => payload
        ),
        expectedOutput.slice(0, 2)
    );
    const unfinished = await run(fixture.sql
        .c`SELECT r.payload FROM cluster_messages m JOIN cluster_replies r ON r.id = m.last_reply_id
        WHERE m.entity_type = 'Workflow/EventivaAgentRun-v1' AND m.entity_id = ${midExecution} AND m.tag = 'activity' AND m.payload::jsonb ->> 'name' = 'step:1:Model'`);
    assert.equal(
        unfinished.some(
            /**
             * Verify the killed step 1 activity did not record a completed workflow reply yet.
             *
             * @param row - SQL cluster reply row containing serialized payload JSON.
             * @returns True if a serialized reply represents a Complete exit payload.
             */
            (row) => JSON.parse(row.payload).value?._tag === 'Complete'
        ),
        false
    );
    const victim = outputPersisted.pid === a.pid ? a : b;
    const survivor = victim === a ? b : a;
    const replacementPort = victim === a ? 34561 : 34562;
    assert.equal(victim.pid, outputPersisted.pid);
    await stop(victim, 'SIGKILL');
    await until(
        /**
         * Poll health status from the sole surviving cluster runner.
         *
         * @returns Promise resolving with the survivor status snapshot array.
         */
        () => snapshots(survivor),
        /**
         * Confirm the surviving runner holds all 24 shards prior to runner replacement.
         *
         * @param root0 - Single-element snapshot tuple from the survivor runner.
         * @param root0."0" - Survivor runner status snapshot.
         * @returns True when single-runner count equals 1 and all 24 shards are owned.
         */
        ([state]) => state.healthyRunners === 1 && state.ownedShards.length === 24
    );
    await outputBarrier(survivor.pid);
    assert.deepEqual(counts(await agentEntries(midOutput)), [2, 0, 0]);
    assert.deepEqual(await page(survivor, midOutput), prefix);
    assert.deepEqual(await page(survivor, midOutput, 1), []);
    const waitingOutput = request(survivor, {
        command: 'agentOutputPoll',
        request: {
            caller: midOutput.caller,
            runId: midOutput.runId,
            after: 1,
            limit: 2,
        },
    });
    await run(fixture.sql.c`UPDATE fixture_output_gate SET enabled = false WHERE run_id = ${midOutput.runId}`);
    await assertAgent(survivor, midOutput, [2, 1, 1]);
    await reconstruct(survivor, midOutput, [...prefix, ...(await waitingOutput)]);
    console.log(
        JSON.stringify({
            event: 'agent-output-owner-kill-reconnect-passed',
            signal: 'SIGKILL',
            owner: outputPersisted.pid,
            survivor: survivor.pid,
            cursor: 1,
            offsets: [0, 1, 2, 3, 4, 5, 6],
            counts: [2, 1, 1],
            activityReplyBeforeKill: false,
        })
    );
    const outputReplacement = await launch(replacementPort);
    if (victim === a) a = outputReplacement;
    else b = outputReplacement;
    await until(
        /**
         * Poll snapshots from both runners until healthy shard distribution resumes.
         *
         * @returns Promise resolving with current runner status pairs.
         */
        () => snapshots(a, b),
        distributed
    );
    await assert.rejects(page(a, { ...control, caller: { ...caller(), tenant: id(2) } }), /denied/);
    await assert.rejects(page(a, { ...control, caller: caller(2) }), /missing/);
    for (const signal of ['SIGKILL', 'SIGTERM']) {
        const input = agentInput(++record);
        await gateAgent(input);
        const executionId = await request(b, { command: 'agentStart', request: input });
        const between = await checkpoint(input, executionId);
        // The handler remains responsive while its Workflow is busy at the checkpoint.
        assert.deepEqual(await request(b, { command: 'agentStatus', request: input }), { state: 'pending' });
        const victim = between.pid === a.pid ? a : b;
        const survivor = victim === a ? b : a;
        const port = victim === a ? 34561 : 34562;
        assert.equal(victim.pid, between.pid);
        await stop(victim, signal);
        await until(
            /**
             * Poll runner health snapshots until only the survivor remains active.
             *
             * @returns Promise resolving with the survivor status snapshot array.
             */
            () => snapshots(survivor),
            /**
             * Verify degraded single-runner ownership of all 24 shards.
             *
             * @param root0 - Snapshot tuple from the single surviving runner.
             * @param root0."0" - Surviving runner status entry.
             * @returns True when the survivor is degraded with all 24 shards.
             */
            ([s]) => s.status === 'degraded' && s.healthyRunners === 1 && s.ownedShards.length === 24
        );
        // No Start, resume or victim restart: the recovered orchestration must reach the barrier itself.
        await agentEvent(input, survivor.pid);
        assert.deepEqual(counts(await agentEntries(input)), [1, 1, 0]);
        await releaseAgent(input);
        assert.deepEqual(await assertAgent(survivor, input), noFault);
        const entries = await agentEntries(input);
        assert.equal(entries[2].pid, survivor.pid);
        assert.notEqual(entries[2].pid, between.pid);
        lastAgent = input;
        console.log(
            JSON.stringify({
                event:
                    'agent-run resumes after ' +
                    signal +
                    ' between completed steps 2 and 3 without re-executing completed Activities',
                executionId,
                before: [1, 1, 0],
                after: counts(entries),
                owner: between.pid,
                survivor: survivor.pid,
                entries,
            })
        );
        const replacement = await launch(port);
        if (victim === a) a = replacement;
        else b = replacement;
        await until(
            /**
             * Wait until both runners publish healthy distributed shard ownership.
             *
             * @returns Promise resolving with current runner snapshot pairs.
             */
            () => snapshots(a, b),
            distributed
        );
    }
    for (const [gate, closed, open] of [
        ['identity', false, true],
        ['permission', false, true],
        ['approval', true, false],
    ]) {
        const input = agentInput(++record);
        await gateAgent(input, 2);
        await request(b, { command: 'agentStart', request: input });
        await agentEvent(input);
        assert.deepEqual(counts(await agentEntries(input)), [1, 0, 0]);
        await run(fixture.set(gate, closed));
        for (const command of ['agentStatus', 'agentStart', 'agentInterrupt'])
            await assert.rejects(request(a, { command, request: control }), /denied/);
        await assert.rejects(page(a, control), /denied/);
        await releaseAgent(input);
        // Durable failed Workflow result is internal evidence while control access is revoked.
        await until(
            /**
             * Query the durable PostgreSQL cluster reply payload for the gated agent workflow.
             *
             * @returns Promise resolving with serialized cluster reply rows.
             */
            () =>
                run(
                    fixture.sql
                        .c`SELECT r.payload FROM cluster_messages m JOIN cluster_replies r ON r.id = m.last_reply_id WHERE m.entity_type = 'Workflow/EventivaAgentRun-v1' AND m.tag = 'run' AND m.payload::jsonb -> 'accepted' ->> 'runId' = ${input.runId}`
                ),
            /**
             * Confirm at least one persisted workflow reply finished with Complete exit state.
             *
             * @param rows - Matching workflow cluster message reply rows.
             * @returns True when a reply payload contains a Complete exit tag.
             */
            (rows) =>
                rows.some(
                    /**
                     * Decode one persisted workflow reply JSON payload to check completion state.
                     *
                     * @param row - SQL cluster reply row containing serialized payload JSON.
                     * @returns True when the parsed value has the Complete tag.
                     */
                    (row) => JSON.parse(row.payload).value?._tag === 'Complete'
                )
        );
        await run(fixture.set(gate, open));
        assert.deepEqual(await request(a, { command: 'agentStatus', request: input }), { state: 'failed' });
        assert.deepEqual(counts(await agentEntries(input)), [1, 0, 0]);
        assert.equal(
            (await run(fixture.sql.a`SELECT * FROM operational_record WHERE id = ${input.steps[0].input.value.id}`))
                .length,
            0
        );
    }
    const interrupted = agentInput(++record);
    const independent = agentInput(++record);
    assert.deepEqual(independent.caller, interrupted.caller);
    assert.notEqual(independent.runId, interrupted.runId);
    await gateAgent(interrupted, 2);
    await gateAgent(independent, 2);
    const interruptedId = await request(b, { command: 'agentStart', request: interrupted });
    const independentId = await request(a, { command: 'agentStart', request: independent });
    await agentEvent(interrupted);
    await agentEvent(independent);
    /**
     * Fetch persisted interrupt signal messages for both active agent workflow executions.
     *
     * @returns Promise resolving with stored deferred interrupt signal rows.
     */
    const interruptSignals = () =>
        run(
            fixture.sql
                .c`SELECT entity_id, payload FROM cluster_messages WHERE entity_type = 'Workflow/EventivaAgentRun-v1' AND entity_id IN (${interruptedId}, ${independentId}) AND tag = 'deferred' AND payload::jsonb ->> 'name' = 'Workflow/InterruptSignal'`
        );
    // Warm routing and establish healthy membership before timing, never retry a slow measurement.
    assert.ok(distributed(await snapshots(a, b)));
    for (const input of [interrupted, independent]) {
        assert.deepEqual(await request(a, { command: 'agentStatus', request: input }), { state: 'pending' });
        await assert.rejects(
            request(b, {
                command: 'agentInterrupt',
                request: { ...input, caller: { ...input.caller, tenant: id(2) } },
            }),
            /denied/
        );
    }
    assert.deepEqual(await interruptSignals(), []);
    const started = performance.now();
    let deadline;
    let interruptAcknowledgementMs;
    try {
        // Bound the real authorized IPC -> RPC -> persisted signal -> reply, not a local mock.
        await Promise.race([
            request(a, { command: 'agentInterrupt', request: interrupted }),
            new Promise(
                /**
                 * Fail the busy-interrupt acknowledgement race if the 1000ms timer expires first.
                 *
                 * @param _ - Unused resolve callback.
                 * @param reject - Promise rejection callback invoked after 1000ms.
                 */
                (_, reject) => {
                    deadline = setTimeout(
                        /**
                         * Reject the interrupt acknowledgement timer when the deadline elapses.
                         *
                         * @returns Return value from invoking the rejection callback.
                         */
                        () => reject(new Error('Busy Interrupt acknowledgement exceeded 1000 ms')),
                        1000
                    );
                }
            ),
        ]);
        interruptAcknowledgementMs = performance.now() - started;
        assert.ok(interruptAcknowledgementMs < 1000, `Busy Interrupt acknowledged in ${interruptAcknowledgementMs} ms`);
    } finally {
        clearTimeout(deadline);
    }
    // Acknowledgement means signal submission persisted for this exact run, not completed cancellation.
    const signals = await interruptSignals();
    assert.equal(signals.length, 1);
    assert.equal(signals[0].entity_id, interruptedId);
    for (const input of [interrupted, independent]) {
        assert.deepEqual(counts(await agentEntries(input)), [1, 0, 0]);
        assert.deepEqual(await request(b, { command: 'agentStatus', request: input }), { state: 'pending' });
    }
    console.log(
        JSON.stringify({
            event: 'agent-run-busy-control-responsive',
            interruptAcknowledgementMs,
            boundMs: 1000,
            signalExecutionId: interruptedId,
            independentExecutionId: independentId,
            beforeRelease: [1, 0, 0],
            acknowledgement: 'persisted-signal-submission-not-cancellation-completion',
        })
    );
    // The other run in the identical session remains usable and commits its business effect once.
    await releaseAgent(independent);
    await assertAgent(a, independent);
    // Cluster 0.60.5 reads the signal on suspension/failure, not by cancelling busy work.
    await releaseAgent(interrupted);
    assert.deepEqual(await assertAgent(b, interrupted), noFault);
    assert.deepEqual(await request(b, { command: 'agentStatus', request: independent }), noFault);
    assert.deepEqual(counts(await agentEntries(independent)), [1, 1, 1]);
    console.log(
        JSON.stringify({
            event: 'agent-run-busy-control-release-passed',
            state: 'succeeded',
            output: 172,
            signalledCounts: counts(await agentEntries(interrupted)),
            independentCounts: counts(await agentEntries(independent)),
        })
    );
    for (const signal of ['SIGTERM', 'SIGKILL']) {
        const states = await snapshots(a, b);
        let input;
        for (let i = 0; i < 200; i++) {
            input = invocation(++record);
            const shard = await request(b, {
                command: 'shard',
                entityId: JSON.stringify([input.caller.tenant, input.entityKey]),
            });
            if (states[0].ownedShards.includes(shard)) break;
        }
        await run(fixture.set('before', true));
        const inFlight = request(b, { command: 'execute', request: input });
        // Attach immediately so a broken connection cannot become an unhandled rejection.
        let rejected;
        const observed = inFlight.then(
            /**
             * Capture a fulfilled action response without leaving an unhandled promise rejection.
             *
             * @param value - Resolved action execution payload.
             * @returns Tagged object wrapping the resolved response value.
             */
            (value) => ({ value }),
            /**
             * Record and return an in-flight failure while awaiting failover recovery.
             *
             * @param error - Rejection error raised by the interrupted runner request.
             * @returns Tagged object wrapping the caught error.
             */
            (error) => {
                rejected = error;
                return { error };
            }
        );
        const before = await eventFor(
            'before',
            input,
            /**
             * Supply the most recent in-flight failure observed while waiting on the pre-commit barrier.
             *
             * @returns Caught request error or undefined if still running.
             */
            () => rejected
        );
        assert.equal(before.pid, a.pid);
        assert.equal(
            (await run(fixture.sql.a`SELECT * FROM operational_record WHERE id = ${input.input.id}`)).length,
            0
        );
        const start = Date.now();
        await stop(a, signal);
        await run(fixture.set('before', false));
        const [state] = await until(
            /**
             * Poll surviving runner snapshots until failover settles.
             *
             * @returns Promise resolving with the runner status snapshot array.
             */
            () => snapshots(b),
            /**
             * Confirm degraded single-runner ownership of all 24 shards after stopping runner a.
             *
             * @param root0 - Single-element snapshot tuple from surviving runner b.
             * @param root0."0" - Surviving runner status snapshot.
             * @returns True when runner b is degraded and owns all 24 shards.
             */
            ([s]) => s.status === 'degraded' && s.healthyRunners === 1 && s.ownedShards.length === 24
        );
        console.log(JSON.stringify({ event: 'takeover', signal, elapsedMs: Date.now() - start, pid: b.pid, state }));
        const recovered = await observed;
        assert.ifError(recovered.error);
        assert.equal(recovered.value.replayed, false);
        assert.deepEqual(recovered.value.output, { value: input.input.value, tenant: id(1) });
        await verifyCommitted(input);
        a = await launch(34561);
        await until(
            /**
             * Poll runner snapshots until both restarted hosts distribute shards evenly.
             *
             * @returns Promise resolving with both runner status snapshots.
             */
            () => snapshots(a, b),
            distributed
        );

        const workflowInput = invocation(++record);
        await run(fixture.set('after', true));
        const executionId = await request(b, { command: 'workflow', request: workflowInput });
        lastWorkflow = { executionId, request: workflowInput };
        const after = await eventFor('after', workflowInput);
        await verifyCommitted(workflowInput);
        const victim = after.pid === a.pid ? a : b;
        const survivor = victim === a ? b : a;
        const port = victim === a ? 34561 : 34562;
        await stop(victim, signal);
        await run(fixture.set('after', false));
        await until(
            /**
             * Poll snapshot status from the surviving cluster runner during workflow takeover.
             *
             * @returns Promise resolving with the survivor status snapshot array.
             */
            () => snapshots(survivor),
            /**
             * Verify degraded single-runner ownership of all 24 shards after workflow runner termination.
             *
             * @param root0 - Single-element snapshot tuple from the survivor runner.
             * @param root0."0" - Surviving runner status snapshot.
             * @returns True when the survivor is degraded with all 24 shards.
             */
            ([s]) => s.status === 'degraded' && s.healthyRunners === 1 && s.ownedShards.length === 24
        );
        const completed = await until(
            /**
             * Poll serialized cluster workflow execution state on the surviving runner.
             *
             * @returns Promise resolving with the durable workflow status envelope.
             */
            () => request(survivor, { command: 'poll', executionId }),
            /**
             * Stop polling once the resumed workflow execution completes.
             *
             * @param result - Polled workflow status object.
             * @returns True when the execution tag equals Complete.
             */
            (result) => result?._tag === 'Complete'
        );
        assert.equal(completed.exit._tag, 'Success');
        assert.deepEqual(completed.exit.value, { value: workflowInput.input.value, tenant: id(1) });
        await verifyCommitted(workflowInput);
        const replay = await request(survivor, { command: 'execute', request: workflowInput });
        assert.equal(replay.replayed, true);
        const replacement = await launch(port);
        if (victim === a) a = replacement;
        else b = replacement;
        await until(
            /**
             * Poll both runners until cluster shard distribution converges again.
             *
             * @returns Promise resolving with current runner status pairs.
             */
            () => snapshots(a, b),
            distributed
        );
        console.log(JSON.stringify({ event: 'transaction-and-workflow-recovery-passed', signal, executionId }));
    }
    const security = invocation(++record);
    const states = await snapshots(a, b);
    const routed = [];
    for (const state of states) {
        for (let i = 0; i < 200; i++) {
            const candidate = { ...security, entityKey: `race:${state.ownedShards[0]}:${i}` };
            const shard = await request(b, {
                command: 'shard',
                entityId: JSON.stringify([candidate.caller.tenant, candidate.entityKey]),
            });
            if (state.ownedShards.includes(shard)) {
                routed.push(candidate);
                break;
            }
        }
    }
    assert.equal(routed.length, 2);
    // Different entity addresses on different processes cannot rely on a
    // serial mailbox to enforce the business idempotency key.
    const racing = await Promise.all([
        request(b, { command: 'execute', request: routed[0] }),
        request(a, { command: 'execute', request: routed[1] }),
    ]);
    assert.deepEqual(
        racing
            .map(
                /**
                 * Extract the deduplication replay indicator from each racing execution response.
                 *
                 * @param root0 - Racing execution response payload.
                 * @param root0.replayed - Whether the execution hit an existing commit record.
                 * @returns Replay flag boolean.
                 */
                ({ replayed }) => replayed
            )
            .sort(),
        [false, true]
    );
    assert.deepEqual(racing[0].output, racing[1].output);
    const first = racing[0];
    await assert.rejects(
        request(a, { command: 'execute', request: { ...security, input: { ...security.input, value: -1 } } })
    );
    await assert.rejects(
        request(a, { command: 'execute', request: { ...security, caller: { ...security.caller, tenant: id(2) } } })
    );
    await assert.rejects(request(a, { command: 'execute', request: { ...security, action: 'fixture.admin' } }));
    for (const [gate, closed, open] of [
        ['identity', false, true],
        ['permission', false, true],
        ['approval', true, false],
    ]) {
        await run(fixture.set(gate, closed));
        await assert.rejects(request(a, { command: 'execute', request: security }));
        await run(fixture.set(gate, open));
    }
    const other = { ...security, caller: caller(2) };
    const secondTenant = await request(a, { command: 'execute', request: other });
    assert.deepEqual(secondTenant.output, { value: security.input.value, tenant: id(2) });
    await verifyCommitted(security);
    await verifyCommitted(other, 'b');
    const unauditable = invocation(++record);
    await run(fixture.sql.a`ALTER TABLE action_receipt RENAME TO unavailable_receipt`);
    try {
        await assert.rejects(request(a, { command: 'execute', request: unauditable }));
    } finally {
        await run(fixture.sql.a`ALTER TABLE unavailable_receipt RENAME TO action_receipt`);
    }
    assert.equal(
        (await run(fixture.sql.a`SELECT * FROM operational_record WHERE id = ${unauditable.input.id}`)).length,
        0
    );
    console.log(JSON.stringify({ event: 'live-security-tenant-audit-and-replay-invariants-passed' }));

    // An in-flight checkpoint, not only an already-completed run, survives a full edition restart.
    const restartingAgent = agentInput(++record);
    await gateAgent(restartingAgent);
    const restartingId = await request(b, { command: 'agentStart', request: restartingAgent });
    await checkpoint(restartingAgent, restartingId);
    await stop(a, 'SIGTERM');
    await stop(b, 'SIGTERM');
    const community = await launch(34561, 'community');
    const [single] = await until(
        /**
         * Poll single-runner cluster status after downgrading to community mode.
         *
         * @returns Promise resolving with the community runner status array.
         */
        () => snapshots(community),
        /**
         * Confirm healthy single-host ownership across all 24 cluster shards.
         *
         * @param root0 - Single-element snapshot tuple returned by the community runner.
         * @param root0."0" - Community runner status object.
         * @returns True when healthy, single-runner, and holding all 24 shards.
         */
        ([s]) => s.status === 'healthy' && s.healthyRunners === 1 && s.ownedShards.length === 24
    );
    await agentEvent(restartingAgent, community.pid);
    assert.deepEqual(counts(await agentEntries(restartingAgent)), [1, 1, 0]);
    await releaseAgent(restartingAgent);
    await assertAgent(community, restartingAgent);
    await assertAgent(community, lastAgent);
    assert.equal(await request(community, { command: 'agentStart', request: control }), controlId);
    await assert.rejects(
        request(community, {
            command: 'agentStart',
            request: { ...control, steps: [{ _tag: 'Model', input: { _tag: 'Literal', value: 99 } }] },
        }),
        /conflict/
    );
    await assertAgent(community, control);
    console.log(
        JSON.stringify({ event: 'agent-run-negative-controls-and-community-restart-passed', counts: [1, 1, 1] })
    );
    const replay = await request(community, { command: 'execute', request: security });
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.output, first.output);
    await verifyCommitted(security);
    const persisted = await request(community, { command: 'poll', executionId: lastWorkflow.executionId });
    assert.equal(persisted._tag, 'Complete');
    assert.equal(persisted.exit._tag, 'Success');
    assert.deepEqual(persisted.exit.value, { value: lastWorkflow.request.input.value, tenant: id(1) });
    await verifyCommitted(lastWorkflow.request);
    console.log(
        JSON.stringify({
            event: 'single-host-community-and-total-process-restart-passed',
            pid: community.pid,
            state: single,
        })
    );
    console.log(JSON.stringify({ event: 'sql-cluster-conformance-passed' }));
} finally {
    await Promise.all(
        [...children].map(
            /**
             * Force-terminate any surviving child runner processes on fixture exit.
             *
             * @param child - Child runner process handle to stop.
             * @returns Promise settling once the runner process exits.
             */
            (child) => stop(child, 'SIGKILL')
        )
    );
    await run(Scope.close(scope, Exit.void));
}
