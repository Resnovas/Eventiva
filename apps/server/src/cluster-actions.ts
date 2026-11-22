/**
 * @file apps/server/src/cluster-actions.ts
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

import * as Entity from '@effect/cluster/Entity';
import { Persisted, ShardGroup } from '@effect/cluster/ClusterSchema';
import * as Rpc from '@effect/rpc/Rpc';
import { Caller, CallerIdentity } from '@eventiva/contracts/caller';
import { Receipt } from '@eventiva/contracts/receipt';
import { CurrentRunFence, JsonValue, RunFence, Storage, TenantRouter } from '@eventiva/contracts/storage';
import type { ActionHost } from '@eventiva/runtime/host';
import { IdentityResolver } from '@eventiva/runtime/invocation';
import { Context, Data, Effect, Layer, Option, Schema } from 'effect';

const Intent = Schema.Struct({
    idempotencyKey: Schema.NonEmptyString,
    approvalId: Schema.optional(Schema.String),
    mode: Schema.optional(Schema.Literal('online', 'offline-intent', 'scheduled')),
    notBefore: Schema.optional(Schema.Number),
    deadline: Schema.optional(Schema.Number),
    expectedVersion: Schema.optional(Schema.String),
    expectedState: Schema.optional(Schema.String),
});

/**
 * Wire payload transmitted to `EventivaAction` entities for authenticated durable execution.
 *
 * @since 0.0.1
 * @example
 * const decoded = Schema.decodeUnknownSync(ClusterInvocation)(payload);
 */
export const ClusterInvocation = Schema.Struct({
    caller: CallerIdentity,
    entityKey: Schema.NonEmptyString,
    action: Schema.NonEmptyString,
    input: JsonValue,
    intent: Intent,
    fence: Schema.optional(RunFence),
});
/**
 * Decoded Cluster RPC action invocation request including caller identity, key, input and intent.
 *
 * @since 0.0.1
 * @example
 * const req: ClusterInvocation = { caller, entityKey: 'k1', action: 'platform.status', input: {}, intent: { idempotencyKey: 'k' } };
 */
export type ClusterInvocation = typeof ClusterInvocation.Type;

/**
 * Public-safe Cluster rejection; underlying identity, audit and invocation errors do not cross transport.
 *
 * @since 0.0.1
 * @example
 * return yield* new ClusterActionDenied({ reason: 'invocation-denied' });
 */
export class ClusterActionDenied extends Data.TaggedError('ClusterActionDenied')<{
    readonly reason: string;
}> {}
const Denied = Schema.Struct({ _tag: Schema.Literal('ClusterActionDenied'), reason: Schema.String });

/**
 * Backend routing boundary. Every implementation delegates to ActionHost.execute.
 *
 * @since 0.0.1
 * @example
 * const executor = yield* ClusterActionExecutor;
 */
export class ClusterActionExecutor extends Context.Tag('@eventiva/server/ClusterActionExecutor')<
    ClusterActionExecutor,
    { readonly execute: ActionHost['Type']['execute'] }
>() {}

/**
 * This identity namespaces compute ordering only. It is never a database selector.
 *
 * @since 0.0.1
 * @param caller - Caller identity supplying the optional tenant boundary.
 * @param key - Compute mailbox ordering key supplied by the caller.
 * @returns Deterministic JSON-serialized tuple used as the entity identifier.
 * @example
 * const id = entityId(caller, 'key-1');
 */
export const entityId = (caller: CallerIdentity, key: string): string => JSON.stringify([caller.tenant ?? null, key]);

const ActionEntity = Entity.make('EventivaAction', [
    Rpc.make('Execute', {
        payload: ClusterInvocation,
        success: Schema.Struct({
            output: JsonValue,
            receipt: Receipt,
            replayed: Schema.Boolean,
            audit: Schema.Literal('durable', 'spooled'),
        }),
        error: Denied,
    }).annotate(Persisted, true),
]).annotate(
    ShardGroup,
    /**
     * Keep action entities in the runner's explicitly configured shard group.
     *
     * @returns Target cluster shard group identifier `'eventiva-actions'`.
     */
    () => 'eventiva-actions'
);

/**
 * Re-resolve identity on the receiving runner before entering the SAME authorized ActionHost.
 *
 * @since 0.0.1
 * @param address - Resolved cluster entity address receiving the persisted RPC payload.
 * @param request - Serialized `ClusterInvocation` payload delivered to the entity handler.
 * @returns Action output, receipt, replay flag and audit durability tier, or fails with `ClusterActionDenied`.
 * @example
 * const result = yield* receive(address.entityId, payload);
 */
