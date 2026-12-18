/**
 * @file apps/server/tests/approval-consent.spec.ts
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
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer';
import { SqlClient } from '@effect/sql';
import { describe, expect, it } from '@effect/vitest';
import { define, type ActionSpec, RateLimits } from '@eventiva/contracts/action';
import { ApprovalPreparation } from '@eventiva/contracts/approval';
import { Authorizer, Caller, CallerIdentity } from '@eventiva/contracts/caller';
import { Flags } from '@eventiva/contracts/flags';
import { IdentityStore, RoleId } from '@eventiva/contracts/identity';
import { CurrentTenant, JsonValue, RoutingDenied, Storage, UuidV7 } from '@eventiva/contracts/storage';
import { identityStore } from '@eventiva/integrations.sql/identity';
import { load, migrate, type Dialect } from '@eventiva/integrations.sql/migrations';
import { client } from '@eventiva/integrations.sql/postgres';
import { sqlRouter, TenantSqlRouter } from '@eventiva/integrations.sql/router';
import { memory } from '@eventiva/integrations.sql/sqlite';
import { implement } from '@eventiva/runtime/action';
import { ActionHost } from '@eventiva/runtime/host';
import { identitySecurity } from '@eventiva/runtime/identity';
import { InputDigest } from '@eventiva/runtime/invocation';
import { Clock, ConfigProvider, Context, Effect, Layer, Ref, Schedule, Schema } from 'effect';
import { backend } from '../src/backend.ts';
import { ClusterActions } from '../src/cluster-actions.ts';
import { DeploymentProfile } from '../src/cluster-profile.ts';
import { ClusterStatus } from '../src/cluster.ts';
import { cancelConsent, completeConsent, openOidcSessionWithPolicy, prepareConsent } from '../src/approval-consent.ts';
import { identitySessionPolicy } from '../src/identity-session-policy.ts';

/**
 * Return a fixture value the test established, failing loudly instead of asserting it away.
 *
 * @param value - The possibly absent fixture value.
 * @param label - What the value is, for the failure message.
 * @returns The value, known to be present.
 */
const defined = <A>(value: A | null | undefined, label: string): A => {
    if (value === undefined || value === null) throw new Error(`Expected ${label} to be present.`);
    return value;
};

/** Stable independent IDs make wrong-tenant identity, receipt and operational writes visible. */
const id = (n: number) => `019b0000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const human = Schema.decodeUnknownSync(CallerIdentity)({
    subject: id(1),
    session: id(2),
    tenant: id(3),
    kind: 'human',
});
const foreign = Schema.decodeUnknownSync(CallerIdentity)({ ...human, tenant: id(4) });
const humanTenant = defined(human.tenant, 'human tenant');
const foreignTenant = defined(foreign.tenant, 'foreign tenant');
const agent = Schema.decodeUnknownSync(CallerIdentity)({
    ...human,
    subject: id(5),
    session: id(6),
    kind: 'external-agent',
    onBehalfOf: human.subject,
});
const target = define('fixture.consent.write', {
    version: 2,
    description: 'Write an exact registered synthetic tenant-local target.',
    input: Schema.Struct({ id: UuidV7, amount: Schema.NumberFromString }),
    output: Schema.Number,
    permission: 'fixture.consent.write',
    sideEffect: 'write',
    rateLimit: RateLimits.write,
    offline: 'online-only',
    approval: 'confirm',
});
const reviewed = Schema.Struct({ review: ApprovalPreparation, expiresAt: Schema.Number });
const issued = Schema.Struct({ id: UuidV7, expiresAt: Schema.Number });
const decisions = Schema.Array(Schema.Struct({ body: Schema.parseJson(Schema.Struct({ kind: Schema.String })) }));

/** Use one explicit fixture URL without mutating process configuration. */
const pg = (url: string) =>
    client.pipe(Layer.provide(Layer.setConfigProvider(ConfigProvider.fromMap(new Map([['DATABASE_URL', url]])))));

/**
 * Open one migrated cell database: an owned, finalized PostgreSQL database or a private in-memory SQLite engine.
 *
 * @param admin - The administrative client that creates and drops owned PostgreSQL databases.
 * @param endpoint - The disposable loopback PostgreSQL endpoint.
 * @param engine - The dialect this cell runs on.
 * @param cell - The cell suffix that names an owned database.
 * @returns A client for the migrated cell database.
 */
const cellDatabase = (admin: SqlClient.SqlClient, endpoint: URL, engine: Dialect, cell: string) =>
    Effect.gen(
        /** Allocate the cell engine, registering a finalizer that drops an owned PostgreSQL database, then apply that dialect's migrations before returning the client. */ function* () {
            let sql: SqlClient.SqlClient;
            if (engine === 'sqlite') sql = Context.get(yield* Layer.build(memory()), SqlClient.SqlClient);
            else {
                const name = `consent_${randomUUID().replaceAll('-', '')}_${cell}`;
                yield* admin`CREATE DATABASE ${admin(name)} TEMPLATE template0`;
                yield* Effect.addFinalizer(
                    /** Close only this fixture's owned sessions before removing its database. */
                    () =>
                        admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${name} AND usename = current_user AND pid <> pg_backend_pid()`.pipe(
                            Effect.zipRight(admin`DROP DATABASE ${admin(name)}`),
                            Effect.orDie
                        )
                );
                const url = new URL(endpoint);
                url.pathname = `/${name}`;
                sql = Context.get(yield* Layer.build(pg(url.toString())), SqlClient.SqlClient);
            }
            yield* migrate(
                engine,
                yield* load(fileURLToPath(new URL(`../../../storage/migrations/${engine}`, import.meta.url)))
            ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
            return sql;
        }
    );

