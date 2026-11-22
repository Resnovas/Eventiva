/**
 * @file tests/integrations/openfeature-client/src/flags.spec.ts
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

import { Flags } from '@eventiva/contracts/flags';
import { layer, staticValues } from '@eventiva/integrations.openfeature.client/flags';
import { PostHogClientProvider } from '@eventiva/integrations.posthog.client/flags';
import { describe, expect, it } from '@effect/vitest';
import { ErrorCode, OpenFeature, type Provider } from '@openfeature/web-sdk';
import { Effect, Layer, Logger } from 'effect';
import { vi } from 'vitest';

/**
 * Build a portable flag fixture with an explicit caller-selected fallback.
 *
 * @param key - Flag identifier evaluated against the client provider stack.
 * @param safeDefault - Fallback boolean returned when no provider resolves the flag.
 * @returns Portable flag definition with test metadata and the requested fallback.
 */
const flag = (key: string, safeDefault: boolean) => ({ key, description: 'Test.', owner: 'test', safeDefault });

// What PostHog has cached on the device.
const cached: Record<string, boolean | string> = { 'a.baseline': true, 'a.remote': 'variant-b' };
const postHog = new PostHogClientProvider({
    /**
     * Expose only the device's cached values, leaving unknown flags absent.
     *
     * @param key - Flag key looked up in the local device cache fixture.
     * @returns Cached boolean or variant string when present, or undefined for unknown keys.
     */
    getFeatureFlag: (key) => cached[key],
    /**
     * Supply an inert subscription because this fixture never refreshes its cache.
     *
     * @returns No-op unsubscribe callback for the static cache fixture.
     */
    onFeatureFlags:
        () =>
        /**
         * No listener was installed, so disposal has nothing to release.
         *
         * @returns Undefined to satisfy the subscription cleanup signature.
         */
        () =>
            undefined,
});

