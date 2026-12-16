/**
 * @file tests/ui-modules/src/declarative-module.spec.tsx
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

import { it } from '@effect/vitest';
import { Caller, CallerIdentity } from '@eventiva/contracts/caller';
import { Flags, FlagsSafeDefaults } from '@eventiva/contracts/flags';
import { I18n } from '@eventiva/contracts/i18n';
import { ActionInventory, type ActionMetadata } from '@eventiva/contracts/inventory';
import {
    UiActionBinding,
    UiConfig,
    UiModuleDefinition,
    UiModuleFailure,
    UiPlatform,
    UiProjection,
    UiScreenContext,
    type UiNode,
    type UiValue,
} from '@eventiva/contracts/ui-module';
import { Effect, Either, Exit, Layer, Option, Schema, Scope, Deferred, Fiber, Ref, type Context } from 'effect';
import { expect, expectTypeOf } from 'vitest';
import { createElement, isValidElement } from 'react';
import { DeclarativeModule, type UiRenderer, type UiRendererProps } from '@eventiva/ui-modules/DeclarativeModule';
import {
    DeclarativeRegistry,
    declarativeRegistry,
    type UiRegistration,
} from '@eventiva/ui-modules/declarative-registry';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';

const caller = Schema.decodeUnknownSync(CallerIdentity)({
    subject: '00000000-0000-4000-8000-000000000001',
    session: '00000000-0000-4000-8000-000000000002',
    kind: 'human',
    tenant: '00000000-0000-4000-8000-000000000003',
});
const otherCaller = Schema.decodeUnknownSync(CallerIdentity)({
    ...caller,
    tenant: '00000000-0000-4000-8000-000000000004',
});

const binding: UiActionBinding = { action: 'sample.open', version: 1, input: { target: 'summary' } };
/**
 * Build valid nodes with canonical bindings/field sources so each rejection case changes only its intended invariant.
 *
 * @param id - Node id, also used to derive its message label.
 * @param kind - Node kind; action and menu nodes get the canonical binding, field nodes get the summary source.
 * @param children - Ids of child nodes, empty for a leaf.
 * @returns A schema-valid node.
 */
const sampleNode = (id: string, kind: UiNode['kind'], children: ReadonlyArray<string> = []): UiNode => ({
    id,
    kind,
    component: { id: 'approved.content', version: '1.0.0' },
    label: `sample.${id}`,
    protected: false,
    project: true,
    config: {},
    children,
    ...(kind === 'action' || kind === 'menu' ? { binding } : {}),
    ...(kind === 'field' ? { field: 'sample.total' } : {}),
});
/**
 * Build an identity predicate that keeps every value except the released one, so a scope's finalizer clears only the
 * capability it mounted and leaves a replacement untouched.
 *
 * @param released - The capability this scope is releasing.
 * @returns A predicate matching by capability identity, not projection contents.
 */
const differentFrom =
    <A,>(released: A) =>
    /**
     * Match by capability identity, not projection contents.
     *
     * @param value - Active screen capability.
     * @returns Whether it differs from the released capability.
     */
    (value: A): boolean =>
        value !== released;
/**
 * Fresh admitted tree with one masked canary, one field and one canonical control for projection comparisons.
 *
 * @returns A new admitted definition that callers may modify freely.
 */
const fixture = (): UiModuleDefinition => ({
    format: 1,
    id: 'sample',
    version: '1.0.0',
    flag: 'sample.enabled',
    root: 'screen',
    nodes: [
        sampleNode('screen', 'view', ['summary', 'open', 'private']),
        sampleNode('summary', 'field'),
        sampleNode('open', 'action'),
        sampleNode('private', 'text'),
    ],
    messages: {
        'sample.screen': 'Module summary',
        'sample.summary': 'Total',
        'sample.open': 'Open summary',
        'sample.private': 'PRIVATE-CANARY',
        'sample.offline': 'Reconnect to use this module.',
        'sample.unavailable': 'This module is unavailable.',
    },
    offline: 'sample.offline',
    unavailable: 'sample.unavailable',
});
/**
 * Represent an installed adapter without executing the supplied lazy action capability.
 *
 * @param props - Renderer props supplied by the interpreter.
 * @param props.node - Projected node whose label names the section.
 * @param props.children - Rendered child nodes.
 * @returns A labelled section element wrapping the children.
 */
const Content = ({ node, children }: UiRendererProps) =>
    createElement('section', { 'aria-label': node.label }, children);
const renderer: UiRenderer = {
    id: 'approved.content',
    version: '1.0.0',
    kinds: ['view', 'layout', 'text', 'field', 'action', 'menu', 'slot'],
    config: UiConfig.pipe(
        Schema.filter(
            /**
             * Deliberately narrow this installed adapter to empty configuration.
             *
             * @param config - Node configuration to check.
             * @returns Whether the configuration has no keys.
             */
            (config) => Object.keys(config).length === 0
        )
    ),
    component: Content,
};
const metadata: ActionMetadata = {
    id: binding.action,
    version: 1,
    description: 'Open the summary.',
    permission: 'sample.open',
    approval: 'confirm',
    risk: 'routine',
    sensitive: false,
    sideEffect: 'read',
    offline: 'online-only',
    providerSchemas: {
        anthropic: { input: { type: 'object' }, output: { type: 'null' } },
        openai: { input: { type: 'object' }, output: { type: 'null' } },
        google: { input: { type: 'object' }, output: { type: 'null' } },
    },
};

/**
 * Assemble mutable platform gates around the real registry to test revocation after publication.
 *
 * Every switch is read lazily so registration cannot accidentally stand in for later authorization.
 *
 * @returns The mutable gate state, the service layer, the platform and the registry layer built on them.
 */
const testServices = () => {
    const state = {
        online: true,
        enabled: true,
        allowed: true,
        admitted: true,
        fieldAllowed: true,
        visible: true,
        calls: 0,
    };
    const platform = UiPlatform.of({
        /**
         * Model admission revocation independently of action inventory.
         *
         * @returns An effect that re-reads the admission switch each time it runs.
         */
        admit: () =>
            Effect.suspend(
                /**
                 * Observe admission when the operation runs, not when the fixture is built.
                 *
                 * @returns Success while admitted, otherwise a denied failure.
                 */
                () => (state.admitted ? Effect.void : Effect.fail(new UiModuleFailure({ reason: 'denied' })))
            ),
        /**
         * Accept only the fixture's bound summary target.
         *
         * @param entry - Action binding whose input is checked.
         * @returns Success for the summary target, otherwise an invalid-config failure.
         */
        checkInput: (entry) =>
            Schema.decodeUnknown(Schema.Struct({ target: Schema.Literal('summary') }))(entry.input).pipe(
                Effect.asVoid,
                Effect.mapError(
                    /**
                     * Match the platform's public invalid-input failure shape.
                     *
                     * @returns The invalid-config failure that replaces the schema error.
                     */
                    () => new UiModuleFailure({ reason: 'invalid-config' })
                )
            ),
        /**
         * Count actual dispatch only after caller/authorization checks.
         *
         * @returns An effect that counts the call or fails with denied.
         */
        invoke: () =>
            Effect.gen(
                /**
                 * Require the executing tenant and current permission before recording the side effect.
                 *
                 * This counter distinguishes a rejected projection from an unauthorized platform dispatch.
                 */ function* () {
                    const activeCaller = yield* Caller;
                    if (!state.allowed || activeCaller.tenant !== caller.tenant)
                        return yield* new UiModuleFailure({ reason: 'denied' });
                    state.calls += 1;
                }
            ),
        /**
         * Keep the private canary masked even while the general visibility switch is enabled.
         *
         * @param _module - Module id, unused by this policy.
         * @param entry - Node whose visibility is decided.
         * @returns An effect yielding whether the node is visible to the current viewer.
         */
        visible: (_module, entry) =>
            Effect.sync(
                /**
                 * Apply current viewer policy to each node.
                 *
                 * @returns Whether visibility is on and the node is not the private canary.
                 */
                () => state.visible && entry.id !== 'private'
            ),
        /**
         * Model field-level denial separately from node visibility.
         *
         * @returns An effect yielding 37 while the field is allowed, otherwise a denied failure.
         */
        value: () =>
            Effect.suspend(
                /**
                 * Expose the fixture scalar only while its field remains authorized.
                 *
                 * @returns The fixture scalar or a denied failure.
                 */
                () => (state.fieldAllowed ? Effect.succeed(37) : Effect.fail(new UiModuleFailure({ reason: 'denied' })))
            ),
        online: Effect.sync(
            /**
             * Observe connectivity changes on each projection.
             *
             * @returns The current connectivity switch.
             */
            () => state.online
        ),
    });
    const services = Layer.mergeAll(
        Layer.succeed(UiPlatform, platform),
        Layer.succeed(Flags, {
            /**
             * Toggle both required flags using the fixture state.
             *
             * @param flag - Flag definition whose key is echoed in the decision.
             * @returns An effect yielding a decision built from the current toggle.
             */
            evaluate: (flag) =>
                Effect.sync(
                    /**
                     * Preserve the requested flag key while supplying the current test decision.
                     *
                     * @returns A test decision carrying the requested key and the current toggle.
                     */
                    () => ({
                        flag: flag.key,
                        value: state.enabled,
                        reason: 'TEST',
                        fallback: false,
                    })
                ),
        }),
        Layer.succeed(I18n, {
            locale: 'en-GB',
            /**
             * Keep projection expectations independent of translation catalogs.
             *
             * @param message - Message descriptor whose default text is returned.
             * @returns The untranslated default message.
             */
            format: (message) => message.defaultMessage,
        }),
        Layer.succeed(ActionInventory, {
            /**
             * Hide metadata on revocation as the caller-visible inventory would.
             *
             * @param _caller - Caller identity, unused because the gate state decides.
             * @param id - Action id being looked up.
             * @returns An effect yielding some metadata for the allowed canonical id, otherwise none.
             */
            find: (_caller, id) =>
                Effect.sync(
                    /**
                     * Resolve only the canonical fixture action while allowed.
                     *
                     * @returns Some metadata for the allowed canonical id, otherwise none.
                     */
                    () => (state.allowed && id === binding.action ? Option.some(metadata) : Option.none())
                ),
            /**
             * Supply a stable singleton for inventory-list consumers.
             *
             * @returns An effect yielding the single fixture action.
             */
            list: () => Effect.succeed([metadata]),
        })
    );
    return { state, services, platform, layer: declarativeRegistry([renderer]).pipe(Layer.provide(services)) };
};
/**
 * Compare bounded typed failures without catching defects or exposing input diagnostics.
 *
 * @param effect - Registry operation that may fail with a module failure.
 * @returns An effect yielding the failure reason, or 'success' when the operation succeeded.
 */
