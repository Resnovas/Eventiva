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

import { createHash } from 'node:crypto';
import * as RunnerHealth from '@effect/cluster/RunnerHealth';
import * as ClusterWorkflowEngine from '@effect/cluster/ClusterWorkflowEngine';
import { RunnerAddress } from '@effect/cluster/RunnerAddress';
import { RunnerStorage } from '@effect/cluster/RunnerStorage';
import * as Runners from '@effect/cluster/Runners';
import { Sharding } from '@effect/cluster/Sharding';
import * as ShardId from '@effect/cluster/ShardId';
import * as ShardingConfig from '@effect/cluster/ShardingConfig';
import * as SocketRunner from '@effect/cluster/SocketRunner';
import * as SqlMessageStorage from '@effect/cluster/SqlMessageStorage';
import * as SqlRunnerStorage from '@effect/cluster/SqlRunnerStorage';
import { SocketServer, SocketServerError } from '@effect/platform/SocketServer';
import { NodeClusterSocket } from '@effect/platform-node';
import * as RpcSerialization from '@effect/rpc/RpcSerialization';
import { SqlClient, type SqlError } from '@effect/sql';
import { Context, Data, Deferred, Effect, Layer, Option, PrimaryKey, Schema, Scope } from 'effect';
import type { WorkflowEngine } from '@effect/workflow/WorkflowEngine';
import { ClusterActionsLive } from './cluster-actions.ts';
import { type DeploymentProfile, shardingConfig } from './cluster-profile.ts';

/** Observe this runner and its compute group without exposing runner storage mutations. */
export class ClusterStatus extends Context.Tag('@eventiva/server/ClusterStatus')<
    ClusterStatus,
    { readonly snapshot: Effect.Effect<ClusterSnapshot> }
>() {}

/** Point-in-time local ownership and group health; unavailable distinguishes storage failure from zero healthy peers. */
export interface ClusterSnapshot {
    readonly status: 'healthy' | 'degraded' | 'draining' | 'unavailable';
    readonly expectedRunners: number;
    readonly healthyRunners: number;
    readonly registeredRunners: number;
    /**
     * Registered action-group runners, this one included, whose recorded registration is missing or differs from
     * this runner's current one. Such a peer can own shards whose entity types this runner does not serve, so any
     * nonzero count keeps status from being healthy.
     */
    readonly mismatchedRunners: number;
    readonly ownedShards: ReadonlyArray<number>;
    readonly activeEntities: number;
    readonly mailboxCapacity: number;
    readonly shardWeight: number;
}

/**
 * Hash the registration a runner serves for the action shard group: the group name, shard count and the sorted,
 * de-duplicated entity types (including Workflow engine entities). Registration order and repeats do not change it;
 * any added, removed or renamed type, or a different shard count, does. Pure and deterministic, so peers built from
 * the same composition always agree.
 */
export const registrationFingerprint = (shards: number, entityTypes: Iterable<string>): string =>
    createHash('sha256')
        .update(JSON.stringify({ group: 'eventiva-actions', shards, entityTypes: [...new Set(entityTypes)].sort() }))
        .digest('hex');

/**
 * Startup refusal raised before readiness opens, so the runner never registers membership or acquires shard locks.
 * registration-differs: a live runner sharing coordination storage records a different registration, or a live
 * registered action-group runner recorded none. unsupported-dialect: the guard needs PostgreSQL coordination storage.
 * Fields carry counts and entity type names only, never peer addresses, fingerprints or connection details.
 */
export class ClusterRegistrationMismatch extends Data.TaggedError('ClusterRegistrationMismatch')<{
    /** Whether a live peer's registration differs or the coordination dialect cannot run the guard. */
    readonly reason: 'registration-differs' | 'unsupported-dialect';
    /** Live peers whose recorded fingerprint differs from this runner's. */
    readonly differentRunners: number;
    /** Live registered action-group peers with no recorded registration, for example a build without this guard. */
    readonly unrecordedRunners: number;
    /** Sorted entity types this runner would have served. */
    readonly entityTypes: ReadonlyArray<string>;
    /** Types the differing peers record that this runner does not register. */
    readonly missingEntityTypes: ReadonlyArray<string>;
    /** Types this runner registers that no differing peer records. */
    readonly extraEntityTypes: ReadonlyArray<string>;
}> {
    /** Summarize the refusal for logs from the public-safe fields alone. */
    override get message(): string {
        return this.reason === 'unsupported-dialect'
            ? 'Cluster registration guard requires PostgreSQL coordination storage'
            : `${this.differentRunners} live runner(s) record a different registration and ${this.unrecordedRunners} recorded none; missing [${this.missingEntityTypes.join(', ')}], extra [${this.extraEntityTypes.join(', ')}]`;
    }
}

