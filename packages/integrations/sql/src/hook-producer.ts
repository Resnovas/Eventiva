/**
 * @file packages/integrations/sql/src/hook-producer.ts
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
import type { SqlError } from '@effect/sql/SqlError';
import {
    HookDenied,
    HookOutbox,
    HookOutboxFailure,
    HookProducer,
    HookProducerAttempt,
    HookProducerBinding,
    HookProducerPolicy,
    HookProducerStatus,
    HookProducerTarget,
} from '@eventiva/contracts/hook';
import type { TenantId } from '@eventiva/contracts/ids';
import { CurrentTenant } from '@eventiva/contracts/storage';
import { Context, Effect, Layer, Option, Schema } from 'effect';
import { hookContext } from './hook.ts';
import type { Dialect } from './migrations.ts';
import { type TransactionScope, transactionScope } from './transaction.ts';
import { uuidV7 } from './values.ts';

/**
 * Emit bounded adapter failures, never SQL/policy text or rejected values.
 *
 * @param reason - The bounded outbox failure reason to report.
 * @returns A HookOutboxFailure carrying only that reason.
 */
const failure = (reason: HookOutboxFailure['reason']) => new HookOutboxFailure({ reason });
/**
 * Decode policy and retained SQL metadata before granting it producer meaning.
 *
 * @template A - The decoded value.
 * @template I - The encoded form the schema accepts.
 * @template Input - The static type of the supplied value, which is still decoded as unknown.
 * @param schema - The schema the value must satisfy.
 * @param input - The policy output or retained SQL value to decode.
 * @returns The decoded value.
 * @fails {HookOutboxFailure} With `invalid` when the value does not decode.
 */
const decode = <A, I, Input>(schema: Schema.Schema<A, I>, input: Input) =>
    Schema.decodeUnknown(schema)(input).pipe(
        Effect.mapError(
            /**
             * Discard rejected metadata and parser diagnostics at the persistence boundary.
             *
             * @returns A HookOutboxFailure with the `invalid` reason.
             */
            () => failure('invalid')
        )
    );
/**
 * Sanitize infrastructure defects while preserving typed denial/conflict and interruption.
 *
 * @template A - The work's success value.
 * @template E - The work's typed failure other than SQL errors.
 * @template R - The work's required services.
 * @param effect - The producer work whose SQL errors and defects are sanitized.
 * @returns The work's result.
 * @fails {HookOutboxFailure} With `unavailable` when SQL fails or the work dies; other typed failures pass through.
 */
const safe = <A, E, R>(effect: Effect.Effect<A, E | SqlError, R>) =>
    effect.pipe(
        Effect.catchTag(
            'SqlError',
            /**
             * Never expose SQL text or connection details through producer errors.
             *
             * @returns A failure with the `unavailable` reason.
             */
            () => Effect.fail(failure('unavailable'))
        ),
        Effect.catchAllDefect(
            /**
             * A defective authority must fail closed without retaining its cause.
             *
             * @returns A failure with the `unavailable` reason.
             */
            () => Effect.fail(failure('unavailable'))
        )
    );

/** Refuse any ambient transaction that could swallow a durable intent commit. */
const outside = Effect.gen(
    /** Fail with `transaction-active` when a SQL transaction connection is already in scope. */ function* () {
        if (Option.isSome(yield* Effect.serviceOption(SqlClient.TransactionConnection)))
            return yield* failure('transaction-active');
    }
);

/** The identity and capabilities one producer incarnation captured at layer build. */
interface Producer {
    /** The tenant SQL client the journal lives in. */
    readonly sql: SqlClient.SqlClient;
    /** The captured tenant every attempt belongs to. */
    readonly tenant: TenantId;
    /** The decoded logical runtime name that scopes every attempt. */
    readonly runtime: string;
    /** The fresh incarnation id this layer build recorded. */
    readonly incarnation: string;
    /** The paired transaction owner shared with the outbox. */
    readonly owner: TransactionScope;
    /** The existing paired outbox that stages committed facts. */
    readonly outbox: HookOutbox['Type'];
}

/** A retained attempt with its recorded status. */
interface Retained {
    /** The decoded attempt body. */
    readonly attempt: HookProducerAttempt;
    /** The recorded status. */
    readonly status: HookProducerStatus;
}

/**
 * Serialize tenant facts across incarnations, retaining locks through the paired commit.
 *
 * @template A - The work's success value.
 * @template E - The work's typed failure.
 * @template R - The work's required services.
 * @param producer - The captured producer identity and capabilities.
 * @param effect - The journal work to run while the tenant journal head row is locked.
 * @returns The work's result once the paired transaction and its staged publication commit.
 * @fails {HookOutboxFailure} With `transaction-active` inside an ambient transaction, or `unavailable` when the paired storage transaction fails.
 */
