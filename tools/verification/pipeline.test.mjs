/**
 * @file tools/verification/pipeline.test.mjs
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
import { execFile, execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { databaseSuites } from './database-suites.mjs';
import { verificationStages } from './pipeline.mjs';

const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
const nx = JSON.parse(readFileSync(new URL('../../nx.json', import.meta.url), 'utf8'));
const securityScan =
    'node tools/security/scan.mjs --tracked --exclude externals/ --exclude examples/ --postgres storage/migrations/postgres --sqlite storage/migrations/sqlite --baseline tools/security/baseline.json';
const regressionTests = [
    'tools/resources/boundaries.test.mjs',
    'tools/resources/types.test.mjs',
    'tools/resources/types-checked.test.mjs',
    'tools/verification/run.test.mjs',
    'tools/verification/hook.test.mjs',
    'tools/verification/affected-inputs.test.mjs',
    'tools/verification/ci-scope.test.mjs',
    'tools/verification/ci-tasks.test.mjs',
    'tools/verification/format-scope.test.mjs',
    'tools/verification/static-affected.test.mjs',
    'tools/verification/typecheck-inputs.test.mjs',
    'tools/function-telemetry/structure.test.mjs',
];

/**
 * Preserve the static-first funnel while allowing measured independent Nx work.
 * The earlier seven-stage candidate passed at two tasks in 924.58s and failed at four in 935.82s.
 * Reconciled full verification and all three selected proofs passed in 983.71s; assertions alone do not qualify it.
 */
await test('verification preserves every gate and dependency barrier without serializing independent Nx work', /** Guard the actual manifest, not a duplicated runner. @agent-optimization reviewed=2026-11-20; result=best-found; evidence=docs/core-qualification/telemetry-timeouts.md#function-optimization-review */ () => {
    assert.deepEqual(manifest.scripts['verify:static'].split(' && '), [
        'nx run-many -t build',
        'nx run-many -t lint typecheck',
        'node tools/resources/boundaries.mjs',
        'node tools/resources/boundaries.mjs --declarations',
        securityScan,
    ]);
    assert.equal(manifest.scripts.verify, 'node tools/verification/pipeline.mjs');
    assert.equal(manifest.scripts['test:affected'], 'node tools/verification/affected.mjs');
    assert.deepEqual(
        verificationStages,
        [
            ['--run', 'verify:static'],
            ['--run', 'check'],
            ['tests/telemetry/benchmark/check.mjs'],
            ['--test', ...regressionTests],
            ['node_modules/nx/dist/bin/nx.js', 'run-many', '-t', 'test', 'build', 'parity'],
            ['node_modules/nx/dist/bin/nx.js', 'run-many', '-t', 'smoke'],
            ['--run', 'verify:features'],
        ],
        'Retain static-first ordering and every funnel gate; feature evidence keeps its separately tested serial scheduling.'
    );
    assert.equal(manifest.scripts['verify:features'], 'node tools/verification/run.mjs');
    assert.equal(
        nx.parallel,
        2,
        'Use the measured two-task Nx budget; benchmark changes against the same complete gate and inspect CPU, memory, PostgreSQL and port contention.'
    );
    assert.equal(nx.neverConnectToCloud, undefined, 'Nx Cloud holds the remote cache (EVE-395); NX_NO_CLOUD=true still opts a machine out.');
    assert.match(nx.nxCloudId, /^[0-9a-f]{24}$/);
    assert.match(
        readFileSync(new URL('./run.mjs', import.meta.url), 'utf8'),
        /NX_NO_CLOUD: 'true'/,
        'Feature evidence stays local and uncached; the remote cache never stands in for collected proof.'
    );
    assert.deepEqual(
        nx.targetDefaults['export-android'].dependsOn,
        ['export-web'],
        'Order the two Expo exports through the real task graph; keep independent smoke work parallel rather than racing the shared Metro cache.'
    );
});

