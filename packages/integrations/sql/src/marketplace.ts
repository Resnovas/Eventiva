/**
 * @file packages/integrations/sql/src/marketplace.ts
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
import type { Connection } from '@effect/sql/SqlConnection';
import type { SqlError } from '@effect/sql/SqlError';
import { Caller, CallerIdentity } from '@eventiva/contracts/caller';
import {
    ClaimExchange,
    type ExchangeClaim,
    MarketplaceAdministration,
    MarketplaceAuditEvent,
    MarketplaceAuditQuery,
    MarketplaceOperatorPolicy,
    MarketplaceOutbox,
    ProvisionExchange,
    RevokeParticipant,
    SettleExchange,
} from '@eventiva/contracts/marketplace-durable';
import {
    ExchangeIntent,
    ExchangeScope,
    MarketplaceAuthority,
    MarketplaceFailure,
    MarketplaceStore,
    type MarketplaceTransaction,
    ParticipantGrant,
    SnapshotReference,
} from '@eventiva/contracts/marketplace';
import { CurrentTenant, EpochMillis } from '@eventiva/contracts/storage';
import { type Cause, Context, Data, Effect, Either, Layer, Option, Schema } from 'effect';
import type { Dialect } from './migrations.ts';
import { uuidV7 } from './values.ts';

/**
 * Construct only the closed marketplace reason; never retain database or caller payloads in public failures.
 *
 * @param reason - The closed marketplace failure reason.
 * @returns A MarketplaceFailure carrying only that reason.
 */
const failure = (reason: MarketplaceFailure['reason']) => new MarketplaceFailure({ reason });
/**
 * Validate exact caller or persisted values and replace schema details with a closed invalid failure.
 *
 * @template A - The decoded value.
 * @template I - The encoded input accepted by the schema.
 * @param schema - The exact schema the value must satisfy, with no excess properties.
 * @param input - The caller or persisted value to decode.
 * @returns The decoded value.
 * @fails {MarketplaceFailure} With `invalid` when the value does not decode.
 */
const decode = <A, I>(schema: Schema.Schema<A, I>, input: NoInfer<I>) =>
    Schema.decode(schema)(input, { onExcessProperty: 'error' }).pipe(
        Effect.mapError(
            /**
             * Omit rejected input and decoder diagnostics from the failure.
             *
             * @returns A MarketplaceFailure with the `invalid` reason.
             */
            () => failure('invalid')
        )
    );
/**
 * Encode validated domain values as schema-controlled JSON for exact persisted comparisons.
 *
 * @template A - The domain value.
 * @template I - The schema's encoded form.
 * @param schema - The schema whose JSON encoding is produced.
 * @param input - The validated domain value to encode.
 * @returns The schema-controlled JSON text for the value.
 * @fails {MarketplaceFailure} With `invalid` when the value cannot be encoded.
 */
const encode = <A, I>(schema: Schema.Schema<A, I>, input: NoInfer<A>) =>
    Schema.encode(Schema.parseJson(schema))(input).pipe(
        Effect.mapError(
            /**
             * Hide encoder details instead of retaining the rejected marketplace value.
             *
             * @returns A MarketplaceFailure with the `invalid` reason.
             */
            () => failure('invalid')
        )
    );
/**
 * Sanitize SQL failures and defects at adapter-owned boundaries without replacing explicit marketplace reasons.
 *
 * @template A - The work's success value.
 * @template R - The work's required services.
 * @param effect - The adapter work whose SQL errors and defects are sanitized.
 * @returns The work's result.
 * @fails {MarketplaceFailure} With `unavailable` when SQL fails or the work dies; explicit marketplace reasons pass through.
 */
const safe = <A, R>(effect: Effect.Effect<A, MarketplaceFailure | SqlError, R>) =>
    effect.pipe(
        Effect.catchTag(
            'SqlError',
            /**
             * Never expose queries, bindings or driver errors to marketplace consumers.
             *
             * @returns A failure with the `unavailable` reason.
             */
            () => Effect.fail(failure('unavailable'))
        ),
        Effect.catchAllDefect(
            /**
             * Convert adapter defects without serializing arbitrary exception data.
             *
             * @returns A failure with the `unavailable` reason.
             */
            () => Effect.fail(failure('unavailable'))
        )
    );
/**
 * Require exact agreement on exchange, both tenants, resource and purpose; matching an exchange ID alone is insufficient.
 *
 * @param a - The first exchange scope.
 * @param b - The second exchange scope.
 * @returns Whether both scopes name the same exchange, tenants, resource and purpose.
 */
const sameScope = (a: ExchangeScope, b: ExchangeScope) =>
    a.exchange === b.exchange &&
    a.ownerTenant === b.ownerTenant &&
    a.recipientTenant === b.recipientTenant &&
    a.resource === b.resource &&
    a.purpose === b.purpose;

/** Private callback capability binds transaction methods to one invocation, not merely a reusable SQL connection. */
class Origin extends Context.Tag('@eventiva/integrations.sql/marketplace/Origin')<Origin, symbol>() {}

/** The trusted marketplace client and its database clock. */
interface Market {
    /** The trusted marketplace SQL client. */
    readonly sql: SqlClient.SqlClient;
    /** Database epoch milliseconds, so grant expiration and worker fences do not trust process time. */
    readonly now: Effect.Effect<typeof EpochMillis.Type, MarketplaceFailure>;
}

/** A grant overlaid with its live revocation column. */
type LiveGrant = ParticipantGrant & { readonly revoked: boolean };

/** Recheck callback ownership at execution time before running a captured SQL operation. */
type Checked = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | MarketplaceFailure, R>;

/**
 * Hide failures owned by the SQL machinery behind the closed availability reason.
 *
 * @returns A failure with the `unavailable` reason.
 */
const unavailable = () => Effect.fail(failure('unavailable'));

/**
 * Read database epoch milliseconds so grant expiration and worker fences do not trust process time.
 *
 * @param sql - The trusted marketplace SQL client.
 * @param dialect - The SQL engine, which selects the clock query.
 * @returns An effect reading the database clock in epoch milliseconds.
 * @fails {MarketplaceFailure} With `invalid` for a malformed clock value, or `unavailable` when SQL fails.
 */
