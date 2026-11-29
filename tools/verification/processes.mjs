/**
 * @file tools/verification/processes.mjs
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

import { spawn } from 'node:child_process';

/**
 * Run independent gate commands at the same time and report every outcome.
 *
 * Each command's output is held back and replayed as one block, in the order the commands were
 * given, so concurrent tools never interleave their lines and the log reads the same on every run.
 * Every command runs to completion even after another fails: none of them is cut off half way
 * through writing files, and the report names every failure rather than only the first.
 *
 * @since 0.0.1
 * @param {Array<{ label: string, argv: Array<string>, shell?: boolean, input?: string }>} jobs - The commands. `argv[0]` is the program, or the whole command line when `shell` is set; `input` is written to standard input.
 * @param {{ cwd: string, env: object }} options - Where and with which environment to run them.
 * @returns {Promise<Array<{ label: string, status: number | null, signal: string | null, error?: Error }>>} The failed commands, in the given order; empty when all passed.
 * @example
 * const failures = await runConcurrently([{ label: 'scan', argv: ['node', 'scan.mjs'] }], { cwd, env });
 * if (failures.length) process.exitCode = 1;
 */
export const runConcurrently = async (jobs, { cwd, env }) => {
    const results = await Promise.all(
        jobs.map(
            /**
             * Start one command and collect its output.
             *
             * @param {{ label: string, argv: Array<string>, shell?: boolean, input?: string }} job - The command.
             * @returns {Promise<object>} Its outcome and buffered output.
             */
            (job) => collect(job, cwd, env)
        )
    );
    const failures = [];
    for (const { job, chunks, status, signal, error } of results) {
        for (const { stream, data } of chunks) process[stream].write(data);
        if (status !== 0 || error) failures.push({ label: job.label, status, signal, ...(error ? { error } : {}) });
    }
    return failures;
};

/**
 * Run one command to completion, buffering what it writes to each stream.
 *
 * @param {{ label: string, argv: Array<string>, shell?: boolean, input?: string }} job - The command.
 * @param {string} cwd - The working directory.
 * @param {object} env - The environment.
 * @returns {Promise<{ job: object, chunks: Array<{ stream: string, data: Buffer }>, status: number | null, signal: string | null, error?: Error }>} Its outcome.
 */
function collect(job, cwd, env) {
    const { promise, resolve: settle } = Promise.withResolvers();
    const chunks = [];
    const [program, ...args] = job.argv;
    const child = spawn(program, args, {
        cwd,
        env,
        shell: job.shell ?? false,
        stdio: [job.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    child.stdout.on(
        'data',
        /**
         * Keep one chunk of standard output.
         *
         * @param {Buffer} data - The chunk.
         * @returns {number} The number of chunks held.
         */
        (data) => chunks.push({ stream: 'stdout', data })
    );
    child.stderr.on(
        'data',
        /**
         * Keep one chunk of standard error.
         *
         * @param {Buffer} data - The chunk.
         * @returns {number} The number of chunks held.
         */
        (data) => chunks.push({ stream: 'stderr', data })
    );
    child.on(
        'error',
        /**
         * Settle when the command could not start.
         *
         * @param {Error} error - The spawn failure.
         * @returns {void} Nothing.
         */
        (error) => settle({ job, chunks, status: null, signal: null, error })
    );
    child.on(
        'close',
        /**
         * Settle once every stream has closed.
         *
         * @param {number | null} status - The exit code.
         * @param {string | null} signal - The terminating signal.
         * @returns {void} Nothing.
         */
        (status, signal) => settle({ job, chunks, status, signal })
    );
    if (job.input !== undefined) child.stdin.end(job.input);
    return promise;
}

/**
 * Describe failed commands in one line each, for an error message.
 *
 * @since 0.0.1
 * @param {Array<{ label: string, status: number | null, signal: string | null, error?: Error }>} failures - The failed commands.
 * @returns {string} One `label (reason)` entry per failure, joined by semicolons.
 * @example
 * describeFailures([{ label: 'lint', status: 1, signal: null }]); // 'lint (1)'
 */
export const describeFailures = (failures) =>
    failures
        .map(
            /**
             * Name one failure and its exit reason.
             *
             * @param {{ label: string, status: number | null, signal: string | null, error?: Error }} failure - One failed command.
             * @returns {string} The label and reason.
             */
            (failure) => `${failure.label} (${failure.error?.message ?? failure.signal ?? failure.status})`
        )
        .join('; ');
