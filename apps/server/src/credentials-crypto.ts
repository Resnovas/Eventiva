/**
 * @file apps/server/src/credentials-crypto.ts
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

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import {
    CredentialUnavailable,
    SecretSealer,
    type SecretSealContext,
    credentialsCreate,
} from '@eventiva/contracts/credential';
import { InputDigest } from '@eventiva/runtime/invocation';
import { Config, Effect, Layer, Redacted, Schema } from 'effect';

const Base64Url = Schema.String.pipe(Schema.pattern(/^[A-Za-z0-9_-]+$/), Schema.minLength(1), Schema.maxLength(32768));

const SealedEnvelope = Schema.Struct({
    v: Schema.Literal(1),
    dekIv: Base64Url,
    dekTag: Base64Url,
    wrappedDek: Base64Url,
    iv: Base64Url,
    tag: Base64Url,
    ct: Schema.String.pipe(Schema.pattern(/^[A-Za-z0-9_-]*$/), Schema.maxLength(32768)),
});

const SealedEnvelopeJson = Schema.parseJson(SealedEnvelope);

const Hex32Bytes = /^[0-9a-fA-F]{64}$/;
const Base64Key = /^[A-Za-z0-9+/_-]+={0,2}$/;

/**
 * Decode a 32-byte symmetric key from 64-character hex or standard/URL-safe base64 without retaining key text in errors.
 *
 * @param key - Redacted key material supplied by Effect Config or a caller.
 * @returns An Effect yielding a 32-byte Buffer or failing closed with `sealer-unavailable`.
 */
const decodeKey32 = (key: Redacted.Redacted<string>): Effect.Effect<Buffer, CredentialUnavailable> =>
    Effect.suspend(
        /**
         * Validate key encoding and exact 32-byte length fail-closed.
         *
         * @returns Decoded 32-byte key buffer.
         */
        () => {
            const raw = Redacted.value(key).trim();
            if (Hex32Bytes.test(raw)) return Effect.succeed(Buffer.from(raw, 'hex'));
            if (Base64Key.test(raw)) {
                const normalized = raw.replaceAll('-', '+').replaceAll('_', '/');
                const buf = Buffer.from(normalized, 'base64');
                if (buf.length === 32) return Effect.succeed(buf);
            }
            return Effect.fail(new CredentialUnavailable({ reason: 'sealer-unavailable' }));
        }
    );

/**
 * Build canonical additional authenticated data binding every AES-256-GCM operation to its tenant and credential id.
 *
 * @param context - Tenant and credential identifier bound to the secret record.
 * @returns UTF-8 encoded AAD bytes.
 */
const aadFor = (context: SecretSealContext): Buffer =>
    Buffer.from(JSON.stringify(['eventiva.secret.v1', context.tenant.toLowerCase(), context.id.toLowerCase()]), 'utf8');

/**
 * Zeroize an ephemeral or unwrapped DEK buffer on every exit path.
 *
 * @param dek - DEK buffer to scrub.
 * @returns Void effect after zeroing key material.
 */
const zeroize = (dek: Buffer) =>
    Effect.sync(
        /**
         * Overwrite DEK bytes with zeros.
         *
         * @returns Zeroed buffer reference discarded.
         */
        () => {
            dek.fill(0);
        }
    );

/**
 * Wrap the DEK with the master KEK and encrypt plaintext with the DEK under `{ tenant, id }` AAD.
 *
 * @param kekBytes - Validated 32-byte master key encryption key.
 * @param dek - Ephemeral 32-byte data encryption key.
 * @param plaintext - Redacted secret value to seal.
 * @param context - Bound tenant and credential identifier.
 * @returns Serialized version-1 envelope JSON.
 */
