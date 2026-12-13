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
import { canonicalSlots, isCanonicalText } from './canonical-input.ts';
import { TenantId } from './ids.ts';
import { SecurityProfile } from './security.ts';
import { type Assurance, TrustEvidence, type TrustPolicy } from './trust.ts';

/**
 * Concrete EVE-251 trust profile `eventiva.trust.v1`, approved by Jonathan on
 * 2026-11-18 (see docs/planning/decisions.md, "Concrete trust and marketplace
 * parameters"). Every value here is a sealed core choice: modules and tenants may
 * shorten windows or raise floors in their own policy, never relax them.
 * Fields ending in `Ms` are milliseconds and fields ending in `Bytes` are raw byte lengths.
 *
 * @since 0.0.1
 * @example
 * const brokerFloor = now - trustProfile.evidenceMaxAgeMs.broker;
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
 * Unpadded base64url of an exact byte length, so truncated or padded encodings are refused before crypto runs.
 *
 * @param length - The decoded byte length the text must encode.
 * @returns A string schema admitting exactly `ceil(length * 4 / 3)` base64url characters; unused trailing bits are not checked.
 */
const Bytes = (length: number) =>
    Schema.String.pipe(Schema.pattern(new RegExp(`^[A-Za-z0-9_-]{${Math.ceil((length * 4) / 3)}}$`)));
const Base64Url = Schema.String.pipe(Schema.pattern(/^[A-Za-z0-9_-]*$/), Schema.maxLength(16_777_216));

/**
 * Versioned reference to a KMS-held key-encryption key. The key itself never leaves the KMS.
 * The version is a positive safe integer and excess properties are refused.
 *
 * @since 0.0.1
 * @example
 * const kek = Schema.decodeUnknownSync(KekReference)({ kek: '019b0000-0000-7000-8000-000000000003', kekVersion: 1 });
 */
export const KekReference = Schema.Struct({ kek: Schema.UUID, kekVersion: Version }).annotations(strict);
/**
 * A decoded KEK reference: the KEK's UUID and the exact version that wraps or unwraps a data key.
 *
 * @since 0.0.1
 * @example
 * const kek: KekReference = { kek: kekId, kekVersion: 1 };
 */
export type KekReference = typeof KekReference.Type;

/**
 * Record identity bound into AES-GCM additional data and the KMS encryption context. Vault stays client-side.
 * Changing any field makes `openRecord` fail with `decrypt`; excess properties are refused.
 *
 * @since 0.0.1
 * @example
 * const valid = Schema.is(RecordBinding)({ tenant, resource: 'marketplace.quote', recordId, recordVersion: 1, profile: 'restricted' });
 */
export const RecordBinding = Schema.Struct({
    tenant: TenantId,
    resource: Name,
    recordId: Schema.UUID,
    recordVersion: Version,
    profile: SecurityProfile.pipe(
        Schema.filter(
            /**
             * Refuse vault records: zero-knowledge data must never become server-decryptable.
             *
             * @param profile - The record's decoded security profile.
             * @returns `true` for every profile except `vault`.
             */
            (profile) => profile !== 'vault'
        )
    ),
}).annotations(strict);
/**
 * A decoded record binding, never for a `vault` record.
 *
 * @since 0.0.1
 * @example
 * const binding: RecordBinding = { tenant, resource: 'marketplace.quote', recordId, recordVersion: 1, profile: 'restricted' };
 */
export type RecordBinding = typeof RecordBinding.Type;

/**
 * One sealed record version. The header is authenticated; only the ciphertext is confidential.
 * The version, algorithm, binding, KEK reference and DEK id form that header. `iv` and `tag` must
 * encode exactly 12 and 16 bytes; `wrappedDek` and `ciphertext` are unpadded base64url of at most
 * 16,777,216 characters. Excess properties are refused.
 *
 * @since 0.0.1
 * @example
 * const valid = Schema.is(EncryptedRecord)(stored);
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
 * A decoded sealed record version, as `sealRecord` returns it and `openRecord` reads it.
 *
 * @since 0.0.1
 * @example
 * const record: EncryptedRecord = yield* sealRecord(binding, kek, plaintext);
 */
export type EncryptedRecord = typeof EncryptedRecord.Type;

