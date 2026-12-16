/**
 * @file packages/ui-modules/src/declarative-registry.ts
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

import { Caller, type CallerIdentity } from '@eventiva/contracts/caller';
import { Flags, type Flag } from '@eventiva/contracts/flags';
import { I18n } from '@eventiva/contracts/i18n';
import { ActionInventory } from '@eventiva/contracts/inventory';
import {
    UiModuleDefinition,
    UiModuleFailure,
    UiPlatform,
    UiProjection,
    UiScreenContext,
    type UiActionBinding,
    type UiNode,
} from '@eventiva/contracts/ui-module';
import { Context, Effect, Layer, Option, Schema, type Scope } from 'effect';
import type { UiRenderer } from './DeclarativeModule.tsx';

/**
 * Foundation gate for declarative UI; it defaults off, so no admitted module projects until the platform owner enables it.
 *
 * @since 0.0.1
 * @example
 * const foundation = yield* flags.evaluate(declarativeUiFlag);
 */
export const declarativeUiFlag: Flag = {
    key: 'client.declarative-ui.enabled',
    owner: 'platform',
    description: 'Allow admitted data-only UI modules.',
    safeDefault: false,
};

/**
 * Scoped module handle whose lazy operations recheck caller admission and become stale after replacement or disposal.
 *
 * @since 0.0.1
 * @example
 * const projection = yield* registration.project.pipe(Effect.provideService(Caller, caller));
 */
export interface UiRegistration {
    readonly project: Effect.Effect<UiProjection, UiModuleFailure, Caller>;
    /** Execute a visible canonical node binding, never an action name or caller-supplied input. */
    readonly invoke: (node: string) => Effect.Effect<void, UiModuleFailure, Caller>;
    /** The target adapter mounts this within the active screen's Scope. */
    readonly mount: Effect.Effect<void, UiModuleFailure, Caller | Scope.Scope | UiScreenContext>;
}

/**
 * Host-local registry service; tenant-scoped publication does not make serialized definitions executable.
 *
 * @since 0.0.1
 * @example
 * const registration = yield* (yield* DeclarativeRegistry).register(json);
 */
export class DeclarativeRegistry extends Context.Tag('@eventiva/client/DeclarativeRegistry')<
    DeclarativeRegistry,
    {
        /** JSON text only. Replacement is explicit and never inferred from order. */
        readonly register: (
            json: string,
            replace?: boolean
        ) => Effect.Effect<UiRegistration, UiModuleFailure, Caller | Scope.Scope>;
        readonly modules: Effect.Effect<ReadonlyArray<string>, never, Caller>;
    }
>() {}

/**
 * Expose only the bounded failure reason, not serialized input or private adapter details.
 *
 * @param reason - Bounded public reason code for the refusal.
 * @returns A typed module failure carrying only that reason.
 */
const failure = (reason: UiModuleFailure['reason']) => new UiModuleFailure({ reason });
/**
 * Identify the only node kinds permitted to carry canonical action bindings.
 *
 * @param node - Definition node to classify.
 * @returns Whether the node is an `action` or `menu` control.
 */
const control = (node: UiNode): boolean => node.kind === 'action' || node.kind === 'menu';
/**
 * Detach format-1 scalar input so adapter validation or dispatch cannot rewrite the canonical binding.
 *
 * @param binding - Canonical binding retained by the registry.
 * @returns A shallow copy whose input record is also copied.
 */
const copyBinding = (binding: UiActionBinding): UiActionBinding => ({ ...binding, input: { ...binding.input } });
/**
 * Copy every mutable node container before viewer policy receives it; config values are flat scalars.
 *
 * @param node - Retained definition node.
 * @returns A detached node with copied component, config, children and binding.
 */
const copyNode = (node: UiNode): UiNode => ({
    ...node,
    component: { ...node.component },
    config: { ...node.config },
    children: [...node.children],
    ...(node.binding === undefined ? {} : { binding: copyBinding(node.binding) }),
});
/**
 * Admission inspects a detached definition, never the registry's retained protection and identity floor.
 *
 * @param definition - Retained module definition.
 * @returns A detached definition with copied messages and nodes.
 */
