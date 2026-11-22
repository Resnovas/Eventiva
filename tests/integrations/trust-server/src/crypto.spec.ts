/**
 * @file tests/integrations/trust-server/src/crypto.spec.ts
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

import { describe, expect, it } from '@effect/vitest';
import {
    BrokerGate,
    IdentityGate,
    ResourceGate,
    type TrustEvidence,
    TrustFailure,
    TrustReplay,
    type TrustRequest,
    WorkloadGate,
} from '@eventiva/contracts/trust';
import {
    CryptoFailure,
    CryptoUnavailable,
    type DirectoryKey,
    type EncryptedRecord,
    KeyManagement,
    type KeyPurpose,
    type RecordBinding,
    type SignedRequest,
    type SignedRequestClaims,
    SigningKeys,
    TrustDirectory,
    trustPolicyAt,
} from '@eventiva/contracts/trust-profile';
import {
    openRecord,
    payloadDigest,
    sealRecord,
    signEvidence,
    signRequest,
    signedEvidenceGate,
    verifyRequest,
} from '@eventiva/integrations.trust.server/crypto';
import { trustPreflight } from '@eventiva/runtime/trust';
import { Effect, Layer } from 'effect';
import {
    type KeyObject,
    createCipheriv,
    createDecipheriv,
    generateKeyPairSync,
    randomBytes,
    sign as edSign,
} from 'node:crypto';

/**
 * Build a deterministic UUIDv7-shaped fixture identifier from a small sequence number.
 *
 * @param n - Sequence number formatted into the trailing 12-digit node field.
 * @returns Deterministic UUID string distinct for each fixture index.
 */
const uuid = (n: number): string => `019b0000-0000-7000-8000-${n.toString().padStart(12, '0')}`;
const NOW = 1_800_000_000_000;

/**
 * FIXTURE KMS ONLY: AES-256-GCM key wrap with the encryption context as additional authenticated data.
 *
 * @param keks - Map from `<kek>:<kekVersion>` keys to 256-bit wrapping key buffers.
 * @returns In-memory `KeyManagement` service implementation backed by the supplied KEKs.
 */
const fixtureKms = (keks: ReadonlyMap<string, Buffer>) =>
    KeyManagement.of({
        /**
         * Generate and wrap a random 256-bit DEK under the named KEK version and encryption context.
         *
         * @param kek - Reference identifying the KEK name and version to wrap under.
         * @param context - Canonical binding context authenticated as AES-GCM additional data.
         * @returns Effect yielding plaintext and wrapped DEK bytes, or failing with `CryptoFailure` (`unavailable`) when the KEK version is unknown.
         */
        generateDataKey: (kek, context) =>
            Effect.gen(
                /** Wrap a fresh random DEK, failing unavailable for unknown KEK versions. */ function* () {
                    // Bind wrapped key material to the supplied context so record substitution fails even under the same KEK.
                    const wrapping = keks.get(`${kek.kek}:${kek.kekVersion}`);
                    if (wrapping === undefined) return yield* Effect.fail(new CryptoFailure({ reason: 'unavailable' }));
                    const dek = randomBytes(32);
                    const iv = randomBytes(12);
                    const cipher = createCipheriv('aes-256-gcm', wrapping, iv).setAAD(Buffer.from(context));
                    const wrapped = Buffer.concat([iv, cipher.update(dek), cipher.final(), cipher.getAuthTag()]);
                    return { plaintext: new Uint8Array(dek), wrapped: new Uint8Array(wrapped) };
                }
            ),
        /**
         * Unwrap a previously wrapped DEK only when the KEK version and encryption context match.
         *
         * @param kek - Reference identifying the KEK name and version used to wrap the key.
         * @param wrapped - Concatenated 12-byte IV, wrapped DEK ciphertext and 16-byte authentication tag.
         * @param context - Canonical binding context verified as AES-GCM additional data.
         * @returns Effect yielding the plaintext DEK bytes, or failing with `CryptoFailure` (`decrypt`) on any lookup or authentication mismatch.
         */
        unwrapDataKey: (kek, wrapped, context) =>
            Effect.try({
                /**
                 * Decrypt the wrapped DEK using its embedded IV and authentication tag, throwing on any KEK or context mismatch.
                 *
                 * @returns Plaintext 32-byte DEK recovered from the authenticated ciphertext.
                 */
                try: () => {
                    // Authenticate the context and retained tag before returning plaintext DEK bytes to the caller.
                    const wrapping = keks.get(`${kek.kek}:${kek.kekVersion}`);
                    if (wrapping === undefined) throw new Error('unknown');
                    const raw = Buffer.from(wrapped);
                    const decipher = createDecipheriv('aes-256-gcm', wrapping, raw.subarray(0, 12)).setAAD(
                        Buffer.from(context)
                    );
                    decipher.setAuthTag(raw.subarray(raw.length - 16));
                    return new Uint8Array(
                        Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()])
                    );
                },
                /**
                 * Collapse every fixture unwrap error into a uniform decryption failure.
                 *
                 * @returns `CryptoFailure` tagged with reason `decrypt`.
                 */
                catch: () => new CryptoFailure({ reason: 'decrypt' }),
            }),
    });

