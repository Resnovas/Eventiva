/**
 * @file tools/lint/eventiva/rules/no-recursion.mjs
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

import { isFunctionNode, propertyName } from '../ast.mjs';

const advice =
    'Recursion has no bound a tool can prove (Power of Ten R1). Rewrite it as a loop over an explicit stack or queue with a stated depth or size cap.';

/**
 * Tell whether one node lies inside another by source range.
 *
 * @param {any} inner - The node that may be nested.
 * @param {any} outer - The node that may contain it.
 * @returns {boolean} Whether `inner` starts and ends within `outer`.
 */
const within = (inner, outer) => inner.range[0] >= outer.range[0] && inner.range[1] <= outer.range[1];

/**
 * Tell whether a declarator's initializer can call or schedule itself: a function, or a call such as
 * `Effect.suspend(() => loop)` whose arguments may hold the self-reference. Object literals are left out, because a
 * method that calls a sibling through the object is not a cycle.
 *
 * @param {any} init - Initializer of a variable declarator.
 * @returns {boolean} Whether a self-reference inside it would be recursion.
 */
const mayRecurse = (init) => Boolean(init) && (isFunctionNode(init) || init.type === 'CallExpression');

const effectNamespaces = new Set(['Effect', 'Stream', 'Schema', 'Layer', 'STM', 'Channel', 'Sink']);

const detachers = new Set(['delete', 'off', 'removeListener', 'removeEventListener', 'removeAllListeners']);

/**
 * Tell whether a reference to a function can run it: a call, a method call such as `walk.call(...)`, or an argument
 * of another call such as `.map(walk)` or `setTimeout(tick)`. Passing a handler to `off`, `removeListener` or a set's `delete` detaches
 * it and is not a call.
 *
 * @param {any} identifier - A reference to a function definition.
 * @returns {boolean} Whether the reference may invoke the function.
 */
const invokesFunction = (identifier) => {
    const parent = identifier.parent;
    if (parent.type === 'MemberExpression') return parent.object === identifier;
    if (parent.type !== 'CallExpression') return false;
    if (parent.callee === identifier) return true;
    const method = parent.callee.type === 'MemberExpression' ? propertyName(parent.callee) : undefined;
    return !detachers.has(method ?? '');
};

/**
 * Tell whether a call is a combinator on an Effect-family namespace, such as `Effect.flatMap` or `Schema.suspend`.
 *
 * @param {any} node - Parent of a reference.
 * @returns {boolean} Whether the reference is an argument of such a call.
 */
const isEffectCombinatorArgument = (node) =>
    node.type === 'CallExpression' &&
    node.callee.type === 'MemberExpression' &&
    node.callee.object.type === 'Identifier' &&
    effectNamespaces.has(node.callee.object.name);

/**
 * Tell whether a reference to a value (not a function) runs that value again: it is called, delegated to with
 * `yield*`, returned from a nested function, or handed to an Effect-family combinator. Reading a timer handle to
 * clear it, or a record to inspect it, is not recursion.
 *
 * @param {any} identifier - A reference to a value definition.
 * @returns {boolean} Whether the reference re-enters the value.
 */
const reentersValue = (identifier) => {
    const parent = identifier.parent;
    const reruns =
        (parent.type === 'CallExpression' && parent.callee === identifier) ||
        (parent.type === 'YieldExpression' && parent.delegate) ||
        parent.type === 'ReturnStatement' ||
        (parent.type === 'ArrowFunctionExpression' && parent.body === identifier);
    return reruns || isEffectCombinatorArgument(parent);
};

/**
 * List the references inside a node that re-enter a definition: any runtime read of a function, or a re-entering
 * use of a value such as `Effect.suspend(() => loop)`. The definition's own declaration is not a reference.
 *
 * @param {{ variable: any, callable: boolean }} target - The definition that may be re-entered.
 * @param {any} node - Node whose range bounds the search.
 * @returns {any[]} The referencing identifiers.
 */
