/**
 * @file apps/server/tests/credential.spec.ts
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
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import * as FetchHttpClient from '@effect/platform/FetchHttpClient';
import * as HttpClient from '@effect/platform/HttpClient';
import { SqlClient } from '@effect/sql';
import { describe, expect, it } from '@effect/vitest';
import { Authorizer, Caller, type CallerIdentity } from '@eventiva/contracts/caller';
import {
    CredentialHandle,
    CredentialId,
    CredentialResolver,
    CredentialUnavailable,
    SecretSealer,
    credentialResource,
    credentialsCreate,
    credentialsDescribe,
    credentialsRevoke,
} from '@eventiva/contracts/credential';
import { Flags } from '@eventiva/contracts/flags';
import { SessionId, SubjectId, TenantId } from '@eventiva/contracts/ids';
import { Resources } from '@eventiva/contracts/resource';
import { CurrentTenant, Storage } from '@eventiva/contracts/storage';
import { withCredential } from '@eventiva/integrations.http-client/credential';
import { load, migrate } from '@eventiva/integrations.sql/migrations';
import { migrateResources, resourceProvider } from '@eventiva/integrations.sql/resource';
import { memory } from '@eventiva/integrations.sql/sqlite';
import { credentialResolverLive, credentialsModule } from '@eventiva/runtime/credential';
import { ActionHost, ActionHostLive } from '@eventiva/runtime/host';
import { IdentityResolver, InputDigest } from '@eventiva/runtime/invocation';
import { resourceRuntime } from '@eventiva/runtime/resource';
import { durable } from '@eventiva/runtime/storage';
import { makeTestOnlyHarness } from '@eventiva/runtime/testing';
import { Cause, Context, Effect, Exit, Layer, Logger, Redacted, Ref, Schema, Tracer } from 'effect';

const tenant = TenantId.make('019b0000-0000-7000-8000-000000000801');
const humanCaller: CallerIdentity = {
    subject: SubjectId.make('019b0000-0000-7000-8000-000000000804'),
    tenant,
    kind: 'human',
    session: SessionId.make('019b0000-0000-7000-8000-000000000805'),
};
const agentCaller: CallerIdentity = {
    subject: SubjectId.make('019b0000-0000-7000-8000-000000000802'),
    tenant,
    kind: 'first-party-agent',
    session: SessionId.make('019b0000-0000-7000-8000-000000000803'),
};
const credId = Schema.decodeUnknownSync(CredentialId)('019b0000-0000-7000-8000-000000000810');
const canary = 'EVE269-SECRET-CANARY-DO-NOT-DISCLOSE-8842';

/** Test-only reversible sealer so sealed storage never contains plaintext in this acceptance harness. */
const testOnlySealer: Layer.Layer<SecretSealer> = Layer.succeed(SecretSealer, {
    /** Mask UTF-8 bytes with bound tenant/id context into opaque hex text. */
    seal: (plaintext, context) =>
        Effect.sync(
            /** Transform secret bytes so raw canary never appears in Resources storage. */ () => {
                const raw = Buffer.from(
                    JSON.stringify([context.tenant, context.id, Redacted.value(plaintext)]),
                    'utf8'
                );
                const out = Buffer.alloc(raw.length);
                for (let i = 0; i < raw.length; i++) out[i] = (raw[i] ?? 0) ^ 0x5a;
                return `test-e2e:${out.toString('hex')}`;
            }
        ),
    /** Recover Redacted plaintext only when the bound tenant and credential id match. */
    open: (ciphertext, context) =>
        Effect.suspend(
            /** Decode hex ciphertext into Redacted secret after verifying bound context. */ () => {
                if (!ciphertext.startsWith('test-e2e:'))
                    return Effect.fail(new CredentialUnavailable({ reason: 'sealer-unavailable' }));
                const masked = Buffer.from(ciphertext.slice('test-e2e:'.length), 'hex');
                const raw = Buffer.alloc(masked.length);
                for (let i = 0; i < masked.length; i++) raw[i] = (masked[i] ?? 0) ^ 0x5a;
                const parsed = Schema.decodeUnknownEither(
                    Schema.parseJson(Schema.Tuple(Schema.String, Schema.String, Schema.String))
                )(raw.toString('utf8'));
                if (parsed._tag === 'Left')
                    return Effect.fail(new CredentialUnavailable({ reason: 'sealer-unavailable' }));
                const [boundTenant, boundId, secret] = parsed.right;
                if (boundTenant !== context.tenant || boundId !== context.id)
                    return Effect.fail(new CredentialUnavailable({ reason: 'sealer-unavailable' }));
                return Effect.succeed(Redacted.make(secret));
            }
        ),
});

