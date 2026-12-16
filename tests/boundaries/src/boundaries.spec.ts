/**
 * @file tests/boundaries/src/boundaries.spec.ts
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
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { dirname, join, matchesGlob, normalize, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@effect/vitest';
import { createProjectGraphAsync } from '@nx/devkit';
import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import { build } from 'vite';
import { escalateWarnings, houseSyncedSources, jsdocAdoptedFiles } from '../../../eslint.config.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
/**
 * Fixtures that break the boundary rules in eslint.config.mjs on purpose. Each fixture project carries the tags of the
 * role it plays, so a deleted or weakened rule turns its case red.
 */
const fixtures = 'tests/boundaries/fixtures';
const eslint = new ESLint({ cwd: root, ignore: false });
const untypedEslint = new ESLint({ cwd: root, ignore: false, overrideConfig: tseslint.configs.disableTypeChecked });

/**
 * Keep architecture and policy diagnostics, dropping the JSDoc contract's findings on undocumented probe snippets.
 * The JSDoc rules have their own test, so these probes stay focused on the rule they exercise.
 *
 * @param message - One ESLint diagnostic.
 * @param message.ruleId - The rule that reported it, or null for a parse error.
 * @returns Whether it comes from a rule other than the JSDoc contract.
 */
const isArchitectureDiagnostic = (message: { readonly ruleId: string | null }) => !message.ruleId?.startsWith('jsdoc/');

/**
 * Lint a deliberately violating tagged fixture and expose rule ids without depending on diagnostic wording.
 *
 * Exercise real on-disk project tags rather than a duplicate rule configuration in the test.
 *
 * @param file - The fixture path under `tests/boundaries/fixtures`.
 * @returns The rule id of every diagnostic, in order.
 */
const rulesIn = async (file: string) => {
    const [result] = await eslint.lintFiles([join(root, fixtures, file)]);
    return (result?.messages ?? []).filter(isArchitectureDiagnostic).map(
        /**
         * Keep each diagnostic's rule identity, including duplicates for distinct violations.
         *
         * @param message - One ESLint diagnostic.
         * @returns Its rule id.
         */
        (message) => message.ruleId
    );
};

/**
 * Lint synthetic source as a real project path so Nx uses the repository's actual dependency graph.
 *
 * The supplied workspace path determines Nx ownership even though the violating import stays in memory.
 *
 * @param file - The workspace path the source is linted as.
 * @param code - The source text.
 * @returns Each non-JSDoc diagnostic's rule id and message.
 */
const rulesInText = async (file: string, code: string) => {
    const [result] = await untypedEslint.lintText(code, { filePath: join(root, file) });
    return (result?.messages ?? []).filter(isArchitectureDiagnostic).map(
        /**
         * Preserve message wording where the assertion must distinguish a cycle from a generic forbidden edge.
         *
         * @param message - One ESLint diagnostic.
         * @returns Its rule id and message.
         */
        (message) => [message.ruleId, message.message] as const
    );
};

describe(
    'module boundaries',
    { timeout: 60_000 },
    /**
     * Exercise permitted edges as controls alongside forbidden imports so rules cannot simply reject everything.
     *
     * Nx never sees Node built-ins as external packages, so the core rules carry this case.
     */ () => {
        it(
            'F1 lets frontend code import portable contracts and schema',
            /** Positive control for frontend consumption of portable modules. */ async () => {
                expect(await rulesIn('frontend-extension/src/portable.ts')).toEqual([]);
            }
        );

        it(
            'F2 stops frontend code importing the backend runtime',
            /** Require the architecture rule, not an unrelated lint failure, on a backend edge. */ async () => {
                expect(await rulesIn('frontend-extension/src/runtime.ts')).toEqual(['@nx/enforce-module-boundaries']);
            }
        );

        it(
            'F3 stops portable code using Node built-ins and globals',
            /** Verify both import and global restrictions where Nx does not classify built-ins as packages. */ async () => {
                expect((await rulesIn('shared-library/src/node.ts')).sort()).toEqual([
                    'no-restricted-globals',
                    'no-restricted-imports',
                    'no-restricted-imports',
                ]);
            }
        );

        it(
            'F4 bans server SDKs and Node platform layers in frontend code',
            /** Assert both server-only dependencies are rejected by project boundaries. */ async () => {
                expect(await rulesIn('frontend-extension/src/server-sdk.ts')).toEqual([
                    '@nx/enforce-module-boundaries',
                    '@nx/enforce-module-boundaries',
                ]);
            }
        );

        it(
            'F5 stops an extension importing an integration',
            /** Keep vendor integration wiring outside extension modules. */ async () => {
                expect(await rulesIn('frontend-extension/src/integration.ts')).toEqual([
                    '@nx/enforce-module-boundaries',
                ]);
            }
        );

        it(
            'F6 keeps contracts at the bottom of the graph',
            /** Reject a reverse dependency from core contracts into schema composition. */ async () => {
                expect(await rulesIn('core-library/src/schema.ts')).toEqual(['@nx/enforce-module-boundaries']);
            }
        );

        it(
            'F9 lets portable code import effect and nothing else',
            /** Detect an unapproved dependency edge from the portable library fixture. */ async () => {
                expect(await rulesIn('shared-library/src/cluster.ts')).toEqual(['@nx/enforce-module-boundaries']);
            }
        );
    }
);

describe(
    'module boundaries: package graph and runtime imports',
    { timeout: 60_000 },
    /**
     * Check graph direction, runtime built-ins and vendor telemetry against the real project graph.
     *
     * Real packages, so the check follows the actual graph: runtime -> schema -> contracts.
     */ () => {
        it(
            'F7 refuses any import that points back down the package graph',
            /**
             * Prove direct, transitive and type-only reverse edges produce explicit cycle diagnostics.
             *
             * Real tagged paths make these checks sensitive to the active graph rather than fixture-only rules.
             */ async () => {
                for (const [file, code] of [
                    [
                        'packages/schema/src/cycle.ts',
                        `import { x } from '@eventiva/runtime/host';\nexport const y = x;\n`,
                    ],
                    [
                        'packages/contracts/src/cycle.ts',
                        `import { x } from '@eventiva/schema/compose';\nexport const y = x;\n`,
                    ],
                    [
                        'packages/contracts/src/cycle-transitive.ts',
                        `import { x } from '@eventiva/runtime/host';\nexport const y = x;\n`,
                    ],
                    [
                        'packages/schema/src/cycle-type.ts',
                        `import type { ActionHost } from '@eventiva/runtime/host';\nexport type H = ActionHost;\n`,
                    ],
                ] as const) {
                    const messages = await rulesInText(file, code);
                    expect(messages).toEqual([
                        ['@nx/enforce-module-boundaries', expect.stringMatching(/^Circular dependency between/)],
                    ]);
                }
            }
        );

        it(
            'F11 keeps Node built-ins, drivers and platform layers out of the action runtime',
            /**
             * Require portable runtime restrictions for both built-ins and Node platform integration.
             *
             * Assert rule identities independently of reporting order so both enforcement layers remain necessary.
             */ async () => {
                const messages = await rulesInText(
                    'packages/runtime/src/platform.ts',
                    "import { readFileSync } from 'node:fs';\nimport { NodeRuntime } from '@effect/platform-node';\nexport const x = [readFileSync, NodeRuntime];\n"
                );
                expect(
                    messages
                        .map(
                            /**
                             * Compare enforcement identities rather than vendor diagnostic prose.
                             *
                             * @param diagnostic - One rule id and message pair.
                             * @returns The rule id.
                             */
                            (diagnostic) => diagnostic[0]
                        )
                        .sort()
                ).toEqual(['@nx/enforce-module-boundaries', 'no-restricted-imports']);
            }
        );

        it(
            'F15 keeps telemetry vendor SDKs and their adapters out of core, which still imports effect',
            /** Pin the name-based vendor rule for every import form, the graph allowlist for installed SDKs, and the integration-owned control (EVE-21). */ async () => {
                const vendor = 'eventiva/no-vendor-telemetry';
                /**
                 * Lint one probe at a real project path and keep only the rule identities, sorted.
                 *
                 * @param file - Workspace path the probe is linted as.
                 * @param code - Probe source text.
                 * @returns The sorted rule ids, independent of diagnostic wording and report order.
                 */
                const ruleIds = async (file: string, code: string) =>
                    (await rulesInText(file, code))
                        .map(
                            /**
                             * Compare enforcement identities rather than diagnostic prose.
                             *
                             * @param diagnostic - One rule id and message pair.
                             * @returns The rule id.
                             */
                            (diagnostic) => diagnostic[0]
                        )
                        .sort();
                /**
                 * Build a static named import probe.
                 *
                 * @param from - Module specifier the probe imports.
                 * @returns Probe source text.
                 */
                const named = (from: string) => `import { x } from '${from}';\nexport const y = x;\n`;
                for (const core of ['packages/contracts', 'packages/schema', 'packages/runtime']) {
                    const probe = `${core}/src/vendor-probe.ts`;
                    for (const code of [
                        named('@sentry/node'),
                        named('@sentry/opentelemetry'),
                        named('@sentry-internal/browser-utils'),
                        named('sentry-expo'),
                        "export { x } from '@sentry/node';\n",
                        "export const y = () => import('@sentry/node');\n",
                        "export type Y = typeof import('@sentry/node');\n",
                    ])
                        expect(await ruleIds(probe, code), code).toEqual([vendor]);
                    for (const from of ['@effect/opentelemetry', '@posthog/core', 'posthog-node', '@opentelemetry/api'])
                        expect(await ruleIds(probe, named(from))).toContain(vendor);
                    for (const from of ['posthog-node', '@opentelemetry/api'])
                        expect(await ruleIds(probe, named(from))).toContain('@nx/enforce-module-boundaries');
                    for (const from of [
                        '@eventiva/integrations.telemetry.server/otlp',
                        '@eventiva/integrations.posthog.server/telemetry',
                    ])
                        expect(await ruleIds(probe, named(from))).toContain('@nx/enforce-module-boundaries');
                    for (const from of ['effect', 'effect/Tracer'])
                        expect(await ruleIds(probe, named(from))).toEqual([]);
                    expect(await ruleIds(probe, named('./posthog-adapter'))).not.toContain(vendor);
                }
                for (const from of ['@opentelemetry/api', 'posthog-node', '@posthog/core'])
                    expect(
                        await ruleIds('packages/integrations/telemetry.server/src/vendor-probe.ts', named(from))
                    ).toEqual([]);
            }
        );
    }
);

