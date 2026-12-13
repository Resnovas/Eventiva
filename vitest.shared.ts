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
import type { Reporter } from 'vitest/node';

const workspaceRoot = dirname(fileURLToPath(import.meta.url));
/** The hard floor: coverage below it fails the run and blocks the pull request. */
const coverageFloor = 90;
/** The repository-wide target: coverage below it passes with a warning. */
const coverageTarget = 95;
const coverageMetrics = ['statements', 'branches', 'functions', 'lines'] as const;
/** What every contributor, human or agent, should aim for, printed beside every coverage warning or failure. */
const coverageGuidance = `Aim for 100% coverage for your new additions, minimum coverage for the entire repository of ${coverageTarget}%. ${coverageFloor}% is the hard floor that blocks merging.`;

/**
 * Compute the overall summary of an Istanbul coverage map without trusting its shape.
 *
 * @param coverage - The coverage map Vitest hands to reporters.
 * @returns The summary object, or undefined when the map cannot summarize itself.
 */
const coverageSummary = (coverage: unknown): object | undefined => {
    if (typeof coverage !== 'object' || coverage === null || !('getCoverageSummary' in coverage)) return undefined;
    const summarize = coverage.getCoverageSummary;
    if (typeof summarize !== 'function') return undefined;
    const summary: unknown = Reflect.apply(summarize, coverage, []);
    return typeof summary === 'object' && summary !== null ? summary : undefined;
};

/**
 * Read the percentage of one metric from a coverage summary.
 *
 * @param summary - The summary from `coverageSummary`.
 * @param metric - The metric to read.
 * @returns The percentage, or undefined when the summary has none for it.
 */
const coveragePercent = (summary: object, metric: (typeof coverageMetrics)[number]): number | undefined => {
    const entry: unknown = Reflect.get(summary, metric);
    if (typeof entry !== 'object' || entry === null || !('pct' in entry)) return undefined;
    return typeof entry.pct === 'number' ? entry.pct : undefined;
};

/**
 * Warn when a project's coverage is under the repository target, and state the targets, so the hard floor is never
 * mistaken for the goal. In GitHub Actions the warning is also an annotation on the pull request.
 *
 * @param name - The test project label.
 * @returns A Vitest reporter that only prints after coverage is collected.
 */
const coverageTargets = (name: string): Reporter => ({
    /**
     * List every metric under the target, then the guidance.
     *
     * @param coverage - The collected coverage map.
     */
    onCoverage: (coverage) => {
        const summary = coverageSummary(coverage);
        if (summary === undefined) return;
        const short: Array<string> = [];
        for (const metric of coverageMetrics) {
            const percent = coveragePercent(summary, metric);
            if (percent !== undefined && percent < coverageTarget) short.push(`${metric} ${percent}%`);
        }
        if (short.length === 0) return;
        const message = `${name} coverage is under ${coverageTarget}%: ${short.join(', ')}. ${coverageGuidance}`;
        process.stderr.write(`\nWARNING: ${message}\n`);
        if (process.env['GITHUB_ACTIONS'] === 'true')
            process.stdout.write(`::warning title=Coverage below ${coverageTarget}%::${message}\n`);
    },
});

/**
 * The shared Vitest settings every test project extends. Tests live in their
 * own Nx projects under `tests/<package>/src/**`, mirroring the package they
 * test, and resolve workspace packages to their TypeScript sources through the
 * `@eventiva/source` condition. Coverage of the package under test below 90%
 * fails the run, and below 95% prints a warning with the targets: 100% for new
 * additions and 95% for the whole repository.
 *
 * @param name - Label displayed beside suite results in Vitest reports.
 * @param covers - Workspace-relative source globs; an empty list disables coverage.
 * @param configUrl - The suite config's import.meta.url, anchoring discovery and reports.
 * @returns A Node test configuration that resolves workspace source rather than built packages.
 * @since 0.0.1
 * @example
 * export default testProject('schema-tests', ['packages/schema/src/**'], import.meta.url);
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
            reporters:
                process.env['EVE_EVIDENCE_DIR'] === undefined
                    ? ['default', coverageTargets(name)]
                    : ['default', coverageTargets(name), 'json'],
            ...(process.env['EVE_EVIDENCE_DIR'] === undefined
                ? {}
                : { outputFile: { json: join(process.env['EVE_EVIDENCE_DIR'], 'test-results.json') } }),
            environment: 'node',
            include: ['src/**/*.spec.ts'],
            coverage: {
                enabled: covers.length > 0,
                provider: 'v8',
                reportsDirectory: join(projectRoot, 'test-output/coverage'),
                allowExternal: true,
                include: covers.map(
                    /**
                     * Anchor coverage at the shared Vite root rather than the suite directory.
                     *
                     * @param glob - Workspace-relative source pattern for the package under test.
                     * @returns An absolute include pattern for the V8 provider.
                     */ (glob) => join(workspaceRoot, glob)
                ),
                thresholds: {
                    lines: coverageFloor,
                    functions: coverageFloor,
                    statements: coverageFloor,
                    branches: coverageFloor,
                },
            },
        },
    });
};
