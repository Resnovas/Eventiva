/**
 * @file tools/resources/type-audit.mjs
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

import { strict as assert } from 'node:assert';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/**
 * The syntactic type audit and the compiler options the resource type tests share. The tests live in two files, so
 * each runs in its own process and holds only its own TypeScript programs (EVE-414).
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const config = ts.readConfigFile(join(root, 'tsconfig.base.json'), ts.sys.readFile).config;

/**
 * The base compiler options, without emit, for programs that check workspace sources from the repository root.
 *
 * @since 0.0.1
 * @example
 * ts.createProgram([join(root, 'packages/contracts/src/resource.ts')], compilerOptions);
 */
export const compilerOptions = {
    ...ts.parseJsonConfigFileContent(config, ts.sys, root).options,
    composite: false,
    noEmit: true,
    emitDeclarationOnly: false,
    rewriteRelativeImportExtensions: false,
    rootDir: root,
};

/** The most syntax nodes one audited file may hold; a larger tree fails the audit rather than being cut short. */
const MAX_AUDIT_NODES = 2_000_000;

/**
 * List a node and every node below it in depth-first source order, walking an explicit stack capped at
 * {@link MAX_AUDIT_NODES} nodes.
 *
 * @param {ts.Node} top - The subtree to list.
 * @returns {Array<ts.Node>} The root and its descendants, parents before children, siblings in source order.
 * @since 0.0.1
 * @example
 * subtree(ts.createSourceFile('a.ts', 'const a = 1', ts.ScriptTarget.Latest, true)).length; // 7
 */
export const subtree = (top) => {
    const nodes = [];
    const stack = [top];
    while (stack.length > 0 && nodes.length < MAX_AUDIT_NODES) {
        const node = stack.pop();
        nodes.push(node);
        const children = [];
        ts.forEachChild(
            node,
            /**
             * Collect one child; returning nothing keeps `forEachChild` iterating.
             *
             * @param {ts.Node} child - One direct child.
             * @returns {void} Nothing.
             */
            (child) => {
                children.push(child);
            }
        );
        stack.push(...children.reverse());
    }
    if (stack.length > 0) throw new Error(`Type audit exceeded ${MAX_AUDIT_NODES} syntax nodes`);
    return nodes;
};

/**
 * Report whether a node writes `any`, `unknown`, `object`, `{}`, `Object`, `Function`, a cast or a non-null assertion.
 *
 * @param {ts.Node} node - One syntax node.
 * @param {ts.SourceFile} ast - The file the node belongs to, used to read type text.
 * @returns {boolean} Whether the node erases or asserts a type.
 */
const isErasedType = (node, ast) =>
    [ts.SyntaxKind.AnyKeyword, ts.SyntaxKind.UnknownKeyword, ts.SyntaxKind.ObjectKeyword].includes(node.kind) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isNonNullExpression(node) ||
    (ts.isAsExpression(node) && node.type.getText(ast) !== 'const') ||
    (ts.isTypeLiteralNode(node) && node.members.length === 0) ||
    (ts.isTypeReferenceNode(node) && ['Object', 'Function'].includes(node.typeName.getText(ast)));

/**
 * Assert that TypeScript text has no erased, placeholder or asserted types and no suppression comments.
 *
 * @param {string} path - The file name used to parse the text and label findings.
 * @param {string} text - The TypeScript source or declaration text to audit.
 * @since 0.0.1
 * @example
 * preciseTypes('positive.ts', 'type T = {readonly value:string}');
 */
export const preciseTypes = (path, text) => {
    const ast = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const findings = [];
    for (const node of subtree(ast))
        if (isErasedType(node, ast))
            findings.push(
                `${path}:${ast.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${node.getText(ast)}`
            );
    assert.doesNotMatch(text, /@ts-(?:ignore|nocheck|expect-error)|eslint-disable|@effect-diagnostics[^\n]*:off/);
    assert.deepEqual(findings, []);
};
