/**
 * @file tools/documentation/ratchet.test.mjs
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
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { inspectSource } from './check.mjs';
import { addedRanges, evaluate, history, refreshLedger, renderInventory, validateLedger } from './ratchet.mjs';

const base = '1'.repeat(40);
const source = 'const read = () => 1;\nconst write = () => 2;';
const original = inspectSource('packages/a.ts', source);
const accepted = refreshLedger(original, null, base);
/**
 * Evaluate findings against the accepted fixture ledger and its trusted history.
 *
 * @param {object[]} findings - Current findings to judge.
 * @param {object} [ledger] - The candidate ledger; defaults to the accepted fixture ledger.
 * @param {object} [extras] - Extra `evaluate` options such as `touched` or `added`; defaults to none.
 * @returns {string[]} The ratchet violations.
 */
const check = (findings, ledger = accepted, extras = {}) =>
    evaluate({ findings, ledger, previousFindings: original, previousLedger: accepted, ...extras });

await test(
    'unchanged exact debt is visible and passes, while a touched indebted file must improve',
    /** Accepted debt passes untouched, and touching the file demands a lower count. */ () => {
        assert.deepEqual(check(original), []);
        assert.match(
            check(original, accepted, { touched: ['packages/a.ts'] }).join('\n'),
            /Touched file must reduce debt/
        );
        const improved = inspectSource(
            'packages/a.ts',
            '/** Return the fixed read sentinel. */ const read = () => 1;\nconst write = () => 2;'
        );
        const pruned = refreshLedger(improved, accepted, base);
        assert.equal(pruned.entries.length, 1);
        assert.deepEqual(check(improved, pruned, { touched: ['packages/a.ts'] }), []);
        assert.match(check(improved).join('\n'), /Resolved\/stale debt must be removed/);
    }
);

await test(
    'new/changed code cannot be accepted by ledger edits or traded against a lower count',
    /** Changed or added undocumented code fails even when the ledger is rewritten to include it. */ () => {
        const changed = inspectSource('packages/a.ts', 'const read = () => 3;');
        assert.match(check(changed).join('\n'), /New or changed undocumented syntax/);
        const forged = refreshLedger(changed, null, base);
        assert.match(check(changed, forged, { touched: ['packages/a.ts'] }).join('\n'), /Debt addition or mutation/);
        const added = inspectSource('packages/new.ts', 'const helper = () => 1;');
        assert.match(check([...original, ...added]).join('\n'), /New or changed undocumented syntax/);
        assert.equal(refreshLedger(changed, accepted, base).entries.length, 0);
    }
);

await test(
    'copied identical callbacks on added lines cannot inherit old accepted identities',
    /** A finding on an added line fails even when its fingerprint matches accepted debt. */ () => {
        assert.match(
            check([original[0]], refreshLedger([original[0]], accepted, base), {
                added: new Map([['packages/a.ts', [[1, 1]]]]),
            }).join('\n'),
            /Changed source must comply/
        );
    }
);

await test(
    'ledger tampering, duplicate/wildcard entries, parse errors and rewritten provenance fail closed',
    /** Every tampered ledger shape and parse error is rejected. */ () => {
        for (const mutate of [
            /**
             * Duplicate the first entry.
             *
             * @param {{ entries: object[] }} ledger - A cloned ledger to corrupt.
             * @returns {number} The new entry count.
             */
            (ledger) => ledger.entries.push(ledger.entries[0]),
            /**
             * Replace the first entry's file with a wildcard.
             *
             * @param {{ entries: object[] }} ledger - A cloned ledger to corrupt.
             */
            (ledger) => {
                ledger.entries[0].file = 'packages/*.ts';
            },
            /**
             * Record a parse error as accepted debt.
             *
             * @param {{ entries: object[] }} ledger - A cloned ledger to corrupt.
             */
            (ledger) => {
                ledger.entries[0].rule = 'parse-error';
            },
            /**
             * Add an unrecognized field to the first entry.
             *
             * @param {{ entries: object[] }} ledger - A cloned ledger to corrupt.
             */
            (ledger) => {
                ledger.entries[0].ignore = true;
            },
            /**
             * Point the first entry outside the repository.
             *
             * @param {{ entries: object[] }} ledger - A cloned ledger to corrupt.
             */
            (ledger) => {
                ledger.entries[0].file = '../outside.ts';
            },
        ]) {
            const candidate = structuredClone(accepted);
            mutate(candidate);
            assert.throws(
                /** Validate the corrupted ledger. */ () => {
                    validateLedger(candidate);
                }
            );
        }
        const forged = structuredClone(accepted);
        forged.initialBase = '2'.repeat(40);
        assert.throws(
            /** Evaluate against a ledger with a rewritten base. */ () => {
                check(original, forged);
            },
            /provenance/
        );
        const malformed = inspectSource('packages/broken.ts', 'const broken = ( => ;');
        assert.match(check(malformed).join('\n'), /parse-error/);
    }
);

