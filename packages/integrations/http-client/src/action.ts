/**
 * @file packages/integrations/http-client/src/action.ts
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

import * as HttpApi from '@effect/platform/HttpApi';
import * as HttpApiClient from '@effect/platform/HttpApiClient';
import * as HttpApiEndpoint from '@effect/platform/HttpApiEndpoint';
import * as HttpApiGroup from '@effect/platform/HttpApiGroup';
import * as HttpApiSchema from '@effect/platform/HttpApiSchema';
import * as HttpBody from '@effect/platform/HttpBody';
import * as HttpClient from '@effect/platform/HttpClient';
import * as HttpClientRequest from '@effect/platform/HttpClientRequest';
import { ActionName, type ActionSpec, type Input, type Output } from '@eventiva/contracts/action';
import { TenantId } from '@eventiva/contracts/ids';
import { JsonValue } from '@eventiva/contracts/storage';
import { type Cause, Context, Data, Effect, Redacted, Schema, Stream } from 'effect';

/** Closed public diagnostic fields; deliberately omit request, body, token and vendor cause. */
interface HttpActionClientFailureFields {
    readonly reason:
        | 'invalid-request'
        | 'credential-unavailable'
        | 'unauthenticated'
        | 'unavailable'
        | 'codec'
        | 'transport'
        | 'response-limit';
}
/** Retain the exact yieldable error constructor without leaking the vendor's open generic into native declarations. */
const HttpActionClientFailureBase: new (
    args: HttpActionClientFailureFields
) => Cause.YieldableError & HttpActionClientFailureFields & { readonly _tag: 'HttpActionClientFailure' } =
    Data.TaggedError('HttpActionClientFailure');
/**
 * Closed public failure; deliberately retains no credential, input, response body or vendor cause.
 *
 * @since 0.0.1
 * @example
 * const failure = new HttpActionClientFailure({ reason: 'unauthenticated' });
 */
export class HttpActionClientFailure extends HttpActionClientFailureBase {}

/**
 * Resolve current protected bearer proof per invocation; implementations must not cache authorization decisions.
 *
 * @since 0.0.1
 * @example
 * const credentials = Layer.succeed(HttpActionCredentials, { proof: Effect.succeed(Redacted.make(token)) });
 */
export class HttpActionCredentials extends Context.Tag('@eventiva/http-client/Credentials')<
    HttpActionCredentials,
    { readonly proof: Effect.Effect<Redacted.Redacted<string>, HttpActionClientFailure> }
>() {}

/**
 * Explicit trusted origin/tenant and required replay key; never infer authority or mint a key from request contents.
 *
 * @since 0.0.1
 * @example
 * const target: HttpActionTarget = { baseUrl: 'https://api.example.test/', tenant, idempotencyKey: 'order:42' };
 */
export interface HttpActionTarget {
    readonly baseUrl: string;
    readonly tenant: TenantId;
    readonly idempotencyKey: string;
}

