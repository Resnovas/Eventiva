/**
 * @file tools/lint/eventiva/module-boundaries.mjs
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

import { builtinModules } from 'node:module';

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
 * Node globals portable code may not read, each with the diagnostic ESLint reports at the use site.
 *
 * @since 0.0.1
 * @example
 * nodeGlobals[0].name; // 'process'
 */
export const nodeGlobals = [
    'process',
    'Buffer',
    'require',
    'module',
    'global',
    '__dirname',
    '__filename',
    'setImmediate',
].map(
    /**
     * Direct portable callers to inject the host capability instead.
     *
     * @param name - Node global unavailable on other hosts.
     * @returns The restricted-global entry ESLint reports at the use site.
     */
    (name) => ({ name, message: 'Portable code runs on Hermes and in browsers: take this from a service.' })
);
/**
 * Every Node built-in module in both its bare and `node:` spelling, for import restrictions on portable code.
 *
 * @since 0.0.1
 * @example
 * nodeBuiltins.includes('node:fs'); // true
 */
export const nodeBuiltins = [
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

/**
 * The Nx module-boundary constraints: type, layer and capability tags, then the portable external-import allowlist.
 *
 * @since 0.0.1
 * @example
 * ['error', { depConstraints: dependencyConstraints }];
 */
export const dependencyConstraints = [
    ...typeConstraints,
    ...layerConstraints,
    ...capabilityConstraints,
    ...portableOnly,
];