const encryptEnvelope = (
    kekBytes: Buffer,
    dek: Buffer,
    plaintext: Redacted.Redacted<string>,
    context: SecretSealContext
) =>
    Effect.try({
        /**
         * Run AES-256-GCM envelope encryption for DEK and payload.
         *
         * @returns Serialized version-1 envelope JSON.
         */
        try: () => {
            const aad = aadFor(context);
            const dekIv = randomBytes(12);
            const wrapCipher = createCipheriv('aes-256-gcm', kekBytes, dekIv);
            wrapCipher.setAAD(aad);
            const wrappedDek = Buffer.concat([wrapCipher.update(dek), wrapCipher.final()]);
            const dekTag = wrapCipher.getAuthTag();

            const iv = randomBytes(12);
            const dataCipher = createCipheriv('aes-256-gcm', dek, iv);
            dataCipher.setAAD(aad);
            const ct = Buffer.concat([
                dataCipher.update(Buffer.from(Redacted.value(plaintext), 'utf8')),
                dataCipher.final(),
            ]);
            const tag = dataCipher.getAuthTag();

            return JSON.stringify({
                v: 1,
                dekIv: dekIv.toString('base64url'),
                dekTag: dekTag.toString('base64url'),
                wrappedDek: wrappedDek.toString('base64url'),
                iv: iv.toString('base64url'),
                tag: tag.toString('base64url'),
                ct: ct.toString('base64url'),
            });
        },
        /**
         * Keep low-level crypto errors out of the credential error channel.
         *
         * @returns Closed `CredentialUnavailable` error.
         */
        catch: () => new CredentialUnavailable({ reason: 'sealer-unavailable' }),
    });

/**
 * Encrypt a secret with a fresh 32-byte DEK wrapped by the master KEK, binding `{ tenant, id }` AAD.
 *
 * @param kekBytes - Validated 32-byte master key encryption key.
 * @param plaintext - Redacted secret value to seal.
 * @param context - Bound tenant and credential identifier.
 * @returns Versioned JSON envelope containing wrapped DEK, nonces, auth tags and ciphertext.
 */
const sealSecret = (kekBytes: Buffer, plaintext: Redacted.Redacted<string>, context: SecretSealContext) =>
    Effect.acquireUseRelease(
        Effect.sync(
            /**
             * Allocate an ephemeral 32-byte data encryption key for this secret.
             *
             * @returns Ephemeral 32-byte DEK buffer.
             */
            () => randomBytes(32)
        ),
        /**
         * Wrap the DEK with the master KEK and encrypt plaintext with the DEK under `{ tenant, id }` AAD.
         *
         * @param dek - Ephemeral 32-byte data encryption key.
         * @returns Serialized version-1 envelope JSON.
         */
        (dek) => encryptEnvelope(kekBytes, dek, plaintext, context),
        /**
         * Zeroize the ephemeral DEK buffer on every exit path.
         *
         * @param dek - Ephemeral DEK buffer to scrub.
         * @returns Void effect after zeroing key material.
         */
        (dek) => zeroize(dek)
    );

/** Decoded envelope byte fields, each checked for its exact AES-256-GCM size except the ciphertext. */
interface EnvelopeBytes {
    readonly dekIv: Buffer;
    readonly dekTag: Buffer;
    readonly wrappedDek: Buffer;
    readonly iv: Buffer;
    readonly tag: Buffer;
    readonly ct: Buffer;
}

/**
 * Decode the base64url envelope fields into bytes, rejecting any IV, tag or wrapped DEK of the wrong size.
 *
 * @param env - Decoded version-1 envelope fields.
 * @returns The envelope bytes, or undefined when a size is wrong.
 */
const envelopeBytes = (env: typeof SealedEnvelope.Type): EnvelopeBytes | undefined => {
    const bytes = {
        dekIv: Buffer.from(env.dekIv, 'base64url'),
        dekTag: Buffer.from(env.dekTag, 'base64url'),
        wrappedDek: Buffer.from(env.wrappedDek, 'base64url'),
        iv: Buffer.from(env.iv, 'base64url'),
        tag: Buffer.from(env.tag, 'base64url'),
        ct: Buffer.from(env.ct, 'base64url'),
    };
    if (
        bytes.dekIv.length !== 12 ||
        bytes.dekTag.length !== 16 ||
        bytes.wrappedDek.length !== 32 ||
        bytes.iv.length !== 12 ||
        bytes.tag.length !== 16
    ) {
        return undefined;
    }
    return bytes;
};

