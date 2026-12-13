/**
 * @file tools/lint/eventiva/jsdoc-contracts.mjs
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

import jsdoc from 'eslint-plugin-jsdoc';

const effectGenCallback =
    'CallExpression[callee.type="MemberExpression"][callee.object.name="Effect"][callee.property.name="gen"] > FunctionExpression';
const permissionPattern = '/^[a-z][a-z0-9-]*(\\.[a-z0-9-]+)+(\\s|$)/';
const contractComment = { context: 'any', comment: 'JsdocBlock:not(:has(JsdocTag[tag="file"]))' };
const bannedJsdocTags = [
    {
        comment: 'JsdocBlock:not(:has(JsdocTag[tag="since"]))',
        context: 'ExportNamedDeclaration[declaration]',
        message: 'Record when this export arrived with @since <package version>.',
    },
    {
        comment: 'JsdocBlock:has(JsdocTag[tag=/^(throws|exception)$/])',
        context: 'any',
        message:
            'Do not use @throws or @exception. Effect code never throws: document each typed failure in the Effect error channel with @fails {ErrorTag} and when it happens.',
    },
    {
        comment: 'JsdocBlock:has(JsdocTag[tag="author"])',
        context: 'any',
        message: 'Do not use @author. Git records who wrote the code.',
    },
    {
        comment: 'JsdocBlock:has(JsdocTag[tag="license"])',
        context: 'any',
        message: 'Do not use @license. The file header holds the licence terms.',
    },
    {
        comment: 'JsdocBlock:has(JsdocTag[tag="version"])',
        context: 'any',
        message:
            'Do not use @version: a hand-written symbol version goes stale. Record when the symbol arrived with @since <package version>.',
    },
    {
        comment: `JsdocBlock:has(JsdocTag[tag="access"]:not([description=${permissionPattern}]))`,
        context: 'any',
        message:
            'Write @access as the resource or action permission a caller must hold, dotted and lower case (for example @access inventory.catalogue.write), never a role or a TypeScript visibility.',
    },
];
/**
 * The JSDoc contract applied to adopted globs: a complete sentence for every callable contract, parameter and
 * return value, an example for each export, and the house bans on throws, authors, licences and versions.
 *
 * @since 0.0.1
 * @example
 * export default [{ files: jsdocAdoptedFiles, ...jsdocContracts }];
 */
export const jsdocContracts = {
    plugins: { jsdoc },
    settings: {
        jsdoc: {
            mode: 'typescript',
            tagNamePreference: { arg: 'param', argument: 'param', return: 'returns', emits: 'fires' },
        },
    },
    rules: {
        'jsdoc/require-jsdoc': [
            'error',
            {
                require: {
                    ArrowFunctionExpression: false,
                    ClassDeclaration: true,
                    ClassExpression: true,
                    FunctionDeclaration: true,
                    FunctionExpression: true,
                    MethodDefinition: true,
                },
                contexts: [
                    ':matches(ArrowFunctionExpression)',
                    'TSInterfaceDeclaration',
                    'TSTypeAliasDeclaration',
                    'TSMethodSignature',
                    'TSDeclareFunction',
                    'ExportNamedDeclaration',
                    'ExportDefaultDeclaration',
                ],
                checkAllFunctionExpressions: true,
                exemptEmptyConstructors: false,
                exemptEmptyFunctions: false,
            },
        ],
        'jsdoc/require-description': ['error', { contexts: [contractComment] }],
        'jsdoc/match-description': [
            'error',
            {
                contexts: [contractComment],
                matchDescription:
                    '^\\s*(?:-\\s*)?[\\p{Upper}`][\\s\\S]*[.!?](?:\\s+@agent-optimization\\s[^\\n]*)?\\s*$',
                tags: { param: true, returns: true, template: true, fails: true, fires: true, yields: true },
                message:
                    'Write a complete sentence with an initial capital and closing punctuation; explain the contract rather than repeating the name.',
            },
        ],
        'jsdoc/informative-docs': ['error', { aliases: { run: ['runs', 'running'], main: ['entry', 'point'] } }],
        'jsdoc/no-blank-block-descriptions': 'error',
        'jsdoc/require-param': [
            'error',
            {
                contexts: [
                    `:not(${effectGenCallback}):matches(ArrowFunctionExpression, FunctionDeclaration, FunctionExpression, TSDeclareFunction, TSMethodSignature)`,
                ],
            },
        ],
        'jsdoc/require-param-description': 'error',
        'jsdoc/check-param-names': 'error',
        'jsdoc/require-returns': [
            'error',
            {
                contexts: [
                    `:not(${effectGenCallback}):matches(ArrowFunctionExpression, FunctionDeclaration, FunctionExpression, TSDeclareFunction, TSMethodSignature)`,
                ],
            },
        ],
        'jsdoc/require-returns-description': 'error',
        'jsdoc/require-yields': [
            'error',
            {
                contexts: [
                    `FunctionDeclaration[generator=true], :not(${effectGenCallback})FunctionExpression[generator=true]`,
                ],
            },
        ],
        'jsdoc/check-tag-names': [
            'error',
            { definedTags: ['comment', 'fails', 'file', 'internal', 'agent-optimization'] },
        ],
        'jsdoc/no-types': 'error',
        'jsdoc/valid-types': 'error',
        'jsdoc/require-template': 'error',
        'jsdoc/empty-tags': 'error',
        'jsdoc/check-alignment': 'error',
        'jsdoc/multiline-blocks': 'error',
        'jsdoc/tag-lines': ['error', 'never', { startLines: 1 }],
        'jsdoc/no-restricted-syntax': ['error', { contexts: bannedJsdocTags }],
        'jsdoc/require-example': [
            'error',
            {
                enableFixer: false,
                contexts: [
                    'ExportNamedDeclaration',
                    'ExportDefaultDeclaration',
                    ':matches(ExportNamedDeclaration,ExportDefaultDeclaration) > ClassDeclaration > ClassBody > MethodDefinition:not([accessibility="private"]):not([accessibility="protected"]):not([key.type="PrivateIdentifier"])',
                    'ExportNamedDeclaration > TSInterfaceDeclaration > TSInterfaceBody > TSMethodSignature',
                ],
            },
        ],
    },
};
