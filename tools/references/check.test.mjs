/**
 * @file tools/references/check.test.mjs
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
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, matchesGlob } from 'node:path';
import { test } from 'node:test';
import { checkReferences } from './check.mjs';
import { pinReferences, sparsePatterns } from './pin.mjs';

const pin = 'a'.repeat(40);

/**
 * Build a disposable repository whose catalog pins one reference as a submodule, run a scenario in it, and remove
 * it afterwards.
 *
 * @param {(state: { root: string, write: (path: string, text: string) => void, git: (...args: Array<string>) => string }) => void} run - The scenario, given the fixture root, a file writer and a Git runner.
 */
const fixture = (run) => {
    const root = mkdtempSync(join(tmpdir(), 'reference-check-'));
    /**
     * Write a fixture file, creating its directories.
     *
     * @param {string} path - The path relative to the fixture root.
     * @param {string} text - The file contents.
     */
    const write = (path, text) => {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), text);
    };
    /**
     * Run Git in the fixture repository.
     *
     * @param {...string} args - The Git arguments.
     * @returns {string} Git's trimmed output.
     */
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
    try {
        for (const path of ['apps', 'packages', 'tests', 'ai-docs', 'tools/references'])
            mkdirSync(join(root, path), { recursive: true });
        write('package.json', JSON.stringify({ dependencies: { effect: 'catalog:' } }));
        write('pnpm-workspace.yaml', "packages:\n  - '!externals/**'\ncatalog:\n  effect: 3.22.4\n");
        write('.nxignore', 'externals/**\n');
        write('.github/codeql/codeql-config.yml', 'paths-ignore:\n  - externals/**\n');
        write(
            'tools/references/catalog.json',
            JSON.stringify([
                {
                    id: 'effect-stable',
                    upstream: 'https://github.com/Effect-TS/effect',
                    commit: pin,
                    ref: 'effect@3.22.4',
                    license: 'MIT',
                    packages: [{ name: 'effect', version: '3.22.4' }],
                    paths: ['packages/effect', 'package.json'],
                },
            ])
        );
        git('init', '--quiet');
        pinReferences(root);
        run({ root, write, git });
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
};

await test(
    'sparse patterns keep the root files and each listed directory or file',
    /** Check the pattern rule. */ () => {
        assert.deepEqual(sparsePatterns(['src']), ['/*', '!/*/', '/src/']);
        assert.deepEqual(sparsePatterns(['packages/node/src', 'packages/node/package.json']), [
            '/*',
            '!/*/',
            '/packages/node/src/',
            '/packages/node/package.json',
        ]);
        assert.deepEqual(sparsePatterns(['.']), []);
    }
);