const copyDefinition = (definition: UiModuleDefinition): UiModuleDefinition => ({
    ...definition,
    messages: { ...definition.messages },
    nodes: definition.nodes.map(copyNode),
});
/**
 * Trace lazy module operations and annotate typed failures without logging module payloads.
 *
 * @template A - Success value of the traced operation.
 * @template R - Services the traced operation requires.
 * @param effect - Module operation to trace.
 * @param span - Span name identifying the project, invoke or mount operation.
 * @returns The same effect wrapped in a span, logging the failure reason before re-failing.
 */
const observe = <A, R>(
    effect: Effect.Effect<A, UiModuleFailure, R>,
    span: 'ui.module.project' | 'ui.module.invoke' | 'ui.module.mount'
) =>
    effect.pipe(
        Effect.tapError(
            /**
             * Record a bounded reason while preserving the original failure channel.
             *
             * @param error - Typed module failure raised by the traced operation.
             * @returns A warning log effect annotated with the failure reason.
             */
            (error) =>
                Effect.logWarning('ui.module.failed').pipe(Effect.annotateLogs('ui.failure.reason', error.reason))
        ),
        Effect.withSpan(span)
    );

/** One retained publication for a tenant and module id. */
interface RegistryEntry {
    /** Unique token proving which registering scope owns the publication. */
    readonly token: symbol;
    /** The admitted definition. */
    readonly definition: UiModuleDefinition;
    /** The publishing caller's tenant. */
    readonly tenant: CallerIdentity['tenant'];
}

/** Services and state that one registry layer acquisition owns. */
interface Registry {
    /** Trusted preinstalled adapters that definitions may select by exact id and version. */
    readonly renderers: ReadonlyArray<UiRenderer>;
    /** Platform admission, visibility, value and invocation policy. */
    readonly platform: UiPlatform['Type'];
    /** Flag evaluation for the foundation and module gates. */
    readonly flags: Flags['Type'];
    /** Message localization. */
    readonly i18n: I18n['Type'];
    /** Caller-scoped action inventory. */
    readonly inventory: ActionInventory['Type'];
    /** Lock shared by invocation and publication replacement. */
    readonly mutex: Effect.Semaphore;
    /** Current publications by tenant and module key. */
    readonly entries: Map<string, RegistryEntry>;
}

/** One registration's admitted definition and the identity that proves its handles are current. */
interface Publication {
    /** The admitted definition. */
    readonly definition: UiModuleDefinition;
    /** The registering caller. */
    readonly owner: CallerIdentity;
    /** The tenant and module key of the publication. */
    readonly key: string;
    /** Unique token of this registration. */
    readonly token: symbol;
}

/** One node as a projection releases it. */
type ProjectedNode = UiProjection['nodes'][number];

/** Largest node count a definition may declare, matching the contract bound; traversals fail beyond it. */
const maxDefinitionNodes = 128;

/** Deepest distance from the root that a definition node may have. */
const maxDefinitionDepth = 16;

/** Decode untrusted JSON text into a definition, rejecting excess properties when called with that option. */
const decodeDefinition = Schema.decodeUnknown(Schema.parseJson(UiModuleDefinition));

/**
 * Require foundation and module flags on every projection, both with disabled fallback.
 *
 * @param registry - The registry owning the flag service.
 * @param definition - Admitted definition whose own flag is evaluated next to the foundation flag.
 * @returns An effect yielding true only when both flags are on.
 */
const enabled = (registry: Registry, definition: UiModuleDefinition) =>
    Effect.gen(
        /**
         * Evaluate both gates with their declared ownership rather than caching registration-time values.
         *
         * Foundation enablement alone cannot activate a module whose own owner has left its gate disabled.
         */ function* () {
            const foundation = yield* registry.flags.evaluate(declarativeUiFlag);
            const module = yield* registry.flags.evaluate({
                key: definition.flag,
                owner: definition.id,
                description: 'Enable this admitted declarative module.',
                safeDefault: false,
            });
            return foundation.value && module.value;
        }
    );

/**
 * Resolve caller-visible action metadata and validate the bound version and input before use.
 *
 * @param registry - The registry owning the inventory and platform.
 * @param node - Control node whose binding is resolved.
 * @returns An effect yielding the inventory entry for the bound action.
 * @fails {UiModuleFailure} When the node is unbound, the action is unknown, inaccessible or of another version, or its input is rejected.
 */
