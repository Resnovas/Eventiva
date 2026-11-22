/**
 * @file apps/server/tests/sql-fixture.mjs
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

import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SqlClient } from '@effect/sql';
import { ShardGroup } from '@effect/cluster/ClusterSchema';
import * as Workflow from '@effect/workflow/Workflow';
import * as Activity from '@effect/workflow/Activity';
import { define } from '@eventiva/contracts/action';
import { AgentOutputFailure } from '@eventiva/contracts/agent-output';
import { Authorizer } from '@eventiva/contracts/caller';
import { Forbidden } from '@eventiva/contracts/errors';
import { FlagsSafeDefaults } from '@eventiva/contracts/flags';
import { SessionId, SubjectId, TenantId } from '@eventiva/contracts/ids';
import { CurrentTenant, RoutingDenied, Storage } from '@eventiva/contracts/storage';
import { client } from '@eventiva/integrations.sql/postgres';
import { agentOutputLog } from '@eventiva/integrations.sql/agent-output';
import { sqlRouter } from '@eventiva/integrations.sql/router';
import { load, migrate } from '@eventiva/integrations.sql/migrations';
import { implement } from '@eventiva/runtime/action';
import {
    Approvals,
    ExecutionPolicy,
    IdentityResolver,
    InputDigest,
    InvocationDenied,
} from '@eventiva/runtime/invocation';
import { ConfigProvider, Context, Effect, Layer, Schedule, Schema } from 'effect';
import { backend } from '../dist/backend.js';
import { ClusterActions, ClusterInvocation } from '../dist/cluster-actions.js';
import {
    AgentRunAccess,
    AgentRunDenied,
    AgentRunInput,
    AgentRunModel,
    AgentRunReference,
    agentRuns,
    registerAgentRuns,
} from '../dist/agent-run.js';
import { pollAgentOutput, readAgentOutput } from '../dist/agent-output.js';

/**
 * Build a deterministic UUIDv7 test identifier from a numeric ordinal.
 *
 * @since 0.0.1
 * @param n - Small integer suffix distinguishing fixture records and principals.
 * @returns Formatted UUIDv7 identifier ending in `n`.
 * @example
 * const tenantId = id(1);
 */
