/**
 * @file tools/verification/oracle-gate.mjs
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

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

/**
 * The oracle gap gate (ADR-0010, EVE-378). `oracle-gaps` exits 0 whenever its run completes, whatever it found, so
 * CI cannot rely on its exit code. This gate runs the check, reads the `results.json` it writes, and fails unless
 * every owned mutant was killed by a law on a full, non-provisional run.
 */
const root = resolve(import.meta.dirname, '../..');

/**
 * Outcomes that are not gaps. `killed` is a law verdict on a reproducible route; `unowned` is a mutant in code no
 * oracle declares it owns, which `oracle-gaps` reports as a warning and this gate reports as a failure (R10).
 */
const killed = 'killed';

/**
 * Describe why a finished `oracle-gaps` report does not pass, or nothing when it does.
 *
 * @since 0.0.1
 * @param {Record<string, unknown>} report - The parsed `results.json` of one `oracle-gaps` run.
 * @returns {Array<string>} One line per reason the gate fails; empty when every owned mutant was killed.
 * @example
 * oracleGateFailures({ provisional: false, options: {}, baseline: [], results: [{ id: 'm1', outcome: 'killed' }] }); // []
 */
export const oracleGateFailures = (report) => {
    if (report.status === 'refused') return [`refused: ${report.cause} (fix: ${report.directive})`];
    if (report.status === 'internal-error') return [`oracle-gaps failed: ${report.message}`];
    if (!Array.isArray(report.results)) return ['results.json carries no results'];
    return [...runFailures(report), ...mutantFailures(report.results)];
};

/**
 * The run-level reasons a report cannot pass: a partial or provisional run, or a failing baseline file.
 *
 * @param {Record<string, unknown>} report - The parsed `results.json` of one completed run.
 * @returns {Array<string>} One line per run-level failure.
 */
const runFailures = (report) => {
    const options = report.options ?? {};
    const partial = ['only', 'sample', 'diffBase'].filter(
        /**
         * Keep an option that limits the run to some mutants.
         *
         * @param {string} name - An `oracle-gaps` option name.
         * @returns {boolean} Whether the option is set.
         */
        (name) => options[name] !== undefined && options[name] !== null && options[name] !== false
    );
    const failing = (report.baseline ?? []).filter(
        /**
         * Keep a baseline file with a failing test.
         *
         * @param {{ failed?: number }} file - One baseline file summary.
         * @returns {boolean} Whether the file failed before any mutant ran.
         */
        (file) => (file.failed ?? 0) > 0
    );
    return [
        ...(partial.length > 0 ? [`partial run (${partial.join(', ')}): the gate needs every mutant`] : []),
        ...(report.provisional ? ['provisional run: an oracle file failed its baseline, so its laws judged nothing'] : []),
        ...failing.map(
            /**
             * Name one failing baseline file.
             *
             * @param {{ file?: string, failed?: number }} file - One baseline file summary.
             * @returns {string} The failure line.
             */
            (file) => `baseline: ${file.file ?? 'a test file'} has ${file.failed} failing test(s)`
        ),
    ];
};

/**
 * The mutant-level reasons a report cannot pass: no mutants at all, or any mutant a law did not kill.
 *
 * @param {Array<{ id?: string, outcome?: string, probeGuard?: boolean, file?: string }>} results - The run's mutant results.
 * @returns {Array<string>} One line per mutant that is not killed, or one line when nothing was judged.
 */
const mutantFailures = (results) => {
    const judged = results.filter(
        /**
         * Drop the probe guards, which check the harness rather than an owned mutant.
         *
         * @param {{ probeGuard?: boolean }} result - One mutant result.
         * @returns {boolean} Whether the result judges an owned mutant.
         */
        (result) => !result.probeGuard
    );
    if (judged.length === 0) return ['no mutants were judged: check --source names the owned code'];
    return judged
        .filter(
            /**
             * Keep a mutant that no law killed.
             *
             * @param {{ outcome?: string }} result - One mutant result.
             * @returns {boolean} Whether the mutant is a gap or unowned.
             */
            (result) => result.outcome !== killed
        )
        .map(
            /**
             * Name one surviving mutant.
             *
             * @param {{ id?: string, outcome?: string }} result - One mutant result.
             * @returns {string} The failure line.
             */
            (result) => `${result.outcome}: ${result.id}`
        );
};

/**
 * Run `oracle-gaps` into a fresh output directory and return its parsed report.
 *
 * @param {{ source: string, config: string, seed: string, out: string }} options - The check to run, relative to the root.
 * @returns {Record<string, unknown>} The parsed `results.json`, or an internal-error report when none was written.
 */
const runCheck = ({ source, config, seed, out }) => {
    const output = join(root, out);
    rmSync(output, { force: true, recursive: true });
    const args = ['exec', 'oracle-gaps', '--package', '.', '--source', source, '--config', config, '--tsconfig', join(dirname(config), 'tsconfig.json')];
    const run = spawnSync('pnpm', [...args, '--seed', seed, '--out', out], { cwd: root, stdio: 'inherit' });
    const results = join(output, 'results.json');
    if (!existsSync(results)) return { status: 'internal-error', message: `exit ${run.status}, no ${out}/results.json` };
    return JSON.parse(readFileSync(results, 'utf8'));
};

/**
 * Read the command line, run the check and set the exit code from the gate's verdict.
 *
 * @param {Array<string>} argv - Arguments after the script name.
 * @returns {number} Zero when the gate passes, and one otherwise.
 */
const main = (argv) => {
    const { values } = parseArgs({
        args: argv,
        options: {
            source: { type: 'string' },
            config: { type: 'string' },
            seed: { type: 'string', default: '20261210' },
            out: { type: 'string', default: 'dist/oracle-gaps' },
        },
    });
    if (!values.source || !values.config) {
        process.stderr.write('usage: oracle-gate.mjs --source <src,...> --config <vitest config> [--seed n] [--out dir]\n');
        return 1;
    }
    const failures = oracleGateFailures(runCheck(values));
    for (const line of failures) process.stderr.write(`oracle gate: ${line}\n`);
    process.stdout.write(failures.length === 0 ? 'oracle gate: passed, every owned mutant killed\n' : '');
    return failures.length === 0 ? 0 : 1;
};

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
