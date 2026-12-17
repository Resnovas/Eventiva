/**
 * @file tests/contracts/src/identity.spec.ts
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

import { expect, it } from '@effect/vitest';
import {
    auditList,
    FederatedSubject,
    Grant,
    IdentitySession,
    SessionRenewalSettings,
    membershipGet,
    membershipSet,
    organizationGet,
    organizationSet,
    profileGet,
    profileSet,
    roleGet,
    roleSet,
    teamGet,
    teamSet,
} from '@eventiva/contracts/identity';
import { validateDefinitions } from '@eventiva/contracts/inventory';
import { Effect, Either, Schema } from 'effect';

it.effect(
    'identity action definitions are portable, explicitly scoped and JSON-encodable',
    /**
     * Exercise identity definition validation and wire schemas without an identity backend.
     *
     * @returns The Effect that runs these assertions.
     */
    () =>
        Effect.gen(
            /**
             * Verify online sensitive identity policy, exact subject preservation and bounded strictly scoped request
             * shapes.
             *
             * Policy metadata must survive definition validation before individual wire constraints are exercised.
             * Federated subjects retain issuer and subject spelling; this contract does not normalize external
             * identities.
             * Extra tenant scope must not be silently stripped from a profile request.
             */ function* () {
                const specs = [
                    auditList,
                    membershipGet,
                    membershipSet,
                    organizationGet,
                    organizationSet,
                    profileGet,
                    profileSet,
                    roleGet,
                    roleSet,
                    teamGet,
                    teamSet,
                ];
                yield* validateDefinitions(specs);
                for (const spec of specs) {
                    expect(spec.offline).toBe('online-only');
                    expect(spec.sensitive).toBe(true);
                    if (spec.risk === 'permission') expect(spec.approval).toBe('always');
                }
                expect(
                    Schema.decodeUnknownSync(FederatedSubject)({
                        issuer: 'https://EXAMPLE.test/realm',
                        subject: 'CaseSensitive',
                    })
                ).toEqual({ issuer: 'https://EXAMPLE.test/realm', subject: 'CaseSensitive' });
                for (const value of [
                    { issuer: '', subject: 'x' },
                    { issuer: 'x', subject: '' },
                ])
                    expect(Either.isLeft(Schema.decodeUnknownEither(FederatedSubject)(value))).toBe(true);
                expect(Either.isLeft(Schema.decodeUnknownEither(Grant)({ permission: '*', resources: ['*'] }))).toBe(
                    true
                );
                for (const limit of [0, 101, 1.5])
                    expect(Either.isLeft(Schema.decodeUnknownEither(auditList.input)({ limit }))).toBe(true);
                expect(Either.isRight(Schema.decodeUnknownEither(auditList.input)({ limit: 100 }))).toBe(true);
                expect(
                    Either.isLeft(
                        Schema.decodeUnknownEither(IdentitySession)({
                            id: 'not-a-uuid',
                            active: true,
                            expiresAt: Infinity,
                        })
                    )
                ).toBe(true);
                expect(
                    Either.isLeft(
                        Schema.decodeUnknownEither(profileGet.input)(
                            { subject: '019b0000-0000-7000-8000-000000000001', tenant: 'forged' },
                            { onExcessProperty: 'error' }
                        )
                    )
                ).toBe(true);
            }
        )
);

it(
    'caps renewable sessions at the earlier of the idle and absolute deadlines',
    /** Exercise both clocks at equality and on either side of the activity window. */ () => {
        const settings = { idleMs: 300_000, absoluteMs: 300_000 };
        expect(Schema.is(SessionRenewalSettings)(settings)).toBe(true);
        expect(Schema.is(SessionRenewalSettings)({ ...settings, idleMs: 300_001 })).toBe(false);
        const activity = {
            issuedAt: 1000,
            lastRealActivityAt: 1000,
            absoluteExpiresAt: 601_000,
            idleMs: 300_000,
            issuer: 'fixture',
            clientId: 'client',
        };
        const session = {
            id: '019b0000-0000-7000-8000-000000000001',
            subject: '019b0000-0000-7000-8000-000000000002',
            active: true,
            expiresAt: 301_000,
            delegation: null,
            activity,
        };
        const decode = Schema.decodeUnknownEither(IdentitySession);
        expect(Either.isRight(decode(session))).toBe(true);
        expect(
            Either.isRight(
                decode({ ...session, expiresAt: 601_000, activity: { ...activity, lastRealActivityAt: 600_999 } })
            )
        ).toBe(true);
        for (const patch of [
            { expiresAt: 301_001 },
            { activity: { ...activity, lastRealActivityAt: 999 }, expiresAt: 300_999 },
            { activity: { ...activity, lastRealActivityAt: 601_000 }, expiresAt: 601_000 },
            { activity: { ...activity, absoluteExpiresAt: 28_801_001 } },
            { activity: { ...activity, issuedAt: -1 } },
        ])
            expect(Either.isLeft(decode({ ...session, ...patch }))).toBe(true);
    }
);
