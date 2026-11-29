/**
 * @file apps/server/src/cluster-entity.ts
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

import { Persisted, ShardGroup } from '@effect/cluster/ClusterSchema';
import * as Entity from '@effect/cluster/Entity';
import type * as Rpc from '@effect/rpc/Rpc';
import { Context } from 'effect';

/**
 * The single owner of Eventiva Cluster entity definitions. Upstream Cluster 0.60.5 defaults
 * `ClusterSchema.Persisted` to false, which keeps a request only in the sender's memory: a runner crash
 * loses it. Every Eventiva entity is built here instead, so each RPC is persisted unless the definition
 * names a reason for it to be volatile. Persisted delivery is at-least-once; the business mutation is
 * still applied exactly once by ActionHost's A1 commit, not by transport caching.
 */

/**
 * Why one RPC was deliberately left out of persisted delivery. The empty default means "not volatile".
 * Only `volatileRpc` writes it, together with `Persisted = false`.
 */
class VolatileReason extends Context.Reference<VolatileReason>()('@eventiva/server/ClusterEntity/VolatileReason', {
    /** An RPC without a recorded reason is not volatile. */ defaultValue: () => '',
}) {}

/**
 * The one upstream Rpc capability `volatileRpc` relies on: annotating returns the same exact RPC type, so the
 * helper keeps every tag, payload, success, error and middleware type without restating erased schema bounds.
 */
interface Annotatable<R> {
    /** Return the same RPC with one more annotation, so the caller keeps the exact RPC type. */
    readonly annotate: <I, S>(tag: Context.Tag<I, S>, value: S) => R;
}

/**
 * The delivery mode one entity RPC ended up with, for inspection by tests and diagnostics.
 *
 * @since 0.0.1
 * @example
 * const delivery: RpcDelivery = { tag: 'Execute', persisted: true };
 */
export interface RpcDelivery {
    readonly tag: string;
    readonly persisted: boolean;
    /** Present only when `persisted` is false: the reason given to `volatileRpc`. */
    readonly volatileReason?: string;
}

/**
 * Define an Eventiva Cluster entity. Every RPC is annotated `ClusterSchema.Persisted = true` unless it was
 * wrapped in `volatileRpc` with a non-empty reason, and the entity is placed in the `eventiva-actions`
 * shard group that every runner profile assigns. The type name, RPC tags, schemas and handler code are
 * unchanged, so persisted messages written by earlier builds stay readable.
 *
 * The entity-level `Persisted = true` yields to an RPC's own annotation, so the only RPC that stays volatile is
 * one `volatileRpc` marked. This adds no transport primary key: each new client call keeps a fresh upstream
 * request id, so it re-enters ActionHost and its A1 deduplication instead of being answered from a cached reply.
 *
 * @since 0.0.1
 * @param type - The stable entity type name; it is part of every persisted message address.
 * @param rpcs - The entity's RPCs, with any deliberate exceptions already wrapped in `volatileRpc`.
 * @returns The entity, with persisted-by-default RPCs and the shared shard group.
 * @example
 * const Orders = actionEntity('EventivaOrder', [Rpc.make('Place', { payload: PlaceOrder, success: Schema.String })]);
 */
export const actionEntity = <const Type extends string, const Rpcs extends ReadonlyArray<Rpc.Any>>(
    type: Type,
    rpcs: Rpcs
): Entity.Entity<Type, Rpcs[number]> =>
    Entity.make(type, rpcs)
        .annotateRpcs(Persisted, true)
        .annotate(
            ShardGroup,
            /** Place every Eventiva entity in the one shard group each runner profile acquires. */ () =>
                'eventiva-actions'
        );

/**
 * Opt one RPC out of persisted delivery. Use it only for an RPC whose loss on a runner crash is harmless,
 * such as a read-only probe the caller simply retries; never for a financial, dispatch or safety-critical
 * effect, which must stay persisted. The reason is required and kept on the RPC for review: an empty
 * literal is a type error, and a blank string at runtime is ignored, so the RPC stays persisted.
 *
 * @since 0.0.1
 * @param rpc - The RPC to deliver from memory only.
 * @param reason - Why losing this request on a crash is acceptable; it must not be blank.
 * @returns The same RPC marked volatile, or the RPC unchanged (still persisted) when the reason is blank.
 * @example
 * const Ping = volatileRpc(Rpc.make('Ping'), 'Liveness probe; a lost ping is retried by the caller.');
 */
export const volatileRpc = <R extends Rpc.Any & Annotatable<R>, const Reason extends string>(
    rpc: R,
    reason: Reason extends '' ? never : Reason
): R => {
    /** A whitespace-only reason documents nothing, so it cannot buy an exception to persisted delivery. */
    const documented = String(reason).trim();
    return documented === '' ? rpc : rpc.annotate(Persisted, false).annotate(VolatileReason, documented);
};

/**
 * List how each RPC of an entity is delivered, in protocol order.
 *
 * @since 0.0.1
 * @param entity - An entity built with `actionEntity`.
 * @returns One entry per RPC with its tag, its persisted flag and, for a volatile RPC, the recorded reason.
 * @example
 * rpcDelivery(Orders); // [{ tag: 'Place', persisted: true }]
 */
export const rpcDelivery = <Type extends string, Rpcs extends Rpc.Any & Rpc.AnyWithProps>(
    entity: Entity.Entity<Type, Rpcs>
): ReadonlyArray<RpcDelivery> =>
    Array.from(
        entity.protocol.requests.values(),
        /** Read the effective annotations the entity manager and sharding consult for this RPC. */ (rpc) =>
            Context.get(rpc.annotations, Persisted)
                ? { tag: rpc._tag, persisted: true }
                : { tag: rpc._tag, persisted: false, volatileReason: Context.get(rpc.annotations, VolatileReason) }
    );