/** Start an ephemeral loopback HTTP stub server recording every incoming Authorization header. */
const stubServer = Effect.acquireRelease(
    Effect.async<{
        readonly origin: string;
        readonly received: Array<string | undefined>;
        readonly server: ReturnType<typeof createServer>;
    }>(
        /** Bind exclusively on 127.0.0.1:0 so parallel test workers never collide on ports. */ (resume) => {
            const received: Array<string | undefined> = [];
            const server = createServer(
                /** Record the Authorization header and return a sanitized JSON payload without echoing headers. */ (
                    req,
                    res
                ) => {
                    received.push(
                        typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined
                    );
                    res.statusCode = 200;
                    res.setHeader('content-type', 'application/json');
                    res.end(JSON.stringify({ status: 'accepted', receivedCount: received.length }));
                }
            );
            server.once('error', /** Propagate loopback bind failures. */ (error) => resume(Effect.die(error)));
            server.listen(
                0,
                '127.0.0.1',
                /** Resolve the OS-assigned loopback origin once listening. */ () => {
                    const address = server.address();
                    if (!address || typeof address === 'string') {
                        resume(Effect.dieMessage('Expected TCP loopback address'));
                        return;
                    }
                    resume(Effect.succeed({ origin: `http://127.0.0.1:${address.port}`, received, server }));
                }
            );
        }
    ),
    /** Always close the loopback HTTP stub when the test scope finalizes. */ ({ server }) =>
        Effect.async<void>(
            /** Wait for the stub server socket to close cleanly. */ (resume) => {
                server.close(/** Signal clean teardown. */ () => resume(Effect.void));
            }
        )
);