await test(
    'pins each catalog entry as a submodule and accepts it',
    /** Run the pinned-catalog scenario. */ () => {
        fixture(
            /**
             * Check what pin.mjs wrote and that the check accepts it.
             *
             * @param {{ root: string, git: (...args: Array<string>) => string }} state - The fixture state.
             */
            (state) => {
                assert.equal(state.git('ls-files', '--stage', 'externals/upstream/effect-stable').split(/\s+/)[1], pin);
                const modules = readFileSync(join(state.root, '.gitmodules'), 'utf8');
                assert.match(modules, /\[submodule "upstream\/effect-stable"\]/);
                assert.match(modules, /update = none/);
                assert.match(modules, /sparse = \/packages\/effect\//);
                assert.deepEqual(checkReferences(state.root), { sources: 1 });
            }
        );
    }
);

await test(
    'pinning again replaces the reference sections and keeps other submodules',
    /** Re-run pin.mjs. */ () => {
        fixture(
            /**
             * Add an unrelated submodule, pin twice and compare.
             *
             * @param {{ root: string, git: (...args: Array<string>) => string }} state - The fixture state.
             */
            (state) => {
                state.git('config', '-f', '.gitmodules', 'submodule.tests.path', 'examples/tests');
                state.git('config', '-f', '.gitmodules', 'submodule.tests.url', 'https://example.invalid/tests');
                /**
                 * Read every `.gitmodules` setting in a stable order.
                 *
                 * @returns {Array<string>} The sorted `key=value` lines.
                 */
                const settings = () => state.git('config', '-f', '.gitmodules', '--list').split('\n').sort();
                const first = settings();
                pinReferences(state.root);
                assert.deepEqual(settings(), first);
                assert.ok(first.includes('submodule.tests.path=examples/tests'));
                assert.equal(
                    first.filter(
                        /**
                         * Keep only the reference's path setting.
                         *
                         * @param {string} line - One setting.
                         * @returns {boolean} Whether it is the reference path.
                         */
                        (line) => line.startsWith('submodule.upstream/effect-stable.path=')
                    ).length,
                    1
                );
            }
        );
    }
);

for (const [label, change, expected] of [
    [
        'a moved pin',
        /**
         * Point the gitlink at another commit.
         *
         * @param {{ git: (...args: Array<string>) => string }} state - The fixture state.
         */
        (state) => {
            state.git('update-index', '--cacheinfo', `160000,${'b'.repeat(40)},externals/upstream/effect-stable`);
        },
        /Reference pin drift/,
    ],
    [
        'another upstream url',
        /**
         * Point the submodule at another repository.
         *
         * @param {{ git: (...args: Array<string>) => string }} state - The fixture state.
         */
        (state) => {
            state.git(
                'config',
                '-f',
                '.gitmodules',
                'submodule.upstream/effect-stable.url',
                'https://example.invalid/fork'
            );
        },
        /url drift/,
    ],
    [
        'a missing update = none',
        /**
         * Let Git's own commands fetch the whole upstream.
         *
         * @param {{ git: (...args: Array<string>) => string }} state - The fixture state.
         */
        (state) => {
            state.git('config', '-f', '.gitmodules', '--unset', 'submodule.upstream/effect-stable.update');
        },
        /update = none/,
    ],
    [
        'sparse paths that differ from the catalog',
        /**
         * Check out an extra directory.
         *
         * @param {{ git: (...args: Array<string>) => string }} state - The fixture state.
         */
        (state) => {
            state.git('config', '-f', '.gitmodules', '--add', 'submodule.upstream/effect-stable.sparse', '/docs/');
        },
        /sparse paths drift/,
    ],
    [
        'an uncatalogued reference submodule',
        /**
         * Declare a submodule the catalog does not list.
         *
         * @param {{ git: (...args: Array<string>) => string }} state - The fixture state.
         */
        (state) => {
            state.git('config', '-f', '.gitmodules', 'submodule.upstream/stray.path', 'externals/upstream/stray');
        },
        /Uncatalogued reference submodule/,
    ],
    [
        'an uncatalogued reference tree',
        /**
         * Copy source next to the submodules.
         *
         * @param {{ write: (path: string, text: string) => void }} state - The fixture state.
         */
        (state) => {
            state.write('externals/upstream/stray/index.ts', 'export {};\n');
        },
        /Uncatalogued reference tree/,
    ],
    [
        'file dependency',
        /**
         * Depend on a reference as a file package.
         *
         * @param {{ write: (path: string, text: string) => void }} state - The fixture state.
         */
        (state) => {
            state.write(
                'package.json',
                JSON.stringify({ dependencies: { unsafe: 'file:externals/upstream/effect-stable' } })
            );
        },
        /package dependency/,
    ],
    [
        'release drift',
        /**
         * Pin effect to another release.
         *
         * @param {{ write: (path: string, text: string) => void }} state - The fixture state.
         */
        (state) => {
            state.write('package.json', JSON.stringify({ dependencies: { effect: '3.22.5' } }));
        },
        /version drift/,
    ],
    [
        'missing workspace exclusion',
        /**
         * Empty the Nx ignore file.
         *
         * @param {{ write: (path: string, text: string) => void }} state - The fixture state.
         */
        (state) => {
            state.write('.nxignore', '');
        },
        /exclusions are missing/,
    ],
    [
        'missing CodeQL reference exclusion',
        /**
         * Drop the externals CodeQL exclusion.
         *
         * @param {{ write: (path: string, text: string) => void }} state - The fixture state.
         */
        (state) => {
            state.write('.github/codeql/codeql-config.yml', 'paths-ignore:\n  - examples/**\n');
        },
        /CodeQL reference exclusion is missing/,
    ],
])
    await test(
        `rejects ${label}`,
        /** Apply the change and expect the named rejection. */ () => {
            fixture(
                /**
                 * Break the fixture and check the error.
                 *
                 * @param {object} state - The fixture state.
                 */
                (state) => {
                    change(state);
                    assert.throws(
                        /** Run the check on the broken fixture. */ () => {
                            checkReferences(state.root);
                        },
                        expected
                    );
                }
            );
        }
    );

await test(
    'excludes every case/depth of reference directories while retaining active scans and house protections',
    /** Verify the repository's scanner policy without modifying preserved reference trees. */ () => {
        const { parse } = createRequire(import.meta.resolve('nx/package.json'))('yaml');
        /**
         * Parse one repository YAML file.
         *
         * @param {string} file - The path relative to the repository root.
         * @returns {object} The parsed document.
         */
        const read = (file) => parse(readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8'));
        const dependabot = read('.github/dependabot.yml');
        const codeql = read('.github/codeql/codeql-config.yml');
        const house = read('.github/smartcloud.yml');
        assert.ok(house.sync.exclude.includes('.github/dependabot.yml'));
        assert.equal(codeql['disable-default-queries'], undefined);
        assert.equal(codeql.paths, undefined);
        assert.ok(
            codeql['paths-ignore'].every(
                /**
                 * Reject glob syntax the scanners treat differently.
                 *
                 * @param {string} pattern - One CodeQL ignore pattern.
                 * @returns {boolean} Whether it uses no `?`, `+`, bracket or `!` syntax.
                 */
                (pattern) => !/[?+[\]!]/.test(pattern)
            )
        );

        const policies = [codeql['paths-ignore']];
        for (const ecosystem of ['github-actions', 'npm'])
            assert.ok(
                dependabot.updates.some(
                    /**
                     * Match an update entry to the ecosystem.
                     *
                     * @param {object} update - One Dependabot update entry.
                     * @returns {boolean} Whether it covers this ecosystem.
                     */
                    (update) => update['package-ecosystem'] === ecosystem
                )
            );
        for (const update of dependabot.updates) {
            assert.equal(update.schedule.interval, 'weekly');
            assert.equal(update.cooldown['default-days'], 7);
            assert.ok(
                Object.values(update.groups).some(
                    /**
                     * Find the security-update group.
                     *
                     * @param {object} group - One Dependabot group.
                     * @returns {boolean} Whether it applies to security updates.
                     */
                    (group) => group['applies-to'] === 'security-updates'
                )
            );
            policies.push(update['exclude-paths']);
        }
        for (const word of ['examples', 'externals']) {
            let variants = [''];
            for (const letter of word)
                variants = variants.flatMap(
                    /**
                     * Extend a spelling with the next letter in both cases.
                     *
                     * @param {string} prefix - A spelling built so far.
                     * @returns {Array<string>} The prefix with the lower- and upper-case letter.
                     */
                    (prefix) => [prefix + letter, prefix + letter.toUpperCase()]
                );
            for (const variant of variants) {
                const literal = `**/${variant}/**`;
                assert.ok(codeql['paths-ignore'].includes(literal), literal);
                for (const file of [`${variant}/package.json`, `nested/project/${variant}/deep/pnpm-lock.yaml`]) {
                    assert.ok(matchesGlob(file, literal), file);
                    for (const update of dependabot.updates)
                        assert.ok(
                            update['exclude-paths'].some(
                                /**
                                 * Check one Dependabot exclusion against the file.
                                 *
                                 * @param {string} pattern - One exclude-paths glob.
                                 * @returns {boolean} Whether it matches the file.
                                 */
                                (pattern) => matchesGlob(file, pattern)
                            ),
                            file
                        );
                }
            }
        }
        for (const file of [
            'apps/client/src/index.ts',
            'packages/contracts/src/action.ts',
            'tools/references/check.mjs',
            'notexamples/package.json',
            'nested/externals-copy/package.json',
            'nested/examples.ts',
        ])
            for (const patterns of policies)
                assert.ok(
                    !patterns.some(
                        /**
                         * Check one exclusion against an active file.
                         *
                         * @param {string} pattern - One exclusion glob.
                         * @returns {boolean} Whether it would wrongly exclude the file.
                         */
                        (pattern) => matchesGlob(file, pattern)
                    ),
                    file
                );
    }
);

await test(
    'OSV gitignore policy excludes reference directory segments but retains active manifests',
    /** Keep OSV's default gitignore-based scope narrow without suppressing vulnerability IDs. */ () => {
        fixture(
            /**
             * Copy the real gitignore into the fixture and check what Git ignores.
             *
             * @param {object} state - The fixture state.
             */
            (state) => {
                const { root, write } = state;
                write('.gitignore', readFileSync(new URL('../../.gitignore', import.meta.url), 'utf8'));
                const { parse } = createRequire(import.meta.resolve('nx/package.json'))('yaml');
                const house = parse(readFileSync(new URL('../../.github/smartcloud.yml', import.meta.url), 'utf8'));
                const workflow = parse(
                    readFileSync(new URL('../../.github/workflows/house-scorecard.yml', import.meta.url), 'utf8')
                );
                assert.ok(house.sync.exclude.includes('.github/workflows/house-scorecard.yml'));
                const steps = workflow.jobs['house-scorecard'].steps;
                const scanner = steps.find(
                    /**
                     * Find the Scorecard step.
                     *
                     * @param {object} step - One workflow step.
                     * @returns {boolean} Whether it runs the Scorecard action.
                     */
                    (step) => step.uses?.startsWith('ossf/scorecard-action@')
                );
                assert.equal(scanner.uses, 'ossf/scorecard-action@fa7117db83c52d787ae5a89f350999701505d78e');
                assert.equal(scanner.with.results_format, 'sarif');
                assert.equal(scanner.with.publish_results, false);
                assert.ok(
                    steps.some(
                        /**
                         * Find the SARIF upload for Scorecard.
                         *
                         * @param {object} step - One workflow step.
                         * @returns {boolean} Whether it uploads with the scorecard category.
                         */
                        (step) => step.with?.category === 'scorecard'
                    )
                );
                const excluded = [];
                for (const word of ['examples', 'externals']) {
                    let variants = [''];
                    for (const letter of word)
                        variants = variants.flatMap(
                            /**
                             * Extend a spelling with the next letter in both cases.
                             *
                             * @param {string} prefix - A spelling built so far.
                             * @returns {Array<string>} The prefix with the lower- and upper-case letter.
                             */
                            (prefix) => [prefix + letter, prefix + letter.toUpperCase()]
                        );
                    for (const variant of variants)
                        excluded.push(`${variant}/pnpm-lock.yaml`, `apps/nested/${variant}/deep/pnpm-lock.yaml`);
                }
                const retained = [
                    'pnpm-lock.yaml',
                    'apps/server/pnpm-lock.yaml',
                    'packages/nested/pnpm-lock.yaml',
                    'notexamples/pnpm-lock.yaml',
                    'nested/externals-copy/yarn.lock',
                    'nested/examples.ts',
                ];
                const ignored = execFileSync('git', ['-C', root, 'check-ignore', '--no-index', '--stdin'], {
                    input: [...excluded, ...retained].join('\n') + '\n',
                    encoding: 'utf8',
                })
                    .trim()
                    .split('\n');
                assert.deepEqual(ignored, excluded);
            }
        );
    }
);
