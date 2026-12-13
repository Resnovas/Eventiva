/**
 * @file packages/ui-modules/src/DeclarativeModule.tsx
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

import type { Caller } from '@eventiva/contracts/caller';
import type { UiConfig, UiModuleFailure, UiNode, UiProjection } from '@eventiva/contracts/ui-module';
import type { Effect, Schema } from 'effect';
import { createElement, type ComponentType, type ReactNode } from 'react';

/**
 * Trusted, preinstalled adapter only. No component implementation arrives in JSON.
 *
 * @since 0.0.1
 * @example
 * const text: UiRenderer = { id: 'text', version: '1.0.0', kinds: ['text'], config: TextConfig, component: TextView };
 */
export interface UiRenderer {
    readonly id: string;
    readonly version: string;
    readonly kinds: ReadonlyArray<UiNode['kind']>;
    readonly config: Schema.Schema<UiConfig>;
    readonly component: ComponentType<UiRendererProps>;
}

/**
 * Masked node data and lazy action capability supplied to an installed adapter; children are already interpreted.
 *
 * @since 0.0.1
 * @example
 * const TextView = ({ node, children }: UiRendererProps) => createElement(Text, null, node.id, children);
 */
export interface UiRendererProps {
    readonly node: UiProjection['nodes'][number];
    readonly children: ReactNode;
    /** A trusted target adapter runs this in the authenticated caller runtime. */
    readonly action: Effect.Effect<void, UiModuleFailure, Caller>;
}

/** One projected node as an adapter receives it. */
type ProjectedNode = UiProjection['nodes'][number];

/** Host inputs the interpreter combines with one projection. */
interface Interpreter {
    /** Fresh, already masked projection. */
    readonly projection: UiProjection;
    /** Preinstalled adapters matched by exact component id and version. */
    readonly renderers: ReadonlyArray<UiRenderer>;
    /** Resolves a canonical node id to a lazy action effect without running it. */
    readonly invoke: (id: string) => Effect.Effect<void, UiModuleFailure, Caller>;
    /** Host fallback rendered for unavailable projections or missing adapters. */
    readonly unavailable: (message: string) => ReactNode;
}

/** A visited id resolved either to a finished result or to an adapter awaiting its interpreted children. */
type Visit =
    | { readonly kind: 'result'; readonly result: ReactNode }
    | {
          readonly kind: 'element';
          readonly renderer: UiRenderer;
          readonly node: ProjectedNode;
          readonly action: Effect.Effect<void, UiModuleFailure, Caller>;
          readonly childCount: number;
      };

/**
 * Largest number of node visits one projection may render. Registry projections hold at most 128 nodes, so only a
 * cyclic or pathologically shared projection reaches it, and the module then renders the host fallback instead.
 */
const maxRenderedNodes = 4096;

/**
 * Resolve one projected id to an adapter using exact installed component versions; absent nodes render nothing.
 *
 * @param interpreter - The projection and host inputs.
 * @param id - Projected node id to interpret, taken from the root or a parent's children.
 * @returns The adapter awaiting its children, the host fallback when no exact adapter is installed, or a `null` result when the id is absent.
 */
const visitNode = (interpreter: Interpreter, id: string): Visit => {
    // Do not substitute another adapter version when the approved implementation is absent.
    const node = interpreter.projection.nodes.find(
        /**
         * Match the child reference within this projection only.
         *
         * @param entry - Candidate node from the same projection.
         * @returns Whether the candidate carries the requested id.
         */
        (entry) => entry.id === id
    );
    if (node === undefined) return { kind: 'result', result: null };
    const renderer = interpreter.renderers.find(
        /**
         * Require both catalog identity and version; JSON cannot supply component code.
         *
         * @param entry - Installed adapter being considered for the node.
         * @returns Whether the adapter's id and version both equal the node's component reference.
         */
        (entry) => entry.id === node.component.id && entry.version === node.component.version
    );
    if (renderer === undefined)
        return { kind: 'result', result: interpreter.unavailable(interpreter.projection.message) };
    return { kind: 'element', renderer, node, action: interpreter.invoke(node.id), childCount: node.children.length };
};

/**
 * Visit the tree in depth-first pre-order with an explicit stack, so host callbacks run in document order.
 *
 * @param interpreter - The projection and host inputs.
 * @param rootId - The id of the root node.
 * @returns Every visit in pre-order, or undefined when the projection needs more than {@link maxRenderedNodes} visits.
 */
const collectVisits = (interpreter: Interpreter, rootId: string): ReadonlyArray<Visit> | undefined => {
    const visits: Array<Visit> = [];
    const pending: Array<string> = [rootId];
    while (pending.length > 0) {
        if (visits.length >= maxRenderedNodes) return undefined;
        const id = pending.pop() ?? rootId;
        const visit = visitNode(interpreter, id);
        visits.push(visit);
        if (visit.kind === 'element') pending.push(...[...visit.node.children].reverse());
    }
    return visits;
};

/**
 * Assemble pre-order visits into elements bottom-up; each subtree leaves exactly one result on the stack.
 *
 * @param visits - Every visit in pre-order.
 * @returns The interpreted root.
 */
const assemble = (visits: ReadonlyArray<Visit>): ReactNode => {
    const results: Array<ReactNode> = [];
    for (const visit of [...visits].reverse()) {
        if (visit.kind === 'result') {
            results.push(visit.result);
        } else {
            const children = results.splice(results.length - visit.childCount).reverse();
            results.push(
                createElement(visit.renderer.component, {
                    node: visit.node,
                    key: visit.node.id,
                    action: visit.action,
                    children,
                })
            );
        }
    }
    return results[0];
};

/**
 * Stateless interpreter, not a component library. The app owns refresh,
 * authenticated Effect execution, accessible unavailable/error components and
 * mount/error telemetry. UI and agents must use the same fresh projection.
 * Installed adapters and the host own interaction and focus; this interpreter
 * neither moves focus nor manages DOM lifetimes.
 *
 * @param props - Projection, installed adapters and host callbacks for one interpreted module.
 * @param props.projection - Fresh, already masked projection whose first node is the root.
 * @param props.renderers - Preinstalled adapters matched by exact component id and version.
 * @param props.invoke - Resolves a canonical node id to a lazy action effect without running it.
 * @param props.unavailable - Host fallback rendered for unavailable projections or missing adapters.
 * @returns The root node's adapter tree, the host fallback when the projection or an adapter is unavailable or the projection needs more than 4096 node visits (such as a cyclic projection), or `null` for an empty projection.
 * @since 0.0.1
 * @example
 * createElement(DeclarativeModule, { projection, renderers: [textRenderer], invoke: screen.invoke, unavailable: (message) => message });
 */
export const DeclarativeModule = ({
    projection,
    renderers,
    invoke,
    unavailable,
}: {
    readonly projection: UiProjection;
    readonly renderers: ReadonlyArray<UiRenderer>;
    /** Resolve a canonical node id to a lazy effect; rendering must not execute it. */
    readonly invoke: (id: string) => Effect.Effect<void, UiModuleFailure, Caller>;
    /** Let the host own accessible fallback presentation for unavailable projections or missing adapters. */
    readonly unavailable: (message: string) => ReactNode;
}): ReactNode => {
    // Interpret only supplied projection data; admission and viewer masking belong to its producer.
    if (projection.state !== 'available') return unavailable(projection.message);
    if (projection.nodes[0] === undefined) return null;
    const visits = collectVisits({ projection, renderers, invoke, unavailable }, projection.nodes[0].id);
    return visits === undefined ? unavailable(projection.message) : assemble(visits);
};
