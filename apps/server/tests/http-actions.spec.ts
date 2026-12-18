/**
 * @file apps/server/tests/http-actions.spec.ts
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
import * as HttpBody from '@effect/platform/HttpBody';
import * as HttpClient from '@effect/platform/HttpClient';
import * as HttpClientRequest from '@effect/platform/HttpClientRequest';
import type * as HttpClientResponse from '@effect/platform/HttpClientResponse';
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer';
import { SqlClient } from '@effect/sql';
import { describe, expect, it } from '@effect/vitest';
import { define, RateLimits } from '@eventiva/contracts/action';
import { Authorizer } from '@eventiva/contracts/caller';
import { Forbidden } from '@eventiva/contracts/errors';
import { Flags } from '@eventiva/contracts/flags';
import { IdentityStore, RoleId, organizationGet } from '@eventiva/contracts/identity';
import { SubjectId, TenantId } from '@eventiva/contracts/ids';
import { ActionInventory } from '@eventiva/contracts/inventory';
import { CurrentTenant, EpochMillis, RoutingDenied, Storage } from '@eventiva/contracts/storage';
import { identityStore } from '@eventiva/integrations.sql/identity';
import { load, migrate } from '@eventiva/integrations.sql/migrations';
import { client } from '@eventiva/integrations.sql/postgres';
import { sqlRouter } from '@eventiva/integrations.sql/router';
import { storage } from '@eventiva/integrations.sql/storage';
import { makeOidcVerifier, oidcSessionId } from '@eventiva/integrations.oidc/token';
import { implement } from '@eventiva/runtime/action';
import { ActionHost, ActionHostLive } from '@eventiva/runtime/host';
import { identitySecurity } from '@eventiva/runtime/identity';
import { Approvals, InputDigest, InvocationDenied } from '@eventiva/runtime/invocation';
import { callerQuotas, makeRateLimiterMemory, RateLimiter } from '@eventiva/runtime/rate-limit';
import { durable } from '@eventiva/runtime/storage';
import { ConfigProvider, Context, Effect, Exit, Layer, Logger, Ref, Schedule, Schema } from 'effect';
import { backend } from '../src/backend.ts';
import { DeploymentProfile } from '../src/cluster-profile.ts';
import { ClusterActions } from '../src/cluster-actions.ts';
import { ClusterStatus } from '../src/cluster.ts';
import { httpActionsFlag, httpActionsRateLimit } from '../src/http-actions.ts';
import { serveLocalHttp } from '../src/http-entry.ts';
import { oidcStandardsVerifier } from '../src/identity-oidc.ts';

/** Stable test-only UUIDs keep canonical identity visibly different from provider subjects. */
const id = (value: number) => `019b0000-0000-7000-8000-${value.toString(16).padStart(12, '0')}`;
const tenant = TenantId.make(id(401));
const subject = SubjectId.make(id(402));
const role = RoleId.make(id(403));
const issuer = 'https://http-issuer.example.test/realms/eventiva';
const policy = { issuer, audience: 'eventiva-http', scopes: ['eventiva.invoke'] };
const session = oidcSessionId(issuer, 'provider-http-session');
const Input = Schema.Struct({ value: Schema.Int });
const common = {
    version: 3,
    description: 'Synthetic registered HTTP conformance action.',
    input: Input,
    output: Schema.Struct({ value: Schema.Number }),
    permission: 'fixture.invoke',
    sideEffect: 'read',
    rateLimit: RateLimits.read,
    offline: 'online-only',
} as const;
const write = define('fixture.write', { ...common, sideEffect: 'write', rateLimit: RateLimits.write });
const read = define('fixture.read', common);
const hidden = define('fixture.hidden', { ...common, permission: 'fixture.admin' });
const disabled = define('fixture.disabled', { ...common, flag: 'fixture.disabled-enabled' });
const sensitive = define('fixture.secret', { ...common, sensitive: true, description: 'PRIVATE_METADATA_CANARY' });
/** Two calls per caller each minute, so the third is refused over HTTP. */
const limited = define('fixture.limited', {
    ...common,
    rateLimit: { caller: { requests: 2, windowMillis: 60_000 }, tenant: { requests: 100, windowMillis: 60_000 } },
});
const registered = [write, read, hidden, disabled, sensitive, limited];
const disabledFlag = {
    key: 'fixture.disabled-enabled',
    description: 'Conformance gate.',
    owner: 'test',
    safeDefault: false,
};

/** Isolate every SQL connection's credential in a scoped configuration provider, not logs. */
const pg = (url: string) =>
    client.pipe(Layer.provide(Layer.setConfigProvider(ConfigProvider.fromMap(new Map([['DATABASE_URL', url]])))));

