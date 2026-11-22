/**
 * @file tests/storage/src/hook-producer.spec.ts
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
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SqlClient } from '@effect/sql';
import { SqliteClient } from '@effect/sql-sqlite-node';
import { describe, expect, it } from '@effect/vitest';
import { Caller } from '@eventiva/contracts/caller';
import {
    HookChangeFeed,
    HookDenied,
    HookProducer,
    HookProducerBinding,
    HookProducerDeny,
    HookProducerPolicy,
    HookOutboxFailure,
    type HookProducerStatus,
    type HookProducerTarget,
} from '@eventiva/contracts/hook';
import { SessionId, SubjectId, TenantId } from '@eventiva/contracts/ids';
import type { KernelManifest } from '@eventiva/contracts/module-manifest';
import { KernelAuthority, KernelError } from '@eventiva/contracts/module-policy';
import { CurrentTenant } from '@eventiva/contracts/storage';
import { hookStorage } from '@eventiva/integrations.sql/hook';
import { hookProducer } from '@eventiva/integrations.sql/hook-producer';
import { load, migrate, type Dialect } from '@eventiva/integrations.sql/migrations';
import { client } from '@eventiva/integrations.sql/postgres';
import {
    Kernel,
    KernelLive,
    KernelModule,
    KernelMutation,
    KernelProducer,
    type ModuleDefinition,
} from '@eventiva/runtime/kernel-runtime';
import { ConfigProvider, Context, Deferred, Effect, Exit, Fiber, Layer, Option, Ref, Schema, Scope } from 'effect';

/**
 * Derive stable request UUIDs so duplicate and cross-tenant cases share deliberate identities.
 *
 * @param n - Non-negative numeric suffix encoded into the final hexadecimal segment of the UUID.
 * @returns Deterministic UUID string for request and tenant identity assertions.
 */
