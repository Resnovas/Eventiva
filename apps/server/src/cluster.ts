/**
 * @file apps/server/src/cluster.ts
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

import * as RunnerHealth from '@effect/cluster/RunnerHealth';
import * as ClusterWorkflowEngine from '@effect/cluster/ClusterWorkflowEngine';
import { RunnerStorage } from '@effect/cluster/RunnerStorage';
import * as Runners from '@effect/cluster/Runners';
import { Sharding } from '@effect/cluster/Sharding';
import * as ShardId from '@effect/cluster/ShardId';
import * as ShardingConfig from '@effect/cluster/ShardingConfig';
import * as SocketRunner from '@effect/cluster/SocketRunner';
import * as SqlMessageStorage from '@effect/cluster/SqlMessageStorage';
import * as SqlRunnerStorage from '@effect/cluster/SqlRunnerStorage';
import { NodeClusterSocket } from '@effect/platform-node';
import * as RpcSerialization from '@effect/rpc/RpcSerialization';
import { Context, Deferred, Effect, Layer, Scope } from 'effect';
import type { WorkflowEngine } from '@effect/workflow/WorkflowEngine';
import { ClusterActionsLive } from './cluster-actions.ts';
import { type DeploymentProfile, shardingConfig } from './cluster-profile.ts';

/**
 * Observe this runner and its compute group without exposing runner storage mutations.
 *
 * @since 0.0.1
 * @example
 * const status = yield* (yield* ClusterStatus).snapshot;
 */
export class ClusterStatus extends Context.Tag('@eventiva/server/ClusterStatus')<
    ClusterStatus,
    { readonly snapshot: Effect.Effect<ClusterSnapshot> }
>() {}

/**
 * Point-in-time local ownership and group health; unavailable distinguishes storage failure from zero healthy peers.
 *
 * @since 0.0.1
 * @example
 * const snapshot: ClusterSnapshot = yield* status.snapshot;
 */
export interface ClusterSnapshot {
    readonly status: 'healthy' | 'degraded' | 'draining' | 'unavailable';
    readonly expectedRunners: number;
    readonly healthyRunners: number;
    readonly registeredRunners: number;
    readonly ownedShards: ReadonlyArray<number>;
    readonly activeEntities: number;
    readonly mailboxCapacity: number;
    readonly shardWeight: number;
}

/**
 * Storage failure is unavailable, not an empty-but-healthy cluster.
 *
 * @since 0.0.1
 * @param profile - Validated cluster deployment profile supplying shard counts and expected runner topology.
 * @returns Layer providing `ClusterStatus` snapshots bound to current runner storage and sharding state.
 * @example
 * const layer = clusterStatus(profile);
 */
export const clusterStatus = (profile: DeploymentProfile) =>
    Layer.effect(
        ClusterStatus,
        Effect.gen(
            /** Capture storage, transport health and local shard ownership services for repeated snapshots. */ function* () {
                // Retain service handles, not membership results: each snapshot must observe current cluster health.
                const storage = yield* RunnerStorage;
                const health = yield* RunnerHealth.RunnerHealth;
                const sharding = yield* Sharding;
                return {
                    snapshot: Effect.gen(
                        /** Sample local state, then bound peer health checks; convert storage failures to unavailable status. */ function* () {
                            // Preserve local ownership data even if shared membership storage cannot be queried.
                            const draining = yield* sharding.isShutdown;
                            const ownedShards = Array.from(
                                { length: profile.shards },
                                /**
                                 * Cluster shard identifiers start at one.
                                 *
                                 * @param _ - Unused slot value during dense index generation.
                                 * @param i - Zero-based shard slot offset.
                                 * @returns One-based numeric shard identifier.
                                 */
                                (_, i) => i + 1
                            ).filter(
                                /**
                                 * Restrict ownership to the configured action group on this runner.
                                 *
                                 * @param id - One-based numeric shard identifier to check locally.
                                 * @returns Whether this runner owns the `eventiva-actions` shard `id`.
                                 */
                                (id) => sharding.hasShardId(ShardId.make('eventiva-actions', id))
                            );
                            const activeEntities = yield* sharding.activeEntityCount;
                            const base = {
                                expectedRunners: profile.expectedRunners,
                                ownedShards,
                                activeEntities,
                                mailboxCapacity: profile.mailboxCapacity,
                                shardWeight: profile.weight,
                            };
                            return yield* Effect.gen(
                                /** Probe only action-group members marked healthy in storage, with bounded concurrency. */ function* () {
                                    // Membership alone is not liveness; storage health and a live transport probe must both succeed.
                                    const registered = (yield* storage.getRunners).filter(
                                        /**
                                         * Other shard groups do not contribute to action capacity.
                                         *
                                         * @param root0 - Registered runner tuple returned by `RunnerStorage`.
                                         * @param root0."0" - Registered runner descriptor inspected for group membership.
                                         * @returns Whether the runner participates in the `'eventiva-actions'` group.
                                         */
                                        ([runner]) => runner.groups.includes('eventiva-actions')
                                    );
                                    const alive = yield* Effect.forEach(
                                        registered,
                                        /**
                                         * Avoid probing runners already declared unhealthy by shared membership storage.
                                         *
                                         * @param root0 - Registered runner descriptor paired with its storage health flag.
                                         * @param root0."0" - Runner metadata carrying the RPC probe address.
                                         * @param root0."1" - Whether membership storage currently marks the runner healthy.
                                         * @returns Effect resolving to `true` only if healthy in storage and alive over RPC.
                                         */
                                        ([runner, healthy]) =>
                                            healthy ? health.isAlive(runner.address) : Effect.succeed(false),
                                        { concurrency: 8 }
                                    );
                                    const healthyRunners = alive.filter(Boolean).length;
                                    return {
                                        ...base,
                                        registeredRunners: registered.length,
                                        healthyRunners,
                                        status: draining
                                            ? ('draining' as const)
                                            : healthyRunners >= profile.expectedRunners && ownedShards.length > 0
                                              ? ('healthy' as const)
                                              : ('degraded' as const),
                                    };
                                }
                            ).pipe(
                                Effect.catchAll(
                                    /**
                                     * Fail status closed while retaining the separately sampled local metrics.
                                     *
                                     * @returns Succeeding snapshot marked `'unavailable'` with zeroed remote peer counts.
                                     */
                                    () =>
                                        Effect.succeed({
                                            ...base,
                                            status: 'unavailable' as const,
                                            registeredRunners: 0,
                                            healthyRunners: 0,
                                        })
                                )
                            );
                        }
                    ).pipe(Effect.withSpan('cluster.status')),
                };
            }
        )
    );

