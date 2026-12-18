/**
 * @file packages/contracts/src/credential.ts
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

import { Context, Effect, Layer, Redacted, Schema } from 'effect';
import { define, RateLimits } from './action.ts';
import type { Caller } from './caller.ts';
import { TenantId } from './ids.ts';
import { declareResource } from './resource.ts';
import { type CurrentTenant, EpochMillis, UuidV7 } from './storage.ts';

const strict = { parseOptions: { onExcessProperty: 'error' } } as const;

/**
 * Who a credential belongs to: one `user` in the tenant or the whole `tenant`.
 *
 * @since 0.0.1
 * @example
 * const scope = yield* Schema.decodeUnknown(CredentialScope)('user');
 */
export const CredentialScope = Schema.Literal('user', 'tenant');
/**
 * A decoded `CredentialScope`.
 *
 * @since 0.0.1
 * @example
 * const scope: CredentialScope = 'user';
 */
export type CredentialScope = typeof CredentialScope.Type;

/**
 * A lower-case RFC 9562 UUIDv7 identifying one stored credential record.
 *
 * @since 0.0.1
 * @example
 * const id = yield* Schema.decodeUnknown(CredentialId)('019b0000-0000-7000-8000-000000000010');
 */
export const CredentialId = UuidV7;
/**
 * A decoded `CredentialId`.
 *
 * @since 0.0.1
 * @example
 * const id: CredentialId = yield* Schema.decodeUnknown(CredentialId)('019b0000-0000-7000-8000-000000000010');
 */
export type CredentialId = typeof CredentialId.Type;

/**
 * A bounded human-readable credential label; never store secret material here.
 *
 * @since 0.0.1
 * @example
 * const label = yield* Schema.decodeUnknown(CredentialLabel)('billing-webhook');
 */
export const CredentialLabel = Schema.String.pipe(Schema.minLength(1), Schema.maxLength(128));

/**
 * A bare HTTPS origin or loopback HTTP origin (`http://127.0.0.1`, `http://localhost`, `http://[::1]`) with no
 * embedded userinfo, path, query or fragment.
 *
 * @since 0.0.1
 * @example
 * const origin = yield* parseCredentialOrigin('https://api.example.test');
 */