/**
 * Parse one workflow with the YAML parser Nx already installs, so assertions see jobs and steps, not text.
 *
 * @param {string} file - A path under `.github/`.
 * @returns {object} The parsed document.
 */
const workflow = (file) => {
    const { parse } = createRequire(import.meta.resolve('nx/package.json'))('yaml');
    return parse(readFileSync(new URL(`../../.github/${file}`, import.meta.url), 'utf8'));
};

/**
 * Every shell command one job runs, joined, for presence checks.
 *
 * @param {object} job - One parsed workflow job.
 * @returns {string} Its `run:` scripts.
 */
const runs = (job) =>
    job.steps
        .map(
            /**
             * Read one step's script.
             *
             * @param {object} step - One parsed step.
             * @returns {string} Its `run:` text, or nothing.
             */
            (step) => step.run ?? ''
        )
        .join('\n');

/**
 * Assert that only the static and test jobs select the Nx Cloud write environment, and only on pushes to main, and that
 * every job reading the Nx Cloud token reads one token name and stays local without it.
 *
 * @param {Record<string, object>} jobs - The parsed CI workflow's jobs, by name.
 * @returns {void} Nothing; a mismatch fails the assertion.
 */
const assertCloudEnvironments = (jobs) => {
    const write = "${{ (github.event_name == 'push' && github.ref == 'refs/heads/main') && 'nx-cloud-write' || '' }}";
    for (const [name, job] of Object.entries(jobs)) {
        assert.equal(job.environment, ['static', 'test'].includes(name) ? write : undefined, `${name}: only pushes to main select the write environment.`);
        if (job.env?.NX_CLOUD_ACCESS_TOKEN === undefined) continue;
        assert.equal(job.env.NX_CLOUD_ACCESS_TOKEN, '${{ secrets.NX_CLOUD_ACCESS_TOKEN }}', `${name} reads one token name.`);
        assert.equal(job.env.NX_NO_CLOUD, "${{ secrets.NX_CLOUD_ACCESS_TOKEN == '' }}", `${name} stays local without a token.`);
    }
};

/**
 * EVE-395 splits CI into parallel jobs scoped by change. Every gate the serial job ran must still run,
 * in a job the required aggregate waits for, and skip only on the scope job's docs-only order.
 */