/**
 * Common Node transport for EVERY edition. Requires an external SQL client;
 * there is deliberately no memory/noop fallback. All settings are validated
 * before this layer is built. Lease rows avoid session advisory ownership.
 *
 * @since 0.0.1
 * @param profile - Validated cluster deployment profile sizing sharding and transport endpoints.
 * @param registerWorkflows - Optional scoped registration hook run before opening runner readiness.
 * @returns Layer providing Cluster action execution, runner status and workflow engine services.
 * @example
 * const layer = clusterRunner(profile);
 */
export const clusterRunner = <E = never, R = never>(
    profile: DeploymentProfile,
    registerWorkflows: Effect.Effect<void, E, R | WorkflowEngine | Scope.Scope> = Effect.void
) =>
    Layer.unwrapEffect(
        Effect.gen(
            /** Compose SQL-backed transport and gate runner advertisement on handler registration. */ function* () {
                const ready = yield* Deferred.make<void>();
                const config = ShardingConfig.layer(shardingConfig(profile));
                const protocol = NodeClusterSocket.layerClientProtocol.pipe(Layer.provide(config));
                const health = RunnerHealth.layerPing.pipe(Layer.provide(Runners.layerRpc), Layer.provide(protocol));
                // Sharding starts its background loops during acquisition. Do not advertise
                // or acquire work until both action and workflow handlers are registered.
                const runners = Layer.effect(
                    RunnerStorage,
                    Effect.map(
                        RunnerStorage,
                        /**
                         * Delay membership operations until action and workflow registration completes.
                         *
                         * @param storage - Underlying SQL `RunnerStorage` implementation.
                         * @returns Wrapped `RunnerStorage` gating registration and runner discovery on `ready`.
                         */
                        (storage) => ({
                            ...storage,
                            /**
                             * Prevent this runner from advertising capacity before its handlers exist.
                             *
                             * @param runner - Runner record attempting to register cluster capacity.
                             * @param healthy - Initial health flag reported at registration time.
                             * @returns Effect waiting for `ready` before delegating registration to SQL storage.
                             */
                            register: (runner, healthy) =>
                                Deferred.await(ready).pipe(Effect.zipRight(storage.register(runner, healthy))),
                            getRunners: Deferred.await(ready).pipe(Effect.zipRight(storage.getRunners)),
                        })
                    )
                ).pipe(Layer.provide(SqlRunnerStorage.layer));
                const storage = Layer.mergeAll(runners, SqlMessageStorage.layer).pipe(Layer.provide(config));
                const transport = SocketRunner.layer.pipe(
                    Layer.provide(NodeClusterSocket.layerSocketServer),
                    Layer.provideMerge(health),
                    Layer.provide(protocol),
                    Layer.provideMerge(storage),
                    Layer.provide(config),
                    Layer.provide(RpcSerialization.layerNdjson)
                );
                const services = ClusterActionsLive.pipe(
                    Layer.provideMerge(
                        Layer.mergeAll(clusterStatus(profile), ClusterWorkflowEngine.layer).pipe(
                            Layer.provideMerge(transport)
                        )
                    )
                );
                return Layer.scopedContext(
                    Effect.gen(
                        /** Acquire handlers and workflow registrations before releasing the runner readiness barrier. */ function* () {
                            // A registration failure must leave readiness closed, so background sharding cannot acquire work.
                            const context = yield* Layer.build(services);
                            yield* registerWorkflows.pipe(Effect.provide(context));
                            yield* Deferred.succeed(ready, undefined);
                            return context;
                        }
                    )
                );
            }
        )
    );
