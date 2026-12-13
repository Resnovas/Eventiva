/**
 * @file tools/lint/eventiva/rules/no-direct-action-execution.mjs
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

import { propertyName } from '../ast.mjs';

/**
 * Block direct `.handler(...)` invocations and `prepared.run` reads in production source outside the canonical executor.
 *
 * @since 0.0.1
 * @example
 * new Linter().verify('action.handler(input);', { plugins: { eventiva: { rules: { 'no-direct-action-execution': noDirectActionExecution } } } });
 */
export const noDirectActionExecution = {
    meta: {
        type: 'problem',
        schema: [
            {
                type: 'object',
                properties: {
                    allowPreparedRun: { type: 'boolean' },
                },
                additionalProperties: false,
            },
        ],
        messages: {
            directHandler:
                'Do not call action .handler(...) directly in production code. Route every action call through ActionHost.execute or ActionHost.invoke so identity, policy, approval and audit gates cannot be bypassed.',
            preparedRun:
                'Do not access prepared.run outside packages/runtime/src/execution.ts (or reviewed ActionBinding wrappers). Route execution through ActionHost.execute or ActionHost.invoke.',
        },
    },
    /**
     * Build the visitors; `allowPreparedRun` admits the reviewed ActionBinding wrappers.
     *
     * @param {any} context - ESLint rule context for the current source file.
     * @returns {object} AST visitors checking direct handler calls and prepared.run accesses.
     */
    create(context) {
        const allowPreparedRun = Boolean(context.options[0]?.allowPreparedRun);
        return {
            /**
             * Reject direct `.handler(...)` calls in production code.
             *
             * @param {any} node - CallExpression node being checked.
             */
            CallExpression(node) {
                if (node.callee.type === 'MemberExpression' && propertyName(node.callee) === 'handler')
                    context.report({ node, messageId: 'directHandler' });
            },
            /**
             * Reject `prepared.run` reads outside execution.ts and reviewed ActionBinding wrappers.
             *
             * @param {any} node - MemberExpression node being checked.
             */
            MemberExpression(node) {
                const preparedRun =
                    node.object.type === 'Identifier' &&
                    node.object.name === 'prepared' &&
                    propertyName(node) === 'run';
                if (preparedRun && !allowPreparedRun) context.report({ node, messageId: 'preparedRun' });
            },
        };
    },
};
