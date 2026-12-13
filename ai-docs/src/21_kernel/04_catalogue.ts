/**
 * @file ai-docs/src/21_kernel/04_catalogue.ts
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
 * Expansion runs before `Kernel.compose` and hands the unchanged kernel a fully
 * explicit composition. It adds pinned first-party modules such as `web` and
 * `core`, never a module to satisfy a requirement: the caller lists and binds
 * the database. Record the
 * expanded composition, not the short list, in the run snapshot. The catalogue,
 * authority and caller come from trusted composition.
 *
 * @title Compose a leaf module and its database from the first-party catalogue
 */
import { Caller, type CallerIdentity } from '@eventiva/contracts/caller';
import type { RunSnapshot } from '@eventiva/contracts/module-manifest';
import type { KernelAuthority } from '@eventiva/contracts/module-policy';
import { Kernel, KernelLive } from '@eventiva/runtime/kernel-runtime';
import { expandComposition, expandedRunSnapshot, type FirstPartyCatalogue } from '@eventiva/runtime/module-catalogue';
import { Effect, Layer } from 'effect';

/**
 * Start `ecommerce` on the chosen database and every first-party module it pins, then build the run snapshot from the
 * expanded composition.
 *
 * @param host - Trusted services, identity and catalogue supplied by the serving host.
 * @param host.caller - Authenticated identity that authorizes each lifecycle step.
 * @param host.authority - Host policy that attests catalogue entries and authorizes the kernel.
 * @param host.catalogue - Host-owned first-party definitions, such as core, web, ecommerce, postgres and sqlite.
 * @param database - The provider module that serves `ecommerce`'s `records` requirement; never defaulted.
 * @param record - Provider configuration references, migration history and origin for the run.
 * @returns The readiness receipt, the modules expansion added and the snapshot to store.
 * @since 0.0.1
 * @example
 * const started = composeLeaf({ caller, authority: policy, catalogue }, 'postgres', { providers, schema, origin });
 */
export const composeLeaf = (
    host: {
        readonly caller: CallerIdentity;
        readonly authority: Layer.Layer<KernelAuthority>;
        readonly catalogue: FirstPartyCatalogue;
    },
    database: 'postgres' | 'sqlite',
    record: Omit<RunSnapshot, 'composition'>
) =>
    Effect.gen(
        /** Expand the short list, compose exactly what expansion returned and snapshot that same composition. */ function* () {
            const kernel = yield* Kernel;
            const expansion = yield* expandComposition(
                host.catalogue,
                {
                    modules: [
                        { id: 'ecommerce', version: '1.0.0' },
                        { id: database, version: '1.0.0' },
                    ],
                    bindings: [
                        { consumer: 'ecommerce', requirement: 'records', provider: database, instance: 'primary' },
                    ],
                },
                []
            );
            const receipt = yield* kernel.compose(expansion.composition, expansion.definitions);
            const snapshot = yield* expandedRunSnapshot(expansion, record);
            return { receipt, added: expansion.added, snapshot };
        }
    ).pipe(
        Effect.provideService(Caller, host.caller),
        Effect.provide(KernelLive('example-runtime').pipe(Layer.provideMerge(host.authority))),
        Effect.scoped
    );
