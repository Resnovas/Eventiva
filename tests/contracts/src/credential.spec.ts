/**
 * @file tests/contracts/src/credential.spec.ts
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

import { expect, it } from '@effect/vitest';
import {
    CredentialActionFailure,
    CredentialCreateOutput,
    CredentialDenied,
    CredentialDescribeOutput,
    CredentialEpochMillis,
    CredentialExpired,
    CredentialHandle,
    CredentialId,
    CredentialRevokeOutput,
    CredentialRevoked,
    CredentialUnavailable,
    SecretSealer,
    SecretSealerFailClosed,
    credentialResource,
    credentialsCreate,
    credentialsDescribe,
    credentialsRevoke,
    parseCredentialOrigin,
} from '@eventiva/contracts/credential';
import { TenantId } from '@eventiva/contracts/ids';
import { validateInventory, validateParity } from '@eventiva/contracts/inventory';
import { Effect, Redacted, Schema } from 'effect';

const tenant = TenantId.make('019b0000-0000-7000-8000-000000000001');
const id = Schema.decodeUnknownSync(CredentialId)('019b0000-0000-7000-8000-000000000010');

it.effect(
    'validates credential origins, opaque handles, schemas and fail-closed default sealer',
    /**
     * Exercise portable credential contracts without leaking rejected values.
     *
     * @returns Test Effect exercising credential schemas, errors and inventory parity.
     */
    () =>
        Effect.gen(
            /** Verify origin normalization, fail-closed sealer, error tags and provider inventory parity. */ function* () {
                expect(yield* parseCredentialOrigin('https://api.example.test')).toBe('https://api.example.test');
                expect(yield* parseCredentialOrigin('http://127.0.0.1:4123')).toBe('http://127.0.0.1:4123');
                expect(yield* parseCredentialOrigin('http://localhost:8080/')).toBe('http://localhost:8080');
                const canary = 'SECRET_CANARY';
                for (const bad of [
                    'http://api.example.test',
                    `https://user:${canary}@api.example.test`,
                    'https://api.example.test/path',
                    `https://api.example.test?token=${canary}`,
                    `https://api.example.test#${canary}`,
                    `not-a-url-${canary}`,
                ]) {
                    const denied = yield* parseCredentialOrigin(bad).pipe(Effect.flip);
                    expect(denied).toMatchObject({ _tag: 'CredentialDenied', reason: 'invalid-endpoint' });
                    expect(JSON.stringify(denied)).not.toContain(canary);
                }
                const handle = yield* Schema.decodeUnknown(CredentialHandle)({
                    id,
                    tenant,
                    scope: 'user',
                    endpoint: 'https://api.example.test',
                    label: 'billing-api',
                });
                expect(handle.id).toBe(id);
                expect(yield* Schema.decodeUnknown(CredentialEpochMillis)(1000)).toBe(1000);
                expect(
                    yield* Schema.decodeUnknown(CredentialCreateOutput)({
                        id,
                        tenant,
                        scope: 'user',
                        endpoint: 'https://api.example.test',
                        label: 'billing-api',
                        createdAt: 1000,
                        expiresAt: 61000,
                    })
                ).toMatchObject({ id, scope: 'user' });
                expect(
                    yield* Schema.decodeUnknown(CredentialDescribeOutput)({
                        id,
                        tenant,
                        scope: 'tenant',
                        endpoint: 'https://api.example.test',
                        label: 'billing-api',
                        createdAt: 1000,
                        expiresAt: 61000,
                        revoked: false,
                    })
                ).toMatchObject({ id, revoked: false });
                expect(yield* Schema.decodeUnknown(CredentialRevokeOutput)({ id, revokedAt: 5000 })).toEqual({
                    id,
                    revokedAt: 5000,
                });
                expect(new CredentialRevoked({ id })._tag).toBe('CredentialRevoked');
                expect(new CredentialExpired({ id })._tag).toBe('CredentialExpired');
                expect(new CredentialDenied({ reason: 'origin-mismatch' })._tag).toBe('CredentialDenied');
                expect(new CredentialUnavailable({ reason: 'sealer-unavailable' })._tag).toBe('CredentialUnavailable');
                expect(new CredentialActionFailure({ reason: 'denied' })._tag).toBe('CredentialActionFailure');
                const resource = yield* credentialResource;
                expect(resource.id).toBe('credentials.secret');
                const sealErr = yield* Effect.gen(
                    /** Prove the default sealer fails closed on seal. */ function* () {
                        const sealer = yield* SecretSealer;
                        return yield* sealer.seal(Redacted.make('SECRET_CANARY'), { tenant, id });
                    }
                ).pipe(Effect.provide(SecretSealerFailClosed), Effect.flip);
                expect(sealErr).toMatchObject({ _tag: 'CredentialUnavailable', reason: 'sealer-unavailable' });
                expect(JSON.stringify(sealErr)).not.toContain('SECRET_CANARY');
                const openErr = yield* Effect.gen(
                    /** Prove the default sealer fails closed on open. */ function* () {
                        const sealer = yield* SecretSealer;
                        return yield* sealer.open('sealed-blob', { tenant, id });
                    }
                ).pipe(Effect.provide(SecretSealerFailClosed), Effect.flip);
                expect(openErr).toMatchObject({ _tag: 'CredentialUnavailable', reason: 'sealer-unavailable' });
                const specs = [credentialsCreate, credentialsRevoke, credentialsDescribe];
                const inventory = yield* validateInventory(specs);
                expect(
                    inventory.map(
                        /**
                         * Extract canonical action names.
                         *
                         * @param entry - Inventory entry.
                         * @returns Canonical action identifier.
                         */
                        (entry) => entry.id
                    )
                ).toEqual(['credentials.create', 'credentials.revoke', 'credentials.describe']);
                const surface = inventory.map(
                    /**
                     * Project canonical metadata into a surface parity entry.
                     *
                     * @param entry - Inventory entry.
                     * @returns Projected surface parity record.
                     */
                    (entry) => ({
                        id: entry.id,
                        version: entry.version,
                        permission: entry.permission,
                    })
                );
                yield* validateParity(inventory, { server: surface }, ['server']);
            }
        )
);
