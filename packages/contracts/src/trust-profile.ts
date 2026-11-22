/**
 * @file packages/contracts/src/trust-profile.ts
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

import { type Cause, Context, Data, Effect, Layer, Schema } from 'effect';
import { TenantId } from './ids.ts';
import { SecurityProfile } from './security.ts';
import { type Assurance, TrustEvidence, type TrustPolicy } from './trust.ts';

/**
 * Concrete EVE-251 trust profile `eventiva.trust.v1`, approved on 2026-11-18.
 *
 * Every value here is a sealed core choice: modules and tenants may shorten freshness windows or raise floors in their own policy, never relax them.
 *
 * @since 0.0.1
 * @example
 * import { trustProfile } from '@eventiva/contracts/trust-profile';
 * const lifetimeMs = trustProfile.requestLifetimeMs;
 */
export const trustProfile = {
    version: 'eventiva.trust.v1',
    /** RFC 8032 pure Ed25519 for service requests and verifier evidence. */
    signature: 'Ed25519',
    /** RFC 8785 JSON Canonicalization Scheme for every signed document. */
    canonicalization: 'RFC8785-JCS',
    digest: 'SHA-256',
    /** AES-256-GCM content encryption with a unique DEK per record version. */
    content: 'A256GCM',
    dekBytes: 32,
    ivBytes: 12,
    tagBytes: 16,
    /** Maximum signed-request lifetime and tolerated clock skew. */
    requestLifetimeMs: 300_000,
    clockSkewMs: 30_000,
    /** Oldest acceptable live verification per independent gate. */
    evidenceMaxAgeMs: { identity: 300_000, resource: 300_000, workload: 900_000, broker: 60_000 },
    /** Service-side permission/key-handle caches must observe revocation within this bound. */
    revocationPropagationMs: 60_000,
    /** Offline devices may show cached grants this long; they never authorize new staging offline. */
    offlineGrantCacheMs: 900_000,
    rotation: { signingKeyDays: 90, signingOverlapDays: 7, kekDays: 90, intermediateDays: 365, rootYears: 5 },
    custody: {
        rootQuorum: 3,
        rootCustodians: 5,
        kekAdministrationApprovals: 2,
        kekProtection: 'hsm-backed-kms-fips-140-3-level-3-non-exportable',
    },
} as const;

const strict = { parseOptions: { onExcessProperty: 'error' as const } };
const Time = Schema.Int.pipe(Schema.between(0, Number.MAX_SAFE_INTEGER));
const Version = Schema.Int.pipe(Schema.between(1, Number.MAX_SAFE_INTEGER));
const Name = Schema.String.pipe(Schema.pattern(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)*$/), Schema.maxLength(128));
/**
 * Build an unpadded base64url schema matching an exact byte length so truncated or padded encodings fail before cryptographic operations run.
 *
 * @param length - Exact decoded byte length required for the base64url field (for example 12 for IV, 16 for tag, 32 for digest, 64 for Ed25519 signature).
 * @returns A string `Schema` enforcing exact unpadded base64url character count.
 */
const Bytes = (length: number) =>
    Schema.String.pipe(Schema.pattern(new RegExp(`^[A-Za-z0-9_-]{${Math.ceil((length * 4) / 3)}}$`)));
const Base64Url = Schema.String.pipe(Schema.pattern(/^[A-Za-z0-9_-]*$/), Schema.maxLength(16_777_216));

/**
 * Schema for a versioned reference to a KMS-held key-encryption key; key material never leaves the KMS.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { KekReference } from '@eventiva/contracts/trust-profile';
 * const decodeKek = Schema.decodeUnknownSync(KekReference);
 */
export const KekReference = Schema.Struct({ kek: Schema.UUID, kekVersion: Version }).annotations(strict);
/**
 * Decoded KMS key-encryption key identifier and positive version.
 *
 * @since 0.0.1
 * @example
 * import type { KekReference } from '@eventiva/contracts/trust-profile';
 * const versionOf = (ref: KekReference) => ref.kekVersion;
 */
