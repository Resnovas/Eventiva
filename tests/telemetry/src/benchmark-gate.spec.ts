/**
 * @file tests/telemetry/src/benchmark-gate.spec.ts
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

import { describe, expect, it } from '@effect/vitest';
import { qualify } from '../benchmark/check.mjs';

describe(
    'telemetry release gate',
    /** Exercise the gate's median rule with scripted trials instead of a timed workload. */ () => {
        it(
            'rejects a median of exactly three in either composition without rounding or discarding a mode',
            /** A ratio of exactly 3x fails, 2.99999x passes, and both modes always run all five trials. */ async () => {
                for (const failingMode of [false, true, null]) {
                    const counts = [0, 0];
                    /**
                     * Script five trials per mode whose sorted median is the third value, so only that value decides the gate.
                     *
                     * @param testTimer - Which timer composition the gate is sampling.
                     * @returns A complete paired row whose observed p50 is the scripted multiple of the native p50.
                     */
                    const benchmark = (testTimer: boolean) => {
                        const slot = Number(testTimer);
                        const index = counts[slot] ?? 0;
                        counts[slot] = index + 1;
                        const multiple = index === 0 ? 1 : index === 1 ? 7 : testTimer === failingMode ? 3 : 2.99999;
                        const native = { n: 7200, p50us: 10, p95us: 12, meanUs: 11 };
                        return {
                            testTimer,
                            total: 688800,
                            result: {
                                native,
                                observed: {
                                    ...native,
                                    p50us: 10 * multiple,
                                    p95us: 12 * multiple,
                                    meanUs: 11 * multiple,
                                },
                            },
                        };
                    };
                    const result = qualify(benchmark);
                    if (failingMode === null) await expect(result).resolves.toBeUndefined();
                    else await expect(result).rejects.toThrow(/strictly below 3x/);
                    expect(counts).toEqual([5, 5]);
                }
            }
        );
    }
);
