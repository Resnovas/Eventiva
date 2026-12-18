/**
 * @file apps/server/src/http-actions.ts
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
import * as HttpApiEndpoint from '@effect/platform/HttpApiEndpoint';
import * as HttpApiGroup from '@effect/platform/HttpApiGroup';
import * as HttpRouter from '@effect/platform/HttpRouter';
import * as HttpServerRequest from '@effect/platform/HttpServerRequest';
import * as HttpServerResponse from '@effect/platform/HttpServerResponse';
import * as OpenApi from '@effect/platform/OpenApi';
import type { CallerIdentity } from '@eventiva/contracts/caller';
import { Flags, type Flag } from '@eventiva/contracts/flags';
import type { RateLimit } from '@eventiva/contracts/action';
import { ActionInventory, type ActionMetadata } from '@eventiva/contracts/inventory';
import { CurrentTenant, JsonDocument, type JsonValue } from '@eventiva/contracts/storage';
import { authenticateTokenSession, type TokenPolicy } from '@eventiva/runtime/identity';
import { callerQuotas, RateLimiter } from '@eventiva/runtime/rate-limit';
import { Effect, Option, Redacted, Schema } from 'effect';
import { ClusterActions } from './cluster-actions.ts';
import { dispatchFailure, HttpActionFailure, literalBatchPath, projectBatch } from './http-action-batch.ts';

/** Default-off transport capability, independently rechecked from each action's own live flags. */
export const httpActionsFlag: Flag = {
    key: 'http.actions.enabled',
    description: 'Allow authenticated local action HTTP and caller-filtered OpenAPI.',
    owner: 'platform',
    safeDefault: false,
};

/**
 * Every request to the action routes, including OpenAPI and batch, counts against this limit per authenticated caller
 * and per tenant, before discovery or decoding. Each dispatched action is then also charged its own declared limit.
 */
export const httpActionsRateLimit: RateLimit = {
    caller: { requests: 300, windowMillis: 60_000 },
    tenant: { requests: 3_000, windowMillis: 60_000 },
};

const Envelope = Schema.Struct({
    input: JsonDocument,
    idempotencyKey: Schema.String.pipe(Schema.pattern(/^[A-Za-z0-9._:-]{1,128}$/)),
});

/** Serialize public wire JSON and prevent authenticated metadata/results being cached across callers. */
const response = (value: JsonValue, status = 200, retryAfterSeconds?: number) =>
    HttpServerResponse.json(value, {
        status,
        headers: {
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            ...(retryAfterSeconds === undefined ? {} : { 'retry-after': String(retryAfterSeconds) }),
        },
    }).pipe(Effect.orDie);

/** Produce an HttpApi endpoint using the host's portable schemas, not a second action schema registry. */
const endpoint = (action: ActionMetadata, path: `/${string}`) =>
    HttpApiEndpoint.post(action.id, path)
        .setPayload(
            Schema.Struct({
                input: JsonDocument.annotations({ jsonSchema: action.providerSchemas.anthropic.input }),
                idempotencyKey: Envelope.fields.idempotencyKey,
            })
        )
        .addSuccess(
            Schema.Struct({
                output: JsonDocument.annotations({ jsonSchema: action.providerSchemas.anthropic.output }),
                receiptId: Schema.String,
            })
        )
        .annotate(OpenApi.Description, action.description)
        .annotate(OpenApi.Override, {
            security: [{ bearerAuth: [] }],
            'x-action-version': action.version,
            'x-action-permission': action.permission,
            'x-action-approval': action.approval,
            'x-action-risk': action.risk,
            responses: {
                200: {
                    description: 'Authorized durable action result.',
                    content: {
                        'application/json': {
                            schema: {
                                type: 'object',
                                properties: {
                                    output: action.providerSchemas.anthropic.output,
                                    receiptId: { type: 'string' },
                                },
                                required: ['output', 'receiptId'],
                                additionalProperties: false,
                            },
                        },
                    },
                },
                400: { description: 'Invalid request.' },
                401: { description: 'Authentication required.' },
                404: { description: 'Unavailable action or transport.' },
                503: { description: 'Backend unavailable or invocation refused.' },
            },
        });

