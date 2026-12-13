/**
 * @file tools/resources/boundaries.test.mjs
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
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import {
    checkResourceBoundaries,
    checkResourceGraph,
    checkWorkspaceGraph,
    checkTypeEscapes,
    dependencyCycles,
} from './boundaries.mjs';

/**
 * Build a temporary repository from the given files, run every boundary audit over it, hand the results to `run`, then delete it.
 *
 * @param {Record<string, string>} sources - Root-relative file paths and their contents; each named package manifest under `packages` is also linked under `node_modules`.
 * @param {(...results: object[]) => void} run - Receives the source boundary, resource graph, workspace graph, source type, declaration type, emitted graph and emitted boundary results, in that order.
 */
const fixture = (sources, run) => {
    const root = mkdtempSync(join(tmpdir(), 'resource-boundary-'));
    try {
        writeFileSync(
            join(root, 'tsconfig.base.json'),
            JSON.stringify({
                compilerOptions: {
                    module: 'nodenext',
                    moduleResolution: 'nodenext',
                    paths: { '@bridge': ['./bridge.ts'] },
                },
            })
        );
        for (const [path, text] of Object.entries(sources)) {
            mkdirSync(dirname(join(root, path)), { recursive: true });
            writeFileSync(join(root, path), text);
        }
        for (const [path, text] of Object.entries(sources)) {
            if (!path.endsWith('/package.json') || !path.startsWith('packages/')) continue;
            const { name } = JSON.parse(text);
            if (!name) continue;
            const link = join(root, 'node_modules', name);
            mkdirSync(dirname(link), { recursive: true });
            symlinkSync(dirname(join(root, path)), link, 'dir');
        }
        run(
            checkResourceBoundaries(root, { entries: ['feature.ts'] }),
            checkResourceGraph(root, { entries: ['feature.ts'] }),
            checkWorkspaceGraph(root),
            checkTypeEscapes(root, { entries: ['feature.ts'] }),
            checkTypeEscapes(root, { declarations: true }),
            checkWorkspaceGraph(root, { declarations: true }),
            checkResourceBoundaries(root, { declarations: true })
        );
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
};

for (const syntax of [
    `import { SqlClient } from '@effect/sql'`,
    `export type { SqlClient } from '@effect/sql/SqlClient'`,
    `type Client = import('@effect/sql').SqlClient`,
    `import driver = require('pg')`,
    `const driver = require('better-sqlite3')`,
    `const driver = import('mysql2')`,
    `import { resourceProvider } from '@eventiva/integrations.sql/resource'`,
    `import { ResourceDriver as Port } from '@eventiva/contracts/resource'`,
    `import * as Port from '@eventiva/contracts/resource'`,
    `export * from '@eventiva/contracts/resource'`,
    `type Port = import('@eventiva/contracts/resource').ResourceDriver`,
    `import { connect } from 'node:net'`,
    `import(connectionModule)`,
])
    await test(
        `rejects direct/type-graph boundary: ${syntax}`,
        /** Feed the forbidden syntax to the boundary audit as the only feature file. */ () => {
            fixture(
                { 'feature.ts': syntax },
                /**
                 * Expect exactly one boundary violation for the forbidden syntax.
                 *
                 * @param {object} boundary - The source feature-boundary result for `feature.ts`.
                 * @param {object[]} boundary.findings - Its violations, each with a reason and import chain.
                 * @returns {void} Nothing; the assertion throws on failure.
                 */
                ({ findings }) => assert.equal(findings.length, 1)
            );
        }
    );

await test(
    'follows aliases, relative re-exports and type queries transitively',
    /** Hide a SQL driver type behind a path alias, a relative re-export and a nested import type. */ () => {
        fixture(
            {
                'feature.ts': `export type { Port } from '@bridge'`,
                'bridge.ts': `export type { Port } from './nested/port.ts'`,
                'nested/port.ts': `export type Port = import('pg').Client`,
            },

            /**
             * Expect one violation whose chain runs through the alias, the re-export and the nested type query.
             *
             * @param {object} boundary - The source feature-boundary result for `feature.ts`.
             * @param {object[]} boundary.findings - Its violations, each with a reason and import chain.
             */
            ({ findings }) => {
                assert.equal(findings.length, 1);
                assert.equal(findings[0].chain.length, 4);
            }
        );
    }
);

await test(
    'relative paths cannot evade the privileged SQL directory',
    /** Import the SQL integration through a plain relative path. */ () => {
        fixture(
            {
                'feature.ts': `import './packages/integrations/sql/src/resource.ts'`,
                'packages/integrations/sql/src/resource.ts': 'export {}',
            },

            /**
             * Expect the relative import to be reported as reaching the SQL implementation.
             *
             * @param {object} boundary - The source feature-boundary result for `feature.ts`.
             * @param {object[]} boundary.findings - Its violations, each with a reason and import chain.
             * @returns {void} Nothing; the assertion throws on failure.
             */
            ({ findings }) => assert.match(findings[0].reason, /privileged SQL implementation/)
        );
    }
);

for (const syntax of [
    `import { value } from './externals/upstream/library/src/index.ts'`,
    `export type { Value } from './externals/upstream/library/src/index.ts'`,
    `type Value = import('./externals/upstream/library/src/index.ts').Value`,
    `const value = require('./externals/upstream/library/src/index.ts')`,
    `const value = import('./externals/upstream/library/src/index.ts')`,
    `export type { Value } from '@bridge'`,
])
    await test(
        `rejects reference-only source through the resolved graph: ${syntax}`,
        /** Reach vendored upstream source directly or through a bridge alias. */ () => {
            fixture(
                {
                    'feature.ts': syntax,
                    'bridge.ts': `export type { Value } from './externals/upstream/library/src/index.ts'`,
                    'externals/upstream/library/src/index.ts': 'export const value = 1; export type Value = number;',
                },

                /**
                 * Expect one graph violation and no recorded edge into `externals`.
                 *
                 * @param {object} _boundary - The source feature-boundary result for `feature.ts`, unused here.
                 * @param {object} graph - The resource-rooted graph result for `feature.ts`.
                 */
                (_boundary, graph) => {
                    assert.equal(graph.findings.length, 1);
                    assert.match(graph.findings[0].reason, /reference-only upstream source/);
                    assert.equal(
                        graph.edges.some(
                            /**
                             * Detect an edge whose target is reference-only upstream source.
                             *
                             * @param {string[]} edge - A `[from, to]` pair of root-relative paths.
                             * @returns {boolean} Whether the target lies under `externals`.
                             */
                            (edge) => edge[1].startsWith('externals/')
                        ),
                        false
                    );
                }
            );
        }
    );

await test(
    'fails closed on unresolved local types',
    /** Import a type from a local file that does not exist. */ () => {
        fixture(
            { 'feature.ts': `type T = import('./hidden.ts').Client` },
            /**
             * Expect the unresolved local import type to be reported.
             *
             * @param {object} boundary - The source feature-boundary result for `feature.ts`.
             * @param {object[]} boundary.findings - Its violations, each with a reason and import chain.
             * @returns {void} Nothing; the assertion throws on failure.
             */
            ({ findings }) => assert.match(findings[0].reason, /Unresolved/)
        );
    }
);

await test(
    'allows feature contracts and ordinary pure helpers',
    /** Import Effect and a pure relative helper from the feature. */ () => {
        fixture(
            {
                'feature.ts': `import { Effect } from 'effect'; import './pure.ts'`,
                'pure.ts': `export const name = 'safe'`,
            },

            /**
             * Expect no violations for Effect and a pure relative helper.
             *
             * @param {object} boundary - The source feature-boundary result for `feature.ts`.
             * @param {object[]} boundary.findings - Its violations, each with a reason and import chain.
             * @returns {void} Nothing; the assertion throws on failure.
             */
            ({ findings }) => assert.equal(findings.length, 0)
        );
    }
);

await test(
    'allows named feature contracts without exposing the provider namespace',
    /** Import named public contracts from the resource contract module. */ () => {
        fixture(
            {
                'feature.ts': `import { Resources, declareResource } from './packages/contracts/src/resource.ts'`,
                'packages/contracts/src/resource.ts': `export class Resources {}; export const declareResource = () => 1`,
            },

            /**
             * Expect the named contract imports to pass.
             *
             * @param {object} boundary - The source feature-boundary result for `feature.ts`.
             * @param {object[]} boundary.findings - Its violations, each with a reason and import chain.
             * @returns {void} Nothing; the assertion throws on failure.
             */
            ({ findings }) => assert.equal(findings.length, 0)
        );
    }
);

await test(
    'relative type aliases cannot expose the provider port',
    /** Re-export the provider port under another name through a relative path. */ () => {
        fixture(
            {
                'feature.ts': `export type { ResourceDriver as Driver } from './packages/contracts/src/resource.ts'`,
                'packages/contracts/src/resource.ts': `export interface ResourceDriver {}`,
            },

            /**
             * Expect the aliased `ResourceDriver` re-export to be reported once.
             *
             * @param {object} boundary - The source feature-boundary result for `feature.ts`.
             * @param {object[]} boundary.findings - Its violations, each with a reason and import chain.
             * @returns {void} Nothing; the assertion throws on failure.
             */
            ({ findings }) => assert.equal(findings.length, 1)
        );
    }
);

await test(
    'resolved graph rejects a direct self cycle',
    /** Make the feature re-export a type from itself. */ () => {
        fixture(
            { 'feature.ts': `export type { T } from './feature.ts'` },
            /**
             * Expect the self re-export to be reported as a cycle.
             *
             * @param {object} _boundary - The source feature-boundary result for `feature.ts`, unused here.
             * @param {object} graph - The resource-rooted graph result for `feature.ts`.
             * @returns {void} Nothing; the assertion throws on failure.
             */
            (_boundary, graph) => assert.match(graph.findings[0].reason, /cycle/)
        );
    }
);

await test(
    'resolved graph rejects indirect type-only alias and re-export cycles',
    /** Close a cycle through an alias, an import type and a type-only import. */ () => {
        fixture(
            {
                'feature.ts': `export type { T } from '@bridge'`,
                'bridge.ts': `export type T = import('./nested/port.ts').T`,
                'nested/port.ts': `import type { T } from '../feature.ts'`,
            },

            /**
             * Expect the type-only loop back to `feature.ts` to be reported as a cycle.
             *
             * @param {object} _boundary - The source feature-boundary result for `feature.ts`, unused here.
             * @param {object} graph - The resource-rooted graph result for `feature.ts`.
             * @returns {void} Nothing; the assertion throws on failure.
             */
            (_boundary, graph) => assert.match(graph.findings[0].reason, /cycle/)
        );
    }
);

await test(
    'resolved graph allows a positive shared-contract diamond',
    /** Reach one contract module from two branches. */ () => {
        fixture(
            {
                'feature.ts': `import './left.ts'; import './right.ts'`,
                'left.ts': `export type { T } from './contracts.ts'`,
                'right.ts': `type T = import('./contracts.ts').T`,
                'contracts.ts': 'export type T = string',
            },

            /**
             * Expect two paths to one contract to pass with all four edges recorded.
             *
             * @param {object} _boundary - The source feature-boundary result for `feature.ts`, unused here.
             * @param {object} graph - The resource-rooted graph result for `feature.ts`.
             */
            (_boundary, graph) => {
                assert.equal(graph.findings.length, 0);
                assert.equal(graph.edges.length, 4);
            }
        );
    }
);

await test(
    'createRequire constructs a resolver rather than loading its base path',
    /** Call `createRequire` with the module URL. */ () => {
        fixture(
            {
                'feature.ts': `import { createRequire } from 'node:module'; const resolver = createRequire(import.meta.url)`,
            },

            /**
             * Expect no graph violation for constructing a resolver.
             *
             * @param {object} _boundary - The source feature-boundary result for `feature.ts`, unused here.
             * @param {object} graph - The resource-rooted graph result for `feature.ts`.
             * @returns {void} Nothing; the assertion throws on failure.
             */
            (_boundary, graph) => assert.equal(graph.findings.length, 0)
        );
    }
);

await test(
    'workspace graph includes disconnected type-only source cycles',
    /** Add a package-internal type cycle that no feature imports. */ () => {
        fixture(
            {
                'feature.ts': 'export {}',
                'packages/a/src/a.ts': `export type { B } from './b.ts'`,
                'packages/a/src/b.ts': `export type B = import('./a.ts').A`,
            },

            /**
             * Expect the disconnected type cycle to be reported by the workspace graph.
             *
             * @param {object} _boundary - The source feature-boundary result for `feature.ts`, unused here.
             * @param {object} _graph - The resource-rooted graph result for `feature.ts`, unused here.
             * @param {object} workspace - The source workspace graph result.
             * @returns {void} Nothing; the assertion throws on failure.
             */
            (_boundary, _graph, workspace) => assert.match(workspace.findings[0].reason, /cycle/)
        );
    }
);

await test(
    'workspace graph rejects manifest-only cycles even with no source imports',
    /** Declare two packages that depend on each other only in their manifests. */ () => {
        fixture(
            {
                'feature.ts': 'export {}',
                'packages/a/package.json': JSON.stringify({
                    name: '@fixture/a',
                    dependencies: { '@fixture/b': 'workspace:*' },
                }),
                'packages/b/package.json': JSON.stringify({
                    name: '@fixture/b',
                    devDependencies: { '@fixture/a': 'workspace:*' },
                }),
            },

            /**
             * Expect the dependency and devDependency pair to form one closed package cycle.
             *
             * @param {object} _boundary - The source feature-boundary result for `feature.ts`, unused here.
             * @param {object} _graph - The resource-rooted graph result for `feature.ts`, unused here.
             * @param {object} workspace - The source workspace graph result.
             * @returns {void} Nothing; the assertion throws on failure.
             */
            (_boundary, _graph, workspace) =>
                assert.deepEqual(workspace.packageCycles, [['@fixture/a', '@fixture/b', '@fixture/a']])
        );
    }
);

await test(
    'cycle paths are closed and shared dependencies remain acyclic',
    /** Check that cycles repeat their first node and that a diamond or self edge is handled. */ () => {
        assert.deepEqual(
            dependencyCycles([
                ['a', 'c'],
                ['b', 'c'],
            ]),
            []
        );
        assert.deepEqual(
            dependencyCycles([
                ['a', 'b'],
                ['b', 'c'],
                ['c', 'a'],
            ]),
            [['a', 'b', 'c', 'a']]
        );
        assert.deepEqual(dependencyCycles([['self', 'self']]), [['self', 'self']]);
    }
);

for (const syntax of [
    'const value: any = 1',
    'const value: unknown = 1',
    'const value = input as string',
    'const value = <string>input',
    'const value = input!',
    'const value = Schema.Unknown',
    'type Value = Schema.AnyNoContext',
    '// @ts-expect-error\nconst value: string = 1',
])
    await test(
        `rejects authored type escape: ${syntax}`,
        /** Audit the escaping snippet as the only feature file. */ () => {
            fixture(
                { 'feature.ts': syntax },
                /**
                 * Expect at least one type-escape finding.
                 *
                 * @param {object} _boundary - The source feature-boundary result for `feature.ts`, unused here.
                 * @param {object} _graph - The resource-rooted graph result for `feature.ts`, unused here.
                 * @param {object} _workspace - The source workspace graph result, unused here.
                 * @param {object} types - The type-escape audit of `feature.ts`.
                 * @returns {void} Nothing; the assertion throws on failure.
                 */
                (_boundary, _graph, _workspace, types) => assert.ok(types.findings.length > 0)
            );
        }
    );

await test(
    'allows exact generics, safe narrowing and const preservation',
    /** Audit a const assertion, a generic identity function and the word unknown in a string. */ () => {
        fixture(
            {
                'feature.ts': `const value = {name:'safe'} as const; const identity = <A>(input:A):A => input; const label = 'unknown';`,
            },

            /**
             * Expect a clean type audit.
             *
             * @param {object} _boundary - The source feature-boundary result for `feature.ts`, unused here.
             * @param {object} _graph - The resource-rooted graph result for `feature.ts`, unused here.
             * @param {object} _workspace - The source workspace graph result, unused here.
             * @param {object} types - The type-escape audit of `feature.ts`.
             * @returns {void} Nothing; the assertion throws on failure.
             */
            (_boundary, _graph, _workspace, types) => assert.deepEqual(types.findings, [])
        );
    }
);

for (const syntax of [
    `import { Schema as S } from 'effect'; export const payload = S.Unknown;`,
    `import { Schema as S } from 'effect'; export const payload = S.Any;`,
    `import * as S from 'effect/Schema'; export const payload = S.Unknown;`,
    `import { Unknown as Payload } from 'effect/Schema'; export { Payload };`,
    `import { Any as Payload } from 'effect/Schema'; export { Payload as Public };`,
    `export { Unknown as Payload } from 'effect/Schema';`,
    `export { Any as Payload } from 'effect/Schema';`,
    `import type { Schema as S } from 'effect'; export type Payload = S.Schema.AnyNoContext;`,
    `import type { Schema as S } from 'effect/Schema'; export type Payload = S.AnyNoContext;`,
    `export type Payload = import('effect/Schema').Schema.AnyNoContext;`,
    `import type { Unknown as Payload } from 'effect/Schema'; export type Public = Payload;`,
    `import * as E from 'effect'; export const payload = E.Schema.Unknown;`,
])
    await test(
        `rejects erased Effect schema aliases in source and declarations: ${syntax}`,
        /** Audit the erasing schema alias as both authored source and an emitted declaration. */ () => {
            fixture(
                {
                    'feature.ts': syntax,
                    'packages/a/package.json': JSON.stringify({ exports: { './api': { types: './dist/api.d.ts' } } }),
                    'packages/a/dist/api.d.ts': syntax,
                },

                /**
                 * Expect both the source and declaration audits to report an erased schema contract.
                 *
                 * @param {...object} results - The audit results in fixture order; this check reads only `types` (the type-escape audit of `feature.ts`) and `declarations` (the type-escape audit of every emitted package declaration).
                 */
                (...results) => {
                    const [, , , types, declarations] = results;
                    for (const result of [types, declarations])
                        assert.ok(
                            result.findings.some(
                                /**
                                 * Recognise an erased schema finding.
                                 *
                                 * @param {object} finding - One type-escape finding.
                                 * @param {string} finding.reason - Why it was reported.
                                 * @returns {boolean} Whether it is `Erased schema contract`.
                                 */
                                ({ reason }) => reason === 'Erased schema contract'
                            )
                        );
                }
            );
        }
    );

for (const syntax of [
    `import { Schema as S } from 'effect'; export const payload = S.Struct({ name: S.String, count: S.Number }); export type Payload = typeof payload.Type;`,
    `import { String as Text } from 'effect/Schema'; export { Text };`,
    `import { Unknown as Payload, Any } from './application.js'; export { Payload, Any };`,
    `export { Unknown, Any, AnyNoContext } from './application.js';`,
    `const Schema = { Unknown: 'domain', Any: 2, AnyNoContext: true }; export const payload = Schema.Unknown;`,
    `import { Schema as S } from 'effect'; function read(S: { Unknown: string }) { return S.Unknown; } export { read };`,
    `import { Unknown as Payload } from 'effect/Schema'; function read(Payload: string) { return Payload; } export { read };`,
    `import { Schema as S } from 'effect'; namespace Domain { export namespace S { export type AnyNoContext = string; } export type Payload = S.AnyNoContext; }`,
    `import { Schema as S } from 'effect'; const domain = { S: { Unknown: 'domain' } }; export const payload = domain.S.Unknown;`,
])
    await test(
        `allows typed schemas, unrelated names and lexical shadows: ${syntax}`,
        /** Audit the safe snippet as both authored source and an emitted declaration, beside a same-named domain module. */ () => {
            fixture(
                {
                    'feature.ts': syntax,
                    'application.ts': `export const Unknown = 'domain'; export const Any = 2; export type AnyNoContext = string;`,
                    'packages/a/package.json': JSON.stringify({ exports: { './api': { types: './dist/api.d.ts' } } }),
                    'packages/a/dist/api.d.ts': syntax,
                },

                /**
                 * Expect both the source and declaration audits to stay clean.
                 *
                 * @param {...object} results - The audit results in fixture order; this check reads only `types` (the type-escape audit of `feature.ts`) and `declarations` (the type-escape audit of every emitted package declaration).
                 */
                (...results) => {
                    const [, , , types, declarations] = results;
                    assert.deepEqual(types.findings, []);
                    assert.deepEqual(declarations.findings, []);
                }
            );
        }
    );

await test(
    'missing declarations fail closed instead of silently skipping unbuilt APIs',
    /** Declare a package export whose declaration file was never emitted. */ () => {
        fixture(
            {
                'feature.ts': 'export {}',
                'packages/a/package.json': JSON.stringify({ exports: { './api': { types: './dist/api.d.ts' } } }),
            },

            /**
             * Expect the declaration type audit and the emitted graph to report the missing declaration.
             *
             * @param {...object} results - The audit results in fixture order; this check reads only `declarations` (the type-escape audit of every emitted package declaration) and `emitted` (the emitted-declaration workspace graph result).
             */
            (...results) => {
                const [, , , , declarations, emitted] = results;
                assert.equal(declarations.findings[0].reason, 'Missing emitted public declaration');
                assert.equal(emitted.findings[0].reason, 'Missing emitted public declaration');
            }
        );
    }
);

await test(
    'emitted constructor erasure is rejected even when authored roots are clean',
    /** Emit an `any` constructor declaration while the authored feature stays clean. */ () => {
        fixture(
            {
                'feature.ts': 'export {}',
                'packages/a/package.json': JSON.stringify({ exports: { './api': { types: './dist/api.d.ts' } } }),
                'packages/a/dist/api.d.ts': 'declare const Base: new (...args: any[]) => Error;',
            },

            /**
             * Expect only the declaration audit to catch the emitted `any`.
             *
             * @param {...object} results - The audit results in fixture order; this check reads only `types` (the type-escape audit of `feature.ts`) and `declarations` (the type-escape audit of every emitted package declaration).
             */
            (...results) => {
                const [, , , types, declarations] = results;
                assert.deepEqual(types.findings, []);
                assert.equal(declarations.findings[0].reason, 'Erased any/unknown type');
            }
        );
    }
);

/**
 * Write a package manifest whose `./api` export has source, types and default conditions.
 *
 * @param {string} name - The scoped name the manifest declares, such as `@eventiva/a`.
 * @returns {string} The manifest as JSON text.
 */
const declarationPackage = (name) =>
    JSON.stringify({
        name,
        type: 'module',
        exports: {
            './api': {
                '@eventiva/source': './src/api.ts',
                types: './dist/api.d.ts',
                default: './dist/api.js',
            },
        },
    });

for (const [label, entry, bridge] of [
    [
        'direct re-export',
        /**
         * Re-export the client type straight from the dependency.
         *
         * @param {string} name - The dependency specifier.
         * @returns {string} The `api.d.ts` text.
         */
        (name) => `export type { Client } from '${name}'`,
        false,
    ],
    [
        'import-type',
        /**
         * Read the client type through an import type of the dependency.
         *
         * @param {string} name - The dependency specifier.
         * @returns {string} The `api.d.ts` text.
         */
        (name) => `export type Client = import('${name}').Client`,
        false,
    ],
    [
        'relative transitive',
        /**
         * Reach the dependency through the relative bridge declaration.
         *
         * @returns {string} The `api.d.ts` text.
         */
        () => `export type { Client } from './bridge.js'`,
        true,
    ],
    [
        'path-alias transitive',
        /**
         * Reach the dependency through the path alias to the second package.
         *
         * @returns {string} The `api.d.ts` text.
         */
        () => `export type Client = import('@bridge').Client`,
        true,
    ],
    [
        'package types-condition transitive',
        /**
         * Reach the dependency through the second package's `types` export condition.
         *
         * @returns {string} The `api.d.ts` text.
         */
        () => `export type { Client } from '@eventiva/b/api'`,
        true,
    ],
])
    for (const sql of [true, false])
        await test(
            `emitted feature SQL ${sql ? 'rejects' : 'allows legal control for'} ${label}`,
            /** Build two packages whose emitted declarations reach either `pg` or a safe local file. */ () => {
                const dependency = sql ? 'pg' : './safe.js';
                fixture(
                    {
                        'tsconfig.base.json': JSON.stringify({
                            compilerOptions: {
                                module: 'nodenext',
                                moduleResolution: 'nodenext',
                                customConditions: ['@eventiva/source'],
                                paths: { '@bridge': ['./packages/b/dist/api.d.ts'] },
                            },
                        }),
                        'feature.ts': 'export {}',
                        'packages/a/project.json': JSON.stringify({ tags: ['type:extension'] }),
                        'packages/a/package.json': declarationPackage('@eventiva/a'),
                        'packages/a/src/api.ts': 'export type Client = string',
                        'packages/a/dist/api.d.ts': entry(dependency),
                        'packages/a/dist/bridge.d.ts': `export type { Client } from '${dependency}'`,
                        'packages/a/dist/safe.d.ts': 'export type Client = string',
                        'packages/b/package.json': declarationPackage('@eventiva/b'),
                        'packages/b/src/api.ts': 'export type Client = string',
                        'packages/b/dist/api.d.ts': `export type { Client } from '${dependency}'`,
                        'packages/b/dist/safe.d.ts': 'export type Client = string',
                        'node_modules/pg/package.json': JSON.stringify({ name: 'pg', types: './index.d.ts' }),
                        'node_modules/pg/index.d.ts': 'export type Client = unknown',
                    },

                    /**
                     * Expect the source graphs to stay clean and only the emitted feature audit to report `pg`, with the full chain.
                     *
                     * @param {...object} results - The audit results in fixture order; this check reads only `workspace` (the source workspace graph result), `emitted` (the emitted-declaration workspace graph result) and `resources` (the emitted feature-boundary result).
                     */
                    (...results) => {
                        const [, , workspace, , , emitted, resources] = results;
                        assert.deepEqual(workspace.findings, []);
                        assert.deepEqual(emitted.findings, []);
                        assert.equal(resources.scanned, 1);
                        if (!sql) {
                            assert.deepEqual(resources.findings, []);
                            return;
                        }
                        assert.equal(resources.findings.length, 1);
                        assert.equal(resources.findings[0].reason, 'Feature reaches privileged dependency: pg');
                        assert.equal(resources.findings[0].chain.length, bridge ? 3 : 2);
                        assert.equal(resources.findings[0].chain.at(-1), 'pg');
                    }
                );
            }
        );

for (const erased of ['any', 'unknown'])
    for (const firstParty of [true, false])
        await test(
            `emitted type closure ${firstParty ? 'rejects owned' : 'does not police third-party'} ${erased}`,
            /** Route an erased type to an owned declaration or a vendor declaration. */ () => {
                fixture(
                    {
                        'tsconfig.base.json': JSON.stringify({
                            compilerOptions: {
                                module: 'nodenext',
                                moduleResolution: 'nodenext',
                                paths: { '@bridge': ['./packages/b/dist/hidden.d.ts'] },
                            },
                        }),
                        'feature.ts': 'export {}',
                        'packages/a/package.json': declarationPackage('@eventiva/a'),
                        'packages/a/src/api.ts': 'export type Value = string',
                        'packages/a/dist/api.d.ts': `export type { Value } from './bridge.js'`,
                        'packages/a/dist/bridge.d.ts': `export type Value = import('${firstParty ? '@bridge' : 'vendor'}').Value`,
                        'packages/b/dist/hidden.d.ts': `export type Value = ${erased}`,
                        'node_modules/vendor/package.json': JSON.stringify({ name: 'vendor', types: './index.d.ts' }),
                        'node_modules/vendor/index.d.ts': `export type Value = ${erased}`,
                    },

                    /**
                     * Expect the owned erasure to be reported at its file and line and the vendor one to be ignored.
                     *
                     * @param {...object} results - The audit results in fixture order; this check reads only `declarations` (the type-escape audit of every emitted package declaration) and `emitted` (the emitted-declaration workspace graph result).
                     */
                    (...results) => {
                        const [, , , , declarations, emitted] = results;
                        assert.deepEqual(emitted.findings, []);
                        assert.deepEqual(
                            declarations.findings,
                            firstParty
                                ? [{ path: 'packages/b/dist/hidden.d.ts', line: 1, reason: 'Erased any/unknown type' }]
                                : []
                        );
                    }
                );
            }
        );

await test(
    'type auditing leaves reference-only dependency declarations to the graph boundary',
    /** Import a type from a vendored upstream declaration under `externals`. */ () => {
        fixture(
            {
                'feature.ts': 'export {}',
                'packages/a/package.json': declarationPackage('@eventiva/a'),
                'packages/a/src/api.ts': 'export type Value = string',
                'packages/a/dist/api.d.ts': `export type Value = import('../../../externals/vendor/api.d.ts').Value`,
                'externals/vendor/api.d.ts': 'export type Value = unknown',
            },

            /**
             * Expect the type audit to skip the vendored file and the emitted graph to report it.
             *
             * @param {...object} results - The audit results in fixture order; this check reads only `declarations` (the type-escape audit of every emitted package declaration) and `emitted` (the emitted-declaration workspace graph result).
             */
            (...results) => {
                const [, , , , declarations, emitted] = results;
                assert.deepEqual(declarations.findings, []);
                assert.equal(declarations.scanned, 1);
                assert.equal(emitted.findings.length, 1);
                assert.match(emitted.findings[0].reason, /reference-only upstream source/);
            }
        );
    }
);

await test(
    'workspace package symlinks do not turn owned declarations into vendor exemptions',
    /** Reach an owned declaration through a workspace package symlink with symlinks preserved. */ () => {
        fixture(
            {
                'tsconfig.base.json': JSON.stringify({
                    compilerOptions: { module: 'nodenext', moduleResolution: 'nodenext', preserveSymlinks: true },
                }),
                'feature.ts': 'export {}',
                'packages/a/package.json': declarationPackage('@eventiva/a'),
                'packages/a/src/api.ts': 'export type Value = string',
                'packages/a/dist/api.d.ts': `export type Value = import('@eventiva/b/hidden').Value`,
                'packages/b/package.json': JSON.stringify({
                    name: '@eventiva/b',
                    type: 'module',
                    exports: { './hidden': { default: './dist/hidden.d.ts' } },
                }),
                'packages/b/dist/hidden.d.ts': 'export type Value = unknown',
            },

            /**
             * Expect the symlinked declaration to be audited as owned.
             *
             * @param {...object} results - The audit results in fixture order; this check reads only `declarations` (the type-escape audit of every emitted package declaration) and `emitted` (the emitted-declaration workspace graph result).
             */
            (...results) => {
                const [, , , , declarations, emitted] = results;
                assert.deepEqual(emitted.findings, []);
                assert.deepEqual(declarations.findings, [
                    { path: 'packages/b/dist/hidden.d.ts', line: 1, reason: 'Erased any/unknown type' },
                ]);
            }
        );
    }
);

for (const [label, declarations, cycle] of [
    [
        'direct',
        { 'api.d.ts': `export type { B } from './b.js'`, 'b.d.ts': `import type { A } from './api.js'` },
        ['api', 'b', 'api'],
    ],
    [
        'transitive type-only',
        {
            'api.d.ts': `export type { A } from './a.js'`,
            'a.d.ts': `export type A = import('./b.js').B`,
            'b.d.ts': `export type { C as B } from './c.js'`,
            'c.d.ts': `import type { A } from './a.js'; export type C = A`,
        },
        ['a', 'b', 'c', 'a'],
    ],
])
    await test(
        `emitted declaration graph rejects ${label} cycles with clean source`,
        /** Emit only the cyclic declarations while the source stays acyclic. */ () => {
            fixture(
                {
                    'feature.ts': 'export {}',
                    'packages/a/package.json': declarationPackage('@eventiva/a'),
                    'packages/a/src/api.ts': 'export type A = string',
                    ...Object.fromEntries(
                        Object.entries(declarations).map(
                            /**
                             * Place one declaration under the package's `dist` directory.
                             *
                             * @param {string[]} entry - A `[file, text]` pair.
                             * @returns {string[]} The fixture path and text.
                             */
                            (entry) => [`packages/a/dist/${entry[0]}`, entry[1]]
                        )
                    ),
                },

                /**
                 * Expect only the emitted graph to report the cycle, with the declaration chain.
                 *
                 * @param {...object} results - The audit results in fixture order; this check reads only `workspace` (the source workspace graph result) and `emitted` (the emitted-declaration workspace graph result).
                 */
                (...results) => {
                    const [, , workspace, , , emitted] = results;
                    assert.deepEqual(workspace.findings, []);
                    assert.equal(emitted.findings.length, 1);
                    assert.match(emitted.findings[0].reason, /cycle/);
                    assert.deepEqual(
                        emitted.findings[0].chain,
                        cycle.map(
                            /**
                             * Expand a short declaration name to its fixture path.
                             *
                             * @param {string} name - The file name without `.d.ts`.
                             * @returns {string} The root-relative declaration path.
                             */
                            (name) => `packages/a/dist/${name}.d.ts`
                        )
                    );
                }
            );
        }
    );

await test(
    'emitted declaration resolution follows types instead of the active source condition',
    /** Emit declarations that cycle only when the source condition is ignored. */ () => {
        fixture(
            {
                'tsconfig.base.json': JSON.stringify({
                    compilerOptions: {
                        module: 'nodenext',
                        moduleResolution: 'nodenext',
                        customConditions: ['@eventiva/source'],
                    },
                }),
                'feature.ts': 'export {}',
                'packages/a/package.json': declarationPackage('@eventiva/a'),
                'packages/b/package.json': declarationPackage('@eventiva/b'),
                'packages/a/src/api.ts': 'export type A = string',
                'packages/b/src/api.ts': 'export type B = number',
                'packages/a/dist/api.d.ts': `export type { B as A } from '@eventiva/b/api'`,
                'packages/b/dist/api.d.ts': `export type B = import('@eventiva/a/api').A`,
            },

            /**
             * Expect the emitted graph, not the source graph, to report the cycle.
             *
             * @param {...object} results - The audit results in fixture order; this check reads only `workspace` (the source workspace graph result) and `emitted` (the emitted-declaration workspace graph result).
             */
            (...results) => {
                const [, , workspace, , , emitted] = results;
                assert.deepEqual(workspace.findings, []);
                assert.equal(emitted.findings.length, 1);
                assert.match(emitted.findings[0].reason, /cycle/);
                assert.deepEqual(emitted.findings[0].chain, [
                    'packages/a/dist/api.d.ts',
                    'packages/b/dist/api.d.ts',
                    'packages/a/dist/api.d.ts',
                ]);
            }
        );
    }
);

await test(
    'emitted declarations allow a shared-contract diamond through aliases and re-exports',
    /** Reach one shared declaration through an alias re-export and an alias import type. */ () => {
        fixture(
            {
                'tsconfig.base.json': JSON.stringify({
                    compilerOptions: {
                        module: 'nodenext',
                        moduleResolution: 'nodenext',
                        paths: { '@shared': ['./packages/a/dist/shared.d.ts'] },
                    },
                }),
                'feature.ts': 'export {}',
                'packages/a/package.json': declarationPackage('@eventiva/a'),
                'packages/a/src/api.ts': 'export type A = string',
                'packages/a/dist/api.d.ts': `export type { Left } from './left.js'; export type { Right } from './right.js'`,
                'packages/a/dist/left.d.ts': `export type { Shared as Left } from '@shared'`,
                'packages/a/dist/right.d.ts': `export type Right = import('@shared').Shared`,
                'packages/a/dist/shared.d.ts': 'export type Shared = string',
            },

            /**
             * Expect the diamond to pass with four files and four edges.
             *
             * @param {...object} results - The audit results in fixture order; this check reads only `emitted` (the emitted-declaration workspace graph result).
             */
            (...results) => {
                const [, , , , , emitted] = results;
                assert.deepEqual(emitted.findings, []);
                assert.equal(emitted.scanned, 4);
                assert.equal(emitted.edges.length, 4);
            }
        );
    }
);

await test(
    'emitted declaration aliases cannot silently fall back to source',
    /** Point a path alias in a declaration at authored source. */ () => {
        fixture(
            {
                'tsconfig.base.json': JSON.stringify({
                    compilerOptions: {
                        module: 'nodenext',
                        moduleResolution: 'nodenext',
                        paths: { '@shared': ['./packages/a/src/api.ts'] },
                    },
                }),
                'feature.ts': 'export {}',
                'packages/a/package.json': declarationPackage('@eventiva/a'),
                'packages/a/src/api.ts': 'export type A = string',
                'packages/a/dist/api.d.ts': `export type { A } from '@shared'`,
            },

            /**
             * Expect the emitted graph to report the fallback to source.
             *
             * @param {...object} results - The audit results in fixture order; this check reads only `workspace` (the source workspace graph result) and `emitted` (the emitted-declaration workspace graph result).
             */
            (...results) => {
                const [, , workspace, , , emitted] = results;
                assert.deepEqual(workspace.findings, []);
                assert.equal(emitted.findings.length, 1);
                assert.match(emitted.findings[0].reason, /resolves to non-declaration source/);
                assert.deepEqual(emitted.findings[0].chain, ['packages/a/dist/api.d.ts', 'packages/a/src/api.ts']);
            }
        );
    }
);

await test(
    'unresolved transitive emitted declarations fail closed',
    /** Re-export a type from a declaration that does not exist. */ () => {
        fixture(
            {
                'feature.ts': 'export {}',
                'packages/a/package.json': declarationPackage('@eventiva/a'),
                'packages/a/src/api.ts': 'export type A = string',
                'packages/a/dist/api.d.ts': `export type { A } from './missing.js'`,
            },

            /**
             * Expect the missing relative declaration to be reported as unresolved.
             *
             * @param {...object} results - The audit results in fixture order; this check reads only `emitted` (the emitted-declaration workspace graph result).
             */
            (...results) => {
                const [, , , , , emitted] = results;
                assert.equal(emitted.findings.length, 1);
                assert.equal(emitted.findings[0].reason, 'Unresolved workspace dependency: ./missing.js');
            }
        );
    }
);

const invocationPath = 'packages/runtime/src/invocation.ts';
const invocationSource = readFileSync(new URL('../../packages/runtime/src/invocation.ts', import.meta.url), 'utf8');
/**
 * Write one file into a temporary repository and run the type-escape audit over it alone.
 *
 * @param {string} text - The TypeScript text to audit.
 * @param {object} [options] - Where to place the file and how to audit it.
 * @param {string} [options.path] - The root-relative path; defaults to the runtime invocation module.
 * @param {boolean} [options.declarations] - Audit in declaration mode, where no reflection approval applies.
 * @returns {{ scanned: number, findings: object[] }} The audit result.
 */
const reflectionFixture = (text, { path = invocationPath, declarations = false } = {}) => {
    const root = mkdtempSync(join(tmpdir(), 'reflection-boundary-'));
    try {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), text);
        return checkTypeEscapes(root, { entries: [path], declarations });
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
};

