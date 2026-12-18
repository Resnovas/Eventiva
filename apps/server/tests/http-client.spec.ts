/**
 * @file apps/server/tests/http-client.spec.ts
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

import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as FetchHttpClient from '@effect/platform/FetchHttpClient';
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer';
import { SqlClient } from '@effect/sql';
import { describe, expect, it } from '@effect/vitest';
import { define, type ActionSpec, type Input, RateLimits } from '@eventiva/contracts/action';
import { Authorizer } from '@eventiva/contracts/caller';
import { Forbidden } from '@eventiva/contracts/errors';
import { Flags } from '@eventiva/contracts/flags';
import { IdentityStore, RoleId, organizationGet } from '@eventiva/contracts/identity';
import { SubjectId, TenantId } from '@eventiva/contracts/ids';
import { ActionInventory } from '@eventiva/contracts/inventory';
import { CurrentTenant, EpochMillis, GuardedCommand, RoutingDenied, Storage } from '@eventiva/contracts/storage';
import {
    discoverHttpActions,
    HttpActionClientFailure,
    HttpActionCredentials,
    invokeHttpAction,
    invokeHttpActionBatch,
    type HttpActionBatchCalls,
} from '@eventiva/integrations.http-client/action';
import { makeOidcVerifier, oidcSessionId } from '@eventiva/integrations.oidc/token';
import { identityStore } from '@eventiva/integrations.sql/identity';
import { load, migrate } from '@eventiva/integrations.sql/migrations';
import { client } from '@eventiva/integrations.sql/postgres';
import { sqlRouter } from '@eventiva/integrations.sql/router';
import { storage } from '@eventiva/integrations.sql/storage';
import { implement } from '@eventiva/runtime/action';
import { ActionHost, ActionHostLive } from '@eventiva/runtime/host';
import { identitySecurity } from '@eventiva/runtime/identity';
import { Approvals, InputDigest, InvocationDenied } from '@eventiva/runtime/invocation';
import { durable } from '@eventiva/runtime/storage';
import { ConfigProvider, Context, Effect, Layer, Logger, Redacted, Schedule, Schema } from 'effect';
import { backend } from '../src/backend.ts';
import { ClusterActions } from '../src/cluster-actions.ts';
import { DeploymentProfile } from '../src/cluster-profile.ts';
import { ClusterStatus } from '../src/cluster.ts';
import { httpActionBatchFlag } from '../src/http-action-batch.ts';
import { httpActionsFlag } from '../src/http-actions.ts';
import { serveLocalHttp } from '../src/http-entry.ts';
import { oidcStandardsVerifier } from '../src/identity-oidc.ts';

/** Stable UUIDv7-shaped synthetic identities keep provider subjects distinct from canonical identities. */
const id = (n: number) => `019b0000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const tenant = TenantId.make(id(501));
const subject = SubjectId.make(id(502));
const role = RoleId.make(id(503));
const issuer = 'https://client-issuer.example.test/realms/eventiva';
const policy = { issuer, audience: 'eventiva-http-client', scopes: ['eventiva.invoke'] };
const session = oidcSessionId(issuer, 'client-provider-session');
const Units = Schema.Int.pipe(Schema.brand('HttpClientUnits'));
const ActionInput = Schema.Struct({ units: Units, adjustment: Schema.Int });
const common = {
    version: 1,
    description: 'Synthetic structural HTTP client conformance action.',
    input: ActionInput,
    output: Schema.Struct({ total: Schema.Int }),
    permission: 'fixture.invoke',
    sideEffect: 'write',
    rateLimit: RateLimits.write,
    offline: 'online-only',
} as const;
const writeFlag = {
    key: 'fixture.client-write-enabled',
    description: 'Synthetic per-action discovery refresh control.',
    owner: 'test',
    safeDefault: false,
};
const write = define('fixture.client-write', { ...common, flag: writeFlag.key });
const hidden = define('fixture.client-hidden', { ...common, permission: 'fixture.admin' });
const sensitive = define('fixture.client-sensitive', { ...common, sensitive: true });
const batchWrite = define('fixture.client-batch-write', common);
const LabelInput = Schema.Struct({ label: Schema.String, marker: Units });
const batchLabel = define('fixture.client-batch-label', {
    ...common,
    input: LabelInput,
    output: Schema.Struct({ label: Schema.String }),
});
const registered = [write, hidden, sensitive, batchWrite];
const input = { units: Units.make(7), adjustment: -2 };

/** Keep connection credentials inside Effect configuration rather than command arguments or output. */
const pg = (url: string) =>
    client.pipe(Layer.provide(Layer.setConfigProvider(ConfigProvider.fromMap(new Map([['DATABASE_URL', url]])))));

/** Create, finalize and migrate one owned disposable database on the loopback test endpoint. */
const clientDatabase = Effect.gen(
    /**
     * Own the database lifecycle so teardown runs after every client built from it closes.
     *
     * Refuse nonlocal targets before CREATE DATABASE; cleanup is scoped to the fixture role and generated name.
     */ function* () {
        const target = new URL(
            process.env['STORAGE_TEST_POSTGRES_URL'] ?? 'postgres://postgres@127.0.0.1:5432/eventiva_test'
        );
        expect(['localhost', '127.0.0.1', '[::1]']).toContain(target.hostname);
        expect(target.pathname).toBe('/eventiva_test');
        const admin = Context.get(yield* Layer.build(pg(target.toString())), SqlClient.SqlClient);
        const database = `http_client_${randomUUID().replaceAll('-', '')}`;
        yield* admin`CREATE DATABASE ${admin(database)} TEMPLATE template0`;
        yield* Effect.addFinalizer(
            /** Close only this role's fixture sessions before dropping its owned disposable database. */ () =>
                admin`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${database} AND usename = current_user AND pid <> pg_backend_pid()`.pipe(
                    Effect.zipRight(admin`DROP DATABASE ${admin(database)}`),
                    Effect.orDie
                )
        );
        target.pathname = `/${database}`;
        const connection = yield* Layer.build(pg(target.toString()));
        const sql = Context.get(connection, SqlClient.SqlClient);
        yield* migrate(
            'postgres',
            yield* load(fileURLToPath(new URL('../../../storage/migrations/postgres', import.meta.url)))
        ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
        return { connection, sql };
    }
);

/** The owned database connection and its tenant SQL client. */
type ClientDatabase = Effect.Effect.Success<typeof clientDatabase>;

/**
 * Provision the human principal, its live session, the fixture role and membership, and the provider link.
 *
 * @param identity - The tenant identity store.
 */
const seedIdentity = (identity: IdentityStore['Type']) =>
    Effect.gen(
        /** Write the principal, session, role, membership and provider link in dependency order; each put has a null expected version, so it only creates. */ function* () {
            yield* identity.put('principal', { id: subject, kind: 'human', active: true }, null);
            yield* identity.put(
                'session',
                {
                    id: session,
                    subject,
                    active: true,
                    expiresAt: EpochMillis.make(Date.now() + 300000),
                    delegation: null,
                },
                null
            );
            yield* identity.put(
                'role',
                {
                    id: role,
                    name: 'Client fixture',
                    grants: [{ permission: 'fixture.invoke', resources: ['organization'] }],
                },
                null
            );
            yield* identity.put('membership', { id: subject, active: true, roles: [role] }, null);
            yield* identity.link({ issuer, subject: 'provider-not-canonical' }, subject);
        }
    );

/** Mutable transport, batch and action gates plus the second-item resource refusal switch. */
interface ClientControl {
    http: boolean;
    batch: boolean;
    write: boolean;
    denySecond: boolean;
}

/**
 * Enable only the existing local transport; every unrelated flag retains its safe default.
 *
 * @param control - The live fixture gates.
 * @returns The flags layer.
 */
const clientFlags = (control: ClientControl) =>
    Layer.succeed(Flags, {
        /** Read the live gates on every evaluation so revocation takes effect on the next request. */
        evaluate: (flag) =>
            Effect.succeed({
                flag: flag.key,
                value:
                    (flag.key === httpActionsFlag.key && control.http) ||
                    (flag.key === httpActionBatchFlag.key && control.batch) ||
                    (flag.key === writeFlag.key && control.write) ||
                    flag.safeDefault,
                fallback: false,
                reason: 'TEST',
            }),
    });

/**
 * Live SQL security, fixture flags, canonical digest and refusing approvals for every fixture invocation.
 *
 * @param security - The built identity security context.
 * @param control - The live fixture gates.
 * @returns The dependency layer.
 */
const clientDependencies = (
    security: Context.Context<Layer.Layer.Success<typeof identitySecurity>>,
    control: ClientControl
) => {
    const live = Context.get(security, Authorizer);
    return Layer.mergeAll(
        Layer.succeedContext(security),
        clientFlags(control),
        Layer.succeed(Authorizer, {
            canInvoke: live.canInvoke,
            /** The fixture owns an organization resource; retain real SQL authorization for every attempt, including replay. */
            check: (caller, spec, value) =>
                (
                    spec.name === batchLabel.name
                        ? Schema.is(LabelInput)(value) && !control.denySecond
                        : registered.some(
                              /** Do not admit unregistered definitions to the synthetic resource policy. */ (entry) =>
                                  entry.name === spec.name
                          ) && Schema.is(ActionInput)(value)
                )
                    ? live.check(caller, { ...spec, name: organizationGet.name }, value)
                    : Effect.fail(new Forbidden({ action: spec.name, reason: 'resource-policy-required' })),
        }),
        Layer.succeed(InputDigest, {
            /** Bind the existing durable executor to real canonical input bytes. */
            digest: (value) =>
                Effect.sync(
                    /** Retain only the digest, never input text in diagnostic state. */ () =>
                        createHash('sha256').update(value).digest('hex')
                ),
        }),
        Layer.succeed(Approvals, {
            /** No test approval may satisfy an operation requiring protected authorization. */
            get: () => Effect.fail(new InvocationDenied({ action: '<approval>', reason: 'approval-unavailable' })),
            /** The same missing capability denies accepting use, not just admission. */
            use: () => Effect.fail(new InvocationDenied({ action: '<approval>', reason: 'approval-unavailable' })),
            /** Preserve denial for protected reads without manufacturing a transaction. */
            transaction: () =>
                Effect.fail(new InvocationDenied({ action: '<approval>', reason: 'approval-unavailable' })),
        })
    );
};

/**
 * Persist an ordered sequence through the same tenant-routed transaction as the durable action commit.
 *
 * @param routed - The backend-selected tenant storage.
 * @returns A recorder returning the sequence length before the marker was appended.
 */
const orderedRecord =
    (routed: Context.Tag.Service<typeof Storage>) =>
    /**
     * Append one marker to the shared order record, creating it on first use and otherwise compare-and-setting at the
     * version just read; any storage or decode failure dies.
     *
     * @param marker - The marker this execution appends.
     * @returns An Effect of the number of markers recorded before this one.
     */
    (marker: number) =>
        Effect.gen(
            /**
             * Unique markers and retained order detect prefix reexecution and parallel dispatch independently of wire
             * receipts.
             *
             * A single CAS-protected record is enough for this sequential fixture, not a new batch transaction
             * primitive.
             */ function* () {
                const previous = yield* routed.get(id(800));
                const order = Schema.is(Schema.Array(Schema.Number))(previous?.payload) ? previous.payload : [];
                if (previous)
                    yield* routed.compareAndSet(
                        yield* Schema.decodeUnknown(GuardedCommand)({
                            id: id(800),
                            expectedVersion: previous.version,
                            expectedState: 'pending',
                            idempotencyKey: `order:${marker}`,
                            clientMutationId: id(1000 + marker),
                            deadline: Date.now() + 60000,
                        }),
                        { next: 'pending', payload: [...order, marker], machine: { pending: ['pending'] } }
                    );
                else
                    yield* routed.create({
                        id: id(800),
                        state: 'pending',
                        version: 0,
                        payload: [marker],
                        leaseUntil: null,
                    });
                return order.length;
            }
        ).pipe(Effect.orDie);

/**
 * A repeated execution would collide on this fixed record; asymmetric output catches swapped or echoed fields.
 *
 * @param routed - The backend-selected tenant storage.
 * @param record - The ordered sequence recorder.
 * @param spec - The registered definition being implemented.
 * @returns The implementation handler.
 */
const registeredHandler =
    (
        routed: Context.Tag.Service<typeof Storage>,
        record: ReturnType<typeof orderedRecord>,
        spec: (typeof registered)[number]
    ) =>
    /**
     * Run one registered action: the batch write action appends its units and adds the prior sequence length to its
     * total, while every other action creates the fixed record id(504), so a second execution dies on the collision.
     *
     * @param value - The decoded action input.
     * @returns An Effect of `units * 5 + adjustment`, plus the prior position for the batch write action; storage
     * failures die.
     */
    (value: typeof ActionInput.Type) =>
        spec.name === batchWrite.name
            ? record(value.units).pipe(
                  Effect.map(
                      /** The prior durable sequence length makes dispatch order observable in the result. */ (
                          position
                      ) => ({ total: value.units * 5 + value.adjustment + position })
                  )
              )
            : routed
                  .create({
                      id: id(504),
                      state: 'pending',
                      version: 0,
                      payload: { units: value.units, adjustment: value.adjustment },
                      leaseUntil: null,
                  })
                  .pipe(Effect.as({ total: value.units * 5 + value.adjustment }), Effect.orDie);

/** Register identical definitions in discovery and the independently tenant-routed durable backend. */
const initializeClient = (host: ActionHost['Type']) =>
    Effect.gen(
        /**
         * Capture the backend-selected store, not a transport-provided SQL handle.
         *
         * Repeated handler execution collides on one fixed record, exposing a broken durable replay path.
         */ function* () {
            const routed = yield* Storage;
            const record = orderedRecord(routed);
            yield* host.register({
                manifest: {
                    format: 1,
                    id: 'fixture',
                    version: '1.0.0',
                    description: 'Client conformance.',
                    actions: [...registered, batchLabel].map(
                        /** Reflect actual registered bindings in the manifest. */ (spec) => spec.name
                    ),
                    flags: [writeFlag],
                },
                actions: [
                    ...registered.map(
                        /** Use canonical codecs and durable host execution instead of a test HTTP result echo. */ (
                            spec
                        ) => implement(spec, registeredHandler(routed, record, spec))
                    ),
                    implement(
                        batchLabel,
                        /** A structurally distinct action shares ordered durable evidence, never a transport echo. */ (
                            value
                        ) =>
                            record(value.marker).pipe(
                                Effect.map(
                                    /** Distinct output shape proves positional decoding over actual HTTP. */ (
                                        position
                                    ) => ({ label: `${value.label}:${position}` })
                                )
                            )
                    ),
                ],
            });
        }
    );

/**
 * Independently reject credential and raw-value leakage from client/server structured logs.
 *
 * @param captured - The sink receiving serialized log entries.
 * @returns The capturing logger.
 */
const captureLogs = (captured: Array<string>) =>
    Logger.make(
        /** Serialize the message, cause and annotations. */ (options) =>
            captured.push(
                JSON.stringify({
                    message: options.message,
                    cause: options.cause,
                    annotations: [...options.annotations],
                })
            )
    );

/** The tenant SQL route for the one provisioned fixture tenant. */
const fixtureRoute = (sql: SqlClient.SqlClient) =>
    sqlRouter(
        'postgres',
        /** Another tenant cannot select this fixture's storage through a header or URL. */ (candidate) =>
            candidate === tenant ? Effect.succeed(sql) : Effect.fail(new RoutingDenied({ reason: 'unknown tenant' })),
        /** Release checks retain the same independently owned route. */ (candidate) =>
            candidate === tenant ? Effect.void : Effect.fail(new RoutingDenied({ reason: 'unknown tenant' }))
    );

/**
 * Build the real SQL Cluster runner and dispatch only after actual PostgreSQL shard ownership.
 *
 * @param dependencies - The shared security and invocation layer.
 * @param database - The owned database connection and client.
 * @param logger - The capturing logger.
 * @returns The runner context.
 */
const clusterRunner = (
    dependencies: ReturnType<typeof clientDependencies>,
    database: ClientDatabase,
    logger: ReturnType<typeof captureLogs>
) =>
    Effect.gen(
        /** Prebind a loopback socket, build the community backend with eight shards over the fixture route, then poll cluster status until healthy within ten seconds before returning the runner context. */ function* () {
            const socket = yield* NodeSocketServer.make({ host: '127.0.0.1', port: 0 });
            const runner = yield* Layer.build(
                backend(
                    yield* Schema.decodeUnknown(DeploymentProfile)({
                        edition: 'community',
                        shards: 8,
                        assignmentRefreshMs: 25,
                        messagePollMs: 25,
                        replyPollMs: 25,
                    }),
                    initializeClient,
                    Effect.void,
                    { security: dependencies, preboundSocket: socket }
                ).pipe(
                    Layer.provide(fixtureRoute(database.sql)),
                    Layer.provide(dependencies),
                    Layer.provide(Layer.succeedContext(database.connection))
                )
            ).pipe(Effect.provide(Logger.replace(Logger.defaultLogger, logger)));
            yield* Context.get(runner, ClusterStatus).snapshot.pipe(
                Effect.repeat({
                    schedule: Schedule.spaced('25 millis'),
                    /** Dispatch only after actual PostgreSQL shard ownership. */
                    until: (value) => value.status === 'healthy',
                }),
                Effect.timeout('10 seconds')
            );
            return runner;
        }
    );

/**
 * Mint valid signatures around both allowed and deliberately expired claims, never an accepting verifier.
 *
 * @param privateKey - The fixture signing key.
 * @param now - The issue time in epoch seconds.
 * @returns The minting function.
 */
const minter =
    (privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'], now: number) =>
    /**
     * Sign one RS256 access token for the fixture issuer, audience, client and provider subject; overrides replace
     * default claims before signing, so negative controls still carry a valid signature.
     *
     * Claim overrides stay inside the signature so negative controls exercise validation, not broken cryptography.
     *
     * @param overrides - Claims that replace the defaults, such as an expired `exp`.
     * @returns The compact signed JWT.
     */
    (overrides: object = {}) => {
        const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'at+jwt', kid: 'client-test' })).toString(
            'base64url'
        );
        const claims = Buffer.from(
            JSON.stringify({
                iss: issuer,
                sub: 'provider-not-canonical',
                aud: policy.audience,
                scope: 'eventiva.invoke',
                sid: 'client-provider-session',
                client_id: 'client-fixture',
                iat: now - 2,
                nbf: now - 2,
                exp: now + 300,
                jti: 'client-proof',
                ...overrides,
            })
        ).toString('base64url');
        const unsigned = `${header}.${claims}`;
        return `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url')}`;
    };