/** One runner's recorded registration, keyed by the upstream host:port runner address. */
export interface RegistrationClaim {
    /** The runner's advertised address in the upstream membership row format, host:port. */
    readonly address: string;
    /** The registrationFingerprint that runner recorded when it passed the startup guard. */
    readonly fingerprint: string;
}

/** Registration observations for status: this runner's current fingerprint and every runner's recorded claim. */
export class ClusterRegistrations extends Context.Tag('@eventiva/server/ClusterRegistrations')<
    ClusterRegistrations,
    {
        /** Recomputed from the types registered so far, so a registration after readiness shows as a mismatch. */
        readonly fingerprint: Effect.Effect<string>;
        /** Every recorded claim in the coordination database; a read failure makes status unavailable. */
        readonly claims: Effect.Effect<ReadonlyArray<RegistrationClaim>, SqlError.SqlError>;
    }
>() {}

/**
 * Decorate Sharding so every entity type registered through it, including the Workflow/<name> entities the
 * workflow engine registers, is added to entityTypes. All other members delegate unchanged.
 */
export const recordEntityTypes = (sharding: Sharding['Type'], entityTypes: Set<string>): Sharding['Type'] =>
    Sharding.of({
        ...sharding,
        /** Record the type, then register it with the real transport. */
        registerEntity: (entity, handlers, options) =>
            Effect.suspend(
                /**
                 * Record when the registration effect runs, so an unexecuted one records nothing. A repeated type,
                 * which upstream ignores but still serves, is recorded once.
                 */ () => {
                    entityTypes.add(entity.type);
                    return sharding.registerEntity(entity, handlers, options);
                }
            ),
    });

/** The service handles each status snapshot samples afresh; membership results are never retained. */
interface StatusServices {
    readonly storage: RunnerStorage['Type'];
    readonly health: RunnerHealth.RunnerHealth['Type'];
    readonly sharding: Sharding['Type'];
    readonly registrations: ClusterRegistrations['Type'];
}

/** The locally sampled part of a snapshot, kept even when shared membership storage cannot be queried. */
interface LocalSample {
    readonly expectedRunners: number;
    readonly ownedShards: ReadonlyArray<number>;
    readonly activeEntities: number;
    readonly mailboxCapacity: number;
    readonly shardWeight: number;
}

/**
 * Probe only action-group members marked healthy in storage, with bounded concurrency, and count members without
 * this runner's registration, which may own shards for types it does not serve.
 */
const probeMembers = (profile: DeploymentProfile, services: StatusServices, base: LocalSample, draining: boolean) =>
    Effect.gen(
        /** Membership alone is not liveness; storage health and a live transport probe must both succeed. */ function* () {
            const { storage, health, registrations } = services;
            // Membership alone is not liveness; storage health and a live transport probe must both succeed.
            const registered = (yield* storage.getRunners).filter(
                /** Other shard groups do not contribute to action capacity. */ ([runner]) =>
                    runner.groups.includes('eventiva-actions')
            );
            const alive = yield* Effect.forEach(
                registered,
                /** Avoid probing runners already declared unhealthy by shared membership storage. */ ([
                    runner,
                    healthy,
                ]) => (healthy ? health.isAlive(runner.address) : Effect.succeed(false)),
                { concurrency: 8 }
            );
            const healthyRunners = alive.filter(Boolean).length;
            const fingerprint = yield* registrations.fingerprint;
            const claims = new Map(
                (yield* registrations.claims).map(
                    /** Index recorded fingerprints by runner address. */ (claim) =>
                        [claim.address, claim.fingerprint] as const
                )
            );
            const mismatchedRunners = registered.filter(
                /** Missing and different claims both count; upstream keys rows by host:port. */ ([runner]) =>
                    claims.get(PrimaryKey.value(runner.address)) !== fingerprint
            ).length;
            return {
                ...base,
                registeredRunners: registered.length,
                healthyRunners,
                mismatchedRunners,
                status: draining
                    ? ('draining' as const)
                    : healthyRunners >= profile.expectedRunners &&
                        base.ownedShards.length > 0 &&
                        mismatchedRunners === 0
                      ? ('healthy' as const)
                      : ('degraded' as const),
            };
        }
    );

