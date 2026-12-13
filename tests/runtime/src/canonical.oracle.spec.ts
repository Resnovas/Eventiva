/**
 * @file tests/runtime/src/canonical.oracle.spec.ts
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

import { canonicalize } from '@eventiva/contracts/trust-profile';
import { canonicalJson } from '@eventiva/runtime/invocation';
import { differs, oracleProperty, pass } from '@tanstack/oracles';
import { Effect, Either } from 'effect';
import fc from 'fast-check';

const cases = [
    'dense',
    'list',
    'first hole',
    'inherited slot',
    'last hole',
    'lone high',
    'lone low',
    'bad key',
    'pair',
] as const;
/** A reproducible document shape, payload and positive array index for the canonicalization law. */
interface Sample {
    readonly kind: (typeof cases)[number];
    readonly value: number;
    readonly position: number;
}

/**
 * Produce an actual absent slot rather than an explicit undefined value.
 *
 * @param sample - The defect to introduce and its surrounding values.
 * @returns One JSON candidate for both public paths.
 */
const candidate = ({ kind, value, position }: Sample) => {
    if (kind === 'list') return [value, position];
    if (kind === 'bad key') return { ['a\udfff']: value };
    if (kind === 'pair') return ['\ud83d\ude00', value];
    if (kind === 'lone high') return ['\ud800', value];
    if (kind === 'lone low') return { a: ['\udfff'] };
    if (kind === 'dense') return { z: value, a: [position] };
    const items = new Array<number>(position + 1);
    if (kind === 'inherited slot') {
        items.fill(value, 1);
        Object.setPrototypeOf(items, { 0: value });
        return { items };
    }
    if (kind === 'first hole') items.fill(value, 1);
    else items.fill(value, 0, position);
    return { items };
};

oracleProperty<Sample, readonly string[]>({
    id: 'canonical/document',
    owns: ['packages/contracts/src/canonical-input.ts'],
    law: {
        statement:
            'Both encoders must reject a missing slot or unpaired surrogate anywhere, preserving valid pairs and sorted dense JSON.',
        authority: 'The canonicalize signing contract and canonicalJson refusal of ambiguous non-JSON inputs.',
        limits: 'Shallow records and arrays, one missing slot or malformed UTF-16 sequence, integer payloads.',
    },
    histories: {
        arbitrary: fc.record({
            kind: fc.constantFrom(...cases),
            value: fc.integer(),
            position: fc.integer({ min: 1, max: 32 }),
        }),
        runs: 100,
        fixedSeeds: [20261210],
        states: cases,
        constructed: cases.map(
            /** Exercise every shape with generated numbers. */ (kind) => ({
                name: kind,
                enters: [kind],
                /** Change only the document shape. */
                build: (base: Sample) => ({ ...base, kind }),
            })
        ),
    },
    /** The selected shape identifies the input class. */
    reached: ({ kind }) => [kind],
    /** Spell the valid serializations directly and require both typed refusals otherwise. */
    model: ({ kind, value, position }) => {
        if (kind === 'list') return [JSON.stringify([value, position]), JSON.stringify([value, position])];
        if (kind === 'dense') {
            const text = JSON.stringify({ a: [position], z: value });
            return [text, text];
        }
        if (kind === 'pair') {
            const text = JSON.stringify(['\ud83d\ude00', value]);
            return [text, text];
        }
        return ['invalid', 'non-json-input'];
    },
    /** Observe both public encodings without converting a thrown error to a refusal. */
    driver: (sample, observe) => {
        const input = candidate(sample);
        try {
            const signed = Effect.runSync(Effect.either(canonicalize(input)));
            const runtime = canonicalJson(input);
            observe('document', [
                Either.isLeft(signed) ? signed.left.reason : signed.right,
                Either.isLeft(runtime) ? runtime.left : runtime.right,
            ]);
        } catch (error) {
            observe('document', { defect: error instanceof Error ? error.name : 'non-error' });
        }
    },
    /** Compare both decisions so agreement on the same malformed encoding still fails. */
    check: (_plan, trace, expected) => differs('document', 'canonical', trace[0]?.value, expected) ?? pass,
    calibrations: [
        {
            name: 'hole signed as empty text',
            law: 'canonical',
            history: { constructed: 'first hole' },
            /** Reproduce the original invalid signing output. */
            corrupt: () => [{ checkpoint: 'document', value: ['[,1]', 'non-json-input'] }],
        },
        {
            name: 'lone surrogate escaped',
            law: 'canonical',
            history: { constructed: 'lone high' },
            /** Accepting an escaped unpaired value must also fail the law. */
            corrupt: () => [{ checkpoint: 'document', value: ['invalid', '["\\ud800",1]'] }],
        },
    ],
});