/**
 * A real OIDC verifier whose discovery and key retrieval are deterministic.
 *
 * @param publicKey - The fixture signing key's public half.
 * @returns The verifier effect.
 */
const clientVerifier = (publicKey: ReturnType<typeof generateKeyPairSync>['publicKey']) =>
    makeOidcVerifier(
        {
            issuer,
            audience: policy.audience,
            clients: ['client-fixture'],
            algorithms: ['RS256'],
            allowInsecureLoopback: false,
        },
        {
            /** Only discovery/JWKS is synthetic; pinned standards validation verifies every signed request. */
            fetch: (url) =>
                Promise.resolve(
                    Response.json(
                        url.endsWith('/.well-known/openid-configuration')
                            ? { issuer, jwks_uri: `${issuer}/jwks` }
                            : {
                                  keys: [
                                      {
                                          ...publicKey.export({ format: 'jwk' }),
                                          kid: 'client-test',
                                          alg: 'RS256',
                                          use: 'sig',
                                      },
                                  ],
                              }
                    )
                ),
        }
    );

/** Synthetic caller proof and tenant target for one client call. */
interface ProofOptions {
    credential?: string;
    route?: TenantId;
}

/**
 * Bind the portable client calls to the loopback listener, a default proof and the capturing logger.
 *
 * @param baseUrl - The listener origin.
 * @param token - The default bearer proof.
 * @param logger - The capturing logger.
 * @returns The invoke, batch and discover calls.
 */
