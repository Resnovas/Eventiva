/**
 * @file eslint.config.mjs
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

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import nx from '@nx/eslint-plugin';
import oracles from '@tanstack/eslint-plugin-oracles';
import prettier from 'eslint-config-prettier';
import formatjs from 'eslint-plugin-formatjs';
import jsdoc from 'eslint-plugin-jsdoc';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';
import { isHouseSyncedSource } from './tools/comments/policy.mjs';
import { jsdocContracts } from './tools/lint/eventiva/jsdoc-contracts.mjs';
import { dependencyConstraints, nodeBuiltins, nodeGlobals } from './tools/lint/eventiva/module-boundaries.mjs';
import { eventivaPlugin } from './tools/lint/eventiva/plugin.mjs';
import { escalateWarnings, powerOfTen } from './tools/lint/eventiva/power-of-ten.mjs';
import {
    baseSyntaxRestrictions,
    noPositionalUnionMemberIndexRestriction,
    noPrototypeRebuildRestriction,
    reactLifecycleMessage,
    reactLifecycleRestriction,
    zodRestriction,
} from './tools/lint/eventiva/restrictions.mjs';
import { security, securityClient, securityDeclarations, securityServer } from './tools/lint/security.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const skip = new Set(['node_modules', 'dist', '.git', '.nx', 'examples', 'graphify-out', 'test-output', '.expo']);
const maxProjectDepth = 8;
/**
 * Collect workspace-relative project roots and their declared tags, excluding generated trees. The walk keeps an
 * explicit stack and stops `maxProjectDepth` directories below each top directory, so its work is bounded.
 *
 * @param tops - Workspace directories that hold Nx projects.
 * @returns The root and tags of every project manifest found.
 */
const findProjects = (tops) => {
    const found = [];
    const stack = tops.map(
        /**
         * Start each top directory at depth zero.
         *
         * @param top - Workspace-relative top directory.
         * @returns Its absolute path and depth.
         */
        (top) => ({ dir: join(root, top), depth: 0 })
    );
    while (stack.length > 0) {
        const { dir, depth } = stack.pop();
        for (const entry of readdirSync(dir)) {
            const path = join(dir, entry);
            if (entry === 'project.json')
                found.push({ root: relative(root, dir), tags: JSON.parse(readFileSync(path, 'utf8')).tags ?? [] });
            else if (!skip.has(entry) && depth < maxProjectDepth && statSync(path).isDirectory())
                stack.push({ dir: path, depth: depth + 1 });
        }
    }
    return found;
};
const projects = findProjects(['apps', 'packages', 'tests']);

const lintable = /\.(?:[cm]?[jt]s|[jt]sx)$/;
/**
 * Re-exported so the boundaries test can pin the R10 escalation without importing a tools path.
 *
 * @since 0.0.1
 * @example
 * escalateWarnings([{ rules: { eqeqeq: 'warn' } }]); // [{ rules: { eqeqeq: 'error' } }]
 */
export { escalateWarnings };

/**
 * List the house-synced JavaScript and TypeScript sources below one workspace directory.
 * Resnovas/.github owns their text: a local finding cannot be fixed here, because the next house sync overwrites the edit, so it is reported upstream instead.
 * The marker test is `isHouseSyncedSource`, the same opening-lines check that exempts these files from the inline-comment ban (ADR-0001).
 *
 * @since 0.0.1
 * @param {string} dir - Directory to scan, relative to the workspace root.
 * @returns {string[]} Sorted workspace-relative POSIX paths of the files whose opening lines carry the house sync marker.
 * @example
 * houseSyncedSources('tools').includes('tools/lint/security.mjs'); // true
 */