await test('CI runs every verification gate in a job the application check requires', /** Guard the parsed workflow, never a text match a comment could satisfy. */ () => {
    const ci = workflow('workflows/ci.yml');
    assert.deepEqual(ci.on.push, { branches: ['main'] });
    for (const event of ['pull_request', 'merge_group']) assert.ok(event in ci.on, event);
    const { jobs } = ci;
    const gates = ['scope', 'static', 'test', 'smoke', 'features'];
    const aggregate = jobs['application-check'];
    assert.equal(aggregate.name, 'application check');
    assert.equal(aggregate.if, 'always()', 'The required context must never be skipped.');
    assert.deepEqual(aggregate.needs, gates, 'The required context waits for every gate job.');
    assert.match(runs(aggregate), /\$scope == "docs"/, 'Accept only the docs-only skips the scope job ordered.');
    for (const name of gates.slice(1)) {
        assert.deepEqual(jobs[name].needs, ['scope'], name);
        assert.equal(jobs[name].if, "needs.scope.outputs.scope != 'docs'", `${name} skips only on the docs-only order.`);
    }
    assert.equal(jobs.scope.if, undefined, 'The scope job always runs.');

    const scope = runs(jobs.scope);
    assert.match(scope, /node tools\/storage\/policy\.mjs/);
    assert.ok(
        jobs.scope.steps.some(
            /**
             * Find the migration policy step and its trusted base.
             *
             * @param {object} step - One parsed step.
             * @returns {boolean} Whether it runs the policy against the event's base.
             */
            (step) => step.run === 'node tools/storage/policy.mjs' && /pull_request\.base\.sha/.test(step.env?.STORAGE_MIGRATION_BASE)
        ),
        'Keep the forward-only migration policy against trusted history; inside check it defaults to HEAD.'
    );
    assert.ok(scope.includes(securityScan), 'Scan every change, docs included, with the verify:static arguments.');
    assert.match(scope, /node tools\/verification\/ci-scope\.mjs/);

    const statics = runs(jobs.static);
    for (const command of [
        'node tests/telemetry/benchmark/check.mjs',
        'pnpm exec nx sync:check',
        'node tools/verification/format-scope.mjs "$base"',
        'pnpm exec nx format:check --files="$files"',
        'pnpm exec nx run-many -t build',
        'pnpm exec nx run-many -t lint typecheck',
        'node tools/resources/boundaries.mjs\n',
        'node tools/resources/boundaries.mjs --declarations',
        `node --test ${regressionTests.join(' ')}`,
        'node tools/verification/run.mjs --check',
    ])
        assert.ok(statics.includes(command), `static must run ${command.trim()}`);

    const groups = jobs.test.strategy.matrix.include;
    const owned = groups.flatMap(
        /**
         * Read the projects one test job owns.
         *
         * @param {{ projects?: string }} group - One matrix entry.
         * @returns {Array<string>} Its projects.
         */
        (group) => (group.projects ? group.projects.split(',') : [])
    );
    const other = groups.filter(
        /**
         * Find the catch-all group.
         *
         * @param {{ exclude?: string }} group - One matrix entry.
         * @returns {boolean} Whether it runs every project the others do not.
         */
        (group) => group.exclude !== undefined
    );
    assert.equal(other.length, 1, 'Exactly one test job runs every project the others do not own.');
    assert.deepEqual(other[0].exclude.split(',').sort(), [...owned].sort(), 'No project falls between test jobs.');
    assert.deepEqual(
        [...owned].sort(),
        [...databaseSuites].sort(),
        'Every PostgreSQL suite the pre-commit hook leaves out is a CI test group with its own fixture.'
    );
    assert.match(runs(jobs.test), /pnpm exec nx run-many -t test build parity [^\n]*--parallel=1/);
    for (const name of ['test', 'features']) {
        const uses = jobs[name].steps.filter(
            /**
             * Find the fixture steps.
             *
             * @param {object} step - One parsed step.
             * @returns {boolean} Whether it starts or removes the PostgreSQL fixture.
             */
            (step) => step.uses === './.github/actions/postgres'
        );
        assert.equal(uses.length, 2, `${name} starts and removes the approved PostgreSQL fixture.`);
        assert.match(uses[1].if, /always\(\)/, `${name} always removes the fixture.`);
    }

    assert.match(runs(jobs.smoke), /pnpm nx run-many -t smoke [^\n]*--skip-nx-cache/);
    const features = runs(jobs.features);
    assert.match(features, /node tools\/verification\/run\.mjs --base "\$VERIFICATION_BASE"/);
    const upload = jobs.features.steps.find(
        /**
         * Find the evidence upload.
         *
         * @param {object} step - One parsed step.
         * @returns {boolean} Whether it uploads the feature evidence.
         */
        (step) => step.name === 'Upload affected-feature evidence'
    );
    assert.equal(upload.if, 'always()');
    assert.equal(upload.with.path, 'test-output/verification/');
    assert.equal(upload.with['retention-days'], 7);

    for (const [name, job] of Object.entries(jobs))
        assert.equal(job.env?.NX_SKIP_NX_CACHE, undefined, `${name}: the merge queue replays unchanged tasks from the cache (EVE-412).`);
    assertCloudEnvironments(jobs);
    const settings = workflow('smartcloud.yml').settings;
    assert.ok(settings.environments.names.includes('nx-cloud-write'), 'smartcloud limits the write environment to main.');
    for (const file of readdirSync(new URL('../../.github/workflows/', import.meta.url)))
        assert.doesNotMatch(
            readFileSync(new URL(`../../.github/workflows/${file}`, import.meta.url), 'utf8'),
            /NX_CLOUD_ACCESS_TOKEN_MAIN/,
            `${file}: a repository secret reaches every branch; keep the write token in nx-cloud-write (EVE-299).`
        );
    assert.ok(
        jobs.static.steps.some(
            /**
             * Find the push-only root check and its trusted base.
             *
             * @param {object} step - One parsed step.
             * @returns {boolean} Whether a push re-runs `node --run check` against the previous head.
             */
            (step) =>
                step.run === 'node --run check' &&
                step.if === "github.event_name == 'push'" &&
                step.env?.DOCUMENTATION_BASE === '${{ github.event.before }}'
        ),
        'smartcloud cancels in-progress push runs, so CI re-checks every push to main.'
    );

    const house = workflow('workflows/smartcloud.yml').jobs['house-check'];
    assert.equal(house.name, 'house check');
    const check = house.steps.find(
        /**
         * Select the root check whose environment supplies the trusted comparison commit.
         *
         * @param {object} step - One parsed workflow step.
         * @returns Whether the step runs the repository check.
         */
        (step) => step.run === 'node --run check'
    );
    assert.equal(
        check?.env?.DOCUMENTATION_BASE,
        "${{ github.event.pull_request.base.sha || github.event.merge_group.base_sha || github.event.before || " +
            "((github.event_name == 'workflow_dispatch' || github.event_name == 'schedule') && " +
            "github.ref == format('refs/heads/{0}', github.event.repository.default_branch) && github.sha) }}",
        'Only manual and scheduled runs on the default branch may use their own SHA as the trusted base.'
    );
});