const databaseNow = (sql: SqlClient.SqlClient, dialect: Dialect) =>
    safe(
        Effect.gen(
            /**
             * Read database epoch milliseconds so grant expiration and worker fences do not trust process time.
             *
             * Normalize driver numeric representations only after selecting the same millisecond unit on both dialects.
             */ function* () {
                const [row] = yield* dialect === 'postgres'
                    ? sql<{
                          now: string | number;
                      }>`SELECT CAST(EXTRACT(EPOCH FROM clock_timestamp()) * 1000 AS bigint) AS now`
                    : sql<{
                          now: string | number;
                      }>`SELECT CAST((julianday('now') - 2440587.5) * 86400000 AS integer) AS now`;
                return yield* decode(EpochMillis, Number(row?.now));
            }
        )
    );

/**
 * Run one guarded, nonambient transaction while preserving the callback's original typed failure or cause.
 *
 * Wrap callback failures so only adapter-owned errors are sanitized before the original cause is restored.
 *
 * @template A - The callback's success value.
 * @template E - The callback's typed failure.
 * @template R - The callback's required services.
 * @param sql - The trusted marketplace SQL client.
 * @param use - The callback to run while the singleton marketplace guard row is locked.
 * @returns The callback's result once the transaction commits; the callback's own failure, interruption or defect is restored unchanged.
 * @fails {MarketplaceFailure} With `unavailable` inside an ambient transaction, when the guard row is missing, or when SQL fails or the adapter dies.
 */
const atomic = <A, E, R>(
    sql: SqlClient.SqlClient,
    use: Effect.Effect<A, E, R>
): Effect.Effect<A, E | MarketplaceFailure, R> => {
    /** Carry a callback cause across SQL cleanup without misclassifying it as an adapter failure. */
    class CallbackFailure extends Data.TaggedError('MarketplaceCallbackFailure')<{
        readonly original: Cause.Cause<E>;
    }> {}
    return Effect.gen(
        /**
         * Reject inherited connections and hold the singleton marketplace guard through the callback.
         *
         * A new transaction is required; a savepoint in a foreign transaction would not own the commit boundary.
         */ function* () {
            if (Option.isSome(yield* Effect.serviceOption(SqlClient.TransactionConnection)))
                return yield* failure('unavailable');
            return yield* sql.withTransaction(
                Effect.gen(
                    /**
                     * Verify that the global guard exists before running any transaction callback work.
                     *
                     * Retain the full callback cause privately so rollback cannot convert domain failures into SQL
                     * errors.
                     */ function* () {
                        const guard =
                            yield* sql`UPDATE marketplace_guard SET version = version WHERE id = 1 RETURNING id`;
                        if (guard.length !== 1) return yield* failure('unavailable');
                        return yield* use.pipe(
                            Effect.catchAllCause(
                                /**
                                 * Mark the callback's original cause for restoration after adapter error handling.
                                 *
                                 * @param original - The callback's full failure cause.
                                 * @returns A private wrapped failure carrying that cause.
                                 */
                                (original) => Effect.fail(new CallbackFailure({ original }))
                            )
                        );
                    }
                )
            );
        }
    ).pipe(
        Effect.catchTag('SqlError', unavailable),
        Effect.catchAllDefect(
            /**
             * Sanitize adapter defects before restoring any explicitly wrapped callback cause.
             *
             * @returns A failure with the `unavailable` reason.
             */
            () => Effect.fail(failure('unavailable'))
        ),
        Effect.catchTag(
            'MarketplaceCallbackFailure',
            /**
             * Restore the callback's exact failure channel, interruption or defect after rollback.
             *
             * @param error - The private wrapper around the callback's cause.
             * @returns A failure with the callback's original cause.
             */
            (error) => Effect.failCause(error.original)
        )
    );
};

/**
 * Load a closed-table JSON record and verify its embedded identifier against the queried key.
 *
 * @template A - The stored record type, identified by `id` or `command`.
 * @template I - The encoded form the schema accepts.
 * @param sql - The trusted marketplace SQL client.
 * @param table - The closed marketplace table to read.
 * @param schema - The schema the stored JSON body must satisfy.
 * @param key - The row key, which must equal the body's own identifier.
 * @returns The decoded record, or undefined when no row exists.
 * @fails {MarketplaceFailure} With `invalid` for a malformed body or a key mismatch, or `unavailable` when SQL fails.
 */
const read = <A extends { readonly id: string } | { readonly command: string }, I>(
    sql: SqlClient.SqlClient,
    table: 'marketplace_snapshot' | 'marketplace_grant' | 'marketplace_intent',
    schema: Schema.Schema<A, I>,
    key: string
) =>
    Effect.gen(
        /**
         * Distinguish missing marketplace records from schema-valid bodies stored under the wrong key.
         *
         * A valid JSON body is not sufficient evidence that it belongs to the requested database key.
         */ function* () {
            const [row] = yield* sql<{
                body: string;
            }>`SELECT body FROM ${sql(table)} WHERE id = ${key}`;
            if (row === undefined) return undefined;
            const value = yield* decode(Schema.parseJson(schema), row.body);
            if (('id' in value ? value.id : value.command) !== key) return yield* failure('invalid');
            return value;
        }
    ).pipe(Effect.catchTag('SqlError', unavailable));

/**
 * Read validated grant metadata with its current revocation column instead of trusting the original JSON flag.
 *
 * @param sql - The trusted marketplace SQL client.
 * @param key - The grant id.
 * @returns The grant with its live `revoked` flag, or undefined when no grant exists.
 * @fails {MarketplaceFailure} With `invalid` for a malformed body, or `unavailable` when SQL fails.
 */
