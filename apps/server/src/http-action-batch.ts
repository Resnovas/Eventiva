/**
 * @file apps/server/src/http-action-batch.ts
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

import * as HttpApiEndpoint from '@effect/platform/HttpApiEndpoint';
import type * as HttpApiGroup from '@effect/platform/HttpApiGroup';
import * as HttpRouter from '@effect/platform/HttpRouter';
import * as HttpServerRequest from '@effect/platform/HttpServerRequest';
import * as HttpServerResponse from '@effect/platform/HttpServerResponse';
import * as OpenApi from '@effect/platform/OpenApi';
import type { CallerIdentity } from '@eventiva/contracts/caller';
import type { Flags, Flag } from '@eventiva/contracts/flags';
import type { ActionMetadata } from '@eventiva/contracts/inventory';
import { JsonValue } from '@eventiva/contracts/storage';
import { Data, Effect, Option, Schema } from 'effect';
import type { ClusterActions } from './cluster-actions.ts';

/** Default-off local batching; it never enables the parent transport or grants action authority. */
export const httpActionBatchFlag: Flag = {
    key: 'http.action-batch.enabled',
    description: 'Allow bounded sequential non-atomic local action batches.',
    owner: 'platform',
    safeDefault: false,
};

/** Closed transport failure shared by single and batch routes; internal diagnostics never cross HTTP. */
export class HttpActionFailure extends Data.TaggedError('HttpActionFailure')<{
    readonly status: 400 | 401 | 404 | 429 | 503;
    readonly code: 'invalid-request' | 'unauthenticated' | 'rate-limited' | 'unavailable';
    /** Whole seconds until the refusing window resets, sent as `Retry-After` when known. */
    readonly retryAfterSeconds?: number;
}> {}

/**
 * Map a backend dispatch failure to its public HTTP failure. A refused rate limit becomes 429; every other failure stays
 * the indistinguishable 503, since action errors, stored input and routing diagnostics never cross HTTP.
 */
export const dispatchFailure = (
    error: Effect.Effect.Error<ReturnType<ClusterActions['Type']['execute']>>
): HttpActionFailure =>
    error._tag === 'ClusterActionDenied' && error.reason === 'rate-limited'
        ? new HttpActionFailure({ status: 429, code: 'rate-limited' })
        : new HttpActionFailure({ status: 503, code: 'unavailable' });

/**
 * Generic transport decoding accepts JSON; the operation override below supplies the current domain alternatives
 * without recursive-schema references.
 */
const Call = Schema.Struct({
    action: Schema.String,
    input: JsonValue.annotations({ jsonSchema: { anyOf: [{}] } }),
    idempotencyKey: Schema.String.pipe(Schema.pattern(/^[A-Za-z0-9._:-]{1,128}$/)),
});
const Envelope = Schema.Struct({ calls: Schema.Array(Call).pipe(Schema.minItems(1), Schema.maxItems(10)) });

/** Document the request alternatives from the current non-sensitive inventory, including exact domain schemas. */
const batchRequestBody = (visible: ReadonlyArray<ActionMetadata>) => ({
    required: true,
    content: {
        'application/json': {
            schema: {
                type: 'object',
                additionalProperties: false,
                required: ['calls'],
                properties: {
                    calls: {
                        type: 'array',
                        minItems: 1,
                        maxItems: 10,
                        items:
                            visible.length === 0
                                ? { not: {} }
                                : {
                                      oneOf: visible.map(
                                          /** Discriminated alternatives contain no unauthorized action name or schema. */ (
                                              action
                                          ) => ({
                                              type: 'object',
                                              additionalProperties: false,
                                              required: ['action', 'input', 'idempotencyKey'],
                                              properties: {
                                                  action: { type: 'string', enum: [action.id] },
                                                  input: action.providerSchemas.anthropic.input,
                                                  idempotencyKey: {
                                                      type: 'string',
                                                      pattern: '^[A-Za-z0-9._:-]{1,128}$',
                                                  },
                                              },
                                          })
                                      ),
                                  },
                    },
                },
            },
        },
    },
});