/**
 * EVE-412 moves only the static job's build, lint and typecheck onto Nx Cloud Workers. The Workers run
 * must start before any other Nx command, own its Nx Cloud run, forward only the hash-relevant
 * NODE_OPTIONS, and stop after the targets it runs; Workers use the pinned image and steps.
 */
await test('Nx Cloud Workers run only the static job, in their own run, on a pinned template', /** Guard the parsed workflow and launch template, never a text match a comment could satisfy. */ () => {
    const { jobs } = workflow('workflows/ci.yml');
    const start = jobs.static.steps.findIndex(
        /**
         * Find the Workers start.
         *
         * @param {object} step - One parsed step.
         * @returns {boolean} Whether it starts the Nx Cloud run.
         */
        (step) => /nx start-ci-run/.test(step.run ?? '')
    );
    assert.ok(start > 0, 'static starts a Workers run.');
    const step = jobs.static.steps[start];
    assert.equal(step.if, "env.NX_NO_CLOUD != 'true'", 'A fork without a token runs every task on the runner.');
    for (const flag of [
        '--distribute-on=.nx/workflows/distribution-config.yaml',
        '--stop-workers-after=build,lint,typecheck',
        '--with-env-vars=NODE_OPTIONS',
    ])
        assert.ok(step.run.split(' ').includes(flag), flag);
    assert.doesNotMatch(step.run, /auto|GITHUB_/, 'Forward only what tasks hash, never CI platform identifiers.');
    for (const earlier of jobs.static.steps.slice(0, start))
        assert.doesNotMatch(earlier.run ?? '', /\bnx\b/, 'No Nx command may reach Nx Cloud before the Workers run starts.');
    assert.equal(jobs.static.env.NX_CLOUD_CONTINUOUS_ASSIGNMENT, 'true');
    assert.equal(jobs.static.env.NX_CI_EXECUTION_ID, '${{ github.run_id }}-${{ github.run_attempt }}-static');
    for (const [name, job] of Object.entries(jobs)) {
        if (name === 'static' || name === 'self-healing') continue;
        assert.equal(job.env?.NX_CI_EXECUTION_ID, undefined, `${name} keeps the shared run, never the Workers run.`);
        assert.doesNotMatch(runs(job), /start-ci-run/, `${name} stays on the GitHub runner.`);
    }
    assert.ok(
        jobs['self-healing'].steps.some(
            /**
             * Find the static run's self-healing.
             *
             * @param {object} candidate - One parsed step.
             * @returns {boolean} Whether it proposes fixes for the Workers run.
             */
            (candidate) => candidate.run === 'pnpm exec nx fix-ci' && candidate.env?.NX_CI_EXECUTION_ID === jobs.static.env.NX_CI_EXECUTION_ID
        ),
        "Self-healing reads the static job's own run."
    );
});

