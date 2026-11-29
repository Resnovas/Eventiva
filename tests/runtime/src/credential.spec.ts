/**
 * @file tests/runtime/src/credential.spec.ts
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
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { SqlClient } from '@effect/sql';
import { describe, expect, it } from '@effect/vitest';
import { Authorizer, Caller, type CallerIdentity } from '@eventiva/contracts/caller';
import {
    CredentialHandle,
    CredentialId,
    CredentialResolver,
    CredentialUnavailable,
    SecretSealer,
    SecretSealerFailClosed,
    credentialResource,
    credentialsCreate,
    credentialsDescribe,
    credentialsRevoke,
} from '@eventiva/contracts/credential';
import { Flags } from '@eventiva/contracts/flags';
import { SessionId, SubjectId, TenantId } from '@eventiva/contracts/ids';
import { ActionInventory, validateParity } from '@eventiva/contracts/inventory';
import { ResourceFailure, Resources } from '@eventiva/contracts/resource';
import { CurrentTenant, Storage } from '@eventiva/contracts/storage';
import { load, migrate } from '@eventiva/integrations.sql/migrations';
import { migrateResources, resourceProvider } from '@eventiva/integrations.sql/resource';
import { memory } from '@eventiva/integrations.sql/sqlite';
import { credentialResolverLive, credentialsModule } from '@eventiva/runtime/credential';
import { ActionHost, ActionHostLive } from '@eventiva/runtime/host';
import { IdentityResolver, InputDigest } from '@eventiva/runtime/invocation';
import { resourceRuntime } from '@eventiva/runtime/resource';
import { durable } from '@eventiva/runtime/storage';
import { makeTestOnlyHarness } from '@eventiva/runtime/testing';
import { Context, Effect, Layer, Redacted, Schema, TestClock } from 'effect';

/** Build deterministic test UUIDv7 strings from a short hex suffix. */
const uuid = (suffix: string) => `019b0000-0000-7000-8000-${suffix.padStart(12, '0')}`;
const tenantA = TenantId.make(uuid('a1'));
const tenantB = TenantId.make(uuid('b2'));
const alice: CallerIdentity = {
    subject: SubjectId.make(uuid('11')),
    tenant: tenantA,
    kind: 'human',
    session: SessionId.make(uuid('21')),
};
const bob: CallerIdentity = {
    subject: SubjectId.make(uuid('12')),
    tenant: tenantA,
    kind: 'human',
    session: SessionId.make(uuid('22')),
};
const foreignCaller: CallerIdentity = {
    subject: SubjectId.make(uuid('13')),
    tenant: tenantB,
    kind: 'human',
    session: SessionId.make(uuid('23')),
};

/** Test-only reversible XOR-hex sealer so ciphertext never matches plaintext while avoiding unapproved production crypto. */
const testOnlySealer: Layer.Layer<SecretSealer> = Layer.succeed(SecretSealer, {
    /** Encode plaintext with bound tenant/id prefix into opaque hex text for test isolation only. */
    seal: (plaintext, context) =>
        Effect.sync(
            /** Combine bound context and XOR-masked UTF-8 bytes into hex ciphertext. */ () => {
                const payload = Buffer.from(
                    JSON.stringify([context.tenant, context.id, Redacted.value(plaintext)]),
                    'utf8'
                );
                const masked = Buffer.alloc(payload.length);
                for (let i = 0; i < payload.length; i++) masked[i] = (payload[i] ?? 0) ^ 0x5a;
                return `test-sealed:${masked.toString('hex')}`;
            }
        ),
    /** Decode test-only hex ciphertext and verify tenant/id binding before returning Redacted plaintext. */
    open: (ciphertext, context) =>
        Effect.suspend(
            /** Reject tampered prefixes or mismatched context bindings cleanly. */ () => {
                if (!ciphertext.startsWith('test-sealed:'))
                    return Effect.fail(new CredentialUnavailable({ reason: 'sealer-unavailable' }));
                const masked = Buffer.from(ciphertext.slice('test-sealed:'.length), 'hex');
                const payload = Buffer.alloc(masked.length);
                for (let i = 0; i < masked.length; i++) payload[i] = (masked[i] ?? 0) ^ 0x5a;
                const parsed = Schema.decodeUnknownEither(
                    Schema.parseJson(Schema.Tuple(Schema.String, Schema.String, Schema.String))
                )(payload.toString('utf8'));
                if (parsed._tag === 'Left')
                    return Effect.fail(new CredentialUnavailable({ reason: 'sealer-unavailable' }));
                const [boundTenant, boundId, secret] = parsed.right;
                if (boundTenant !== context.tenant || boundId !== context.id)
                    return Effect.fail(new CredentialUnavailable({ reason: 'sealer-unavailable' }));
                return Effect.succeed(Redacted.make(secret));
            }
        ),
});