const id = (n: number) => `019b0000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const tenant = TenantId.make(id(1));
const logical = 'fixture.producer';
const identity = { module: 'fixture', version: '1.2.3', generation: 7 };
const lifecycle: HookProducerTarget = { kind: 'module.lifecycle', module: 'fixture', operation: 'activate' };
/**
 * Select the ready generation independently of the producer's restart incarnation.
 *
 * @param generation - Positive readiness generation number, defaulting to 1.
 * @returns Platform readiness target describing the requested generation.
 */
const ready = (generation = 1): HookProducerTarget => ({ kind: 'platform.ready', generation });
/**
 * Bind a synthetic authoritative classification and projection to the exact requested target.
 *
 * @param incarnation - Persisted producer incarnation identifier embedded in ready projections.
 * @param target - Requested lifecycle or platform-ready producer target.
 * @returns Synthetic authoritative policy binding whose projection matches the target.
 */
const binding = (incarnation: string, target: HookProducerTarget): HookProducerBinding => ({
    purpose: 'fixture.lifecycle',
    profile: 'restricted',
    operation: 'protected',
    projection:
        target.kind === 'platform.ready'
            ? { kind: 'platform.ready', runtimeId: incarnation, generation: target.generation }
            : {
                  kind: 'module.lifecycle',
                  operation: target.operation,
                  identity: { ...identity },
                  from: 'installed',
                  to: 'active',
              },
});
/**
 * Configure a disposable PostgreSQL connection without reading application credentials.
 *
 * @param url - Loopback PostgreSQL connection URL for the disposable test database.
 * @returns Layer providing a SQL client configured against the given URL.
 */
const pg = (url: string) =>
    client.pipe(Layer.provide(Layer.setConfigProvider(ConfigProvider.fromMap(new Map([['DATABASE_URL', url]])))));
// Disposable test endpoint only; never use the application's DATABASE_URL.
const local = process.env['STORAGE_TEST_POSTGRES_URL'] ?? 'postgres://postgres@127.0.0.1:5432/eventiva_test';
const endpoint = new URL(local);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) || endpoint.pathname !== '/eventiva_test')
    throw new Error('Producer conformance requires disposable loopback eventiva_test');

/**
 * Build isolated journal storage and a controllable synthetic mutation-owner policy, not production provenance.
 *
 * @param dialect - Target SQL dialect ('sqlite' or 'postgres') for the isolated journal.
 * @returns Scoped effect yielding connections, producer builders, feed, and synthetic policy controls.
 */
const fixture = (dialect: Dialect) =>
    Effect.gen(
        /** Allocate scoped storage and expose policy controls for restart and revocation scenarios. */ function* () {
            // Multiple clients share only this fixture's files; their independent acquisitions model restart identity.
            const directory = yield* Effect.acquireRelease(
                Effect.sync(
                    /**
                     * Keep SQLite state disposable while allowing multiple connections during a test.
                     *
                     * @returns Path to the newly created temporary directory for SQLite files.
                     */
                    () => {
                        // A shared unique directory permits real reconnects without sharing state with another test invocation.
                        return mkdtempSync(join(tmpdir(), 'eventiva-hook-producer-'));
                    }
                ),
                /**
                 * Remove only this fixture's allocated directory when its scope closes.
                 *
                 * @param path - Temporary directory path allocated for this fixture's SQLite files.
                 * @returns Effect that removes the temporary directory and its contents.
                 */
                (path) =>
                    Effect.sync(
                        /**
                         * Delete fixture files after their clients have been finalized.
                         *
                         * @returns Undefined once the fixture directory has been recursively deleted.
                         */
                        () => rmSync(path, { recursive: true, force: true })
                    )
            );
            let url = local;
            if (dialect === 'postgres') {
                const admin = Context.get(yield* Layer.build(pg(local)), SqlClient.SqlClient);
                const name = `producer_${randomUUID().replaceAll('-', '')}`;
                yield* admin`CREATE DATABASE ${admin(name)} TEMPLATE template0`;
                yield* Effect.addFinalizer(
                    /**
                     * Drop the uniquely named test database after its clients close.
                     *
                     * @returns Effect that drops the uniquely named disposable PostgreSQL database.
                     */
                    () => admin`DROP DATABASE ${admin(name)}`.pipe(Effect.orDie)
                );
                const database = new URL(local);
                database.pathname = `/${name}`;
                url = database.href;
            }
            /**
             * Open an independent client against the same fixture state to model competing processes.
             *
             * @returns Scoped effect producing an independent SQL client for the fixture database.
             */
            const connect = () =>
                Layer.build(
                    dialect === 'postgres'
                        ? pg(url)
                        : SqliteClient.layer({ filename: join(directory, 'producer.sqlite') })
                ).pipe(
                    Effect.map(
                        /**
                         * Extract the scoped SQL client without rebuilding its layer.
                         *
                         * @param context - Built layer context holding the acquired SQL client service.
                         * @returns Extracted SQL client instance from the built layer context.
                         */
                        (context) => Context.get(context, SqlClient.SqlClient)
                    )
                );
            const sql = yield* connect();
            yield* migrate(
                dialect,
                yield* load(fileURLToPath(new URL(`../../../storage/migrations/${dialect}`, import.meta.url)))
            ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
            /**
             * Acquire a fresh producer incarnation with an explicit tenant and logical-runtime boundary.
             *
             * @param connection - SQL client used to persist and query the producer's incarnation.
             * @param owner - Tenant identifier bound to the acquired producer layer.
             * @param runtime - Logical runtime name persisted alongside the producer incarnation.
             * @returns Scoped effect yielding a freshly built hook producer instance.
             */
            const build = (connection = sql, owner = tenant, runtime = logical) =>
                Layer.build(
                    hookProducer(dialect, runtime).pipe(
                        Layer.provide(Layer.succeed(SqlClient.SqlClient, connection)),
                        Layer.provide(Layer.succeed(CurrentTenant, { id: owner }))
                    )
                ).pipe(
                    Effect.map(
                        /**
                         * Return the producer whose incarnation was just persisted.
                         *
                         * @param context - Built layer context holding the newly instantiated hook producer.
                         * @returns Extracted hook producer service bound to the persisted incarnation.
                         */
                        (context) => Context.get(context, HookProducer)
                    )
                );
            const feed = Context.get(
                yield* Layer.build(
                    hookStorage(dialect).pipe(
                        Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
                        Layer.provide(Layer.succeed(CurrentTenant, { id: tenant }))
                    )
                ),
                HookChangeFeed
            );
            const allowed = yield* Ref.make(true);
            const verdict = yield* Ref.make<HookProducerStatus>('unresolved');
            const override = yield* Ref.make<HookProducerBinding | undefined>(undefined);
            const binds = yield* Ref.make(0);
            const boundTenants = yield* Ref.make<ReadonlyArray<TenantId>>([]);
            const reconciliations = yield* Ref.make(0);
            const policy = HookProducerPolicy.of({
                /**
                 * Record captured tenant attribution and return the policy snapshot for a fresh attempt.
                 *
                 * @param capturedTenant - Tenant identifier captured by the producer layer at build time.
                 * @param _runtime - Logical runtime name associated with the attempt.
                 * @param incarnation - Persisted incarnation identifier of the calling producer.
                 * @param target - Lifecycle or readiness target requested for journaling.
                 * @returns Effect yielding the authoritative policy binding or failing with HookDenied.
                 */
                bind: (capturedTenant, _runtime, incarnation, target) =>
                    Effect.gen(
                        /** Apply live denial before supplying either the normal or deliberately altered binding. */ function* () {
                            // Retain captured tenant attribution even for denial, without deriving it from ambient caller state.
                            yield* Ref.update(
                                binds,
                                /**
                                 * Count binding decisions to detect accidental rebinding on replay.
                                 *
                                 * @param n - Previous count of policy bind invocations.
                                 * @returns Incremented policy bind invocation count.
                                 */
                                (n) => n + 1
                            );
                            yield* Ref.update(
                                boundTenants,
                                /**
                                 * Retain tenant attribution for isolation assertions.
                                 *
                                 * @param tenants - Previously recorded tenant identifiers from earlier bind calls.
                                 * @returns Updated list appending the current captured tenant identifier.
                                 */
                                (tenants) => [...tenants, capturedTenant]
                            );
                            if (!(yield* Ref.get(allowed))) return yield* new HookDenied({ reason: 'policy-denied' });
                            return (yield* Ref.get(override)) ?? binding(incarnation, target);
                        }
                    ),
                /**
                 * Recheck current permission even when an attempt already exists or is terminal.
                 *
                 * @returns Effect that succeeds when the fixture allows operations or fails with HookDenied.
                 */
                authorize: () =>
                    Effect.gen(
                        /** Model revocation independently of the persisted policy snapshot. */ function* () {
                            if (!(yield* Ref.get(allowed))) return yield* new HookDenied({ reason: 'policy-denied' });
                        }
                    ),
                /**
                 * Supply an owner-controlled status without invoking the original mutation again.
                 *
                 * @returns Effect incrementing the reconciliation counter and yielding the configured owner verdict.
                 */
                reconcile: () =>
                    Ref.update(
                        reconciliations,
                        /**
                         * Count authoritative lookups to detect terminal replay.
                         *
                         * @param n - Previous count of authoritative reconciliation lookups.
                         * @returns Incremented reconciliation lookup count.
                         */
                        (n) => n + 1
                    ).pipe(Effect.zipRight(Ref.get(verdict))),
            });
            /**
             * Run a journal operation under this fixture's synthetic owner authority.
             *
             * @param effect - Journal effect requiring a hook producer policy service.
             * @returns Effect with the fixture's synthetic producer policy provided.
             */
            const run = <A, E>(effect: Effect.Effect<A, E, HookProducerPolicy>) =>
                effect.pipe(Effect.provideService(HookProducerPolicy, policy));
            return {
                sql,
                connect,
                build,
                feed,
                policy,
                run,
                allowed,
                verdict,
                override,
                binds,
                boundTenants,
                reconciliations,
                producer: yield* build(),
            };
        }
    );

/** Capture callback-visible journal evidence without pretending a callback return is a state commit. */
interface KernelCallbackEvidence {
    readonly slot: string;
    readonly request: string | null;
    readonly status: HookProducerStatus | 'unadmitted';
    readonly projection: HookProducerBinding['projection'];
}

/**
 * Compose the real kernel with the fixture's SQL producer, independently controllable admission and confirmation.
 *
 * @param f - Underlying SQL storage and synthetic policy fixture built for the active dialect.
 * @param contradictoryInstall - Whether the policy intentionally mutates the install projection generation to trigger a contradiction.
 * @returns Scoped effect yielding the wired kernel, module builders, and callback/finalization probes.
 */
const kernelFixture = (f: Effect.Effect.Success<ReturnType<typeof fixture>>, contradictoryInstall = false) =>
    Effect.gen(
        /** Capture host services at layer construction, keeping later caller context out of provenance decisions. */ function* () {
            // Admission, mutation callbacks and finalization are observed separately: none alone proves durable publication.
            const confirmationFails = yield* Ref.make(false);
            const forcedRequest = yield* Ref.make<string | undefined>(undefined);
            const requests = yield* Ref.make(1000);
            const callbacks = yield* Ref.make<ReadonlyArray<KernelCallbackEvidence>>([]);
            const finalized = yield* Ref.make<ReadonlyArray<string>>([]);
            const policy = HookProducerPolicy.of({
                ...f.policy,
                /**
                 * Use only the kernel-owned transition; retain the fixture's classification and denial controls.
                 *
                 * @param owner - Tenant identifier captured by the producer layer.
                 * @param runtime - Logical runtime identifier associated with the journaled mutation.
                 * @param incarnation - Persisted incarnation identifier of the calling producer.
                 * @param target - Requested kernel lifecycle or readiness target.
                 * @returns Effect yielding the kernel-projected policy binding or failing with HookDenied.
                 */
                bind: (owner, runtime, incarnation, target) =>
                    Effect.gen(
                        /** Missing mutation context is not permission to fall back to synthetic lifecycle provenance. */ function* () {
                            const mutation = yield* Effect.serviceOption(KernelMutation);
                            if (Option.isNone(mutation)) return yield* new HookDenied({ reason: 'policy-denied' });
                            // Synthetic classification is reusable, but it must never supply a kernel transition.
                            const classification = yield* f.policy.bind(owner, runtime, incarnation, target);
                            if (
                                contradictoryInstall &&
                                target.kind === 'module.lifecycle' &&
                                target.operation === 'install' &&
                                mutation.value.projection.kind === 'module.lifecycle'
                            )
                                return {
                                    ...classification,
                                    projection: {
                                        ...mutation.value.projection,
                                        identity: { ...mutation.value.projection.identity, generation: 99 },
                                    },
                                };
                            return { ...classification, projection: mutation.value.projection };
                        }
                    ),
            });
            const producer = HookProducer.of({
                ...f.producer,
                /**
                 * Fail before SQL confirmation without changing admission or callback behavior.
                 *
                 * @param request - Retained request UUID awaiting durable confirmation.
                 * @returns Effect delegating to SQL confirmation or failing with HookOutboxFailure when faults are armed.
                 */
                confirm: (request) =>
                    Effect.gen(
                        /** Keep retained intent unresolved to model a failed commit acknowledgement boundary. */ function* () {
                            // Only confirmation is withheld; the original admission and callback must remain independently observable.
                            if (yield* Ref.get(confirmationFails))
                                return yield* new HookOutboxFailure({ reason: 'unavailable' });
                            return yield* f.producer.confirm(request);
                        }
                    ),
            });
            const kernel = Context.get(
                yield* Layer.build(
                    KernelLive(logical).pipe(
                        Layer.provide(
                            Layer.succeed(KernelProducer, {
                                producer,
                                policy,
                                requestId: Effect.gen(
                                    /** Allocate distinct intents unless a test deliberately supplies a retained duplicate. */ function* () {
                                        // Forced identities exercise replay fences without advancing the fresh-request sequence.
                                        const forced = yield* Ref.get(forcedRequest);
                                        if (forced !== undefined) return forced;
                                        return id(
                                            yield* Ref.updateAndGet(
                                                requests,
                                                /**
                                                 * Advance the fixture UUID counter.
                                                 *
                                                 * @param n - Previous synthetic request UUID counter value.
                                                 * @returns Incremented request counter value.
                                                 */
                                                (n) => n + 1
                                            )
                                        );
                                    }
                                ),
                            })
                        ),
                        Layer.provide(
                            Layer.succeed(KernelAuthority, {
                                /**
                                 * Host admission is allowed so journal policy remains the independent failure boundary.
                                 *
                                 * @returns Void effect unconditionally granting host-level kernel admission.
                                 */
                                admit: () => Effect.void,
                                /**
                                 * All fixture callers are authorized; production authorization is not bypassed by source edits.
                                 *
                                 * @returns Void effect unconditionally authorizing fixture callers.
                                 */
                                authorize: () => Effect.void,
                            })
                        )
                    )
                ),
                Kernel
            );
            /**
             * Provide a concrete caller per public operation without rebuilding the captured kernel layer.
             *
             * @param effect - Kernel operation effect requiring a Caller service.
             * @returns Effect with a concrete human fixture caller provided.
             */
            const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                effect.pipe(
                    Effect.provideService(Caller, {
                        kind: 'human',
                        tenant,
                        subject: SubjectId.make(id(2)),
                        session: SessionId.make(id(3)),
                    })
                );
            /**
             * Inspect the real retained request from inside a module callback, including teardown without admission.
             *
             * @param slot - Colon-delimited identifier of the module lifecycle callback being observed.
             * @returns Effect appending the observed mutation status and projection to the callback log.
             */
            const record = (slot: string): Effect.Effect<void, KernelError> =>
                Effect.gen(
                    /** A callback must observe a kernel mutation context, never invent its own request or transition. */ function* () {
                        // Inspect evidence at the callback boundary instead of inferring admission from public success.
                        const mutation = yield* Effect.serviceOption(KernelMutation);
                        if (Option.isNone(mutation))
                            return yield* new KernelError({ module: 'fixture', reason: 'invalid-contract' });
                        const current = mutation.value;
                        const status: KernelCallbackEvidence['status'] =
                            current.request === null
                                ? 'unadmitted'
                                : (yield* f.producer.inspect(current.request).pipe(
                                      Effect.provideService(HookProducerPolicy, policy),
                                      Effect.mapError(
                                          /**
                                           * Preserve the callback's typed kernel failure channel on journal inspection failure.
                                           *
                                           * @returns Typed KernelError representing a journal inspection failure inside the callback.
                                           */
                                          () => new KernelError({ module: 'fixture', reason: 'module-failed' })
                                      )
                                  )).status;
                        yield* Ref.update(
                            callbacks,
                            /**
                             * Retain exactly the policy-bound transition visible during the callback.
                             *
                             * @param previous - Previously captured callback evidence entries.
                             * @returns Updated callback evidence array including the current mutation observation.
                             */
                            (previous) => [
                                ...previous,
                                { slot, request: current.request, status, projection: current.projection },
                            ]
                        );
                    }
                );
            /**
             * Build a scoped executable module with typed hook failures and independently observable resource release.
             *
             * @param name - Module identifier used in the manifest and callback labels.
             * @param extra - Optional manifest field overrides such as version or dependencies.
             * @param failures - Optional fault-injection flags controlling lifecycle hook outcomes.
             * @param failures.activate - Whether the activate hook fails with a typed KernelError.
             * @param failures.deactivate - Whether the deactivate hook fails with a typed KernelError.
             * @param failures.interruptDeactivate - Whether the deactivate hook interrupts itself after running.
             * @param failures.ready - Optional mutable flag that fails the ready hook when set to true.
             * @returns Executable scoped ModuleDefinition instrumented with evidence hooks and finalizers.
             */
            const definition = (
                name = 'fixture',
                extra: Partial<KernelManifest> = {},
                failures: {
                    readonly activate?: boolean;
                    readonly deactivate?: boolean;
                    readonly interruptDeactivate?: boolean;
                    readonly ready?: Ref.Ref<boolean>;
                } = {}
            ): ModuleDefinition => {
                // Lifecycle faults are injected independently of manifest identity so journal bindings stay comparable.
                const manifest: KernelManifest = {
                    id: name,
                    version: '1.0.0',
                    trust: 'first-party',
                    isolation: 'in-process',
                    dependencies: [],
                    provides: [],
                    requires: [],
                    migrations: [],
                    restartRequired: false,
                    ...extra,
                };
                /**
                 * Record the mutation before optionally reporting a typed module failure.
                 *
                 * @param slot - Lifecycle phase name recorded alongside the module identity.
                 * @param fails - Whether the hook fails with a typed KernelError after recording evidence.
                 * @returns Effect recording callback evidence and optionally failing with KernelError.
                 */
                const hook = (slot: string, fails = false) =>
                    record(`${name}:${manifest.version}:${slot}`).pipe(
                        Effect.zipRight(
                            fails
                                ? Effect.fail(new KernelError({ module: name, reason: 'module-failed' }))
                                : Effect.void
                        )
                    );
                return {
                    manifest,
                    compatibleWith: '1.0.0',
                    validate: Effect.void,
                    layer: Layer.scoped(
                        KernelModule,
                        Effect.gen(
                            /** Resource finalization is observable even when deactivation or durable admission fails. */ function* () {
                                yield* hook('build');
                                // A failing deactivate hook must not own or suppress actual resource finalization.
                                yield* Effect.addFinalizer(
                                    /**
                                     * Release once per acquired incarnation, independently of the lifecycle hook result.
                                     *
                                     * @returns Effect recording physical release of this module incarnation in the finalized list.
                                     */
                                    () =>
                                        Ref.update(
                                            finalized,
                                            /**
                                             * Keep module/version identity so update cleanup cannot release the candidate instead.
                                             *
                                             * @param previous - Previously recorded finalized module version strings.
                                             * @returns Updated list appending the newly finalized module and version.
                                             */
                                            (previous) => [...previous, `${name}:${manifest.version}`]
                                        )
                                );
                                return KernelModule.of({
                                    providers: new Map(),
                                    install: hook('install'),
                                    activate: hook('activate', failures.activate),
                                    ready: hook('ready').pipe(
                                        Effect.zipRight(
                                            failures.ready === undefined
                                                ? Effect.void
                                                : Ref.get(failures.ready).pipe(
                                                      Effect.flatMap(
                                                          /**
                                                           * Fail health only when armed, so dependent modules can first become active.
                                                           *
                                                           * @param fails - Current armed state of the ready health-failure flag.
                                                           * @returns Failing KernelError effect when armed, or Effect.void when healthy.
                                                           */
                                                          (fails) =>
                                                              fails
                                                                  ? Effect.fail(
                                                                        new KernelError({
                                                                            module: name,
                                                                            reason: 'module-failed',
                                                                        })
                                                                    )
                                                                  : Effect.void
                                                      )
                                                  )
                                        )
                                    ),
                                    deactivate: hook('deactivate', failures.deactivate).pipe(
                                        Effect.zipRight(failures.interruptDeactivate ? Effect.interrupt : Effect.void)
                                    ),
                                });
                            }
                        )
                    ),
                };
            };
            /**
             * Bring one module to active using public lifecycle operations and real SQL intent/confirmation boundaries.
             *
             * @param module - Module definition to register, validate, install, and activate.
             * @returns Scoped effect driving the module from registration through activation.
             */
            const start = (module: ModuleDefinition) =>
                run(
                    Effect.gen(
                        /** Registration ownership stays with the caller's scope for explicit cascade/disposal tests. */ function* () {
                            // Do not add a helper-local scope: it would remove the module before the caller can test teardown.
                            yield* kernel.register(module);
                            yield* kernel.validate(module.manifest.id);
                            yield* kernel.install(module.manifest.id);
                            yield* kernel.activate(module.manifest.id);
                        }
                    )
                );
            return { kernel, policy, run, definition, start, callbacks, finalized, confirmationFails, forcedRequest };
        }
    );

for (const dialect of ['sqlite', 'postgres'] as const)
    describe(`producer journal prerequisite ${dialect}`, /** Register the same journal invariants for both SQL dialects. */ () => {
        // The same lifecycle evidence must survive both dialects; no in-memory journal stands in for SQL confirmation.
        it.scoped(
            'kernel publishes exact transitions in commit order and deduplicates same-generation ready',
            /**
             * Verify callback admission, retained provenance and ready incarnation identity on the real SQL feed.
             *
             * @returns Scoped effect asserting committed lifecycle order and ready deduplication.
             */
            () =>
                Effect.gen(
                    /** Public kernel state, callback observations and SQL facts must describe the same transitions. */ function* () {
                        // Callback-time unresolved intent must later agree with committed feed order and actual kernel generations.
                        const f = yield* fixture(dialect);
                        const k = yield* kernelFixture(f);
                        yield* k.start(k.definition());
                        const receipt = yield* k.run(k.kernel.ready);
                        expect(receipt).toMatchObject({ runtimeId: logical, emitted: true });
                        expect(yield* k.run(k.kernel.ready)).toEqual({ ...receipt, emitted: false });
                        const observed = yield* Ref.get(k.callbacks);
                        expect(observed).toHaveLength(5);
                        for (const callback of observed) {
                            expect(callback.request).not.toBeNull();
                            expect(callback.status).toBe('unresolved');
                            if (callback.request === null)
                                return yield* new KernelError({ module: 'fixture', reason: 'invalid-contract' });
                            const retained = yield* f.producer
                                .inspect(callback.request)
                                .pipe(Effect.provideService(HookProducerPolicy, k.policy));
                            expect(retained.status).toBe('committed');
                            expect(retained.attempt.binding.projection).toEqual(callback.projection);
                        }
                        const page = yield* f.feed.read(0, 100);
                        expect(
                            page.events.map(
                                /**
                                 * Preserve append order, not request allocation order.
                                 *
                                 * @param root0 - Feed entry pairing a sequence cursor with its committed hook event.
                                 * @param root0.event - Committed hook event whose projection is extracted.
                                 * @returns Lifecycle or platform-ready projection published by the event.
                                 */
                                ({ event }) => event.projection
                            )
                        ).toEqual([
                            {
                                kind: 'module.lifecycle',
                                operation: 'register',
                                identity: { module: 'fixture', version: '1.0.0', generation: 1 },
                                from: null,
                                to: 'registered',
                            },
                            {
                                kind: 'module.lifecycle',
                                operation: 'validate',
                                identity: { module: 'fixture', version: '1.0.0', generation: 1 },
                                from: 'registered',
                                to: 'validated',
                            },
                            {
                                kind: 'module.lifecycle',
                                operation: 'install',
                                identity: { module: 'fixture', version: '1.0.0', generation: 1 },
                                from: 'validated',
                                to: 'installed',
                            },
                            {
                                kind: 'module.lifecycle',
                                operation: 'activate',
                                identity: { module: 'fixture', version: '1.0.0', generation: 2 },
                                from: 'installed',
                                to: 'active',
                            },
                            {
                                kind: 'module.lifecycle',
                                operation: 'ready',
                                identity: { module: 'fixture', version: '1.0.0', generation: 2 },
                                from: 'active',
                                to: 'ready',
                            },
                            {
                                kind: 'platform.ready',
                                runtimeId: f.producer.runtime.incarnation,
                                generation: receipt.generation,
                            },
                        ]);
                        for (const [index, { event }] of page.events.entries()) {
                            expect(event).toMatchObject({
                                tenant,
                                resource: 'kernel.lifecycle',
                                resourceId: f.producer.runtime.incarnation,
                                purpose: 'fixture.lifecycle',
                                profile: 'restricted',
                                operation: 'protected',
                                sequence: index + 1,
                                commit: event.id,
                            });
                        }
                        expect(yield* k.kernel.durability).toEqual({ state: 'healthy', unconfirmed: [] });
                        expect(yield* f.feed.read(page.cursor, 100)).toEqual({ cursor: page.cursor, events: [] });
                    }
                )
        );

        it.scoped(
            'kernel interruption during deactivate still finalizes the scope and records physical inactivity',
            /**
             * Cancellation may stop a hook, never the resource finalizers or the actual inactive transition.
             *
             * @returns Scoped effect verifying resource finalization and inactive journaling after interruption.
             */
            () =>
                Effect.gen(
                    /** Interrupt only after the hook starts so this exercises the owned-release boundary. */ function* () {
                        // Cancellation must not transfer resource ownership back to an unfinished deactivation hook.
                        const f = yield* fixture(dialect);
                        const k = yield* kernelFixture(f);
                        const started = yield* Deferred.make<void>();
                        const released = yield* Ref.make(0);
                        const original = k.definition();
                        const definition: ModuleDefinition = {
                            ...original,
                            layer: Layer.scoped(
                                KernelModule,
                                Effect.gen(
                                    /** A single resource outlives its cancellable deactivation hook. */ function* () {
                                        // Register cleanup before installing the never-ending hook so cancellation still has a physical release witness.
                                        yield* Effect.addFinalizer(
                                            /**
                                             * The finalizer is independent of journal and callback success.
                                             *
                                             * @returns Effect incrementing the physical resource release counter.
                                             */
                                            () =>
                                                Ref.update(
                                                    released,
                                                    /**
                                                     * Count physical release, not attempted deactivation.
                                                     *
                                                     * @param n - Previous count of physical resource releases.
                                                     * @returns Incremented physical release count.
                                                     */
                                                    (n) => n + 1
                                                )
                                        );
                                        return KernelModule.of({
                                            providers: new Map(),
                                            install: Effect.void,
                                            activate: Effect.void,
                                            ready: Effect.void,
                                            deactivate: Deferred.succeed(started, undefined).pipe(
                                                Effect.zipRight(Effect.never)
                                            ),
                                        });
                                    }
                                )
                            ),
                        };
                        yield* k.start(definition);
                        const before = yield* f.feed.read(0, 100);
                        const fiber = yield* k.run(k.kernel.deactivate('fixture')).pipe(Effect.fork);
                        yield* Deferred.await(started);
                        expect(Exit.isInterrupted(yield* Fiber.interrupt(fiber))).toBe(true);
                        expect(yield* Ref.get(released)).toBe(1);
                        expect(yield* k.kernel.snapshot).toEqual([
                            { module: 'fixture', version: '1.0.0', state: 'inactive' },
                        ]);
                        expect(
                            (yield* f.feed.read(before.cursor, 100)).events.map(
                                /**
                                 * Inspect committed physical state rather than the cancelled public return.
                                 *
                                 * @param root0 - Feed entry emitted after the deactivation fiber was interrupted.
                                 * @param root0.event - Committed hook event recording the physical deactivation.
                                 * @returns Lifecycle projection recorded for the interrupted deactivation.
                                 */
                                ({ event }) => event.projection
                            )
                        ).toEqual([
                            {
                                kind: 'module.lifecycle',
                                operation: 'deactivate',
                                identity: { module: 'fixture', version: '1.0.0', generation: 3 },
                                from: 'active',
                                to: 'inactive',
                            },
                        ]);
                        expect(yield* k.kernel.durability).toEqual({ state: 'recovery-required', unconfirmed: [] });
                        yield* k.run(k.kernel.ready).pipe(Effect.flip);
                        expect(yield* Ref.get(released)).toBe(1);
                    }
                )
        );

        for (const disposal of ['allowed', 'denied', 'interrupted'] as const)
            it.scoped(
                `kernel cascaded scoped removal finalizes all resources with disposal ${disposal}`,
                /**
                 * Compare mandatory physical teardown with admitted facts, never fabricating denied transitions.
                 *
                 * @returns Scoped effect verifying dependent-first teardown and admission behavior under disposal.
                 */
                () =>
                    Effect.gen(
                        /** Only the provider registration scope closes; its live dependent must still be removed first. */ function* () {
                            const f = yield* fixture(dialect);
                            const k = yield* kernelFixture(f);
                            const denyDisposal = disposal === 'denied';
                            const owner = yield* Effect.acquireRelease(
                                Scope.make(),
                                /**
                                 * Avoid leaking a failed assertion's registration scope.
                                 *
                                 * @param scope - Registration scope holding the provider module lifecycle.
                                 * @returns Effect closing the registration scope cleanly on test teardown.
                                 */
                                (scope) => Scope.close(scope, Exit.void)
                            );
                            // Combine denied admission with a typed teardown failure to prove disposal is unconditional.
                            yield* k
                                .start(
                                    k.definition(
                                        'provider',
                                        {},
                                        {
                                            deactivate: denyDisposal,
                                        }
                                    )
                                )
                                .pipe(Scope.extend(owner));
                            yield* k.start(
                                k.definition(
                                    'consumer',
                                    { dependencies: [{ id: 'provider', version: '1.0.0' }] },
                                    { interruptDeactivate: disposal === 'interrupted' }
                                )
                            );
                            const before = yield* f.feed.read(0, 100);
                            yield* Ref.set(f.allowed, !denyDisposal);
                            yield* Scope.close(owner, Exit.void);
                            expect(yield* k.kernel.snapshot).toEqual([]);
                            expect(yield* Ref.get(k.finalized)).toEqual(['consumer:1.0.0', 'provider:1.0.0']);
                            const after = yield* f.feed.read(before.cursor, 100);
                            const cleanup = (yield* Ref.get(k.callbacks)).slice(-2);
                            expect(
                                cleanup.map(
                                    /**
                                     * Identify dependent-first teardown hooks.
                                     *
                                     * @param root0 - Callback evidence entry recorded during cascaded teardown.
                                     * @param root0.slot - Lifecycle callback slot label identifying module, version, and phase.
                                     * @returns Callback slot string for ordering assertions.
                                     */
                                    ({ slot }) => slot
                                )
                            ).toEqual(['consumer:1.0.0:deactivate', 'provider:1.0.0:deactivate']);
                            if (denyDisposal) {
                                expect(after.events).toEqual([]);
                                for (const callback of cleanup)
                                    expect(callback).toMatchObject({ request: null, status: 'unadmitted' });
                                expect(yield* k.kernel.durability).toMatchObject({ state: 'recovery-required' });
                                expect(
                                    yield* f.sql`SELECT * FROM hook_producer_attempt WHERE state = 'unresolved'`
                                ).toHaveLength(0);
                            } else {
                                expect(
                                    after.events.map(
                                        /**
                                         * Retain actual intermediate inactive states, not a direct synthetic deletion.
                                         *
                                         * @param root0 - Feed entry emitted during cascaded provider and consumer teardown.
                                         * @param root0.event - Committed hook event carrying the teardown transition.
                                         * @returns Lifecycle projection showing each intermediate deactivation or unregistration.
                                         */
                                        ({ event }) => event.projection
                                    )
                                ).toMatchObject([
                                    {
                                        operation: 'deactivate',
                                        identity: { module: 'consumer' },
                                        from: 'active',
                                        to: 'inactive',
                                    },
                                    {
                                        operation: 'unregister',
                                        identity: { module: 'consumer' },
                                        from: 'inactive',
                                        to: null,
                                    },
                                    {
                                        operation: 'deactivate',
                                        identity: { module: 'provider' },
                                        from: 'active',
                                        to: 'inactive',
                                    },
                                    {
                                        operation: 'unregister',
                                        identity: { module: 'provider' },
                                        from: 'inactive',
                                        to: null,
                                    },
                                ]);
                                for (const callback of cleanup) expect(callback.status).toBe('unresolved');
                                expect(yield* k.kernel.durability).toEqual({
                                    state: disposal === 'interrupted' ? 'recovery-required' : 'healthy',
                                    unconfirmed: [],
                                });
                            }
                        }
                    )
            );

        it.scoped(
            'kernel records dependent failure cleanup as actual transitions without confirming failed ready',
            /**
             * Trigger a provider health failure after its consumer is active and inspect cascade evidence.
             *
             * @returns Scoped effect verifying cascaded failure transitions and unconfirmed ready intents.
             */
            () =>
                Effect.gen(
                    /** Failure transitions can commit while the failed ready intents remain explicitly unresolved. */ function* () {
                        // Arm health failure only after both modules are active so dependent-first physical cleanup is observable.
                        const f = yield* fixture(dialect);
                        const k = yield* kernelFixture(f);
                        const failHealth = yield* Ref.make(false);
                        yield* k.start(k.definition('provider', {}, { ready: failHealth }));
                        yield* k.start(
                            k.definition('consumer', { dependencies: [{ id: 'provider', version: '1.0.0' }] })
                        );
                        const before = yield* f.feed.read(0, 100);
                        yield* Ref.set(failHealth, true);
                        expect(yield* Effect.flip(k.run(k.kernel.ready))).toMatchObject({
                            _tag: 'KernelError',
                            reason: 'module-failed',
                        });
                        expect(yield* k.kernel.snapshot).toMatchObject([
                            { module: 'provider', state: 'failed' },
                            { module: 'consumer', state: 'failed' },
                        ]);
                        expect(yield* Ref.get(k.finalized)).toEqual(['consumer:1.0.0', 'provider:1.0.0']);
                        const after = yield* f.feed.read(before.cursor, 100);
                        expect(
                            after.events.map(
                                /**
                                 * Exclude uncommitted health checks while retaining physical failure cleanup.
                                 *
                                 * @param root0 - Feed entry committed after the provider ready health check failed.
                                 * @param root0.event - Committed hook event describing one failure-cleanup transition.
                                 * @returns Lifecycle projection for the dependent or provider cleanup transition.
                                 */
                                ({ event }) => event.projection
                            )
                        ).toMatchObject([
                            {
                                operation: 'deactivate',
                                identity: { module: 'consumer' },
                                from: 'active',
                                to: 'inactive',
                            },
                            { operation: 'ready', identity: { module: 'consumer' }, from: 'inactive', to: 'failed' },
                            {
                                operation: 'deactivate',
                                identity: { module: 'provider' },
                                from: 'active',
                                to: 'inactive',
                            },
                            { operation: 'ready', identity: { module: 'provider' }, from: 'inactive', to: 'failed' },
                        ]);
                        const durability = yield* k.kernel.durability;
                        expect(durability.state).toBe('recovery-required');
                        expect(durability.unconfirmed).toHaveLength(2);
                        for (const request of durability.unconfirmed)
                            expect(
                                (yield* f.producer
                                    .inspect(request)
                                    .pipe(Effect.provideService(HookProducerPolicy, k.policy))).status
                            ).toBe('unresolved');
                        const callbacks = yield* Ref.get(k.callbacks);
                        expect(yield* Effect.flip(k.run(k.kernel.recover('provider')))).toMatchObject({
                            reason: 'recovery-required',
                        });
                        expect(yield* Effect.flip(k.run(k.kernel.ready))).toMatchObject({
                            reason: 'recovery-required',
                        });
                        expect(yield* Ref.get(k.callbacks)).toEqual(callbacks);
                    }
                )
        );

        for (const failConfirmation of [false, true])
            it.scoped(
                `kernel update commits the swap and finalizes old code when cleanup fails and confirmation ${failConfirmation ? 'fails' : 'succeeds'}`,
                /**
                 * Distinguish public cleanup failure from a committed swap, including independent confirmation loss.
                 *
                 * @returns Scoped effect verifying active swap, old finalization, and durability under cleanup failure.
                 */
                () =>
                    Effect.gen(
                        /** Old finalizers must run after the state write even when neither later acknowledgement succeeds. */ function* () {
                            // A failed public update can still have swapped active code; inspect state and journal independently.
                            const f = yield* fixture(dialect);
                            const k = yield* kernelFixture(f);
                            yield* k.start(k.definition('fixture', {}, { deactivate: true }));
                            const before = yield* f.feed.read(0, 100);
                            yield* Ref.set(k.confirmationFails, failConfirmation);
                            expect(
                                yield* Effect.flip(
                                    k.run(k.kernel.update('fixture', k.definition('fixture', { version: '1.0.1' })))
                                )
                            ).toMatchObject({
                                _tag: 'KernelError',
                                reason: failConfirmation ? 'recovery-required' : 'module-failed',
                            });
                            expect(yield* k.kernel.snapshot).toEqual([
                                { module: 'fixture', version: '1.0.1', state: 'active' },
                            ]);
                            expect(yield* Ref.get(k.finalized)).toEqual(['fixture:1.0.0']);
                            const after = yield* f.feed.read(before.cursor, 100);
                            expect(
                                after.events.map(
                                    /**
                                     * A failed public call still publishes an acknowledged committed swap.
                                     *
                                     * @param root0 - Feed entry emitted during the failed-cleanup module update.
                                     * @param root0.event - Committed hook event carrying the update projection.
                                     * @returns Lifecycle projection for the acknowledged module swap.
                                     */
                                    ({ event }) => event.projection
                                )
                            ).toEqual(
                                failConfirmation
                                    ? []
                                    : [
                                          {
                                              kind: 'module.lifecycle',
                                              operation: 'update',
                                              identity: { module: 'fixture', version: '1.0.1', generation: 3 },
                                              from: 'active',
                                              to: 'active',
                                          },
                                      ]
                            );
                            const cleanup = (yield* Ref.get(k.callbacks)).at(-1);
                            if (cleanup === undefined || cleanup.request === null)
                                return yield* new KernelError({ module: 'fixture', reason: 'invalid-contract' });
                            expect(cleanup.slot).toBe('fixture:1.0.0:deactivate');
                            expect(cleanup.status).toBe(failConfirmation ? 'unresolved' : 'committed');
                            const retained = yield* f.producer
                                .inspect(cleanup.request)
                                .pipe(Effect.provideService(HookProducerPolicy, k.policy));
                            expect(retained.status).toBe(failConfirmation ? 'unresolved' : 'committed');
                            expect(retained.attempt.binding.projection).toMatchObject({
                                operation: 'update',
                                identity: { version: '1.0.1' },
                                from: 'active',
                                to: 'active',
                            });
                            const durability = yield* k.kernel.durability;
                            expect(durability.state).toBe('recovery-required');
                            expect(durability.unconfirmed).toEqual(failConfirmation ? [cleanup.request] : []);
                            yield* Ref.set(k.confirmationFails, false);
                        }
                    )
            );

        for (const admission of ['denied', 'duplicate', 'contradictory'] as const)
            it.scoped(
                `kernel ${admission} intent fails closed and sticky recovery never replays callbacks`,
                /**
                 * Reject admission before module effects, then prove permission restoration does not authorize replay.
                 *
                 * @returns Scoped effect verifying closed failure on rejected intents and sticky recovery behavior.
                 */
                () =>
                    Effect.gen(
                        /** A duplicate retained attempt is status evidence only, including when it was never committed. */ function* () {
                            // Restoring policy must not turn sticky recovery state into permission to replay module callbacks.
                            const f = yield* fixture(dialect);
                            const k = yield* kernelFixture(f, admission === 'contradictory');
                            yield* k.run(k.kernel.register(k.definition()));
                            yield* k.run(k.kernel.validate('fixture'));
                            if (admission === 'duplicate') {
                                const request = id(2000);
                                yield* f.producer
                                    .begin(request, {
                                        kind: 'module.lifecycle',
                                        module: 'fixture',
                                        operation: 'install',
                                    })
                                    .pipe(
                                        Effect.provideService(HookProducerPolicy, k.policy),
                                        Effect.provideService(KernelMutation, {
                                            request,
                                            projection: {
                                                kind: 'module.lifecycle',
                                                operation: 'install',
                                                identity: { module: 'fixture', version: '1.0.0', generation: 1 },
                                                from: 'validated',
                                                to: 'installed',
                                            },
                                        })
                                    );
                                yield* Ref.set(k.forcedRequest, request);
                            } else if (admission === 'denied') yield* Ref.set(f.allowed, false);
                            const before = yield* f.feed.read(0, 100);
                            expect(yield* Effect.flip(k.run(k.kernel.install('fixture')))).toMatchObject({
                                _tag: 'KernelError',
                                reason: 'recovery-required',
                            });
                            expect(yield* k.kernel.snapshot).toEqual([
                                { module: 'fixture', version: '1.0.0', state: 'validated' },
                            ]);
                            expect(yield* Ref.get(k.callbacks)).toEqual([]);
                            yield* Ref.set(f.allowed, true);
                            yield* Ref.set(k.forcedRequest, undefined);
                            for (const operation of [
                                k.kernel.install('fixture'),
                                k.kernel.ready,
                                k.kernel.workflow('fixture'),
                                k.kernel.recover('fixture'),
                            ])
                                expect(yield* Effect.flip(k.run(operation))).toMatchObject({
                                    reason: 'recovery-required',
                                });
                            expect(yield* Ref.get(k.callbacks)).toEqual([]);
                            expect(yield* Ref.get(f.reconciliations)).toBe(0);
                            expect(yield* f.feed.read(before.cursor, 100)).toEqual({
                                cursor: before.cursor,
                                events: [],
                            });
                            const durability = yield* k.kernel.durability;
                            expect(durability.state).toBe('recovery-required');
                            expect(durability.unconfirmed).toHaveLength(1);
                            if (admission === 'duplicate')
                                expect(
                                    (yield* f.producer
                                        .inspect(id(2000))
                                        .pipe(Effect.provideService(HookProducerPolicy, k.policy))).status
                                ).toBe('unresolved');
                            else
                                expect(
                                    yield* f.sql`SELECT * FROM hook_producer_attempt WHERE state = 'unresolved'`
                                ).toHaveLength(0);
                        }
                    )
            );

        it.scoped(
            'persists a fresh incarnation on every build and grants callback eligibility only once',
            /**
             * Exercise restart identity and one-time callback eligibility.
             *
             * @returns Scoped effect verifying unique incarnations per build and single-winner attempt eligibility.
             */
            () =>
                Effect.gen(
                    /** Compare persisted attempts across independently scoped producer acquisitions. */ function* () {
                        const f = yield* fixture(dialect);
                        const owner = yield* Effect.acquireRelease(
                            Scope.make(),
                            /**
                             * Close the first owner to model process disposal before restart.
                             *
                             * @param scope - First producer owner scope modeling an independently disposable process.
                             * @returns Effect closing the owner scope when the test finishes.
                             */
                            (scope) => Scope.close(scope, Exit.void)
                        );
                        const connection = yield* f.connect().pipe(Scope.extend(owner));
                        const first = yield* f.build(connection).pipe(Scope.extend(owner));
                        const started = yield* f.run(first.begin(id(10), lifecycle));
                        expect(started).toMatchObject({ fresh: true, status: 'unresolved' });
                        expect(started.attempt).toEqual({
                            id: id(10),
                            tenant,
                            runtime: logical,
                            incarnation: first.runtime.incarnation,
                            target: lifecycle,
                            binding: binding(first.runtime.incarnation, lifecycle),
                        });
                        expect(yield* f.run(first.begin(id(10), lifecycle))).toEqual({ ...started, fresh: false });
                        expect(yield* f.feed.read(0, 100)).toEqual({ cursor: 0, events: [] });
                        yield* Scope.close(owner, Exit.void);
                        const restarted = yield* f.build(yield* f.connect());
                        const rebuilt = yield* f.build(f.sql);
                        expect(
                            new Set(
                                [f.producer, first, restarted, rebuilt].map(
                                    /**
                                     * Compare persisted incarnation IDs rather than object identity.
                                     *
                                     * @param p - Acquired hook producer instance built against the fixture storage.
                                     * @returns Persisted incarnation UUID assigned to that producer build.
                                     */
                                    (p) => p.runtime.incarnation
                                )
                            ).size
                        ).toBe(4);
                        for (const producer of [restarted, rebuilt]) {
                            expect(producer.runtime.logical).toBe(logical);
                            expect(Schema.is(Schema.UUID)(producer.runtime.incarnation)).toBe(true);
                            expect(yield* f.run(producer.begin(id(10), lifecycle))).toEqual({
                                ...started,
                                fresh: false,
                            });
                            expect(yield* f.run(producer.inspect(id(10)))).toEqual({
                                attempt: started.attempt,
                                status: 'unresolved',
                            });
                            expect(yield* Effect.flip(f.run(producer.confirm(id(10))))).toMatchObject({
                                reason: 'conflict',
                            });
                        }
                        expect(yield* Ref.get(f.binds)).toBe(1);
                        expect(yield* Ref.get(f.boundTenants)).toEqual([tenant]);
                        expect(
                            yield* f.sql`SELECT incarnation FROM hook_runtime WHERE tenant = ${tenant}`
                        ).toHaveLength(4);
                        expect(yield* f.sql`SELECT state FROM hook_producer_attempt`).toEqual([
                            { state: 'unresolved' },
                        ]);
                        expect(yield* f.feed.read(0, 100)).toEqual({ cursor: 0, events: [] });
                        // Racing one retained UUID must not grant two callers permission to execute the mutation.
                        const raced = yield* f.run(
                            Effect.all([rebuilt.begin(id(11), lifecycle), rebuilt.begin(id(11), lifecycle)], {
                                concurrency: 'unbounded',
                            })
                        );
                        expect(
                            raced
                                .map(
                                    /**
                                     * Count which contender won callback eligibility.
                                     *
                                     * @param attempt - Result returned by one concurrent begin call racing on the same request UUID.
                                     * @returns Whether that contender won callback execution eligibility.
                                     */
                                    (attempt) => attempt.fresh
                                )
                                .sort()
                        ).toEqual([false, true]);
                        expect(
                            yield* f.sql`SELECT request FROM hook_producer_attempt WHERE request = ${id(11)}`
                        ).toHaveLength(1);
                    }
                )
        );

        it.scoped(
            'reconciles only authoritative status after restart; terminal replay never reclassifies or republishes',
            /**
             * Exercise status reconciliation without replaying a mutation after restart.
             *
             * @returns Scoped effect verifying restart reconciliation and immutability of terminal attempt verdicts.
             */
            () =>
                Effect.gen(
                    /** Verify terminal facts cannot change when the synthetic authority later changes its answer. */ function* () {
                        // Reconciliation consults authority only for unresolved attempts; terminal replay cannot reclassify evidence.
                        const f = yield* fixture(dialect);
                        for (const request of [id(10), id(11), id(12)])
                            yield* f.run(f.producer.begin(request, lifecycle));
                        const restarted = yield* f.build(yield* f.connect());
                        expect(yield* f.run(restarted.reconcile(id(10)))).toBe('unresolved');
                        expect(yield* f.feed.read(0, 100)).toEqual({ cursor: 0, events: [] });
                        yield* Ref.set(f.verdict, 'committed');
                        expect(yield* f.run(restarted.reconcile(id(10)))).toBe('committed');
                        yield* Ref.set(f.verdict, 'abandoned');
                        expect(yield* f.run(restarted.reconcile(id(11)))).toBe('abandoned');
                        expect(yield* f.run(restarted.reconcile(id(10)))).toBe('committed');
                        yield* Ref.set(f.verdict, 'committed');
                        expect(yield* f.run(restarted.reconcile(id(11)))).toBe('abandoned');
                        expect(yield* Effect.flip(f.run(f.producer.confirm(id(11))))).toMatchObject({
                            reason: 'conflict',
                        });
                        expect(yield* f.run(f.producer.confirm(id(10)))).toBe('committed');
                        expect(yield* f.run(f.producer.confirm(id(10)))).toBe('committed');
                        expect(yield* Ref.get(f.reconciliations)).toBe(3);
                        const feed = yield* f.feed.read(0, 100);
                        expect(feed.cursor).toBe(1);
                        expect(feed.events).toHaveLength(1);
                        expect(feed.events[0]?.event.id).toBe(id(10));
                        expect((yield* f.run(restarted.begin(id(11), lifecycle))).fresh).toBe(false);
                        expect((yield* f.run(restarted.inspect(id(12)))).status).toBe('unresolved');
                        expect(yield* f.sql`SELECT * FROM hook_delivery`).toHaveLength(0);
                    }
                )
        );

        it.scoped(
            'stages the exact immutable policy binding, not a later classification or caller substitution',
            /**
             * Exercise immutable classification and tenant/runtime isolation.
             *
             * @returns Scoped effect verifying binding immutability and tenant/runtime boundary isolation.
             */
            () =>
                Effect.gen(
                    /** Change live policy after begin and verify the original binding remains the published fact. */ function* () {
                        // Confirmation publishes the admitted snapshot, while live authorization remains independently revocable.
                        const f = yield* fixture(dialect);
                        const started = yield* f.run(f.producer.begin(id(10), lifecycle));
                        yield* Ref.set(f.override, {
                            purpose: 'fixture.changed',
                            profile: 'baseline',
                            operation: 'ordinary',
                            projection: {
                                kind: 'module.lifecycle',
                                operation: 'activate',
                                identity: { module: 'foreign', version: '9.8.7', generation: 99 },
                                from: 'inactive',
                                to: 'ready',
                            },
                        });
                        expect(yield* f.run(f.producer.begin(id(10), lifecycle))).toEqual({ ...started, fresh: false });
                        expect(
                            yield* Effect.flip(f.run(f.producer.begin(id(10), { ...lifecycle, operation: 'ready' })))
                        ).toMatchObject({ reason: 'conflict' });
                        expect(yield* f.run(f.producer.confirm(id(10)))).toBe('committed');
                        expect((yield* f.feed.read(0, 100)).events).toEqual([
                            {
                                cursor: 1,
                                event: {
                                    format: 1,
                                    id: id(10),
                                    commit: id(10),
                                    tenant,
                                    resource: 'kernel.lifecycle',
                                    resourceId: f.producer.runtime.incarnation,
                                    purpose: 'fixture.lifecycle',
                                    profile: 'restricted',
                                    operation: 'protected',
                                    sequence: 1,
                                    projection: started.attempt.binding.projection,
                                },
                            },
                        ]);
                        const foreign = yield* f.build(f.sql, TenantId.make(id(90)));
                        expect(yield* Effect.flip(f.run(foreign.inspect(id(10))))).toMatchObject({
                            reason: 'policy-denied',
                        });
                        const otherLogical = yield* f.build(f.sql, tenant, 'fixture.other');
                        expect(yield* Effect.flip(f.run(otherLogical.inspect(id(10))))).toMatchObject({
                            reason: 'policy-denied',
                        });
                        yield* Ref.set(f.override, undefined);
                        const foreignAttempt = yield* f.run(foreign.begin(id(10), lifecycle));
                        expect(foreignAttempt.fresh).toBe(true);
                        expect(foreignAttempt.attempt.tenant).toBe(TenantId.make(id(90)));
                        expect(yield* Ref.get(f.boundTenants)).toEqual([tenant, TenantId.make(id(90))]);
                        expect((yield* f.feed.read(0, 100)).events).toHaveLength(1);
                    }
                )
        );

        it.scoped(
            'allows only one ready fact per incarnation/generation but a fresh incarnation can become ready',
            /**
             * Exercise ready-fact uniqueness separately from restart identity.
             *
             * @returns Scoped effect verifying ready-fact uniqueness across generations and incarnations.
             */
            () =>
                Effect.gen(
                    /** Compare duplicate requests, new generations and new incarnations against the feed. */ function* () {
                        // Request uniqueness is weaker than ready identity: separate requests cannot publish the same incarnation/generation twice.
                        const f = yield* fixture(dialect);
                        for (const request of [id(10), id(11)]) yield* f.run(f.producer.begin(request, ready()));
                        yield* f.run(f.producer.confirm(id(10)));
                        yield* f.run(f.producer.confirm(id(10)));
                        expect(yield* Effect.flip(f.run(f.producer.confirm(id(11))))).toMatchObject({
                            reason: 'conflict',
                        });
                        expect((yield* f.run(f.producer.inspect(id(11)))).status).toBe('unresolved');
                        yield* f.run(f.producer.begin(id(12), ready(2)));
                        yield* f.run(f.producer.confirm(id(12)));
                        const restarted = yield* f.build(yield* f.connect());
                        yield* f.run(restarted.begin(id(13), ready()));
                        yield* f.run(restarted.confirm(id(13)));
                        const events = (yield* f.feed.read(0, 100)).events.map(
                            /**
                             * Inspect facts independently of their feed cursors.
                             *
                             * @param root0 - Feed entry pairing a cursor with one published readiness event.
                             * @param root0.event - Published hook event extracted from the feed page.
                             * @returns Unwrapped hook event object.
                             */
                            ({ event }) => event
                        );
                        expect(
                            events.map(
                                /**
                                 * Check contiguous publication order after duplicate confirmation.
                                 *
                                 * @param event - Published hook event from the change feed.
                                 * @returns Monotonic producer sequence number assigned to the event.
                                 */
                                (event) => event.sequence
                            )
                        ).toEqual([1, 2, 3]);
                        expect(
                            events.map(
                                /**
                                 * Compare the incarnation/generation identity preserved in each ready fact.
                                 *
                                 * @param event - Published hook event from the change feed.
                                 * @returns Readiness projection containing the incarnation runtimeId and generation.
                                 */
                                (event) => event.projection
                            )
                        ).toEqual([
                            { kind: 'platform.ready', runtimeId: f.producer.runtime.incarnation, generation: 1 },
                            { kind: 'platform.ready', runtimeId: f.producer.runtime.incarnation, generation: 2 },
                            { kind: 'platform.ready', runtimeId: restarted.runtime.incarnation, generation: 1 },
                        ]);
                        yield* Ref.set(f.verdict, 'committed');
                        expect(yield* Effect.flip(f.run(restarted.reconcile(id(11))))).toMatchObject({
                            reason: 'conflict',
                        });
                        expect((yield* f.feed.read(0, 100)).events).toHaveLength(3);
                    }
                )
        );

        it.scoped(
            'rolls back staged feed, cursor and status when the final status write fails, then retries atomically',
            /**
             * Exercise all-or-nothing publication when the final journal update fails.
             *
             * @returns Scoped effect verifying atomic rollback on status-write failure and clean retry.
             */
            () =>
                Effect.gen(
                    /** Inject a database failure at the final status write, then retry after removing it. */ function* () {
                        const f = yield* fixture(dialect);
                        yield* f.run(f.producer.begin(id(10), lifecycle));
                        // Fail after publication staging to prove status, feed and cursor share one transaction.
                        if (dialect === 'sqlite')
                            yield* f.sql`CREATE TRIGGER producer_fail BEFORE UPDATE OF state ON hook_producer_attempt WHEN NEW.state = 'committed' BEGIN SELECT RAISE(ABORT, 'synthetic producer failure'); END`;
                        else {
                            yield* f.sql`CREATE FUNCTION producer_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic producer failure'; END $$`;
                            yield* f.sql`CREATE TRIGGER producer_fail BEFORE UPDATE OF state ON hook_producer_attempt FOR EACH ROW WHEN (NEW.state = 'committed') EXECUTE FUNCTION producer_fail()`;
                        }
                        for (const operation of [f.producer.confirm(id(10)), f.producer.reconcile(id(10))]) {
                            yield* Ref.set(f.verdict, 'committed');
                            expect(yield* Effect.flip(f.run(operation))).toMatchObject({ reason: 'unavailable' });
                            expect((yield* f.run(f.producer.inspect(id(10)))).status).toBe('unresolved');
                            expect(yield* f.feed.read(0, 100)).toEqual({ cursor: 0, events: [] });
                            expect(yield* f.sql`SELECT * FROM hook_event`).toHaveLength(0);
                            expect(yield* f.sql`SELECT sequence FROM hook_producer_head`).toEqual([
                                { sequence: dialect === 'postgres' ? '0' : 0 },
                            ]);
                        }
                        if (dialect === 'sqlite') yield* f.sql`DROP TRIGGER producer_fail`;
                        else yield* f.sql`DROP TRIGGER producer_fail ON hook_producer_attempt`;
                        expect(yield* f.run(f.producer.reconcile(id(10)))).toBe('committed');
                        expect(yield* f.run(f.producer.confirm(id(10)))).toBe('committed');
                        const feed = yield* f.feed.read(0, 100);
                        expect(feed.cursor).toBe(1);
                        expect(
                            feed.events.map(
                                /**
                                 * Compare cursor and producer sequence to detect partial rollback gaps.
                                 *
                                 * @param root0 - Feed entry emitted after the retried atomic commit succeeds.
                                 * @param root0.cursor - Feed cursor assigned to the committed entry.
                                 * @param root0.event - Committed hook event holding the request id and producer sequence.
                                 * @returns Tuple of feed cursor, event identifier, and producer sequence number.
                                 */
                                ({ cursor, event }) => [cursor, event.id, event.sequence]
                            )
                        ).toEqual([[1, id(10), 1]]);
                    }
                )
        );

        it.scoped(
            'rechecks current authority for duplicate, inspection, confirmation and terminal reconciliation',
            /**
             * Exercise live revocation for both unresolved and terminal attempts.
             *
             * @returns Scoped effect verifying live permission rechecks before and after terminal commit.
             */
            () =>
                Effect.gen(
                    /** Revoke authority around confirmation to prove replay never bypasses permission checks. */ function* () {
                        // Test denial both before and after a terminal commit so retained status cannot act as authorization.
                        const f = yield* fixture(dialect);
                        yield* f.run(f.producer.begin(id(10), lifecycle));
                        yield* Ref.set(f.allowed, false);
                        for (const operation of [
                            f.producer.begin(id(11), lifecycle),
                            f.producer.begin(id(10), lifecycle),
                            f.producer.inspect(id(10)),
                            f.producer.inspect(id(99)),
                            f.producer.confirm(id(10)),
                            f.producer.confirm(id(99)),
                            f.producer.reconcile(id(10)),
                            f.producer.reconcile(id(99)),
                        ])
                            expect(
                                yield* Effect.flip(
                                    f.run<Effect.Effect.Success<typeof operation>, HookDenied | HookOutboxFailure>(
                                        operation
                                    )
                                )
                            ).toMatchObject({
                                _tag: 'HookDenied',
                                reason: 'policy-denied',
                            });
                        expect(yield* f.feed.read(0, 100)).toEqual({ cursor: 0, events: [] });
                        expect(yield* f.sql`SELECT state FROM hook_producer_attempt`).toEqual([
                            { state: 'unresolved' },
                        ]);
                        yield* Ref.set(f.allowed, true);
                        yield* f.run(f.producer.confirm(id(10)));
                        yield* Ref.set(f.allowed, false);
                        for (const operation of [
                            f.producer.begin(id(10), lifecycle),
                            f.producer.confirm(id(10)),
                            f.producer.reconcile(id(10)),
                        ])
                            expect(
                                yield* Effect.flip(
                                    f.run<Effect.Effect.Success<typeof operation>, HookDenied | HookOutboxFailure>(
                                        operation
                                    )
                                )
                            ).toMatchObject({
                                reason: 'policy-denied',
                            });
                        expect(yield* Ref.get(f.reconciliations)).toBe(0);
                        expect((yield* f.feed.read(0, 100)).events).toHaveLength(1);
                        expect(
                            yield* Effect.flip(
                                f.producer.begin(id(12), lifecycle).pipe(Effect.provide(HookProducerDeny))
                            )
                        ).toMatchObject({ reason: 'policy-denied' });
                    }
                )
        );

        it.scoped(
            'rejects malformed requests, targets and bindings before journaling or publishing',
            /**
             * Exercise validation and independent transaction requirements.
             *
             * @returns Scoped effect verifying input validation, transaction rejection, and defect containment.
             */
            () =>
                Effect.gen(
                    /** Submit malformed and forged inputs and verify none become durable intent or feed facts. */ function* () {
                        const f = yield* fixture(dialect);
                        for (const request of ['', 'not-a-uuid']) {
                            for (const operation of [
                                f.producer.begin(request, lifecycle),
                                f.producer.inspect(request),
                                f.producer.confirm(request),
                                f.producer.reconcile(request),
                            ])
                                expect(
                                    yield* Effect.flip(
                                        f.run<Effect.Effect.Success<typeof operation>, HookDenied | HookOutboxFailure>(
                                            operation
                                        )
                                    )
                                ).toMatchObject({
                                    reason: 'invalid',
                                });
                        }
                        for (const target of [
                            { ...ready(), generation: 0 },
                            { ...ready(), generation: 1.5 },
                            { ...lifecycle, module: 'INVALID' },
                            { ...lifecycle, purpose: 'caller.classification' },
                        ])
                            expect(yield* Effect.flip(f.run(f.producer.begin(id(10), target)))).toMatchObject({
                                reason: 'invalid',
                            });
                        for (const altered of [
                            { ...binding(f.producer.runtime.incarnation, lifecycle), purpose: 'INVALID' },
                            { ...binding(f.producer.runtime.incarnation, lifecycle), extra: 'not-metadata' },
                            {
                                ...binding(f.producer.runtime.incarnation, ready()),
                                projection: { kind: 'platform.ready' as const, runtimeId: id(90), generation: 1 },
                            },
                            binding(f.producer.runtime.incarnation, ready(2)),
                            binding(f.producer.runtime.incarnation, lifecycle),
                        ]) {
                            yield* Ref.set(f.override, altered);
                            expect(yield* Effect.flip(f.run(f.producer.begin(id(10), ready())))).toMatchObject({
                                reason: 'invalid',
                            });
                        }
                        const invalidVersion = binding(f.producer.runtime.incarnation, lifecycle);
                        if (invalidVersion.projection.kind === 'module.lifecycle') {
                            Reflect.set(invalidVersion.projection.identity, 'version', 'latest');
                            yield* Ref.set(f.override, invalidVersion);
                            expect(yield* Effect.flip(f.run(f.producer.begin(id(10), lifecycle)))).toMatchObject({
                                reason: 'invalid',
                            });
                        }
                        for (const projection of [
                            {
                                kind: 'module.lifecycle' as const,
                                operation: 'ready' as const,
                                identity,
                                from: 'installed' as const,
                                to: 'active' as const,
                            },
                            {
                                kind: 'module.lifecycle' as const,
                                operation: 'activate' as const,
                                identity: { ...identity, module: 'foreign' },
                                from: 'installed' as const,
                                to: 'active' as const,
                            },
                            {
                                kind: 'module.lifecycle' as const,
                                operation: 'activate' as const,
                                identity,
                                from: 'active' as const,
                                to: 'active' as const,
                            },
                        ]) {
                            yield* Ref.set(f.override, {
                                purpose: 'fixture.lifecycle',
                                profile: 'restricted',
                                operation: 'protected',
                                projection,
                            });
                            expect(yield* Effect.flip(f.run(f.producer.begin(id(10), lifecycle)))).toMatchObject({
                                reason: 'invalid',
                            });
                        }
                        expect(yield* Effect.flip(f.run(f.producer.inspect(id(99))))).toMatchObject({
                            reason: 'policy-denied',
                        });
                        expect(yield* Effect.flip(f.build(f.sql, tenant, 'INVALID'))).toMatchObject({
                            reason: 'invalid',
                        });
                        // Even an owned outer SQL transaction must not swallow the journal's independent intent commit.
                        for (const operation of [
                            f.producer.begin(id(20), lifecycle),
                            f.producer.inspect(id(20)),
                            f.producer.confirm(id(20)),
                            f.producer.reconcile(id(20)),
                        ])
                            expect(
                                yield* Effect.flip(
                                    f.run(
                                        f.sql.withTransaction<
                                            HookProducerPolicy,
                                            HookDenied | HookOutboxFailure,
                                            Effect.Effect.Success<typeof operation>
                                        >(operation)
                                    )
                                )
                            ).toMatchObject({ reason: 'transaction-active' });
                        expect(yield* Effect.flip(f.sql.withTransaction(f.build()))).toMatchObject({
                            reason: 'transaction-active',
                        });
                        const defect = yield* Effect.flip(
                            f.producer.begin(id(21), lifecycle).pipe(
                                Effect.provideService(HookProducerPolicy, {
                                    ...f.policy,
                                    /**
                                     * Simulate a policy defect whose private cause must not escape the boundary.
                                     *
                                     * @returns Effect that immediately dies with an internal sentinel defect.
                                     */
                                    bind: () => Effect.die('private-producer-policy-canary'),
                                })
                            )
                        );
                        expect(defect).toMatchObject({ _tag: 'HookOutboxFailure', reason: 'unavailable' });
                        expect(JSON.stringify(defect)).not.toContain('private-producer-policy-canary');
                        expect(yield* f.sql`SELECT * FROM hook_producer_attempt`).toHaveLength(0);
                        expect(yield* f.feed.read(0, 100)).toEqual({ cursor: 0, events: [] });
                    }
                )
        );

        it.scoped(
            'deduplicates matching and fences contradictory stale reconciliation on separate clients',
            /**
             * Exercise terminal compare-and-set fencing across clients.
             *
             * @returns Scoped effect verifying compare-and-set fencing for concurrent stale reconciliations.
             */
            () =>
                Effect.gen(
                    /** Pause a reconciliation while another client commits the same retained request. */ function* () {
                        const f = yield* fixture(dialect);
                        const second = yield* f.build(yield* f.connect());
                        for (const [request, verdict] of [
                            [id(10), 'committed'],
                            [id(11), 'abandoned'],
                        ] as const) {
                            yield* f.run(f.producer.begin(request, lifecycle));
                            const entered = yield* Deferred.make<void>();
                            const release = yield* Deferred.make<void>();
                            const stale = yield* second.reconcile(request).pipe(
                                Effect.provideService(HookProducerPolicy, {
                                    ...f.policy,
                                    /**
                                     * Hold an owner verdict until a competing confirmation has committed.
                                     *
                                     * @returns Effect pausing until released and then yielding the staged stale verdict.
                                     */
                                    reconcile: () =>
                                        Deferred.succeed(entered, undefined).pipe(
                                            Effect.zipRight(Deferred.await(release)),
                                            Effect.as(verdict)
                                        ),
                                }),
                                Effect.either,
                                Effect.fork
                            );
                            yield* Deferred.await(entered);
                            // Both authorities have read unresolved; the stale result cannot overwrite this commit.
                            yield* f.run(f.producer.confirm(request));
                            yield* Deferred.succeed(release, undefined);
                            expect(yield* Fiber.join(stale)).toMatchObject(
                                verdict === 'committed'
                                    ? { _tag: 'Right', right: 'committed' }
                                    : { _tag: 'Left', left: { reason: 'conflict' } }
                            );
                            expect((yield* f.run(second.inspect(request))).status).toBe('committed');
                        }
                        expect(
                            (yield* f.feed.read(0, 100)).events.map(
                                /**
                                 * Detect duplicate publication from stale matching verdicts.
                                 *
                                 * @param root0 - Feed entry published after resolving concurrent reconciliation races.
                                 * @param root0.event - Committed hook event whose request identifier is inspected.
                                 * @returns Request UUID of the published hook event.
                                 */
                                ({ event }) => event.id
                            )
                        ).toEqual([id(10), id(11)]);
                    }
                )
        );
    });
