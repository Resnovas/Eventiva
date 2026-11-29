/**
 * @file apps/server/tests/credentials-crypto.spec.ts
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
import { inspect } from 'node:util';
import { describe, expect, it } from '@effect/vitest';
import { CredentialId, SecretSealer, credentialsCreate } from '@eventiva/contracts/credential';
import { TenantId } from '@eventiva/contracts/ids';
import { InputDigest } from '@eventiva/runtime/invocation';
import { ConfigProvider, Effect, Redacted, Schema } from 'effect';
import {
    aesGcmSecretSealer,
    aesGcmSecretSealerFromConfig,
    inputDigestFromConfig,
    keyedInputDigest,
} from '../src/credentials-crypto.ts';

const tenantA = TenantId.make('019b0000-0000-7000-8000-000000000901');
const tenantB = TenantId.make('019b0000-0000-7000-8000-000000000902');
const idA = Schema.decodeUnknownSync(CredentialId)('019b0000-0000-7000-8000-000000000910');
const idB = Schema.decodeUnknownSync(CredentialId)('019b0000-0000-7000-8000-000000000911');

describe(
    'built-in AES-256-GCM SecretSealer and keyed HMAC InputDigest',
    /** Verify envelope sealing, AAD binding, fail-closed config handling and keyed HMAC digests. */ () => {
        it.effect(
            'seals with random nonces/DEKs, enforces tenant and credential AAD, and fails closed on tampering or wrong KEK',
            /** Exercise hex and base64 KEKs, tamper cases, cross-tenant/id transplants and config failures. */ () =>
                Effect.gen(
                    /** Verify AES-256-GCM envelope sealing and fail-closed error behavior without leaking secrets. */ function* () {
                        const kekHex = randomBytes(32).toString('hex');
                        const kekB64 = Buffer.from(kekHex, 'hex').toString('base64');
                        const otherKekHex = randomBytes(32).toString('hex');
                        const canary = 'AES_GCM_ENVELOPE_CANARY_42';

                        const [first, second, openedHex, openedB64] = yield* Effect.gen(
                            /** Seal twice and open with both hex and base64 forms of the same master KEK. */ function* () {
                                const sealer = yield* SecretSealer;
                                const ct1 = yield* sealer.seal(Redacted.make(canary), { tenant: tenantA, id: idA });
                                const ct2 = yield* sealer.seal(Redacted.make(canary), { tenant: tenantA, id: idA });
                                const p1 = yield* sealer.open(ct1, { tenant: tenantA, id: idA });
                                const p2 = yield* sealer
                                    .open(ct2, { tenant: tenantA, id: idA })
                                    .pipe(Effect.provide(aesGcmSecretSealer(Redacted.make(kekB64))));
                                return [ct1, ct2, p1, p2] as const;
                            }
                        ).pipe(
                            Effect.provide(aesGcmSecretSealerFromConfig),
                            Effect.withConfigProvider(
                                ConfigProvider.fromMap(new Map([['EVENTIVA_SECRET_KEK', kekHex]]))
                            )
                        );

                        expect(first).not.toBe(second);
                        expect(first).not.toContain(canary);
                        expect(Redacted.value(openedHex)).toBe(canary);
                        expect(Redacted.value(openedB64)).toBe(canary);

                        const wrongTenant = yield* Effect.flatMap(
                            SecretSealer,
                            /** Attempt cross-tenant ciphertext transplant. */ (sealer) =>
                                sealer.open(first, { tenant: tenantB, id: idA })
                        ).pipe(Effect.provide(aesGcmSecretSealer(Redacted.make(kekHex))), Effect.flip);
                        expect(wrongTenant).toMatchObject({
                            _tag: 'CredentialUnavailable',
                            reason: 'sealer-unavailable',
                        });

                        const wrongId = yield* Effect.flatMap(
                            SecretSealer,
                            /** Attempt cross-credential-id ciphertext transplant. */ (sealer) =>
                                sealer.open(first, { tenant: tenantA, id: idB })
                        ).pipe(Effect.provide(aesGcmSecretSealer(Redacted.make(kekHex))), Effect.flip);
                        expect(wrongId).toMatchObject({ _tag: 'CredentialUnavailable', reason: 'sealer-unavailable' });

                        const wrongKek = yield* Effect.flatMap(
                            SecretSealer,
                            /** Attempt decryption with a different 32-byte KEK. */ (sealer) =>
                                sealer.open(first, { tenant: tenantA, id: idA })
                        ).pipe(Effect.provide(aesGcmSecretSealer(Redacted.make(otherKekHex))), Effect.flip);
                        expect(wrongKek).toMatchObject({ _tag: 'CredentialUnavailable', reason: 'sealer-unavailable' });

                        const parsed = JSON.parse(first) as Record<string, unknown>;
                        const shortB64 = Buffer.from('short').toString('base64url');
                        const tamperedCt = JSON.stringify({
                            ...parsed,
                            ct: Buffer.from('tampered').toString('base64url'),
                        });
                        for (const badEnvelope of [
                            tamperedCt,
                            JSON.stringify({ ...parsed, dekIv: shortB64 }),
                            JSON.stringify({ ...parsed, dekTag: shortB64 }),
                            JSON.stringify({ ...parsed, wrappedDek: shortB64 }),
                            JSON.stringify({ ...parsed, iv: shortB64 }),
                            JSON.stringify({ ...parsed, tag: shortB64 }),
                            'not-json',
                            '{}',
                        ]) {
                            const err = yield* Effect.flatMap(
                                SecretSealer,
                                /** Confirm every malformed or tampered envelope fails closed. */ (sealer) =>
                                    sealer.open(badEnvelope, { tenant: tenantA, id: idA })
                            ).pipe(Effect.provide(aesGcmSecretSealer(Redacted.make(kekHex))), Effect.flip);
                            expect(err).toMatchObject({ _tag: 'CredentialUnavailable', reason: 'sealer-unavailable' });
                            expect(inspect(err)).not.toContain(canary);
                            expect(inspect(err)).not.toContain(kekHex);
                        }

                        const missingKek = yield* Effect.flatMap(
                            SecretSealer,
                            /** Confirm absent EVENTIVA_SECRET_KEK fails closed. */ (sealer) =>
                                sealer.seal(Redacted.make(canary), { tenant: tenantA, id: idA })
                        ).pipe(
                            Effect.provide(aesGcmSecretSealerFromConfig),
                            Effect.withConfigProvider(ConfigProvider.fromMap(new Map())),
                            Effect.flip
                        );
                        expect(missingKek).toMatchObject({
                            _tag: 'CredentialUnavailable',
                            reason: 'sealer-unavailable',
                        });

                        const badKekCanary = 'BAD_KEK_CANARY_NOT_32_BYTES';
                        const badKek = yield* Effect.flatMap(
                            SecretSealer,
                            /** Confirm malformed KEK fails closed without echoing the invalid key text. */ (sealer) =>
                                sealer.seal(Redacted.make(canary), { tenant: tenantA, id: idA })
                        ).pipe(
                            Effect.provide(aesGcmSecretSealerFromConfig),
                            Effect.withConfigProvider(
                                ConfigProvider.fromMap(new Map([['EVENTIVA_SECRET_KEK', badKekCanary]]))
                            ),
                            Effect.flip
                        );
                        expect(badKek).toMatchObject({ _tag: 'CredentialUnavailable', reason: 'sealer-unavailable' });
                        expect(JSON.stringify(badKek)).not.toContain(badKekCanary);
                        expect(inspect(badKek)).not.toContain(badKekCanary);
                    }
                )
        );

        it.effect(
            'computes keyed HMAC-SHA256 for credentials.create and standard SHA-256 for other actions',
            /** Verify key sensitivity, determinism, SHA-256 non-equality and fail-closed config handling. */ () =>
                Effect.gen(
                    /** Compare digests across keys, actions and missing config. */ function* () {
                        const keyA = randomBytes(32).toString('hex');
                        const keyB = randomBytes(32).toString('hex');
                        const payload = '{"id":"1","secret":"CANARY_SECRET"}';
                        const unkeyedSha = createHash('sha256').update(payload, 'utf8').digest('hex');

                        const [hmacA1, hmacA2, otherHash] = yield* Effect.gen(
                            /** Compute digests for credentials.create twice and for a non-secret action. */ function* () {
                                const digest = yield* InputDigest;
                                const d1 = yield* digest.digest(payload, credentialsCreate.name);
                                const d2 = yield* digest.digest(payload, credentialsCreate.name);
                                const dOther = yield* digest.digest(payload, 'settings.set');
                                return [d1, d2, dOther] as const;
                            }
                        ).pipe(
                            Effect.provide(inputDigestFromConfig),
                            Effect.withConfigProvider(
                                ConfigProvider.fromMap(new Map([['EVENTIVA_INPUT_DIGEST_KEY', keyA]]))
                            )
                        );

                        const hmacB = yield* Effect.flatMap(
                            InputDigest,
                            /** Compute credentials.create digest under a distinct server HMAC key. */ (digest) =>
                                digest.digest(payload, credentialsCreate.name)
                        ).pipe(Effect.provide(keyedInputDigest(Redacted.make(keyB))));

                        expect(hmacA1).toBe(hmacA2);
                        expect(hmacA1.startsWith('hmac-sha256:v1:')).toBe(true);
                        expect(hmacA1).not.toContain(unkeyedSha);
                        expect(hmacA1).not.toBe(hmacB);
                        expect(otherHash).toBe(unkeyedSha);

                        const missingKey = yield* Effect.flatMap(
                            InputDigest,
                            /** Confirm missing EVENTIVA_INPUT_DIGEST_KEY fails closed. */ (digest) =>
                                digest.digest(payload, credentialsCreate.name)
                        ).pipe(
                            Effect.provide(inputDigestFromConfig),
                            Effect.withConfigProvider(ConfigProvider.fromMap(new Map())),
                            Effect.flip
                        );
                        expect(missingKey).toMatchObject({
                            _tag: 'CredentialUnavailable',
                            reason: 'sealer-unavailable',
                        });
                    }
                )
        );
    }
);