export type KekReference = typeof KekReference.Type;

/**
 * Schema for record identity bound into AES-GCM additional authenticated data and KMS encryption context; `vault` records stay client-side.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { RecordBinding } from '@eventiva/contracts/trust-profile';
 * const decodeBinding = Schema.decodeUnknownSync(RecordBinding);
 */
export const RecordBinding = Schema.Struct({
    tenant: TenantId,
    resource: Name,
    recordId: Schema.UUID,
    recordVersion: Version,
    profile: SecurityProfile.pipe(
        Schema.filter(
            /**
             * Refuse `vault` records so zero-knowledge client data never becomes server-decryptable.
             *
             * @param profile - Candidate `SecurityProfile` bound to the sealed record.
             * @returns `true` for every profile other than `'vault'`.
             */
            (profile) => profile !== 'vault'
        )
    ),
}).annotations(strict);
/**
 * Decoded non-vault record identity authenticated alongside an `EncryptedRecord`.
 *
 * @since 0.0.1
 * @example
 * import type { RecordBinding } from '@eventiva/contracts/trust-profile';
 * const recordIdOf = (binding: RecordBinding) => binding.recordId;
 */
export type RecordBinding = typeof RecordBinding.Type;

/**
 * Schema for one AES-256-GCM sealed record envelope whose header is authenticated and whose ciphertext is confidential.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { EncryptedRecord } from '@eventiva/contracts/trust-profile';
 * const decodeEnvelope = Schema.decodeUnknownSync(EncryptedRecord);
 */
export const EncryptedRecord = Schema.Struct({
    version: Schema.Literal('eventiva.envelope.v1'),
    enc: Schema.Literal('A256GCM'),
    binding: RecordBinding,
    kek: KekReference,
    dek: Schema.UUID,
    wrappedDek: Base64Url,
    iv: Bytes(12),
    tag: Bytes(16),
    ciphertext: Base64Url,
}).annotations(strict);
/**
 * Decoded version-one sealed record envelope carrying wrapped DEK, IV, GCM tag, ciphertext, and authenticated `RecordBinding`.
 *
 * @since 0.0.1
 * @example
 * import type { EncryptedRecord } from '@eventiva/contracts/trust-profile';
 * const dekOf = (record: EncryptedRecord) => record.dek;
 */
export type EncryptedRecord = typeof EncryptedRecord.Type;

/**
 * Schema for signed M2 service request claims whose `payloadDigest` is the SHA-256 of the exact envelope bytes transmitted.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { SignedRequestClaims } from '@eventiva/contracts/trust-profile';
 * const decodeClaims = Schema.decodeUnknownSync(SignedRequestClaims);
 */
export const SignedRequestClaims = Schema.Struct({
    version: Schema.Literal('eventiva.m2.v1'),
    alg: Schema.Literal('Ed25519'),
    keyId: Schema.UUID,
    keyVersion: Version,
    sender: Name,
    audience: Name,
    tenant: TenantId,
    scope: Schema.UUID,
    action: Name,
    idempotencyKey: Schema.UUID,
    nonce: Schema.UUID,
    issuedAt: Time,
    expiresAt: Time,
    payloadDigest: Bytes(32),
}).annotations(strict);
/**
 * Decoded M2 service request claim set covered by an Ed25519 signature.
 *
 * @since 0.0.1
 * @example
 * import type { SignedRequestClaims } from '@eventiva/contracts/trust-profile';
 * const senderOf = (claims: SignedRequestClaims) => claims.sender;
 */
export type SignedRequestClaims = typeof SignedRequestClaims.Type;
/**
 * Schema pairing `SignedRequestClaims` with its 64-byte unpadded base64url Ed25519 signature.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { SignedRequest } from '@eventiva/contracts/trust-profile';
 * const decodeSigned = Schema.decodeUnknownSync(SignedRequest);
 */