/** Fixture Ed25519 key: the private key for the signer and its public directory entry. */
interface FixtureKey {
    readonly id: string;
    readonly privateKey: KeyObject;
    readonly entry: DirectoryKey;
}
/**
 * Generate an Ed25519 signing key pair together with its public trust-directory entry.
 *
 * @param n - Sequence number used to derive the deterministic key identifier.
 * @param service - Service name recorded as the owner of the directory entry.
 * @param purpose - Permitted cryptographic purpose advertised in the directory entry.
 * @param overrides - Optional directory metadata fields merged over the active defaults.
 * @returns Fixture bundle containing the key id, private `KeyObject` and public `DirectoryKey` entry.
 */
const edKey = (n: number, service: string, purpose: KeyPurpose, overrides: Partial<DirectoryKey> = {}): FixtureKey => {
    // Override directory metadata without replacing signing material so tests can isolate revocation, purpose and validity checks.
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const x = publicKey.export({ format: 'jwk' }).x ?? '';
    return {
        id: uuid(n),
        privateKey,
        entry: {
            keyId: uuid(n),
            keyVersion: 1,
            service,
            purpose,
            publicKey: x,
            notBefore: NOW - 86_400_000,
            notAfter: NOW + 86_400_000,
            revoked: false,
            ...overrides,
        },
    };
};

/**
 * Compose fixture `KeyManagement`, `SigningKeys` and `TrustDirectory` layers over the supplied key material.
 *
 * @param keys - Ed25519 fixture keys exposed for both signing and trust-directory lookup.
 * @param keks - Wrapping keys made available to the fixture KMS, defaulting to KEK 50 version 1.
 * @returns Merged Effect layer providing KMS, signing and trust-directory services.
 */
const layer = (keys: ReadonlyArray<FixtureKey>, keks = new Map([[`${uuid(50)}:1`, randomBytes(32)]])) =>
    Layer.mergeAll(
        Layer.succeed(KeyManagement, fixtureKms(keks)),
        Layer.succeed(SigningKeys, {
            /**
             * Produce an Ed25519 signature using the fixture private key matching `keyId`.
             *
             * @param keyId - Identifier of the fixture signing key to use.
             * @param _version - Requested key version, unused because fixture keys are uniquely keyed by id.
             * @param message - Raw bytes to sign with Ed25519.
             * @returns Effect yielding the 64-byte Ed25519 signature bytes.
             */
            sign: (keyId, _version, message) =>
                Effect.sync(
                    /**
                     * Look up the fixture private key and sign the message, throwing a defect if the key is missing.
                     *
                     * @returns Raw 64-byte Ed25519 signature buffer.
                     */
                    () => {
                        // An unknown fixture signer must fail loudly rather than accidentally sign with another service's key.
                        const key = keys.find(
                            /**
                             * Match a fixture signing key against the requested identifier.
                             *
                             * @param k - Candidate fixture key entry from the registered list.
                             * @returns True when the candidate key's identifier equals `keyId`.
                             */
                            (k) => k.id === keyId
                        );
                        if (key === undefined) throw new Error('missing fixture key');
                        return new Uint8Array(edSign(null, message, key.privateKey));
                    }
                ),
        }),
        Layer.succeed(TrustDirectory, {
            /**
             * Look up a trust-directory entry matching an exact key identifier and version.
             *
             * @param keyId - Public key identifier requested by the verifier.
             * @param version - Exact key version number required for lookup.
             * @returns Effect yielding the matching `DirectoryKey`, or failing with `CryptoFailure` (`unavailable`).
             */
            key: (keyId, version) => {
                // Key version participates in lookup so stale-version tests cannot borrow the current public key.
                const key = keys.find(
                    /**
                     * Check whether a fixture key entry matches both identifier and version.
                     *
                     * @param k - Candidate fixture key entry from the registered directory.
                     * @returns True when both `keyId` and `keyVersion` match the lookup request.
                     */
                    (k) => k.entry.keyId === keyId && k.entry.keyVersion === version
                );
                return key ? Effect.succeed(key.entry) : Effect.fail(new CryptoFailure({ reason: 'unavailable' }));
            },
        })
    );