const reason = <A, R>(effect: Effect.Effect<A, UiModuleFailure, R>) =>
    effect.pipe(
        Effect.either,
        Effect.map(
            /**
             * Preserve success as a distinct sentinel so unexpected acceptance fails rejection assertions.
             *
             * @param result - Either produced from the operation.
             * @returns The failure reason, or 'success' for a right value.
             */
            (result) => (Either.isLeft(result) ? result.left.reason : 'success')
        )
    );

it.effect(
    'omits unpublished subtrees for a caller without a tenant',
    /**
     * Exercise the personal registration slot and prune the hidden subtree before projection.
     *
     * @returns A scoped registration without a tenant.
     */
    () => {
        const { layer } = testServices();
        const personal = Schema.decodeUnknownSync(CallerIdentity)({ ...caller, tenant: undefined });
        return Effect.scoped(
            Effect.gen(
                /** Verify discovery and projected children agree on the personal screen. */ function* () {
                    const registry = yield* DeclarativeRegistry;
                    const definition = {
                        ...fixture(),
                        nodes: [
                            sampleNode('screen', 'view', ['summary']),
                            { ...sampleNode('summary', 'layout', ['private']), project: false },
                            sampleNode('private', 'text'),
                        ],
                    };
                    const screen = yield* registry.register(JSON.stringify(definition));
                    expect(yield* registry.modules).toEqual(['sample']);
                    expect((yield* screen.project).nodes).toMatchObject([{ id: 'screen', children: [] }]);
                    expect(yield* registry.modules.pipe(Effect.provideService(Caller, caller))).toEqual([]);
                }
            )
        ).pipe(Effect.provide(layer), Effect.provideService(Caller, personal));
    }
);

it.effect(
    'publishes one masked UI/agent projection and invokes the canonical binding',
    /**
     * Check projection wire shape, secrecy, canonical dispatch and post-publication revocation together.
     *
     * Share one registry and policy state across projection and invocation so neither can pass using an unrelated
     * fixture.
     *
     * @returns The test effect, run by the Effect test runner.
     */
    () => {
        const { layer, state } = testServices();
        return Effect.scoped(
            Effect.gen(
                /**
                 * Verify serialized projections omit private input and match the action node used for invocation.
                 *
                 * Schema round-trip and a negative version control establish wire validation before masking assertions.
                 */ function* () {
                    const registry = yield* DeclarativeRegistry;
                    const registration = yield* registry.register(JSON.stringify(fixture()));
                    const projection = yield* registration.project;
                    expect(Schema.is(UiProjection)(projection)).toBe(true);
                    const encoded = yield* Schema.encode(Schema.parseJson(UiProjection))(projection);
                    expect(yield* Schema.decodeUnknown(Schema.parseJson(UiProjection))(encoded)).toEqual(projection);
                    const invalidVersion = {
                        ...projection,
                        nodes: projection.nodes.map(
                            /**
                             * Corrupt only emitted action versions to test the projection schema's lower bound.
                             *
                             * @param entry - Projected node to copy.
                             * @returns The node unchanged, or a copy with action version -1 when it has an action.
                             */
                            (entry) =>
                                entry.action === undefined
                                    ? entry
                                    : { ...entry, action: { ...entry.action, version: -1 } }
                        ),
                    };
                    expect(Schema.is(UiProjection)(invalidVersion)).toBe(false);
                    expect(
                        projection.nodes.map(
                            /**
                             * Compare traversal order and absence of the private canary node.
                             *
                             * @param node - Projected node.
                             * @returns Its id.
                             */
                            (node) => node.id
                        )
                    ).toEqual(['screen', 'summary', 'open']);
                    expect(projection.nodes[0]?.children).toEqual(['summary', 'open']);
                    expect(
                        projection.nodes.find(
                            /**
                             * Select masked field output rather than raw binding input.
                             *
                             * @param node - Projected node under inspection.
                             * @returns Whether the node is the summary field.
                             */
                            (node) => node.id === 'summary'
                        )?.value
                    ).toBe(37);
                    expect(
                        projection.nodes.find(
                            /**
                             * Select the canonical control metadata visible to UI and agents.
                             *
                             * @param node - Projected node under inspection.
                             * @returns Whether the node is the open control.
                             */
                            (node) => node.id === 'open'
                        )?.action
                    ).toEqual({
                        id: 'sample.open',
                        version: 1,
                    });
                    expect(JSON.stringify(projection)).not.toMatch(/PRIVATE-CANARY|target|permission|input/);
                    yield* registration.invoke('open');
                    expect(state.calls).toBe(1);
                    expect(yield* reason(registration.invoke('private'))).toBe('unbound-action');
                    state.allowed = false;
                    expect(yield* reason(registration.project)).toBe('unknown-action');
                    expect(yield* reason(registration.invoke('open'))).toBe('unknown-action');
                    expect(state.calls).toBe(1);
                }
            )
        ).pipe(Effect.provide(layer), Effect.provideService(Caller, caller));
    }
);

it.effect(
    'fails closed on revoked admission, masked fields, tenant mismatch and offline/disabled state',
    /**
     * Prove each independent gate blocks data or dispatch without a platform side effect.
     *
     * Live fixture controls change after registration, separating admission-time success from release-time authority.
     *
     * @returns The test effect, run by the Effect test runner.
     */
    () => {
        const { layer, state } = testServices();
        return Effect.scoped(
            Effect.gen(
                /**
                 * Mutate access and availability after registration to expose stale authorization snapshots.
                 *
                 * Restore independent switches between cases so each assertion isolates its named boundary.
                 */ function* () {
                    const registry = yield* DeclarativeRegistry;
                    const registration = yield* registry.register(JSON.stringify(fixture()));
                    state.fieldAllowed = false;
                    expect(yield* reason(registration.project)).toBe('denied');
                    state.fieldAllowed = true;
                    state.online = false;
                    expect(yield* registration.project).toMatchObject({
                        state: 'offline',
                        message: 'Reconnect to use this module.',
                        nodes: [],
                    });
                    expect(yield* reason(registration.invoke('open'))).toBe('offline');
                    state.enabled = false;
                    expect(yield* registration.project).toMatchObject({ state: 'unavailable', nodes: [] });
                    expect(yield* reason(registration.invoke('open'))).toBe('unavailable');
                    state.online = true;
                    state.enabled = true;
                    expect(
                        yield* reason(registration.invoke('open').pipe(Effect.provideService(Caller, otherCaller)))
                    ).toBe('denied');
                    state.admitted = false;
                    expect(yield* reason(registration.project)).toBe('denied');
                    expect(state.calls).toBe(0);
                }
            )
        ).pipe(Effect.provide(layer), Effect.provideService(Caller, caller));
    }
);

it.effect(
    'safe defaults never enable the foundation or a module',
    /**
     * Ensure fallback flag service cannot activate declarative projection.
     *
     * Keep platform services valid while substituting only FlagsSafeDefaults, isolating the rollout boundary.
     *
     * @returns The test effect, run by the Effect test runner.
     */
    () => {
        const { services } = testServices();
        return Effect.scoped(
            Effect.gen(
                /**
                 * Register valid input under safe defaults and require an empty unavailable projection.
                 *
                 * Valid input separates flag denial from schema or admission rejection.
                 */ function* () {
                    const registry = yield* DeclarativeRegistry;
                    const registration = yield* registry.register(JSON.stringify(fixture()));
                    expect(yield* registration.project).toMatchObject({ state: 'unavailable', nodes: [] });
                }
            )
        ).pipe(
            Effect.provide(
                declarativeRegistry([renderer]).pipe(Layer.provide(Layer.merge(services, FlagsSafeDefaults)))
            ),
            Effect.provideService(Caller, caller)
        );
    }
);

it.effect(
    'isolates discovery, handles and same-named replacements between tenants',
    /**
     * Verify module ids are tenant-local and handles do not grant cross-tenant access.
     *
     * One shared registry is essential: separate fixture instances would make tenant isolation trivial.
     *
     * @returns The test effect, run by the Effect test runner.
     */
    () => {
        const { layer, state } = testServices();
        return Effect.scoped(
            Effect.gen(
                /**
                 * Publish identical ids in two tenants, dispose one, then revoke admission for discovery.
                 *
                 * Explicit replacement in the second tenant must not stale or remove the first tenant's publication.
                 */ function* () {
                    const registry = yield* DeclarativeRegistry;
                    const first = yield* registry.register(JSON.stringify(fixture()));
                    expect(yield* registry.modules.pipe(Effect.provideService(Caller, otherCaller))).toEqual([]);
                    expect(yield* reason(first.project.pipe(Effect.provideService(Caller, otherCaller)))).toBe(
                        'denied'
                    );
                    const otherScope = yield* Scope.make();
                    const second = yield* registry
                        .register(JSON.stringify({ ...fixture(), version: '2.0.0' }), true)
                        .pipe(
                            Effect.provideService(Caller, otherCaller),
                            Effect.provideService(Scope.Scope, otherScope)
                        );
                    expect((yield* first.project).version).toBe('1.0.0');
                    expect((yield* second.project.pipe(Effect.provideService(Caller, otherCaller))).version).toBe(
                        '2.0.0'
                    );
                    yield* Scope.close(otherScope, Exit.void);
                    expect((yield* first.project).version).toBe('1.0.0');
                    expect(yield* registry.modules).toEqual(['sample']);
                    state.admitted = false;
                    expect(yield* registry.modules).toEqual([]);
                }
            )
        ).pipe(Effect.provide(layer), Effect.provideService(Caller, caller));
    }
);

