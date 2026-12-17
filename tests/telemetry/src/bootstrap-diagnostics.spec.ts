/**
 * @file tests/telemetry/src/bootstrap-diagnostics.spec.ts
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

import { describe, expect } from '@effect/vitest';
import { Effect } from 'effect';
import { childTests, runChild as probe } from './child-process.ts';

const preload = './tests/telemetry/fixtures/bootstrap-diagnostics.mjs';
const childTest = childTests();

/**
 * Remove only generated timestamps and trace identities when comparing two independent server runs.
 *
 * @param output - Captured stdout from one server run.
 * @returns The output with timestamps and trace or span identifiers replaced by fixed placeholders.
 */
const stableOutput = (output: string) =>
    output.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<timestamp>').replace(/\b(?:trace|span)=[a-f0-9]+/g, '<correlation>');

/**
 * Check a failed bootstrap releases its scopes in order: main use, services, telemetry, the logged failure, bootstrap
 * use and finally the root.
 *
 * @param journal - The observed child's fd3 phase journal.
 */
const expectFailureReleaseOrder = (journal: string) => {
    expect(journal).toContain('main-use-exit:failure');
    expect(journal.indexOf('main-use-exit:failure')).toBeLessThan(journal.indexOf('main-services-released:failure'));
    expect(journal.indexOf('main-services-released:failure')).toBeLessThan(
        journal.indexOf('main-telemetry-released:failure')
    );
    expect(journal.indexOf('main-telemetry-released:failure')).toBeLessThan(
        journal.indexOf('bootstrap-failure-logged')
    );
    expect(journal.indexOf('bootstrap-failure-logged')).toBeLessThan(journal.indexOf('bootstrap-use-exit:failure'));
    expect(journal.indexOf('bootstrap-use-exit:failure')).toBeLessThan(journal.indexOf('root-exit:failure'));
};

/**
 * Compare observed and unobserved execution without relaxing existing server assertions.
 *
 * @param environment - Server settings shared by the original and the observed run.
 * @returns The scenario that runs the server with and without the observer and compares them.
 */
const compareObservedServer = (environment: Readonly<Record<string, string>>) =>
    Effect.gen(
        /**
         * Keep the observer's side channel independent from stdout, stderr and process results.
         *
         * Independent executions require timestamp/ID normalization, not relaxed business-output assertions.
         * Observer parity needs an uninstrumented control, not an untimed child.
         */ function* () {
            const original = yield* probe(['apps/server/src/main.ts'], environment, false);
            const observed = yield* probe(['--import', preload, 'apps/server/src/main.ts'], environment);
            expect(original.error).toBeUndefined();
            expect(observed.error).toBeUndefined();
            expect(observed.status).toBe(original.status);
            expect(observed.signal).toBe(original.signal);
            expect(observed.stderr).toBe(original.stderr);
            expect(stableOutput(observed.stdout)).toBe(stableOutput(original.stdout));
            expect(original.output[3]).toBeUndefined();
            for (const result of [original, observed])
                expect(result.timings).toEqual(
                    expect.arrayContaining([
                        expect.objectContaining({ phase: 'spawn-request' }),
                        expect.objectContaining({ phase: 'spawned' }),
                        expect.objectContaining({ phase: 'exit' }),
                        expect.objectContaining({ phase: 'close' }),
                    ])
                );
            const journal = observed.output[3];
            expect(typeof journal).toBe('string');
            if (typeof journal !== 'string') return;
            expect(Buffer.byteLength(journal)).toBeLessThanOrEqual(4096);
            expect(journal).toContain('child-start');
            expect(journal).toContain('entry-source-loaded');
            expect(journal).toContain('root-start');
            expect(journal).toContain(`root-exit:${observed.status === 0 ? 'success' : 'failure'}`);
            expect(journal).toContain(`process-exit-${observed.status === 0 ? 'success' : 'failure'}`);
            expect(journal).not.toMatch(/SECRET|BAD_JSON|Cause|Error|\/home|file:/);
            if (observed.status === 1) expectFailureReleaseOrder(journal);
        }
    );