/**
 * Authenticate and unwrap the DEK with the master KEK and `{ tenant, id }` AAD.
 *
 * @param kekBytes - Validated 32-byte master key encryption key.
 * @param bytes - Size-checked envelope bytes.
 * @param aad - The `{ tenant, id }` additional authenticated data.
 * @returns Unwrapped 32-byte DEK buffer.
 */
const unwrapDek = (kekBytes: Buffer, bytes: EnvelopeBytes, aad: Buffer) =>
    Effect.try({
        /**
         * Authenticate and unwrap the DEK with the master KEK and `{ tenant, id }` AAD.
         *
         * @returns Unwrapped 32-byte DEK buffer.
         */
        try: () => {
            const unwrapDecipher = createDecipheriv('aes-256-gcm', kekBytes, bytes.dekIv);
            unwrapDecipher.setAAD(aad);
            unwrapDecipher.setAuthTag(bytes.dekTag);
            return Buffer.concat([unwrapDecipher.update(bytes.wrappedDek), unwrapDecipher.final()]);
        },
        /**
         * Hide DEK authentication failures behind `sealer-unavailable`.
         *
         * @returns Closed `CredentialUnavailable` error.
         */
        catch: () => new CredentialUnavailable({ reason: 'sealer-unavailable' }),
    });

/**
 * Decrypt the payload with the unwrapped DEK and `{ tenant, id }` AAD.
 *
 * @param dek - Unwrapped 32-byte data encryption key.
 * @param bytes - Size-checked envelope bytes.
 * @param aad - The `{ tenant, id }` additional authenticated data.
 * @returns Decrypted secret wrapped in `Redacted`.
 */
const decryptPayload = (dek: Buffer, bytes: EnvelopeBytes, aad: Buffer) =>
    Effect.try({
        /**
         * Perform authenticated AES-256-GCM payload decryption.
         *
         * @returns Redacted UTF-8 plaintext secret.
         */
        try: () => {
            const dataDecipher = createDecipheriv('aes-256-gcm', dek, bytes.iv);
            dataDecipher.setAAD(aad);
            dataDecipher.setAuthTag(bytes.tag);
            const plaintext = Buffer.concat([dataDecipher.update(bytes.ct), dataDecipher.final()]).toString('utf8');
            return Redacted.make(plaintext);
        },
        /**
         * Hide payload decryption failures behind `sealer-unavailable`.
         *
         * @returns Closed `CredentialUnavailable` error.
         */
        catch: () => new CredentialUnavailable({ reason: 'sealer-unavailable' }),
    });

/**
 * Unwrap DEK and decrypt payload after validating exact IV, tag and wrapped DEK sizes.
 *
 * @param kekBytes - Validated 32-byte master key encryption key.
 * @param env - Decoded version-1 envelope fields.
 * @param context - Expected tenant and credential identifier for AAD verification.
 * @returns Decrypted `Redacted` secret.
 */
const openEnvelope = (kekBytes: Buffer, env: typeof SealedEnvelope.Type, context: SecretSealContext) => {
    const bytes = envelopeBytes(env);
    if (bytes === undefined) {
        return Effect.fail(new CredentialUnavailable({ reason: 'sealer-unavailable' }));
    }
    const aad = aadFor(context);
    return Effect.acquireUseRelease(
        unwrapDek(kekBytes, bytes, aad),
        /**
         * Decrypt the payload with the unwrapped DEK and `{ tenant, id }` AAD.
         *
         * @param dek - Unwrapped 32-byte data encryption key.
         * @returns Decrypted secret wrapped in `Redacted`.
         */
        (dek) => decryptPayload(dek, bytes, aad),
        /**
         * Zeroize the unwrapped DEK buffer on every exit path.
         *
         * @param dek - Unwrapped DEK buffer to scrub.
         * @returns Void effect after zeroing key material.
         */
        (dek) => zeroize(dek)
    );
};

