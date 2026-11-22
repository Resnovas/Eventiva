/**
 * @file tests/integrations/http-client/src/action.spec.ts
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

import { createServer } from 'node:http';
import * as FetchHttpClient from '@effect/platform/FetchHttpClient';
import * as HttpClient from '@effect/platform/HttpClient';
import * as HttpClientError from '@effect/platform/HttpClientError';
import * as HttpClientResponse from '@effect/platform/HttpClientResponse';
import { describe, expect, it } from '@effect/vitest';
import { define } from '@eventiva/contracts/action';
import { TenantId } from '@eventiva/contracts/ids';
import {
    discoverHttpActions,
    HttpActionClientFailure,
    HttpActionCredentials,
    invokeHttpAction,
    invokeHttpActionBatch,
} from '@eventiva/integrations.http-client/action';
import { Deferred, Effect, Either, Exit, Fiber, Logger, Redacted, Ref, Schema } from 'effect';

const tenant = TenantId.make('019b0000-0000-7000-8000-000000000501');
const spec = define('fixture.typed', {
    version: 1,
    description: 'Portable codecs only; transformations are not advertised by the current server compiler.',
    input: Schema.Struct({ units: Schema.NumberFromString, adjustment: Schema.Number }),
    output: Schema.Struct({ total: Schema.NumberFromString }),
    permission: 'fixture.invoke',
    sideEffect: 'write',
    offline: 'online-only',
});
const target = { baseUrl: 'http://127.0.0.1:12345', tenant, idempotencyKey: 'chosen-by-caller:7' };
const proof = { proof: Effect.succeed(Redacted.make('PROOF_CANARY')) };
const label = define('fixture.label', {
    version: 1,
    description: 'Distinct positional codec for heterogeneous batch proof.',
    input: Schema.Struct({ label: Schema.String }),
    output: Schema.Struct({ accepted: Schema.BooleanFromString }),
    permission: 'fixture.invoke',
    sideEffect: 'write',
    offline: 'online-only',
});
const batchSpecs = [spec, label] as const;
const batchCalls = [
    { input: { units: 7, adjustment: -2 }, idempotencyKey: 'original:seven' },
    { input: { label: 'asymmetric' }, idempotencyKey: 'original:label' },
] as const;
const batchWire = [
    { output: { total: '35' }, receiptId: 'first' },
    { output: { accepted: 'true' }, receiptId: 'second' },
];
const discovery = {
    openapi: '3.1.0',
    info: { title: 'Private asymmetric inventory', version: '7.2', 'x-note': ['keep', false] },
    paths: {
        '/tenants/{tenant}/actions/fixture.typed': {
            post: { requestBody: { $ref: '#/components/requestBodies/Seven' }, 'x-action': { version: 7 } },
        },
        '/tenants/{tenant}/actions:batch': { post: { 'x-sequential': true } },
    },
    components: {
        schemas: {
            ['__proto__']: { type: 'object', properties: { retained: { const: 17 } } },
            constructor: { type: 'string', enum: ['not an object constructor'] },
            Seven: {
                type: 'object',
                properties: { count: { type: 'integer', minimum: -2 }, label: { type: 'string', pattern: '[{"\\}]' } },
                required: ['count'],
                additionalProperties: false,
                anyOf: [{ $ref: '#/components/schemas/Nine' }, { $ref: 'https://never-fetch.example.test/external' }],
            },
            Nine: { enum: [9, 17], nullable: true },
        },
        securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
        requestBodies: {
            Seven: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Seven' } } } },
        },
    },
    servers: [{ url: 'https://never-send-proof.example.test' }],
    'x-future': { number: 1.25, nil: null, text: '\u00e9', nested: [false, { order: [7, -3] }] },
};

describe('portable canonical HTTP action client', /** Codec tests deliberately do not claim transformed server inventory support. */ () => {
    it.effect(
        'discovers exactly one current-proof GET and preserves detached private JSON without following references or servers',
        /**
         * Asymmetric schemas and extensions distinguish faithful JSON from an erased/generated SDK description.
         *
         * @returns Effect verifying that discovery performs one authenticated GET per invocation and returns detached JSON clones.
         */
        () =>
            Effect.gen(
                /** Independently inspect routing, headers, bytes and per-call snapshots through the public API. */ function* () {
                    // Deliberately advertise hostile destinations: document data must never control credential routing or IO.
                    let attempts = 0;
                    let proofs = 0;
                    const http = HttpClient.make(
                        /**
                         * Only the explicitly trusted origin and canonical tenant may receive current proof.
                         *
                         * @param request - Outgoing HTTP client request generated by discovery.
                         * @returns Effect succeeding with the synthetic discovery JSON response after asserting request invariants.
                         */
                        (request) => {
                            // Count sends independently from proof reads so hidden reference fetches and retries cannot pass.
                            attempts++;
                            expect(request.method).toBe('GET');
                            expect(request.url).toBe(`${target.baseUrl}/tenants/${tenant}/openapi.json`);
                            expect(request.body._tag).toBe('Empty');
                            expect(request.headers.authorization).toBe(`Bearer current-${attempts}`);
                            expect(request.headers).not.toHaveProperty('traceparent');
                            expect(request.headers).not.toHaveProperty('idempotency-key');
                            return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(discovery)));
                        }
                    );
                    const fetch = discoverHttpActions(target).pipe(
                        Effect.provideService(HttpClient.HttpClient, http),
                        Effect.provideService(HttpActionCredentials, {
                            proof: Effect.sync(
                                /**
                                 * Each explicit refresh must consult the protected store again.
                                 *
                                 * @returns Redacted bearer token carrying the incremented proof counter for this discovery attempt.
                                 */
                                () => Redacted.make(`current-${++proofs}`)
                            ),
                        })
                    );
                    const first = yield* fetch;
                    const second = yield* fetch;
                    expect(first).toEqual(discovery);
                    expect(second).toEqual(discovery);
                    expect(first).not.toBe(second);
                    expect(first.components.schemas).not.toBe(second.components.schemas);
                    expect(Object.hasOwn(first.components.schemas ?? {}, '__proto__')).toBe(true);
                    Object.defineProperty(first.info, 'title', { value: 'caller-local edit' });
                    Object.defineProperty(first.paths, '/caller-local', { value: { post: {} } });
                    expect(second).toEqual(discovery);
                    expect(attempts).toBe(2);
                    expect(proofs).toBe(2);
                }
            )
    );

    it.effect(
        'bounds actual discovery bytes before parsing regardless of Content-Length and cancels an oversized stream early',
        /**
         * Exact multibyte and chunk-boundary controls catch character counts and header-only admission.
         *
         * @returns Effect verifying that discovery enforces the 1 MiB byte ceiling across multibyte chunks and cancels overflowing streams early.
         */
        () =>
            Effect.gen(
                /** Observe each received body rather than trusting declared sizes or materializing an unlimited response. */ function* () {
                    // Include valid multibyte text and split its bytes across chunks; the wire limit counts octets, not characters.
                    const base = JSON.stringify({ ...discovery, 'x-pad': '' });
                    const overhead = Buffer.byteLength(base);
                    for (const excess of [-1, 0, 1]) {
                        const text = JSON.stringify({
                            ...discovery,
                            'x-pad': '\u00e9'.repeat(300000) + 'x'.repeat(1048576 - overhead - 600000 + excess),
                        });
                        const bytes = Buffer.from(text);
                        expect(bytes.length).toBe(1048576 + excess);
                        for (const declared of [undefined, '1', '999999999']) {
                            const http = HttpClient.make(
                                /**
                                 * Deliberately lie in both directions; only actual bytes govern admission.
                                 *
                                 * @param request - Outgoing discovery request to answer with a chunked body and forged Content-Length header.
                                 * @returns Effect succeeding with a streamed HTTP response sliced across multibyte boundaries.
                                 */
                                (request) =>
                                    Effect.succeed(
                                        HttpClientResponse.fromWeb(
                                            request,
                                            new Response(
                                                new ReadableStream({
                                                    /**
                                                     * Fixed slices can cut through an encoded Unicode character.
                                                     *
                                                     * @param controller - Readable stream controller that receives 7919-byte slices before closing.
                                                     */
                                                    start: (controller) => {
                                                        // Uneven byte slices reject a decoder that corrupts multibyte characters at chunk boundaries.
                                                        for (let offset = 0; offset < bytes.length; offset += 7919)
                                                            controller.enqueue(bytes.subarray(offset, offset + 7919));
                                                        controller.close();
                                                    },
                                                }),
                                                {
                                                    headers:
                                                        declared === undefined ? {} : { 'content-length': declared },
                                                }
                                            )
                                        )
                                    )
                            );
                            const result = yield* discoverHttpActions(target).pipe(
                                Effect.provideService(HttpClient.HttpClient, http),
                                Effect.provideService(HttpActionCredentials, proof),
                                Effect.either
                            );
                            expect(Either.isRight(result)).toBe(excess <= 0);
                            if (Either.isRight(result)) expect(result.right['x-pad']).toBe(JSON.parse(text)['x-pad']);
                            else expect(result.left.reason).toBe('response-limit');
                        }
                    }
                    let pulls = 0;
                    let cancelled = false;
                    const overflowing = HttpClient.make(
                        /**
                         * An unending response must be abandoned as soon as its first excess chunk arrives.
                         *
                         * @param request - Outgoing discovery request answered with an unbounded 64 KiB chunk producer.
                         * @returns Effect succeeding with an infinite streamed HTTP response that tracks pulls and cancellation.
                         */
                        (request) =>
                            Effect.succeed(
                                HttpClientResponse.fromWeb(
                                    request,
                                    new Response(
                                        new ReadableStream({
                                            /**
                                             * More data is always available, making early termination observable.
                                             *
                                             * @param controller - Readable stream controller enqueued with another 64 KiB chunk on each pull.
                                             */
                                            pull: (controller) => {
                                                // An unbounded producer distinguishes early reader cancellation from an eventual parser failure.
                                                pulls++;
                                                controller.enqueue(new Uint8Array(65536));
                                            },
                                            /** Stream cleanup must run even though parsing never starts. */
                                            cancel: () => {
                                                cancelled = true;
                                            },
                                        })
                                    )
                                )
                            )
                    );
                    const rejected = yield* discoverHttpActions(target).pipe(
                        Effect.provideService(HttpClient.HttpClient, overflowing),
                        Effect.provideService(HttpActionCredentials, proof),
                        Effect.flip
                    );
                    expect(rejected.reason).toBe('response-limit');
                    expect(pulls).toBeLessThanOrEqual(18);
                    expect(cancelled).toBe(true);
                }
            ),
        20000
    );

    it.effect(
        'refuses unsupported/malformed discovery and pathological structures with fixed safe failures and no retries',
        /**
         * No status or valid outer JSON alone can make malformed inventory useful or safe to parse recursively.
         *
         * @returns Effect verifying that malformed, pathological, or error discovery responses fail closed without retries or canary leaks.
         */
        () =>
            Effect.gen(
                /** Positive structural boundaries keep the safety limits reversible and distinguish limits from codecs. */ function* () {
                    // Construct expected outcomes independently of the decoder, including exact container/token boundaries.
                    const empty = {
                        openapi: '3.1.0',
                        info: { title: '', version: '' },
                        paths: {},
                        components: { schemas: {}, securitySchemes: {} },
                    };
                    const envelope = JSON.stringify(empty).slice(0, -1);
                    const logs: string[] = [];
                    const logger = Logger.make(
                        /**
                         * No rejected body or credential belongs in diagnostics.
                         *
                         * @param options - Structured Effect log event emitted during discovery failure handling.
                         * @returns Updated length of the captured log buffer after recording the serialized event.
                         */
                        (options) => logs.push(JSON.stringify(options))
                    );
                    const cases = [
                        [200, JSON.stringify(empty), undefined],
                        [200, JSON.stringify({ ...discovery, 'x-replacement': '\ufffd' }), undefined],
                        [200, `${envelope},"x":${'['.repeat(63)}0${']'.repeat(63)}}`, undefined],
                        [200, `${envelope},"x":${'['.repeat(64)}0${']'.repeat(64)}}`, 'response-limit'],
                        [200, `${envelope},"x":[${'0,'.repeat(99978)}0]}`, undefined],
                        [200, `${envelope},"x":[${'0,'.repeat(99979)}0]}`, 'response-limit'],
                        [200, 'BODY_CANARY', 'codec'],
                        [200, 'null', 'codec'],
                        [200, '[]', 'codec'],
                        [200, JSON.stringify({ ...empty, openapi: '3.0.3' }), 'codec'],
                        [200, JSON.stringify({ ...empty, info: { title: 'BODY_CANARY' } }), 'codec'],
                        [200, JSON.stringify({ ...empty, paths: [] }), 'codec'],
                        [200, JSON.stringify({ ...empty, components: { schemas: [] } }), 'codec'],
                        [200, Buffer.concat([Buffer.from(JSON.stringify(empty)), Buffer.from([0xc3])]), 'codec'],
                        [400, '{"error":"invalid-request"}', 'invalid-request'],
                        [401, '{"error":"unauthenticated"}', 'unauthenticated'],
                        [404, '{"error":"unavailable"}', 'unavailable'],
                        [503, '{"error":"unavailable"}', 'unavailable'],
                        [401, '{"error":"unavailable"}', 'codec'],
                        [503, '{"error":"unavailable","detail":"BODY_CANARY"}', 'codec'],
                        [201, JSON.stringify(empty), 'transport'],
                        [500, 'BODY_CANARY', 'transport'],
                        [0, 'BODY_CANARY', 'transport'],
                        [-1, 'BODY_CANARY', 'transport'],
                    ] as const;
                    for (const [status, body, reason] of cases) {
                        let attempts = 0;
                        const http = HttpClient.make(
                            /**
                             * A remote error can contain credential-shaped details; only closed diagnostics survive.
                             *
                             * @param request - Outgoing discovery request answered according to the active status and body fixture.
                             * @returns Effect failing with a transport RequestError when status is 0, or succeeding with the fixture response.
                             */
                            (request) => {
                                // Distinguish request errors from body-reader errors while checking neither path triggers a second send.
                                attempts++;
                                if (status === 0)
                                    return Effect.fail(
                                        new HttpClientError.RequestError({ request, reason: 'Transport', cause: body })
                                    );
                                return Effect.succeed(
                                    HttpClientResponse.fromWeb(
                                        request,
                                        status === -1
                                            ? new Response(
                                                  new ReadableStream({
                                                      /**
                                                       * Stream failures must close the same sanitized boundary as request failures.
                                                       *
                                                       * @param controller - Readable stream controller errored immediately with the canary payload.
                                                       * @returns Completion value from signalling the stream error on the controller.
                                                       */
                                                      start: (controller) => controller.error(body),
                                                  })
                                              )
                                            : new Response(body, { status })
                                    )
                                );
                            }
                        );
                        const result = yield* discoverHttpActions(target).pipe(
                            Effect.provideService(HttpClient.HttpClient, http),
                            Effect.provideService(HttpActionCredentials, proof),
                            Effect.provide(Logger.replace(Logger.defaultLogger, logger)),
                            Effect.either
                        );
                        expect(attempts).toBe(1);
                        if (reason === undefined) expect(Either.isRight(result)).toBe(true);
                        else {
                            expect(Either.isLeft(result)).toBe(true);
                            if (Either.isLeft(result)) {
                                expect(result.left).toBeInstanceOf(HttpActionClientFailure);
                                expect(result.left.reason).toBe(reason);
                                expect(Object.keys(result.left).sort()).toEqual(['_tag', 'reason']);
                                expect(`${result.left}${JSON.stringify(result.left)}`).not.toMatch(
                                    /BODY_CANARY|PROOF_CANARY/
                                );
                            }
                        }
                    }
                    expect(logs.join('')).not.toMatch(/BODY_CANARY|PROOF_CANARY/);
                }
            ),
        20000
    );

    it.effect(
        'rejects discovery routing before credential/transport IO and sanitizes unavailable or defective proof stores',
        /**
         * A proof-bearing URL must never become a discovery destination or public diagnostic.
         *
         * @returns Effect verifying that invalid base URLs fail before proof or transport IO and proof failures sanitize canary details.
         */
        () =>
            Effect.gen(
                /** Exercise admission and both proof failure channels without ever sending. */ function* () {
                    // The transport is deliberately unusable: every case must fail locally before handing it a credential.
                    let attempts = 0;
                    let proofs = 0;
                    const http = HttpClient.make(
                        /**
                         * Local admission must stop every case in this test.
                         *
                         * @returns Effect defect that aborts immediately if transport IO is ever reached.
                         */
                        () => {
                            attempts++;
                            return Effect.dieMessage('UNEXPECTED_IO');
                        }
                    );
                    const credentials = {
                        proof: Effect.sync(
                            /**
                             * Detect accidental protected-store access before target validation.
                             *
                             * @returns Redacted canary proof after recording that credential lookup ran.
                             */
                            () => {
                                proofs++;
                                return Redacted.make('PROOF_CANARY');
                            }
                        ),
                    };
                    for (const baseUrl of [
                        'bad',
                        'http://example.test',
                        'https://PROOF_CANARY@example.test',
                        'https://example.test/path',
                        'https://example.test?proof=PROOF_CANARY',
                        'https://example.test#PROOF_CANARY',
                    ]) {
                        const error = yield* discoverHttpActions({ ...target, baseUrl }).pipe(
                            Effect.provideService(HttpClient.HttpClient, http),
                            Effect.provideService(HttpActionCredentials, credentials),
                            Effect.flip
                        );
                        expect(error.reason).toBe('invalid-request');
                        expect(JSON.stringify(error)).not.toContain('PROOF_CANARY');
                    }
                    expect(proofs).toBe(0);
                    for (const current of [
                        Effect.fail(new HttpActionClientFailure({ reason: 'unavailable' })),
                        Effect.dieMessage('PROOF_CANARY'),
                    ]) {
                        const error = yield* discoverHttpActions(target).pipe(
                            Effect.provideService(HttpClient.HttpClient, http),
                            Effect.provideService(HttpActionCredentials, { proof: current }),
                            Effect.flip
                        );
                        expect(['credential-unavailable', 'transport']).toContain(error.reason);
                        expect(JSON.stringify(error)).not.toContain('PROOF_CANARY');
                    }
                    expect(attempts).toBe(0);
                }
            )
    );

    // Existing single/batch controls also guard the shared proof boundary used by discovery.
    it.effect(
        'sends one literal batch POST with original keys and heterogeneous positional codecs plus fresh proof',
        /**
         * Distinct schemas prevent reordered outputs or identity encoding from passing by accident.
         *
         * @returns Effect verifying that batch invocation sends one POST with encoded inputs, original idempotency keys, fresh proofs, and decoded positional outputs.
         */
        () =>
            Effect.gen(
                /** Observe actual serialized bytes and credential reads for two explicit caller attempts. */ function* () {
                    // This transport recorder is synthetic only; production transport must never retain proof or payloads.
                    let attempts = 0;
                    let proofs = 0;
                    const http = HttpClient.make(
                        /**
                         * Inspect the single request that contains both typed actions.
                         *
                         * @param request - Outgoing batch POST request carrying both encoded calls and current bearer proof.
                         * @returns Effect succeeding with the synthetic batch wire results after asserting URL, headers, and serialized JSON body.
                         */
                        (request) => {
                            // One send must carry both original keys; accepting one request per action would break ambiguous-prefix recovery.
                            attempts++;
                            expect(request.url).toBe(`${target.baseUrl}/tenants/${tenant}/actions:batch`);
                            expect(request.method).toBe('POST');
                            expect(request.headers.authorization).toBe(`Bearer proof-${attempts}`);
                            expect(request.headers).not.toHaveProperty('traceparent');
                            expect(request.body._tag).toBe('Uint8Array');
                            if (request.body._tag === 'Uint8Array')
                                expect(JSON.parse(Buffer.from(request.body.body).toString())).toEqual({
                                    calls: [
                                        {
                                            action: spec.name,
                                            input: { units: '7', adjustment: -2 },
                                            idempotencyKey: 'original:seven',
                                        },
                                        {
                                            action: label.name,
                                            input: { label: 'asymmetric' },
                                            idempotencyKey: 'original:label',
                                        },
                                    ],
                                });
                            return Effect.succeed(
                                HttpClientResponse.fromWeb(request, Response.json({ results: batchWire }))
                            );
                        }
                    );
                    for (let invocation = 0; invocation < 2; invocation++) {
                        expect(
                            yield* invokeHttpActionBatch(batchSpecs, batchCalls, target).pipe(
                                Effect.provideService(HttpClient.HttpClient, http),
                                Effect.provideService(HttpActionCredentials, {
                                    proof: Effect.sync(
                                        /**
                                         * Proof is obtained anew for each explicit request, never per item or cached.
                                         *
                                         * @returns Redacted bearer token carrying the incremented proof counter for this batch request.
                                         */
                                        () => Redacted.make(`proof-${++proofs}`)
                                    ),
                                })
                            )
                        ).toEqual([
                            { output: { total: 35 }, receiptId: 'first' },
                            { output: { accepted: true }, receiptId: 'second' },
                        ]);
                    }
                    expect(attempts).toBe(2);
                    expect(proofs).toBe(2);
                }
            )
    );

    it.effect(
        'admits 1/10 calls but refuses all local count/key/codec/UTF-8 size defects before proof or sending',
        /**
         * Exact multibyte boundaries distinguish byte bounds from UTF-16 length and all-item preflight from prefix sends.
         *
         * @returns Effect verifying batch count bounds, 64 KiB UTF-8 payload limits, key/codec/routing validation, and zero proof or transport IO on rejected calls.
         */
        () =>
            Effect.gen(
                /** Generate independently sized literal JSON, then observe no IO or proof reads on rejected inputs. */ function* () {
                    // The fixed literal JSON overhead is measured independently of the adapter's encoder.
                    let attempts = 0;
                    let proofs = 0;
                    const http = HttpClient.make(
                        /**
                         * Return one output for each sent call, keeping count controls valid.
                         *
                         * @param request - Outgoing batch POST request whose serialized call count determines the response cardinality.
                         * @returns Effect succeeding with one accepted wire receipt per sent call, or dying if the body is not a Uint8Array.
                         */
                        (request) => {
                            // Derive response cardinality from bytes received so 1/10-call positive controls test real envelopes.
                            attempts++;
                            if (request.body._tag !== 'Uint8Array') return Effect.dieMessage('expected JSON');
                            const body: { calls: unknown[] } = JSON.parse(Buffer.from(request.body.body).toString());
                            return Effect.succeed(
                                HttpClientResponse.fromWeb(
                                    request,
                                    Response.json({
                                        results: body.calls.map(
                                            /**
                                             * Every control uses the label schema, so count alone varies here.
                                             *
                                             * @returns Synthetic wire receipt matching the label output schema for one batch entry.
                                             */
                                            () => ({
                                                output: { accepted: 'true' },
                                                receiptId: 'ok',
                                            })
                                        ),
                                    })
                                )
                            );
                        }
                    );
                    /**
                     * Apply identical isolated services to each public batch call.
                     *
                     * @param effect - Public batch invocation effect requiring HTTP client and credential services.
                     * @returns Effect with the mock transport and counting credential store provided, folded into an Either outcome.
                     */
                    const run = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient | HttpActionCredentials>) =>
                        effect.pipe(
                            Effect.provideService(HttpClient.HttpClient, http),
                            Effect.provideService(HttpActionCredentials, {
                                proof: Effect.sync(
                                    /**
                                     * Detect even credential reads on a locally invalid request.
                                     *
                                     * @returns Redacted static test proof after incrementing the credential-read counter.
                                     */
                                    () => {
                                        proofs++;
                                        return Redacted.make('proof');
                                    }
                                ),
                            }),
                            Effect.either
                        );
                    for (const count of [0, 1, 10, 11]) {
                        const result = yield* run(
                            invokeHttpActionBatch(
                                Array.from(
                                    { length: count },
                                    /**
                                     * Use repeated canonical specs without generating keys in the client.
                                     *
                                     * @returns Shared label action specification for one batch slot.
                                     */
                                    () => label
                                ),
                                Array.from(
                                    { length: count },
                                    /**
                                     * Every item explicitly supplies its original key.
                                     *
                                     * @param _ - Unused placeholder element supplied by Array.from for the array-like length.
                                     * @param index - Zero-based position used to construct a distinct caller idempotency key.
                                     * @returns Batch call payload pairing a valid label input with its positional idempotency key.
                                     */
                                    (_, index) => ({
                                        input: { label: 'x' },
                                        idempotencyKey: `key:${index}`,
                                    })
                                ),
                                target
                            )
                        );
                        expect(Either.isRight(result)).toBe(count === 1 || count === 10);
                    }
                    expect(attempts).toBe(2);
                    expect(proofs).toBe(2);
                    const overhead = Buffer.byteLength(
                        JSON.stringify({
                            calls: [{ action: label.name, input: { label: '' }, idempotencyKey: 'size' }],
                        })
                    );
                    for (const excess of [0, 1]) {
                        const text = '\u00e9'.repeat(30000) + 'x'.repeat(65536 - overhead - 60000 + excess);
                        const result = yield* run(
                            invokeHttpActionBatch([label], [{ input: { label: text }, idempotencyKey: 'size' }], target)
                        );
                        expect(Either.isRight(result)).toBe(excess === 0);
                    }
                    for (const key of ['', 'x'.repeat(129), 'bad/key']) {
                        expect(
                            Either.isLeft(
                                yield* run(
                                    invokeHttpActionBatch(
                                        batchSpecs,
                                        [batchCalls[0], { ...batchCalls[1], idempotencyKey: key }],
                                        target
                                    )
                                )
                            )
                        ).toBe(true);
                    }
                    const numeric = define('fixture.numeric', {
                        version: 1,
                        description: 'Finite domain input negative control.',
                        output: label.output,
                        permission: 'fixture.invoke',
                        sideEffect: 'write',
                        offline: 'online-only',
                        input: Schema.Struct({ amount: Schema.Finite }),
                    });
                    expect(
                        Either.isLeft(
                            yield* run(
                                invokeHttpActionBatch(
                                    [label, numeric],
                                    [batchCalls[1], { input: { amount: NaN }, idempotencyKey: 'bad-input' }],
                                    target
                                )
                            )
                        )
                    ).toBe(true);
                    // JSON silently omits undefined; canonical encoding must not turn it into a missing input field.
                    expect(
                        yield* run(
                            invokeHttpActionBatch(
                                [{ ...label, input: Schema.Undefined }],
                                [{ input: undefined, idempotencyKey: 'undefined-input' }],
                                target
                            )
                        )
                    ).toEqual(Either.left(new HttpActionClientFailure({ reason: 'codec' })));
                    expect(
                        Either.isLeft(
                            yield* run(invokeHttpActionBatch([label] as readonly (typeof label)[], [], target))
                        )
                    ).toBe(true);
                    expect(
                        Either.isLeft(
                            yield* run(
                                invokeHttpActionBatch([{ ...label, name: 'invalid/name' }], [batchCalls[1]], target)
                            )
                        )
                    ).toBe(true);
                    for (const baseUrl of [
                        'invalid',
                        'http://example.test',
                        'https://PROOF_CANARY@example.test',
                        'https://example.test/path',
                    ])
                        expect(
                            Either.isLeft(
                                yield* run(invokeHttpActionBatch(batchSpecs, batchCalls, { ...target, baseUrl }))
                            )
                        ).toBe(true);
                    expect(attempts).toBe(3);
                    expect(proofs).toBe(3);
                }
            )
    );

    it.effect(
        'detaches the validated request and positional schemas before protected proof suspends',
        /**
         * A caller retaining mutable arrays or nested objects must not rewrite accepted identity or content.
         *
         * @returns Effect verifying that mutating caller arrays and call objects while credential lookup is suspended does not alter the serialized batch request.
         */
        () =>
            Effect.gen(
                /** Suspend exactly at the credential boundary, mutate caller references, then inspect sent bytes. */ function* () {
                    // No immutable type assertion is relied on for runtime ownership; callers can retain mutable aliases.
                    const entered = yield* Deferred.make<void>();
                    const release = yield* Deferred.make<void>();
                    const specs = [label];
                    const retained = { input: { label: 'original' }, idempotencyKey: 'original-key' };
                    const calls = [retained];
                    const http = HttpClient.make(
                        /**
                         * Check the detached snapshot rather than merely checking the return value.
                         *
                         * @param request - Outgoing batch POST request inspected after caller-side mutation to verify snapshot detachment.
                         * @returns Effect succeeding with the synthetic wire receipt for the detached label action.
                         */
                        (request) => {
                            // Read after the credential barrier: observing original bytes distinguishes detachment from readonly typing.
                            expect(request.body._tag).toBe('Uint8Array');
                            if (request.body._tag === 'Uint8Array')
                                expect(JSON.parse(Buffer.from(request.body.body).toString())).toEqual({
                                    calls: [
                                        {
                                            action: label.name,
                                            input: { label: 'original' },
                                            idempotencyKey: 'original-key',
                                        },
                                    ],
                                });
                            return Effect.succeed(
                                HttpClientResponse.fromWeb(request, Response.json({ results: [batchWire[1]] }))
                            );
                        }
                    );
                    const fiber = yield* invokeHttpActionBatch(specs, calls, target).pipe(
                        Effect.provideService(HttpClient.HttpClient, http),
                        Effect.provideService(HttpActionCredentials, {
                            proof: Deferred.succeed(entered, undefined).pipe(
                                Effect.zipRight(Deferred.await(release)),
                                Effect.as(Redacted.make('proof'))
                            ),
                        }),
                        Effect.fork
                    );
                    yield* Deferred.await(entered);
                    retained.input.label = 'changed';
                    retained.idempotencyKey = 'changed-key';
                    calls.push({ input: { label: 'extra' }, idempotencyKey: 'extra' });
                    specs.length = 0;
                    yield* Deferred.succeed(release, undefined);
                    expect(yield* Fiber.join(fiber)).toEqual([{ output: { accepted: true }, receiptId: 'second' }]);
                }
            )
    );

    it.effect(
        'rejects incomplete, reordered, extra-field and malformed batch responses with no partial result or retry',
        /**
         * Every response failure may follow committed server work; only fixed safe diagnostics are returned.
         *
         * @returns Effect verifying that malformed or failing batch responses and unavailable credentials fail closed with sanitized HttpActionClientFailure values and no retries.
         */
        () =>
            Effect.gen(
                /** Distinct output codecs detect reordered values; envelope controls cover both count boundaries. */ function* () {
                    // These canaries must not survive as causes, bodies or logs on the closed public error.
                    for (const [status, body] of [
                        [200, JSON.stringify({ results: [] })],
                        [200, JSON.stringify({ results: [batchWire[0]] })],
                        [200, JSON.stringify({ results: [...batchWire, batchWire[0]] })],
                        [200, JSON.stringify({ results: [...batchWire].reverse() })],
                        [
                            200,
                            JSON.stringify({ results: [{ ...batchWire[0], secret: 'RAW_BODY_CANARY' }, batchWire[1]] }),
                        ],
                        [200, JSON.stringify({ results: batchWire, secret: 'RAW_BODY_CANARY' })],
                        [
                            200,
                            JSON.stringify({
                                results: [
                                    { output: { total: '7', secret: 'RAW_BODY_CANARY' }, receiptId: 'ok' },
                                    batchWire[1],
                                ],
                            }),
                        ],
                        [200, JSON.stringify({ results: [{ output: { total: '7' }, receiptId: '' }, batchWire[1]] })],
                        [200, '{"results":['],
                        [200, '{"results":[{"output":{"total":"RAW_BODY_CANARY"},"receiptId":"one"}]}'],
                        [400, '{"error":"invalid-request"}'],
                        [401, '{"error":"unauthenticated"}'],
                        [404, '{"error":"unavailable"}'],
                        [503, '{"error":"unavailable"}'],
                        [503, '{"error":"unavailable","details":"RAW_BODY_CANARY"}'],
                        [500, 'RAW_BODY_CANARY'],
                        [0, 'RAW_BODY_CANARY'],
                    ] as const) {
                        let attempts = 0;
                        const http = HttpClient.make(
                            /**
                             * Record actual sends even when the network result is ambiguous.
                             *
                             * @param request - Outgoing batch POST request answered with the active failure status, malformed JSON body, or transport error.
                             * @returns Effect failing with a transport RequestError when status is 0, or succeeding with the malformed fixture response.
                             */
                            (request) => {
                                // A connection failure is not a rejection-before-commit and must never trigger an internal retry.
                                attempts++;
                                return status === 0
                                    ? Effect.fail(
                                          new HttpClientError.RequestError({
                                              request,
                                              reason: 'Transport',
                                              cause: body,
                                          })
                                      )
                                    : Effect.succeed(
                                          HttpClientResponse.fromWeb(
                                              request,
                                              new Response(body, {
                                                  status,
                                                  headers: { 'content-type': 'application/json' },
                                              })
                                          )
                                      );
                            }
                        );
                        const failure = yield* invokeHttpActionBatch(batchSpecs, batchCalls, target).pipe(
                            Effect.provideService(HttpClient.HttpClient, http),
                            Effect.provideService(HttpActionCredentials, proof),
                            Effect.flip
                        );
                        expect(failure).toBeInstanceOf(HttpActionClientFailure);
                        expect(Object.keys(failure).sort()).toEqual(['_tag', 'reason']);
                        expect(JSON.stringify(failure)).not.toMatch(/RAW_BODY_CANARY|PROOF_CANARY/);
                        expect(attempts).toBe(1);
                    }
                    for (const unavailable of [
                        Effect.fail(new HttpActionClientFailure({ reason: 'unavailable' })),
                        Effect.dieMessage('PROOF_CANARY'),
                    ]) {
                        const failure = yield* invokeHttpActionBatch(batchSpecs, batchCalls, target).pipe(
                            Effect.provideService(HttpActionCredentials, { proof: unavailable }),
                            Effect.provide(FetchHttpClient.layer),
                            Effect.flip
                        );
                        expect(JSON.stringify(failure)).not.toContain('PROOF_CANARY');
                    }
                }
            )
    );

    it.effect(
        'encodes domain input and decodes asymmetric wire output, fetching protected proof afresh',
        /**
         * Independent literal wire assertions catch an identity-codec implementation.
         *
         * @returns Effect verifying single-action request encoding, asymmetric output decoding, and fresh proof reads across two invocations.
         */
        () =>
            Effect.gen(
                /** A recording transport isolates codec correctness from the separately exercised real HTTP/SQL host. */ function* () {
                    // Literal wire expectations distinguish encoding from merely passing domain values through unchanged.
                    const calls: unknown[] = [];
                    const proofs = yield* Ref.make(0);
                    const http = HttpClient.make(
                        /**
                         * Observe only synthetic request bytes inside this test; never install such a recorder in the adapter.
                         *
                         * @param request - Outgoing single-action POST request inspected for encoded JSON payload, target URL, and bearer authorization.
                         * @returns Effect succeeding with the wire output JSON for the current invocation counter.
                         */
                        (request) => {
                            // Inspect the serialized body before constructing a response, so a wrong encoder cannot hide behind decoding.
                            expect(request.body._tag).toBe('Uint8Array');
                            if (request.body._tag === 'Uint8Array')
                                calls.push(JSON.parse(Buffer.from(request.body.body).toString()));
                            expect(request.url).toBe(`${target.baseUrl}/tenants/${tenant}/actions/fixture.typed`);
                            expect(request.method).toBe('POST');
                            expect(request.headers.authorization).toBe(`Bearer PROOF_CANARY_${calls.length}`);
                            expect(request.headers).not.toHaveProperty('traceparent');
                            return Effect.succeed(
                                HttpClientResponse.fromWeb(
                                    request,
                                    Response.json({ output: { total: '35' }, receiptId: `invocation-${calls.length}` })
                                )
                            );
                        }
                    );
                    const credentials = {
                        proof: Ref.updateAndGet(
                            proofs,
                            /**
                             * Detect accidental credential caching across invocations.
                             *
                             * @param count - Previous credential read count stored in the test Ref.
                             * @returns Incremented credential read count for the next invocation.
                             */
                            (count) => count + 1
                        ).pipe(
                            Effect.map(
                                /**
                                 * Only the header adapter may unwrap this synthetic proof.
                                 *
                                 * @param count - Current credential read count produced by the Ref update.
                                 * @returns Redacted bearer canary token uniquely numbered for this invocation.
                                 */
                                (count) => Redacted.make(`PROOF_CANARY_${count}`)
                            )
                        ),
                    };
                    for (let invocation = 1; invocation <= 2; invocation++) {
                        expect(
                            yield* invokeHttpAction(spec, { units: 7, adjustment: -2 }, target).pipe(
                                Effect.provideService(HttpClient.HttpClient, http),
                                Effect.provideService(HttpActionCredentials, credentials)
                            )
                        ).toEqual({ output: { total: 35 }, receiptId: `invocation-${invocation}` });
                    }
                    expect(calls).toEqual([
                        { input: { units: '7', adjustment: -2 }, idempotencyKey: 'chosen-by-caller:7' },
                        { input: { units: '7', adjustment: -2 }, idempotencyKey: 'chosen-by-caller:7' },
                    ]);
                }
            )
    );

    it.effect(
        'fails closed with sanitized typed errors and never retries a mutation',
        /**
         * Malformed successes, error envelopes and transport faults must not masquerade as domain output.
         *
         * @returns Effect verifying that malformed successes, error envelopes, and transport faults produce sanitized HttpActionClientFailure values without retries or log leaks.
         */
        () =>
            Effect.gen(
                /** Exercise both sides of each codec boundary, including a successful status carrying an invalid body. */ function* () {
                    // Adversarial bodies carry a canary to detect accidental retention in structured failures or logs.
                    const logs: string[] = [];
                    const logger = Logger.make(
                        /**
                         * Capture only this test's logs to reject secret/raw-body diagnostics.
                         *
                         * @param options - Structured Effect log event emitted while handling single-action failures.
                         * @returns Updated length of the captured log buffer after recording the serialized event.
                         */
                        (options) => logs.push(JSON.stringify(options))
                    );
                    for (const [status, body] of [
                        [200, '{"output":{"total":"RAW_BODY_CANARY"},"receiptId":"one"}'],
                        [200, '{"output":{"total":"35"}}'],
                        [200, '{"output":{"total":"35"},"receiptId":""}'],
                        [200, '{"output":{"total":"35"},"receiptId":"one","secret":"RAW_BODY_CANARY"}'],
                        [200, 'RAW_BODY_CANARY'],
                        [200, '{"error":"unavailable"}'],
                        [400, '{"error":"invalid-request"}'],
                        [401, '{"error":"unauthenticated"}'],
                        [404, '{"error":"unavailable"}'],
                        [503, '{"error":"unavailable"}'],
                        [401, '{"error":"RAW_BODY_CANARY"}'],
                        [503, '{"error":"unavailable","details":"RAW_BODY_CANARY"}'],
                        [500, 'RAW_BODY_CANARY'],
                        [0, 'transport'],
                    ] as const) {
                        let attempts = 0;
                        const http = HttpClient.make(
                            /**
                             * Even a network error may occur after a committed mutation; count actual sends.
                             *
                             * @param request - Outgoing single-action POST request answered with the active failure status, malformed body, or transport error.
                             * @returns Effect failing with a transport RequestError when status is 0, or succeeding with the adversarial fixture response.
                             */
                            (request) => {
                                // The zero-status branch represents an ambiguous network loss, not a safe-to-retry rejection.
                                attempts++;
                                return status === 0
                                    ? Effect.fail(
                                          new HttpClientError.RequestError({
                                              request,
                                              reason: 'Transport',
                                              cause: 'RAW_BODY_CANARY',
                                          })
                                      )
                                    : Effect.succeed(
                                          HttpClientResponse.fromWeb(
                                              request,
                                              new Response(body, {
                                                  status,
                                                  headers: { 'content-type': 'application/json' },
                                              })
                                          )
                                      );
                            }
                        );
                        const result = yield* invokeHttpAction(spec, { units: 7, adjustment: -2 }, target).pipe(
                            Effect.provideService(HttpClient.HttpClient, http),
                            Effect.provideService(HttpActionCredentials, proof),
                            Effect.provide(Logger.replace(Logger.defaultLogger, logger)),
                            Effect.either
                        );
                        expect(attempts).toBe(1);
                        expect(Either.isLeft(result)).toBe(true);
                        if (Either.isLeft(result)) {
                            expect(result.left).toBeInstanceOf(HttpActionClientFailure);
                            expect(Object.keys(result.left).sort()).toEqual(['_tag', 'reason']);
                            expect(`${result.left}${JSON.stringify(result.left)}`).not.toMatch(
                                /PROOF_CANARY|RAW_BODY_CANARY/
                            );
                            if (status === 400) expect(result.left.reason).toBe('invalid-request');
                            if (status === 401 && body === '{"error":"unauthenticated"}')
                                expect(result.left.reason).toBe('unauthenticated');
                            if (status === 404 || (status === 503 && body === '{"error":"unavailable"}'))
                                expect(result.left.reason).toBe('unavailable');
                        }
                    }
                    expect(logs.join('')).not.toMatch(/PROOF_CANARY|RAW_BODY_CANARY/);
                }
            )
    );

    it.effect(
        'refuses bad routing/keys before IO and contains credential-store defects',
        /**
         * Invalid configuration must not send proof or retain its diagnostic URL.
         *
         * @returns Effect verifying that invalid URLs and idempotency keys fail locally without transport IO and credential failures sanitize canary text.
         */
        () =>
            Effect.gen(
                /** Invalid targets exercise URL parse failure, insecure destinations and all excluded URL components. */ function* () {
                    // A proof-bearing URL is invalid even on HTTPS; validation must happen before the first send.
                    let attempts = 0;
                    const http = HttpClient.make(
                        /**
                         * No invalid request is permitted to reach the transport.
                         *
                         * @returns Effect defect that aborts immediately if any invalid request reaches the transport.
                         */
                        () => {
                            attempts++;
                            return Effect.dieMessage('UNEXPECTED_IO');
                        }
                    );
                    for (const baseUrl of [
                        'invalid',
                        'http://example.test',
                        'https://PROOF_CANARY@example.test',
                        'https://example.test/path',
                        'https://example.test?proof=PROOF_CANARY',
                        'https://example.test#PROOF_CANARY',
                    ]) {
                        const result = yield* invokeHttpAction(
                            spec,
                            { units: 7, adjustment: -2 },
                            { ...target, baseUrl }
                        ).pipe(
                            Effect.provideService(HttpClient.HttpClient, http),
                            Effect.provideService(HttpActionCredentials, proof),
                            Effect.flip
                        );
                        expect(result.reason).toBe('invalid-request');
                        expect(JSON.stringify(result)).not.toContain('PROOF_CANARY');
                    }
                    for (const idempotencyKey of ['', 'a'.repeat(129), 'invalid/key']) {
                        expect(
                            (yield* invokeHttpAction(
                                spec,
                                { units: 7, adjustment: -2 },
                                { ...target, idempotencyKey }
                            ).pipe(
                                Effect.provideService(HttpClient.HttpClient, http),
                                Effect.provideService(HttpActionCredentials, proof),
                                Effect.flip
                            )).reason
                        ).toBe('invalid-request');
                    }
                    for (const unavailable of [
                        Effect.fail(new HttpActionClientFailure({ reason: 'unavailable' })),
                        Effect.dieMessage('PROOF_CANARY'),
                    ]) {
                        const result = yield* invokeHttpAction(spec, { units: 7, adjustment: -2 }, target).pipe(
                            Effect.provideService(HttpClient.HttpClient, http),
                            Effect.provideService(HttpActionCredentials, { proof: unavailable }),
                            Effect.flip
                        );
                        expect(result).toBeInstanceOf(HttpActionClientFailure);
                        expect(JSON.stringify(result)).not.toContain('PROOF_CANARY');
                    }
                    expect(attempts).toBe(0);
                }
            )
    );

    for (const mode of ['single', 'batch', 'discovery'])
        it.scopedLive(
            `interrupts real Fetch ${mode} IO without retrying or reporting mutation rollback`,
            /**
             * A held loopback response makes cancellation observable at the actual socket, not a mock effect.
             *
             * @returns Scoped Effect verifying that interrupting a live loopback Fetch call aborts the socket without retrying.
             */
            () =>
                Effect.gen(
                    /** Wait for the complete request before interrupting a withheld mutation response or partial discovery body. */ function* () {
                        // Separate arrival and disconnect barriers prevent an early cancellation from producing a false positive.
                        const received = yield* Deferred.make<void>();
                        const disconnected = yield* Deferred.make<void>();
                        let attempts = 0;
                        const server = createServer(
                            /**
                             * A complete accepted request can outlive its client; cancellation is not rollback.
                             *
                             * @param request - Incoming loopback HTTP request whose end event signals full arrival.
                             * @param response - Server HTTP response held open or partially written until client interruption closes the socket.
                             */
                            (request, response) => {
                                // Mutations receive no headers; discovery receives an incomplete JSON body to hold its reader open.
                                attempts++;
                                request.resume();
                                request.once(
                                    'end',
                                    /** Discovery must also cancel a partially received body, not merely a request waiting for headers. */ () => {
                                        // Incomplete JSON keeps discovery blocked in body intake while mutation controls remain blocked before headers.
                                        if (mode === 'discovery') {
                                            response.writeHead(200, { 'content-type': 'application/json' });
                                            response.write('{"openapi":');
                                        }
                                        Effect.runSync(Deferred.succeed(received, undefined));
                                    }
                                );
                                response.once(
                                    'close',
                                    /**
                                     * An aborted fetch must close the outstanding response stream.
                                     *
                                     * @returns Whether the disconnect barrier deferred transitioned to completed.
                                     */
                                    () => Effect.runSync(Deferred.succeed(disconnected, undefined))
                                );
                            }
                        );
                        yield* Effect.acquireRelease(
                            Effect.tryPromise(
                                /** Bind a disposable loopback-only listener with an ephemeral port. */ () =>
                                    new Promise<void>(
                                        /**
                                         * Resolve only once the listener is accepting connections.
                                         *
                                         * @param resolve - Promise fulfillment callback invoked once the loopback listener begins accepting connections.
                                         * @returns Node HTTP server instance returned by listen.
                                         */
                                        (resolve) => server.listen(0, '127.0.0.1', resolve)
                                    )
                            ),
                            /**
                             * Close even a failed test's held response and listener.
                             *
                             * @returns Synchronous Effect that forcibly closes held sockets and shuts down the temporary loopback server.
                             */
                            () =>
                                Effect.sync(
                                    /** No public listener or persistent service survives this fixture. */ () => {
                                        // close() alone would retain the intentionally held connection after an assertion failure.
                                        server.closeAllConnections();
                                        server.close();
                                    }
                                )
                        );
                        const address = server.address();
                        if (!address || typeof address === 'string')
                            return yield* Effect.dieMessage('missing loopback address');
                        const destination = { ...target, baseUrl: `http://127.0.0.1:${address.port}` };
                        const fiber = yield* (
                            mode === 'discovery'
                                ? discoverHttpActions(destination).pipe(Effect.asVoid)
                                : mode === 'batch'
                                  ? invokeHttpActionBatch(batchSpecs, batchCalls, destination).pipe(Effect.asVoid)
                                  : invokeHttpAction(spec, { units: 7, adjustment: -2 }, destination).pipe(
                                        Effect.asVoid
                                    )
                        ).pipe(
                            Effect.provide(FetchHttpClient.layer),
                            Effect.provideService(HttpActionCredentials, proof),
                            Effect.fork
                        );
                        yield* Deferred.await(received).pipe(Effect.timeout('3 seconds'));
                        expect(Exit.isInterrupted(yield* Fiber.interrupt(fiber))).toBe(true);
                        yield* Deferred.await(disconnected).pipe(Effect.timeout('3 seconds'));
                        expect(attempts).toBe(1);
                    }
                ),
            10000
        );
});