export const CredentialOrigin = Schema.URL.pipe(
    Schema.filter(
        /**
         * Permit only bare HTTPS origins or bare loopback HTTP origins without credentials, path, query or fragment.
         *
         * @param url - The parsed URL candidate.
         * @returns Whether the URL is an accepted credential endpoint origin.
         */
        (url) =>
            (url.protocol === 'https:' ||
                (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) &&
            url.username === '' &&
            url.password === '' &&
            url.search === '' &&
            url.hash === '' &&
            url.pathname === '/'
    )
);

/**
 * An opaque handle returned to agents and tools instead of secret material. The handle carries identity and endpoint
 * binding only, never plaintext or ciphertext.
 *
 * @since 0.0.1
 * @example
 * const handle = yield* Schema.decodeUnknown(CredentialHandle)({
 *     id: '019b0000-0000-7000-8000-000000000010',
 *     tenant: '019b0000-0000-7000-8000-000000000001',
 *     scope: 'user',
 *     endpoint: 'https://api.example.test',
 *     label: 'primary',
 * });
 */
export const CredentialHandle = Schema.Struct({
    id: CredentialId,
    tenant: TenantId,
    scope: CredentialScope,
    endpoint: Schema.String,
    label: CredentialLabel,
}).annotations(strict);
/**
 * A decoded opaque `CredentialHandle`.
 *
 * @since 0.0.1
 * @example
 * const endpoint: string = handle.endpoint;
 */
export type CredentialHandle = typeof CredentialHandle.Type;

/**
 * Typed failure returned whenever a caller attempts to resolve or use a revoked credential handle.
 *
 * @since 0.0.1
 * @example
 * return yield* new CredentialRevoked({ id });
 */
export class CredentialRevoked extends Schema.TaggedError<CredentialRevoked>()('CredentialRevoked', {
    id: CredentialId,
}) {}

/**
 * Typed failure returned whenever a credential handle has reached or passed its exclusive expiry timestamp.
 *
 * @since 0.0.1
 * @example
 * return yield* new CredentialExpired({ id });
 */
export class CredentialExpired extends Schema.TaggedError<CredentialExpired>()('CredentialExpired', {
    id: CredentialId,
}) {}

/**
 * Closed failure for invalid credential requests, mismatched tenant/owner/origin bindings, or missing handles.
 * Never retains secret values, ciphertexts or raw URLs.
 *
 * @since 0.0.1
 * @example
 * return yield* new CredentialDenied({ reason: 'origin-mismatch' });
 */
export class CredentialDenied extends Schema.TaggedError<CredentialDenied>()('CredentialDenied', {
    reason: Schema.Literal(
        'invalid-request',
        'invalid-endpoint',
        'invalid-expiry',
        'unauthorized',
        'owner-mismatch',
        'origin-mismatch',
        'tenant-mismatch',
        'not-found'
    ),
}) {}

/**
 * Closed infrastructure failure when no secret sealer is composed or persistence fails. Never retains secret material
 * or underlying storage/crypto diagnostics.
 *
 * @since 0.0.1
 * @example
 * return yield* new CredentialUnavailable({ reason: 'sealer-unavailable' });
 */
export class CredentialUnavailable extends Schema.TaggedError<CredentialUnavailable>()('CredentialUnavailable', {
    reason: Schema.Literal('sealer-unavailable', 'storage'),
}) {}

/**
 * Closed action-boundary error union for `credentials.create`, `credentials.revoke` and `credentials.describe`.
 *
 * @since 0.0.1
 * @example
 * return yield* new CredentialActionFailure({ reason: 'denied' });
 */
export class CredentialActionFailure extends Schema.TaggedError<CredentialActionFailure>()('CredentialActionFailure', {
    reason: Schema.Literal(
        'invalid-request',
        'invalid-endpoint',
        'invalid-expiry',
        'denied',
        'not-found',
        'already-revoked',
        'conflict',
        'sealer-unavailable',
        'storage'
    ),
}) {}

/**
 * Union of every typed failure `CredentialResolver.resolve` can return.
 *
 * @since 0.0.1
 * @example
 * const isRevoked = (error: CredentialError): boolean => error._tag === 'CredentialRevoked';
 */
export type CredentialError = CredentialRevoked | CredentialExpired | CredentialDenied | CredentialUnavailable;

/**
 * Normalize and validate an endpoint origin string into its canonical `url.origin` form, rejecting paths, query
 * strings, fragments, embedded credentials and non-loopback plain HTTP.
 *
 * @since 0.0.1
 * @param raw - The untrusted endpoint origin string.
 * @returns An Effect succeeding with the canonical origin string (e.g. `https://api.example.test`).
 * @fails {CredentialDenied} With reason `invalid-endpoint` without retaining the rejected input.
 * @example
 * const origin = yield* parseCredentialOrigin('https://api.example.test');
 */
export const parseCredentialOrigin = (raw: string): Effect.Effect<string, CredentialDenied> =>
    Schema.decodeUnknown(CredentialOrigin)(raw).pipe(
        Effect.map(
            /**
             * Project only the canonical scheme-host-port origin string.
             *
             * @param url - The validated URL.
             * @returns Its canonical origin string.
             */
            (url) => url.origin
        ),
        Effect.mapError(
            /**
             * Never retain the rejected endpoint text in public errors.
             *
             * @returns A sanitized `invalid-endpoint` denial.
             */
            () => new CredentialDenied({ reason: 'invalid-endpoint' })
        )
    );

/**
 * Authenticated context bound into sealed secret records so ciphertext cannot be transplanted across tenants or ids.
 *
 * @since 0.0.1
 * @example
 * const context: SecretSealContext = { tenant, id };
 */
export interface SecretSealContext {
    readonly tenant: TenantId;
    readonly id: CredentialId;
}

/**
 * Port for encrypting and decrypting secret values at rest without coupling core packages to a vendor KMS or Node
 * crypto primitive. Production compositions must supply an approved sealer; the default fails closed.
 *
 * @since 0.0.1
 * @example
 * const ciphertext = yield* (yield* SecretSealer).seal(Redacted.make('secret'), { tenant, id });
 */
export class SecretSealer extends Context.Tag('@eventiva/contracts/SecretSealer')<
    SecretSealer,
    {
        /** Seal plaintext into opaque ciphertext bound to the tenant and credential identifier. */
        readonly seal: (
            plaintext: Redacted.Redacted<string>,
            context: SecretSealContext
        ) => Effect.Effect<string, CredentialUnavailable>;
        /** Open previously sealed ciphertext back into a Redacted value, verifying its bound context. */
        readonly open: (
            ciphertext: string,
            context: SecretSealContext
        ) => Effect.Effect<Redacted.Redacted<string>, CredentialUnavailable>;
    }
>() {}

/**
 * Default fail-closed `SecretSealer` layer. Rejects every seal and open attempt with `sealer-unavailable` until an
 * owner-approved production sealer is explicitly composed.
 *
 * @since 0.0.1
 * @example
 * const layer = SecretSealerFailClosed;
 */
export const SecretSealerFailClosed: Layer.Layer<SecretSealer> = Layer.succeed(SecretSealer, {
    /**
     * Refuse to store plaintext or invent an unapproved production cipher.
     *
     * @returns A failed Effect reporting `sealer-unavailable`.
     */
    seal: () => Effect.fail(new CredentialUnavailable({ reason: 'sealer-unavailable' })),
    /**
     * Refuse to open ciphertext without an approved sealer implementation.
     *
     * @returns A failed Effect reporting `sealer-unavailable`.
     */
    open: () => Effect.fail(new CredentialUnavailable({ reason: 'sealer-unavailable' })),
});

/**
 * Port used by outbound HTTP clients to resolve an opaque `CredentialHandle` to a `Redacted` secret at call time.
 * Implementations must reread persisted state on every call so revocations and expiries take effect immediately.
 *
 * @since 0.0.1
 * @example
 * const secret = yield* (yield* CredentialResolver).resolve(handle, 'https://api.example.test');
 */
export class CredentialResolver extends Context.Tag('@eventiva/contracts/CredentialResolver')<
    CredentialResolver,
    {
        /** Resolve a handle for the current caller, tenant and target origin without exposing plaintext outside Redacted. */
        readonly resolve: (
            handle: CredentialHandle,
            targetOrigin: string
        ) => Effect.Effect<Redacted.Redacted<string>, CredentialError, Caller | CurrentTenant>;
    }
>() {}

/**
 * The `credentials.secret` resource declaration storing sealed ciphertext and binding metadata inside existing
 * tenant-scoped Resources. Never stores plaintext secrets.
 *
 * @since 0.0.1
 * @example
 * const resource = yield* credentialResource;
 */
export const credentialResource = declareResource({
    id: 'credentials.secret',
    owner: 'credentials',
    moduleVersion: '1.0.0',
    fields: {
        binding: { type: 'text', optional: false },
        scope: { type: 'text', optional: false },
        owner: { type: 'text', optional: true },
        endpoint: { type: 'text', optional: false },
        label: { type: 'text', optional: false },
        ciphertext: { type: 'text', optional: false },
        createdAt: { type: 'integer', optional: false },
        expiresAt: { type: 'integer', optional: false },
        revokedAt: { type: 'integer', optional: true },
    },
});

/**
 * Public non-secret handle output returned by `credentials.create`. Contains no secret material or ciphertext.
 *
 * @since 0.0.1
 * @example
 * const output = yield* Schema.decodeUnknown(CredentialCreateOutput)({
 *     id: '019b0000-0000-7000-8000-000000000010',
 *     tenant: '019b0000-0000-7000-8000-000000000001',
 *     scope: 'user',
 *     endpoint: 'https://api.example.test',
 *     label: 'primary',
 *     createdAt: 1000,
 *     expiresAt: 61000,
 * });
 */
export const CredentialCreateOutput = Schema.Struct({
    id: Schema.String,
    tenant: Schema.String,
    scope: CredentialScope,
    endpoint: Schema.String,
    label: Schema.String,
    createdAt: Schema.Int,
    expiresAt: Schema.Int,
}).annotations(strict);

/**
 * Public non-secret metadata output returned by `credentials.describe`. Contains no secret material or ciphertext.
 *
 * @since 0.0.1
 * @example
 * const output = yield* Schema.decodeUnknown(CredentialDescribeOutput)({
 *     id: '019b0000-0000-7000-8000-000000000010',
 *     tenant: '019b0000-0000-7000-8000-000000000001',
 *     scope: 'user',
 *     endpoint: 'https://api.example.test',
 *     label: 'primary',
 *     createdAt: 1000,
 *     expiresAt: 61000,
 *     revoked: false,
 * });
 */
export const CredentialDescribeOutput = Schema.Struct({
    id: Schema.String,
    tenant: Schema.String,
    scope: CredentialScope,
    endpoint: Schema.String,
    label: Schema.String,
    createdAt: Schema.Int,
    expiresAt: Schema.Int,
    revoked: Schema.Boolean,
}).annotations(strict);

/**
 * Public output returned by `credentials.revoke`.
 *
 * @since 0.0.1
 * @example
 * const output = yield* Schema.decodeUnknown(CredentialRevokeOutput)({
 *     id: '019b0000-0000-7000-8000-000000000010',
 *     revokedAt: 5000,
 * });
 */
export const CredentialRevokeOutput = Schema.Struct({
    id: Schema.String,
    revokedAt: Schema.Int,
}).annotations(strict);

/**
 * The `credentials.create` write-only action: seal a secret bound to an endpoint, scope, owner and expiry and return
 * only its opaque handle metadata.
 *
 * @since 0.0.1
 * @access credentials.create The server authorizer requires this permission on every invocation.
 * @example
 * const handle = yield* host.invoke(credentialsCreate.name, { id, scope: 'user', endpoint, label: 'api', secret, expiresAt }, { idempotencyKey: 'cred-1' });
 */
export const credentialsCreate = define('credentials.create', {
    version: 1,
    description: 'Store a sealed write-only secret bound to an endpoint and return only its opaque handle metadata.',
    input: Schema.Struct({
        id: Schema.String,
        scope: CredentialScope,
        endpoint: Schema.String,
        label: Schema.String,
        secret: Schema.String,
        expiresAt: Schema.Int,
    }).annotations(strict),
    output: CredentialCreateOutput,
    error: CredentialActionFailure,
    permission: 'credentials.create',
    sideEffect: 'write',
    rateLimit: RateLimits.sensitive,
    sensitive: true,
    offline: 'online-only',
    flag: 'credentials.enabled',
});

/**
 * The `credentials.revoke` action: permanently revoke a stored credential so subsequent resolution fails with
 * `CredentialRevoked`.
 *
 * @since 0.0.1
 * @access credentials.revoke The server authorizer requires this permission on every invocation.
 * @example
 * const revoked = yield* host.invoke(credentialsRevoke.name, { id }, { idempotencyKey: 'cred-revoke-1' });
 */
export const credentialsRevoke = define('credentials.revoke', {
    version: 1,
    description: 'Revoke a stored credential handle so subsequent outbound calls fail closed.',
    input: Schema.Struct({ id: Schema.String }).annotations(strict),
    output: CredentialRevokeOutput,
    error: CredentialActionFailure,
    permission: 'credentials.revoke',
    sideEffect: 'write',
    rateLimit: RateLimits.sensitive,
    sensitive: true,
    offline: 'online-only',
    flag: 'credentials.enabled',
});

/**
 * The `credentials.describe` read action: inspect non-secret metadata and revocation state for a credential handle.
 * Never returns plaintext or ciphertext.
 *
 * @since 0.0.1
 * @access credentials.describe The server authorizer requires this permission on every invocation.
 * @example
 * const metadata = yield* host.invoke(credentialsDescribe.name, { id });
 */
export const credentialsDescribe = define('credentials.describe', {
    version: 1,
    description: 'Inspect non-secret handle metadata and revocation state for a stored credential.',
    input: Schema.Struct({ id: Schema.String }).annotations(strict),
    output: CredentialDescribeOutput,
    error: CredentialActionFailure,
    permission: 'credentials.describe',
    sideEffect: 'read',
    rateLimit: RateLimits.sensitive,
    sensitive: true,
    offline: 'online-only',
    flag: 'credentials.enabled',
});

/**
 * Re-export `EpochMillis` validation helper used by runtime credential expiry checks.
 *
 * @since 0.0.1
 * @example
 * const valid = yield* Schema.decodeUnknown(CredentialEpochMillis)(Date.now() + 60_000);
 */
export const CredentialEpochMillis = EpochMillis;