await test(
    'approves only the real-source private iterative runtime reflection ingress',
    /** Confirm the real invocation module carries the approved binding and passes the audit. */ () => {
        assert.ok(invocationSource.includes('const child: unknown = descriptor.value;'));
        assert.deepEqual(reflectionFixture(invocationSource).findings, []);
    }
);

await test(
    'reflection approval ignores comments, not structure',
    /** Insert a comment before the approved binding and expect the fingerprint to still match. */ () => {
        const text = invocationSource.replace(
            'const child: unknown',
            '/* reflection ingress */\n            const child: unknown'
        );
        assert.deepEqual(reflectionFixture(text).findings, []);
    }
);

for (const path of ['packages/runtime/src/other.ts', 'packages/contracts/src/invocation.ts', 'feature.ts'])
    await test(
        `reflection approval rejects the same code at ${path}`,
        /** Move the exact approved source to another path and expect a finding. */ () => {
            assert.ok(reflectionFixture(invocationSource, { path }).findings.length > 0);
        }
    );

const visit = 'return visitJsonChild(walk, frame, key, child);';
for (const [label, before, after] of [
    ['any at the approved site', 'child: unknown', 'child: any'],
    ['indexed read/get trap', 'child: unknown = descriptor.value', 'child: unknown = item[key]'],
    [
        'another descriptor origin',
        'Object.getOwnPropertyDescriptor(frame.item, key)',
        'Object.getOwnPropertyDescriptor(other, key)',
    ],
    ['another initializer', 'child: unknown = descriptor.value', 'child: unknown = other'],
    ['moved validation', visit, 'const marker = 1; ' + visit],
    ['missing validation', visit, 'return undefined;'],
    ['changed validator', visit, 'return validate(walk, frame, key, child);'],
    ['changed argument', visit, 'return visitJsonChild(walk, frame, key, frame);'],
    ['escaped value', visit, 'leak(child); ' + visit],
    ['alias before validation', visit, 'const alias = child; return visitJsonChild(walk, frame, key, alias);'],
    [
        'use after validation',
        visit,
        'const result = visitJsonChild(walk, frame, key, child); leak(child); return result;',
    ],
    ['public return', visit, 'return child;'],
    [
        'missing accessor guard',
        "if (descriptor === undefined || !('value' in descriptor))",
        'if (descriptor === undefined)',
    ],
    ['missing failure propagation', 'if (Either.isLeft(scalar)) return scalar;', ''],
    [
        'changed primitive validation',
        "if (item === null) return Either.right('null');",
        "return Either.right('unsafe');",
    ],
    ['changed cycle validation', 'ancestors.has(item)', 'false'],
    ['reassigned visitor', 'const visitJsonChild = <Child>', 'let visitJsonChild = <Child>'],
    ['exported visitor', 'const visitJsonChild = <Child>', 'export const visitJsonChild = <Child>'],
    [
        'moved private binding',
        'const child: unknown = descriptor.value;',
        'export const child: unknown = descriptor.value;',
    ],
])
    await test(
        `reflection approval rejects ${label}`,
        /** Apply one structural mutation to the real source and expect the approval to be withdrawn. */ () => {
            assert.ok(invocationSource.includes(before), `real source must contain ${before}`);
            assert.ok(reflectionFixture(invocationSource.replace(before, after)).findings.length > 0);
        }
    );