it.effect(
    'rejects invalid scalar output from a masking adapter before releasing a projection',
    /**
     * Ensure invalid platform data blocks both projection and projection-dependent dispatch.
     *
     * Preserve real admission and visibility while replacing only the value adapter with non-wire output.
     *
     * @returns The test effect, run by the Effect test runner.
     */
    () => {
        const { platform, services } = testServices();
        return Effect.scoped(
            Effect.gen(
                /**
                 * Require invalid-projection instead of releasing NaN from an otherwise admitted module.
                 *
                 * Registration succeeds; output validation, not input validation, must reject this adapter.
                 */ function* () {
                    const registry = yield* DeclarativeRegistry;
                    const registration = yield* registry.register(JSON.stringify(fixture()));
                    expect(yield* reason(registration.project)).toBe('invalid-projection');
                    expect(yield* reason(registration.invoke('open'))).toBe('invalid-projection');
                }
            )
        ).pipe(
            Effect.provide(
                declarativeRegistry([renderer]).pipe(
                    Layer.provide(
                        Layer.merge(
                            services,
                            Layer.succeed(UiPlatform, {
                                ...platform,
                                /**
                                 * Inject a non-wire scalar without changing admission or visibility.
                                 *
                                 * @returns An effect yielding NaN.
                                 */
                                value: () => Effect.succeed(NaN),
                            })
                        )
                    )
                )
            ),
            Effect.provideService(Caller, caller)
        );
    }
);

it.effect(
    'rechecks admission after an asynchronous projection read before releasing fields',
    /**
     * Prove admission revoked during field acquisition is checked again before data release.
     *
     * The field adapter shares the policy state with the registry, placing revocation inside the read rather than
     * before it.
     *
     * @returns The test effect, run by the Effect test runner.
     */
    () => {
        const { platform, services, state } = testServices();
        return Effect.scoped(
            Effect.gen(
                /**
                 * Trigger revocation inside the platform value read and require the final admission barrier to deny.
                 *
                 * Initial admission succeeds, so only the post-read check can enforce this refusal.
                 */ function* () {
                    const registry = yield* DeclarativeRegistry;
                    const registration = yield* registry.register(JSON.stringify(fixture()));
                    expect(yield* reason(registration.project)).toBe('denied');
                }
            )
        ).pipe(
            Effect.provide(
                declarativeRegistry([renderer]).pipe(
                    Layer.provide(
                        Layer.merge(
                            services,
                            Layer.succeed(UiPlatform, {
                                ...platform,
                                /**
                                 * Simulate an adapter whose field acquisition races with admission revocation.
                                 *
                                 * @returns An effect that revokes admission and then yields 37.
                                 */
                                value: () =>
                                    Effect.sync(
                                        /**
                                         * Revoke admission before returning an otherwise valid field value.
                                         *
                                         * @returns The valid field value 37.
                                         */
                                        () => {
                                            state.admitted = false;
                                            return 37;
                                        }
                                    ),
                            })
                        )
                    )
                )
            ),
            Effect.provideService(Caller, caller)
        );
    }
);

it.effect(
    'mounts only fresh caller-masked capabilities and releases the scoped screen context',
    /**
     * Verify mount hands off lazy viewer-sensitive reads and scope-owned cleanup, not a projection snapshot.
     *
     * Both viewers share tenant/session; changing subject must affect masking but not mount ownership.
     *
     * @returns The test effect, run by the Effect test runner.
     */
    () => {
        const { platform, services, state } = testServices();
        const viewer = Schema.decodeUnknownSync(CallerIdentity)({
            ...caller,
            subject: '00000000-0000-4000-8000-000000000005',
        });
        const layer = declarativeRegistry([renderer]).pipe(
            Layer.provide(
                Layer.merge(
                    services,
                    Layer.succeed(UiPlatform, {
                        ...platform,
                        /**
                         * Derive the scalar from the operation's subject rather than the mounting caller.
                         *
                         * @returns An effect yielding 37 for the mounting subject and 5 for any other.
                         */
                        value: () =>
                            Effect.gen(
                                /** Distinguish same-session viewers through their current Caller service. */ function* () {
                                    const current = yield* Caller;
                                    return current.subject === caller.subject ? 37 : 5;
                                }
                            ),
                    })
                )
            )
        );
        /** Screen capability shape that the registry hands to the screen context on mount. */
        type Screen = Parameters<Context.Tag.Service<UiScreenContext>['mount']>[0];
        return Effect.scoped(
            Effect.gen(
                /**
                 * Capture mounted capabilities and exercise fresh masking, revocation and finalizer cleanup.
                 *
                 * The adapter stub models identity-bound disposal so an old screen cannot clear a newer one.
                 */ function* () {
                    const active = yield* Ref.make(Option.none<Screen>());
                    const screens = UiScreenContext.of({
                        /**
                         * Retain the capability only for the supplied mount scope.
                         *
                         * @param screen - Screen capability handed over by the registry.
                         * @returns A scoped effect that stores the capability and clears it on release.
                         */
                        mount: (screen) =>
                            Effect.acquireRelease(
                                Ref.set(active, Option.some(screen)),
                                /**
                                 * Dispose only this mount, leaving a replacement untouched.
                                 *
                                 * @returns An effect that removes this mount from the active slot.
                                 */
                                () =>
                                    Ref.update(
                                        active,
                                        /**
                                         * Preserve the currently active screen unless this scope owns it.
                                         *
                                         * @param current - Screen currently held in the active slot.
                                         * @returns The current screen, or none when it is the one being released.
                                         */
                                        (current) => Option.filter(current, differentFrom(screen))
                                    )
                            ),
                    });
                    const registry = yield* DeclarativeRegistry;
                    const registration = yield* registry.register(JSON.stringify(fixture()));
                    const scope = yield* Scope.make();
                    yield* registration.mount.pipe(
                        Effect.provideService(UiScreenContext, screens),
                        Effect.provideService(Scope.Scope, scope)
                    );
                    const mounted = yield* Ref.get(active);
                    expect(Option.isSome(mounted)).toBe(true);
                    if (Option.isNone(mounted)) return;
                    expect(
                        (yield* mounted.value.read).nodes.map(
                            /**
                             * Confirm mounted reads retain registry masking and traversal order.
                             *
                             * @param node - Projected node.
                             * @returns Its id.
                             */
                            (node) => node.id
                        )
                    ).toEqual(['screen', 'summary', 'open']);
                    const viewerProjection = yield* mounted.value.read.pipe(Effect.provideService(Caller, viewer));
                    expect(
                        viewerProjection.nodes.find(
                            /**
                             * Compare the alternate subject's masked field.
                             *
                             * @param node - Projected node under inspection.
                             * @returns Whether the node is the summary field.
                             */
                            (node) => node.id === 'summary'
                        )?.value
                    ).toBe(5);
                    expect(
                        (yield* mounted.value.read).nodes.find(
                            /**
                             * Confirm alternate reads did not replace owner masking with cached data.
                             *
                             * @param node - Projected node under inspection.
                             * @returns Whether the node is the summary field.
                             */
                            (node) => node.id === 'summary'
                        )?.value
                    ).toBe(37);
                    yield* mounted.value.invoke('open');
                    expect(state.calls).toBe(1);
                    state.online = false;
                    expect(yield* mounted.value.read).toMatchObject({ state: 'offline', nodes: [] });
                    expect(yield* reason(mounted.value.invoke('open'))).toBe('offline');
                    state.online = true;
                    expect(yield* reason(mounted.value.read.pipe(Effect.provideService(Caller, otherCaller)))).toBe(
                        'denied'
                    );
                    state.admitted = false;
                    expect(yield* reason(mounted.value.read)).toBe('denied');
                    expect(yield* reason(mounted.value.invoke('open'))).toBe('denied');
                    expect(state.calls).toBe(1);
                    yield* Scope.close(scope, Exit.void);
                    expect(Option.isNone(yield* Ref.get(active))).toBe(true);
                }
            )
        ).pipe(Effect.provide(layer), Effect.provideService(Caller, caller));
    }
);

it.effect(
    'correlates projection, action and screen mount through the existing Effect tracer',
    /**
     * Verify module operations join the caller's trace while preserving distinct operation span names.
     *
     * Observe spans at actual platform ports instead of inferring tracing from successful registry operations.
     *
     * @returns The test effect, run by the Effect test runner.
     */
    () => {
        const { platform, services } = testServices();
        const captured: Array<{ readonly name: string; readonly trace: string }> = [];
        const capture = Effect.orDie(Effect.currentSpan).pipe(
            Effect.flatMap(
                /**
                 * Capture only the current span's public identity, not module payloads.
                 *
                 * @param span - Span active when the adapter runs.
                 * @returns An effect that appends the span name and trace id to the captured list.
                 */
                (span) =>
                    Effect.sync(
                        /** Record deterministic trace evidence at platform/screen adapter execution points. */ () => {
                            captured.push({ name: span.name, trace: span.traceId });
                        }
                    )
            )
        );
        return Effect.scoped(
            Effect.gen(
                /**
                 * Compare observed adapter spans with the parent trace across mount and invocation.
                 *
                 * Invocation projects again, so the expected order includes two distinct project observations.
                 */ function* () {
                    const parent = yield* Effect.orDie(Effect.currentSpan);
                    const registry = yield* DeclarativeRegistry;
                    const registration = yield* registry.register(JSON.stringify(fixture()));
                    yield* registration.mount;
                    yield* registration.invoke('open');
                    expect(
                        captured.map(
                            /**
                             * Assert operation nesting through the adapter observation order.
                             *
                             * @param span - Captured span record.
                             * @returns Its operation name.
                             */
                            (span) => span.name
                        )
                    ).toEqual(['ui.module.project', 'ui.module.mount', 'ui.module.project', 'ui.module.invoke']);
                    expect(
                        captured.every(
                            /**
                             * Require propagation of the existing parent trace, not fresh isolated traces.
                             *
                             * @param span - Captured span record.
                             * @returns Whether the span belongs to the parent trace.
                             */
                            (span) => span.trace === parent.traceId
                        )
                    ).toBe(true);
                }
            )
        ).pipe(
            Effect.provide(
                declarativeRegistry([renderer]).pipe(
                    Layer.provide(
                        Layer.merge(
                            services,
                            Layer.succeed(UiPlatform, {
                                ...platform,
                                /**
                                 * Observe projection tracing without changing valid field output.
                                 *
                                 * @returns An effect that records the span and yields 37.
                                 */
                                value: () => capture.pipe(Effect.as(37)),
                                /**
                                 * Observe the actual dispatch span.
                                 *
                                 * @returns An effect that records the dispatch span.
                                 */
                                invoke: () => capture,
                            })
                        )
                    )
                )
            ),
            Effect.provideService(UiScreenContext, {
                /**
                 * Observe the handoff span without installing unrelated screen state.
                 *
                 * @returns An effect that records the mount span.
                 */
                mount: () => capture,
            }),
            Effect.provideService(Caller, caller),
            Effect.withSpan('test.execution')
        );
    }
);

