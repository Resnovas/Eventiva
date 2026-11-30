/**
 * @file packages/runtime/src/module-catalogue.ts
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

import {
    KernelManifest,
    PlatformComposition,
    RunSnapshot,
    type ModuleId,
    type ModuleVersion,
} from '@eventiva/contracts/module-manifest';
import { KernelAuthority, KernelError } from '@eventiva/contracts/module-policy';
import { Effect, Schema } from 'effect';
import type { ModuleDefinition } from './kernel-runtime.ts';

/**
 * The host's versioned first-party catalogue: the modules Eventiva builds and maintains, such as `core` and `web`,
 * each at one exact version fixed by its manifest, which must declare `trust: 'first-party'`. Expansion adds an entry
 * only when a selected module pins it as a dependency. It never adds an entry to satisfy a requirement and never
 * creates a binding, so the caller lists and binds every provider, such as the database. Expansion decodes and checks
 * the catalogue on every call, so a caller edit between calls cannot bypass validation.
 *
 * @since 0.0.1
 * @example
 * const catalogue: FirstPartyCatalogue = [core, web, postgres, sqlite];
 */
export type FirstPartyCatalogue = ReadonlyArray<ModuleDefinition>;

/**
 * One module expansion added, and the selected module whose dependency pin needed it.
 *
 * @since 0.0.1
 * @example
 * const addition: CatalogueAddition = { id: 'web', version: '1.0.0', requiredBy: 'ecommerce' };
 */
export interface CatalogueAddition {
    readonly id: ModuleId;
    readonly version: ModuleVersion;
    readonly requiredBy: ModuleId;
}

/**
 * The fully explicit result of expansion. Pass `composition` and `definitions` unchanged to `Kernel.compose`, and
 * record `composition` in the `RunSnapshot`. Caller modules come first, then each added module in the order expansion
 * found it; `bindings` are exactly the caller's. `added` reports only the modules expansion supplied.
 *
 * @since 0.0.1
 * @example
 * const receipt = yield* kernel.compose(expansion.composition, expansion.definitions);
 */
export interface CatalogueExpansion {
    readonly composition: PlatformComposition;
    readonly definitions: ReadonlyArray<ModuleDefinition>;
    readonly added: ReadonlyArray<CatalogueAddition>;
}

/** A module chosen for the expanded composition, with the decoded manifest whose pins expansion follows. */
interface Selected {
    readonly manifest: KernelManifest;
    readonly definition: ModuleDefinition;
}

/**
 * Build the kernel's closed failure for one module or bracketed scope, carrying no input values.
 *
 * @param module - Module id at fault, or a bracketed scope such as `<platform>`.
 * @param reason - Existing kernel reason that names the failed rule.
 * @returns A `KernelError` ready to yield from an Effect generator.
 */
const error = (module: string, reason: KernelError['reason']) => new KernelError({ module, reason });

/**
 * Check exact identifier uniqueness without normalizing the names.
 *
 * @param names - Identifiers whose repetition would make a lookup ambiguous.
 * @returns Whether every name occurs once.
 */
const unique = (names: ReadonlyArray<string>) => new Set(names).size === names.length;

/**
 * Strictly decode wire metadata into a fresh detached value, rejecting excess properties. Decoder diagnostics are
 * replaced by `invalid-contract` because they can echo caller or catalogue values.
 *
 * @param schema - Contract the value must satisfy exactly.
 * @param value - Encoded value supplied by the caller or the catalogue.
 * @returns The decoded copy, which later caller edits to `value` cannot reach.
 * @fails {KernelError} `invalid-contract` for `<contract>` when the value does not decode.
 */
const decode = <A, I>(schema: Schema.Schema<A, I>, value: NoInfer<I>) =>
    Schema.decode(schema, { onExcessProperty: 'error' })(value).pipe(
        Effect.mapError(
            /**
             * Replace decoder detail with the kernel's stable contract reason.
             *
             * @returns The bounded contract failure.
             */ () => error('<contract>', 'invalid-contract')
        )
    );

/**
 * Decode and check the whole catalogue before expansion uses any of it. Entries must be first-party, unique, and pin
 * every other catalogue module they depend on at its catalogue version.
 *
 * @param catalogue - Host-supplied definitions; never mutated.
 * @returns Decoded manifests beside their definitions, keyed by module id in catalogue order.
 * @fails {KernelError} `invalid-contract` for an undecodable manifest, `assurance-unmet` for a vetted or untrusted
 *   entry, `duplicate` for a repeated id and `dependency-version` for a catalogue dependency pinned at another
 *   version.
 */