const atomic = <A, E, R>(producer: Producer, effect: Effect.Effect<A, E, R>) =>
    Effect.gen(
        /**
         * Own a standalone transaction so confirmation and publication share one outcome.
         *
         * The paired owner prevents an unrelated outer transaction from absorbing this commit.
         */ function* () {
            const { sql, tenant } = producer;
            yield* outside;
            return yield* producer.owner.storage.transaction(
                Effect.gen(
                    /** Lock the tenant journal head before staging into the existing feed. */ function* () {
                        yield* sql`INSERT INTO hook_producer_head (tenant, sequence) VALUES (${tenant}, 0) ON CONFLICT (tenant) DO NOTHING`;
                        yield* sql`UPDATE hook_producer_head SET sequence = sequence WHERE tenant = ${tenant}`;
                        return yield* effect;
                    }
                )
            );
        }
    ).pipe(
        Effect.catchTag(
            'StorageFailure',
            /**
             * Hide storage internals while preserving failed atomic publication.
             *
             * @returns A failure with the `unavailable` reason.
             */
            () => Effect.fail(failure('unavailable'))
        )
    );

/**
 * Read only the captured tenant/logical runtime; validate retained body against its key.
 *
 * @param producer - The captured producer identity and capabilities.
 * @param request - The attempt id, decoded as a UUID.
 * @returns The retained attempt and its status, or undefined when none exists for this tenant.
 * @fails {HookOutboxFailure} With `invalid` for a malformed id or row, or `conflict` when the body names another id or tenant.
 * @fails {HookDenied} With `policy-denied` when the attempt belongs to another logical runtime.
 */
const read = (producer: Producer, request: string) =>
    Effect.gen(
        /**
         * Decode retained intent only within its captured tenant and logical-runtime boundary.
         *
         * Logical-runtime isolation must not disclose another runtime's attempt existence.
         */ function* () {
            const { sql, tenant } = producer;
            const id = yield* decode(Schema.UUID, request);
            const [row] = yield* sql<{
                body: string;
                state: string;
            }>`SELECT body, state FROM hook_producer_attempt WHERE tenant = ${tenant} AND request = ${id}`;
            if (row === undefined) return undefined;
            const attempt = yield* decode(Schema.parseJson(HookProducerAttempt), row.body);
            const status = yield* decode(HookProducerStatus, row.state);
            if (attempt.id !== id || attempt.tenant !== tenant) return yield* failure('conflict');
            if (attempt.runtime !== producer.runtime) return yield* new HookDenied({ reason: 'policy-denied' });
            const retained: Retained = { attempt, status };
            return retained;
        }
    );

/**
 * Release attempt metadata only after fresh trusted producer authorization.
 *
 * @param producer - The captured producer identity and capabilities.
 * @param request - The attempt id to inspect.
 * @param operation - The producer operation the policy is asked to authorize.
 * @returns The retained attempt and its status.
 * @fails {HookOutboxFailure} With `transaction-active`, `invalid` or `conflict` as for the retained read.
 * @fails {HookDenied} When the attempt is absent, foreign or not authorized for the operation.
 */
const inspect = (producer: Producer, request: string, operation: 'inspect' | 'confirm' | 'reconcile') =>
    Effect.gen(
        /**
         * Reauthorize each retained attempt without distinguishing absent and foreign identities.
         *
         * Reading SQL is not permission to disclose an attempt or assert its outcome.
         */ function* () {
            yield* outside;
            const current = yield* read(producer, request);
            if (current === undefined) return yield* new HookDenied({ reason: 'policy-denied' });
            yield* (yield* HookProducerPolicy).authorize(current.attempt, operation);
            return current;
        }
    );

/**
 * Key the fact a committed attempt publishes, so a readiness generation is published once per incarnation.
 *
 * @param projection - The bound observation the fact carries.
 * @param incarnation - The incarnation that began the attempt.
 * @param id - The attempt id.
 * @returns The readiness key for a `platform.ready` projection, otherwise the attempt id.
 */
const factKeyOf = (projection: HookProducerBinding['projection'], incarnation: string, id: string) =>
    projection.kind === 'platform.ready' ? JSON.stringify([incarnation, 'ready', projection.generation]) : id;