describe(
    'module boundaries: action execution, client strings and barrels',
    { timeout: 60_000 },
    /** Check the executor gate, JSX strings and barrels with an accepted form beside each rejection. */ () => {
        it(
            'EVE-275 blocks direct .handler() and prepared.run calls in production source outside execution.ts while allowing unit tests',
            /** Verify single-path action execution lint enforcement across production files, wrappers and tests. */ async () => {
                /**
                 * Lint synthetic code as if it lived at `probe` and return reported rule ids.
                 *
                 * @param probe - Repository-relative path to simulate.
                 * @param code - Source text to lint.
                 * @returns Reported ESLint rule ids.
                 */
                const lintRuleIds = async (probe: string, code: string) => {
                    const [result] = await untypedEslint.lintText(code, { filePath: join(root, probe) });
                    return (result?.messages ?? []).map(
                        /**
                         * Extract ESLint rule id from a lint message.
                         *
                         * @param message - ESLint diagnostic message.
                         * @returns Rule id string or null.
                         */
                        (message) => message.ruleId
                    );
                };
                const directHandler =
                    'export const run = (impl: { handler: (x: number) => number }) => impl.handler(1);\n';
                const preparedRun = 'export const run = (prepared: { run: number }) => prepared.run;\n';
                const directRule = 'eventiva/no-direct-action-execution';
                for (const probe of [
                    'apps/server/src/direct-probe.ts',
                    'packages/runtime/src/direct-probe.ts',
                    'packages/integrations/sql/src/direct-probe.ts',
                ]) {
                    expect(await lintRuleIds(probe, directHandler)).toContain(directRule);
                    expect(await lintRuleIds(probe, preparedRun)).toContain(directRule);
                }
                expect(await lintRuleIds('packages/runtime/src/settings.ts', directHandler)).toContain(directRule);
                expect(await lintRuleIds('packages/runtime/src/settings.ts', preparedRun)).not.toContain(directRule);
                expect(await lintRuleIds('packages/runtime/src/execution.ts', preparedRun)).not.toContain(directRule);
                expect(await lintRuleIds('tests/runtime/src/direct-probe.spec.ts', directHandler)).not.toContain(
                    directRule
                );
                expect(await lintRuleIds('tests/runtime/src/direct-probe.spec.ts', preparedRun)).not.toContain(
                    directRule
                );
                expect(await lintRuleIds('apps/server/tests/direct-probe.spec.ts', preparedRun)).not.toContain(
                    directRule
                );
            }
        );

        it(
            'F10 refuses hard-coded strings in client JSX',
            /**
             * Keep visible client copy on the localization path.
             *
             * A client path activates the same JSX policy as production source.
             */ async () => {
                const [result] = await untypedEslint.lintText(
                    "import { Text } from 'react-native';\n\nexport const Bad = () => <Text>Hello</Text>;\n",
                    { filePath: join(root, 'apps/client/src/Bad.tsx') }
                );
                expect(
                    result?.messages.filter(isArchitectureDiagnostic).map(
                        /**
                         * Isolate the localization rule from message wording.
                         *
                         * @param message - One ESLint diagnostic.
                         * @returns Its rule id.
                         */
                        (message) => message.ruleId
                    )
                ).toEqual(['formatjs/no-literal-string-in-jsx']);
            }
        );

        it(
            'F8 refuses export * barrels in package sources',
            /**
             * Keep package APIs explicit rather than allowing wildcard export growth.
             *
             * Package source paths activate the wildcard-export restriction.
             */ async () => {
                const [result] = await untypedEslint.lintText("export * from './action.ts';\n", {
                    filePath: join(root, 'packages/contracts/src/barrel.ts'),
                });
                expect(
                    result?.messages.map(
                        /**
                         * Identify the wildcard restriction without binding to diagnostic text.
                         *
                         * @param message - One ESLint diagnostic.
                         * @returns Its rule id.
                         */
                        (message) => message.ruleId
                    )
                ).toEqual(['no-restricted-syntax']);
            }
        );
    }
);

describe(
    'module boundaries: React lifecycle and timers',
    { timeout: 60_000 },
    /** Route lifecycle work and timers to their owners while keeping real delays. */ () => {
        it(
            'routes React lifecycle work to bootstrap or event owners in every active scope',
            /**
             * Exercise import policy through ESLint, including aliases and alternate loading forms.
             *
             * An unrelated architecture diagnostic must not substitute for the corrective lifecycle restriction.
             */ async () => {
                const correction =
                    'Initialize app-owned services in bootstrap before rendering product content. Derive render state or update its owner from events; use named React imports, never useEffect.';
                for (const file of [
                    'apps/client/src/probe.ts',
                    'apps/server/src/probe.ts',
                    'packages/runtime/src/probe.ts',
                    'packages/ui-modules/src/probe.ts',
                    'tests/boundaries/src/probe.ts',
                ]) {
                    for (const code of [
                        "export { useEffect } from 'react';",
                        "import { useEffect as lifecycle } from 'react'; export { lifecycle };",
                        "import * as React from 'react'; export const lifecycle = React.useEffect;",
                        "import React from 'react'; export const lifecycle = React.useEffect;",
                    ]) {
                        const diagnostics = await rulesInText(file, code);
                        expect(
                            diagnostics.some(
                                /**
                                 * Require the corrective import rule even where other architecture rules also reject React.
                                 *
                                 * @param diagnostic - One rule id and message pair.
                                 * @returns Whether it is the import restriction with the lifecycle correction.
                                 */
                                (diagnostic) =>
                                    diagnostic[0] === 'no-restricted-imports' && diagnostic[1].endsWith(correction)
                            )
                        ).toBe(true);
                    }
                    for (const [code, expected] of [
                        ["export const react = import('react');", 'no-restricted-syntax'],
                        ["export const react = require('react');", 'no-restricted-modules'],
                    ]) {
                        const diagnostics = await rulesInText(file, code ?? '');
                        expect(
                            diagnostics.some(
                                /**
                                 * Alternate loading cannot recover the forbidden hook through a namespace.
                                 *
                                 * @param diagnostic - One rule id and message pair.
                                 * @returns Whether it is the expected rule with the lifecycle correction.
                                 */
                                (diagnostic) => diagnostic[0] === expected && diagnostic[1].endsWith(correction)
                            )
                        ).toBe(true);
                    }
                }
                expect(
                    await rulesInText(
                        'apps/client/src/probe.ts',
                        "export { useState, useSyncExternalStore, createElement } from 'react';"
                    )
                ).toEqual([]);
            }
        );

        it(
            'rejects zero-delay UI timers with a correction while preserving real delays and local methods',
            /**
             * Exercise actual frontend policies, lexical shadows and existing package restrictions together.
             *
             * Each input isolates the timer rule; an unrelated parse or empty-body error is not proof.
             */ async () => {
                for (const file of ['apps/client/src/timer-probe.ts', 'packages/ui-modules/src/timer-probe.ts']) {
                    for (const call of [
                        'setTimeout(done, 0)',
                        'setTimeout(done)',
                        'globalThis.setTimeout(done, 0)',
                        'window["setTimeout"](done, 0)',
                        'self.setTimeout(done, -0)',
                        'globalThis.setTimeout?.(done, +0)',
                    ]) {
                        expect(await rulesInText(file, `export const defer = (done: () => void) => ${call};`)).toEqual([
                            [
                                'eventiva/no-zero-delay-ui-timer',
                                'Do not defer UI state with a zero-delay timer. Keep state in one owner and update it from the event; use scoped Effect scheduling for genuine timed work.',
                            ],
                        ]);
                    }
                    for (const code of [
                        'export const defer = (done: () => void) => setTimeout(done, 20);',
                        'export const defer = (args: [() => void, number]) => setTimeout(...args);',
                        'export const update = (done: () => void) => done();',
                        'export const local = (setTimeout: (value: number, delay: number) => number) => setTimeout(1, 0);',
                        'export const local = (window: { setTimeout: (value: number, delay: number) => number }) => window.setTimeout(1, 0);',
                    ]) {
                        expect(await rulesInText(file, code)).toEqual([]);
                    }
                }
                expect(
                    await rulesInText('packages/ui-modules/src/barrel-probe.ts', "export * from './registry.ts';")
                ).toEqual([['no-restricted-syntax', 'No barrels: export each name explicitly.']]);
                expect(
                    await rulesInText(
                        'apps/server/src/timer-probe.ts',
                        'export const defer = (done: () => void) => setTimeout(done, 0);'
                    )
                ).toEqual([]);
            }
        );
    }
);