/**
 * JSON-shaped wire candidate. Optional pre-encoding properties disappear in JSON.stringify; production boundary types
 * still accept only JSON text and decode every value.
 */
type Json = UiValue | ReadonlyArray<Json> | { readonly [key: string]: Json | undefined };
const invalid: ReadonlyArray<{
    readonly name: string;
    /** Produce one deliberately invalid wire candidate without mutating the valid baseline. */
    readonly edit: (definition: UiModuleDefinition) => Json;
    readonly reason: UiModuleFailure['reason'];
}> = [
    {
        name: 'non-view root',
        /**
         * Keep a rooted tree but refuse to use a layout as a top-level view.
         *
         * @param d - Valid screen definition.
         * @returns A layout in the root slot.
         */
        edit: (d) => ({ ...d, nodes: [sampleNode('screen', 'layout')] }),
        reason: 'invalid-definition',
    },
    {
        name: 'action binding attached to a view',
        /**
         * Ensure that the registry only accepts bindings on controls.
         *
         * @param d - Valid screen definition.
         * @returns A view carrying a valid action in an invalid position.
         */
        edit: (d) => ({ ...d, nodes: [{ ...sampleNode('screen', 'view'), binding }] }),
        reason: 'invalid-definition',
    },
    {
        name: 'unknown component',
        /**
         * Select an uninstalled adapter while preserving the valid tree and config.
         *
         * @param d - Valid baseline definition to copy.
         * @returns A wire candidate that differs from the baseline only in the tested invariant.
         */
        edit: (d) => ({
            ...d,
            nodes: d.nodes.map(
                /**
                 * Replace each component identity with an unavailable catalog entry.
                 *
                 * @param n - Baseline node to copy.
                 * @returns The node pointing at an uninstalled component.
                 */
                (n) => ({
                    ...n,
                    component: { id: 'unknown.html', version: '1.0.0' },
                })
            ),
        }),
        reason: 'unknown-component',
    },
    {
        name: 'wrong component version',
        /**
         * Distinguish a known component id from an approved exact version.
         *
         * @param d - Valid baseline definition to copy.
         * @returns A wire candidate that differs from the baseline only in the tested invariant.
         */
        edit: (d) => ({
            ...d,
            nodes: d.nodes.map(
                /**
                 * Keep the id but request an uninstalled implementation version.
                 *
                 * @param n - Baseline node to copy.
                 * @returns The node with its component version set to 2.0.0.
                 */
                (n) => ({
                    ...n,
                    component: { ...n.component, version: '2.0.0' },
                })
            ),
        }),
        reason: 'unknown-component',
    },
    {
        name: 'unbound interaction',
        /**
         * Leave an interactive node with no canonical action binding.
         *
         * @param d - Valid baseline definition to copy.
         * @returns A wire candidate that differs from the baseline only in the tested invariant.
         */
        edit: (d) => ({
            ...d,
            nodes: d.nodes.map(
                /**
                 * Strip bindings without changing node kinds or tree edges.
                 *
                 * @param entry - Baseline node to copy.
                 * @param entry.binding - Action binding, dropped from the copy.
                 * @returns The node without a binding.
                 */
                ({ binding: _binding, ...n }) => n
            ),
        }),
        reason: 'unbound-action',
    },
    {
        name: 'unknown action',
        /**
         * Point existing controls at an inventory-absent action id.
         *
         * @param d - Valid baseline definition to copy.
         * @returns A wire candidate that differs from the baseline only in the tested invariant.
         */
        edit: (d) => ({
            ...d,
            nodes: d.nodes.map(
                /**
                 * Corrupt only bound controls, preserving noninteractive node structure.
                 *
                 * @param n - Baseline node to copy.
                 * @returns The node with an unknown action id when it is bound, otherwise unchanged.
                 */
                (n) => (n.binding ? { ...n, binding: { ...n.binding, action: 'sample.unknown' } } : n)
            ),
        }),
        reason: 'unknown-action',
    },
    {
        name: 'wrong action version',
        /**
         * Request an unavailable version of an otherwise known action.
         *
         * @param d - Valid baseline definition to copy.
         * @returns A wire candidate that differs from the baseline only in the tested invariant.
         */
        edit: (d) => ({
            ...d,
            nodes: d.nodes.map(
                /**
                 * Change only control binding versions so input and id remain valid.
                 *
                 * @param n - Baseline node to copy.
                 * @returns The node with action version 2 when it is bound, otherwise unchanged.
                 */
                (n) => (n.binding ? { ...n, binding: { ...n.binding, version: 2 } } : n)
            ),
        }),
        reason: 'unknown-action',
    },
    {
        name: 'bad action input',
        /**
         * Supply wire-valid input that the canonical action's schema refuses.
         *
         * @param d - Valid baseline definition to copy.
         * @returns A wire candidate that differs from the baseline only in the tested invariant.
         */
        edit: (d) => ({
            ...d,
            nodes: d.nodes.map(
                /**
                 * Target input validation without changing action identity or version.
                 *
                 * @param n - Baseline node to copy.
                 * @returns The node with a refused input target when it is bound, otherwise unchanged.
                 */
                (n) => (n.binding ? { ...n, binding: { ...n.binding, input: { target: 'secret' } } } : n)
            ),
        }),
        reason: 'invalid-config',
    },
    {
        name: 'duplicate node',
        /**
         * Reuse the root identifier to expose map overwrite ambiguity.
         *
         * @param d - Valid baseline definition to copy.
         * @returns A wire candidate that differs from the baseline only in the tested invariant.
         */
        edit: (d) => ({ ...d, nodes: [...d.nodes, sampleNode('screen', 'view')] }),
        reason: 'invalid-definition',
    },
    {
        name: 'unreachable node',
        /**
         * Add a valid node outside the rooted tree.
         *
         * @param d - Valid baseline definition to copy.
         * @returns A wire candidate that differs from the baseline only in the tested invariant.
         */
        edit: (d) => ({ ...d, nodes: [...d.nodes, sampleNode('orphan', 'text')] }),
        reason: 'invalid-definition',
    },
    {
        name: 'tree cycle',
        /**
         * Introduce a root self-edge without relying on missing references.
         *
         * @param d - Valid baseline definition to copy.
         * @returns A wire candidate that differs from the baseline only in the tested invariant.
         */
        edit: (d) => ({
            ...d,
            nodes: d.nodes.map(
                /**
                 * Make the root its own child to test cycle rejection.
                 *
                 * @param n - Baseline node to copy.
                 * @returns The root listing itself as its child, other nodes unchanged.
                 */
                (n) => (n.id === 'screen' ? { ...n, children: ['screen'] } : n)
            ),
        }),
        reason: 'invalid-definition',
    },
    {
        name: 'missing default',
        /**
         * Remove every owned default while retaining message references.
         *
         * @param d - Valid baseline definition to copy.
         * @returns A wire candidate that differs from the baseline only in the tested invariant.
         */
        edit: (d) => ({ ...d, messages: {} }),
        reason: 'invalid-definition',
    },
    {
        name: 'foreign message namespace',
        /**
         * Add an unused but foreign-owned message key to test namespace enforcement.
         *
         * @param d - Valid baseline definition to copy.
         * @returns A wire candidate that differs from the baseline only in the tested invariant.
         */
        edit: (d) => ({ ...d, messages: { ...d.messages, 'other.title': 'Wrong owner' } }),
        reason: 'invalid-definition',
    },
    {
        name: 'invalid component config',
        /**
         * Use scalar wire-valid config that the installed adapter does not accept.
         *
         * @param d - Valid baseline definition to copy.
         * @returns A wire candidate that differs from the baseline only in the tested invariant.
         */
        edit: (d) => ({
            ...d,
            nodes: d.nodes.map(
                /**
                 * Violate the empty adapter schema without introducing non-JSON data.
                 *
                 * @param n - Baseline node to copy.
                 * @returns The node with a non-empty config.
                 */
                (n) => ({
                    ...n,
                    config: { hidden: true },
                })
            ),
        }),
        reason: 'invalid-config',
    },
    {
        name: 'executable handler field',
        /**
         * Add a forbidden executable-shaped property outside the closed definition schema.
         *
         * @param d - Valid baseline definition to copy.
         * @returns A wire candidate that differs from the baseline only in the tested invariant.
         */
        edit: (d) => ({
            ...d,
            onPress: 'run()',
        }),
        reason: 'invalid-definition',
    },
    {
        name: 'executable string',
        /**
         * Put code-shaped text into an otherwise owned message to test safe-text validation.
         *
         * @param d - Valid baseline definition to copy.
         * @returns A wire candidate that differs from the baseline only in the tested invariant.
         */
        edit: (d) => ({ ...d, messages: { ...d.messages, 'sample.open': 'eval(secret)' } }),
        reason: 'invalid-definition',
    },
    {
        name: 'raw import',
        /**
         * Attempt to supply module loading instructions through an excess definition property.
         *
         * @param d - Valid baseline definition to copy.
         * @returns A wire candidate that differs from the baseline only in the tested invariant.
         */
        edit: (d) => ({
            ...d,
            imports: ['react-native'],
        }),
        reason: 'invalid-definition',
    },
    {
        name: 'invalid config scalar',
        /**
         * Violate the flat scalar config grammar before adapter-specific validation.
         *
         * @param d - Valid baseline definition to copy.
         * @returns A wire candidate that differs from the baseline only in the tested invariant.
         */
        edit: (d) => ({
            ...d,
            nodes: d.nodes.map(
                /**
                 * Introduce nested data forbidden by the portable config schema.
                 *
                 * @param n - Baseline node to copy.
                 * @returns The node with a nested config value.
                 */
                (n) => ({
                    ...n,
                    config: { nested: { js: 'secret' } },
                })
            ),
        }),
        reason: 'invalid-definition',
    },
    {
        name: 'invalid module version',
        /**
         * Supply a range where the wire contract requires an exact version.
         *
         * @param d - Valid baseline definition to copy.
         * @returns A wire candidate that differs from the baseline only in the tested invariant.
         */
        edit: (d) => ({
            ...d,
            version: '^1.0.0',
        }),
        reason: 'invalid-definition',
    },
    {
        name: 'field without source',
        /**
         * Keep field node kinds but remove their platform source identifiers.
         *
         * @param d - Valid baseline definition to copy.
         * @returns A wire candidate that differs from the baseline only in the tested invariant.
         */
        edit: (d) => ({
            ...d,
            nodes: d.nodes.map(
                /**
                 * Strip source references without changing non-field properties.
                 *
                 * @param entry - Baseline node to copy.
                 * @param entry.field - Field source id, dropped from the copy.
                 * @returns The node without a field source.
                 */
                ({ field: _field, ...n }) => n
            ),
        }),
        reason: 'invalid-definition',
    },
    {
        name: 'interactive parent',
        /**
         * Keep a reachable tree but make an action own a child, violating container-only parenting.
         *
         * @param d - Valid baseline definition to copy.
         * @returns A wire candidate that differs from the baseline only in the tested invariant.
         */
        edit: (d) => ({
            ...d,
            nodes: d.nodes.map(
                /**
                 * Reparent the private leaf under the action while removing its root edge.
                 *
                 * @param n - Baseline node to copy.
                 * @returns The node with its children rewired, or unchanged when it is neither root nor action.
                 */
                (n) =>
                    n.id === 'open'
                        ? { ...n, children: ['private'] }
                        : n.id === 'screen'
                          ? { ...n, children: ['summary', 'open'] }
                          : n
            ),
        }),
        reason: 'invalid-definition',
    },
];
for (const example of invalid)
    it.effect(
        `rejects ${example.name} without publication`,
        /**
         * Check the precise rejection category and absence of partially published registry state.
         *
         * A fresh accepting platform per candidate prevents another invalid fixture from masking this rejection.
         *
         * @returns The test effect, run by the Effect test runner.
         */
        () => {
            const { layer } = testServices();
            return Effect.scoped(
                Effect.gen(
                    /**
                     * Reject the single invalid candidate under otherwise accepting platform services.
                     *
                     * Discovery remaining empty proves validation is completed before publication.
                     */ function* () {
                        const registry = yield* DeclarativeRegistry;
                        const rejected = yield* reason(registry.register(JSON.stringify(example.edit(fixture()))));
                        expect(rejected).toBe(example.reason);
                        expect(yield* registry.modules).toEqual([]);
                    }
                )
            ).pipe(Effect.provide(layer), Effect.provideService(Caller, caller));
        }
    );

