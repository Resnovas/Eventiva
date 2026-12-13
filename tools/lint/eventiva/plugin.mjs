/**
 * @file tools/lint/eventiva/plugin.mjs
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

import { noInlineCommentsRule } from '../../comments/no-inline-comments.mjs';
import { noDirectActionExecution } from './rules/no-direct-action-execution.mjs';
import { noRecursion } from './rules/no-recursion.mjs';
import { noThrowInEffectCallback } from './rules/no-throw-in-effect-callback.mjs';
import { noVendorTelemetry } from './rules/no-vendor-telemetry.mjs';
import { noWallClockWithTestClock } from './rules/no-wall-clock-with-test-clock.mjs';
import { noZeroDelayUiTimer } from './rules/no-zero-delay-ui-timer.mjs';

/**
 * The local `eventiva` ESLint plugin: every rule Eventiva defines for itself, one module per rule under `rules/`.
 * House-wide rules live in the synced `tools/lint/*.mjs` files and change in Resnovas/.github.
 *
 * @since 0.0.1
 * @example
 * export default [{ plugins: { eventiva: eventivaPlugin }, rules: { 'eventiva/no-recursion': 'error' } }];
 */
export const eventivaPlugin = {
    meta: { name: 'eventiva' },
    rules: {
        'no-direct-action-execution': noDirectActionExecution,
        'no-inline-comments': noInlineCommentsRule,
        'no-recursion': noRecursion,
        'no-throw-in-effect-callback': noThrowInEffectCallback,
        'no-vendor-telemetry': noVendorTelemetry,
        'no-wall-clock-with-test-clock': noWallClockWithTestClock,
        'no-zero-delay-ui-timer': noZeroDelayUiTimer,
    },
};