const Origin = Schema.URL.pipe(
    Schema.filter(
        /**
         * Only an origin is accepted; forbid embedded credentials, token queries and insecure non-loopback transport.
         *
         * @param url - The parsed base URL.
         * @returns Whether it is a bare HTTPS origin, or a bare HTTP loopback origin.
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
const Key = Schema.String.pipe(Schema.pattern(/^[A-Za-z0-9._:-]{1,128}$/));

/**
 * Matching domain inputs and original caller keys, preserving each canonical specification's tuple position.
 *
 * @since 0.0.1
 * @template S - The ordered action specifications.
 * @example
 * const calls: HttpActionBatchCalls<readonly [typeof draft]> = [{ input, idempotencyKey: 'draft:1' }];
 */
export type HttpActionBatchCalls<S extends readonly ActionSpec[]> = {
    readonly [K in keyof S]: { readonly input: Input<S[K]>; readonly idempotencyKey: string };
};

/**
 * Complete ordered domain results only; a failed request exposes neither a prefix nor an inferred failed index.
 *
 * @since 0.0.1
 * @template S - The ordered action specifications.
 * @example
 * const [first]: HttpActionBatchResults<readonly [typeof draft]> = yield* invokeHttpActionBatch([draft], calls, target);
 */
export type HttpActionBatchResults<S extends readonly ActionSpec[]> = {
    readonly [K in keyof S]: { readonly output: Output<S[K]>; readonly receiptId: string };
};

const DiscoveryValue = Schema.declare(
    /**
     * Check the output of the bounded JSON parser for numeric overflow at any depth.
     * Discovery uses its own byte, token and depth limits because valid OpenAPI documents can exceed storage quotas.
     * Parsing guarantees dense arrays and plain records. Queue members individually to avoid call argument limits.
     *
     * @param input - One member of the parsed discovery document.
     * @returns Whether every leaf is a finite number or another JSON scalar.
     */
    (input): input is JsonValue => {
        const pending = [input];
        while (pending.length > 0) {
            const value = pending.pop();
            if (value === null || typeof value === 'string' || typeof value === 'boolean') continue;
            if (typeof value === 'number' && Number.isFinite(value)) continue;
            if (typeof value !== 'object') return false;
            for (const child of Object.values(value)) pending.push(child);
        }
        return true;
    }
);
const JsonObject = Schema.Record({ key: Schema.String, value: DiscoveryValue });
const DiscoveryEnvelope = Schema.Struct(
    {
        openapi: Schema.Literal('3.1.0'),
        info: Schema.Struct(
            { title: Schema.String, version: Schema.String },
            { key: Schema.String, value: DiscoveryValue }
        ),
        paths: JsonObject,
        components: Schema.Struct(
            { schemas: Schema.optional(JsonObject), securitySchemes: JsonObject },
            { key: Schema.String, value: DiscoveryValue }
        ),
    },
    { key: Schema.String, value: DiscoveryValue }
);
/**
 * Validate without reconstructing records: assignment-based decoding can change a JSON member named __proto__.
 */
const DiscoveryDocument = Schema.declare(Schema.is(DiscoveryEnvelope));

/**
 * Private historical JSON snapshot, not executable schemas, a complete OpenAPI validator or invocation authority.
 *
 * @since 0.0.1
 * @example
 * const document: HttpActionOpenApiDocument = yield* discoverHttpActions(target);
 */
export type HttpActionOpenApiDocument = typeof DiscoveryDocument.Type;

/** Running state of the unquoted-punctuation scan: nesting depth, counted tokens and string and escape position. */
interface StructureScan {
    depth: number;
    tokens: number;
    quoted: boolean;
    escaped: boolean;
}

/**
 * Advance the scan through one character inside a quoted string, tracking escapes and the closing quote.
 *
 * @param scan - The scan state, updated in place.
 * @param character - The next character of the body.
 */
const scanQuoted = (scan: StructureScan, character: string): void => {
    if (scan.escaped) scan.escaped = false;
    else if (character === '\\') scan.escaped = true;
    else if (character === '"') scan.quoted = false;
};

/**
 * Advance the scan through one unquoted character: a quote opens a string, an opening bracket counts depth and a
 * token, a closing bracket leaves a level and a comma or colon counts a token.
 *
 * @param scan - The scan state, updated in place.
 * @param character - The next character of the body.
 */
const scanUnquoted = (scan: StructureScan, character: string): void => {
    if (character === '"') scan.quoted = true;
    else if (character === '{' || character === '[') {
        scan.depth++;
        scan.tokens++;
    } else if (character === '}' || character === ']') scan.depth--;
    else if (character === ',' || character === ':') scan.tokens++;
};

/**
 * Reject deep/container-heavy JSON before recursive decoding; quoted schema patterns do not count as structure.
 *
 * Scan only unquoted punctuation: parser stack depth and work must be bounded without changing schema data.
 *
 * @param text - The response body.
 * @returns Whether it nests at most 64 containers and has at most 100,000 unquoted container and separator tokens.
 */
const discoveryStructureFits = (text: string): boolean => {
    const scan: StructureScan = { depth: 0, tokens: 0, quoted: false, escaped: false };
    for (const character of text) {
        if (scan.quoted) {
            scanQuoted(scan, character);
            continue;
        }
        scanUnquoted(scan, character);
        if (scan.depth > 64 || scan.tokens > 100000) return false;
    }
    return true;
};

/** Acquire current protected proof and disable raw tenant tracing for exactly one explicit client operation. */
const protectedHttpClient = Effect.gen(
    /**
     * Admission belongs to each caller; this shared boundary supplies neither cached authority nor retry policy.
     *
     * Proof is read anew after local admission, never retained in public results, diagnostics or destinations.
     */ function* () {
        const credentials = yield* HttpActionCredentials;
        const proof = yield* credentials.proof.pipe(
            Effect.mapError(
                /**
                 * Never retain protected-store diagnostics in public failures.
                 *
                 * @returns The bounded `credential-unavailable` failure.
                 */
                () => new HttpActionClientFailure({ reason: 'credential-unavailable' })
            )
        );
        const http = yield* HttpClient.HttpClient;
        return http.pipe(
            HttpClient.mapRequest(
                /**
                 * Proof belongs only in the protected header, never a URL or body.
                 *
                 * @param request - The outgoing request.
                 * @returns The request with the bearer proof in its authorization header.
                 */
                (request) => HttpClientRequest.bearerToken(request, proof)
            ),
            HttpClient.withTracerDisabledWhen(
                /**
                 * Raw tenant URLs must not bypass governed telemetry correlation.
                 *
                 * @returns Always true, so tracing is disabled for every request.
                 */
                () => true
            ),
            HttpClient.withTracerPropagation(false)
        );
    }
);

/**
 * Decode the trusted origin and tenant before any proof is read.
 *
 * @param target - The caller's origin and tenant.
 * @returns An Effect yielding the parsed origin URL and branded tenant.
 * @fails {HttpActionClientFailure} With `invalid-request` when either is invalid.
 */
const decodeTenantRoute = (target: Omit<HttpActionTarget, 'idempotencyKey'>) =>
    Schema.decodeUnknown(Schema.Struct({ origin: Origin, tenant: TenantId }))({
        origin: target.baseUrl,
        tenant: target.tenant,
    }).pipe(
        Effect.mapError(
            /**
             * Routing diagnostics can contain credential-shaped URLs.
             *
             * @returns The bounded `invalid-request` failure.
             */
            () => new HttpActionClientFailure({ reason: 'invalid-request' })
        )
    );

/**
 * Read at most 1 MiB of a response body into a fixed buffer. Fixed-capacity intake ignores Content-Length, and an
 * over-limit chunk is refused before it is copied or more is read.
 *
 * @template E - The body stream's failure type.
 * @param stream - The response body stream.
 * @returns An Effect yielding the buffer and the number of admitted bytes.
 * @fails {HttpActionClientFailure} With `response-limit` past 1 MiB, or `transport` for any stream failure.
 */
const readBoundedBody = <E>(stream: Stream.Stream<Uint8Array, E>) =>
    stream.pipe(
        Stream.runFoldEffect(
            { bytes: new Uint8Array(1048576), length: 0 },
            /**
             * Accumulate only admitted bytes, with linear copying and scoped stream cancellation on failure.
             *
             * @param state - The fixed buffer and the bytes admitted so far.
             * @param chunk - The next body chunk.
             * @returns An Effect yielding the updated buffer, or failing with `response-limit`.
             */
            (state, chunk) =>
                Effect.gen(
                    /**
                     * The remaining-capacity comparison also avoids arithmetic overflow on hostile chunks.
                     *
                     * Do not append an excess chunk: downstream parsing must never see a truncated document as
                     * complete.
                     */ function* () {
                        if (chunk.byteLength > state.bytes.length - state.length)
                            return yield* new HttpActionClientFailure({ reason: 'response-limit' });
                        state.bytes.set(chunk, state.length);
                        state.length += chunk.byteLength;
                        return state;
                    }
                )
        ),
        Effect.mapError(
            /**
             * Preserve only the fixed local limit reason, never stream/vendor diagnostics.
             *
             * @param error - The stream or limit failure.
             * @returns The limit failure unchanged, or a bounded `transport` failure.
             */
            (error) =>
                error instanceof HttpActionClientFailure ? error : new HttpActionClientFailure({ reason: 'transport' })
        )
    );

/**
 * Decode the admitted bytes as UTF-8 text, refusing any lossy decoding. Portable platform decoding can replace or
 * truncate invalid UTF-8, so the text must re-encode to exactly the received bytes.
 *
 * @param body - The fixed buffer and the number of admitted bytes.
 * @param body.bytes - The fixed buffer.
 * @param body.length - How many leading bytes of the buffer were admitted.
 * @returns An Effect yielding the decoded text.
 * @fails {HttpActionClientFailure} With `codec` when decoding changed the bytes.
 */
const decodeExactText = (body: { readonly bytes: Uint8Array; readonly length: number }) =>
    Effect.gen(
        /** Round-trip equality refuses replaced or truncated reference and schema strings. */ function* () {
            const text = yield* Stream.make(body.bytes.subarray(0, body.length)).pipe(
                Stream.decodeText(),
                Stream.mkString
            );
            const encoded = HttpBody.text(text).body;
            if (
                encoded.length !== body.length ||
                encoded.some(
                    /**
                     * Reference/schema strings must not change through lossy byte decoding.
                     *
                     * @param byte - One re-encoded byte.
                     * @param index - Its position in the body.
                     * @returns Whether it differs from the received byte.
                     */
                    (byte, index) => byte !== body.bytes[index]
                )
            )
                return yield* new HttpActionClientFailure({ reason: 'codec' });
            return text;
        }
    );

/**
 * Turn a non-200 discovery response into its closed failure. Error bodies receive the same byte and structure bounds
 * as documents and must match the server's closed status contract exactly.
 *
 * @param status - The response status.
 * @param text - The bounded, exactly decoded response body.
 * @returns An Effect that always fails.
 * @fails {HttpActionClientFailure} With the server's reason, `transport` for an undeclared status, or `codec` for a malformed refusal.
 */
const discoveryRefusal = (status: number, text: string) =>
    Effect.gen(
        /** Map the declared status to its reason and require the body to name exactly that reason. */ function* () {
            const reason =
                status === 400
                    ? 'invalid-request'
                    : status === 401
                      ? 'unauthenticated'
                      : status === 404 || status === 503
                        ? 'unavailable'
                        : undefined;
            if (reason === undefined) return yield* new HttpActionClientFailure({ reason: 'transport' });
            const error = yield* Schema.decodeUnknown(
                Schema.parseJson(Schema.Struct({ error: Schema.Literal(reason) })),
                { onExcessProperty: 'error' }
            )(text).pipe(
                Effect.mapError(
                    /**
                     * A malformed refusal cannot disclose response data through parser diagnostics.
                     *
                     * @returns The bounded `codec` failure.
                     */
                    () => new HttpActionClientFailure({ reason: 'codec' })
                )
            );
            return yield* new HttpActionClientFailure({ reason: error.error });
        }
    );

/**
 * Fetch one current-proof tenant OpenAPI 3.1.0 snapshot, reading at most 1 MiB of actual UTF-8 body.
 * Bounds of 64 nested containers and 100000 unquoted container/separator tokens precede JSON parsing.
 * Preserve JSON schema/reference/extension values, but never fetch references, follow document servers,
 * compile schemas, cache authority or retry. Callers own this private historical result and explicit refresh.
 *
 * @since 0.0.1
 * @param target - The trusted origin and tenant.
 * @returns An Effect yielding the tenant's OpenAPI snapshot.
 * @fails {HttpActionClientFailure} With a closed reason; no body, URL or credential is retained.
 * @example
 * const document = yield* discoverHttpActions({ baseUrl: 'https://api.example.test/', tenant });
 */
export const discoverHttpActions = (
    target: Omit<HttpActionTarget, 'idempotencyKey'>
): Effect.Effect<HttpActionOpenApiDocument, HttpActionClientFailure, HttpActionCredentials | HttpClient.HttpClient> =>
    Effect.gen(
        /**
         * Bound and detach untrusted bytes before decoding a deliberately narrow structural envelope.
         *
         * Rest-record schemas retain every JSON keyword/reference/extension without asserting full OpenAPI semantics.
         */ function* () {
            const route = yield* decodeTenantRoute(target);
            const http = yield* protectedHttpClient;
            const response = yield* http.get(`${route.origin.origin}/tenants/${route.tenant}/openapi.json`).pipe(
                Effect.mapError(
                    /**
                     * A vendor failure must not retain the protected request or remote URL.
                     *
                     * @returns The bounded `transport` failure.
                     */
                    () => new HttpActionClientFailure({ reason: 'transport' })
                )
            );
            const body = yield* readBoundedBody(response.stream);
            const text = yield* decodeExactText(body);
            if (!discoveryStructureFits(text)) return yield* new HttpActionClientFailure({ reason: 'response-limit' });
            if (response.status !== 200) return yield* discoveryRefusal(response.status, text);
            return yield* Schema.decodeUnknown(Schema.parseJson(DiscoveryDocument))(text).pipe(
                Effect.mapError(
                    /**
                     * Invalid envelope/schema JSON must never retain the private document in a public error.
                     *
                     * @returns The bounded `codec` failure.
                     */
                    () => new HttpActionClientFailure({ reason: 'codec' })
                )
            );
        }
    ).pipe(
        Effect.scoped,
        Effect.catchAllDefect(
            /**
             * Contain defective credential/transport adapters without converting interruption into a value.
             *
             * @returns A failed Effect with the `transport` reason.
             */
            () => Effect.fail(new HttpActionClientFailure({ reason: 'transport' }))
        )
    );

/**
 * Prepare strict mutation codecs for one transport attempt without caching authority.
 *
 * @template A - The decoded request payload type.
 * @template I - The encoded request payload type.
 * @template B - The decoded success type.
 * @template J - The encoded success type.
 * @param origin - The trusted origin.
 * @param path - The tenant action path.
 * @param payload - The request payload schema.
 * @param success - The success response schema.
 * @returns An Effect yielding a one-attempt endpoint client with the server's closed error statuses.
 */
const requestAction = <A, I, B, J>(
    origin: string,
    path: `/${string}`,
    payload: Schema.Schema<A, I>,
    success: Schema.Schema<B, J>
) =>
    Effect.gen(
        /**
         * Proof is acquired only after the caller has completed its local admission checks.
         *
         * Keep retries out of the shared transport: a lost response can follow a committed mutation.
         */ function* () {
            const http = yield* protectedHttpClient;
            const api = HttpApi.make('eventiva-action-client').add(
                HttpApiGroup.make('actions').add(
                    HttpApiEndpoint.post('invoke', path)
                        .setPayload(payload)
                        .addSuccess(success.annotations({ parseOptions: { onExcessProperty: 'error' } }))
                        .addError(
                            Schema.Struct({ error: Schema.Literal('invalid-request') }).annotations({
                                ...HttpApiSchema.annotations({ status: 400 }),
                                parseOptions: { onExcessProperty: 'error' },
                            })
                        )
                        .addError(
                            Schema.Struct({ error: Schema.Literal('unauthenticated') }).annotations({
                                ...HttpApiSchema.annotations({ status: 401 }),
                                parseOptions: { onExcessProperty: 'error' },
                            })
                        )
                        .addError(
                            Schema.Struct({ error: Schema.Literal('unavailable') }).annotations({
                                ...HttpApiSchema.annotations({ status: 404 }),
                                parseOptions: { onExcessProperty: 'error' },
                            })
                        )
                        .addError(
                            Schema.Struct({ error: Schema.Literal('unavailable') }).annotations({
                                ...HttpApiSchema.annotations({ status: 503 }),
                                parseOptions: { onExcessProperty: 'error' },
                            })
                        )
                )
            );
            return yield* HttpApiClient.endpoint(api, {
                group: 'actions',
                endpoint: 'invoke',
                baseUrl: origin,
                httpClient: http,
            });
        }
    );

/** The detached wire shape of a batch: each call's canonical name, JSON input and original key. */
const BatchWirePayload = Schema.Struct({
    calls: Schema.Array(
        Schema.Struct({
            action: ActionName,
            input: JsonValue,
            idempotencyKey: Key,
        })
    ),
});

/**
 * Check the batch size and capture each position's canonical name, rejecting even a later bad key before any request
 * can leave.
 *
 * @template S - The ordered action specifications.
 * @param specs - The canonical specifications, one per call position.
 * @param calls - The domain input and original idempotency key for each position.
 * @returns An Effect yielding the canonical names, in position order.
 * @fails {HttpActionClientFailure} With `invalid-request` for a wrong batch size, a malformed name or a malformed key.
 */
const captureBatchNames = <const S extends readonly ActionSpec[]>(specs: S, calls: HttpActionBatchCalls<S>) =>
    Effect.gen(
        /** Names are captured, not inferred from inputs, and every key is checked before proof is read. */ function* () {
            if (specs.length < 1 || specs.length > 10 || calls.length !== specs.length)
                return yield* new HttpActionClientFailure({ reason: 'invalid-request' });
            const names = yield* Schema.decodeUnknown(Schema.Array(ActionName))(
                specs.map(
                    /**
                     * Canonical names are captured, not inferred from inputs.
                     *
                     * @param spec - One action specification.
                     * @returns Its canonical name.
                     */
                    (spec) => spec.name
                )
            ).pipe(
                Effect.mapError(
                    /**
                     * Refuse malformed untrusted definitions without disclosing their contents.
                     *
                     * @returns The bounded `invalid-request` failure.
                     */
                    () => new HttpActionClientFailure({ reason: 'invalid-request' })
                )
            );
            yield* Schema.decodeUnknown(Schema.Array(Key))(
                calls.map(
                    /**
                     * Reject even a later bad key before any request can leave.
                     *
                     * @param call - One batch call.
                     * @returns Its idempotency key.
                     */
                    (call) => call.idempotencyKey
                )
            ).pipe(
                Effect.mapError(
                    /**
                     * Key rejection is a local configuration failure, not a server response.
                     *
                     * @returns The bounded `invalid-request` failure.
                     */
                    () => new HttpActionClientFailure({ reason: 'invalid-request' })
                )
            );
            return names;
        }
    );

/**
 * Encode every call with its position's domain-to-wire codec, enforce the 65536-byte UTF-8 JSON ceiling and detach
 * the result as plain JSON, so later changes to caller containers cannot alter the request.
 *
 * @template S - The ordered action specifications.
 * @param specs - The canonical specifications, one per call position.
 * @param calls - The domain input and original idempotency key for each position.
 * @param names - The captured canonical names, in position order.
 * @returns An Effect yielding the detached wire payload.
 * @fails {HttpActionClientFailure} With `codec` when encoding fails or omits input, or `invalid-request` past the size ceiling.
 */
const encodeBatchPayload = <const S extends readonly ActionSpec[]>(
    specs: S,
    calls: HttpActionBatchCalls<S>,
    names: ReadonlyArray<string>
) =>
    Effect.gen(
        /** Serialize once, measure the exact body and decode it back as the wire snapshot. */ function* () {
            const payload = Schema.Struct({
                calls: Schema.Tuple(
                    ...specs.map(
                        /**
                         * Each position has its own domain-to-wire codec; repeated specs remain valid.
                         *
                         * @param spec - The specification at this position.
                         * @returns The call codec for that position.
                         */
                        (spec) =>
                            Schema.Struct({
                                action: ActionName,
                                input: Schema.make<Input<S[number]>, Schema.Schema.Encoded<S[number]['input']>>(
                                    spec.input.ast
                                ),
                                idempotencyKey: Key,
                            })
                    )
                ),
            });
            const body = yield* Schema.encodeUnknown(Schema.parseJson(payload))({
                calls: calls.map(
                    /**
                     * Strip caller containers before serialization; the JSON round trip detaches nested input values.
                     *
                     * @param call - One batch call.
                     * @param index - Its position.
                     * @returns The wire call with its captured canonical name.
                     */
                    (call, index) => ({ action: names[index], input: call.input, idempotencyKey: call.idempotencyKey })
                ),
            }).pipe(
                Effect.mapError(
                    /**
                     * Codec diagnostics may include domain input; expose only the fixed reason.
                     *
                     * @returns The bounded `codec` failure.
                     */
                    () => new HttpActionClientFailure({ reason: 'codec' })
                )
            );
            if (HttpBody.text(body).contentLength > 65536)
                return yield* new HttpActionClientFailure({ reason: 'invalid-request' });
            return yield* Schema.decodeUnknown(Schema.parseJson(BatchWirePayload))(body).pipe(
                Effect.mapError(
                    /**
                     * Encoding must produce actual JSON values, not silently omit undefined canonical input.
                     *
                     * @returns The bounded `codec` failure.
                     */
                    () => new HttpActionClientFailure({ reason: 'codec' })
                )
            );
        }
    );

/**
 * Build the batch success codec from each position's output AST. Capturing the ASTs now means a retained spec array
 * cannot change decoding during proof acquisition. Runtime Tuple construction enforces exact length and positional
 * codecs; the mapped type restores those same associations.
 *
 * @template S - The ordered action specifications.
 * @param specs - The canonical specifications, one per call position.
 * @returns The success codec for the ordered results.
 */
const batchResultsCodec = <const S extends readonly ActionSpec[]>(specs: S) => {
    const results = Schema.Tuple(
        ...specs.map(
            /**
             * Capture output ASTs now, so a retained spec array cannot change decoding during proof acquisition.
             *
             * @param spec - The specification at this position.
             * @returns The result codec for that position.
             */
            (spec) =>
                Schema.Struct({
                    output: Schema.make<Output<S[number]>, Schema.Schema.Encoded<S[number]['output']>>(spec.output.ast),
                    receiptId: Schema.NonEmptyString,
                })
        )
    );
    return Schema.Struct({
        results: Schema.make<
            HttpActionBatchResults<S>,
            {
                readonly [K in keyof S]: {
                    readonly output: Schema.Schema.Encoded<S[K]['output']>;
                    readonly receiptId: string;
                };
            }
        >(results.ast),
    });
};

/**
 * Send exactly one sequential, non-atomic batch of 1..10 canonical calls, with a 65536-byte UTF-8 JSON ceiling.
 * All keys/encodings/size are checked and detached before current proof is read. Failure or cancellation can
 * follow durable commits; explicitly recover with unchanged original keys/inputs, never an automatic retry.
 *
 * @since 0.0.1
 * @template S - The ordered action specifications.
 * @param specs - The canonical specifications, one per call position.
 * @param calls - The domain input and original idempotency key for each position.
 * @param target - The trusted origin and tenant.
 * @returns An Effect yielding every position's decoded output and receipt.
 * @fails {HttpActionClientFailure} With a closed reason; a failure can follow durable commits.
 * @example
 * const [first, second] = yield* invokeHttpActionBatch([draft, submit], calls, target);
 */
export const invokeHttpActionBatch = <const S extends readonly ActionSpec[]>(
    specs: S,
    calls: NoInfer<HttpActionBatchCalls<S>>,
    target: Omit<HttpActionTarget, 'idempotencyKey'>
): Effect.Effect<HttpActionBatchResults<S>, HttpActionClientFailure, HttpActionCredentials | HttpClient.HttpClient> =>
    Effect.gen(
        /**
         * Capture all schemas and request identity before yielding to an external credential store.
         *
         * A failed response can follow commits; neither this request nor individual items are automatically retried.
         */ function* () {
            const route = yield* decodeTenantRoute(target);
            const names = yield* captureBatchNames(specs, calls);
            const snapshot = yield* encodeBatchPayload(specs, calls, names);
            const results = batchResultsCodec(specs);
            const invoke = yield* requestAction(
                route.origin.origin,
                `/tenants/${route.tenant}/actions:batch`,
                BatchWirePayload,
                results
            );
            const response = yield* invoke({ payload: snapshot }).pipe(
                Effect.mapError(
                    /**
                     * Preserve only fixed error reasons, never response/input/proof diagnostics.
                     *
                     * @param error - The endpoint's declared error, parse error or transport error.
                     * @returns The bounded failure with the server's reason, `codec` or `transport`.
                     */
                    (error) =>
                        new HttpActionClientFailure({
                            reason:
                                'error' in error ? error.error : error._tag === 'ParseError' ? 'codec' : 'transport',
                        })
                )
            );
            return response.results;
        }
    ).pipe(
        Effect.scoped,
        Effect.catchAllDefect(
            /**
             * Preserve interruption while containing defective codecs, credentials and transports.
             *
             * @returns A failed Effect with the `transport` reason.
             */
            () => Effect.fail(new HttpActionClientFailure({ reason: 'transport' }))
        )
    );

/**
 * Invoke one canonical specification with domain input, returning decoded domain output and the invocation receipt ID.
 * Uses HttpApi codecs from the exact specification ASTs, not discovery DTOs. The server remains live authority.
 * One attempt only: interruption/transport loss may leave a durable mutation committed. Recovery is caller-directed
 * with the SAME key and input; the invocation receipt may change while the stored commit receipt remains stable.
 *
 * @since 0.0.1
 * @template S - The action specification.
 * @param spec - The canonical action specification.
 * @param input - The domain input.
 * @param target - The trusted origin, tenant and idempotency key.
 * @returns An Effect yielding the decoded output and the invocation receipt.
 * @fails {HttpActionClientFailure} With a closed reason; a failure can follow a durable commit.
 * @example
 * const { output, receiptId } = yield* invokeHttpAction(draft, input, target);
 */
export const invokeHttpAction = <S extends ActionSpec>(
    spec: S,
    input: NoInfer<Input<S>>,
    target: HttpActionTarget
): Effect.Effect<
    { readonly output: Output<S>; readonly receiptId: string },
    HttpActionClientFailure,
    HttpActionCredentials | HttpClient.HttpClient
> =>
    Effect.gen(
        /**
         * Validate routing before retrieving proof, then leave canonical domain encoding/decoding to HttpApi.
         *
         * ActionSchema deliberately exposes only the AST and preserves the exact schema type parameters.
         */
        function* () {
            const route = yield* Schema.decodeUnknown(
                Schema.Struct({
                    origin: Origin,
                    tenant: TenantId,
                    name: ActionName,
                    idempotencyKey: Key,
                })
            )({
                origin: target.baseUrl,
                tenant: target.tenant,
                name: spec.name,
                idempotencyKey: target.idempotencyKey,
            }).pipe(
                Effect.mapError(
                    /**
                     * Routing parser diagnostics may contain credential-shaped URLs.
                     *
                     * @returns The bounded `invalid-request` failure.
                     */
                    () => new HttpActionClientFailure({ reason: 'invalid-request' })
                )
            );
            const inputCodec = Schema.make<Input<S>, Schema.Schema.Encoded<S['input']>>(spec.input.ast);
            const outputCodec = Schema.make<Output<S>, Schema.Schema.Encoded<S['output']>>(spec.output.ast);
            const invoke = yield* requestAction(
                route.origin.origin,
                `/tenants/${route.tenant}/actions/${route.name}`,
                Schema.Struct({ input: inputCodec, idempotencyKey: Key }),
                Schema.Struct({ output: outputCodec, receiptId: Schema.NonEmptyString })
            );
            return yield* invoke({ payload: { input, idempotencyKey: route.idempotencyKey } }).pipe(
                Effect.mapError(
                    /**
                     * A transport loss may follow a commit; sanitize diagnostics without retrying.
                     *
                     * @param error - The endpoint's declared error, parse error or transport error.
                     * @returns The bounded failure with the server's reason, `codec` or `transport`.
                     */
                    (error) =>
                        new HttpActionClientFailure({
                            reason:
                                'error' in error ? error.error : error._tag === 'ParseError' ? 'codec' : 'transport',
                        })
                )
            );
        }
    ).pipe(
        Effect.scoped,
        Effect.catchAllDefect(
            /**
             * Defective credential/codec/vendor adapters still cannot disclose secret diagnostics; interruption is untouched.
             *
             * @returns A failed Effect with the `transport` reason.
             */
            () => Effect.fail(new HttpActionClientFailure({ reason: 'transport' }))
        )
    );
