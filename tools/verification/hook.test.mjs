/**
 * @file tools/verification/hook.test.mjs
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

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture } from './run-fixture.mjs';

await test('hook installs idempotently without replacing foreign hooks or commit-msg', /** Installing twice is safe and never overwrites another hook. */ () => {
    const { cwd, run } = fixture();
    const hook = join(cwd, '.git/hooks/pre-commit');
    const commitMsg = join(cwd, '.git/hooks/commit-msg');
    writeFileSync(commitMsg, 'existing commit validation\n');
    writeFileSync(hook, '#!/bin/sh\nexit 9\n');
    assert.notEqual(run('pre-commit', '--install').status, 0);
    assert.equal(readFileSync(hook, 'utf8'), '#!/bin/sh\nexit 9\n');
    const fresh = fixture();
    assert.equal(fresh.run('pre-commit', '--install').status, 0);
    assert.equal(fresh.run('pre-commit', '--install').status, 0);
    assert.equal(readFileSync(commitMsg, 'utf8'), 'existing commit validation\n');
    const custom = '#!/bin/sh\n# eventiva:verified-staged-snapshot\necho custom-check\nexit 17\n';
    writeFileSync(hook, custom);
    assert.notEqual(run('pre-commit', '--install').status, 0);
    assert.equal(readFileSync(hook, 'utf8'), custom);
    for (const legacy of [
        '#!/bin/sh\n# house:pre-commit\nexec node "$(git rev-parse --show-toplevel)/tools/dev/pre-commit.mjs" run\n',
        '#!/bin/sh\n# eventiva:verified-staged-snapshot\nset -eu\nnode tools/verification/pre-commit.mjs\n',
    ]) {
        const migrated = fixture();
        const path = join(migrated.cwd, '.git/hooks/pre-commit');
        writeFileSync(path, legacy);
        assert.equal(migrated.run('pre-commit', '--install').status, 0);
        assert.equal(readFileSync(`${path}.before-eventiva-composition`, 'utf8'), legacy);
        assert.equal(readFileSync(path, 'utf8'), '#!/bin/sh\n# eventiva:verified-staged-snapshot\nexec node --run verify:staged\n');
        assert.equal(migrated.run('pre-commit', '--install').status, 0);
        writeFileSync(`${path}.before-eventiva-composition`, 'preserved owner backup\n');
        writeFileSync(path, legacy);
        assert.equal(migrated.run('pre-commit', '--install').status, 0);
        assert.equal(readFileSync(`${path}.before-eventiva-composition`, 'utf8'), 'preserved owner backup\n');
    }
});