const action = (registry: Registry, node: UiNode) =>
    Effect.gen(
        /**
         * Reject unknown or inaccessible inventory entries before delegating input validation to the platform.
         *
         * Inventory lookup is caller-scoped; a JSON binding is not authorization to execute it.
         */ function* () {
            if (node.binding === undefined) return yield* failure('unbound-action');
            const caller = yield* Caller;
            const found = yield* registry.inventory.find(caller, node.binding.action).pipe(
                Effect.mapError(
                    /**
                     * Hide inventory failure details behind the public denial reason.
                     *
                     * @returns A `denied` module failure.
                     */
                    () => failure('denied')
                )
            );
            if (Option.isNone(found)) return yield* failure('unknown-action');
            if (found.value.version !== node.binding.version) return yield* failure('unknown-action');
            yield* registry.platform.checkInput(copyBinding(node.binding));
            return found.value;
        }
    );

/**
 * Detect ambiguous identity/version pairs in the trusted catalog.
 *
 * @param renderers - Installed adapters in the catalog.
 * @returns Whether two adapters share an `id@version` key.
 */
const hasDuplicateRenderers = (renderers: ReadonlyArray<UiRenderer>) => {
    const keys = renderers.map(
        /**
         * Name each installed adapter by identity and version.
         *
         * @param entry - Installed adapter in the catalog.
         * @returns The adapter's `id@version` key.
         */
        (entry) => `${entry.id}@${entry.version}`
    );
    return new Set(keys).size !== keys.length;
};

/**
 * Reject missing, multiply reached or over-depth nodes; shared descendants are not a tree. The walk keeps an
 * explicit stack and stops after {@link maxDefinitionNodes} nodes, failing the definition.
 *
 * One global reached set catches cycles and multiple-parent aliases alike.
 *
 * @param nodes - Declared nodes by id.
 * @param root - The id of the root view.
 * @returns Whether every declared node forms one rooted tree no deeper than {@link maxDefinitionDepth}.
 */
const isRootedTree = (nodes: ReadonlyMap<string, UiNode>, root: string) => {
    const reached = new Set<string>();
    const pending: Array<{ readonly id: string; readonly depth: number }> = [{ id: root, depth: 0 }];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
        const node = nodes.get(next.id);
        if (
            node === undefined ||
            reached.has(next.id) ||
            next.depth > maxDefinitionDepth ||
            reached.size >= maxDefinitionNodes
        )
            return false;
        reached.add(next.id);
        for (const child of [...node.children].reverse()) pending.push({ id: child, depth: next.depth + 1 });
    }
    return reached.size === nodes.size;
};

/**
 * Detect a protected module that also lets authors hide content.
 *
 * @param definition - Definition being validated.
 * @returns Whether a protected node coexists with an unprojected or permission-gated node.
 */
const hidesProtectedContent = (definition: UiModuleDefinition) =>
    definition.nodes.some(
        /**
         * Detect modules whose protected content must remain structurally visible.
         *
         * @param entry - Node in the definition.
         * @returns Whether the node is protected.
         */
        (entry) => entry.protected
    ) &&
    definition.nodes.some(
        /**
         * Reject author-controlled hiding anywhere in a protected module.
         *
         * @param entry - Node in the definition.
         * @returns Whether the node is excluded from projection or gated by a declared permission.
         */
        (entry) => !entry.project || entry.permission !== undefined
    );

/**
 * Detect a field declaration on the wrong kind, children on a leaf, or a second view.
 *
 * @param definition - Definition being validated.
 * @param node - Node to check.
 * @returns Whether the node's shape is invalid for its kind and position.
 */
const isMisplacedNode = (definition: UiModuleDefinition, node: UiNode) => {
    const container = ['view', 'layout', 'slot'].includes(node.kind);
    return (
        (node.kind === 'field' ? node.field === undefined : node.field !== undefined) ||
        (!container && node.children.length > 0) ||
        (node.kind === 'view' && node.id !== definition.root)
    );
};

/**
 * Check one node's adapter, config, shape, binding and protection rules.
 *
 * @param registry - The registry owning the adapters and policy services.
 * @param definition - Definition being validated.
 * @param node - Node to check.
 * @returns An effect that succeeds with no value when the node is valid.
 * @fails {UiModuleFailure} When the adapter, config, shape, binding or protection is invalid.
 */
