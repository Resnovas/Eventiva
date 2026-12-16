/**
 * @file packages/integrations/sql/src/approval.ts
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
import { ApprovalFailure, ApprovalRecord, ApprovalStore } from '@eventiva/contracts/approval';
import { CallerIdentity } from '@eventiva/contracts/caller';
import type { TenantId } from '@eventiva/contracts/ids';
import { CurrentTenant, UuidV7, Version } from '@eventiva/contracts/storage';
import { Effect, Layer, Schema } from 'effect';
import { uuidV7 } from './values.ts';

/** The decision kinds the store records: issue and cancel need a human, use needs the bound principal. */
type DecisionKind = 'issued' | 'used' | 'cancelled';

/**
 * Redact driver and malformed persisted-data details at the authorization storage boundary.
 *
 * @returns An ApprovalFailure with the `unavailable` reason and no driver or row detail.
 */
const unavailable = () => new ApprovalFailure({ reason: 'unavailable' });

/**
 * Enforce exact persisted/input schemas rather than trusting TypeScript or coercing arbitrary row fields.
 *
 * @template A - The decoded value.
 * @template I - The encoded input accepted by the schema.
 * @param schema - The exact schema the value must satisfy, with no excess properties.
 * @param value - The persisted or caller-supplied value to decode.
 * @returns The decoded value.
 * @fails {ApprovalFailure} With `invalid` when the value does not decode.
 */
const decode = <A, I>(schema: Schema.Schema<A, I>, value: NoInfer<I>) =>
    Schema.decode(schema)(value, { onExcessProperty: 'error' }).pipe(
        Effect.mapError(
            /**
             * Rejected proof content never appears in a public error.
             *
             * @returns An ApprovalFailure with the `invalid` reason.
             */
            () => new ApprovalFailure({ reason: 'invalid' })
        )
    );

/**
 * Share the identity guard and its lock order, so live authority and proof changes serialize together.
 *
 * @param sql - The tenant SQL client that owns the identity guard row.
 * @returns The store's transaction operation, bound to that client.
 */
const guardedTransaction = (sql: SqlClient.SqlClient): ApprovalStore['Type']['transaction'] => {
    /**
     * Run proof work while the identity guard row is locked.
     *
     * @template A - The body's success value.
     * @template E - The body's typed failure.
     * @template R - The body's required services.
     * @param effect - The proof work to run while the identity guard row is locked.
     * @returns The body's result once the SQL transaction commits.
     * @fails {ApprovalFailure} With `unavailable` when the guard row is missing or SQL fails; the body's own failures pass through.
     */
    const transaction: ApprovalStore['Type']['transaction'] = (effect) =>
        sql
            .withTransaction(
                Effect.gen(
                    /**
                     * Hold the established authority guard through nested Integrity commit; never acknowledge an empty
                     * lock.
                     *
                     * The guard exists in both SQL dialects; updating it avoids SQLite's deferred-read upgrade race.
                     */
                    function* () {
                        const rows = yield* sql`UPDATE identity_guard SET version = version WHERE id = 1 RETURNING id`;
                        if (rows.length !== 1) return yield* unavailable();
                        return yield* effect;
                    }
                )
            )
            .pipe(Effect.catchTag('SqlError', unavailable));
    return transaction;
};

/**
 * Read row identity/version and body as one exact record; corruption is denial, never absence.
 *
 * @param sql - The tenant SQL client that stores approval proofs.
 * @param tenant - The captured route tenant every stored record must be bound to.
 * @returns The store's lookup operation, bound to that client and tenant.
 */
const proofReader = (sql: SqlClient.SqlClient, tenant: TenantId): ApprovalStore['Type']['get'] => {
    /**
     * Read one proof by id and cross-check it against its row metadata and the route tenant.
     *
     * @param id - The approval proof id, decoded as a UUIDv7 before use.
     * @returns The stored record, or undefined when no row exists.
     * @fails {ApprovalFailure} With `invalid` when the id, body or revision is malformed or the body names another record, revision or tenant, or `unavailable` when SQL fails.
     */
    const get: ApprovalStore['Type']['get'] = (id) =>
        Effect.gen(
            /**
             * Cross-check the embedded route and optimistic revision against SQL metadata.
             *
             * A copied body cannot authorize another record, database tenant or revision.
             */
            function* () {
                const key = yield* decode(UuidV7, id);
                const [row] = yield* sql<{
                    id: string;
                    revision: number | string;
                    body: string;
                }>`SELECT id, revision, body FROM approval_proof WHERE id = ${key}`;
                if (!row) return undefined;
                const record = yield* decode(Schema.parseJson(ApprovalRecord), row.body);
                const revision = yield* decode(Version, Number(row.revision));
                if (record.id !== row.id || record.revision !== revision || record.binding.tenant !== tenant)
                    return yield* new ApprovalFailure({ reason: 'invalid' });
                return record;
            }
        ).pipe(Effect.catchTag('SqlError', unavailable));
    return get;
};