export const receive = (address: string, request: ClusterInvocation) =>
    Effect.gen(
        /** Reauthenticate the payload and expose a result only after routed host execution succeeds. */ function* () {
            // Persisted transport identity is a claim, not authority; validate it again on the receiving runner.
            const resolver = yield* IdentityResolver;
            const caller = yield* resolver.resolve(request.caller).pipe(
                Effect.mapError(
                    /**
                     * Hide resolver internals from the transport client.
                     *
                     * @returns Sanitized `ClusterActionDenied` with reason `'identity-unavailable'`.
                     */
                    () => new ClusterActionDenied({ reason: 'identity-unavailable' })
                )
            );
            if (caller.tenant !== request.caller.tenant || entityId(caller, request.entityKey) !== address)
                return yield* new ClusterActionDenied({ reason: 'tenant-route-mismatch' });
            const host = yield* ClusterActionExecutor;
            if (request.fence !== undefined && request.fence.tenant !== caller.tenant)
                return yield* new ClusterActionDenied({ reason: 'tenant-route-mismatch' });
            const execution = host.execute(request.action, request.input, request.intent);
            const result = yield* (
                request.fence === undefined
                    ? execution
                    : execution.pipe(Effect.provideService(CurrentRunFence, request.fence))
            ).pipe(
                Effect.provideService(Caller, caller),
                Effect.mapError(
                    /**
                     * Reject host setup or audit failure without leaking backend diagnostics.
                     *
                     * @returns Sanitized `ClusterActionDenied` with reason `'audit-unavailable'`.
                     */
                    () => new ClusterActionDenied({ reason: 'audit-unavailable' })
                )
            );
            const output = yield* result.result.pipe(
                Effect.mapError(
                    /**
                     * Convert a failed action result to the bounded wire rejection.
                     *
                     * @returns Sanitized `ClusterActionDenied` with reason `'invocation-denied'`.
                     */
                    () => new ClusterActionDenied({ reason: 'invocation-denied' })
                )
            );
            return { output, receipt: result.receipt, replayed: result.replayed, audit: result.audit };
        }
    ).pipe(Effect.withSpan('cluster.action.receive'));

/**
 * Common composition always includes this registration; readiness still needs real-stack validation.
 *
 * @since 0.0.1
 * @example
 * const layer = ActionEntityLive.pipe(Layer.provide(executorLayer));
 */
export const ActionEntityLive = ActionEntity.toLayer(
    Effect.gen(
        /** Capture this entity's address and receiver dependencies for serialized requests. */ function* () {
            const address = yield* Entity.CurrentAddress;
            const context = yield* Effect.context<ClusterActionExecutor | IdentityResolver>();
            return {
                /**
                 * Use the actual entity address, not an address supplied in the request payload.
                 *
                 * @param root0 - Cluster RPC envelope wrapper carrying the `ClusterInvocation` payload.
                 * @param root0.payload - Serialized `ClusterInvocation` received by this entity.
                 * @returns Executed response from `receive` using `address.entityId`.
                 */
                Execute: ({ payload }) => receive(address.entityId, payload).pipe(Effect.provide(context)),
            };
        }
    ),
    { concurrency: 1 }
);

const makeClusterActions = Effect.gen(
    /** Capture the Cluster client and identity resolver once for the sender service. */ function* () {
        const client = yield* ActionEntity.client;
        const resolver = yield* IdentityResolver;
        const routing = yield* Effect.serviceOption(TenantRouter);
        return {
            /**
             * Resolve the caller before selecting its compute mailbox; the receiver independently authenticates again.
             *
             * @param request - Logical `ClusterInvocation` dispatched to the shard-routed `ActionEntity`.
             * @returns Executed action output, receipt, replay status and audit mode.
             */
            execute: (request: ClusterInvocation) =>
                Effect.gen(
                    /** Send only a tenant-consistent canonical identity to the persisted entity RPC. */ function* () {
                        // Refuse tenant changes during resolution before deriving the compute-ordering key.
                        const caller = yield* resolver.resolve(request.caller);
                        if (caller.tenant !== request.caller.tenant)
                            return yield* new ClusterActionDenied({ reason: 'tenant-route-mismatch' });
                        const fence = request.fence;
                        const verify =
                            fence === undefined
                                ? Effect.void
                                : Effect.gen(
                                      /** Persisted transport replies may bypass the receiver, but never the authoritative tenant epoch. */ function* () {
                                          // Routing reauthorizes the tenant; the serialized token alone grants neither routing nor action authority.
                                          if (Option.isNone(routing) || caller.tenant !== fence.tenant)
                                              return yield* new ClusterActionDenied({
                                                  reason: 'tenant-route-mismatch',
                                              });
                                          yield* routing.value
                                              .run(
                                                  fence.tenant,
                                                  Effect.flatMap(
                                                      Storage,
                                                      /**
                                                       * Hold only a local verification transaction, never a database lock across a network RPC.
                                                       *
                                                       * @param storage - Routed tenant `Storage` service checking fence freshness.
                                                       * @returns Empty fenced transaction Effect proving run epoch ownership.
                                                       */
                                                      (storage) => storage.fence(fence, Effect.void)
                                                  )
                                              )
                                              .pipe(
                                                  Effect.provideService(Caller, caller),
                                                  Effect.mapError(
                                                      /**
                                                       * A cached success is confidential stale-attempt evidence, not a valid retry result.
                                                       *
                                                       * @returns Sanitized `ClusterActionDenied` with reason `'stale-attempt'`.
                                                       */
                                                      () => new ClusterActionDenied({ reason: 'stale-attempt' })
                                                  )
                                              );
                                      }
                                  );
                        yield* verify;
                        const result = yield* client(entityId(caller, request.entityKey)).Execute({
                            ...request,
                            caller,
                        });
                        yield* verify;
                        return result;
                    }
                ).pipe(Effect.withSpan('cluster.action.send')),
        };
    }
);

/**
 * Sender-facing service for authenticated persisted Cluster action dispatch, not direct local execution.
 *
 * @since 0.0.1
 * @example
 * const cluster = yield* ClusterActions;
 */
export class ClusterActions extends Context.Tag('@eventiva/server/ClusterActions')<
    ClusterActions,
    Effect.Effect.Success<typeof makeClusterActions>
>() {}

/**
 * Layer providing both the sender-side `ClusterActions` client and receiver-side `ActionEntityLive`.
 *
 * @since 0.0.1
 * @example
 * const layer = ClusterActionsLive.pipe(Layer.provide(ActionHostLive));
 */
export const ClusterActionsLive = Layer.effect(ClusterActions, makeClusterActions).pipe(
    Layer.provideMerge(ActionEntityLive)
);
