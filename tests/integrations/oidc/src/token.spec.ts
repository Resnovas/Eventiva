/**
 * @file tests/integrations/oidc/src/token.spec.ts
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

import { webcrypto } from 'node:crypto';
import {
    makeOidcVerifier,
    type OidcFetch,
    oidcSessionId,
    oidcVerifierSettings,
    type OidcVerifierInput,
    type OidcVerifierSettings,
} from '@eventiva/integrations.oidc/token';
import { describe, expect, it } from '@effect/vitest';
import { ConfigProvider, Effect, Redacted, Schema } from 'effect';

const issuer = 'https://issuer.test/realms/eventiva';
const settings: typeof OidcVerifierSettings.Encoded = {
    issuer,
    audience: 'eventiva-api',
    clients: ['eventiva-web'],
    algorithms: ['ES256'],
    allowInsecureLoopback: false,
};

/**
 * Encode raw bytes or a JSON-serializable object as unpadded base64url for JWS compact serialization.
 *
 * @param value - Raw byte buffer or plain object to JSON-stringify before encoding.
 * @returns Unpadded base64url-encoded string representation.
 */
const b64 = (value: Uint8Array | object) =>
    Buffer.from(value instanceof Uint8Array ? value : JSON.stringify(value)).toString('base64url');

/**
 * Generate a fresh ECDSA P-256 signing key pair and its tagged public JWK entry.
 *
 * @param kid - Key identifier assigned to the exported public JWK for header selection.
 * @returns Effect yielding the WebCrypto key pair alongside its ES256 signature JWK.
 */
const keyPair = (kid: string) =>
    Effect.promise(
        /**
         * Generate a fresh P-256 key pair per fixture so no static private key lives in the repository.
         *
         * @returns Promise resolving to an extractable ECDSA P-256 signing and verification key pair.
         */
        () => webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
    ).pipe(
        Effect.flatMap(
            /**
             * Export the generated public key as the JWK entry served by the fake issuer.
             *
             * @param pair - Newly generated ECDSA P-256 CryptoKeyPair.
             * @returns Effect yielding the original key pair paired with its tagged public JWK.
             */
            (pair) =>
                Effect.promise(
                    /**
                     * Export the public half of the key pair in JWK format.
                     *
                     * @returns Promise resolving to the raw public JsonWebKey object.
                     */
                    () => webcrypto.subtle.exportKey('jwk', pair.publicKey)
                ).pipe(
                    Effect.map(
                        /**
                         * Attach JWS metadata fields to the exported public JWK for selection by kid.
                         *
                         * @param jwk - Raw public JsonWebKey exported from WebCrypto.
                         * @returns Bundle containing the CryptoKeyPair and the ES256 signature JWK with its kid.
                         */
                        (jwk) => ({
                            pair,
                            jwk: { ...jwk, kid, alg: 'ES256', use: 'sig' },
                        })
                    )
                )
        )
    );

/**
 * Sign a compact JWS token over the given header and payload using ES256.
 *
 * @param key - Private ECDSA signing key used to compute the token signature.
 * @param header - JWS protected header object such as alg, typ, and kid.
 * @param payload - JWT claims payload object to serialize and sign.
 * @returns Effect yielding the three-part compact JWS string.
 */
const sign = (key: webcrypto.CryptoKey, header: object, payload: object) =>
    Effect.promise(
        /**
         * Compute the IEEE P1363 ECDSA SHA-256 signature over the base64url header and payload input.
         *
         * @returns Promise resolving to the raw signature ArrayBuffer.
         */
        () =>
            webcrypto.subtle.sign(
                { name: 'ECDSA', hash: 'SHA-256' },
                key,
                Buffer.from(`${b64(header)}.${b64(payload)}`)
            )
    ).pipe(
        Effect.map(
            /**
             * Concatenate the encoded header, payload, and signature into a compact JWS token.
             *
             * @param signature - Raw IEEE P1363 ECDSA signature bytes from WebCrypto.
             * @returns Dot-delimited compact JWS string.
             */
            (signature) => `${b64(header)}.${b64(payload)}.${b64(new Uint8Array(signature))}`
        )
    );