const checkNode = (registry: Registry, definition: UiModuleDefinition, node: UiNode) =>
    Effect.gen(
        /**
         * Accept only the exact installed adapter and its config schema before binding checks.
         *
         * A hidden ancestor would also remove a protected descendant.
         */ function* () {
            const renderer = registry.renderers.find(
                /**
                 * Accept only the exact preinstalled adapter selected by the definition.
                 *
                 * @param entry - Installed adapter being considered for the node.
                 * @returns Whether the adapter's id and version both equal the node's component reference.
                 */
                (entry) => entry.id === node.component.id && entry.version === node.component.version
            );
            if (renderer === undefined || !renderer.kinds.includes(node.kind)) {
                return yield* failure('unknown-component');
            }
            yield* Schema.decodeUnknown(renderer.config)(node.config, {
                onExcessProperty: 'error',
            }).pipe(
                Effect.mapError(
                    /**
                     * Keep renderer schema diagnostics out of the public failure payload.
                     *
                     * @returns An `invalid-config` module failure.
                     */
                    () => failure('invalid-config')
                )
            );
            if (isMisplacedNode(definition, node)) return yield* failure('invalid-definition');
            if (control(node)) yield* action(registry, node);
            else if (node.binding !== undefined) return yield* failure('invalid-definition');
            if (hidesProtectedContent(definition)) return yield* failure('protected-node');
        }
    );

/**
 * List every message id the definition references: its state messages, labels and terminology.
 *
 * @param definition - Definition being validated.
 * @returns The referenced message ids.
 */
const referencedMessages = (definition: UiModuleDefinition) => {
    const messages = [definition.unavailable, definition.offline];
    for (const node of definition.nodes) {
        messages.push(node.label);
        if (node.terminology !== undefined) messages.push(node.terminology);
    }
    return messages;
};

/**
 * Detect messages outside the module namespace or referenced ids without a nonblank owned default.
 *
 * @param definition - Definition being validated.
 * @param messages - Message ids the definition references.
 * @returns Whether message ownership or defaults are invalid.
 */
const hasForeignMessages = (definition: UiModuleDefinition, messages: ReadonlyArray<string>) =>
    Object.keys(definition.messages).some(
        /**
         * Prevent messages from claiming another module's namespace.
         *
         * @param key - Message id declared by the definition.
         * @returns Whether the id falls outside the module's own prefix.
         */
        (key) => !key.startsWith(`${definition.id}.`)
    ) ||
    messages.some(
        /**
         * Every referenced label and state message needs a nonblank owned default.
         *
         * @param key - Message id referenced by a node or state.
         * @returns Whether the id is foreign or lacks a nonblank default.
         */
        (key) => !key.startsWith(`${definition.id}.`) || !definition.messages[key]?.trim()
    );

/**
 * Validate catalog, tree, message ownership and canonical bindings without publishing partial state.
 *
 * @param registry - The registry owning the adapters and policy services.
 * @param definition - Decoded definition to check before registration.
 * @returns An effect that succeeds with no value when the definition is valid.
 * @fails {UiModuleFailure} When the catalog, tree, adapters, configs, bindings, protection or messages are invalid.
 */
const validate = (registry: Registry, definition: UiModuleDefinition) =>
    Effect.gen(
        /** Enforce a bounded rooted tree and installed adapter schemas before registration becomes visible. */ function* () {
            if (hasDuplicateRenderers(registry.renderers)) return yield* failure('invalid-config');
            const nodes = new Map(
                definition.nodes.map(
                    /**
                     * Index identifiers so duplicate declarations cannot silently overwrite.
                     *
                     * @param node - Declared node to index.
                     * @returns The node paired with its id for the lookup map.
                     */
                    (node) => [node.id, node]
                )
            );
            if (nodes.size !== definition.nodes.length) return yield* failure('invalid-definition');
            if (nodes.get(definition.root)?.kind !== 'view') return yield* failure('invalid-definition');
            if (!isRootedTree(nodes, definition.root)) return yield* failure('invalid-definition');
            for (const node of definition.nodes) yield* checkNode(registry, definition, node);
            if (hasForeignMessages(definition, referencedMessages(definition)))
                return yield* failure('invalid-definition');
        }
    );