const binding: RecordBinding = {
    tenant: uuid(1) as RecordBinding['tenant'],
    resource: 'marketplace.quote',
    recordId: uuid(2),
    recordVersion: 3,
    profile: 'restricted',
};
const kek = { kek: uuid(50), kekVersion: 1 };
const secret = new TextEncoder().encode('Quote total 12,345.00 GBP for line A');

describe('AES-256-GCM envelope', /** Group the AES-256-GCM envelope cases. */ () => {
    it.effect(
        'round-trips with a unique DEK and IV per seal and no plaintext in the envelope',
        /**
         * Verify that sealing twice produces distinct DEKs, IVs and ciphertexts while decrypting back to the original plaintext.
         *
         * @returns Effect executing the envelope round-trip and uniqueness assertions.
         */
        () =>
            Effect.gen(
                /** Compare repeated seals and independent plaintext read-back under the same binding. */ function* () {
                    // Identical plaintext must still use fresh DEK/IV material; read-back also rules out meaningless random envelopes.
                    const a = yield* sealRecord(binding, kek, secret);
                    const b = yield* sealRecord(binding, kek, secret);
                    expect(a.dek).not.toBe(b.dek);
                    expect(a.iv).not.toBe(b.iv);
                    expect(a.ciphertext).not.toBe(b.ciphertext);
                    expect(JSON.stringify(a)).not.toContain('12,345');
                    expect(Buffer.from(a.ciphertext, 'base64url').length).toBe(secret.length);
                    expect(new TextDecoder().decode(yield* openRecord(a))).toBe('Quote total 12,345.00 GBP for line A');
                }
            ).pipe(Effect.provide(layer([])))
    );

    /** Each mutation moves the envelope to another record, version, tenant or alters authenticated bytes. */
    const tamper: ReadonlyArray<
        [string, /** Mutation applied to a sealed envelope before reopening. */ (r: EncryptedRecord) => EncryptedRecord]
    > = [
        [
            'tenant',
            /**
             * Reassign the envelope binding to a different tenant identifier.
             *
             * @param r - Genuine sealed envelope to mutate before reopening.
             * @returns Copy of the envelope whose binding points at tenant 9.
             */
            (r) => ({
                ...r,
                binding: { ...r.binding, tenant: uuid(9) as RecordBinding['tenant'] },
            }),
        ],
        [
            'record version',
            /**
             * Bump the envelope binding to claim a newer record version.
             *
             * @param r - Genuine sealed envelope to mutate before reopening.
             * @returns Copy of the envelope with `recordVersion` incremented to 4.
             */
            (r) => ({ ...r, binding: { ...r.binding, recordVersion: 4 } }),
        ],
        [
            'profile downgrade',
            /**
             * Downgrade the envelope's classification profile from restricted to sensitive.
             *
             * @param r - Genuine sealed envelope to mutate before reopening.
             * @returns Copy of the envelope carrying the downgraded `sensitive` profile.
             */
            (r) => ({ ...r, binding: { ...r.binding, profile: 'sensitive' } }),
        ],
        [
            'dek id',
            /**
             * Repoint the envelope metadata to a different DEK identifier.
             *
             * @param r - Genuine sealed envelope to mutate before reopening.
             * @returns Copy of the envelope referencing DEK 8 instead of the original DEK.
             */
            (r) => ({ ...r, dek: uuid(8) }),
        ],
        [
            'ciphertext',
            /**
             * Flip the lowest bit of the first ciphertext byte while keeping valid base64url encoding.
             *
             * @param r - Genuine sealed envelope to mutate before reopening.
             * @returns Copy of the envelope with a single bit inverted in its ciphertext.
             */
            (r) => {
                // Preserve valid encoding and length so authentication, not schema rejection, detects the mutation.
                const c = Buffer.from(r.ciphertext, 'base64url');
                c[0] = (c[0] ?? 0) ^ 1;
                return { ...r, ciphertext: c.toString('base64url') };
            },
        ],
        [
            'tag',
            /**
             * Replace the AES-GCM authentication tag with 16 zero bytes.
             *
             * @param r - Genuine sealed envelope to mutate before reopening.
             * @returns Copy of the envelope carrying a zeroed authentication tag.
             */
            (r) => ({ ...r, tag: Buffer.alloc(16).toString('base64url') }),
        ],
        [
            'iv',
            /**
             * Replace the 12-byte AES-GCM initialization vector with zero bytes.
             *
             * @param r - Genuine sealed envelope to mutate before reopening.
             * @returns Copy of the envelope carrying a zeroed initialization vector.
             */
            (r) => ({ ...r, iv: Buffer.alloc(12).toString('base64url') }),
        ],
    ];
    it.effect.each(tamper)(
        'refuses a changed %s with decrypt',
        /**
         * Seal a genuine record, apply one tamper mutation and require a `decrypt` failure on reopen.
         *
         * @param root0 - Parameterized tamper test case tuple.
         * @param root0."0" - Human-readable label identifying the mutated envelope field.
         * @param root0."1" - Mutation callback transforming the sealed envelope before reopening.
         * @returns Effect asserting that opening the mutated envelope fails with `CryptoFailure` (`decrypt`).
         */
        ([, change]) =>
            Effect.gen(
                /** Mutate a genuine seal once and require the bounded decrypt failure. */ function* () {
                    // Sealing first makes each mutation a tamper test against valid cryptographic state, not arbitrary invalid input.
                    const sealed = yield* sealRecord(binding, kek, secret);
                    const failure = yield* Effect.flip(openRecord(change(sealed)));
                    expect(failure).toEqual(new CryptoFailure({ reason: 'decrypt' }));
                }
            ).pipe(Effect.provide(layer([])))
    );

    it.effect(
        'swapping the DEK of another record fails even within the same tenant and KEK',
        /**
         * Verify that transplanting a wrapped DEK from another record fails decryption even under the same tenant and KEK.
         *
         * @returns Effect executing the cross-record DEK swap assertion.
         */
        () =>
            Effect.gen(
                /** Isolate record binding by swapping wrapped DEKs under a shared tenant and KEK. */ function* () {
                    // Only record identity changes, so tenant or KEK separation cannot explain the required rejection.
                    const a = yield* sealRecord(binding, kek, secret);
                    const b = yield* sealRecord({ ...binding, recordId: uuid(3) }, kek, secret);
                    const failure = yield* Effect.flip(openRecord({ ...a, wrappedDek: b.wrappedDek }));
                    expect(failure.reason).toBe('decrypt');
                }
            ).pipe(Effect.provide(layer([])))
    );

    it.effect(
        'refuses vault bindings, malformed envelopes and unprovisioned KMS',
        /**
         * Verify runtime rejection of vault-profile bindings, malformed IVs and an unprovisioned KMS layer.
         *
         * @returns Effect asserting `invalid` and `unavailable` failure reasons across boundary cases.
         */
        () =>
            Effect.gen(
                /** Run the scenario steps in order inside the provided layer. */ function* () {
                    // Types already exclude vault; the cast simulates an untyped caller to prove the runtime refusal.
                    const vault = { ...binding, profile: 'vault' } as unknown as RecordBinding;
                    expect((yield* Effect.flip(sealRecord(vault, kek, secret))).reason).toBe('invalid');
                    const sealed = yield* sealRecord(binding, kek, secret);
                    expect((yield* Effect.flip(openRecord({ ...sealed, iv: 'AAAA' }))).reason).toBe('invalid');
                    expect(
                        (yield* Effect.flip(sealRecord(binding, kek, secret).pipe(Effect.provide(CryptoUnavailable))))
                            .reason
                    ).toBe('unavailable');
                    expect(
                        (yield* Effect.flip(openRecord(sealed).pipe(Effect.provide(CryptoUnavailable)))).reason
                    ).toBe('unavailable');
                }
            ).pipe(Effect.provide(layer([])))
    );

    it.effect(
        'refuses a KMS that returns a wrong-sized data key',
        /**
         * Verify that a KMS returning a 128-bit DEK is rejected on both sealing and reopening.
         *
         * @returns Effect asserting `invalid` on seal and `decrypt` on open with short data keys.
         */
        () =>
            Effect.gen(
                /** Probe wrong key sizes separately on seal and on opening an otherwise valid envelope. */ function* () {
                    // Build the read control with a correct KMS; a bad initial seal must not conceal missing unwrap validation.
                    const short = Layer.succeed(KeyManagement, {
                        /**
                         * Return an undersized 128-bit plaintext DEK where the AES-256-GCM profile requires 256 bits.
                         *
                         * @returns Effect succeeding with a 16-byte plaintext key and 1-byte wrapped stub.
                         */
                        generateDataKey: () =>
                            Effect.succeed({ plaintext: new Uint8Array(16), wrapped: new Uint8Array(1) }),
                        /**
                         * Return an undersized 128-bit unwrapped DEK where the AES-256-GCM profile requires 256 bits.
                         *
                         * @returns Effect succeeding with a 16-byte plaintext key buffer.
                         */
                        unwrapDataKey: () => Effect.succeed(new Uint8Array(16)),
                    });
                    expect(
                        (yield* Effect.flip(sealRecord(binding, kek, secret).pipe(Effect.provide(short)))).reason
                    ).toBe('invalid');
                    const sealed = yield* sealRecord(binding, kek, secret).pipe(Effect.provide(layer([])));
                    expect((yield* Effect.flip(openRecord(sealed).pipe(Effect.provide(short)))).reason).toBe('decrypt');
                }
            )
    );
});

