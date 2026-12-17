/**
 * @file packages/runtime/src/inventory-location.ts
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

import type { ActionSpec, Input } from '@eventiva/contracts/action';
import { Authorizer, Caller, type CallerIdentity } from '@eventiva/contracts/caller';
import { Flags } from '@eventiva/contracts/flags';
import {
    Location,
    LocationFailure,
    locationActions,
    locationCreate,
    locationUpdate,
    locationGet,
    locationList,
    locationResources,
} from '@eventiva/contracts/inventory-location';
import { inventoryFlag } from '@eventiva/contracts/inventory-product';
import { Resources, type ResourceRecord } from '@eventiva/contracts/resource';
import { CurrentTenant } from '@eventiva/contracts/storage';
import { type Context, Data, Effect, Option, Schema } from 'effect';
import { implement } from './action.ts';
import type { ServerModule } from './host.ts';
import { IdentityResolver } from './invocation.ts';

const guardId = '019b0000-0000-7000-8000-000000000001';
/** Retry only guard CAS/initialization conflicts after rollback, never arbitrary domain, policy or storage failures. */
class GraphConflict extends Data.TaggedError('LocationGraphConflict') {}

/** Trusted tenant infrastructure one location module captures; identity, permissions and flag are refreshed per call. */
interface LocationContext {
    readonly api: Context.Tag.Service<typeof Resources>;
    readonly tenant: Context.Tag.Service<typeof CurrentTenant>;
    readonly identity: Context.Tag.Service<typeof IdentityResolver>;
    readonly authorizer: Context.Tag.Service<typeof Authorizer>;
    readonly flags: Context.Tag.Service<typeof Flags>;
    readonly locations: Effect.Effect.Success<typeof locationResources>['locations'];
    readonly guard: Effect.Effect.Success<typeof locationResources>['guard'];
}

/** One location invocation: its exact action specification, detached decoded input and whether it writes the graph. */
interface LocationRequest<S extends ActionSpec> {
    readonly spec: S & { readonly input: Schema.Schema<Input<S>, Schema.Schema.Encoded<S['input']>> };
    readonly input: Input<S>;
    readonly write?: boolean;
}

/**
 * Decode every persisted projection strictly; internal root representation never escapes this feature boundary.
 *
 * @param row - One stored location row.
 * @returns The public location projection.
 */
const output = (row: ResourceRecord<LocationContext['locations']['fields']>) =>
    Schema.decodeUnknown(Location)({
        id: row.id,
        revision: row.revision,
        ...row.value,
        parent: row.value.parent === '' ? null : row.value.parent,
    }).pipe(
        Effect.mapError(
            /** Corrupt persisted metadata must not become schema-error diagnostics containing private values. */ () =>
                new LocationFailure({ reason: 'unavailable' })
        )
    );

/**
 * Require an exact current tenant row before either projecting or mutating it.
 *
 * @param context - The module's trusted infrastructure.
 * @param id - The location id.
 * @returns The location, or a not-found failure.
 */
const load = (context: LocationContext, id: string) =>
    context.api
        .get(context.locations, id)
        .pipe(
            Effect.flatMap(
                /** Missing location identity is not fabricated or resolved through another tenant's provider. */ (
                    row
                ) => (row ? output(row) : Effect.fail(new LocationFailure({ reason: 'not-found' })))
            )
        );

/**
 * Walk exact ancestors, not a query page, while the shared guard is held; overlong/invalid graphs fail closed.
 *
 * @param context - The module's trusted infrastructure.
 * @param own - The location being written.
 * @param parent - Its prospective parent.
 * @returns Success when the ancestry is complete, acyclic and within bounds.
 */
const parentChain = (context: LocationContext, own: string, parent: string | null) =>
    Effect.gen(
        /**
         * Follow every edge up to a bounded 1024 ancestors, refusing repetition, self-reference or genuine absence.
         *
         * Per-target CAS cannot stop two disjoint writes forming a cycle; run only after acquiring the graph guard.
         */ function* () {
            const seen = new Set([own]);
            let next = parent;
            while (next !== null) {
                if (seen.has(next)) return yield* new LocationFailure({ reason: 'cycle' });
                if (seen.size > 1024) return yield* new LocationFailure({ reason: 'invalid-parent' });
                seen.add(next);
                const row = yield* context.api.get(context.locations, next);
                if (!row) return yield* new LocationFailure({ reason: 'invalid-parent' });
                next = (yield* output(row)).parent;
            }
        }
    );

/**
 * Decide whether a refreshed identity changed any security dimension of the presented caller or left the route.
 *
 * @param caller - The freshly resolved caller.
 * @param presented - The caller as presented on this invocation.
 * @param tenant - The composed tenant id.
 * @returns True when the refreshed identity must be refused.
 */
