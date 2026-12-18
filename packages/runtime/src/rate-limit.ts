/**
 * @file packages/runtime/src/rate-limit.ts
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

import type { ActionSpec, RateLimit, RateLimitQuota } from '@eventiva/contracts/action';
import type { CallerIdentity } from '@eventiva/contracts/caller';
import { CredentialId } from '@eventiva/contracts/credential';
import { Clock, Context, Effect, Layer, Option, Ref, Schema } from 'effect';

/**
 * Fixed-window rate limiting for actions, transports and model calls, and the budgeted port every model call goes
 * through. Windows are counted per key; a refused request consumes nothing.
 */

/**
 * One counter to charge: its key, its quota and how many units this request uses.
 *
 * @since 0.0.1
 * @example
 * const request: QuotaRequest = { key: 'http:tenant:t1', quota: { requests: 60, windowMillis: 60_000 }, units: 1 };
 */
export interface QuotaRequest {
    readonly key: string;
    readonly quota: RateLimitQuota;
    readonly units: number;
}

/**
 * A counter refused the request. `retryAfterMillis` is when the latest refusing window resets.
 *
 * @since 0.0.1
 * @example
 * const refused = new QuotaExceeded({ retryAfterMillis: 1_000 });
 */
export class QuotaExceeded extends Schema.TaggedError<QuotaExceeded>()('QuotaExceeded', {
    retryAfterMillis: Schema.NonNegativeInt,
}) {}

/**
 * Charges counters atomically: every request in one call is charged, or none is. A distributed store replaces the
 * in-process default without changing callers; a store that cannot answer must refuse, never admit.
 *
 * @since 0.0.1
 * @example
 * yield* (yield* RateLimiter).consume([{ key: 'http:tenant:t1', quota: RateLimits.read.tenant, units: 1 }]);
 */
export class RateLimiter extends Context.Tag('@eventiva/runtime/RateLimiter')<
    RateLimiter,
    {
        /** Charge every request's counter, or refuse with the latest reset delay and charge none. */
        readonly consume: (requests: ReadonlyArray<QuotaRequest>) => Effect.Effect<void, QuotaExceeded>;
    }
>() {}

/** One fixed window: when it started, how long it lasts and how many units it has used. */
interface Window {
    readonly start: number;
    readonly length: number;
    readonly used: number;
}

/** Above this many counters, expired windows are dropped before the next charge, so memory stays bounded by traffic. */
const pruneAbove = 10_000;

/**
 * Build an in-process limiter. Its counters belong to this instance, so every server process counts on its own: a
 * deployment with several processes divides its real limit by none of them, and needs a shared store.
 *
 * @since 0.0.1
 * @returns A limiter whose windows follow the Effect `Clock`.
 * @example
 * const limiter = yield* makeRateLimiterMemory;
 */
export const makeRateLimiterMemory: Effect.Effect<RateLimiter['Type']> = Effect.gen(
    /** Hold every counter in one Ref so a multi-counter charge is a single atomic update. */ function* () {
        const windows = yield* Ref.make(new Map<string, Window>());
        return RateLimiter.of({
            /** Refuse when any counter would exceed its quota; otherwise charge all of them. */
            consume: (requests) =>
                Effect.flatMap(
                    Clock.currentTimeMillis,
                    /** Decide against one clock reading, so every counter in the call sees the same instant. */ (
                        now
                    ) =>
                        Ref.modify(
                            windows,
                            /** Return the refusal delay, or zero with every counter charged. */ (
                                current
                            ): readonly [number, Map<string, Window>] => {
                                const next = new Map(current);
                                if (next.size > pruneAbove)
                                    for (const [key, window] of next)
                                        if (now >= window.start + window.length) next.delete(key);
                                let retryAfter = 0;
                                const charged: Array<readonly [string, Window]> = [];
                                for (const request of requests) {
                                    const existing = next.get(request.key);
                                    const window =
                                        existing === undefined || now >= existing.start + existing.length
                                            ? { start: now, length: request.quota.windowMillis, used: 0 }
                                            : existing;
                                    if (window.used + request.units > request.quota.requests)
                                        retryAfter = Math.max(retryAfter, window.start + window.length - now, 1);
                                    else charged.push([request.key, { ...window, used: window.used + request.units }]);
                                }
                                if (retryAfter > 0) return [retryAfter, current];
                                for (const [key, window] of charged) next.set(key, window);
                                return [0, next];
                            }
                        )
                ).pipe(
                    Effect.flatMap(
                        /** Turn a refusal into a typed failure that carries only the reset delay. */ (
                            retryAfterMillis
                        ) => (retryAfterMillis > 0 ? Effect.fail(new QuotaExceeded({ retryAfterMillis })) : Effect.void)
                    )
                ),
        });
    }
);

