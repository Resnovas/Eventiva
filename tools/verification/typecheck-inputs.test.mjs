/**
 * @file tools/verification/typecheck-inputs.test.mjs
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
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { relative, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const root = resolve(import.meta.dirname, '../..');
const run = promisify(execFile);
const TSC_COMMAND = /^tsc -p (\S+) --noEmit$/;
/** How many tsc processes list files at once; each holds a whole TypeScript program in memory. */
const PROGRAMS_AT_ONCE = 2;

/**
 * List the workspace source files TypeScript reads for one configuration, the same way the task runs it.
 *
 * Installed packages are left out: an `nx:run-commands` task already hashes every external
 * dependency, which `AllExternalDependencies` in its resolved inputs shows.
 *
 * @param {string} config - The tsconfig path, workspace relative.
 * @returns {Promise<Array<string>>} Workspace-relative paths outside `node_modules`.
 */
const readFiles = async (config) => {
    const { stdout } = await run(process.execPath, ['node_modules/typescript/bin/tsc', '-p', config, '--listFilesOnly'], {
        cwd: root,
        maxBuffer: 64 * 1024 * 1024,
    });
    return stdout
        .split('\n')
        .filter(Boolean)
        .map(
            /**
             * Make one listed path workspace relative.
             *
             * @param {string} path - An absolute path printed by tsc.
             * @returns {string} The workspace-relative path.
             */
            (path) => relative(root, path)
        )
        .filter(
            /**
             * Keep workspace files, not installed packages.
             *
             * @param {string} path - A workspace-relative path.
             * @returns {boolean} Whether Nx must hash it as a file or a dependency output.
             */
            (path) => !path.split('/').includes('node_modules')
        );
};

/** The most configuration visits one typecheck input walk may make; more fails rather than being cut short. */
const MAX_CONFIG_VISITS = 10_000;

/**
 * List the configuration files one tsconfig pulls in: its `extends` chain and its project references.
 *
 * `--listFilesOnly` prints sources only, yet a change to any of these alters what tsc checks.
 *
 * @param {object} ts - The TypeScript module.
 * @param {string} config - The tsconfig path, workspace relative.
 * @returns {Array<string>} Workspace-relative configuration paths, the given one included.
 */
const readConfigs = (ts, config) => {
    const seen = new Set();
    const stack = [resolve(root, config)];
    let visited = 0;
    for (; stack.length > 0 && visited < MAX_CONFIG_VISITS; visited += 1) {
        const path = stack.pop();
        const file = ts.sys.directoryExists(path) ? resolve(path, 'tsconfig.json') : path;
        const key = relative(root, file);
        if (seen.has(key) || key.split('/').includes('node_modules')) continue;
        seen.add(key);
        const { config: json, error } = ts.readConfigFile(file, ts.sys.readFile);
        if (error) throw new Error(`Cannot read ${key}: ${ts.flattenDiagnosticMessageText(error.messageText, '\n')}`);
        const next = [
            ...[json.extends ?? []].flat().map(
                /**
                 * Resolve one extended configuration beside this one.
                 *
                 * @param {string} parent - An `extends` entry.
                 * @returns {string} Its absolute path.
                 */
                (parent) => resolve(file, '..', parent)
            ),
            ...(json.references ?? []).map(
                /**
                 * Resolve one project reference beside this configuration.
                 *
                 * @param {{ path: string }} reference - A `references` entry.
                 * @returns {string} Its absolute path.
                 */
                (reference) => resolve(file, '..', reference.path)
            ),
        ];
        stack.push(...next.reverse());
    }
    if (stack.length > 0) throw new Error(`Reading ${config} exceeded ${MAX_CONFIG_VISITS} configuration visits`);
    return [...seen];
};

await test('every cached tsc typecheck declares every workspace file TypeScript reads', /** A missing input would let the cache replay a stale pass. */ async () => {
    process.env.NX_DAEMON = 'false';
    process.env.NX_NO_CLOUD = 'true';
    const req = createRequire(resolve(root, 'package.json'));
    const { createProjectGraphAsync } = req('./node_modules/nx/dist/src/project-graph/project-graph.js');
    const { readNxJson } = req('./node_modules/nx/dist/src/config/nx-json.js');
    const { getTaskRawInputs } = req('./node_modules/nx/dist/src/hasher/check-task-files.js');
    const ts = req('typescript');
    const projectGraph = await createProjectGraphAsync({ exitOnError: false });
    const nxJson = readNxJson(root);
    const targets = Object.values(projectGraph.nodes).flatMap(
        /**
         * Find a project's tsc-based typecheck target.
         *
         * @param {{ name: string, data: { targets?: object } }} node - One project node.
         * @returns {Array<{ project: string, config: string, target: object }>} The target, or nothing.
         */
        (node) => {
            const target = node.data.targets?.typecheck;
            const match = target?.executor === 'nx:run-commands' && TSC_COMMAND.exec(target.options?.command ?? '');
            return match ? [{ project: node.name, config: match[1], target }] : [];
        }
    );
    assert.ok(targets.length >= 18, `Expected the test projects' tsc typechecks, found ${targets.length}.`);
    const problems = [];
    for (let index = 0; index < targets.length; index += PROGRAMS_AT_ONCE) {
        const batch = targets.slice(index, index + PROGRAMS_AT_ONCE);
        const results = await Promise.all(
            batch.map(
                /**
                 * Compare one target's resolved Nx inputs with what tsc reads.
                 *
                 * @param {{ project: string, config: string, target: object }} entry - One typecheck target.
                 * @returns {Promise<{ entry: object, missing: Array<string> }>} The files tsc reads that Nx does not hash.
                 */
                async (entry) => {
                    const [sources, inputs] = await Promise.all([
                        readFiles(entry.config),
                        getTaskRawInputs(`${entry.project}:typecheck`, { projectGraph, nxJson }),
                    ]);
                    const files = [...readConfigs(ts, entry.config), ...sources];
                    const hashed = new Set([...inputs.files, ...inputs.depOutputs]);
                    return {
                        entry,
                        missing: files.filter(
                            /**
                             * Keep a file Nx does not hash for this task.
                             *
                             * @param {string} path - One file tsc reads.
                             * @returns {boolean} Whether it is missing from the task's inputs.
                             */
                            (path) => !hashed.has(path)
                        ),
                    };
                }
            )
        );
        for (const { entry, missing } of results) {
            if (entry.target.cache !== true) problems.push(`${entry.project}:typecheck is not cached.`);
            if (missing.length)
                problems.push(`${entry.project}:typecheck reads files it does not declare as inputs: ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ` and ${missing.length - 8} more` : ''}.`);
        }
    }
    assert.deepEqual(problems, [], 'Declare each file as an input (or the producing task as a dependency output) before caching the typecheck.');
});