/**
 * Preserve canonical protected defaults; localize only labels the module may customize.
 *
 * @param i18n - Message localization service.
 * @param definition - Definition owning the message.
 * @param messageKey - Message id owned by the module.
 * @param protectedLabel - Whether to return the canonical default without localization; defaults to false.
 * @returns The localized message, or the declared default for protected labels.
 */
const formatMessage = (
    i18n: I18n['Type'],
    definition: UiModuleDefinition,
    messageKey: string,
    protectedLabel = false
): string => {
    const defaultMessage = definition.messages[messageKey] ?? '';
    return protectedLabel ? defaultMessage : i18n.format({ id: messageKey, defaultMessage });
};

/**
 * Enforce tenant ownership and exact publication identity on each handle use.
 *
 * @param registry - The registry holding current publications.
 * @param publication - The registration whose handles are checked.
 * @returns An effect that succeeds only for the owning tenant while this publication is current.
 * @fails {UiModuleFailure} With `denied` for another tenant or `stale` after replacement or disposal.
 */
const currentPublication = (registry: Registry, publication: Publication) =>
    Effect.gen(
        /**
         * Compare the caller tenant and the retained publication token.
         *
         * A same-named replacement must invalidate every old handle, even within the same tenant.
         */ function* () {
            const caller = yield* Caller;
            if (caller.tenant !== publication.owner.tenant) return yield* failure('denied');
            if (registry.entries.get(publication.key)?.token !== publication.token) return yield* failure('stale');
        }
    );

/**
 * Derive the projection state from the gates and connectivity.
 *
 * @param active - Whether both flags are on.
 * @param online - Whether the platform is online.
 * @returns `unavailable` when gated off, `offline` when disconnected, otherwise `available`.
 */
const projectionState = (active: boolean, online: boolean): UiProjection['state'] =>
    !active ? 'unavailable' : !online ? 'offline' : 'available';

/**
 * Release one visible node with its action metadata and masked value, without its binding.
 *
 * @param registry - The registry owning the policy services.
 * @param definition - The admitted definition.
 * @param node - The visible node to release.
 * @returns An effect yielding the projected node.
 * @fails {UiModuleFailure} When action or value checks fail.
 */
const projectNode = (registry: Registry, definition: UiModuleDefinition, node: UiNode) =>
    Effect.gen(
        /** Resolve action metadata and the masked value before building the released node. */ function* () {
            const metadata = control(node) ? yield* action(registry, node) : undefined;
            const value =
                node.field === undefined ? undefined : yield* registry.platform.value(definition.id, node.field);
            const released: ProjectedNode = {
                id: node.id,
                kind: node.kind,
                component: { ...node.component },
                label: formatMessage(
                    registry.i18n,
                    definition,
                    node.protected ? node.label : (node.terminology ?? node.label),
                    node.protected
                ),
                config: { ...node.config },
                children: node.children,
                ...(node.terminology === undefined ? {} : { terminology: node.terminology }),
                ...(metadata === undefined ? {} : { action: { id: metadata.id, version: metadata.version } }),
                ...(value === undefined ? {} : { value }),
            };
            return released;
        }
    );

/**
 * Traverse visible descendants in definition order without exposing bindings or hidden child references. The walk
 * keeps an explicit stack and fails after {@link maxDefinitionNodes} visits.
 *
 * @param registry - The registry owning the policy services.
 * @param definition - The admitted definition.
 * @returns An effect yielding the visible nodes in depth-first pre-order.
 * @fails {UiModuleFailure} When a node is missing, a protected module would be suppressed, the walk exceeds the node bound, or action, visibility or value checks fail.
 */
const releaseNodes = (registry: Registry, definition: UiModuleDefinition) =>
    Effect.gen(
        /**
         * Apply platform visibility and field masking under the current caller before appending a node.
         *
         * Skipping an ancestor prunes its subtree; protected modules refuse such suppression entirely.
         */ function* () {
            const nodes: Array<ProjectedNode> = [];
            const pending = [definition.root];
            let visits = 0;
            for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
                if (visits >= maxDefinitionNodes) return yield* failure('invalid-definition');
                visits += 1;
                const wanted = id;
                const node = definition.nodes.find(
                    /**
                     * Resolve only validated definition ids.
                     *
                     * @param entry - Definition node being matched.
                     * @returns Whether the node has the requested id.
                     */
                    (entry) => entry.id === wanted
                );
                if (node === undefined) return yield* failure('invalid-definition');
                if (!node.project) continue;
                if (!(yield* registry.platform.visible(definition.id, copyNode(node)))) {
                    if (
                        definition.nodes.some(
                            /**
                             * Any protected node makes viewer suppression a module-level failure.
                             *
                             * @param entry - Node in the definition.
                             * @returns Whether the node is protected.
                             */
                            (entry) => entry.protected
                        )
                    )
                        return yield* failure('protected-node');
                    continue;
                }
                nodes.push(yield* projectNode(registry, definition, node));
                pending.push(...[...node.children].reverse());
            }
            return nodes;
        }
    );

