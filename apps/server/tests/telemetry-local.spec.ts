/**
 * @file apps/server/tests/telemetry-local.spec.ts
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

import { mkdtempSync, mkdirSync, rmSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, sign } from 'node:crypto';
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem';
import { afterEach, describe, expect, it, vi } from '@effect/vitest';
import { CallerIdentity } from '@eventiva/contracts/caller';
import { IdentityStore } from '@eventiva/contracts/identity';
import { CurrentTenant, EpochMillis } from '@eventiva/contracts/storage';
import { TelemetrySinkFailure } from '@eventiva/contracts/observability';
import { identityStore } from '@eventiva/integrations.sql/identity';
import { load, migrate } from '@eventiva/integrations.sql/migrations';
import { localFile } from '@eventiva/integrations.sql/sqlite';
import { IdentityResolver } from '@eventiva/runtime/invocation';
import { ConfigProvider, Effect, Exit, Layer, Redacted, Schema } from 'effect';
import { telemetryTenants } from '../src/telemetry-live.ts';
import { localOidcTelemetryProgram, localTelemetryProgram } from '../src/telemetry-local.ts';

const caller = Schema.decodeSync(CallerIdentity)({
    subject: '019a95c0-0000-7000-8000-000000000021',
    session: '019a95c0-0000-7000-8000-000000000031',
    tenant: telemetryTenants.development.tenantId,
    kind: 'human',
});
/** Resolve current SQL identity on every call; the test never supplies an always-accepting identity resolver. */
const current = Effect.gen(
    /** The verifier seam is isolated here; live token provenance is exercised by the OIDC integration suite. */ function* () {
        // Re-read persistent session state rather than treating an earlier resolver result as ongoing consent authority.
        const resolved = yield* (yield* IdentityResolver).resolve(caller);
        const stored = yield* (yield* IdentityStore).get('session', resolved.session);
        if (!stored) return yield* new TelemetrySinkFailure({ reason: 'unavailable' });
        return { caller: resolved, issuer: 'https://local-issuer.test', sessionExpiresAt: stored.value.expiresAt };
    }
);

afterEach(
    /**
     * Never retain the isolated transport in another test.
     *
     * @returns Vitest instance after restoring all stubbed globals.
     */
    () => vi.unstubAllGlobals()
);