/**
 * Open the compute database and the two tenant databases on the disposable loopback endpoint.
 *
 * @param dialect - The engine each tenant database runs on.
 * @returns The compute client and the two tenant clients.
 */
const fixtureDatabases = (dialect: Dialect) =>
    Effect.gen(
        /**
         * Assert the endpoint is the loopback eventiva_test database, then open compute on PostgreSQL and both tenant
         * cells on the requested dialect.
         *
         * Equal target/principal IDs in different physical databases make a wrong-client selection observable instead
         * of harmless.
         * Compute remains PostgreSQL even when each tenant owns a distinct SQLite engine and connection.
         */ function* () {
            const endpoint = new URL(
                process.env['STORAGE_TEST_POSTGRES_URL'] ?? 'postgres://postgres@127.0.0.1:5432/eventiva_test'
            );
            expect(['127.0.0.1', 'localhost', '[::1]']).toContain(endpoint.hostname);
            expect(endpoint.pathname).toBe('/eventiva_test');
            const admin = Context.get(yield* Layer.build(pg(endpoint.toString())), SqlClient.SqlClient);
            const clients: Array<SqlClient.SqlClient> = [];
            for (const cell of ['c', 'a', 'b']) {
                const engine = cell === 'c' ? 'postgres' : dialect;
                clients.push(yield* cellDatabase(admin, endpoint, engine, cell));
            }
            const [compute, a, b] = clients;
            if (compute === undefined || a === undefined || b === undefined)
                return yield* Effect.dieMessage('Missing fixture database.');
            return { compute, a, b };
        }
    );

/**
 * Seed one tenant's live SQL identity authority: a writer role, the caller and its delegated agent, each with a session.
 *
 * @param sql - The tenant database client.
 * @param caller - The tenant's human caller.
 * @param now - The clock reading session expiries are issued against.
 * @returns The tenant's identity store.
 */
