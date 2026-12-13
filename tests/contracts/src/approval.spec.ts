/**
 * @file tests/contracts/src/approval.spec.ts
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
import { ApprovalRecord, ApprovalSettings, approvalRetentionEnd } from '@eventiva/contracts/approval';
import { Either, Schema } from 'effect';

const tenant = '019b0000-0000-7000-8000-000000000001';
const subject = '019b0000-0000-7000-8000-000000000002';
const approver = { tenant, subject, kind: 'human', session: '019b0000-0000-7000-8000-000000000003' };
const issuedAt = Date.UTC(2024, 1, 29, 12);
const expiresAt = issuedAt + 300_000;
const retentionMs = 90 * 86_400_000;
const pending = {
    schemaVersion: 1,
    id: '019b0000-0000-7000-8000-000000000004',
    revision: 0,
    binding: { tenant, principal: subject, action: 'fixture.write', version: 1, inputHash: 'hash', writeKey: 'key' },
    approver,
    issuedAt,
    expiresAt,
    limits: {},
    stepUp: false,
    retention: 90,
    retainUntil: expiresAt + retentionMs,
    usedAt: null,
    revokedAt: null,
};

it(
    'clamps calendar retention to the last UTC day and bounds approval lifetime by its session',
    /** Contrast fixed days and calendar periods at leap and month boundaries. */ () => {
        expect(approvalRetentionEnd(issuedAt, 'two-years')).toBe(Date.UTC(2026, 1, 28, 12));
        expect(approvalRetentionEnd(Date.UTC(2023, 7, 31, 8), 'six-months')).toBe(Date.UTC(2024, 1, 29, 8));
        expect(approvalRetentionEnd(issuedAt, 90)).toBe(Date.UTC(2024, 4, 29, 12));
        const settings = { sessionLifetimeMs: 300_000, lifetimeMs: 300_000 };
        expect(Schema.decodeUnknownSync(ApprovalSettings)(settings).retention).toBe('six-months');
        expect(Either.isLeft(Schema.decodeUnknownEither(ApprovalSettings)({ ...settings, lifetimeMs: 300_001 }))).toBe(
            true
        );
    }
);

it(
    'accepts exactly one terminal event inside the approval window and retains from that event',
    /** Check the public decoder with independently derived retention instants. */ () => {
        const decode = Schema.decodeUnknownEither(ApprovalRecord);
        expect(Either.isRight(decode(pending))).toBe(true);
        for (const field of ['usedAt', 'revokedAt']) {
            for (const instant of [issuedAt, expiresAt - 1]) {
                const terminal = { ...pending, [field]: instant, retainUntil: instant + retentionMs };
                expect(Either.isRight(decode(terminal))).toBe(true);
                expect(Either.isLeft(decode({ ...terminal, retainUntil: pending.retainUntil }))).toBe(true);
            }
            for (const instant of [issuedAt - 1, expiresAt]) {
                expect(
                    Either.isLeft(decode({ ...pending, [field]: instant, retainUntil: instant + retentionMs }))
                ).toBe(true);
            }
        }
        for (const patch of [
            { usedAt: issuedAt, revokedAt: issuedAt, retainUntil: issuedAt + retentionMs },
            { expiresAt: issuedAt, retainUntil: issuedAt + retentionMs },
            { approver: { ...approver, kind: 'service' } },
            { approver: { ...approver, tenant: subject } },
            { approver: { ...approver, onBehalfOf: tenant } },
        ])
            expect(Either.isLeft(decode({ ...pending, ...patch }))).toBe(true);
    }
);