await test(
    'bootstrap can record only preexisting trusted-source findings, never new in-flight source',
    /** Bootstrap accepts only findings present at the trusted base. */ () => {
        assert.deepEqual(evaluate({ findings: original, ledger: accepted, previousFindings: original }), []);
        const extra = inspectSource('packages/inflight.ts', 'const run = () => 1;');
        const candidate = refreshLedger([...original, ...extra], null, base);
        assert.match(
            evaluate({ findings: [...original, ...extra], ledger: candidate, previousFindings: original }).join('\n'),
            /Debt addition or mutation/
        );
    }
);

await test(
    'source locations may shift but exact declaration metadata may not be reassigned',
    /** Line shifts pass while renaming a recorded declaration fails. */ () => {
        const shifted = inspectSource('packages/a.ts', '\n' + source);
        assert.deepEqual(check(shifted), []);
        const altered = structuredClone(accepted);
        altered.entries[0].name = 'other';
        assert.match(check(original, altered).join('\n'), /Debt addition or mutation/);
    }
);

await test(
    'added-range parser respects single additions, deletions and asymmetric offsets',
    /** Hunk headers yield inclusive added ranges and skip pure deletions. */ () => {
        assert.deepEqual(addedRanges('@@ -2 +5,3 @@\n+x\n@@ -10,2 +14,0 @@\n-x\n@@ -20,0 +24 @@\n+x'), [
            [5, 7],
            [24, 24],
        ]);
    }
);

await test(
    'trusted history requires an explicit immutable SHA or local HEAD and does not accept arbitrary refs',
    /** Branch names, options and short SHAs are refused as trusted bases. */ () => {
        for (const value of [undefined, 'main', 'origin/main', '--help', 'abc123'])
            assert.throws(
                /** Load history from the refused base. */ () => {
                    history(process.cwd(), value);
                },
                /Pass --base HEAD/
            );
    }
);

await test(
    'the complete inventory renders bounded batches cleanly after retiring internal rationale',
    /** The inventory counts findings per batch and renders deterministically. */ () => {
        const findings = [
            ...inspectSource(
                'packages/runtime/src/guard.ts',
                'function guard() { if (denied) return 0; return read(); }'
            ),
            ...inspectSource('tests/runtime/guard.spec.ts', 'const fixture = () => 1;'),
        ];
        const ledger = refreshLedger(findings, null, base);
        const rendered = renderInventory(ledger);
        assert.match(rendered, /2 remaining findings across 2 files: 2 mechanically missing JSDoc/);
        assert.match(rendered, /0 prose-review candidates; 0 internal-rationale review candidates/);
        assert.match(rendered, /D02.*guard\.ts.*1 \| 0 \| 0/);
        assert.match(rendered, /D05.*guard\.spec\.ts.*1 \| 0 \| 0/);
        assert.match(renderInventory(refreshLedger([], ledger, base)), /0 remaining findings across 0 files/);
        assert.equal(renderInventory(ledger), rendered);
    }
);

await test(
    'complex bodies with attached JSDoc pass while undocumented declarations still fail',
    /** Documented complex bodies pass and the same body without JSDoc fails. */ () => {
        const adequate = inspectSource(
            'packages/new.ts',
            '/** Reauthorize the payload-free provider barrier instead of replaying queued metadata. */ function flush() { authorize(); barrier(); }'
        );
        assert.deepEqual(adequate, []);
        assert.deepEqual(check([...original, ...adequate]), []);
        assert.deepEqual(refreshLedger([...original, ...adequate], accepted, base), accepted);
        const missing = inspectSource('packages/new.ts', 'function flush() { authorize(); barrier(); }');
        assert.match(check([...original, ...missing]).join('\n'), /New or changed undocumented syntax/);
    }
);

