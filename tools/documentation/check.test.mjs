/**
 * @file tools/documentation/check.test.mjs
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

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectSource, isEditableTypeScript, usefulDescription } from './check.mjs';

const contract = '/** Preserve tenant boundaries before exposing records to an observer. */';
/**
 * Inspect a TypeScript fixture as if it were the file `fixture.ts`.
 *
 * @param {string} source - The fixture source text.
 * @returns {object[]} Every documentation finding the checker reports for it.
 */
const findings = (source) => inspectSource('fixture.ts', source);

for (const [name, source, count = 1] of [
    ['function declaration', 'function read() { return 1; }'],
    ['named expression', 'const read = function inner() { return 1; };'],
    ['anonymous expression', 'const read = function () { return 1; };'],
    ['arrow', 'const read = () => 1;'],
    ['parenthesized arrow', 'const read = (() => 1);'],
    ['async arrow', 'const read = async () => 1;'],
    ['generator callback', 'Effect.gen(function* () { yield* Effect.void; });'],
    ['nested callback', `${contract} const read = () => values.map(value => value.id);`],
    ['class', 'class Registry {}'],
    ['class expression', 'const Registry = class {};'],
    ['interface', 'interface Registry { readonly id: string; }'],
    ['object method', 'const registry = { read() { return 1; } };'],
    ['object arrow property', 'const registry = { read: () => 1 };'],
    [
        'class members',
        `${contract} class Registry { constructor() {} read() {} get id() { return 1; } set id(value: number) {} }`,
        4,
    ],
    ['interface method', `${contract} interface Registry { read(): number; }`],
    ['property function type', `${contract} interface Registry { read: () => number; }`],
    ['call signature', `${contract} interface Registry { (): number; }`],
    ['construct signature', `${contract} interface Registry { new (): Registry; }`],
    ['function type alias', 'type Read = () => number;'],
    ['constructor type alias', 'type Registry = new () => object;'],
    ['parameter function type', `${contract} function read(callback: () => void) {}`],
    ['variable function type', 'let read: () => void;'],
    ['overloads', 'function read(id: string): string; function read(id: number): number;', 2],
]) {
    await test(
        `requires a separate contract for ${name}`,
        /** Count the missing-contract findings for the undocumented fixture. */ () => {
            assert.equal(
                findings(source).filter(
                    /**
                     * Keep only findings for a missing contract.
                     *
                     * @param {object} finding - One checker finding.
                     * @returns {boolean} Whether its rule is `missing-jsdoc`.
                     */
                    (finding) => finding.rule === 'missing-jsdoc'
                ).length,
                count
            );
        }
    );
}

for (const [name, source] of [
    ['exported generic binding', `${contract} export const read = <T>(value: T): T => value;`],
    ['default declaration', `${contract} export default function read() { return 1; }`],
    ['parenthesized expression', `${contract} const read = (function () { return 1; });`],
    ['anonymous inline callback', `values.map(${contract} (value) => value.id);`],
    ['generator callback', `Effect.gen(${contract} function* () { yield* Effect.void; });`],
    ['object arrow binding', `const registry = { ${contract} read: () => 1 };`],
    ['object method', `const registry = { ${contract} read() { return 1; } };`],
    [
        'class and members',
        `${contract} class Registry { ${contract} constructor() {} ${contract} get id() { return 1; } ${contract} set id(value: number) {} }`,
    ],
    ['function type alias', `${contract} type Read = () => number;`],
    ['parameter function type', `${contract} function read(${contract} callback: () => void) {}`],
    ['variable function type', `${contract} let read: () => void;`],
    ['typed callable initializer', `${contract} const read: () => number = ${contract} () => 1;`],
    ['call signature', `${contract} interface Registry { ${contract} (): number; }`],
    [
        'internal contract',
        '/** @internal Trusted SQL composition only; never create an independent transaction root. */ const compose = () => 1;',
    ],
    [
        'required vendor boundary marker',
        `${contract}\n// effect-boundary: only the approved SDK constructs this client.\nconst read = () => 1;`,
    ],
]) {
    await test(
        `accepts useful attached JSDoc on ${name}`,
        /** Expect no findings for the documented fixture. */ () => {
            assert.deepEqual(findings(source), []);
        }
    );
}