const seedTenant = (sql: SqlClient.SqlClient, caller: CallerIdentity, now: number) =>
    Effect.gen(
        /** Write the role, principals, memberships and sessions through the real SQL identity store bound to this tenant, then return that store. */ function* () {
            const identities = Context.get(
                yield* Layer.build(
                    identityStore.pipe(
                        Layer.provide(
                            Layer.merge(
                                Layer.succeed(SqlClient.SqlClient, sql),
                                Layer.succeed(CurrentTenant, { id: defined(caller.tenant, 'fixture caller tenant') })
                            )
                        )
                    )
                ),
                IdentityStore
            );
            const role = RoleId.make(id(7));
            yield* identities.put(
                'role',
                {
                    id: role,
                    name: 'Fixed fixture target writer',
                    grants: [{ permission: target.permission, resources: ['*'] }],
                },
                null
            );
            for (const subject of [caller, { ...agent, tenant: caller.tenant }]) {
                yield* identities.put('principal', { id: subject.subject, kind: subject.kind, active: true }, null);
                yield* identities.put('membership', { id: subject.subject, roles: [role], active: true }, null);
                yield* identities.put(
                    'session',
                    {
                        id: subject.session,
                        subject: subject.subject,
                        active: true,
                        expiresAt: now + (caller.tenant === human.tenant ? 420_000 : 1_200_000),
                        delegation:
                            subject.kind === 'human'
                                ? null
                                : {
                                      human: caller.subject,
                                      session: caller.session,
                                      expiresAt: now + 400_000,
                                      grants: [{ permission: target.permission, resources: ['*'] }],
                                  },
                    },
                    null
                );
            }
            return identities;
        }
    );

/**
 * Select session policy by trusted route, rereading it on each operation.
 *
 * @param policies - The live per-tenant policy values.
 * @returns A session policy layer keyed by the routed tenant.
 */
const routedPolicy = (policies: Ref.Ref<Record<string, JsonValue | undefined>>) =>
    Layer.unwrapEffect(
        Effect.gen(
            /**
             * A trusted route selects policy; request input cannot supply tenant/window settings.
             *
             * Capture the route identity once but reread its policy on each operation so live tightening is effective.
             */
            function* () {
                const route = yield* CurrentTenant;
                return identitySessionPolicy(
                    Ref.get(policies).pipe(
                        Effect.map(
                            /** Keep policy values live without retaining a route environment or any invocation Caller. */
                            (values) => values[route.id]
                        )
                    )
                );
            }
        )
    );

/**
 * Route each fixture tenant to its own physical client and refuse every other tenant.
 *
 * @param dialect - The tenant databases' engine.
 * @param a - The human tenant's client.
 * @param b - The foreign tenant's client.
 * @returns The tenant SQL router layer.
 */
const tenantRouting = (dialect: Dialect, a: SqlClient.SqlClient, b: SqlClient.SqlClient) =>
    sqlRouter(
        dialect,
        /** Deliberately distinct physical clients defeat accidental ambient compute fallback. */
        (tenant) =>
            tenant === human.tenant
                ? Effect.succeed(a)
                : tenant === foreign.tenant
                  ? Effect.succeed(b)
                  : Effect.fail(new RoutingDenied({ reason: 'unknown tenant' })),
        /** Route admission itself is fixed for this isolated control-plane fixture, not a production resolver. */
        () => Effect.void
    );

/** Live SQL identity security whose resource check is the fixture's one fixed decoded resource. */
const fixtureSecurity = Layer.effect(
    Authorizer,
    Effect.map(
        Authorizer,
        /** This fixture has one fixed decoded resource, while all permissions/session/delegation remain live SQL authority. */
        (base) => ({
            ...base,
            /** Grant checks remain actual SQL; a target typo or removed role still denies. */
            check: (caller: CallerIdentity, spec: ActionSpec) => base.canInvoke(caller, spec),
        })
    )
).pipe(Layer.provideMerge(identitySecurity));

/** Capture the router-provided storage for the actual handler, not an ambient compute store. */
const initializeTarget = (host: ActionHost['Type']) =>
    Effect.gen(
        /**
         * The target mutates operational state and outbox only when the registered executor accepts it.
         *
         * Capturing only this routed Storage pairs actual handler writes with the host's Integrity transaction.
         */
        function* () {
            const storage = yield* Storage;
            yield* host.register({
                manifest: {
                    format: 1,
                    id: 'fixture',
                    version: '1.0.0',
                    description: 'Consent qualification target.',
                    actions: [target.name],
                    flags: [],
                },
                actions: [
                    implement(
                        target,
                        /** A duplicate non-replayed execution fails create-only, so final assertions cannot hide extra work. */
                        (value) =>
                            storage
                                .create({
                                    id: value.id,
                                    version: 0,
                                    state: 'pending',
                                    payload: value.amount,
                                    leaseUntil: null,
                                })
                                .pipe(
                                    Effect.zipRight(storage.enqueue(value.id, { amount: value.amount })),
                                    Effect.as(value.amount),
                                    Effect.orDie
                                )
                    ),
                ],
            });
        }
    );

