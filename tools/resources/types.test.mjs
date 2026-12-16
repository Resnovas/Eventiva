/**
 * @file tools/resources/types.test.mjs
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
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { ESLint } from 'eslint';
import ts from 'typescript';
import { compilerOptions as options, preciseTypes } from './type-audit.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const prefix = `import { Effect } from 'effect';
import { declareResource, contributeFields, decodeResource, validateDefinition, type Resources } from ${JSON.stringify(join(root, 'packages/contracts/src/resource.ts'))};
const contact = declareResource({id:'crm.contact',owner:'crm',moduleVersion:'1.0.0',fields:{name:{type:'text',optional:false},seats:{type:'integer',optional:false}}});
declare const resource: Effect.Effect.Success<typeof contact>;
declare const api: Resources['Type'];
void contributeFields; void decodeResource; void validateDefinition;
`;
const cases = [
    [
        'valid typed feature calls and contribution',
        `[api.create(resource,'id',{name:'One',seats:3}), api.query(resource,{where:{field:'seats',equals:4},limit:2}), Effect.map(contributeFields(resource,{owner:'extra',moduleVersion:'1.0.0',fields:{tag:{type:'text',optional:true}}}),r=>api.create(r,'id',{name:'One',seats:3,tag:'extra'}))];`,
        undefined,
    ],
    ['missing required field', `api.create(resource,'id',{name:'One'});`, 2345],
    ['wrong primitive', `api.update(resource,'id',1,{name:false});`, 2322],
    ['unknown query field', `api.query(resource,{where:{field:'missing',equals:4},limit:2});`, 2322],
    ['uncorrelated query value', `api.query(resource,{where:{field:'seats',equals:'four'},limit:2});`, 2322],
    ['SQL escape hatch', `api.sql;`, 2339],
    ['no delete operation', `api.delete;`, 2339],
    ['no drop operation', `api.drop;`, 2339],
    ['no reset operation', `api.reset;`, 2339],
    [
        'partial decoder is not a full record',
        `Effect.map(decodeResource(resource,{},true),value=>{const required:string=value.name;return required;});`,
        2322,
    ],
    ['definition ingress is a concrete declaration', `validateDefinition('not a declaration');`, 2345],
    ['record ingress is a JSON object, not an erased scalar', `decodeResource(resource,7);`, 2345],
    [
        'full decoder preserves required field outputs',
        `Effect.map(decodeResource(resource,{name:'One',seats:3}),value=>{const name:string=value.name;const seats:number=value.seats;return {name,seats};});`,
        undefined,
    ],
];
/**
 * Keep only errors, ignoring suggestions and messages.
 *
 * @param {ts.Diagnostic} diagnostic - One pre-emit diagnostic.
 * @returns {boolean} Whether it is an error.
 */