await test('installed hook runs only static and affected tests while standalone retains full acceptance', /** The hook runs the commit subset; the standalone run keeps every stage. */ () => {
    const { cwd, git, run, env } = fixture({ pipeline: true });
    assert.equal(run('pre-commit', '--install').status, 0);
    writeFileSync(join(cwd, 'apps/billing/input'), 'staged\n');
    git('add', '.');
    const tree = git('write-tree');
    const commit = spawnSync('git', ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'ordered proof'], {
        cwd,
        encoding: 'utf8',
        env,
    });
    const standalone = spawnSync(process.execPath, ['--run', 'verify'], { cwd, encoding: 'utf8', env });
    assert.equal(commit.status, 0, commit.stderr);
    assert.deepEqual((commit.stdout + commit.stderr).match(/\b[A-Z]+_OK\b/g), ['STATIC_OK', 'AFFECTED_OK']);
    assert.equal(standalone.status, 0, standalone.stderr);
    const stages = (standalone.stdout + standalone.stderr).match(/\b[A-Z]+_OK\b/g);
    assert.deepEqual(stages.slice(0, 3), ['STATIC_OK', 'CHECK_OK', 'TELEMETRY_OK']);
    assert.deepEqual(stages.slice(3, 6).sort(), ['BOUNDARIES_OK', 'RUNNER_OK', 'TYPES_OK']);
    assert.deepEqual(stages.slice(6), ['AGGREGATE_OK', 'SMOKE_OK', 'FEATURES_OK']);
    assert.equal(git('rev-parse', 'HEAD^{tree}'), tree);
    assert.equal(git('write-tree'), tree);
    assert.deepEqual(JSON.parse(readFileSync(join(cwd, 'test-output/affected-paths.json'))), ['apps/billing/input']);

    git('mv', 'apps/billing/input', 'apps/billing/renamed, input');
    writeFileSync(join(cwd, 'apps/billing/unstaged'), 'not selected\n');
    const renamed = run('affected');
    assert.equal(renamed.status, 0, renamed.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(cwd, 'test-output/affected-paths.json'))), [
        'apps/billing/input',
        'apps/billing/renamed, input',
    ]);
    git('add', '.');
    git('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'renamed fixture');
    git('rm', 'apps/billing/renamed, input');
    assert.equal(run('affected').status, 0);
    assert.deepEqual(JSON.parse(readFileSync(join(cwd, 'test-output/affected-paths.json'))), [
        'apps/billing/renamed, input',
    ]);

    writeFileSync(join(cwd, 'tools/verification/run.test.mjs'), "console.log('RUNNER_OK');\n// changed tooling\n");
    git('add', '.');
    const tooling = run('pre-commit');
    assert.equal(tooling.status, 0, tooling.stderr);
    const toolingStages = (tooling.stdout + tooling.stderr).match(/\b[A-Z]+_OK\b/g);
    assert.equal(toolingStages[0], 'STATIC_OK', 'The static gate reports first.');
    assert.deepEqual(toolingStages.slice(1, -1).sort(), ['BOUNDARIES_OK', 'RUNNER_OK', 'TYPES_OK'], 'Tooling tests run beside the static gate.');
    assert.equal(toolingStages.at(-1), 'AFFECTED_OK', 'The Nx affected tests run last, alone.');

    writeFileSync(join(cwd, 'tools/verification/run.test.mjs'), "console.log('RUNNER_FAILED'); process.exit(3);\n");
    git('add', '.');
    const toolingFailed = run('pre-commit');
    assert.notEqual(toolingFailed.status, 0, 'A failing tooling test fails the commit.');
    assert.match(toolingFailed.stdout, /STATIC_OK[\s\S]*RUNNER_FAILED/);
    assert.match(toolingFailed.stderr, /--only=tooling/, 'The failure names the tooling part.');
    assert.doesNotMatch(toolingFailed.stdout, /AFFECTED_OK|CHECK_OK|SMOKE_OK|FEATURES_OK/, 'A failed first stage stops the gate before the Nx tests.');
    writeFileSync(join(cwd, 'tools/verification/run.test.mjs'), "console.log('RUNNER_OK');\n// changed tooling\n");

    writeFileSync(join(cwd, 'node_modules/nx/dist/bin/nx.js'), "console.log('AFFECTED_FAILED'); process.exit(7);\n");
    git('add', '.');
    const failed = run('pre-commit');
    assert.notEqual(failed.status, 0);
    assert.match(failed.stdout, /STATIC_OK[\s\S]*AFFECTED_FAILED/);
    assert.doesNotMatch(failed.stdout, /CHECK_OK|SMOKE_OK|FEATURES_OK/);

    const manifestPath = join(cwd, 'package.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    delete manifest.scripts['test:affected'];
    writeFileSync(manifestPath, JSON.stringify(manifest));
    git('add', '.');
    const missing = run('pre-commit');
    assert.notEqual(missing.status, 0, 'A missing adapter must fail, never fall back to full verification.');
    assert.doesNotMatch(missing.stdout, /CHECK_OK|AGGREGATE_OK|SMOKE_OK|FEATURES_OK/);
});

await test('static failure stops installed hook and standalone verification before documentation', /** A static failure stops both runs before later stages. */ () => {
    const { cwd, git, run, env } = fixture({ pipeline: true });
    const path = join(cwd, 'package.json');
    const manifest = JSON.parse(readFileSync(path, 'utf8'));
    manifest.scripts['verify:static'] = 'node -e "console.log(\'STATIC_FAILED\'); process.exit(7)"';
    writeFileSync(path, JSON.stringify(manifest));
    git('add', '.');
    const head = git('rev-parse', 'HEAD');
    assert.equal(run('pre-commit', '--install').status, 0);
    const commit = spawnSync('git', ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'reject static'], {
        cwd,
        encoding: 'utf8',
        env,
    });
    const standalone = spawnSync(process.execPath, ['--run', 'verify'], { cwd, encoding: 'utf8', env });
    for (const result of [commit, standalone]) {
        assert.notEqual(result.status, 0);
        assert.match(result.stdout + result.stderr, /STATIC_FAILED/);
        assert.doesNotMatch(result.stdout + result.stderr, /AFFECTED_OK|CHECK_OK|AGGREGATE_OK|SMOKE_OK|FEATURES_OK/);
    }
    assert.doesNotMatch(
        standalone.stdout + standalone.stderr,
        /BOUNDARIES_OK/,
        'Full verification stops at the static stage; only the hook runs tooling tests beside it.'
    );
    assert.equal(git('rev-parse', 'HEAD'), head);
});

