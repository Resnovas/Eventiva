/**
 * @file tools/lint/eventiva/rules/no-throw-in-effect-callback.mjs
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

import { isFunctionNode } from '../ast.mjs';

const effectNamespaces = new Set(['Effect', 'Layer', 'Stream', 'STM']);

/**
 * Name the Effect namespace call that receives a function as a direct argument.
 *
 * @param {any} owner - The function nearest to a throw.
 * @returns {string | undefined} `Namespace.member`, or undefined when the function is not an argument of such a call.
 */
const effectCallOwning = (owner) => {
    const call = owner?.parent;
    if (call?.type !== 'CallExpression' || !call.arguments.includes(owner)) return undefined;
    const callee = call.callee;
    const named =
        callee.type === 'MemberExpression' &&
        !callee.computed &&
        callee.object.type === 'Identifier' &&
        effectNamespaces.has(callee.object.name) &&
        callee.property.type === 'Identifier';
    return named ? `${callee.object.name}.${callee.property.name}` : undefined;
};

/**
 * Reject a `throw` whose nearest enclosing function is passed straight to an Effect, Layer, Stream or STM call.
 * Only the nearest enclosing function decides, so a stub or helper defined inside an Effect callback keeps its own
 * error contract, and an aliased namespace import is not followed.
 *
 * @since 0.0.1
 * @example
 * new Linter().verify("Effect.sync(() => { throw new Error('x'); });", config); // one typedFailure report
 */
export const noThrowInEffectCallback = {
    meta: {
        type: 'problem',
        schema: [],
        messages: {
            typedFailure:
                'Do not throw inside a callback passed to {{call}}: the throw becomes an untyped defect that no caller can handle as a failure. Return the failure as a value with Effect.fail, or Effect.die for a defect.',
        },
    },
    /**
     * Build the throw visitor.
     *
     * @param {any} context - ESLint rule context for this source file.
     * @returns {object} The visitor that reports throws owned by an Effect callback.
     */
    create(context) {
        return {
            /**
             * Report a throw whose nearest enclosing function is an argument of a call on an Effect namespace.
             *
             * @param {any} node - The throw statement under inspection.
             */
            ThrowStatement(node) {
                const call = effectCallOwning(context.sourceCode.getAncestors(node).findLast(isFunctionNode));
                if (call) context.report({ node, messageId: 'typedFailure', data: { call } });
            },
        };
    },
};