await test(
    'rejects licence headers, ordinary comments, tags alone, placeholders and name-only repetition',
    /** Attach each unhelpful comment to a function and expect it to be flagged. */ () => {
        for (const doc of [
            '/** @file fixture.ts\n * Preserve tenant boundaries before exposing records to an observer. */',
            '// Preserve tenant boundaries before exposing records to an observer.\n',
            '/** @param value - Preserve tenant boundaries before exposing records to an observer. */',
            '/** TODO Preserve tenant boundaries before exposing records to an observer. */',
            '/** Read read read read read read function. */',
        ])
            assert.ok(['missing-jsdoc', 'review-jsdoc'].includes(findings(`${doc}\nconst read = () => 1;`)[0]?.rule));
        assert.equal(usefulDescription('Normalize locale tags.', 'normalizeLocale'), true);
        assert.deepEqual(findings('/** Normalize locale tags. */ const normalizeLocale = () => 1;'), []);
    }
);

await test(
    'does not borrow a sibling, enclosing contract or multi-declaration statement comment',
    /** Place one contract before several functions and count the uncovered ones. */ () => {
        assert.equal(findings(`${contract} const first = () => 1; const second = () => 2;`).length, 1);
        assert.equal(findings(`${contract} const first = () => 1, second = () => 2;`).length, 2);
        assert.equal(findings(`${contract} class Registry { read() {} }`).length, 1);
    }
);

await test(
    'retired review-internal-rationale: complex bodies with attached JSDoc pass without inline comments',
    /** Check documented bodies of growing complexity raise no rationale finding. */ () => {
        for (const body of [
            'const value = decode(); return authorize(value);',
            'if (denied) return 0; return read();',
            'switch (value.kind) { case "public": publish(value); return true; default: return false; }',
        ]) {
            assert.deepEqual(findings(`${contract} function read(value) { ${body} }`), [], body);
        }
        const nested = findings(
            `${contract} function read() { const inner = () => { const value = decode(); return authorize(value); }; return finish(inner()); }`
        );
        assert.deepEqual(
            nested.map(
                /**
                 * Keep only the name and rule of a finding.
                 *
                 * @param {object} finding - One checker finding.
                 * @returns {{ name: string, rule: string }} The fields the assertion compares.
                 */
                (finding) => ({ name: finding.name, rule: finding.rule })
            ),
            [{ name: 'inner', rule: 'missing-jsdoc' }]
        );
        for (const expression of [
            '() => 1',
            '() => ({ id: 1 })',
            '() => { return 1; }',
            '() => { const value = 1; return value; }',
            '() => { if (denied) return 0; }',
            '() => { if (denied) { return 0; } }',
        ]) {
            assert.deepEqual(findings(`${contract} const read = ${expression};`), []);
            assert.deepEqual(
                findings(`const read = ${expression};`).map(
                    /**
                     * Read the rule of a finding.
                     *
                     * @param {object} f - One checker finding.
                     * @returns {string} Its rule name.
                     */
                    (f) => f.rule
                ),
                ['missing-jsdoc']
            );
        }
    }
);

await test(
    'exact finding identity survives prose/line shifts but not changed code, names or duplicate additions',
    /** Compare finding identities across shifted, edited, renamed and duplicated code. */ () => {
        const first = findings('const read = (value: string) => value;');
        const shifted = findings('\n// Existing surrounding context.\nconst read = (value: string) => value;');
        assert.equal(first[0].id, shifted[0].id);
        assert.notEqual(first[0].id, findings('const read = (value: string) => value.trim();')[0].id);
        assert.notEqual(first[0].id, findings('const write = (value: string) => value;')[0].id);
        const duplicate = findings('values.map(value => value.id); values.map(value => value.id);');
        assert.notEqual(duplicate[0].id, duplicate[1].id);
    }
);

await test(
    'finding identity uses parser context across interpolated template tails',
    /** Compare identities when a comment shifts the code and when the template changes. */ () => {
        const before =
            'const read = () => { const query = sql`select ${table} where id = ${id}`; return finish(query); };';
        const shifted = before.replace('; return', ';\n/* Context retained for the next review. */\nreturn');
        const id = findings(before).find(
            /**
             * Select the missing-contract finding.
             *
             * @param {object} finding - One checker finding.
             * @returns {boolean} Whether its rule is `missing-jsdoc`.
             */
            (finding) => finding.rule === 'missing-jsdoc'
        ).id;
        assert.equal(
            id,
            findings(shifted).find(
                /**
                 * Select the missing-contract finding.
                 *
                 * @param {object} finding - One checker finding.
                 * @returns {boolean} Whether its rule is `missing-jsdoc`.
                 */
                (finding) => finding.rule === 'missing-jsdoc'
            ).id
        );
        for (const changed of [
            before.replace('${table}', '${otherTable}'),
            before.replace('where id =', 'where key ='),
            before.replace('${id}', '${id + 1}'),
            before.replace('return finish(query)', 'return finish(query, 1)'),
        ])
            assert.notEqual(
                id,
                findings(changed).find(
                    /**
                     * Select the missing-contract finding.
                     *
                     * @param {object} finding - One checker finding.
                     * @returns {boolean} Whether its rule is `missing-jsdoc`.
                     */
                    (finding) => finding.rule === 'missing-jsdoc'
                ).id
            );
    }
);