describe('Ed25519 M2 signed requests', /** Group the Ed25519 M2 signed requests cases. */ () => {
    const sender = edKey(20, 'tenant.gateway', 'request');
    const other = edKey(21, 'other.gateway', 'request');
    const revoked = edKey(22, 'tenant.gateway', 'request', { revoked: true });
    const evidenceKey = edKey(23, 'tenant.gateway', 'evidence-identity');
    const future = edKey(24, 'tenant.gateway', 'request', { notBefore: NOW + 1 });
    const payload = new TextEncoder().encode('{"enc":"sealed rfp"}');
    /**
     * Build baseline M2 signed-request claims attributed to `key` and issued at `NOW`.
     *
     * @param key - Fixture signing key whose identifier populates `keyId`.
     * @param overrides - Optional claim overrides applied on top of the valid request defaults.
     * @returns Complete `SignedRequestClaims` payload ready for signing.
     */
    const claims = (key: FixtureKey, overrides: Partial<SignedRequestClaims> = {}): SignedRequestClaims => ({
        version: 'eventiva.m2.v1',
        alg: 'Ed25519',
        keyId: key.id,
        keyVersion: 1,
        sender: 'tenant.gateway',
        audience: 'marketplace.cell',
        tenant: uuid(1) as SignedRequestClaims['tenant'],
        scope: uuid(30),
        action: 'rfp.send',
        idempotencyKey: uuid(31),
        nonce: uuid(32),
        issuedAt: NOW,
        expiresAt: NOW + 300_000,
        payloadDigest: payloadDigest(payload),
        ...overrides,
    });
    const keys = layer([sender, other, revoked, evidenceKey, future]);
    const expected = { audience: 'marketplace.cell', now: NOW + 1_000 };

    it.effect(
        'accepts an exact signed request and returns its claims',
        /**
         * Verify that a properly signed M2 request yields a 64-byte signature and verifies back to its exact claims.
         *
         * @returns Effect executing the valid signed-request round-trip assertions.
         */
        () =>
            Effect.gen(
                /** Check Ed25519 signature size and exact claims returned by request authentication. */ function* () {
                    // Exact claim equality ensures successful verification does not rewrite the signed authorization context.
                    const signed = yield* signRequest(claims(sender));
                    expect(Buffer.from(signed.signature, 'base64url').length).toBe(64);
                    expect(yield* verifyRequest(signed, payload, expected)).toEqual(claims(sender));
                }
            ).pipe(Effect.provide(keys))
    );

    /** One request mutation: who signs, what is claimed, what is checked and what is altered after signing. */
    interface Case {
        readonly key?: FixtureKey;
        readonly claims?: Partial<SignedRequestClaims>;
        readonly expected?: Partial<typeof expected>;
        readonly body?: Uint8Array;
        readonly after?: 'action' | 'foreign-signature' | 'key-version' | 'malformed';
    }
    /** Each case breaks exactly one binding and names the reason the verifier must report. */
    const cases: ReadonlyArray<[string, CryptoFailure['reason'], Case]> = [
        ['altered action after signing', 'signature', { after: 'action' }],
        ['signature from another service key', 'signature', { after: 'foreign-signature' }],
        ['wrong audience', 'binding', { expected: { audience: 'x.y' } }],
        ['changed payload', 'binding', { body: new TextEncoder().encode('{}') }],
        ['expired', 'stale', { expected: { now: NOW + 330_000 } }],
        ['lifetime above five minutes', 'stale', { claims: { expiresAt: NOW + 300_001 } }],
        ['issued beyond clock skew', 'stale', { claims: { issuedAt: NOW + 40_000, expiresAt: NOW + 100_000 } }],
        ['revoked key', 'revoked', { key: revoked }],
        ['key owned by another service', 'binding', { key: other }],
        ['evidence key used for a request', 'binding', { key: evidenceKey }],
        ['issued before the key was valid', 'stale', { key: future }],
        ['unknown key version', 'unavailable', { after: 'key-version' }],
        ['malformed envelope', 'invalid', { after: 'malformed' }],
    ];
    it.effect.each(cases)(
        'refuses %s with %s',
        /**
         * Sign a request according to the test case, apply any post-signing tamper and assert the exact refusal reason.
         *
         * @param root0 - Parameterized signed-request refusal case tuple.
         * @param root0."0" - Human-readable description of the broken binding or constraint.
         * @param root0."1" - Expected `CryptoFailure` reason reported by `verifyRequest`.
         * @param root0."2" - Case configuration specifying signer, claim overrides, verification expectations and post-signing tamper.
         * @returns Effect asserting that verification fails with the expected `CryptoFailure`.
         */
        ([, reason, c]) =>
            Effect.gen(
                /** Build the presented request, then verify it against the case's expectations. */ function* () {
                    const signed = yield* signRequest(claims(c.key ?? sender, c.claims));
                    const foreign = yield* signRequest(claims(other, { sender: 'other.gateway' }));
                    // Post-signing changes model an attacker who can edit bytes but not re-sign them.
                    const presented: unknown =
                        c.after === 'action'
                            ? { ...signed, claims: { ...signed.claims, action: 'rfp.cancel' } }
                            : c.after === 'foreign-signature'
                              ? { ...signed, signature: foreign.signature }
                              : c.after === 'key-version'
                                ? { ...signed, claims: { ...signed.claims, keyVersion: 2 } }
                                : c.after === 'malformed'
                                  ? { claims: {} }
                                  : signed;
                    const failure = yield* Effect.flip(
                        verifyRequest(presented as SignedRequest, c.body ?? payload, { ...expected, ...c.expected })
                    );
                    expect(failure).toEqual(new CryptoFailure({ reason }));
                }
            ).pipe(Effect.provide(keys))
    );
});

