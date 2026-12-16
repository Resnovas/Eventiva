/**
 * @file tools/verification/run-fixture.mjs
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

import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * Copy the verification tools, the composed pre-commit installer and the boundary check into the fixture.
 *
 * @param {string} cwd - The fixture repository.
 * @returns {void} Nothing; the files are written into the fixture.
 */
const copyTools = (cwd) => {
    mkdirSync(join(cwd, 'tools/verification'), { recursive: true });
    mkdirSync(join(cwd, 'tools/dev'), { recursive: true });
    copyFileSync(resolve(import.meta.dirname, '../dev/pre-commit.mjs'), join(cwd, 'tools/dev/pre-commit.mjs'));
    mkdirSync(join(cwd, 'tools/resources'), { recursive: true });
    copyFileSync(
        resolve(import.meta.dirname, '../resources/boundaries.mjs'),
        join(cwd, 'tools/resources/boundaries.mjs')
    );
    mkdirSync(join(cwd, 'docs/verification'), { recursive: true });
    mkdirSync(join(cwd, 'apps/billing'), { recursive: true });
    for (const name of ['run.mjs', 'pre-commit.mjs', 'pipeline.mjs', 'affected.mjs', 'static-affected.mjs', 'database-suites.mjs'])
        copyFileSync(join(import.meta.dirname, name), join(cwd, 'tools/verification', name));
};

/**
 * Write the fixture's ignore file, its tracked input and a package whose scripts print synthetic markers.
 *
 * @param {string} cwd - The fixture repository.
 * @returns {void} Nothing; the files are written into the fixture.
 */
const writeSyntheticPackage = (cwd) => {
    writeFileSync(join(cwd, '.gitignore'), 'test-output/\n');
    writeFileSync(join(cwd, 'apps/billing/input'), 'before\n');
    writeFileSync(
        join(cwd, 'package.json'),
        JSON.stringify({
            name: 'synthetic-proof',
            scripts: {
                'verify:static': 'node -e "console.log(\'STATIC_OK\')"',
                'test:affected': 'node tools/verification/affected.mjs',
                'verify:staged': 'node tools/verification/pre-commit.mjs',
                check: 'node -e "console.log(\'CHECK_OK\')"',
                'verify:features': 'node -e "console.log(\'FEATURES_OK\')"',
                verify: 'node tools/verification/pipeline.mjs',
            },
        })
    );
};

/**
 * Stub the pipeline's test files and the Nx binary so each pipeline stage prints its own marker.
 *
 * @param {string} cwd - The fixture repository.
 * @returns {void} Nothing; the stubs are written into the fixture.
 */
const writePipelineStubs = (cwd) => {
    mkdirSync(join(cwd, 'tests/telemetry/benchmark'), { recursive: true });
    for (const [path, marker] of [
        ['tests/telemetry/benchmark/check.mjs', 'TELEMETRY'],
        ['tools/resources/boundaries.test.mjs', 'BOUNDARIES'],
        ['tools/resources/types.test.mjs', 'TYPES'],
        ['tools/verification/run.test.mjs', 'RUNNER'],
    ])
        writeFileSync(join(cwd, path), `console.log('${marker}_OK');\n`);
    mkdirSync(join(cwd, 'node_modules/nx/dist/bin'), { recursive: true });
    writeFileSync(
        join(cwd, 'node_modules/nx/dist/bin/nx.js'),
        `const args = process.argv.slice(2).join(' ');
if (args === 'run-many -t test build parity') console.log('AGGREGATE_OK');
else if (args === 'run-many -t smoke') console.log('SMOKE_OK');
else if (args.startsWith('affected -t test --stdin --exclude=')) {
    require('node:fs').writeFileSync('test-output/affected-paths.json', JSON.stringify(require('node:fs').readFileSync(0, 'utf8').trimEnd().split('\\n')));
    console.log('AFFECTED_OK');
}
else process.exit(9);
`
    );
    mkdirSync(join(cwd, 'test-output'), { recursive: true });
};

/**
 * Isolate real CLI/hook operations from this checkout and leave reproducible fixtures in ignored orb scratch.
 *
 * Shared by `run.test.mjs` and `hook.test.mjs`, which run as separate files so Node's test runner
 * can run them in parallel processes.
 *
 * @param {{ pipeline?: boolean }} [options] - What to copy into the disposable repository.
 * @param {boolean} [options.pipeline] - Also copy the pipeline and hook files and their package scripts.
 * @returns {{ cwd: string, git: Function, run: Function, env: object }} The fixture directory, a Git runner, a tool runner and the child environment.
 * @since 0.0.1
 * @example
 * const { cwd, git, run } = fixture({ pipeline: true });
 */
export function fixture({ pipeline = false } = {}) {
    const parent = resolve(import.meta.dirname, '../../.amp/in/orb-backup/test-output/verification-fixtures');
    mkdirSync(parent, { recursive: true });
    const cwd = mkdtempSync(join(parent, 'run-'));
    const env = { PATH: process.env.PATH, HOME: cwd };

    /**
     * Run Git in the fixture repository with the fixture's own home, so a contributor's global hooks path never
     * runs the house hooks inside the fixture.
     *
     * @param {...string} args - The Git arguments.
     * @returns {string} Git's trimmed output.
     */
    const git = (...args) =>
        execFileSync('git', args, { cwd, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '--quiet');
    git('config', 'user.name', 'Synthetic Fixture');
    git('config', 'user.email', 'fixture@example.invalid');
    copyTools(cwd);
    writeSyntheticPackage(cwd);
    if (pipeline) writePipelineStubs(cwd);
    git('add', '.');
    git(
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--quiet',
        '-m',
        'synthetic baseline'
    );

    /**
     * Run one copied verification tool in the fixture.
     *
     * @param {string} file - The tool's base name, such as `run` or `pre-commit`.
     * @param {...string} args - Its arguments.
     * @returns {object} The child process result.
     */
    const run = (file, ...args) =>
        spawnSync(process.execPath, [`tools/verification/${file}.mjs`, ...args], {
            cwd,
            encoding: 'utf8',
            env,
        });
    return { cwd, git, run, env };
}
