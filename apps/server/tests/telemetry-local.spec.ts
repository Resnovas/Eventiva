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
    /**
     * The verifier seam is isolated here; live token provenance is exercised by the OIDC integration suite.
     *
     * Re-read persistent session state rather than treating an earlier resolver result as ongoing consent authority.
     */ function* () {
        const resolved = yield* (yield* IdentityResolver).resolve(caller);
        const stored = yield* (yield* IdentityStore).get('session', resolved.session);
        if (!stored) return yield* new TelemetrySinkFailure({ reason: 'unavailable' });
        return { caller: resolved, issuer: 'https://local-issuer.test', sessionExpiresAt: stored.value.expiresAt };
    }
);

afterEach(/** Never retain the isolated transport in another test. */ () => vi.unstubAllGlobals());

/**
 * Allocate private persistent storage for one scenario and release only that test-owned state.
 *
 * @param prefix - The temporary directory name prefix.
 * @returns The scoped private root directory.
 */
const privateRoot = (prefix: string) =>
    Effect.acquireRelease(
        Effect.sync(
            /** Keep the independently reopened database private to this test. */ () =>
                mkdtempSync(join(tmpdir(), prefix))
        ),
        /** Close SQL scopes before discarding only the owned synthetic state. */ (path) =>
            Effect.sync(
                /** A test must not leave synthetic principal/session rows in the developer environment. */ () =>
                    rmSync(path, { recursive: true, force: true })
            )
    );

const oidcIssuer = 'https://telemetry-issuer.example.test';

/**
 * Sign one access token for the fixture issuer with a real RSA key.
 *
 * @param privateKey - The fixture signing key.
 * @param scope - Permissions granted by the fixture issuer.
 * @returns The unsigned header/claims prefix and the signed token.
 */
const signedToken = (privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'], scope = 'eventiva.invoke') => {
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'at+jwt', kid: 'telemetry-test' })).toString(
        'base64url'
    );
    const claims = Buffer.from(
        JSON.stringify({
            iss: oidcIssuer,
            sub: 'provider-subject',
            aud: 'eventiva-api',
            client_id: 'telemetry-client',
            sid: 'provider-session',
            iat: now,
            nbf: now - 1,
            exp: now + 300,
            jti: 'telemetry-test-token',
            scope,
        })
    ).toString('base64url');
    const unsigned = `${header}.${claims}`;
    const signature = sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url');
    return { unsigned, token: `${unsigned}.${signature}` };
};

/** Vendor flag responses that enable export and pseudonymous correlation. */
const vendorFlags = {
    featureFlags: {
        'eventiva-telemetry-export-enabled': true,
        'eventiva-telemetry-correlation-pseudonymous-enabled': true,
    },
};

/**
 * The fixture body for one destination: public discovery, public keys or vendor flags; anything else is undefined.
 *
 * @param destination - The requested URL.
 * @param publicKey - The fixture signing key's public half.
 * @returns The JSON body, or undefined for an unexpected destination.
 */
const oidcResponseBody = (destination: string, publicKey: ReturnType<typeof generateKeyPairSync>['publicKey']) => {
    if (destination === `${oidcIssuer}/.well-known/openid-configuration`)
        return {
            issuer: oidcIssuer,
            jwks_uri: `${oidcIssuer}/jwks`,
            authorization_endpoint: `${oidcIssuer}/authorize`,
            token_endpoint: `${oidcIssuer}/token`,
        };
    if (destination === `${oidcIssuer}/jwks`)
        return { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'telemetry-test', alg: 'RS256', use: 'sig' }] };
    return destination.startsWith('https://eu.i.posthog.com/') ? vendorFlags : undefined;
};

/**
 * Reject unexpected hosts; only a real signature backed by this JWKS can authenticate.
 *
 * @param publicKey - The fixture signing key's public half.
 * @param sent - The sink recording vendor export attempts.
 * @returns The isolated fetch.
 */
