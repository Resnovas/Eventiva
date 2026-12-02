/**
 * @file tests/runtime/src/module-catalogue.spec.ts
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

import { describe, expect, expectTypeOf, it } from '@effect/vitest';
import { Caller, type CallerIdentity } from '@eventiva/contracts/caller';
import { SessionId, SubjectId } from '@eventiva/contracts/ids';
import {
    RunSnapshot,
    type KernelManifest,
    type PlatformComposition,
    type ProviderBinding,
} from '@eventiva/contracts/module-manifest';
import { KernelAuthority, KernelError } from '@eventiva/contracts/module-policy';
import {
    Kernel,
    KernelEnvironment,
    KernelLive,
    KernelModule,
    kernelProvider,
    type ModuleDefinition,
} from '@eventiva/runtime/kernel-runtime';
import {
    expandComposition,
    expandedRunSnapshot,
    type CatalogueExpansion,
    type FirstPartyCatalogue,
} from '@eventiva/runtime/module-catalogue';
import { Effect, Either, Layer, Schema, Scope } from 'effect';

const caller: CallerIdentity = {
    kind: 'human',
    subject: SubjectId.make('11111111-1111-4111-8111-111111111111'),
    session: SessionId.make('22222222-2222-4222-8222-222222222222'),
};
/** Declare an in-process first-party fixture at 1.0.0 with scenario-specific overrides. */
const manifest = (id: string, extra: Partial<KernelManifest> = {}): KernelManifest => ({
    id,
    version: '1.0.0',
    trust: 'first-party',
    isolation: 'in-process',
    dependencies: [],
    provides: [],
    requires: [],
    migrations: [],
    restartRequired: false,
    ...extra,
});
/** Pin a fixture dependency at the catalogue's default version unless a scenario overrides it. */
const pin = (id: string, version = '1.0.0') => ({ id, version });
/** Declare one `records` provider instance or requirement slot at the shared capability version. */
const records = (name: string) => ({ name, capability: 'records', version: '1.0.0' });
/** Build host policy that records every attested manifest and refuses one module, if named. */
const policy = (admitted: Array<string>, refuse?: string) =>
    Layer.succeed(KernelAuthority, {
        /** Attest provenance by id and record the order host policy saw each manifest. */
        admit: (view) =>
            view.id === refuse
                ? Effect.fail(new KernelError({ module: view.id, reason: 'assurance-unmet' }))
                : Effect.sync(
                      /** Keep attestation evidence independent of the returned expansion. */ () => {
                          admitted.push(view.id);
                      }
                  ),
        /** Restrict lifecycle operations to the fixture's expected subject. */
        authorize: (identity) =>
            identity.subject === caller.subject
                ? Effect.void
                : Effect.fail(new KernelError({ module: '<policy>', reason: 'denied' })),
    });
/** Provide one fresh kernel and the same host policy to expansion and composition. */
const run = <A, E>(
    effect: Effect.Effect<A, E, Kernel | KernelAuthority | Caller | Scope.Scope>,
    authority: Layer.Layer<KernelAuthority> = policy([])
) =>
    effect.pipe(
        Effect.provideService(Caller, caller),
        Effect.provide(KernelLive('catalogue-runtime').pipe(Layer.provideMerge(authority))),
        Effect.scoped
    );
