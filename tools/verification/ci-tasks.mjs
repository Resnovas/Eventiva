/**
 * @file tools/verification/ci-tasks.mjs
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
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = resolve(import.meta.dirname, '../..');

/**
 * Restrict candidate projects to one CI job's share.
 *
 * @since 0.0.1
 * @param {Iterable<string>} candidates - Projects that have work for the job's targets.
 * @param {{ projects: Array<string>, exclude: Array<string> }} share - The job's own projects, or the projects other jobs own.
 * @returns {Array<string>} The job's projects, sorted.
 * @example
 * restrict(['a', 'b'], { projects: ['b'], exclude: [] }); // ['b']
 */
export const restrict = (candidates, { projects, exclude }) =>
    [...new Set(candidates)]
        .filter(
            /**
             * Keep a project this job owns.
             *
             * @param {string} project - One candidate project name.
             * @returns {boolean} Whether the job runs it.
             */
            (project) => (projects.length === 0 || projects.includes(project)) && !exclude.includes(project)
        )
        .sort();

/**
 * Read the projects of every task id in an `nx affected --explain` report.
 *
 * @since 0.0.1
 * @param {string} report - The JSON Nx printed for `--explain=stdout`.
 * @returns {Array<string>} The projects with at least one affected task.
 * @example
 * explainedProjects('{"affected":{"@eventiva/server:test":[]}}'); // ['@eventiva/server']
 */
export const explainedProjects = (report) =>
    Object.keys(JSON.parse(report.slice(report.indexOf('{'))).affected ?? {}).map(
        /**
         * Drop the target from a `project:target` id; project names never contain a colon.
         *
         * @param {string} task - One task id.
         * @returns {string} Its project.
         */
        (task) => task.slice(0, task.lastIndexOf(':'))
    );

/**
 * Run the installed Nx and return its standard output.
 *
 * @param {Array<string>} argv - Nx arguments.
 * @returns {string} What Nx printed.
 */
const nx = (argv) =>
    execFileSync(process.execPath, ['node_modules/nx/dist/bin/nx.js', ...argv], {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, NX_TUI: 'false' },
    });

/**
 * Projects with work for the targets: every project that has one of them on a full run, or only the
 * projects with a task Nx's task-level affected selects between the two commits otherwise.
 *
 * Task-level selection matches changed files against each task's declared inputs. Project-level
 * `nx show projects --affected` does not, and misses workspace-root inputs such as migrations.
 *
 * @param {{ scope: string, base: string, head: string, targets: Array<string> }} plan - The CI scope and targets.
 * @returns {Array<string>} Candidate projects.
 */
const candidates = ({ scope, base, head, targets }) => {
    if (scope === 'full')
        return targets.flatMap(
            /**
             * List the projects that define one target.
             *
             * @param {string} target - One Nx target name.
             * @returns {Array<string>} Its projects.
             */
            (target) => JSON.parse(nx(['show', 'projects', '--json', '--withTarget', target]))
        );
    if (scope !== 'affected' || !base || !head) throw new Error(`No task selection for CI scope "${scope}" (base "${base}", head "${head}").`);
    return explainedProjects(nx(['affected', '-t', ...targets, `--base=${base}`, `--head=${head}`, '--explain=stdout']));
};

/**
 * Select one CI job's projects and publish them as the `projects` step output, comma separated.
 *
 * An empty selection is a real result, reported in the log and the step summary, not a skipped job:
 * the job still succeeds only after showing that nothing of its share changed.
 *
 * @param {NodeJS.ProcessEnv} env - SCOPE, NX_BASE, NX_HEAD, GITHUB_OUTPUT and GITHUB_STEP_SUMMARY.
 * @param {Array<string>} argv - `--targets`, and optionally `--projects` or `--exclude`, each comma separated.
 * @returns {Array<string>} The selected projects.
 */
const main = (env, argv) => {
    const { values } = parseArgs({
        args: argv,
        options: { targets: { type: 'string' }, projects: { type: 'string' }, exclude: { type: 'string' } },
    });
    /**
     * Split one comma-separated option.
     *
     * @param {string | undefined} value - The option text.
     * @returns {Array<string>} Its non-empty entries.
     */
    const list = (value) => (value ?? '').trim().split(/\s*,\s*/).filter(Boolean);
    const targets = list(values.targets);
    if (targets.length === 0) throw new Error('Pass --targets.');
    const scope = env.SCOPE ?? '';
    const selected = restrict(candidates({ scope, base: env.NX_BASE ?? '', head: env.NX_HEAD ?? '', targets }), {
        projects: list(values.projects),
        exclude: list(values.exclude),
    });
    const line = selected.length
        ? `${targets.join(', ')} (${scope}): ${selected.join(', ')}`
        : `${targets.join(', ')} (${scope}): no project of this job is affected`;
    console.log(line);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `projects=${selected.join(',')}\n`);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `- ${line}\n`);
    return selected;
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.env, process.argv.slice(2));