const oidcFetch =
    (publicKey: ReturnType<typeof generateKeyPairSync>['publicKey'], sent: Array<string>) =>
    /**
     * Serve fixture discovery, JWKS and vendor responses, recording vendor export attempts, and reject any other destination.
     *
     * Only fixture discovery, public keys and vendor responses are served; unexpected destinations stay denied.
     *
     * @param url - The requested destination.
     * @returns A JSON 200 response for a served destination, or a rejected promise otherwise.
     */
    (url: Parameters<typeof fetch>[0]) => {
        const destination = String(url);
        const body = oidcResponseBody(destination, publicKey);
        if (!body) return Promise.reject(new Error('unexpected destination'));
        if (destination.includes('/batch/') || destination.endsWith('/i/v1/traces')) sent.push(destination);
        return Promise.resolve(
            new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
        );
    };

/**
 * Execute with private synthetic credentials, never ambient orb secrets or cached caller authority.
 *
 * @param root - The private state directory.
 * @param token - The signed access token.
 * @returns The command runner.
 */
const oidcRunner =
    (root: string, token: string) =>
    /**
     * Run the local OIDC telemetry program with only this fixed configuration map plus the given overrides.
     *
     * @param command - The telemetry command to run.
     * @param changes - Configuration entries appended after, and so overriding, the fixed fixture entries.
     * @returns The configured program.
     */
    (command: string, changes: ReadonlyArray<readonly [string, string]> = []) =>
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
                        ['OIDC_ISSUER', oidcIssuer],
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

/**
 * A conflicting verified external link must roll back the new canonical identity as well.
 *
 * @param other - The conflicting canonical subject.
 * @returns The rolled-back principal, which must be absent.
 */
const conflictingLinkRollback = (other: string) =>
    Effect.gen(
        /**
         * Observe the rollback, then deactivate the existing membership.
         *
         * Preserve the rollback observation, then revoke existing membership to test that onboarding cannot revive it.
         */ function* () {
            const identity = yield* IdentityStore;
            const missing = yield* identity.get('principal', other);
            const membership = yield* identity.get('membership', caller.subject);
            if (!membership) return yield* new TelemetrySinkFailure({ reason: 'unavailable' });
            yield* identity.put('membership', { ...membership.value, active: false }, membership.version);
            return missing;
        }
    );

/** Test transport serves public discovery/JWKS only; no permissive verifier is injected. */
const verifiedOnboarding = () =>
    Effect.gen(
        /**
         * Run actual verification, persistent identity, consent and both vendor serializers through the executable
         * program.
         *
         * Reopen the same private SQL state across commands to expose accidental onboarding, consent or authority
         * caching.
         */ function* () {
            const root = yield* privateRoot('telemetry-oidc-');
            const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
            const { unsigned, token } = signedToken(privateKey);
            const sent: string[] = [];
            vi.stubGlobal('fetch', vi.fn<typeof fetch>(oidcFetch(publicKey, sent)));
            const run = oidcRunner(root, token);
            expect(Exit.isFailure(yield* Effect.exit(run('status')))).toBe(true);
            expect(
                Exit.isFailure(yield* Effect.exit(run('onboard', [['TELEMETRY_ACCESS_TOKEN', `${unsigned}.invalid`]])))
            ).toBe(true);
            const restricted = signedToken(privateKey, 'fixture.read');
            expect(
                Exit.isFailure(yield* Effect.exit(run('onboard', [['TELEMETRY_ACCESS_TOKEN', restricted.token]])))
            ).toBe(true);
            expect((yield* run('onboard')).consent).toBeNull();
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
                Exit.isFailure(yield* Effect.exit(run('probe', [['TELEMETRY_CORRELATION_ROOT_KEY', '01'.repeat(32)]])))
            ).toBe(true);
            expect(sent).toHaveLength(3);
            const store = identityStore.pipe(
                Layer.provide(localFile(Redacted.make(join(root, 'development', 'tenant.sqlite')))),
                Layer.provide(Layer.succeed(CurrentTenant, { id: telemetryTenants.development.tenantId }))
            );
            const other = '019a95c0-0000-7000-8000-000000000099';
            expect(Exit.isFailure(yield* Effect.exit(run('onboard', [['TELEMETRY_CANONICAL_SUBJECT', other]])))).toBe(
                true
            );
            expect(yield* Effect.scoped(conflictingLinkRollback(other).pipe(Effect.provide(store)))).toBeUndefined();
            expect(Exit.isFailure(yield* Effect.exit(run('onboard')))).toBe(true);
            expect(Exit.isFailure(yield* Effect.exit(run('grant', [['TELEMETRY_CONSENT_REVISION', '1']])))).toBe(true);
            expect(sent).toHaveLength(3);
        }
    );