describe(
    'EVE-269 end-to-end credential handle custody and redaction',
    /** Prove an outbound call uses a sealed secret via a handle without leaking it to any observable surface. */ () => {
        it.scopedLive(
            'uses a sealed secret through a handle against a loopback stub, leaks to no surface, and fails with CredentialRevoked after revoke',
            /** Execute create -> outbound HTTP call -> redaction audit across logs/spans/outputs/receipts/dedup/resources/agent message -> revoke -> CredentialRevoked with zero stub hits. */ () =>
                Effect.gen(
                    /** Compose real ActionHost, SQLite Resources, loopback HTTP stub and log/span collectors. */ function* () {
                        const stub = yield* stubServer;
                        const logs: Array<string> = [];
                        const spans: Array<string> = [];
                        const captureLogger = Logger.make(
                            /** Record every structured log message and annotations as text for canary scanning. */ (
                                entry
                            ) => {
                                logs.push(
                                    JSON.stringify({
                                        message: entry.message,
                                        annotations: [...entry.annotations],
                                        cause: Cause.pretty(entry.cause),
                                    })
                                );
                            }
                        );
                        const captureTracer = Tracer.make({
                            /** Record span names and attributes for canary scanning. */
                            span: (name, parent, context, links, startTime, kind) => {
                                const attrs: Record<string, string> = {};
                                const attrMap = new Map<string, unknown>();
                                const span: Tracer.Span = {
                                    _tag: 'Span',
                                    name,
                                    spanId: `span-${spans.length + 1}`,
                                    traceId: 'trace-e2e-cred',
                                    parent,
                                    context,
                                    status: { _tag: 'Started', startTime },
                                    attributes: attrMap,
                                    links,
                                    sampled: true,
                                    kind,
                                    /** Record attribute values safely as strings. */
                                    attribute: (key, value) => {
                                        attrs[key] = inspect(value);
                                        attrMap.set(key, value);
                                    },
                                    /** Record span end metadata into the captured span buffer. */
                                    end: () => {
                                        spans.push(JSON.stringify({ name, attrs }));
                                    },
                                    /** Record span event metadata into the captured span buffer. */
                                    event: (eventName, _time, attributes) => {
                                        spans.push(
                                            JSON.stringify({ name, eventName, attributes: inspect(attributes) })
                                        );
                                    },
                                    /** Ignore external link additions in the synthetic span recorder. */
                                    addLinks: () => undefined,
                                };
                                return span;
                            },
                            /** Pass execution through unchanged for synchronous tracing callbacks. */
                            context: (f) => f(),
                        });

                        const sql = Context.get(yield* Layer.build(memory()), SqlClient.SqlClient);
                        const migrations = yield* load(
                            fileURLToPath(new URL('../../../storage/migrations/sqlite', import.meta.url))
                        );
                        yield* migrate('sqlite', migrations).pipe(Effect.provideService(SqlClient.SqlClient, sql));
                        const resource = yield* credentialResource;
                        yield* migrateResources('sqlite', tenant, [resource], {
                            kind: 'additive',
                            restartRequired: false,
                            retainedGenerations: 0,
                        }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
                        const provider = yield* resourceProvider(
                            'sqlite',
                            tenant,
                            { key: { module: 'eventiva.sql', instance: 'primary' }, version: '1.0.0' },
                            [resource]
                        ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
                        const tenantLayer = Layer.succeed(CurrentTenant, { id: tenant });
                        const resources = Context.get(
                            yield* Layer.build(
                                resourceRuntime(
                                    provider,
                                    /** Permit the authenticated synthetic caller in this local acceptance test. */ () =>
                                        Effect.void
                                )
                            ),
                            Resources
                        );
                        const harness = yield* makeTestOnlyHarness(humanCaller);
                        const host = Context.get(
                            yield* Layer.build(
                                ActionHostLive.pipe(
                                    Layer.provide(
                                        Layer.mergeAll(
                                            harness.TestOnly,
                                            Layer.succeed(IdentityResolver, {
                                                /** Resolve each presented synthetic caller directly across human and agent calls. */
                                                resolve: (presented) => Effect.succeed(presented),
                                            }),
                                            Layer.succeed(Flags, {
                                                /** Enable credentials.enabled for the acceptance harness. */
                                                evaluate: (flag) =>
                                                    Effect.succeed({
                                                        flag: flag.key,
                                                        value:
                                                            flag.key === 'credentials.enabled'
                                                                ? true
                                                                : flag.safeDefault,
                                                        reason: 'TEST',
                                                        fallback: false,
                                                    }),
                                            }),
                                            Layer.succeed(Authorizer, {
                                                /** Authorize the test principal for credential management actions. */
                                                canInvoke: () => Effect.void,
                                                /** Authorize decoded targets for the test principal. */
                                                check: () => Effect.void,
                                            }),
                                            Layer.succeed(InputDigest, {
                                                /** Hash canonical inputs with SHA-256 so raw secrets never enter receipts. */
                                                digest: (text) =>
                                                    Effect.sync(
                                                        /** Compute lowercase SHA-256 hex digest. */ () =>
                                                            createHash('sha256').update(text).digest('hex')
                                                    ),
                                            }),
                                            durable.pipe(
                                                Layer.provide(tenantLayer),
                                                Layer.provide(Layer.succeed(Storage, provider.storage))
                                            )
                                        )
                                    )
                                )
                            ),
                            ActionHost
                        );
                        const mod = yield* credentialsModule.pipe(
                            Effect.provide(
                                Layer.mergeAll(Layer.succeed(Resources, resources), testOnlySealer, tenantLayer)
                            )
                        );
                        yield* host.register(mod);
                        const resolver = Context.get(
                            yield* Layer.build(
                                credentialResolverLive.pipe(
                                    Layer.provide(Layer.mergeAll(Layer.succeed(Resources, resources), testOnlySealer))
                                )
                            ),
                            CredentialResolver
                        );
                        const http = Context.get(yield* Layer.build(FetchHttpClient.layer), HttpClient.HttpClient);
                        const baseEnv = Layer.mergeAll(
                            Layer.succeed(CredentialResolver, resolver),
                            tenantLayer,
                            Logger.replace(Logger.defaultLogger, captureLogger),
                            Layer.setTracer(captureTracer)
                        );
                        const humanEnv = Layer.mergeAll(baseEnv, Layer.succeed(Caller, humanCaller));
                        const agentEnv = Layer.mergeAll(baseEnv, Layer.succeed(Caller, agentCaller));

                        const futureExpiry = Date.now() + 60_000;
                        const created = yield* host
                            .execute(
                                credentialsCreate.name,
                                {
                                    id: credId,
                                    scope: 'tenant',
                                    endpoint: stub.origin,
                                    label: 'stub-partner',
                                    secret: canary,
                                    expiresAt: futureExpiry,
                                },
                                { idempotencyKey: 'e2e-create-1' }
                            )
                            .pipe(Effect.provide(humanEnv));
                        expect(Exit.isSuccess(created.result)).toBe(true);
                        const handle = Schema.decodeUnknownSync(CredentialHandle)({
                            id: credId,
                            tenant,
                            scope: 'tenant',
                            endpoint: stub.origin,
                            label: 'stub-partner',
                        });

                        const authedClient = withCredential(http, { handle });
                        const outbound = yield* authedClient.get(`${stub.origin}/v1/tool-call`).pipe(
                            Effect.flatMap(
                                /** Read sanitized JSON response body returned by the loopback stub. */ (response) =>
                                    response.json
                            ),
                            Effect.withSpan('agent.tool.outbound_call', { attributes: { credentialId: handle.id } }),
                            Effect.tap(
                                /** Emit a structured log referencing only the opaque handle id. */ () =>
                                    Effect.logInfo('Outbound credentialed tool call succeeded').pipe(
                                        Effect.annotateLogs({ credentialId: handle.id, endpoint: handle.endpoint })
                                    )
                            ),
                            Effect.provide(agentEnv)
                        );
                        expect(stub.received).toEqual([`Bearer ${canary}`]);
                        const agentMessage = JSON.stringify({ handle, response: outbound });

                        const described = yield* host
                            .execute(credentialsDescribe.name, { id: credId })
                            .pipe(Effect.provide(agentEnv));
                        const revoked = yield* host
                            .execute(credentialsRevoke.name, { id: credId }, { idempotencyKey: 'e2e-revoke-1' })
                            .pipe(Effect.provide(humanEnv));
                        expect(Exit.isSuccess(revoked.result)).toBe(true);

                        const afterRevokeExit = yield* authedClient
                            .get(`${stub.origin}/v1/tool-call`)
                            .pipe(Effect.provide(agentEnv), Effect.exit);
                        expect(Exit.isFailure(afterRevokeExit)).toBe(true);
                        if (Exit.isFailure(afterRevokeExit)) {
                            expect(Cause.failureOption(afterRevokeExit.cause)).toMatchObject({
                                _tag: 'Some',
                                value: { _tag: 'CredentialRevoked', id: credId },
                            });
                        }
                        expect(stub.received).toHaveLength(1);

                        const receipts = yield* sql`SELECT receipt FROM action_receipt`;
                        const commits = yield* sql`SELECT result FROM action_commit`;
                        const storedResource = yield* resources.get(resource, credId).pipe(Effect.provide(humanEnv));

                        for (const [surfaceName, serialized] of [
                            ['logs', logs.join('\n')],
                            ['spans', spans.join('\n')],
                            ['createOutput', JSON.stringify(created)],
                            ['describeOutput', JSON.stringify(described)],
                            ['revokeOutput', JSON.stringify(revoked)],
                            ['receipts', JSON.stringify(receipts)],
                            ['commits', JSON.stringify(commits)],
                            ['resourceRow', JSON.stringify(storedResource)],
                            ['agentMessage', agentMessage],
                            ['revokedFailureJson', JSON.stringify(afterRevokeExit)],
                            ['revokedFailureString', String(afterRevokeExit)],
                            ['revokedFailureInspect', inspect(afterRevokeExit, { depth: Infinity })],
                            [
                                'revokedFailurePretty',
                                Exit.isFailure(afterRevokeExit) ? Cause.pretty(afterRevokeExit.cause) : '',
                            ],
                        ] as const) {
                            expect(serialized, `${surfaceName} must never contain the secret canary`).not.toContain(
                                canary
                            );
                        }
                        const hitCount = yield* Ref.make(stub.received.length);
                        expect(yield* Ref.get(hitCount)).toBe(1);
                    }
                )
        );
    }
);