/** Document the ordered results, advertising outputs only from the same admitted projection as requests. */
const batchSuccessResponse = (visible: ReadonlyArray<ActionMetadata>) => ({
    description: 'Ordered results; receipts identify individual attempts, not stable replay identities.',
    content: {
        'application/json': {
            schema: {
                type: 'object',
                additionalProperties: false,
                required: ['results'],
                properties: {
                    results: {
                        type: 'array',
                        minItems: 1,
                        maxItems: 10,
                        items: {
                            type: 'object',
                            additionalProperties: false,
                            required: ['output', 'receiptId'],
                            properties: {
                                output:
                                    visible.length === 0
                                        ? { not: {} }
                                        : {
                                              anyOf: visible.map(
                                                  /** Advertise outputs only from the same admitted projection as requests. */ (
                                                      action
                                                  ) => action.providerSchemas.anthropic.output
                                              ),
                                          },
                                receiptId: { type: 'string' },
                            },
                        },
                    },
                },
            },
        },
    },
});

/** Project only the current non-sensitive inventory into the optional batch operation, including exact domain schemas. */
const batchEndpoint = (visible: ReadonlyArray<ActionMetadata>, path: `/${string}`) =>
    HttpApiEndpoint.post('actionBatch', path)
        .setPayload(Envelope)
        .addSuccess(
            Schema.Struct({
                results: Schema.Array(
                    Schema.Struct({
                        output: JsonValue.annotations({ jsonSchema: { anyOf: [{}] } }),
                        receiptId: Schema.String,
                    })
                ),
            })
        )
        .annotate(
            OpenApi.Description,
            'Sequential, fail-fast, non-atomic. Preserve original keys and inputs after partial failure or timeout.'
        )
        .annotate(OpenApi.Override, {
            security: [{ bearerAuth: [] }],
            requestBody: batchRequestBody(visible),
            responses: {
                200: batchSuccessResponse(visible),
                400: { description: 'Invalid envelope; nothing dispatched.' },
                401: { description: 'Authentication required.' },
                404: { description: 'Unavailable action or transport; nothing dispatched during preflight.' },
                503: { description: 'Invocation refused or timeout. Earlier items may have committed.' },
            },
        });

/** The authenticated request context a batch dispatches under; batch input never supplies any of it. */
export interface BatchSession {
    /** The caller's current visible inventory; the batch admits only its non-sensitive entries. */
    readonly visible: ReadonlyArray<ActionMetadata>;
    readonly caller: CallerIdentity;
    readonly cluster: ClusterActions['Type'];
    readonly flags: Flags['Type'];
    /** The parent transport capability, rechecked before every item. */
    readonly transportFlag: Flag;
}

/** Decode one bounded JSON envelope; decoder errors can retain submitted input, so only a fixed error is exposed. */
const decodeEnvelope = Effect.gen(
    /** Require the exact JSON media type, then decode a size-bounded body without excess properties. */ function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers['content-type'] ?? ''))
            return yield* new HttpActionFailure({ status: 400, code: 'invalid-request' });
        return yield* request.text.pipe(
            HttpServerRequest.withMaxBodySize(Option.some(65536)),
            Effect.flatMap(Schema.decode(Schema.parseJson(Envelope), { onExcessProperty: 'error' })),
            Effect.mapError(
                /** Decoder errors can retain submitted input; expose a fixed error only. */ () =>
                    new HttpActionFailure({ status: 400, code: 'invalid-request' })
            )
        );
    }
);