export const SignedRequest = Schema.Struct({ claims: SignedRequestClaims, signature: Bytes(64) }).annotations(strict);
/**
 * Decoded signed M2 request envelope carrying canonical claims and detached Ed25519 signature.
 *
 * @since 0.0.1
 * @example
 * import type { SignedRequest } from '@eventiva/contracts/trust-profile';
 * const nonceOf = (request: SignedRequest) => request.claims.nonce;
 */
export type SignedRequest = typeof SignedRequest.Type;

/**
 * Schema for `TrustEvidence` paired with a detached Ed25519 signature produced by the gate's own evidence signing key.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { SignedEvidence } from '@eventiva/contracts/trust-profile';
 * const decodeSignedEvidence = Schema.decodeUnknownSync(SignedEvidence);
 */
export const SignedEvidence = Schema.Struct({
    evidence: TrustEvidence,
    keyId: Schema.UUID,
    keyVersion: Version,
    signature: Bytes(64),
}).annotations(strict);
/**
 * Decoded signed trust-gate evidence record verified against `TrustDirectory`.
 *
 * @since 0.0.1
 * @example
 * import type { SignedEvidence } from '@eventiva/contracts/trust-profile';
 * const keyIdOf = (signed: SignedEvidence) => signed.keyId;
 */
export type SignedEvidence = typeof SignedEvidence.Type;

/**
 * Schema restricting each signing key to exactly one purpose so request keys cannot vouch for verifier evidence or vice versa.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { KeyPurpose } from '@eventiva/contracts/trust-profile';
 * const purpose = Schema.decodeUnknownSync(KeyPurpose)('request');
 */
export const KeyPurpose = Schema.Literal(
    'request',
    'evidence-identity',
    'evidence-resource',
    'evidence-workload',
    'evidence-broker'
);
/**
 * Single-purpose signing key classification literal.
 *
 * @since 0.0.1
 * @example
 * import type { KeyPurpose } from '@eventiva/contracts/trust-profile';
 * const purpose: KeyPurpose = 'evidence-broker';
 */
export type KeyPurpose = typeof KeyPurpose.Type;
/**
 * Schema for public Ed25519 verification metadata published by the regional trust directory; never carries private key bytes.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { DirectoryKey } from '@eventiva/contracts/trust-profile';
 * const decodeKey = Schema.decodeUnknownSync(DirectoryKey);
 */
export const DirectoryKey = Schema.Struct({
    keyId: Schema.UUID,
    keyVersion: Version,
    service: Name,
    purpose: KeyPurpose,
    publicKey: Bytes(32),
    notBefore: Time,
    notAfter: Time,
    revoked: Schema.Boolean,
}).annotations(strict);
/**
 * Decoded regional trust directory key entry carrying validity bounds, purpose, revocation state, and public key bytes.
 *
 * @since 0.0.1
 * @example
 * import type { DirectoryKey } from '@eventiva/contracts/trust-profile';
 * const isRevoked = (key: DirectoryKey) => key.revoked;
 */
export type DirectoryKey = typeof DirectoryKey.Type;

/** Closed failure vocabulary for crypto boundaries; carries no key bytes, plaintext or vendor causes. */
interface CryptoFailureFields {
    readonly reason: 'invalid' | 'unavailable' | 'signature' | 'stale' | 'revoked' | 'binding' | 'decrypt' | 'vault';
}
/** Construct an exact yieldable crypto error without leaking the vendor's generic constructor type. */
const CryptoFailureBase: new (
    fields: CryptoFailureFields
) => Cause.YieldableError & CryptoFailureFields & { readonly _tag: 'CryptoFailure' } =
    Data.TaggedError('CryptoFailure');
/**
 * Safe bounded cryptographic refusal omitting key material, plaintext, and vendor causes.
 *
 * @since 0.0.1
 * @example
 * import { CryptoFailure } from '@eventiva/contracts/trust-profile';
 * const invalid = new CryptoFailure({ reason: 'signature' });
 */