/**
 * Remove references to children that viewer policy suppressed.
 *
 * Remove even references to nodes suppressed by viewer policy.
 *
 * @param nodes - Released projection nodes.
 * @returns The nodes with only released child ids.
 */
const withoutSuppressedChildren = (nodes: ReadonlyArray<ProjectedNode>) => {
    const visible = new Set(
        nodes.map(
            /**
             * Build the allow-set from nodes actually released to this viewer.
             *
             * @param node - Released projection node.
             * @returns The node's id.
             */
            (node) => node.id
        )
    );
    return nodes.map(
        /**
         * Preserve masked node data while removing references to suppressed children.
         *
         * @param node - Released projection node.
         * @returns The node with only released child ids.
         */
        (node) => ({
            ...node,
            children: node.children.filter(
                /**
                 * Retain only references resolvable in the released projection.
                 *
                 * @param id - Child id referenced by the node.
                 * @returns Whether the child was released to this viewer.
                 */
                (id) => visible.has(id)
            ),
        })
    );
};

/**
 * Build the lazy, traced projection of one registration.
 *
 * @param registry - The registry owning the policy services.
 * @param publication - The registration to project.
 * @returns The registration's project effect.
 */
const projector = (registry: Registry, publication: Publication): UiRegistration['project'] => {
    const { definition } = publication;
    const current = currentPublication(registry, publication);
    return observe(
        Effect.gen(
            /** Produce fresh caller-masked data, with admission and identity checks before release. */ function* () {
                yield* current;
                yield* registry.platform.admit(copyDefinition(definition));
                const online = yield* registry.platform.online;
                const active = yield* enabled(registry, definition);
                const state = projectionState(active, online);
                if (state !== 'available')
                    return {
                        format: 1,
                        module: definition.id,
                        version: definition.version,
                        state,
                        message: formatMessage(
                            registry.i18n,
                            definition,
                            state === 'offline' ? definition.offline : definition.unavailable
                        ),
                        nodes: [],
                    } satisfies UiProjection;
                const nodes = yield* releaseNodes(registry, definition);
                yield* current;
                yield* registry.platform.admit(copyDefinition(definition));
                return yield* Schema.decode(UiProjection)({
                    format: 1,
                    module: definition.id,
                    version: definition.version,
                    state,
                    message: formatMessage(registry.i18n, definition, definition.unavailable),
                    nodes: withoutSuppressedChildren(nodes),
                }).pipe(
                    Effect.mapError(
                        /**
                         * Reject invalid adapter output rather than releasing malformed masked data.
                         *
                         * @returns An `invalid-projection` module failure.
                         */
                        () => failure('invalid-projection')
                    )
                );
            }
        ),
        'ui.module.project'
    );
};

/**
 * Build the serialized invocation of one registration's visible controls.
 *
 * @param registry - The registry owning the lock and policy services.
 * @param publication - The registration whose definition supplies canonical bindings.
 * @param project - The registration's fresh projection.
 * @returns The registration's invoke operation.
 */
