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

import { createHash, randomBytes } from 'node:crypto';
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
import { IdentityResolver } from '@eventiva/runtime/invocation';
import { resourceRuntime } from '@eventiva/runtime/resource';
import { durable } from '@eventiva/runtime/storage';
import { makeTestOnlyHarness } from '@eventiva/runtime/testing';
import { Cause, ConfigProvider, Context, Effect, Exit, Layer, Logger, Ref, Schema, Tracer } from 'effect';
import { aesGcmSecretSealerFromConfig, inputDigestFromConfig } from '../src/credentials-crypto.ts';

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

/**
 * Record every structured log entry as text so the redaction audit can scan it.
 *
 * @param logs - The buffer that receives each serialized entry.
 * @returns A logger that appends to the buffer.
 */
const captureLogs = (logs: Array<string>) =>
    Logger.make(
        /** Record every structured log message and annotations as text for canary scanning. */ (entry) => {
            logs.push(
                JSON.stringify({
                    message: entry.message,
                    annotations: [...entry.annotations],
                    cause: Cause.pretty(entry.cause),
                })
            );
        }
    );

/**
 * Record span names, attributes and events as text so the redaction audit can scan them.
 *
 * @param spans - The buffer that receives each serialized span record.
 * @returns A synthetic tracer that appends to the buffer.
 */
const captureSpans = (spans: Array<string>) =>
    Tracer.make({
        /** Record span names and attributes for canary scanning. */
        span: (...args: Parameters<Tracer.Tracer['span']>) => {
            const [name, parent, context, links, startTime, kind] = args;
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
                    spans.push(JSON.stringify({ name, eventName, attributes: inspect(attributes) }));
                },
                /** Ignore external link additions in the synthetic span recorder. */
                addLinks: () => undefined,
            };
            return span;
        },
        /** Pass execution through unchanged for synchronous tracing callbacks. */
        context: (f) => f(),
    });

/** Fresh random master and HMAC keys, and the sealer and digest layers configured from them. */
const keyedCrypto = () => {
    const kekHex = randomBytes(32).toString('hex');
    const hmacKeyHex = randomBytes(32).toString('hex');
    const configLayer = Layer.setConfigProvider(
        ConfigProvider.fromMap(
            new Map([
                ['EVENTIVA_SECRET_KEK', kekHex],
                ['EVENTIVA_INPUT_DIGEST_KEY', hmacKeyHex],
            ])
        )
    );
    const sealerLayer = aesGcmSecretSealerFromConfig.pipe(Layer.provide(configLayer));
    const digestLayer = inputDigestFromConfig.pipe(Layer.provide(configLayer));
    return { kekHex, hmacKeyHex, sealerLayer, digestLayer };
};

/** Migrate a private SQLite database and expose the credential resource through the real resource runtime. */
const credentialStore = Effect.gen(
    /** Migrate a private in-memory SQLite database, additively migrate the credential resource for the tenant, and build a runtime whose access check permits every caller. */ function* () {
        const sql = Context.get(yield* Layer.build(memory()), SqlClient.SqlClient);
        const migrations = yield* load(fileURLToPath(new URL('../../../storage/migrations/sqlite', import.meta.url)));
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
        const resources = Context.get(
            yield* Layer.build(
                resourceRuntime(
                    provider,
                    /** Permit the authenticated synthetic caller in this local acceptance test. */ () => Effect.void
                )
            ),
            Resources
        );

        return { sql, resource, provider, resources };
    }
);

/**
 * Build a real ActionHost over the test-only harness with credentials enabled and every caller authorized.
 *
 * @param storage - The tenant storage the durable integrity layer writes through.
 * @param digestLayer - The keyed input digest the host hashes receipts with.
 * @returns The action host.
 */
const credentialHost = (
    storage: Context.Tag.Service<typeof Storage>,
    digestLayer: Layer.Layer<
        Layer.Layer.Success<typeof inputDigestFromConfig>,
        Layer.Layer.Error<typeof inputDigestFromConfig>
    >
) =>
    Effect.gen(
        /** Build the host with passthrough identity, only credentials.enabled forced on, a permit-all authorizer and durable integrity over the given storage. */ function* () {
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
                                            value: flag.key === 'credentials.enabled' ? true : flag.safeDefault,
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
                                digestLayer,
                                durable.pipe(
                                    Layer.provide(Layer.succeed(CurrentTenant, { id: tenant })),
                                    Layer.provide(Layer.succeed(Storage, storage))
                                )
                            )
                        )
                    )
                ),
                ActionHost
            );

            return host;
        }
    );

