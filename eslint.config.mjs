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
import { builtinModules } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import nx from '@nx/eslint-plugin';
import prettier from 'eslint-config-prettier';
import formatjs from 'eslint-plugin-formatjs';
import jsdoc from 'eslint-plugin-jsdoc';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';
import { noInlineCommentsRule } from './tools/comments/no-inline-comments.mjs';
import { isHouseSyncedSource } from './tools/comments/policy.mjs';
import { security, securityClient, securityDeclarations, securityServer } from './tools/lint/security.mjs';

const typeConstraints = [
    { sourceTag: 'type:core', onlyDependOnLibsWithTags: ['type:core'] },
    { sourceTag: 'type:shared', onlyDependOnLibsWithTags: ['type:core', 'type:shared'] },
    { sourceTag: 'type:runtime', onlyDependOnLibsWithTags: ['type:core', 'type:shared', 'type:runtime'] },
    { sourceTag: 'type:integration', onlyDependOnLibsWithTags: ['type:core', 'type:shared', 'type:integration'] },
    { sourceTag: 'type:extension', onlyDependOnLibsWithTags: ['type:core', 'type:shared', 'type:extension'] },
    {
        sourceTag: 'type:platform',
        onlyDependOnLibsWithTags: ['type:core', 'type:shared', 'type:runtime', 'type:integration', 'type:extension'],
    },
    { sourceTag: 'type:test', onlyDependOnLibsWithTags: ['*'] },
];

const capabilityConstraints = [
    { sourceTag: 'capability:contracts', onlyDependOnLibsWithTags: ['capability:contracts'] },
    { sourceTag: 'capability:schema', onlyDependOnLibsWithTags: ['capability:contracts', 'capability:schema'] },
    {
        sourceTag: 'capability:actions',
        onlyDependOnLibsWithTags: ['capability:contracts', 'capability:schema', 'capability:actions'],
    },
    { sourceTag: 'capability:flags', onlyDependOnLibsWithTags: ['capability:contracts', 'capability:flags'] },
    { sourceTag: 'capability:i18n', onlyDependOnLibsWithTags: ['capability:contracts', 'capability:i18n'] },
];

const serverOnly = [
    '@effect/platform-node',
    '@effect/platform-node-shared',
    '@effect/cluster',
    '@effect/sql',
    '@effect/sql-*',
    '@effect/workflow',
    '@effect/experimental',
    '@effect/rpc',
    '@effect/opentelemetry',
    '@openfeature/server-sdk',
    '@posthog/openfeature-node-provider',
    'posthog-node',
    'pg',
    'postgres',
    'mysql2',
    'better-sqlite3',
    'drizzle-orm',
    'drizzle-orm/*',
];

const layerConstraints = [
    { sourceTag: 'layer:shared', onlyDependOnLibsWithTags: ['layer:shared'], bannedExternalImports: serverOnly },
    {
        sourceTag: 'layer:frontend',
        onlyDependOnLibsWithTags: ['layer:frontend', 'layer:shared'],
        bannedExternalImports: serverOnly,
    },
    { sourceTag: 'layer:backend', onlyDependOnLibsWithTags: ['layer:backend', 'layer:shared'] },
    {
        sourceTag: 'layer:test',
        onlyDependOnLibsWithTags: ['layer:frontend', 'layer:backend', 'layer:shared', 'layer:test'],
    },
];

const portableOnly = [
    { sourceTag: 'type:core', allowedExternalImports: ['effect', 'effect/*'] },
    { sourceTag: 'type:shared', allowedExternalImports: ['effect', 'effect/*'] },
    { sourceTag: 'capability:actions', allowedExternalImports: ['effect', 'effect/*'] },
];

/**
 * Telemetry vendor SDKs that core must never import, matched by bare package name (EVE-289): Sentry (including its
 * internal and Expo packages), OpenTelemetry, the Effect OpenTelemetry bridge and PostHog. The portable allowlist sees only packages in the Nx graph, so an absent
 * or transitive SDK would slip past it. Core emits telemetry through Effect alone; exporters live in integrations.
 */
const vendorTelemetry =
    /^(?:@sentry(?:-internal)?\/|sentry-|@opentelemetry\/|@posthog\/|posthog-|@effect\/opentelemetry(?:\/|$))/;

