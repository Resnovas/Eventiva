/**
 * @file tools/storage/policy.test.mjs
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
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const policy = fileURLToPath(new URL('./policy.mjs', import.meta.url));
const guard = readFileSync(fileURLToPath(new URL('./guard.mjs', import.meta.url)));

/**
 * Build a child environment free of the caller's Git hook state, global configuration and CI migration base.
 *
 * @returns Environment variables for every Git and policy child process in a fixture.
 */
function isolated() {
    const env = Object.fromEntries(
        Object.entries(process.env).filter(
            /**
             * Drop inherited Git variables (a hook's GIT_INDEX_FILE would redirect the fixture) and the CI base.
             *
             * @param entry - One inherited variable name and value.
             * @returns Whether the variable is safe to pass to the fixture.
             */ (entry) => !entry[0].startsWith('GIT_') && entry[0] !== 'STORAGE_MIGRATION_BASE'
        )
    );
    return {
        ...env,
        GIT_CONFIG_GLOBAL: devNull,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Policy Fixture',
        GIT_AUTHOR_EMAIL: 'policy-fixture@example.invalid',
        GIT_COMMITTER_NAME: 'Policy Fixture',
        GIT_COMMITTER_EMAIL: 'policy-fixture@example.invalid',
    };
}

/**
 * Create a throwaway Git repository holding a copy of the real guard and one committed migration per dialect.
 *
 * @param t - Test context that owns the temporary repository.
 * @returns The fixture root, a file writer, a Git runner and the policy runner.
 */
function repository(t) {
    const root = mkdtempSync(join(tmpdir(), 'eventiva-policy-baseline-'));
    t.after(
        /** Remove the repository even when an assertion fails. */ () => {
            rmSync(root, { recursive: true, force: true });
        }
    );
    const env = isolated();
    /**
     * Write one fixture file, creating its directories.
     *
     * @param name - Path relative to the fixture root.
     * @param value - Exact file content.
     */
    const put = (name, value) => {
        const path = join(root, name);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, value);
    };
    /**
     * Run Git in the fixture without hooks, signing or the caller's configuration.
     *
     * @param args - Git arguments.
     * @returns Trimmed standard output.
     */
    const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim();
    /**
     * Commit every fixture change so the next policy run treats it as the Git baseline.
     *
     * @param message - Commit subject.
     * @returns The new commit's full SHA.
     */
    const commit = (message) => {
        git('add', '--all');
        git('commit', '--quiet', '--no-verify', '--no-gpg-sign', '-m', message);
        return git('rev-parse', 'HEAD');
    };
    /**
     * Run the real policy wrapper from the fixture root, as root check does.
     *
     * @param base - Trusted migration base; omitted to use the wrapper's HEAD default.
     * @returns Exit status and decoded output streams.
     */
    const run = (base) =>
        spawnSync(process.execPath, [policy], {
            cwd: root,
            env: base === undefined ? env : { ...env, STORAGE_MIGRATION_BASE: base },
            encoding: 'utf8',
        });
    put('tools/storage/guard.mjs', guard);
    put('package.json', JSON.stringify({ scripts: { migrate: 'drizzle-kit migrate' } }));
    put('storage/migrations/postgres/0001.sql', 'CREATE TABLE events (id uuid PRIMARY KEY);\n');
    put('storage/migrations/sqlite/0001.sql', 'CREATE TABLE events (id text PRIMARY KEY NOT NULL);\n');
    git('-c', 'init.defaultBranch=main', 'init', '--quiet');
    const baseline = commit('baseline');
    return { put, commit, run, baseline, root };
}

/**
 * Require a passing guard summary with the expected migration and checksum counts.
 *
 * @param result - Captured policy process result.
 * @param counts - Expected summary suffix.
 */
function passes(result, counts) {
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`Migration policy passed: .*${counts}`));
}

/**
 * Require a policy rejection naming the expected problem, without a success summary.
 *
 * @param result - Captured policy process result.
 * @param message - Expected diagnostic pattern.
 */
function fails(result, message) {
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, message);
    assert.doesNotMatch(result.stdout, /Migration policy passed:/);
}

/**
 * Accept a new forward migration beside unchanged applied ones, before and after it is committed.
 *
 * @param t - Owns the fixture repository.
 */
function appended(t) {
    const f = repository(t);
    passes(f.run(), '2 SQL migrations, 2 applied checksums');
    f.put('storage/migrations/postgres/0002.sql', 'ALTER TABLE events ADD COLUMN title text;\n');
    passes(f.run(), '3 SQL migrations, 2 applied checksums');
    f.commit('append');
    passes(f.run(f.baseline), '3 SQL migrations, 2 applied checksums');
    passes(f.run(), '3 SQL migrations, 3 applied checksums');
}
await test('accepts an appended migration against the Git baseline', appended);

/**
 * Reject a working-tree edit to a committed migration, even by one trailing byte.
 *
 * @param t - Owns the fixture repository.
 */
function edited(t) {
    const f = repository(t);
    f.put('storage/migrations/postgres/0001.sql', 'CREATE TABLE events (id uuid PRIMARY KEY);\n\n');
    fails(f.run(), /postgres\/0001\.sql: applied migration checksum changed/);
}
await test('rejects an edited applied migration', edited);

/**
 * Reject a deleted committed migration.
 *
 * @param t - Owns the fixture repository.
 */
function deleted(t) {
    const f = repository(t);
    unlinkSync(join(f.root, 'storage/migrations/sqlite/0001.sql'));
    fails(f.run(), /sqlite\/0001\.sql: applied migration is missing \(deleted or renamed\)/);
}
await test('rejects a deleted applied migration', deleted);

/**
 * Committing an edit moves HEAD, so only the trusted base commit still exposes it; both deletion and edit are refused.
 *
 * @param t - Owns the fixture repository.
 */
function trustedBase(t) {
    const f = repository(t);
    f.put('storage/migrations/postgres/0001.sql', 'CREATE TABLE events (id text PRIMARY KEY);\n');
    unlinkSync(join(f.root, 'storage/migrations/sqlite/0001.sql'));
    f.commit('rewrite history');
    const result = f.run(f.baseline);
    fails(result, /postgres\/0001\.sql: applied migration checksum changed/);
    assert.match(result.stderr, /sqlite\/0001\.sql: applied migration is missing/);
    passes(f.run(), '1 SQL migrations, 1 applied checksums');
}
await test('rejects a committed rewrite when given the trusted base commit', trustedBase);

for (const base of ['main', 'HEAD~1', 'abc123', `${'a'.repeat(40)}\n`]) {
    /**
     * Refuse a base that is not HEAD or a full commit SHA before reading any tree.
     *
     * @param t - Owns the fixture repository.
     */
    function invalidBase(t) {
        fails(repository(t).run(base), /Migration base must be HEAD or a full trusted commit SHA/);
    }
    await test(`rejects migration base ${JSON.stringify(base)}`, invalidBase);
}
