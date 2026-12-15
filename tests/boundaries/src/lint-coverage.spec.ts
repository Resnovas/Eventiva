/**
 * @file tests/boundaries/src/lint-coverage.spec.ts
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
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, matchesGlob, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@effect/vitest';
import { createProjectGraphAsync } from '@nx/devkit';
import { ESLint } from 'eslint';
import { houseSyncedSources, jsdocAdoptedFiles } from '../../../eslint.config.mjs';

/**
 * Which lint target checks each tracked source file. It lives in its own file so the Nx project graph and ESLint
 * file walk it loads are held by a worker of their own rather than added to the other boundary probes' heap (EVE-414).
 */

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');

const syncedMarker = 'Synced from Resnovas/.github';

/**
 * Everything the coverage cases need from the real config, git index and Nx project graph.
 */
interface LintCoverage {
    /** Every tracked JavaScript or TypeScript file. */
    readonly tracked: ReadonlyArray<string>;
    /** The tracked files the root flat config does not ignore, so some `eslint` run must check them. */
    readonly lintable: ReadonlySet<string>;
    /** One corrective diagnostic per lintable file that is not linted by exactly its owner's lint target. */
    readonly misrouted: ReadonlyArray<string>;
    /** The projects whose lint targets reach each lintable file. */
    readonly lintedBy: ReadonlyMap<string, ReadonlyArray<string>>;
}

/**
 * Pair every tracked source with the Nx lint targets that reach it, using inferred and explicit targets alike.
 * A target reaches a file when the file sits at or below a path its `eslint` command names, resolved from its `cwd`.
 *
 * @returns The tracked and lintable sources, which targets lint each one, and every file not linted by exactly its owner.
 */
const measureLintCoverage = async (): Promise<LintCoverage> => {
    const graph = await createProjectGraphAsync({ exitOnError: false });
    const projects = Object.values(graph.nodes);
    const targets = projects.flatMap(
        /**
         * Read the ESLint inputs of one project's lint target, failing on a lint command that is not a plain `eslint` run.
         *
         * @param project - One node of the real project graph.
         * @returns The project's name with the workspace-relative paths its lint command passes to ESLint, or nothing without a lint target.
         */
        (project) => {
            const options: { readonly cwd?: unknown; readonly command?: unknown } =
                project.data.targets?.['lint']?.options ?? {};
            if (typeof options.command !== 'string') return [];
            const [binary, ...args] = options.command.split(/\s+/);
            expect(binary, `${project.name}'s lint target must run eslint on explicit paths`).toBe('eslint');
            const cwd = typeof options.cwd === 'string' ? options.cwd : project.data.root;
            return [
                {
                    name: project.name,
                    paths: args
                        .filter(
                            /**
                             * Keep file and directory operands; flags select formatting, not coverage.
                             *
                             * @param arg - One command-line argument after `eslint`.
                             * @returns Whether it names a path.
                             */
                            (arg) => !arg.startsWith('-')
                        )
                        .map(
                            /**
                             * Resolve an operand against the target's working directory.
                             *
                             * @param arg - One path operand.
                             * @returns The operand as a workspace-relative path, `.` for the workspace itself.
                             */
                            (arg) => normalize(join(cwd, arg))
                        ),
                },
            ];
        }
    );
    const tracked = execFileSync('git', ['ls-files', '-z'], {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
    })
        .split('\0')
        .filter(
            /**
             * Keep the source extensions the flat config lints.
             *
             * @param file - One tracked path.
             * @returns Whether it is a JavaScript or TypeScript file.
             */
            (file) => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file)
        );
    const rootConfig = new ESLint({ cwd: root, overrideConfigFile: join(root, 'eslint.config.mjs') });
    const lintable = new Set<string>();
    for (const file of tracked) if (!(await rootConfig.isPathIgnored(join(root, file)))) lintable.add(file);
    const lintedBy = new Map<string, ReadonlyArray<string>>();
    const misrouted: Array<string> = [];
    for (const file of lintable) {
        const linters = targets
            .filter(
                /**
                 * Decide whether one target's command reaches the file.
                 *
                 * @param target - One discovered lint target.
                 * @returns Whether any of its paths is the file or one of its directories.
                 */
                (target) =>
                    target.paths.some(
                        /**
                         * Compare whole path segments, so `tools` never reaches `tools-old`.
                         *
                         * @param path - One workspace-relative path operand.
                         * @returns Whether it contains the file.
                         */
                        (path) => path === '.' || file === path || file.startsWith(`${path}/`)
                    )
            )
            .map(
                /**
                 * Name the project whose target reaches the file.
                 *
                 * @param target - One reaching lint target.
                 * @returns Its project name.
                 */
                (target) => target.name
            );
        const owner = projects
            .filter(
                /**
                 * Keep the projects whose root contains the file; Nx assigns it to the deepest one.
                 *
                 * @param project - One node of the real project graph.
                 * @returns Whether the file lies below its root.
                 */
                (project) => project.data.root === '.' || file.startsWith(`${project.data.root}/`)
            )
            .sort(
                /**
                 * Order containing projects from the deepest root outwards.
                 *
                 * @param a - One containing project.
                 * @param b - Another containing project.
                 * @returns A negative number when `a` has the deeper root.
                 */
                (a, b) => b.data.root.length - a.data.root.length
            )[0]?.name;
        lintedBy.set(file, linters);
        if (linters.length !== 1 || linters[0] !== owner)
            misrouted.push(
                `${file} is owned by ${owner ?? 'no project'} but linted by ${linters.join(', ') || 'no target'}. Lint it from exactly its owner's target; root-owned paths belong in the root project's lint command in package.json.`
            );
    }
    return { tracked, lintable, misrouted, lintedBy };
};