export class CryptoFailure extends CryptoFailureBase {}

/**
 * Fresh per-record data-encryption key pairing plaintext bytes for one seal operation with its KMS-wrapped storage form.
 *
 * @since 0.0.1
 * @example
 * import type { DataKey } from '@eventiva/contracts/trust-profile';
 * const wrappedBytes = (key: DataKey) => key.wrapped;
 */
export interface DataKey {
    readonly plaintext: Uint8Array;
    readonly wrapped: Uint8Array;
}
/**
 * KMS-backed key-encryption key port; implementations bind `context` as KMS encryption context and never export the KEK.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { KeyManagement } from '@eventiva/contracts/trust-profile';
 * const mint = Effect.flatMap(KeyManagement, (kms) => kms.generateDataKey(kek, context));
 */
export class KeyManagement extends Context.Tag('@eventiva/contracts/KeyManagement')<
    KeyManagement,
    {
        /** Generate a new 256-bit DEK under the exact KEK version, bound to the record context. */
        readonly generateDataKey: (kek: KekReference, context: string) => Effect.Effect<DataKey, CryptoFailure>;
        /** Unwrap a stored DEK only when KEK version and context match what wrapped it. */
        readonly unwrapDataKey: (
            kek: KekReference,
            wrapped: Uint8Array,
            context: string
        ) => Effect.Effect<Uint8Array, CryptoFailure>;
    }
>() {}
/**
 * KMS-backed non-exportable Ed25519 signing port addressed by key identifier and positive key version.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { SigningKeys } from '@eventiva/contracts/trust-profile';
 * const sign = Effect.flatMap(SigningKeys, (keys) => keys.sign(keyId, 1, bytes));
 */
export class SigningKeys extends Context.Tag('@eventiva/contracts/SigningKeys')<
    SigningKeys,
    {
        /** Sign exact message bytes with the named key; the private key never leaves the KMS. */
        readonly sign: (
            keyId: string,
            keyVersion: number,
            message: Uint8Array
        ) => Effect.Effect<Uint8Array, CryptoFailure>;
    }
>() {}
/**
 * Regional trust directory port returning public verification keys and revocation status refreshed within `revocationPropagationMs`.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { TrustDirectory } from '@eventiva/contracts/trust-profile';
 * const lookup = Effect.flatMap(TrustDirectory, (dir) => dir.key(keyId, 1));
 */
export class TrustDirectory extends Context.Tag('@eventiva/contracts/TrustDirectory')<
    TrustDirectory,
    {
        /** Return current public metadata for one key version; unknown keys fail rather than default. */
        readonly key: (keyId: string, keyVersion: number) => Effect.Effect<DirectoryKey, CryptoFailure>;
    }
>() {}
/**
 * Fail-closed layer providing `unavailable` stubs for `KeyManagement`, `SigningKeys`, and `TrustDirectory` when no KMS or directory is composed.
 *
 * @since 0.0.1
 * @example
 * import { CryptoUnavailable } from '@eventiva/contracts/trust-profile';
 * const defaultLayer = CryptoUnavailable;
 */
export const CryptoUnavailable = Layer.mergeAll(
    Layer.succeed(KeyManagement, {
        /**
         * Refuse to mint data keys when no KMS is provisioned.
         *
         * @returns A failing Effect carrying `CryptoFailure` (`unavailable`).
         */
        generateDataKey: () => Effect.fail(new CryptoFailure({ reason: 'unavailable' })),
        /**
         * Refuse to unwrap data keys when no KMS is provisioned.
         *
         * @returns A failing Effect carrying `CryptoFailure` (`unavailable`).
         */
        unwrapDataKey: () => Effect.fail(new CryptoFailure({ reason: 'unavailable' })),
    }),
    Layer.succeed(SigningKeys, {
        /**
         * Refuse to sign messages without a provisioned KMS-held signing key.
         *
         * @returns A failing Effect carrying `CryptoFailure` (`unavailable`).
         */
        sign: () => Effect.fail(new CryptoFailure({ reason: 'unavailable' })),
    }),
    Layer.succeed(TrustDirectory, {
        /**
         * Treat a missing trust directory as unavailable so unknown keys never verify.
         *
         * @returns A failing Effect carrying `CryptoFailure` (`unavailable`).
         */
        key: () => Effect.fail(new CryptoFailure({ reason: 'unavailable' })),
    })
);