const grant = (sql: SqlClient.SqlClient, key: string) =>
    safe(
        Effect.gen(
            /**
             * Overlay live revocation state on the immutable grant body within the guarded caller transaction.
             *
             * Revocation changes a dedicated column; the original provisioned JSON is intentionally not rewritten.
             */ function* () {
                const value = yield* read(sql, 'marketplace_grant', ParticipantGrant, key);
                if (value === undefined) return undefined;
                const [row] = yield* sql<{
                    revoked: number;
                }>`SELECT revoked FROM marketplace_grant WHERE id = ${key}`;
                const live: LiveGrant = { ...value, revoked: Number(row?.revoked) === 1 };
                return live;
            }
        )
    );

/**
 * Append schema-checked audit metadata using the enclosing mutation's transaction and exact encoded scope.
 *
 * @param sql - The trusted marketplace SQL client.
 * @param event - The audit event to append; its scope is encoded as the searchable key.
 * @returns An effect that completes once the audit row is inserted.
 * @fails {MarketplaceFailure} With `invalid` when the event cannot be encoded.
 */
const audit = (sql: SqlClient.SqlClient, event: MarketplaceAuditEvent) =>
    Effect.gen(
        /**
         * Encode both event and scope before inserting their searchable audit representation.
         *
         * The indexed scope must be derived from the same checked event, not a separate caller-supplied key.
         */ function* () {
            const body = yield* encode(MarketplaceAuditEvent, event);
            const scope = yield* encode(ExchangeScope, event.scope);
            yield* sql`INSERT INTO marketplace_audit (id, scope_key, body) VALUES (${event.id}, ${scope}, ${body})`;
        }
    );

/**
 * Require a current participating-tenant caller and live operator policy; owner-only administration stays restricted.
 *
 * @param scope - The exchange scope the operation acts on.
 * @param operation - The administrative or processing operation; provision and revoke are owner-only.
 * @returns The decoded caller identity.
 * @fails {MarketplaceFailure} With `denied` for a caller from another tenant, a non-participant tenant or a non-owner provisioning or revoking, `invalid` for a malformed caller, or the policy's own failure.
 */
const operator = (scope: ExchangeScope, operation: 'provision' | 'revoke' | 'audit' | 'process') =>
    Effect.gen(
        /**
         * Bind the decoded caller to the authenticated tenant before consulting operator policy.
         *
         * An allowing policy cannot override the caller/tenant binding or owner-only provisioning and revocation.
         */ function* () {
            const caller = yield* decode(CallerIdentity, yield* Caller);
            const tenant = yield* CurrentTenant;
            if (
                caller.tenant !== tenant.id ||
                (tenant.id !== scope.ownerTenant && tenant.id !== scope.recipientTenant) ||
                ((operation === 'provision' || operation === 'revoke') && tenant.id !== scope.ownerTenant)
            )
                return yield* failure('denied');
            yield* (yield* MarketplaceOperatorPolicy).authorize(caller, operation, scope);
            return caller;
        }
    );

/**
 * Recognize an exact repeat of an already recorded administrative request.
 *
 * @param sql - The trusted marketplace SQL client.
 * @param request - The request id.
 * @param exact - The encoded request body and actor the repeat must match.
 * @param exact.body - The encoded request body.
 * @param exact.actor - The encoded caller identity.
 * @returns True when the same request was already recorded by the same actor, false when it is new.
 * @fails {MarketplaceFailure} With `conflict` when the request id was used with another body or actor.
 */
const isRepeatedRequest = (
    sql: SqlClient.SqlClient,
    request: string,
    exact: { readonly body: string; readonly actor: string }
) =>
    Effect.gen(
        /** Compare the stored request body and actor with the exact new request. */ function* () {
            const [previous] = yield* sql<{
                body: string;
                actor: string;
            }>`SELECT body, actor FROM marketplace_request WHERE id = ${request}`;
            if (previous === undefined) return false;
            if (previous.body !== exact.body || previous.actor !== exact.actor) return yield* failure('conflict');
            return true;
        }
    );

/**
 * Decide whether a provisioned grant cannot be admitted for its snapshot, before its expiry is checked.
 *
 * @param snapshot - The snapshot reference being provisioned.
 * @param value - The participant grant being provisioned.
 * @returns True when the scopes differ, the grant is revoked, or it names a non-participant tenant.
 */
const isInadmissibleGrant = (snapshot: SnapshotReference, value: ParticipantGrant) =>
    !sameScope(snapshot.scope, value.scope) ||
    value.revoked ||
    (value.participantTenant !== snapshot.scope.ownerTenant &&
        value.participantTenant !== snapshot.scope.recipientTenant);

/**
 * Idempotently provision matching snapshot/grant metadata under owner authority and a guarded audit write.
 *
 * @param market - The trusted marketplace client and clock.
 * @param input - The provisioning request with its snapshot, grant and request id.
 * @returns An effect that completes once the snapshot, grant, request and audit rows are written, or at once for an exact repeat.
 * @fails {MarketplaceFailure} With `denied` when the caller lacks owner authority, `invalid` for mismatched scopes, a revoked or expired grant or a foreign participant, `conflict` when the request id, snapshot or grant was already used differently, or `unavailable`.
 */
const provision = (market: Market, input: ProvisionExchange) =>
    Effect.gen(
        /**
         * Validate current owner authority and grant admission before checking or recording the exact request.
         *
         * Repeated request IDs still require current authority; persisted request evidence grants no new access.
         */ function* () {
            const { sql } = market;
            const request = yield* decode(ProvisionExchange, input);
            const { snapshot, grant: value } = request;
            const caller = yield* operator(snapshot.scope, 'provision');
            if (isInadmissibleGrant(snapshot, value) || value.expiresAt <= (yield* market.now))
                return yield* failure('invalid');
            const body = yield* encode(ProvisionExchange, request);
            const actor = yield* encode(CallerIdentity, caller);
            if (yield* isRepeatedRequest(sql, request.request, { body, actor })) return;
            const snapshotBody = yield* encode(SnapshotReference, snapshot);
            const existingSnapshot = yield* read(sql, 'marketplace_snapshot', SnapshotReference, snapshot.id);
            if (existingSnapshot !== undefined && (yield* encode(SnapshotReference, existingSnapshot)) !== snapshotBody)
                return yield* failure('conflict');
            if ((yield* grant(sql, value.id)) !== undefined) return yield* failure('conflict');
            yield* sql`INSERT INTO marketplace_snapshot (id, body) VALUES (${snapshot.id}, ${snapshotBody}) ON CONFLICT (id) DO NOTHING`;
            const grantBody = yield* encode(ParticipantGrant, value);
            yield* sql`INSERT INTO marketplace_grant (id, body, revoked) VALUES (${value.id}, ${grantBody}, 0)`;
            yield* sql`INSERT INTO marketplace_request (id, body, actor) VALUES (${request.request}, ${body}, ${actor})`;
            yield* audit(sql, {
                id: `request:${request.request}`,
                scope: snapshot.scope,
                actor: caller.subject,
                at: yield* market.now,
                operation: 'provision',
                reference: value.id,
            });
        }
    );