/** Sample local state, then bound peer health checks; convert storage failures to unavailable status. */
const statusSnapshot = (profile: DeploymentProfile, services: StatusServices) =>
    Effect.gen(
        /** Sample local state, then bound peer health checks; convert storage failures to unavailable status. */ function* () {
            const { sharding } = services;
            // Preserve local ownership data even if shared membership storage cannot be queried.
            const draining = yield* sharding.isShutdown;
            const ownedShards = Array.from(
                { length: profile.shards },
                /** Cluster shard identifiers start at one. */ (_, i) => i + 1
            ).filter(
                /** Restrict ownership to the configured action group on this runner. */ (id) =>
                    sharding.hasShardId(ShardId.make('eventiva-actions', id))
            );
            const activeEntities = yield* sharding.activeEntityCount;
            const base = {
                expectedRunners: profile.expectedRunners,
                ownedShards,
                activeEntities,
                mailboxCapacity: profile.mailboxCapacity,
                shardWeight: profile.weight,
            };
            return yield* probeMembers(profile, services, base, draining).pipe(
                Effect.catchAll(
                    /** Fail status closed while retaining the separately sampled local metrics. */ () =>
                        Effect.succeed({
                            ...base,
                            status: 'unavailable' as const,
                            registeredRunners: 0,
                            healthyRunners: 0,
                            mismatchedRunners: 0,
                        })
                )
            );
        }
    );

/** Storage failure is unavailable, not an empty-but-healthy cluster; registration mismatch is degraded. */
export const clusterStatus = (profile: DeploymentProfile) =>
    Layer.effect(
        ClusterStatus,
        Effect.gen(
            /** Capture storage, transport health, registration and local shard ownership services for repeated snapshots. */ function* () {
                // Retain service handles, not membership results: each snapshot must observe current cluster health.
                const storage = yield* RunnerStorage;
                const health = yield* RunnerHealth.RunnerHealth;
                const sharding = yield* Sharding;
                const registrations = yield* ClusterRegistrations;
                return {
                    snapshot: statusSnapshot(profile, { storage, health, sharding, registrations }).pipe(
                        Effect.withSpan('cluster.status')
                    ),
                };
            }
        )
    );

/** Coordination-database table of registration claims, created at acquisition like the upstream cluster tables. */
const registrationTable = 'eventiva_cluster_registrations';
/**
 * Arbitrary transaction-scoped advisory lock key that serializes registration claims. Lease-row shard ownership
 * (shardLockDisableAdvisory) takes no advisory locks, so it cannot collide with this key.
 */
const registrationLock = 7243190455118331;
/** A peer's recorded entity types: a JSON array of names, decoded only to name differences in a refusal. */
const EntityTypeList = Schema.parseJson(Schema.Array(Schema.String));

/** Read every recorded claim as control-plane SQL, which never joins an ambient tenant transaction. */
const recordedClaims = (sql: SqlClient.SqlClient) =>
    sql<RegistrationClaim>`SELECT address, fingerprint FROM ${sql(registrationTable)}`.pipe(
        Effect.mapInputContext<never, never>(Context.omit(SqlClient.TransactionConnection))
    );

/** What a registration claim compares and records. */
interface ClaimOptions {
    /** Real membership storage, not the readiness-gated view this claim decides. */
    readonly membership: RunnerStorage['Type'];
    readonly self: RunnerAddress;
    readonly entityTypes: Iterable<string>;
    readonly shards: number;
    readonly lockExpiryMs: number;
}

/** This runner's fixed registration: sorted unique entity types, their fingerprint and its membership row key. */
interface LocalRegistration {
    readonly entityTypes: ReadonlyArray<string>;
    readonly fingerprint: string;
    readonly self: string;
}

/** One recorded claim row, with whether the database clock still considers it recent. */
interface ClaimRow {
    readonly address: string;
    readonly fingerprint: string;
    readonly entity_types: string;
    readonly recent: boolean;
}

