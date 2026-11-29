/**
 * @file tools/references/pin.mjs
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
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Run one Git command in the repository and return its trimmed output.
 *
 * @param {string} root - The repository root.
 * @param {Array<string>} args - The Git arguments.
 * @returns {string} Git's standard output.
 */
const git = (root, args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/**
 * The directory a catalog entry is checked out to.
 *
 * @since 0.0.1
 * @param {string} id - The catalog entry id.
 * @returns {string} The submodule path.
 * @example
 * referencePath('typescript'); // 'externals/upstream/typescript'
 */
export const referencePath = (id) => `externals/upstream/${id}`;

/**
 * The non-cone sparse-checkout patterns for a catalog entry's paths: every top-level file, which keeps the
 * upstream's root licence and notices, plus each listed path. A path whose last segment contains a dot is a file;
 * any other path is a directory. A path of `.` checks out the whole repository, so it needs no patterns.
 *
 * @since 0.0.1
 * @param {Array<string>} paths - The catalog entry's source paths.
 * @returns {Array<string>} The sparse patterns, empty for the whole repository.
 * @example
 * sparsePatterns(['src']); // ['/*', '!/*\/', '/src/']
 */
export const sparsePatterns = (paths) =>
    paths.includes('.')
        ? []
        : [
              '/*',
              '!/*/',
              ...paths.map(
                  /**
                   * Turn one catalog path into a sparse pattern.
                   *
                   * @param {string} path - A file or directory below the upstream root.
                   * @returns {string} The anchored pattern, with a trailing slash for a directory.
                   */
                  (path) => (path.split('/').at(-1).includes('.') ? `/${path}` : `/${path}/`)
              ),
          ];

/**
 * Write every catalog entry as a pinned submodule: its `.gitmodules` section (url, `update = none`, sparse paths)
 * and its gitlink at the catalog commit. Sections for submodules under `externals/upstream/` that the catalog no
 * longer lists are removed; other submodules are left as they are.
 *
 * @since 0.0.1
 * @param {string} root - The repository root.
 * @returns {number} The number of pinned references.
 * @example
 * pinReferences(process.cwd()); // 45
 */
export const pinReferences = (root) => {
    const catalog = JSON.parse(readFileSync(join(root, 'tools/references/catalog.json'), 'utf8'));
    /**
     * Run `git config` on `.gitmodules`.
     *
     * @param {Array<string>} args - The arguments after `-f .gitmodules`.
     * @returns {string} Git's output.
     */
    const config = (args) => git(root, ['config', '-f', '.gitmodules', ...args]);
    let existing = [];
    try {
        existing = config(['--get-regexp', '^submodule\\..*\\.path$']).split('\n').filter(Boolean);
    } catch (error) {
        if (error.status !== 1) throw error;
    }
    for (const line of existing) {
        const [key, path] = line.split(' ');
        if (path.startsWith('externals/upstream/')) config(['--remove-section', key.slice(0, -'.path'.length)]);
    }
    for (const entry of catalog) {
        const name = `submodule.upstream/${entry.id}`;
        config([`${name}.path`, referencePath(entry.id)]);
        config([`${name}.url`, entry.upstream]);
        config([`${name}.update`, 'none']);
        for (const pattern of sparsePatterns(entry.paths)) config(['--add', `${name}.sparse`, pattern]);
        git(root, ['update-index', '--add', '--cacheinfo', `160000,${entry.commit},${referencePath(entry.id)}`]);
    }
    git(root, ['add', '.gitmodules']);
    return catalog.length;
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const count = pinReferences(resolve(dirname(fileURLToPath(import.meta.url)), '../..'));
    console.log(`Pinned ${count} upstream references; run node --run setup to fetch them.`);
}
