/**
 * @file packages/integrations/sql/src/approval-retention.ts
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

import { SqlClient } from '@effect/sql';
import { SqlError } from '@effect/sql/SqlError';
import { ApprovalRecord, approvalRetentionEnd } from '@eventiva/contracts/approval';
import {
    ApprovalRetentionFailure,
    ApprovalRetentionMaintenance,
    ApprovalRetentionRequest,
    type ApprovalRetentionResult,
} from '@eventiva/contracts/approval-retention';
import { CallerIdentity } from '@eventiva/contracts/caller';
import type { TenantId } from '@eventiva/contracts/ids';
import { CurrentTenant, EpochMillis, Version } from '@eventiva/contracts/storage';
import { Cause, Clock, Effect, Layer, Schema } from 'effect';

/** Decode integer driver representations without coercing malformed SQLite text into revision zero. */
const Revision = Schema.Union(
    Version,
    Schema.String.pipe(
        Schema.pattern(/^(0|[1-9][0-9]*)$/),
        Schema.compose(Schema.NumberFromString),
        Schema.compose(Version)
    )
);

/** Published decision projection; validation never treats a malformed audit row as disposable history. */
const Decision = Schema.Struct({
    kind: Schema.Literal('issued', 'used', 'cancelled'),
    actor: CallerIdentity,
    issuedAt: EpochMillis,
    usedAt: Schema.NullOr(EpochMillis),
    revokedAt: Schema.NullOr(EpochMillis),
    retainUntil: EpochMillis,
});

/**
 * Sanitize rejected requests, malformed persistence and clock values at this public service boundary.
 *
 * @template A - The decoded value.
 * @template I - The encoded input accepted by the schema.
 * @param schema - The exact schema the value must satisfy, with no excess properties.
 * @param value - The request, persisted row field or clock reading to decode.
 * @returns The decoded value.
 * @fails {ApprovalRetentionFailure} With `invalid` when the value does not decode.
 */
const decode = <A, I>(schema: Schema.Schema<A, I>, value: NoInfer<I>) =>
    Schema.decode(schema)(value, { onExcessProperty: 'error' }).pipe(
        Effect.mapError(
            /**
             * Do not attach rejected proof content or parser causes to maintenance failures.
             *
             * @returns An ApprovalRetentionFailure with the `invalid` reason.
             */
            () => new ApprovalRetentionFailure({ reason: 'invalid' })
        )
    );

/** The SQL client and captured route tenant every maintenance step works against. */
interface RetentionScope {
    /** The routed tenant SQL client. */
    readonly sql: SqlClient.SqlClient;
    /** The captured route tenant every proof and decision must be bound to. */
    readonly tenant: TenantId;
}

/** One persisted proof row as the page query returns it. */
interface ProofRow {
    /** The proof id column. */
    readonly id: string;
    /** The revision column, as the driver represents it. */
    readonly revision: string | number;
    /** The serialized proof body. */
    readonly body: string;
}

/** How many decision and proof rows one step deleted. */
interface Deleted {
    /** Decision rows deleted. */
    readonly decisions: number;
    /** Proof rows deleted. */
    readonly proofs: number;
}

/**
 * Decide whether a decoded proof disagrees with its row metadata, its lifecycle revision or the route tenant.
 *
 * @param proof - The decoded proof body.
 * @param revision - The decoded revision column.
 * @param row - The proof row the body was read from.
 * @param tenant - The captured route tenant.
 * @returns True when the proof must be treated as corrupt.
 */
const isInconsistentProof = (proof: ApprovalRecord, revision: number, row: ProofRow, tenant: TenantId) =>
    proof.id !== row.id ||
    proof.revision !== revision ||
    proof.revision !== (proof.usedAt !== null || proof.revokedAt !== null ? 1 : 0) ||
    proof.binding.tenant !== tenant;