it.effect(
    'rejects raw functions, malformed JSON and oversize input without leaking input',
    /**
     * Verify the text boundary refuses executable/malformed/oversize content without echoing the canary.
     *
     * All rejected texts share one registry so any partial publication remains visible to subsequent assertions.
     *
     * @returns The test effect, run by the Effect test runner.
     */
    () => {
        const { layer } = testServices();
        return Effect.scoped(
            Effect.gen(
                /**
                 * Compare failure serialization and registry emptiness for rejected raw input strings.
                 *
                 * Inspect failures as data so accidental inclusion of raw input is observable.
                 */ function* () {
                    const registry = yield* DeclarativeRegistry;
                    for (const json of ['() => SECRET-CANARY', '{"function": function() {}}', 'x'.repeat(131073)]) {
                        const result = yield* Effect.either(registry.register(json));
                        expect(Either.isLeft(result)).toBe(true);
                        expect(JSON.stringify(result)).not.toContain('SECRET-CANARY');
                    }
                    expect(yield* registry.modules).toEqual([]);
                }
            )
        ).pipe(Effect.provide(layer), Effect.provideService(Caller, caller));
    }
);

it.effect(
    'preserves replacements when an older scope closes and stales old handles',
    /**
     * Verify replacement ownership survives stale finalizers and subsequent invalid replacement attempts.
     *
     * Retain one registry across independently managed scopes so stale cleanup can contend with the live replacement.
     *
     * @returns The test effect, run by the Effect test runner.
     */
    () => {
        const { layer } = testServices();
        return Effect.scoped(
            Effect.gen(
                /**
                 * Contrast duplicate rejection, explicit replacement, old-scope cleanup and validation failure.
                 *
                 * Separate scopes expose accidental cleanup by key instead of publication token.
                 */ function* () {
                    const registry = yield* DeclarativeRegistry;
                    const oldScope = yield* Scope.make();
                    const old = yield* registry
                        .register(JSON.stringify(fixture()))
                        .pipe(Effect.provideService(Scope.Scope, oldScope));
                    expect(yield* reason(registry.register(JSON.stringify(fixture())))).toBe('duplicate');
                    const replacement = yield* registry.register(
                        JSON.stringify({ ...fixture(), version: '1.0.1' }),
                        true
                    );
                    expect(yield* reason(old.project)).toBe('stale');
                    expect(yield* reason(old.invoke('open'))).toBe('stale');
                    yield* Scope.close(oldScope, Exit.void);
                    expect(yield* registry.modules).toEqual(['sample']);
                    expect((yield* replacement.project).version).toBe('1.0.1');
                    expect(yield* reason(registry.register(JSON.stringify({ ...fixture(), messages: {} }), true))).toBe(
                        'invalid-definition'
                    );
                    expect((yield* replacement.project).version).toBe('1.0.1');
                }
            )
        ).pipe(Effect.provide(layer), Effect.provideService(Caller, caller));
    }
);

it.effect(
    'disposes once and refuses all stale operations after scope release',
    /**
     * Check repeated scope close leaves no publication and a stale projection handle.
     *
     * Keep registry services outside the closed acquisition scope to observe cleanup after its lifetime ends.
     *
     * @returns The test effect, run by the Effect test runner.
     */
    () => {
        const { layer } = testServices();
        return Effect.gen(
            /**
             * Close the same acquisition twice to establish idempotent cleanup behavior.
             *
             * Discovery and retained-handle checks cover both registry membership and capability validity.
             */ function* () {
                const registry = yield* DeclarativeRegistry;
                const scope = yield* Scope.make();
                const registration = yield* registry
                    .register(JSON.stringify(fixture()))
                    .pipe(Effect.provideService(Scope.Scope, scope));
                yield* Scope.close(scope, Exit.void);
                yield* Scope.close(scope, Exit.void);
                expect(yield* registry.modules).toEqual([]);
                expect(yield* reason(registration.project)).toBe('stale');
            }
        ).pipe(Effect.provide(layer), Effect.provideService(Caller, caller));
    }
);

it.effect(
    'does not leak a registration acquired in an already closed scope',
    /**
     * Check immediate finalization when acquisition is provided an already closed lifetime.
     *
     * The registry remains live while only registration ownership is closed, exposing a leaked publication.
     *
     * @returns The test effect, run by the Effect test runner.
     */
    () => {
        const { layer } = testServices();
        return Effect.gen(
            /**
             * Acquire after close and require no live registry entry or usable retained handle.
             *
             * A closed scope is not a reason to leave a just-published entry without a finalizer.
             */ function* () {
                const registry = yield* DeclarativeRegistry;
                const scope = yield* Scope.make();
                yield* Scope.close(scope, Exit.void);
                const registration = yield* registry
                    .register(JSON.stringify(fixture()))
                    .pipe(Effect.provideService(Scope.Scope, scope));
                expect(yield* registry.modules).toEqual([]);
                expect(yield* reason(registration.project)).toBe('stale');
            }
        ).pipe(Effect.provide(layer), Effect.provideService(Caller, caller));
    }
);

it.effect(
    'rejects ambiguous approved catalogs instead of choosing the first renderer',
    /**
     * Require deterministic catalog identity rather than order-dependent adapter selection.
     *
     * Repeating the same renderer object tests identity ambiguity, not incompatibility between two implementations.
     *
     * @returns The test effect, run by the Effect test runner.
     */
    () => {
        const { services } = testServices();
        return Effect.scoped(
            Effect.gen(
                /**
                 * Reject duplicated installed identity/version pairs before any module is published.
                 *
                 * A valid definition isolates the catalog ambiguity from wire validation.
                 */ function* () {
                    const registry = yield* DeclarativeRegistry;
                    expect(yield* reason(registry.register(JSON.stringify(fixture())))).toBe('invalid-config');
                    expect(yield* registry.modules).toEqual([]);
                }
            )
        ).pipe(
            Effect.provide(declarativeRegistry([renderer, renderer]).pipe(Layer.provide(services))),
            Effect.provideService(Caller, caller)
        );
    }
);

it.effect(
    'supports namespaced slots and canonical menu actions without hidden descendants',
    /**
     * Positive control for slot traversal, terminology override and menu dispatch through canonical bindings.
     *
     * The custom tree uses only reachable nodes so container/menu validation is the behavior under test.
     *
     * @returns The test effect, run by the Effect test runner.
     */
    () => {
        const { layer } = testServices();
        const definition = fixture();
        const slot = sampleNode('tools', 'slot', ['open']);
        return Effect.scoped(
            Effect.gen(
                /**
                 * Publish the slot/menu tree and compare projected order, localized label and action metadata.
                 *
                 * Terminology may customize unprotected labels without changing the canonical action.
                 */ function* () {
                    const registry = yield* DeclarativeRegistry;
                    const registration = yield* registry.register(
                        JSON.stringify({
                            ...definition,
                            messages: { ...definition.messages, 'sample.tools': 'Tools' },
                            nodes: [
                                sampleNode('screen', 'view', ['tools']),
                                slot,
                                { ...sampleNode('open', 'menu'), terminology: 'sample.summary' },
                            ],
                        })
                    );
                    const projection = yield* registration.project;
                    expect(
                        projection.nodes.map(
                            /**
                             * Pin the visible root-to-slot-to-menu traversal.
                             *
                             * @param entry - Projected node.
                             * @returns Its kind.
                             */
                            (entry) => entry.kind
                        )
                    ).toEqual(['view', 'slot', 'menu']);
                    expect(projection.nodes[2]).toMatchObject({
                        label: 'Total',
                        terminology: 'sample.summary',
                        action: { id: 'sample.open', version: 1 },
                    });
                    yield* registration.invoke('open');
                }
            )
        ).pipe(Effect.provide(layer), Effect.provideService(Caller, caller));
    }
);