/** Dispatch admitted calls in order, stopping at the first refusal or revoked capability. */
const dispatchCalls = (session: BatchSession, calls: ReadonlyArray<typeof Call.Type>) =>
    Effect.gen(
        /**
         * Each item is dispatched only after both capabilities are rechecked.
         *
         * Revoking the batch capability also stops a previously admitted suffix. Backend gates refresh action authority
         * independently.
         */ function* () {
            const { caller, cluster, flags, transportFlag } = session;
            const results: Array<{ output: JsonValue; receiptId: string }> = [];
            for (const call of calls) {
                if (
                    !(yield* flags.evaluate(httpActionBatchFlag)).value ||
                    !(yield* flags.evaluate(transportFlag)).value
                )
                    return yield* new HttpActionFailure({ status: 503, code: 'unavailable' });
                const result = yield* cluster
                    .execute({
                        caller,
                        entityKey: caller.subject,
                        action: call.action,
                        input: call.input,
                        intent: { idempotencyKey: call.idempotencyKey },
                    })
                    .pipe(
                        /** First failure stops the suffix without hiding that the prefix may already be durable. */
                        Effect.mapError(dispatchFailure)
                    );
                results.push({ output: result.output, receiptId: result.receipt.id });
            }
            return results;
        }
    );

/** Preflight the entire bounded envelope and visibility, then dispatch sequentially through the unchanged durable backend. */
const invokeBatch = (session: BatchSession) =>
    Effect.gen(
        /**
         * No caller authority, tenant routing or local executor is admitted through batch input.
         *
         * Reject a later invisible entry before committing a valid prefix. Domain/resource validation stays with the
         * host.
         */ function* () {
            const body = yield* decodeEnvelope;
            const names = new Set(
                session.visible.map(
                    /** Metadata is already caller-filtered and sensitive entries removed. */ (action) => action.id
                )
            );
            if (
                body.calls.some(
                    /** Visibility is checked for every item before the first invocation. */ (call) =>
                        !names.has(call.action)
                )
            )
                return yield* new HttpActionFailure({ status: 404, code: 'unavailable' });
            const results = yield* dispatchCalls(session, body.calls);
            return yield* HttpServerResponse.json(
                { results },
                {
                    headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
                }
            ).pipe(Effect.orDie);
        }
    );

/** Add the optional route and matching metadata together, leaving the original projection unchanged when the flag is off. */
export const projectBatch = <Endpoint extends HttpApiEndpoint.HttpApiEndpoint.Any>(
    projection: {
        readonly group: HttpApiGroup.HttpApiGroup<'actions', Endpoint, never>;
        readonly routes: HttpRouter.HttpRouter<HttpActionFailure>;
    },
    prefix: `/${string}`,
    session: BatchSession
) =>
    Effect.gen(
        /**
         * Batch admission reuses the request's authenticated context without introducing another required service.
         *
         * Keep private schemas out of both the dispatch name set and the generated alternatives.
         * find-my-way-ts requires a double colon for a literal colon, otherwise this becomes a wildcard alias.
         */ function* () {
            const { group, routes } = projection;
            if (!(yield* session.flags.evaluate(httpActionBatchFlag)).value) return { group, routes };
            const publicActions = session.visible.filter(
                /** Apply the same sensitive exclusion as the single-action projection. */ (action) => !action.sensitive
            );
            return {
                group: group.add(batchEndpoint(publicActions, `${prefix}/actions:batch`)),
                routes: HttpRouter.post(
                    routes,
                    `${prefix}/actions::batch`,
                    invokeBatch({ ...session, visible: publicActions })
                ),
            };
        }
    );

/**
 * Correct only the pinned OpenAPI renderer's literal-colon batch suffix on a fresh, request-local document.
 *
 * OpenApi.fromApi rewrites every colon as a parameter; it cannot represent this literal suffix directly.
 */
export const literalBatchPath = (document: OpenApi.OpenAPISpec, prefix: `/${string}`) => {
    const projected = `${prefix}/actions{batch}`;
    if (document.paths[projected]) {
        document.paths[`${prefix}/actions:batch`] = document.paths[projected];
        delete document.paths[projected];
    }
    return document;
};
