/**
 * @file tests/boundaries/src/typed-lint.spec.ts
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
import { join } from 'node:path';
import { describe, expect, it } from '@effect/vitest';

/**
 * Where type-aware lint runs. Each workspace file's probes run in a short-lived child process, so only one project's
 * TypeScript program is in memory at a time rather than all six in one worker (EVE-414).
 */

const child = join(import.meta.dirname, 'typed-lint-child.mjs');

/**
 * Lint probe sources as one existing workspace file with the real production ESLint configuration, in a child process.
 *
 * @param file - Existing workspace file path determining ESLint scope and projectService resolution.
 * @param codes - The probe sources.
 * @returns The non-JSDoc rule ids each probe produced, in order.
 */
const typedRuleIds = (file: string, codes: ReadonlyArray<string>): ReadonlyArray<ReadonlyArray<string | null>> =>
    JSON.parse(execFileSync(process.execPath, [child], { input: JSON.stringify({ file, codes }), encoding: 'utf8' }));

describe(
    'module boundaries: typed lint scope',
    { timeout: 60_000 },
    /** Pin where type-aware lint runs. */ () => {
        it(
            'enforces promise checks across source, tests and tools',
            /** Check both refused and handled promises using real workspace paths. */ () => {
                const floatingPromise = 'export const run = (): void => { Promise.resolve(1); };\n';
                for (const file of [
                    'packages/contracts/src/action.ts',
                    'apps/server/src/main.ts',
                    'packages/runtime/src/telemetry.ts',
                ]) {
                    const [floating] = typedRuleIds(file, [floatingPromise]);
                    expect(floating, file).toContain('@typescript-eslint/no-floating-promises');
                }
                for (const file of [
                    'apps/client/src/bootstrap.spec.ts',
                    'tests/runtime/src/execution.spec.ts',
                    'tools/lint/eventiva/plugin.mjs',
                ]) {
                    const [floating, awaited, thenable, misused] = typedRuleIds(file, [
                        'Promise.resolve(1);',
                        'await Promise.resolve(1);',
                        'await 1;',
                        'if (Promise.resolve(false)) console.log(1);',
                    ]);
                    expect(floating, file).toContain('@typescript-eslint/no-floating-promises');
                    expect(awaited, file).toEqual([]);
                    expect(thenable, file).toContain('@typescript-eslint/await-thenable');
                    expect(misused, file).toContain('@typescript-eslint/no-misused-promises');
                }
            }
        );
    }
);