const reentriesInside = (target, node) =>
    target.variable.references
        .filter(
            /**
             * Keep a runtime read inside the node that re-enters the definition; type queries do not execute.
             *
             * @param {any} reference - One reference to the variable.
             * @returns {boolean} Whether it re-enters the definition from inside the node.
             */
            (reference) =>
                reference.isValueReference !== false &&
                reference.init !== true &&
                within(reference.identifier, node) &&
                (target.callable ? invokesFunction(reference.identifier) : reentersValue(reference.identifier))
        )
        .map(
            /**
             * Report at the referencing identifier.
             *
             * @param {any} reference - One kept reference.
             * @returns {any} Its identifier node.
             */
            (reference) => reference.identifier
        );

/**
 * Collect the definitions reachable from one definition through references in its body, without recursion.
 * The walk visits each definition at most once, so it ends after at most `graph.size` steps.
 *
 * @param {Map<any, Set<any>>} graph - Edges from each definition to the definitions its body references.
 * @param {any} start - Definition to start from.
 * @returns {Set<any>} Every definition reachable from `start` through one or more edges.
 */
const reachable = (graph, start) => {
    const seen = new Set();
    const queue = [...(graph.get(start) ?? [])];
    for (let index = 0; index < queue.length && index <= graph.size * graph.size; index += 1) {
        const next = queue[index];
        if (seen.has(next)) continue;
        seen.add(next);
        queue.push(...(graph.get(next) ?? []));
    }
    return seen;
};

/**
 * Build the reference graph between a file's definitions, leaving out self-edges, which are reported directly.
 *
 * @param {{ variable: any, node: any, callable: boolean }[]} definitions - Function and self-referencing value definitions.
 * @returns {Map<any, Set<any>>} Edges from each definition to the other definitions its body references.
 */
const definitionGraph = (definitions) =>
    new Map(
        definitions.map(
            /**
             * Find the other definitions this definition's body refers to.
             *
             * @param {{ variable: any, node: any }} definition - Source of the edges.
             * @returns {[any, Set<any>]} The definition and its targets.
             */
            (definition) => [
                definition,
                new Set(
                    definitions.filter(
                        /**
                         * Keep another definition referenced inside this one.
                         *
                         * @param {{ variable: any, node: any }} other - Candidate target.
                         * @returns {boolean} Whether this definition's body refers to it.
                         */
                        (other) => other !== definition && reentriesInside(other, definition.node).length > 0
                    )
                ),
            ]
        )
    );

/**
 * Report direct and mutual recursion among the definitions collected from one file.
 *
 * @param {any} context - ESLint rule context for this source file.
 * @param {{ variable: any, node: any, callable: boolean }[]} definitions - Function and self-referencing value definitions.
 */
const judge = (context, definitions) => {
    for (const definition of definitions)
        for (const identifier of reentriesInside(definition, definition.node))
            context.report({ node: identifier, messageId: 'self', data: { name: definition.variable.name } });
    const graph = definitionGraph(definitions);
    for (const definition of definitions) {
        const partners = [...reachable(graph, definition)].filter(
            /**
             * Keep a partner that also reaches back to this definition.
             *
             * @param {any} other - A definition reachable from this one.
             * @returns {boolean} Whether the two lie on one cycle.
             */
            (other) => other !== definition && reachable(graph, other).has(definition)
        );
        if (partners.length > 0)
            context.report({
                node: definition.node,
                messageId: 'mutual',
                data: {
                    name: definition.variable.name,
                    others: partners
                        .map(
                            /**
                             * Quote a partner's name for the message.
                             *
                             * @param {any} other - Another definition on the cycle.
                             * @returns {string} Its quoted variable name.
                             */
                            (other) => `'${other.variable.name}'`
                        )
                        .join(', '),
                },
            });
    }
};