/**
 * Revoke a matching grant under current owner authority and bind the idempotent request to its actor.
 *
 * @param market - The trusted marketplace client and clock.
 * @param input - The revocation request naming the grant, its scope and a request id.
 * @returns An effect that completes once the grant is revoked and the request and audit rows are written, or at once for an exact repeat.
 * @fails {MarketplaceFailure} With `denied` when the caller lacks owner authority or the grant is absent or out of scope, `conflict` when the request id was used differently, `invalid`, or `unavailable`.
 */
const revoke = (market: Market, input: RevokeParticipant) =>
    Effect.gen(
        /**
         * Authorize revocation before recognizing an exact repeat or atomically recording the new request.
         *
         * Bind replay recognition to the exact request and caller, not merely the grant's revoked bit.
         */ function* () {
            const { sql } = market;
            const request = yield* decode(RevokeParticipant, input);
            const caller = yield* operator(request.scope, 'revoke');
            const value = yield* grant(sql, request.grant);
            if (value === undefined || !sameScope(value.scope, request.scope)) return yield* failure('denied');
            const body = yield* encode(RevokeParticipant, request);
            const actor = yield* encode(CallerIdentity, caller);
            if (yield* isRepeatedRequest(sql, request.request, { body, actor })) return;
            yield* sql`UPDATE marketplace_grant SET revoked = 1 WHERE id = ${value.id}`;
            yield* sql`INSERT INTO marketplace_request (id, body, actor) VALUES (${request.request}, ${body}, ${actor})`;
            yield* audit(sql, {
                id: `request:${request.request}`,
                scope: request.scope,
                actor: caller.subject,
                at: yield* market.now,
                operation: 'revoke',
                reference: value.id,
            });
        }
    );

/**
 * Return a schema-validated bounded audit page only for the currently authorized exact exchange scope.
 *
 * @param sql - The trusted marketplace SQL client.
 * @param input - The audit query naming the exact exchange scope and page limit.
 * @returns Up to `limit` audit events for that scope in id order.
 * @fails {MarketplaceFailure} With `denied` when the caller is not an authorized participant, `invalid` for malformed input or stored events, or `unavailable`.
 */
const auditPage = (sql: SqlClient.SqlClient, input: MarketplaceAuditQuery) =>
    Effect.gen(
        /**
         * Check operator authority before reading scope-indexed audit records.
         *
         * Scope equality is encoded consistently with append; no cross-scope record scan is exposed.
         */ function* () {
            const request = yield* decode(MarketplaceAuditQuery, input);
            yield* operator(request.scope, 'audit');
            const key = yield* encode(ExchangeScope, request.scope);
            const rows = yield* sql<{
                body: string;
            }>`SELECT body FROM marketplace_audit WHERE scope_key = ${key} ORDER BY id LIMIT ${request.limit}`;
            return yield* Effect.forEach(
                rows,
                /**
                 * Validate persisted audit evidence rather than trusting the SQL result generic.
                 *
                 * @param row - One stored audit row.
                 * @returns The decoded audit event.
                 */
                (row) => decode(Schema.parseJson(MarketplaceAuditEvent), row.body)
            );
        }
    );

/**
 * Reject escaped, expired or foreign-connection use of one callback's transaction methods.
 *
 * @param connection - The callback's transaction connection, compared by identity.
 * @param token - The callback's private origin capability.
 * @param lifetime - The callback's lifetime flag, cleared when the callback ends.
 * @param lifetime.active - Whether the callback is still running.
 * @returns An effect that fails unless it runs inside the live callback on its own connection.
 */
const callbackFence = (connection: Connection, token: symbol, lifetime: { readonly active: boolean }) =>
    Effect.gen(
        /**
         * Reject escaped, expired or foreign-connection use of this callback's transaction methods.
         *
         * Connection identity alone is reusable; the private origin and active lifetime fence this specific callback.
         */ function* () {
            const current = yield* Effect.serviceOption(SqlClient.TransactionConnection);
            const origin = yield* Effect.serviceOption(Origin);
            if (
                !lifetime.active ||
                Option.isNone(current) ||
                current.value[0] !== connection ||
                Option.isNone(origin) ||
                origin.value !== token
            )
                return yield* failure('unavailable');
        }
    );

/**
 * Insert a validated intent and mark it pending until the same callback enqueues it.
 *
 * @param sql - The trusted marketplace SQL client.
 * @param pending - The callback's set of inserted but not yet enqueued commands.
 * @param input - The exchange intent to insert.
 * @returns An effect that completes once the intent is inserted and marked pending.
 * @fails {MarketplaceFailure} With `invalid` for a malformed intent, or `unavailable` when SQL fails.
 */
const insertIntent = (sql: SqlClient.SqlClient, pending: Set<string>, input: ExchangeIntent) =>
    Effect.gen(
        /**
         * Encode and insert intent metadata before tracking its required delivery staging.
         *
         * The callback cannot commit this insertion without subsequently staging its matching delivery.
         */ function* () {
            const value = yield* decode(ExchangeIntent, input);
            const body = yield* encode(ExchangeIntent, value);
            yield* sql`INSERT INTO marketplace_intent (id, grant_id, snapshot_id, body) VALUES (${value.command}, ${value.grant}, ${value.snapshot.id}, ${body})`;
            pending.add(value.command);
        }
    );