export const id = (n) => `019b0000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
/**
 * Build a synthetic human `CallerIdentity` bound to distinct subject, session and tenant UUIDs.
 *
 * @since 0.0.1
 * @param n - Tenant/caller ordinal (`1` or `2`); defaults to `1`.
 * @returns Structured human caller identity matching seeded fixture records.
 * @example
 * const primary = caller(1);
 */
export const caller = (n = 1) => ({
    subject: SubjectId.make(id(10 + n)),
    session: SessionId.make(id(20 + n)),
    tenant: TenantId.make(id(n)),
    kind: 'human',
});
/**
 * Construct a pooled PostgreSQL `SqlClient` layer targeting an explicit fixture URL.
 *
 * @param url - Validated loopback PostgreSQL database connection string.
 * @returns Layer providing `SqlClient` configured via map `ConfigProvider`.
 */
const pg = (url) =>
    client.pipe(
        Layer.provide(
            Layer.setConfigProvider(
                ConfigProvider.fromMap(
                    new Map([
                        ['DATABASE_URL', url],
                        ['DATABASE_POOL_SIZE', '8'],
                    ])
                )
            )
        )
    );
/**
 * Build a scoped `SqlClient` context layer from a validated loopback PostgreSQL URL.
 *
 * @param url - Disposable PostgreSQL connection URL.
 * @returns Scoped Effect producing a built context containing `SqlClient`.
 */
const connect = (url) => Layer.build(pg(url));
/**
 * Extract the `SqlClient` service instance from a built connection context.
 *
 * @param context - Context returned by `connect`.
 * @returns Live `SqlClient` handle.
 */
const sqlOf = (context) => Context.get(context, SqlClient.SqlClient);
/**
 * Poll `fixture_control` until the named barrier flag flips to `false`.
 *
 * @param sql - Compute `SqlClient` holding the `fixture_control` coordination table.
 * @param key - Barrier control flag name (`'before'`, `'after'` or `'registration'`).
 * @returns Void Effect resolving once the harness clears the barrier.
 */
const waitOpen = (sql, key) =>
    sql`SELECT enabled FROM fixture_control WHERE key = ${key}`.pipe(
        Effect.repeat({
            schedule: Schedule.spaced('50 millis'),
            /**
             * Wait until the harness clears `key` by setting `enabled` to `false`.
             *
             * @param rows - Query rows returned from `fixture_control`.
             * @returns True once `rows[0]?.enabled` equals `false`.
             */
            until: (rows) => rows[0]?.enabled === false,
        }),
        Effect.asVoid
    );

// Disposable loopback only, independently checked in both parent and child.
/**
 * Parse and validate that a database URL points to localhost and an expected fixture database path.
 *
 * @param value - Candidate PostgreSQL connection string from environment configuration.
 * @param admin - When true, expects `/eventiva_test`; otherwise expects `/cluster_test_<hex>_[cab]`.
 * @returns Parsed `URL` instance when safe for disposable test use.
 */
const checked = (value, admin = false) => {
    const url = new URL(value);
    if (
        !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
        (admin ? url.pathname !== '/eventiva_test' : !/^\/cluster_test_[a-f0-9]+_[cab]$/.test(url.pathname))
    )
        throw new Error('Cluster conformance requires disposable loopback fixture databases');
    return url;
};

/**
 * Create compute and two tenant PostgreSQL databases, apply migrations and seed fixture control tables.
 *
 * @since 0.0.1
 * @example
 * const fixture = yield* prepare;
 */
export const prepare = Effect.gen(
    /** Allocate disposable compute, tenant A and tenant B databases and clean them up on scope close. */ function* () {
        const url = checked(
            process.env.STORAGE_TEST_POSTGRES_URL ?? 'postgres://postgres@127.0.0.1:5432/eventiva_test',
            true
        );
        const admin = sqlOf(yield* connect(url.toString()));
        const suffix = randomUUID().replaceAll('-', '');
        const env = {};
        const connections = {};
        for (const cell of ['c', 'a', 'b']) {
            const database = `cluster_test_${suffix}_${cell}`;
            yield* admin`CREATE DATABASE ${admin(database)} TEMPLATE template0`;
            // FORCE also checks roleless autovacuum workers; signal only sessions owned by this fixture role.
            yield* Effect.addFinalizer(
                /**
                 * Terminate fixture role sessions and drop the disposable database on cleanup.
                 *
                 * @returns Uninterruptible cleanup Effect dropping `database`.
                 */
                () =>
                    admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${database} AND usename = current_user AND pid <> pg_backend_pid()`.pipe(
                        Effect.zipRight(admin`DROP DATABASE ${admin(database)}`),
                        Effect.orDie
                    )
            );
            const target = new URL(url);
            target.pathname = `/${database}`;
            env[`CLUSTER_TEST_${cell.toUpperCase()}_URL`] = target.toString();
            connections[cell] = sqlOf(yield* connect(target.toString()));
            if (cell !== 'c') {
                const files = yield* load(
                    fileURLToPath(new URL('../../../storage/migrations/postgres', import.meta.url))
                );
                yield* migrate('postgres', files).pipe(Effect.provideService(SqlClient.SqlClient, connections[cell]));
            }
        }
        const sql = connections.c;
        yield* sql`CREATE TABLE fixture_control (key text PRIMARY KEY, enabled boolean NOT NULL)`;
        // Append every executor entry independently of the tenant business transaction.
        // No unique business key or ON CONFLICT can conceal repeated Activity execution.
        yield* sql`CREATE TABLE fixture_agent_entry (sequence bigserial PRIMARY KEY, tenant text NOT NULL, run_id text NOT NULL, step integer NOT NULL, pid integer NOT NULL, business_key text NOT NULL)`;
        yield* sql`CREATE TABLE fixture_run_gate (run_id text PRIMARY KEY, step integer NOT NULL, enabled boolean NOT NULL)`;
        yield* sql`CREATE TABLE fixture_output_gate (run_id text PRIMARY KEY, enabled boolean NOT NULL)`;
        for (const [key, enabled] of [
            ['identity', true],
            ['permission', true],
            ['approval', false],
            ['before', false],
            ['after', false],
            ['registration', true],
        ])
            yield* sql`INSERT INTO fixture_control VALUES (${key}, ${enabled})`;
        return {
            env,
            sql: connections,
            /**
             * Update one row in `fixture_control` to arm or clear a multi-process test barrier.
             *
             * @param key - Control toggle key inside `fixture_control`.
             * @param enabled - Boolean toggle value written to compute SQL.
             * @returns Effect resolving once the row update finishes.
             */
            set: (key, enabled) => sql`UPDATE fixture_control SET enabled = ${enabled} WHERE key = ${key}`,
        };
    }
);

