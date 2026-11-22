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
 * Schema for a lowercase RFC 9562 UUIDv7 identifier used for time-ordered storage record keys.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { UuidV7 } from '@eventiva/contracts/storage';
 * const id = Schema.decodeUnknownSync(UuidV7)('019b0000-0000-7000-8000-000000000001');
 */
export const UuidV7 = Schema.UUID.pipe(
    Schema.pattern(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
);
/**
 * Schema for UTC epoch milliseconds spanning ISO years 0001 through 9999 as exact safe integers.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { EpochMillis } from '@eventiva/contracts/storage';
 * const now = Schema.decodeUnknownSync(EpochMillis)(Date.now());
 */
export const EpochMillis = Schema.Number.pipe(Schema.int(), Schema.between(-62135596800000, 253402300799999));
/**
 * Schema for a canonical base-10 decimal string avoiding binary floating-point rounding.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ExactDecimal } from '@eventiva/contracts/storage';
 * const rate = Schema.decodeUnknownSync(ExactDecimal)('12.50');
 */
export const ExactDecimal = Schema.String.pipe(Schema.pattern(/^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/));
/**
 * Schema for a signed base-10 integer monetary string representing exact minor currency units.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { MinorUnits } from '@eventiva/contracts/storage';
 * const cents = Schema.decodeUnknownSync(MinorUnits)('1995');
 */
export const MinorUnits = Schema.String.pipe(Schema.pattern(/^-?(0|[1-9][0-9]*)$/));
/**
 * Schema for a positive safe integer stock or item quantity without floating-point arithmetic.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { Quantity } from '@eventiva/contracts/storage';
 * const count = Schema.decodeUnknownSync(Quantity)(5);
 */
export const Quantity = Schema.Number.pipe(Schema.int(), Schema.between(1, Number.MAX_SAFE_INTEGER));
/**
 * Schema for a non-negative safe integer optimistic-concurrency revision counter.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { Version } from '@eventiva/contracts/storage';
 * const version = Schema.decodeUnknownSync(Version)(1);
 */
export const Version = Schema.Number.pipe(Schema.int(), Schema.between(0, Number.MAX_SAFE_INTEGER));
/**
 * Recursive readonly JSON value type excluding `undefined`, functions, symbols, and non-finite numbers.
 *
 * @since 0.0.1
 * @example
 * import type { JsonValue } from '@eventiva/contracts/storage';
 * const payload: JsonValue = { ok: true, count: 1 };
 */
export type JsonValue =
    null | boolean | number | string | ReadonlyArray<JsonValue> | { readonly [key: string]: JsonValue };
/**
 * Recursive schema validating finite JSON values across primitives, arrays, and string-keyed objects.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { JsonValue } from '@eventiva/contracts/storage';
 * const value = Schema.decodeUnknownSync(JsonValue)({ ready: true });
 */
export const JsonValue: Schema.Schema<JsonValue> = Schema.suspend(
    /**
     * Resolve recursive JSON containers lazily while excluding nonfinite numbers and non-JSON values.
     *
     * @returns The recursive `Schema.Union` covering all valid JSON primitives, arrays, and records.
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
 * Codec transforming between a JSON-encoded string and a validated `JsonValue`.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { Json } from '@eventiva/contracts/storage';
 * const parsed = Schema.decodeUnknownSync(Json)('{"ok":true}');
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

// Exact constructors keep the vendor's open generic out of emitted public declarations.
/** Construct the exact yieldable storage failure shape exported by this package. */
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
/** Construct a routing denial whose fields carry no database capability. */
const routingDeniedBase: new (
    fields: RoutingDeniedFields
) => Cause.YieldableError & RoutingDeniedFields & { readonly _tag: 'RoutingDenied' } = Data.TaggedError(
    'RoutingDenied'
)<RoutingDeniedFields>;

/**
 * Sanitized storage failure carrying only module-owned operation identifiers and optional closed reason codes, never raw database errors or rejected input.
 *
 * @since 0.0.1
 * @example
 * import { StorageFailure } from '@eventiva/contracts/storage';
 * const err = new StorageFailure({ operation: 'storage.get', reason: 'database' });
 */
export class StorageFailure extends storageFailureBase {}
/**
 * Recoverable optimistic-concurrency, expiry, transition, or deduplication conflict that callers must resolve before retrying.
 *
 * @since 0.0.1
 * @example
 * import { Conflict } from '@eventiva/contracts/storage';
 * const stale = new Conflict({ id: 'rec-1', reason: 'stale' });
 */
export class Conflict extends conflictBase {}
/**
 * Tenant database routing refusal carrying no routed storage capability.
 *
 * @since 0.0.1
 * @example
 * import { RoutingDenied } from '@eventiva/contracts/storage';
 * const denied = new RoutingDenied({ reason: 'unknown-tenant' });
 */
export class RoutingDenied extends routingDeniedBase {}

/**
 * Schema for a guarded state-machine mutation command; a queued command expresses intent only and never confirms an allocation.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { GuardedCommand } from '@eventiva/contracts/storage';
 * const decodeCommand = Schema.decodeUnknownSync(GuardedCommand);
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
 * Decoded compare-and-set transition command passed to `Storage.compareAndSet`.
 *
 * @since 0.0.1
 * @example
 * import type { GuardedCommand } from '@eventiva/contracts/storage';
 * const expectedOf = (command: GuardedCommand) => command.expectedVersion;
 */
export type GuardedCommand = typeof GuardedCommand.Type;
/**
 * Schema for the lifecycle outcome of a queued client mutation intent (`pending`, `confirmed`, `rejected`, or `expired`).
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { IntentOutcome } from '@eventiva/contracts/storage';
 * const outcome = Schema.decodeUnknownSync(IntentOutcome)('confirmed');
 */
export const IntentOutcome = Schema.Literal('pending', 'confirmed', 'rejected', 'expired');

/**
 * Required server-side durability capability flags; device storage cannot satisfy this authoritative port.
 *
 * @since 0.0.1
 * @example
 * import type { Capabilities } from '@eventiva/contracts/storage';
 * const isServer = (caps: Capabilities) => !caps.device;
 */
export interface Capabilities {
    readonly transactions: true;
    readonly compareAndSet: true;
    readonly appendOnlyLedger: true;
    readonly device: false;
}
/**
 * Tenant-local operational record carrying its optimistic version, state-machine state, JSON payload, and optional lease expiry.
 *
 * @since 0.0.1
 * @example
 * import type { RecordValue } from '@eventiva/contracts/storage';
 * const versionOf = (record: RecordValue) => record.version;
 */
export interface RecordValue {
    readonly id: string;
    readonly state: string;
    readonly version: number;
    readonly payload: JsonValue;
    readonly leaseUntil: number | null;
}
/**
 * Stable scoped idempotency identity, canonical input digest, and optional `RunFence` used by `Storage.commit` to reject changed-input replays.
 *
 * @since 0.0.1
 * @example
 * import type { CommitRequest } from '@eventiva/contracts/storage';
 * const request: CommitRequest = { key: 'k1', inputHash: 'sha256:...' };
 */
export interface CommitRequest {
    /** Caller/action/version scope is part of the key, not hidden database state. */
    readonly key: string;
    readonly inputHash: string;
    readonly fence?: RunFence;
}
/**
 * JSON-only mutation output and audit receipt persisted atomically by `Storage.commit` for deterministic replay.
 *
 * @since 0.0.1
 * @example
 * import type { CommitResult } from '@eventiva/contracts/storage';
 * const outputOf = (result: CommitResult) => result.output;
 */
export interface CommitResult {
    readonly output: JsonValue;
    readonly receipt: JsonValue;
}

/**
 * Schema for a monotonic run-ownership fence; an attempt binding is never bearer authority and callers still require live tenant/action authorization.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { RunFence } from '@eventiva/contracts/storage';
 * const decodeFence = Schema.decodeUnknownSync(RunFence);
 */
export const RunFence = Schema.Struct({
    tenant: TenantId,
    runId: UuidV7,
    owner: Schema.NonEmptyString,
    epoch: Version.pipe(Schema.positive()),
}).annotations({ parseOptions: { onExcessProperty: 'error' } });
/**
 * Decoded run ownership fence pinning tenant, run UUID, owner token, and monotonic epoch.
 *
 * @since 0.0.1
 * @example
 * import type { RunFence } from '@eventiva/contracts/storage';
 * const epochOf = (fence: RunFence) => fence.epoch;
 */
export type RunFence = typeof RunFence.Type;
/**
 * Effect service tag carrying the trusted `RunFence` between backend runners; never accepted from public action input.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { CurrentRunFence } from '@eventiva/contracts/storage';
 * const epoch = Effect.map(CurrentRunFence, (fence) => fence.epoch);
 */
export class CurrentRunFence extends Context.Tag('@eventiva/contracts/CurrentRunFence')<CurrentRunFence, RunFence>() {}
/**
 * Persisted run acceptance record combining immutable input and `RunSnapshot` with mutable monotonic ownership (`epoch`, `owner`).
 *
 * @since 0.0.1
 * @example
 * import type { StoredRun } from '@eventiva/contracts/storage';
 * const ownerOf = (run: StoredRun) => run.owner;
 */
export interface StoredRun {
    readonly input: JsonValue;
    readonly snapshot: RunSnapshot;
    readonly epoch: number;
    readonly owner: string | null;
}

/**
 * Tenant-bound durable storage service with transactions, CAS state transitions, stock ledgers, reconciliation, outbox, and run fencing; exposes no raw SQL escape hatch.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { Storage } from '@eventiva/contracts/storage';
 * const checkReady = Effect.flatMap(Storage, (storage) => storage.ready);
 */
export class Storage extends Context.Tag('@eventiva/contracts/Storage')<
    Storage,
    {
        readonly capabilities: Capabilities;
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
 * Effect service tag identifying the authenticated routed tenant; supplied only by `TenantRouter` and never from an untrusted transport header.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { CurrentTenant } from '@eventiva/contracts/storage';
 * const tenantId = Effect.map(CurrentTenant, (tenant) => tenant.id);
 */
export class CurrentTenant extends Context.Tag('@eventiva/contracts/CurrentTenant')<
    CurrentTenant,
    { readonly id: TenantId }
>() {}

/**
 * Control-plane tenant routing service re-checking authorization on every scope (including pooled route reuse) before supplying `Storage` and `CurrentTenant`.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { TenantRouter } from '@eventiva/contracts/storage';
 * const route = Effect.flatMap(TenantRouter, (router) => router.run(tenantId, program));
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