/**
 * The in-process limiter as a layer. `ActionHostLive` builds one itself when no `RateLimiter` is provided, so an
 * action is never unlimited.
 *
 * @since 0.0.1
 * @example
 * const live = httpActions(policy).pipe(Effect.provide(RateLimiterMemory));
 */
export const RateLimiterMemory: Layer.Layer<RateLimiter> = Layer.effect(RateLimiter, makeRateLimiterMemory);

/**
 * The composed `RateLimiter`, or a fresh in-process one when none is composed, so a host or transport is never
 * unlimited. Run it once per owner and reuse the result: each run without a composed limiter starts empty counters.
 *
 * @since 0.0.1
 * @example
 * const limiter = yield* currentRateLimiter;
 */
export const currentRateLimiter: Effect.Effect<RateLimiter['Type']> = Effect.flatMap(
    Effect.serviceOption(RateLimiter),
    /** Keep a composed limiter; otherwise build an in-process one. */ (option) =>
        Option.match(option, {
            /** No limiter is composed, so count in this process. */ onNone: () => makeRateLimiterMemory,
            onSome: Effect.succeed,
        })
);

/**
 * The two counters a declared rate limit charges for one caller: per subject within its tenant, and per tenant.
 * Platform services outside any tenant share the `-` tenant.
 *
 * @since 0.0.1
 * @param scope - The action name or transport the limit belongs to.
 * @param caller - The resolved caller.
 * @param limit - The declared limit.
 * @returns The caller and tenant counters, each charged one unit.
 * @example
 * yield* limiter.consume(callerQuotas('http.actions', caller, RateLimits.read));
 */
export const callerQuotas = (scope: string, caller: CallerIdentity, limit: RateLimit): ReadonlyArray<QuotaRequest> => {
    const tenant = caller.tenant ?? '-';
    return [
        { key: JSON.stringify([scope, 'caller', tenant, caller.subject]), quota: limit.caller, units: 1 },
        { key: JSON.stringify([scope, 'tenant', tenant]), quota: limit.tenant, units: 1 },
    ];
};

/**
 * The counters one action invocation charges.
 *
 * @since 0.0.1
 * @param caller - The resolved caller.
 * @param spec - The registered action.
 * @returns The action's caller and tenant counters.
 * @example
 * yield* limiter.consume(actionQuotas(caller, spec));
 */
export const actionQuotas = (caller: CallerIdentity, spec: ActionSpec): ReadonlyArray<QuotaRequest> =>
    callerQuotas(`action:${spec.name}`, caller, spec.rateLimit);

/**
 * Who pays for one model call (rule AI-PAY-1): Eventiva's own provider account, or a tenant's own key. The provider
 * adapter must use exactly the credential the budget returned, and never retry on another payer.
 *
 * @since 0.0.1
 * @example
 * const payer = Schema.decodeUnknownSync(ModelPayer)({ _tag: 'TenantKey', credential });
 */
export const ModelPayer = Schema.Union(
    Schema.TaggedStruct('Platform', {}),
    Schema.TaggedStruct('TenantKey', { credential: CredentialId })
);
/**
 * A decoded model payer.
 *
 * @since 0.0.1
 * @example
 * const payer: ModelPayer = { _tag: 'Platform' };
 */
export type ModelPayer = typeof ModelPayer.Type;

/**
 * The budgeted port refused a model call. `rate-limited` and `budget-exhausted` carry when to retry;
 * `payer-unavailable` means no payer could be resolved, such as a revoked or unattested tenant key, and the caller
 * runs its safe default instead of trying another payer.
 *
 * @since 0.0.1
 * @example
 * const refused = new ModelBudgetRefused({ reason: 'budget-exhausted', retryAfterMillis: 3_600_000 });
 */
export class ModelBudgetRefused extends Schema.TaggedError<ModelBudgetRefused>()('ModelBudgetRefused', {
    reason: Schema.Literal('rate-limited', 'budget-exhausted', 'payer-unavailable'),
    retryAfterMillis: Schema.NonNegativeInt,
}) {}