const clientCalls = (baseUrl: string, token: string, logger: ReturnType<typeof captureLogs>) => {
    /** Provide the transport, a redacted synthetic proof and the capturing logger to one client call. */
    const over =
        (credential: string) =>
        /**
         * Provide one client call with the fetch transport, the credential as a redacted proof, and the capturing
         * logger.
         *
         * @param call - The portable client call.
         * @returns The call with its transport, proof and logger requirements satisfied.
         */
        <A, E, R>(call: Effect.Effect<A, E, R>) =>
            call.pipe(
                Effect.provide(FetchHttpClient.layer),
                Effect.provideService(HttpActionCredentials, { proof: Effect.succeed(Redacted.make(credential)) }),
                Effect.provide(Logger.replace(Logger.defaultLogger, logger))
            );
    return {
        /** Execute the public portable client over real sockets while changing only synthetic caller proof and target. */
        invoke: <S extends ActionSpec>(
            spec: S,
            value: NoInfer<Input<S>>,
            key = 'client-write',
            { credential = token, route = tenant }: ProofOptions = {}
        ) => over(credential)(invokeHttpAction(spec, value, { baseUrl, tenant: route, idempotencyKey: key })),
        /** Invoke the new public batch client over real JWT/HTTP/SQL/Cluster with no accepting verifier or executor stub. */
        batch: <const S extends readonly ActionSpec[]>(
            specs: S,
            calls: NoInfer<HttpActionBatchCalls<S>>,
            credential = token,
            route = tenant
        ) => over(credential)(invokeHttpActionBatch(specs, calls, { baseUrl, tenant: route })),
        /** Fetch caller-private current inventory over the actual signed-proof HTTP boundary, never an in-process document adapter. */
        discover: (credential = token, route = tenant) =>
            over(credential)(discoverHttpActions({ baseUrl, tenant: route })),
    };
};

