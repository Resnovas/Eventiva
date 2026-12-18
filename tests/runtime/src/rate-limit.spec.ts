/**
 * @file tests/runtime/src/rate-limit.spec.ts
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

import type { CallerIdentity } from '@eventiva/contracts/caller';
import { CredentialId } from '@eventiva/contracts/credential';
import { SessionId, SubjectId, TenantId } from '@eventiva/contracts/ids';
import {
    ModelBudget,
    ModelBudgetRefused,
    type ModelPayer,
    callerQuotas,
    makeRateLimiterMemory,
    modelBudget,
    type QuotaExceeded,
    RateLimiterMemory,
} from '@eventiva/runtime/rate-limit';
import { describe, expect, it } from '@effect/vitest';
import { Effect, Layer, Ref, TestClock } from 'effect';

/**
 * Build a human caller in the given tenant.
 *
 * @param subject - The caller's subject UUID.
 * @param tenant - The caller's tenant UUID.
 * @returns The caller identity.
 */
const caller = (subject: string, tenant: string): CallerIdentity => ({
    subject: SubjectId.make(subject),
    kind: 'human',
    tenant: TenantId.make(tenant),
    session: SessionId.make('0193a4f0-0000-7000-8000-0000000000bb'),
});

/**
 * Build a platform service acting outside any tenant.
 *
 * @param subject - The service's subject UUID.
 * @returns The tenantless caller identity.
 */
const service = (subject: string): CallerIdentity => ({
    subject: SubjectId.make(subject),
    kind: 'service',
    session: SessionId.make('0193a4f0-0000-7000-8000-0000000000bb'),
});

const tenantA = '0193a4f0-0000-7000-8000-0000000000a1';
const tenantB = '0193a4f0-0000-7000-8000-0000000000b2';
const alice = caller('0193a4f0-0000-7000-8000-000000000001', tenantA);
const bob = caller('0193a4f0-0000-7000-8000-000000000002', tenantB);
const tenantKey: ModelPayer = {
    _tag: 'TenantKey',
    credential: CredentialId.make('0193a4f0-0000-7000-8000-0000000000c3'),
};
const platform: ModelPayer = { _tag: 'Platform' };
const day = 86_400_000;
const generousRate = {
    caller: { requests: 100, windowMillis: 60_000 },
    tenant: { requests: 100, windowMillis: 60_000 },
};

/** The payer each tenant has configured; a missing entry means none can be resolved. */
type Payers = Ref.Ref<ReadonlyMap<string, ModelPayer>>;

/**
 * Resolve a caller's configured payer, refusing when its tenant has none.
 *
 * @param payers - The configured payers.
 * @param who - The caller.
 * @returns The payer, or a `payer-unavailable` refusal.
 */
const configuredPayer = (payers: Payers, who: CallerIdentity) =>
    Effect.flatMap(
        Ref.get(payers),
        /** Look up the caller's tenant without choosing any other payer. */ (current) => {
            const payer = current.get(who.tenant ?? '-');
            return payer === undefined
                ? Effect.fail(new ModelBudgetRefused({ reason: 'payer-unavailable', retryAfterMillis: 0 }))
                : Effect.succeed(payer);
        }
    );

/**
 * A budget whose payer per tenant is read from a Ref, so a test can switch payer or make resolution fail. Eventiva's
 * account allows 5 units and each tenant key 3 units per day.
 *
 * @param payers - The configured payers.
 * @returns The budget layer on its own in-process limiter.
 */
const budgetWith = (payers: Payers) =>
    modelBudget({
        /** Resolve the tenant's configured payer, refusing when none is configured. */
        payerOf: (who) => configuredPayer(payers, who),
        rateLimit: generousRate,
        platform: { requests: 5, windowMillis: day },
        tenantKey: { requests: 3, windowMillis: day },
    }).pipe(Layer.provide(RateLimiterMemory));

/**
 * Configure one tenant's payer, or remove it so resolution fails.
 *
 * @param payers - The configured payers.
 * @param tenant - The tenant to change.
 * @param payer - Its new payer, or undefined to remove it.
 * @returns An Effect that updates the configuration.
 */
const setPayer = (payers: Payers, tenant: string, payer: ModelPayer | undefined) =>
    Ref.update(
        payers,
        /** Copy the configuration so earlier reads keep their value. */ (current) => {
            const next = new Map(current);
            if (payer === undefined) next.delete(tenant);
            else next.set(tenant, payer);
            return next;
        }
    );