const nodeGlobals = ['process', 'Buffer', 'require', 'module', 'global', '__dirname', '__filename', 'setImmediate'].map(
    /**
     * Direct portable callers to inject the host capability instead.
     *
     * @param name - Node global unavailable on other hosts.
     * @returns The restricted-global entry ESLint reports at the use site.
     */
    (name) => ({ name, message: 'Portable code runs on Hermes and in browsers: take this from a service.' })
);
const nodeBuiltins = [
    ...new Set(
        builtinModules.flatMap(
            /**
             * Cover both spellings of a built-in when restricting imports.
             *
             * @param name - Module identifier supplied by the installed Node runtime.
             * @returns The bare and protocol-prefixed identifiers.
             */
            (name) => [name.replace(/^node:/, ''), `node:${name.replace(/^node:/, '')}`]
        )
    ),
];

const root = dirname(fileURLToPath(import.meta.url));
const skip = new Set(['node_modules', 'dist', '.git', '.nx', 'examples', 'graphify-out', 'test-output', '.expo']);
const projects = [];
/**
 * Collect workspace-relative project roots and their declared tags, excluding generated trees.
 *
 * @param dir - Directory to scan for Nx project manifests.
 */
const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
        if (skip.has(entry)) continue;
        const path = join(dir, entry);
        if (entry === 'project.json') {
            const { tags = [] } = JSON.parse(readFileSync(path, 'utf8'));
            projects.push({ root: relative(root, dir), tags });
        } else if (statSync(path).isDirectory()) walk(path);
    }
};
for (const top of ['apps', 'packages', 'tests']) walk(join(root, top));

const lintable = /\.(?:[cm]?[jt]s|[jt]sx)$/;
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

const reactLifecycleMessage =
    'Initialize app-owned services in bootstrap before rendering product content. Derive render state or update its owner from events; use named React imports, never useEffect.';
const reactLifecycleRestriction = {
    name: 'react',
    importNames: ['useEffect', 'default'],
    message: reactLifecycleMessage,
};
const reactDynamicRestriction = {
    selector: 'ImportExpression[source.value="react"]',
    message: reactLifecycleMessage,
};
const noEmptyCatchRestriction = {
    selector: 'CatchClause > BlockStatement[body.length=0]',
    message:
        'Do not swallow errors in an empty catch block. Handle the specific expected error code (for example ENOENT or EBADF) and rethrow all other errors.',
};
const noPositionalUnionMemberIndexRestriction = {
    selector:
        'MemberExpression[computed=true][property.type="Literal"][property.raw=/^[0-9]+$/][object.type="MemberExpression"][object.computed=false][object.property.name="members"]',
    message:
        'Do not index Schema.Union.members by numeric position. Extract named schema constants and reference them directly in both unions.',
};
const baseSyntaxRestrictions = [reactDynamicRestriction, noEmptyCatchRestriction];

const noZeroDelayUiTimer = {
    meta: {
        type: 'problem',
        schema: [],
        messages: {
            stateOwner:
                'Do not defer UI state with a zero-delay timer. Keep state in one owner and update it from the event; use scoped Effect scheduling for genuine timed work.',
        },
    },
    /**
     * Check timer calls against their lexical bindings so local substitutes are not flagged.
     *
     * @param context - ESLint rule context for this source file.
     * @returns The call visitor used during traversal.
     */
    create(context) {
        return {
            /**
             * Report global timeouts with an omitted delay or literal zero.
             *
             * @param node - Call whose arguments and callee can establish the violation.
             */
            CallExpression(node) {
                if (
                    node.arguments.some(
                        /**
                         * Identify calls whose effective delay cannot be located by argument position.
                         *
                         * @param argument - One syntactic argument of the timer candidate.
                         * @returns Whether it expands an iterable at runtime.
                         */
                        (argument) => argument.type === 'SpreadElement'
                    )
                )
                    return;
                const delay = node.arguments[1];
                const literal =
                    delay?.type === 'UnaryExpression' && ['-', '+'].includes(delay.operator) ? delay.argument : delay;
                if (node.arguments.length !== 1 && !(literal?.type === 'Literal' && literal.value === 0)) return;
                const callee = node.callee;
                let global;
                if (callee.type === 'Identifier' && callee.name === 'setTimeout') global = callee;
                else if (
                    callee.type === 'MemberExpression' &&
                    callee.object.type === 'Identifier' &&
                    ['globalThis', 'window', 'self'].includes(callee.object.name) &&
                    ((!callee.computed &&
                        callee.property.type === 'Identifier' &&
                        callee.property.name === 'setTimeout') ||
                        (callee.computed &&
                            callee.property.type === 'Literal' &&
                            callee.property.value === 'setTimeout'))
                )
                    global = callee.object;
                if (!global) return;
                const reference = context.sourceCode.getScope(node).references.find(
                    /**
                     * Locate the binding for this occurrence rather than matching identifier text.
                     *
                     * @param entry - Reference recorded by ESLint for the current scope.
                     * @returns Whether it describes the exact callee or receiver under inspection.
                     */
                    (entry) => entry.identifier === global
                );
                if (reference?.resolved?.defs.length) return;
                context.report({ node, messageId: 'stateOwner' });
            },
        };
    },
};

