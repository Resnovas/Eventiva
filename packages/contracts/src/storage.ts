/**
 * @file packages/contracts/src/storage.ts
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

import { type Cause, Context, Data, type Effect, Schema } from 'effect';
import { TenantId } from './ids.ts';
import { RunSnapshot } from './module-manifest.ts';

/**
 * A provider-neutral, lower-case RFC 9562 version 7 UUID, the time-ordered identifier that `GuardedCommand` and
 * `RunFence` require. The pattern narrows `Schema.UUID` to version nibble `7` and the RFC variant, so other UUID
 * versions and upper-case spellings are rejected.
 *
 * @since 0.0.1
 * @example
 * const id = yield* Schema.decodeUnknown(UuidV7)('019b0000-0000-7000-8000-000000000001');
 */
export const UuidV7 = Schema.UUID.pipe(
    Schema.pattern(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
);
/**
 * An integer Unix time in milliseconds, bounded to 0001-01-01T00:00:00.000Z through 9999-12-31T23:59:59.999Z so
 * every accepted instant has a four-digit-year ISO timestamp. Deadlines, leases and expiries use it.
 *
 * @since 0.0.1
 * @example
 * const deadline = yield* Schema.decodeUnknown(EpochMillis)(Date.now() + 60_000);
 */
export const EpochMillis = Schema.Number.pipe(Schema.int(), Schema.between(-62135596800000, 253402300799999));
/**
 * A signed decimal kept as its string spelling, so digits beyond `Number.MAX_SAFE_INTEGER` never pass through
 * floating point. Exponents, leading zeros, a plus sign and `NaN` are rejected; it is not normalized, so `1.10` and
 * `1.1` both decode and stay distinct.
 *
 * @since 0.0.1
 * @example
 * const amount = yield* Schema.decodeUnknown(ExactDecimal)('-9007199254740993.1200');
 */
export const ExactDecimal = Schema.String.pipe(Schema.pattern(/^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/));
/**
 * A signed whole number of currency minor units, such as pence, kept as its string spelling so payment amounts never
 * round through floating point. Fractions, exponents and leading zeros are rejected.
 *
 * @since 0.0.1
 * @example
 * const pence = yield* Schema.decodeUnknown(MinorUnits)('9223372036854775807');
 */
export const MinorUnits = Schema.String.pipe(Schema.pattern(/^-?(0|[1-9][0-9]*)$/));
/**
 * A positive whole-number stock quantity from 1 to `Number.MAX_SAFE_INTEGER`; zero, negatives and fractions are
 * rejected.
 *
 * @since 0.0.1
 * @example
 * const held = yield* Schema.decodeUnknown(Quantity)(2);
 */
export const Quantity = Schema.Number.pipe(Schema.int(), Schema.between(1, Number.MAX_SAFE_INTEGER));
/**
 * A non-negative whole-number revision counter from 0 to `Number.MAX_SAFE_INTEGER`, used for optimistic record
 * versions and run ownership epochs.
 *
 * @since 0.0.1
 * @example
 * const expectedVersion = yield* Schema.decodeUnknown(Version)(0);
 */
export const Version = Schema.Number.pipe(Schema.int(), Schema.between(0, Number.MAX_SAFE_INTEGER));
/**
 * Any JSON-representable value: `null`, a boolean, a number, a string, or a read-only array or string-keyed record of
 * such values. The type alone admits `NaN` and infinities; decode through the `JsonValue` schema to require finite
 * numbers.
 *
 * @since 0.0.1
 * @example
 * const payload: JsonValue = { amount: '1200', tags: ['vip'], settled: false, note: null };
 */
export type JsonValue =
    null | boolean | number | string | ReadonlyArray<JsonValue> | { readonly [key: string]: JsonValue };
/**
 * The recursive schema for `JsonValue`. Numbers must be finite (`Schema.JsonNumber`), and values that JSON cannot
 * carry, such as `undefined`, functions and symbols, fail to decode.
 *
 * @since 0.0.1
 * @example
 * const payload = yield* Schema.decodeUnknown(JsonValue)({ nested: [true, null, { id: 'run-1' }] });
 */
export const JsonValue: Schema.Schema<JsonValue> = Schema.suspend(
    /**
     * Resolve recursive JSON containers lazily while excluding nonfinite numbers and non-JSON values.
     *
     * @returns The union of JSON scalars, arrays of `JsonValue` and string-keyed records of `JsonValue`.
     */
    () =>
        Schema.Union(
            Schema.Null,
            Schema.Boolean,
            Schema.JsonNumber,
            Schema.String,
            Schema.Array(JsonValue),
            Schema.Record({ key: Schema.String, value: JsonValue })
        )
);
/**
 * A codec between JSON text and a validated `JsonValue`. Decoding parses and then validates; encoding validates before
 * serializing, so a nonfinite number fails instead of silently becoming `null`.
 *
 * @since 0.0.1
 * @example
 * const text = yield* Schema.encode(Json)({ amount: '-9007199254740993.1200' });
 */
export const Json: Schema.Schema<JsonValue, string> = Schema.parseJson(JsonValue);

/** Sanitized storage operation and optional bounded failure reason; raw driver errors do not cross this port. */
interface StorageFailureFields {
    readonly operation: string;
    readonly reason?:
        | 'invalid-data'
        | 'database'
        | 'filesystem'
        | 'randomness'
        | 'identity-guard-missing'
        | 'identity-key-mismatch'
        | 'identity-version-conflict'
        | 'identity-principal-required'
        | 'identity-link-collision'
        | 'identity-audit-tenant-mismatch';
}
/** Identify the rejected optimistic operation and its recoverable conflict category without database diagnostics. */
interface ConflictFields {
    readonly id: string;
    readonly reason: 'stale' | 'illegal-transition' | 'expired' | 'unavailable' | 'duplicate' | 'input-changed';
}
/** Explain a routing refusal without granting access to the requested tenant database. */
interface RoutingDeniedFields {
    readonly reason: string;
}

/**
 * Construct the exact yieldable storage failure shape exported by this package. The explicit constructor type keeps
 * the vendor's open `Data.TaggedError` generic out of emitted public declarations.
 */
const storageFailureBase: new (
    fields: StorageFailureFields
) => Cause.YieldableError & StorageFailureFields & { readonly _tag: 'StorageFailure' } = Data.TaggedError(
    'StorageFailure'
)<StorageFailureFields>;
/** Construct a yieldable storage conflict without exposing the vendor's open error generic. */
const conflictBase: new (
    fields: ConflictFields
) => Cause.YieldableError & ConflictFields & { readonly _tag: 'StorageConflict' } = Data.TaggedError(
    'StorageConflict'
)<ConflictFields>;
/**
 * Construct a routing denial whose fields carry no database capability, with an exact constructor type that keeps the
 * vendor's open error generic out of emitted public declarations.
 */
const routingDeniedBase: new (
    fields: RoutingDeniedFields
) => Cause.YieldableError & RoutingDeniedFields & { readonly _tag: 'RoutingDenied' } = Data.TaggedError(
    'RoutingDenied'
)<RoutingDeniedFields>;

/**
 * A sanitized storage failure: `operation` names the module-owned step and `reason`, when present, is one bounded
 * category. Diagnostics contain module-owned identifiers only, never database errors or rejected input.
 *
 * @since 0.0.1
 * @example
 * return yield* new StorageFailure({ operation: 'sql', reason: 'database' });
 */
export class StorageFailure extends storageFailureBase {}
/**
 * An optimistic, expiry or deduplication conflict that the caller must resolve before retrying. `id` names the
 * refused record, run, reservation, event or idempotency key, and `reason` names the check that refused it.
 *
 * @since 0.0.1
 * @example
 * return yield* new Conflict({ id: command.id, reason: 'stale' });
 */
export class Conflict extends conflictBase {}
/**
 * Tenant admission failed; no routed storage service is supplied by this error, and its `reason` grants no access to
 * the requested tenant database.
 *
 * @since 0.0.1
 * @example
 * return yield* new RoutingDenied({ reason: 'authenticated tenant scope required' });
 */
export class RoutingDenied extends routingDeniedBase {}

/**
 * A queued compare-and-set command. It is an intent, never evidence of a confirmed allocation: `Storage.compareAndSet`
 * applies it only while the record still has `expectedVersion` and `expectedState` and before `deadline`. Every field
 * is required.
 *
 * @since 0.0.1
 * @example
 * const command = yield* Schema.decodeUnknown(GuardedCommand)({
 *     id,
 *     expectedVersion: 0,
 *     expectedState: 'pending',
 *     idempotencyKey: 'reserve:1',
 *     clientMutationId,
 *     deadline: Date.now() + 60_000,
 * });
 */
export const GuardedCommand = Schema.Struct({
    id: UuidV7,
    expectedVersion: Version,
    expectedState: Schema.NonEmptyString,
    idempotencyKey: Schema.NonEmptyString,
    clientMutationId: UuidV7,
    deadline: EpochMillis,
});
/**
 * The decoded command shape that `Storage.compareAndSet` accepts.
 *
 * @since 0.0.1
 * @example
 * const updated = yield* storage.compareAndSet(command, 'confirmed', { seats: 2 }, { pending: ['confirmed'] });
 */
export type GuardedCommand = typeof GuardedCommand.Type;
/**
 * The closed set of states a queued intent can report: `pending`, `confirmed`, `rejected` or `expired`. As with
 * `GuardedCommand`, only `confirmed` reports an allocation; `pending` is never evidence of one.
 *
 * @since 0.0.1
 * @example
 * const known = Schema.is(IntentOutcome)('pending');
 */
export const IntentOutcome = Schema.Literal('pending', 'confirmed', 'rejected', 'expired');

/**
 * The integrity guarantees a durable `Storage` declares. Each flag is a literal type, so only a server-side store with
 * transactions, compare-and-set and an append-only ledger can satisfy it, and device storage cannot.
 *
 * @since 0.0.1
 * @example
 * const capabilities: Capabilities = { transactions: true, compareAndSet: true, appendOnlyLedger: true, device: false };
 */
export interface Capabilities {
    readonly transactions: true;
    readonly compareAndSet: true;
    readonly appendOnlyLedger: true;
    readonly device: false;
}
/**
 * A tenant-local operational record. `version` is the optimistic revision `compareAndSet` checks and increments,
 * `state` is its state-machine state, and `leaseUntil` is an expiry lease in Unix milliseconds or `null` for none.
 *
 * @since 0.0.1
 * @example
 * yield* storage.create({ id, state: 'pending', version: 0, payload: { seats: 2 }, leaseUntil: null });
 */
export interface RecordValue {
    readonly id: string;
    readonly state: string;
    readonly version: number;
    readonly payload: JsonValue;
    readonly leaseUntil: number | null;
}
/**
 * The deduplication request for `Storage.commit`: a stable scoped idempotency `key`, the canonical input digest used to
 * reject a replay whose input changed, and an optional `fence` naming the run attempt that must still own the commit.
 *
 * @since 0.0.1
 * @example
 * const committed = yield* storage.commit({ key, inputHash: receipt.inputHash }, execute);
 */
export interface CommitRequest {
    /** Caller/action/version scope is part of the key, not hidden database state. */
    readonly key: string;
    readonly inputHash: string;
    readonly fence?: RunFence;
}
/**
 * The JSON-only mutation result and its receipt, which `Storage.commit` persists atomically with the mutation so a
 * replay returns them without running `execute` again.
 *
 * @since 0.0.1
 * @example
 * return { output: { queued: true }, receipt: body } satisfies CommitResult;
 */
export interface CommitResult {
    readonly output: JsonValue;
    readonly receipt: JsonValue;
}

/**
 * The run attempt binding `Storage.claimRun` returns: tenant, run, owner and an ownership epoch of at least 1. An
 * attempt binding is not bearer authority; callers still need current tenant and action authorization. Decoding
 * rejects excess properties.
 *
 * @since 0.0.1
 * @example
 * const fence = yield* Schema.decodeUnknown(RunFence)({ tenant, runId, owner: 'worker-1', epoch: 1 });
 */
export const RunFence = Schema.Struct({
    tenant: TenantId,
    runId: UuidV7,
    owner: Schema.NonEmptyString,
    epoch: Version.pipe(Schema.positive()),
}).annotations({ parseOptions: { onExcessProperty: 'error' } });
/**
 * A decoded `RunFence`, which `Storage.fence` and `CommitRequest.fence` check against the stored owner and epoch.
 *
 * @since 0.0.1
 * @example
 * const fence: RunFence = yield* storage.claimRun(tenant, runId, 0, 'worker-1');
 */
export type RunFence = typeof RunFence.Type;
/**
 * The run fence of the current trusted invocation, explicitly transported between backend runners and never accepted
 * in public action intent. Readers take it with `Effect.serviceOption`, so an unfenced invocation simply omits it.
 *
 * @since 0.0.1
 * @example
 * const fenced = write.pipe(Effect.provideService(CurrentRunFence, fence));
 */
export class CurrentRunFence extends Context.Tag('@eventiva/contracts/CurrentRunFence')<CurrentRunFence, RunFence>() {}
/**
 * A run as recorded in the authenticated tenant database. The immutable accepted `input` and pinned `snapshot` are
 * read together with the mutable monotonic ownership `epoch` and `owner`, which is `null` until a claim.
 *
 * @since 0.0.1
 * @example
 * const run: StoredRun | undefined = yield* storage.getRun(tenant, runId);
 */
export interface StoredRun {
    readonly input: JsonValue;
    readonly snapshot: RunSnapshot;
    readonly epoch: number;
    readonly owner: string | null;
}

/**
 * The durable storage port. All methods are bound to exactly one authenticated tenant database, with no raw query
 * escape hatch. Methods fail with `StorageFailure` for sanitized infrastructure errors and with `Conflict` where a
 * version, expiry, deduplication or ownership check refuses the call.
 *
 * @since 0.0.1
 * @example
 * const storage = yield* Storage;
 * yield* storage.enqueue('invoice:1', { type: 'send-invoice', minorUnits: '9007199254740993', currency: 'GBP' });
 */
export class Storage extends Context.Tag('@eventiva/contracts/Storage')<
    Storage,
    {
        readonly capabilities: Capabilities;
        /** Check that the routed tenant store can serve requests, failing with `StorageFailure` when it cannot. */
        readonly ready: Effect.Effect<void, StorageFailure>;
        /** Insert once, compare identical retries and never rewrite the accepted input or exact snapshot. */
        readonly acceptRun: (
            tenant: TenantId,
            id: string,
            input: JsonValue,
            snapshot: RunSnapshot
        ) => Effect.Effect<StoredRun, StorageFailure | Conflict>;
        /** Read recorded identity without selecting defaults or conferring current execution authority. */
        readonly getRun: (tenant: TenantId, id: string) => Effect.Effect<StoredRun | undefined, StorageFailure>;
        /** Compare the observed epoch and commit a monotonic owner transfer; only its transaction commit linearizes takeover. */
        readonly claimRun: (
            tenant: TenantId,
            id: string,
            expectedEpoch: number,
            owner: string
        ) => Effect.Effect<RunFence, StorageFailure | Conflict>;
        /** Lock/check ownership before executing and retain that lock through the supplied transaction's commit. */
        readonly fence: <A, E, R>(
            fence: RunFence,
            effect: Effect.Effect<A, E, R>
        ) => Effect.Effect<A, E | StorageFailure | Conflict, R>;
        /** Commit the supplied effect atomically, rolling back its storage writes on failure, defect or interruption. */
        readonly transaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | StorageFailure, R>;
        /** Serialize by scoped key, reject changed input and persist result plus receipt; replay never reruns execute. */
        readonly commit: <E, R>(
            request: CommitRequest,
            execute: Effect.Effect<CommitResult, E, R>
        ) => Effect.Effect<CommitResult & { readonly replayed: boolean }, E | StorageFailure | Conflict, R>;
        /** Insert a new tenant-local record, rejecting an existing identity rather than overwriting it. */
        readonly create: (record: RecordValue) => Effect.Effect<void, StorageFailure | Conflict>;
        /** Read the routed tenant's record or return absence; no cross-tenant lookup is available. */
        readonly get: (id: string) => Effect.Effect<RecordValue | undefined, StorageFailure>;
        /** Check current version/state, deadline and lease under serialization, then apply an allowed transition and increment version. */
        readonly compareAndSet: (
            command: GuardedCommand,
            next: string,
            payload: JsonValue,
            machine: Readonly<Record<string, ReadonlyArray<string>>>,
            leaseUntil?: number
        ) => Effect.Effect<RecordValue, StorageFailure | Conflict>;
        /** Initialize positive integer stock and its opening ledger entry atomically; this is not an upsert. */
        readonly stock: (id: string, capacity: number) => Effect.Effect<void, StorageFailure>;
        /** Read recorded available stock; callers must explicitly expire old reservations when current expiry reclamation is required. */
        readonly available: (id: string) => Effect.Effect<number, StorageFailure>;
        /** Reclaim expired holds, then atomically reserve positive available quantity until a future expiry and append its ledger delta. */
        readonly reserve: (
            id: string,
            resource: string,
            quantity: number,
            expiresAt: number
        ) => Effect.Effect<void, StorageFailure | Conflict>;
        /** Confirm or release a still-pending unexpired reservation; release restores stock and records the quantity delta. */
        readonly settle: (
            id: string,
            outcome: 'confirmed' | 'released'
        ) => Effect.Effect<void, StorageFailure | Conflict>;
        /** Atomically expire every pending reservation past its expiry, restoring its stock with a compensating ledger delta. */
        readonly expire: Effect.Effect<void, StorageFailure>;
        /** Append exact integer payment units once per event; identical replay succeeds and changed payment data conflicts. */
        readonly reconcile: (
            event: string,
            payment: string,
            currency: string,
            minorUnits: string
        ) => Effect.Effect<'applied' | 'replayed', StorageFailure | Conflict>;
        /** Persist a JSON command for later processing, never execute an external effect in the originating transaction. */
        readonly enqueue: (id: string, command: JsonValue) => Effect.Effect<void, StorageFailure>;
        /** Persist a JSON receipt once per identifier; identical replay succeeds but different receipt content fails. */
        readonly audit: (id: string, receipt: JsonValue) => Effect.Effect<void, StorageFailure>;
    }
>() {}

/**
 * The authenticated tenant of the current route. It is set only by the router after live authentication and
 * authorization, never from an untrusted tenant header.
 *
 * @since 0.0.1
 * @example
 * const tenant = yield* CurrentTenant;
 */
export class CurrentTenant extends Context.Tag('@eventiva/contracts/CurrentTenant')<
    CurrentTenant,
    { readonly id: TenantId }
>() {}

/**
 * The control-plane port that admits a tenant and runs an effect with that tenant's `Storage` and `CurrentTenant`. The
 * control plane owns routing metadata only, and authorization is checked for every scope, including reuse.
 *
 * @since 0.0.1
 * @example
 * const value = yield* (yield* TenantRouter).run(tenant, program);
 */
export class TenantRouter extends Context.Tag('@eventiva/contracts/TenantRouter')<
    TenantRouter,
    {
        /** Reauthorize tenant access even on route reuse, providing only that scope's Storage and authenticated CurrentTenant. */
        readonly run: <A, E, R>(
            tenant: TenantId,
            effect: Effect.Effect<A, E, R | Storage | CurrentTenant>
        ) => Effect.Effect<A, E | RoutingDenied, Exclude<R, Storage | CurrentTenant>>;
    }
>() {}