/**
 * Decide whether the recorded actor may not write this decision for this tenant.
 *
 * @param value - The decoded proof record being saved.
 * @param actor - The decoded caller recorded on the decision.
 * @param kind - The decision being recorded.
 * @param tenant - The captured route tenant.
 * @returns True when the record or actor belongs to another tenant, or the actor is ineligible for the decision kind.
 */
const isDeniedActor = (value: ApprovalRecord, actor: CallerIdentity, kind: DecisionKind, tenant: TenantId) =>
    value.binding.tenant !== tenant ||
    actor.tenant !== tenant ||
    (kind !== 'used' && actor.kind !== 'human') ||
    (kind === 'used' && actor.subject !== value.binding.principal);

/**
 * Decide whether an update would replace consented intent, skip a revision or touch a terminal proof.
 *
 * Only lifecycle metadata may advance; neither cancellation nor use can replace the consented intent.
 * First use/cancel replaces the provisional expiry anchor with the actual terminal event. No later update may move that
 * deadline; replay never writes a second use revision.
 *
 * @param previous - The stored record at its current revision.
 * @param value - The decoded record being saved.
 * @param kind - The decision being recorded.
 * @returns True when the update is not a legal next lifecycle revision of the stored record.
 */
const replacesEvidence = (previous: ApprovalRecord, value: ApprovalRecord, kind: DecisionKind) => {
    const immutable = {
        ...value,
        revision: previous.revision,
        usedAt: previous.usedAt,
        revokedAt: previous.revokedAt,
        retainUntil: previous.retainUntil,
    };
    return (
        kind === 'issued' ||
        previous.revokedAt !== null ||
        value.revision !== previous.revision + 1 ||
        JSON.stringify(immutable) !== JSON.stringify(previous) ||
        previous.usedAt !== null
    );
};

/**
 * Decide whether a use or cancellation update carries the wrong terminal fields.
 *
 * @param previous - The stored record at its current revision.
 * @param value - The decoded record being saved.
 * @param kind - The decision being recorded.
 * @returns True when a use lacks its use time or revokes, or a cancellation lacks its revocation time.
 */
const isIllegalTerminal = (previous: ApprovalRecord, value: ApprovalRecord, kind: DecisionKind) =>
    (kind === 'used' && (previous.usedAt !== null || value.usedAt === null || value.revokedAt !== null)) ||
    (kind === 'cancelled' && (previous.usedAt !== null || value.revokedAt === null));

/**
 * Decide whether a first write is anything other than a fresh, unused, unrevoked issue at revision zero.
 *
 * @param value - The decoded record being saved.
 * @param kind - The decision being recorded.
 * @returns True when the first write is not a legal issue.
 */
const isIllegalIssue = (value: ApprovalRecord, kind: DecisionKind) =>
    kind !== 'issued' || value.revision !== 0 || value.usedAt !== null || value.revokedAt !== null;

/**
 * Decide whether saving the record would be a stale or illegal transition from the stored state.
 *
 * @param previous - The stored record, or undefined when none exists yet.
 * @param value - The decoded record being saved.
 * @param kind - The decision being recorded.
 * @returns True when the save must be refused as a conflict.
 */
const isConflict = (previous: ApprovalRecord | undefined, value: ApprovalRecord, kind: DecisionKind) =>
    previous
        ? replacesEvidence(previous, value, kind) || isIllegalTerminal(previous, value, kind)
        : isIllegalIssue(value, kind);

/**
 * Write the proof row optimistically against the stored revision, or insert it when none exists.
 *
 * @param sql - The tenant SQL client that stores approval proofs.
 * @param value - The decoded record being saved.
 * @param previous - The stored record, or undefined when none exists yet.
 * @returns An effect that completes once exactly one proof row was written.
 * @fails {ApprovalFailure} With `conflict` when no row was written, or `unavailable` when encoding fails.
 */