/**
 * The signed M2 request header. `payloadDigest` is SHA-256 of the exact envelope bytes sent.
 * Times are epoch milliseconds. The schema checks shape only: `requestWindowValid` checks the
 * lifetime and skew, and the verifier checks the audience, digest and signature.
 *
 * @since 0.0.1
 * @example
 * const claims = Schema.decodeUnknownSync(SignedRequestClaims)(header);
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
 * Decoded M2 request claims, before or after signature verification.
 *
 * @since 0.0.1
 * @example
 * const window: Pick<SignedRequestClaims, 'issuedAt' | 'expiresAt'> = { issuedAt: now, expiresAt: now + trustProfile.requestLifetimeMs };
 */
export type SignedRequestClaims = typeof SignedRequestClaims.Type;
/**
 * M2 request claims with a detached 64-byte Ed25519 signature over the `eventiva.m2.v1` signing input
 * of their canonical form. Decoding checks shape only, never the signature; excess properties are refused.
 *
 * @since 0.0.1
 * @example
 * const valid = Schema.is(SignedRequest)(envelope);
 */
export const SignedRequest = Schema.Struct({ claims: SignedRequestClaims, signature: Bytes(64) }).annotations(strict);
/**
 * A decoded signed M2 request, as `signRequest` returns it and `verifyRequest` reads it.
 *
 * @since 0.0.1
 * @example
 * const signed: SignedRequest = yield* signRequest(claims);
 */
export type SignedRequest = typeof SignedRequest.Type;

/**
 * Verifier evidence with a detached Ed25519 signature by the gate's own evidence key.
 * The 64-byte signature covers the `eventiva.evidence.v1` signing input of the canonical evidence;
 * decoding checks shape only, and excess properties are refused.
 *
 * @since 0.0.1
 * @example
 * const valid = Schema.is(SignedEvidence)(response);
 */
export const SignedEvidence = Schema.Struct({
    evidence: TrustEvidence,
    keyId: Schema.UUID,
    keyVersion: Version,
    signature: Bytes(64),
}).annotations(strict);
/**
 * Decoded signed evidence, as `signEvidence` returns it and `signedEvidenceGate` reads it.
 *
 * @since 0.0.1
 * @example
 * const signed: SignedEvidence = yield* signEvidence(evidence, keyId, 1);
 */
export type SignedEvidence = typeof SignedEvidence.Type;

/**
 * Each signing key has exactly one purpose, so a request key cannot vouch for evidence and vice versa.
 * An evidence key is further limited to the one gate its purpose names.
 *
 * @since 0.0.1
 * @example
 * const valid = Schema.is(KeyPurpose)('evidence-broker');
 */
export const KeyPurpose = Schema.Literal(
    'request',
    'evidence-identity',
    'evidence-resource',
    'evidence-workload',
    'evidence-broker'
);
/**
 * One signing-key purpose: `request`, or `evidence-` followed by the gate it may sign for.
 *
 * @since 0.0.1
 * @example
 * const purpose: KeyPurpose = `evidence-${gate}`;
 */
export type KeyPurpose = typeof KeyPurpose.Type;
/**
 * Public verification metadata from the region's trust directory; never private key material.
 * `publicKey` is a raw 32-byte Ed25519 key. `notBefore` (inclusive) and `notAfter` (exclusive) are
 * epoch milliseconds bounding when the key may have issued a document; excess properties are refused.
 *
 * @since 0.0.1
 * @example
 * const valid = Schema.is(DirectoryKey)(entry);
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
 * Decoded directory metadata for one key version.
 *
 * @since 0.0.1
 * @example
 * const key: DirectoryKey = yield* (yield* TrustDirectory).key(keyId, 1);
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
 * Safe signing, verification, wrapping or decryption refusal.
 * It carries only its closed `reason`, so it can cross a trust boundary without leaking key state.
 *
 * @since 0.0.1
 * @example
 * const failure = new CryptoFailure({ reason: 'unavailable' });
 */
export class CryptoFailure extends CryptoFailureBase {}

/**
 * A fresh data key: plaintext for one seal operation, plus its KMS-wrapped form for storage.
 * `sealRecord` zeroes `plaintext` after one encryption and stores only `wrapped` in the envelope.
 *
 * @since 0.0.1
 * @example
 * const key: DataKey = yield* (yield* KeyManagement).generateDataKey(kek, context);
 */