/**
 * Stage the original committed fact into the paired outbox at the next tenant journal sequence.
 *
 * @param producer - The captured producer identity and capabilities.
 * @param attempt - The attempt being committed.
 * @returns An effect that completes once the fact is staged.
 * @fails {HookOutboxFailure} With `conflict` when the fact was already committed, or `invalid` for a malformed sequence.
 */
const stageCommittedFact = (producer: Producer, attempt: HookProducerAttempt) =>
    Effect.gen(
        /**
         * Refuse duplicate facts, then advance the journal head and stage the persisted binding.
         *
         * No supplied event/classification fields: the persisted policy binding is authoritative.
         */ function* () {
            const { sql, tenant } = producer;
            const projection = attempt.binding.projection;
            const factKey = factKeyOf(projection, attempt.incarnation, attempt.id);
            const duplicate =
                yield* sql`SELECT request FROM hook_producer_attempt WHERE tenant = ${tenant} AND fact_key = ${factKey} AND state = 'committed'`;
            if (duplicate.length !== 0) return yield* failure('conflict');
            const [head] = yield* sql<{
                sequence: string | number;
            }>`UPDATE hook_producer_head SET sequence = sequence + 1 WHERE tenant = ${tenant} RETURNING sequence`;
            const sequence = yield* decode(
                Schema.NumberFromString.pipe(
                    Schema.int(),
                    Schema.positive(),
                    Schema.lessThanOrEqualTo(Number.MAX_SAFE_INTEGER)
                ),
                String(head?.sequence)
            );
            yield* producer.outbox.stage(
                {
                    format: 1,
                    id: attempt.id,
                    commit: attempt.id,
                    tenant,
                    resource: 'kernel.lifecycle',
                    resourceId: attempt.incarnation,
                    purpose: attempt.binding.purpose,
                    profile: attempt.binding.profile,
                    operation: attempt.binding.operation,
                    sequence,
                    projection,
                },
                []
            );
        }
    );

/**
 * Compare immutable intent under lock, then commit its status and original fact together.
 *
 * @param producer - The captured producer identity and capabilities.
 * @param attempt - The attempt as previously read; it must still match the stored body exactly.
 * @param next - The status to record.
 * @returns The status now recorded, which is the existing status when the attempt was already resolved the same way.
 * @fails {HookOutboxFailure} With `conflict` for a changed attempt, a contradictory resolution or a duplicate committed fact, or `invalid` or `unavailable` from the journal.
 */
const settle = (producer: Producer, attempt: HookProducerAttempt, next: HookProducerStatus) =>
    atomic(
        producer,
        Effect.gen(
            /** Fence stale resolutions and atomically stage only the original committed fact. */ function* () {
                const current = yield* read(producer, attempt.id);
                if (current === undefined || JSON.stringify(current.attempt) !== JSON.stringify(attempt))
                    return yield* failure('conflict');
                if (current.status !== 'unresolved') {
                    if (next !== 'unresolved' && next !== current.status) return yield* failure('conflict');
                    return current.status;
                }
                if (next === 'unresolved') return next;
                if (next === 'committed') yield* stageCommittedFact(producer, attempt);
                yield* producer.sql`UPDATE hook_producer_attempt SET state = ${next} WHERE tenant = ${producer.tenant} AND request = ${attempt.id}`;
                return next;
            }
        )
    );

/**
 * Decide whether the policy's binding projects something other than the requested target.
 *
 * @param target - The decoded producer target.
 * @param projection - The projection the policy bound.
 * @param incarnation - The incarnation beginning the attempt.
 * @returns True when the projection does not describe exactly this target.
 */
const isForeignProjection = (
    target: HookProducerTarget,
    projection: HookProducerBinding['projection'],
    incarnation: string
) =>
    target.kind === 'module.lifecycle'
        ? projection.kind !== 'module.lifecycle' ||
          projection.identity.module !== target.module ||
          projection.operation !== target.operation ||
          (projection.from === projection.to && target.operation !== 'update')
        : projection.kind !== 'platform.ready' ||
          projection.runtimeId !== incarnation ||
          projection.generation !== target.generation;

/**
 * Resolve competing admissions under the tenant lock before inserting intent.
 *
 * @param producer - The captured producer identity and capabilities.
 * @param attempt - The decoded attempt to admit.
 * @returns The attempt, its status and `fresh`, which is true only when this call inserted it.
 * @fails {HookOutboxFailure} With `conflict` when a different attempt won the race, or `transaction-active`, `invalid` or `unavailable`.
 */
