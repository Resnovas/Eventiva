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
 * Schema for an explicit bounded retention sweep within one physically routed tenant; a cursor does not grant authorization.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ApprovalRetentionRequest } from '@eventiva/contracts/approval-retention';
 * const decodeRequest = Schema.decodeUnknownSync(ApprovalRetentionRequest);
 */
export const ApprovalRetentionRequest = Schema.Struct({
    tenant: TenantId,
    limit: Schema.Number.pipe(Schema.int(), Schema.between(1, 100)),
    after: Schema.optional(UuidV7),
}).annotations({ parseOptions: { onExcessProperty: 'error' } });
/**
 * Validated request bounding a single tenant approval-retention sweep page.
 *
 * @since 0.0.1
 * @example
 * import type { ApprovalRetentionRequest } from '@eventiva/contracts/approval-retention';
 * const pageSize = (request: ApprovalRetentionRequest) => request.limit;
 */
export type ApprovalRetentionRequest = typeof ApprovalRetentionRequest.Type;

/**
 * Counts returned for one committed retention page; an enclosing SQL owner must commit before acknowledging them, and `next` advances past retained proofs as well.
 *
 * @since 0.0.1
 * @example
 * import type { ApprovalRetentionResult } from '@eventiva/contracts/approval-retention';
 * const hasMore = (result: ApprovalRetentionResult) => result.next !== undefined;
 */
export interface ApprovalRetentionResult {
    readonly scanned: number;
    readonly deletedDecisions: number;
    readonly deletedProofs: number;
    readonly next?: string;
}

/**
 * Closed maintenance failure omitting proof content, SQL diagnostics, and the rejected request payload.
 *
 * @since 0.0.1
 * @example
 * import { ApprovalRetentionFailure } from '@eventiva/contracts/approval-retention';
 * const denied = new ApprovalRetentionFailure({ reason: 'denied' });
 */
export class ApprovalRetentionFailure extends Schema.TaggedError<ApprovalRetentionFailure>()(
    'ApprovalRetentionFailure',
    {
        reason: Schema.Literal('invalid', 'denied', 'unavailable'),
    }
) {}

/**
 * Trusted lifecycle capability for bounded approval-retention sweeps; constructing or exporting it creates no endpoint, schedule, or consent.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { ApprovalRetentionMaintenance } from '@eventiva/contracts/approval-retention';
 * const sweep = Effect.flatMap(ApprovalRetentionMaintenance, (maintenance) => maintenance.run(request));
 */
export class ApprovalRetentionMaintenance extends Context.Tag('@eventiva/contracts/ApprovalRetentionMaintenance')<
    ApprovalRetentionMaintenance,
    {
        readonly tenant: TenantId;
        /** Inspect at most limit proofs; typed pre-commit failures roll back the page when SQL finalization succeeds. */
        readonly run: (
            request: ApprovalRetentionRequest
        ) => Effect.Effect<ApprovalRetentionResult, ApprovalRetentionFailure>;
    }
>() {}
