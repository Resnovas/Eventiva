/**
 * @file tools/lint/eventiva/power-of-ten.mjs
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

import { eventivaPlugin } from './plugin.mjs';
import { baseSyntaxRestrictions } from './restrictions.mjs';

const everyExtension = ['**/*.{ts,tsx,mts,cts,js,mjs,cjs}'];

/**
 * Test bodies: spec, test and conformance files, which get the longer R4 limit. Helpers, fixtures and harness scripts
 * beside them are ordinary code and keep the 60-line limit.
 *
 * @since 0.0.1
 * @example
 * testBodyFiles.includes('**\/*.spec.{ts,tsx,mts,cts,js,mjs,cjs}'); // true
 */
export const testBodyFiles = ['**/*.{spec,test,conformance}.{ts,tsx,mts,cts,js,mjs,cjs}'];

/**
 * Build the R4 function-length rule for one limit. Blank lines and comments do not count.
 *
 * @param {number} max - The longest function body allowed, in lines.
 * @returns {[string, object]} The rule entry.
 */
const functionLength = (max) => ['error', { max, skipBlankLines: true, skipComments: true }];

/**
 * The adapted Power of Ten rules (ADR-0010) as flat-config blocks, every rule at error on every linted extension.
 * Each rule is proven by a rejecting and an accepting fixture in `tests/boundaries`. This is an adaptation for
 * TypeScript on Effect, not a NASA or JPL compliance claim.
 *
 * - R1 simple control flow: no labels, `with`, recursion, or `throw` inside an Effect callback.
 * - R2 bounded loops: no constant loop condition, `for (;;)` or do-while.
 * - R4 short functions: 60 lines (150 in test bodies), complexity 10, depth 4, 4 parameters, callbacks 4 deep.
 * - R6 smallest scope: no module-level `let`, no shadowing.
 * - R8 no hidden code generation: no eval, `new Function`, implied eval or computed `import()`.
 * - R9 direct calls: no call through a runtime key, no parameter reassignment.
 * - R10 zero warnings: unused directives fail, and {@link escalateWarnings} turns every remaining warning into an error.
 *
 * @since 0.0.1
 * @example
 * export default escalateWarnings([...presets, ...powerOfTen]);
 */
export const powerOfTen = [
    {
        linterOptions: {
            reportUnusedDisableDirectives: 'error',
            reportUnusedInlineConfigs: 'error',
        },
    },
    {
        files: everyExtension,
        languageOptions: {
            globals: { setInterval: 'readonly', setTimeout: 'readonly' },
        },
        plugins: { eventiva: eventivaPlugin },
        rules: {
            '@typescript-eslint/no-non-null-assertion': 'error',
            '@typescript-eslint/no-shadow': 'error',
            complexity: ['error', 10],
            'eventiva/no-recursion': 'error',
            'eventiva/no-throw-in-effect-callback': 'error',
            'max-depth': ['error', 4],
            'max-lines-per-function': functionLength(60),
            'max-nested-callbacks': ['error', 4],
            'max-params': ['error', 4],
            'no-constant-condition': ['error', { checkLoops: 'all' }],
            'no-eval': 'error',
            'no-implied-eval': 'error',
            'no-labels': 'error',
            'no-new-func': 'error',
            'no-param-reassign': 'error',
            'no-restricted-syntax': ['error', ...baseSyntaxRestrictions],
            'no-with': 'error',
        },
    },
    { files: testBodyFiles, rules: { 'max-lines-per-function': functionLength(150) } },
];

/**
 * Raise one rule entry from warning to error, keeping its options.
 *
 * @param {any} entry - A severity, or an array of a severity and options.
 * @returns {any} The same entry at error when it was a warning.
 */
const escalate = (entry) => {
    const severity = Array.isArray(entry) ? entry[0] : entry;
    if (severity !== 'warn' && severity !== 1) return entry;
    return Array.isArray(entry) ? ['error', ...entry.slice(1)] : 'error';
};

/**
 * Make every rule that a preset or block sets to warning an error (R10). A warning is a finding CI ignores, so the
 * repository has none: each rule is either an error or off.
 *
 * @since 0.0.1
 * @param {any[]} config - Flat-config blocks, presets included.
 * @returns {any[]} The same blocks with every warning severity raised to error.
 * @example
 * escalateWarnings([{ rules: { 'no-console': 'warn' } }]); // [{ rules: { 'no-console': 'error' } }]
 */
export const escalateWarnings = (config) =>
    config.map(
        /**
         * Copy a block whose rules need escalating; blocks without rules pass through unchanged.
         *
         * @param {any} block - One flat-config block.
         * @returns {any} The block with escalated rule severities.
         */
        (block) =>
            block.rules
                ? {
                      ...block,
                      rules: Object.fromEntries(
                          Object.entries(block.rules).map(
                              /**
                               * Escalate one rule entry.
                               *
                               * @param {[string, any]} rule - Rule name and entry.
                               * @returns {[string, any]} The name with its escalated entry.
                               */
                              ([name, entry]) => [name, escalate(entry)]
                          )
                      ),
                  }
                : block
    );