/**
 * Decide whether a top-level statement imports the runtime TestClock service from `effect`.
 * Type-only imports cannot move test time, so they do not put a file under the wall-clock rule.
 *
 * @param statement - One top-level statement of the linted program.
 * @returns Whether it is a value import of the named `TestClock` export, under any local name.
 */
const importsTestClock = (statement) =>
    statement.type === 'ImportDeclaration' &&
    statement.source.value === 'effect' &&
    statement.importKind !== 'type' &&
    statement.specifiers.some(
        /**
         * Match the exported name rather than the local binding, so a renamed import still counts.
         *
         * @param specifier - One specifier of the `effect` import declaration.
         * @returns Whether it imports the `TestClock` value.
         */
        (specifier) =>
            specifier.type === 'ImportSpecifier' &&
            specifier.importKind !== 'type' &&
            (specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value) ===
                'TestClock'
    );

/**
 * Reject `Date.now()` and argument-less `new Date()` in files that drive time with TestClock. TestClock.adjust
 * moves only test time while the wall clock keeps moving, so a fixture deadline read from the wall clock drifts
 * away from the time the code under test compares it with. The check is lexical: it follows the global `Date`
 * binding, skips local shadows and explicit instants such as `new Date(0)`, and does not track aliases,
 * `globalThis.Date` or other clock APIs.
 */
const noWallClockWithTestClock = {
    meta: {
        type: 'problem',
        schema: [],
        messages: {
            sharedTimeline:
                'This file drives time with TestClock, but {{read}} reads the wall clock, which keeps moving while TestClock.adjust moves only test time. Read the time from the clock the code under test reads (yield* Clock.currentTimeMillis for the Effect Clock) so fixture deadlines and the code under test share one timeline.',
        },
    },
    /**
     * Build the per-file visitors; a file without a TestClock value import reports nothing.
     *
     * @param context - ESLint rule context for this source file.
     * @returns Visitors that report wall-clock reads through the global `Date` binding.
     */
    create(context) {
        let drivesTestClock = false;
        /**
         * Resolve the occurrence through its lexical scope so a local `Date` parameter or variable is not flagged.
         *
         * @param identifier - The `Date` identifier under inspection.
         * @returns Whether it refers to the global `Date` constructor.
         */
        const isGlobalDate = (identifier) =>
            !context.sourceCode.getScope(identifier).references.find(
                /**
                 * Locate the reference recorded for this exact identifier rather than matching its text.
                 *
                 * @param entry - One reference recorded by ESLint for the identifier's scope.
                 * @returns Whether it describes the identifier under inspection.
                 */
                (entry) => entry.identifier === identifier
            )?.resolved?.defs.length;
        return {
            /**
             * Record whether this file drives time with TestClock before any expression is visited.
             *
             * @param program - The root node whose body holds every import declaration.
             */
            Program(program) {
                drivesTestClock = program.body.some(importsTestClock);
            },
            /**
             * Report `Date.now()`, including computed literal and optional calls, through the global binding.
             *
             * @param node - Call whose callee can establish the wall-clock read.
             */
            CallExpression(node) {
                const callee = node.callee;
                if (
                    !drivesTestClock ||
                    callee.type !== 'MemberExpression' ||
                    callee.object.type !== 'Identifier' ||
                    callee.object.name !== 'Date'
                )
                    return;
                const property = callee.computed
                    ? callee.property.type === 'Literal' && callee.property.value
                    : callee.property.name;
                if (property !== 'now' || !isGlobalDate(callee.object)) return;
                context.report({ node, messageId: 'sharedTimeline', data: { read: 'Date.now()' } });
            },
            /**
             * Report `new Date()` without an explicit instant through the global binding.
             *
             * @param node - Construction whose callee and arguments establish the wall-clock read.
             */
            NewExpression(node) {
                if (
                    !drivesTestClock ||
                    node.callee.type !== 'Identifier' ||
                    node.callee.name !== 'Date' ||
                    node.arguments.length > 0 ||
                    !isGlobalDate(node.callee)
                )
                    return;
                context.report({ node, messageId: 'sharedTimeline', data: { read: 'new Date()' } });
            },
        };
    },
};