/**
 * The digest and flag services every fixture backend shares; only the local consent gate varies.
 *
 * @param enabled - The live consent flag value.
 * @returns The shared input digest and flags layer.
 */
const sharedServices = (enabled: Ref.Ref<boolean>) =>
    Layer.merge(
        Layer.succeed(InputDigest, {
            /** Hash registered canonical bytes with the maintained SHA-256 primitive, never a transport-supplied digest. */
            digest: (text) =>
                Effect.sync(
                    /** Delay hashing until the current canonical input has been prepared. */
                    () => createHash('sha256').update(text).digest('hex')
                ),
        }),
        Layer.succeed(Flags, {
            /** Only the local consent gate varies; no remote flag or ingestion is activated. */
            evaluate: (flag) =>
                Ref.get(enabled).pipe(
                    Effect.map(
                        /** Preserve exact flag metadata while changing just the fixture value. */
                        (value) => ({ flag: flag.key, value, reason: 'STATIC' as const, fallback: false })
                    )
                ),
        })
    );

/** Who invokes a fixture action, and under which approval proof. */
interface InvokeOptions {
    readonly caller?: CallerIdentity;
    readonly approvalId?: string;
}

/**
 * Invoke the actual Cluster transport and leave all failures as observable Either values where a test expects denial.
 *
 * @param actions - The backend's Cluster actions.
 * @returns An invoker that defaults to the human caller and no approval proof.
 */
const clusterInvoker =
    (actions: ClusterActions['Type']) =>
    /**
     * Decode the input as JSON wire data and send it through Cluster execute under the fixed consent entity key.
     *
     * @param action - The action name to invoke.
     * @param input - The input, which must decode as JSON before it is sent.
     * @param key - The idempotency key placed on the invocation intent.
     * @param root0 - Who invokes and under which approval proof.
     * @param root0.caller - The invoking identity; defaults to the human caller.
     * @param root0.approvalId - The approval proof to present; omitted from the intent when absent.
     * @returns The Cluster execution result; decode and transport failures stay in the error channel for the test to observe.
     */
    <Wire>(action: string, input: Wire, key: string, { caller = human, approvalId }: InvokeOptions = {}) =>
        Schema.decodeUnknown(JsonValue)(input).pipe(
            Effect.flatMap(
                /** Validate actual JSON wire data, including objects whose TypeScript optional fields are broader than JSON. */
                (wire) =>
                    actions.execute({
                        action,
                        input: wire,
                        caller,
                        entityKey: 'consent-qualification',
                        intent: { idempotencyKey: key, ...(approvalId === undefined ? {} : { approvalId }) },
                    })
            )
        );