/** Real SQL identity and backend Cluster composition; only synthetic token discovery/key material is fixture-owned. */
const fixture = Effect.gen(
    /** Own a disposable database, migrated storage, signed issuer, registered action and loopback listener. */ function* () {
        const database = yield* clientDatabase;
        const routing = Layer.succeed(CurrentTenant, { id: tenant });
        const state = yield* Layer.build(
            Layer.mergeAll(storage('postgres'), identityStore).pipe(
                Layer.provide(routing),
                Layer.provide(Layer.succeedContext(database.connection))
            )
        );
        const identity = Context.get(state, IdentityStore);
        yield* seedIdentity(identity);
        const security = yield* Layer.build(
            identitySecurity.pipe(Layer.provide(routing), Layer.provide(Layer.succeedContext(state)))
        );
        const control: ClientControl = { http: true, batch: true, write: true, denySecond: false };
        const dependencies = clientDependencies(security, control);
        const hostContext = yield* Layer.build(
            ActionHostLive.pipe(
                Layer.provide(durable),
                Layer.provide(dependencies),
                Layer.provide(routing),
                Layer.provide(Layer.succeedContext(state))
            )
        );
        yield* initializeClient(Context.get(hostContext, ActionHost)).pipe(
            Effect.provide(Layer.merge(routing, Layer.succeedContext(state)))
        );
        const captured: string[] = [];
        const logger = captureLogs(captured);
        const runner = yield* clusterRunner(dependencies, database, logger);
        const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
        const mint = minter(privateKey, Math.floor(Date.now() / 1000));
        const services = Layer.mergeAll(
            dependencies,
            routing,
            Layer.succeedContext(state),
            oidcStandardsVerifier(yield* clientVerifier(publicKey)),
            Layer.succeed(ActionInventory, Context.get(hostContext, ActionInventory)),
            Layer.succeed(ClusterActions, Context.get(runner, ClusterActions))
        );
        const address = yield* serveLocalHttp(policy).pipe(
            Effect.provide(services),
            Effect.withConfigProvider(
                ConfigProvider.fromMap(
                    new Map([
                        ['EVENTIVA_ENVIRONMENT', 'test'],
                        ['HTTP_PORT', '0'],
                    ])
                )
            ),
            Effect.provide(Logger.replace(Logger.defaultLogger, logger))
        );
        if (address._tag !== 'TcpAddress') return yield* Effect.dieMessage('missing loopback address');
        const token = mint();
        return {
            ...clientCalls(`http://127.0.0.1:${address.port}`, token, logger),
            control,
            sql: database.sql,
            identity,
            store: Context.get(state, Storage),
            mint,
            token,
            captured,
            register: Context.get(hostContext, ActionHost).register,
            inventory: Context.get(hostContext, ActionInventory),
        };
    }
);

/** The composed fixture: portable client calls, live gates and durable evidence handles. */
type ClientFixture = Effect.Effect.Success<typeof fixture>;

/** One inventory entry as the HTTP projection sees it. */
type ProjectedAction = Effect.Effect.Success<ReturnType<ClientFixture['inventory']['list']>>[number];

/** A decoded discovery document. */
type Discovered = Effect.Effect.Success<ReturnType<ClientFixture['discover']>>;