/**
 * Build a stubbed OidcFetch handler serving discovery and JWKS endpoints for one issuer, where omitted keys simulate a JWKS outage.
 *
 * @param served - Stubbed issuer discovery and JWKS configuration.
 * @param served.issuer - Issuer identifier returned in the OpenID Connect discovery document.
 * @param served.keys - Public JWK entries served from the certs endpoint, or undefined to fail key fetches.
 * @returns Fetch implementation responding only to discovery and JWKS URLs.
 */
const fakeIssuer =
    (served: { issuer: string; keys?: ReadonlyArray<object> }): OidcFetch =>
    /**
     * Answer only the discovery and JWKS endpoints that the OIDC verifier is permitted to call.
     *
     * @param url - Request URL invoked by the OIDC verifier.
     * @returns Promise resolving to a JSON discovery or JWKS Response, or rejecting with a TypeError on outage or unknown paths.
     */
    (url) => {
        // Missing JWKS remains an endpoint outage, not a successful empty key set or a permissive network fallback.
        if (url.endsWith('/.well-known/openid-configuration'))
            return Promise.resolve(
                Response.json({ issuer: served.issuer, jwks_uri: `${issuer}/protocol/openid-connect/certs` })
            );
        if (url.endsWith('/certs') && served.keys !== undefined)
            return Promise.resolve(Response.json({ keys: served.keys }));
        return Promise.reject(new TypeError('fetch failed'));
    };

/** Build a verifier and a token minter around a fresh issuer key. */
const fixture = Effect.gen(
    /** Share one key and verifier across the cases of a test. */ function* () {
        // Fresh signing material prevents key-cache state from another test from deciding a signature-negative case.
        const good = yield* keyPair('k1');
        const now = Math.floor(Date.now() / 1000);
        const claims = {
            iss: issuer,
            sub: 'external-user',
            aud: 'eventiva-api',
            client_id: 'eventiva-web',
            jti: 'token-1',
            iat: now - 5,
            exp: now + 300,
            sid: 'provider-session',
            scope: 'openid eventiva.invoke',
        };
        const header = { alg: 'ES256', typ: 'at+jwt', kid: 'k1' };
        const verifier = yield* makeOidcVerifier(settings, { fetch: fakeIssuer({ issuer, keys: [good.jwk] }) });
        /**
         * Mint a signed access token by merging optional claim and header overrides onto the baseline fixture.
         *
         * @param overrides - Partial JWT claim overrides merged over the default valid claims.
         * @param headerOverrides - Partial JWS header overrides merged over the default ES256 at+jwt header.
         * @param key - Private signing key used to sign the token, defaulting to the fixture issuer key.
         * @returns Effect yielding the compact signed JWS token string.
         */
        const mint = (overrides: object = {}, headerOverrides: object = {}, key = good.pair.privateKey) =>
            sign(key, { ...header, ...headerOverrides }, { ...claims, ...overrides });
        return { verifier, mint, claims, now, good };
    }
);

