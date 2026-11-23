/**
 * @file vitest.shared.ts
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

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const workspaceRoot = dirname(fileURLToPath(import.meta.url));

/**
 * The shared Vitest settings every test project extends. Tests live in their
 * own Nx projects under `tests/<package>/src/**`, mirroring the package they
 * test, and resolve workspace packages to their TypeScript sources through the
 * `@eventiva/source` condition. Coverage of the package under test below 90%
 * fails the run.
 *
 * @since 0.0.1
 * @param name - Identifier shown for this suite in Vitest and Nx reports.
 * @param covers - Source globs of the package under test, relative to the workspace root.
 * @param configUrl - The suite config's `import.meta.url`, anchoring discovery and reports.
 * @returns Shared Vitest configuration object with source resolution and 90% coverage thresholds.
 * @example
 * ```ts
 * export default testProject('runtime-tests', ['packages/runtime/src/**'], import.meta.url);
 * ```
 */
export const testProject = (name: string, covers: ReadonlyArray<string>, configUrl: string) => {
    const projectRoot = dirname(fileURLToPath(configUrl));
    return defineConfig({
        root: workspaceRoot,
        resolve: { conditions: ['@eventiva/source'] },
        ssr: { resolve: { conditions: ['@eventiva/source'] } },
        test: {
            name,
            dir: projectRoot,
            watch: false,
            ...(process.env['EVE_EVIDENCE_DIR'] === undefined
                ? {}
                : {
                      reporters: ['default', 'json'] as const,
                      outputFile: { json: join(process.env['EVE_EVIDENCE_DIR'], 'test-results.json') },
                  }),
            environment: 'node',
            include: ['src/**/*.spec.ts'],
            coverage: {
                enabled: covers.length > 0,
                provider: 'v8',
                reportsDirectory: join(projectRoot, 'test-output/coverage'),
                allowExternal: true,
                include: covers.map(
                    /**
                     * Anchor coverage globs at the shared Vite root rather than the suite config directory.
                     *
                     * @param glob - Package coverage glob relative to the workspace root.
                     * @returns Workspace-root-anchored coverage pattern.
                     */
                    (glob) => join(workspaceRoot, glob)
                ),
                thresholds: { lines: 90, functions: 90, statements: 90, branches: 90 },
            },
        },
    });
};
