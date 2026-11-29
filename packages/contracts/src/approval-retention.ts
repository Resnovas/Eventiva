/**
 * @file packages/contracts/src/approval-retention.ts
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

import { Context, type Effect, Schema } from 'effect';
import { TenantId } from './ids.ts';
import { UuidV7 } from './storage.ts';

/**
 * Explicit bounded traversal of one physically routed tenant; a cursor is not authorization. `limit` is 1 to 100,
 * `after` is the previous page's `next` proof id, and excess properties are rejected rather than stripped.
 *
 * @since 0.0.1
 * @example
 * const request = Schema.decodeUnknownSync(ApprovalRetentionRequest)({ tenant, limit: 100 });
 */
export const ApprovalRetentionRequest = Schema.Struct({
    tenant: TenantId,
    limit: Schema.Number.pipe(Schema.int(), Schema.between(1, 100)),
    after: Schema.optional(UuidV7),
}).annotations({ parseOptions: { onExcessProperty: 'error' } });
/**
 * A decoded maintenance request for one tenant page.
 *
 * @since 0.0.1
 * @example
 * const request: ApprovalRetentionRequest = { tenant, limit: 100 };
 */
export type ApprovalRetentionRequest = typeof ApprovalRetentionRequest.Type;

/**
 * Successful page counts; an enclosing SQL owner must commit before acknowledging them. `next`, present only when
 * more proofs follow, is the last inspected proof id, so the next page also passes proofs this page retained.
 *
 * @since 0.0.1
 * @example
 * if (result.next !== undefined) yield* maintenance.run({ tenant, limit: 100, after: result.next });
 */
export interface ApprovalRetentionResult {
    readonly scanned: number;
    readonly deletedDecisions: number;
    readonly deletedProofs: number;
    readonly next?: string;
}

/**
 * Closed maintenance failures omit proof content, SQL diagnostics and the rejected request. `invalid` marks a
 * malformed request or a corrupt proof or decision, `denied` a request for another tenant, and `unavailable` a
 * missing identity guard or storage failure.
 *
 * @since 0.0.1
 * @example
 * const failure = new ApprovalRetentionFailure({ reason: 'denied' });
 */
export class ApprovalRetentionFailure extends Schema.TaggedError<ApprovalRetentionFailure>()(
    'ApprovalRetentionFailure',
    {
        reason: Schema.Literal('invalid', 'denied', 'unavailable'),
    }
) {}

/**
 * Trusted lifecycle capability only: constructing or exporting it creates no endpoint, schedule or consent.
 *
 * @since 0.0.1
 * @example
 * const page = yield* (yield* ApprovalRetentionMaintenance).run({ tenant, limit: 100 });
 */
export class ApprovalRetentionMaintenance extends Context.Tag('@eventiva/contracts/ApprovalRetentionMaintenance')<
    ApprovalRetentionMaintenance,
    {
        /** Captured route identity; `run` denies a request that names any other tenant. */
        readonly tenant: TenantId;
        /** Inspect at most limit proofs; typed pre-commit failures roll back the page when SQL finalization succeeds. */
        readonly run: (
            request: ApprovalRetentionRequest
        ) => Effect.Effect<ApprovalRetentionResult, ApprovalRetentionFailure>;
    }
>() {}