describe(
    'bootstrap diagnostic observer',
    /**
     * Exercise real descriptors and process termination, not mocked lifecycle callbacks.
     *
     * These real children distinguish normal drain, diagnostic noninterference and forced termination; none implies the
     * others.
     *
     * @agent-optimization reviewed=2026-11-20; result=best-found; evidence=docs/core-qualification/telemetry-timeouts.md#function-optimization-review
     */ () => {
        childTest(
            'exits a failed bootstrap while native workers await main-thread garbage collection',
            [10000],
            /**
             * Exercise the actual composition and Node teardown under a controlled native allocation stressor.
             *
             * @returns The scenario that runs the pressured child and checks its failed exit.
             */
            () =>
                Effect.gen(
                    /**
                     * Keep the same ten-second process deadline and safe failure contract as ordinary bootstrap tests.
                     *
                     * Finite native pressure exercises teardown while preserving the ordinary failed-bootstrap
                     * deadline.
                     */ function* () {
                        const result = yield* probe(
                            [
                                '--v8-pool-size=4',
                                '--max-old-space-size=512',
                                '--stress-concurrent-allocation',
                                '--import',
                                preload,
                                '--import',
                                './tests/telemetry/fixtures/bootstrap-exit-pressure.mjs',
                                'apps/server/src/main.ts',
                            ],
                            { EVENTIVA_CLUSTER_PROFILE: 'SECRET_BAD_JSON' }
                        );
                        expect(result.error).toBeUndefined();
                        expect(result.status).toBe(1);
                        expect(result.signal).toBeNull();
                        expect(result.stdout).toContain('bootstrap.failure');
                        expect(result.stdout).not.toContain('SECRET_BAD_JSON');
                        expect(result.stderr).toBe('');
                        expect(result.output[3]).toContain('root-exit:failure');
                        expect(result.output[3]).toContain('process-before-exit');
                        expect(result.output[3]).toContain('process-exit-failure');
                    }
                ),
            15000
        );

        for (const environment of [
            {},
            { telemetry_enabled: 'false' },
            { EVENTIVA_CLUSTER_PROFILE: 'SECRET_BAD_JSON' },
            { telemetry_enabled: 'false', EVENTIVA_CLUSTER_PROFILE: 'SECRET_BAD_JSON' },
        ]) {
            childTest(
                `preserves server output and exit with settings ${Object.keys(environment).join(',') || 'default'}`,
                [2300, 2300],
                /**
                 * Run the observed-versus-unobserved comparison for this environment.
                 *
                 * @returns The comparison scenario.
                 */
                () => compareObservedServer(environment)
            );
        }

        childTest(
            'ignores missing descriptors and malformed or repeated phase payloads',
            [1000, 1000],
            /**
             * Diagnostic failure cannot change a child's successful business result.
             *
             * @returns The scenario that floods the subscriber with and without a journal descriptor.
             */
            () =>
                Effect.gen(
                    /**
                     * Flood the actual subscriber with untrusted values and keep one closed phase.
                     *
                     * Repeated valid phases accompany hostile payloads, exposing both reflection leaks and unbounded
                     * journals.
                     * A deliberately missing fd3 must still retain the outer process lifetime.
                     */ function* () {
                        const script = `import { channel } from 'node:diagnostics_channel';
                const lifecycle = channel('eventiva.bootstrap.lifecycle');
                for (let i = 0; i < 10000; i++) {
                    lifecycle.publish({ secret: 'SECRET_CANARY' });
                    lifecycle.publish('SECRET_CANARY'.repeat(1000));
                    lifecycle.publish('root-start\\n');
                    lifecycle.publish('root-start');
                }
                process.stdout.write('business-result');`;
                        for (const descriptor of [true, false]) {
                            const result = yield* probe(
                                ['--import', preload, '--input-type=module', '--eval', script],
                                {},
                                descriptor
                            );
                            expect(result.error).toBeUndefined();
                            expect(result.status).toBe(0);
                            expect(result.stdout).toBe('business-result');
                            expect(result.stderr).toBe('');
                            expect(result.timings).toEqual(
                                expect.arrayContaining([
                                    expect.objectContaining({ phase: 'spawn-request' }),
                                    expect.objectContaining({ phase: 'spawned' }),
                                    expect.objectContaining({ phase: 'exit' }),
                                    expect.objectContaining({ phase: 'close' }),
                                ])
                            );
                            if (descriptor) {
                                const journal = result.output[3] ?? '';
                                expect(Buffer.byteLength(journal)).toBeLessThanOrEqual(4096);
                                expect(journal.match(/root-start/g)).toHaveLength(1);
                                expect(journal).not.toMatch(/SECRET|secret/);
                                expect(journal).toContain('process-before-exit');
                                expect(journal).toContain('process-exit-success');
                            }
                        }
                    }
                )
        );

        childTest(
            'retains the last phase when the actual ten-second timeout sends SIGTERM',
            [10000],
            /**
             * A deliberately stuck control must retain evidence without catching or changing SIGTERM.
             *
             * @returns The scenario that runs a stuck child until the timeout terminates it.
             */
            () =>
                Effect.gen(
                    /**
                     * Use a synthetic keepalive, not a modified production bootstrap, to prove timeout capture.
                     *
                     * A deliberate live timer separates preserved last-phase evidence from successful process
                     * completion.
                     */ function* () {
                        const result = yield* probe([
                            '--import',
                            preload,
                            '--input-type=module',
                            '--eval',
                            `
                import { channel } from 'node:diagnostics_channel';
                channel('eventiva.bootstrap.lifecycle').publish('bootstrap-failure-logged');
                process.stdout.write('bootstrap.failure');
                setInterval(() => {}, 1000);
            `,
                        ]);
                        expect(result.error).toMatchObject({ code: 'ETIMEDOUT' });
                        expect(result.status).toBeNull();
                        expect(result.signal).toBe('SIGTERM');
                        expect(result.stdout).toBe('bootstrap.failure');
                        expect(result.stderr).toBe('');
                        expect(result.output[3]).toContain('child-start');
                        expect(result.output[3]).toContain('bootstrap-failure-logged');
                        expect(result.output[3]).not.toMatch(/root-exit|process-exit/);
                    }
                ),
            15000
        );
    }
);