export interface DataKey {
    readonly plaintext: Uint8Array;
    readonly wrapped: Uint8Array;
}
/**
 * KMS-held KEKs. Implementations must bind `context` as the KMS encryption context and never export the KEK.
 * Both operations fail only with a `CryptoFailure`, which carries no key bytes.
 *
 * @since 0.0.1
 * @example
 * const dek = yield* (yield* KeyManagement).unwrapDataKey(record.kek, wrapped, context);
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
 * KMS-held non-exportable Ed25519 signing keys addressed by id and version.
 * Callers pass the domain-separated `signingInput` bytes; the port signs them as given.
 *
 * @since 0.0.1
 * @example
 * const signature = yield* (yield* SigningKeys).sign(keyId, 1, new TextEncoder().encode(signingInput('eventiva.m2.v1', canonical)));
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
 * Regional trust directory of public keys and revocation state, refreshed within the propagation bound.
 * A returned entry is metadata to check, not acceptance: verifiers still compare its id, version,
 * purpose, service, validity window and revocation flag.
 *
 * @since 0.0.1
 * @example
 * const key = yield* (yield* TrustDirectory).key(claims.keyId, claims.keyVersion);
 */
export class TrustDirectory extends Context.Tag('@eventiva/contracts/TrustDirectory')<
    TrustDirectory,
    {
        /** Return current public metadata for one key version; unknown keys fail rather than default. */
        readonly key: (keyId: string, keyVersion: number) => Effect.Effect<DirectoryKey, CryptoFailure>;
    }
>() {}
/**
 * Safe default: no KMS, signer or directory is composed, so every crypto operation fails closed.
 * It provides all three ports, so a program's requirements are met but every port call fails with `unavailable`.
 *
 * @since 0.0.1
 * @example
 * const refused = sealRecord(binding, kek, plaintext).pipe(Effect.provide(CryptoUnavailable));
 */
export const CryptoUnavailable = Layer.mergeAll(
    Layer.succeed(KeyManagement, {
        /**
         * Refuse to mint data keys without a provisioned KMS.
         *
         * @returns An Effect that never yields a key.
         * @fails {CryptoFailure} Always, with `unavailable`.
         */
        generateDataKey: () => Effect.fail(new CryptoFailure({ reason: 'unavailable' })),
        /**
         * Refuse to unwrap data keys without a provisioned KMS.
         *
         * @returns An Effect that never yields a key.
         * @fails {CryptoFailure} Always, with `unavailable`.
         */
        unwrapDataKey: () => Effect.fail(new CryptoFailure({ reason: 'unavailable' })),
    }),
    Layer.succeed(SigningKeys, {
        /**
         * Refuse to sign without a KMS-held key.
         *
         * @returns An Effect that never yields a signature.
         * @fails {CryptoFailure} Always, with `unavailable`.
         */
        sign: () => Effect.fail(new CryptoFailure({ reason: 'unavailable' })),
    }),
    Layer.succeed(TrustDirectory, {
        /**
         * Treat a missing directory as unknown keys.
         *
         * @returns An Effect that never yields directory metadata.
         * @fails {CryptoFailure} Always, with `unavailable`.
         */
        key: () => Effect.fail(new CryptoFailure({ reason: 'unavailable' })),
    })
);

/**
 * JSON values admitted for canonical signing. The type cannot express the I-JSON limits, so
 * `canonicalize` still refuses non-finite numbers, lone surrogates and objects that are not plain at run time.
 *
 * @since 0.0.1
 * @example
 * const document: CanonicalValue = { version: 'eventiva.m2.v1', issuedAt: 1_000_000, tags: ['a', 'b'] };
 */
export type CanonicalValue =
    string | number | boolean | null | ReadonlyArray<CanonicalValue> | { readonly [key: string]: CanonicalValue };

/**
 * The deepest nesting of arrays and objects `canonicalize` serializes. A deeper document, including a cyclic one, is
 * refused as a whole like any other refused value, instead of exhausting the call stack.
 */
const maxCanonicalDepth = 128;

/** One member of an open array or object: the text written before it and its value. */
type Member = { readonly prefix: string; readonly value: CanonicalValue };

/**
 * An array or object whose members are being serialized. `parts` holds one finished text per member already taken,
 * in output order, and `prefix` is written before the container's own text inside its parent.
 */
interface Container {
    readonly prefix: string;
    readonly open: '[' | '{';
    readonly close: ']' | '}';
    readonly members: ReadonlyArray<Member>;
    readonly parts: Array<string>;
}