describe(
    'adapted Power of Ten: control flow, eval and directives',
    { timeout: 60_000 },
    /** Exercise R1, R8 and R10 on every linted file kind, each beside an accepted form. */ () => {
        it(
            'rejects labels, with, eval forms, throws in Effect callbacks and unused directives on every linted file kind',
            /** Exercise the adapted Power of Ten rules on production, test and tool paths, each beside an accepted form. */ async () => {
                const throwMessage =
                    'Do not throw inside a callback passed to Effect.sync: the throw becomes an untyped defect that no caller can handle as a failure. Return the failure as a value with Effect.fail, or Effect.die for a defect.';
                const impliedEval = "export const later = () => setTimeout('run()', 10);";
                const commentBan =
                    'Do not add inline or block comments. Delete tautologies and stale notes, fix hacky code instead of excusing it, move non-obvious decisions to docs/adr/, or document callable contracts in attached JSDoc (/** ... */). Run /delete-comment to process existing comments.';
                for (const file of [
                    'packages/contracts/src/p10-probe.ts',
                    'tests/storage/src/p10-probe.spec.ts',
                    'tools/dev/p10-probe.mjs',
                ]) {
                    for (const [code, expected] of [
                        [
                            'export const first = (rows) => { outer: for (const row of rows) { for (const cell of row) { if (cell > 0) break outer; } } return rows; };',
                            [
                                ['no-labels', 'Unexpected labeled statement.'],
                                ['no-labels', 'Unexpected label in break statement.'],
                            ],
                        ],
                        ['export const run = (code) => eval(code);', [['no-eval', '`eval` can be harmful.']]],
                        [
                            'export const make = (body) => new Function(body);',
                            [['no-new-func', 'The Function constructor is eval.']],
                        ],
                        [
                            "import { Effect } from 'effect';\nexport const parse = (text) => Effect.sync(() => { if (text === '') throw new Error('empty'); return text; });",
                            [['eventiva/no-throw-in-effect-callback', throwMessage]],
                        ],
                        [
                            "import { Effect } from 'effect';\nexport const parse = (text) => Effect.gen(function* () { yield* Effect.void; throw new Error(text); });",
                            [
                                [
                                    'eventiva/no-throw-in-effect-callback',
                                    throwMessage.replace('Effect.sync', 'Effect.gen'),
                                ],
                            ],
                        ],
                        [
                            '/* eslint-disable-next-line no-labels */\nexport const value = 1;',
                            [
                                ['eventiva/no-inline-comments', commentBan],
                                [null, "Unused eslint-disable directive (no problems were reported from 'no-labels')."],
                            ],
                        ],
                        [
                            "/* eslint no-labels: 'error' */\nexport const value = 1;",
                            [
                                [null, "Unused inline config ('no-labels' is already configured to 'error')."],
                                ['eventiva/no-inline-comments', commentBan],
                            ],
                        ],
                    ] as const) {
                        expect(await rulesInText(file, code)).toEqual(expected);
                    }
                    for (const code of [
                        'export const first = (rows) => rows.find((row) => row.some((cell) => cell > 0));',
                        'export const later = (run) => setTimeout(run, 10);',
                        "import { Effect } from 'effect';\nexport const parse = (text) => (text === '' ? Effect.fail(new Error('empty')) : Effect.succeed(text));",
                        "import { Effect } from 'effect';\nexport const stub = Effect.sync(() => (url) => { if (url === '') throw new Error('stub'); return url; });",
                        "export const port = { verify: () => { throw new Error('vendor'); } };",
                        "import { Effect } from 'effect';\nexport const parse = (text) => Effect.try({ try: () => JSON.parse(text), catch: () => 'invalid' });",
                    ]) {
                        expect(await rulesInText(file, code)).toEqual([]);
                    }
                }
                for (const file of ['tests/storage/src/p10-probe.spec.ts', 'tools/dev/p10-probe.mjs']) {
                    expect(await rulesInText(file, impliedEval)).toEqual([
                        ['no-implied-eval', 'Implied eval. Consider passing a function instead of a string.'],
                    ]);
                }
                expect(
                    (
                        await eslint.lintText(impliedEval, {
                            filePath: join(root, 'packages/contracts/src/invoice.ts'),
                        })
                    )[0]?.messages.map(
                        /**
                         * Keep each diagnostic's rule; the typed production preset carries the implied-eval check there.
                         *
                         * @param message - One ESLint diagnostic.
                         * @returns Its rule id.
                         */
                        (message) => message.ruleId
                    )
                ).toContain('@typescript-eslint/no-implied-eval');
                for (const file of ['tools/dev/p10-probe.cjs', 'tests/storage/src/p10-probe.spec.ts']) {
                    expect(
                        (await rulesInText(file, 'const point = { x: 1 };\nwith (point) { x; }\n')).filter(
                            /**
                             * Keep the with ban; a script-mode probe also meets the unused-expression rule.
                             *
                             * @param entry - One rule id and message pair.
                             * @returns Whether it is the with ban.
                             */
                            (entry) => entry[0] === 'no-with'
                        )
                    ).toEqual([['no-with', "Unexpected use of 'with' statement."]]);
                }
                expect(
                    await rulesInText(
                        'tests/telemetry/src/p10-probe.spec.ts',
                        'export const read = (run: () => void) => { try { run(); } catch {} };'
                    )
                ).toContainEqual([
                    'no-restricted-syntax',
                    'Do not swallow errors in an empty catch block. Handle the specific expected error code (for example ENOENT or EBADF) and rethrow all other errors.',
                ]);
            }
        );
    }
);

const recursionAdvice =
    'Recursion has no bound a tool can prove (Power of Ten R1). Rewrite it as a loop over an explicit stack or queue with a stated depth or size cap.';
const powerOfTenProbeFiles = [
    'packages/contracts/src/p10-probe.ts',
    'tests/storage/src/p10-probe.spec.ts',
    'tools/dev/p10-probe.mjs',
] as const;

/**
 * The finding one Power of Ten `no-restricted-syntax` entry reports.
 *
 * @param rule - The adapted rule number, such as `R2`.
 * @param message - The entry's message after its `Power of Ten Rn: ` prefix.
 * @returns The expected rule and message pairs for one finding.
 */
const restricted = (rule: string, message: string) => [['no-restricted-syntax', `Power of Ten ${rule}: ${message}`]];

/**
 * The finding the `eventiva/no-recursion` rule reports for one function.
 *
 * @param name - The function that refers to itself.
 * @returns The expected rule and message pairs for one finding.
 */
const selfRecursion = (name: string) => [['eventiva/no-recursion', `'${name}' refers to itself. ${recursionAdvice}`]];

/**
 * Build an exported arrow whose cyclomatic complexity is `count + 1`, one `if` per branch.
 *
 * @param count - The number of `if` statements.
 * @returns The source text.
 */
const branchingFunction = (count: number) =>
    `export const pick = (a) => { ${Array.from(
        { length: count },
        /**
         * Write one early-return branch.
         *
         * @param _ - Unused slot value.
         * @param index - The branch's position.
         * @returns One `if` statement.
         */
        (_, index) => `if (a === ${index}) return ${index};`
    ).join(' ')} return -1; };`;

/**
 * Build an exported arrow function spanning exactly `lines` lines, for the R4 length limits.
 *
 * @param lines - The number of lines the function occupies, from its header to its closing brace.
 * @returns The source text.
 */
const functionOfLines = (lines: number) =>
    [
        'export const sum = () => {',
        '    let total = 0;',
        ...Array.from(
            { length: lines - 4 },
            /**
             * Add one counted statement line.
             *
             * @param _ - Unused slot value.
             * @param index - The statement's position.
             * @returns One statement line.
             */
            (_, index) => `    total += ${index};`
        ),
        '    return total;',
        '};',
    ].join('\n');

/**
 * The finding `max-lines-per-function` reports for an arrow function.
 *
 * @param lines - The function's counted lines.
 * @param max - The limit that applies to the file.
 * @returns The expected rule and message pairs for one finding.
 */