const coverageMemo: { measured?: Promise<LintCoverage> } = {};
/**
 * Share one graph and ignore scan between the coverage cases; each takes several seconds.
 *
 * @returns The memoized coverage measurement.
 */
const lintCoverage = () => (coverageMemo.measured ??= measureLintCoverage());

describe(
    'lint coverage',
    { timeout: 120_000 },
    /** Prove the real config's files reach exactly one Nx lint target, so `nx run-many -t lint` enforces what the config adopts. */ () => {
        const discovered = new ESLint({ cwd: root });

        it(
            'lints every first-party source from exactly the lint target of the project that owns it',
            /** The root project's target covers root tooling without re-linting files other projects own. */ async () => {
                const { lintable, misrouted, lintedBy } = await lintCoverage();
                expect(misrouted).toEqual([]);
                for (const file of ['eslint.config.mjs', 'vitest.shared.ts', 'tools/comments/policy.mjs'])
                    expect(lintedBy.get(file)).toEqual(['@eventiva/eventiva']);
                expect(lintable.has('tests/boundaries/src/boundaries.spec.ts')).toBe(true);
                expect(lintedBy.get('tests/boundaries/src/boundaries.spec.ts')).toEqual(['@eventiva/boundaries-tests']);
            }
        );

        it(
            'adopts the JSDoc contract only where a lint target runs it',
            /** A glob that reaches no linted file, or a file ignored for any reason but the house sync, adopts nothing. */ async () => {
                const { tracked, lintable, lintedBy } = await lintCoverage();
                const synced = new Set(houseSyncedSources('tools'));
                for (const glob of jsdocAdoptedFiles) {
                    const matches = tracked.filter(
                        /**
                         * Expand the adopted glob over the git index, as ESLint matches it against workspace paths.
                         *
                         * @param file - One tracked source.
                         * @returns Whether the glob selects it.
                         */
                        (file) => matchesGlob(file, glob)
                    );
                    const adopted = matches.filter(
                        /**
                         * Keep the files the config actually checks.
                         *
                         * @param file - One selected source.
                         * @returns Whether the root config lints it.
                         */
                        (file) => lintable.has(file)
                    );
                    expect(adopted.length, `${glob} must select at least one linted file`).toBeGreaterThan(0);
                    expect(
                        matches.filter(
                            /**
                             * Find selected files the config skips for a reason other than house ownership.
                             *
                             * @param file - One selected source.
                             * @returns Whether it is ignored without being house-synced.
                             */
                            (file) => !lintable.has(file) && !synced.has(file)
                        ),
                        `${glob} selects ignored files`
                    ).toEqual([]);
                    expect(
                        adopted.filter(
                            /**
                             * Find adopted files that no single lint target checks.
                             *
                             * @param file - One adopted source.
                             * @returns Whether its target count differs from one.
                             */
                            (file) => lintedBy.get(file)?.length !== 1
                        ),
                        `${glob} adopts files no lint target checks`
                    ).toEqual([]);
                }
            }
        );

        it(
            'reports a missing contract on an Eventiva-owned root tool',
            /** The root target's files get the same contract as package sources, with a passing control. */ async () => {
                const filePath = join(root, 'tools/verification/affected.mjs');
                expect(await discovered.isPathIgnored(filePath)).toBe(false);
                /**
                 * Lint source as a root tool and keep each rule with its message.
                 *
                 * @param code - The probe source text.
                 * @returns Each diagnostic's rule id and message.
                 */
                const lint = async (code: string) =>
                    (await discovered.lintText(code, { filePath }))[0]?.messages.map(
                        /**
                         * Keep the rule and its corrective message, not positions.
                         *
                         * @param message - One ESLint diagnostic.
                         * @returns Its rule id and message.
                         */
                        (message) => ({ rule: message.ruleId, message: message.message })
                    ) ?? [];
                const contract = [
                    '/**',
                    ' * Name one verification stage for its report line.',
                    ' *',
                    ' * @since 0.0.1',
                    ' * @param {string} name - The command the stage runs.',
                    ' * @returns {string} The same command, unchanged.',
                    ' * @example',
                    " * stage('verify:static');",
                    ' */',
                    'export const stage = (name) => name;',
                    '',
                ].join('\n');
                expect(await lint(contract)).toEqual([]);
                expect(await lint('export const stage = (name) => name;\n')).toEqual(
                    expect.arrayContaining([expect.objectContaining({ rule: 'jsdoc/require-jsdoc' })])
                );
                expect(await lint(contract.replace(' * @since 0.0.1\n', ''))).toEqual([
                    {
                        rule: 'jsdoc/no-restricted-syntax',
                        message: 'Record when this export arrived with @since <package version>.',
                    },
                ]);
            }
        );

        it(
            'leaves only files whose opening lines carry the house sync marker to Resnovas/.github',
            /** The marker in a header excludes a file; the same text later in an Eventiva file does not. */ async () => {
                const dir = 'tests/boundaries/test-output/house-synced';
                rmSync(join(root, dir), { recursive: true, force: true });
                mkdirSync(join(root, dir, 'nested'), { recursive: true });
                writeFileSync(
                    join(root, dir, 'nested/header.mjs'),
                    `// ${syncedMarker} templates/tools/header.mjs. Edit it there.\nexport const header = 1;\n`
                );
                writeFileSync(
                    join(root, dir, 'line-12.ts'),
                    `${'export {};\n'.repeat(11)}export const marker = '${syncedMarker}';\n`
                );
                writeFileSync(
                    join(root, dir, 'line-13.mjs'),
                    `${'export {};\n'.repeat(12)}export const marker = '${syncedMarker}';\n`
                );
                writeFileSync(join(root, dir, 'notes.md'), `${syncedMarker}\n`);
                expect(houseSyncedSources(dir)).toEqual([`${dir}/line-12.ts`, `${dir}/nested/header.mjs`]);

                const synced = 'tools/test-process/process.mjs';
                expect(readFileSync(join(root, synced), 'utf8').split('\n', 1)[0]).toContain(syncedMarker);
                expect(await discovered.isPathIgnored(join(root, synced))).toBe(true);
                const owned = 'tools/comments/policy.mjs';
                const text = readFileSync(join(root, owned), 'utf8');
                expect(text.indexOf(syncedMarker)).toBeGreaterThan(text.split('\n', 12).join('\n').length);
                expect(await discovered.isPathIgnored(join(root, owned))).toBe(false);
                expect(houseSyncedSources('tools')).toEqual(expect.arrayContaining([synced]));
                expect(houseSyncedSources('tools')).not.toContain(owned);
            }
        );
    }
);
