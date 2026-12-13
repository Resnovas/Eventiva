/**
 * @file packages/contracts/src/machine.ts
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

import { Effect } from 'effect';
import { Conflict } from './storage.ts';

/**
 * Declare a state machine as a record from each state to the states it may move to. The record is returned
 * unchanged; the type keeps state names and edges as literals and requires every edge target to be a declared
 * state. Persistence still performs the compare-and-set under the same transaction.
 *
 * @since 0.0.1
 * @template M - The literal edge map: each key is a state and each value lists its allowed next states.
 * @param edges - The edge map, whose targets must all be keys of the same map.
 * @returns The same edge map, typed with its literal state names.
 * @example
 * const reservation = define({ pending: ['confirmed', 'expired'], confirmed: [], expired: [] });
 */
export const define = <const M extends Readonly<Record<string, ReadonlyArray<string>>>>(
    edges: M & { readonly [K in keyof M]: ReadonlyArray<keyof M & string> }
) => edges;
/**
 * Check that `to` is a declared edge from `from` without reading or mutating stored state. Storage must still
 * enforce the transition atomically, because a concurrent writer can move the record after this check.
 *
 * @since 0.0.1
 * @template M - The literal edge map returned by `define`.
 * @param machine - The edge map to check against.
 * @param id - The identifier reported in the conflict, such as the record or machine name.
 * @param from - The record's current state.
 * @param to - The requested next state.
 * @returns An Effect that succeeds with `to` when the edge is declared.
 * @fails {StorageConflict} With reason `illegal-transition` and the given `id` when `to` is not an edge from `from`.
 * @example
 * const next = yield* transition(reservation, 'reservation', 'pending', 'confirmed');
 */
export const transition = <const M extends Readonly<Record<string, ReadonlyArray<string>>>>(
    machine: M,
    id: string,
    from: NoInfer<keyof M & string>,
    to: NoInfer<keyof M & string>
) => {
    const targets = Object.hasOwn(machine, from) ? machine[from] : undefined;
    return targets?.includes(to) ? Effect.succeed(to) : Effect.fail(new Conflict({ id, reason: 'illegal-transition' }));
};