/** Read the action-group members other than this runner, keyed by the upstream membership row key. */
const otherMembers = (membership: RunnerStorage['Type'], self: string) =>
    Effect.map(
        membership.getRunners,
        /** Keep only other action-group members' row keys. */ (runners) =>
            new Set(
                runners
                    .filter(
                        /** Only action-group members can own action or workflow shards. */ ([runner]) =>
                            runner.groups.includes('eventiva-actions')
                    )
                    .map(/** Use the upstream membership row key. */ ([runner]) => PrimaryKey.value(runner.address))
                    .filter(/** A restart on the same address replaces its own claim. */ (address) => address !== self)
            )
    );

/** Build the public-safe refusal, naming type differences from recorded type lists only. */
const registrationMismatch = (
    entityTypes: ReadonlyArray<string>,
    differing: ReadonlyArray<ClaimRow>,
    unrecorded: ReadonlyArray<string>
) => {
    const peerTypes = new Set(
        differing.flatMap(
            /** Name differences from recorded type lists only; an unreadable row still differs. */ (row) =>
                Option.getOrElse(
                    Schema.decodeUnknownOption(EntityTypeList)(row.entity_types),
                    /** An unreadable list names no types but keeps the peer counted. */ () => []
                )
        )
    );
    return new ClusterRegistrationMismatch({
        reason: 'registration-differs',
        differentRunners: differing.length,
        unrecordedRunners: unrecorded.length,
        entityTypes,
        missingEntityTypes: [...peerTypes]
            .filter(/** Peer types this runner would not serve. */ (type) => !entityTypes.includes(type))
            .sort(),
        extraEntityTypes:
            differing.length === 0
                ? []
                : entityTypes.filter(/** Local types no differing peer serves. */ (type) => !peerTypes.has(type)),
    });
};

/** Serialize, observe live peers, and either refuse or record this runner's claim. */
const recordClaim = (sql: SqlClient.SqlClient, options: ClaimOptions, local: LocalRegistration) =>
    Effect.gen(
        /** Serialize, observe live peers, and either refuse or record this runner's claim. */ function* () {
            const { entityTypes, fingerprint, self } = local;
            const table = sql(registrationTable);
            yield* sql`SELECT pg_advisory_xact_lock(${registrationLock}::bigint)`;
            yield* sql`CREATE TABLE IF NOT EXISTS ${table} (address TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, entity_types TEXT NOT NULL, claimed_at BIGINT NOT NULL)`;
            const members = yield* otherMembers(options.membership, self);
            const rows =
                yield* sql<ClaimRow>`SELECT address, fingerprint, entity_types, claimed_at > (EXTRACT(EPOCH FROM now()) * 1000)::bigint - ${options.lockExpiryMs} AS recent FROM ${table}`;
            const live = rows.filter(
                /** Keep peers that are members or claimed recently; ignore this runner's previous claim. */ (row) =>
                    row.address !== self && (members.has(row.address) || row.recent)
            );
            const differing = live.filter(
                /** Any fingerprint difference can route a shard to a runner missing its entity type. */ (row) =>
                    row.fingerprint !== fingerprint
            );
            const unrecorded = [...members].filter(
                /** A member without a claim may serve anything, so it cannot be shown compatible. */ (address) =>
                    !rows.some(/** Match the member's claim by address. */ (row) => row.address === address)
            );
            if (differing.length > 0 || unrecorded.length > 0)
                return yield* registrationMismatch(entityTypes, differing, unrecorded);
            yield* sql`INSERT INTO ${table} (address, fingerprint, entity_types, claimed_at)
                        VALUES (${self}, ${fingerprint}, ${JSON.stringify(entityTypes)}, (EXTRACT(EPOCH FROM now()) * 1000)::bigint)
                        ON CONFLICT (address) DO UPDATE SET fingerprint = EXCLUDED.fingerprint, entity_types = EXCLUDED.entity_types, claimed_at = EXCLUDED.claimed_at`;
            yield* sql`DELETE FROM ${table} WHERE address NOT IN ${sql.in([
                self,
                ...live.map(/** Retain every live peer's claim. */ (row) => row.address),
            ])}`;
        }
    );

/**
 * Record this runner's registration in the coordination database, or refuse startup with ClusterRegistrationMismatch
 * while a live peer records a different one. A peer is live while it is a registered action-group member (upstream
 * membership already expires stale heartbeats) or its claim is younger than lockExpiryMs by the database clock, which
 * covers the gap between a peer's claim and its membership registration whatever the local clock skew. Health is not
 * consulted: an unhealthy member keeps heartbeating and regains shards when reachable. A member with no claim, such
 * as a build without this guard, cannot be shown compatible and also refuses. One fresh transaction, even under an
 * ambient tenant transaction, serialized by a transaction-scoped advisory lock so two runners starting together
 * cannot both miss the other's claim, reads membership, compares, upserts this runner's claim and deletes claims that
 * are no longer live so departed runners do not block a later, different deployment.
 */