/** The disclosed projection and its expected per-action routes. */
interface Projection {
    readonly projected: ReadonlyArray<ProjectedAction>;
    readonly expected: Array<string>;
}

const prefix = `/tenants/${tenant}`;
const batchPath = `${prefix}/actions:batch`;
const human = { subject, session, tenant, kind: 'human' as const };
const foreignTenant = TenantId.make(id(999));

/**
 * Credentials that are absent, unsigned, not a token, or validly signed but expired.
 *
 * @param f - The composed fixture.
 * @returns The refused credentials.
 */
const invalidCredentials = (f: ClientFixture) => [
    '',
    session,
    'not-a-token',
    f.mint({ exp: Math.floor(Date.now() / 1000) - 1 }),
];

/** Refuse discovery for every invalid proof and a foreign tenant. */
const refusesDiscovery = (f: ClientFixture) =>
    Effect.gen(
        /** Require each invalid credential to fail as unauthenticated, and a valid token against a foreign tenant to fail as unavailable. */ function* () {
            for (const credential of invalidCredentials(f))
                expect((yield* f.discover(credential).pipe(Effect.flip)).reason).toBe('unauthenticated');
            expect((yield* f.discover(f.token, foreignTenant).pipe(Effect.flip)).reason).toBe('unavailable');
        }
    );

/** Read the non-sensitive projection the HTTP boundary discloses, independently of the client. */
const disclosedProjection = (f: ClientFixture) =>
    Effect.gen(
        /** List the caller's inventory without sensitive entries, derive each per-action route, and require exactly the batch label, batch write and write actions. */ function* () {
            const projected = (yield* f.inventory.list(human)).filter(
                /** Match the existing HTTP boundary, not a separately maintained client catalogue. */ (entry) =>
                    !entry.sensitive
            );
            const expected = projected.map(
                /** Include every actually disclosed registered action, not just a known successful route. */ (entry) =>
                    `${prefix}/actions/${entry.id}`
            );
            expect(
                projected
                    .map(/** Assert the fixture's asymmetric complete inventory independently. */ (entry) => entry.id)
                    .sort()
            ).toEqual([batchLabel.name, batchWrite.name, write.name].sort());
            const projection: Projection = { projected, expected };
            return projection;
        }
    );

/**
 * Check one advertised operation against its registered metadata and provider schemas.
 *
 * @param document - The discovered document.
 * @param action - The registered, projected action.
 */
const expectAdvertisedOperation = (document: Discovered, action: ProjectedAction) => {
    const operation = ['paths', `${prefix}/actions/${action.id}`, 'post'];
    expect(document).toHaveProperty([...operation, 'x-action-version'], action.version);
    expect(document).toHaveProperty([...operation, 'x-action-permission'], action.permission);
    expect(document).toHaveProperty([...operation, 'x-action-approval'], action.approval);
    expect(document).toHaveProperty([...operation, 'x-action-risk'], action.risk);
    expect(document).toHaveProperty(
        [...operation, 'requestBody', 'content', 'application/json', 'schema', 'properties', 'input'],
        action.providerSchemas.anthropic.input
    );
    expect(document).toHaveProperty(
        [...operation, 'responses', '200', 'content', 'application/json', 'schema', 'properties', 'output'],
        action.providerSchemas.anthropic.output
    );
};

/** Compare the complete discovered document with the disclosed projection. */
const reconcilesDiscovery = (f: ClientFixture, { projected, expected }: Projection) =>
    Effect.gen(
        /** Require exactly the projected routes plus the batch route, bearer-only security, matching per-operation metadata and schemas and no hidden or sensitive action name; return the document as the refresh baseline. */ function* () {
            const first = yield* f.discover();
            expect(Object.keys(first.paths).sort()).toEqual([...expected, batchPath].sort());
            expect(first.components.securitySchemes).toEqual({ bearerAuth: { type: 'http', scheme: 'bearer' } });
            for (const action of projected) expectAdvertisedOperation(first, action);
            expect(JSON.stringify(first)).not.toContain(hidden.name);
            expect(JSON.stringify(first)).not.toContain(sensitive.name);
            return first;
        }
    );

/** Each transport, batch and action gate change is reflected by the next discovery. */
const refreshesOnGates = (f: ClientFixture, expected: Array<string>, first: Discovered) =>
    Effect.gen(
        /** Switch the batch, transport and write gates off one at a time, check the next discovery or invocation reflects each, and restore every gate before returning. */ function* () {
            f.control.batch = false;
            expect(Object.keys((yield* f.discover()).paths).sort()).toEqual(expected.sort());
            f.control.batch = true;
            f.control.http = false;
            expect((yield* f.discover().pipe(Effect.flip)).reason).toBe('unavailable');
            f.control.http = true;
            expect(Object.keys((yield* f.discover()).paths).sort()).toEqual(Object.keys(first.paths).sort());
            f.control.write = false;
            expect((yield* f.discover()).paths).not.toHaveProperty(`${prefix}/actions/${write.name}`);
            expect((yield* f.invoke(write, input, 'revoked-discovery').pipe(Effect.flip)).reason).toBe('unavailable');
            f.control.write = true;
            expect((yield* f.discover()).paths).toHaveProperty(`${prefix}/actions/${write.name}`);
        }
    );

/** With zero roles only the batch transport is advertised, with no callable item schema. */
const expectBatchOnly = (noRoles: Discovered) => {
    expect(Object.keys(noRoles.paths)).toEqual([batchPath]);
    const batchOperation = ['paths', batchPath, 'post'];
    expect(noRoles).toHaveProperty(
        [...batchOperation, 'requestBody', 'content', 'application/json', 'schema', 'properties', 'calls', 'items'],
        { not: {} }
    );
    expect(noRoles).toHaveProperty(
        [
            ...batchOperation,
            'responses',
            '200',
            'content',
            'application/json',
            'schema',
            'properties',
            'results',
            'items',
            'properties',
            'output',
        ],
        { not: {} }
    );
};