const contextualSource =
    'const read = () => { const query = sql`select ${table} where id = ${id}`; return finish(query); };\nconst write = () => 2;\n';

/**
 * Build an isolated, disposable history so reconciliation never trusts candidate source or synthetic maps.
 *
 * @param {import('node:test').TestContext} t - The test context; the fixture repository is removed after the test.
 * @param {string} [text] - The source committed as `packages/a.ts`; defaults to the contextual fixture source.
 * @returns {{ root: string, file: string, base: string, ledger: object, writeLedger: (value: object) => void, run: (...args: string[]) => import('node:child_process').SpawnSyncReturns<string>, git: (...args: string[]) => string }} The fixture repository, its accepted ledger and helpers to rewrite the ledger, run the ratchet and run Git.
 */
const historicalFixture = (t, text = contextualSource) => {
    const scratch = resolve('.amp/in/orb-backup');
    mkdirSync(scratch, { recursive: true });
    const root = mkdtempSync(join(scratch, 'fingerprint-history-'));
    t.after(
        /** Remove the fixture repository. */ () => {
            rmSync(root, { recursive: true, force: true });
        }
    );
    /**
     * Run Git in the fixture repository with a fixed, unsigned identity.
     *
     * @param {...string} args - The Git arguments.
     * @returns {string} The trimmed standard output.
     */
    const git = (...args) =>
        execFileSync(
            'git',
            [
                '-c',
                'core.hooksPath=/dev/null',
                '-c',
                'user.name=Fixture',
                '-c',
                'user.email=fixture@example.test',
                '-c',
                'commit.gpgsign=false',
                ...args,
            ],
            { cwd: root, encoding: 'utf8' }
        ).trim();
    const file = 'packages/a.ts';
    mkdirSync(join(root, 'packages'), { recursive: true });
    mkdirSync(join(root, 'tools/documentation'), { recursive: true });
    mkdirSync(join(root, 'docs/planning'), { recursive: true });
    for (const name of ['check.mjs', 'ratchet.mjs'])
        copyFileSync(resolve('tools/documentation', name), join(root, 'tools/documentation', name));
    writeFileSync(join(root, file), text);
    git('init', '--quiet');
    git('add', '.');
    git('commit', '--quiet', '-m', 'fixture source');
    const initialBase = git('rev-parse', 'HEAD');
    const findings = inspectSource(file, text, { internalLegacyFingerprint: true });
    const ledger = refreshLedger(findings, null, initialBase);
    /**
     * Write a ledger and its rendered backlog inventory into the fixture.
     *
     * @param {object} value - The ledger to write.
     */
    const writeLedger = (value) => {
        writeFileSync(join(root, 'tools/documentation/debt.json'), `${JSON.stringify(value, null, 2)}\n`);
        writeFileSync(join(root, 'docs/planning/documentation-backlog.md'), renderInventory(value));
    };
    writeLedger(ledger);
    git('add', '.');
    git('commit', '--quiet', '-m', 'fixture accepted ledger');
    const acceptedBase = git('rev-parse', 'HEAD');
    /**
     * Run the fixture's ratchet CLI against the accepted base.
     *
     * @param {...string} args - Extra CLI arguments, such as `--update-ledger`.
     * @returns {import('node:child_process').SpawnSyncReturns<string>} The finished process result.
     */
    const run = (...args) =>
        spawnSync(process.execPath, ['tools/documentation/ratchet.mjs', '--base', acceptedBase, ...args], {
            cwd: root,
            encoding: 'utf8',
            env: { ...process.env, DOCUMENTATION_BASE: acceptedBase },
        });
    return { root, file, base: acceptedBase, ledger, writeLedger, run, git };
};

/**
 * The strict scanner fails on missing JSDoc, passes once it is attached, and reports only the new undocumented file.
 *
 * @param {import('node:test').TestContext} t - The node:test context, used to register fixture clean-up.
 */