const tooLong = (lines: number, max: number) => [
    ['max-lines-per-function', `Arrow function has too many lines (${lines}). Maximum allowed is ${max}.`],
];

/**
 * Whether a resolved rule entry would let its findings through CI as warnings.
 *
 * @param entry - A rule name and its resolved severity or `[severity, ...options]` entry.
 * @returns Whether the severity is `1` or `'warn'`.
 */
const isWarning = (entry: [string, unknown]) => {
    const setting = entry[1];
    const severity = Array.isArray(setting) ? setting[0] : setting;
    return severity === 1 || severity === 'warn';
};

describe(
    'adapted Power of Ten: recursion, loops, size, scope and calls',
    { timeout: 60_000 },
    /** Exercise R1, R2, R4, R6, R8 and R9 on production, test and tool paths, each beside an accepted form. */ () => {
        it(
            'rejects recursion, unbounded loops, oversized functions, shared state, computed imports and runtime-key calls',
            /** Each probe breaks one rule; the accepted forms prove the rules do not reject ordinary bounded code. */ async () => {
                const rejected = [
                    ['export const walk = (node) => (node.next ? walk(node.next) : node);', selfRecursion('walk')],
                    ['export const tick = () => { setTimeout(tick, 10); };', selfRecursion('tick')],
                    [
                        "import { Effect } from 'effect';\nexport const loop = Effect.suspend(() => loop);",
                        selfRecursion('loop'),
                    ],
                    ['export class Tree { size() { return this.size(); } }', selfRecursion('size')],
                    [
                        'const even = (n) => (n === 0 ? true : odd(n - 1));\nconst odd = (n) => (n === 0 ? false : even(n - 1));\nexport { even, odd };',
                        [
                            [
                                'eventiva/no-recursion',
                                `'even' is part of a recursion cycle with 'odd'. ${recursionAdvice}`,
                            ],
                            [
                                'eventiva/no-recursion',
                                `'odd' is part of a recursion cycle with 'even'. ${recursionAdvice}`,
                            ],
                        ],
                    ],
                    [
                        'export const spin = (step) => { do { step(); } while (step()); };',
                        restricted(
                            'R2',
                            'a do-while loop has no bound a tool can prove. Use a for loop over a finite collection or with a stated maximum count.'
                        ),
                    ],
                    [
                        'export const spin = (step) => { for (;;) { if (step()) return; } };',
                        restricted(
                            'R2',
                            'for (;;) never ends by itself. State the maximum iteration count in the loop condition.'
                        ),
                    ],
                    [
                        'export const spin = (step) => { while (true) { if (step()) return; } };',
                        [['no-constant-condition', 'Unexpected constant condition.']],
                    ],
                    [
                        branchingFunction(10),
                        [['complexity', 'Arrow function has a complexity of 11. Maximum allowed is 10.']],
                    ],
                    [
                        'export const deep = (a) => { if (a) { if (a.b) { if (a.b.c) { if (a.b.c.d) { if (a.b.c.d.e) { return 1; } } } } } return 0; };',
                        [['max-depth', 'Blocks are nested too deeply (5). Maximum allowed is 4.']],
                    ],
                    [
                        'export const five = (a, b, c, d, e) => [a, b, c, d, e];',
                        [['max-params', 'Arrow function has too many parameters (5). Maximum allowed is 4.']],
                    ],
                    [
                        'export const nest = (f) => f(() => f(() => f(() => f(() => f(() => 1)))));',
                        [['max-nested-callbacks', 'Too many nested callbacks (5). Maximum allowed is 4.']],
                    ],
                    [
                        'let counter = 0;\nexport const next = () => { counter += 1; return counter; };',
                        restricted(
                            'R6',
                            'module-level let is shared mutable state. Keep the value in the function, service or Ref that owns it.'
                        ),
                    ],
                    [
                        'const value = 1;\nexport const read = (value) => value + 1;\nexport const base = value;',
                        [
                            [
                                '@typescript-eslint/no-shadow',
                                "'value' is already declared in the upper scope on line 1 column 7.",
                            ],
                        ],
                    ],
                    [
                        'export const load = (name) => import(name);',
                        restricted(
                            'R8',
                            'a computed import() hides which module runs. Import a fixed specifier, or choose between fixed imports.'
                        ),
                    ],
                    [
                        'export const load = (name) => import(`./${name}.mjs`);',
                        restricted(
                            'R8',
                            'a computed import() hides which module runs. Import a fixed specifier, or choose between fixed imports.'
                        ),
                    ],
                    [
                        'export const call = (api, name) => api[name]();',
                        restricted(
                            'R9',
                            'calling through a runtime key hides which function runs. Call the function by name, or switch over a closed set of keys.'
                        ),
                    ],
                    [
                        'export const bump = (n) => { n += 1; return n; };',
                        [['no-param-reassign', "Assignment to function parameter 'n'."]],
                    ],
                ] as const;
                const accepted = [
                    'export const count = (root) => { const stack = [root]; let seen = 0; for (let node = stack.pop(); node !== undefined && seen < 1000; node = stack.pop()) { seen += 1; stack.push(...node.children); } return seen; };',
                    "export const watch = (child) => { const exited = () => { child.off('exit', exited); }; child.once('exit', exited); };",
                    'export const wait = (done) => { const timer = setTimeout(() => { clearTimeout(timer); done(); }, 10); return timer; };',
                    'export const spin = (step) => { for (let index = 0; index < 10; index += 1) { if (step()) return; } };',
                    branchingFunction(9),
                    'export const nest = (f) => f(() => f(() => f(() => f(() => 1))));',
                    'export const next = () => { let counter = 0; counter += 1; return counter; };',
                    "export const load = () => import('effect');\nexport const again = () => import(`effect`);",
                    'export const call = (api) => api.run();',
                ];
                for (const file of powerOfTenProbeFiles) {
                    for (const [code, expected] of rejected)
                        expect(await rulesInText(file, code), code).toEqual(expected);
                    for (const code of accepted) expect(await rulesInText(file, code), code).toEqual([]);
                }
            }
        );
    }
);

describe(
    'adapted Power of Ten: function length and zero warnings',
    { timeout: 60_000 },
    /** Pin both R4 length limits at their edges, the R10 non-null assertion, and that no configured rule is a warning. */ () => {
        it(
            'limits functions to 60 lines and test files to 150',
            /** Each limit accepts a function at the limit and rejects one a line over it. */ async () => {
                for (const file of ['packages/contracts/src/p10-probe.ts', 'tools/dev/p10-probe.mjs']) {
                    expect(await rulesInText(file, functionOfLines(60))).toEqual([]);
                    expect(await rulesInText(file, functionOfLines(61))).toEqual(tooLong(61, 60));
                }
                expect(await rulesInText('tests/storage/src/p10-probe.spec.ts', functionOfLines(150))).toEqual([]);
                expect(await rulesInText('tests/storage/src/p10-probe.spec.ts', functionOfLines(151))).toEqual(
                    tooLong(151, 150)
                );
            }
        );

        it(
            'fails on non-null assertions and on any rule left at warning severity',
            /** R10: a warning would pass CI, so the escalation must leave none, and a non-null assertion is an error. */ async () => {
                for (const file of ['packages/contracts/src/p10-probe.ts', 'tests/storage/src/p10-probe.spec.ts']) {
                    expect(await rulesInText(file, 'export const first = (rows: number[]) => rows[0]!;')).toEqual([
                        ['@typescript-eslint/no-non-null-assertion', 'Forbidden non-null assertion.'],
                    ]);
                    expect(await rulesInText(file, 'export const first = (rows: number[]) => rows[0] ?? 0;')).toEqual(
                        []
                    );
                }
                expect(
                    escalateWarnings([{ rules: { a: 'warn', b: ['warn', { max: 1 }], c: 1, d: 'off', e: ['error'] } }])
                ).toEqual([{ rules: { a: 'error', b: ['error', { max: 1 }], c: 'error', d: 'off', e: ['error'] } }]);
                for (const file of [...powerOfTenProbeFiles, 'apps/client/src/p10-probe.tsx', 'eslint.config.mjs']) {
                    const config = await eslint.calculateConfigForFile(join(root, file));
                    expect(Object.entries(config?.rules ?? {}).filter(isWarning), file).toEqual([]);
                }
            }
        );
    }
);