/**
 * Durable test workflow executing one clustered `ClusterInvocation` with barrier hooks for failover proof.
 *
 * @since 0.0.1
 * @example
 * const execId = yield* Recovery.execute({ request });
 */
export const Recovery = Workflow.make({
    name: 'FixtureRecovery',
    payload: { request: ClusterInvocation },
    // Includes caller, input and intent. Never a bare business idempotency key.
    /**
     * Derive deterministic workflow idempotency from the serialized invocation envelope.
     *
     * @param root0 - Workflow payload carrying `request`.
     * @param root0.request - `ClusterInvocation` targeted for durable execution.
     * @returns Stable JSON string uniquely identifying this test invocation.
     */
    idempotencyKey: ({ request }) => JSON.stringify(request),
    success: Schema.Unknown,
}).annotate(
    ShardGroup,
    /**
     * Place recovery workflow entities in the shared `'eventiva-actions'` shard group.
     *
     * @returns Target cluster shard group `'eventiva-actions'`.
     */
    () => 'eventiva-actions'
);

// Preserve only the typed failure category over fixture IPC, not inputs or cached output.
/**
 * Convert typed run errors into sanitized Error messages safe for IPC transmission.
 *
 * @param error - Failure emitted by agent-run control or output read endpoints.
 * @returns JavaScript `Error` carrying only the failure tag and optional bounded reason.
 */
const agentFailure = (error) =>
    new Error(error._tag === 'AgentRunDenied' ? `AgentRunDenied:${error.reason}` : error._tag);

/**
 * IPC command handlers dispatched by `runner-process.mjs` during multi-runner failover tests.
 *
 * @since 0.0.1
 * @example
 * const status = yield* commands.poll(executionId);
 */