const strictCliContract = (t) => {
    const undocumented = 'function flush() { authorize(); barrier(); }';
    const fixture = historicalFixture(t, undocumented);
    /**
     * Run the fixture's strict documentation scanner.
     *
     * @param {...string} args - Extra CLI arguments, such as `--json`.
     * @returns {import('node:child_process').SpawnSyncReturns<string>} The finished process result.
     */
    const strict = (...args) =>
        spawnSync(process.execPath, ['tools/documentation/check.mjs', ...args], {
            cwd: fixture.root,
            encoding: 'utf8',
        });
    assert.equal(fixture.run().status, 0);
    assert.equal(fixture.ledger.entries.length, 1);
    assert.equal(strict().status, 1);
    assert.match(strict().stdout, /missing-jsdoc/);
    const documented = `/** Recheck live authorization before the provider barrier. */ ${undocumented}`;
    writeFileSync(join(fixture.root, fixture.file), documented);
    assert.equal(strict().status, 0);
    writeFileSync(join(fixture.root, 'packages/new.ts'), undocumented);
    const result = strict('--json');
    assert.equal(result.status, 1);
    const inventory = JSON.parse(result.stdout);
    assert.equal(inventory.checked, 2);
    assert.deepEqual(
        inventory.findings.map(
            /**
             * Keep only the file and rule of a finding.
             *
             * @param {{ file: string, rule: string }} finding - One reported finding.
             * @returns {{ file: string, rule: string }} Its file and rule.
             */
            (finding) => ({ file: finding.file, rule: finding.rule })
        ),
        [{ file: 'packages/new.ts', rule: 'missing-jsdoc' }]
    );
};

await test(
    'strict CLI rejects missing JSDoc while documented source passes without inline comments',
    strictCliContract
);

await test(
    'root and uncached Nx documentation wiring retain the ratchet and end with the strict scanner',
    /** The package scripts and Nx target run the ratchet and finish with the strict scanner, uncached. */ () => {
        const { scripts, nx } = JSON.parse(readFileSync('package.json', 'utf8'));
        const commands = scripts.documentation.split(' && ');
        assert.equal(commands.at(-1), 'node tools/documentation/check.mjs');
        assert.ok(commands.includes('node tools/documentation/ratchet.mjs --base HEAD'));
        assert.ok(scripts.check.split(' && ').includes('node --run documentation'));
        assert.equal(nx.targets.documentation.cache, false);
        assert.equal(nx.targets.documentation.options.command, 'node --run documentation');
    }
);

/**
 * Legacy fingerprints map to canonical ones without altering provenance, metadata or the written ledger.
 *
 * @param {import('node:test').TestContext} t - The node:test context, used to register fixture clean-up.
 */
const legacyReconciliationContract = (t) => {
    const fixture = historicalFixture(t);
    const trusted = history(fixture.root, fixture.base);
    const canonical = inspectSource(fixture.file, contextualSource);
    assert.notEqual(fixture.ledger.entries[0].id, canonical[0].id);
    assert.deepEqual(trusted.previousFindings, canonical);
    assert.deepEqual(trusted.previousLedger, { ...fixture.ledger, entries: canonical });
    assert.deepEqual(trusted.normalizeLedger(fixture.ledger), trusted.previousLedger);
    assert.deepEqual(trusted.normalizeLedger(trusted.previousLedger), trusted.previousLedger);
    assert.deepEqual(fixture.ledger.entries.at(-1), canonical.at(-1));
    assert.equal(fixture.run().status, 0);
    assert.equal(fixture.run('--update-ledger').status, 0);
    const written = JSON.parse(readFileSync(join(fixture.root, 'tools/documentation/debt.json'), 'utf8'));
    assert.deepEqual(written, trusted.previousLedger);
    assert.deepEqual(evaluate({ findings: canonical, ledger: written, ...trusted }), []);
};

await test(
    'trusted history reconciles exact legacy pairs without changing provenance, metadata or classification',
    legacyReconciliationContract
);

/**
 * A comment and line shift keeps the canonical fingerprint, yet the touched file must still reduce its debt.
 *
 * @param {import('node:test').TestContext} t - The node:test context, used to register fixture clean-up.
 */