/**
 * Refuse holes before reading an inherited index. A missing element has no canonical JSON representation.
 *
 * @param value - The array being serialized.
 * @param prefix - The text written before the array inside its parent.
 * @returns The open container, or undefined for a sparse array.
 */
const openArray = (value: ReadonlyArray<CanonicalValue>, prefix: string): Container | undefined => {
    const members: Array<Member> = [];
    const slots = canonicalSlots(value);
    if (slots === undefined) return undefined;
    for (const slot of slots) {
        const item = value[Number(slot)];
        if (item === undefined) return undefined;
        members.push({ prefix: '', value: item });
    }
    return { prefix, open: '[', close: ']', members, parts: [] };
};

/**
 * Open a plain object from its own enumerable properties, sorted here by key, each written as its JSON key and a colon.
 * A key that is not well formed refuses the object, as it refuses the whole document.
 *
 * @param properties - The object's `Object.entries` pairs, a fresh array this function sorts in place.
 * @param prefix - The text written before the object inside its parent.
 * @returns The open container, or `undefined` when a key is refused.
 */
const openObject = (properties: Array<[string, CanonicalValue]>, prefix: string): Container | undefined => {
    const entries = properties.sort(
        /**
         * RFC 8785 orders properties by UTF-16 code units, which is JavaScript's `<` on strings.
         * Keys are unique, so equality never occurs.
         *
         * @param left - The first property, as a key and value pair.
         * @param left."0" - The first property's key.
         * @param right - The second property, as a key and value pair.
         * @param right."0" - The second property's key.
         * @returns `-1` when the first key sorts before the second, otherwise `1`.
         */
        ([a], [b]) => (a < b ? -1 : 1)
    );
    const members: Array<Member> = [];
    for (const [key, item] of entries) {
        if (!isCanonicalText(key)) return undefined;
        members.push({ prefix: `${JSON.stringify(key)}:`, value: item });
    }
    return { prefix, open: '{', close: '}', members, parts: [] };
};

/**
 * Serialize a scalar, or open an array or plain object for its members. ECMAScript number serialization is exactly
 * what RFC 8785 specifies, so finite numbers use `JSON.stringify` as is; non-finite numbers have no JSON form and are
 * refused. Strings must be well formed. Anything else, such as `undefined`, a function, a bigint or a class instance,
 * is refused.
 *
 * @param value - The document, or one member of it.
 * @param prefix - The text written before the value inside its parent.
 * @returns The scalar's canonical text, the open container, or `undefined` when the value is refused.
 */
const openValue = (value: CanonicalValue, prefix: string): string | Container | undefined => {
    if (value === null || typeof value === 'boolean') return JSON.stringify(value);
    if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : undefined;
    if (typeof value === 'string') return isCanonicalText(value) ? JSON.stringify(value) : undefined;
    if (Array.isArray(value)) return openArray(value, prefix);
    if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return undefined;
    return openObject(Object.entries(value), prefix);
};

/**
 * Take the next member of the innermost open container: a scalar adds its text and a nested
 * array or object is opened above it, unless that would exceed `maxCanonicalDepth`.
 *
 * @param stack - The open containers, innermost last.
 * @param top - The innermost open container.
 * @param member - The member of `top` whose turn it is.
 * @returns `false` when the member is refused, which refuses the whole document; otherwise `true`.
 */
const takeMember = (stack: Array<Container>, top: Container, member: Member): boolean => {
    const opened = openValue(member.value, member.prefix);
    if (opened === undefined) return false;
    if (typeof opened === 'string') {
        top.parts.push(`${member.prefix}${opened}`);
        return true;
    }
    if (stack.length >= maxCanonicalDepth) return false;
    stack.push(opened);
    return true;
};

/**
 * RFC 8785 serialization of the admitted subset, depth first over an explicit stack of open containers instead of
 * recursion. A container closes once each of its members has text, and its text joins its parent's parts. One
 * refused member refuses the whole document.
 *
 * @param document - The document to serialize.
 * @returns The canonical JSON text, or `undefined` when a refused value is found.
 */
const jcs = (document: CanonicalValue): string | undefined => {
    const root = openValue(document, '');
    if (root === undefined || typeof root === 'string') return root;
    const stack: Array<Container> = [root];
    for (let top = stack.at(-1); top !== undefined; top = stack.at(-1)) {
        if (top.parts.length < top.members.length) {
            const member = top.members[top.parts.length];
            if (member === undefined || !takeMember(stack, top, member)) return undefined;
            continue;
        }
        stack.pop();
        const text = `${top.prefix}${top.open}${top.parts.join(',')}${top.close}`;
        const parent = stack.at(-1);
        if (parent === undefined) return text;
        parent.parts.push(text);
    }
    return undefined;
};