/**
 * Recursive I-JSON value type admitted for RFC 8785 canonical signing (plain objects, arrays, well-formed strings, finite numbers, booleans, and null).
 *
 * @since 0.0.1
 * @example
 * import type { CanonicalValue } from '@eventiva/contracts/trust-profile';
 * const doc: CanonicalValue = { version: 1, ok: true };
 */
export type CanonicalValue =
    string | number | boolean | null | ReadonlyArray<CanonicalValue> | { readonly [key: string]: CanonicalValue };

/**
 * Reject lone UTF-16 surrogates, which RFC 8785 (I-JSON) forbids and which would serialize ambiguously.
 *
 * @param value - Candidate string key or value to inspect for unpaired UTF-16 surrogate code units.
 * @returns `true` when `value` contains no lone high or low surrogates.
 */
const wellFormed = (value: string): boolean =>
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value);

/**
 * Serialize a `CanonicalValue` per RFC 8785 (JCS), returning `undefined` for any value outside the admitted I-JSON subset.
 *
 * @param value - Candidate document or nested member to canonicalize.
 * @returns Canonical JSON string, or `undefined` when encountering non-finite numbers, lone surrogates, or non-plain objects.
 */
const jcs = (value: CanonicalValue): string | undefined => {
    if (value === null || typeof value === 'boolean') return JSON.stringify(value);
    // ECMAScript number serialization is exactly what RFC 8785 specifies; non-finite values have no JSON form.
    if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : undefined;
    if (typeof value === 'string') return wellFormed(value) ? JSON.stringify(value) : undefined;
    if (Array.isArray(value)) {
        const items = value.map(jcs);
        return items.every(
            /**
             * Propagate any unsupported array element as a whole-document refusal.
             *
             * @param item - Canonicalized element string, or `undefined` if serialization rejected that element.
             * @returns `true` when the element serialized cleanly.
             */
            (item) => item !== undefined
        )
            ? `[${items.join(',')}]`
            : undefined;
    }
    if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return undefined;
    // RFC 8785 orders properties by UTF-16 code units, which is JavaScript string comparison.
    const parts: Array<string> = [];
    const entries = Object.entries(value).sort(
        /**
         * Order object entries by UTF-16 code units; keys are unique so equality never occurs.
         *
         * @param root0 - Left `[key, value]` entry tuple.
         * @param root0."0" - Left property key string.
         * @param root1 - Right `[key, value]` entry tuple.
         * @param root1."0" - Right property key string.
         * @returns `-1` when the left key precedes the right key in UTF-16 order, or `1` otherwise.
         */
        ([a], [b]) => (a < b ? -1 : 1)
    );
    for (const [key, item] of entries) {
        const member = jcs(item);
        if (member === undefined || !wellFormed(key)) return undefined;
        parts.push(`${JSON.stringify(key)}:${member}`);
    }
    return `{${parts.join(',')}}`;
};

/**
 * Canonicalize a document using RFC 8785 (JCS), failing with `CryptoFailure` (`invalid`) on non-plain objects, lone surrogates, or non-finite numbers.
 *
 * @since 0.0.1
 * @param value - I-JSON document to serialize deterministically for signing or hashing.
 * @returns An Effect yielding the canonical RFC 8785 JSON string, or failing with `CryptoFailure` (`invalid`).
 * @fails {CryptoFailure} With reason `invalid` when any nested key or value falls outside RFC 8785 I-JSON.
 * @example
 * import { canonicalize } from '@eventiva/contracts/trust-profile';
 * const canonical = canonicalize({ b: 2, a: 1 });
 */