/**
 * Decide whether the decision count is impossible for the proof's revision.
 *
 * @param count - How many decision rows were read, at most three.
 * @param proof - The decoded proof.
 * @param until - The proof's recomputed retention deadline.
 * @returns True when the decision history must be treated as corrupt.
 */
const hasImpossibleDecisionCount = (count: number, proof: ApprovalRecord, until: number) =>
    count > 2 || (count !== proof.revision + 1 && !(count === 0 && proof.revision === 1 && proof.expiresAt > until));

/**
 * Derive the decision fields the producer must have written at one revision of this proof.
 *
 * @param index - The decision revision, zero for issuance.
 * @param proof - The decoded proof.
 * @returns The expected decision kind and terminal timestamps at that revision.
 */
const expectedDecision = (index: number, proof: ApprovalRecord) =>
    index === 0
        ? { kind: 'issued', usedAt: null, revokedAt: null }
        : { kind: proof.usedAt !== null ? 'used' : 'cancelled', usedAt: proof.usedAt, revokedAt: proof.revokedAt };

/**
 * Decide whether one decoded decision disagrees with the proof it audits.
 *
 * @param decision - The decoded decision body.
 * @param position - Where the decision sits in the proof's history.
 * @param position.index - The decision's position in revision order.
 * @param position.version - The decoded revision column.
 * @param proof - The decoded proof.
 * @param tenant - The captured route tenant.
 * @returns True when the decision must be treated as corrupt.
 */
const isInconsistentDecision = (
    decision: typeof Decision.Type,
    position: { readonly index: number; readonly version: number },
    proof: ApprovalRecord,
    tenant: TenantId
) => {
    const expected = expectedDecision(position.index, proof);
    return (
        position.version !== position.index ||
        decision.kind !== expected.kind ||
        decision.usedAt !== expected.usedAt ||
        decision.revokedAt !== expected.revokedAt ||
        decision.actor.tenant !== tenant ||
        decision.issuedAt !== proof.issuedAt ||
        decision.retainUntil !==
            approvalRetentionEnd(decision.usedAt ?? decision.revokedAt ?? proof.expiresAt, proof.retention)
    );
};

/**
 * Validate the whole bounded decision history of a proof before any of it may be deleted.
 *
 * @param scope - The SQL client and route tenant.
 * @param proof - The decoded proof.
 * @param until - The proof's recomputed retention deadline.
 * @returns An effect that completes when every decision is consistent with the proof.
 * @fails {ApprovalRetentionFailure} With `invalid` when the history is too long, incomplete or inconsistent.
 */
const verifyDecisions = (scope: RetentionScope, proof: ApprovalRecord, until: number) =>
    Effect.gen(
        /**
         * Read at most three rows so corruption cannot make a page unbounded.
         *
         * The producer admits issuance plus one terminal revision only; corruption cannot make a page unbounded.
         */
        function* () {
            const decisions = yield* scope.sql<{
                revision: string | number;
                body: string;
            }>`SELECT revision, body FROM approval_decision WHERE proof_id = ${proof.id} ORDER BY revision LIMIT 3`;
            if (hasImpossibleDecisionCount(decisions.length, proof, until))
                return yield* new ApprovalRetentionFailure({ reason: 'invalid' });
            for (const [index, row] of decisions.entries()) {
                const decision = yield* decode(Schema.parseJson(Decision), row.body);
                const version = yield* decode(Revision, row.revision);
                if (isInconsistentDecision(decision, { index, version }, proof, scope.tenant))
                    return yield* new ApprovalRetentionFailure({ reason: 'invalid' });
            }
        }
    );

/**
 * Delete an expired proof's decisions, and the proof itself once its expiry has also passed, under an exact permit.
 *
 * @param sql - The routed tenant SQL client.
 * @param proof - The decoded, validated proof.
 * @param row - The proof row whose exact body and revision the permit names.
 * @param now - The trusted clock reading taken under the guard.
 * @returns How many decision and proof rows were deleted.
 */