describe(
    'module boundaries: clocks and JSDoc contracts',
    { timeout: 60_000 },
    /** Keep fixture time on the TestClock timeline and hold adopted files to the JSDoc contract. */ () => {
        it(
            'rejects wall-clock reads in TestClock files while keeping the Effect Clock, explicit instants and other files',
            /** Exercise the real configuration on test paths, pairing each rejected read with a nearby legitimate time read. */ async () => {
                /**
                 * Spell the exact corrective diagnostic for one wall-clock read form.
                 *
                 * @param read - The wall-clock expression the rule names.
                 * @returns The full message the rule must report.
                 */
                const correction = (read: string) =>
                    `This file drives time with TestClock, but ${read} reads the wall clock, which keeps moving while TestClock.adjust moves only test time. Read the time from the clock the code under test reads (yield* Clock.currentTimeMillis for the Effect Clock) so fixture deadlines and the code under test share one timeline.`;
                for (const file of ['tests/storage/src/clock-probe.spec.ts', 'apps/server/tests/clock-probe.spec.ts']) {
                    for (const [code, read] of [
                        [
                            "import { Effect, TestClock } from 'effect';\nexport const deadline = Effect.as(TestClock.adjust('2 seconds'), Date.now() + 1000);\n",
                            'Date.now()',
                        ],
                        [
                            "import { Effect, TestClock } from 'effect';\nexport const deadline = Effect.as(TestClock.adjust('2 seconds'), new Date().getTime() + 1000);\n",
                            'new Date()',
                        ],
                        [
                            "import { Effect, TestClock as Fake } from 'effect';\nexport const deadline = Effect.as(Fake.adjust(1), Date['now']() + 1000);\n",
                            'Date.now()',
                        ],
                    ] as const) {
                        expect(await rulesInText(file, code)).toEqual([
                            ['eventiva/no-wall-clock-with-test-clock', correction(read)],
                        ]);
                    }
                    for (const code of [
                        "import { Clock, Effect, TestClock } from 'effect';\nexport const deadline = Effect.zipRight(TestClock.adjust('2 seconds'), Effect.map(Clock.currentTimeMillis, (now) => now + 1000));\n",
                        "import { Effect } from 'effect';\nexport const deadline = Effect.sync(() => Date.now() + 1000);\n",
                        "import { Effect, TestClock } from 'effect';\nexport const start = Effect.zipRight(TestClock.setTime(new Date(0)), TestClock.adjust(1));\n",
                        "import type { TestClock } from 'effect';\nexport type Probe = TestClock.TestClock;\nexport const deadline = () => Date.now() + 1000;\n",
                        "import { TestClock } from 'effect';\nexport const local = (Date: { now: () => number }) => TestClock.adjust(Date.now());\n",
                    ]) {
                        expect(await rulesInText(file, code)).toEqual([]);
                    }
                }
            }
        );

        it(
            'holds adopted packages to the JSDoc contract and refuses banned tags',
            /** Exercise the jsdoc rule set through ESLint on an adopted package path, with a passing control. */ async () => {
                const filePath = join(root, 'packages/integrations/formatjs/src/jsdoc-probe.ts');
                /**
                 * Build a fully documented export carrying the given extra tag lines.
                 *
                 * @param tags - Extra JSDoc tag lines to insert.
                 * @returns The probe source text.
                 */
                const documented = (tags: string) =>
                    [
                        '/**',
                        ' * Read one catalogue entry for the caller.',
                        ' *',
                        ' * @since 0.0.1',
                        tags,
                        ' * @param key - The catalogue key to read.',
                        ' * @returns The entry text, or the key itself when the entry is missing.',
                        ' * @example',
                        " * entry('shell.title');",
                        ' */',
                        'export const entry = (key: string): string => key;',
                        '',
                    ].join('\n');
                /**
                 * Lint an adopted source or example and keep each rule with its message.
                 *
                 * @param code - The probe source text.
                 * @param path - The adopted source or documentation example whose rules apply.
                 * @returns Each diagnostic's rule id and message.
                 */
                const lint = async (code: string, path = filePath) =>
                    (await untypedEslint.lintText(code, { filePath: path }))[0]?.messages.map(
                        /**
                         * Keep the rule and its corrective message, not positions.
                         *
                         * @param message - One ESLint diagnostic.
                         * @returns Its rule id and message.
                         */
                        (message) => ({
                            rule: message.ruleId,
                            message: message.message,
                        })
                    ) ?? [];
                expect(
                    await lint(
                        documented(
                            ' * @access inventory.catalogue.read\n * @fails {CatalogueMissing} When the catalogue is not loaded.'
                        )
                    )
                ).toEqual([]);
                for (const path of [filePath, join(root, 'ai-docs/src/18_resources/01_resource.ts')]) {
                    const example = documented(' * @comment A key role in the catalogue.');
                    expect(await lint(example, path)).toEqual([]);
                    expect(await lint(example.replace('@comment', '@commment'), path)).toContainEqual(
                        expect.objectContaining({ rule: 'jsdoc/check-tag-names' })
                    );
                }
                for (const [tag, correction] of [
                    [' * @throws {Error} Never.', /@fails/],
                    [' * @exception {Error} Never.', /@fails/],
                    [' * @author Someone', /Git records/],
                    [' * @license MIT', /file header/],
                    [' * @version 1.0.0', /@since/],
                    [' * @access admin', /resource or action permission/],
                    [' * @access public', /resource or action permission/],
                ] as const) {
                    const messages = await lint(documented(tag));
                    expect(
                        messages.some(
                            /**
                             * Require the corrective diagnostic from the tag ban, not just any failure.
                             *
                             * @param entry - One rule id and message pair.
                             * @returns Whether it is the tag ban with the expected correction.
                             */
                            (entry) => entry.rule === 'jsdoc/no-restricted-syntax' && correction.test(entry.message)
                        )
                    ).toBe(true);
                }
                expect(
                    await lint('/** Read one entry. */\nexport const entry = (key: string): string => key;\n')
                ).toEqual(
                    expect.arrayContaining([
                        expect.objectContaining({ rule: 'jsdoc/require-param' }),
                        expect.objectContaining({ rule: 'jsdoc/require-returns' }),
                        expect.objectContaining({ rule: 'jsdoc/require-example' }),
                        expect.objectContaining({
                            message: 'Record when this export arrived with @since <package version>.',
                        }),
                    ])
                );
            }
        );
    }
);

describe(
    'module boundaries: typed lint scope',
    { timeout: 60_000 },
    /** Pin where type-aware lint runs. */ () => {
        it(
            'enforces promise checks across source, tests and tools',
            /** Check both refused and handled promises using real workspace paths. */ async () => {
                const floatingPromise = 'export const run = (): void => { Promise.resolve(1); };\n';
                /**
                 * Lint synthetic code against an existing workspace path with the real production ESLint configuration.
                 *
                 * @param file - Existing workspace file path determining ESLint scope and projectService resolution.
                 * @param code - Source text to evaluate.
                 * @returns Non-JSDoc rule ids emitted by ESLint.
                 */
                const typedRuleIds = async (file: string, code: string) => {
                    const [result] = await eslint.lintText(code, { filePath: join(root, file) });
                    return (result?.messages ?? []).filter(isArchitectureDiagnostic).map(
                        /**
                         * Retain rule identifiers for assertions without coupling to wording.
                         *
                         * @param message - One ESLint diagnostic.
                         * @returns Its rule id.
                         */
                        (message) => message.ruleId
                    );
                };
                expect(await typedRuleIds('packages/contracts/src/action.ts', floatingPromise)).toContain(
                    '@typescript-eslint/no-floating-promises'
                );
                expect(await typedRuleIds('apps/server/src/main.ts', floatingPromise)).toContain(
                    '@typescript-eslint/no-floating-promises'
                );
                expect(await typedRuleIds('packages/runtime/src/telemetry.ts', floatingPromise)).toContain(
                    '@typescript-eslint/no-floating-promises'
                );
                for (const file of [
                    'apps/client/src/bootstrap.spec.ts',
                    'tests/runtime/src/execution.spec.ts',
                    'tools/lint/eventiva/plugin.mjs',
                ]) {
                    expect(await typedRuleIds(file, 'Promise.resolve(1);')).toContain(
                        '@typescript-eslint/no-floating-promises'
                    );
                    expect(await typedRuleIds(file, 'await Promise.resolve(1);')).toEqual([]);
                    expect(await typedRuleIds(file, 'await 1;')).toContain('@typescript-eslint/await-thenable');
                    expect(await typedRuleIds(file, 'if (Promise.resolve(false)) console.log(1);')).toContain(
                        '@typescript-eslint/no-misused-promises'
                    );
                }
            }
        );
    }
);

const syncedMarker = 'Synced from Resnovas/.github';

/**
 * Everything the coverage cases need from the real config, git index and Nx project graph.
 */
interface LintCoverage {
    /** Every tracked JavaScript or TypeScript file. */
    readonly tracked: ReadonlyArray<string>;
    /** The tracked files the root flat config does not ignore, so some `eslint` run must check them. */
    readonly lintable: ReadonlySet<string>;
    /** One corrective diagnostic per lintable file that is not linted by exactly its owner's lint target. */
    readonly misrouted: ReadonlyArray<string>;
    /** The projects whose lint targets reach each lintable file. */
    readonly lintedBy: ReadonlyMap<string, ReadonlyArray<string>>;
}

/**
 * Pair every tracked source with the Nx lint targets that reach it, using inferred and explicit targets alike.
 * A target reaches a file when the file sits at or below a path its `eslint` command names, resolved from its `cwd`.
 *
 * @returns The tracked and lintable sources, which targets lint each one, and every file not linted by exactly its owner.
 */
