/**
 * @file tests/contracts/src/storage.spec.ts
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

import { define, transition } from '@eventiva/contracts/machine';
import {
    EpochMillis,
    ExactDecimal,
    GuardedCommand,
    IntentOutcome,
    Json,
    JsonValue,
    MinorUnits,
    Quantity,
    UuidV7,
    Version,
} from '@eventiva/contracts/storage';
import { expect, it } from '@effect/vitest';
import { Effect, Schema } from 'effect';

it.effect(
    'portable value codecs reject precision loss and non-v7 IDs without driver imports',
    /**
     * Exercise portable storage codecs without a database driver or persistence service.
     *
     * @returns The Effect that runs these assertions.
     */
    () =>
        Effect.gen(
            /** Verify exact numeric strings, bounded timestamps, JSON values and complete guarded command metadata. */ function* () {
                // Numeric strings beyond JavaScript integer precision must round trip lexically rather than through floating point.
                const uuid = '019b0000-0000-7000-8000-000000000001';
                expect(Schema.is(UuidV7)(uuid)).toBe(true);
                expect(Schema.is(UuidV7)('019b0000-0000-4000-8000-000000000001')).toBe(false);
                for (const value of ['-9007199254740993.1200', '0.000000000000000001'])
                    expect(yield* Schema.decodeUnknown(ExactDecimal)(value)).toBe(value);
                for (const value of ['1e10', '01.1', 'NaN', 0.1]) expect(Schema.is(ExactDecimal)(value)).toBe(false);
                expect(Schema.is(MinorUnits)('9223372036854775807')).toBe(true);
                expect(Schema.is(MinorUnits)('1.5')).toBe(false);
                for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
                    expect(Schema.is(Quantity)(value)).toBe(false);
                expect(Schema.is(Version)(0)).toBe(true);
                for (const value of [-62135596800000, 253402300799999, 1794700000123])
                    expect(yield* Schema.decodeUnknown(EpochMillis)(value)).toBe(value);
                expect(Schema.is(EpochMillis)(253402300800000)).toBe(false);
                // Recursive JSON must preserve valid nested values but refuse nonfinite numbers during encoding as well.
                const value = { amount: '-9007199254740993.1200', nested: [true, null, { id: uuid }] };
                expect(yield* Schema.decodeUnknown(Json)(yield* Schema.encode(Json)(value))).toEqual(value);
                expect(yield* Effect.either(Schema.encode(Json)({ invalid: Infinity }))).toMatchObject({
                    _tag: 'Left',
                });
                expect(Schema.is(IntentOutcome)('pending')).toBe(true);
                expect(
                    Schema.is(GuardedCommand)({
                        id: uuid,
                        expectedVersion: 0,
                        expectedState: 'pending',
                        idempotencyKey: 'key',
                        clientMutationId: uuid,
                        deadline: 1,
                    })
                ).toBe(true);
                expect(Schema.is(GuardedCommand)({ id: uuid, expectedVersion: 0 })).toBe(false);
            }
        )
);

it.effect(
    'typed machine edges reject illegal transitions',
    /**
     * Exercise runtime transition rejection alongside a compile-time state vocabulary proof.
     *
     * @returns The Effect that runs these assertions.
     */
    () =>
        Effect.gen(
            /** Verify declared edges succeed, undeclared edges fail and nonexistent states remain type errors. */ function* () {
                // Runtime edge validity and compile-time state membership are independent guarantees.
                const machine = define({ pending: ['confirmed', 'expired'], confirmed: [], expired: [] });
                expect(yield* transition(machine, 'reservation', 'pending', 'confirmed')).toBe('confirmed');
                expect(yield* Effect.either(transition(machine, 'reservation', 'expired', 'confirmed'))).toMatchObject({
                    left: { reason: 'illegal-transition' },
                });
                /**
                 * Keep an invalid state reference typechecked but unexecuted to prove the literal state vocabulary.
                 *
                 * @returns The transition Effect, which the test never runs.
                 */
                const typeProof = () => {
                    // @ts-expect-error State names are the literal machine vocabulary.
                    return transition(machine, 'reservation', 'missing', 'confirmed');
                };
                expect(typeProof).toBeTypeOf('function');
            }
        )
);

it(
    'bounds compact JSON by encoded size, container depth and member count',
    /** Exercise both sides of each limit through the public storage codec. */ () => {
        const accepts = Schema.is(JsonValue);
        const exact = 'é'.repeat(1_048_575);
        expect(accepts(exact)).toBe(true);
        expect(accepts(exact + 'a')).toBe(false);
        expect(accepts('\\'.repeat(1_048_576))).toBe(false);
        expect(accepts('a'.repeat(2 * 1024 * 1024 - 2))).toBe(true);
        expect(accepts('a'.repeat(2 * 1024 * 1024 + 1))).toBe(false);
        expect(accepts({ a: exact })).toBe(false);
        expect(accepts(new Array<number>(10_000).fill(0))).toBe(true);
        expect(accepts(new Array<number>(10_001).fill(0))).toBe(false);
        const record: Record<string, number> = {};
        for (let key = 0; key < 1_000; key += 1) record[String(key)] = key;
        expect(accepts(record)).toBe(true);
        expect(accepts({ ...record, extra: 0 })).toBe(false);
        let nested: JsonValue = null;
        for (let depth = 0; depth < 64; depth += 1) nested = [nested];
        expect(accepts(nested)).toBe(true);
        expect(accepts([nested])).toBe(false);
        const child = { text: 'x'.repeat(1_050_000) };
        expect(accepts([child, child])).toBe(false);
        expect(accepts(new Array<number>(1))).toBe(false);
        expect(accepts(Object.assign([0], { extra: true }))).toBe(false);
        expect(accepts(Object.defineProperty({}, 'x', { get: Math.random, enumerable: true }))).toBe(false);
    }
);