export const houseSyncedSources = (dir) =>
    readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
        .filter(
            /**
             * Keep only files ESLint could lint; directories and other assets carry no source header.
             *
             * @param {import('node:fs').Dirent} entry - One entry below the directory.
             * @returns {boolean} Whether it is a JavaScript or TypeScript file.
             */
            (entry) => entry.isFile() && lintable.test(entry.name)
        )
        .map(
            /**
             * Express the file as a pattern relative to this config, which is where flat-config ignores are anchored.
             *
             * @param {import('node:fs').Dirent} entry - One lintable file.
             * @returns {string} Its workspace-relative POSIX path.
             */
            (entry) => relative(root, join(entry.parentPath, entry.name)).replaceAll('\\', '/')
        )
        .filter(
            /**
             * Decide ownership from the file's own header, so a newly synced or newly localized file needs no list edit.
             *
             * @param {string} path - Workspace-relative file path.
             * @returns {boolean} Whether its opening lines carry the house sync marker.
             */
            (path) => isHouseSyncedSource(readFileSync(join(root, path), 'utf8'))
        )
        .sort();

/**
 * Scope a lint rule to projects carrying at least one requested tag.
 *
 * @param tags - Alternative Nx tags, not a required combination.
 * @returns TypeScript source globs relative to the workspace.
 */
const filesTagged = (...tags) =>
    projects
        .filter(
            /**
             * Include a project only when its manifest opts into this restriction.
             *
             * @param project - Root and tags read from one manifest.
             * @returns Whether any requested tag applies.
             */
            (project) =>
                tags.some(
                    /**
                     * Compare complete Nx labels without matching prefixes.
                     *
                     * @param tag - One alternative requested by the rule.
                     * @returns Whether the manifest declares this label.
                     */
                    (tag) => project.tags.includes(tag)
                )
        )
        .map(
            /**
             * Include source and configuration TypeScript beneath the matched root.
             *
             * @param project - Manifest selected by its tags.
             * @returns The flat-config files pattern for this project.
             */
            (project) => `${project.root}/**/*.{ts,tsx,mts}`
        );
const portableFiles = filesTagged('layer:shared', 'layer:frontend');
const backendSources = projects
    .filter(
        /**
         * Select production backend projects; test projects host fake servers, not public entry points.
         *
         * @param project - Root and tags read from one manifest.
         * @returns Whether the project serves real requests.
         */
        (project) => project.tags.includes('layer:backend') && !project.tags.includes('type:test')
    )
    .map(
        /**
         * Limit the check to the project's source, excluding its own test fakes.
         *
         * @param project - Production backend project.
         * @returns The project's src glob.
         */
        (project) => `${project.root}/src/**/*.{ts,tsx,mts}`
    );
const runtimeFiles = filesTagged('capability:actions');
const coreFiles = filesTagged('type:core', 'type:shared', 'type:runtime');

/**
 * The globs held to the JSDoc contract, adopted one group at a time once its findings reach zero.
 * Every matching file must be linted by exactly one Nx `lint` target; the root project's target covers the root-owned paths.
 * House-synced files under a glob stay excluded by the global ignores, because Resnovas/.github owns them.
 *
 * @since 0.0.1
 * @example
 * jsdocAdoptedFiles.includes('eslint.config.mjs'); // true
 */
export const jsdocAdoptedFiles = [
    'eslint.config.mjs',
    'vitest.shared.ts',
    'ai-docs/src/**/*.ts',
    'apps/client/**/*.{ts,tsx,mts,js}',
    'apps/client-e2e/**/*.{ts,mts}',
    'packages/contracts/src/**/*.ts',
    'packages/integrations/*/src/**/*.{ts,tsx}',
    'packages/schema/src/**/*.ts',
    'packages/ui-modules/src/**/*.{ts,tsx}',
    'tests/boundaries/{src/**/*.ts,vitest.config.mts}',
    'tests/contracts/{src/**/*.ts,vitest.config.mts}',
    'tests/resources/{src/**/*.ts,vitest.config.mts}',
    'tests/schema/**/*.{ts,mts}',
    'tests/telemetry/{src/**/*.ts,fixtures/**/*.mjs,vitest.config.mts}',
    'tests/ui-modules/{src/**/*.{ts,tsx},vitest.config.mts}',
    'tools/comments/**/*.mjs',
    'tools/documentation/**/*.mjs',
    'tools/function-telemetry/**/*.mjs',
    'tools/lint/eventiva/**/*.mjs',
    'tools/references/**/*.mjs',
    'tools/resources/**/*.mjs',
    'tools/storage/**/*.mjs',
    'tools/test-process/**/*.mjs',
    'tools/toolchain/**/*.mjs',
    'tools/verification/**/*.mjs',
];

