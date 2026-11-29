/**
 * @file tools/verification/format-scope.mjs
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
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as prettier from 'prettier';

const root = resolve(import.meta.dirname, '../..');

/**
 * Whether a changed file must be Prettier-clean after the change: a ratchet on formatting debt.
 *
 * New files and files that were clean at the base must stay clean. A file that already carried
 * formatting debt at the base may keep it, so touching one line of an old file never forces an
 * unrelated whole-file reformat; cleaning it is welcome and then keeps it clean.
 *
 * @since 0.0.1
 * @param {{ existedAtBase: boolean, formattedAtBase: boolean }} history - The file's state at the base.
 * @returns {boolean} Whether CI checks the file's formatting.
 * @example
 * mustStayFormatted({ existedAtBase: false, formattedAtBase: false }); // true
 * mustStayFormatted({ existedAtBase: true, formattedAtBase: false }); // false
 */
export const mustStayFormatted = ({ existedAtBase, formattedAtBase }) => !existedAtBase || formattedAtBase;

/**
 * Read one path's text at a commit, or null when the commit does not contain it.
 *
 * A missing path is a new file, which must be formatted, so failing to read is the strict direction.
 *
 * @param {string} commit - The base commit.
 * @param {string} path - A repository-relative path.
 * @returns {string | null} The file text at that commit.
 */
const atCommit = (commit, path) => {
    try {
        return execFileSync('git', ['show', `${commit}:${path}`], {
            cwd: root,
            encoding: 'utf8',
            maxBuffer: 64 * 1024 * 1024,
            stdio: ['ignore', 'pipe', 'ignore'],
        });
    } catch {
        return null;
    }
};

/**
 * Whether Prettier already accepts a file's text; text it cannot parse counts as existing debt.
 *
 * @param {string} source - The file text.
 * @param {object} options - Prettier options with the file path.
 * @returns {Promise<boolean>} Whether the text is formatted.
 */
const clean = async (source, options) => {
    try {
        return await prettier.check(source, options);
    } catch {
        return false;
    }
};

/**
 * Print, comma separated, the changed files whose formatting CI must check against a base commit.
 *
 * Prettier-ignored files and files Prettier cannot parse are left to `nx format:check`'s own rules
 * and never listed.
 *
 * @param {string | undefined} base - The base commit to diff against.
 * @returns {Promise<Array<string>>} The files printed.
 */
const main = async (base) => {
    if (!base) throw new Error('Pass the base commit.');
    const changed = execFileSync('git', ['diff', '--name-only', '--no-renames', '--diff-filter=d', '-z', base, 'HEAD'], {
        cwd: root,
        encoding: 'utf8',
    })
        .split('\0')
        .filter(Boolean);
    const selected = [];
    for (const path of changed) {
        const file = resolve(root, path);
        const info = await prettier.getFileInfo(file, { ignorePath: resolve(root, '.prettierignore') });
        if (info.ignored || info.inferredParser === null) continue;
        const previous = atCommit(base, path);
        const options = { ...(await prettier.resolveConfig(file)), filepath: file };
        const history = { existedAtBase: previous !== null, formattedAtBase: previous !== null && (await clean(previous, options)) };
        if (mustStayFormatted(history)) selected.push(path);
    }
    process.stdout.write(selected.join(','));
    return selected;
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv[2]);