/**
 * Verify `{ tenant, id }` AAD, unwrap the DEK and decrypt ciphertext into a `Redacted` secret.
 *
 * @param kekBytes - Validated 32-byte master key encryption key.
 * @param ciphertext - Versioned JSON envelope produced by `seal`.
 * @param context - Expected tenant and credential identifier for AAD verification.
 * @returns Decrypted secret wrapped in `Redacted`.
 */
const openSecret = (kekBytes: Buffer, ciphertext: string, context: SecretSealContext) =>
    Schema.decodeUnknown(SealedEnvelopeJson)(ciphertext, { onExcessProperty: 'error' }).pipe(
        Effect.mapError(
            /**
             * Reject malformed envelopes without exposing ciphertext bytes.
             *
             * @returns Closed `CredentialUnavailable` error.
             */
            () => new CredentialUnavailable({ reason: 'sealer-unavailable' })
        ),
        Effect.flatMap(
            /**
             * Unwrap DEK and decrypt payload after validating exact IV, tag and wrapped DEK sizes.
             *
             * @param env - Decoded version-1 envelope fields.
             * @returns Decrypted `Redacted` secret.
             */
            (env) => openEnvelope(kekBytes, env, context)
        )
    );

/**
 * Built-in Node `node:crypto` AES-256-GCM envelope `SecretSealer` layer using a 32-byte master KEK.
 * Each secret generates a fresh 32-byte DEK and fresh 12-byte GCM nonces and binds `{ tenant, id }` as AAD on both
 * DEK wrapping and payload encryption. The `SecretSealer` port remains open for cloud KMS adapters.
 *
 * @since 0.0.1
 * @param kek - Redacted 32-byte master KEK encoded as 64-char hex or base64/base64url.
 * @returns A `SecretSealer` layer failing closed on invalid keys, wrong AAD, or tampered envelopes.
 * @fails {CredentialUnavailable} Fails with `sealer-unavailable` if the KEK is malformed or decryption fails.
 * @example
 * const layer = aesGcmSecretSealer(Redacted.make('00'.repeat(32)));
 */
export const aesGcmSecretSealer = (kek: Redacted.Redacted<string>): Layer.Layer<SecretSealer, CredentialUnavailable> =>
    Layer.effect(
        SecretSealer,
        Effect.map(
            decodeKey32(kek),
            /**
             * Construct the AES-256-GCM envelope sealer bound to the validated 32-byte KEK.
             *
             * @param kekBytes - Validated 32-byte master key encryption key.
             * @returns Live `SecretSealer` service implementation.
             */
            (kekBytes) =>
                SecretSealer.of({
                    /**
                     * Encrypt a secret with a fresh 32-byte DEK wrapped by the master KEK, binding `{ tenant, id }` AAD.
                     *
                     * @param plaintext - Redacted secret value to seal.
                     * @param context - Bound tenant and credential identifier.
                     * @returns Versioned JSON envelope containing wrapped DEK, nonces, auth tags and ciphertext.
                     */
                    seal: (plaintext, context) => sealSecret(kekBytes, plaintext, context),
                    /**
                     * Verify `{ tenant, id }` AAD, unwrap the DEK and decrypt ciphertext into a `Redacted` secret.
                     *
                     * @param ciphertext - Versioned JSON envelope produced by `seal`.
                     * @param context - Expected tenant and credential identifier for AAD verification.
                     * @returns Decrypted secret wrapped in `Redacted`.
                     */
                    open: (ciphertext, context) => openSecret(kekBytes, ciphertext, context),
                })
        )
    );

