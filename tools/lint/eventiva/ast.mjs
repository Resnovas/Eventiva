/**
 * @file tools/lint/eventiva/ast.mjs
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
 * Tell whether a node starts a function body, the boundary a throw or a recursive reference is measured from.
 *
 * @since 0.0.1
 * @param {{ type: string }} node - Any ESTree node.
 * @returns {boolean} Whether it is a function declaration, function expression or arrow function.
 * @example
 * isFunctionNode({ type: 'ArrowFunctionExpression' }); // true
 */
export const isFunctionNode = (node) =>
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression';

/**
 * Read the text of a module specifier written as a string or a template literal without substitutions.
 *
 * @since 0.0.1
 * @param {any} source - Specifier expression, if any.
 * @returns {string | undefined} The specifier text, or undefined for a computed or absent specifier.
 * @example
 * literalText({ type: 'Literal', value: 'effect' }); // 'effect'
 */
export const literalText = (source) => {
    if (source?.type === 'Literal' && typeof source.value === 'string') return source.value;
    if (source?.type === 'TemplateLiteral' && source.expressions.length === 0) return source.quasis[0]?.value.cooked;
    return undefined;
};

/**
 * Read the property a member expression addresses, in dot or literal-bracket form.
 *
 * @since 0.0.1
 * @param {any} node - Member expression under inspection.
 * @returns {string | undefined} The property name, or undefined when it is computed from a runtime value.
 * @example
 * propertyName({ computed: false, property: { type: 'Identifier', name: 'run' } }); // 'run'
 */
export const propertyName = (node) => {
    if (!node.computed && node.property.type === 'Identifier') return node.property.name;
    if (node.computed && node.property.type === 'Literal') return String(node.property.value);
    return undefined;
};

/**
 * Tell whether an identifier refers to a global rather than a local binding of the same name.
 *
 * @since 0.0.1
 * @param {any} context - ESLint rule context for this source file.
 * @param {any} identifier - Identifier occurrence under inspection.
 * @returns {boolean} Whether no local definition resolves it.
 * @example
 * isGlobalReference(context, node.callee); // true for an unshadowed setTimeout
 */
export const isGlobalReference = (context, identifier) =>
    !context.sourceCode.getScope(identifier).references.find(
        /**
         * Locate the reference recorded for this exact identifier rather than matching its text.
         *
         * @param {any} entry - One reference recorded for the identifier's scope.
         * @returns {boolean} Whether it describes the identifier under inspection.
         */
        (entry) => entry.identifier === identifier
    )?.resolved?.defs.length;