/**
 * Stage delivery and audit evidence only for an exactly matching persisted intent.
 *
 * @param market - The trusted marketplace client and clock.
 * @param pending - The callback's set of inserted but not yet enqueued commands.
 * @param input - The exchange intent to stage; it must equal the stored intent exactly.
 * @returns An effect that completes once the delivery and audit rows are inserted.
 * @fails {MarketplaceFailure} With `conflict` when no identical intent is stored, `invalid`, or `unavailable` when SQL fails.
 */
const enqueueIntent = (market: Market, pending: Set<string>, input: ExchangeIntent) =>
    Effect.gen(
        /**
         * Cross-check intent contents before atomically inserting delivery and clearing its pending marker.
         *
         * Only an exact persisted intent can satisfy the callback's insert-and-enqueue invariant.
         */ function* () {
            const { sql } = market;
            const value = yield* decode(ExchangeIntent, input);
            const stored = yield* read(sql, 'marketplace_intent', ExchangeIntent, value.command);
            if (
                stored === undefined ||
                (yield* encode(ExchangeIntent, stored)) !== (yield* encode(ExchangeIntent, value))
            )
                return yield* failure('conflict');
            yield* sql`INSERT INTO marketplace_delivery (command, state, attempt, available_at) VALUES (${value.command}, 'pending', 0, 0)`;
            yield* audit(sql, {
                id: `intent:${value.command}`,
                scope: value.snapshot.scope,
                actor: value.subject,
                at: yield* market.now,
                operation: 'stage',
                reference: value.command,
            });
            pending.delete(value.command);
        }
    );

/**
 * Build the transaction methods one callback may use, each rechecking callback ownership when it runs.
 *
 * @param market - The trusted marketplace client and clock.
 * @param checked - The callback's ownership recheck.
 * @param pending - The callback's set of inserted but not yet enqueued commands.
 * @returns The callback's transaction capability.
 */
const transactionMethods = (market: Market, checked: Checked, pending: Set<string>): MarketplaceTransaction => {
    const { sql } = market;
    return {
        /**
         * Read current revocation state only through this callback's live transaction capability.
         *
         * @param id - The identifier of the grant to read.
         * @returns The grant with its live revocation flag, or undefined when absent.
         * @fails {MarketplaceFailure} With `unavailable` outside the live callback, or `invalid` for a malformed body.
         */
        grant: (id) => checked(grant(sql, id)),
        /**
         * Read snapshot metadata without granting access to any private source payload.
         *
         * @param id - The identifier of the snapshot reference to read.
         * @returns The snapshot reference, or undefined when absent.
         * @fails {MarketplaceFailure} With `unavailable` outside the live callback, or `invalid` for a malformed body.
         */
        snapshot: (id) => checked(read(sql, 'marketplace_snapshot', SnapshotReference, id)),
        /**
         * Read the exact stored command intent through the current callback's connection.
         *
         * @param id - The intent command id.
         * @returns The stored intent, or undefined when absent.
         * @fails {MarketplaceFailure} With `unavailable` outside the live callback, or `invalid` for a malformed body.
         */
        intent: (id) => checked(read(sql, 'marketplace_intent', ExchangeIntent, id)),
        /**
         * Insert a validated intent and mark it pending until the same callback enqueues it.
         *
         * @param input - The exchange intent to insert.
         * @returns An effect that completes once the intent is inserted and marked pending.
         * @fails {MarketplaceFailure} With `invalid` for a malformed intent, or `unavailable` outside the live callback or when SQL fails.
         */
        insertIntent: (input) =>
            checked(insertIntent(sql, pending, input)).pipe(Effect.catchTag('SqlError', unavailable)),
        /**
         * Stage delivery and audit evidence only for an exactly matching persisted intent.
         *
         * @param input - The exchange intent to stage; it must equal the stored intent exactly.
         * @returns An effect that completes once the delivery and audit rows are inserted.
         * @fails {MarketplaceFailure} With `conflict` when no identical intent is stored, `invalid`, or `unavailable` outside the live callback or when SQL fails.
         */
        enqueue: (input) =>
            checked(enqueueIntent(market, pending, input)).pipe(Effect.catchTag('SqlError', unavailable)),
    };
};

/**
 * Expose callback-scoped metadata methods and require every inserted intent to be enqueued before commit.
 *
 * @param market - The trusted marketplace client and clock.
 * @returns The store's transaction operation.
 */
const callbackTransaction = (market: Market): MarketplaceStore['Type']['transaction'] => {
    /**
     * Run the callback with transaction methods valid only for its own lifetime and connection.
     *
     * @template A - The callback's success value.
     * @template E - The callback's typed failure.
     * @template R - The callback's required services.
     * @param use - The callback, given transaction methods valid only for its own lifetime and connection.
     * @returns The callback's result once the transaction commits.
     * @fails {MarketplaceFailure} With `unavailable` inside an ambient transaction, when the guard is missing, when SQL fails or when an inserted intent was never enqueued; the callback's own failures pass through.
     */
    const transaction: MarketplaceStore['Type']['transaction'] = (use) =>
        atomic(
            market.sql,
            Effect.gen(
                /**
                 * Bind transaction methods to one live callback, connection and private origin capability.
                 *
                 * Capturing a transaction object must not let a caller use it after callback completion or in another
                 * root.
                 */ function* () {
                    const connection = yield* Effect.serviceOption(SqlClient.TransactionConnection);
                    if (Option.isNone(connection)) return yield* failure('unavailable');
                    const token = Symbol();
                    const lifetime = { active: true };
                    const pending = new Set<string>();
                    const required = callbackFence(connection.value[0], token, lifetime);
                    /**
                     * Recheck callback ownership at execution time before running each captured SQL operation.
                     *
                     * @template A - The operation's success value.
                     * @template E - The operation's typed failure.
                     * @template R - The operation's required services.
                     * @param effect - The captured transaction operation.
                     * @returns The operation's result.
                     * @fails {MarketplaceFailure} With `unavailable` when the method escaped its callback, outlived it or runs on another connection.
                     */
                    const checked: Checked = (effect) => required.pipe(Effect.zipRight(effect));
                    const tx = transactionMethods(market, checked, pending);
                    return yield* use(tx).pipe(
                        Effect.provideService(Origin, token),
                        Effect.tap(
                            /**
                             * Reject successful callbacks that would leave an inserted intent without a delivery row.
                             *
                             * @returns Success when every inserted intent was enqueued, otherwise an `unavailable` failure.
                             */
                            () => (pending.size === 0 ? Effect.void : Effect.fail(failure('unavailable')))
                        ),
                        Effect.ensuring(
                            Effect.sync(
                                /** Invalidate every captured transaction method on success, failure or interruption. */ () => {
                                    lifetime.active = false;
                                }
                            )
                        )
                    );
                }
            )
        );
    return transaction;
};

