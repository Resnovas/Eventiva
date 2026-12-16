/**
 * @file tools/verification/static-affected.test.mjs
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
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { affectedPlan, affectedSteps } from './affected.mjs';
import { lintScopes, lintToolingChanged, lintedFiles, stagedPaths, stagedStatic } from './static-affected.mjs';

const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

await test('the commit gate keeps every verify:static command, runs Nx one task at a time and narrows only lint and typecheck', /** A gate added to verify:static must reach the hook unchanged. */ () => {
    const script = manifest.scripts['verify:static'];
    const full = script.split(' && ');
    assert.equal(full[0], 'nx run-many -t build', 'The hook runs commands in order, so the build every later command reads must come first.');
    /**
     * The commands the hook should run for a lint selection, built from the real script independently of `stagedStatic`.
     *
     * @param {Array<{ command: string, stdin: boolean }>} lint - The lint commands expected after the typecheck.
     * @returns {Array<{ command: string, stdin: boolean }>} Every expected hook command, in order.
     */
    const expected = (lint) =>
        full.flatMap(
            /**
             * The hook commands one verify:static command becomes.
             *
             * @param {string} command - One verify:static command.
             * @returns {Array<{ command: string, stdin: boolean }>} Its staged commands.
             */
            (command) => {
                if (command !== 'nx run-many -t lint typecheck')
                    return [{ command: command.startsWith('nx ') ? `${command} --parallel=1` : command, stdin: false }];
                return [{ command: 'nx affected -t typecheck --stdin --parallel=1', stdin: true }, ...lint];
            }
        );
    assert.deepEqual(
        stagedStatic(script, ['apps/server/src/main.ts', "packages/it's.ts"]),
        expected([{ command: `eslint --max-warnings=0 --no-warn-ignored 'apps/server/src/main.ts' 'packages/it'\\''s.ts'`, stdin: false }]),
        'Only the staged files are linted, each quoted for the shell.'
    );
    assert.deepEqual(stagedStatic(script, []), expected([]), 'With nothing to lint, ESLint is not run, because bare ESLint lints the whole directory.');
    assert.deepEqual(
        stagedStatic(script, 'affected'),
        expected([{ command: 'nx affected -t lint --stdin --parallel=1', stdin: true }]),
        'A shared lint input change lints every affected project.'
    );
});

await test('a shared lint input change lints the affected projects, any other change only its files', /** Read from the real nx.json, so a new shared input needs no second edit. */ () => {
    const nxJson = JSON.parse(readFileSync(new URL('../../nx.json', import.meta.url), 'utf8'));
    for (const path of ['eslint.config.mjs', 'tsconfig.base.json', 'tsconfig.lint.json', 'tools/lint/eventiva/power-of-ten.mjs', 'tools/comments/ratchet.json', 'pnpm-lock.yaml'])
        assert.equal(lintToolingChanged(['README.md', path], nxJson), true, `${path} configures every lint run.`);
    for (const path of ['packages/contracts/src/action.ts', 'tools/verification/static-affected.mjs', 'apps/server/tsconfig.json', 'eslint.config.mjs.bak'])
        assert.equal(lintToolingChanged([path], nxJson), false, `${path} affects only its own lint findings.`);
});

await test('the hook lints exactly the staged source files some lint target covers', /** CI lints what each target passes to ESLint; the hook must not lint more or less. */ () => {
    const graph = {
        nodes: {
            root: { data: { root: '.', targets: { lint: { options: { command: 'eslint eslint.config.mjs vitest.shared.ts tools' } } } } },
            server: { data: { root: 'apps/server', targets: { lint: { options: { command: 'eslint .' } } } } },
            fixture: { data: { root: 'tests/boundaries/fixtures/core', targets: {} } },
        },
    };
    const scopes = lintScopes(graph);
    assert.deepEqual(scopes, ['eslint.config.mjs', 'vitest.shared.ts', 'tools', 'apps/server']);
    assert.deepEqual(
        lintedFiles(
            [
                'eslint.config.mjs',
                'tools/verification/a.mjs',
                'toolsets/b.mjs',
                'scripts/c.mjs',
                'apps/server/src/main.ts',
                'apps/server-extra/d.ts',
                'apps/server/README.md',
                'tests/boundaries/fixtures/core/e.ts',
            ],
            scopes
        ),
        ['eslint.config.mjs', 'tools/verification/a.mjs', 'apps/server/src/main.ts']
    );
    assert.deepEqual(lintedFiles(['scripts/c.mjs', 'docs/a.md'], ['.']), ['scripts/c.mjs'], 'A whole-repository scope lints every source file.');
});

await test('the commit gate reads more than 1 MiB of staged path names', /** A commit removing a large tree once overflowed the default buffer. */ () => {
    const root = mkdtempSync(join(tmpdir(), 'staged-paths-'));
    try {
        execFileSync('git', ['init', '--quiet'], { cwd: root });
        const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: root, input: '' }).toString().trim();
        const names = Array.from(
            { length: 12_000 },
            /**
             * Name one staged file with a long path.
             *
             * @param {unknown} _ - Unused.
             * @param {number} index - The file's position.
             * @returns {string} The path.
             */
            (_, index) => `externals/upstream/${'deep/'.repeat(18)}${String(index).padStart(5, '0')}.ts`
        );
        execFileSync('git', ['update-index', '--add', '--index-info'], {
            cwd: root,
            input: names.map(
                /**
                 * Write one index entry.
                 *
                 * @param {string} name - The path.
                 * @returns {string} The `--index-info` line.
                 */
                (name) => `100644 ${blob}\t${name}`
            ).join('\n'),
        });
        assert.ok(names.join('\0').length > 1024 * 1024, 'The fixture exceeds the default buffer.');
        assert.deepEqual(stagedPaths(root), [...names].sort());
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

await test('every verification script reads staged paths through stagedPaths', /** A second reader with the default buffer broke the same commit. */ () => {
    const directory = new URL('.', import.meta.url);
    const readers = readdirSync(directory)
        .filter(
            /**
             * Keep the verification scripts, not their tests or the helper itself.
             *
             * @param {string} name - A file in tools/verification.
             * @returns {boolean} Whether it is a script to inspect.
             */
            (name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs') && name !== 'static-affected.mjs'
        )
        .filter(
            /**
             * Find scripts that list staged paths themselves.
             *
             * @param {string} name - A verification script.
             * @returns {boolean} Whether it runs its own `git diff --cached`.
             */
            (name) => /'diff',\s*'--cached'/.test(readFileSync(new URL(name, directory), 'utf8'))
        );
    assert.deepEqual(readers, [], 'Import stagedPaths from static-affected.mjs instead.');
});

await test('affected tests give the staged paths only to Nx, never to node --test', /** The test runner exits without reading stdin, so a large list failed with EPIPE. */ () => {
    const paths = ['package.json', 'tools/verification/affected.mjs'];
    const plan = affectedPlan(paths, ['tools/verification/static-affected.test.mjs']);
    const [nx, tooling] = affectedSteps(plan, paths, undefined);
    assert.deepEqual(nx, { argv: plan.nx, input: 'package.json\ntools/verification/affected.mjs\n' });
    assert.deepEqual(tooling, { argv: plan.tooling });
    assert.deepEqual(affectedSteps(plan, paths, 'tooling'), [{ argv: plan.tooling }]);
    assert.deepEqual(affectedSteps(plan, paths, 'nx'), [nx]);
});