/** Own three real isolated databases and one actual Cluster backend; no in-memory identity or approval adapter participates. */
const fixture = (dialect: Dialect) =>
    Effect.gen(
        /** Resolve tenant clients explicitly while leaving an unrelated compute client in bootstrap context as a negative control. */
        function* () {
            const { compute, a, b } = yield* fixtureDatabases(dialect);
            const now = yield* Clock.currentTimeMillis;
            const stores: Array<IdentityStore['Type']> = [];
            for (const [caller, sql] of [
                [human, a],
                [foreign, b],
            ] as const)
                stores.push(yield* seedTenant(sql, caller, now));
            const enabled = yield* Ref.make(true);
            const policies = yield* Ref.make<Record<string, JsonValue | undefined>>({
                [humanTenant]: { tenant: humanTenant, sessionLifetimeMs: 900_000, approvalWindowMs: 600_000 },
                [foreignTenant]: { tenant: foreignTenant, sessionLifetimeMs: 1_800_000, approvalWindowMs: 300_000 },
            });
            const policy = routedPolicy(policies);
            const routing = tenantRouting(dialect, a, b);
            const socket = yield* NodeSocketServer.make({ host: '127.0.0.1', port: 0 });
            const profile = yield* Schema.decode(DeploymentProfile)({
                edition: 'community',
                shards: 24,
                assignmentRefreshMs: 50,
            });
            const shared = sharedServices(enabled);
            const context = yield* Layer.build(
                backend(profile, initializeTarget, Effect.void, {
                    security: fixtureSecurity,
                    sessionPolicy: policy,
                    preboundSocket: socket,
                }).pipe(
                    Layer.provide(routing),
                    Layer.provide(shared),
                    Layer.provide(Layer.succeed(SqlClient.SqlClient, compute))
                )
            );
            yield* Context.get(context, ClusterStatus).snapshot.pipe(
                Effect.repeat({
                    schedule: Schedule.spaced('25 millis'),
                    /** Wait for actual Cluster ownership instead of invoking a hidden local executor. */
                    until: (value) => value.status === 'healthy',
                }),
                Effect.timeout('10 seconds')
            );
            const invoke = clusterInvoker(Context.get(context, ClusterActions));
            return { invoke, compute, a, b, stores, policies, enabled, now, routing, policy, shared };
        }
    );

/** Everything the fixture exposes to the qualification tests. */
type Fixture = Effect.Effect.Success<ReturnType<typeof fixture>>;

/**
 * Complete a synthetic, already verified login on the human tenant's routed connection, opening the session and its receipt together.
 *
 * @param policy - Session policy layer supplied by the login composition.
 * @param routed - The fixture's tenant SQL router.
 * @param newSession - The session the login opens.
 * @param loginBefore - The clock reading taken before the login started.
 * @returns The opened session.
 */
const openLinkedSession = (
    policy: Fixture['policy'],
    routed: Context.Tag.Service<typeof TenantSqlRouter>,
    newSession: CallerIdentity['session'],
    loginBefore: number
) =>
    routed
        .run(
            humanTenant,
            Effect.gen(
                /**
                 * Keep actual session issuance and its required receipt on the selected tenant connection.
                 *
                 * Obtain SQL inside routing so the audit and session cannot accidentally commit to different clients.
                 */
                function* () {
                    const sql = yield* SqlClient.SqlClient;
                    const storage = yield* Storage;
                    return yield* sql.withTransaction(
                        Effect.gen(
                            /**
                             * This synthetic login completion has already verified its claims; it activates no real
                             * issuer or login route.
                             *
                             * A failure after opening the session would unwind issuance and receipt together.
                             */
                            function* () {
                                const session = yield* openOidcSessionWithPolicy({
                                    issuer: 'https://fixture.invalid',
                                    subject: 'linked-human',
                                    audiences: ['fixture'],
                                    scopes: [],
                                    session: newSession,
                                    clientId: 'fixture',
                                    expiresAt: loginBefore + 60_000,
                                    notBefore: loginBefore - 1,
                                });
                                yield* storage.audit(id(51), {
                                    id: id(51),
                                    caller: {
                                        subject: human.subject,
                                        kind: 'human',
                                        tenant: humanTenant,
                                        session,
                                    },
                                    action: 'identity.session.open',
                                    version: 1,
                                    inputHash: 'synthetic-login',
                                    outcome: 'succeeded',
                                    startedAt: loginBefore,
                                    durationMs: 0,
                                });
                                return session;
                            }
                        )
                    );
                }
            ).pipe(Effect.provide(policy))
        )
        .pipe(Effect.provideService(Caller, human));