/**
 * Commands inherit no API key, correlation root or token from the orb.
 *
 * @param root - The private state directory.
 * @returns The command runner.
 */
const localRunner =
    (root: string) =>
    /**
     * Run the local telemetry program configured only from the state directory and the given optional entries.
     *
     * @param command - The telemetry command, omitted to run without one.
     * @param revision - The consent revision, omitted to supply none.
     * @param environment - The deployment environment name.
     * @param credentials - Extra configuration entries such as credentials, appended last.
     * @returns The configured program.
     */
    (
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
                        ...(revision === undefined ? [] : [['TELEMETRY_CONSENT_REVISION', String(revision)] as const]),
                        ...credentials,
                    ]),
                    { pathDelim: '_' }
                )
            )
        );

/** Link authority depends on active principal, membership and exact live session, not consent alone. */
const provisionIdentity = Effect.gen(
    /**
     * Write each identity record explicitly.
     *
     * Provision all independent identity records explicitly; a consent row must never manufacture any of them.
     */ function* () {
        const identity = yield* IdentityStore;
        yield* identity.put('principal', { id: caller.subject, active: true, kind: 'human' }, null);
        yield* identity.put('membership', { id: caller.subject, active: true, roles: [] }, null);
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
);

/** Revoke the real SQL session while retaining the consent row; the next command must authenticate again. */
const revokeSession = Effect.gen(
    /**
     * Deactivate only the session row.
     *
     * Leave durable consent intact to distinguish live session revocation from ordinary consent denial.
     */ function* () {
        const identity = yield* IdentityStore;
        const session = yield* identity.get('session', caller.session);
        if (!session) return yield* new TelemetrySinkFailure({ reason: 'unavailable' });
        yield* identity.put('session', { ...session.value, active: false }, session.version);
    }
);

/**
 * Simulate vendor responses only; actual SQL identity and consent remain authoritative.
 *
 * @param destinations - The sink recording every outbound attempt.
 * @returns The isolated fetch.
 */
const vendorFetch =
    (destinations: Array<string>) =>
    /**
     * Record every requested destination before answering, so a denied command cannot hide an outbound attempt.
     *
     * Capture attempts independently of program output so denial cannot hide an outbound request.
     *
     * @param url - The requested destination.
     * @returns A JSON 200 response carrying the fixture vendor flags.
     */
    (url: Parameters<typeof fetch>[0]) => {
        destinations.push(String(url));
        return Promise.resolve(
            new Response(JSON.stringify(vendorFlags), { status: 200, headers: { 'content-type': 'application/json' } })
        );
    };

/**
 * Migrated private SQLite identity storage for the development tenant.
 *
 * @param directory - The tenant state directory.
 * @returns The identity store layer.
 */
const sqliteStore = (directory: string) =>
    Effect.gen(
        /** Bind the tenant SQLite file and its migrations beneath the identity store layer for the development tenant. */ function* () {
            const database = localFile(Redacted.make(join(directory, 'tenant.sqlite')));
            const migrations = yield* load(
                fileURLToPath(new URL('../../../storage/migrations/sqlite', import.meta.url))
            );
            return identityStore.pipe(
                Layer.provide(Layer.effectDiscard(migrate('sqlite', migrations)).pipe(Layer.provideMerge(database))),
                Layer.provide(Layer.succeed(CurrentTenant, { id: telemetryTenants.development.tenantId }))
            );
        }
    );

/** A probe sends both the real OTLP trace export and the SDK event batch. */
const expectBothExports = (destinations: ReadonlyArray<string>) => {
    expect(
        destinations.some(
            /** Require the real OTLP composition, not merely a flag request. */ (url) => url.endsWith('/i/v1/traces')
        )
    ).toBe(true);
    expect(
        destinations.some(
            /** Require the SDK event adapter in the same scoped program. */ (url) => url.includes('/batch/')
        )
    ).toBe(true);
};

/** Independent program invocations must retain policy but never retain authenticated authority. */
const reopenedLocalState = () =>
    Effect.gen(
        /**
         * Every path is an isolated test-owned directory, never an operator dev database.
         *
         * Provision only explicit test-owned SQL identities. The local executable never does this automatically.
         */ function* () {
            const root = yield* privateRoot('telemetry-local-');
            const directory = join(root, 'development');
            mkdirSync(directory, { mode: 0o700 });
            const store = yield* sqliteStore(directory);
            /** Reopen trusted storage independently, as an onboarding/revocation command would. */
            const manage = <A, E>(effect: Effect.Effect<A, E, IdentityStore>) =>
                Effect.scoped(effect.pipe(Effect.provide(store)));
            const run = localRunner(root);
            expect(Exit.isFailure(yield* Effect.exit(run()))).toBe(true);
            yield* manage(provisionIdentity);
            expect((yield* run()).consent).toBeNull();
            expect((yield* run('grant')).consent?.version).toBe(0);
            expect((yield* run()).consent?.version).toBe(0);
            const destinations: string[] = [];
            vi.stubGlobal('fetch', vi.fn<typeof fetch>(vendorFetch(destinations)));
            const probe = yield* run('probe', undefined, 'development', [
                ['POSTHOG_API_KEY', 'fixture-ingest-only'],
                ['TELEMETRY_CORRELATION_ROOT_KEY', '01'.repeat(32)],
            ]);
            expect(probe).toMatchObject({
                command: 'probe',
                traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
                health: { accepted: 2, completed: 2, failed: 0, dropped: 0 },
            });
            expectBothExports(destinations);
            expect((yield* run('revoke', 0)).consent).toEqual({ expiresAt: 0, version: 1 });
            expect((yield* run()).consent).toEqual({ expiresAt: 0, version: 1 });
            expect(Exit.isFailure(yield* Effect.exit(run('grant', 0)))).toBe(true);
            expect(Exit.isFailure(yield* Effect.exit(run('probe')))).toBe(true);
            expect(Exit.isFailure(yield* Effect.exit(run('status', undefined, 'production')))).toBe(true);
            expect(Exit.isFailure(yield* Effect.exit(run('status', undefined, 'staging')))).toBe(true);
            yield* manage(revokeSession);
            expect(Exit.isFailure(yield* Effect.exit(run()))).toBe(true);
            chmodSync(directory, 0o777);
            expect(Exit.isFailure(yield* Effect.exit(run()))).toBe(true);
        }
    );

describe(
    'persistent local telemetry commands',
    /** Verify no consent/identity seed is hidden in executable composition. */ () => {
        it.scopedLive(
            'verifies signed OIDC access tokens before explicit onboarding and never grants or resurrects authority implicitly',
            verifiedOnboarding
        );

        it.scopedLive(
            'reopens real identity and consent state for status, deliberate grant, durable revocation and session removal',
            reopenedLocalState
        );
    }
);