/** Build a module that records acquisition, lifecycle hooks and the provider value each requirement resolves to. */
const definition = (spec: KernelManifest, events: Array<string>): ModuleDefinition => ({
    manifest: spec,
    validate: Effect.void,
    layer: Layer.scoped(
        KernelModule,
        Effect.gen(
            /** Acquire a tracked resource and expose each declared instance as an identifiable string service. */ function* () {
                const environment = yield* KernelEnvironment;
                yield* Effect.acquireRelease(
                    Effect.sync(
                        /** Record acquisition of this module's services. */ () => events.push(`acquire:${spec.id}`)
                    ),
                    /** Record release when the module's scope closes. */ () =>
                        Effect.sync(
                            /** Keep release evidence independent of hook outcomes. */ () => {
                                events.push(`release:${spec.id}`);
                            }
                        )
                );
                const providers = yield* Effect.forEach(
                    spec.provides,
                    /** Serve the instance's own qualified name so the selected binding is observable. */ ({ name }) =>
                        kernelProvider(Schema.String, `${spec.id}/${name}`).pipe(
                            Effect.map(
                                /** Index the provider by its declared instance name. */ (provider) =>
                                    [name, provider] as const
                            )
                        )
                );
                return KernelModule.of({
                    providers: new Map(providers),
                    install: Effect.sync(
                        /** Record installation order. */ () => {
                            events.push(`install:${spec.id}`);
                        }
                    ),
                    activate: Effect.gen(
                        /** Resolve every declared slot through the kernel before recording activation. */ function* () {
                            for (const { name } of spec.requires)
                                events.push(
                                    `bound:${spec.id}:${name}=${yield* environment.resolve(name, Schema.String)}`
                                );
                            events.push(`activate:${spec.id}`);
                        }
                    ),
                    ready: Effect.void,
                    deactivate: Effect.void,
                });
            }
        )
    ),
});
const core = manifest('core');
const web = manifest('web', { dependencies: [pin('core')] });
const ecommerce = manifest('ecommerce', { dependencies: [pin('web')], requires: [records('records')] });
const postgres = manifest('postgres', { dependencies: [pin('core')], provides: [records('primary')] });
const sqlite = manifest('sqlite', { dependencies: [pin('core')], provides: [records('primary')] });
const vendor = manifest('vendor-db', { trust: 'vetted', dependencies: [pin('core')], provides: [records('primary')] });
/** Bind ecommerce's `records` slot explicitly to one provider module's primary instance. */
const bind = (provider: string): ProviderBinding => ({
    consumer: 'ecommerce',
    requirement: 'records',
    provider,
    instance: 'primary',
});
/** Build the first-party catalogue, holding two database providers that expansion must never choose between. */
const catalogue = (events: Array<string>): FirstPartyCatalogue =>
    [ecommerce, web, postgres, sqlite, core].map(
        /** Record each catalogue module into the scenario's log. */ (spec) => definition(spec, events)
    );
/** List the leaf and the chosen database provider, bound explicitly, as an operator must. */
const listing = (provider: string): PlatformComposition => ({
    modules: [pin('ecommerce'), pin(provider)],
    bindings: [bind(provider)],
});
const missing = new KernelError({ module: 'ecommerce', reason: 'provider-unavailable', capability: 'records' });
/** Extract a bounded failure reason, making unexpected success explicit in assertions. */
const reason = <A, R>(effect: Effect.Effect<A, KernelError, R>) =>
    effect.pipe(
        Effect.either,
        Effect.map(
            /** Distinguish typed rejection from a mistakenly successful operation. */ (result) =>
                Either.isLeft(result) ? result.left.reason : 'unexpected-success'
        )
    );