describe('persistent local telemetry commands', /** Verify no consent/identity seed is hidden in executable composition. */ () => {
    it.scopedLive(
        'verifies signed OIDC access tokens before explicit onboarding and never grants or resurrects authority implicitly',
        /**
         * Run actual verification, persistent identity, consent and both vendor serializers through the executable program.
         *
         * @returns Scoped Effect validating OIDC onboarding, probe export and rollback/revocation gates.
         */
        () =>
            Effect.gen(
                /** Test transport serves public discovery/JWKS only; no permissive verifier is injected. */ function* () {
                    // Reopen the same private SQL state across commands to expose accidental onboarding, consent or authority caching.
                    const root = yield* Effect.acquireRelease(
                        Effect.sync(
                            /**
                             * Keep the independently reopened database private to this test.
                             *
                             * @returns Newly created temporary state directory path.
                             */
                            () => mkdtempSync(join(tmpdir(), 'telemetry-oidc-'))
                        ),
                        /**
                         * Close SQL scopes before discarding only the owned synthetic state.
                         *
                         * @param path - Temporary test directory path created during resource acquisition.
                         * @returns Effect deleting the test directory recursively.
                         */
                        (path) =>
                            Effect.sync(
                                /**
                                 * Remove no operator state or real identity.
                                 *
                                 * @returns Undefined once `rmSync` finishes removing `path`.
                                 */
                                () => rmSync(path, { recursive: true, force: true })
                            )
                    );
                    const issuer = 'https://telemetry-issuer.example.test';
                    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
                    const now = Math.floor(Date.now() / 1000);
                    const header = Buffer.from(
                        JSON.stringify({ alg: 'RS256', typ: 'at+jwt', kid: 'telemetry-test' })
                    ).toString('base64url');
                    const claims = Buffer.from(
                        JSON.stringify({
                            iss: issuer,
                            sub: 'provider-subject',
                            aud: 'eventiva-api',
                            client_id: 'telemetry-client',
                            sid: 'provider-session',
                            iat: now,
                            nbf: now - 1,
                            exp: now + 300,
                            jti: 'telemetry-test-token',
                            scope: 'eventiva.invoke',
                        })
                    ).toString('base64url');
                    const unsigned = `${header}.${claims}`;
                    const token = `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url')}`;
                    const sent: string[] = [];
                    vi.stubGlobal(
                        'fetch',
                        vi.fn<typeof fetch>(
                            /**
                             * Reject unexpected hosts; only a real signature backed by this JWKS can authenticate.
                             *
                             * @param url - Requested HTTP URL targeting discovery, JWKS or telemetry export endpoints.
                             * @returns JSON fixture response for allowlisted URLs, or rejected promise otherwise.
                             */
                            (url) => {
                                // Only fixture discovery, public keys and vendor responses are served; unexpected destinations stay denied.
                                const destination = String(url);
                                const body =
                                    destination === `${issuer}/.well-known/openid-configuration`
                                        ? {
                                              issuer,
                                              jwks_uri: `${issuer}/jwks`,
                                              authorization_endpoint: `${issuer}/authorize`,
                                              token_endpoint: `${issuer}/token`,
                                          }
                                        : destination === `${issuer}/jwks`
                                          ? {
                                                keys: [
                                                    {
                                                        ...publicKey.export({ format: 'jwk' }),
                                                        kid: 'telemetry-test',
                                                        alg: 'RS256',
                                                        use: 'sig',
                                                    },
                                                ],
                                            }
                                          : destination.startsWith('https://eu.i.posthog.com/')
                                            ? {
                                                  featureFlags: {
                                                      'eventiva-telemetry-export-enabled': true,
                                                      'eventiva-telemetry-correlation-pseudonymous-enabled': true,
                                                  },
                                              }
                                            : undefined;
                                if (!body) return Promise.reject(new Error('unexpected destination'));
                                if (destination.includes('/batch/') || destination.endsWith('/i/v1/traces'))
                                    sent.push(destination);
                                return Promise.resolve(
                                    new Response(JSON.stringify(body), {
                                        status: 200,
                                        headers: { 'content-type': 'application/json' },
                                    })
                                );
                            }
                        )
                    );
                    /**
                     * Execute with private synthetic credentials, never ambient orb secrets or cached caller authority.
                     *
                     * @param command - Local telemetry CLI command name to run (`onboard`, `status`, `grant`, `revoke`, `probe`).
                     * @param changes - Optional configuration overrides applied on top of synthetic test defaults.
                     * @returns Effect executing `localOidcTelemetryProgram` with isolated config and filesystem.
                     */
                    const run = (command: string, changes: ReadonlyArray<readonly [string, string]> = []) =>
                        localOidcTelemetryProgram.pipe(
                            Effect.provide(NodeFileSystem.layer),
                            Effect.withConfigProvider(
                                ConfigProvider.fromMap(
                                    new Map([
                                        ['EVENTIVA_ENVIRONMENT', 'development'],
                                        ['TELEMETRY_STATE_DIRECTORY', root],
                                        ['TELEMETRY_COMMAND', command],
                                        ['TELEMETRY_ACCESS_TOKEN', token],
                                        ['TELEMETRY_CANONICAL_SUBJECT', caller.subject],
                                        ['OIDC_ISSUER', issuer],
                                        ['OIDC_AUDIENCE', 'eventiva-api'],
                                        ['OIDC_CLIENTS', 'telemetry-client'],
                                        ['OIDC_ALGORITHMS', 'RS256'],
                                        ['POSTHOG_API_KEY', 'fixture-ingest-only'],
                                        ...changes,
                                    ]),
                                    { pathDelim: '_' }
                                )
                            )
                        );
                    expect(Exit.isFailure(yield* Effect.exit(run('status')))).toBe(true);
                    expect(
                        Exit.isFailure(
                            yield* Effect.exit(run('onboard', [['TELEMETRY_ACCESS_TOKEN', `${unsigned}.invalid`]]))
                        )
                    ).toBe(true);
                    expect((yield* run('onboard')).consent).toBeNull();
                    expect((yield* run('status')).consent).toBeNull();
                    expect((yield* run('grant')).consent?.version).toBe(0);
                    expect(Exit.isFailure(yield* Effect.exit(run('probe')))).toBe(true);
                    expect(sent).toHaveLength(0);
                    const probe = yield* run('probe', [['TELEMETRY_CORRELATION_ROOT_KEY', '01'.repeat(32)]]);
                    expect(probe).toMatchObject({ health: { accepted: 2, completed: 2, failed: 0, dropped: 0 } });
                    expect(sent).toHaveLength(3);
                    expect((yield* run('revoke', [['TELEMETRY_CONSENT_REVISION', '0']])).consent).toEqual({
                        expiresAt: 0,
                        version: 1,
                    });
                    expect(
                        Exit.isFailure(
                            yield* Effect.exit(run('probe', [['TELEMETRY_CORRELATION_ROOT_KEY', '01'.repeat(32)]]))
                        )
                    ).toBe(true);
                    expect(sent).toHaveLength(3);
                    const store = identityStore.pipe(
                        Layer.provide(localFile(Redacted.make(join(root, 'development', 'tenant.sqlite')))),
                        Layer.provide(Layer.succeed(CurrentTenant, { id: telemetryTenants.development.tenantId }))
                    );
                    const other = '019a95c0-0000-7000-8000-000000000099';
                    expect(
                        Exit.isFailure(yield* Effect.exit(run('onboard', [['TELEMETRY_CANONICAL_SUBJECT', other]])))
                    ).toBe(true);
                    expect(
                        yield* Effect.scoped(
                            Effect.gen(
                                /** A conflicting verified external link must roll back the new canonical identity as well. */ function* () {
                                    // Preserve the rollback observation, then revoke existing membership to test that onboarding cannot revive it.
                                    const identity = yield* IdentityStore;
                                    const missing = yield* identity.get('principal', other);
                                    const membership = yield* identity.get('membership', caller.subject);
                                    if (!membership) return yield* new TelemetrySinkFailure({ reason: 'unavailable' });
                                    yield* identity.put(
                                        'membership',
                                        { ...membership.value, active: false },
                                        membership.version
                                    );
                                    return missing;
                                }
                            ).pipe(Effect.provide(store))
                        )
                    ).toBeUndefined();
                    expect(Exit.isFailure(yield* Effect.exit(run('onboard')))).toBe(true);
                    expect(
                        Exit.isFailure(yield* Effect.exit(run('grant', [['TELEMETRY_CONSENT_REVISION', '1']])))
                    ).toBe(true);
                    expect(sent).toHaveLength(3);
                }
            )
    );

    it.scopedLive(
        'reopens real identity and consent state for status, deliberate grant, durable revocation and session removal',
        /**
         * Independent program invocations must retain policy but never retain authenticated authority.
         *
         * @returns Scoped Effect testing isolated state persistence across sequential CLI commands.
         */
        () =>
            Effect.gen(
                /** Every path is an isolated test-owned directory, never an operator dev database. */ function* () {
                    const root = yield* Effect.acquireRelease(
                        Effect.sync(
                            /**
                             * Allocate private persistent storage for this scenario only.
                             *
                             * @returns Newly created temporary state directory path.
                             */
                            () => mkdtempSync(join(tmpdir(), 'telemetry-local-'))
                        ),
                        /**
                         * Release only test-owned state after every scoped SQL connection has closed.
                         *
                         * @param path - Temporary directory created during resource acquisition.
                         * @returns Effect removing the synthetic test directory recursively.
                         */
                        (path) =>
                            Effect.sync(
                                /**
                                 * A test must not leave synthetic principal/session rows in the developer environment.
                                 *
                                 * @returns Undefined after recursive deletion of `path`.
                                 */
                                () => rmSync(path, { recursive: true, force: true })
                            )
                    );
                    const directory = join(root, 'development');
                    mkdirSync(directory, { mode: 0o700 });
                    const database = localFile(Redacted.make(join(directory, 'tenant.sqlite')));
                    const migrations = yield* load(
                        fileURLToPath(new URL('../../../storage/migrations/sqlite', import.meta.url))
                    );
                    const store = identityStore.pipe(
                        Layer.provide(
                            Layer.effectDiscard(migrate('sqlite', migrations)).pipe(Layer.provideMerge(database))
                        ),
                        Layer.provide(Layer.succeed(CurrentTenant, { id: telemetryTenants.development.tenantId }))
                    );
                    /**
                     * Reopen trusted storage independently, as an onboarding/revocation command would.
                     *
                     * @param effect - Store provisioning or update Effect requiring `IdentityStore`.
                     * @returns Scoped Effect providing a fresh tenant `IdentityStore`.
                     */
                    const manage = <A, E>(effect: Effect.Effect<A, E, IdentityStore>) =>
                        Effect.scoped(effect.pipe(Effect.provide(store)));
                    /**
                     * Commands inherit no API key, correlation root or token from the orb.
                     *
                     * @param command - Optional CLI command name configured via `TELEMETRY_COMMAND`.
                     * @param revision - Optional expected consent revision configured via `TELEMETRY_CONSENT_REVISION`.
                     * @param environment - Target environment name; defaults to `'development'`.
                     * @param credentials - Additional environment configuration pairs for probe execution.
                     * @returns Effect running `localTelemetryProgram(current)` with isolated config.
                     */
                    const run = (
                        command?: string,
                        revision?: number,
                        environment = 'development',
                        credentials: ReadonlyArray<readonly [string, string]> = []
                    ) =>
                        localTelemetryProgram(current).pipe(
                            Effect.provide(NodeFileSystem.layer),
                            Effect.withConfigProvider(
                                ConfigProvider.fromMap(
                                    new Map([
                                        ['EVENTIVA_ENVIRONMENT', environment],
                                        ['TELEMETRY_STATE_DIRECTORY', root],
                                        ...(command ? [['TELEMETRY_COMMAND', command] as const] : []),
                                        ...(revision === undefined
                                            ? []
                                            : [['TELEMETRY_CONSENT_REVISION', String(revision)] as const]),
                                        ...credentials,
                                    ]),
                                    { pathDelim: '_' }
                                )
                            )
                        );
                    expect(Exit.isFailure(yield* Effect.exit(run()))).toBe(true);
                    // Provision only explicit test-owned SQL identities. The local executable never does this automatically.
                    yield* manage(
                        Effect.gen(
                            /** Link authority depends on active principal, membership and exact live session, not consent alone. */ function* () {
                                // Provision all independent identity records explicitly; a consent row must never manufacture any of them.
                                const identity = yield* IdentityStore;
                                yield* identity.put(
                                    'principal',
                                    { id: caller.subject, active: true, kind: 'human' },
                                    null
                                );
                                yield* identity.put(
                                    'membership',
                                    { id: caller.subject, active: true, roles: [] },
                                    null
                                );
                                yield* identity.put(
                                    'session',
                                    {
                                        id: caller.session,
                                        subject: caller.subject,
                                        expiresAt: EpochMillis.make(Date.now() + 60000),
                                        active: true,
                                        delegation: null,
                                    },
                                    null
                                );
                            }
                        )
                    );
                    expect((yield* run()).consent).toBeNull();
                    expect((yield* run('grant')).consent?.version).toBe(0);
                    expect((yield* run()).consent?.version).toBe(0);
                    const destinations: string[] = [];
                    vi.stubGlobal(
                        'fetch',
                        vi.fn<typeof fetch>(
                            /**
                             * Simulate vendor responses only; actual SQL identity and consent remain authoritative.
                             *
                             * @param url - Outbound telemetry or flag destination URL.
                             * @returns Synthetic HTTP 200 feature flag response enabling probe export.
                             */
                            (url) => {
                                // Capture attempts independently of program output so denial cannot hide an outbound request.
                                destinations.push(String(url));
                                return Promise.resolve(
                                    new Response(
                                        JSON.stringify({
                                            featureFlags: {
                                                'eventiva-telemetry-export-enabled': true,
                                                'eventiva-telemetry-correlation-pseudonymous-enabled': true,
                                            },
                                        }),
                                        { status: 200, headers: { 'content-type': 'application/json' } }
                                    )
                                );
                            }
                        )
                    );
                    const probe = yield* run('probe', undefined, 'development', [
                        ['POSTHOG_API_KEY', 'fixture-ingest-only'],
                        ['TELEMETRY_CORRELATION_ROOT_KEY', '01'.repeat(32)],
                    ]);
                    expect(probe).toMatchObject({
                        command: 'probe',
                        traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
                        health: { accepted: 2, completed: 2, failed: 0, dropped: 0 },
                    });
                    expect(
                        destinations.some(
                            /**
                             * Require the real OTLP composition, not merely a flag request.
                             *
                             * @param url - Recorded outbound request URL.
                             * @returns Whether `url` targets the OTLP `/i/v1/traces` endpoint.
                             */
                            (url) => url.endsWith('/i/v1/traces')
                        )
                    ).toBe(true);
                    expect(
                        destinations.some(
                            /**
                             * Require the SDK event adapter in the same scoped program.
                             *
                             * @param url - Recorded outbound request URL.
                             * @returns Whether `url` targets the PostHog SDK batch ingest endpoint.
                             */
                            (url) => url.includes('/batch/')
                        )
                    ).toBe(true);
                    expect((yield* run('revoke', 0)).consent).toEqual({ expiresAt: 0, version: 1 });
                    expect((yield* run()).consent).toEqual({ expiresAt: 0, version: 1 });
                    expect(Exit.isFailure(yield* Effect.exit(run('grant', 0)))).toBe(true);
                    expect(Exit.isFailure(yield* Effect.exit(run('probe')))).toBe(true);
                    expect(Exit.isFailure(yield* Effect.exit(run('status', undefined, 'production')))).toBe(true);
                    expect(Exit.isFailure(yield* Effect.exit(run('status', undefined, 'staging')))).toBe(true);
                    yield* manage(
                        Effect.gen(
                            /** Revoke the real SQL session while retaining the consent row; the next command must authenticate again. */ function* () {
                                // Leave durable consent intact to distinguish live session revocation from ordinary consent denial.
                                const identity = yield* IdentityStore;
                                const session = yield* identity.get('session', caller.session);
                                if (!session) return yield* new TelemetrySinkFailure({ reason: 'unavailable' });
                                yield* identity.put('session', { ...session.value, active: false }, session.version);
                            }
                        )
                    );
                    expect(Exit.isFailure(yield* Effect.exit(run()))).toBe(true);
                    chmodSync(directory, 0o777);
                    expect(Exit.isFailure(yield* Effect.exit(run()))).toBe(true);
                }
            )
    );
});