const load = (catalogue: FirstPartyCatalogue) =>
    Effect.gen(
        /** Decode every entry first so the pin check sees the complete catalogue. */ function* () {
            const entries = new Map<string, Selected>();
            for (const definition of catalogue) {
                const manifest = yield* decode(KernelManifest, definition.manifest);
                if (manifest.trust !== 'first-party') return yield* error(manifest.id, 'assurance-unmet');
                if (entries.has(manifest.id)) return yield* error(manifest.id, 'duplicate');
                entries.set(manifest.id, { manifest, definition });
            }
            for (const { manifest } of entries.values()) {
                for (const dependency of manifest.dependencies) {
                    const target = entries.get(dependency.id);
                    if (target !== undefined && target.manifest.version !== dependency.version)
                        return yield* error(manifest.id, 'dependency-version');
                }
            }
            return entries;
        }
    );

/**
 * Expand a short composition into a fully explicit one before `Kernel.compose`. Starting from the caller's modules,
 * expansion follows manifest dependency pins only. A pinned module missing from the composition is added only when it
 * is a catalogue entry, after host policy attests it with `KernelAuthority.admit`; any other missing dependency stays
 * missing, so the kernel still rejects it with `dependency-missing`.
 *
 * Expansion never adds a module to satisfy a requirement and never creates a binding: a capability with more than one
 * implementation, such as the database, must be listed and bound by the caller. Once the module list is complete,
 * every requirement slot of every selected module needs a caller binding to a module in the caller's own list that
 * declares the required capability; a module that arrived through another module's pin does not count. Otherwise
 * expansion fails with `provider-unavailable` naming the capability, and its message tells the operator to list and
 * bind a provider. A pinned module is still added like any other dependency, even when it declares capabilities. The
 * kernel is unchanged and validates the whole expanded graph again, including trust, authorization, provider
 * instances, capability versions and cycles.
 *
 * Caller modules without a caller definition use the catalogue's definition. Caller definitions are passed through
 * unchanged; catalogue definitions are returned with freshly decoded manifests. No input is mutated.
 *
 * @param catalogue - The host's first-party catalogue.
 * @param input - The caller's composition: the modules it wants, including every provider, and all bindings.
 * @param definitions - Executable definitions for caller modules that are not taken from the catalogue.
 * @returns The explicit composition, its definitions in composition order and the modules expansion added.
 * @fails {KernelError} Every catalogue failure listed for the catalogue check; `invalid-contract` for an undecodable
 *   composition or definition, a definition for a module the composition does not name, or a repeated definition;
 *   `duplicate` for a repeated module pin; `provider-ambiguous` for a repeated binding slot; `incompatible` for a
 *   caller pin that differs from the catalogue's version or has no matching definition; `dependency-version` when a
 *   module pins an absent catalogue module at another version; `provider-unavailable` with `capability` when a
 *   requirement is not bound to a caller-listed module declaring that capability; and any `KernelAuthority.admit`
 *   refusal.
 * @since 0.0.1
 * @example
 * const expansion = yield* expandComposition(catalogue, { modules: [ecommerce, postgres], bindings: [records] }, []);
 */