/** Removing roles and deactivating membership withdraw routes and execution; restoring them restores discovery. */
const refreshesOnMembership = (f: ClientFixture, expected: Array<string>, first: Discovered) =>
    Effect.gen(
        /**
         * Strip the membership's roles and then deactivate it, checking discovery, batch and invocation refusals with
         * no commit or operational record, and restore the original membership at the end.
         *
         * Route advertisement describes transport, not authority: with both gates on, zero roles still exposes batch
         * only.
         */ function* () {
            const membership = yield* f.identity.get('membership', subject);
            if (!membership) return yield* Effect.dieMessage('missing discovery membership');
            yield* f.identity.put('membership', { ...membership.value, roles: [] }, membership.version);
            expectBatchOnly(yield* f.discover());
            expect(
                (yield* f.batch([write], [{ input, idempotencyKey: 'no-roles-batch' }]).pipe(Effect.flip)).reason
            ).toBe('unavailable');
            f.control.batch = false;
            expect((yield* f.discover()).paths).toEqual({});
            f.control.batch = true;
            expect((yield* f.invoke(write, input, 'permission-revoked').pipe(Effect.flip)).reason).toBe('unavailable');
            expect(yield* f.sql`SELECT * FROM action_commit`).toEqual([]);
            expect(yield* f.sql`SELECT * FROM operational_record`).toEqual([]);
            expect(Object.keys(first.paths).sort()).toEqual([...expected, batchPath].sort());
            yield* f.identity.put('membership', { ...membership.value, active: false }, membership.version + 1);
            expect((yield* f.discover().pipe(Effect.flip)).reason).toBe('unauthenticated');
            yield* f.identity.put('membership', membership.value, membership.version + 2);
            expect(Object.keys((yield* f.discover()).paths).sort()).toEqual(Object.keys(first.paths).sort());
        }
    );

/** An unrepresentable registered schema must still make actual discovery fail closed. */
const unsupportedDiscovery = (f: ClientFixture) =>
    Effect.gen(
        /**
         * Register an action with a transforming input codec and require discovery to fail as unavailable; the caller's
         * scope unregisters it.
         *
         * Scope removal restores inventory; this is a negative contract test, not transformed-server support.
         */ function* () {
            const unsupported = define('unsupported.discovery', {
                ...common,
                input: Schema.Struct({ units: Schema.NumberFromString, adjustment: Schema.Int }),
            });
            yield* f.register({
                manifest: {
                    format: 1,
                    id: 'unsupported-discovery',
                    version: '1.0.0',
                    description: 'Negative discovery control.',
                    actions: [unsupported.name],
                    flags: [],
                },
                actions: [
                    implement(
                        unsupported,
                        /** A failed discovery never grants execution. */ () => Effect.succeed({ total: 999 })
                    ),
                ],
            });
            expect((yield* f.discover().pipe(Effect.flip)).reason).toBe('unavailable');
        }
    );

/** A deactivated session refuses discovery and execution and leaves no durable writes or leaked proof. */
const revokedSessionDiscovery = (f: ClientFixture) =>
    Effect.gen(
        /** Deactivate the session and require discovery and invocation to fail as unauthenticated with no commit or operational record, and neither the token nor the provider subject in captured logs. */ function* () {
            const stored = yield* f.identity.get('session', session);
            if (!stored) return yield* Effect.dieMessage('missing discovery session');
            yield* f.identity.put('session', { ...stored.value, active: false }, stored.version);
            expect((yield* f.discover().pipe(Effect.flip)).reason).toBe('unauthenticated');
            expect((yield* f.invoke(write, input, 'session-revoked').pipe(Effect.flip)).reason).toBe('unauthenticated');
            expect(yield* f.sql`SELECT * FROM action_commit`).toEqual([]);
            expect(yield* f.sql`SELECT * FROM operational_record`).toEqual([]);
            expect(JSON.stringify(f.captured)).not.toContain(f.token);
            expect(JSON.stringify(f.captured)).not.toContain('provider-not-canonical');
        }
    );

/** A previously disclosed route remains only historical data; every later GET and invocation rechecks authority. */
const discoveryRefresh = () =>
    Effect.gen(
        /**
         * Compare complete provider schemas, then revoke independent gates on the same real host and signed session.
         *
         * Neither possession of a document nor the client fixture's canonical specs may bypass live SQL authority.
         */ function* () {
            const f = yield* fixture;
            yield* refusesDiscovery(f);
            const projection = yield* disclosedProjection(f);
            const first = yield* reconcilesDiscovery(f, projection);
            yield* refreshesOnGates(f, projection.expected, first);
            yield* refreshesOnMembership(f, projection.expected, first);
            yield* Effect.scoped(unsupportedDiscovery(f));
            yield* revokedSessionDiscovery(f);
        }
    );

const batchSpecs = [batchWrite, batchLabel, batchWrite] as const;
const batchCalls = [
    { input: { units: Units.make(7), adjustment: -2 }, idempotencyKey: 'batch:first' },
    { input: { label: 'middle', marker: Units.make(2) }, idempotencyKey: 'batch:middle' },
    { input: { units: Units.make(9), adjustment: -3 }, idempotencyKey: 'batch:last' },
] as const;
const recoveryCalls = [
    { input: { units: Units.make(11), adjustment: -4 }, idempotencyKey: 'recovery:first' },
    { input: { label: 'recover', marker: Units.make(22) }, idempotencyKey: 'recovery:second' },
    { input: { units: Units.make(13), adjustment: 2 }, idempotencyKey: 'recovery:third' },
] as const;

/** Committed action results in key order. */
const committedRows = (f: ClientFixture) =>
    f.sql<{ key: string; result: string }>`SELECT key, result FROM action_commit WHERE result IS NOT NULL ORDER BY key`;

/** Refuse invalid proof, concealed or unknown items, a foreign tenant and a disabled batch gate before any write. */
const refusesBatch = (f: ClientFixture) =>
    Effect.gen(
        /** Refuse invalid proofs, hidden, sensitive and unknown items, a foreign tenant and a disabled batch gate, then require that no commit or order record exists; the batch gate is restored. */ function* () {
            for (const credential of ['', session, f.mint({ exp: Math.floor(Date.now() / 1000) - 1 })])
                expect((yield* f.batch(batchSpecs, batchCalls, credential).pipe(Effect.flip)).reason).toBe(
                    'unauthenticated'
                );
            for (const concealed of [hidden, sensitive])
                expect(
                    (yield* f.batch([batchWrite, concealed], [batchCalls[0], batchCalls[0]]).pipe(Effect.flip)).reason
                ).toBe('unavailable');
            const unknown = define('fixture.unknown', common);
            expect((yield* f.batch([unknown], [batchCalls[0]]).pipe(Effect.flip)).reason).toBe('unavailable');
            expect((yield* f.batch(batchSpecs, batchCalls, f.token, foreignTenant).pipe(Effect.flip)).reason).toBe(
                'unavailable'
            );
            f.control.batch = false;
            expect((yield* f.batch(batchSpecs, batchCalls).pipe(Effect.flip)).reason).toBe('unavailable');
            f.control.batch = true;
            expect(yield* f.sql`SELECT * FROM action_commit`).toEqual([]);
            expect(yield* f.store.get(id(800))).toBeUndefined();
        }
    );

