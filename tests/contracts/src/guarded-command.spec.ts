/**
 * @file tests/contracts/src/guarded-command.spec.ts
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

import { GuardedCommand } from '@eventiva/contracts/storage';
import { expect, it } from '@effect/vitest';
import { Either, Schema } from 'effect';

const valid = {
    id: '019b0000-0000-7000-8000-000000000001',
    expectedVersion: 0,
    expectedState: 'pending',
    idempotencyKey: 'key',
    clientMutationId: '019b0000-0000-7000-8000-000000000002',
    deadline: 253402300799999,
};
const fields = ['id', 'expectedVersion', 'expectedState', 'idempotencyKey', 'clientMutationId', 'deadline'] as const;

/**
 * Decode an unchecked envelope with the portable command schema.
 *
 * @param value - Candidate command envelope.
 * @returns Whether the schema accepted it, which callers compare with the expected admission.
 */
const accepts = (value: unknown) => Either.isRight(Schema.decodeUnknownEither(GuardedCommand)(value));

it(
    'accepts a complete guarded command at the latest representable deadline',
    /** Establish the valid control every rejection below varies by one field. */ () => {
        expect(accepts(valid)).toBe(true);
        expect(Schema.decodeUnknownSync(GuardedCommand)(valid)).toEqual(valid);
    }
);

for (const field of fields)
    it(
        `rejects a guarded command that omits ${field}`,
        /** Remove one required envelope field while keeping every other field valid. */ () => {
            const { [field]: _omitted, ...rest } = valid;
            expect(Object.keys(rest)).not.toContain(field);
            expect(accepts(rest)).toBe(false);
        }
    );

for (const [name, override] of [
    ['a UUIDv4 client mutation id', { clientMutationId: '019b0000-0000-4000-8000-000000000002' }],
    ['a UUIDv4 record id', { id: '019b0000-0000-4000-8000-000000000001' }],
    ['a negative expected version', { expectedVersion: -1 }],
    ['a fractional expected version', { expectedVersion: 0.5 }],
    ['a deadline after year 9999', { deadline: 253402300800000 }],
    ['an empty expected state', { expectedState: '' }],
    ['an empty idempotency key', { idempotencyKey: '' }],
] as const)
    it(
        `rejects ${name}`,
        /** Replace exactly one field of the valid control with an out-of-contract value. */ () => {
            expect(accepts({ ...valid, ...override })).toBe(false);
        }
    );