describe('signed evidence gates with trustPreflight', /** Register independent gate-signature checks composed with metadata-only trust preflight. */ () => {
    // Distinct service keys make a valid signature from the wrong gate distinguishable from approved evidence.
    const gates = ['identity', 'resource', 'workload', 'broker'] as const;
    const verifiers = gates.map(
        /**
         * Provision an isolated Ed25519 verifier identity and evidence key for one trust gate.
         *
         * @param gate - Name of the trust gate receiving a dedicated verifier key.
         * @param i - Zero-based gate index offset from key sequence 40.
         * @returns Fixture Ed25519 key pair scoped to `verifier.<gate>` and `evidence-<gate>`.
         */
        (gate, i) => edKey(40 + i, `verifier.${gate}`, `evidence-${gate}`)
    );
    const request: TrustRequest = {
        scope: {
            tenant: uuid(1) as TrustRequest['scope']['tenant'],
            subject: uuid(2) as TrustRequest['scope']['subject'],
            audience: 'marketplace.cell',
            resource: 'marketplace.quote',
            resourceId: uuid(3),
            purpose: 'quote.compare',
            profile: 'restricted',
            operation: 'server-decrypt',
        },
        nonce: uuid(4),
        keys: {
            root: uuid(5),
            signingAuthority: uuid(6),
            encryptionAuthority: uuid(7),
            kek: uuid(50),
            kekVersion: 1,
            dek: uuid(51),
            dekVersion: 1,
        },
    };
    const policy = trustPolicyAt(NOW, 'A4');
    /**
     * Construct A4 trust evidence for a single gate issued `age` milliseconds before `NOW`.
     *
     * @param gate - Trust gate that the generated evidence attests to.
     * @param age - Elapsed milliseconds since issuance and revocation check relative to `NOW`.
     * @returns Unsigned `TrustEvidence` payload bound to the fixture request.
     */
    const evidence = (gate: TrustEvidence['gate'], age = 1_000): TrustEvidence => ({
        gate,
        request,
        reference: uuid(60 + gates.indexOf(gate)),
        issuedAt: NOW - age,
        expiresAt: NOW + 60_000,
        revocationCheckedAt: NOW - age,
        assurance: 'A4',
    });
    /** Fake remote verifier returning signed evidence for one gate. */
    type Remote = (gate: TrustEvidence['gate']) => Effect.Effect<unknown, never, SigningKeys>;
    /**
     * Assemble the four signed evidence gate layers from a fake remote verifier alongside a single-use replay fixture.
     *
     * @param remote - Fake remote verifier callback producing signed evidence for each gate.
     * @returns Effect yielding a merged layer supplying all four trust gates and `TrustReplay`.
     */
    const compose = (remote: Remote) =>
        Effect.gen(
            /** Build the four signed gate layers plus a replay fixture. */ function* () {
                // Capture signing dependencies while retaining each gate's expected service identity in its verification port.
                const signing = yield* SigningKeys;
                const ports = yield* Effect.all(
                    gates.map(
                        /**
                         * Build a verified evidence gate port bound to its expected verifier service identity.
                         *
                         * @param gate - Trust gate name whose verifier port is constructed.
                         * @returns Effect yielding the gate verification port backed by `remote`.
                         */
                        (gate) =>
                            signedEvidenceGate(
                                gate,
                                `verifier.${gate}`,
                                /**
                                 * Invoke the fake remote verifier for this gate using the captured fixture signing keys.
                                 *
                                 * @returns Effect yielding the signed evidence payload returned by the fake remote verifier.
                                 */
                                () => remote(gate).pipe(Effect.provideService(SigningKeys, signing)) as never
                            )
                    )
                );
                const [identity, resource, workload, broker] = ports as [never, never, never, never];
                return Layer.mergeAll(
                    Layer.succeed(IdentityGate, identity),
                    Layer.succeed(ResourceGate, resource),
                    Layer.succeed(WorkloadGate, workload),
                    Layer.succeed(BrokerGate, broker),
                    Layer.succeed(TrustReplay, {
                        /**
                         * Accept the request nonce and return a fixed audit token because replay persistence is tested separately.
                         *
                         * @returns Effect succeeding with deterministic replay audit token UUID 70.
                         */
                        consume: () => Effect.succeed(uuid(70)),
                    })
                );
            }
        );
    /**
     * Sign fresh or backdated trust evidence for `gate` using the verifier key belonging to `signer`.
     *
     * @param gate - Trust gate named in the evidence payload.
     * @param signer - Gate whose verifier key signs the payload, defaulting to `gate`.
     * @param age - Optional evidence age in milliseconds before `NOW`.
     * @returns Effect yielding the signed evidence envelope, dying on unexpected signing failures.
     */
    const signed = (gate: TrustEvidence['gate'], signer = gate, age?: number) =>
        signEvidence(evidence(gate, age), verifiers[gates.indexOf(signer)]!.id, 1).pipe(Effect.orDie);
    const keys = layer(verifiers);

    it.effect(
        'accepts four independently signed, fresh A4 gates as metadata preflight only',
        /**
         * Verify that four independently signed fresh A4 gates pass metadata preflight while keeping key release denied.
         *
         * @returns Effect asserting preflight audit recording and denied release outcome.
         */
        () =>
            Effect.gen(
                /** Require independently valid evidence without turning metadata preflight into decryption authorization. */ function* () {
                    // All four gates may pass while release remains denied; authentication alone grants no key custody.
                    const ports = yield* compose(
                        /**
                         * Return evidence for each gate signed by that gate's own verifier key.
                         *
                         * @param gate - Trust gate requesting signed evidence.
                         * @returns Effect yielding valid signed evidence for `gate`.
                         */
                        (gate) => signed(gate)
                    );
                    const result = yield* trustPreflight(request, policy).pipe(Effect.provide(ports));
                    expect(result.release).toBe('denied');
                    expect(result.audit.identity).toBe(uuid(60));
                }
            ).pipe(Effect.provide(keys))
    );

    it.effect(
        'refuses evidence signed by another gate service, tampered evidence and stale broker evidence',
        /**
         * Verify that `trustPreflight` rejects cross-gate signatures, post-signing tampering, stale broker evidence and relabelled gate evidence.
         *
         * @returns Effect executing the four gate-verification refusal scenarios.
         */
        () =>
            Effect.gen(
                /** Run the scenario steps in order inside the provided layer. */ function* () {
                    const crossGate = yield* compose(
                        /**
                         * Supply identity evidence signed by the workload verifier while leaving the other gates valid.
                         *
                         * @param gate - Trust gate requesting signed evidence.
                         * @returns Effect yielding cross-signed evidence for `identity` or valid evidence for other gates.
                         */
                        (gate) => (gate === 'identity' ? signed('identity', 'workload') : signed(gate))
                    );
                    expect(yield* Effect.flip(trustPreflight(request, policy).pipe(Effect.provide(crossGate)))).toEqual(
                        new TrustFailure({ gate: 'identity', reason: 'binding' })
                    );
                    const tampered = yield* compose(
                        /**
                         * Supply workload evidence modified after signing while leaving the other gates valid.
                         *
                         * @param gate - Trust gate requesting signed evidence.
                         * @returns Effect yielding tampered evidence for `workload` or valid evidence for other gates.
                         */
                        (gate) =>
                            gate === 'workload'
                                ? signed('workload').pipe(
                                      Effect.map(
                                          /**
                                           * Mutate the signed workload envelope's assurance level to `A5` without re-signing.
                                           *
                                           * @param s - Valid signed workload evidence envelope produced by `signEvidence`.
                                           * @returns Tampered envelope carrying an unsigned `A5` assurance claim.
                                           */
                                          (s) => ({
                                              ...s,
                                              evidence: { ...s.evidence, assurance: 'A5' },
                                          })
                                      )
                                  )
                                : signed(gate)
                    );
                    expect(yield* Effect.flip(trustPreflight(request, policy).pipe(Effect.provide(tampered)))).toEqual(
                        new TrustFailure({ gate: 'workload', reason: 'invalid' })
                    );
                    // Broker evidence may be at most 60 seconds old under eventiva.trust.v1.
                    const stale = yield* compose(
                        /**
                         * Supply broker evidence aged 61 seconds past the 60-second limit while leaving other gates fresh.
                         *
                         * @param gate - Trust gate requesting signed evidence.
                         * @returns Effect yielding stale evidence for `broker` or fresh evidence for other gates.
                         */
                        (gate) => (gate === 'broker' ? signed('broker', 'broker', 61_000) : signed(gate))
                    );
                    expect(yield* Effect.flip(trustPreflight(request, policy).pipe(Effect.provide(stale)))).toEqual(
                        new TrustFailure({ gate: 'broker', reason: 'stale' })
                    );
                    const relabelled = yield* compose(
                        /**
                         * Hand validly signed identity evidence to the resource gate while leaving the other gates unchanged.
                         *
                         * @param gate - Trust gate requesting signed evidence.
                         * @returns Effect yielding identity evidence for `resource` or matching evidence for other gates.
                         */
                        (gate) => (gate === 'resource' ? signed('identity', 'identity') : signed(gate))
                    );
                    expect(
                        yield* Effect.flip(trustPreflight(request, policy).pipe(Effect.provide(relabelled)))
                    ).toEqual(new TrustFailure({ gate: 'resource', reason: 'binding' }));
                }
            ).pipe(Effect.provide(keys))
    );
});