for (const corrupt of [false, true])
    it.effect(
        `protects canonical labels, ancestry and every replacement of protected modules (adapter mutation: ${corrupt})`,
        /**
         * Verify protected content keeps canonical labels and refuses replacement or viewer suppression.
         *
         * Remove the normally hidden canary so the baseline protected module is fully visible.
         *
         * @returns The test effect, run by the Effect test runner.
         */
        () => {
            const { platform, state, services } = testServices();
            let published = false;
            const layer = declarativeRegistry([renderer]).pipe(
                Layer.provide(
                    Layer.merge(
                        services,
                        Layer.succeed(UiPlatform, {
                            ...platform,
                            /**
                             * Attempt to erase protection only after the original publication has been admitted.
                             *
                             * @param candidate - Definition the platform is asked to admit.
                             * @returns An effect that may clear protection flags and then succeeds.
                             */
                            admit: (candidate) =>
                                Effect.sync(
                                    /**
                                     * Model a projection-time adapter write, not an author-supplied definition.
                                     *
                                     * Leave initial admission intact; only later hidden projections attempt to erase
                                     * the protection floor.
                                     */ () => {
                                        if (corrupt && published && !state.visible)
                                            for (const entry of candidate.nodes)
                                                Object.assign(entry, { protected: false });
                                    }
                                ),
                            /**
                             * Keep the root visible so suppression specifically targets the protected descendant.
                             *
                             * @param _module - Module id, unused by this policy.
                             * @param entry - Node whose visibility is decided.
                             * @returns An effect yielding true for the root view or while visibility is on.
                             */
                            visible: (_module, entry) => Effect.succeed(entry.kind === 'view' || state.visible),
                        })
                    )
                )
            );
            const definition = {
                ...fixture(),
                nodes: fixture()
                    .nodes.filter(
                        /**
                         * Exclude the fixture's intentionally masked node from the protected baseline.
                         *
                         * @param n - Fixture node.
                         * @returns Whether the node is kept.
                         */
                        (n) => n.id !== 'private'
                    )
                    .map(
                        /**
                         * Protect the action while attempting an otherwise permitted terminology override.
                         *
                         * @param n - Baseline node to copy.
                         * @returns The node with protection on the action, the canary edge removed and terminology set.
                         */
                        (n) => ({
                            ...n,
                            protected: n.id === 'open',
                            children: n.children.filter(
                                /**
                                 * Remove the deleted canary edge so the baseline stays a complete tree.
                                 *
                                 * @param id - Child node id.
                                 * @returns Whether the edge is kept.
                                 */
                                (id) => id !== 'private'
                            ),
                            terminology: 'sample.summary',
                        })
                    ),
            };
            return Effect.scoped(
                Effect.gen(
                    /**
                     * Assert canonical wording and reject both replacement shapes before testing visibility denial.
                     *
                     * Replacing with an unprotected definition must not erase an existing module's protection.
                     */ function* () {
                        const registry = yield* DeclarativeRegistry;
                        const registration = yield* registry.register(JSON.stringify(definition));
                        published = true;
                        expect(
                            (yield* registration.project).nodes.find(
                                /**
                                 * Compare the protected action label rather than the unprotected field label.
                                 *
                                 * @param n - Projected node under inspection.
                                 * @returns Whether the node is the open control.
                                 */
                                (n) => n.id === 'open'
                            )?.label
                        ).toBe('Open summary');
                        state.visible = false;
                        expect(yield* reason(registration.project)).toBe('protected-node');
                        for (const candidate of [fixture(), { ...definition, version: '2.0.0' }])
                            expect(yield* reason(registry.register(JSON.stringify(candidate), true))).toBe(
                                'protected-node'
                            );
                        state.visible = false;
                        expect(yield* reason(registration.project)).toBe('protected-node');
                    }
                )
            ).pipe(Effect.provide(layer), Effect.provideService(Caller, caller), Effect.provide(services));
        }
    );

for (const port of ['visible', 'checkInput', 'invoke'] as const)
    it.effect(
        `retains canonical projection and dispatch after ${port} adapter writes`,
        /**
         * Exercise nested adapter aliases and retained references through public lazy registry operations.
         *
         * Separate retained arguments from dispatch observations so corruption cannot rewrite the test's expected
         * history.
         *
         * @returns The test effect, run by the Effect test runner.
         */
        () => {
            const { platform, services, state } = testServices();
            let published = false;
            const retained: Array<UiActionBinding> = [];
            const dispatched: Array<UiActionBinding> = [];
            /**
             * Rewrite identity, version and flat input without bypassing the readonly contract with casts.
             *
             * Change nested input as well as top-level identity to detect shallow-copy isolation independently.
             *
             * @param entry - Binding to mutate in place.
             */
            const corruptBinding = (entry: UiActionBinding) => {
                Object.assign(entry, { action: 'sample.changed', version: 9 });
                Object.assign(entry.input, { target: 'changed' });
            };
            const layer = declarativeRegistry([renderer]).pipe(
                Layer.provide(
                    Layer.merge(
                        services,
                        Layer.succeed(UiPlatform, {
                            ...platform,
                            /**
                             * Attempt to alter visible structure and retain nested bindings for later writes.
                             *
                             * @param module - Module id passed to the real policy.
                             * @param entry - Node view handed to the port, which may be mutated.
                             * @returns An effect yielding the real visibility decision.
                             */
                            visible: (module, entry) =>
                                Effect.gen(
                                    /**
                                     * Preserve the viewer decision while corrupting only callback data.
                                     *
                                     * Capture the real visibility result before mutating the disposable view supplied
                                     * to this port.
                                     */ function* () {
                                        const visible = yield* platform.visible(module, entry);
                                        if (port === 'visible') {
                                            if (entry.binding !== undefined) {
                                                retained.push(entry.binding);
                                                corruptBinding(entry.binding);
                                            }
                                            Object.assign(entry, { label: 'sample.summary' });
                                            Object.assign(entry.children, { length: 0 });
                                            Object.assign(entry.component, { id: 'changed.content', version: '9.0.0' });
                                            Object.assign(entry.config, { changed: true });
                                        }
                                        return visible;
                                    }
                                ),
                            /**
                             * Validate the real input first, then simulate a corrupting schema adapter.
                             *
                             * @param entry - Binding handed to the port, which may be mutated.
                             * @returns An effect that validates the input and may corrupt the binding afterwards.
                             */
                            checkInput: (entry) =>
                                Effect.gen(
                                    /**
                                     * Registration remains an unchanged control; later validation cannot rebind
                                     * dispatch.
                                     *
                                     * Genuine schema validation must succeed first, otherwise refusal could hide alias
                                     * corruption.
                                     */ function* () {
                                        yield* platform.checkInput(entry);
                                        if (port === 'checkInput' && published) {
                                            retained.push(entry);
                                            corruptBinding(entry);
                                        }
                                    }
                                ),
                            /**
                             * Record the actual dispatch before attempting to corrupt a later invocation.
                             *
                             * @param entry - Binding handed to the port, which may be mutated.
                             * @returns An effect that dispatches, records a copy and may corrupt the binding afterwards.
                             */
                            invoke: (entry) =>
                                Effect.gen(
                                    /**
                                     * Snapshot observable dispatch independently before retaining the adapter argument.
                                     *
                                     * Preserve a detached pre-mutation observation so a later retained-reference write
                                     * cannot falsify history.
                                     */ function* () {
                                        yield* platform.invoke(entry);
                                        dispatched.push({ ...entry, input: { ...entry.input } });
                                        if (port === 'invoke') {
                                            retained.push(entry);
                                            corruptBinding(entry);
                                        }
                                    }
                                ),
                        })
                    )
                )
            );
            return Effect.scoped(
                Effect.gen(
                    /**
                     * Compare two projections and dispatches, then revoke the live inventory.
                     *
                     * Distinct canonical component, labels and version make substituted values observable.
                     */ function* () {
                        const registry = yield* DeclarativeRegistry;
                        const registration = yield* registry.register(JSON.stringify(fixture()));
                        published = true;
                        for (let read = 0; read < 2; read += 1) {
                            for (const entry of retained) corruptBinding(entry);
                            const projection = yield* registration.project;
                            expect(
                                projection.nodes.map(
                                    /**
                                     * Preserve traversal and masking after callback writes.
                                     *
                                     * @param entry - Projected node.
                                     * @returns Its id.
                                     */
                                    (entry) => entry.id
                                )
                            ).toEqual(['screen', 'summary', 'open']);
                            expect(projection.nodes[0]).toMatchObject({
                                label: 'Module summary',
                                children: ['summary', 'open'],
                                component: { id: 'approved.content', version: '1.0.0' },
                            });
                            expect(projection.nodes[0]?.config).toEqual({});
                            expect(projection.nodes[2]).toMatchObject({
                                label: 'Open summary',
                                action: { id: 'sample.open', version: 1 },
                            });
                            yield* registration.invoke('open');
                        }
                        expect(dispatched).toEqual([binding, binding]);
                        state.allowed = false;
                        expect(yield* reason(registration.invoke('open'))).toBe('unknown-action');
                        expect(state.calls).toBe(2);
                    }
                )
            ).pipe(Effect.provide(layer), Effect.provideService(Caller, caller));
        }
    );

it.effect(
    'denies author-hidden protected ancestors before publication',
    /**
     * Reject a definition that could hide protected content by suppressing its ancestor.
     *
     * Use an accepting platform so rejection is attributable to the author definition's protection hierarchy.
     *
     * @returns The test effect, run by the Effect test runner.
     */
    () => {
        const { layer } = testServices();
        const definition = fixture();
        return Effect.scoped(
            Effect.gen(
                /**
                 * Hide the root while protecting its action descendant and require registration-time refusal.
                 *
                 * The ancestor, not the protected node itself, carries the author-controlled suppression.
                 */ function* () {
                    const registry = yield* DeclarativeRegistry;
                    const json = JSON.stringify({
                        ...definition,
                        nodes: definition.nodes.map(
                            /**
                             * Introduce ancestor suppression without removing the protected descendant.
                             *
                             * @param n - Baseline node to copy.
                             * @returns The node with protection on the action and projection off for the root.
                             */
                            (n) => ({
                                ...n,
                                protected: n.id === 'open',
                                project: n.id !== 'screen',
                            })
                        ),
                    });
                    expect(yield* reason(registry.register(json))).toBe('protected-node');
                }
            )
        ).pipe(Effect.provide(layer), Effect.provideService(Caller, caller));
    }
);

