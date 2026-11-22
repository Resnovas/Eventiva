/**
 * @file apps/server/tests/module-run-fixture.mjs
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
import { define } from '@eventiva/contracts/action';
import { AgentOutputLog } from '@eventiva/contracts/agent-output';
import { Authorizer, Caller } from '@eventiva/contracts/caller';
import { FlagsSafeDefaults } from '@eventiva/contracts/flags';
import { CurrentRunFence, CurrentTenant, Storage } from '@eventiva/contracts/storage';
import { agentOutputLog } from '@eventiva/integrations.sql/agent-output';
import { client } from '@eventiva/integrations.sql/postgres';
import { sqlRouter } from '@eventiva/integrations.sql/router';
import { load } from '@eventiva/integrations.sql/migrations';
import { storage } from '@eventiva/integrations.sql/storage';
import { implement } from '@eventiva/runtime/action';
import {
    Approvals,
    canonicalJson,
    ExecutionPolicy,
    IdentityResolver,
    InputDigest,
    InvocationDenied,
} from '@eventiva/runtime/invocation';
import { ConfigProvider, Context, Effect, Layer, Schedule, Schema } from 'effect';
import { backend } from '../dist/backend.js';
import { AgentRunAccess, AgentRunDenied, AgentRunModel, agentRuns, registerAgentRuns } from '../dist/agent-run.js';
import { ModuleRunCatalog } from '../dist/module-run.js';
import { ClusterActions } from '../dist/cluster-actions.js';
import { caller, id, prepare as prepareBase } from './sql-fixture.mjs';

/**
 * Re-exported caller factory and deterministic UUID generator from `sql-fixture.mjs`.
 *
 * @since 0.0.1
 * @example
 * const actor = caller();
 */
export { caller, id };
// Reuse only the published fixture's database allocator, never the EVE-291 checkpoint or its harness.
/**
 * Provision disposable PostgreSQL fixture databases and create the `module_entry` tracking table.
 *
 * @since 0.0.1
 * @example
 * const fixture = yield* prepare;
 */
export const prepare = prepareBase.pipe(
    Effect.tap(
        /**
         * Add the module execution ledger table inside the compute fixture database.
         *
         * @param fixture - Provisioned database connections returned by `sql-fixture.mjs`.
         * @returns Effect creating the `module_entry` table.
         */
        (fixture) =>
            fixture.sql
                .c`CREATE TABLE module_entry (pid integer NOT NULL, version text NOT NULL, value integer NOT NULL)`
    )
);

/**
 * Construct a pooled PostgreSQL `SqlClient` layer restricted to disposable loopback cluster databases.
 *
 * @param url - Connection URI pointing to a disposable loopback cluster database.
 * @returns Layer providing `SqlClient` backed by `url`.
 */