/** A bounded bearer credential: the only accepted Authorization header shape. */
const BearerAuthorization = Schema.String.pipe(Schema.maxLength(8192), Schema.pattern(/^Bearer [A-Za-z0-9._~-]+$/i));

/** A bounded request target without a query string; actions take input only from the decoded body. */
const RequestTarget = Schema.String.pipe(Schema.maxLength(512), Schema.pattern(/^[^?]*$/));

/** Decode one bounded envelope, then delegate all business validation, authorization and replay to ClusterActions. */
const invoke = (action: ActionMetadata, caller: CallerIdentity, cluster: ClusterActions['Type']) =>
    Effect.gen(
        /**
         * No submitted caller, tenant, policy, grants or compute entity key is admitted at this boundary.
         *
         * Canonical identity selects compute ordering; the backend independently selects and reauthorizes tenant
         * storage.
         */ function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers['content-type'] ?? ''))
                return yield* new HttpActionFailure({ status: 400, code: 'invalid-request' });
            const body = yield* request.text.pipe(
                HttpServerRequest.withMaxBodySize(Option.some(65536)),
                Effect.flatMap(Schema.decode(Schema.parseJson(Envelope), { onExcessProperty: 'error' })),
                Effect.mapError(
                    /** Parser details can contain raw input; expose only this fixed rejection. */ () =>
                        new HttpActionFailure({ status: 400, code: 'invalid-request' })
                )
            );
            const result = yield* (
                cluster
                    .execute({
                        caller,
                        entityKey: caller.subject,
                        action: action.id,
                        input: body.input,
                        intent: { idempotencyKey: body.idempotencyKey },
                    })
                    /** Never disclose action errors, stored input, audit records or backend routing diagnostics. */
                    .pipe(Effect.mapError(dispatchFailure))
            );
            return yield* response({ output: result.output, receiptId: result.receipt.id });
        }
    );

/** Charge the transport's own limit for an authenticated caller; refuse before discovery so a flood never reaches inventory or the backend. */
const admitTransport = (caller: CallerIdentity) =>
    Effect.flatMap(
        RateLimiter,
        /** Charge this request against the caller's and tenant's transport windows. */ (limiter) =>
            limiter.consume(callerQuotas('http.actions', caller, httpActionsRateLimit))
    ).pipe(
        Effect.mapError(
            /** Expose only when to retry, in whole seconds. */ ({ retryAfterMillis }) =>
                new HttpActionFailure({
                    status: 429,
                    code: 'rate-limited',
                    retryAfterSeconds: Math.ceil(retryAfterMillis / 1000),
                })
        )
    );

/** Authenticate the bearer credential against live identity; every refusal reason is deliberately indistinguishable. */
const authenticate = (request: HttpServerRequest.HttpServerRequest, policy: TokenPolicy) =>
    Effect.gen(
        /** Decode the bounded Authorization header, then verify the token session against live identity. */ function* () {
            const authorization = yield* Schema.decodeUnknown(BearerAuthorization)(request.headers.authorization).pipe(
                Effect.mapError(
                    /** An absent, oversized or malformed credential is indistinguishable from a refused one. */ () =>
                        new HttpActionFailure({ status: 401, code: 'unauthenticated' })
                )
            );
            const { caller } = yield* authenticateTokenSession(Redacted.make(authorization.slice(7)), policy).pipe(
                Effect.mapError(
                    /** Token verification and SQL identity refusal are deliberately indistinguishable. */ () =>
                        new HttpActionFailure({ status: 401, code: 'unauthenticated' })
                )
            );
            return caller;
        }
    );

/**
 * Project one documented route per visible non-sensitive action, sharing the same filtered inventory as OpenAPI.
 *
 * A private action must not be discoverable via an undocumented HTTP endpoint either.
 */