/** Asymmetric tenants/session windows catch policy-only deadlines and accidental shared client/context capture. */
const exactIntentConsent =
    (dialect: Dialect) =>
    /**
     * Run the exact-intent consent scenario as a live scoped test body against a fresh fixture for the captured dialect.
     *
     * @returns The scenario, which fails when any consent, routing or persistence assertion fails.
     */
    () =>
        Effect.gen(
            /**
             * Exercise the public registered operations before inspecting independently persisted SQL outcomes.
             *
             * A shorter actual session and different second-tenant window distinguish every competing expiry/client
             * interpretation.
             */
            function* () {
                const f = yield* fixture(dialect);
                const input = { id: id(20), amount: '17' };
                const request = {
                    action: target.name,
                    version: 2,
                    input,
                    principal: human,
                    writeKey: 'target-19',
                };
                for (const action of [prepareConsent.name, 'fixture.absent'])
                    expect(
                        yield* Effect.either(f.invoke(prepareConsent.name, { ...request, action }, `invalid-${action}`))
                    ).toMatchObject({ _tag: 'Left' });
                const preview = yield* Schema.decodeUnknown(reviewed)(
                    (yield* f.invoke(prepareConsent.name, request, 'prepare-1')).output
                );
                expect(preview.expiresAt).toBe(f.now + 420_000);
                expect(preview.review.binding.inputHash).toBe(
                    createHash('sha256')
                        .update(`{"amount":"17","id":"${id(20)}"}`)
                        .digest('hex')
                );
                expect(yield* f.a`SELECT * FROM approval_proof`).toHaveLength(0);
                expect(yield* f.a`SELECT * FROM operational_record`).toHaveLength(0);
                for (const [index, changed] of [
                    { ...request, input: { ...input, amount: '18' } },
                    { ...request, writeKey: 'target-20' },
                    { ...request, version: 3 },
                    { ...request, principal: foreign },
                ].entries())
                    expect(
                        yield* Effect.either(
                            f.invoke(completeConsent.name, { ...changed, ...preview }, `denied-${index}`)
                        )
                    ).toMatchObject({ _tag: 'Left' });
                expect(
                    yield* Effect.either(
                        f.invoke(completeConsent.name, { ...request, ...preview }, 'agent-self', { caller: agent })
                    )
                ).toMatchObject({ _tag: 'Left' });
                const complete = { ...request, ...preview };
                const proof = yield* Schema.decodeUnknown(issued)(
                    (yield* f.invoke(completeConsent.name, complete, 'confirm-1')).output
                );
                expect((yield* f.invoke(completeConsent.name, complete, 'confirm-1')).replayed).toBe(true);
                const humanUse = { caller: human, approvalId: proof.id };
                expect(yield* f.a`SELECT * FROM approval_proof`).toHaveLength(1);
                expect(yield* f.a`SELECT * FROM operational_record`).toHaveLength(0);
                expect(yield* Effect.either(f.invoke(target.name, input, 'wrong-key', humanUse))).toMatchObject({
                    _tag: 'Left',
                });
                expect((yield* f.invoke(target.name, input, request.writeKey, humanUse)).output).toBe(17);
                expect((yield* f.invoke(target.name, input, request.writeKey, humanUse)).replayed).toBe(true);
                expect(yield* f.a`SELECT * FROM operational_record`).toHaveLength(1);
                expect(yield* f.a`SELECT * FROM command_outbox`).toHaveLength(1);
                expect(
                    (yield* Schema.decodeUnknown(decisions)(yield* f.a`SELECT body FROM approval_decision`)).filter(
                        /** Count persisted first-use decisions without relying on a dialect-specific JSON operator. */
                        (row) => row.body.kind === 'used'
                    )
                ).toHaveLength(1);
                expect(
                    yield* Effect.either(f.invoke(cancelConsent.name, { id: proof.id }, 'cancel-used'))
                ).toMatchObject({ _tag: 'Left' });
                const foreignRequest = { ...request, principal: foreign };
                const before = yield* Clock.currentTimeMillis;
                const foreignPreview = yield* Schema.decodeUnknown(reviewed)(
                    (yield* f.invoke(prepareConsent.name, foreignRequest, 'prepare-2', { caller: foreign })).output
                );
                expect(foreignPreview.expiresAt).toBeGreaterThanOrEqual(before + 300_000);
                expect(foreignPreview.expiresAt).toBeLessThanOrEqual((yield* Clock.currentTimeMillis) + 300_000);
                const foreignProof = yield* Schema.decodeUnknown(issued)(
                    (yield* f.invoke(completeConsent.name, { ...foreignRequest, ...foreignPreview }, 'confirm-2', {
                        caller: foreign,
                    })).output
                );
                expect(
                    yield* Effect.either(
                        f.invoke(target.name, input, request.writeKey, { caller: foreign, approvalId: proof.id })
                    )
                ).toMatchObject({ _tag: 'Left' });
                expect(
                    (yield* f.invoke(target.name, input, request.writeKey, {
                        caller: foreign,
                        approvalId: foreignProof.id,
                    })).output
                ).toBe(17);
                expect(yield* f.b`SELECT * FROM operational_record`).toHaveLength(1);
                expect(yield* f.compute`SELECT * FROM approval_proof`).toHaveLength(0);
                expect(yield* f.compute`SELECT * FROM operational_record`).toHaveLength(0);
                expect(yield* f.compute`SELECT * FROM action_receipt`).toHaveLength(0);
                const store = defined(f.stores[0], 'human tenant store');
                const session = defined(yield* store.get('session', human.session), 'stored human session');
                yield* store.put('session', { ...session.value, active: false }, session.version);
                expect(yield* Effect.either(f.invoke(target.name, input, request.writeKey, humanUse))).toMatchObject({
                    _tag: 'Left',
                });
                expect(yield* f.a`SELECT * FROM operational_record`).toHaveLength(1);
            }
        );

