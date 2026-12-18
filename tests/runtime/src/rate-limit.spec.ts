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
    RateLimiterMemory,
} from '@eventiva/runtime/rate-limit';
import { describe, expect, it } from '@effect/vitest';
import { Effect, Layer, Ref, TestClock } from 'effect';

/** Build a human caller in the given tenant. */
const caller = (subject: string, tenant: string): CallerIdentity => ({
    subject: SubjectId.make(subject),
    kind: 'human',
    tenant: TenantId.make(tenant),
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
const day = 86_400_000;

/** A budget whose payer per tenant is read from a Ref, so a test can switch payer or make resolution fail. */
const budgetWith = (payers: Ref.Ref<ReadonlyMap<string, ModelPayer>>) =>
    modelBudget({
        /** Resolve the tenant's configured payer, refusing when none is configured. */
        payerOf: (who) =>
            Effect.flatMap(Ref.get(payers), (current) => {
                const payer = current.get(who.tenant ?? '-');
                return payer === undefined
                    ? Effect.fail(new ModelBudgetRefused({ reason: 'payer-unavailable', retryAfterMillis: 0 }))
                    : Effect.succeed(payer);
            }),
        rateLimit: { caller: { requests: 100, windowMillis: 60_000 }, tenant: { requests: 100, windowMillis: 60_000 } },
        platform: { requests: 5, windowMillis: day },
        tenantKey: { requests: 3, windowMillis: day },
    }).pipe(Layer.provide(RateLimiterMemory));

/** Configure one tenant's payer, or remove it so resolution fails. */
const setPayer = (payers: Ref.Ref<ReadonlyMap<string, ModelPayer>>, tenant: string, payer: ModelPayer | undefined) =>
    Ref.update(payers, (current) => {
        const next = new Map(current);
        if (payer === undefined) next.delete(tenant);
        else next.set(tenant, payer);
        return next;
    });

/** Reserve and report the payer tag, or the refusal reason. */
const reserve = (who: CallerIdentity, units: number) =>
    Effect.flatMap(ModelBudget, (budget) => budget.reserve({ caller: who, units })).pipe(
        Effect.match({
            /** Report only the refusal reason. */ onFailure: (refused) => refused.reason,
            /** Report which payer the call must use. */ onSuccess: (payer) => payer._tag,
        })
    );

describe('ModelBudget', () => {
    it.scoped('refuses calls once a payer budget is spent, and never moves a call or its cost to another payer', () =>
        Effect.gen(function* () {
            const payers = yield* Ref.make<ReadonlyMap<string, ModelPayer>>(
                new Map<string, ModelPayer>([
                    [tenantA, { _tag: 'Platform' }],
                    [tenantB, tenantKey],
                ])
            );
            yield* Effect.gen(function* () {
                expect(yield* reserve(alice, 4)).toBe('Platform');
                expect(yield* reserve(alice, 2)).toBe('budget-exhausted');
                expect(yield* reserve(alice, 1)).toBe('Platform');
                expect(yield* reserve(alice, 1)).toBe('budget-exhausted');

                expect(yield* reserve(bob, 3)).toBe('TenantKey');
                expect(yield* reserve(bob, 1)).toBe('budget-exhausted');

                yield* setPayer(payers, tenantB, { _tag: 'Platform' });
                expect(yield* reserve(bob, 5)).toBe('Platform');

                yield* setPayer(payers, tenantA, tenantKey);
                expect(yield* reserve(alice, 3)).toBe('TenantKey');

                yield* setPayer(payers, tenantA, undefined);
                expect(yield* reserve(alice, 1)).toBe('payer-unavailable');

                yield* TestClock.adjust(day);
                yield* setPayer(payers, tenantA, { _tag: 'Platform' });
                expect(yield* reserve(alice, 5)).toBe('Platform');
            }).pipe(Effect.provide(budgetWith(payers)));
        })
    );

    it.scoped('rate-limits calls per caller before charging any budget', () =>
        Effect.gen(function* () {
            const payers = yield* Ref.make<ReadonlyMap<string, ModelPayer>>(new Map([[tenantA, { _tag: 'Platform' }]]));
            const limited = modelBudget({
                /** Every call is Eventiva's. */ payerOf: () =>
                    Ref.get(payers).pipe(Effect.as({ _tag: 'Platform' } as const)),
                rateLimit: {
                    caller: { requests: 1, windowMillis: 1_000 },
                    tenant: { requests: 10, windowMillis: 1_000 },
                },
                platform: { requests: 2, windowMillis: day },
                tenantKey: { requests: 2, windowMillis: day },
            }).pipe(Layer.provide(RateLimiterMemory));
            yield* Effect.gen(function* () {
                expect(yield* reserve(alice, 1)).toBe('Platform');
                expect(yield* reserve(alice, 1)).toBe('rate-limited');
                yield* TestClock.adjust(1_000);
                expect(yield* reserve(alice, 1)).toBe('Platform');
                yield* TestClock.adjust(1_000);
                expect(yield* reserve(alice, 1)).toBe('budget-exhausted');
            }).pipe(Effect.provide(limited));
        })
    );
});

/** A platform service acting outside any tenant. */
const service = (subject: string): CallerIdentity => ({
    subject: SubjectId.make(subject),
    kind: 'service',
    session: SessionId.make('0193a4f0-0000-7000-8000-0000000000bb'),
});

describe('RateLimiter', () => {
    it.effect('makes tenantless services share one tenant quota while each keeps its own caller quota', () =>
        Effect.gen(function* () {
            const limiter = yield* makeRateLimiterMemory;
            const limit = {
                caller: { requests: 1, windowMillis: 1_000 },
                tenant: { requests: 2, windowMillis: 1_000 },
            };
            const first = service('0193a4f0-0000-7000-8000-000000000011');
            const second = service('0193a4f0-0000-7000-8000-000000000012');
            const third = service('0193a4f0-0000-7000-8000-000000000013');
            yield* limiter.consume(callerQuotas('scope', first, limit));
            expect((yield* Effect.flip(limiter.consume(callerQuotas('scope', first, limit))))._tag).toBe(
                'QuotaExceeded'
            );
            yield* limiter.consume(callerQuotas('scope', second, limit));
            expect((yield* Effect.flip(limiter.consume(callerQuotas('scope', third, limit))))._tag).toBe(
                'QuotaExceeded'
            );
            yield* limiter.consume(callerQuotas('scope', { ...third, tenant: TenantId.make(tenantA) }, limit));
            const budget = yield* Effect.flatMap(ModelBudget, (port) => port.reserve({ caller: first, units: 5 })).pipe(
                Effect.provide(
                    modelBudget({
                        /** Every tenantless call is Eventiva's. */ payerOf: () =>
                            Effect.succeed({ _tag: 'Platform' } as const),
                        rateLimit: limit,
                        platform: { requests: 5, windowMillis: day },
                        tenantKey: { requests: 5, windowMillis: day },
                    }).pipe(Layer.provide(RateLimiterMemory))
                )
            );
            expect(budget._tag).toBe('Platform');
        })
    );

    it.effect('charges every counter in one call or none of them', () =>
        Effect.gen(function* () {
            const limiter = yield* makeRateLimiterMemory;
            const roomy = { key: 'roomy', quota: { requests: 2, windowMillis: 1_000 }, units: 1 };
            const full = { key: 'full', quota: { requests: 1, windowMillis: 1_000 }, units: 1 };
            yield* limiter.consume([full]);
            yield* TestClock.adjust(400);
            const refused = yield* Effect.flip(limiter.consume([roomy, full]));
            expect(refused).toMatchObject({ _tag: 'QuotaExceeded', retryAfterMillis: 600 });
            yield* limiter.consume([roomy]);
            yield* limiter.consume([roomy]);
            expect((yield* Effect.flip(limiter.consume([roomy])))._tag).toBe('QuotaExceeded');
        })
    );

    it.effect('drops expired windows once many keys are held, and an expired key starts a fresh window', () =>
        Effect.gen(function* () {
            const limiter = yield* makeRateLimiterMemory;
            const quota = { requests: 1, windowMillis: 1_000 };
            yield* limiter.consume(
                Array.from({ length: 10_001 }, (_, index) => ({ key: `key-${index}`, quota, units: 1 }))
            );
            expect((yield* Effect.flip(limiter.consume([{ key: 'key-0', quota, units: 1 }])))._tag).toBe(
                'QuotaExceeded'
            );
            yield* TestClock.adjust(1_000);
            yield* limiter.consume([{ key: 'key-0', quota, units: 1 }]);
            expect((yield* Effect.flip(limiter.consume([{ key: 'key-0', quota, units: 1 }])))._tag).toBe(
                'QuotaExceeded'
            );
        })
    );
});