const isError = (diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error;

/**
 * Wrap a computation so the first successful call runs it and every later call returns the same result.
 *
 * @param {() => any} compute - The computation to run once.
 * @returns {() => any} A function returning the computation's result, computing it on first use.
 */
const once = (compute) => {
    const memo = [];
    return (
        /**
         * Return the remembered result, computing it when no call has succeeded yet.
         *
         * @returns {any} The computation's result.
         */
        () => {
            if (memo.length === 0) memo.push(compute());
            return memo[0];
        }
    );
};

/**
 * Compile every case once, in one program, and keep each case's errors.
 *
 * Each case is its own module, so one program checks it exactly as a program of its own would;
 * building the shared contracts and Effect types once instead of once per case is what makes this
 * fast. A case's errors are its own file's plus any in the files every case imports, which is what
 * the whole-program diagnostics of a single-case program contained.
 *
 * @returns {Map<number, { path: string, diagnostics: Array<ts.Diagnostic> }>} Each case's file and errors, by case index.
 */
const buildCases = () => {
    mkdirSync(join(root, '.amp/in'), { recursive: true });
    const directory = mkdtempSync(join(root, '.amp/in/resource-types-'));
    try {
        const paths = cases.map(
            /**
             * Write one case to its own module.
             *
             * @param {[string, string, number | undefined]} entry - The case name, body and expected code.
             * @param {number} index - The case's position.
             * @returns {string} The module's path.
             */
            ([, body], index) => {
                const path = join(directory, `case-${index}.mts`);
                writeFileSync(path, prefix + 'export const result = ' + body);
                return path;
            }
        );
        const program = ts.createProgram(paths, options);
        const own = new Set(paths);
        const shared = program
            .getSourceFiles()
            .filter(
                /**
                 * Keep the files the cases import, not the cases themselves.
                 *
                 * @param {ts.SourceFile} file - One program file.
                 * @returns {boolean} Whether it is shared by every case.
                 */
                (file) => !own.has(file.fileName)
            )
            .flatMap(
                /**
                 * Collect one shared file's errors.
                 *
                 * @param {ts.SourceFile} file - One shared file.
                 * @returns {Array<ts.Diagnostic>} Its errors.
                 */
                (file) => ts.getPreEmitDiagnostics(program, file).filter(isError)
            );
        return new Map(
            paths.map(
                /**
                 * Pair a case with its errors and the shared ones.
                 *
                 * @param {string} path - One case module.
                 * @param {number} index - The case's position.
                 * @returns {[number, { path: string, diagnostics: Array<ts.Diagnostic> }]} The map entry.
                 */
                (path, index) => [
                    index,
                    {
                        path,
                        diagnostics: [
                            ...ts.sortAndDeduplicateDiagnostics([
                                ...ts.getPreEmitDiagnostics(program, program.getSourceFile(path)).filter(isError),
                                ...shared,
                            ]),
                        ],
                    },
                ]
            )
        );
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
};

/** The compiled cases, built by {@link buildCases} on first use and shared by every case's test. */
const compileCases = once(buildCases);

for (const [index, [name, , code]] of cases.entries())
    await test(
        `resource compiler contract: ${name}`,
        /** Compile the case against the real contracts and expect its exact diagnostic, or none. */ () => {
            const { path, diagnostics } = compileCases().get(index);
            assert.equal(
                diagnostics.length,
                code === undefined ? 0 : 1,
                ts.formatDiagnosticsWithColorAndContext(diagnostics, {
                    /**
                     * Report the repository root as the working directory, so paths print relative to it.
                     *
                     * @returns {string} The repository root.
                     */
                    getCurrentDirectory: () => root,
                    /**
                     * Keep file names as given, since the test paths are already canonical.
                     *
                     * @param {string} file - A diagnostic's file name.
                     * @returns {string} The same name.
                     */
                    getCanonicalFileName: (file) => file,
                    /**
                     * Separate formatted diagnostics with a line feed.
                     *
                     * @returns {string} A single newline character.
                     */
                    getNewLine: () => '\n',
                })
            );
            if (code !== undefined) {
                assert.equal(diagnostics[0].code, code);
                assert.equal(diagnostics[0].file.fileName, path);
            }
        }
    );

await test(
    'strict type audit rejects erasure, casts, non-null, placeholders and suppressions',
    /** Prove the audit fails each unsafe shape and passes a precise one. */ () => {
        for (const source of [
            'type T = any',
            'type T = unknown',
            'type T = object',
            'type T = {}',
            'type T = Object',
            'type T = Function',
            'const x = value as string',
            'const x = value!',
            '// @ts-ignore\nconst x = 1',
        ])
            assert.throws(
                /** Audit one unsafe snippet, which must fail. */ () => {
                    preciseTypes('negative.ts', source);
                }
            );
        preciseTypes('positive.ts', 'type T = {readonly value:string}; const x = {value:"one"} as const');
    }
);

await test(
    'every active tracked tsconfig enforces strict type flags and ESLint rejects explicit any',
    /** Verify strict compiler flags across all active tsconfigs and the computed ESLint no-explicit-any error level. */ async () => {
        const tracked = execFileSync('git', ['ls-files', '*tsconfig*.json'], { cwd: root, encoding: 'utf8' })
            .split('\n')
            .filter(
                /**
                 * Exclude archived historical snapshots, vendored trees and test fixture stubs.
                 *
                 * @param {string} file - Tracked repository-relative tsconfig path.
                 * @returns {boolean} True when the tsconfig governs active workspace code.
                 */
                (file) =>
                    file.length > 0 &&
                    !file.startsWith('examples/') &&
                    !file.startsWith('externals/') &&
                    !file.startsWith('tests/boundaries/fixtures/')
            );
        assert.ok(tracked.length > 0, 'expected tracked active tsconfig files');
        for (const file of tracked) {
            const full = join(root, file);
            const parsed = ts.readConfigFile(full, ts.sys.readFile);
            assert.equal(parsed.error, undefined, `${file}: failed to read tsconfig`);
            const resolved = ts.parseJsonConfigFileContent(parsed.config, ts.sys, dirname(full));
            for (const flag of ['strict', 'noUncheckedIndexedAccess', 'exactOptionalPropertyTypes']) {
                assert.equal(resolved.options[flag], true, `${file} must resolve ${flag} to true`);
            }
            assert.notEqual(resolved.options.noImplicitAny, false, `${file} must not disable noImplicitAny`);
            assert.notEqual(resolved.options.strictNullChecks, false, `${file} must not disable strictNullChecks`);
        }
        const eslint = new ESLint({ cwd: root });
        const computed = await eslint.calculateConfigForFile(join(root, 'packages/contracts/src/action.ts'));
        const rule = computed?.rules?.['@typescript-eslint/no-explicit-any'];
        const severity = Array.isArray(rule) ? rule[0] : rule;
        assert.ok(
            severity === 2 || severity === 'error',
            `expected @typescript-eslint/no-explicit-any at error, got ${JSON.stringify(rule)}`
        );
    }
);