/** Missing policy must block new grants but not turn own cancellation into an administrative permission. */
const livePolicyConsent =
    (dialect: Dialect) =>
    /**
     * Run the live-policy consent scenario as a live scoped test body against a fresh fixture for the captured dialect.
     *
     * @returns The scenario, which fails when any refusal, cancellation or lifecycle assertion fails.
     */
    () =>
        Effect.gen(
            /**
             * Independently inspect decision lifecycle after refusal rather than relying on error text alone.
             *
             * Loss of configuration must never turn into accepting defaults or prevent revoking existing own consent.
             */
            function* () {
                const f = yield* fixture(dialect);
                const routed = Context.get(yield* Layer.build(f.routing), TenantSqlRouter);
                const owner = defined(f.stores[0], 'human tenant store');
                yield* owner.link({ issuer: 'https://fixture.invalid', subject: 'linked-human' }, human.subject);
                const loginBefore = yield* Clock.currentTimeMillis;
                const newSession = Schema.decodeUnknownSync(CallerIdentity)({
                    ...human,
                    session: id(50),
                }).session;
                const wrongRoute = f.policy.pipe(Layer.provide(Layer.succeed(CurrentTenant, { id: foreignTenant })));
                expect(
                    yield* Effect.flip(openLinkedSession(wrongRoute, routed, newSession, loginBefore))
                ).toMatchObject({ _tag: 'SessionPolicyFailure', reason: 'tenant' });
                expect(yield* owner.get('session', newSession)).toBeUndefined();
                const opened = yield* openLinkedSession(f.policy, routed, newSession, loginBefore);
                expect(opened).toBe(newSession);
                const sessionExpiry = defined(yield* owner.get('session', newSession), 'opened session').value
                    .expiresAt;
                expect(sessionExpiry).toBeGreaterThanOrEqual(loginBefore + 900_000);
                expect(sessionExpiry).toBeLessThanOrEqual((yield* Clock.currentTimeMillis) + 900_000);
                expect(yield* f.a`SELECT * FROM action_receipt WHERE id = ${id(51)}`).toHaveLength(1);
                expect(yield* f.compute`SELECT * FROM action_receipt`).toHaveLength(0);
                const request = {
                    action: target.name,
                    version: 2,
                    input: { id: id(21), amount: '23' },
                    principal: human,
                    writeKey: 'target-pending',
                };
                const preview = yield* Schema.decodeUnknown(reviewed)(
                    (yield* f.invoke(prepareConsent.name, request, 'prepare-pending')).output
                );
                yield* Ref.set(f.enabled, false);
                expect(
                    yield* Effect.either(f.invoke(completeConsent.name, { ...request, ...preview }, 'disabled'))
                ).toMatchObject({ _tag: 'Left' });
                yield* Ref.set(f.enabled, true);
                yield* Ref.update(
                    f.policies,
                    /** Tighten the live window below the reviewed actual-session cap. */
                    (values) => ({
                        ...values,
                        [humanTenant]: {
                            tenant: humanTenant,
                            sessionLifetimeMs: 900_000,
                            approvalWindowMs: 300_000,
                        },
                    })
                );
                expect(
                    yield* Effect.either(f.invoke(completeConsent.name, { ...request, ...preview }, 'changed-policy'))
                ).toMatchObject({ _tag: 'Left' });
                const fresh = yield* Schema.decodeUnknown(reviewed)(
                    (yield* f.invoke(prepareConsent.name, request, 'prepare-fresh')).output
                );
                const proof = yield* Schema.decodeUnknown(issued)(
                    (yield* f.invoke(completeConsent.name, { ...request, ...fresh }, 'confirm-fresh')).output
                );
                yield* Ref.update(
                    f.policies,
                    /** Remove only the trusted source; request-carried values cannot replace it. */
                    (values) => ({ ...values, [humanTenant]: undefined })
                );
                expect(yield* Effect.either(f.invoke(prepareConsent.name, request, 'missing-policy'))).toMatchObject({
                    _tag: 'Left',
                });
                expect(
                    yield* Effect.either(
                        f.invoke(completeConsent.name, { ...request, ...fresh }, 'missing-policy-confirm')
                    )
                ).toMatchObject({ _tag: 'Left' });
                expect((yield* f.invoke(cancelConsent.name, { id: proof.id }, 'cancel-own')).output).toMatchObject({
                    id: proof.id,
                });
                expect((yield* f.invoke(cancelConsent.name, { id: proof.id }, 'cancel-own')).replayed).toBe(true);
                expect(
                    (yield* Schema.decodeUnknown(decisions)(yield* f.a`SELECT body FROM approval_decision`)).filter(
                        /** Read the actual immutable decision on either engine rather than infer cancellation from its response. */
                        (row) => row.body.kind === 'cancelled'
                    )
                ).toHaveLength(1);
                expect(yield* f.a`SELECT * FROM operational_record`).toHaveLength(0);
                expect(
                    yield* Effect.either(
                        routed.run(humanTenant, Effect.void).pipe(Effect.provideService(Caller, foreign))
                    )
                ).toMatchObject({ _tag: 'Left' });
                expect(
                    yield* Effect.either(
                        routed
                            .run(humanTenant, routed.run(foreignTenant, Effect.void))
                            .pipe(Effect.provideService(Caller, human))
                    )
                ).toMatchObject({ _tag: 'Left' });
                const login = routed.run(
                    humanTenant,
                    openOidcSessionWithPolicy({
                        issuer: 'https://fixture.invalid',
                        subject: 'linked-human',
                        audiences: ['fixture'],
                        scopes: [],
                        session: human.session,
                        clientId: 'fixture',
                        expiresAt: f.now + 60_000,
                        notBefore: f.now - 1,
                    }).pipe(Effect.provide(f.policy))
                );
                expect(yield* Effect.either(login.pipe(Effect.provideService(Caller, human)))).toMatchObject({
                    _tag: 'Left',
                    left: { _tag: 'SessionPolicyFailure' },
                });
            }
        );

for (const dialect of ['sqlite', 'postgres'] as const)
    describe(
        `registered approval SQL composition on ${dialect}`,
        /** Real compute and two-tenant databases qualify the accepting server path. */ () => {
            it.scopedLive(
                'reviews without executing, issues once, enforces exact intent and routes successful use/replay with no compute writes',
                exactIntentConsent(dialect),
                60000
            );
            it.scopedLive(
                'denies missing/live-changed policy and disabled registration while preserving own-pending cancellation without policy',
                livePolicyConsent(dialect),
                60000
            );
        }
    );
