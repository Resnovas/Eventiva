/**
 * @file tests/boundaries/src/typed-lint-child.mjs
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

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ESLint } from 'eslint';

/**
 * Lint probe sources as one workspace file with the real configuration, then exit. The typed-lint test starts one of
 * these per workspace file, so each project's TypeScript program lives only as long as its own probes (EVE-414).
 *
 * Standard input is `{ "file": string, "codes": string[] }`, with `file` relative to the repository root; standard
 * output is one array of non-JSDoc rule ids per code, in order.
 *
 * @param {string} root - The repository root.
 * @param {{ file: string, codes: Array<string> }} request - The workspace file to lint as, and the probe sources.
 * @returns {Promise<Array<Array<string | null>>>} The rule ids each probe source produced.
 */
const lintProbes = async (root, { file, codes }) => {
    const eslint = new ESLint({ cwd: root, ignore: false });
    const results = [];
    for (const code of codes) {
        const [result] = await eslint.lintText(code, { filePath: join(root, file) });
        results.push(
            (result?.messages ?? [])
                .filter(
                    /**
                     * Drop the JSDoc contract's findings on undocumented probe snippets.
                     *
                     * @param {{ ruleId: string | null }} message - One ESLint diagnostic.
                     * @returns {boolean} Whether a rule other than the JSDoc contract reported it.
                     */
                    (message) => !message.ruleId?.startsWith('jsdoc/')
                )
                .map(
                    /**
                     * Keep the rule identifier without coupling to wording.
                     *
                     * @param {{ ruleId: string | null }} message - One ESLint diagnostic.
                     * @returns {string | null} Its rule id.
                     */
                    (message) => message.ruleId
                )
        );
    }
    return results;
};

process.stdout.write(
    JSON.stringify(await lintProbes(join(import.meta.dirname, '../../..'), JSON.parse(readFileSync(0, 'utf8'))))
);
