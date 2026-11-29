/**
 * @file packages/integrations/http-client/src/credential.ts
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

import * as HttpClient from '@effect/platform/HttpClient';
import * as HttpClientRequest from '@effect/platform/HttpClientRequest';
import type { Caller } from '@eventiva/contracts/caller';
import {
    CredentialDenied,
    CredentialResolver,
    parseCredentialOrigin,
    type CredentialError,
    type CredentialHandle,
} from '@eventiva/contracts/credential';
import type { CurrentTenant } from '@eventiva/contracts/storage';
import { Effect, Redacted, Schema } from 'effect';

/**
 * Options controlling how a resolved credential is attached to an outgoing HTTP request.
 *
 * @since 0.0.1
 * @example
 * const options: CredentialHttpOptions = { handle, header: 'authorization', scheme: 'Bearer' };
 */
export interface CredentialHttpOptions {
    readonly handle: CredentialHandle;
    readonly header?: string;
    readonly scheme?: string;
}

const HeaderName = Schema.String.pipe(Schema.pattern(/^[A-Za-z0-9-]+$/), Schema.maxLength(64));

/**
 * Extract the origin from a request URL without retaining credentials, path or query in diagnostics.
 *
 * @param rawUrl - Outgoing request URL text.
 * @returns Normalized credential origin or `CredentialDenied`.
 */
const requestOrigin = (rawUrl: string): Effect.Effect<string, CredentialDenied> =>
    Schema.decodeUnknown(Schema.URL)(rawUrl).pipe(
        Effect.mapError(
            /**
             * Never retain the raw outgoing URL in credential error diagnostics.
             *
             * @returns Bounded `CredentialDenied` with reason `invalid-endpoint`.
             */
            () => new CredentialDenied({ reason: 'invalid-endpoint' })
        ),
        Effect.flatMap(
            /**
             * Validate that the extracted origin itself obeys the credential transport policy.
             *
             * @param parsed - Decoded URL instance.
             * @returns Normalized origin string.
             */
            (parsed) => parseCredentialOrigin(parsed.origin)
        )
    );

/**
 * Wrap an `@effect/platform` `HttpClient` so every outgoing request resolves the opaque `CredentialHandle` freshly at
 * call time through `CredentialResolver` and injects the secret only into the outbound HTTP header. Revoked, expired
 * or mismatched handles fail before any network send occurs.
 *
 * @since 0.0.1
 * @param client - The underlying `HttpClient` used to execute the authorized outbound request.
 * @param options - The opaque credential handle and optional header name (default `authorization`) and scheme (default `Bearer`).
 * @returns An `HttpClient` whose error channel includes `CredentialError` and whose environment requires `CredentialResolver | Caller | CurrentTenant`.
 * @fails {CredentialError} Fails with `CredentialRevoked`, `CredentialExpired`, `CredentialDenied` or `CredentialUnavailable` before sending the request.
 * @example
 * const authorized = withCredential(client, { handle });
 * const response = yield* authorized.get('https://api.example.test/v1/items');
 */
export const withCredential = <E, R>(
    client: HttpClient.HttpClient.With<E, R>,
    options: CredentialHttpOptions
): HttpClient.HttpClient.With<E | CredentialError, R | CredentialResolver | Caller | CurrentTenant> =>
    HttpClient.mapRequestEffect(
        client,
        /**
         * Resolve the opaque handle against the outgoing request's origin immediately before transmission.
         *
         * @param request - Outgoing HTTP request awaiting credential injection.
         * @returns Request augmented with the resolved credential header.
         */
        (request) =>
            Effect.gen(
                /** Validate header name, check request origin against handle, resolve secret and attach header. */ function* () {
                    const headerName = yield* Schema.decodeUnknown(HeaderName)(options.header ?? 'authorization').pipe(
                        Effect.mapError(
                            /**
                             * Reject malformed header names safely.
                             *
                             * @returns Bounded `CredentialDenied` with reason `invalid-request`.
                             */
                            () => new CredentialDenied({ reason: 'invalid-request' })
                        )
                    );
                    const origin = yield* requestOrigin(request.url);
                    const resolver = yield* CredentialResolver;
                    const secret = yield* resolver.resolve(options.handle, origin);
                    const scheme = options.scheme ?? 'Bearer';
                    const value = scheme.length > 0 ? `${scheme} ${Redacted.value(secret)}` : Redacted.value(secret);
                    return HttpClientRequest.setHeader(request, headerName, value);
                }
            )
    );