const noVendorTelemetry = {
    meta: {
        type: 'problem',
        schema: [],
        messages: {
            vendor: "'{{name}}' is a telemetry vendor SDK. Core is vendor-neutral: instrument with Effect logs and spans, and compose exporters from packages/integrations/*.",
        },
    },
    /**
     * Check every module-specifier form, because no-restricted-imports skips dynamic and type-query imports.
     *
     * @param context - ESLint rule context for this source file.
     * @returns Visitors for static, re-export, dynamic, type-query, import-equals and require specifiers.
     */
    create(context) {
        /**
         * Report a literal specifier naming a telemetry vendor package; computed specifiers are left to the graph audits.
         *
         * @param node - Node to report.
         * @param source - Specifier expression, if any.
         */
        const check = (node, source) => {
            const name =
                source?.type === 'Literal' && typeof source.value === 'string'
                    ? source.value
                    : source?.type === 'TemplateLiteral' && source.expressions.length === 0
                      ? source.quasis[0]?.value.cooked
                      : undefined;
            if (name !== undefined && vendorTelemetry.test(name))
                context.report({ node, messageId: 'vendor', data: { name } });
        };
        return {
            /**
             * Check `import ... from`.
             *
             * @param node - Static import declaration.
             */
            ImportDeclaration(node) {
                check(node, node.source);
            },
            /**
             * Check `export ... from`.
             *
             * @param node - Named re-export, whose source may be absent.
             */
            ExportNamedDeclaration(node) {
                check(node, node.source);
            },
            /**
             * Check `export * from`.
             *
             * @param node - Namespace re-export.
             */
            ExportAllDeclaration(node) {
                check(node, node.source);
            },
            /**
             * Check `import(...)`.
             *
             * @param node - Dynamic import expression.
             */
            ImportExpression(node) {
                check(node, node.source);
            },
            /**
             * Check `typeof import(...)` and `import(...).T` type queries.
             *
             * @param node - Type-level import, whose literal sits inside a literal type node.
             */
            TSImportType(node) {
                check(node, node.argument?.type === 'TSLiteralType' ? node.argument.literal : node.argument);
            },
            /**
             * Check `import x = require(...)`.
             *
             * @param node - External module reference of an import-equals declaration.
             */
            TSExternalModuleReference(node) {
                check(node, node.expression);
            },
            /**
             * Check a direct `require(...)` call.
             *
             * @param node - Call that may be a CommonJS require.
             */
            CallExpression(node) {
                if (node.callee.type === 'Identifier' && node.callee.name === 'require') check(node, node.arguments[0]);
            },
        };
    },
};