const checkedPromises = {
    '@typescript-eslint/no-floating-promises': 'error',
    '@typescript-eslint/no-misused-promises': 'error',
    '@typescript-eslint/await-thenable': 'error',
};
const productionTypeCheckedFiles = ['packages/**/src/**/*.{ts,tsx,mts}', 'apps/*/src/**/*.{ts,tsx,mts}'];
const productionTypeCheckedIgnores = ['**/*.{spec,test}.{ts,tsx,mts}', '**/__tests__/**'];
const recommendedTypeCheckedRules = Object.assign(
    {},
    ...tseslint.configs.recommendedTypeCheckedOnly.map(
        /**
         * Collect the type-checked preset rules without re-registering the TypeScript plugin already added by Nx.
         *
         * @param config - One flat-config slice from typescript-eslint's type-checked preset.
         * @returns Its rule map, or an empty object for base plugin-only entries.
         */
        (config) => config.rules ?? {}
    )
);

/**
 * Apply workspace boundaries before project-specific restrictions and formatting overrides.
 *
 * @since 0.0.1
 * @example
 * import config from './eslint.config.mjs';
 * const eslint = new ESLint({ overrideConfigFile: true, overrideConfig: config });
 */
export default escalateWarnings([
    ...nx.configs['flat/base'],
    ...nx.configs['flat/typescript'],
    ...nx.configs['flat/javascript'],
    {
        ignores: [
            '**/dist',
            '**/out-tsc',
            '**/test-output',
            '**/test-results',
            '**/playwright-report',
            '**/.expo',
            '**/vitest.config.*.timestamp*',
            'examples/**',
            'externals/**',
            'graphify-out/**',
            '**/node_modules',
            '**/.nx/**',
            '**/.agents/**',
            '**/.amp/**',
            '**/.claude/**',
            '**/.codex/**',
            '**/.cursor/**',
            '**/.opencode/**',
            '**/.run/**',
            '**/.vscode/**',
            '**/.zed/**',
            'tests/boundaries/fixtures/**',
            ...houseSyncedSources('tools'),
        ],
    },
    ...powerOfTen,
    oracles.configs.recommended,
    {
        ...oracles.configs.production,
        files: ['packages/**/src/**/*.{ts,tsx,mts,js,jsx,mjs}', 'apps/*/src/**/*.{ts,tsx,mts,js,jsx,mjs}'],
    },
    {
        files: ['**/*.ts', '**/*.tsx', '**/*.mts', '**/*.js', '**/*.mjs'],
        plugins: {
            eventiva: eventivaPlugin,
        },
        rules: {
            '@nx/enforce-module-boundaries': [
                'error',
                {
                    enforceBuildableLibDependency: false,
                    allow: ['^.*/eslint\\.config\\.mjs$', '^.*/vitest\\.shared(\\.ts)?$'],
                    depConstraints: dependencyConstraints,
                },
            ],
            '@typescript-eslint/no-explicit-any': 'error',
            '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
            'eventiva/no-inline-comments': ['error', { ratchetPath: 'tools/comments/ratchet.json', root }],
            'eventiva/no-wall-clock-with-test-clock': 'error',
            'no-restricted-imports': [
                'error',
                {
                    paths: [reactLifecycleRestriction, zodRestriction],
                },
            ],
            'no-restricted-modules': ['error', { paths: [{ name: 'react', message: reactLifecycleMessage }] }],
            'no-restricted-syntax': ['error', ...baseSyntaxRestrictions],
        },
    },
    {
        files: [
            'tests/*/src/**/*.{ts,tsx,mts}',
            'tests/integrations/*/src/**/*.{ts,tsx,mts}',
            'apps/*/tests/**/*.{ts,tsx,mts}',
            '**/src/**/*.{spec,test}.{ts,tsx,mts}',
        ],
        languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: root } },
        rules: checkedPromises,
    },
    {
        files: ['*.mjs', 'tools/**/*.{js,mjs}', 'tests/**/*.mjs', 'apps/server/tests/**/*.mjs'],
        languageOptions: {
            parser: tseslint.parser,
            parserOptions: {
                project: ['./tsconfig.lint.json'],
                tsconfigRootDir: root,
                disallowAutomaticSingleRunInference: true,
            },
        },
        plugins: { '@typescript-eslint': tseslint.plugin },
        rules: checkedPromises,
    },
    {
        files: productionTypeCheckedFiles,
        ignores: productionTypeCheckedIgnores,
        languageOptions: {
            parserOptions: {
                projectService: true,
                tsconfigRootDir: root,
            },
        },
        rules: recommendedTypeCheckedRules,
    },
    {
        files: ['packages/runtime/src/telemetry.ts'],
        rules: {
            '@typescript-eslint/no-unsafe-argument': 'off',
        },
    },
    {
        files: ['apps/**/src/**/*.{ts,tsx,mts,js,jsx,mjs}', 'packages/**/src/**/*.{tsx,mts,js,jsx,mjs}'],
        rules: { 'no-restricted-syntax': ['error', ...baseSyntaxRestrictions, noPrototypeRebuildRestriction] },
    },
    {
        files: ['packages/**/src/**/*.ts'],
        rules: {
            'no-restricted-syntax': [
                'error',
                ...baseSyntaxRestrictions,
                { selector: 'ExportAllDeclaration', message: 'No barrels: export each name explicitly.' },
                noPrototypeRebuildRestriction,
            ],
        },
    },
    {
        files: ['packages/contracts/src/**/*.ts'],
        rules: {
            'no-restricted-syntax': [
                'error',
                ...baseSyntaxRestrictions,
                { selector: 'ExportAllDeclaration', message: 'No barrels: export each name explicitly.' },
                noPositionalUnionMemberIndexRestriction,
                noPrototypeRebuildRestriction,
            ],
        },
    },
    {
        files: ['tests/telemetry/src/**/*.spec.ts'],
        rules: {
            'no-restricted-imports': [
                'error',
                {
                    paths: [
                        reactLifecycleRestriction,
                        zodRestriction,
                        ...['node:child_process', 'child_process'].map(
                            /**
                             * Restrict both spellings of direct child-process imports. @agent-optimization reviewed=2026-11-20; result=best-found; evidence=docs/core-qualification/telemetry-timeouts.md#function-optimization-review
                             *
                             * @param name - Built-in specifier bypassing the measured test harness.
                             * @returns An import diagnostic pointing to the bounded runner.
                             */ (name) => ({
                                name,
                                message:
                                    'Use childTests/runChild from ./child-process.ts: record every child timing and declare budgets that fit the test timeout.',
                            })
                        ),
                    ],
                },
            ],
            'no-restricted-syntax': [
                'error',
                ...baseSyntaxRestrictions,
                {
                    selector: 'ImportExpression[source.value=/^(node:)?child_process$/]',
                    message:
                        'Use childTests/runChild from ./child-process.ts: dynamic subprocess imports bypass timing and budget enforcement.',
                },
                {
                    selector: 'CallExpression[callee.name="require"][arguments.0.value=/^(node:)?child_process$/]',
                    message:
                        'Use childTests/runChild from ./child-process.ts: require subprocess calls bypass timing and budget enforcement.',
                },
            ],
        },
    },
    {
        files: portableFiles,
        rules: {
            'no-restricted-imports': [
                'error',
                {
                    paths: [
                        reactLifecycleRestriction,
                        zodRestriction,
                        ...nodeBuiltins.map(
                            /**
                             * Restrict host-specific imports in shared and frontend code. @agent-optimization reviewed=2026-11-20; result=best-found; evidence=docs/core-qualification/telemetry-timeouts.md#function-optimization-review
                             *
                             * @param name - Bare or protocol-prefixed Node module identifier.
                             * @returns An import diagnostic explaining the portability boundary.
                             */ (name) => ({
                                name,
                                message: 'Portable code runs on Hermes and in browsers: no Node built-ins.',
                            })
                        ),
                    ],
                },
            ],
            'no-restricted-globals': ['error', ...nodeGlobals],
        },
    },
    {
        files: runtimeFiles,
        rules: {
            'no-restricted-imports': [
                'error',
                {
                    paths: [
                        reactLifecycleRestriction,
                        zodRestriction,
                        ...nodeBuiltins.map(
                            /**
                             * Require action runtime code to obtain host capabilities from services. @agent-optimization reviewed=2026-11-20; result=best-found; evidence=docs/core-qualification/telemetry-timeouts.md#function-optimization-review
                             *
                             * @param name - Bare or protocol-prefixed Node module identifier.
                             * @returns An import diagnostic naming the service boundary.
                             */ (name) => ({
                                name,
                                message:
                                    'The action runtime takes platform capabilities from services, not Node built-ins.',
                            })
                        ),
                    ],
                },
            ],
        },
    },
    { files: coreFiles, rules: { 'eventiva/no-vendor-telemetry': 'error' } },
    {
        files: [
            'packages/*/src/**/*.{ts,tsx,mts}',
            'packages/*/*/src/**/*.{ts,tsx,mts}',
            'apps/*/src/**/*.{ts,tsx,mts}',
        ],
        ignores: ['packages/runtime/src/execution.ts'],
        plugins: { eventiva: eventivaPlugin },
        rules: {
            'eventiva/no-direct-action-execution': 'error',
        },
    },
    {
        files: [
            'packages/runtime/src/host.ts',
            'packages/runtime/src/settings.ts',
            'packages/runtime/src/catalogue-import.ts',
        ],
        plugins: { eventiva: eventivaPlugin },
        rules: {
            'eventiva/no-direct-action-execution': ['error', { allowPreparedRun: true }],
        },
    },
    {
        files: ['apps/client/**/*.tsx', 'apps/client/**/*.ts', 'packages/ui-modules/src/**/*.{ts,tsx}'],
        plugins: {
            formatjs,
            'react-hooks': reactHooks,
            eventiva: eventivaPlugin,
        },
        rules: {
            ...reactHooks.configs.recommended.rules,
            'eventiva/no-zero-delay-ui-timer': 'error',
            'formatjs/no-literal-string-in-jsx': 'error',
            'formatjs/enforce-default-message': ['error', 'literal'],
            'formatjs/enforce-placeholders': 'error',
            'formatjs/no-offset': 'error',
        },
    },
    { files: jsdocAdoptedFiles, ...jsdocContracts },
    {
        files: ['ai-docs/src/**/*.ts'],
        rules: {
            'jsdoc/check-tag-names': [
                'error',
                { definedTags: ['comment', 'fails', 'file', 'internal', 'agent-optimization', 'title'] },
            ],
        },
    },
    { files: ['**/*.{js,mjs,cjs}'], plugins: { jsdoc }, rules: { 'jsdoc/no-types': 'off' } },
    {
        ...security,
        files: ['**/*.{ts,tsx,mts,js,mjs}'],
        ignores: ['packages/integrations/sql/src/migrations.ts'],
        rules: {
            ...security.rules,
            'house-security/no-secret-env': ['error', { allow: ['EXPO_PUBLIC_POSTHOG_KEY'] }],
        },
    },
    {
        ...securityClient,
        files: portableFiles,
        rules: {
            ...securityClient.rules,
            'house-security/no-secret-env': ['error', { client: true, allow: ['EXPO_PUBLIC_POSTHOG_KEY'] }],
        },
    },
    { ...securityServer, files: backendSources },
    {
        ...securityDeclarations([
            {
                callee: 'define',
                source: '(?:^|/)action(?:\\.ts)?$',
                argument: 1,
                properties: ['permission', 'rateLimit'],
                message:
                    'Every action declares the permission the server Authorizer checks and the rate limit the runtime enforces on every invocation.',
            },
        ]),
        files: ['**/*.{ts,tsx,mts}'],
    },
    prettier,
]);