export const commands = {
    /**
     * Submit a `Recovery` workflow execution discarding its inline completion handle.
     *
     * @param request - `ClusterInvocation` forwarded to `Recovery.execute`.
     * @returns Effect resolving to the started workflow execution ID.
     */
    workflow: (request) => Recovery.execute({ request }, { discard: true }),
    /**
     * Poll completion status of a submitted `Recovery` workflow execution.
     *
     * @param executionId - Execution ID previously returned by `workflow`.
     * @returns Effect resolving to the workflow poll status or result.
     */
    poll: (executionId) => Recovery.poll(executionId),
    /**
     * Read bounded persisted output events via `readAgentOutput`, sanitizing failures over IPC.
     *
     * @param request - `AgentOutputRead` query parameters.
     * @returns Effect resolving to readable output events or sanitized Error.
     */
    agentOutput: (request) => readAgentOutput(request).pipe(Effect.mapError(agentFailure)),
    /**
     * Wait for new agent output events via `pollAgentOutput`, sanitizing failures over IPC.
     *
     * @param request - `AgentOutputRead` query parameters.
     * @returns Effect resolving once non-empty events arrive, or sanitized Error.
     */
    agentOutputPoll: (request) => pollAgentOutput(request).pipe(Effect.mapError(agentFailure)),
    /**
     * Decode an `AgentRunInput` payload and start it via `agentRuns`, sanitizing failures over IPC.
     *
     * @param request - Unvalidated run specification submitted over IPC.
     * @returns Effect resolving to the started execution ID or sanitized Error.
     */
    agentStart: (request) =>
        Schema.decodeUnknown(AgentRunInput)(request).pipe(
            Effect.flatMap(
                /**
                 * Forward the decoded run specification to `agentRuns.start`.
                 *
                 * @param input - Decoded `AgentRunInput` payload.
                 * @returns Effect resolving to the execution identifier.
                 */
                (input) =>
                    Effect.flatMap(
                        agentRuns,
                        /**
                         * Call `runs.start` on the resolved control handle.
                         *
                         * @param runs - Agent run control client handle.
                         * @returns Effect starting `input`.
                         */
                        (runs) => runs.start(input)
                    )
            ),
            Effect.mapError(agentFailure)
        ),
    /**
     * Decode an `AgentRunReference` and query current run status via `agentRuns`.
     *
     * @param request - Unvalidated reference payload submitted over IPC.
     * @returns Effect resolving to the run snapshot or sanitized Error.
     */
    agentStatus: (request) =>
        Schema.decodeUnknown(AgentRunReference)(request).pipe(
            Effect.flatMap(
                /**
                 * Forward the decoded reference to `agentRuns.status`.
                 *
                 * @param reference - Decoded `AgentRunReference` payload.
                 * @returns Effect querying run completion status.
                 */
                (reference) =>
                    Effect.flatMap(
                        agentRuns,
                        /**
                         * Call `runs.status` on the resolved control handle.
                         *
                         * @param runs - Agent run control client handle.
                         * @returns Effect resolving to run status snapshot.
                         */
                        (runs) => runs.status(reference)
                    )
            ),
            Effect.mapError(agentFailure)
        ),
    /**
     * Decode an `AgentRunReference` and interrupt the corresponding run via `agentRuns`.
     *
     * @param request - Unvalidated reference payload submitted over IPC.
     * @returns Effect interrupting the run or raising sanitized Error.
     */
    agentInterrupt: (request) =>
        Schema.decodeUnknown(AgentRunReference)(request).pipe(
            Effect.flatMap(
                /**
                 * Forward the decoded reference to `agentRuns.interrupt`.
                 *
                 * @param reference - Decoded `AgentRunReference` payload.
                 * @returns Effect signaling workflow interruption.
                 */
                (reference) =>
                    Effect.flatMap(
                        agentRuns,
                        /**
                         * Call `runs.interrupt` on the resolved control handle.
                         *
                         * @param runs - Agent run control client handle.
                         * @returns Effect canceling the run.
                         */
                        (runs) => runs.interrupt(reference)
                    )
            ),
            Effect.mapError(agentFailure)
        ),
};

/**
 * Compose compute/tenant PostgreSQL clients, mock gates and `Recovery` workflows for runner child processes.
 *
 * @since 0.0.1
 * @param profile - Decoded cluster deployment profile for this runner instance.
 * @returns Scoped cluster backend layer ready for runner IPC execution.
 * @example
 * const layer = makeBackend(profile);
 */