describe('OpenFeature client flags', /** Register browser flag fallback, precedence and lifecycle regressions. */ () => {
    it.effect(
        'keeps vendor secrets out of public startup diagnostics and preserves defaults',
        /**
         * Inject a canary-bearing initialization rejection and inspect sanitized diagnostics.
         *
         * @returns Effect verifying safe-default evaluation, redacted startup logs, and spy cleanup.
         */
        () => {
            // Capture the logger at layer acquisition, where provider startup errors are converted to safe defaults.
            const secret = 'flag-client-secret-canary';
            const messages: string[] = [];
            const bind = vi
                .spyOn(OpenFeature, 'setProviderAndWait')
                .mockRejectedValueOnce(Object.assign(new Error(secret), { secret }));
            return Effect.gen(
                /** Verify failed startup still serves the declared safe default. */ function* () {
                    expect(yield* (yield* Flags).evaluate(flag('a.secret', true))).toMatchObject({
                        value: true,
                        fallback: true,
                    });
                }
            ).pipe(
                Effect.provide(
                    layer([], { domain: 'client-secret' }).pipe(
                        Layer.provideMerge(
                            Logger.replace(
                                Logger.defaultLogger,
                                Logger.make(
                                    /**
                                     * Retain public log payloads for canary and raw-cause checks.
                                     *
                                     * @param root0 - Structured Effect log entry emitted during provider startup.
                                     * @param root0.message - Public log payload serialized for canary and cause assertions.
                                     * @returns Updated count of captured diagnostic entries.
                                     */
                                    ({ message }) => messages.push(JSON.stringify(message))
                                )
                            )
                        )
                    )
                ),
                Effect.tap(
                    /**
                     * Inspect acquisition diagnostics after the fallback assertion succeeds.
                     *
                     * @returns Synchronous Effect asserting bounded startup metadata and secret redaction.
                     */
                    () =>
                        Effect.sync(
                            /** Require bounded error metadata without vendor exception contents. */ () => {
                                // A public error tag alone cannot prove redaction of the serialized private message or raw cause.
                                const diagnostics = messages.join('\n');
                                expect(diagnostics).toContain('FlagProviderError');
                                expect(diagnostics).toContain('initialize');
                                expect(diagnostics).not.toContain(secret);
                                expect(diagnostics).not.toContain('cause');
                            }
                        )
                ),
                Effect.ensuring(
                    Effect.sync(
                        /**
                         * Restore the global provider binder even if an assertion fails.
                         *
                         * @returns Undefined after restoring the spied OpenFeature.setProviderAndWait method.
                         */
                        () => bind.mockRestore()
                    )
                )
            );
        }
    );

    it.effect(
        'combines the Git baseline and PostHog in precedence order',
        /**
         * Provide competing baseline and cached remote values in reverse priority order.
         *
         * @returns Effect verifying source precedence, remote variants, and unknown-key fallback.
         */
        () =>
            Effect.gen(
                /** Verify baseline priority, remote variants and unknown-key fallback independently. */ function* () {
                    const flags = yield* Flags;
                    // The baseline outranks remote rollout, so its false wins over PostHog's true.
                    expect((yield* flags.evaluate(flag('a.baseline', true))).value).toBe(false);
                    // Only PostHog knows this one; a served variant means on.
                    expect(yield* flags.evaluate(flag('a.remote', false))).toMatchObject({
                        value: true,
                        fallback: false,
                    });
                    // Nobody knows this one, offline or not.
                    expect(yield* flags.evaluate(flag('a.unknown', true))).toMatchObject({
                        value: true,
                        fallback: true,
                    });
                }
            ).pipe(
                Effect.provide(
                    layer(
                        [
                            { source: 'remote', provider: postHog },
                            { source: 'git-baseline', provider: staticValues({ 'a.baseline': false }) },
                        ],
                        { domain: 'client-precedence', context: { targetingKey: 'device-1' } }
                    )
                )
            )
    );

    // OpenFeature keeps a provider that failed to start bound (its ERROR state is
    // recoverable), so it still answers for the flags it knows and the rest fall back.
    it.effect(
        'answers with safe defaults when a provider fails to start',
        /**
         * Bind a recoverably failed provider that also returns an evaluation error.
         *
         * @returns Effect verifying erroneous provider resolutions cannot override the safe default.
         */
        () => {
            // An inverted value makes accidentally trusting an error resolution visible instead of matching the fallback.
            const failing: Provider = {
                metadata: { name: 'failing' },
                runsOn: 'client',
                /**
                 * Simulate failed remote initialization without performing network IO.
                 *
                 * @returns Rejected promise modeling an offline provider startup error.
                 */
                initialize: () => Promise.reject(new Error('no network')),
                /**
                 * Return an erroneous opposite value to expose unsafe fallback handling.
                 *
                 * @param _key - Requested flag key ignored by this failing fixture.
                 * @param value - Caller-supplied default boolean inverted in the error payload.
                 * @returns Error resolution carrying the negated default and FLAG_NOT_FOUND code.
                 */
                resolveBooleanEvaluation: (_key, value) => ({
                    value: !value,
                    reason: 'ERROR',
                    errorCode: ErrorCode.FLAG_NOT_FOUND,
                }),
                /**
                 * Preserve string defaults for the unused provider capability.
                 *
                 * @param _key - Requested flag key ignored by this stub capability.
                 * @param value - Caller-supplied fallback string echoed unchanged.
                 * @returns Evaluation details containing the unmodified string default.
                 */
                resolveStringEvaluation: (_key, value) => ({ value }),
                /**
                 * Preserve numeric defaults for the unused provider capability.
                 *
                 * @param _key - Requested flag key ignored by this stub capability.
                 * @param value - Caller-supplied fallback number echoed unchanged.
                 * @returns Evaluation details containing the unmodified numeric default.
                 */
                resolveNumberEvaluation: (_key, value) => ({ value }),
                /**
                 * Preserve object defaults for the unused provider capability.
                 *
                 * @param _key - Requested flag key ignored by this stub capability.
                 * @param value - Caller-supplied fallback object echoed unchanged.
                 * @returns Evaluation details containing the unmodified object default.
                 */
                resolveObjectEvaluation: (_key, value) => ({ value }),
            };
            return Effect.gen(
                /** Verify an error resolution cannot override the declared false default. */ function* () {
                    // The provider's erroneous true answer opposes the safe default, making error-value leakage observable.
                    const flags = yield* Flags;
                    expect(yield* flags.evaluate(flag('a.flag', false))).toMatchObject({
                        value: false,
                        fallback: true,
                    });
                }
            ).pipe(Effect.provide(layer([{ source: 'remote', provider: failing }], { domain: 'client-start' })));
        }
    );

    it.effect(
        'reports UNKNOWN when a provider gives no reason',
        /**
         * Bind a successful but reasonless provider to exercise reason normalization.
         *
         * @returns Effect verifying missing reason metadata normalizes to UNKNOWN.
         */
        () => {
            // Absence of reason metadata must not turn a successful value into an evaluation failure.
            const terse: Provider = {
                metadata: { name: 'terse' },
                runsOn: 'client',
                /**
                 * Supply a successful boolean resolution with deliberately absent reason metadata.
                 *
                 * @returns Evaluation details resolving true without a reason field.
                 */
                resolveBooleanEvaluation: () => ({ value: true }),
                /**
                 * Preserve string defaults without adding reason metadata.
                 *
                 * @param _key - Requested flag key ignored by this stub capability.
                 * @param value - Caller-supplied fallback string echoed unchanged.
                 * @returns Evaluation details containing the unmodified string default.
                 */
                resolveStringEvaluation: (_key, value) => ({ value }),
                /**
                 * Preserve numeric defaults without adding reason metadata.
                 *
                 * @param _key - Requested flag key ignored by this stub capability.
                 * @param value - Caller-supplied fallback number echoed unchanged.
                 * @returns Evaluation details containing the unmodified numeric default.
                 */
                resolveNumberEvaluation: (_key, value) => ({ value }),
                /**
                 * Preserve object defaults without adding reason metadata.
                 *
                 * @param _key - Requested flag key ignored by this stub capability.
                 * @param value - Caller-supplied fallback object echoed unchanged.
                 * @returns Evaluation details containing the unmodified object default.
                 */
                resolveObjectEvaluation: (_key, value) => ({ value }),
            };
            return Effect.gen(
                /** Verify missing reason metadata becomes UNKNOWN without discarding the resolved value. */ function* () {
                    expect(yield* (yield* Flags).evaluate(flag('a.flag', false))).toMatchObject({
                        value: true,
                        reason: 'UNKNOWN',
                    });
                }
            ).pipe(Effect.provide(layer([{ source: 'remote', provider: terse }], { domain: 'client-terse' })));
        }
    );

    it.effect(
        'unbinds its providers when the layer closes',
        /**
         * Exercise a domain before and after its provider scope ends.
         *
         * @returns Effect verifying closing the layer unbinds its OpenFeature domain provider.
         */
        () =>
            Effect.gen(
                /** Verify disposed domain access falls back rather than retaining its static provider. */ function* () {
                    // Exit the inner scope before consulting the SDK directly so the second read tests finalization.
                    yield* Effect.scoped(
                        Effect.gen(
                            /** Establish that the live provider overrides the false fallback before disposal. */ function* () {
                                expect((yield* (yield* Flags).evaluate(flag('a.on', false))).value).toBe(true);
                            }
                        ).pipe(
                            Effect.provide(
                                layer([{ source: 'git-baseline', provider: staticValues({ 'a.on': true }) }], {
                                    domain: 'client-close',
                                })
                            )
                        )
                    );
                    expect(OpenFeature.getClient('client-close').getBooleanValue('a.on', false)).toBe(false);
                }
            )
    );
});