/**
 * Decide whether a live grant no longer authorizes staging this intent at the given time.
 *
 * @param current - The live grant, already known to exist and be unrevoked.
 * @param value - The staged intent.
 * @param now - The database clock.
 * @returns True when the grant expired, is not a staging grant or names another participant, subject or scope.
 */
const isStaleGrant = (current: LiveGrant, value: ExchangeIntent, now: number) =>
    current.expiresAt <= now ||
    current.action !== 'stage' ||
    current.participantTenant !== value.tenant ||
    current.subject !== value.subject ||
    !sameScope(current.scope, value.snapshot.scope);

/**
 * Decide whether the caller is not the exact caller that staged the intent.
 *
 * @param caller - The current caller identity.
 * @param value - The staged intent.
 * @returns True when the tenant, subject or represented human differs.
 */
const isForeignCaller = (caller: CallerIdentity, value: ExchangeIntent) =>
    caller.tenant !== value.tenant ||
    caller.subject !== value.subject ||
    (caller.onBehalfOf ?? null) !== value.onBehalfOf;

/**
 * Revalidate snapshot, current grant, exact caller binding and staging authority before processing staged intent.
 *
 * @param market - The trusted marketplace client and clock.
 * @param value - The staged intent to revalidate.
 * @returns An effect that succeeds when the snapshot, grant, caller and staging authority are all still valid.
 * @fails {MarketplaceFailure} With `invalid` when the snapshot reference changed, `denied` when the grant is revoked, expired, mismatched or the caller differs, or the authority's own failure.
 */
const live = (market: Market, value: ExchangeIntent) =>
    Effect.gen(
        /**
         * Verify immutable reference agreement and current staging authority, including expiration after policy
         * evaluation.
         *
         * A policy check can suspend; grant validity must still hold when it returns before new evidence is recorded.
         */ function* () {
            const current = yield* grant(market.sql, value.grant);
            const reference = yield* read(market.sql, 'marketplace_snapshot', SnapshotReference, value.snapshot.id);
            if (
                reference === undefined ||
                (yield* encode(SnapshotReference, reference)) !== (yield* encode(SnapshotReference, value.snapshot))
            )
                return yield* failure('invalid');
            const caller = yield* Caller;
            if (current === undefined || current.revoked) return yield* failure('denied');
            if (isStaleGrant(current, value, yield* market.now) || isForeignCaller(caller, value))
                return yield* failure('denied');
            yield* (yield* MarketplaceAuthority).authorize(caller, value.snapshot, 'stage');
            if (current.expiresAt <= (yield* market.now)) return yield* failure('denied');
        }
    );

/**
 * Load an intent only for the authorized processing operator who exactly matches its original staged caller.
 *
 * @param sql - The trusted marketplace SQL client.
 * @param command - The intent command id.
 * @returns The stored intent.
 * @fails {MarketplaceFailure} With `denied` when the intent is absent or the caller is not its original staging caller, or the operator policy's failure.
 */
const processing = (sql: SqlClient.SqlClient, command: string) =>
    Effect.gen(
        /**
         * Resolve the stored command and reject a different tenant, subject or represented human.
         *
         * Generic process permission does not permit adopting another caller's staged command.
         */ function* () {
            const value = yield* read(sql, 'marketplace_intent', ExchangeIntent, command);
            if (value === undefined) return yield* failure('denied');
            const caller = yield* operator(value.snapshot.scope, 'process');
            if (isForeignCaller(caller, value)) return yield* failure('denied');
            return value;
        }
    );

/**
 * Record a terminal local delivery state and audit metadata in the enclosing guarded transaction.
 *
 * @param market - The trusted marketplace client and clock.
 * @param value - The intent whose delivery stops progressing.
 * @param operation - The terminal state: `blocked` for lost authority, `exhausted` for spent attempts.
 * @param key - The unique suffix of the audit event id.
 * @returns An effect that completes once the delivery state and audit row are written.
 * @fails {MarketplaceFailure} With `invalid` when the audit event cannot be encoded.
 */
const block = (market: Market, value: ExchangeIntent, operation: 'blocked' | 'exhausted', key: string) =>
    Effect.gen(
        /**
         * Clear the worker lease together with evidence explaining why this intent no longer progresses.
         *
         * Persist the terminal transition and its audit event under the same atomic owner.
         */ function* () {
            yield* market.sql`UPDATE marketplace_delivery SET state = ${operation}, lease = NULL, lease_until = NULL WHERE command = ${value.command}`;
            yield* audit(market.sql, {
                id: `block:${key}`,
                scope: value.snapshot.scope,
                actor: value.subject,
                at: yield* market.now,
                operation,
                reference: value.command,
            });
        }
    );

/** Delivery states that no longer accept claims. */
const terminalStates = ['recorded', 'blocked', 'exhausted'];

/**
 * Allocate a fresh identifier within the closed availability channel.
 *
 * @returns An effect producing a UUIDv7.
 * @fails {MarketplaceFailure} With `unavailable` when identifier generation fails.
 */