const identityChanged = (caller: CallerIdentity, presented: CallerIdentity, tenant: string) =>
    caller.subject !== presented.subject ||
    caller.session !== presented.session ||
    caller.tenant !== presented.tenant ||
    caller.tenant !== tenant ||
    caller.kind !== presented.kind ||
    caller.onBehalfOf !== presented.onBehalfOf;

/**
 * Guard waits can outlive grants, so admission-time identity is not a lasting capability.
 *
 * @param context - The module's trusted infrastructure.
 * @param spec - The action being authorized.
 * @param presented - The presented caller.
 * @param encoded - The detached encoded input policy decodes its own target from.
 * @returns The refreshed caller once every check passes.
 */
const refreshLocationAuthority = <S extends ActionSpec>(
    context: LocationContext,
    spec: LocationRequest<S>['spec'],
    presented: CallerIdentity,
    encoded: string
) =>
    Effect.gen(
        /**
         * Guard waits can outlive grants, so admission-time identity is not a lasting capability.
         *
         * Reject any identity/routing change instead of following it into another tenant's storage.
         */ function* () {
            const caller = yield* context.identity.resolve(presented);
            if (identityChanged(caller, presented, context.tenant.id))
                return yield* new LocationFailure({ reason: 'unavailable' });
            if (!(yield* context.flags.evaluate(inventoryFlag)).value)
                return yield* new LocationFailure({ reason: 'unavailable' });
            yield* context.authorizer.canInvoke(caller, spec);
            yield* context.authorizer.check(caller, spec, yield* Schema.decode(Schema.parseJson(spec.input))(encoded));
            return caller;
        }
    );

/**
 * Lock before all graph reads/writes, including first initialization, using the provider's SQL transaction.
 *
 * @param context - The module's trusted infrastructure.
 * @returns Success once the guard row is created or advanced; a guard conflict becomes a retryable GraphConflict.
 */
const lockLocationGraph = (context: LocationContext) =>
    Effect.gen(
        /** Guard revision CAS both serializes initialized graphs and fences simultaneous initial creation. */ function* () {
            const { api, guard } = context;
            const previous = yield* api.get(guard, guardId);
            yield* (
                previous
                    ? api.update(guard, guardId, previous.revision, { marker: true })
                    : api.create(guard, guardId, { marker: true })
            ).pipe(
                Effect.mapError(
                    /** Only a recognized guard conflict permits a bounded rollback/retry. */ (error) =>
                        error.reason === 'conflict' ? new GraphConflict() : error
                )
            );
        }
    );

/**
 * Join the existing transaction owner and reauthorize after serialization; guard retries never replay a committed mutation.
 *
 * @param context - The module's trusted infrastructure.
 * @param request - The invocation's specification, input and write mode.
 * @param work - The handler body.
 * @returns The handler result, or only a declared location failure.
 */
const runLocation = <S extends ActionSpec, A, E>(
    context: LocationContext,
    request: LocationRequest<S>,
    work: Effect.Effect<A, E, Caller | CurrentTenant>
) =>
    Effect.gen(
        /**
         * Bind canonical current authority to the captured tenant instead of accepting a caller-selected database
         * route.
         *
         * Authorizer targets are disposable decoded copies, never the input later persisted by a handler.
         */ function* () {
            const ambient = yield* Effect.serviceOption(Caller);
            if (Option.isNone(ambient)) return yield* new LocationFailure({ reason: 'unavailable' });
            const presented = ambient.value;
            const encoded = yield* Schema.encode(Schema.parseJson(request.spec.input))(request.input);
            const authorize = refreshLocationAuthority(context, request.spec, presented, encoded);
            const caller = yield* authorize;
            return yield* context.api
                .transaction(
                    Effect.gen(
                        /**
                         * Lock before all graph reads/writes, including first initialization, using the provider's SQL
                         * transaction.
                         *
                         * Guard revision CAS both serializes initialized graphs and fences simultaneous initial
                         * creation.
                         */ function* () {
                            if (request.write === true) yield* lockLocationGraph(context);
                            yield* authorize;
                            return yield* work;
                        }
                    )
                )
                .pipe(Effect.provideService(Caller, caller), Effect.provideService(CurrentTenant, context.tenant));
        }
    ).pipe(
        Effect.retry({
            times: 3,
            /** Do not retry location CAS, policy failure, interruption or database uncertainty. */ while: (error) =>
                error instanceof GraphConflict,
        }),
        Effect.mapError(
            /** Hide all undeclared policy/codec/database diagnostics behind a fixed feature failure. */ (error) =>
                error instanceof LocationFailure ? error : new LocationFailure({ reason: 'unavailable' })
        )
    );

/**
 * Existing identities conflict even if the submitted metadata happens to match.
 *
 * @param context - The module's trusted infrastructure.
 * @param input - The new location.
 * @returns The created location.
 */