/**
 * Built-in AES-256-GCM envelope `SecretSealer` layer configured from `Config.redacted('EVENTIVA_SECRET_KEK')`.
 * Fails closed with `sealer-unavailable` when the KEK is absent or invalid without disclosing config values.
 *
 * @since 0.0.1
 * @example
 * const layer = aesGcmSecretSealerFromConfig;
 */
export const aesGcmSecretSealerFromConfig: Layer.Layer<SecretSealer, CredentialUnavailable> = Layer.unwrapEffect(
    Config.redacted('EVENTIVA_SECRET_KEK').pipe(
        Effect.mapError(
            /**
             * Keep config lookup failures closed so missing or invalid KEK values never leak into diagnostics.
             *
             * @returns Closed `CredentialUnavailable` error.
             */
            () => new CredentialUnavailable({ reason: 'sealer-unavailable' })
        ),
        Effect.map(aesGcmSecretSealer)
    )
);

/**
 * Server `InputDigest` layer using a keyed HMAC-SHA256 for `credentials.create` (preventing offline secret-guessing
 * from a leaked deduplication table) and standard SHA-256 for non-secret actions.
 *
 * @since 0.0.1
 * @param hmacKey - Redacted 32-byte server-side HMAC key encoded as 64-char hex or base64/base64url.
 * @returns An `InputDigest` layer preserving exact deduplication determinism.
 * @fails {CredentialUnavailable} Fails with `sealer-unavailable` if the HMAC key is malformed.
 * @example
 * const layer = keyedInputDigest(Redacted.make('11'.repeat(32)));
 */
export const keyedInputDigest = (hmacKey: Redacted.Redacted<string>): Layer.Layer<InputDigest, CredentialUnavailable> =>
    Layer.effect(
        InputDigest,
        Effect.map(
            decodeKey32(hmacKey),
            /**
             * Construct the action-aware InputDigest service using the validated 32-byte HMAC key.
             *
             * @param keyBytes - Validated 32-byte HMAC key buffer.
             * @returns Live `InputDigest` service implementation.
             */
            (keyBytes) =>
                InputDigest.of({
                    /**
                     * Hash canonical action input with keyed HMAC-SHA256 for `credentials.create` and SHA-256 otherwise.
                     *
                     * @param canonical - Canonical JSON string of the action input.
                     * @param action - Optional action name supplied by the executor.
                     * @returns Deterministic digest string.
                     */
                    digest: (canonical, action) =>
                        Effect.sync(
                            /**
                             * Compute keyed HMAC-SHA256 for secret-bearing credential creation or SHA-256 for other actions.
                             *
                             * @returns Deterministic lowercase hex digest.
                             */
                            () =>
                                action === credentialsCreate.name
                                    ? `hmac-sha256:v1:${createHmac('sha256', keyBytes).update(canonical, 'utf8').digest('hex')}`
                                    : createHash('sha256').update(canonical, 'utf8').digest('hex')
                        ),
                })
        )
    );

/**
 * Server `InputDigest` layer configured from `Config.redacted('EVENTIVA_INPUT_DIGEST_KEY')`.
 * Fails closed with `sealer-unavailable` when the HMAC key is absent or invalid without disclosing config values.
 *
 * @since 0.0.1
 * @example
 * const layer = inputDigestFromConfig;
 */
export const inputDigestFromConfig: Layer.Layer<InputDigest, CredentialUnavailable> = Layer.unwrapEffect(
    Config.redacted('EVENTIVA_INPUT_DIGEST_KEY').pipe(
        Effect.mapError(
            /**
             * Keep missing or invalid HMAC key config errors closed and redacted.
             *
             * @returns Closed `CredentialUnavailable` error.
             */
            () => new CredentialUnavailable({ reason: 'sealer-unavailable' })
        ),
        Effect.map(keyedInputDigest)
    )
);