const freshKey = () =>
    uuidV7.pipe(
        Effect.mapError(
            /**
             * Keep identifier generation failures within the closed availability channel.
             *
             * @returns A MarketplaceFailure with the `unavailable` reason.
             */
            () => failure('unavailable')
        )
    );

/** The delivery columns a claim reads. */
interface ClaimRow {
    /** The delivery state. */
    readonly state: string;
    /** The attempts used so far. */
    readonly attempt: number | string;
    /** The attempt budget fixed by the first claim, or null before it. */
    readonly max_attempts: number | string | null;
    /** The current lease's expiry, or null without a lease. */
    readonly lease_until: number | string | null;
    /** The earliest time the delivery may be claimed again. */
    readonly available_at: number | string;
}

/**
 * Decide whether a delivery is terminal, not yet due or still held by a live lease.
 *
 * @param row - The delivery row.
 * @param time - The database clock.
 * @returns True when the delivery cannot be claimed now.
 */
const isUnclaimable = (row: ClaimRow, time: number) =>
    terminalStates.includes(row.state) ||
    Number(row.available_at) > time ||
    (row.state === 'running' && Number(row.lease_until) > time);

/**
 * Claim an eligible command with live authority and a bounded retry lease; denial may persist a blocked state.
 *
 * @param market - The trusted marketplace client and clock.
 * @param input - The claim request naming the command, the lease length and the attempt budget.
 * @returns The committed outcome: a denial to surface after commit, or the new claim or undefined.
 * @fails {MarketplaceFailure} With `conflict` when the attempt budget changed, `invalid`, or `unavailable`.
 */
const claimDelivery = (market: Market, input: ClaimExchange) =>
    Effect.gen(
        /**
         * Serialize live authorization, terminal-state admission and fresh lease allocation for one delivery.
         *
         * Return denial as data until commit so a blocking transition is retained rather than rolled back.
         */ function* () {
            const { sql } = market;
            const request = yield* decode(ClaimExchange, input);
            const value = yield* processing(sql, request.command);
            const [row] =
                yield* sql<ClaimRow>`SELECT state, attempt, max_attempts, lease_until, available_at FROM marketplace_delivery WHERE command = ${request.command}`;
            if (row === undefined) return yield* failure('unavailable');
            const authorization = yield* live(market, value).pipe(Effect.either);
            if (Either.isLeft(authorization)) {
                if (authorization.left.reason !== 'denied') return yield* authorization.left;
                if (!terminalStates.includes(row.state)) yield* block(market, value, 'blocked', yield* freshKey());
                return authorization;
            }
            if (row.max_attempts !== null && Number(row.max_attempts) !== request.maxAttempts)
                return yield* failure('conflict');
            const time = yield* market.now;
            const attempt = Number(row.attempt);
            if (isUnclaimable(row, time)) return Either.right(undefined);
            const token = yield* freshKey();
            if (attempt >= request.maxAttempts) {
                yield* block(market, value, 'exhausted', token);
                return Either.right(undefined);
            }
            const until = yield* decode(EpochMillis, time + request.leaseMs);
            const claim: ExchangeClaim = {
                command: request.command,
                lease: token,
                attempt: attempt + 1,
            };
            yield* sql`UPDATE marketplace_delivery SET state = 'running', lease = ${token}, lease_until = ${until}, attempt = ${claim.attempt}, max_attempts = ${request.maxAttempts} WHERE command = ${request.command}`;
            yield* audit(sql, {
                id: `claim:${token}`,
                scope: value.snapshot.scope,
                actor: value.subject,
                at: time,
                operation: 'claim',
                reference: value.command,
            });
            return Either.right(claim);
        }
    );

/** The delivery columns a settlement reads. */
interface SettleRow {
    /** The delivery state. */
    readonly state: string;
    /** The current lease token, or null without a lease. */
    readonly lease: string | null;
    /** The current lease's expiry, or null without a lease. */
    readonly lease_until: string | number | null;
    /** The attempts used so far. */
    readonly attempt: string | number;
    /** The attempt budget fixed by the first claim. */
    readonly max_attempts: string | number;
}

/**
 * Decide whether the delivery is not running under exactly the presented lease and attempt.
 *
 * @param row - The delivery row.
 * @param claim - The claim being settled.
 * @returns True when the lease or attempt no longer matches.
 */
const isForeignLease = (row: SettleRow, claim: ExchangeClaim) =>
    row.state !== 'running' || row.lease !== claim.lease || Number(row.attempt) !== claim.attempt;

/**
 * Derive the recorded delivery state, exhausting a retry that has used its whole attempt budget.
 *
 * @param outcome - The settlement outcome the worker reported.
 * @param row - The delivery row being settled.
 * @returns The state to record.
 */
const settledState = (outcome: SettleExchange['outcome'], row: SettleRow) =>
    outcome.state === 'retry' && Number(row.attempt) >= Number(row.max_attempts) ? 'exhausted' : outcome.state;

/**
 * Settle an exact live lease or recognize an exact authorized repeat; recheck expiration after policy waits.
 *
 * @param market - The trusted marketplace client and clock.
 * @param input - The settlement naming the claim and its outcome.
 * @returns The committed outcome: a denial to surface after commit, or success.
 * @fails {MarketplaceFailure} With `conflict` when the lease is stale, expired or settled differently, `invalid`, or `unavailable`.
 */