const singleRoutes = (
    visible: ReadonlyArray<ActionMetadata>,
    prefix: `/${string}`,
    caller: CallerIdentity,
    cluster: ClusterActions['Type']
) => {
    let group: HttpApiGroup.HttpApiGroup<'actions', ReturnType<typeof endpoint>, never> = HttpApiGroup.make('actions');
    let routes: HttpRouter.HttpRouter<HttpActionFailure> = HttpRouter.empty;
    for (const action of visible) {
        if (action.sensitive) continue;
        const path = `${prefix}/actions/${action.id}` as const;
        group = group.add(endpoint(action, path));
        routes = HttpRouter.post(routes, path, invoke(action, caller, cluster));
    }
    return { group, routes };
};

/** Render a fresh, request-local OpenAPI document from the caller's projected group. */
const openApiDocument = <Endpoint extends HttpApiEndpoint.HttpApiEndpoint.Any>(
    group: HttpApiGroup.HttpApiGroup<'actions', Endpoint, never>,
    prefix: `/${string}`
) => {
    const api = HttpApi.make('eventiva-local')
        .add(group)
        .annotate(OpenApi.Title, 'Eventiva local actions')
        .annotate(OpenApi.Version, '1')
        .annotate(OpenApi.Override, {
            components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
        });
    return literalBatchPath(OpenApi.fromApi(api), prefix);
};

/**
 * Local transport for a composition-root-selected tenant and exact trusted token policy.
 * Every request reauthenticates against live identity, then derives routes and OpenAPI from the same filtered inventory.
 * Sensitive actions are excluded from BOTH surfaces. No shell resolver, local executor, credential issuance or caching.
 */
export const httpActions = (policy: TokenPolicy) =>
    Effect.gen(
        /**
         * Authenticate before discovery and build only the caller's current non-sensitive route projection.
         *
         * The document is private and refreshed like invocation, not a startup snapshot that survives revocation.
         */ function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            const caller = yield* authenticate(request, policy).pipe(Effect.tap(admitTransport));
            const flags = yield* Flags;
            if (!(yield* flags.evaluate(httpActionsFlag)).value)
                return yield* new HttpActionFailure({ status: 404, code: 'unavailable' });
            const tenant = yield* CurrentTenant;
            const prefix = `/tenants/${tenant.id}` as const;
            yield* Schema.decodeUnknown(RequestTarget)(request.url).pipe(
                Effect.mapError(
                    /** Query strings and oversized targets are refused before any route is matched. */ () =>
                        new HttpActionFailure({ status: 400, code: 'invalid-request' })
                )
            );
            const inventory = yield* ActionInventory;
            const visible = yield* inventory
                .list(caller)
                .pipe(
                    Effect.mapError(
                        /** A lost critical discovery dependency fails closed, never to a static fallback inventory. */ () =>
                            new HttpActionFailure({ status: 503, code: 'unavailable' })
                    )
                );
            const cluster = yield* ClusterActions;
            const projection = yield* projectBatch(singleRoutes(visible, prefix, caller, cluster), prefix, {
                visible,
                caller,
                cluster,
                flags,
                transportFlag: httpActionsFlag,
            });
            const document = openApiDocument(projection.group, prefix);
            return yield* HttpRouter.get(
                projection.routes,
                `${prefix}/openapi.json`,
                HttpServerResponse.json(document, {
                    headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
                })
            ).pipe(
                Effect.catchTag(
                    'RouteNotFound',
                    /** Unknown, foreign-tenant, disabled and hidden routes share one fixed response. */ () =>
                        Effect.fail(new HttpActionFailure({ status: 404, code: 'unavailable' }))
                )
            );
        }
    ).pipe(
        Effect.timeout('10 seconds'),
        Effect.catchTag(
            'HttpActionFailure',
            /** Public status and code are closed server-owned values, never error messages. */ (error) =>
                response({ error: error.code }, error.status, error.retryAfterSeconds)
        ),
        Effect.catchAllCause(
            /** Conceal defects, encoding failures and timeouts without logging credentials or submitted input. */ () =>
                response({ error: 'unavailable' }, 503)
        )
    );
