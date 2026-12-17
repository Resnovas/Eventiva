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
    JsonDocument,
    JsonDocumentText,
    JsonValue,
    MinorUnits,
    Quantity,
    UuidV7,
    Version,
} from '@eventiva/contracts/storage';
import { expect, it } from '@effect/vitest';
import { Effect, Either, Schema } from 'effect';

it.effect(
    'portable value codecs reject precision loss and non-v7 IDs without driver imports',
    /**
     * Exercise portable storage codecs without a database driver or persistence service.
     *
     * @returns The Effect that runs these assertions.
     */
    () =>
        Effect.gen(
            /**
             * Verify exact numeric strings, bounded timestamps, JSON values and complete guarded command metadata.
             *
             * Numeric strings beyond JavaScript integer precision must round trip lexically rather than through
             * floating point.
             * Recursive JSON must preserve valid nested values but refuse nonfinite numbers during encoding as well.
             */ function* () {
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
            /**
             * Verify declared edges succeed, undeclared edges fail and nonexistent states remain type errors.
             *
             * Runtime edge validity and compile-time state membership are independent guarantees.
             */ function* () {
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

for (const [name, schema, limit] of [
    ['JsonValue', JsonValue, 64 * 1024],
    ['JsonDocument', JsonDocument, 2 * 1024 * 1024],
] as const) {
    it(
        `${name} bounds compact JSON by encoded size, container depth and member count`,
        /** Exercise both sides of each limit through the public storage schema. */ () => {
            const accepts = Schema.is(schema);
            const exact = 'é'.repeat(limit / 2 - 1);
            expect(accepts(exact)).toBe(true);
            expect(accepts(exact + 'a')).toBe(false);
            expect(accepts('\\'.repeat(limit / 2))).toBe(false);
            expect(accepts('a'.repeat(limit - 2))).toBe(true);
            expect(accepts('a'.repeat(limit + 1))).toBe(false);
            const euro = '€'.repeat(Math.floor((limit - 2) / 3));
            const euroExact = euro + 'a'.repeat(limit - 2 - euro.length * 3);
            expect(accepts(euroExact)).toBe(true);
            expect(accepts(euroExact + 'a')).toBe(false);
            const emoji = '\u{1F600}'.repeat(Math.floor((limit - 2) / 4));
            const emojiExact = emoji + 'a'.repeat(limit - 2 - (emoji.length / 2) * 4);
            expect(accepts(emojiExact)).toBe(true);
            expect(accepts(emojiExact + 'a')).toBe(false);
            expect(accepts({ a: exact })).toBe(false);
            expect(accepts({ ['k'.repeat(limit)]: 0 })).toBe(false);
            expect(accepts(new Array<number>(10_000).fill(0))).toBe(true);
            expect(accepts(new Array<number>(10_001).fill(0))).toBe(false);
            const record: Record<string, number> = {};
            for (let key = 0; key < 1_000; key += 1) record[String(key)] = key;
            expect(accepts(record)).toBe(true);
            expect(accepts({ ...record, extra: 0 })).toBe(false);
            expect(accepts(Object.assign(Object.create(null) as object, { id: 'run-1' }))).toBe(true);
            expect(accepts(new Date(0))).toBe(false);
            expect(accepts({ [Symbol('hidden')]: 1 })).toBe(false);
            let nested: JsonValue = null;
            for (let depth = 0; depth < 64; depth += 1) nested = [nested];
            expect(accepts(nested)).toBe(true);
            expect(accepts([nested])).toBe(false);
            const child = { text: 'x'.repeat(limit / 2 + 100) };
            expect(accepts([child])).toBe(true);
            expect(accepts([child, child])).toBe(false);
            expect(accepts(new Array<number>(1))).toBe(false);
            expect(accepts(Object.assign([0], { extra: true }))).toBe(false);
            expect(accepts(Object.defineProperty({}, 'x', { get: Math.random, enumerable: true }))).toBe(false);
        }
    );
}

it.effect(
    'keeps general JSON at 64 KiB while envelope text carries a 1 MiB snapshot',
    /**
     * An envelope over the general budget round-trips as document text but not as general JSON text.
     *
     * @returns The Effect that runs these assertions.
     */
    () =>
        Effect.gen(
            /** Encode and decode one envelope through both codecs. */ function* () {
                const envelope = { format: 1, snapshot: 'x'.repeat(1024 * 1024) };
                expect(Schema.is(JsonValue)(envelope)).toBe(false);
                const text = yield* Schema.encode(JsonDocumentText)(envelope);
                expect(yield* Schema.decode(JsonDocumentText)(text)).toEqual(envelope);
                expect(Either.isLeft(Schema.decodeEither(Json)(text))).toBe(true);
                expect(
                    Either.isLeft(Schema.encodeEither(JsonDocumentText)({ snapshot: 'x'.repeat(2 * 1024 * 1024) }))
                ).toBe(true);
            }
        )
);