const noDirectActionExecution = {
    meta: {
        type: 'problem',
        schema: [
            {
                type: 'object',
                properties: {
                    allowPreparedRun: { type: 'boolean' },
                },
                additionalProperties: false,
            },
        ],
        messages: {
            directHandler:
                'Do not call action .handler(...) directly in production code. Route every action call through ActionHost.execute or ActionHost.invoke so identity, policy, approval and audit gates cannot be bypassed.',
            preparedRun:
                'Do not access prepared.run outside packages/runtime/src/execution.ts (or reviewed ActionBinding wrappers). Route execution through ActionHost.execute or ActionHost.invoke.',
        },
    },
    /**
     * Block direct .handler(...) invocations and prepared.run reads in production source outside the canonical executor.
     *
     * @param context - ESLint rule context for the current source file.
     * @returns AST visitors checking direct handler calls and prepared.run accesses.
     */
    create(context) {
        const allowPreparedRun = Boolean(context.options[0]?.allowPreparedRun);
        /**
         * Match a named property access in both dot and literal-bracket forms.
         *
         * @param node - MemberExpression under inspection.
         * @param name - Target property name.
         * @returns Whether the member expression addresses `name`.
         */
        const isProperty = (node, name) =>
            (!node.computed && node.property.type === 'Identifier' && node.property.name === name) ||
            (node.computed && node.property.type === 'Literal' && node.property.value === name);
        return {
            /**
             * Reject direct `.handler(...)` calls in production code.
             *
             * @param node - CallExpression node being checked.
             */
            CallExpression(node) {
                if (node.callee.type === 'MemberExpression' && isProperty(node.callee, 'handler')) {
                    context.report({ node, messageId: 'directHandler' });
                }
            },
            /**
             * Reject `prepared.run` reads outside execution.ts and reviewed ActionBinding wrappers.
             *
             * @param node - MemberExpression node being checked.
             */
            MemberExpression(node) {
                if (
                    !allowPreparedRun &&
                    node.object.type === 'Identifier' &&
                    node.object.name === 'prepared' &&
                    isProperty(node, 'run')
                ) {
                    context.report({ node, messageId: 'preparedRun' });
                }
            },
        };
    },
};

const eventivaPlugin = {
    rules: {
        'no-zero-delay-ui-timer': noZeroDelayUiTimer,
        'no-inline-comments': noInlineCommentsRule,
        'no-wall-clock-with-test-clock': noWallClockWithTestClock,
        'no-vendor-telemetry': noVendorTelemetry,
        'no-direct-action-execution': noDirectActionExecution,
    },
};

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
    'tools/references/**/*.mjs',
    'tools/resources/**/*.mjs',
    'tools/storage/**/*.mjs',
    'tools/test-process/**/*.mjs',
    'tools/toolchain/**/*.mjs',
    'tools/verification/**/*.mjs',
];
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
const jsdocContracts = {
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
        'jsdoc/check-tag-names': ['error', { definedTags: ['fails', 'file', 'internal', 'agent-optimization'] }],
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
export default [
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
            '.claude/**',
            '.cursor/**',
            '.opencode/**',
            '.agents/skills/monitor-ci/**',
            'tests/boundaries/fixtures/**',
            ...houseSyncedSources('tools'),
        ],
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
                    depConstraints: [
                        ...typeConstraints,
                        ...layerConstraints,
                        ...capabilityConstraints,
                        ...portableOnly,
                    ],
                },
            ],
            '@typescript-eslint/no-explicit-any': 'error',
            '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
            'eventiva/no-inline-comments': ['error', { ratchetPath: 'tools/comments/ratchet.json', root }],
            'eventiva/no-wall-clock-with-test-clock': 'error',
            'no-restricted-imports': [
                'error',
                {
                    paths: [
                        reactLifecycleRestriction,
                        { name: 'zod', message: 'Eventiva is Zod-free: use effect/Schema.' },
                    ],
                },
            ],
            'no-restricted-modules': ['error', { paths: [{ name: 'react', message: reactLifecycleMessage }] }],
            'no-restricted-syntax': ['error', ...baseSyntaxRestrictions],
        },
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
        files: ['packages/**/src/**/*.ts'],
        rules: {
            'no-restricted-syntax': [
                'error',
                ...baseSyntaxRestrictions,
                { selector: 'ExportAllDeclaration', message: 'No barrels: export each name explicitly.' },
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
                        { name: 'zod', message: 'Eventiva is Zod-free: use effect/Schema.' },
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
                reactDynamicRestriction,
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
                        { name: 'zod', message: 'Eventiva is Zod-free: use effect/Schema.' },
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
                        { name: 'zod', message: 'Eventiva is Zod-free: use effect/Schema.' },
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
                { definedTags: ['fails', 'file', 'internal', 'agent-optimization', 'title'] },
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
                properties: ['permission'],
                message: 'Every action declares the permission the server Authorizer checks on every invocation.',
            },
        ]),
        files: ['**/*.{ts,tsx,mts}'],
    },
    prettier,
];