const writeProof = (sql: SqlClient.SqlClient, value: ApprovalRecord, previous: ApprovalRecord | undefined) =>
    Effect.gen(
        /** Encode the exact record and require the optimistic write to touch exactly one row. */
        function* () {
            const body = yield* Schema.encode(Schema.parseJson(ApprovalRecord))(value).pipe(
                Effect.mapError(unavailable)
            );
            const rows = previous
                ? yield* sql`UPDATE approval_proof SET revision = ${value.revision}, body = ${body} WHERE id = ${value.id} AND revision = ${previous.revision} RETURNING id`
                : yield* sql`INSERT INTO approval_proof (id, revision, body) VALUES (${value.id}, ${value.revision}, ${body}) ON CONFLICT (id) DO NOTHING RETURNING id`;
            if (rows.length !== 1) return yield* new ApprovalFailure({ reason: 'conflict' });
        }
    );

/**
 * Append the decision row for the proof revision just written.
 *
 * @param sql - The tenant SQL client that stores approval decisions.
 * @param value - The decoded record that was saved.
 * @param decision - The decision being recorded.
 * @param decision.kind - Whether the proof was issued, used or cancelled.
 * @param decision.actor - The decoded caller recorded on the decision.
 * @returns An effect that completes once the decision row is inserted.
 */
const recordDecision = (
    sql: SqlClient.SqlClient,
    value: ApprovalRecord,
    decision: { readonly kind: DecisionKind; readonly actor: CallerIdentity }
) => {
    const body = JSON.stringify({
        kind: decision.kind,
        actor: decision.actor,
        issuedAt: value.issuedAt,
        usedAt: value.usedAt,
        revokedAt: value.revokedAt,
        retainUntil: value.retainUntil,
    });
    return sql`INSERT INTO approval_decision (proof_id, revision, body) VALUES (${value.id}, ${value.revision}, ${body})`;
};

/**
 * Persist immutable binding plus monotonic lifecycle and an append-only decision in one SQL transaction.
 *
 * @param sql - The tenant SQL client that stores approval proofs.
 * @param tenant - The captured route tenant.
 * @returns The store's save operation, bound to that client and tenant.
 */
const proofWriter = (sql: SqlClient.SqlClient, tenant: TenantId): ApprovalStore['Type']['save'] => {
    const transaction = guardedTransaction(sql);
    const get = proofReader(sql, tenant);
    /**
     * Validate and persist one proof revision with its decision inside the guard transaction.
     *
     * @param record - The full proof record to persist; only lifecycle fields may differ from the stored revision.
     * @param actor - The caller recorded on the decision; issue and cancel need a human, use needs the bound principal.
     * @param kind - The decision being recorded: `issued`, `used` or `cancelled`.
     * @returns An effect that completes once the proof and its decision row are written together.
     * @fails {ApprovalFailure} With `denied` for a foreign tenant or ineligible actor, `conflict` for a stale or illegal transition, `invalid` for malformed input, or `unavailable` when SQL fails.
     */
    const save: ApprovalStore['Type']['save'] = (record, actor, kind) =>
        transaction(
            Effect.gen(
                /**
                 * Reject stale updates and evidence replacement before performing the optimistic write.
                 *
                 * A decision write failure rolls the proof write back; no best-effort or volatile audit fallback
                 * exists.
                 */
                function* () {
                    const value = yield* decode(Schema.typeSchema(ApprovalRecord), record);
                    const recordedActor = yield* decode(CallerIdentity, actor);
                    if (isDeniedActor(value, recordedActor, kind, tenant))
                        return yield* new ApprovalFailure({ reason: 'denied' });
                    const previous = yield* get(value.id);
                    if (isConflict(previous, value, kind)) return yield* new ApprovalFailure({ reason: 'conflict' });
                    yield* writeProof(sql, value, previous);
                    yield* recordDecision(sql, value, { kind, actor: recordedActor });
                }
            ).pipe(Effect.catchTag('SqlError', unavailable))
        );
    return save;
};

/**
 * Bind dedicated proof persistence to the same tenant client as identity, Storage and Integrity; never the compute client.
 *
 * @since 0.0.1
 * @example
 * const program = Effect.provide(issueApproval, approvalStore);
 */
export const approvalStore = Layer.effect(
    ApprovalStore,
    Effect.gen(
        /**
         * Capture tenant ownership once; transaction-local connection state remains fiber-scoped in the SQL driver.
         *
         * Physical routing is authoritative; proof bodies cannot select or switch their own database client.
         */
        function* () {
            const tenant = yield* CurrentTenant;
            const sql = yield* SqlClient.SqlClient;
            return ApprovalStore.of({
                tenant: tenant.id,
                nextId: uuidV7.pipe(Effect.mapError(unavailable)),
                transaction: guardedTransaction(sql),
                get: proofReader(sql, tenant.id),
                save: proofWriter(sql, tenant.id),
            });
        }
    )
);