const claimRegistration = (sql: SqlClient.SqlClient, options: ClaimOptions) =>
    Effect.gen(
        /**
         * Fix the registration once, so the claim, comparison and diagnostics describe the same set, then compare
         * against live peers inside the serialized transaction and claim or refuse.
         */ function* () {
            const entityTypes = [...new Set(options.entityTypes)].sort();
            const fingerprint = registrationFingerprint(options.shards, entityTypes);
            const self = PrimaryKey.value(options.self);
            const claim = recordClaim(sql, options, { entityTypes, fingerprint, self });
            return yield* sql.onDialectOrElse({
                /** Transaction-scoped advisory locks are PostgreSQL-specific; no SQLite-only Cluster is claimed. */
                pg: () => sql.withTransaction(claim),
                /** Fail closed rather than admit a runner whose registration cannot be compared. */
                orElse: () =>
                    Effect.fail(
                        new ClusterRegistrationMismatch({
                            reason: 'unsupported-dialect',
                            differentRunners: 0,
                            unrecordedRunners: 0,
                            entityTypes,
                            missingEntityTypes: [],
                            extraEntityTypes: [],
                        })
                    ),
            });
        }
    ).pipe(
        Effect.mapInputContext<never, never>(Context.omit(SqlClient.TransactionConnection)),
        Effect.withSpan('cluster.registration')
    );

/** The sharding configuration layer every transport piece shares by reference. */
type ShardingConfigLayer = ReturnType<typeof ShardingConfig.layer>;

/** Build the socket transport over one SQL membership store, gating its membership operations on readiness. */
const gatedTransport = (
    config: ShardingConfigLayer,
    preboundSocket: SocketServer['Type'] | undefined,
    ready: Deferred.Deferred<void>,
    membership: RunnerStorage['Type']
) => {
    const protocol = NodeClusterSocket.layerClientProtocol.pipe(Layer.provide(config));
    const health = RunnerHealth.layerPing.pipe(Layer.provide(Runners.layerRpc), Layer.provide(protocol));
    return SocketRunner.layer.pipe(
        Layer.provide(
            preboundSocket ? Layer.succeed(SocketServer, preboundSocket) : NodeClusterSocket.layerSocketServer
        ),
        Layer.provideMerge(health),
        Layer.provide(protocol),
        // Sharding starts its background loops during acquisition. Do not advertise or
        // acquire work until registrations exist and the registration guard has passed.
        Layer.provideMerge(
            Layer.mergeAll(
                Layer.succeed(RunnerStorage, {
                    ...membership,
                    /** Prevent this runner from advertising capacity before its handlers exist. */
                    register: (runner, healthy) =>
                        Effect.zipRight(Deferred.await(ready), membership.register(runner, healthy)),
                    getRunners: Effect.zipRight(Deferred.await(ready), membership.getRunners),
                }),
                SqlMessageStorage.layer
            ).pipe(Layer.provide(config))
        ),
        Layer.provide(config),
        Layer.provide(RpcSerialization.layerNdjson)
    );
};

/**
 * Serialize operations that Effect Cluster sends through one reserved SQL connection. Sharding can release
 * several shards while a heartbeat is running. Other membership operations still use the pool independently.
 *
 * @param membership - The SQL storage instance for one runner.
 * @returns The same membership service with one shared permit for lock operations.
 */
export const serializeShardLocks = (membership: RunnerStorage['Type']) =>
    Effect.gen(
        /** Scope the permit to this storage instance, so different runners can progress independently. */ function* () {
            const exclusive = (yield* Effect.makeSemaphore(1)).withPermits(1);
            return RunnerStorage.of({
                ...membership,
                /** Claim shards without overlapping a heartbeat or release. */
                acquire: (address, shards) => exclusive(membership.acquire(address, shards)),
                /** Keep the heartbeat and lock renewal together on the reserved connection. */
                refresh: (address, shards) => exclusive(membership.refresh(address, shards)),
                /** Queue concurrent shard releases on the same permit. */
                release: (address, shard) => exclusive(membership.release(address, shard)),
                /** Finish earlier lock operations before detaching the runner. */
                releaseAll: (address) => exclusive(membership.releaseAll(address)),
            });
        }
    );

