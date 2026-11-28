/**
 * @file packages/contracts/src/receipt.ts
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

import { Schema } from 'effect';
import { CallerIdentity } from './caller.ts';

/**
 * Portable audit evidence, consumable without importing the backend runtime.
 * `action` stays a plain string rather than `ActionName` so denied calls naming an unknown or malformed action still
 * receive receipts. `version` is `null` when no action version was resolved, `inputHash` is a digest rather than the
 * input itself, and `startedAt` and `durationMs` are milliseconds.
 *
 * @since 0.0.1
 * @example
 * const receipt = yield* Schema.decode(Receipt)({ id, caller, action: 'identity.session.renew', version: 1, inputHash, outcome: 'succeeded', startedAt: now, durationMs: 0 });
 */
export const Receipt = Schema.Struct({
    id: Schema.NonEmptyString,
    caller: CallerIdentity,
    action: Schema.String,
    version: Schema.NullOr(Schema.Int.pipe(Schema.positive())),
    inputHash: Schema.NonEmptyString,
    outcome: Schema.Literal('succeeded', 'failed', 'denied', 'defect', 'interrupted'),
    startedAt: Schema.NonNegative.pipe(Schema.finite()),
    durationMs: Schema.NonNegative.pipe(Schema.finite()),
});
/**
 * A decoded receipt, as written to the audit log and returned with each committed invocation.
 *
 * @since 0.0.1
 * @example
 * const receipt: Receipt = { id: 'receipt', caller, action: 'test.write', version: 1, inputHash: 'hash', outcome: 'succeeded', startedAt: 1, durationMs: 0 };
 */
export type Receipt = typeof Receipt.Type;