const retireProof = (
    sql: SqlClient.SqlClient,
    proof: ApprovalRecord,
    row: ProofRow & { readonly version: number },
    now: number
) =>
    Effect.gen(
        /**
         * Hold the permit only for the deletes it authorizes.
         *
         * This exact body/revision permit cannot authorize another proof or a later CAS state.
         * Used/cancelled proofs can have an expiry later than their terminal retention deadline.
         */
        function* () {
            yield* sql`INSERT INTO approval_retention_permit (proof_id, revision, body, cutoff) VALUES (${proof.id}, ${row.version}, ${row.body}, ${now})`;
            const decisions = yield* sql`DELETE FROM approval_decision WHERE proof_id = ${proof.id} RETURNING revision`;
            let proofs = 0;
            if (proof.expiresAt <= now) {
                const removed = yield* sql`DELETE FROM approval_proof WHERE id = ${proof.id} RETURNING id`;
                proofs = removed.length;
            }
            yield* sql`DELETE FROM approval_retention_permit WHERE proof_id = ${proof.id}`;
            const deleted: Deleted = { decisions: decisions.length, proofs };
            return deleted;
        }
    );

/**
 * Validate one proof row and retire it when its retention deadline has passed.
 *
 * @param scope - The SQL client and route tenant.
 * @param row - The proof row to inspect.
 * @param now - The trusted clock reading taken under the guard.
 * @returns How many decision and proof rows were deleted, zero for a retained proof.
 * @fails {ApprovalRetentionFailure} With `invalid` when the proof or its decisions are corrupt.
 */
const inspectProof = (scope: RetentionScope, row: ProofRow, now: number) =>
    Effect.gen(
        /**
         * Corruption is never disposable history; only a validated, elapsed proof is retired.
         *
         * Recompute the producer contract; an elapsed provisional issue deadline is not terminal authority.
         */
        function* () {
            const proof = yield* decode(Schema.parseJson(ApprovalRecord), row.body);
            const revision = yield* decode(Revision, row.revision);
            if (isInconsistentProof(proof, revision, row, scope.tenant))
                return yield* new ApprovalRetentionFailure({ reason: 'invalid' });
            const until = approvalRetentionEnd(proof.usedAt ?? proof.revokedAt ?? proof.expiresAt, proof.retention);
            const retained: Deleted = { decisions: 0, proofs: 0 };
            if (until > now) return retained;
            yield* verifyDecisions(scope, proof, until);
            return yield* retireProof(scope.sql, proof, { ...row, version: revision }, now);
        }
    );

/**
 * Inspect one bounded page under the identity guard and report what was deleted.
 *
 * @param scope - The SQL client and route tenant.
 * @param value - The decoded maintenance request.
 * @returns The page counts, plus `next` when more proofs follow.
 * @fails {ApprovalRetentionFailure} With `unavailable` when the guard row is missing, or `invalid` for corrupt state.
 */
const inspectPage = (scope: RetentionScope, value: ApprovalRetentionRequest) =>
    Effect.gen(
        /**
         * Use the same first lock as issuance/use/cancel; no business handler runs in this suffix.
         *
         * A write lock also avoids SQLite's deferred-read upgrade race.
         */
        function* () {
            const { sql } = scope;
            const guard = yield* sql`UPDATE identity_guard SET version = version WHERE id = 1 RETURNING id`;
            if (guard.length !== 1) return yield* new ApprovalRetentionFailure({ reason: 'unavailable' });
            const now = yield* decode(EpochMillis, yield* Clock.currentTimeMillis);
            const rows =
                yield* sql<ProofRow>`SELECT id, revision, body FROM approval_proof WHERE id > ${value.after ?? ''} ORDER BY id LIMIT ${value.limit + 1}`;
            let deletedDecisions = 0;
            let deletedProofs = 0;
            const page = rows.slice(0, value.limit);
            for (const row of page) {
                const deleted = yield* inspectProof(scope, row, now);
                deletedDecisions += deleted.decisions;
                deletedProofs += deleted.proofs;
            }
            const last = page.at(-1);
            const result: ApprovalRetentionResult = {
                scanned: page.length,
                deletedDecisions,
                deletedProofs,
                ...(rows.length > value.limit && last ? { next: last.id } : {}),
            };
            return result;
        }
    );