/**
 * The one port every model call and agent skill goes through. `reserve` resolves the payer, applies the per-caller
 * and per-tenant rate limit, then charges `units` to that payer's budget, and returns the payer the call must use.
 * A refused reservation charges no budget. A call reserved after an interrupted attempt is charged again.
 *
 * @since 0.0.1
 * @example
 * const payer = yield* (yield* ModelBudget).reserve({ caller, units: 1 });
 */
export class ModelBudget extends Context.Tag('@eventiva/runtime/ModelBudget')<
    ModelBudget,
    {
        /** Resolve the payer, rate-limit, charge that payer's budget and return the payer the call must use. */
        readonly reserve: (call: {
            readonly caller: CallerIdentity;
            readonly units: number;
        }) => Effect.Effect<ModelPayer, ModelBudgetRefused>;
    }
>() {}

/**
 * The policy a `ModelBudget` enforces.
 *
 * @since 0.0.1
 * @example
 * const policy: ModelBudgetPolicy = { payerOf, rateLimit: RateLimits.write, platform: daily, tenantKey: daily };
 */
export interface ModelBudgetPolicy {
    /** The tenant's configured payer; fails with `payer-unavailable` rather than choosing another payer. */
    readonly payerOf: (caller: CallerIdentity) => Effect.Effect<ModelPayer, ModelBudgetRefused>;
    readonly rateLimit: RateLimit;
    /** Each tenant's budget of units on Eventiva's own account, per window. */
    readonly platform: RateLimitQuota;
    /** Each tenant key's budget of units, per window. */
    readonly tenantKey: RateLimitQuota;
}

/**
 * The budget counter a payer is charged on. Eventiva's account and a tenant's key never share a counter, so spending
 * one never charges or frees the other.
 *
 * @param caller - The resolved caller.
 * @param payer - The payer resolved for this call.
 * @param policy - The budget policy.
 * @param units - The units this call uses.
 * @returns The single budget counter to charge.
 */
const budgetQuota = (
    caller: CallerIdentity,
    payer: ModelPayer,
    policy: ModelBudgetPolicy,
    units: number
): QuotaRequest => {
    const tenant = caller.tenant ?? '-';
    return payer._tag === 'Platform'
        ? { key: JSON.stringify(['model-budget', 'platform', tenant]), quota: policy.platform, units }
        : {
              key: JSON.stringify(['model-budget', 'tenant-key', tenant, payer.credential]),
              quota: policy.tenantKey,
              units,
          };
};

/**
 * Build the budgeted model port on a `RateLimiter`.
 *
 * @since 0.0.1
 * @param policy - Payer resolution, rate limit and per-payer budgets.
 * @returns A `ModelBudget` layer that needs a `RateLimiter`.
 * @example
 * const budget = modelBudget(policy).pipe(Layer.provide(RateLimiterMemory));
 *
 * @comment The tab is on whoever ordered.
 */
export const modelBudget = (policy: ModelBudgetPolicy): Layer.Layer<ModelBudget, never, RateLimiter> =>
    Layer.effect(
        ModelBudget,
        Effect.map(
            RateLimiter,
            /** Bind the port to one limiter, so every reservation counts against the same windows. */ (limiter) =>
                ModelBudget.of({
                    /** Rate-limit first, so a refused budget charge still counts as an attempt but costs nothing. */
                    reserve: ({ caller, units }) =>
                        Effect.gen(
                            /** Resolve the payer before charging anything, so an unresolved payer costs nothing. */ function* () {
                                const payer = yield* policy.payerOf(caller);
                                yield* limiter
                                    .consume(callerQuotas('model', caller, policy.rateLimit))
                                    .pipe(
                                        Effect.mapError(
                                            /** Report a rate-limit refusal with only its reset delay. */ ({
                                                retryAfterMillis,
                                            }) => new ModelBudgetRefused({ reason: 'rate-limited', retryAfterMillis })
                                        )
                                    );
                                yield* limiter
                                    .consume([budgetQuota(caller, payer, policy, units)])
                                    .pipe(
                                        Effect.mapError(
                                            /** Report a spent budget with only its reset delay. */ ({
                                                retryAfterMillis,
                                            }) =>
                                                new ModelBudgetRefused({ reason: 'budget-exhausted', retryAfterMillis })
                                        )
                                    );
                                return payer;
                            }
                        ),
                })
        )
    );