const settleDelivery = (market: Market, input: SettleExchange) =>
    Effect.gen(
        /**
         * Verify caller, prior evidence and current lease before committing an outcome and audit event together.
         *
         * Live policy may take time; an expired fence cannot record new evidence.
         */ function* () {
            const { sql } = market;
            const request = yield* decode(SettleExchange, input);
            const value = yield* processing(sql, request.claim.command);
            const body = yield* encode(SettleExchange, request);
            const [previous] = yield* sql<{
                body: string;
            }>`SELECT body FROM marketplace_settlement WHERE lease = ${request.claim.lease}`;
            if (previous !== undefined) {
                yield* live(market, value);
                if (previous.body !== body) return yield* failure('conflict');
                return Either.right(undefined);
            }
            const [row] =
                yield* sql<SettleRow>`SELECT state, lease, lease_until, attempt, max_attempts FROM marketplace_delivery WHERE command = ${request.claim.command}`;
            if (
                row === undefined ||
                isForeignLease(row, request.claim) ||
                Number(row.lease_until) <= (yield* market.now)
            )
                return yield* failure('conflict');
            const authorization = yield* live(market, value).pipe(Effect.either);
            if (Either.isLeft(authorization)) {
                if (authorization.left.reason !== 'denied') return yield* authorization.left;
                yield* block(market, value, 'blocked', `settle:${request.claim.lease}`);
                return authorization;
            }
            if (Number(row.lease_until) <= (yield* market.now)) return yield* failure('conflict');
            const state = settledState(request.outcome, row);
            const availableAt = request.outcome.state === 'retry' ? request.outcome.availableAt : 0;
            yield* sql`UPDATE marketplace_delivery SET state = ${state}, available_at = ${availableAt}, lease = NULL, lease_until = NULL WHERE command = ${request.claim.command}`;
            yield* sql`INSERT INTO marketplace_settlement (lease, command, body) VALUES (${request.claim.lease}, ${request.claim.command}, ${body})`;
            yield* audit(sql, {
                id: `settle:${request.claim.lease}`,
                scope: value.snapshot.scope,
                actor: value.subject,
                at: yield* market.now,
                operation: state,
                reference: value.command,
            });
            return Either.right(undefined);
        }
    );

/**
 * Surface a committed denial, or the committed success value, only after the transaction outcome is durable.
 *
 * @template A - The committed success value.
 * @param result - The committed outcome, a denial or a success value.
 * @returns An effect that fails with the committed denial or succeeds with the value.
 */
const afterCommit = <A>(result: Either.Either<A, MarketplaceFailure>) => result;

/**
 * Capture one trusted marketplace database, never a caller-selected tenant client.
 * Global guard serializes grant revocation, staging and local outbox transitions in this database only.
 *
 * @param dialect - The SQL engine of the marketplace database, which selects the database clock query.
 * @returns A layer providing the marketplace store, administration and local outbox on one client.
 * @since 0.0.1
 * @example
 * const program = Effect.provide(stageExchange, marketplace('postgres'));
 */
export const marketplace = (
    dialect: Dialect
): Layer.Layer<MarketplaceStore | MarketplaceAdministration | MarketplaceOutbox, never, SqlClient.SqlClient> =>
    Layer.unwrapEffect(
        Effect.gen(
            /**
             * Capture the trusted marketplace client and compose administration, staging and local delivery
             * capabilities.
             *
             * Every local capability closes over this trusted database; requests cannot substitute a tenant-selected
             * client.
             */ function* () {
                const sql = yield* SqlClient.SqlClient;
                const market: Market = { sql, now: databaseNow(sql, dialect) };
                const administration = MarketplaceAdministration.of({
                    /**
                     * Idempotently provision matching snapshot/grant metadata under owner authority and a guarded audit write.
                     *
                     * @param input - The provisioning request with its snapshot, grant and request id.
                     * @returns An effect that completes once the snapshot, grant, request and audit rows are written, or at once for an exact repeat.
                     * @fails {MarketplaceFailure} With `denied` when the caller lacks owner authority, `invalid` for mismatched scopes, a revoked or expired grant or a foreign participant, `conflict` when the request id, snapshot or grant was already used differently, or `unavailable`.
                     */
                    provision: (input) => safe(atomic(sql, provision(market, input))),
                    /**
                     * Revoke a matching grant under current owner authority and bind the idempotent request to its actor.
                     *
                     * @param input - The revocation request naming the grant, its scope and a request id.
                     * @returns An effect that completes once the grant is revoked and the request and audit rows are written, or at once for an exact repeat.
                     * @fails {MarketplaceFailure} With `denied` when the caller lacks owner authority or the grant is absent or out of scope, `conflict` when the request id was used differently, `invalid`, or `unavailable`.
                     */
                    revoke: (input) => safe(atomic(sql, revoke(market, input))),
                    /**
                     * Return a schema-validated bounded audit page only for the currently authorized exact exchange scope.
                     *
                     * @param input - The audit query naming the exact exchange scope and page limit.
                     * @returns Up to `limit` audit events for that scope in id order.
                     * @fails {MarketplaceFailure} With `denied` when the caller is not an authorized participant, `invalid` for malformed input or stored events, or `unavailable`.
                     */
                    audit: (input) => safe(atomic(sql, auditPage(sql, input))),
                });
                const store = MarketplaceStore.of({ transaction: callbackTransaction(market) });
                const outbox = MarketplaceOutbox.of({
                    /**
                     * Claim an eligible command with live authority and a bounded retry lease; denial may persist a blocked state.
                     *
                     * @param input - The claim request naming the command, the lease length and the attempt budget.
                     * @returns The new claim, or undefined when nothing is eligible or the attempts were exhausted.
                     * @fails {MarketplaceFailure} With `denied` after recording a blocked state when live authority is lost, `conflict` when the attempt budget changed, `invalid`, or `unavailable`.
                     */
                    claim: (input) => safe(atomic(sql, claimDelivery(market, input))).pipe(Effect.flatMap(afterCommit)),
                    /**
                     * Settle an exact live lease or recognize an exact authorized repeat; recheck expiration after policy waits.
                     *
                     * @param input - The settlement naming the claim and its outcome.
                     * @returns An effect that completes once the outcome is recorded, or at once for an exact repeat.
                     * @fails {MarketplaceFailure} With `conflict` when the lease is stale, expired or settled differently, `denied` after recording a blocked state when live authority is lost, `invalid`, or `unavailable`.
                     */
                    settle: (input) =>
                        safe(atomic(sql, settleDelivery(market, input))).pipe(Effect.flatMap(afterCommit)),
                });
                return Layer.mergeAll(
                    Layer.succeed(MarketplaceStore, store),
                    Layer.succeed(MarketplaceAdministration, administration),
                    Layer.succeed(MarketplaceOutbox, outbox)
                );
            }
        )
    );