const identityShiftContract = (t) => {
    const fixture = historicalFixture(t);
    const shifted = contextualSource.replace(
        '; return',
        ';\n/** Retain query ownership through finalization. */\nreturn'
    );
    writeFileSync(join(fixture.root, fixture.file), shifted);
    const trusted = history(fixture.root, fixture.base);
    const current = inspectSource(fixture.file, shifted);
    assert.equal(current[0].id, trusted.previousFindings[0].id);
    const normalized = trusted.normalizeLedger(fixture.ledger);
    const ledger = refreshLedger(current, normalized, fixture.base);
    const errors = evaluate({ findings: current, ledger, ...trusted });
    assert.ok(
        !errors.some(
            /**
             * Detect a new-syntax violation.
             *
             * @param {string} error - One ratchet violation.
             * @returns {boolean} Whether it reports new or changed undocumented syntax.
             */
            (error) => /New or changed undocumented syntax/.test(error)
        ),
        errors.join('\n')
    );
    assert.ok(
        errors.some(
            /**
             * Detect a touched-file violation.
             *
             * @param {string} error - One ratchet violation.
             * @returns {boolean} Whether it reports that the touched file must reduce debt.
             */
            (error) => /Touched file must reduce debt/.test(error)
        ),
        errors.join('\n')
    );
    assert.notEqual(fixture.run('--update-ledger').status, 0);
};

await test(
    'same-node comment and line shifts keep canonical identity while touched debt must still decrease',
    identityShiftContract
);

/**
 * Documenting one callback is accepted while the remaining missing-JSDoc entry stays recorded.
 *
 * @param {import('node:test').TestContext} t - The node:test context, used to register fixture clean-up.
 */
const remediationContract = (t) => {
    const text = contextualSource
        .replace('const read', '/** Retain query identity through row projection. */ const read')
        .replace('return finish(query)', 'const rows = values.map(value => value.id); return finish(query, rows)');
    const fixture = historicalFixture(t, text);
    const documented = text.replace('value =>', '\n/** Project existing row identifiers in source order. */\nvalue =>');
    writeFileSync(join(fixture.root, fixture.file), documented);
    const result = fixture.run('--update-ledger');
    assert.equal(result.status, 0, result.stderr);
    const written = JSON.parse(readFileSync(join(fixture.root, 'tools/documentation/debt.json'), 'utf8'));
    assert.equal(
        written.entries.filter(
            /**
             * Keep missing-JSDoc entries.
             *
             * @param {{ rule: string }} entry - One written ledger entry.
             * @returns {boolean} Whether the entry records missing JSDoc.
             */
            (entry) => entry.rule === 'missing-jsdoc'
        ).length,
        1
    );
};

await test(
    'comment-only remapping permits real contract remediation while retaining remaining missing-jsdoc debt',
    remediationContract
);

/**
 * Changed code, renamed declarations and forged ledgers are refused instead of mapped into history.
 *
 * @param {import('node:test').TestContext} t - The node:test context, used to register fixture clean-up.
 */
const migrationContract = (t) => {
    const fixture = historicalFixture(t);
    for (const changed of [
        contextualSource.replace('${table}', '${otherTable}'),
        contextualSource.replace('where id =', 'where key ='),
        contextualSource.replace('const read', 'const renamed'),
    ]) {
        writeFileSync(join(fixture.root, fixture.file), changed);
        const result = fixture.run('--update-ledger');
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /New or changed undocumented syntax/);
        fixture.writeLedger(refreshLedger(inspectSource(fixture.file, changed), null, fixture.ledger.initialBase));
        const forged = fixture.run();
        assert.notEqual(forged.status, 0);
        assert.match(forged.stderr, /Debt addition or mutation/);
        fixture.writeLedger(fixture.ledger);
    }
};

await test(
    'migration never maps changed code, renamed contracts or candidate-provided debt into accepted history',
    migrationContract
);

/**
 * Normalization refuses corrupted ledgers, and the CLI refuses provenance resets and ledger deletion.
 *
 * @param {import('node:test').TestContext} t - The node:test context, used to register fixture clean-up.
 */