/** Compare only domain outputs; durable receipts are read independently. */
const outputsOf = (results: ReadonlyArray<{ readonly output: unknown }>) =>
    results.map(/** Stable outputs accompany fresh invocation receipts. */ (result) => result.output);

/** Execute heterogeneous items in order once, then replay them without re-execution or new commits. */
const orderedBatchReplay = (f: ClientFixture) =>
    Effect.gen(
        /** Run the three-item batch and check outputs and the 7, 2, 9 order, then replay the same keys and require the same outputs, fresh receipts and unchanged commits and order. */ function* () {
            const first = yield* f.batch(batchSpecs, batchCalls);
            expect(outputsOf(first)).toEqual([{ total: 33 }, { label: 'middle:1' }, { total: 44 }]);
            expect((yield* f.store.get(id(800)))?.payload).toEqual([7, 2, 9]);
            const commits = yield* committedRows(f);
            expect(commits).toHaveLength(3);
            const replay = yield* f.batch(batchSpecs, batchCalls);
            expect(outputsOf(replay)).toEqual([{ total: 33 }, { label: 'middle:1' }, { total: 44 }]);
            for (let index = 0; index < 3; index++) expect(replay[index]?.receiptId).not.toBe(first[index]?.receiptId);
            expect(yield* f.sql`SELECT key, result FROM action_commit WHERE result IS NOT NULL ORDER BY key`).toEqual(
                commits
            );
            expect((yield* f.store.get(id(800)))?.payload).toEqual([7, 2, 9]);
        }
    );

/** A refused second item leaves the committed first item, and the same keys recover the remainder exactly once. */
const refusedSecondRecovery = (f: ClientFixture) =>
    Effect.gen(
        /**
         * Refuse the second item through the resource policy switch and check only the first item committed and the
         * refusal exposes only its tag and reason, then retry the same keys and require the remainder to run once with
         * earlier commits unchanged.
         *
         * Refusal of item two leaves no partial-success result, but the first item is already committed.
         */ function* () {
            f.control.denySecond = true;
            const refusal = yield* f.batch(batchSpecs, recoveryCalls).pipe(Effect.flip);
            expect(refusal.reason).toBe('unavailable');
            expect(Object.keys(refusal).sort()).toEqual(['_tag', 'reason']);
            expect((yield* f.store.get(id(800)))?.payload).toEqual([7, 2, 9, 11]);
            const committedPrefix = yield* committedRows(f);
            expect(committedPrefix).toHaveLength(4);
            f.control.denySecond = false;
            const recovered = yield* f.batch(batchSpecs, recoveryCalls);
            expect(outputsOf(recovered)).toEqual([{ total: 54 }, { label: 'recover:4' }, { total: 72 }]);
            expect((yield* f.store.get(id(800)))?.payload).toEqual([7, 2, 9, 11, 22, 13]);
            expect(yield* f.sql`SELECT key, result FROM action_commit WHERE result IS NOT NULL`).toHaveLength(6);
            for (const row of committedPrefix)
                expect(yield* f.sql`SELECT key, result FROM action_commit WHERE key = ${row.key}`).toEqual([row]);
        }
    );

/** Revoked roles and session refuse the batch and leave the durable sequence unchanged. */
const revokedBatch = (f: ClientFixture) =>
    Effect.gen(
        /** Strip and restore the roles, then deactivate the session; the batch must fail as unavailable and then unauthenticated, with the order record unchanged and the token absent from logs. */ function* () {
            const membership = yield* f.identity.get('membership', subject);
            if (!membership) return yield* Effect.dieMessage('missing membership');
            yield* f.identity.put('membership', { ...membership.value, roles: [] }, membership.version);
            expect((yield* f.batch(batchSpecs, recoveryCalls).pipe(Effect.flip)).reason).toBe('unavailable');
            yield* f.identity.put('membership', membership.value, membership.version + 1);
            const stored = yield* f.identity.get('session', session);
            if (!stored) return yield* Effect.dieMessage('missing session');
            yield* f.identity.put('session', { ...stored.value, active: false }, stored.version);
            expect((yield* f.batch(batchSpecs, recoveryCalls).pipe(Effect.flip)).reason).toBe('unauthenticated');
            expect((yield* f.store.get(id(800)))?.payload).toEqual([7, 2, 9, 11, 22, 13]);
            expect(JSON.stringify(f.captured)).not.toContain(f.token);
        }
    );

/** Public client calls cross actual JWT, SQL authority and Cluster before independent durable-state assertions. */
const batchOrderAndRecovery = () =>
    Effect.gen(
        /**
         * A transient resource refusal is server-side, not a client codec defect or invented rollback.
         *
         * Asymmetric markers and outputs expose reordering, duplicates and an incorrectly dispatched third item.
         */ function* () {
            const f = yield* fixture;
            yield* refusesBatch(f);
            yield* orderedBatchReplay(f);
            yield* refusedSecondRecovery(f);
            yield* revokedBatch(f);
        }
    );

/** Refuse invalid proof, concealed actions and a foreign tenant with typed client failures. */
const refusesInvoke = (f: ClientFixture) =>
    Effect.gen(
        /** Require every invalid credential to fail as a typed unauthenticated client failure, and hidden or sensitive actions and a foreign tenant to fail as unavailable. */ function* () {
            for (const credential of invalidCredentials(f)) {
                const refused = yield* f.invoke(write, input, 'invalid-proof', { credential }).pipe(Effect.flip);
                expect(refused).toBeInstanceOf(HttpActionClientFailure);
                expect(refused.reason).toBe('unauthenticated');
            }
            for (const spec of [hidden, sensitive]) {
                expect((yield* f.invoke(spec, input, 'hidden').pipe(Effect.flip)).reason).toBe('unavailable');
            }
            expect((yield* f.invoke(write, input, 'foreign', { route: foreignTenant }).pipe(Effect.flip)).reason).toBe(
                'unavailable'
            );
        }
    );