it.effect(
    'waits for admitted invocation before publishing a replacement',
    /**
     * Exercise the serialization boundary between an in-flight platform invocation and replacement publication.
     *
     * Retain the actual platform while injecting the dispatch barrier; a substitute registry would not prove
     * publication ordering.
     *
     * @returns The test effect, run by the Effect test runner.
     */
    () => {
        const { platform, services } = testServices();
        return Effect.scoped(
            Effect.gen(
                /**
                 * Install an invocation barrier so replacement cannot complete until dispatch settles.
                 *
                 * Deferred barriers locate the operation inside platform invocation rather than relying on timing.
                 */ function* () {
                    const started = yield* Deferred.make<void>();
                    const finish = yield* Deferred.make<void>();
                    const custom = Layer.succeed(UiPlatform, {
                        ...platform,
                        /**
                         * Signal admitted dispatch, then retain its lock until the test explicitly permits settlement.
                         *
                         * @returns An effect that signals the start and then waits for the finish barrier.
                         */
                        invoke: () =>
                            Deferred.succeed(started, undefined).pipe(Effect.zipRight(Deferred.await(finish))),
                    });
                    const result = Effect.gen(
                        /**
                         * Fork replacement during dispatch and assert pending publication followed by old-handle
                         * invalidation.
                         *
                         * Polling before release checks the lock boundary; joining afterward observes completed
                         * publication.
                         */ function* () {
                            const registry = yield* DeclarativeRegistry;
                            const first = yield* registry.register(JSON.stringify(fixture()));
                            const running = yield* Effect.fork(first.invoke('open'));
                            yield* Deferred.await(started);
                            const replacement = yield* Effect.fork(
                                registry.register(JSON.stringify({ ...fixture(), version: '1.0.1' }), true)
                            );
                            expect(Option.isNone(yield* Fiber.poll(replacement))).toBe(true);
                            yield* Deferred.succeed(finish, undefined);
                            yield* Fiber.join(running);
                            yield* Fiber.join(replacement);
                            expect(yield* reason(first.project)).toBe('stale');
                        }
                    );
                    yield* result.pipe(
                        Effect.provide(
                            declarativeRegistry([renderer]).pipe(Layer.provide(Layer.merge(services, custom)))
                        )
                    );
                }
            )
        ).pipe(Effect.provideService(Caller, caller));
    }
);

it(
    'keeps concrete input/output/error/environment types with negative assignability fixtures',
    /**
     * Pin public Effect channels and reject executable config, version ranges and erased failure/environment types.
     *
     * Positive equalities prevent widening; negative controls ensure the API has not collapsed to permissive types.
     */ () => {
        /** Signature of the registry's register operation, pinned by the assertions below. */
        type Register = Context.Tag.Service<DeclarativeRegistry>['register'];
        expectTypeOf<Parameters<Register>>().toEqualTypeOf<[json: string, replace?: boolean | undefined]>();
        expectTypeOf<Effect.Effect.Success<ReturnType<Register>>>().toEqualTypeOf<UiRegistration>();
        expectTypeOf<Effect.Effect.Error<ReturnType<Register>>>().toEqualTypeOf<UiModuleFailure>();
        expectTypeOf<Effect.Effect.Context<ReturnType<Register>>>().toEqualTypeOf<Caller | Scope.Scope>();
        expectTypeOf<Effect.Effect.Success<ReturnType<UiRegistration['invoke']>>>().toEqualTypeOf<void>();
        expectTypeOf<Effect.Effect.Error<ReturnType<UiRegistration['invoke']>>>().toEqualTypeOf<UiModuleFailure>();
        expectTypeOf<Effect.Effect.Context<ReturnType<UiRegistration['invoke']>>>().toEqualTypeOf<Caller>();
        expectTypeOf<UiRegistration['mount']>().toEqualTypeOf<
            Effect.Effect<void, UiModuleFailure, Caller | Scope.Scope | UiScreenContext>
        >();
        expectTypeOf<Parameters<Context.Tag.Service<UiScreenContext>['mount']>[0]>().toEqualTypeOf<{
            readonly read: Effect.Effect<UiProjection, UiModuleFailure, Caller>;
            /** Expected screen capability requires the executing Caller and retains typed module failures. */
            readonly invoke: (node: string) => Effect.Effect<void, UiModuleFailure, Caller>;
        }>();
        expectTypeOf<UiRegistration['mount']>().not.toExtend<Effect.Effect<void, UiModuleFailure, Caller>>();
        expectTypeOf<UiRegistration['mount']>().not.toExtend<
            Effect.Effect<void, never, Caller | Scope.Scope | UiScreenContext>
        >();
        expectTypeOf<Context.Tag.Service<DeclarativeRegistry>['modules']>().toEqualTypeOf<
            Effect.Effect<ReadonlyArray<string>, never, Caller>
        >();
        expectTypeOf<typeof UiModuleDefinition.Type>().toEqualTypeOf<typeof UiModuleDefinition.Encoded>();
        expectTypeOf<typeof UiProjection.Type>().toEqualTypeOf<typeof UiProjection.Encoded>();
        expectTypeOf<UiActionBinding['input']>().toEqualTypeOf<UiConfig>();
        expectTypeOf<Context.Tag.Service<UiPlatform>['value']>().toEqualTypeOf<
            /** Expected platform value reads are caller-scoped and return only portable scalar values. */
            (module: string, field: string) => Effect.Effect<UiValue, UiModuleFailure, Caller>
        >();
        expectTypeOf<Context.Tag.Service<UiPlatform>['invoke']>().toEqualTypeOf<
            /** Expected platform dispatch accepts the canonical binding and preserves authorization requirements. */
            (binding: UiActionBinding) => Effect.Effect<void, UiModuleFailure, Caller>
        >();
        expectTypeOf<ReturnType<Context.Tag.Service<UiScreenContext>['mount']>>().toEqualTypeOf<
            Effect.Effect<void, UiModuleFailure, Caller | Scope.Scope>
        >();
        expectTypeOf<UiRenderer['config']>().toEqualTypeOf<Schema.Schema<UiConfig, UiConfig, never>>();
        expectTypeOf<Effect.Effect.Success<UiRegistration['project']>>().toEqualTypeOf<UiProjection>();
        expectTypeOf<Effect.Effect.Error<UiRegistration['project']>>().toEqualTypeOf<UiModuleFailure>();
        expectTypeOf<Effect.Effect.Context<UiRegistration['project']>>().toEqualTypeOf<Caller>();
        expectTypeOf<ReturnType<typeof declarativeRegistry>>().toEqualTypeOf<
            Layer.Layer<DeclarativeRegistry, never, UiPlatform | Flags | I18n | ActionInventory>
        >();
        expectTypeOf<{ action: string; version: string; input: UiConfig }>().not.toExtend<UiActionBinding>();
        expectTypeOf<{
            /** Deliberately executable type used to prove config rejects callable values. */ callback: () => void;
        }>().not.toExtend<UiConfig>();
        expectTypeOf<{ nested: { secret: string } }>().not.toExtend<UiConfig>();
        expectTypeOf<{ format: 2 }>().not.toExtend<UiModuleDefinition>();
        expectTypeOf<Effect.Effect<UiProjection, UiModuleFailure, Caller>>().not.toExtend<
            Effect.Effect<UiProjection, never, never>
        >();
        expectTypeOf<Effect.Effect<UiProjection, UiModuleFailure, Caller>>().not.toExtend<
            Effect.Effect<string, UiModuleFailure, Caller>
        >();
    }
);

it(
    'interprets exact installed components and uses injected unavailable rendering',
    /**
     * Compare installed rendering, host-owned fallbacks and the empty available projection without mounting a DOM.
     *
     * React element equality establishes interpreter selection only, not browser accessibility or focus behavior.
     */ () => {
        const projection: UiProjection = {
            format: 1,
            module: 'sample',
            version: '1.0.0',
            state: 'available',
            message: '',
            nodes: [
                {
                    id: 'screen',
                    kind: 'view',
                    component: { id: 'approved.content', version: '1.0.0' },
                    label: 'Module summary',
                    config: {},
                    children: [],
                },
            ],
        };
        const props = {
            projection,
            renderers: [renderer],
            /**
             * Supply an inert lazy capability; element construction must not need authenticated execution.
             *
             * @returns An effect that completes without side effects.
             */
            invoke: () => Effect.void,
            /**
             * Make fallback selection and message propagation observable in the returned element.
             *
             * @param message - Fallback message chosen by the interpreter.
             * @returns A status paragraph showing the message.
             */
            unavailable: (message: string) => createElement('p', { role: 'status' }, message),
        };
        expect(isValidElement(DeclarativeModule(props))).toBe(true);
        expect(
            DeclarativeModule({ ...props, projection: { ...projection, state: 'offline', message: 'Offline' } })
        ).toEqual(createElement('p', { role: 'status' }, 'Offline'));
        expect(DeclarativeModule({ ...props, renderers: [] })).toEqual(createElement('p', { role: 'status' }, ''));
        expect(DeclarativeModule({ ...props, projection: { ...projection, nodes: [] } })).toBeNull();
        const root = projection.nodes[0];
        if (root === undefined) throw new Error('Expected the screen fixture');
        const dangling = { ...projection, nodes: [{ ...root, children: ['missing'] }] };
        expect(DeclarativeModule({ ...props, projection: dangling })).toMatchObject({ props: { children: [null] } });
        const cyclic = { ...projection, message: 'Unavailable', nodes: [{ ...root, children: ['screen'] }] };
        expect(DeclarativeModule({ ...props, projection: cyclic })).toEqual(props.unavailable('Unavailable'));
    }
);

/** Upper bound on source files one audit may enter; a larger closure fails loudly instead of being truncated. */
const MAX_AUDIT_FILES = 10_000;
/** Upper bound on AST nodes scanned in one source file; a larger file fails loudly instead of being truncated. */
const MAX_AUDIT_NODES_PER_FILE = 1_000_000;

/**
 * Return the module specifier of an import or export declaration, or of an import type with a literal argument.
 *
 * Type-only edges still constrain architecture even though emit removes them.
 *
 * @param node - AST node to inspect.
 * @returns The specifier node, or undefined when the node is not such a declaration or type.
 */
const declarationSpecifier = (node: ts.Node): ts.Node | undefined => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
    return undefined;
};

/**
 * Return the first argument of a dynamic `import(...)` or `require(...)` call.
 *
 * @param node - AST node to inspect.
 * @returns The specifier argument, or undefined when the node is not such a call or has no argument.
 */
const callSpecifier = (node: ts.Node): ts.Node | undefined => {
    if (!ts.isCallExpression(node)) return undefined;
    const callee = node.expression;
    const loads = callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require');
    return loads ? node.arguments[0] : undefined;
};