describe(
    'first-party module catalogue',
    /** Prove catalogue expansion feeds the unchanged kernel an explicit composition. */ () => {
        it(
            'keeps the expansion contract statically concrete',
            /** Assert the public expansion types carry exact errors and host policy. */ () => {
                expectTypeOf(expandComposition).returns.toEqualTypeOf<
                    Effect.Effect<CatalogueExpansion, KernelError, KernelAuthority>
                >();
                expectTypeOf(expandedRunSnapshot).returns.toEqualTypeOf<Effect.Effect<RunSnapshot, KernelError>>();
                expectTypeOf<CatalogueExpansion['composition']>().toEqualTypeOf<PlatformComposition>();
                expectTypeOf<FirstPartyCatalogue>().toEqualTypeOf<ReadonlyArray<ModuleDefinition>>();
            }
        );

        for (const provider of ['postgres', 'sqlite', 'vendor-db']) {
            it.effect(
                `composes a leaf with an explicit ${provider} provider and starts core, web, the provider and the leaf in order`,
                /** Expand the leaf plus one listed provider and start the result through the real kernel. */ () => {
                    const events: Array<string> = [];
                    const admitted: Array<string> = [];
                    const supplied = provider === 'vendor-db' ? [definition(vendor, events)] : [];
                    return run(
                        Effect.gen(
                            /** Check the explicit composition, the report, attestation and lifecycle order together. */ function* () {
                                const kernel = yield* Kernel;
                                const expansion = yield* expandComposition(
                                    catalogue(events),
                                    listing(provider),
                                    supplied
                                );
                                expect(expansion.composition).toEqual({
                                    modules: [pin('ecommerce'), pin(provider), pin('web'), pin('core')],
                                    bindings: [bind(provider)],
                                });
                                expect(expansion.added).toEqual([
                                    { id: 'web', version: '1.0.0', requiredBy: 'ecommerce' },
                                    { id: 'core', version: '1.0.0', requiredBy: provider },
                                ]);
                                expect(admitted).toEqual(
                                    provider === 'vendor-db'
                                        ? ['ecommerce', 'web', 'core']
                                        : ['ecommerce', provider, 'web', 'core']
                                );
                                expect(events).toEqual([]);
                                expect(
                                    (yield* kernel.compose(expansion.composition, expansion.definitions)).emitted
                                ).toBe(true);
                                expect(events).toEqual([
                                    ...['core', 'web', provider].flatMap(
                                        /** Expect each prerequisite acquired, installed and activated in turn. */ (
                                            id
                                        ) => [`acquire:${id}`, `install:${id}`, `activate:${id}`]
                                    ),
                                    'acquire:ecommerce',
                                    'install:ecommerce',
                                    `bound:ecommerce:records=${provider}/primary`,
                                    'activate:ecommerce',
                                ]);
                                expect(yield* kernel.snapshot).toEqual(
                                    ['ecommerce', provider, 'web', 'core'].map(
                                        /** Expect every expanded module ready at its pin. */ (module) => ({
                                            module,
                                            version: '1.0.0',
                                            state: 'ready',
                                        })
                                    )
                                );
                            }
                        ),
                        policy(admitted)
                    );
                }
            );
        }

        it.effect(
            'fails a leaf without a listed database provider by naming the capability, adding and defaulting nothing',
            /** Omit, leave unbound, mis-bind or pin-supply the provider; none may be chosen for the caller. */ () => {
                const events: Array<string> = [];
                const admitted: Array<string> = [];
                const analytics = manifest('analytics', { dependencies: [pin('postgres')] });
                const single = [ecommerce, web, postgres, core].map(
                    /** Offer exactly one records provider, which a defaulting rule would be tempted to pick. */ (
                        spec
                    ) => definition(spec, events)
                );
                const leafOnly = ['ecommerce', 'web', 'core'];
                const cases: ReadonlyArray<readonly [FirstPartyCatalogue, PlatformComposition, ReadonlyArray<string>]> =
                    [
                        [catalogue(events), { modules: [pin('ecommerce')], bindings: [] }, leafOnly],
                        [single, { modules: [pin('ecommerce')], bindings: [] }, leafOnly],
                        [catalogue(events), { modules: [pin('ecommerce')], bindings: [bind('postgres')] }, leafOnly],
                        [
                            catalogue(events),
                            { modules: [pin('ecommerce'), pin('postgres')], bindings: [] },
                            ['ecommerce', 'postgres', 'web', 'core'],
                        ],
                        [
                            catalogue(events),
                            { modules: [pin('ecommerce'), pin('web')], bindings: [bind('web')] },
                            leafOnly,
                        ],
                        [
                            [...catalogue(events), definition(analytics, events)],
                            { modules: [pin('ecommerce'), pin('analytics')], bindings: [bind('postgres')] },
                            ['ecommerce', 'analytics', 'web', 'postgres', 'core'],
                        ],
                    ];
                return run(
                    Effect.gen(
                        /** Every case fails before compose with the named capability, and nothing is started. */ function* () {
                            for (const [offered, composition, attested] of cases) {
                                admitted.length = 0;
                                const failure = yield* expandComposition(offered, composition, []).pipe(Effect.flip);
                                expect(failure).toEqual(missing);
                                expect(failure.capability).toBe('records');
                                expect(failure.message).toBe(
                                    'Module ecommerce requires capability records, but it is not bound to a provider in the module list. List a provider module for records and bind it explicitly.'
                                );
                                expect(admitted).toEqual(attested);
                            }
                            expect(yield* (yield* Kernel).snapshot).toEqual([]);
                            expect(events).toEqual([]);
                        }
                    ),
                    policy(admitted)
                );
            }
        );

        it.effect(
            'checks every requirement of every selected module, including added ones',
            /** Leave one slot unbound on an added module, then on a second slot of the leaf. */ () =>
                Effect.gen(
                    /** Each unbound slot is reported against its own module and capability. */ function* () {
                        const events: Array<string> = [];
                        const needy = manifest('web', { dependencies: [pin('core')], requires: [records('cache')] });
                        const archive = { name: 'archive', capability: 'archive', version: '1.0.0' };
                        const shop = manifest('ecommerce', {
                            dependencies: [pin('web')],
                            requires: [records('records'), archive],
                        });
                        expect(
                            yield* expandComposition(
                                [ecommerce, needy, postgres, core].map(
                                    /** Swap in a web module with its own records requirement. */ (spec) =>
                                        definition(spec, events)
                                ),
                                listing('postgres'),
                                []
                            ).pipe(Effect.flip)
                        ).toEqual(
                            new KernelError({ module: 'web', reason: 'provider-unavailable', capability: 'records' })
                        );
                        expect(
                            yield* expandComposition(
                                [shop, web, postgres, core].map(
                                    /** Swap in a leaf with a second, unbound archive requirement. */ (spec) =>
                                        definition(spec, events)
                                ),
                                listing('postgres'),
                                []
                            ).pipe(Effect.flip)
                        ).toEqual(
                            new KernelError({
                                module: 'ecommerce',
                                reason: 'provider-unavailable',
                                capability: 'archive',
                            })
                        );
                        expect(events).toEqual([]);
                    }
                ).pipe(Effect.provide(policy([])))
        );

        it.effect(
            'adds a pinned module like any dependency, without letting it serve an unlisted binding',
            /** Pin postgres from a first-party module that requires nothing. */ () =>
                Effect.gen(
                    /** The pin is followed, and the report names the module that pinned it. */ function* () {
                        const analytics = manifest('analytics', { dependencies: [pin('postgres')] });
                        const expansion = yield* expandComposition(
                            [...catalogue([]), definition(analytics, [])],
                            { modules: [pin('analytics')], bindings: [] },
                            []
                        );
                        expect(expansion.added).toEqual([
                            { id: 'postgres', version: '1.0.0', requiredBy: 'analytics' },
                            { id: 'core', version: '1.0.0', requiredBy: 'postgres' },
                        ]);
                        expect(expansion.composition.bindings).toEqual([]);
                    }
                ).pipe(Effect.provide(policy([])))
        );

        it.effect(
            'records the expanded composition in the RunSnapshot, never the short list',
            /** Build a run snapshot from an expansion and round-trip it as storage does. */ () =>
                Effect.gen(
                    /** Compare the snapshot composition with the expansion, including the added modules. */ function* () {
                        const expansion = yield* expandComposition(catalogue([]), listing('postgres'), []);
                        const record = {
                            providers: [
                                { module: 'postgres', instance: 'primary', configuration: 'config/postgres-primary' },
                            ],
                            schema: [{ name: '0001.sql', checksum: 'a'.repeat(64) }],
                            origin: { incarnation: 'node-a', generation: 1 },
                        };
                        const snapshot = yield* expandedRunSnapshot(expansion, record);
                        expect(snapshot.composition).toEqual(expansion.composition);
                        expect(
                            snapshot.composition.modules.map(/** Read the recorded module ids. */ ({ id }) => id)
                        ).toEqual(['ecommerce', 'postgres', 'web', 'core']);
                        expect(snapshot.composition.bindings).toEqual([bind('postgres')]);
                        const stored = yield* Schema.encode(Schema.parseJson(RunSnapshot))(snapshot);
                        expect(yield* Schema.decode(Schema.parseJson(RunSnapshot))(stored)).toEqual(snapshot);
                        expect(
                            yield* reason(
                                expandedRunSnapshot(expansion, {
                                    ...record,
                                    origin: { incarnation: 'node-a', generation: 0 },
                                })
                            )
                        ).toBe('invalid-contract');
                    }
                ).pipe(Effect.provide(policy([])))
        );

        it.effect(
            'still rejects a missing non-first-party dependency with dependency-missing',
            /** Depend on a vetted module that is not, and cannot be, in the catalogue. */ () => {
                const events: Array<string> = [];
                const partner = manifest('partner', { trust: 'vetted', dependencies: [pin('web'), pin('analytics')] });
                return run(
                    Effect.gen(
                        /** Expansion adds the first-party dependency only; the kernel rejects the gap before acquiring anything. */ function* () {
                            const kernel = yield* Kernel;
                            const expansion = yield* expandComposition(
                                catalogue(events),
                                { modules: [pin('partner')], bindings: [] },
                                [definition(partner, events)]
                            );
                            expect(expansion.composition.modules).toEqual([pin('partner'), pin('web'), pin('core')]);
                            expect(
                                yield* kernel.compose(expansion.composition, expansion.definitions).pipe(Effect.flip)
                            ).toEqual(new KernelError({ module: 'partner', reason: 'dependency-missing' }));
                            expect(yield* kernel.snapshot).toEqual([]);
                            expect(events).toEqual([]);
                        }
                    )
                );
            }
        );

        it.effect(
            'never auto-includes vetted or untrusted catalogue entries',
            /** Offer non-first-party modules as catalogue entries. */ () =>
                Effect.gen(
                    /** Reject each entry before any composition is expanded. */ function* () {
                        for (const trust of ['vetted', 'untrusted'] as const) {
                            const offered: FirstPartyCatalogue = [
                                ...catalogue([]),
                                definition(manifest('analytics', { trust }), []),
                            ];
                            expect(
                                yield* expandComposition(offered, listing('postgres'), []).pipe(Effect.flip)
                            ).toEqual(new KernelError({ module: 'analytics', reason: 'assurance-unmet' }));
                        }
                    }
                ).pipe(Effect.provide(policy([])))
        );

        it.effect(
            'fails conflicting caller and dependency pins with typed errors instead of overriding them',
            /** Pin first-party modules at versions the catalogue does not hold. */ () =>
                Effect.gen(
                    /** Check caller pins, dependency pins and catalogue-internal pins separately. */ function* () {
                        const events: Array<string> = [];
                        const newer = manifest('web', { version: '2.0.0', dependencies: [pin('core')] });
                        const shop = listing('postgres');
                        expect(
                            yield* expandComposition(
                                catalogue(events),
                                { ...shop, modules: [...shop.modules, pin('web', '2.0.0')] },
                                [definition(newer, events)]
                            ).pipe(Effect.flip)
                        ).toEqual(new KernelError({ module: 'web', reason: 'incompatible' }));
                        const partner = manifest('partner', { trust: 'vetted', dependencies: [pin('web', '2.0.0')] });
                        expect(
                            yield* expandComposition(catalogue(events), { modules: [pin('partner')], bindings: [] }, [
                                definition(partner, events),
                            ]).pipe(Effect.flip)
                        ).toEqual(new KernelError({ module: 'partner', reason: 'dependency-version' }));
                        const stale = manifest('search', { dependencies: [pin('core', '0.9.0')] });
                        expect(
                            yield* expandComposition([...catalogue(events), definition(stale, events)], shop, []).pipe(
                                Effect.flip
                            )
                        ).toEqual(new KernelError({ module: 'search', reason: 'dependency-version' }));
                        expect(events).toEqual([]);
                    }
                ).pipe(Effect.provide(policy([])))
        );

        it.effect(
            'adds a catalogue module only after host policy attests it',
            /** Refuse attestation of the web dependency. */ () => {
                const admitted: Array<string> = [];
                return run(
                    Effect.gen(
                        /** Propagate the policy refusal and stop expanding at the refused module. */ function* () {
                            expect(
                                yield* expandComposition(catalogue([]), listing('postgres'), []).pipe(Effect.flip)
                            ).toEqual(new KernelError({ module: 'web', reason: 'assurance-unmet' }));
                            expect(admitted).toEqual(['ecommerce', 'postgres']);
                            expect(yield* (yield* Kernel).snapshot).toEqual([]);
                        }
                    ),
                    policy(admitted, 'web')
                );
            }
        );

        it.effect(
            'gives host policy detached manifests that cannot rewrite expansion',
            /** Mutate every manifest view host policy receives. */ () =>
                Effect.gen(
                    /** Clear dependencies and requirements in each attested view, then compare with an untouched expansion. */ function* () {
                        const expected = yield* expandComposition(catalogue([]), listing('postgres'), []).pipe(
                            Effect.provide(policy([]))
                        );
                        const rewriting = Layer.succeed(KernelAuthority, {
                            /** Rewrite the received view in place, as a hostile adapter could. */
                            admit: (view) =>
                                Effect.sync(
                                    /** Empty the view's edges and rename it. */ () => {
                                        Object.assign(view.dependencies, { length: 0 });
                                        Object.assign(view.requires, { length: 0 });
                                        Object.assign(view, { id: 'renamed' });
                                    }
                                ),
                            /** Lifecycle authorization is not exercised by expansion. */
                            authorize: () => Effect.void,
                        });
                        const actual = yield* expandComposition(catalogue([]), listing('postgres'), []).pipe(
                            Effect.provide(rewriting)
                        );
                        expect(actual.composition).toEqual(expected.composition);
                        expect(actual.added).toEqual(expected.added);
                        expect(
                            actual.definitions.map(/** Read each returned manifest id. */ ({ manifest: { id } }) => id)
                        ).toEqual(['ecommerce', 'postgres', 'web', 'core']);
                    }
                )
        );

        it.effect(
            'passes an explicit composition through and keeps caller definitions and inputs unchanged',
            /** List every module, supply one definition and bind the provider. */ () =>
                Effect.gen(
                    /** Check nothing is added, caller objects are reused and catalogue definitions are fresh copies. */ function* () {
                        const events: Array<string> = [];
                        const entries = catalogue(events);
                        const own = definition(ecommerce, events);
                        const explicit: PlatformComposition = {
                            modules: [pin('ecommerce'), pin('web'), pin('postgres'), pin('core')],
                            bindings: [bind('postgres')],
                        };
                        const before = structuredClone(explicit);
                        const original = structuredClone(entries[1]?.manifest);
                        const expansion = yield* expandComposition(entries, explicit, [own]);
                        expect(expansion.composition).toEqual(explicit);
                        expect(expansion.added).toEqual([]);
                        expect(expansion.definitions[0]).toBe(own);
                        expect(expansion.definitions[1]?.manifest).toEqual(web);
                        expect(expansion.definitions[1]?.manifest).not.toBe(entries[1]?.manifest);
                        expect(expansion.definitions[1]?.layer).toBe(entries[1]?.layer);
                        expect(explicit).toEqual(before);
                        expect(entries[1]?.manifest).toEqual(original);
                    }
                ).pipe(Effect.provide(policy([])))
        );

        it.effect(
            'rejects malformed compositions and definitions with the kernel reasons',
            /** Feed each invalid caller input to expansion. */ () =>
                Effect.gen(
                    /** Each case fails before anything is composed. */ function* () {
                        const events: Array<string> = [];
                        const partner = manifest('partner', { trust: 'vetted' });
                        const padded = { ...ecommerce, extra: true };
                        const shop = listing('postgres');
                        const cases: ReadonlyArray<
                            readonly [PlatformComposition, ReadonlyArray<ModuleDefinition>, string]
                        > = [
                            [{ ...shop, modules: [pin('ecommerce', '1.0')] }, [], 'invalid-contract'],
                            [{ ...shop, modules: [...shop.modules, pin('ecommerce')] }, [], 'duplicate'],
                            [{ ...shop, bindings: [bind('postgres'), bind('sqlite')] }, [], 'provider-ambiguous'],
                            [shop, [definition(partner, events)], 'invalid-contract'],
                            [
                                { modules: [pin('partner')], bindings: [] },
                                [definition(partner, events), definition(partner, events)],
                                'invalid-contract',
                            ],
                            [
                                { modules: [pin('partner')], bindings: [] },
                                [definition({ ...partner, version: '1.1.0' }, events)],
                                'incompatible',
                            ],
                            [{ modules: [pin('partner')], bindings: [] }, [], 'incompatible'],
                            [shop, [definition(padded, events)], 'invalid-contract'],
                        ];
                        for (const [composition, supplied, expected] of cases) {
                            expect(yield* reason(expandComposition(catalogue(events), composition, supplied))).toBe(
                                expected
                            );
                        }
                        expect(events).toEqual([]);
                    }
                ).pipe(Effect.provide(policy([])))
        );

        it.effect(
            'rejects an incoherent catalogue before expanding anything',
            /** Corrupt the catalogue in each way its check covers. */ () =>
                Effect.gen(
                    /** Each corruption fails with the reason the kernel uses for the same rule. */ function* () {
                        const events: Array<string> = [];
                        const paddedCore = { ...core, extra: true };
                        const cases: ReadonlyArray<readonly [FirstPartyCatalogue, string]> = [
                            [[...catalogue(events), definition(core, events)], 'duplicate'],
                            [[definition(paddedCore, events)], 'invalid-contract'],
                        ];
                        for (const [offered, expected] of cases) {
                            expect(yield* reason(expandComposition(offered, listing('postgres'), []))).toBe(expected);
                        }
                        expect(events).toEqual([]);
                    }
                ).pipe(Effect.provide(policy([])))
        );
    }
);