/**
 * Report direct self-reference and mutual recursion between definitions in one file. A function that refers to its
 * own binding (a call, a callback such as `.map(walk)` or a reschedule) and a value whose initializer refers to itself
 * through a nested function (such as `const loop = Effect.suspend(() => loop)`) are direct recursion. Methods calling
 * themselves through `this` are covered too. Definitions that reach each other in a cycle are mutual recursion.
 * Recursion across modules is not followed.
 *
 * @since 0.0.1
 * @example
 * new Linter().verify('const walk = (n) => n && walk(n - 1);', config); // one self report
 */
export const noRecursion = {
    meta: {
        type: 'problem',
        schema: [],
        messages: {
            self: `'{{name}}' refers to itself. ${advice}`,
            mutual: `'{{name}}' is part of a recursion cycle with {{others}}. ${advice}`,
        },
    },
    /**
     * Collect definitions while traversing and judge them once the whole file is known.
     *
     * @param {any} context - ESLint rule context for this source file.
     * @returns {object} The collecting visitors and the final check.
     */
    create(context) {
        const definitions = [];
        const methods = [];
        /**
         * Remember the binding a node names, with the node that bounds its self-references. Parameters are declared by
         * the same function node but are not the function's own binding, so only the named definition is kept.
         *
         * @param {any} declaring - Function or declarator passed to `getDeclaredVariables`.
         * @param {any} body - Node whose range is searched for self-references.
         */
        const record = (declaring, body) => {
            for (const variable of context.sourceCode.getDeclaredVariables(declaring))
                if (
                    variable.defs.some(
                        /**
                         * Keep a function-name or declarator binding, not a parameter.
                         *
                         * @param {any} definition - One definition of the variable.
                         * @returns {boolean} Whether this node defines the variable as its own name.
                         */
                        (definition) => definition.node === declaring && definition.type !== 'Parameter'
                    )
                )
                    definitions.push({ variable, node: body, callable: isFunctionNode(body) });
        };
        /**
         * Track a class or object method so `this.name(...)` inside it can be matched.
         *
         * @param {any} node - Method definition, property or class field.
         */
        const enterMethod = (node) => {
            const name = node.computed ? undefined : node.key?.name;
            if (isFunctionNode(node.value ?? {}) && name) methods.push({ node, name });
        };
        /**
         * Stop tracking a method when its traversal ends.
         *
         * @param {any} node - Method definition, property or class field.
         */
        const exitMethod = (node) => {
            if (methods.at(-1)?.node === node) methods.pop();
        };
        return {
            /**
             * Record a named function declaration, whose name is visible to its own body.
             *
             * @param {any} node - The declaration under inspection.
             */
            FunctionDeclaration(node) {
                record(node, node);
            },
            /**
             * Record a named function expression; its name is visible only inside itself.
             *
             * @param {any} node - The expression under inspection, named or not.
             */
            FunctionExpression(node) {
                if (node.id) record(node, node);
            },
            /**
             * Record a variable whose initializer may call or schedule itself.
             *
             * @param {any} node - The binding and initializer under inspection.
             */
            VariableDeclarator(node) {
                if (node.id.type === 'Identifier' && mayRecurse(node.init)) record(node, node.init);
            },
            MethodDefinition: enterMethod,
            'MethodDefinition:exit': exitMethod,
            Property: enterMethod,
            'Property:exit': exitMethod,
            PropertyDefinition: enterMethod,
            'PropertyDefinition:exit': exitMethod,
            /**
             * Report `this.name` inside the method called `name`.
             *
             * @param {any} node - Member expression that may address the enclosing method.
             */
            MemberExpression(node) {
                const method = methods.at(-1);
                if (method && node.object.type === 'ThisExpression' && propertyName(node) === method.name)
                    context.report({ node, messageId: 'self', data: { name: method.name } });
            },
            /**
             * Judge the file once every definition is known.
             */
            'Program:exit'() {
                judge(context, definitions);
            },
        };
    },
};