const pg = (url) => {
    const checked = new URL(url);
    if (
        !['127.0.0.1', 'localhost', '[::1]'].includes(checked.hostname) ||
        !/^\/cluster_test_[a-f0-9]+_[cab]$/.test(checked.pathname)
    )
        throw new Error('Disposable fixture database required');
    return client.pipe(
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
};
const ProcessFixture = Context.GenericTag('@eventiva/test/ModuleRunProcess');
/**
 * IPC command handlers exposed by the forked module-run worker process.
 *
 * @since 0.0.1
 * @example
 * const status = yield* commands.poll({ caller: caller(), runId });
 */
export const commands = {
    /**
     * Launch an accepted `module-v1` agent run via the cluster workflow control handle.
     *
     * @param input - Accepted workflow specification passed from the parent harness.
     * @returns Effect resolving to the workflow execution identifier.
     */
    start: (input) =>
        Effect.flatMap(
            agentRuns,
            /**
             * Dispatch the start operation through the resolved `agentRuns` control client.
             *
             * @param runs - Cluster run control handle from `agentRuns`.
             * @returns Effect starting `input`.
             */
            (runs) => runs.start(input)
        ),
    /**
     * Poll completion status of a previously submitted module-run workflow.
     *
     * @param input - Caller-bound run reference queried over IPC.
     * @returns Effect resolving to the workflow status snapshot.
     */
    poll: (input) =>
        Effect.flatMap(
            agentRuns,
            /**
             * Dispatch the status query through the resolved `agentRuns` control client.
             *
             * @param runs - Cluster run control handle from `agentRuns`.
             * @returns Effect polling `input`.
             */
            (runs) => runs.status(input)
        ),
    // Explicit SQL authority transfer is exercised independently of Cluster membership changes.
    /**
     * Claim run lease ownership at the next epoch inside tenant SQL storage.
     *
     * @param input - Ownership claim parameters carrying `runId`, `epoch` and `owner`.
     * @returns Effect resolving to the new `RunFence`.
     */
    claim: (input) =>
        Effect.flatMap(
            ProcessFixture,
            /**
             * Execute the ownership claim against the worker's tenant `Storage`.
             *
             * @param fixture - Process fixture context holding tenant store handles.
             * @returns Effect advancing the run epoch in SQL storage.
             */
            (fixture) => fixture.store.claimRun(caller().tenant, input.runId, input.epoch, input.owner)
        ),
    /**
     * Replay or dispatch a fenced action invocation through `ClusterActions`.
     *
     * @param input - `ClusterInvocation` payload carrying a live or stale fence.
     * @returns Effect executing `input` against the worker's cluster dispatcher.
     */
    stale: (input) =>
        Effect.flatMap(
            ProcessFixture,
            /**
             * Dispatch `input` using the worker's `ClusterActions` handle.
             *
             * @param fixture - Process fixture context holding `ClusterActions`.
             * @returns Effect executing the action invocation.
             */
            (fixture) => fixture.actions.execute(input)
        ),
    /**
     * Attempt to append a fenced agent output event via `AgentOutputLog`.
     *
     * @param input - Wrapper containing the output event payload and `RunFence`.
     * @returns Effect appending the event under the supplied fence and caller context.
     */
    output: (input) =>
        Effect.flatMap(
            ProcessFixture,
            /**
             * Route the append operation through `fixture.output` with explicit fence and caller services.
             *
             * @param fixture - Process fixture context holding `AgentOutputLog`.
             * @returns Effect persisting the output event when permitted.
             */
            (fixture) =>
                fixture.output
                    .append(input.event)
                    .pipe(
                        Effect.provideService(CurrentRunFence, input.fence),
                        Effect.provideService(Caller, caller()),
                        Effect.provideService(fixture.tenantTag, { id: caller().tenant })
                    )
        ),
};

/**
 * Build the SQL-backed Cluster backend layer inside a forked worker with pinned `1.0.0` and `2.0.0` fixtures.
 *
 * @since 0.0.1
 * @param profile - Decoded cluster deployment profile for this runner process.
 * @returns Scoped backend layer providing `ClusterStatus`, `ClusterActions` and `ProcessFixture`.
 * @example
 * const layer = makeBackend(profile);
 */
export const makeBackend = (profile) =>
    Layer.unwrapScoped(
        Effect.gen(
            /** Connect compute and tenant SQL clients, build pinned artifacts and launch the worker backend. */ function* () {
                const compute = Context.get(
                    yield* Layer.build(pg(process.env.CLUSTER_TEST_C_URL)),
                    SqlClient.SqlClient
                );
                const tenantSql = Context.get(
                    yield* Layer.build(pg(process.env.CLUSTER_TEST_A_URL)),
                    SqlClient.SqlClient
                );
                const store = Context.get(
                    yield* Layer.build(
                        storage('postgres').pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, tenantSql)))
                    ),
                    Storage
                );
                const migrations = yield* load(
                    fileURLToPath(new URL('../../../storage/migrations/postgres', import.meta.url))
                );
                const schema = migrations.map(
                    /**
                     * Extract migration filenames and checksums pinned in the recorded run snapshot.
                     *
                     * @param root0 - Migration entry loaded from disk.
                     * @param root0.name - Migration SQL filename.
                     * @param root0.checksum - Migration file checksum digest.
                     * @returns Schema identity entry `{ name, checksum }`.
                     */
                    ({ name, checksum }) => ({ name, checksum })
                );
                /**
                 * Read a live feature/control toggle from `fixture_control` in compute SQL.
                 *
                 * @param key - Control row identifier checked at runtime.
                 * @returns Effect resolving to the boolean `enabled` column value, or `undefined`.
                 */
                const enabled = (key) =>
                    compute`SELECT enabled FROM fixture_control WHERE key = ${key}`.pipe(
                        Effect.mapInputContext(Context.omit(SqlClient.TransactionConnection)),
                        Effect.map(
                            /**
                             * Unwrap the optional `enabled` flag from the single-row query result.
                             *
                             * @param rows - Query result rows from `fixture_control`.
                             * @returns Boolean flag if found, or `undefined`.
                             */
                            (rows) => rows[0]?.enabled
                        )
                    );
                const spec = define('fixture.pinned', {
                    version: 1,
                    description: 'Execute the exact retained synthetic module and provider.',
                    input: Schema.Struct({ id: Schema.String, value: Schema.Number }),
                    output: Schema.Struct({ id: Schema.String, value: Schema.Number }),
                    permission: 'fixture.pinned',
                    sideEffect: 'write',
                    offline: 'online-only',
                });
                // The actual captured configuration changes the executable result. A catalog label alone cannot pass this proof.
                /**
                 * Construct one versioned `RunArtifact` whose arithmetic parameters distinguish retained builds.
                 *
                 * @param version - Semantic module version recorded in both snapshot and manifest.
                 * @param factor - Multiplier applied to `input.value` inside the action handler.
                 * @param increment - Constant addend applied after `factor` multiplication.
                 * @returns Complete `RunArtifact` binding snapshot provenance to a `Storage`-routed module.
                 */
                const artifact = (version, factor, increment) => ({
                    snapshot: {
                        composition: {
                            modules: [{ id: 'fixture', version }],
                            bindings: [
                                {
                                    consumer: 'fixture',
                                    requirement: 'arithmetic',
                                    provider: 'fixture',
                                    instance: 'primary',
                                },
                            ],
                        },
                        providers: [
                            {
                                module: 'fixture',
                                instance: 'primary',
                                configuration: `synthetic-factor:${factor}:${increment}`,
                            },
                        ],
                        schema,
                        origin: { incarnation: 'admission-origin', generation: 7 },
                    },
                    modules: Effect.gen(
                        /** Resolve tenant-bound `Storage` and build the parameterized action handler module. */ function* () {
                            const routed = yield* Storage;
                            return [
                                {
                                    manifest: {
                                        format: 1,
                                        id: 'fixture',
                                        version,
                                        description: 'Synthetic retained executable.',
                                        actions: [spec.name],
                                        flags: [],
                                    },
                                    actions: [
                                        implement(
                                            spec,
                                            /**
                                             * Record PID/version execution and commit a domain record, transition and outbox entry.
                                             *
                                             * @param input - Action arguments specifying operational row ID and numeric operand.
                                             * @returns Effect resolving to `{ id, value }` computed from `factor` and `increment`.
                                             */
                                            (input) =>
                                                Effect.gen(
                                                    /** Persist execution markers cleanly inside the routed tenant storage transaction. */ function* () {
                                                        yield* compute`INSERT INTO module_entry VALUES (${process.pid}, ${version}, ${input.value})`.pipe(
                                                            Effect.mapInputContext(
                                                                Context.omit(SqlClient.TransactionConnection)
                                                            )
                                                        );
                                                        const value = input.value * factor + increment;
                                                        yield* routed.create({
                                                            id: input.id,
                                                            state: 'pending',
                                                            version: 0,
                                                            leaseUntil: null,
                                                            payload: { value, version },
                                                        });
                                                        yield* routed.compareAndSet(
                                                            {
                                                                id: input.id,
                                                                expectedState: 'pending',
                                                                expectedVersion: 0,
                                                                clientMutationId: input.id,
                                                                idempotencyKey: input.id,
                                                                deadline: Date.now() + 120000,
                                                            },
                                                            'complete',
                                                            { value, version },
                                                            { pending: ['complete'] }
                                                        );
                                                        yield* routed.enqueue(input.id, { value, version });
                                                        return {
                                                            id: id(Number.parseInt(input.id.slice(-12), 16) + 1),
                                                            value,
                                                        };
                                                    }
                                                ).pipe(Effect.orDie)
                                        ),
                                    ],
                                },
                            ];
                        }
                    ),
                });
                const old = artifact('1.0.0', 3, 1);
                const newer = artifact('2.0.0', 7, 2);
                const artifacts = process.env.MODULE_RUN_MISSING === 'true' ? [newer] : [old, newer];
                if (process.env.MODULE_RUN_PROVIDER_MISMATCH === 'true')
                    old.snapshot.providers[0].configuration = 'wrong-config';
                if (process.env.MODULE_RUN_SCHEMA_MISMATCH === 'true') old.snapshot.schema = [];
                const catalog = {
                    incarnation: `process:${process.pid}:${randomUUID()}`,
                    current: process.env.MODULE_RUN_NEW_DEFAULT === 'true' ? newer.snapshot : old.snapshot,
                    artifacts,
                };
                const output = agentOutputLog(
                    /**
                     * Return the pre-authenticated tenant PostgreSQL client for output logging.
                     *
                     * @returns Succeeding Effect yielding `tenantSql`.
                     */
                    () => Effect.succeed(tenantSql)
                );
                const security = Layer.mergeAll(
                    FlagsSafeDefaults,
                    output,
                    Layer.succeed(ModuleRunCatalog, catalog),
                    Layer.succeed(IdentityResolver, {
                        /**
                         * Validate presented identity against compute control toggles and canonical `caller()`.
                         *
                         * @param presented - Claimed caller identity carried by request or RPC payload.
                         * @returns Canonical `caller()` when enabled and identical, else fails with `InvocationDenied`.
                         */
                        resolve: (presented) =>
                            Effect.gen(
                                /** Check identity toggle and canonical identity equivalence cleanly. */ function* () {
                                    if (
                                        !(yield* enabled('identity')) ||
                                        (yield* canonicalJson(presented)) !== (yield* canonicalJson(caller()))
                                    )
                                        return yield* new InvocationDenied({ action: '<identity>', reason: 'denied' });
                                    return caller();
                                }
                            ).pipe(
                                Effect.mapError(
                                    /**
                                     * Mask unexpected identity lookup errors behind a fixed `InvocationDenied`.
                                     *
                                     * @returns Bounded `InvocationDenied` error.
                                     */
                                    () => new InvocationDenied({ action: '<identity>', reason: 'denied' })
                                )
                            ),
                    }),
                    Layer.succeed(Authorizer, {
                        /**
                         * Admit fixture invocations unconditionally at permission check time.
                         *
                         * @returns Succeeding empty Effect.
                         */
                        canInvoke: () => Effect.void,
                        /**
                         * Admit fixture resource checks unconditionally.
                         *
                         * @returns Succeeding empty Effect.
                         */
                        check: () => Effect.void,
                    }),
                    Layer.succeed(InputDigest, {
                        /**
                         * Compute the SHA-256 hex digest of canonicalized action inputs.
                         *
                         * @param text - Canonical JSON string produced by invocation runtime.
                         * @returns Effect resolving to lowercase SHA-256 hex string.
                         */
                        digest: (text) =>
                            Effect.sync(
                                /**
                                 * Hash `text` synchronously inside `Effect.sync`.
                                 *
                                 * @returns Hexadecimal SHA-256 digest.
                                 */
                                () => createHash('sha256').update(text).digest('hex')
                            ),
                    }),
                    Layer.succeed(ExecutionPolicy, {
                        /**
                         * Report static pre-authorized policy permitting direct execution without approval.
                         *
                         * @returns Effect resolving to permissive `ExecutionPolicy` inspection output.
                         */
                        inspect: () =>
                            Effect.succeed({
                                approval: 'none',
                                routinePreauthorized: true,
                                stepUp: false,
                                bounds: {},
                                dependenciesReady: true,
                                capacityAvailable: true,
                            }),
                    }),
                    Layer.succeed(Approvals, {
                        /**
                         * Deny approval lookup cleanly in fixtures that do not require consent proofs.
                         *
                         * @returns Failing Effect raising `InvocationDenied` with `'no-proof'`.
                         */
                        get: () => Effect.fail(new InvocationDenied({ action: spec.name, reason: 'no-proof' })),
                    }),
                    Layer.succeed(AgentRunModel, {
                        /**
                         * Reject unexpected model invocations inside `module-v1` fixtures.
                         *
                         * @returns Failing Effect raising `AgentRunDenied` with `'invalid'`.
                         */
                        call: () => Effect.fail(new AgentRunDenied({ reason: 'invalid' })),
                    }),
                    Layer.succeed(AgentRunAccess, {
                        /**
                         * Enforce live step permission and pause at `fixture_run_gate` barriers when armed.
                         *
                         * @param reference - Run control reference naming the run identifier.
                         * @param operation - Control or step phase (`'step'`, `'start'`, etc.).
                         * @param step - Optional one-based step index for step execution checks.
                         * @returns Void when allowed after barrier release, or fails with `AgentRunDenied`.
                         */
                        check: (reference, operation, step) =>
                            Effect.gen(
                                /** Poll `fixture_run_gate` until released, then verify compute permission flag. */ function* () {
                                    if (!(yield* enabled('permission')))
                                        return yield* new AgentRunDenied({ reason: 'denied' });
                                    const [gate] =
                                        yield* compute`SELECT enabled FROM fixture_run_gate WHERE run_id = ${reference.runId} AND step = ${step ?? 0}`;
                                    if (operation === 'step' && gate?.enabled) {
                                        process.send?.({
                                            barrier: 'module-between',
                                            pid: process.pid,
                                            runId: reference.runId,
                                        });
                                        yield* compute`SELECT enabled FROM fixture_run_gate WHERE run_id = ${reference.runId}`.pipe(
                                            Effect.repeat({
                                                schedule: Schedule.spaced('30 millis'),
                                                /**
                                                 * Poll until the parent harness disables the step barrier gate.
                                                 *
                                                 * @param rows - Query rows returned from `fixture_run_gate`.
                                                 * @returns True once `enabled` flips to false or missing.
                                                 */
                                                until: (rows) => !rows[0]?.enabled,
                                            })
                                        );
                                    }
                                }
                            ).pipe(
                                Effect.mapError(
                                    /**
                                     * Map SQL or policy errors during access checks into `AgentRunDenied`.
                                     *
                                     * @returns Bounded `AgentRunDenied` error with reason `'denied'`.
                                     */
                                    () => new AgentRunDenied({ reason: 'denied' })
                                )
                            ),
                    }),
                    sqlRouter(
                        'postgres',
                        /**
                         * Route only `caller().tenant` to the pre-connected tenant SQL client.
                         *
                         * @param tenant - Requested tenant identifier.
                         * @returns Effect yielding `tenantSql` or failing with `AgentRunDenied`.
                         */
                        (tenant) =>
                            tenant === caller().tenant
                                ? Effect.succeed(tenantSql)
                                : Effect.fail(new AgentRunDenied({ reason: 'denied' })),
                        /**
                         * Permit fixture routing unconditionally without secondary authorization queries.
                         *
                         * @returns Void Effect allowing route access.
                         */
                        () => Effect.void
                    )
                );
                const context = yield* Layer.build(
                    backend(
                        profile,
                        /**
                         * Refuse default module initialization on pinned `module-v1` workflows.
                         *
                         * @returns Failing Effect ensuring only retained run artifacts may initialize handlers.
                         */
                        () => Effect.fail(new Error('Module runs must never initialize the default executable')),
                        registerAgentRuns.pipe(Effect.provide(security)),
                        security
                    ).pipe(Layer.provideMerge(security), Layer.provide(Layer.succeed(SqlClient.SqlClient, compute)))
                );
                return Layer.succeedContext(
                    context.pipe(
                        Context.add(ProcessFixture, {
                            store,
                            actions: Context.get(context, ClusterActions),
                            output: Context.get(yield* Layer.build(output), AgentOutputLog),
                            tenantTag: CurrentTenant,
                        })
                    )
                );
            }
        )
    );
