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
import { define, RateLimits } from '@eventiva/contracts/action';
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

export { caller, id };
/**
 * Reuse only the published fixture's database allocator, never the EVE-291 checkpoint or its harness.
 */
export const prepare = prepareBase.pipe(
    Effect.tap(
        (fixture) =>
            fixture.sql
                .c`CREATE TABLE module_entry (pid integer NOT NULL, version text NOT NULL, value integer NOT NULL)`
    )
);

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
 * Explicit SQL authority transfer is exercised independently of Cluster membership changes.
 */
export const commands = {
    start: (input) => Effect.flatMap(agentRuns, (runs) => runs.start(input)),
    poll: (input) => Effect.flatMap(agentRuns, (runs) => runs.status(input)),
    claim: (input) =>
        Effect.flatMap(ProcessFixture, (fixture) =>
            fixture.store.claimRun(caller().tenant, input.runId, input.epoch, input.owner)
        ),
    stale: (input) => Effect.flatMap(ProcessFixture, (fixture) => fixture.actions.execute(input)),
    output: (input) =>
        Effect.flatMap(ProcessFixture, (fixture) =>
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
 * Read one fixture control switch from the compute database, outside any tenant transaction.
 *
 * @param compute - The compute SQL client.
 * @param key - The control key.
 * @returns The switch state, or undefined when the row is absent.
 */
const controlEnabled = (compute, key) =>
    compute`SELECT enabled FROM fixture_control WHERE key = ${key}`.pipe(
        Effect.mapInputContext(Context.omit(SqlClient.TransactionConnection)),
        Effect.map((rows) => rows[0]?.enabled)
    );

/**
 * Define the synthetic pinned action every retained artifact implements.
 *
 * @returns The action specification.
 */
const pinnedSpec = () =>
    define('fixture.pinned', {
        version: 1,
        description: 'Execute the exact retained synthetic module and provider.',
        input: Schema.Struct({ id: Schema.String, value: Schema.Number }),
        output: Schema.Struct({ id: Schema.String, value: Schema.Number }),
        permission: 'fixture.pinned',
        sideEffect: 'write',
        rateLimit: RateLimits.write,
        offline: 'online-only',
    });

/**
 * Run one synthetic executable: record which process and version ran, then write its result through tenant storage.
 *
 * @param fixture - The compute client and shared fixture definitions.
 * @param executable - The artifact's version and arithmetic configuration.
 * @param routed - The routed tenant Storage service.
 * @param input - The decoded action input.
 * @returns The next identifier and computed value.
 */
const pinnedExecute = (fixture, executable, routed, input) =>
    Effect.gen(function* () {
        const { compute } = fixture;
        const { version, factor, increment } = executable;
        yield* compute`INSERT INTO module_entry VALUES (${process.pid}, ${version}, ${input.value})`.pipe(
            Effect.mapInputContext(Context.omit(SqlClient.TransactionConnection))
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
            { next: 'complete', payload: { value, version }, machine: { pending: ['complete'] } }
        );
        yield* routed.enqueue(input.id, { value, version });
        return { id: id(Number.parseInt(input.id.slice(-12), 16) + 1), value };
    }).pipe(Effect.orDie);

/**
 * Build one retained artifact: its recorded snapshot and the module whose result depends on that configuration.
 *
 * The actual captured configuration changes the executable result. A catalog label alone cannot pass this proof.
 *
 * @param fixture - The compute client, migration schema and pinned spec.
 * @param executable - The artifact's version and arithmetic configuration.
 * @returns The artifact snapshot and module set.
 */
const artifact = (fixture, executable) => ({
    snapshot: {
        composition: {
            modules: [{ id: 'fixture', version: executable.version }],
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
                configuration: `synthetic-factor:${executable.factor}:${executable.increment}`,
            },
        ],
        schema: fixture.schema,
        origin: { incarnation: 'admission-origin', generation: 7 },
    },
    modules: Effect.gen(function* () {
        const routed = yield* Storage;
        return [
            {
                manifest: {
                    format: 1,
                    id: 'fixture',
                    version: executable.version,
                    description: 'Synthetic retained executable.',
                    actions: [fixture.spec.name],
                    flags: [],
                },
                actions: [implement(fixture.spec, (input) => pinnedExecute(fixture, executable, routed, input))],
            },
        ];
    }),
});

/**
 * Build this process's catalog of retained artifacts, applying the environment-selected fault injections.
 *
 * @param fixture - The compute client, migration schema and pinned spec.
 * @returns The module-run catalog.
 */
const fixtureCatalog = (fixture) => {
    const old = artifact(fixture, { version: '1.0.0', factor: 3, increment: 1 });
    const newer = artifact(fixture, { version: '2.0.0', factor: 7, increment: 2 });
    const artifacts = process.env.MODULE_RUN_MISSING === 'true' ? [newer] : [old, newer];
    if (process.env.MODULE_RUN_PROVIDER_MISMATCH === 'true') old.snapshot.providers[0].configuration = 'wrong-config';
    if (process.env.MODULE_RUN_SCHEMA_MISMATCH === 'true') old.snapshot.schema = [];
    return {
        incarnation: `process:${process.pid}:${randomUUID()}`,
        current: process.env.MODULE_RUN_NEW_DEFAULT === 'true' ? newer.snapshot : old.snapshot,
        artifacts,
    };
};

/**
 * Resolve only the fixture caller, and only while the identity switch is enabled.
 *
 * @param enabled - Reads one fixture control switch.
 * @returns The identity resolver layer.
 */
const fixtureIdentity = (enabled) =>
    Layer.succeed(IdentityResolver, {
        resolve: (presented) =>
            Effect.gen(function* () {
                if (
                    !(yield* enabled('identity')) ||
                    (yield* canonicalJson(presented)) !== (yield* canonicalJson(caller()))
                )
                    return yield* new InvocationDenied({ action: '<identity>', reason: 'denied' });
                return caller();
            }).pipe(Effect.mapError(() => new InvocationDenied({ action: '<identity>', reason: 'denied' }))),
    });

/**
 * Hold a gated step at its barrier until the harness opens the gate.
 *
 * @param compute - The compute SQL client.
 * @param reference - The run being checked.
 * @returns An effect that completes once the gate is disabled.
 */
const awaitGate = (compute, reference) =>
    Effect.gen(function* () {
        process.send?.({ barrier: 'module-between', pid: process.pid, runId: reference.runId });
        yield* compute`SELECT enabled FROM fixture_run_gate WHERE run_id = ${reference.runId}`.pipe(
            Effect.repeat({
                schedule: Schedule.spaced('30 millis'),
                until: (rows) => !rows[0]?.enabled,
            })
        );
    });

/**
 * Grant run access while the permission switch is enabled, pausing gated steps at their barrier.
 *
 * @param compute - The compute SQL client.
 * @param enabled - Reads one fixture control switch.
 * @returns The run access layer.
 */
const fixtureRunAccess = (compute, enabled) =>
    Layer.succeed(AgentRunAccess, {
        check: (reference, operation, step) =>
            Effect.gen(function* () {
                if (!(yield* enabled('permission'))) return yield* new AgentRunDenied({ reason: 'denied' });
                const [gate] =
                    yield* compute`SELECT enabled FROM fixture_run_gate WHERE run_id = ${reference.runId} AND step = ${step ?? 0}`;
                if (operation === 'step' && gate?.enabled) yield* awaitGate(compute, reference);
            }).pipe(Effect.mapError(() => new AgentRunDenied({ reason: 'denied' }))),
    });

/**
 * Compose the trusted fixture services: flags, output, catalog, identity, policy, run access and tenant routing.
 *
 * @param fixture - The compute and tenant SQL clients, pinned spec and control reader.
 * @param catalog - This process's module-run catalog.
 * @param output - The SQL agent output log layer.
 * @returns The merged security layer.
 */
const fixtureSecurity = (fixture, catalog, output) =>
    Layer.mergeAll(
        FlagsSafeDefaults,
        output,
        Layer.succeed(ModuleRunCatalog, catalog),
        fixtureIdentity(fixture.enabled),
        Layer.succeed(Authorizer, { canInvoke: () => Effect.void, check: () => Effect.void }),
        Layer.succeed(InputDigest, {
            digest: (text) => Effect.sync(() => createHash('sha256').update(text).digest('hex')),
        }),
        Layer.succeed(ExecutionPolicy, {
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
            get: () => Effect.fail(new InvocationDenied({ action: fixture.spec.name, reason: 'no-proof' })),
        }),
        Layer.succeed(AgentRunModel, { call: () => Effect.fail(new AgentRunDenied({ reason: 'invalid' })) }),
        fixtureRunAccess(fixture.compute, fixture.enabled),
        sqlRouter(
            'postgres',
            (tenant) =>
                tenant === caller().tenant
                    ? Effect.succeed(fixture.tenantSql)
                    : Effect.fail(new AgentRunDenied({ reason: 'denied' })),
            () => Effect.void
        )
    );

export const makeBackend = (profile, preboundSocket) =>
    Layer.unwrapScoped(
        Effect.gen(function* () {
            const compute = Context.get(yield* Layer.build(pg(process.env.CLUSTER_TEST_C_URL)), SqlClient.SqlClient);
            const tenantSql = Context.get(yield* Layer.build(pg(process.env.CLUSTER_TEST_A_URL)), SqlClient.SqlClient);
            const store = Context.get(
                yield* Layer.build(
                    storage('postgres').pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, tenantSql)))
                ),
                Storage
            );
            const migrations = yield* load(
                fileURLToPath(new URL('../../../storage/migrations/postgres', import.meta.url))
            );
            const schema = migrations.map(({ name, checksum }) => ({ name, checksum }));
            const enabled = (key) => controlEnabled(compute, key);
            const fixture = { compute, tenantSql, schema, enabled, spec: pinnedSpec() };
            const catalog = fixtureCatalog(fixture);
            const output = agentOutputLog(() => Effect.succeed(tenantSql));
            const security = fixtureSecurity(fixture, catalog, output);
            const context = yield* Layer.build(
                backend(
                    profile,
                    () => Effect.fail(new Error('Module runs must never initialize the default executable')),
                    registerAgentRuns.pipe(Effect.provide(security)),
                    { security, preboundSocket }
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
        })
    );