for (const syntax of [
    'export const exposed: unknown = 1;',
    'export interface Public { value: unknown }',
    'export type Public = unknown;',
    'const privateOther: unknown = 1;',
    'const erased: any = 1;',
])
    await test(
        `reflection approval does not waive another escape: ${syntax}`,
        /** Append another escape and expect exactly that one to be reported. */ () => {
            const findings = reflectionFixture(`${invocationSource}\n${syntax}`).findings;
            assert.equal(findings.length, 1);
            assert.equal(findings[0].reason, 'Erased any/unknown type');
        }
    );

await test(
    'declaration mode never approves even the exact reflection implementation',
    /** Audit the approved source in declaration mode and expect its `unknown` to be reported. */ () => {
        assert.equal(reflectionFixture(invocationSource, { declarations: true }).findings.length, 1);
    }
);

const storagePath = 'packages/contracts/src/storage.ts';
const storageSource = readFileSync(new URL('../../packages/contracts/src/storage.ts', import.meta.url), 'utf8');
await test(
    'storage approval is local to the reviewed source read',
    /** Accept only the unchanged storage walker at its source path. */ () => {
        assert.deepEqual(reflectionFixture(storageSource, { path: storagePath }).findings, []);
        assert.equal(reflectionFixture(storageSource, { path: storagePath, declarations: true }).findings.length, 1);
        assert.equal(reflectionFixture(storageSource).findings.length, 1);
        assert.equal(
            reflectionFixture(storageSource + '\nexport type Extra = unknown;', { path: storagePath }).findings.length,
            1
        );
    }
);
for (const [before, after] of [
    ['member: unknown', 'member: any'],
    ['descriptor.value', 'frame.container[key]'],
    ["!('value' in descriptor)", 'false'],
    ['descriptor.enumerable !== true', 'false'],
    ['return admitJson(member, frame.depth + 1, budget);', 'leak(member); return true;'],
    ['maxJsonDepth = 64', 'maxJsonDepth = Infinity'],
    ['maxJsonBytes = 64 * 1024', 'maxJsonBytes = 65 * 1024'],
    ['maxDocumentBytes = 2 * 1024 * 1024', 'maxDocumentBytes = 3 * 1024 * 1024'],
    ['isJsonValue(input, maxJsonBytes)', 'isJsonValue(input, maxDocumentBytes)'],
    ['isJsonValue(input, maxDocumentBytes)', 'isJsonValue(input, Infinity)'],
    ['return budget.bytes <= budget.limit;', 'return true;'],
    ['container.length > maxJsonItems', 'false'],
    ['keys.length > maxJsonKeys', 'false'],
    ['Number.isFinite(value)', 'true'],
    ['if (!admitMember(frame, key, budget)) return false;', 'admitMember(frame, key, budget);'],
    ['const admitMember =', 'export const admitMember ='],
]) {
    await test(
        `storage approval rejects changing ${before}`,
        /** Verify each mutation changes the real reader and revokes its approval. */ () => {
            assert.ok(storageSource.includes(before));
            assert.ok(
                reflectionFixture(storageSource.replace(before, after), { path: storagePath }).findings.length > 0
            );
        }
    );
}

