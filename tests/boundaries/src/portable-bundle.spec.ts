/**
 * @file tests/boundaries/src/portable-bundle.spec.ts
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

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@effect/vitest';
import { build } from 'vite';

/**
 * Portability beyond lint: bundle every portable subpath for the browser, as Metro and the web export do, and compile
 * the bundle with React Native's own Hermes compiler. It lives in its own file so the bundler's heap is held by a
 * worker of its own rather than added to the lint probes' (EVE-414).
 */

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * Find the manifest Node would load for a dependency, walking up from the manifest that names it.
 *
 * @param name - The package to resolve.
 * @param from - The manifest that depends on it.
 * @returns The real path of the dependency's manifest.
 *
 * This repeats Node's lookup by hand, because some packages do not export their package.json.
 */
const manifestOf = (name: string, from: string) => {
    let dir = dirname(realpathSync(from));
    while (!existsSync(join(dir, 'node_modules', name, 'package.json'))) {
        if (dirname(dir) === dir) throw new Error(`cannot find ${name} from ${from}`);
        dir = dirname(dir);
    }
    return realpathSync(join(dir, 'node_modules', name, 'package.json'));
};

describe(
    'portable bundle',
    { timeout: 120_000 },
    /** Verify browser dependency closure, tree shaking and native bytecode compatibility using real bundler/compiler output. */ () => {
        const out = join(root, 'tests/boundaries/test-output/bundle');
        /** One public-entry inventory, so a new export cannot escape the closure, tree-shaking or Hermes checks. */
        const portable = ['contracts', 'schema'].flatMap(
            /**
             * Discover all public portable subpaths so newly exported modules enter the portability checks. Manifest
             * exports, not source filenames, define the portable consumer surface under test.
             *
             * @param name - One portable package directory name.
             * @returns The package's public subpath specifiers.
             */
            (name) => {
                const { exports } = JSON.parse(readFileSync(join(root, 'packages', name, 'package.json'), 'utf8'));
                return Object.keys(exports)
                    .filter(
                        /**
                         * Exclude manifest metadata from executable bundle entries.
                         *
                         * @param subpath - One export key.
                         * @returns Whether it is an executable entry.
                         */
                        (subpath) => subpath !== './package.json'
                    )
                    .map(
                        /**
                         * Resolve explicit export keys to consumer-visible package specifiers.
                         *
                         * @param subpath - One executable export key.
                         * @returns The package specifier a consumer imports.
                         */
                        (subpath) => `@eventiva/${name}/${subpath.slice(2)}`
                    );
            }
        );

        /**
         * Bundle retained imports under browser/source conditions and report both requested and included modules for distinct boundary assertions.
         * Every namespace is exported, so unused-import elimination cannot make the portability control vacuous.
         *
         * @param name - The bundle's file name.
         * @param imports - The package specifiers to import and retain.
         * @returns The bundle file, the requested and included modules, and the emitted code.
         */
        const bundle = async (name: string, imports: ReadonlyArray<string>) => {
            mkdirSync(out, { recursive: true });
            const entry = join(out, `${name}.ts`);
            writeFileSync(
                entry,
                imports
                    .map(
                        /**
                         * Assign deterministic namespace names to retain each requested subpath.
                         *
                         * @param from - One package specifier.
                         * @param index - Its position.
                         * @returns The namespace import statement.
                         */
                        (from, index) => `import * as m${index} from '${from}';`
                    )
                    .join('\n') +
                    `\nexport const all = [${imports
                        .map(
                            /**
                             * Retain the corresponding namespaces in bundle output.
                             *
                             * @param _ - The specifier; unused.
                             * @param index - Its position.
                             * @returns The namespace binding name.
                             */
                            (_, index) => `m${index}`
                        )
                        .join(', ')}];\n`
            );
            const modules = new Set<string>();
            const requested = new Set<string>();
            const result = await build({
                configFile: false,
                logLevel: 'silent',
                root: join(root, 'tests/boundaries'),
                resolve: { conditions: ['@eventiva/source', 'browser', 'module', 'import', 'default'] },
                plugins: [
                    {
                        name: 'record-modules',
                        /**
                         * Observe attempted imports without overriding normal bundler resolution.
                         *
                         * @param source - The import specifier the bundler is resolving.
                         * @returns Null, so normal resolution continues.
                         */
                        resolveId(source) {
                            requested.add(source);
                            return null;
                        },
                        /**
                         * Track included modules separately from attempted imports and normalize their paths.
                         *
                         * @param info - The bundler's parsed module information.
                         */
                        moduleParsed(info) {
                            modules.add(relative(root, info.id));
                        },
                    },
                ],
                build: {
                    write: false,
                    minify: false,
                    target: 'es2019',
                    lib: { entry, formats: ['iife'], name: 'Portable' },
                },
            });
            const [first] = Array.isArray(result) ? result : [result];
            const chunk = first !== undefined && 'output' in first ? first.output[0] : undefined;
            const file = join(out, `${name}.js`);
            writeFileSync(file, chunk?.code ?? '');
            return { modules: [...modules], requested: [...requested], code: chunk?.code ?? '', file };
        };

        it(
            'F12 contains only the portable packages and effect, with no Node import',
            /** Bound the real browser bundle to portable source, Effect's dependency closure and compiler helpers; its service keys are F13's control. */ async () => {
                const { modules, requested, code } = await bundle('portable', portable);
                expect(portable).toEqual(
                    expect.arrayContaining(['@eventiva/contracts/caller', '@eventiva/schema/compose'])
                );
                /** Effect and everything it depends on; nothing else from node_modules may enter the bundle. */
                const closure = new Set<string>();
                const queue = [{ name: 'effect', from: join(root, 'packages/contracts/package.json') }];
                for (let index = 0; index < queue.length; index += 1) {
                    const { name, from } = queue[index] ?? { name: '', from: '' };
                    if (closure.has(name)) continue;
                    closure.add(name);
                    const manifest = manifestOf(name, from);
                    const { dependencies = {} } = JSON.parse(readFileSync(manifest, 'utf8'));
                    for (const dependency of Object.keys(dependencies))
                        queue.push({ name: dependency, from: manifest });
                }
                expect([...closure]).toEqual(expect.arrayContaining(['effect', 'fast-check']));
                /**
                 * Accept only portable source, the generated entry, the class-field helpers the bundler itself injects
                 * and packages reachable from Effect.
                 *
                 * @param id - One included module path.
                 * @returns Whether the bundle may contain it.
                 */
                const allowed = (id: string) =>
                    /^packages\/(contracts|schema)\/src\//.test(id) ||
                    id.startsWith('tests/boundaries/test-output/bundle/') ||
                    id.includes('@oxc-project+runtime@') ||
                    [...closure].some(
                        /**
                         * Match pnpm's encoded package directory without admitting arbitrary installed modules.
                         *
                         * @param name - One package in Effect's closure.
                         * @returns Whether the module lives in that package's pnpm directory.
                         */
                        (name) => id.startsWith(`node_modules/.pnpm/${name.replace('/', '+')}@`)
                    );
                expect(
                    modules.filter(
                        /**
                         * Identify included modules outside the permitted closure.
                         *
                         * @param id - One included module path.
                         * @returns Whether it is not allowed.
                         */
                        (id) => !allowed(id)
                    )
                ).toEqual([]);
                const node = new Set(
                    builtinModules.flatMap(
                        /**
                         * Cover both spellings of each Node built-in.
                         *
                         * @param name - One Node built-in module name.
                         * @returns The bare and `node:` spellings.
                         */
                        (name) => [name, `node:${name}`]
                    )
                );
                expect(
                    requested.filter(
                        /**
                         * Detect even attempted Node imports that bundling might otherwise externalize.
                         *
                         * @param source - One requested import.
                         * @returns Whether it is a Node built-in.
                         */
                        (source) => node.has(source)
                    )
                ).toEqual([]);
                expect(code).toContain('@eventiva/contracts/Authorizer');
                expect(code).toContain('@eventiva/contracts/Flags');
            }
        );

        it(
            'F13 drops every subpath an importer does not use',
            /** Contrast the full-bundle control with an ids-only import; absent service keys add emitted-code evidence to module inclusion. */ async () => {
                const { modules, code } = await bundle('ids-only', ['@eventiva/contracts/ids']);
                expect(
                    modules.filter(
                        /**
                         * Restrict this assertion to authored workspace modules, not transitive dependencies.
                         *
                         * @param id - One included module path.
                         * @returns Whether it is workspace package source.
                         */
                        (id) => id.startsWith('packages/')
                    )
                ).toEqual(['packages/contracts/src/ids.ts']);
                expect(code).not.toContain('@eventiva/contracts/Authorizer');
                expect(code).not.toContain('@eventiva/contracts/Flags');
            }
        );

        it(
            'F14 compiles to Hermes bytecode with the compiler React Native ships',
            /** Validate portable output with the installed native compiler, not merely a browser transpiler, by the Hermes bytecode magic number. */ async () => {
                const { file } = await bundle('hermes', portable);
                const fromClient = createRequire(join(root, 'apps/client/package.json'));
                const fromNative = createRequire(fromClient.resolve('react-native/package.json'));
                const compiler = dirname(fromNative.resolve('hermes-compiler/package.json'));
                const platform = { linux: 'linux64-bin', darwin: 'osx-bin', win32: 'win64-bin' }[
                    process.platform as string
                ];
                expect(platform).toBeDefined();
                const hermesc = join(
                    compiler,
                    'hermesc',
                    platform ?? '',
                    process.platform === 'win32' ? 'hermesc.exe' : 'hermesc'
                );
                const bytecode = file.replace(/\.js$/, '.hbc');
                execFileSync(hermesc, ['-emit-binary', '-out', bytecode, file], { stdio: 'pipe' });
                expect(existsSync(bytecode)).toBe(true);
                expect(readFileSync(bytecode).readBigUInt64LE(0)).toBe(0x1f1903c103bc1fc6n);
            }
        );
    }
);