/** The validated transport wiring one runner start shares. */
interface RunnerWiring {
    readonly config: ShardingConfigLayer;
    readonly ready: Deferred.Deferred<void>;
    readonly advertised: RunnerAddress;
    readonly preboundSocket: SocketServer['Type'] | undefined;
}

/**
 * Acquire handlers, workflows and the registration claim before releasing the runner readiness barrier. Real SQL
 * membership is built once: Sharding sees only the gated view, while the guard reads actual membership before
 * readiness can open. Every registering consumer receives the recording Sharding; the transport keeps the original.
 */
const startRunner = <E, R>(
    profile: DeploymentProfile,
    registerWorkflows: Effect.Effect<void, E, R | WorkflowEngine | Scope.Scope>,
    wiring: RunnerWiring
) =>
    Effect.gen(
        /** Build membership, transport and registrations, then open readiness only after the guard passes. */ function* () {
            const storage = yield* Layer.build(SqlRunnerStorage.layer.pipe(Layer.provide(wiring.config)));
            const membership = yield* serializeShardLocks(Context.get(storage, RunnerStorage));
            const built = yield* Layer.build(
                gatedTransport(wiring.config, wiring.preboundSocket, wiring.ready, membership)
            );
            const sql = (yield* SqlClient.SqlClient).withoutTransforms();
            const entityTypes = new Set<string>();
            const registrations = ClusterRegistrations.of({
                fingerprint: Effect.sync(
                    /** Reflect every registration so far, including any made after readiness. */ () =>
                        registrationFingerprint(profile.shards, entityTypes)
                ),
                claims: recordedClaims(sql),
            });
            const shared = Context.add(built, Sharding, recordEntityTypes(Context.get(built, Sharding), entityTypes));
            const context = yield* Layer.build(
                ClusterActionsLive.pipe(
                    Layer.provideMerge(
                        Layer.mergeAll(
                            clusterStatus(profile).pipe(
                                Layer.provide(Layer.succeed(ClusterRegistrations, registrations))
                            ),
                            ClusterWorkflowEngine.layer
                        ).pipe(Layer.provideMerge(Layer.succeedContext(shared)))
                    )
                )
            );
            // A registration or guard failure must leave readiness closed, so background sharding cannot acquire work.
            yield* registerWorkflows.pipe(Effect.provide(context));
            yield* claimRegistration(sql, {
                membership,
                self: wiring.advertised,
                entityTypes,
                shards: profile.shards,
                lockExpiryMs: profile.lockExpiryMs,
            });
            yield* Deferred.succeed(wiring.ready, undefined);
            return context;
        }
    );

/**
 * Common Node transport for EVERY edition. Requires an external SQL client;
 * there is deliberately no memory/noop fallback. All settings are validated
 * before this layer is built. Lease rows avoid session advisory ownership.
 * Readiness opens only after handler and workflow registration and a
 * registration claim that matches every live peer sharing coordination storage.
 */
export const clusterRunner = <E = never, R = never>(
    profile: DeploymentProfile,
    registerWorkflows: Effect.Effect<void, E, R | WorkflowEngine | Scope.Scope> = Effect.void,
    /** Already listening TCP service owned by the caller's scope, never decoded from configuration. */
    preboundSocket?: SocketServer['Type']
) =>
    Layer.unwrapEffect(
        Effect.gen(
            /**
             * Compose SQL-backed transport and gate runner advertisement on registration and its guard. The claim is
             * keyed by the same address shardingConfig advertises, so it matches this runner's membership row.
             */ function* () {
                const ready = yield* Deferred.make<void>();
                const address = preboundSocket?.address;
                if (address && address._tag !== 'TcpAddress')
                    return yield* new SocketServerError({ reason: 'Open', cause: 'Cluster transport requires TCP' });
                const config = ShardingConfig.layer(
                    shardingConfig(address ? { ...profile, port: address.port } : profile)
                );
                const advertised = RunnerAddress.make({ host: profile.host, port: address?.port ?? profile.port });
                return Layer.scopedContext(
                    startRunner(profile, registerWorkflows, { config, ready, advertised, preboundSocket })
                );
            }
        )
    );