const measureLintCoverage = async (): Promise<LintCoverage> => {
    const graph = await createProjectGraphAsync({ exitOnError: false });
    const projects = Object.values(graph.nodes);
    const targets = projects.flatMap(
        /**
         * Read the ESLint inputs of one project's lint target, failing on a lint command that is not a plain `eslint` run.
         *
         * @param project - One node of the real project graph.
         * @returns The project's name with the workspace-relative paths its lint command passes to ESLint, or nothing without a lint target.
         */
        (project) => {
            const options: { readonly cwd?: unknown; readonly command?: unknown } =
                project.data.targets?.['lint']?.options ?? {};
            if (typeof options.command !== 'string') return [];
            const [binary, ...args] = options.command.split(/\s+/);
            expect(binary, `${project.name}'s lint target must run eslint on explicit paths`).toBe('eslint');
            const cwd = typeof options.cwd === 'string' ? options.cwd : project.data.root;
            return [
                {
                    name: project.name,
                    paths: args
                        .filter(
                            /**
                             * Keep file and directory operands; flags select formatting, not coverage.
                             *
                             * @param arg - One command-line argument after `eslint`.
                             * @returns Whether it names a path.
                             */
                            (arg) => !arg.startsWith('-')
                        )
                        .map(
                            /**
                             * Resolve an operand against the target's working directory.
                             *
                             * @param arg - One path operand.
                             * @returns The operand as a workspace-relative path, `.` for the workspace itself.
                             */
                            (arg) => normalize(join(cwd, arg))
                        ),
                },
            ];
        }
    );
    const tracked = execFileSync('git', ['ls-files', '-z'], {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
    })
        .split('\0')
        .filter(
            /**
             * Keep the source extensions the flat config lints.
             *
             * @param file - One tracked path.
             * @returns Whether it is a JavaScript or TypeScript file.
             */
            (file) => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file)
        );
    const rootConfig = new ESLint({ cwd: root, overrideConfigFile: join(root, 'eslint.config.mjs') });
    const lintable = new Set<string>();
    for (const file of tracked) if (!(await rootConfig.isPathIgnored(join(root, file)))) lintable.add(file);
    const lintedBy = new Map<string, ReadonlyArray<string>>();
    const misrouted: Array<string> = [];
    for (const file of lintable) {
        const linters = targets
            .filter(
                /**
                 * Decide whether one target's command reaches the file.
                 *
                 * @param target - One discovered lint target.
                 * @returns Whether any of its paths is the file or one of its directories.
                 */
                (target) =>
                    target.paths.some(
                        /**
                         * Compare whole path segments, so `tools` never reaches `tools-old`.
                         *
                         * @param path - One workspace-relative path operand.
                         * @returns Whether it contains the file.
                         */
                        (path) => path === '.' || file === path || file.startsWith(`${path}/`)
                    )
            )
            .map(
                /**
                 * Name the project whose target reaches the file.
                 *
                 * @param target - One reaching lint target.
                 * @returns Its project name.
                 */
                (target) => target.name
            );
        const owner = projects
            .filter(
                /**
                 * Keep the projects whose root contains the file; Nx assigns it to the deepest one.
                 *
                 * @param project - One node of the real project graph.
                 * @returns Whether the file lies below its root.
                 */
                (project) => project.data.root === '.' || file.startsWith(`${project.data.root}/`)
            )
            .sort(
                /**
                 * Order containing projects from the deepest root outwards.
                 *
                 * @param a - One containing project.
                 * @param b - Another containing project.
                 * @returns A negative number when `a` has the deeper root.
                 */
                (a, b) => b.data.root.length - a.data.root.length
            )[0]?.name;
        lintedBy.set(file, linters);
        if (linters.length !== 1 || linters[0] !== owner)
            misrouted.push(
                `${file} is owned by ${owner ?? 'no project'} but linted by ${linters.join(', ') || 'no target'}. Lint it from exactly its owner's target; root-owned paths belong in the root project's lint command in package.json.`
            );
    }
    return { tracked, lintable, misrouted, lintedBy };
};

const coverageMemo: { measured?: Promise<LintCoverage> } = {};
/**
 * Share one graph and ignore scan between the coverage cases; each takes several seconds.
 *
 * @returns The memoized coverage measurement.
 */
const lintCoverage = () => (coverageMemo.measured ??= measureLintCoverage());

describe(
    'lint coverage',
    { timeout: 120_000 },
    /** Prove the real config's files reach exactly one Nx lint target, so `nx run-many -t lint` enforces what the config adopts. */ () => {
        const discovered = new ESLint({ cwd: root });

        it(
            'lints every first-party source from exactly the lint target of the project that owns it',
            /** The root project's target covers root tooling without re-linting files other projects own. */ async () => {
                const { lintable, misrouted, lintedBy } = await lintCoverage();
                expect(misrouted).toEqual([]);
                for (const file of ['eslint.config.mjs', 'vitest.shared.ts', 'tools/comments/policy.mjs'])
                    expect(lintedBy.get(file)).toEqual(['@eventiva/eventiva']);
                expect(lintable.has('tests/boundaries/src/boundaries.spec.ts')).toBe(true);
                expect(lintedBy.get('tests/boundaries/src/boundaries.spec.ts')).toEqual(['@eventiva/boundaries-tests']);
            }
        );

        it(
            'adopts the JSDoc contract only where a lint target runs it',
            /** A glob that reaches no linted file, or a file ignored for any reason but the house sync, adopts nothing. */ async () => {
                const { tracked, lintable, lintedBy } = await lintCoverage();
                const synced = new Set(houseSyncedSources('tools'));
                for (const glob of jsdocAdoptedFiles) {
                    const matches = tracked.filter(
                        /**
                         * Expand the adopted glob over the git index, as ESLint matches it against workspace paths.
                         *
                         * @param file - One tracked source.
                         * @returns Whether the glob selects it.
                         */
                        (file) => matchesGlob(file, glob)
                    );
                    const adopted = matches.filter(
                        /**
                         * Keep the files the config actually checks.
                         *
                         * @param file - One selected source.
                         * @returns Whether the root config lints it.
                         */
                        (file) => lintable.has(file)
                    );
                    expect(adopted.length, `${glob} must select at least one linted file`).toBeGreaterThan(0);
                    expect(
                        matches.filter(
                            /**
                             * Find selected files the config skips for a reason other than house ownership.
                             *
                             * @param file - One selected source.
                             * @returns Whether it is ignored without being house-synced.
                             */
                            (file) => !lintable.has(file) && !synced.has(file)
                        ),
                        `${glob} selects ignored files`
                    ).toEqual([]);
                    expect(
                        adopted.filter(
                            /**
                             * Find adopted files that no single lint target checks.
                             *
                             * @param file - One adopted source.
                             * @returns Whether its target count differs from one.
                             */
                            (file) => lintedBy.get(file)?.length !== 1
                        ),
                        `${glob} adopts files no lint target checks`
                    ).toEqual([]);
                }
            }
        );

        it(
            'reports a missing contract on an Eventiva-owned root tool',
            /** The root target's files get the same contract as package sources, with a passing control. */ async () => {
                const filePath = join(root, 'tools/verification/affected.mjs');
                expect(await discovered.isPathIgnored(filePath)).toBe(false);
                /**
                 * Lint source as a root tool and keep each rule with its message.
                 *
                 * @param code - The probe source text.
                 * @returns Each diagnostic's rule id and message.
                 */
                const lint = async (code: string) =>
                    (await discovered.lintText(code, { filePath }))[0]?.messages.map(
                        /**
                         * Keep the rule and its corrective message, not positions.
                         *
                         * @param message - One ESLint diagnostic.
                         * @returns Its rule id and message.
                         */
                        (message) => ({ rule: message.ruleId, message: message.message })
                    ) ?? [];
                const contract = [
                    '/**',
                    ' * Name one verification stage for its report line.',
                    ' *',
                    ' * @since 0.0.1',
                    ' * @param {string} name - The command the stage runs.',
                    ' * @returns {string} The same command, unchanged.',
                    ' * @example',
                    " * stage('verify:static');",
                    ' */',
                    'export const stage = (name) => name;',
                    '',
                ].join('\n');
                expect(await lint(contract)).toEqual([]);
                expect(await lint('export const stage = (name) => name;\n')).toEqual(
                    expect.arrayContaining([expect.objectContaining({ rule: 'jsdoc/require-jsdoc' })])
                );
                expect(await lint(contract.replace(' * @since 0.0.1\n', ''))).toEqual([
                    {
                        rule: 'jsdoc/no-restricted-syntax',
                        message: 'Record when this export arrived with @since <package version>.',
                    },
                ]);
            }
        );

        it(
            'leaves only files whose opening lines carry the house sync marker to Resnovas/.github',
            /** The marker in a header excludes a file; the same text later in an Eventiva file does not. */ async () => {
                const dir = 'tests/boundaries/test-output/house-synced';
                rmSync(join(root, dir), { recursive: true, force: true });
                mkdirSync(join(root, dir, 'nested'), { recursive: true });
                writeFileSync(
                    join(root, dir, 'nested/header.mjs'),
                    `// ${syncedMarker} templates/tools/header.mjs. Edit it there.\nexport const header = 1;\n`
                );
                writeFileSync(
                    join(root, dir, 'line-12.ts'),
                    `${'export {};\n'.repeat(11)}export const marker = '${syncedMarker}';\n`
                );
                writeFileSync(
                    join(root, dir, 'line-13.mjs'),
                    `${'export {};\n'.repeat(12)}export const marker = '${syncedMarker}';\n`
                );
                writeFileSync(join(root, dir, 'notes.md'), `${syncedMarker}\n`);
                expect(houseSyncedSources(dir)).toEqual([`${dir}/line-12.ts`, `${dir}/nested/header.mjs`]);

                const synced = 'tools/test-process/process.mjs';
                expect(readFileSync(join(root, synced), 'utf8').split('\n', 1)[0]).toContain(syncedMarker);
                expect(await discovered.isPathIgnored(join(root, synced))).toBe(true);
                const owned = 'tools/comments/policy.mjs';
                const text = readFileSync(join(root, owned), 'utf8');
                expect(text.indexOf(syncedMarker)).toBeGreaterThan(text.split('\n', 12).join('\n').length);
                expect(await discovered.isPathIgnored(join(root, owned))).toBe(false);
                expect(houseSyncedSources('tools')).toEqual(expect.arrayContaining([synced]));
                expect(houseSyncedSources('tools')).not.toContain(owned);
            }
        );
    }
);