/** Compose an in-memory SQLite Resources + ActionHost + CredentialResolver harness. */
const compose = (sealer: Layer.Layer<SecretSealer> = testOnlySealer, resourcesOverride?: Layer.Layer<Resources>) =>
    Effect.gen(
        /** Migrate SQLite tables and Resources, register credentialsModule and build CredentialResolver. */ function* () {
            yield* TestClock.setTime(1000);
            const sql = Context.get(yield* Layer.build(memory()), SqlClient.SqlClient);
            const migrations = yield* load(
                fileURLToPath(new URL('../../../storage/migrations/sqlite', import.meta.url))
            );
            yield* migrate('sqlite', migrations).pipe(Effect.provideService(SqlClient.SqlClient, sql));
            const resource = yield* credentialResource;
            yield* migrateResources('sqlite', tenantA, [resource], {
                kind: 'additive',
                restartRequired: false,
                retainedGenerations: 0,
            }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
            const provider = yield* resourceProvider(
                'sqlite',
                tenantA,
                { key: { module: 'eventiva.sql', instance: 'primary' }, version: '1.0.0' },
                [resource]
            ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
            const tenantLayer = Layer.succeed(CurrentTenant, { id: tenantA });
            const resourcesLayer =
                resourcesOverride ??
                resourceRuntime(
                    provider,
                    /** Permit synthetic test callers inside the scoped Resources harness. */ () => Effect.void
                );
            const harness = yield* makeTestOnlyHarness(alice);
            const hostLayer = ActionHostLive.pipe(
                Layer.provide(
                    Layer.mergeAll(
                        harness.TestOnly,
                        Layer.succeed(IdentityResolver, {
                            /** Resolve each presented synthetic fixture caller directly for multi-caller ownership tests. */
                            resolve: (presented) => Effect.succeed(presented),
                        }),
                        Layer.succeed(Flags, {
                            /** Enable credentials.enabled for the qualification fixture. */
                            evaluate: (flag) =>
                                Effect.succeed({
                                    flag: flag.key,
                                    value: flag.key === 'credentials.enabled' ? true : flag.safeDefault,
                                    reason: 'TEST',
                                    fallback: false,
                                }),
                        }),
                        Layer.succeed(Authorizer, {
                            /** Allow synthetic fixture principals for credential actions. */
                            canInvoke: () => Effect.void,
                            /** Allow synthetic target checks. */
                            check: () => Effect.void,
                        }),
                        Layer.succeed(InputDigest, {
                            /** Hash canonical action inputs with SHA-256. */
                            digest: (text) =>
                                Effect.sync(
                                    /** Compute lowercase hex SHA-256 digest. */ () =>
                                        createHash('sha256').update(text).digest('hex')
                                ),
                        }),
                        durable.pipe(
                            Layer.provide(tenantLayer),
                            Layer.provide(Layer.succeed(Storage, provider.storage))
                        )
                    )
                )
            );
            const builtHost = yield* Layer.build(hostLayer);
            const host = Context.get(builtHost, ActionHost);
            const inventory = Context.get(builtHost, ActionInventory);
            const builtResources = yield* Layer.build(resourcesLayer);
            const resources = Context.get(builtResources, Resources);
            const mod = yield* credentialsModule.pipe(
                Effect.provide(Layer.mergeAll(Layer.succeed(Resources, resources), sealer, tenantLayer))
            );
            yield* host.register(mod);
            const builtResolver = yield* Layer.build(
                credentialResolverLive.pipe(Layer.provide(Layer.mergeAll(Layer.succeed(Resources, resources), sealer)))
            );
            const resolver = Context.get(builtResolver, CredentialResolver);
            return { host, inventory, resolver, resources, resource, sql };
        }
    );

describe(
    'credentialsModule and credentialResolverLive',
    /** Qualify write-only secret custody, revocation, expiry, ownership and parity. */ () => {
        it.scoped(
            'registers credential actions in inventory parity, enforces ownership/origin/expiry/revocation and never exposes secrets',
            /** Exercise user and tenant credentials end to end over SQLite Resources. */ () =>
                Effect.gen(
                    /** Verify create, describe, resolve, wrong owner/origin/tenant, expiry, revoke and fail-closed sealer. */ function* () {
                        const { host, inventory, resolver, resources, resource } = yield* compose();
                        const listed = yield* inventory.list(alice);
                        expect(listed.map(/** Extract sorted action ids. */ (item) => item.id)).toEqual([
                            'credentials.create',
                            'credentials.describe',
                            'credentials.revoke',
                        ]);
                        yield* validateParity(
                            listed,
                            {
                                runtime: listed.map(
                                    /** Project metadata for parity validation. */ (item) => ({
                                        id: item.id,
                                        version: item.version,
                                        permission: item.permission,
                                    })
                                ),
                            },
                            ['runtime']
                        );

                        const canary = 'RUNTIME_CREDENTIAL_SECRET_991';
                        const credId = Schema.decodeUnknownSync(CredentialId)(uuid('c1'));
                        const created = yield* host
                            .invoke(
                                credentialsCreate.name,
                                {
                                    id: credId,
                                    scope: 'user',
                                    endpoint: 'https://api.example.test',
                                    label: 'openai',
                                    secret: canary,
                                    expiresAt: 10000,
                                },
                                { idempotencyKey: 'create-1' }
                            )
                            .pipe(Effect.provideService(Caller, alice));
                        expect(JSON.stringify(created)).not.toContain(canary);
                        expect(created).toEqual({
                            id: credId,
                            tenant: tenantA,
                            scope: 'user',
                            endpoint: 'https://api.example.test',
                            label: 'openai',
                            createdAt: 1000,
                            expiresAt: 10000,
                        });

                        const row = yield* resources
                            .get(resource, credId)
                            .pipe(
                                Effect.provideService(Caller, alice),
                                Effect.provideService(CurrentTenant, { id: tenantA })
                            );
                        expect(row).toBeDefined();
                        expect(JSON.stringify(row)).not.toContain(canary);

                        const described = yield* host
                            .invoke(credentialsDescribe.name, { id: credId })
                            .pipe(Effect.provideService(Caller, alice));
                        expect(described).toMatchObject({ id: credId, revoked: false, label: 'openai' });
                        expect(JSON.stringify(described)).not.toContain(canary);

                        const otherDescribe = yield* host
                            .invoke(credentialsDescribe.name, { id: credId })
                            .pipe(Effect.provideService(Caller, bob), Effect.flip);
                        expect(otherDescribe).toMatchObject({ _tag: 'ActionFailed', error: { reason: 'denied' } });

                        const handle = Schema.decodeUnknownSync(CredentialHandle)({
                            id: credId,
                            tenant: tenantA,
                            scope: 'user',
                            endpoint: 'https://api.example.test',
                            label: 'openai',
                        });

                        const resolved = yield* resolver
                            .resolve(handle, 'https://api.example.test')
                            .pipe(
                                Effect.provideService(Caller, alice),
                                Effect.provideService(CurrentTenant, { id: tenantA })
                            );
                        expect(Redacted.value(resolved)).toBe(canary);
                        expect(String(resolved)).not.toContain(canary);
                        expect(inspect(resolved)).not.toContain(canary);

                        const wrongOwner = yield* resolver
                            .resolve(handle, 'https://api.example.test')
                            .pipe(
                                Effect.provideService(Caller, bob),
                                Effect.provideService(CurrentTenant, { id: tenantA }),
                                Effect.flip
                            );
                        expect(wrongOwner).toMatchObject({ _tag: 'CredentialDenied', reason: 'owner-mismatch' });

                        const wrongOrigin = yield* resolver
                            .resolve(handle, 'https://other.example.test')
                            .pipe(
                                Effect.provideService(Caller, alice),
                                Effect.provideService(CurrentTenant, { id: tenantA }),
                                Effect.flip
                            );
                        expect(wrongOrigin).toMatchObject({ _tag: 'CredentialDenied', reason: 'origin-mismatch' });

                        const wrongTenant = yield* resolver
                            .resolve(handle, 'https://api.example.test')
                            .pipe(
                                Effect.provideService(Caller, foreignCaller),
                                Effect.provideService(CurrentTenant, { id: tenantB }),
                                Effect.flip
                            );
                        expect(wrongTenant).toMatchObject({ _tag: 'CredentialDenied', reason: 'tenant-mismatch' });

                        const wrongRevoke = yield* host
                            .invoke(credentialsRevoke.name, { id: credId }, { idempotencyKey: 'revoke-bob' })
                            .pipe(Effect.provideService(Caller, bob), Effect.flip);
                        expect(wrongRevoke).toMatchObject({ _tag: 'ActionFailed', error: { reason: 'denied' } });

                        const revoked = yield* host
                            .invoke(credentialsRevoke.name, { id: credId }, { idempotencyKey: 'revoke-alice' })
                            .pipe(Effect.provideService(Caller, alice));
                        expect(revoked).toEqual({ id: credId, revokedAt: 1000 });

                        const doubleRevoke = yield* host
                            .invoke(credentialsRevoke.name, { id: credId }, { idempotencyKey: 'revoke-alice-2' })
                            .pipe(Effect.provideService(Caller, alice), Effect.flip);
                        expect(doubleRevoke).toMatchObject({
                            _tag: 'ActionFailed',
                            error: { reason: 'already-revoked' },
                        });

                        const afterRevoke = yield* resolver
                            .resolve(handle, 'https://api.example.test')
                            .pipe(
                                Effect.provideService(Caller, alice),
                                Effect.provideService(CurrentTenant, { id: tenantA }),
                                Effect.flip
                            );
                        expect(afterRevoke).toMatchObject({ _tag: 'CredentialRevoked', id: credId });

                        const tenantCredId = Schema.decodeUnknownSync(CredentialId)(uuid('c2'));
                        yield* host
                            .invoke(
                                credentialsCreate.name,
                                {
                                    id: tenantCredId,
                                    scope: 'tenant',
                                    endpoint: 'https://api.example.test',
                                    label: 'shared-tenant',
                                    secret: 'TENANT_SHARED_CANARY',
                                    expiresAt: 5000,
                                },
                                { idempotencyKey: 'create-tenant-1' }
                            )
                            .pipe(Effect.provideService(Caller, alice));
                        const tenantHandle = Schema.decodeUnknownSync(CredentialHandle)({
                            id: tenantCredId,
                            tenant: tenantA,
                            scope: 'tenant',
                            endpoint: 'https://api.example.test',
                            label: 'shared-tenant',
                        });
                        const bobResolved = yield* resolver
                            .resolve(tenantHandle, 'https://api.example.test')
                            .pipe(
                                Effect.provideService(Caller, bob),
                                Effect.provideService(CurrentTenant, { id: tenantA })
                            );
                        expect(Redacted.value(bobResolved)).toBe('TENANT_SHARED_CANARY');

                        yield* TestClock.setTime(5000);
                        const expired = yield* resolver
                            .resolve(tenantHandle, 'https://api.example.test')
                            .pipe(
                                Effect.provideService(Caller, bob),
                                Effect.provideService(CurrentTenant, { id: tenantA }),
                                Effect.flip
                            );
                        expect(expired).toMatchObject({ _tag: 'CredentialExpired', id: tenantCredId });

                        const missing = yield* resolver
                            .resolve(
                                Schema.decodeUnknownSync(CredentialHandle)({
                                    id: Schema.decodeUnknownSync(CredentialId)(uuid('ff')),
                                    tenant: tenantA,
                                    scope: 'user',
                                    endpoint: 'https://api.example.test',
                                    label: 'absent',
                                }),
                                'https://api.example.test'
                            )
                            .pipe(
                                Effect.provideService(Caller, alice),
                                Effect.provideService(CurrentTenant, { id: tenantA }),
                                Effect.flip
                            );
                        expect(missing).toMatchObject({ _tag: 'CredentialDenied', reason: 'not-found' });
                    }
                )
        );

        it.scoped(
            'fails closed when no production sealer is composed and rejects invalid inputs without secret leakage',
            /** Verify SecretSealerFailClosed, past expiry, empty secret and invalid endpoint rejections. */ () =>
                Effect.gen(
                    /** Check that every failure category stays closed and canary-free. */ function* () {
                        const { host } = yield* compose(SecretSealerFailClosed);
                        const credId = Schema.decodeUnknownSync(CredentialId)(uuid('d1'));
                        const canary = 'FAIL_CLOSED_SECRET_CANARY_777';
                        const sealedErr = yield* host
                            .invoke(
                                credentialsCreate.name,
                                {
                                    id: credId,
                                    scope: 'user',
                                    endpoint: 'https://api.example.test',
                                    label: 'api',
                                    secret: canary,
                                    expiresAt: 10000,
                                },
                                { idempotencyKey: 'fail-closed-1' }
                            )
                            .pipe(Effect.provideService(Caller, alice), Effect.flip);
                        expect(sealedErr).toMatchObject({
                            _tag: 'ActionFailed',
                            error: { reason: 'sealer-unavailable' },
                        });
                        expect(JSON.stringify(sealedErr)).not.toContain(canary);
                        expect(inspect(sealedErr)).not.toContain(canary);

                        const pastExpiry = yield* host
                            .invoke(
                                credentialsCreate.name,
                                {
                                    id: credId,
                                    scope: 'user',
                                    endpoint: 'https://api.example.test',
                                    label: 'api',
                                    secret: canary,
                                    expiresAt: 1000,
                                },
                                { idempotencyKey: 'past-expiry-1' }
                            )
                            .pipe(Effect.provideService(Caller, alice), Effect.flip);
                        expect(pastExpiry).toMatchObject({ _tag: 'ActionFailed', error: { reason: 'invalid-expiry' } });

                        const badEndpoint = yield* host
                            .invoke(
                                credentialsCreate.name,
                                {
                                    id: credId,
                                    scope: 'user',
                                    endpoint: 'http://insecure.example.test',
                                    label: 'api',
                                    secret: canary,
                                    expiresAt: 10000,
                                },
                                { idempotencyKey: 'bad-endpoint-1' }
                            )
                            .pipe(Effect.provideService(Caller, alice), Effect.flip);
                        expect(badEndpoint).toMatchObject({
                            _tag: 'ActionFailed',
                            error: { reason: 'invalid-endpoint' },
                        });

                        const missingDescribe = yield* host
                            .invoke(credentialsDescribe.name, { id: credId })
                            .pipe(Effect.provideService(Caller, alice), Effect.flip);
                        expect(missingDescribe).toMatchObject({ _tag: 'ActionFailed', error: { reason: 'not-found' } });

                        const missingRevoke = yield* host
                            .invoke(credentialsRevoke.name, { id: credId }, { idempotencyKey: 'missing-revoke' })
                            .pipe(Effect.provideService(Caller, alice), Effect.flip);
                        expect(missingRevoke).toMatchObject({ _tag: 'ActionFailed', error: { reason: 'not-found' } });

                        const badId = yield* host
                            .invoke(credentialsDescribe.name, { id: 'not-a-uuid' })
                            .pipe(Effect.provideService(Caller, alice), Effect.flip);
                        expect(badId).toMatchObject({ _tag: 'ActionFailed', error: { reason: 'invalid-request' } });

                        const echoSealer = Layer.succeed(SecretSealer, {
                            /** Intentionally echo plaintext to verify credentialsModule rejects unsealed output. */
                            seal: (plaintext) => Effect.succeed(Redacted.value(plaintext)),
                            /** Fail closed on open. */
                            open: () => Effect.fail(new CredentialUnavailable({ reason: 'sealer-unavailable' })),
                        });
                        const echoHarness = yield* compose(echoSealer);
                        const echoErr = yield* echoHarness.host
                            .invoke(
                                credentialsCreate.name,
                                {
                                    id: credId,
                                    scope: 'user',
                                    endpoint: 'https://api.example.test',
                                    label: 'api',
                                    secret: canary,
                                    expiresAt: 10000,
                                },
                                { idempotencyKey: 'echo-1' }
                            )
                            .pipe(Effect.provideService(Caller, alice), Effect.flip);
                        expect(echoErr).toMatchObject({
                            _tag: 'ActionFailed',
                            error: { reason: 'sealer-unavailable' },
                        });

                        const live = yield* compose();
                        yield* live.host
                            .invoke(
                                credentialsCreate.name,
                                {
                                    id: credId,
                                    scope: 'user',
                                    endpoint: 'https://api.example.test',
                                    label: 'api',
                                    secret: canary,
                                    expiresAt: 10000,
                                },
                                { idempotencyKey: 'dup-1' }
                            )
                            .pipe(Effect.provideService(Caller, alice));
                        const duplicate = yield* live.host
                            .invoke(
                                credentialsCreate.name,
                                {
                                    id: credId,
                                    scope: 'user',
                                    endpoint: 'https://api.example.test',
                                    label: 'api',
                                    secret: canary,
                                    expiresAt: 10000,
                                },
                                { idempotencyKey: 'dup-2' }
                            )
                            .pipe(Effect.provideService(Caller, alice), Effect.flip);
                        expect(duplicate).toMatchObject({ _tag: 'ActionFailed', error: { reason: 'conflict' } });

                        const existingRow = yield* live.resources
                            .get(live.resource, credId)
                            .pipe(
                                Effect.provideService(Caller, alice),
                                Effect.provideService(CurrentTenant, { id: tenantA })
                            );
                        expect(existingRow).toBeDefined();
                        if (existingRow) {
                            yield* live.resources
                                .update(live.resource, credId, existingRow.revision, { binding: 'tampered' })
                                .pipe(
                                    Effect.provideService(Caller, alice),
                                    Effect.provideService(CurrentTenant, { id: tenantA })
                                );
                            const tamperedBinding = yield* live.resolver
                                .resolve(
                                    Schema.decodeUnknownSync(CredentialHandle)({
                                        id: credId,
                                        tenant: tenantA,
                                        scope: 'user',
                                        endpoint: 'https://api.example.test',
                                        label: 'api',
                                    }),
                                    'https://api.example.test'
                                )
                                .pipe(
                                    Effect.provideService(Caller, alice),
                                    Effect.provideService(CurrentTenant, { id: tenantA }),
                                    Effect.flip
                                );
                            expect(tamperedBinding).toMatchObject({
                                _tag: 'CredentialDenied',
                                reason: 'tenant-mismatch',
                            });

                            const updatedRow = yield* live.resources
                                .get(live.resource, credId)
                                .pipe(
                                    Effect.provideService(Caller, alice),
                                    Effect.provideService(CurrentTenant, { id: tenantA })
                                );
                            if (updatedRow) {
                                yield* live.resources
                                    .update(live.resource, credId, updatedRow.revision, {
                                        endpoint: 'https://tampered.example.test',
                                    })
                                    .pipe(
                                        Effect.provideService(Caller, alice),
                                        Effect.provideService(CurrentTenant, { id: tenantA })
                                    );
                                const tamperedOrigin = yield* live.resolver
                                    .resolve(
                                        Schema.decodeUnknownSync(CredentialHandle)({
                                            id: credId,
                                            tenant: tenantA,
                                            scope: 'user',
                                            endpoint: 'https://api.example.test',
                                            label: 'api',
                                        }),
                                        'https://api.example.test'
                                    )
                                    .pipe(
                                        Effect.provideService(Caller, alice),
                                        Effect.provideService(CurrentTenant, { id: tenantA }),
                                        Effect.flip
                                    );
                                expect(tamperedOrigin).toMatchObject({
                                    _tag: 'CredentialDenied',
                                    reason: 'origin-mismatch',
                                });
                            }
                        }

                        const malformedHandle = yield* live.resolver
                            .resolve(
                                {
                                    id: credId,
                                    tenant: tenantA,
                                    scope: 'user',
                                    endpoint: 'https://api.example.test',
                                    label: '',
                                },
                                'https://api.example.test'
                            )
                            .pipe(
                                Effect.provideService(Caller, alice),
                                Effect.provideService(CurrentTenant, { id: tenantA }),
                                Effect.flip
                            );
                        expect(malformedHandle).toMatchObject({ _tag: 'CredentialDenied', reason: 'invalid-request' });

                        const foreignMod = yield* credentialsModule.pipe(
                            Effect.provide(
                                Layer.mergeAll(
                                    Layer.succeed(Resources, live.resources),
                                    testOnlySealer,
                                    Layer.succeed(CurrentTenant, { id: tenantA })
                                )
                            )
                        );
                        const describeBinding = foreignMod.actions.find(
                            /** Locate credentials.describe on the module for direct tenant-boundary verification. */ (
                                action
                            ) => action.spec.name === credentialsDescribe.name
                        );
                        expect(describeBinding).toBeDefined();
                        if (describeBinding) {
                            const prepared = yield* describeBinding.prepare({ id: credId });
                            const foreignAction = yield* prepared.run.pipe(
                                Effect.provideService(Caller, foreignCaller),
                                Effect.flip
                            );
                            expect(foreignAction).toMatchObject({ _tag: 'ActionFailed', error: { reason: 'denied' } });
                        }

                        const validHandle = Schema.decodeUnknownSync(CredentialHandle)({
                            id: credId,
                            tenant: tenantA,
                            scope: 'user',
                            endpoint: 'https://api.example.test',
                            label: 'api',
                        });
                        for (const [storageReason, expectedResolveTag, expectedResolveReason, expectedActionReason] of [
                            ['denied', 'CredentialDenied', 'unauthorized', 'denied'],
                            ['storage', 'CredentialUnavailable', 'storage', 'storage'],
                        ] as const) {
                            const failingResources = Layer.succeed(Resources, {
                                /** Fail get with the requested ResourceFailure category. */
                                get: () => Effect.fail(new ResourceFailure({ reason: storageReason, detail: 'fault' })),
                                /** Fail query with the requested ResourceFailure category. */
                                query: () =>
                                    Effect.fail(new ResourceFailure({ reason: storageReason, detail: 'fault' })),
                                /** Fail create with the requested ResourceFailure category. */
                                create: () =>
                                    Effect.fail(new ResourceFailure({ reason: storageReason, detail: 'fault' })),
                                /** Fail update with the requested ResourceFailure category. */
                                update: () =>
                                    Effect.fail(new ResourceFailure({ reason: storageReason, detail: 'fault' })),
                                /** Fail history with the requested ResourceFailure category. */
                                history: () =>
                                    Effect.fail(new ResourceFailure({ reason: storageReason, detail: 'fault' })),
                                /** Fail transaction with the requested ResourceFailure category. */
                                transaction: () =>
                                    Effect.fail(new ResourceFailure({ reason: storageReason, detail: 'fault' })),
                            });
                            const faultHarness = yield* compose(testOnlySealer, failingResources);
                            const resolveFault = yield* faultHarness.resolver
                                .resolve(validHandle, 'https://api.example.test')
                                .pipe(
                                    Effect.provideService(Caller, alice),
                                    Effect.provideService(CurrentTenant, { id: tenantA }),
                                    Effect.flip
                                );
                            expect(resolveFault).toMatchObject({
                                _tag: expectedResolveTag,
                                reason: expectedResolveReason,
                            });

                            const actionFault = yield* faultHarness.host
                                .invoke(credentialsDescribe.name, { id: credId })
                                .pipe(Effect.provideService(Caller, alice), Effect.flip);
                            expect(actionFault).toMatchObject({
                                _tag: 'ActionFailed',
                                error: { reason: expectedActionReason },
                            });
                        }
                    }
                )
        );
    }
);