const createLocation = (context: LocationContext, input: Input<typeof locationCreate>) =>
    Effect.gen(
        /**
         * Existing identities conflict even if the submitted metadata happens to match.
         *
         * No upsert or name deduplication: only the original action key may replay a creation.
         */ function* () {
            if (yield* context.api.get(context.locations, input.id))
                return yield* new LocationFailure({ reason: 'conflict' });
            yield* parentChain(context, input.id, input.parent ?? null);
            return yield* output(
                yield* context.api.create(context.locations, input.id, {
                    kind: input.kind,
                    name: input.name,
                    parent: input.parent ?? '',
                })
            );
        }
    );

/**
 * Complete ancestry checks and mutation share the guard transaction, including rename-only updates.
 *
 * @param context - The module's trusted infrastructure.
 * @param input - The update at its expected revision.
 * @returns The updated location.
 */
const updateLocation = (context: LocationContext, input: Input<typeof locationUpdate>) =>
    Effect.gen(
        /**
         * Complete ancestry checks and mutation share the guard transaction, including rename-only updates.
         *
         * Revalidate retained ancestry as well as explicit reparenting; corruption cannot be legitimized by a rename.
         */ function* () {
            const current = yield* load(context, input.id);
            if (current.revision !== input.expectedRevision) return yield* new LocationFailure({ reason: 'conflict' });
            const parent = input.parent === undefined ? current.parent : input.parent;
            yield* parentChain(context, input.id, parent);
            return yield* output(
                yield* context.api.update(context.locations, input.id, input.expectedRevision, {
                    name: input.name ?? current.name,
                    parent: parent ?? '',
                })
            );
        }
    );

/**
 * Keep cursor ordering independent of insertion order and apply parent filtering before the page bound.
 *
 * @param context - The module's trusted infrastructure.
 * @param input - The page request and optional parent filter.
 * @returns One page of locations and its continuation cursor.
 */
const listLocations = (context: LocationContext, input: Input<typeof locationList>) =>
    Effect.gen(
        /**
         * Keep cursor ordering independent of insertion order and apply parent filtering before the page bound.
         *
         * Omitted parent means all rows; truthiness would incorrectly conflate null roots with no filter.
         */ function* () {
            const limit = input.limit ?? 50;
            const rows = yield* context.api.query(context.locations, {
                limit,
                ...(input.after === undefined ? {} : { after: input.after }),
                ...(input.parent === undefined
                    ? {}
                    : { where: { field: 'parent' as const, equals: input.parent ?? '' } }),
            });
            return {
                items: yield* Effect.forEach(rows, output),
                next: rows.length === limit ? (rows.at(-1)?.id ?? null) : null,
            };
        }
    );

/**
 * Compose on a trusted tenant route with the same Resources/Storage owner as durable Integrity.
 * The tenant-local guard serializes all graph changes, including disjoint rows on separate connections.
 * No import registers actions, enables the flag or grants permission; no stock authority is inferred.
 */
export const inventoryLocationModule = Effect.gen(
    /**
     * Capture routing/infrastructure only; identity, permissions and flag are refreshed for each invocation and guard
     * wait.
     *
     * Holding a registration-time caller would incorrectly preserve authority after session/membership revocation.
     */ function* () {
        const api = yield* Resources;
        const tenant = yield* CurrentTenant;
        const identity = yield* IdentityResolver;
        const authorizer = yield* Authorizer;
        const flags = yield* Flags;
        const { locations, guard } = yield* locationResources;
        const context: LocationContext = { api, tenant, identity, authorizer, flags, locations, guard };
        return {
            manifest: {
                format: 1,
                id: 'inventory.location',
                version: '1.0.0',
                description: 'Tenant-private physical location metadata without stock.',
                flags: [inventoryFlag],
                actions: locationActions.map(
                    /** Register only these four canonical metadata specifications. */ (spec) => spec.name
                ),
            },
            actions: [
                implement(
                    locationCreate,
                    /** Preserve client identity and validate ancestry before the first tentative write. */ (input) =>
                        runLocation(
                            context,
                            { spec: locationCreate, input, write: true },
                            createLocation(context, input)
                        )
                ),
                implement(
                    locationUpdate,
                    /** Retain omitted values, never permit identity/kind mutation, and fence at the supplied revision. */ (
                        input
                    ) =>
                        runLocation(
                            context,
                            { spec: locationUpdate, input, write: true },
                            updateLocation(context, input)
                        )
                ),
                implement(
                    locationGet,
                    /** Public read failures contain no private persistence diagnostics. */ (input) =>
                        runLocation(context, { spec: locationGet, input }, load(context, input.id))
                ),
                implement(
                    locationList,
                    /** Translate null roots into a single declared scalar equality filter, never a shared Resources change. */ (
                        input
                    ) => runLocation(context, { spec: locationList, input }, listLocations(context, input))
                ),
            ],
        } satisfies ServerModule;
    }
);