const invoker = (
    registry: Registry,
    publication: Publication,
    project: UiRegistration['project']
): UiRegistration['invoke'] => {
    /**
     * Serialize a fresh projection and canonical dispatch against publication replacement.
     *
     * @param id - Canonical node id of a visible control.
     * @returns A traced effect that dispatches the node's retained binding through the platform.
     * @fails {UiModuleFailure} When the projection is unavailable, the node is not a visible bound control, or the platform refuses the action.
     */
    const invoke = (id: string) =>
        observe(
            registry.mutex.withPermits(1)(
                Effect.gen(
                    /**
                     * Resolve a visible control node, revalidate its binding, then delegate authorization to platform
                     * invocation.
                     *
                     * The projection is not an executable command: use only the binding retained in the definition.
                     */ function* () {
                        const projection = yield* project;
                        if (projection.state !== 'available') return yield* failure(projection.state);
                        const visible = projection.nodes.find(
                            /**
                             * A matching action name is insufficient; the requested node itself must be visible and interactive.
                             *
                             * @param entry - Released projection node.
                             * @returns Whether it is the requested node and carries action metadata.
                             */
                            (entry) => entry.id === id && entry.action !== undefined
                        );
                        const node = publication.definition.nodes.find(
                            /**
                             * Recover canonical input from the admitted definition, never projected/client input.
                             *
                             * @param entry - Admitted definition node.
                             * @returns Whether it is the requested node.
                             */
                            (entry) => entry.id === id
                        );
                        if (visible === undefined || node?.binding === undefined)
                            return yield* failure('unbound-action');
                        yield* action(registry, node);
                        yield* registry.platform.invoke(copyBinding(node.binding));
                    }
                )
            ),
            'ui.module.invoke'
        );
    return invoke;
};

/**
 * Build the mount effect that hands lazy capabilities to the host-owned screen scope.
 *
 * @param project - The registration's fresh projection.
 * @param invoke - The registration's revalidating invocation.
 * @returns The registration's mount effect.
 */
const mounter = (project: UiRegistration['project'], invoke: UiRegistration['invoke']): UiRegistration['mount'] =>
    observe(
        Effect.gen(
            /**
             * Validate an initial projection and hand lazy capabilities to the host-owned screen scope.
             *
             * Validate now, but give the screen service only fresh lazy reads.
             */ function* () {
                yield* project;
                const screens = yield* UiScreenContext;
                yield* screens.mount({
                    read: project,
                    /**
                     * Forward canonical node ids through the same revalidating registration path.
                     *
                     * @param id - Canonical node id requested by the screen.
                     * @returns The registration's revalidating invoke effect.
                     */
                    invoke: (id) => invoke(id),
                });
                yield* Effect.addFinalizer(
                    /**
                     * Record scope release without retaining projection data or performing screen disposal twice.
                     *
                     * @returns An empty effect traced as `ui.module.unmount`.
                     */
                    () => Effect.withSpan(Effect.void, 'ui.module.unmount')
                );
            }
        ),
        'ui.module.mount'
    );

/**
 * Install the publication for the registering scope and remove it when that scope closes.
 *
 * @param registry - The registry holding current publications.
 * @param publication - The registration to publish.
 * @param replace - Whether an existing unprotected publication may be replaced.
 * @returns A scoped effect that owns the publication.
 * @fails {UiModuleFailure} With `duplicate` or `protected-node` when publication is refused.
 */
const publish = (registry: Registry, publication: Publication, replace: boolean) =>
    Effect.acquireRelease(
        registry.mutex.withPermits(1)(
            Effect.gen(
                /**
                 * Atomically reject duplicates/protected replacements or install this publication token.
                 *
                 * Publication and invocation share the lock so an admitted invocation finishes before replacement.
                 */ function* () {
                    const previous = registry.entries.get(publication.key);
                    if (previous !== undefined && !replace) return yield* failure('duplicate');
                    if (
                        previous?.definition.nodes.some(
                            /**
                             * Protected content cannot be replaced, even by an otherwise valid definition.
                             *
                             * @param node - Node of the existing publication.
                             * @returns Whether the node is protected.
                             */
                            (node) => node.protected
                        )
                    ) {
                        return yield* failure('protected-node');
                    }
                    registry.entries.set(publication.key, {
                        token: publication.token,
                        definition: publication.definition,
                        tenant: publication.owner.tenant,
                    });
                }
            )
        ),
        /**
         * Dispose only the publication acquired by this scope, not a later replacement.
         *
         * @returns An effect that removes the entry under the lock when this scope still owns it.
         */
        () =>
            registry.mutex.withPermits(1)(
                Effect.sync(
                    /**
                     * A stale scope cannot unregister a newer publication with the same tenant/module key.
                     *
                     * Keys are reusable; only this scope's unique publication token proves disposal ownership.
                     */ () => {
                        if (registry.entries.get(publication.key)?.token === publication.token)
                            registry.entries.delete(publication.key);
                    }
                )
            )
    );