const admit = (producer: Producer, attempt: HookProducerAttempt) =>
    atomic(
        producer,
        Effect.gen(
            /**
             * Recheck freshness under the lock and insert the unresolved intent.
             *
             * Another admission can win after the preflight read; only the locked recheck decides freshness.
             */ function* () {
                const { sql, tenant, incarnation } = producer;
                const factKey = factKeyOf(attempt.binding.projection, incarnation, attempt.id);
                const raced = yield* read(producer, attempt.id);
                if (raced !== undefined) {
                    if (JSON.stringify(raced.attempt) !== JSON.stringify(attempt)) return yield* failure('conflict');
                    return { ...raced, fresh: false };
                }
                yield* sql`INSERT INTO hook_producer_attempt (tenant, request, incarnation, body, state, fact_key) VALUES (${tenant}, ${attempt.id}, ${incarnation}, ${JSON.stringify(attempt)}, 'unresolved', ${factKey})`;
                return { attempt, status: 'unresolved' as const, fresh: true };
            }
        )
    );

/**
 * Only the first durable admission permits callback execution; duplicates never do.
 *
 * @param producer - The captured producer identity and capabilities.
 * @param request - The caller-chosen attempt id, decoded as a UUID.
 * @param input - The producer target the attempt is for.
 * @returns The attempt, its status and `fresh`, which is true only for the first durable admission.
 * @fails {HookOutboxFailure} With `transaction-active`, `invalid`, `conflict` or `unavailable` when admission cannot be recorded.
 * @fails {HookDenied} When the policy refuses the binding or inspection.
 */
const begin = (producer: Producer, request: string, input: HookProducerTarget) =>
    Effect.gen(
        /**
         * Bind authoritative intent before granting exactly one first-invocation admission.
         *
         * Duplicates retain their original binding instead of reclassifying a prior callback.
         */ function* () {
            const { tenant, runtime, incarnation } = producer;
            yield* outside;
            const id = yield* decode(Schema.UUID, request);
            const target = yield* decode(HookProducerTarget, input);
            const policy = yield* HookProducerPolicy;
            const previous = yield* read(producer, id);
            if (previous !== undefined) {
                yield* policy.authorize(previous.attempt, 'inspect');
                if (JSON.stringify(previous.attempt.target) !== JSON.stringify(target))
                    return yield* failure('conflict');
                return { ...previous, fresh: false };
            }
            const binding = yield* decode(
                HookProducerBinding,
                yield* policy.bind(tenant, runtime, incarnation, target)
            );
            if (isForeignProjection(target, binding.projection, incarnation)) return yield* failure('invalid');
            const attempt = yield* decode(HookProducerAttempt, {
                id,
                tenant,
                runtime,
                incarnation,
                target,
                binding,
            });
            return yield* admit(producer, attempt);
        }
    );

/**
 * Only the originating incarnation may directly confirm its mutation owner's result.
 *
 * @param producer - The captured producer identity and capabilities.
 * @param request - The attempt id to confirm.
 * @returns The recorded status, `committed` once the fact has been staged.
 * @fails {HookOutboxFailure} With `conflict` when another incarnation began the attempt or the resolution contradicts it, or `transaction-active`, `invalid` or `unavailable`.
 * @fails {HookDenied} When the attempt is absent, foreign or not authorized for confirmation.
 */
const confirm = (producer: Producer, request: string) =>
    Effect.gen(
        /**
         * Confirm only this incarnation's mutation-owner evidence, never a predecessor's.
         *
         * An unfenced restarted process cannot assert that its predecessor's callback committed.
         */ function* () {
            const current = yield* inspect(producer, request, 'confirm');
            if (current.attempt.incarnation !== producer.incarnation) return yield* failure('conflict');
            return yield* settle(producer, current.attempt, 'committed');
        }
    );

/**
 * Query authoritative status outside SQL, then fence contradictory concurrent decisions.
 *
 * @param producer - The captured producer identity and capabilities.
 * @param request - The attempt id to reconcile.
 * @returns The recorded status after the policy's authoritative lookup.
 * @fails {HookOutboxFailure} With `conflict` for a contradictory concurrent resolution, or `transaction-active`, `invalid` or `unavailable`.
 * @fails {HookDenied} When the attempt is absent, foreign or not authorized for reconciliation.
 */
const reconcile = (producer: Producer, request: string) =>
    Effect.gen(
        /**
         * Obtain status outside SQL and settle it without invoking the original callback.
         *
         * Status lookup may perform external IO; never hold the journal lock across it.
         */ function* () {
            const current = yield* inspect(producer, request, 'reconcile');
            if (current.status !== 'unresolved') return current.status;
            const next = yield* decode(
                HookProducerStatus,
                yield* (yield* HookProducerPolicy).reconcile(current.attempt)
            );
            return yield* settle(producer, current.attempt, next);
        }
    );