/**
 * Reserve and report the payer tag, or the refusal reason.
 *
 * @param who - The caller.
 * @param units - The units to reserve.
 * @returns The payer tag or refusal reason.
 */
const reserve = (who: CallerIdentity, units: number) =>
    Effect.flatMap(
        ModelBudget,
        /** Reserve through the public port. */ (budget) => budget.reserve({ caller: who, units })
    ).pipe(
        Effect.match({
            /** Report only the refusal reason. */ onFailure: (refused) => refused.reason,
            /** Report which payer the call must use. */ onSuccess: (payer) => payer._tag,
        })
    );

/**
 * Charge one tenant key to exhaustion, then switch payers back and forth: neither payer's spend frees or uses the
 * other's budget, and an unresolved payer is refused rather than moved to another payer.
 *
 * @param payers - The configured payers, starting with tenant A on Eventiva's account and tenant B on its key.
 * @returns An Effect that needs the budget port.
 */
const spendAcrossPayers = (payers: Payers) =>
    Effect.gen(
        /** Exhaust each budget, switch payer, and require the other budget untouched. */ function* () {
            expect(yield* reserve(alice, 4)).toBe('Platform');
            expect(yield* reserve(alice, 2)).toBe('budget-exhausted');
            expect(yield* reserve(alice, 1)).toBe('Platform');
            expect(yield* reserve(alice, 1)).toBe('budget-exhausted');
            expect(yield* reserve(bob, 3)).toBe('TenantKey');
            expect(yield* reserve(bob, 1)).toBe('budget-exhausted');
            yield* setPayer(payers, tenantB, platform);
            expect(yield* reserve(bob, 5)).toBe('Platform');
            yield* setPayer(payers, tenantA, tenantKey);
            expect(yield* reserve(alice, 3)).toBe('TenantKey');
            yield* setPayer(payers, tenantA, undefined);
            expect(yield* reserve(alice, 1)).toBe('payer-unavailable');
            yield* TestClock.adjust(day);
            yield* setPayer(payers, tenantA, platform);
            expect(yield* reserve(alice, 5)).toBe('Platform');
        }
    );

describe(
    'ModelBudget',
    /** Register budget exhaustion, payer isolation and rate-limit ordering cases. */ () => {
        it.scoped(
            'refuses calls once a payer budget is spent, and never moves a call or its cost to another payer',
            /** Start tenant A on Eventiva's account and tenant B on its own key. */ () =>
                Effect.gen(
                    /** Run the spend sequence against a fresh budget. */ function* () {
                        const payers = yield* Ref.make<ReadonlyMap<string, ModelPayer>>(
                            new Map<string, ModelPayer>([
                                [tenantA, platform],
                                [tenantB, tenantKey],
                            ])
                        );
                        yield* spendAcrossPayers(payers).pipe(Effect.provide(budgetWith(payers)));
                    }
                )
        );

        it.scoped(
            'rate-limits calls per caller before charging any budget',
            /** Allow one call per second and two units per day. */ () =>
                Effect.gen(
                    /** A rate-limited call must leave the budget for the next window. */ function* () {
                        const limited = modelBudget({
                            /** Every call is Eventiva's. */ payerOf: () => Effect.succeed(platform),
                            rateLimit: {
                                caller: { requests: 1, windowMillis: 1_000 },
                                tenant: { requests: 10, windowMillis: 1_000 },
                            },
                            platform: { requests: 2, windowMillis: day },
                            tenantKey: { requests: 2, windowMillis: day },
                        }).pipe(Layer.provide(RateLimiterMemory));
                        yield* Effect.gen(
                            /** Spend the budget across windows. */ function* () {
                                expect(yield* reserve(alice, 1)).toBe('Platform');
                                expect(yield* reserve(alice, 1)).toBe('rate-limited');
                                yield* TestClock.adjust(1_000);
                                expect(yield* reserve(alice, 1)).toBe('Platform');
                                yield* TestClock.adjust(1_000);
                                expect(yield* reserve(alice, 1)).toBe('budget-exhausted');
                            }
                        ).pipe(Effect.provide(limited));
                    }
                )
        );
    }
);

/**
 * Report the tag of a refused charge, failing the test when the charge was admitted.
 *
 * @param charge - The charge expected to be refused.
 * @returns The refusal's tag.
 */