const maxWalkDepth = 32;

/**
 * Enumerate source and manifests while excluding generated bundles, compiler output and installed dependencies. The
 * walk keeps an explicit stack and refuses a tree deeper than `maxWalkDepth`, so its work is bounded (Power of Ten R1).
 *
 * Outputs can contain manifests and imports that are not owned package source.
 *
 * @param dir - The directory to walk.
 * @returns Every owned file path below it.
 */
const filesUnder = (dir: string): ReadonlyArray<string> => {
    const files: string[] = [];
    const pending = [{ path: dir, depth: 0 }];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
        if (next.depth > maxWalkDepth) throw new Error(`${next.path} is deeper than ${maxWalkDepth} directories`);
        for (const entry of readdirSync(next.path, { withFileTypes: true })) {
            if (['node_modules', 'dist', 'test-output', '.expo', 'out-tsc'].includes(entry.name)) continue;
            const path = join(next.path, entry.name);
            if (entry.isDirectory()) pending.push({ path, depth: next.depth + 1 });
            else files.push(path);
        }
    }
    return files.sort();
};

describe(
    'package hygiene',
    /**
     * Verify portable package exports and historical-source isolation without importing the archive.
     *
     * Per-manifest checks are vacuous if discovery misses a package, so pin the discovered package set too.
     */ () => {
        const manifests = filesUnder(join(root, 'packages')).filter(
            /**
             * Select owned package manifests, not arbitrary source JSON.
             *
             * @param file - One owned file path.
             * @returns Whether it is a package manifest.
             */
            (file) => file.endsWith('/package.json')
        );

        it(
            'finds every library package',
            /** Pin enumeration coverage so a missing package cannot silently escape the per-manifest assertions. */ () => {
                expect(
                    manifests
                        .map(
                            /**
                             * Normalize manifest directories for stable repository-relative expectations.
                             *
                             * @param file - One manifest path.
                             * @returns Its package directory relative to the repository root.
                             */
                            (file) => relative(root, dirname(file))
                        )
                        .sort()
                ).toEqual([
                    'packages/contracts',
                    'packages/integrations/formatjs',
                    'packages/integrations/http-client',
                    'packages/integrations/oidc',
                    'packages/integrations/openfeature-client',
                    'packages/integrations/openfeature-server',
                    'packages/integrations/posthog-client',
                    'packages/integrations/posthog-server',
                    'packages/integrations/sql',
                    'packages/integrations/telemetry.server',
                    'packages/integrations/trust.server',
                    'packages/runtime',
                    'packages/schema',
                    'packages/ui-modules',
                ]);
            }
        );

        it.each(
            manifests.map(
                /**
                 * Name each hygiene case with its owning package while retaining its absolute read path.
                 *
                 * @param file - One manifest path.
                 * @returns The case name and the manifest path.
                 */
                (file) => [relative(root, dirname(file)), file]
            )
        )(
            '%s is an ESM package of explicit subpaths with no side effects',
            /**
             * Require ESM explicit source subpaths and peer-only Effect ownership for every discovered package.
             *
             * One shared copy of effect: a peer wherever the sources use it, never a direct dependency.
             *
             * @param _name - The case name; unused.
             * @param file - The manifest path.
             */
            (_name, file) => {
                const manifest = JSON.parse(readFileSync(file, 'utf8'));
                expect(manifest.type).toBe('module');
                expect(manifest.sideEffects).toBe(false);
                expect(manifest.main).toBeUndefined();
                expect(Object.keys(manifest.exports)).not.toContain('.');
                for (const [subpath, target] of Object.entries(manifest.exports)) {
                    if (subpath === './package.json') continue;
                    expect(target).toMatchObject({ '@eventiva/source': expect.stringMatching(/^\.\/src\/.+\.tsx?$/) });
                }
                const usesEffect = filesUnder(join(dirname(file), 'src')).some(
                    /**
                     * Infer whether this package needs the shared Effect peer from its authored imports.
                     *
                     * @param source - One source file of the package.
                     * @returns Whether it imports `effect`.
                     */
                    (source) => /from 'effect'/.test(readFileSync(source, 'utf8'))
                );
                expect(manifest.peerDependencies?.effect).toEqual(usesEffect ? 'catalog:' : undefined);
                expect(manifest.dependencies?.effect).toBeUndefined();
            }
        );

        it(
            'uses exactly the lowercase top-level archive path on case-sensitive and case-insensitive filesystems',
            /**
             * Check stored directory spelling rather than filesystem-dependent lookup behavior.
             *
             * Directory entries expose the stored spelling even when path lookup ignores case.
             */ () => {
                expect(
                    readdirSync(root).filter(
                        /**
                         * Select archive-name case variants without changing the stored spelling.
                         *
                         * @param name - One top-level entry name.
                         * @returns Whether it spells `examples` in any case.
                         */
                        (name) => name.toLowerCase() === 'examples'
                    )
                ).toEqual(['examples']);
            }
        );

        it(
            'keeps the historical snapshots out of every production import',
            /**
             * Reject archive references throughout active application and package source.
             *
             * Archived source may legitimately retain historical imports; only active roots define this boundary.
             */ () => {
                const sources = ['apps', 'packages'].flatMap(
                    /**
                     * Enumerate active source roots only; historical fixtures are not production.
                     *
                     * @param top - One active top-level directory.
                     * @returns Every owned file below it.
                     */
                    (top) => filesUnder(join(root, top))
                );
                const offenders = sources.filter(
                    /**
                     * Scan import-bearing text case-insensitively so either archive spelling remains forbidden.
                     *
                     * @param file - One active source file.
                     * @returns Whether it is source that references the archive.
                     */
                    (file) => /\.(ts|tsx|js|mjs|json)$/.test(file) && /examples\//i.test(readFileSync(file, 'utf8'))
                );
                expect(offenders).toEqual([]);
            }
        );
    }
);

/**
 * Find the manifest Node would load for a dependency, walking up from the manifest that names it.
 *
 * Portability beyond lint: bundle every portable subpath for the browser, as Metro and the web export do, and compile
 * the bundle with React Native's own Hermes compiler.
 * Node's lookup, by hand: some packages do not export their package.json.
 *
 * @param name - The package to resolve.
 * @param from - The manifest that depends on it.
 * @returns The real path of the dependency's manifest.
 */
const manifestOf = (name: string, from: string) => {
    let dir = dirname(realpathSync(from));
    while (!existsSync(join(dir, 'node_modules', name, 'package.json'))) {
        if (dirname(dir) === dir) throw new Error(`cannot find ${name} from ${from}`);
        dir = dirname(dir);
    }
    return realpathSync(join(dir, 'node_modules', name, 'package.json'));
};