describe('OIDC access-token verifier', /** Signature, RFC 9068 and Eventiva client/session rules. */ () => {
    it.live(
        'normalizes a valid at+jwt token and derives the Eventiva session from the issuer and sid',
        /**
         * Verify that a valid at+jwt access token normalizes all claims and handles multi-audience and omitted-scope inputs.
         *
         * @returns Effect exercising verification of baseline and multi-audience valid access tokens.
         */
        () =>
            Effect.gen(
                /** Compare every normalized field against values derived independently from the fixture. */ function* () {
                    // Exact objects catch retained provider metadata; the second token isolates multi-audience and absent-scope normalization.
                    const { verifier, mint, now } = yield* fixture;
                    const result = yield* verifier.verify(Redacted.make(yield* mint()));
                    expect(result).toEqual({
                        issuer,
                        subject: 'external-user',
                        audiences: ['eventiva-api'],
                        scopes: ['openid', 'eventiva.invoke'],
                        session: oidcSessionId(issuer, 'provider-session'),
                        clientId: 'eventiva-web',
                        expiresAt: (now + 300) * 1000,
                        notBefore: (now - 5) * 1000,
                    });
                    expect(verifier.issuer).toBe(issuer);
                    const multi = yield* verifier.verify(
                        Redacted.make(yield* mint({ aud: ['other', 'eventiva-api'], nbf: now - 1, scope: undefined }))
                    );
                    expect(multi.audiences).toEqual(['other', 'eventiva-api']);
                    expect(multi.scopes).toEqual([]);
                    expect(multi.notBefore).toBe((now - 1) * 1000);
                }
            )
    );

    it.live(
        'refuses tokens that fail signature, type, issuer, audience, time, client or session rules',
        /**
         * Verify that mutating any single cryptographic, claim, client, or session requirement triggers the expected refusal reason.
         *
         * @returns Effect exercising each single-fault token rejection case against the verifier.
         */
        () =>
            Effect.gen(
                /** Collect each refusal reason so a wrong classification is visible. */ function* () {
                    // Correctly signed bad claims isolate validation, while the same-kid foreign key independently probes cryptographic trust.
                    const { verifier, mint, now } = yield* fixture;
                    const other = yield* keyPair('k1');
                    /**
                     * Verify a raw token string and extract the refusal reason it fails with.
                     *
                     * @param token - Raw compact JWT string to pass to the OIDC verifier.
                     * @returns Effect yielding the closed refusal reason string produced by verification failure.
                     */
                    const reason = (token: string) =>
                        verifier.verify(Redacted.make(token)).pipe(
                            Effect.flip,
                            Effect.map(
                                /**
                                 * Extract the closed refusal reason from the verification error.
                                 *
                                 * @param error - Typed OIDC token verification error.
                                 * @returns Closed refusal reason string classifying why the token was rejected.
                                 */
                                (error) => error.reason
                            )
                        );
                    const valid = yield* mint();
                    const [h, p] = valid.split('.');
                    const cases: ReadonlyArray<readonly [string, string]> = [
                        ['wrong key, same kid', yield* mint({}, {}, other.pair.privateKey)],
                        [
                            'tampered payload',
                            `${h}.${b64({ ...JSON.parse(Buffer.from(p!, 'base64url').toString()), sub: 'admin' })}.${valid.split('.')[2]}`,
                        ],
                        ['alg none', `${b64({ alg: 'none', typ: 'at+jwt' })}.${p}.`],
                        ['generic JWT type', yield* mint({}, { typ: 'JWT' })],
                        ['algorithm outside allowlist', yield* mint({}, { alg: 'ES384' })],
                        ['other issuer', yield* mint({ iss: 'https://attacker.test/realms/eventiva' })],
                        ['issuer with trailing slash', yield* mint({ iss: `${issuer}/` })],
                        ['other audience', yield* mint({ aud: 'other-api' })],
                        ['expired one second ago', yield* mint({ exp: now - 1 })],
                        ['not yet valid', yield* mint({ nbf: now + 60 })],
                        ['missing client_id', yield* mint({ client_id: undefined })],
                        ['missing jti', yield* mint({ jti: undefined })],
                        ['malformed', 'not-a-jwt'],
                    ];
                    for (const [name, token] of cases) expect([name, yield* reason(token)]).toEqual([name, 'invalid']);
                    expect(yield* reason(yield* mint({ client_id: 'other-client' }))).toBe('unsupported-client');
                    expect(yield* reason(yield* mint({ sid: undefined }))).toBe('missing-session');
                    expect(yield* reason(yield* mint({ sid: '' }))).toBe('missing-session');
                }
            )
    );

    it.live(
        'reports a key endpoint outage as unavailable rather than invalid',
        /**
         * Verify that a JWKS fetch outage reports unavailable rather than invalid even when given a properly signed token.
         *
         * @returns Effect exercising token verification when discovery succeeds but the JWKS endpoint fails.
         */
        () =>
            Effect.gen(
                /** A verifier whose key fetch fails must refuse with the outage reason. */ function* () {
                    // Use a valid minted token so an invalid-token error cannot conceal a key-service outage.
                    const { mint } = yield* fixture;
                    const verifier = yield* makeOidcVerifier(settings, { fetch: fakeIssuer({ issuer }) });
                    const error = yield* Effect.flip(verifier.verify(Redacted.make(yield* mint())));
                    expect(error.reason).toBe('unavailable');
                }
            )
    );

    it.effect(
        'fails construction closed for bad settings, insecure issuers and mismatched discovery',
        /**
         * Verify that verifier construction fails closed for invalid settings, insecure issuers, and mismatched or unreachable discovery.
         *
         * @returns Effect exercising configuration validation, discovery mismatch checks, and allowed loopback construction.
         */
        () =>
            Effect.gen(
                /** Collect each configuration refusal reason. */ function* () {
                    // Explicit loopback permission is a narrow exception: it must not authorize arbitrary insecure issuers.
                    const ok = fakeIssuer({ issuer, keys: [] });
                    /**
                     * Attempt to construct an OIDC verifier and extract the configuration refusal reason on failure.
                     *
                     * @param input - Verifier settings under test.
                     * @param fetch - Stubbed fetch handler simulating discovery and JWKS responses.
                     * @returns Effect yielding the closed refusal reason string from verifier construction failure.
                     */
                    const reason = (input: OidcVerifierInput, fetch = ok) =>
                        makeOidcVerifier(input, { fetch }).pipe(
                            Effect.flip,
                            Effect.map(
                                /**
                                 * Extract the closed refusal reason from the verifier construction error.
                                 *
                                 * @param error - Typed OIDC verifier construction error.
                                 * @returns Closed refusal reason string classifying why construction failed.
                                 */
                                (error) => error.reason
                            )
                        );
                    expect(yield* reason({ ...settings, clients: [] })).toBe('invalid-settings');
                    expect(yield* reason({ ...settings, algorithms: ['HS256'] })).toBe('invalid-settings');
                    expect(yield* reason({ ...settings, issuer: 'not a url' })).toBe('invalid-settings');
                    expect(yield* reason({ ...settings, issuer: 'ftp://issuer.test/realm' })).toBe('insecure-issuer');
                    expect(
                        yield* reason({ ...settings, issuer: 'http://issuer.test/realm', allowInsecureLoopback: true })
                    ).toBe('insecure-issuer');
                    expect(yield* reason({ ...settings, issuer: 'http://127.0.0.1:8080/realms/x' })).toBe(
                        'insecure-issuer'
                    );
                    expect(yield* reason(settings, fakeIssuer({ issuer: `${issuer}/other`, keys: [] }))).toBe(
                        'discovery-failed'
                    );
                    expect(
                        yield* reason(
                            settings,
                            /**
                             * Simulate an unreachable OIDC issuer by rejecting every discovery request.
                             *
                             * @returns Rejected promise carrying a network TypeError.
                             */
                            () => Promise.reject(new TypeError('fetch failed'))
                        )
                    ).toBe('discovery-failed');
                    const loopback = 'http://127.0.0.1:8080/realms/x';
                    const local = yield* makeOidcVerifier(
                        { ...settings, issuer: loopback, allowInsecureLoopback: true },
                        { fetch: fakeIssuer({ issuer: loopback, keys: [] }) }
                    );
                    expect(local.issuer).toBe(loopback);
                }
            )
    );

    it('derives distinct, deterministic UUIDv8 session IDs per issuer and sid', /** Pure derivation checks. */ () => {
        const a = oidcSessionId(issuer, 'sid-1');
        expect(oidcSessionId(issuer, 'sid-1')).toBe(a);
        expect(oidcSessionId(issuer, 'sid-2')).not.toBe(a);
        expect(oidcSessionId(`${issuer}2`, 'sid-1')).not.toBe(a);
        // The separator prevents issuer/sid boundary shifting from producing the same input.
        expect(oidcSessionId('ab', 'c')).not.toBe(oidcSessionId('a', 'bc'));
        expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    });

    it.effect(
        'reads settings from configuration with safe defaults',
        /**
         * Verify that oidcVerifierSettings reads configuration values and applies ES256-only and HTTPS-only defaults.
         *
         * @returns Effect exercising configuration parsing against a minimal environment map.
         */
        () =>
            Effect.gen(
                /** Parse a minimal configuration and check the defaults. */ function* () {
                    // Compare the full configuration so defaults cannot silently widen algorithms or permit plaintext transport.
                    const read = yield* oidcVerifierSettings;
                    expect(read).toEqual({
                        issuer,
                        audience: 'eventiva-api',
                        clients: ['eventiva-web', 'eventiva-cli'],
                        algorithms: ['ES256'],
                        allowInsecureLoopback: false,
                    });
                    expect(Schema.is(Schema.Array(Schema.String))(read.clients)).toBe(true);
                }
            ).pipe(
                Effect.withConfigProvider(
                    ConfigProvider.fromMap(
                        new Map([
                            ['OIDC_ISSUER', issuer],
                            ['OIDC_AUDIENCE', 'eventiva-api'],
                            ['OIDC_CLIENTS', 'eventiva-web,eventiva-cli'],
                        ])
                    )
                )
            )
    );
});