export const expandComposition = (
    catalogue: FirstPartyCatalogue,
    input: PlatformComposition,
    definitions: ReadonlyArray<ModuleDefinition>
): Effect.Effect<CatalogueExpansion, KernelError, KernelAuthority> =>
    Effect.gen(
        /** Validate every input, add only attested pinned catalogue modules, then require explicit providers. */ function* () {
            const authority = yield* KernelAuthority;
            const entries = yield* load(catalogue);
            const composition = yield* decode(PlatformComposition, input);
            /** Modules the caller named itself: the only ones that may serve a requirement binding. */
            const listed = new Set(
                composition.modules.map(
                    /**
                     * Read one caller pin's module id.
                     *
                     * @param pin - One caller module pin.
                     * @param pin.id - The pinned module.
                     * @returns The module id.
                     */ ({ id }) => id
                )
            );
            if (listed.size !== composition.modules.length) return yield* error('<platform>', 'duplicate');
            if (
                !unique(
                    composition.bindings.map(
                        /**
                         * Key each caller binding by its consumer slot.
                         *
                         * @param binding - One caller binding.
                         * @param binding.consumer - Module whose requirement is bound.
                         * @param binding.requirement - Slot within that module.
                         * @returns A slot key that cannot collide across modules.
                         */ ({ consumer, requirement }) => `${consumer}/${requirement}`
                    )
                )
            )
                return yield* error('<platform>', 'provider-ambiguous');
            const supplied = new Map<string, Selected>();
            for (const definition of definitions) {
                const manifest = yield* decode(KernelManifest, definition.manifest);
                if (supplied.has(manifest.id) || !listed.has(manifest.id))
                    return yield* error('<platform>', 'invalid-contract');
                supplied.set(manifest.id, { manifest, definition });
            }
            const selected = new Map<string, Selected>();
            /**
             * Worklist of selected modules whose pins are still to follow. `include` appends while the walk iterates
             * it, and the array iterator visits appended items, so each selected module is walked exactly once.
             */
            const queue: Array<Selected> = [];
            const added: Array<CatalogueAddition> = [];
            /**
             * Attest a catalogue entry with host policy, then select a detached copy of it for the walk.
             *
             * @param entry - Decoded first-party entry to supply.
             * @returns Nothing; the entry joins `selected` and the walk queue.
             * @fails {KernelError} Any `KernelAuthority.admit` refusal, before the entry is selected.
             */
            const include = (entry: Selected) =>
                Effect.gen(
                    /** Give host policy its own manifest copy so it cannot rewrite what expansion walks. */ function* () {
                        yield* authority.admit(yield* decode(KernelManifest, entry.manifest));
                        const manifest = yield* decode(KernelManifest, entry.manifest);
                        const chosen = { manifest, definition: { ...entry.definition, manifest } };
                        selected.set(manifest.id, chosen);
                        queue.push(chosen);
                    }
                );
            for (const pin of composition.modules) {
                const entry = entries.get(pin.id);
                if (entry !== undefined && entry.manifest.version !== pin.version)
                    return yield* error(pin.id, 'incompatible');
                const own = supplied.get(pin.id);
                if (own === undefined) {
                    if (entry === undefined) return yield* error(pin.id, 'incompatible');
                    yield* include(entry);
                } else {
                    if (own.manifest.version !== pin.version) return yield* error(pin.id, 'incompatible');
                    selected.set(pin.id, own);
                    queue.push(own);
                }
            }
            for (const { manifest } of queue) {
                for (const dependency of manifest.dependencies) {
                    const entry = entries.get(dependency.id);
                    if (selected.has(dependency.id) || entry === undefined) continue;
                    if (entry.manifest.version !== dependency.version)
                        return yield* error(manifest.id, 'dependency-version');
                    added.push({ ...dependency, requiredBy: manifest.id });
                    yield* include(entry);
                }
            }
            for (const { manifest } of queue) {
                for (const requirement of manifest.requires) {
                    const binding = composition.bindings.find(
                        /**
                         * Find the caller's binding for this slot; expansion never supplies one.
                         *
                         * @param candidate - One caller binding.
                         * @returns Whether it fills this module's requirement.
                         */ (candidate) =>
                            candidate.consumer === manifest.id && candidate.requirement === requirement.name
                    );
                    const provider =
                        binding !== undefined && listed.has(binding.provider)
                            ? selected.get(binding.provider)
                            : undefined;
                    if (
                        provider === undefined ||
                        !provider.manifest.provides.some(
                            /**
                             * Accept only a provider that declares the required capability at all; the kernel
                             * still checks the bound instance and the exact capability version.
                             *
                             * @param declaration - One capability the bound provider declares.
                             * @param declaration.capability - The declared capability id.
                             * @returns Whether it is the capability this slot requires.
                             */ ({ capability }) => capability === requirement.capability
                        )
                    )
                        return yield* new KernelError({
                            module: manifest.id,
                            reason: 'provider-unavailable',
                            capability: requirement.capability,
                        });
                }
            }
            const chosen = [...selected.values()];
            return {
                composition: {
                    modules: chosen.map(
                        /**
                         * Pin each chosen module at its exact version.
                         *
                         * @param choice - One selected module.
                         * @param choice.manifest - Its decoded manifest.
                         * @returns The module's exact composition pin.
                         */ ({ manifest }) => ({ id: manifest.id, version: manifest.version })
                    ),
                    bindings: composition.bindings,
                },
                definitions: chosen.map(
                    /**
                     * Return the executable chosen for each pin.
                     *
                     * @param choice - One selected module.
                     * @param choice.definition - Caller or catalogue definition.
                     * @returns The definition to pass to `Kernel.compose`.
                     */ ({ definition }) => definition
                ),
                added,
            };
        }
    );

/**
 * Build the `RunSnapshot` for a run started from an expanded composition. It records `expansion.composition`, so the
 * added modules are part of the run's exact identity and recovery selects the same code, never the caller's short
 * list.
 *
 * @param expansion - Result of `expandComposition` whose composition was passed to `Kernel.compose`.
 * @param record - The remaining snapshot fields: provider configuration references, migration history and origin.
 * @returns The strictly decoded snapshot.
 * @fails {KernelError} `invalid-contract` for `<contract>` when any field does not satisfy `RunSnapshot`.
 * @since 0.0.1
 * @example
 * const snapshot = yield* expandedRunSnapshot(expansion, { providers, schema, origin: { incarnation: 'node-a', generation: 1 } });
 */
export const expandedRunSnapshot = (
    expansion: CatalogueExpansion,
    record: Omit<RunSnapshot, 'composition'>
): Effect.Effect<RunSnapshot, KernelError> => decode(RunSnapshot, { ...record, composition: expansion.composition });
