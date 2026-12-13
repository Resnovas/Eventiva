/**
 * @file packages/contracts/src/canonical-input.ts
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

/**
 * Check the Unicode scalar requirement shared by signed documents and invocation digests.
 * Unicode mode consumes a valid pair together, leaving only lone surrogates in this range.
 *
 * @since 0.0.1
 * @param value - A JSON property name or string value.
 * @returns Whether the string can be represented without replacing a code unit.
 * @example
 * isCanonicalText('music'); // true
 */
export const isCanonicalText = (value: string): boolean => !/[\uD800-\uDFFF]/u.test(value);

/**
 * Enumerate array slots in numeric order without reading values. An inherited index cannot fill a hole.
 * Stop at the first missing slot before allocating an array proportional to an untrusted sparse length.
 *
 * @since 0.0.1
 * @param items - Candidate array whose own slots must be dense.
 * @returns Ordered decimal property names, or undefined for a missing slot.
 * @example
 * canonicalSlots([true, null]); // ['0', '1']
 * @comment The prototype volunteered to fill the vacancy. It didn't own the position.
 */
export const canonicalSlots = <Item>(items: ReadonlyArray<Item>): string[] | undefined => {
    const slots: string[] = [];
    for (let index = 0; index < items.length; index += 1) {
        if (!Object.hasOwn(items, index)) return undefined;
        slots.push(String(index));
    }
    return slots;
};