/**
 * Discover current tenant entries that still pass admission after asynchronous checks.
 *
 * @param registry - The registry holding current publications.
 * @returns An effect yielding the visible module ids in sorted order.
 */
const listModules = (registry: Registry): DeclarativeRegistry['Type']['modules'] =>
    Effect.gen(
        /**
         * Admit each tenant entry again and keep it only while its publication is unchanged.
         *
         * Discovery intentionally omits typed denials without exposing reasons.
         */ function* () {
            const caller = yield* Caller;
            const visible: Array<string> = [];
            for (const [key, entry] of [...registry.entries]) {
                if (entry.tenant !== caller.tenant) continue;
                if (yield* Effect.isSuccess(registry.platform.admit(copyDefinition(entry.definition)))) {
                    if (registry.entries.get(key)?.token === entry.token) visible.push(entry.definition.id);
                }
            }
            return visible.sort();
        }
    );

/**
 * Build the registration operation for one registry.
 *
 * @param registry - The registry receiving publications.
 * @returns The registry's register operation.
 */
const registrar = (registry: Registry): DeclarativeRegistry['Type']['register'] => {
    /**
     * Decode and validate JSON before atomically acquiring scoped publication ownership.
     *
     * @param json - Untrusted definition text, at most 131072 characters.
     * @param replace - Whether an existing unprotected publication with the same tenant and id may be replaced; defaults to false.
     * @returns A scoped effect yielding the registration handle.
     * @fails {UiModuleFailure} When decoding, admission or validation fails, the module is a duplicate, or a protected publication would be replaced.
     */
    const register = (json: string, replace = false) =>
        Effect.gen(
            /**
             * Build a lazy handle only after admission; invalid replacement attempts preserve the old publication.
             *
             * Bound untrusted text before decoding; neither error mapping nor telemetry echoes it.
             * Adapter authority is evaluated live, but its writable arguments never own registry state.
             */ function* () {
                if (json.length > 131072) return yield* failure('invalid-definition');
                const definition = yield* decodeDefinition(json, { onExcessProperty: 'error' }).pipe(
                    Effect.mapError(
                        /**
                         * Collapse malformed input diagnostics to the safe public reason.
                         *
                         * @returns An `invalid-definition` module failure.
                         */
                        () => failure('invalid-definition')
                    )
                );
                yield* registry.platform.admit(copyDefinition(definition));
                yield* validate(registry, definition);
                const owner = yield* Caller;
                const publication: Publication = {
                    definition,
                    owner,
                    key: JSON.stringify([owner.tenant ?? null, definition.id]),
                    token: Symbol(),
                };
                const project = projector(registry, publication);
                const invoke = invoker(registry, publication, project);
                const registration: UiRegistration = { project, invoke, mount: mounter(project, invoke) };
                yield* publish(registry, publication, replace);
                return registration;
            }
        );
    return register;
};

/**
 * Only lower-level contracts are imported. No kernel/runtime/feature reverse
 * edge, no global registry, no route/listener side effects. A single scoped
 * publication owns the complete view/menu/slot/projection graph.
 *
 * @param renderers - Trusted preinstalled adapters that definitions may select by exact id and version.
 * @returns A layer providing a fresh registry whose publications are owned by their registering scopes.
 * @since 0.0.1
 * @example
 * const RegistryLive = declarativeRegistry([textRenderer, actionRenderer]);
 */
export const declarativeRegistry = (
    renderers: ReadonlyArray<UiRenderer>
): Layer.Layer<DeclarativeRegistry, never, UiPlatform | Flags | I18n | ActionInventory> =>
    Layer.effect(
        DeclarativeRegistry,
        Effect.gen(
            /**
             * Allocate publication state inside this layer, sharing one serialization lock across invokes and
             * replacement.
             *
             * No registry state escapes across independent layer acquisitions.
             */ function* () {
                const registry: Registry = {
                    renderers,
                    platform: yield* UiPlatform,
                    flags: yield* Flags,
                    i18n: yield* I18n,
                    inventory: yield* ActionInventory,
                    mutex: yield* Effect.makeSemaphore(1),
                    entries: new Map<string, RegistryEntry>(),
                };
                return DeclarativeRegistry.of({ modules: listModules(registry), register: registrar(registry) });
            }
        )
    );