describe(
    'portable bundle',
    { timeout: 120_000 },
    /**
     * Verify browser dependency closure, tree shaking and native bytecode compatibility using real bundler/compiler
     * output.
     *
     * One public-entry inventory prevents new exports escaping closure, tree-shaking or Hermes checks independently.
     */ () => {
        const out = join(root, 'tests/boundaries/test-output/bundle');
        const portable = ['contracts', 'schema'].flatMap(
            /**
             * Discover all public portable subpaths so newly exported modules enter the portability checks.
             *
             * Manifest exports, not source filenames, define the portable consumer surface under test.
             *
             * @param name - One portable package directory name.
             * @returns The package's public subpath specifiers.
             */
            (name) => {
                const { exports } = JSON.parse(readFileSync(join(root, 'packages', name, 'package.json'), 'utf8'));
                return Object.keys(exports)
                    .filter(
                        /**
                         * Exclude manifest metadata from executable bundle entries.
                         *
                         * @param subpath - One export key.
                         * @returns Whether it is an executable entry.
                         */
                        (subpath) => subpath !== './package.json'
                    )
                    .map(
                        /**
                         * Resolve explicit export keys to consumer-visible package specifiers.
                         *
                         * @param subpath - One executable export key.
                         * @returns The package specifier a consumer imports.
                         */
                        (subpath) => `@eventiva/${name}/${subpath.slice(2)}`
                    );
            }
        );

        /**
         * Bundle retained imports under browser/source conditions and report both requested and included modules for distinct boundary assertions.
         *
         * Exporting every namespace prevents unused-import elimination from making the portability control vacuous.
         *
         * @param name - The bundle's file name.
         * @param imports - The package specifiers to import and retain.
         * @returns The bundle file, the requested and included modules, and the emitted code.
         */
        const bundle = async (name: string, imports: ReadonlyArray<string>) => {
            mkdirSync(out, { recursive: true });
            const entry = join(out, `${name}.ts`);
            writeFileSync(
                entry,
                imports
                    .map(
                        /**
                         * Assign deterministic namespace names to retain each requested subpath.
                         *
                         * @param from - One package specifier.
                         * @param index - Its position.
                         * @returns The namespace import statement.
                         */
                        (from, index) => `import * as m${index} from '${from}';`
                    )
                    .join('\n') +
                    `\nexport const all = [${imports
                        .map(
                            /**
                             * Retain the corresponding namespaces in bundle output.
                             *
                             * @param _ - The specifier; unused.
                             * @param index - Its position.
                             * @returns The namespace binding name.
                             */
                            (_, index) => `m${index}`
                        )
                        .join(', ')}];\n`
            );
            const modules = new Set<string>();
            const requested = new Set<string>();
            const result = await build({
                configFile: false,
                logLevel: 'silent',
                root: join(root, 'tests/boundaries'),
                resolve: { conditions: ['@eventiva/source', 'browser', 'module', 'import', 'default'] },
                plugins: [
                    {
                        name: 'record-modules',
                        /**
                         * Observe attempted imports without overriding normal bundler resolution.
                         *
                         * @param source - The import specifier the bundler is resolving.
                         * @returns Null, so normal resolution continues.
                         */
                        resolveId(source) {
                            requested.add(source);
                            return null;
                        },
                        /**
                         * Track included modules separately from attempted imports and normalize their paths.
                         *
                         * @param info - The bundler's parsed module information.
                         */
                        moduleParsed(info) {
                            modules.add(relative(root, info.id));
                        },
                    },
                ],
                build: {
                    write: false,
                    minify: false,
                    target: 'es2019',
                    lib: { entry, formats: ['iife'], name: 'Portable' },
                },
            });
            const [first] = Array.isArray(result) ? result : [result];
            const chunk = first !== undefined && 'output' in first ? first.output[0] : undefined;
            const file = join(out, `${name}.js`);
            writeFileSync(file, chunk?.code ?? '');
            return { modules: [...modules], requested: [...requested], code: chunk?.code ?? '', file };
        };

        it(
            'F12 contains only the portable packages and effect, with no Node import',
            /**
             * Bound the real browser bundle to portable source, Effect's dependency closure and compiler helpers.
             *
             * effect and everything it depends on; nothing else from node_modules.
             * Control for F13: the full bundle does carry these service keys.
             */ async () => {
                const { modules, requested, code } = await bundle('portable', portable);
                expect(portable).toEqual(
                    expect.arrayContaining(['@eventiva/contracts/caller', '@eventiva/schema/compose'])
                );
                const closure = new Set<string>();
                const queue = [{ name: 'effect', from: join(root, 'packages/contracts/package.json') }];
                for (let index = 0; index < queue.length; index += 1) {
                    const { name, from } = queue[index] ?? { name: '', from: '' };
                    if (closure.has(name)) continue;
                    closure.add(name);
                    const manifest = manifestOf(name, from);
                    const { dependencies = {} } = JSON.parse(readFileSync(manifest, 'utf8'));
                    for (const dependency of Object.keys(dependencies))
                        queue.push({ name: dependency, from: manifest });
                }
                expect([...closure]).toEqual(expect.arrayContaining(['effect', 'fast-check']));
                /**
                 * Accept only portable source, generated entry/helpers and packages reachable from Effect.
                 *
                 * Transpilation helpers the bundler itself injects for class fields.
                 *
                 * @param id - One included module path.
                 * @returns Whether the bundle may contain it.
                 */
                const allowed = (id: string) =>
                    /^packages\/(contracts|schema)\/src\//.test(id) ||
                    id.startsWith('tests/boundaries/test-output/bundle/') ||
                    id.includes('@oxc-project+runtime@') ||
                    [...closure].some(
                        /**
                         * Match pnpm's encoded package directory without admitting arbitrary installed modules.
                         *
                         * @param name - One package in Effect's closure.
                         * @returns Whether the module lives in that package's pnpm directory.
                         */
                        (name) => id.startsWith(`node_modules/.pnpm/${name.replace('/', '+')}@`)
                    );
                expect(
                    modules.filter(
                        /**
                         * Identify included modules outside the permitted closure.
                         *
                         * @param id - One included module path.
                         * @returns Whether it is not allowed.
                         */
                        (id) => !allowed(id)
                    )
                ).toEqual([]);
                const node = new Set(
                    builtinModules.flatMap(
                        /**
                         * Cover both spellings of each Node built-in.
                         *
                         * @param name - One Node built-in module name.
                         * @returns The bare and `node:` spellings.
                         */
                        (name) => [name, `node:${name}`]
                    )
                );
                expect(
                    requested.filter(
                        /**
                         * Detect even attempted Node imports that bundling might otherwise externalize.
                         *
                         * @param source - One requested import.
                         * @returns Whether it is a Node built-in.
                         */
                        (source) => node.has(source)
                    )
                ).toEqual([]);
                expect(code).toContain('@eventiva/contracts/Authorizer');
                expect(code).toContain('@eventiva/contracts/Flags');
            }
        );

        it(
            'F13 drops every subpath an importer does not use',
            /**
             * Contrast the full-bundle control with an ids-only import to prove subpath isolation.
             *
             * Service-key absence supplements module inclusion checks with observable emitted-code evidence.
             */ async () => {
                const { modules, code } = await bundle('ids-only', ['@eventiva/contracts/ids']);
                expect(
                    modules.filter(
                        /**
                         * Restrict this assertion to authored workspace modules, not transitive dependencies.
                         *
                         * @param id - One included module path.
                         * @returns Whether it is workspace package source.
                         */
                        (id) => id.startsWith('packages/')
                    )
                ).toEqual(['packages/contracts/src/ids.ts']);
                expect(code).not.toContain('@eventiva/contracts/Authorizer');
                expect(code).not.toContain('@eventiva/contracts/Flags');
            }
        );

        it(
            'F14 compiles to Hermes bytecode with the compiler React Native ships',
            /**
             * Validate portable output with the installed native compiler, not merely a browser transpiler.
             *
             * Hermes bytecode files start with this magic number.
             */ async () => {
                const { file } = await bundle('hermes', portable);
                const fromClient = createRequire(join(root, 'apps/client/package.json'));
                const fromNative = createRequire(fromClient.resolve('react-native/package.json'));
                const compiler = dirname(fromNative.resolve('hermes-compiler/package.json'));
                const platform = { linux: 'linux64-bin', darwin: 'osx-bin', win32: 'win64-bin' }[
                    process.platform as string
                ];
                expect(platform).toBeDefined();
                const hermesc = join(
                    compiler,
                    'hermesc',
                    platform ?? '',
                    process.platform === 'win32' ? 'hermesc.exe' : 'hermesc'
                );
                const bytecode = file.replace(/\.js$/, '.hbc');
                execFileSync(hermesc, ['-emit-binary', '-out', bytecode, file], { stdio: 'pipe' });
                expect(existsSync(bytecode)).toBe(true);
                expect(readFileSync(bytecode).readBigUInt64LE(0)).toBe(0x1f1903c103bc1fc6n);
            }
        );
    }
);

it(
    'ignores local editor and build trees without hiding adjacent source',
    /** Check the real ESLint file selection at root and nested project level. */ async () => {
        const selection = new ESLint({ cwd: root });
        for (const folder of [
            '.nx',
            '.amp',
            '.claude',
            '.agents',
            '.codex',
            '.cursor',
            '.opencode',
            '.run',
            '.vscode',
            '.zed',
            'dist',
            'node_modules',
        ]) {
            expect(await selection.isPathIgnored(folder + '/cache.mjs'), folder).toBe(true);
            expect(await selection.isPathIgnored('apps/client/' + folder + '/cache.mjs'), folder).toBe(true);
        }
        expect(await selection.isPathIgnored('apps/client/src/bootstrap.spec.ts')).toBe(false);
    }
);