const reconciliationRejectionContract = (t) => {
    const fixture = historicalFixture(t);
    const trusted = history(fixture.root, fixture.base);
    assert.equal(typeof trusted.normalizeLedger, 'function');
    for (const mutate of [
        /**
         * Reassign the first entry to another declaration name.
         *
         * @param {{ entries: object[] }} ledger - A cloned ledger to corrupt.
         */
        (ledger) => {
            ledger.entries[0].name = 'write';
        },
        /**
         * Reassign the first entry to another file.
         *
         * @param {{ entries: object[] }} ledger - A cloned ledger to corrupt.
         */
        (ledger) => {
            ledger.entries[0].file = 'packages/unrelated.ts';
        },
        /**
         * Reclassify the first entry under another rule.
         *
         * @param {{ entries: object[] }} ledger - A cloned ledger to corrupt.
         */
        (ledger) => {
            ledger.entries[0].rule = 'review-jsdoc';
        },
        /**
         * Add a duplicate of the first entry under its canonical fingerprint.
         *
         * @param {{ entries: object[] }} ledger - A cloned ledger to corrupt.
         */
        (ledger) => {
            ledger.entries.push({ ...ledger.entries[0], id: trusted.previousFindings[0].id });
        },
        /**
         * Add a candidate-provided fingerprint mapping.
         *
         * @param {{ entries: object[] }} ledger - A cloned ledger to corrupt.
         */
        (ledger) => {
            ledger.mapping = { [ledger.entries[0].id]: trusted.previousFindings[0].id };
        },
    ]) {
        const malformed = structuredClone(fixture.ledger);
        mutate(malformed);
        assert.throws(
            /** Normalize the corrupted ledger. */ () => {
                trusted.normalizeLedger(malformed);
            }
        );
    }
    const reset = { ...fixture.ledger, initialBase: '2'.repeat(40) };
    fixture.writeLedger(reset);
    assert.match(fixture.run().stderr, /provenance/);
    rmSync(join(fixture.root, 'tools/documentation/debt.json'));
    assert.match(fixture.run('--update-ledger').stderr, /cannot be deleted or reset/);
};

await test(
    'reconciliation rejects malformed entries, metadata reassignment, duplicates and provenance resets',
    reconciliationRejectionContract
);

/**
 * Duplicated lines added in place of others cannot take over a reconciled legacy fingerprint.
 *
 * @param {import('node:test').TestContext} t - The node:test context, used to register fixture clean-up.
 */
const duplicateSubstitutionContract = (t) => {
    const first = 'values.map(value => `id:${value.id}`);';
    const second = 'values.map(value => `other:${value.id}`);';
    const third = 'values.map(value => `last:${value.id}`);';
    const fixture = historicalFixture(t, `${first}\n${second}\n${third}\n`);
    writeFileSync(join(fixture.root, fixture.file), `${first}\n${first}\n`);
    const result = fixture.run('--update-ledger');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /New or changed undocumented syntax/);
    assert.match(result.stderr, /Changed source must comply immediately/);
};

await test(
    'duplicate substitutions on added lines cannot inherit a reconciled legacy identity',
    duplicateSubstitutionContract
);

/**
 * Fixture histories ignore a hostile host: a global hook that always fails and forced signing through a failing signer.
 *
 * @param {import('node:test').TestContext} t - The node:test context, used to restore the environment and clean up.
 */
const hostileGlobalGitContract = (t) => {
    const scratch = resolve('.amp/in/orb-backup');
    mkdirSync(scratch, { recursive: true });
    const host = mkdtempSync(join(scratch, 'hostile-git-'));
    const previous = process.env.GIT_CONFIG_GLOBAL;
    t.after(
        /** Restore the host Git configuration and remove the hostile setup. */ () => {
            if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
            else process.env.GIT_CONFIG_GLOBAL = previous;
            rmSync(host, { recursive: true, force: true });
        }
    );
    mkdirSync(join(host, 'hooks'));
    for (const hook of ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit'])
        writeFileSync(join(host, 'hooks', hook), '#!/bin/sh\necho hostile global hook >&2\nexit 1\n', { mode: 0o755 });
    const config = join(host, 'gitconfig');
    writeFileSync(
        config,
        `[core]\n\thooksPath = ${join(host, 'hooks')}\n[commit]\n\tgpgSign = true\n[gpg]\n\tprogram = false\n`
    );
    process.env.GIT_CONFIG_GLOBAL = config;
    const fixture = historicalFixture(t);
    assert.equal(fixture.run().status, 0);
    writeFileSync(join(fixture.root, 'packages/new.ts'), '/** Return a constant. */\nexport const value = () => 1;\n');
    fixture.git('add', '.');
    fixture.git('commit', '--quiet', '-m', 'fixture follow-up');
    assert.match(fixture.git('log', '-1', '--format=%s'), /^fixture follow-up$/);
};

await test('fixture histories ignore global Git hooks and signing on the host', hostileGlobalGitContract);