await test(
    'emitted public unknown remains rejected through manifest declaration discovery',
    /** Emit a public `unknown` declaration found only through a manifest export. */ () => {
        fixture(
            {
                'feature.ts': 'export {}',
                'packages/a/package.json': JSON.stringify({ exports: { './api': { types: './dist/api.d.ts' } } }),
                'packages/a/dist/api.d.ts': 'export declare const exposed: unknown;',
            },

            /**
             * Expect exactly one erased type finding in the declaration audit.
             *
             * @param {...object} results - The audit results in fixture order; this check reads only `declarations` (the type-escape audit of every emitted package declaration).
             */
            (...results) => {
                const [, , , , declarations] = results;
                assert.equal(declarations.findings.length, 1);
                assert.equal(declarations.findings[0].reason, 'Erased any/unknown type');
            }
        );
    }
);

for (const [from, to] of [
    ['contracts', 'runtime'],
    ['runtime', 'integrations/sql'],
    ['integrations/sql', 'runtime'],
])
    await test(
        `resolved graph rejects reverse ${from} -> ${to} edge`,
        /** Make one resource package import a type from a package it must not depend on. */ () => {
            fixture(
                {
                    'feature.ts': `import './packages/${from}/src/entry.ts'`,
                    [`packages/${from}/src/entry.ts`]: `export type T = import('${'../'.repeat(from.split('/').length + 1)}${to}/src/entry.ts').T`,
                    [`packages/${to}/src/entry.ts`]: 'export type T = string',
                },

                /**
                 * Expect the edge to be reported as a reverse package edge.
                 *
                 * @param {object} _boundary - The source feature-boundary result for `feature.ts`, unused here.
                 * @param {object} graph - The resource-rooted graph result for `feature.ts`.
                 * @returns {void} Nothing; the assertion throws on failure.
                 */
                (_boundary, graph) => assert.match(graph.findings[0].reason, /Reverse package edge/)
            );
        }
    );