/**
 * Assert that no observable surface carries the secret canary, the master KEK or the HMAC key.
 *
 * @param surfaces - Each surface's name and serialized content.
 * @param kekHex - The master key-encryption key, hex encoded.
 * @param hmacKeyHex - The input digest HMAC key, hex encoded.
 */
const expectRedacted = (surfaces: ReadonlyArray<readonly [string, string]>, kekHex: string, hmacKeyHex: string) => {
    for (const [surfaceName, serialized] of surfaces) {
        expect(serialized, `${surfaceName} must never contain the secret canary`).not.toContain(canary);
        expect(serialized, `${surfaceName} must never contain the master KEK`).not.toContain(kekHex);
        expect(serialized, `${surfaceName} must never contain the HMAC key`).not.toContain(hmacKeyHex);
    }
};

describe(
    'EVE-41 end-to-end credential handle custody and redaction',
    /** Prove an outbound call uses a sealed secret via a handle without leaking it to any observable surface. */ () => {
        it.scopedLive(
            'uses a sealed secret through a handle against a loopback stub, leaks to no surface, and fails with CredentialRevoked after revoke',
            /** Execute create -> outbound HTTP call -> redaction audit across logs/spans/outputs/receipts/dedup/resources/agent message -> revoke -> CredentialRevoked with zero stub hits. */ () =>
                Effect.gen(
                    /** Compose real ActionHost, SQLite Resources, loopback HTTP stub and log/span collectors. */ function* () {
                        const stub = yield* stubServer;
                        const logs: Array<string> = [];
                        const spans: Array<string> = [];
                        const captureLogger = captureLogs(logs);
                        const captureTracer = captureSpans(spans);

                        const { sql, resource, provider, resources } = yield* credentialStore;
                        const tenantLayer = Layer.succeed(CurrentTenant, { id: tenant });
                        const { kekHex, hmacKeyHex, sealerLayer, digestLayer } = keyedCrypto();
                        const host = yield* credentialHost(provider.storage, digestLayer);
                        const mod = yield* credentialsModule.pipe(
                            Effect.provide(
                                Layer.mergeAll(Layer.succeed(Resources, resources), sealerLayer, tenantLayer)
                            )
                        );
                        yield* host.register(mod);
                        const resolver = Context.get(
                            yield* Layer.build(
                                credentialResolverLive.pipe(
                                    Layer.provide(Layer.mergeAll(Layer.succeed(Resources, resources), sealerLayer))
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
                        const createInput = {
                            id: credId,
                            scope: 'tenant' as const,
                            endpoint: stub.origin,
                            label: 'stub-partner',
                            secret: canary,
                            expiresAt: futureExpiry,
                        };
                        const created = yield* host
                            .execute(credentialsCreate.name, createInput, { idempotencyKey: 'e2e-create-1' })
                            .pipe(Effect.provide(humanEnv));
                        expect(Exit.isSuccess(created.result)).toBe(true);
                        expect(created.receipt.inputHash.startsWith('hmac-sha256:v1:')).toBe(true);
                        const unkeyedHash = createHash('sha256')
                            .update(JSON.stringify(createInput), 'utf8')
                            .digest('hex');
                        expect(created.receipt.inputHash).not.toContain(unkeyedHash);

                        const replayed = yield* host
                            .execute(credentialsCreate.name, createInput, { idempotencyKey: 'e2e-create-1' })
                            .pipe(Effect.provide(humanEnv));
                        expect(Exit.isSuccess(replayed.result)).toBe(true);
                        expect(replayed.replayed).toBe(true);

                        const changedInput = yield* host
                            .execute(
                                credentialsCreate.name,
                                { ...createInput, secret: `${canary}-different` },
                                { idempotencyKey: 'e2e-create-1' }
                            )
                            .pipe(Effect.provide(humanEnv));
                        expect(Exit.isFailure(changedInput.result)).toBe(true);
                        if (Exit.isFailure(changedInput.result)) {
                            expect(Cause.failureOption(changedInput.result.cause)).toMatchObject({
                                _tag: 'Some',
                                value: { _tag: 'InvocationDenied', reason: 'input-changed' },
                            });
                        }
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
                        const commits = yield* sql`SELECT input_hash, result FROM action_commit`;
                        const storedResource = yield* resources.get(resource, credId).pipe(Effect.provide(humanEnv));
                        expect(storedResource?.value.ciphertext).toContain('"v":1');

                        expectRedacted(
                            [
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
                            ],
                            kekHex,
                            hmacKeyHex
                        );
                        const hitCount = yield* Ref.make(stub.received.length);
                        expect(yield* Ref.get(hitCount)).toBe(1);
                    }
                )
        );
    }
);