await test(
    'parser-context identities ignore nested contracts but retain contextual literal contents',
    /** Compare identities of regex, JSX and nested template fixtures with and without a nested contract. */ () => {
        for (const [file, before, changed] of [
            ['fixture.ts', 'const read = () => /[/*]/gu.test(value);', 'const read = () => /[/*]/g.test(value);'],
            ['fixture.tsx', 'const read = () => <Text>{value}</Text>;', 'const read = () => <Text>{other}</Text>;'],
            ['fixture.ts', 'const read = () => `${`${value}`}`;', 'const read = () => `${`${other}`}`;'],
        ]) {
            const id = inspectSource(file, before)[0].id;
            const documented = before.replace('() =>', '() => /* Retain the original contextual tokens. */');
            assert.equal(id, inspectSource(file, documented)[0].id);
            assert.notEqual(id, inspectSource(file, changed)[0].id);
        }
        const before = 'const read = () => values.map(value => value.id);';
        const documented = before.replace('value =>', `${contract} value =>`);
        assert.equal(findings(before)[0].id, findings(documented)[0].id);
    }
);

await test(
    'internal legacy fingerprints change only identities, never classification or order',
    /** Inspect one fixture with current and legacy fingerprints. */ () => {
        const source =
            'const read = () => { const query = sql`select ${table} where id = ${id}`; return finish(query); };';
        const current = inspectSource('fixture.ts', source);
        const legacy = inspectSource('fixture.ts', source, { internalLegacyFingerprint: true });
        /**
         * Strip the identity from every finding so only classification and order remain.
         *
         * @param {object[]} entries - Findings from one inspection.
         * @returns {object[]} The same findings without their `id`.
         */
        const metadata = (entries) =>
            entries.map(
                /**
                 * Drop the identity of one finding.
                 *
                 * @param {object} finding - One checker finding.
                 * @param {string} finding.id - Its fingerprint identity, which is discarded.
                 * @returns {object} The remaining fields of the finding.
                 */
                ({ id: _id, ...entry }) => entry
            );
        assert.deepEqual(metadata(current), metadata(legacy));
        assert.notEqual(current[0].id, legacy[0].id);
    }
);

await test(
    'parses TSX and rejects malformed TypeScript without skipping its declarations',
    /** Inspect a documented TSX view and an unparsable fixture. */ () => {
        assert.deepEqual(inspectSource('fixture.tsx', `${contract} const View = () => <Text>Content</Text>;`), []);
        assert.ok(
            findings('const read = ( => 1;').some(
                /**
                 * Detect a parse failure finding.
                 *
                 * @param {object} f - One checker finding.
                 * @returns {boolean} Whether its rule is `parse-error`.
                 */
                (f) => f.rule === 'parse-error'
            )
        );
    }
);

await test(
    'covers editable declarations, configs, tests, examples and tools; excludes only history/vendor/output',
    /** Classify editable and excluded paths. */ () => {
        for (const file of [
            'packages/a/src/a.ts',
            'apps/a/src/a.tsx',
            'tests/a/a.spec.ts',
            'ai-docs/src/a.ts',
            'tools/a.ts',
            'scripts/a.cts',
            'types/ambient.d.ts',
            'tests/boundaries/fixtures/a.ts',
            'vitest.shared.ts',
            '.agents/skills/local/example.ts',
        ]) {
            assert.equal(isEditableTypeScript(file), true, file);
        }
        for (const file of [
            'Examples/a.ts',
            'examples/a.ts',
            'externals/a.ts',
            'node_modules/a.ts',
            'apps/a/dist/a.d.ts',
            'apps/a/.expo/types/a.ts',
            '.claude/skills/a.ts',
            '.cursor/commands/a.ts',
            'graphify-out/a.ts',
            '.amp/in/a.ts',
            'a.js',
            'a.md',
        ]) {
            assert.equal(isEditableTypeScript(file), false, file);
        }
    }
);