export const canonicalize = (value: CanonicalValue): Effect.Effect<string, CryptoFailure> =>
    Effect.suspend(
        /**
         * Defer RFC 8785 serialization so each Effect evaluation canonicalizes the current document state.
         *
         * @returns A succeeding Effect with the canonical JSON string, or a failing Effect carrying `CryptoFailure` (`invalid`).
         */
        () => {
            // Invalid canonical input is a typed failure, never a signature over a substituted or partial representation.
            const text = jcs(value);
            return text === undefined ? Effect.fail(new CryptoFailure({ reason: 'invalid' })) : Effect.succeed(text);
        }
    );

/**
 * Construct domain-separated signing input by prefixing a fixed domain label and newline before the canonical JSON document.
 *
 * @since 0.0.1
 * @param domain - Fixed protocol domain separator (`'eventiva.m2.v1'` or `'eventiva.evidence.v1'`).
 * @param canonical - RFC 8785 canonical JSON string produced by `canonicalize`.
 * @returns UTF-8 text whose bytes are signed with Ed25519.
 * @example
 * import { signingInput } from '@eventiva/contracts/trust-profile';
 * const payload = signingInput('eventiva.m2.v1', '{"a":1}');
 */
export const signingInput = (domain: 'eventiva.m2.v1' | 'eventiva.evidence.v1', canonical: string): string =>
    `${domain}\n${canonical}`;

/**
 * Build the approved `TrustPolicy` for instant `now` by subtracting each gate's sealed maximum evidence age from `now` (clamped at zero).
 *
 * @since 0.0.1
 * @param now - Evaluation instant in UTC epoch milliseconds.
 * @param minimumAssurance - Lowest `Assurance` level accepted across all verifier gates.
 * @returns A `TrustPolicy` with per-gate `freshAfter` floors derived from `trustProfile.evidenceMaxAgeMs`.
 * @example
 * import { trustPolicyAt } from '@eventiva/contracts/trust-profile';
 * const policy = trustPolicyAt(Date.now(), 'A3');
 */
export const trustPolicyAt = (now: number, minimumAssurance: Assurance): TrustPolicy => {
    // All independent gates share one evaluation instant but retain their own evidence-age limits.
    /**
     * Clamp one gate's freshness floor at the Unix epoch so early timestamps never produce a schema-invalid negative bound.
     *
     * @param gate - Gate key whose maximum evidence age is subtracted from `now`.
     * @returns Non-negative epoch-millisecond lower bound for evidence from `gate`.
     */
    const floor = (gate: keyof typeof trustProfile.evidenceMaxAgeMs) =>
        Math.max(0, now - trustProfile.evidenceMaxAgeMs[gate]);
    return {
        now,
        freshAfter: {
            identity: floor('identity'),
            resource: floor('resource'),
            workload: floor('workload'),
            broker: floor('broker'),
        },
        minimumAssurance,
    };
};

/**
 * Verify that a signed request's validity window is bounded by `requestLifetimeMs`, not issued in the future, and not expired (within `clockSkewMs`).
 *
 * @since 0.0.1
 * @param claims - Request timestamps (`issuedAt`, `expiresAt`) in UTC epoch milliseconds.
 * @param now - Current verification timestamp in UTC epoch milliseconds.
 * @returns `true` when the request lifetime and clock-skew bounds all hold.
 * @example
 * import { requestWindowValid } from '@eventiva/contracts/trust-profile';
 * const ok = requestWindowValid({ issuedAt: 1000, expiresAt: 61_000 }, 2000);
 */
export const requestWindowValid = (claims: Pick<SignedRequestClaims, 'issuedAt' | 'expiresAt'>, now: number): boolean =>
    claims.expiresAt > claims.issuedAt &&
    claims.expiresAt - claims.issuedAt <= trustProfile.requestLifetimeMs &&
    claims.issuedAt <= now + trustProfile.clockSkewMs &&
    now < claims.expiresAt + trustProfile.clockSkewMs;