/**
 * Recognize import/export declarations, import types and literal dynamic import/require calls in one file, in the
 * same pre-order a depth-first walk of the tree visits them. The walk keeps an explicit stack and fails with an Error
 * when the file holds more than {@link MAX_AUDIT_NODES_PER_FILE} nodes.
 *
 * @param source - Parsed source file to scan.
 * @returns The module specifier nodes, in source order.
 */
const moduleSpecifiers = (source: ts.SourceFile): Array<ts.Node> => {
    const specifiers: Array<ts.Node> = [];
    const pending: Array<ts.Node> = [source];
    for (let current = pending.pop(), scanned = 0; current !== undefined; current = pending.pop(), scanned += 1) {
        if (scanned >= MAX_AUDIT_NODES_PER_FILE) {
            throw new Error(`${source.fileName} has more than ${MAX_AUDIT_NODES_PER_FILE} AST nodes`);
        }
        const specifier = declarationSpecifier(current) ?? callSpecifier(current);
        if (specifier !== undefined) specifiers.push(specifier);
        const children: Array<ts.Node> = [];
        ts.forEachChild(
            current,
            /**
             * Collect one child without stopping the iteration.
             *
             * @param child - A direct child of the current node.
             */
            (child) => {
                children.push(child);
            }
        );
        pending.push(...children.reverse());
    }
    return specifiers;
};

/** One file on the active DFS path: its parsed source, its module specifiers and the next specifier to follow. */
interface AuditFrame {
    readonly file: string;
    readonly source: ts.SourceFile;
    readonly specifiers: ReadonlyArray<ts.Node>;
    next: number;
}

/**
 * Audit resolved local source edges for DFS back-edges, including type-only and dynamic literal imports. The walk
 * keeps the active path on an explicit stack and fails with an Error when it would enter more than
 * {@link MAX_AUDIT_FILES} files.
 *
 * Active-path and completed sets must remain separate: a shared dependency is not a cycle.
 *
 * @param entry - Absolute path of the first source file to visit.
 * @param read - Returns the source text of a file, so cycle fixtures can use an in-memory graph instead of disk.
 * @param resolveImport - Resolves a specifier from an importing file to an audit-owned source; undefined deliberately stops traversal at external or unresolved edges.
 * @returns The cycle failures as `file:line -> target` strings and the files visited in order.
 */
const auditSources = (
    entry: string,
    /** Read one source file's text. */ read: (file: string) => string,
    /** Resolve an import to an audited source, or undefined to stop. */ resolveImport: (
        name: string,
        from: string
    ) => string | undefined
) => {
    const active = new Set<string>();
    const done = new Set<string>();
    const visited: Array<string> = [];
    const failures: Array<string> = [];
    const frames: Array<AuditFrame> = [];
    /**
     * Enter each resolved file once while keeping the active DFS path distinct from completed files.
     *
     * Completed shared dependencies are legal; only an edge into the active path proves a cycle.
     *
     * @param file - Resolved source file to visit.
     */
    const enter = (file: string): void => {
        if (done.has(file)) return;
        if (visited.length >= MAX_AUDIT_FILES)
            throw new Error(`source audit entered more than ${MAX_AUDIT_FILES} files`);
        active.add(file);
        visited.push(file);
        const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
        frames.push({ file, source, specifiers: moduleSpecifiers(source), next: 0 });
    };
    /**
     * Follow one literal module edge and record the importing source line for active-path cycles.
     *
     * Dynamic computed specifiers cannot be resolved statically and are outside this literal-edge audit.
     *
     * @param frame - The file whose specifier is followed.
     * @param specifier - Module specifier node of an import, export, import type or call.
     */
    const edge = (frame: AuditFrame, specifier: ts.Node): void => {
        if (!ts.isStringLiteral(specifier)) return;
        const target = resolveImport(specifier.text, frame.file);
        if (target === undefined) return;
        const line = frame.source.getLineAndCharacterOfPosition(specifier.getStart(frame.source)).line + 1;
        if (active.has(target)) failures.push(`${frame.file}:${line} -> ${target}`);
        else enter(target);
    };
    enter(entry);
    for (let top = frames.at(-1); top !== undefined; top = frames.at(-1)) {
        const specifier = top.specifiers[top.next];
        if (specifier === undefined) {
            frames.pop();
            active.delete(top.file);
            done.add(top.file);
        } else {
            top.next += 1;
            edge(top, specifier);
        }
    }
    return { failures, visited };
};

it(
    'audits transitive source edges including type-only imports, aliases and reexports without cycles',
    /**
     * Check the real registry's resolved dependency closure reaches contracts but never backend runtime or extensions.
     *
     * Use the test compiler configuration so aliases and source conditions match the compilation being checked.
     */ () => {
        const root = resolve(import.meta.dirname, '../../..');
        const configPath = resolve(root, 'tests/ui-modules/tsconfig.json');
        const diagnostics: Array<ts.Diagnostic> = [];
        const config = ts.getParsedCommandLineOfConfigFile(
            configPath,
            {},
            {
                ...ts.sys,
                /**
                 * Preserve configuration failures so a broken resolver cannot masquerade as an empty successful graph.
                 *
                 * @param diagnostic - Unrecoverable configuration diagnostic from the compiler.
                 */
                onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
                    diagnostics.push(diagnostic);
                },
            }
        );
        expect(diagnostics).toEqual([]);
        expect(config).toBeDefined();
        if (config === undefined) return;
        const { failures, visited } = auditSources(
            resolve(root, 'packages/ui-modules/src/declarative-registry.ts'),
            /**
             * Inspect authored source rather than emitted JavaScript, retaining type-only dependency edges.
             *
             * @param file - Source file to read.
             * @returns Its UTF-8 text.
             */
            (file) => readFileSync(file, 'utf8'),
            /**
             * Follow compiler-resolved workspace files but stop at installed dependencies.
             *
             * Stop at installed dependencies to measure authored workspace coupling without traversing vendor
             * internals.
             *
             * @param name - Module specifier to resolve.
             * @param file - File that contains the specifier.
             * @returns The resolved workspace file, or undefined for installed or unresolved modules.
             */
            (name, file) => {
                const options = config.options;
                const target = ts.resolveModuleName(name, file, options, ts.sys).resolvedModule?.resolvedFileName;
                return target !== undefined && target.startsWith(root) && !target.includes('/node_modules/')
                    ? target
                    : undefined;
            }
        );
        expect(failures).toEqual([]);
        expect(
            visited.some(
                /**
                 * Positive traversal control: the registry must actually reach its UI contract dependency.
                 *
                 * @param file - Visited file path.
                 * @returns Whether it is the UI module contract.
                 */
                (file) => file.endsWith('/contracts/src/ui-module.ts')
            )
        ).toBe(true);
        expect(
            visited.some(
                /**
                 * Detect forbidden reverse-layer imports anywhere in the transitive closure.
                 *
                 * @param file - Visited file path.
                 * @returns Whether it lies in a runtime or extensions package.
                 */
                (file) => file.includes('/runtime/') || file.includes('/extensions/')
            )
        ).toBe(false);
    }
);

it(
    'detects aliased type-only/reexport cycles with exact source lines and accepts A -> C <- B',
    /**
     * Calibrate cycle detection across import forms and distinguish shared dependencies from active-path back-edges.
     *
     * Reuse the same graph while changing C's edge syntax, then remove its back-edge as a negative control.
     */ () => {
        const files = new Map([
            ['/a.ts', 'import type { B } from "@lane/b";\nexport type A = B;'],
            ['/b.ts', 'export type { C as B } from "./c.ts";'],
            ['/c.ts', 'export type { A as C } from "./a.ts";'],
        ]);
        const options: ts.CompilerOptions = {
            moduleResolution: ts.ModuleResolutionKind.Bundler,
            paths: { '@lane/*': ['/*.ts'] },
        };
        const host: ts.ModuleResolutionHost = {
            /**
             * Restrict compiler lookup to the in-memory fixture graph.
             *
             * @param file - Path the compiler asks about.
             * @returns Whether the in-memory graph holds that file.
             */
            fileExists: (file) => files.has(file),
            /**
             * Supply current fixture edits to compiler resolution.
             *
             * @param file - Path the compiler asks about.
             * @returns The fixture source, or undefined when absent.
             */
            readFile: (file) => files.get(file),
            /**
             * Keep fixture paths deterministic and independent of the checkout location.
             *
             * @returns The fixture root directory.
             */
            getCurrentDirectory: () => '/',
        };
        /**
         * Reaudit the edited graph with fresh traversal state after each edge mutation.
         *
         * @returns The audit result for the current fixture graph.
         */
        const run = () =>
            auditSources(
                '/a.ts',
                /**
                 * Supply the currently selected source spelling for the import-form controls.
                 *
                 * @param file - Fixture file path.
                 * @returns Its current source, or an empty string when absent.
                 */
                (file) => files.get(file) ?? '',
                /**
                 * Exercise TypeScript alias resolution rather than hand-coded fixture edge mapping.
                 *
                 * @param name - Module specifier to resolve.
                 * @param file - File that contains the specifier.
                 * @returns The resolved fixture file, or undefined when resolution fails.
                 */
                (name, file) => ts.resolveModuleName(name, file, options, host).resolvedModule?.resolvedFileName
            );
        expect(run().failures).toEqual(['/c.ts:1 -> /a.ts']);
        files.set('/c.ts', 'export type C = import("./a.ts").A;');
        expect(run().failures).toEqual(['/c.ts:1 -> /a.ts']);
        files.set('/c.ts', 'import("./a.ts");');
        expect(run().failures).toEqual(['/c.ts:1 -> /a.ts']);
        files.set('/c.ts', 'require("./a.ts");');
        expect(run().failures).toEqual(['/c.ts:1 -> /a.ts']);
        files.set('/c.ts', 'export type { C } from "./c.ts";');
        expect(run().failures).toEqual(['/c.ts:1 -> /c.ts']);
        files.set('/c.ts', 'export type C = string;');
        expect(run().failures).toEqual([]);
        expect(run().visited.sort()).toEqual(['/a.ts', '/b.ts', '/c.ts']);
        files.set('/a.ts', 'import type { C } from "./c.ts"; import type { B } from "@lane/b";');
        expect(run().failures).toEqual([]);
        expect(run().visited.sort()).toEqual(['/a.ts', '/b.ts', '/c.ts']);
    }
);
