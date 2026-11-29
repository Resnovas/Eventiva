/**
 * @file tests/integrations/http-client/src/credential.spec.ts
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
import * as HttpClientResponse from '@effect/platform/HttpClientResponse';
import { describe, expect, it } from '@effect/vitest';
import { Caller } from '@eventiva/contracts/caller';
import {
    CredentialDenied,
    CredentialHandle,
    CredentialId,
    CredentialResolver,
    CredentialRevoked,
} from '@eventiva/contracts/credential';
import { SessionId, SubjectId, TenantId } from '@eventiva/contracts/ids';
import { CurrentTenant } from '@eventiva/contracts/storage';
import { withCredential } from '@eventiva/integrations.http-client/credential';
import { Effect, Layer, Redacted, Ref, Schema } from 'effect';

const tenant = TenantId.make('019b0000-0000-7000-8000-000000000501');
const caller = {
    subject: SubjectId.make('019b0000-0000-7000-8000-000000000502'),
    tenant,
    kind: 'first-party-agent' as const,
    session: SessionId.make('019b0000-0000-7000-8000-000000000503'),
};
const handle = Schema.decodeUnknownSync(CredentialHandle)({
    id: Schema.decodeUnknownSync(CredentialId)('019b0000-0000-7000-8000-000000000510'),
    tenant,
    scope: 'user',
    endpoint: 'https://api.example.test',
    label: 'partner',
});

describe(
    'withCredential HttpClient transformer',
    /** Verify per-call handle resolution and pre-send failure gating. */ () => {
        it.effect(
            'injects resolved secret headers per call and stops before sending when revoked or malformed',
            /** Verify default Bearer scheme, custom raw header, invalid header/URL rejection and revocation before send. */ () =>
                Effect.gen(
                    /** Exercise stubbed HttpClient send counts against live resolver state. */ function* () {
                        const sent = yield* Ref.make<
                            ReadonlyArray<{ readonly header: string | undefined; readonly url: string }>
                        >([]);
                        const revoked = yield* Ref.make(false);
                        const stub = HttpClient.make(
                            /** Record outbound headers without touching the network. */ (request) =>
                                Ref.update(
                                    sent,
                                    /** Append observed authorization header and URL. */ (rows) => [
                                        ...rows,
                                        {
                                            header: request.headers['authorization'] ?? request.headers['x-api-key'],
                                            url: request.url,
                                        },
                                    ]
                                ).pipe(
                                    Effect.as(
                                        HttpClientResponse.fromWeb(
                                            request,
                                            new Response(JSON.stringify({ ok: true }), { status: 200 })
                                        )
                                    )
                                )
                        );
                        const resolver = Layer.succeed(CredentialResolver, {
                            /** Resolve live secret or fail with CredentialRevoked/CredentialDenied. */
                            resolve: (requested, origin) =>
                                Effect.gen(
                                    /** Check live revocation flag and origin before returning Redacted secret. */ function* () {
                                        if (origin !== requested.endpoint)
                                            return yield* new CredentialDenied({ reason: 'origin-mismatch' });
                                        if (yield* Ref.get(revoked))
                                            return yield* new CredentialRevoked({ id: requested.id });
                                        return Redacted.make('HTTP_CLIENT_SECRET_CANARY');
                                    }
                                ),
                        });
                        const env = Layer.mergeAll(
                            resolver,
                            Layer.succeed(Caller, caller),
                            Layer.succeed(CurrentTenant, { id: tenant })
                        );
                        const authed = withCredential(stub, { handle });
                        const ok = yield* authed.get('https://api.example.test/v1/orders').pipe(Effect.provide(env));
                        expect(ok.status).toBe(200);
                        const custom = withCredential(stub, { handle, header: 'x-api-key', scheme: '' });
                        const customOk = yield* custom.get('https://api.example.test/v1/raw').pipe(Effect.provide(env));
                        expect(customOk.status).toBe(200);
                        expect(yield* Ref.get(sent)).toEqual([
                            { header: 'Bearer HTTP_CLIENT_SECRET_CANARY', url: 'https://api.example.test/v1/orders' },
                            { header: 'HTTP_CLIENT_SECRET_CANARY', url: 'https://api.example.test/v1/raw' },
                        ]);

                        const badHeader = yield* withCredential(stub, { handle, header: 'bad header!' })
                            .get('https://api.example.test/v1/orders')
                            .pipe(Effect.provide(env), Effect.flip);
                        expect(badHeader).toMatchObject({ _tag: 'CredentialDenied', reason: 'invalid-request' });

                        const badUrl = yield* authed.get('not-a-valid-url').pipe(Effect.provide(env), Effect.flip);
                        expect(badUrl).toMatchObject({ _tag: 'CredentialDenied', reason: 'invalid-endpoint' });

                        const wrongOrigin = yield* authed
                            .get('https://evil.example.test/v1/orders')
                            .pipe(Effect.provide(env), Effect.flip);
                        expect(wrongOrigin).toMatchObject({ _tag: 'CredentialDenied', reason: 'origin-mismatch' });

                        yield* Ref.set(revoked, true);
                        const afterRevoke = yield* authed
                            .get('https://api.example.test/v1/orders')
                            .pipe(Effect.provide(env), Effect.flip);
                        expect(afterRevoke).toMatchObject({ _tag: 'CredentialRevoked', id: handle.id });
                        expect(yield* Ref.get(sent)).toHaveLength(2);
                    }
                )
        );
    }
);
