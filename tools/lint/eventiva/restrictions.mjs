/**
 * @file tools/lint/eventiva/restrictions.mjs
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
 * The diagnostic for React lifecycle effects, shared by the import, module and syntax restrictions.
 *
 * @since 0.0.1
 * @example
 * reactLifecycleMessage.startsWith('Initialize'); // true
 */
export const reactLifecycleMessage =
    'Initialize app-owned services in bootstrap before rendering product content. Derive render state or update its owner from events; use named React imports, never useEffect.';
/**
 * Restricted-import entry for `useEffect` and the default React import.
 *
 * @since 0.0.1
 * @example
 * ['error', { paths: [reactLifecycleRestriction] }];
 */
export const reactLifecycleRestriction = {
    name: 'react',
    importNames: ['useEffect', 'default'],
    message: reactLifecycleMessage,
};
const reactDynamicRestriction = {
    selector: 'ImportExpression[source.value="react"]',
    message: reactLifecycleMessage,
};
const noEmptyCatchRestriction = {
    selector: 'CatchClause > BlockStatement[body.length=0]',
    message:
        'Do not swallow errors in an empty catch block. Handle the specific expected error code (for example ENOENT or EBADF) and rethrow all other errors.',
};
/**
 * Restricted-syntax entry banning numeric indexing of `Schema.Union.members`.
 *
 * @since 0.0.1
 * @example
 * ['error', ...baseSyntaxRestrictions, noPositionalUnionMemberIndexRestriction];
 */
export const noPositionalUnionMemberIndexRestriction = {
    selector:
        'MemberExpression[computed=true][property.type="Literal"][property.raw=/^[0-9]+$/][object.type="MemberExpression"][object.computed=false][object.property.name="members"]',
    message:
        'Do not index Schema.Union.members by numeric position. Extract named schema constants and reference them directly in both unions.',
};
/**
 * Restricted-syntax entry banning `Object.setPrototypeOf` and `Reflect.setPrototypeOf` in production sources, where
 * it was used to rebuild a library value from copied private fields.
 *
 * @since 0.0.1
 * @example
 * ['error', ...baseSyntaxRestrictions, noPrototypeRebuildRestriction];
 */
export const noPrototypeRebuildRestriction = {
    selector:
        'CallExpression > MemberExpression.callee[object.name=/^(Object|Reflect)$/][property.name="setPrototypeOf"]',
    message:
        "Do not rebuild library values by copying fields and setting a prototype. Construct them through the library's public API.",
};
const powerOfTenSyntaxRestrictions = [
    {
        selector: 'DoWhileStatement',
        message:
            'Power of Ten R2: a do-while loop has no bound a tool can prove. Use a for loop over a finite collection or with a stated maximum count.',
    },
    {
        selector: 'ForStatement[test=null]',
        message:
            'Power of Ten R2: for (;;) never ends by itself. State the maximum iteration count in the loop condition.',
    },
    {
        selector:
            'Program > VariableDeclaration[kind="let"], Program > ExportNamedDeclaration > VariableDeclaration[kind="let"]',
        message:
            'Power of Ten R6: module-level let is shared mutable state. Keep the value in the function, service or Ref that owns it.',
    },
    {
        selector:
            'ImportExpression[source.type!="Literal"][source.type!="TemplateLiteral"], ImportExpression > TemplateLiteral.source[expressions.length>0]',
        message:
            'Power of Ten R8: a computed import() hides which module runs. Import a fixed specifier, or choose between fixed imports.',
    },
    {
        selector: 'CallExpression > MemberExpression.callee[computed=true][property.type!="Literal"]',
        message:
            'Power of Ten R9: calling through a runtime key hides which function runs. Call the function by name, or switch over a closed set of keys.',
    },
];

/**
 * The restricted-syntax entries every `no-restricted-syntax` declaration must spread: a later declaration replaces
 * the earlier list, so a block that names only its own selectors would silently drop these.
 *
 * @since 0.0.1
 * @example
 * ['error', ...baseSyntaxRestrictions, { selector: 'ExportAllDeclaration', message: 'No barrels.' }];
 */
export const baseSyntaxRestrictions = [
    reactDynamicRestriction,
    noEmptyCatchRestriction,
    ...powerOfTenSyntaxRestrictions,
];

/**
 * Restricted-import entry keeping Eventiva Zod-free.
 *
 * @since 0.0.1
 * @example
 * ['error', { paths: [reactLifecycleRestriction, zodRestriction] }];
 */
export const zodRestriction = { name: 'zod', message: 'Eventiva is Zod-free: use effect/Schema.' };