/** Create, finalize and migrate one owned disposable database on the loopback test endpoint. */
const httpDatabase = Effect.gen(
    /**
     * Own the database lifecycle so teardown runs after every client built from it closes.
     *
     * A private database and real runner keep replay/revocation assertions independent of other tests' authority.
     */ function* () {
        const target = new URL(
            process.env['STORAGE_TEST_POSTGRES_URL'] ?? 'postgres://postgres@127.0.0.1:5432/eventiva_test'
        );
        expect(['localhost', '127.0.0.1', '[::1]']).toContain(target.hostname);
        expect(target.pathname).toBe('/eventiva_test');
        const admin = Context.get(yield* Layer.build(pg(target.toString())), SqlClient.SqlClient);
        const database = `http_test_${randomUUID().replaceAll('-', '')}`;
        yield* admin`CREATE DATABASE ${admin(database)} TEMPLATE template0`;
        yield* Effect.addFinalizer(
            /** Terminate only the fixture role's sessions before plain DROP; do not terminate roleless server processes. */ () =>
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
type HttpDatabase = Effect.Effect.Success<typeof httpDatabase>;

/**
 * Provision the human principal, its live session, the fixture role and membership, and the provider link.
 *
 * @param identity - The tenant identity store.
 */
const seedIdentity = (identity: IdentityStore['Type']) =>
    Effect.gen(
        /** Write the principal, session, role, membership and provider link in dependency order; each put has a null expected version, so it only creates. */ function* () {
            const expiresAt = EpochMillis.make(Date.now() + 300000);
            yield* identity.put('principal', { id: subject, kind: 'human', active: true }, null);
            yield* identity.put('session', { id: session, subject, active: true, expiresAt, delegation: null }, null);
            yield* identity.put(
                'role',
                {
                    id: role,
                    name: 'HTTP fixture',
                    grants: [{ permission: 'fixture.invoke', resources: ['organization'] }],
                },
                null
            );
            yield* identity.put('membership', { id: subject, active: true, roles: [role] }, null);
            yield* identity.link({ issuer, subject: 'external-subject-NOT-canonical' }, subject);
        }
    );

/** A mutable fault switch that makes flag evaluation fail while it is set. */
interface FlagFault {
    flags: boolean;
}

/**
 * Enable only this local HTTP fixture capability; undeclared/disabled flags retain safe defaults.
 *
 * @param enabled - The live transport flag value.
 * @param fault - The flag-outage switch.
 * @returns The flags layer.
 */
const fixtureFlags = (enabled: Ref.Ref<boolean>, fault: FlagFault) =>
    Layer.succeed(Flags, {
        /** Fail closed with a canary-bearing defect while the outage switch is set. */
        evaluate: (flag) =>
            fault.flags
                ? Effect.dieMessage('RAW_INPUT_CANARY')
                : Ref.get(enabled).pipe(
                      Effect.map(
                          /** Preserve module flags independently of the transport flag. */ (on) => ({
                              flag: flag.key,
                              value: flag.key === httpActionsFlag.key ? on : flag.safeDefault,
                              fallback: false,
                              reason: 'TEST',
                          })
                      )
                  ),
    });

/**
 * Live SQL security, fixture flags, canonical digest and refusing approvals for every fixture invocation.
 *
 * @param security - The built identity security context.
 * @param flags - The fixture flags layer.
 * @returns The dependency layer.
 */
const httpDependencies = (
    security: Context.Context<Layer.Layer.Success<typeof identitySecurity>>,
    flags: Layer.Layer<Flags>
) => {
    const live = Context.get(security, Authorizer);
    return Layer.mergeAll(
        Layer.succeedContext(security),
        flags,
        Layer.succeed(Authorizer, {
            canInvoke: live.canInvoke,
            /** The synthetic module owns exactly an organization target; delegate its current grant check to live SQL identity. */
            check: (caller, spec, input) =>
                registered.some(
                    /** Accept only definitions this fixture actually registers. */ (entry) => entry.name === spec.name
                ) && Schema.is(Input)(input)
                    ? live.check(caller, { ...spec, name: organizationGet.name }, input)
                    : Effect.fail(new Forbidden({ action: spec.name, reason: 'resource-policy-required' })),
        }),
        Layer.succeed(InputDigest, {
            /** Exercise real canonical SHA-256 binding in the existing durable executor. */ digest: (value) =>
                Effect.sync(
                    /** No input text is retained by the hash service. */ () =>
                        createHash('sha256').update(value).digest('hex')
                ),
        }),
        Layer.succeed(Approvals, {
            /** No synthetic approval can satisfy a protected operation. */ get: () =>
                Effect.fail(new InvocationDenied({ action: '<approval>', reason: 'approval-unavailable' })),
            /** Keep accepting use unavailable under the same denying fixture contract. */ use: () =>
                Effect.fail(new InvocationDenied({ action: '<approval>', reason: 'approval-unavailable' })),
            /** No approved read can acquire a transaction through this denying fixture. */ transaction: () =>
                Effect.fail(new InvocationDenied({ action: '<approval>', reason: 'approval-unavailable' })),
        })
    );
};

/**
 * Prove the mutation is not executed twice on replay, and keep read output asymmetric.
 *
 * @param routed - The router-selected tenant storage.
 * @param spec - The registered definition being implemented.
 * @returns The implementation handler.
 */
const fixtureHandler =
    (routed: Context.Tag.Service<typeof Storage>, spec: (typeof registered)[number]) =>
    /**
     * Run one fixture action: the write action creates the fixed record id(404), so a second execution dies on the
     * collision, and every other action adds three without touching storage.
     *
     * @param input - The decoded action input.
     * @returns An Effect of the doubled value for the write action or the value plus three otherwise; storage failures
     * die.
     */
    (input: { readonly value: number }) =>
        spec.name === write.name
            ? routed
                  .create({ id: id(404), state: 'pending', version: 0, payload: input.value, leaseUntil: null })
                  .pipe(Effect.as({ value: input.value * 2 }), Effect.orDie)
            : Effect.succeed({ value: input.value + 3 });

/** Reuse this exact module initializer for discovery and for the backend's independently routed execution host. */
const initializeFixture = (host: ActionHost['Type']) =>
    Effect.gen(
        /**
         * Capture only the router-selected Storage, not a transport-selected client or caller.
         *
         * Discovery and execution register the same definitions but must obtain their own trusted tenant route.
         */ function* () {
            const bound = yield* CurrentTenant;
            expect(bound.id).toBe(tenant);
            const routed = yield* Storage;
            yield* host.register({
                manifest: {
                    format: 1,
                    id: 'fixture',
                    version: '1.0.0',
                    description: 'HTTP fixture.',
                    actions: registered.map(
                        /** Derive discovery from actual registered bindings. */ (action) => action.name
                    ),
                    flags: [disabledFlag],
                },
                actions: registered.map(
                    /** The host still decodes the declared input and writes its durable receipt/integrity record. */ (
                        spec
                    ) => implement(spec, fixtureHandler(routed, spec))
                ),
            });
        }
    );

/**
 * Capture structured logger inputs to independently reject token and raw-input canaries.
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
        /** A second tenant is not another name for this database. */ (candidate) =>
            candidate === tenant ? Effect.succeed(sql) : Effect.fail(new RoutingDenied({ reason: 'unknown tenant' })),
        /** This synthetic fixture owns only its explicitly provisioned trusted route. */ (candidate) =>
            candidate === tenant ? Effect.void : Effect.fail(new RoutingDenied({ reason: 'unknown tenant' }))
    );

/**
 * Build the real SQL Cluster runner and dispatch only after real SQL shard ownership.
 *
 * @param dependencies - The shared security and invocation layer.
 * @param database - The owned database connection and client.
 * @param logger - The capturing logger.
 * @returns The runner context.
 */
const clusterRunner = (
    dependencies: ReturnType<typeof httpDependencies>,
    database: HttpDatabase,
    logger: ReturnType<typeof captureLogs>
) =>
    Effect.gen(
        /** Prebind a loopback socket, build the community backend with eight shards over the fixture route, poll cluster status until healthy within ten seconds, and require the runner context to expose no ActionHost. */ function* () {
            const socket = yield* NodeSocketServer.make({ host: '127.0.0.1', port: 0 });
            const profile = yield* Schema.decodeUnknown(DeploymentProfile)({
                edition: 'community',
                shards: 8,
                assignmentRefreshMs: 25,
                messagePollMs: 25,
                replyPollMs: 25,
            });
            const runner = yield* Layer.build(
                backend(profile, initializeFixture, Effect.void, {
                    security: dependencies,
                    preboundSocket: socket,
                }).pipe(
                    Layer.provide(fixtureRoute(database.sql)),
                    Layer.provide(dependencies),
                    Layer.provide(Layer.succeedContext(database.connection))
                )
            ).pipe(Effect.provide(Logger.replace(Logger.defaultLogger, logger)));
            yield* Context.get(runner, ClusterStatus).snapshot.pipe(
                Effect.repeat({
                    schedule: Schedule.spaced('25 millis'),
                    /** Dispatch only after real SQL shard ownership. */ until: (value) => value.status === 'healthy',
                }),
                Effect.timeout('10 seconds')
            );
            expect(Context.getOption(runner, ActionHost)._tag).toBe('None');
            return runner;
        }
    );

/**
 * Mint real signed access credentials for negative claims as well as the allowed identity.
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
     * Sign overridden claims too, so negative cases test claim enforcement rather than merely a broken signature.
     *
     * @param overrides - Claims that replace the defaults, such as an expired `exp` or another `aud`.
     * @returns The compact signed JWT.
     */
    (overrides: object = {}) => {
        const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'at+jwt', kid: 'http-test' })).toString(
            'base64url'
        );
        const claims = Buffer.from(
            JSON.stringify({
                iss: issuer,
                sub: 'external-subject-NOT-canonical',
                aud: policy.audience,
                scope: 'eventiva.invoke',
                sid: 'provider-http-session',
                client_id: 'http-fixture',
                iat: now - 2,
                nbf: now - 2,
                exp: now + 300,
                jti: 'http-proof',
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
const httpVerifier = (publicKey: ReturnType<typeof generateKeyPairSync>['publicKey']) =>
    makeOidcVerifier(
        {
            issuer,
            audience: policy.audience,
            clients: ['http-fixture'],
            algorithms: ['RS256'],
            allowInsecureLoopback: false,
        },
        {
            /** Serve only public discovery/JWKS. Signature verification remains the actual OIDC adapter, never an accepting stub. */ fetch: (
                url
            ) =>
                Promise.resolve(
                    Response.json(
                        url.endsWith('/.well-known/openid-configuration')
                            ? { issuer, jwks_uri: `${issuer}/jwks` }
                            : {
                                  keys: [
                                      {
                                          ...publicKey.export({ format: 'jwk' }),
                                          kid: 'http-test',
                                          alg: 'RS256',
                                          use: 'sig',
                                      },
                                  ],
                              }
                    )
                ),
        }
    );

/** Isolate listener settings from ambient dev credentials and prohibit production composition. */
const listenerConfig = (environment: string, port = '0') =>
    ConfigProvider.fromMap(
        new Map([
            ['EVENTIVA_ENVIRONMENT', environment],
            ['HTTP_PORT', port],
        ])
    );

/** Request overrides for one fixture HTTP call. */
interface RequestOptions {
    method?: 'GET' | 'POST';
    authorization?: string;
    body?: string;
    contentType?: string | null;
    tenantHeader?: string;
}

/**
 * Consume error bodies too, so hidden diagnostics cannot escape assertion.
 *
 * @param reply - The HTTP response.
 * @returns The status, text and headers.
 */
const replyText = (reply: HttpClientResponse.HttpClientResponse) =>
    reply.text.pipe(
        Effect.map(
            /** Preserve wire evidence, not internal error objects. */ (text) => ({
                status: reply.status,
                text,
                headers: reply.headers,
            })
        )
    );

/**
 * Make a real loopback request and fully consume its public response before releasing resources.
 *
 * @param http - The HTTP client.
 * @param base - The listener origin.
 * @param token - The default bearer proof.
 * @returns The request function.
 */
const requester =
    (http: HttpClient.HttpClient, base: string, token: string) =>
    /**
     * Send one request to the listener with the fixture bearer token, JSON content type, an empty tenant header and a
     * default write body unless overridden, and read the closed reply.
     *
     * @param path - The request path below the listener origin.
     * @param options - Method, authorization, body, content-type and tenant-header overrides.
     * @returns An Effect of the reply status, text and headers; transport failures stay in the error channel.
     */
    (path: string, options: RequestOptions = {}) =>
        http
            .execute(
                HttpClientRequest.make(options.method ?? 'POST')(`${base}${path}`).pipe(
                    HttpClientRequest.setHeaders({
                        authorization: options.authorization ?? `Bearer ${token}`,
                        'content-type': options.contentType ?? 'application/json',
                        'x-eventiva-tenant': options.tenantHeader ?? '',
                    }),
                    HttpClientRequest.setBody(
                        options.method === 'GET' || options.contentType === null
                            ? HttpBody.empty
                            : HttpBody.text(
                                  options.body ??
                                      JSON.stringify({ input: { value: 21 }, idempotencyKey: 'http-write' }),
                                  options.contentType ?? 'application/json'
                              )
                    )
                )
            )
            .pipe(Effect.flatMap(replyText));

/** Real signed-token, persistent tenant identity and real PostgreSQL Cluster composition; no accepting identity fixture. */
const fixture = Effect.gen(
    /** Allocate only owned synthetic state and tear it down after listeners, runners and SQL clients close. */ function* () {
        const database = yield* httpDatabase;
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
        const enabled = yield* Ref.make(true);
        const fault: FlagFault = { flags: false };
        const dependencies = httpDependencies(security, fixtureFlags(enabled, fault));
        const hostContext = yield* Layer.build(
            ActionHostLive.pipe(
                Layer.provide(durable),
                Layer.provide(dependencies),
                Layer.provide(routing),
                Layer.provide(Layer.succeedContext(state))
            )
        );
        yield* initializeFixture(Context.get(hostContext, ActionHost)).pipe(
            Effect.provide(Layer.merge(routing, Layer.succeedContext(state)))
        );
        const captured: string[] = [];
        const logger = captureLogs(captured);
        const runner = yield* clusterRunner(dependencies, database, logger);
        const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
        const mint = minter(privateKey, Math.floor(Date.now() / 1000));
        const transportLimiter = yield* Ref.make(yield* makeRateLimiterMemory);
        const services = Layer.mergeAll(
            dependencies,
            Layer.succeed(RateLimiter, {
                /** Delegate to a replaceable limiter, so one step can drain the transport quota and the next start fresh. */
                consume: (requests) =>
                    Effect.flatMap(
                        Ref.get(transportLimiter),
                        /** Charge the current limiter. */ (limiter) => limiter.consume(requests)
                    ),
            }),
            routing,
            Layer.succeedContext(state),
            oidcStandardsVerifier(yield* httpVerifier(publicKey)),
            Layer.succeed(ActionInventory, Context.get(hostContext, ActionInventory)),
            Layer.succeed(ClusterActions, Context.get(runner, ClusterActions))
        );
        const address = yield* serveLocalHttp(policy).pipe(
            Effect.provide(services),
            Effect.withConfigProvider(listenerConfig('test')),
            Effect.provide(Logger.replace(Logger.defaultLogger, logger))
        );
        expect(address._tag).toBe('TcpAddress');
        const base = address._tag === 'TcpAddress' ? `http://127.0.0.1:${address.port}` : '';
        const token = mint();
        return {
            request: requester(yield* HttpClient.HttpClient, base, token),
            token,
            mint,
            identity,
            sql: database.sql,
            enabled,
            captured,
            services,
            transportLimiter,
            fault,
            register: Context.get(hostContext, ActionHost).register,
            inventory: Context.get(hostContext, ActionInventory),
        };
    }
).pipe(Effect.provide(FetchHttpClient.layer));

/** The composed fixture: request driver, credentials and live authority handles. */
type HttpFixture = Effect.Effect.Success<typeof fixture>;

/** One inventory entry as the HTTP projection sees it. */
type ProjectedAction = Effect.Effect.Success<ReturnType<HttpFixture['inventory']['list']>>[number];

const prefix = `/tenants/${tenant}`;
const writePath = `${prefix}/actions/${write.name}`;
const documentPath = `${prefix}/openapi.json`;
const caller = { subject, session, tenant, kind: 'human' as const };

/** The OpenAPI route map the served document must decode to. */
const OpenApiPaths = Schema.parseJson(
    Schema.Struct({
        paths: Schema.Record({
            key: Schema.String,
            value: Schema.Struct({ post: Schema.Struct({ operationId: Schema.String }) }),
        }),
    })
);

/**
 * Every absent, malformed, forged or mis-scoped proof; claim cases are validly signed.
 *
 * @param f - The composed fixture.
 * @returns The authorization header values that must be refused.
 */
const invalidAuthorizations = (f: HttpFixture) => [
    '',
    'Basic invalid',
    `Bearer ${session}`,
    'Bearer not-a-token',
    `Bearer ${f.token} invalid`,
    `Bearer ${f.token.slice(0, f.token.lastIndexOf('.') + 1)}invalid-signature`,
    `Bearer ${'a'.repeat(8193)}`,
    `Bearer ${f.mint({ exp: Math.floor(Date.now() / 1000) - 1 })}`,
    `Bearer ${f.mint({ sub: 'unlinked' })}`,
    `Bearer ${f.mint({ scope: 'openid' })}`,
    `Bearer ${f.mint({ aud: 'other-audience' })}`,
    `Bearer ${f.mint({ sid: 'unprovisioned-session' })}`,
    `Bearer ${f.mint({ nbf: Math.floor(Date.now() / 1000) + 60 })}`,
];

/** Deny every invalid proof with the same closed unauthenticated reply. */
const rejectsInvalidProof = (f: HttpFixture) =>
    Effect.gen(
        /** Send each invalid authorization to the write route and require the same 401 unauthenticated body for every one. */ function* () {
            for (const authorization of invalidAuthorizations(f)) {
                expect(yield* f.request(writePath, { authorization })).toMatchObject({
                    status: 401,
                    text: '{"error":"unauthenticated"}',
                });
            }
        }
    );

/**
 * Check one documented operation against its registered version, permission, schemas and security.
 *
 * @param text - The served OpenAPI document text.
 * @param action - The registered, projected action.
 */
const expectDocumentedOperation = (text: string, action: ProjectedAction) => {
    const operation = ['paths', `${prefix}/actions/${action.id}`, 'post'];
    const document: unknown = JSON.parse(text);
    expect(document).toHaveProperty([...operation, 'x-action-version'], action.version);
    expect(document).toHaveProperty([...operation, 'x-action-permission'], action.permission);
    expect(document).toHaveProperty(
        [...operation, 'requestBody', 'content', 'application/json', 'schema', 'properties', 'input'],
        action.providerSchemas.anthropic.input
    );
    expect(document).toHaveProperty(
        [...operation, 'responses', '200', 'content', 'application/json', 'schema', 'properties', 'output'],
        action.providerSchemas.anthropic.output
    );
    expect(document).toHaveProperty([...operation, 'security'], [{ bearerAuth: [] }]);
};

/** Reconcile the served OpenAPI document with the registered, non-sensitive inventory projection. */
const reconcilesOpenApi = (f: HttpFixture) =>
    Effect.gen(
        /** Require the inventory projection to be exactly the read and write actions, the served document to be uncached and to route exactly those actions with matching metadata and schemas, and the sensitive canary to stay out; return the document text. */ function* () {
            const projected = (yield* f.inventory.list(caller)).filter(
                /** Match the documented non-sensitive HTTP projection. */ (entry) => !entry.sensitive
            );
            expect(
                projected.map(/** Compare complete names, not a success count. */ (entry) => entry.id).sort()
            ).toEqual(['fixture.limited', 'fixture.read', 'fixture.write']);
            const document = yield* f.request(documentPath, { method: 'GET' });
            expect(document.status).toBe(200);
            expect(document.headers['cache-control']).toBe('no-store');
            const decoded = yield* Schema.decodeUnknown(OpenApiPaths)(document.text);
            expect(Object.keys(decoded.paths).sort()).toEqual(
                projected
                    .map(
                        /** Derive the complete expected route set independently from the registered host. */ (entry) =>
                            `${prefix}/actions/${entry.id}`
                    )
                    .sort()
            );
            for (const action of projected) expectDocumentedOperation(document.text, action);
            expect(document.text).not.toContain('PRIVATE_METADATA_CANARY');
            return document.text;
        }
    );

/** Hide unregistered, unpermitted, disabled and sensitive routes, and refuse malformed requests closed. */
const refusesUnavailableAndMalformed = (f: HttpFixture, documentText: string) =>
    Effect.gen(
        /** Require hidden, disabled, sensitive and unknown actions to be absent from the document and answered 404, refuse a foreign tenant and GET with 404, refuse query strings, overlong paths, malformed bodies and wrong content types with 400, and refuse schema-invalid input with 503. */ function* () {
            for (const name of [hidden.name, disabled.name, sensitive.name, 'fixture.unknown']) {
                expect(documentText).not.toContain(name);
                expect(yield* f.request(`${prefix}/actions/${name}`)).toMatchObject({
                    status: 404,
                    text: '{"error":"unavailable"}',
                });
            }
            expect(yield* f.request(`/tenants/${id(999)}/actions/${write.name}`)).toMatchObject({ status: 404 });
            expect(yield* f.request(writePath, { method: 'GET' })).toMatchObject({ status: 404 });
            expect(yield* f.request(`${writePath}?token=RAW_INPUT_CANARY`)).toMatchObject({ status: 400 });
            expect(yield* f.request(`/${'a'.repeat(513)}`)).toMatchObject({ status: 400 });
            for (const body of [
                'RAW_INPUT_CANARY',
                JSON.stringify({ input: { value: 21 }, idempotencyKey: '' }),
                JSON.stringify({ input: { value: 21 }, idempotencyKey: 'one', caller: { subject } }),
                JSON.stringify({ input: { value: 'a'.repeat(65536) }, idempotencyKey: 'oversize' }),
            ]) {
                expect(yield* f.request(writePath, { body })).toMatchObject({
                    status: 400,
                    text: '{"error":"invalid-request"}',
                });
            }
            for (const body of [
                JSON.stringify({ input: { value: 'RAW_INPUT_CANARY' }, idempotencyKey: 'bad-schema' }),
                JSON.stringify({ input: { value: 1, extra: 'RAW_INPUT_CANARY' }, idempotencyKey: 'extra-input' }),
            ]) {
                expect(yield* f.request(writePath, { body })).toMatchObject({
                    status: 503,
                    text: '{"error":"unavailable"}',
                });
            }
            expect(yield* f.request(writePath, { contentType: null })).toMatchObject({ status: 400 });
            expect(yield* f.request(writePath, { contentType: 'text/plain' })).toMatchObject({ status: 400 });
        }
    );

/** Execute once, replay the same key safely, refuse a conflicting replay, and route a read. */
const replaysSafely = (f: HttpFixture) =>
    Effect.gen(
        /** Commit the write once despite a foreign tenant header, replay the same key for the same output, refuse a changed input under that key, and invoke the read action with a lower-case bearer scheme. */ function* () {
            const success = yield* f.request(writePath, { tenantHeader: id(999) });
            expect(success.status).toBe(200);
            expect(JSON.parse(success.text)).toMatchObject({ output: { value: 42 } });
            const replay = yield* f.request(writePath);
            expect(replay.status).toBe(200);
            expect(JSON.parse(replay.text)).toMatchObject({ output: { value: 42 } });
            expect(
                yield* f.request(writePath, {
                    body: JSON.stringify({ input: { value: 22 }, idempotencyKey: 'http-write' }),
                })
            ).toMatchObject({ status: 503, text: '{"error":"unavailable"}' });
            const readResult = yield* f.request(`${prefix}/actions/${read.name}`, {
                body: JSON.stringify({ input: { value: 5 }, idempotencyKey: 'http-read' }),
                authorization: `bearer ${f.token}`,
            });
            expect(readResult.status).toBe(200);
            expect(JSON.parse(readResult.text)).toMatchObject({ output: { value: 8 } });
        }
    );

/** Require durable SQL evidence that carries only the canonical identity and a single committed mutation. */
const durableEvidence = (f: HttpFixture) =>
    Effect.gen(
        /** Require at least three succeeded receipts, all for the canonical subject, session and tenant, exactly one operational record and exactly one committed action result. */ function* () {
            const succeeded = (yield* f.identity.audit(100)).filter(
                /** Require actual successful durable evidence before inspecting its identity. */ (receipt) =>
                    receipt.outcome === 'succeeded'
            );
            expect(succeeded.length).toBeGreaterThanOrEqual(3);
            expect(
                succeeded.every(
                    /** Raw OIDC sub must never substitute for the tenant-local canonical identity. */ (receipt) =>
                        receipt.caller.subject === subject &&
                        receipt.caller.session === session &&
                        receipt.caller.tenant === tenant
                )
            ).toBe(true);
            expect(yield* f.sql<{ count: number }>`SELECT COUNT(*)::integer AS count FROM operational_record`).toEqual([
                { count: 1 },
            ]);
            expect(
                yield* f.sql<{
                    count: number;
                }>`SELECT COUNT(*)::integer AS count FROM action_commit WHERE result IS NOT NULL`
            ).toEqual([{ count: 1 }]);
        }
    );

/** An actual unrepresentable registered definition must fail discovery closed, without a fallback route list. */
const unsupportedDiscovery = (f: HttpFixture) =>
    Effect.gen(
        /**
         * Register an action whose array input cannot be advertised and require the document to fail with 503; the
         * caller's scope unregisters it.
         *
         * Register unsupported input in the real inventory; a synthetic projection error could hide fallback routes.
         */ function* () {
            const unsupported = define('unsupported.decode', { ...common, input: Schema.Array(Schema.Number) });
            yield* f.register({
                manifest: {
                    format: 1,
                    id: 'unsupported',
                    version: '1.0.0',
                    description: 'Inventory outage control.',
                    actions: [unsupported.name],
                    flags: [],
                },
                actions: [
                    implement(
                        unsupported,
                        /** Runtime-valid arrays are deliberately unsupported for advertised object tool arguments. */ () =>
                            Effect.succeed({ value: 0 })
                    ),
                ],
            });
            expect(yield* f.request(documentPath, { method: 'GET' })).toMatchObject({
                status: 503,
                text: '{"error":"unavailable"}',
            });
        }
    );

/** An action's own limit and the transport limit each refuse with 429 once spent; other routes keep their own quota. */
const enforcesRateLimits = (f: HttpFixture) =>
    Effect.gen(
        /**
         * Spend the limited action's per-caller quota over HTTP, then drain the transport quota and require the next
         * request of any route to be refused before discovery, with a Retry-After. A fresh transport limiter restores
         * service for later steps.
         */ function* () {
            const limitedPath = `${prefix}/actions/${limited.name}`;
            /** Post one limited call under its own idempotency key. */
            const call = (key: string) =>
                f.request(limitedPath, { body: JSON.stringify({ input: { value: 1 }, idempotencyKey: key }) });
            expect(yield* call('http-limited-1')).toMatchObject({ status: 200 });
            expect(yield* call('http-limited-2')).toMatchObject({ status: 200 });
            expect(yield* call('http-limited-3')).toMatchObject({ status: 429, text: '{"error":"rate-limited"}' });
            const otherAction = yield* f.request(`${prefix}/actions/${read.name}`, {
                body: JSON.stringify({ input: { value: 1 }, idempotencyKey: 'http-read-after-limit' }),
            });
            expect(otherAction.status).toBe(200);
            const transport = yield* Ref.get(f.transportLimiter);
            let drained = 0;
            while (
                Exit.isSuccess(
                    yield* Effect.exit(transport.consume(callerQuotas('http.actions', caller, httpActionsRateLimit)))
                )
            )
                drained++;
            expect(drained).toBeLessThan(httpActionsRateLimit.caller.requests);
            const refused = yield* f.request(documentPath, { method: 'GET' });
            expect(refused).toMatchObject({ status: 429, text: '{"error":"rate-limited"}' });
            expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
            expect(Number(refused.headers['retry-after'])).toBeLessThanOrEqual(60);
            expect(yield* f.request(writePath, { authorization: 'Basic invalid' })).toMatchObject({ status: 401 });
            yield* Ref.set(f.transportLimiter, yield* makeRateLimiterMemory);
            expect(yield* f.request(documentPath, { method: 'GET' })).toMatchObject({ status: 200 });
        }
    );

/** Receipt storage, flag evaluation and inventory projection outages all fail closed and recover. */
const failsClosedOnOutages = (f: HttpFixture) =>
    Effect.gen(
        /** Rename the receipt table to refuse a write, rename it back and require recovery, fail flag evaluation to refuse the document, clear the fault, then run the unsupported-discovery control in its own scope. */ function* () {
            yield* f.sql`ALTER TABLE action_receipt RENAME TO http_receipt_unavailable`;
            expect(yield* f.request(writePath)).toMatchObject({ status: 503, text: '{"error":"unavailable"}' });
            yield* f.sql`ALTER TABLE http_receipt_unavailable RENAME TO action_receipt`;
            expect(yield* f.request(writePath)).toMatchObject({ status: 200 });
            f.fault.flags = true;
            expect(yield* f.request(documentPath, { method: 'GET' })).toMatchObject({
                status: 503,
                text: '{"error":"unavailable"}',
            });
            f.fault.flags = false;
            yield* Effect.scoped(unsupportedDiscovery(f));
        }
    );

/** Withdrawn grants, transport flag, membership and session must take effect on the next request. */
const revokesLiveAuthority = (f: HttpFixture) =>
    Effect.gen(
        /** Strip the role's grants, switch the transport flag off, deactivate membership, then deactivate and expire the session, checking that the next request is refused after each change; flag and membership are restored before the next step, while grants and session stay revoked. */ function* () {
            const storedRole = yield* f.identity.get('role', role);
            expect(storedRole).toBeDefined();
            if (!storedRole) return yield* Effect.dieMessage('fixture role missing');
            yield* f.identity.put('role', { ...storedRole.value, grants: [] }, storedRole.version);
            expect(yield* f.request(writePath)).toMatchObject({ status: 404 });
            const noPermissions = yield* f.request(documentPath, { method: 'GET' });
            expect(JSON.parse(noPermissions.text)).toMatchObject({ paths: {} });
            yield* Ref.set(f.enabled, false);
            expect(yield* f.request(documentPath, { method: 'GET' })).toMatchObject({ status: 404 });
            yield* Ref.set(f.enabled, true);
            const storedMembership = yield* f.identity.get('membership', subject);
            if (!storedMembership) return yield* Effect.dieMessage('fixture membership missing');
            yield* f.identity.put('membership', { ...storedMembership.value, active: false }, storedMembership.version);
            expect(yield* f.request(documentPath, { method: 'GET' })).toMatchObject({ status: 401 });
            yield* f.identity.put('membership', storedMembership.value, storedMembership.version + 1);
            const storedSession = yield* f.identity.get('session', session);
            if (!storedSession) return yield* Effect.dieMessage('fixture session missing');
            yield* f.identity.put('session', { ...storedSession.value, active: false }, storedSession.version);
            expect(yield* f.request(writePath)).toMatchObject({ status: 401 });
            expect(yield* f.request(documentPath, { method: 'GET' })).toMatchObject({ status: 401 });
            yield* f.identity.put(
                'session',
                { ...storedSession.value, expiresAt: EpochMillis.make(Date.now() - 1) },
                storedSession.version + 1
            );
            expect(yield* f.request(writePath)).toMatchObject({ status: 401 });
        }
    );

/** Keep credentials and raw input out of logs, and refuse production or out-of-range listener composition. */
const redactsAndRefusesUnsafeListeners = (f: HttpFixture) =>
    Effect.gen(
        /** Require the listener log line but neither token nor input canary in captured logs, require serving to fail in production and on ports -1 and 65536, and require the transport flag to default off. */ function* () {
            expect(JSON.stringify(f.captured)).toContain('Listening on:');
            expect(JSON.stringify(f.captured)).not.toContain(f.token);
            expect(JSON.stringify(f.captured)).not.toContain('RAW_INPUT_CANARY');
            for (const [environment, port] of [
                ['production', '0'],
                ['test', '-1'],
                ['test', '65536'],
            ] as const) {
                expect(
                    Exit.isFailure(
                        yield* Effect.exit(
                            serveLocalHttp(policy).pipe(
                                Effect.provide(f.services),
                                Effect.withConfigProvider(listenerConfig(environment, port))
                            )
                        )
                    )
                ).toBe(true);
            }
            expect(httpActionsFlag.safeDefault).toBe(false);
        }
    );

describe(
    'authenticated local HTTP through real SQL Cluster',
    /** Transport acceptance never substitutes the diagnostic shell for credential proof. */ () => {
        it.scopedLive(
            'denies invalid proof, routes canonical identity, replays safely, and reconciles OpenAPI from registered inventory',
            /** Exercise both successful routes and all security boundaries over actual sockets. */ () =>
                Effect.gen(
                    /**
                     * Reuse one owned runner so revocation tests distinguish live reads from cached authority.
                     *
                     * Mutate authority behind the same socket and token to expose transport or runner authorization
                     * caches.
                     */ function* () {
                        const f = yield* fixture;
                        yield* rejectsInvalidProof(f);
                        const documentText = yield* reconcilesOpenApi(f);
                        yield* refusesUnavailableAndMalformed(f, documentText);
                        yield* replaysSafely(f);
                        yield* durableEvidence(f);
                        yield* enforcesRateLimits(f);
                        yield* failsClosedOnOutages(f);
                        yield* revokesLiveAuthority(f);
                        yield* redactsAndRefusesUnsafeListeners(f);
                    }
                ),
            60000
        );
    }
);