/**
 * Parse one Nx Cloud Workers file under `.nx/workflows/`.
 *
 * @param {string} file - A file name in that directory.
 * @returns {object} The parsed document.
 */
const workersFile = (file) => {
    const { parse } = createRequire(import.meta.resolve('nx/package.json'))('yaml');
    return parse(readFileSync(new URL(`../../.nx/workflows/${file}`, import.meta.url), 'utf8'));
};

/**
 * Assert one launch template uses the agreed image, commit-pinned steps and a scripted frozen install.
 *
 * @param {string} name - The key in `launch-templates` that Workers counts refer to.
 * @param {{ image: string, 'init-steps': Array<{ name?: string, uses?: string, script?: string, inputs?: { paths?: string } }> }} template - The parsed template.
 * @returns {void} Nothing; a mismatch fails the assertion.
 */
const assertLaunchTemplate = (name, template) => {
    assert.equal(template.image, 'ubuntu22.04-node24.14-v1', name);
    let scripts = '';
    for (const step of template['init-steps']) {
        if (step.uses) assert.match(step.uses, /^nrwl\/nx-cloud-workflows\/[0-9a-f]{40}\//, `${name}: pin ${step.name} to a commit.`);
        assert.doesNotMatch(JSON.stringify(step.inputs ?? {}), /node_modules/, `${name}: pull request code never seeds a node_modules cache.`);
        scripts += `${step.script ?? ''}\n`;
    }
    assert.match(scripts, /pnpm install --frozen-lockfile/, `${name} installs with scripts, so TypeScript carries the Effect patch.`);
    assert.doesNotMatch(scripts, /--ignore-scripts/, name);
};

await test('every Workers count names a pinned launch template', /** Guard the parsed Workers files the static job distributes on. */ () => {
    const templates = workersFile('agents.yaml')['launch-templates'];
    for (const count of Object.values(workersFile('distribution-config.yaml')['distribute-on']))
        assert.ok(count.split(' ')[1] in templates, `${count} names a defined template.`);
    for (const [name, template] of Object.entries(templates)) assertLaunchTemplate(name, template);
});

/**
 * Jonathan allowed the database suites to replay from the cache (EVE-412, 2026-12-15) only while the
 * database is prepared identically each time. So every cacheable target a suite's test runs must hash
 * the migrations and the fixture definition, and the fixture must pin its image by digest.
 */
await test('cached database targets hash the migrations and the digest-pinned fixture', /** Guard the resolved Nx configuration, not the raw project files. */ () => {
    const fixture = readFileSync(new URL('../../.github/actions/postgres/action.yml', import.meta.url), 'utf8');
    assert.match(fixture, /docker\.io\/library\/postgres:[\w.-]+@sha256:[0-9a-f]{64}/, 'The fixture image is pinned by digest.');
    assert.deepEqual(nx.namedInputs.postgresFixture, ['{workspaceRoot}/.github/actions/postgres/action.yml']);
    for (const project of databaseSuites) {
        const { targets } = JSON.parse(
            execFileSync(process.execPath, ['node_modules/nx/dist/bin/nx.js', 'show', 'project', project, '--json'], {
                cwd: resolve(import.meta.dirname, '../..'),
                encoding: 'utf8',
                env: { ...process.env, NX_DAEMON: 'false', NX_NO_CLOUD: 'true', NX_TUI: 'false' },
            })
        );
        const names = ['test'];
        for (const dep of targets.test.dependsOn ?? []) if (typeof dep === 'string' && !dep.startsWith('^')) names.push(dep);
        for (const name of names) {
            const target = targets[name];
            if (target.cache !== true) continue;
            for (const input of ['migrations', 'postgresFixture'])
                assert.ok(target.inputs.includes(input), `${project}:${name} is cached, so it must hash ${input}.`);
        }
    }
});

await test('CI fails Node deprecations and preserves application warning logs', /** Exercise the flag inherited by child processes in both workflows. */ async () => {
    const options = workflow('workflows/ci.yml').env.NODE_OPTIONS;
    const house = workflow('workflows/smartcloud.yml').jobs['house-check'];
    assert.equal(options, '--throw-deprecation');
    assert.equal(house.env.NODE_OPTIONS, options);
    const run = promisify(execFile);
    const env = { NODE_OPTIONS: options };
    const log = await run(process.execPath, ['-e', "console.warn('application log')"], { env });
    assert.match(log.stderr, /application log/);
    await assert.rejects(
        run(process.execPath, ['-e', "process.emitWarning('obsolete call', 'DeprecationWarning')"], { env }),
        { code: 1, stderr: /DeprecationWarning: obsolete call/ }
    );
});

await test('Nx test hashes include every reused spec family and restore exactly without hashing unrelated docs', /** Exercise installed Nx against real configs and source bytes, never a hand-written hash approximation. */ async () => {
    const root = resolve(import.meta.dirname, '../..');
    const parent = join(root, '.amp/in/orb-backup/test-output/cache-input-regression');
    mkdirSync(parent, { recursive: true });
    const archive = execFileSync(
        'git',
        [
            'archive',
            'HEAD',
            'apps',
            'packages',
            'tests',
            'tools',
            'README.md',
            '.gitignore',
            '.nxignore',
            'nx.json',
            'package.json',
            'pnpm-lock.yaml',
            'pnpm-workspace.yaml',
            'tsconfig.json',
            'tsconfig.base.json',
            'vitest.shared.ts',
            'eslint.config.mjs',
        ],
        { cwd: root, maxBuffer: 128 * 1024 * 1024 }
    );
    const copies = [];
    /**
     * Extract a fresh copy of the committed workspace with the candidate Nx configuration on top.
     *
     * Each probe gets its own copy, so no mutation leaks into another probe's tree. The
     * candidate nx.json travels with the candidate project files, because a project file may name an
     * input that only the candidate nx.json defines.
     *
     * @returns {string} The copy's directory.
     */
    const fixture = () => {
        const cwd = mkdtempSync(join(parent, 'run-'));
        copies.push(cwd);
        execFileSync('tar', ['-xf', '-'], { cwd, input: archive });
        for (const path of ['nx.json', 'tests/contracts/project.json', 'tests/runtime/project.json'])
            copyFileSync(join(root, path), join(cwd, path));
        symlinkSync(join(root, 'node_modules'), join(cwd, 'node_modules'), 'dir');
        return cwd;
    };
    const probe = `
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { readFileSync } = require('node:fs');
const req = createRequire(resolve('package.json'));
const { createProjectGraphAsync } = req('./node_modules/nx/dist/src/project-graph/project-graph.js');
const { createTaskHasher } = req('./node_modules/nx/dist/src/hasher/create-task-hasher.js');
const { createTaskGraph } = req('./node_modules/nx/dist/src/tasks-runner/create-task-graph.js');
(async () => {
    const graph = await createProjectGraphAsync();
    const nx = JSON.parse(readFileSync('nx.json', 'utf8'));
    const tasks = createTaskGraph(graph, {}, ['@eventiva/contracts-tests', '@eventiva/runtime-tests'], ['test'], undefined, {});
    const selected = ['@eventiva/contracts-tests:test', '@eventiva/runtime-tests:test'].map(id => tasks.tasks[id]);
    const hashes = await createTaskHasher(graph, nx, {}).hashTasks(selected, tasks, process.env, process.cwd(), true);
    process.stdout.write(JSON.stringify(hashes.map(hash => hash.value)));
})().catch(error => { console.error(error); process.exitCode = 1; });
`;
    const run = promisify(execFile);
    /**
     * Compute Nx's test-target hashes for one fixture workspace in a child process.
     *
     * @param {string} cwd - The fixture copy to hash.
     * @param {string} nodeOptions - Node flags inherited by the test process.
     * @returns {Promise<Array<string>>} The hash of each test target.
     */
    const hashes = async (cwd, nodeOptions = '') =>
        JSON.parse(
            (
                await run(process.execPath, ['-e', probe], {
                    cwd,
                    encoding: 'utf8',
                    maxBuffer: 8 * 1024 * 1024,
                    env: {
                        PATH: process.env.PATH,
                        HOME: process.env.HOME,
                        NODE_OPTIONS: nodeOptions,
                        NX_DAEMON: 'false',
                        NX_CACHE_PROJECT_GRAPH: 'false',
                        NX_NO_CLOUD: 'true',
                    },
                })
            ).stdout
        );
    const before = await hashes(fixture());
    const runtimeOnly = [
        'tests/storage/src/hook-producer.spec.ts',
        'tests/storage/src/approval.spec.ts',
        'apps/server/tests/approval-consent.spec.ts',
    ];
    const paths = [
        ...runtimeOnly,
        'tests/resources/src/inventory-location.spec.ts',
        'tests/telemetry/src/telemetry.spec.ts',
        'tests/ui-modules/src/declarative-module.spec.tsx',
        'tests/runtime/src/kernel-runtime.spec.ts',
        'tests/runtime/src/marketplace.spec.ts',
        'tests/runtime/src/trust.spec.ts',
    ];
    /**
     * Mutate one reused spec in its own copy, require the consuming targets to change, then restore it.
     *
     * @param {string} path - A spec another project's test target reuses.
     * @returns {Promise<void>} Settles once the mutation and its restoration are checked.
     */
    const mutate = async (path) => {
        const cwd = fixture();
        const file = join(cwd, path);
        const source = readFileSync(file, 'utf8');
        const changed = source.replace(/\.(toBe|toEqual|toMatchObject)\(/, '.not.$1(');
        assert.notEqual(changed, source, `Select a real public assertion in ${path}.`);
        writeFileSync(file, changed);
        const after = await hashes(cwd);
        if (runtimeOnly.includes(path)) assert.equal(after[0], before[0], `Contracts do not execute ${path}.`);
        else assert.notEqual(after[0], before[0], `Hash the reused spec ${path}; use dependency default inputs, not production.`);
        if (!path.startsWith('tests/ui-modules/')) assert.notEqual(after[1], before[1], `Hash the runtime spec input ${path}.`);
        writeFileSync(file, source);
        assert.deepEqual(await hashes(cwd), before, `Restoring ${path} must restore both hashes.`);
    };
    /**
     * Append prose to the README in its own copy; neither hash may change.
     *
     * @returns {Promise<void>} Settles once the control is checked.
     */
    const unrelated = async () => {
        const cwd = fixture();
        const readme = join(cwd, 'README.md');
        writeFileSync(readme, readFileSync(readme, 'utf8') + '\nUnrelated hash control.\n');
        assert.deepEqual(await hashes(cwd), before, 'Do not hash files outside these test projects and their dependency closure.');
    };
    try {
        const strict = await hashes(fixture(), workflow('workflows/ci.yml').env.NODE_OPTIONS);
        assert.notEqual(strict[0], before[0], 'Contracts must rerun under fatal deprecations.');
        assert.notEqual(strict[1], before[1], 'Runtime must rerun under fatal deprecations.');
        for (const path of paths) await mutate(path);
        await unrelated();
    } finally {
        for (const cwd of copies) rmSync(cwd, { recursive: true, force: true });
    }
});