/**
 * Canonicalize a document with RFC 8785, failing `invalid` for sparse arrays, non-plain objects, lone surrogates or non-finite numbers.
 * The value is read when the Effect runs, not when it is built.
 *
 * @since 0.0.1
 * @param value - The JSON document to sign or verify.
 * @returns An Effect yielding the canonical JSON text.
 * @fails {CryptoFailure} With `invalid` when any part of the document is refused.
 * @example
 * const canonical = yield* canonicalize({ ...claims });
 */
export const canonicalize = (value: CanonicalValue): Effect.Effect<string, CryptoFailure> =>
    Effect.suspend(
        /**
         * Defer serialization so each evaluation canonicalizes the value as it is now.
         * Invalid canonical input is a typed failure, never a signature over a substituted or partial representation.
         *
         * @returns An Effect yielding the canonical text, or failing with the `invalid` refusal.
         */
        () => {
            const text = jcs(value);
            return text === undefined ? Effect.fail(new CryptoFailure({ reason: 'invalid' })) : Effect.succeed(text);
        }
    );

/**
 * Domain-separated signing text: a fixed label and newline, then the canonical document. Sign its UTF-8 bytes.
 * The label keeps a request signature from ever verifying as evidence, and the reverse. It does not
 * check that `canonical` came from `canonicalize`.
 *
 * @since 0.0.1
 * @param domain - `eventiva.m2.v1` for request claims or `eventiva.evidence.v1` for verifier evidence.
 * @param canonical - The document's RFC 8785 text from `canonicalize`.
 * @returns The label, a line feed and the canonical text.
 * @example
 * const text = signingInput('eventiva.evidence.v1', yield* canonicalize(evidence));
 */
export const signingInput = (domain: 'eventiva.m2.v1' | 'eventiva.evidence.v1', canonical: string): string =>
    `${domain}\n${canonical}`;

/**
 * Build the approved trust policy at `now`: each gate's freshness floor is `now` minus its maximum evidence age.
 * All four gates share the one evaluation instant but keep their own limits from `trustProfile.evidenceMaxAgeMs`.
 * It does not validate `now`; `trustPreflight` decodes the policy and refuses an invalid instant.
 *
 * @since 0.0.1
 * @param now - The trusted evaluation instant in epoch milliseconds, never a caller-supplied time.
 * @param minimumAssurance - The policy's assurance floor; `trustPreflight` still applies its own mandatory floors.
 * @returns The policy with `now`, the per-gate `freshAfter` floors and `minimumAssurance`.
 * @example
 * const policy = trustPolicyAt(trustedNow, 'A4');
 */
export const trustPolicyAt = (now: number, minimumAssurance: Assurance): TrustPolicy => {
    /**
     * Clamp at the epoch so early clocks never produce a negative, schema-invalid bound.
     *
     * @param gate - The evidence gate whose maximum age applies.
     * @returns The earliest acceptable evidence time for that gate, never below zero.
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
 * Check a signed request's validity window: bounded lifetime, not issued in the future, not yet expired (both with skew).
 * The lifetime limit and the issuance skew are inclusive; the expiry bound is exclusive.
 *
 * @since 0.0.1
 * @param claims - The request's issue and expiry times in epoch milliseconds.
 * @param now - The verifier's trusted current time in epoch milliseconds.
 * @returns `true` when `expiresAt` follows `issuedAt` by at most `requestLifetimeMs`, `issuedAt` is at most `clockSkewMs` after `now`, and `now` is before `expiresAt` plus `clockSkewMs`.
 * @example
 * const fresh = requestWindowValid(signed.claims, trustedNow);
 */
export const requestWindowValid = (claims: Pick<SignedRequestClaims, 'issuedAt' | 'expiresAt'>, now: number): boolean =>
    claims.expiresAt > claims.issuedAt &&
    claims.expiresAt - claims.issuedAt <= trustProfile.requestLifetimeMs &&
    claims.issuedAt <= now + trustProfile.clockSkewMs &&
    now < claims.expiresAt + trustProfile.clockSkewMs;
