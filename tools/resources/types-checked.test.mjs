/**
 * @file tools/resources/types-checked.test.mjs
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
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import ts from 'typescript';
import { compilerOptions as options, preciseTypes, subtree } from './type-audit.mjs';

/**
 * The checker-based type audits of the resource sources and their emitted declaration. They run apart from the
 * compiler-contract cases in types.test.mjs, so each process holds only its own TypeScript programs (EVE-414).
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const testConfig = ts.readConfigFile(join(root, 'tests/resources/tsconfig.json'), ts.sys.readFile).config;
const testOptions = ts.parseJsonConfigFileContent(testConfig, ts.sys, join(root, 'tests/resources')).options;

/**
 * Report whether a node is a variable, parameter, property or binding declaration whose name the checker types as `any`.
 *
 * @param {ts.Node} node - One syntax node.
 * @param {ts.TypeChecker} checker - The program's type checker.
 * @returns {boolean} Whether the node declares an `any`-typed name.
 */
const isAnyDeclaration = (node, checker) =>
    (ts.isVariableDeclaration(node) ||
        ts.isParameter(node) ||
        ts.isPropertyDeclaration(node) ||
        ts.isPropertySignature(node) ||
        ts.isPropertyAssignment(node) ||
        ts.isShorthandPropertyAssignment(node) ||
        ts.isBindingElement(node)) &&
    (checker.getTypeAtLocation(node.name).flags & ts.TypeFlags.Any) !== 0;

/**
 * List every variable, parameter, property or binding declaration whose checked type is `any`, written or inferred.
 *
 * The syntactic audit only sees written escapes; this pass also catches an unannotated binding that inherits `any`
 * from an untyped value or a library signature.
 *
 * @param {ReadonlyArray<string>} files - Absolute TypeScript paths to check with the resource test compiler options.
 * @returns {Array<string>} One `path:line: declaration` finding per `any`-typed declaration.
 */
const anyDeclarations = (files) => {
    const program = ts.createProgram(files, testOptions);
    const checker = program.getTypeChecker();
    const findings = [];
    for (const file of files) {
        const ast = program.getSourceFile(file);
        assert.ok(ast, file);
        for (const node of subtree(ast))
            if (isAnyDeclaration(node, checker))
                findings.push(
                    `${file}:${ast.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${node.name.getText(ast)}`
                );
    }
    return findings;
};

await test(
    'owned resource TypeScript and emitted contract declarations contain no erasure or unsafe assertions',
    /** Audit the resource sources, every resource test source and the declaration the contracts module actually emits. */ () => {
        const tests = readdirSync(join(root, 'tests/resources/src'))
            .filter(
                /**
                 * Keep TypeScript sources, so a new spec or helper is audited without being listed here.
                 *
                 * @param {string} name - One entry of the resource test source directory.
                 * @returns {boolean} Whether it is a TypeScript source.
                 */
                (name) => name.endsWith('.ts')
            )
            .map(
                /**
                 * Address the test source from the repository root.
                 *
                 * @param {string} name - One TypeScript source name.
                 * @returns {string} Its root-relative path.
                 */
                (name) => `tests/resources/src/${name}`
            );
        assert.ok(tests.includes('tests/resources/src/resource.spec.ts'));
        assert.ok(tests.includes('tests/resources/src/crm-organisation.spec.ts'));
        for (const path of [
            'packages/contracts/src/resource.ts',
            'packages/runtime/src/resource.ts',
            'packages/integrations/sql/src/resource.ts',
            ...tests,
        ])
            preciseTypes(path, readFileSync(join(root, path), 'utf8'));
        assert.deepEqual(
            anyDeclarations(
                tests.map(
                    /**
                     * Address the test source absolutely for the checker program.
                     *
                     * @param {string} source - One root-relative resource test source.
                     * @returns {string} Its absolute path.
                     */
                    (source) => join(root, source)
                )
            ),
            []
        );
        const path = join(root, 'packages/contracts/src/resource.ts');
        const program = ts.createProgram([path], {
            ...options,
            noEmit: false,
            declaration: true,
            emitDeclarationOnly: true,
        });
        assert.equal(ts.getPreEmitDiagnostics(program).length, 0);
        let declarations = 0;
        /**
         * Audit the emitted contracts declaration in memory instead of writing it to disk.
         *
         * @param {string} name - The path the declaration would be written to.
         * @param {string} text - The emitted declaration text.
         */
        const writeFile = (name, text) => {
            if (name.endsWith('/contracts/src/resource.d.ts')) {
                preciseTypes(name, text);
                declarations++;
            }
        };
        const result = program.emit(undefined, writeFile);
        assert.equal(result.emitSkipped, false);
        assert.equal(result.diagnostics.length, 0);
        assert.equal(declarations, 1);
    }
);

await test(
    'checked type audit rejects inferred any bindings and accepts precise inference',
    /** Prove the checker pass fails an evolving and inherited `any` that the syntactic audit passes. */ () => {
        mkdirSync(join(root, '.amp/in'), { recursive: true });
        const directory = mkdtempSync(join(root, '.amp/in/resource-any-'));
        try {
            const negative = join(directory, 'negative.ts');
            const positive = join(directory, 'positive.ts');
            const leak = "let probe;\nprobe = JSON.parse('1');\nexport const leaked = probe;\n";
            writeFileSync(negative, leak);
            writeFileSync(positive, "const value: number = JSON.parse('1');\nexport const kept = value + 1;\n");
            preciseTypes(negative, leak);
            assert.deepEqual(anyDeclarations([negative]), [`${negative}:1: probe`, `${negative}:3: leaked`]);
            assert.deepEqual(anyDeclarations([positive]), []);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }
);