await test('hook checks static before verification and rejects unstaged files and index mutation', /** The hook refuses unstaged work and a staged tree that changes mid-run. */ () => {
    const { cwd, git, run } = fixture({ pipeline: true });
    writeFileSync(join(cwd, 'apps/billing/input'), 'staged\n');
    git('add', '.');
    const pass = run('pre-commit');
    assert.equal(pass.status, 0, pass.stderr);
    assert.match(pass.stdout, /STATIC_OK[\s\S]*AFFECTED_OK/);
    assert.doesNotMatch(pass.stdout, /CHECK_OK|AGGREGATE_OK|SMOKE_OK|FEATURES_OK/);
    writeFileSync(join(cwd, 'untracked'), 'not staged\n');
    assert.match(run('pre-commit').stderr, /staged tree/);
    git('add', '.');
    writeFileSync(join(cwd, 'apps/billing/input'), 'unstaged\n');
    assert.match(run('pre-commit').stderr, /staged tree/);
    git('add', '.');
    writeFileSync(
        join(cwd, 'package.json'),
        JSON.stringify({
            scripts: {
                'verify:static':
                    "node -e \"require('node:fs').writeFileSync('apps/billing/input', 'mutated'); require('node:child_process').execFileSync('git', ['add', 'apps/billing/input'])\"",
                verify: 'node -e "console.log(\'VERIFY_OK\')"',
            },
        })
    );
    git('add', '.');
    const mutation = run('pre-commit');
    assert.notEqual(mutation.status, 0);
    assert.match(mutation.stderr, /staged tree changed/);
});

await test('installed worktree hook isolates nested Git histories while preserving the outer commit and index guard', /** Nested repositories created by tests cannot touch the outer worktree's index. */ () => {
    const primary = fixture({ pipeline: true });
    const cwd = `${primary.cwd}-worktree`;
    primary.git('worktree', 'add', '--quiet', '-b', 'nested-history-proof', cwd);

    /**
     * Run Git in the nested worktree.
     *
     * @param {...string} args - The Git arguments.
     * @returns {string} Git's trimmed output.
     */
    const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    writeFileSync(
        join(cwd, 'nested.mjs'),
        `import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
const stage = process.argv[2];
const cwd = resolve('test-output', stage);
mkdirSync(cwd, { recursive: true });
const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
git('init', '--quiet');
git('config', 'user.name', 'Nested Fixture');
git('config', 'user.email', 'nested@example.invalid');
git('config', 'commit.gpgsign', 'false');
writeFileSync(cwd + '/receipt', stage);
git('add', '.');
git('commit', '--quiet', '-m', stage + ' fixture');
assert.equal(git('rev-parse', '--show-toplevel'), cwd);
assert.equal(git('show', 'HEAD:receipt'), stage);
console.log(stage + '_HISTORY_OK');
`
    );
    const manifestPath = join(cwd, 'package.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.scripts['verify:static'] = 'node nested.mjs static';
    const affectedPath = join(cwd, 'node_modules/nx/dist/bin/nx.js');
    writeFileSync(
        affectedPath,
        "require('node:child_process').execFileSync(process.execPath, ['nested.mjs', 'affected'], { stdio: 'inherit' });\n"
    );
    writeFileSync(manifestPath, JSON.stringify(manifest));
    writeFileSync(join(cwd, 'apps/billing/input'), 'outer staged receipt\n');
    git('add', '.');
    const tree = git('write-tree');
    const primaryHead = primary.git('rev-parse', 'HEAD');
    execFileSync(process.execPath, ['tools/verification/pre-commit.mjs', '--install'], { cwd });
    const commit = spawnSync('git', ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'outer receipt'], {
        cwd,
        encoding: 'utf8',
        env: primary.env,
    });
    assert.equal(commit.status, 0, commit.stderr);
    assert.match(commit.stderr + commit.stdout, /static_HISTORY_OK[\s\S]*affected_HISTORY_OK/);
    assert.equal(git('rev-parse', 'HEAD^{tree}'), tree);
    assert.equal(git('write-tree'), tree);
    assert.equal(git('show', 'HEAD:apps/billing/input'), 'outer staged receipt');
    assert.equal(primary.git('rev-parse', 'HEAD'), primaryHead);

    for (const stage of ['verify:static', 'affected']) {
        manifest.scripts['verify:static'] = 'node -e "console.log(\'STATIC_OK\')"';
        writeFileSync(affectedPath, "console.log('AFFECTED_OK');\n");
        const mutate = `require('node:fs').writeFileSync('apps/billing/input', '${stage} mutation'); require('node:child_process').execFileSync('git', ['add', 'apps/billing/input']);`;
        if (stage === 'affected') writeFileSync(affectedPath, mutate);
        else manifest.scripts[stage] = `node -e "${mutate}"`;
        writeFileSync(manifestPath, JSON.stringify(manifest));
        git('add', '.');
        const head = git('rev-parse', 'HEAD');
        const mutation = spawnSync(
            'git',
            ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'reject mutation'],
            {
                cwd,
                encoding: 'utf8',
                env: primary.env,
            }
        );
        assert.notEqual(mutation.status, 0);
        assert.match(mutation.stderr, /staged tree changed/);
        assert.equal(git('rev-parse', 'HEAD'), head);
        if (stage === 'verify:static')
            assert.doesNotMatch(
                mutation.stdout + mutation.stderr,
                /CHECK_OK|AGGREGATE_OK|SMOKE_OK|FEATURES_OK/,
                'The barrier after the first stage, where tooling tests run beside the static gate, stops the commit.'
            );
        else assert.match(mutation.stdout + mutation.stderr, /STATIC_OK/);
    }
});