/**
 * Build a temporary repository holding the three default resource-graph entries, then run the default resource-rooted graph audit.
 *
 * @param {string} location - The root-relative file that receives the probed import.
 * @param {string} syntax - The import statement appended to that file.
 * @returns {{ scanned: number, edges: string[][], findings: object[] }} The default resource-rooted graph result.
 */
const resourceGraph = (location, syntax) => {
    const root = mkdtempSync(join(tmpdir(), 'resource-sql-graph-'));
    try {
        writeFileSync(
            join(root, 'tsconfig.base.json'),
            JSON.stringify({ compilerOptions: { module: 'nodenext', moduleResolution: 'nodenext' } })
        );
        const sources = {
            'packages/contracts/src/resource.ts': `import './helper.ts';\nexport type Contract = string;\n`,
            'packages/contracts/src/helper.ts': 'export type ContractHelper = string;\n',
            'packages/runtime/src/resource.ts': `import './helper.ts';\nexport type Runtime = string;\n`,
            'packages/runtime/src/helper.ts': 'export type RuntimeHelper = string;\n',
            'packages/integrations/sql/src/resource.ts': 'export type Sql = string;\n',
        };
        for (const [path, text] of Object.entries(sources)) {
            mkdirSync(dirname(join(root, path)), { recursive: true });
            writeFileSync(join(root, path), path === location ? `${text}${syntax};\n` : text);
        }
        return checkResourceGraph(root);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
};

for (const syntax of [`import { SqlClient } from '@effect/sql'`, `export type Pool = import('pg').Pool`]) {
    await test(
        `resource graph permits the SQL integration to load ${syntax}`,
        /** Place the driver import in the SQL integration's resource module, its only permitted home. */ () => {
            assert.deepEqual(resourceGraph('packages/integrations/sql/src/resource.ts', syntax).findings, []);
        }
    );
    for (const location of [
        'packages/runtime/src/resource.ts',
        'packages/runtime/src/helper.ts',
        'packages/contracts/src/resource.ts',
        'packages/contracts/src/helper.ts',
    ])
        await test(
            `resource graph rejects ${syntax} from ${location}`,
            /** Place the identical driver import in a contracts or runtime file reached from the resource graph. */ () => {
                const { findings } = resourceGraph(location, syntax);
                assert.equal(findings.length, 1);
                assert.equal(findings[0].path, location);
                assert.equal(findings[0].reason, 'Resource package reaches SQL driver');
            }
        );
}

await test(
    'resource graph rejects a driver reached through a path alias from runtime',
    /** Alias a neutral name onto an installed driver so only the resolved vendor path reveals it. */ () => {
        const root = mkdtempSync(join(tmpdir(), 'resource-sql-alias-'));
        try {
            writeFileSync(
                join(root, 'tsconfig.base.json'),
                JSON.stringify({
                    compilerOptions: {
                        module: 'nodenext',
                        moduleResolution: 'nodenext',
                        paths: { '@neutral': ['./node_modules/pg/index.d.ts'] },
                    },
                })
            );
            for (const [path, text] of Object.entries({
                'node_modules/pg/package.json': JSON.stringify({ name: 'pg', types: 'index.d.ts' }),
                'node_modules/pg/index.d.ts': 'export type Pool = string;\n',
                'packages/contracts/src/resource.ts': 'export type Contract = string;\n',
                'packages/runtime/src/resource.ts': `export type Pool = import('@neutral').Pool;\n`,
                'packages/integrations/sql/src/resource.ts': 'export type Sql = string;\n',
            })) {
                mkdirSync(dirname(join(root, path)), { recursive: true });
                writeFileSync(join(root, path), text);
            }
            const { findings } = checkResourceGraph(root);
            assert.equal(findings.length, 1);
            assert.equal(findings[0].reason, 'Resource package reaches SQL driver');
            assert.deepEqual(findings[0].chain, ['packages/runtime/src/resource.ts', 'node_modules/pg/index.d.ts']);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }
);

await test(
    'workspace graph rejects source-only two-package and three-package cycles without manifest edges',
    /** Create package cycles solely through cross-package source imports across distinct files. */ () => {
        fixture(
            {
                'feature.ts': 'export {}',
                'packages/a/package.json': JSON.stringify({ name: '@eventiva/a', exports: { './x': './src/x.ts' } }),
                'packages/a/src/x.ts': `import { b } from '@eventiva/b/y';\nexport const a = b;`,
                'packages/a/src/x2.ts': 'export const a2 = 1;',
                'packages/b/package.json': JSON.stringify({ name: '@eventiva/b', exports: { './y': './src/y.ts' } }),
                'packages/b/src/y.ts': `import { a2 } from '../../a/src/x2.ts';\nexport const b = a2;`,
            },
            /**
             * Expect a two-package cycle even though no two source files form a file-level cycle and no manifest declares a dependency.
             *
             * @param {object} _boundary - Unused source boundary result.
             * @param {object} _graph - Unused resource graph result.
             * @param {object} workspace - The source workspace graph result.
             */
            (_boundary, _graph, workspace) => {
                assert.ok(workspace.packageCycles.length >= 1, 'expected two-package cycle');
                assert.ok(
                    workspace.packageCycles.some(
                        /**
                         * Match the two-package cycle containing both @eventiva/a and @eventiva/b.
                         *
                         * @param {ReadonlyArray<string>} cycle - Candidate cycle path.
                         * @returns {boolean} True when both packages appear in the cycle.
                         */
                        (cycle) => cycle.includes('@eventiva/a') && cycle.includes('@eventiva/b')
                    )
                );
            }
        );
        fixture(
            {
                'feature.ts': 'export {}',
                'packages/a/package.json': JSON.stringify({ name: '@eventiva/a', exports: { './a': './src/a.ts' } }),
                'packages/a/src/a.ts': `import { b } from '../../b/src/b.ts';\nexport const a = b;`,
                'packages/b/package.json': JSON.stringify({ name: '@eventiva/b', exports: { './b': './src/b.ts' } }),
                'packages/b/src/b.ts': `import { c } from '../../c/src/c.ts';\nexport const b = c;`,
                'packages/c/package.json': JSON.stringify({ name: '@eventiva/c', exports: { './c': './src/c.ts' } }),
                'packages/c/src/c.ts': `import { a2 } from '../../a/src/a2.ts';\nexport const c = a2;`,
                'packages/a/src/a2.ts': 'export const a2 = 1;',
            },
            /**
             * Expect a three-package cycle A -> B -> C -> A.
             *
             * @param {object} _boundary - Unused source boundary result.
             * @param {object} _graph - Unused resource graph result.
             * @param {object} workspace - The source workspace graph result.
             */
            (_boundary, _graph, workspace) => {
                assert.ok(
                    workspace.packageCycles.some(
                        /**
                         * Match the three-package ring across a, b and c.
                         *
                         * @param {ReadonlyArray<string>} cycle - Candidate cycle path.
                         * @returns {boolean} True when all three packages appear in the cycle.
                         */
                        (cycle) =>
                            cycle.includes('@eventiva/a') &&
                            cycle.includes('@eventiva/b') &&
                            cycle.includes('@eventiva/c')
                    )
                );
            }
        );
    }
);

await test(
    'workspace graph accepts a three-package shared-contract diamond A -> C <- B',
    /** Ensure a shared contract package does not trigger a false package cycle. */ () => {
        fixture(
            {
                'feature.ts': 'export {}',
                'packages/a/package.json': JSON.stringify({ name: '@eventiva/a', exports: { './a': './src/a.ts' } }),
                'packages/a/src/a.ts': `import { shared } from '../../c/src/c.ts';\nexport const a = shared;`,
                'packages/b/package.json': JSON.stringify({ name: '@eventiva/b', exports: { './b': './src/b.ts' } }),
                'packages/b/src/b.ts': `import { shared } from '../../c/src/c.ts';\nexport const b = shared;`,
                'packages/c/package.json': JSON.stringify({ name: '@eventiva/c', exports: { './c': './src/c.ts' } }),
                'packages/c/src/c.ts': 'export const shared = 1;',
            },
            /**
             * Expect zero source violations and zero package cycles for the valid diamond.
             *
             * @param {object} _boundary - Unused source boundary result.
             * @param {object} _graph - Unused resource graph result.
             * @param {object} workspace - The source workspace graph result.
             */
            (_boundary, _graph, workspace) => {
                assert.deepEqual(workspace.findings, []);
                assert.deepEqual(workspace.packageCycles, []);
            }
        );
    }
);

await test(
    'emitted declaration graph rejects package-level cycles',
    /** Emit clean source with cyclic cross-package declarations across distinct files. */ () => {
        fixture(
            {
                'feature.ts': 'export {}',
                'packages/a/package.json': JSON.stringify({
                    name: '@eventiva/a',
                    exports: {
                        './x': { types: './dist/x.d.ts', default: './dist/x.js' },
                        './x2': { types: './dist/x2.d.ts', default: './dist/x2.js' },
                    },
                }),
                'packages/a/dist/x.d.ts': `import type { B } from '../../b/dist/y.d.ts';\nexport declare const x: B;`,
                'packages/a/dist/x2.d.ts': 'export interface A2 { readonly ok: true }',
                'packages/b/package.json': JSON.stringify({
                    name: '@eventiva/b',
                    exports: { './y': { types: './dist/y.d.ts', default: './dist/y.js' } },
                }),
                'packages/b/dist/y.d.ts': `import type { A2 } from '../../a/dist/x2.d.ts';\nexport interface B { readonly a: A2 }`,
            },
            /**
             * Expect emitted packageCycles to report the cross-package declaration ring.
             *
             * @param {...object} results - The audit results in fixture order; this check reads only `emitted` (the emitted declaration workspace graph result).
             */
            (...results) => {
                const [, , , , , emitted] = results;
                assert.ok(
                    emitted.packageCycles.some(
                        /**
                         * Match the emitted declaration package cycle between a and b.
                         *
                         * @param {ReadonlyArray<string>} cycle - Candidate emitted cycle path.
                         * @returns {boolean} True when both packages appear in the cycle.
                         */
                        (cycle) => cycle.includes('@eventiva/a') && cycle.includes('@eventiva/b')
                    )
                );
            }
        );
    }
);

for (const [label, fromA, fromB] of [
    [
        'value import',
        `import { b } from './b.ts';\nexport const a = b;`,
        `import { a } from './a.ts';\nexport const b = a;`,
    ],
    ['dynamic import()', `export const a = () => import('./b.ts');`, `export const b = () => import('./a.ts');`],
    ['require()', `export const a = require('./b.ts');`, `export const b = require('./a.ts');`],
])
    await test(
        `workspace graph rejects ${label} file cycle`,
        /** Feed a two-file value, dynamic import or require cycle into the workspace graph. */ () => {
            fixture(
                {
                    'feature.ts': 'export {}',
                    'packages/a/package.json': JSON.stringify({ name: '@eventiva/a' }),
                    'packages/a/src/a.ts': fromA,
                    'packages/a/src/b.ts': fromB,
                },
                /**
                 * Expect a cyclic dependency finding in the workspace graph.
                 *
                 * @param {object} _boundary - Unused source boundary result.
                 * @param {object} _graph - Unused resource graph result.
                 * @param {object} workspace - The source workspace graph result.
                 */
                (_boundary, _graph, workspace) => {
                    assert.ok(
                        workspace.findings.some(
                            /**
                             * Match the cyclic dependency diagnostic.
                             *
                             * @param {{ readonly reason: string }} finding - Workspace graph finding.
                             * @returns {boolean} True when the finding describes a cycle.
                             */
                            (finding) => /Circular|Cycle|cycle/i.test(finding.reason)
                        ),
                        `expected cycle finding for ${label}, got ${JSON.stringify(workspace.findings)}`
                    );
                }
            );
        }
    );