/**
 * Bound driver failures, including finalization orDie, without discarding other cause leaves.
 *
 * @param cause - The full failure cause of the maintenance run.
 * @returns A failure with the same cause structure, with SQL failures and SQL defects replaced by `unavailable`.
 */
const redactSqlCause = (cause: Cause.Cause<ApprovalRetentionFailure | SqlError>) =>
    Effect.failCause(
        Cause.match(cause, {
            onEmpty: Cause.empty,
            /**
             * Preserve typed validation/authority failures; SQL never carries diagnostics out.
             *
             * @param error - A typed failure leaf from the cause.
             * @returns A failure leaf carrying the original error, or `unavailable` for an SQL error.
             */
            onFail: (error) =>
                Cause.fail(error instanceof SqlError ? new ApprovalRetentionFailure({ reason: 'unavailable' }) : error),
            /**
             * An unavailable acknowledgement says nothing about commit or rollback outcome.
             *
             * @param defect - A defect leaf from the cause.
             * @returns A typed `unavailable` failure for an SQL defect, otherwise the original defect.
             */
            onDie: (defect) =>
                defect instanceof SqlError
                    ? Cause.fail(new ApprovalRetentionFailure({ reason: 'unavailable' }))
                    : Cause.die(defect),
            onInterrupt: Cause.interrupt,
            onSequential: Cause.sequential,
            onParallel: Cause.parallel,
        })
    );

/**
 * Bind the maintenance run operation to the routed SQL client and captured tenant.
 *
 * @param scope - The SQL client and route tenant.
 * @returns The service's run operation.
 */
const retentionRunner = (scope: RetentionScope): ApprovalRetentionMaintenance['Type']['run'] => {
    /**
     * Explicitly inspect a bounded page; raw SQL permits exist only while this transaction holds the identity guard.
     *
     * @param request - The maintenance request naming the tenant, an optional `after` cursor and the page limit.
     * @returns How many proofs were scanned and how many decisions and proofs were deleted, plus `next` when more rows remain.
     * @fails {ApprovalRetentionFailure} With `denied` for another tenant, `invalid` for a malformed request or corrupt proof or decision, or `unavailable` when the guard row is missing or SQL fails.
     */
    const run: ApprovalRetentionMaintenance['Type']['run'] = (request) =>
        Effect.gen(
            /**
             * Validate routing before touching SQL and sample the trusted clock after acquiring the serialization
             * guard.
             *
             * A tenant supplied in a maintenance request cannot select or override physical routing.
             */
            function* () {
                const value = yield* decode(ApprovalRetentionRequest, request);
                if (value.tenant !== scope.tenant) return yield* new ApprovalRetentionFailure({ reason: 'denied' });
                return yield* scope.sql.withTransaction(inspectPage(scope, value));
            }
        ).pipe(Effect.catchAllCause(redactSqlCause));
    return run;
};

/**
 * Build an unactivated maintenance capability for the routed tenant SQL client, not a transport or business handler.
 *
 * @since 0.0.1
 * @example
 * const program = Effect.provide(runRetention, approvalRetentionMaintenance);
 */
export const approvalRetentionMaintenance = Layer.effect(
    ApprovalRetentionMaintenance,
    Effect.gen(
        /** Capture physical routing, while every invocation re-reads authoritative proof/decision state under its guard. */
        function* () {
            const tenant = yield* CurrentTenant;
            const sql = yield* SqlClient.SqlClient;
            return ApprovalRetentionMaintenance.of({
                tenant: tenant.id,
                run: retentionRunner({ sql, tenant: tenant.id }),
            });
        }
    )
);