/** The committed result the durable executor stored for the first invocation. */
const CommittedResult = Schema.parseJson(
    Schema.Struct({
        output: Schema.Struct({
            format: Schema.Literal(1),
            output: Schema.Struct({ total: Schema.Int }),
            resources: Schema.Array(Schema.Unknown),
        }),
        receipt: Schema.Struct({ id: Schema.String }),
    })
);

/** Commit once with canonical output, replay without replacing the commit, and refuse a conflicting replay. */
const canonicalReplay = (f: ClientFixture) =>
    Effect.gen(
        /**
         * Invoke once and check the stored commit matches the output and receipt, replay the same key for the same
         * output, a fresh receipt and an unchanged commit, then require a changed input under that key to fail as
         * unavailable.
         *
         * A fresh wire invocation records reauthorization; it does not replace the original commit receipt.
         */ function* () {
            const first = yield* f.invoke(write, input);
            expect(first.output).toEqual({ total: 33 });
            expect(first.receiptId.length).toBeGreaterThan(0);
            const committed = yield* f.sql<{
                result: string;
            }>`SELECT result FROM action_commit WHERE result IS NOT NULL`;
            expect(committed).toHaveLength(1);
            const original = yield* Schema.decodeUnknown(CommittedResult)(committed[0]?.result);
            expect(original).toEqual({
                output: { format: 1, output: { total: 33 }, resources: [] },
                receipt: { id: first.receiptId },
            });
            const replay = yield* f.invoke(write, input);
            expect(replay.output).toEqual({ total: 33 });
            expect(replay.receiptId).not.toBe(first.receiptId);
            expect(yield* f.sql<{ result: string }>`SELECT result FROM action_commit WHERE result IS NOT NULL`).toEqual(
                committed
            );
            expect((yield* f.invoke(write, { units: Units.make(9), adjustment: -2 }).pipe(Effect.flip)).reason).toBe(
                'unavailable'
            );
        }
    );

/** Exactly one business write, and both successful receipts carry the canonical SQL identity. */
const invocationEvidence = (f: ClientFixture) =>
    Effect.gen(
        /** Require exactly one operational record and two succeeded audit receipts, both for the canonical human caller. */ function* () {
            expect(yield* f.sql<{ count: number }>`SELECT COUNT(*)::integer AS count FROM operational_record`).toEqual([
                { count: 1 },
            ]);
            expect(
                (yield* f.identity.audit(100))
                    .filter(
                        /** Require independent persisted receipts for both successful invocations. */ (receipt) =>
                            receipt.outcome === 'succeeded'
                    )
                    .map(
                        /** Raw provider subjects cannot substitute for canonical SQL identity. */ (receipt) =>
                            receipt.caller
                    )
            ).toEqual([human, human]);
        }
    );

/** A portable codec can be valid while this server's current discovery compiler explicitly cannot advertise it. */
const unsupportedTransform = (f: ClientFixture) =>
    Effect.gen(
        /**
         * Register an action with a transforming input codec in the caller's scope; listing inventory must then fail
         * and invoking the valid write action must fail as unavailable.
         *
         * Unregister on scope close; otherwise the negative discovery control would mask later revocation checks.
         */ function* () {
            const unsupported = define('unsupported.transform', {
                ...common,
                input: Schema.Struct({ units: Schema.NumberFromString, adjustment: Schema.Int }),
            });
            yield* f.register({
                manifest: {
                    format: 1,
                    id: 'unsupported',
                    version: '1.0.0',
                    description: 'Transformation negative control.',
                    actions: [unsupported.name],
                    flags: [],
                },
                actions: [
                    implement(
                        unsupported,
                        /** This handler must never become reachable through failed discovery. */ () =>
                            Effect.succeed({ total: 999 })
                    ),
                ],
            });
            expect((yield* f.inventory.list(human).pipe(Effect.either))._tag).toBe('Left');
            expect((yield* f.invoke(write, input).pipe(Effect.flip)).reason).toBe('unavailable');
        }
    );

/** Revoked roles and session deny later invocations without new writes or leaked proof. */
const revokedInvoke = (f: ClientFixture) =>
    Effect.gen(
        /** Strip and restore the roles, then deactivate the session; invocation must fail as unavailable and then unauthenticated, the operational record count must stay one, and neither token nor provider subject may reach the logs. */ function* () {
            const membership = yield* f.identity.get('membership', subject);
            if (!membership) return yield* Effect.dieMessage('fixture membership missing');
            yield* f.identity.put('membership', { ...membership.value, roles: [] }, membership.version);
            expect((yield* f.invoke(write, input).pipe(Effect.flip)).reason).toBe('unavailable');
            yield* f.identity.put('membership', membership.value, membership.version + 1);
            const stored = yield* f.identity.get('session', session);
            if (!stored) return yield* Effect.dieMessage('fixture session missing');
            yield* f.identity.put('session', { ...stored.value, active: false }, stored.version);
            expect((yield* f.invoke(write, input).pipe(Effect.flip)).reason).toBe('unauthenticated');
            expect(yield* f.sql<{ count: number }>`SELECT COUNT(*)::integer AS count FROM operational_record`).toEqual([
                { count: 1 },
            ]);
            expect(JSON.stringify(f.captured)).not.toContain(f.token);
            expect(JSON.stringify(f.captured)).not.toContain('provider-not-canonical');
        }
    );

/** Exercise all acceptance through the client, then inspect independent durable SQL evidence. */
const canonicalInvocation = () =>
    Effect.gen(
        /** Own one live host so later policy/session changes must invalidate earlier successful calls. */ function* () {
            const f = yield* fixture;
            yield* refusesInvoke(f);
            yield* canonicalReplay(f);
            yield* invocationEvidence(f);
            yield* Effect.scoped(unsupportedTransform(f));
            yield* revokedInvoke(f);
        }
    );

describe(
    'portable client versus authenticated HTTP and real SQL Cluster',
    /** New client conformance leaves the original HTTP source and original conformance unchanged. */ () => {
        it.scopedLive(
            'discovers exact current non-sensitive inventory and refreshes after action, transport and SQL authority revocation',
            discoveryRefresh,
            60000
        );

        it.scopedLive(
            'preserves heterogeneous order, durable replay and explicit same-key recovery after a refused second item',
            batchOrderAndRecovery,
            60000
        );

        it.scopedLive(
            'preserves canonical output, durable replay and live denial without treating spec possession as authority',
            canonicalInvocation,
            60000
        );
    }
);