const refusedTag = (charge: Effect.Effect<void, QuotaExceeded>) =>
    Effect.map(Effect.flip(charge), /** Keep only the tag. */ (refused) => refused._tag);

describe(
    'RateLimiter',
    /** Register tenantless sharing, atomicity and pruning cases. */ () => {
        it.effect(
            'makes tenantless services share one tenant quota while each keeps its own caller quota',
            /** Three services outside any tenant, one caller call each and two tenant calls in total. */ () =>
                Effect.gen(
                    /** The third service is refused by the shared tenant quota, a tenant member is not. */ function* () {
                        const limiter = yield* makeRateLimiterMemory;
                        const limit = {
                            caller: { requests: 1, windowMillis: 1_000 },
                            tenant: { requests: 2, windowMillis: 1_000 },
                        };
                        const first = service('0193a4f0-0000-7000-8000-000000000011');
                        const second = service('0193a4f0-0000-7000-8000-000000000012');
                        const third = service('0193a4f0-0000-7000-8000-000000000013');
                        yield* limiter.consume(callerQuotas('scope', first, limit));
                        expect(yield* refusedTag(limiter.consume(callerQuotas('scope', first, limit)))).toBe(
                            'QuotaExceeded'
                        );
                        yield* limiter.consume(callerQuotas('scope', second, limit));
                        expect(yield* refusedTag(limiter.consume(callerQuotas('scope', third, limit)))).toBe(
                            'QuotaExceeded'
                        );
                        yield* limiter.consume(
                            callerQuotas('scope', { ...third, tenant: TenantId.make(tenantA) }, limit)
                        );
                        const payer = yield* Effect.flatMap(
                            ModelBudget,
                            /** A tenantless call is charged on the shared platform budget. */ (port) =>
                                port.reserve({ caller: first, units: 5 })
                        ).pipe(
                            Effect.provide(
                                modelBudget({
                                    /** Every tenantless call is Eventiva's. */ payerOf: () => Effect.succeed(platform),
                                    rateLimit: limit,
                                    platform: { requests: 5, windowMillis: day },
                                    tenantKey: { requests: 5, windowMillis: day },
                                }).pipe(Layer.provide(RateLimiterMemory))
                            )
                        );
                        expect(payer._tag).toBe('Platform');
                    }
                )
        );

        it.effect(
            'charges every counter in one call or none of them',
            /** One full counter refuses the whole call, leaving the roomy counter uncharged. */ () =>
                Effect.gen(
                    /** The roomy counter still admits its full quota after the refused call. */ function* () {
                        const limiter = yield* makeRateLimiterMemory;
                        const roomy = { key: 'roomy', quota: { requests: 2, windowMillis: 1_000 }, units: 1 };
                        const full = { key: 'full', quota: { requests: 1, windowMillis: 1_000 }, units: 1 };
                        yield* limiter.consume([full]);
                        yield* TestClock.adjust(400);
                        const refused = yield* Effect.flip(limiter.consume([roomy, full]));
                        expect(refused).toMatchObject({ _tag: 'QuotaExceeded', retryAfterMillis: 600 });
                        yield* limiter.consume([roomy]);
                        yield* limiter.consume([roomy]);
                        expect(yield* refusedTag(limiter.consume([roomy]))).toBe('QuotaExceeded');
                    }
                )
        );

        it.effect(
            'drops expired windows once many keys are held, and an expired key starts a fresh window',
            /** Hold more than ten thousand counters, then let them expire. */ () =>
                Effect.gen(
                    /** A pruned key is counted again from zero in its new window. */ function* () {
                        const limiter = yield* makeRateLimiterMemory;
                        const quota = { requests: 1, windowMillis: 1_000 };
                        const once = { key: 'key-0', quota, units: 1 };
                        yield* limiter.consume(
                            Array.from(
                                { length: 10_001 },
                                /** One counter per key. */ (_, index) => ({ key: `key-${index}`, quota, units: 1 })
                            )
                        );
                        expect(yield* refusedTag(limiter.consume([once]))).toBe('QuotaExceeded');
                        yield* TestClock.adjust(1_000);
                        yield* limiter.consume([once]);
                        expect(yield* refusedTag(limiter.consume([once]))).toBe('QuotaExceeded');
                    }
                )
        );
    }
);