/**
 * Explicit trusted-host opt-in, not application bootstrap or a plugin capability.
 * One build persists one NEW incarnation. No callback executes inside a SQL transaction.
 * The existing paired outbox is the sole publisher; this is not another delivery engine.
 *
 * @param dialect - The SQL engine of the tenant client.
 * @param logicalRuntime - The dotted lower-case runtime name, at most 128 characters, that scopes every attempt.
 * @returns A scoped layer providing the HookProducer for the current tenant.
 * @fails {HookOutboxFailure} With `invalid` for a malformed runtime name, `transaction-active` inside an ambient transaction, or `unavailable` when the incarnation cannot be recorded.
 * @since 0.0.1
 * @example
 * const layer = hookProducer('postgres', 'eventiva.server');
 */
export const hookProducer = (dialect: Dialect, logicalRuntime: string) =>
    Layer.scoped(
        HookProducer,
        safe(
            Effect.gen(
                /**
                 * Capture authenticated storage ownership and persist one fresh incarnation per layer build.
                 *
                 * Capture identity once so later callers cannot switch the journal's tenant or connection.
                 */ function* () {
                    const sql = yield* SqlClient.SqlClient;
                    const tenant = (yield* CurrentTenant).id;
                    const runtime = yield* decode(
                        Schema.String.pipe(Schema.pattern(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)*$/), Schema.maxLength(128)),
                        logicalRuntime
                    );
                    yield* outside;
                    const incarnation = yield* uuidV7.pipe(
                        Effect.mapError(
                            /**
                             * Keep UUID acquisition failures bounded and non-sensitive.
                             *
                             * @returns A HookOutboxFailure with the `unavailable` reason.
                             */
                            () => failure('unavailable')
                        )
                    );
                    yield* sql`INSERT INTO hook_runtime (tenant, incarnation, logical_runtime) VALUES (${tenant}, ${incarnation}, ${runtime})`;
                    const owner = yield* transactionScope(dialect, 'hook-foreign-transaction');
                    const outbox = Context.get(yield* hookContext(dialect, owner), HookOutbox);
                    const producer: Producer = { sql, tenant, runtime, incarnation, owner, outbox };
                    return HookProducer.of({
                        runtime: { logical: runtime, incarnation },
                        /**
                         * Only the first durable admission permits callback execution; duplicates never do.
                         *
                         * @param request - The caller-chosen attempt id, decoded as a UUID.
                         * @param input - The producer target the attempt is for.
                         * @returns The attempt, its status and `fresh`, which is true only for the first durable admission.
                         * @fails {HookOutboxFailure} With `transaction-active`, `invalid`, `conflict` or `unavailable` when admission cannot be recorded.
                         * @fails {HookDenied} When the policy refuses the binding or inspection.
                         */
                        begin: (request, input) => safe(begin(producer, request, input)),
                        /**
                         * Read status without issuing or inferring any operation outcome.
                         *
                         * @param request - The attempt id to inspect.
                         * @returns The retained attempt and its status.
                         * @fails {HookOutboxFailure} With `transaction-active`, `invalid`, `conflict` or `unavailable` when the attempt cannot be read.
                         * @fails {HookDenied} When the attempt is absent, foreign or not authorized.
                         */
                        inspect: (request) => safe(inspect(producer, request, 'inspect')),
                        /**
                         * Only the originating incarnation may directly confirm its mutation owner's result.
                         *
                         * @param request - The attempt id to confirm.
                         * @returns The recorded status, `committed` once the fact has been staged.
                         * @fails {HookOutboxFailure} With `conflict` when another incarnation began the attempt or the resolution contradicts it, or `transaction-active`, `invalid` or `unavailable`.
                         * @fails {HookDenied} When the attempt is absent, foreign or not authorized for confirmation.
                         */
                        confirm: (request) => safe(confirm(producer, request)),
                        /**
                         * Query authoritative status outside SQL, then fence contradictory concurrent decisions.
                         *
                         * @param request - The attempt id to reconcile.
                         * @returns The recorded status after the policy's authoritative lookup.
                         * @fails {HookOutboxFailure} With `conflict` for a contradictory concurrent resolution, or `transaction-active`, `invalid` or `unavailable`.
                         * @fails {HookDenied} When the attempt is absent, foreign or not authorized for reconciliation.
                         */
                        reconcile: (request) => safe(reconcile(producer, request)),
                    });
                }
            )
        )
    );