export const makeBackend = (profile) =>
    Layer.unwrapScoped(
        Effect.gen(
            /** Connect compute and tenant SQL clients, build security fixtures and register cluster handlers. */ function* () {
                const compute = yield* connect(checked(process.env.CLUSTER_TEST_C_URL).toString());
                const sql = sqlOf(compute);
                const outputClients = new Map();
                for (const [n, cell] of [
                    [1, 'A'],
                    [2, 'B'],
                ]) {
                    const context = yield* connect(checked(process.env[`CLUSTER_TEST_${cell}_URL`]).toString());
                    outputClients.set(id(n), sqlOf(context));
                }
                // Effect SQL shares a transaction context tag across clients. Control-plane
                // reads must not accidentally run on the current tenant transaction.
                /**
                 * Check whether a named `fixture_control` toggle is currently `true` outside tenant transactions.
                 *
                 * @param key - Control row identifier checked in compute SQL.
                 * @returns Effect resolving to true when the control toggle is active.
                 */
                const enabled = (key) =>
                    sql`SELECT enabled FROM fixture_control WHERE key = ${key}`.pipe(
                        Effect.mapInputContext(Context.omit(SqlClient.TransactionConnection)),
                        Effect.map(
                            /**
                             * Extract boolean state from `fixture_control` query rows.
                             *
                             * @param rows - Query result array from `fixture_control`.
                             * @returns True strictly when `rows[0]?.enabled === true`.
                             */
                            (rows) => rows[0]?.enabled === true
                        )
                    );
                /**
                 * Construct a bounded `InvocationDenied` error for fixture rejection paths.
                 *
                 * @param action - Target action or boundary label (`'<identity>'`, `'<approval>'`, etc.).
                 * @param reason - Fixed refusal reason token.
                 * @returns New `InvocationDenied` instance.
                 */
                const deny = (action, reason) => new InvocationDenied({ action, reason });
                const Security = Layer.mergeAll(
                    FlagsSafeDefaults,
                    agentOutputLog(
                        /**
                         * Look up the pre-authenticated PostgreSQL client for `tenant`.
                         *
                         * @param tenant - Authorized tenant identifier requesting output log SQL access.
                         * @returns Effect yielding the tenant's `SqlClient` or failing with `AgentOutputFailure`.
                         */
                        (tenant) =>
                            outputClients.has(tenant)
                                ? Effect.succeed(outputClients.get(tenant))
                                : Effect.fail(new AgentOutputFailure({ reason: 'unavailable' }))
                    ),
                    Layer.succeed(AgentRunAccess, {
                        /**
                         * Enforce live permission/approval toggles and pause at `fixture_run_gate` step barriers.
                         *
                         * @param reference - Logical run reference identifying run ID and caller.
                         * @param operation - Run operation or `'step'` boundary under authorization.
                         * @param step - Optional one-based step index when authorizing `'step'`.
                         * @returns Void when permitted after optional barrier release, or fails with `AgentRunDenied`.
                         */
                        check: (reference, operation, step) =>
                            Effect.gen(
                                /** Check step barriers and permission/approval control rows inside compute SQL. */ function* () {
                                    const gates =
                                        yield* sql`SELECT step, enabled FROM fixture_run_gate WHERE run_id = ${reference.runId}`;
                                    if (operation === 'step' && gates[0]?.enabled && gates[0].step === step) {
                                        process.send?.({
                                            barrier: 'agent-between',
                                            pid: process.pid,
                                            runId: reference.runId,
                                            step,
                                        });
                                        yield* sql`SELECT enabled FROM fixture_run_gate WHERE run_id = ${reference.runId}`.pipe(
                                            Effect.repeat({
                                                schedule: Schedule.spaced('50 millis'),
                                                /**
                                                 * Poll until the test harness clears `fixture_run_gate.enabled`.
                                                 *
                                                 * @param rows - Query rows returned from `fixture_run_gate`.
                                                 * @returns True once the barrier row becomes `false`.
                                                 */
                                                until: (rows) => rows[0]?.enabled === false,
                                            })
                                        );
                                    }
                                    if (!(yield* enabled('permission')) || (yield* enabled('approval')))
                                        return yield* new AgentRunDenied({ reason: 'denied' });
                                }
                            ).pipe(
                                Effect.mapError(
                                    /**
                                     * Collapse access check failures to `AgentRunDenied`.
                                     *
                                     * @returns Bounded `AgentRunDenied` with reason `'denied'`.
                                     */
                                    () => new AgentRunDenied({ reason: 'denied' })
                                )
                            ),
                    }),
                    Layer.succeed(InputDigest, {
                        /**
                         * Compute lowercase SHA-256 hex digest of canonical input text.
                         *
                         * @param value - Canonical JSON input string.
                         * @returns Effect resolving to hex SHA-256 hash.
                         */
                        digest: (value) =>
                            Effect.sync(
                                /**
                                 * Compute SHA-256 digest synchronously inside `Effect.sync`.
                                 *
                                 * @returns Hex-encoded digest string.
                                 */
                                () => createHash('sha256').update(value).digest('hex')
                            ),
                    }),
                    Layer.succeed(IdentityResolver, {
                        /**
                         * Validate claimed fixture identity against seeded slots `[1, 2]` and the `identity` control flag.
                         *
                         * @param presented - Caller identity claims supplied by caller or wire message.
                         * @returns Normalized `caller(n)` identity when active, else fails with `InvocationDenied`.
                         */
                        resolve: (presented) =>
                            Effect.gen(
                                /** Verify live `identity` control toggle and non-delegated human fixture claims. */ function* () {
                                    const n = [1, 2].find(
                                        /**
                                         * Match presented subject and session IDs against seeded tenant slot ordinals.
                                         *
                                         * @param n - Candidate fixture ordinal (`1` or `2`).
                                         * @returns True when subject and session match `id(10 + n)` and `id(20 + n)`.
                                         */
                                        (n) => presented.subject === id(10 + n) && presented.session === id(20 + n)
                                    );
                                    if (
                                        !(yield* enabled('identity')) ||
                                        n === undefined ||
                                        presented.kind !== 'human' ||
                                        presented.onBehalfOf !== undefined
                                    )
                                        return yield* deny('<identity>', 'unknown-session');
                                    return caller(n);
                                }
                            ).pipe(
                                Effect.mapError(
                                    /**
                                     * Map resolution errors into `unknown-session` denial.
                                     *
                                     * @returns Bounded `InvocationDenied` error.
                                     */
                                    () => deny('<identity>', 'unknown-session')
                                )
                            ),
                    }),
                    Layer.succeed(Authorizer, {
                        /**
                         * Gate invocation permissions on the live `permission` row in compute SQL.
                         *
                         * @param _caller - Caller identity (unused in shared toggle mode).
                         * @param spec - Target action descriptor specifying name for denial reporting.
                         * @returns Void when `permission` is enabled, else fails with `Forbidden`.
                         */
                        canInvoke: (_caller, spec) =>
                            Effect.gen(
                                /** Read the live `permission` toggle from compute SQL on every check. */ function* () {
                                    if (!(yield* enabled('permission')))
                                        return yield* new Forbidden({ action: spec.name, reason: 'revoked' });
                                }
                            ).pipe(
                                Effect.mapError(
                                    /**
                                     * Map authorization lookup errors into a bounded `Forbidden` error.
                                     *
                                     * @returns Sanitized `Forbidden` failure with reason `'revoked'`.
                                     */
                                    () => new Forbidden({ action: '<fixture>', reason: 'revoked' })
                                )
                            ),
                        /**
                         * Allow resource-level checks unconditionally inside the SQL failover fixture.
                         *
                         * @returns Succeeding void Effect.
                         */
                        check: () => Effect.void,
                    }),
                    Layer.succeed(ExecutionPolicy, {
                        /**
                         * Derive approval requirement dynamically from the live `approval` compute toggle.
                         *
                         * @param _caller - Caller identity (unused in shared toggle mode).
                         * @param spec - Action contract under policy inspection.
                         * @returns Policy summary setting `approval` to `'confirm'` or `'none'`.
                         */
                        inspect: (_caller, spec) =>
                            Effect.gen(
                                /** Read live `approval` toggle from compute SQL to determine `'confirm'` vs `'none'`. */ function* () {
                                    const approval = yield* enabled('approval');
                                    return {
                                        approval: approval ? 'confirm' : 'none',
                                        routinePreauthorized: true,
                                        stepUp: false,
                                        bounds: {},
                                        dependenciesReady: true,
                                        capacityAvailable: true,
                                    };
                                }
                            ).pipe(
                                Effect.mapError(
                                    /**
                                     * Conceal control-plane query errors behind `policy-unavailable`.
                                     *
                                     * @returns Bounded `InvocationDenied` failure.
                                     */
                                    () => deny(spec.name, 'policy-unavailable')
                                )
                            ),
                    }),
                    Layer.succeed(Approvals, {
                        /**
                         * Reject approval lookup calls since failover fixtures do not seed approval proofs.
                         *
                         * @returns Failing Effect raising `InvocationDenied` with `'approval-unavailable'`.
                         */
                        get: () => Effect.fail(deny('<approval>', 'approval-unavailable')),
                    }),
                    sqlRouter(
                        'postgres',
                        /**
                         * Resolve one of the pre-connected tenant PostgreSQL clients by tenant ID.
                         *
                         * @param tenant - Requested tenant identifier.
                         * @returns Succeeds with tenant `SqlClient` when present, else fails with `RoutingDenied`.
                         */
                        (tenant) =>
                            outputClients.has(tenant)
                                ? Effect.succeed(outputClients.get(tenant))
                                : Effect.fail(new RoutingDenied({ reason: 'unknown tenant' })),
                        /**
                         * Allow routed tenant access unconditionally for seeded fixture tenants.
                         *
                         * @returns Void Effect admitting the resolved route.
                         */
                        () => Effect.void
                    )
                );
                /**
                 * Register the `fixture.change` transactional action onto each disposable per-call `ActionHost`.
                 *
                 * @param host - Tenant-scoped `ActionHost` instance created inside `backend`.
                 * @returns Effect binding `fixture.change` with optional mid-handler `'before'` barrier pause.
                 */
                const initialize = (host) =>
                    Effect.gen(
                        /** Capture routed `Storage` and `CurrentTenant`, then register `fixture.change`. */ function* () {
                            const store = yield* Storage;
                            const tenant = yield* CurrentTenant;
                            const spec = define('fixture.change', {
                                version: 1,
                                description: 'Synthetic transaction and process recovery probe.',
                                input: Schema.Struct({ id: Schema.UUID, value: Schema.Number }),
                                output: Schema.Struct({ value: Schema.Number, tenant: Schema.String }),
                                permission: 'fixture.change',
                                sideEffect: 'write',
                                offline: 'queued',
                            });
                            yield* host.register({
                                manifest: {
                                    format: 1,
                                    id: 'fixture',
                                    version: '1.0.0',
                                    description: 'Synthetic only.',
                                    actions: [spec.name],
                                    flags: [],
                                },
                                actions: [
                                    implement(
                                        spec,
                                        /**
                                         * Execute durable state transition and outbox enqueue, optionally pausing at `'before'`.
                                         *
                                         * @param root0 - Decoded `fixture.change` action payload.
                                         * @param root0.id - Operational record UUID mutated by the test action.
                                         * @param root0.value - Numeric value persisted in payload and outbox command.
                                         * @returns Effect resolving to `{ value, tenant }` upon transaction commit.
                                         */
                                        ({ id: recordId, value }) =>
                                            Effect.gen(
                                                /** Persist operational row, advance state to `'confirmed'`, and honor `'before'` barrier. */ function* () {
                                                    yield* store.create({
                                                        id: recordId,
                                                        state: 'pending',
                                                        version: 0,
                                                        payload: { value },
                                                        leaseUntil: null,
                                                    });
                                                    yield* store.compareAndSet(
                                                        {
                                                            id: recordId,
                                                            expectedState: 'pending',
                                                            expectedVersion: 0,
                                                            clientMutationId: recordId,
                                                            idempotencyKey: recordId,
                                                            deadline: Date.now() + 120000,
                                                        },
                                                        'confirmed',
                                                        { value },
                                                        { pending: ['confirmed'] }
                                                    );
                                                    yield* store.enqueue(recordId, { value });
                                                    if (yield* enabled('before')) {
                                                        process.send?.({
                                                            barrier: 'before',
                                                            pid: process.pid,
                                                            recordId,
                                                        });
                                                        yield* waitOpen(sql, 'before').pipe(
                                                            Effect.mapInputContext(
                                                                Context.omit(SqlClient.TransactionConnection)
                                                            )
                                                        );
                                                    }
                                                    return { value, tenant: tenant.id };
                                                }
                                            ).pipe(Effect.orDie)
                                    ),
                                ],
                            });
                        }
                    );
                const registerWorkflows = Effect.gen(
                    /** Register agent run and recovery workflows while coordinating startup barriers with the test harness. */ function* () {
                        const actions = yield* ClusterActions;
                        /**
                         * Append one execution entry row in `fixture_agent_entry` proving step execution count and PID.
                         *
                         * @param tenant - Caller tenant identifier executing the step.
                         * @param runId - Logical workflow run identifier.
                         * @param step - One-based workflow step ordinal.
                         * @param key - Idempotency key supplied for the step invocation.
                         * @returns Unfailing Effect inserting the tracking row into compute SQL.
                         */
                        const entered = (tenant, runId, step, key) =>
                            sql`INSERT INTO fixture_agent_entry (tenant, run_id, step, pid, business_key) VALUES (${tenant}, ${runId}, ${step}, ${process.pid}, ${key})`.pipe(
                                Effect.orDie
                            );
                        yield* registerAgentRuns.pipe(
                            Effect.provide(Security),
                            Effect.provideService(AgentRunModel, {
                                /**
                                 * Execute a deterministic synthetic model step emitting output chunks and honoring output barriers.
                                 *
                                 * @param root0 - Model invocation context provided by `registerAgentRuns`.
                                 * @param root0.caller - Authenticated caller identity owning the run.
                                 * @param root0.runId - Logical run identifier.
                                 * @param root0.stepIndex - One-based step ordinal.
                                 * @param root0.idempotencyKey - Attempt-independent business step key.
                                 * @param root0.input - Resolved JSON step input payload.
                                 * @param root0.emit - Callback appending deterministic text chunk events to `AgentOutputLog`.
                                 * @returns Effect resolving to deterministic step JSON output or failing with `AgentRunDenied`.
                                 */
                                call: ({ caller, runId, stepIndex, idempotencyKey, input, emit }) =>
                                    Effect.gen(
                                        /** Log execution, emit two deterministic chunks, wait on optional gate and compute output. */ function* () {
                                            yield* entered(caller.tenant, runId, stepIndex, idempotencyKey);
                                            for (const index of [0, 1])
                                                yield* emit(index, `scripted:${stepIndex}:${index}`);
                                            // Emit has committed, but this model Activity has not returned or journaled its reply.
                                            const [gate] =
                                                yield* sql`SELECT enabled FROM fixture_output_gate WHERE run_id = ${runId}`;
                                            if (stepIndex === 1 && gate?.enabled) {
                                                process.send?.({
                                                    barrier: 'agent-output-persisted',
                                                    pid: process.pid,
                                                    runId,
                                                });
                                                yield* sql`SELECT enabled FROM fixture_output_gate WHERE run_id = ${runId}`.pipe(
                                                    Effect.repeat({
                                                        schedule: Schedule.spaced('50 millis'),
                                                        /**
                                                         * Poll until the parent harness disables the model-output barrier.
                                                         *
                                                         * @param rows - Query rows returned from `fixture_output_gate`.
                                                         * @returns True once `enabled` flips to false.
                                                         */
                                                        until: (rows) => rows[0]?.enabled === false,
                                                    })
                                                );
                                            }
                                            if (stepIndex === 1) return { id: input.id, value: input.seed * 3 + 1 };
                                            if (stepIndex === 3 && input.tenant === caller.tenant)
                                                return { answer: input.value * 5 + 2, tenant: input.tenant };
                                            return yield* new AgentRunDenied({ reason: 'invalid' });
                                        }
                                    ),
                            }),
                            Effect.provideService(ClusterActions, {
                                /**
                                 * Intercept step action dispatches to log execution attempts in `fixture_agent_entry` before delegating.
                                 *
                                 * @param request - `ClusterInvocation` dispatched from workflow execution.
                                 * @returns Effect recording step execution and forwarding to `actions.execute`.
                                 */
                                execute: (request) =>
                                    Effect.gen(
                                        /** Record step key invocation before delegating to real `ClusterActions`. */ function* () {
                                            const [runId, index] = request.intent.idempotencyKey.split(':');
                                            yield* entered(
                                                request.caller.tenant,
                                                runId,
                                                Number(index),
                                                request.intent.idempotencyKey
                                            );
                                            return yield* actions.execute(request);
                                        }
                                    ),
                            })
                        );
                        yield* Layer.build(
                            Recovery.toLayer(
                                /**
                                 * Run one durable workflow activity dispatching `request` and pausing at an optional `'after'` barrier.
                                 *
                                 * @param root0 - Workflow payload envelope carrying `request`.
                                 * @param root0.request - `ClusterInvocation` executed inside the durable Activity.
                                 * @returns Activity output JSON returned by the cluster action.
                                 */
                                ({ request }) =>
                                    Activity.make({
                                        name: 'commit-business-action',
                                        success: Schema.Unknown,
                                        execute: Effect.gen(
                                            /** Dispatch the action via `ClusterActions` and honor post-commit barrier when armed. */ function* () {
                                                const result = yield* actions.execute(request).pipe(Effect.orDie);
                                                if (yield* enabled('after').pipe(Effect.orDie)) {
                                                    process.send?.({
                                                        barrier: 'after',
                                                        pid: process.pid,
                                                        recordId: request.input.id,
                                                    });
                                                    yield* waitOpen(sql, 'after').pipe(Effect.orDie);
                                                }
                                                return result.output;
                                            }
                                        ),
                                    })
                            )
                        );
                        process.send?.({ barrier: 'registration', pid: process.pid });
                        yield* waitOpen(sql, 'registration');
                    }
                );
                return backend(profile, initialize, registerWorkflows, Security).pipe(
                    Layer.provideMerge(Security),
                    Layer.provide(Layer.succeedContext(compute))
                );
            }
        )
    );
