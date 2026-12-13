/**
 * @file tools/lint/eventiva/rules/no-zero-delay-ui-timer.mjs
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

import { isGlobalReference, propertyName } from '../ast.mjs';

const timerHosts = new Set(['globalThis', 'window', 'self']);

/**
 * Tell whether a timer call defers its callback by zero: an omitted delay or a literal zero, signed or not.
 * A spread argument hides the delay position, so such calls are left alone.
 *
 * @param {any} node - Call expression of the timer candidate.
 * @returns {boolean} Whether its effective delay is zero.
 */
const hasZeroDelay = (node) => {
    const spread = node.arguments.some(
        /**
         * Identify an argument whose expansion hides the delay position.
         *
         * @param {any} argument - One syntactic argument of the timer candidate.
         * @returns {boolean} Whether it expands an iterable at runtime.
         */
        (argument) => argument.type === 'SpreadElement'
    );
    if (spread) return false;
    if (node.arguments.length === 1) return true;
    const delay = node.arguments[1];
    const literal = delay?.type === 'UnaryExpression' && ['-', '+'].includes(delay.operator) ? delay.argument : delay;
    return literal?.type === 'Literal' && literal.value === 0;
};

/**
 * Find the identifier whose binding decides whether a callee is the global `setTimeout`.
 *
 * @param {any} callee - Callee of the timer candidate.
 * @returns {any} The bare `setTimeout` or its global host object, or undefined when the callee is something else.
 */
const timerBinding = (callee) => {
    if (callee.type === 'Identifier') return callee.name === 'setTimeout' ? callee : undefined;
    const hosted =
        callee.type === 'MemberExpression' &&
        callee.object.type === 'Identifier' &&
        timerHosts.has(callee.object.name) &&
        propertyName(callee) === 'setTimeout';
    return hosted ? callee.object : undefined;
};

/**
 * Reject zero-delay UI timers; a local function or parameter named `setTimeout` is not the global timer.
 *
 * @since 0.0.1
 * @example
 * new Linter().verify('setTimeout(update, 0);', { plugins: { eventiva: { rules: { 'no-zero-delay-ui-timer': noZeroDelayUiTimer } } } });
 */
export const noZeroDelayUiTimer = {
    meta: {
        type: 'problem',
        schema: [],
        messages: {
            stateOwner:
                'Do not defer UI state with a zero-delay timer. Keep state in one owner and update it from the event; use scoped Effect scheduling for genuine timed work.',
        },
    },
    /**
     * Check timer calls against their lexical bindings so local substitutes are not flagged.
     *
     * @param {any} context - ESLint rule context for this source file.
     * @returns {object} The call visitor used during traversal.
     */
    create(context) {
        return {
            /**
             * Report global timeouts with an omitted delay or literal zero.
             *
             * @param {any} node - Call whose arguments and callee can establish the violation.
             */
            CallExpression(node) {
                if (!hasZeroDelay(node)) return;
                const binding = timerBinding(node.callee);
                if (binding && isGlobalReference(context, binding)) context.report({ node, messageId: 'stateOwner' });
            },
        };
    },
};
