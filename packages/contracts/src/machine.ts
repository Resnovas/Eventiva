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
 * Declare a typed finite state transition table whose literal state names and target edges are preserved for callers; persistence still enforces CAS inside the same transaction.
 *
 * @since 0.0.1
 * @template M - Transition map from each state literal to the readonly list of reachable next state literals.
 * @param edges - Adjacency table listing the permitted target states for every state in the machine.
 * @returns The same transition table with its narrow literal key and target types preserved.
 * @example
 * import { define } from '@eventiva/contracts/machine';
 * const draftMachine = define({ draft: ['issued'], issued: [] });
 */
export const define = <const M extends Readonly<Record<string, ReadonlyArray<string>>>>(
    edges: M & { readonly [K in keyof M]: ReadonlyArray<keyof M & string> }
) => edges;
/**
 * Validate that moving a record from `from` to `to` is declared in `machine` without mutating state; storage must still enforce the transition atomically.
 *
 * @since 0.0.1
 * @template M - Transition map defining allowed edges between state literals.
 * @param machine - State machine table produced by `define`.
 * @param id - Stable identifier of the entity undergoing the transition, included in `Conflict` failures.
 * @param from - Current persisted state of the entity.
 * @param to - Requested next state to validate against `machine[from]`.
 * @returns An Effect yielding `to` when the edge is allowed, or failing with `Conflict` (`illegal-transition`) otherwise.
 * @fails {Conflict} With reason `illegal-transition` when `to` is not listed in `machine[from]`.
 * @example
 * import { define, transition } from '@eventiva/contracts/machine';
 * const draftMachine = define({ draft: ['issued'], issued: [] });
 * const next = transition(draftMachine, 'inv-1', 'draft', 'issued');
 */
export const transition = <const M extends Readonly<Record<string, ReadonlyArray<string>>>>(
    machine: M,
    id: string,
    from: NoInfer<keyof M & string>,
    to: NoInfer<keyof M & string>
) =>
    machine[from]?.includes(to) ? Effect.succeed(to) : Effect.fail(new Conflict({ id, reason: 'illegal-transition' }));
