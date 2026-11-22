/**
 * @file packages/contracts/src/trust.ts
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

import { type Cause, Context, Data, Effect, Layer, Schema } from 'effect';
import { SubjectId, TenantId } from './ids.ts';
import { SecurityProfile } from './security.ts';

const strict = { parseOptions: { onExcessProperty: 'error' as const } };
const Time = Schema.Int.pipe(Schema.between(0, Number.MAX_SAFE_INTEGER));
const Version = Schema.Int.pipe(Schema.between(1, Number.MAX_SAFE_INTEGER));
const Name = Schema.String.pipe(Schema.pattern(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)*$/), Schema.maxLength(128));

/**
 * Schema for ordered measured-trust assurance levels from `A1` (lowest) to `A5` (highest).
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { Assurance } from '@eventiva/contracts/trust';
 * const level = Schema.decodeUnknownSync(Assurance)('A3');
 */
export const Assurance = Schema.Literal('A1', 'A2', 'A3', 'A4', 'A5');
/**
 * Assurance level literal (`'A1'` through `'A5'`) verified by trust gates.
 *
 * @since 0.0.1
 * @example
 * import type { Assurance } from '@eventiva/contracts/trust';
 * const minLevel: Assurance = 'A2';
 */
export type Assurance = typeof Assurance.Type;
/**
 * Schema for the six independent trust preflight gates (`identity`, `resource`, `workload`, `broker`, `replay`, `preflight`).
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { TrustGate } from '@eventiva/contracts/trust';
 * const gate = Schema.decodeUnknownSync(TrustGate)('broker');
 */
export const TrustGate = Schema.Literal('identity', 'resource', 'workload', 'broker', 'replay', 'preflight');
/**
 * Closed union of independent trust gate names reported in `TrustFailure`.
 *
 * @since 0.0.1
 * @example
 * import type { TrustGate } from '@eventiva/contracts/trust';
 * const gate: TrustGate = 'identity';
 */
export type TrustGate = typeof TrustGate.Type;

/**
 * Schema for an exact single-tenant trust target; no cross-tenant or hook-decryption operation exists here.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { TrustScope } from '@eventiva/contracts/trust';
 * const decodeScope = Schema.decodeUnknownSync(TrustScope);
 */
export const TrustScope = Schema.Struct({
    tenant: TenantId,
    subject: SubjectId,
    audience: Name,
    resource: Name,
    resourceId: Schema.UUID,
    purpose: Name,
    profile: SecurityProfile,
    operation: Schema.Literal('metadata', 'server-decrypt'),
}).annotations(strict);
/**
 * Validated single-tenant target scope evaluated across all trust preflight gates.
 *
 * @since 0.0.1
 * @example
 * import type { TrustScope } from '@eventiva/contracts/trust';
 * const operationOf = (scope: TrustScope) => scope.operation;
 */
export type TrustScope = typeof TrustScope.Type;

/**
 * Schema for algorithm-agnostic immutable key-rotation metadata; carries references only, never key material, and enforces distinct signing and encryption authorities.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { TrustKeyVersion } from '@eventiva/contracts/trust';
 * const decodeKeys = Schema.decodeUnknownSync(TrustKeyVersion);
 */
export const TrustKeyVersion = Schema.Struct({
    root: Schema.UUID,
    signingAuthority: Schema.UUID,
    encryptionAuthority: Schema.UUID,
    kek: Schema.UUID,
    kekVersion: Version,
    dek: Schema.UUID,
    dekVersion: Version,
})
    .annotations(strict)
    .pipe(
        Schema.filter(
            /**
             * Keep signing and encryption authorities distinct even when UUID hex casing differs.
             *
             * @param v - Decoded `TrustKeyVersion` candidate whose authority UUIDs are compared case-insensitively.
             * @returns `true` when `signingAuthority` and `encryptionAuthority` do not refer to the same UUID.
             */
            (v) => v.signingAuthority.toLowerCase() !== v.encryptionAuthority.toLowerCase()
        )
    );
/**
 * Validated key-hierarchy version binding pinned into a `TrustRequest`.
 *
 * @since 0.0.1
 * @example
 * import type { TrustKeyVersion } from '@eventiva/contracts/trust';
 * const kekVersionOf = (keys: TrustKeyVersion) => keys.kekVersion;
 */
export type TrustKeyVersion = typeof TrustKeyVersion.Type;

/**
 * Schema pairing a `TrustScope`, single-use `nonce`, and `TrustKeyVersion` for independent gate verification.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { TrustRequest } from '@eventiva/contracts/trust';
 * const decodeRequest = Schema.decodeUnknownSync(TrustRequest);
 */
export const TrustRequest = Schema.Struct({
    scope: TrustScope,
    nonce: Schema.UUID,
    keys: TrustKeyVersion,
}).annotations(strict);
/**
 * Complete nonce-bound trust preflight request verified by all four verifier gates and `TrustReplay`.
 *
 * @since 0.0.1
 * @example
 * import type { TrustRequest } from '@eventiva/contracts/trust';
 * const nonceOf = (request: TrustRequest) => request.nonce;
 */
export type TrustRequest = typeof TrustRequest.Type;

/**
 * Schema for an opaque, access-controlled verifier evidence reference, not a signature or cryptographic proof; only live trusted verifier ports may emit it.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { TrustEvidence } from '@eventiva/contracts/trust';
 * const decodeEvidence = Schema.decodeUnknownSync(TrustEvidence);
 */
export const TrustEvidence = Schema.Struct({
    gate: Schema.Literal('identity', 'resource', 'workload', 'broker'),
    request: TrustRequest,
    reference: Schema.UUID,
    issuedAt: Time,
    expiresAt: Time,
    revocationCheckedAt: Time,
    assurance: Assurance,
}).annotations(strict);
/**
 * Live verification evidence returned by one independent `TrustVerifier` gate.
 *
 * @since 0.0.1
 * @example
 * import type { TrustEvidence } from '@eventiva/contracts/trust';
 * const gateOf = (evidence: TrustEvidence) => evidence.gate;
 */
export type TrustEvidence = typeof TrustEvidence.Type;

/**
 * Schema for trusted composition-supplied freshness bounds (in Unix epoch milliseconds) and minimum assurance; never caller-selected.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { TrustPolicy } from '@eventiva/contracts/trust';
 * const decodePolicy = Schema.decodeUnknownSync(TrustPolicy);
 */
export const TrustPolicy = Schema.Struct({
    now: Time,
    freshAfter: Schema.Struct({ identity: Time, resource: Time, workload: Time, broker: Time }).annotations(strict),
    minimumAssurance: Assurance,
}).annotations(strict);
/**
 * Explicit evaluation instant, per-gate freshness floors, and minimum assurance required for trust preflight.
 *
 * @since 0.0.1
 * @example
 * import type { TrustPolicy } from '@eventiva/contracts/trust';
 * const minimumOf = (policy: TrustPolicy) => policy.minimumAssurance;
 */
export type TrustPolicy = typeof TrustPolicy.Type;

/**
 * Schema for bounded trust failure reasons returned across verifier, replay, and preflight boundaries.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { TrustFailureReason } from '@eventiva/contracts/trust';
 * const reason = Schema.decodeUnknownSync(TrustFailureReason)('stale');
 */
export const TrustFailureReason = Schema.Literal(
    'invalid',
    'unavailable',
    'denied',
    'binding',
    'stale',
    'revoked',
    'replay',
    'assurance',
    'vault'
);
/** Identify the failing independent trust gate using bounded reasons rather than verifier internals or key material. */
interface TrustFailureFields {
    readonly gate: TrustGate;
    readonly reason: typeof TrustFailureReason.Type;
}
/** Construct an exact yieldable trust error while keeping vendor constructor generics private. */
const TrustFailureBase: new (fields: TrustFailureFields) => Cause.YieldableError &
    TrustFailureFields & {
        readonly _tag: 'TrustFailure';
    } = Data.TaggedError('TrustFailure');
/**
 * Safe trust denial or unavailability error attributing failure to one `TrustGate`; never implies a key or plaintext was released.
 *
 * @since 0.0.1
 * @example
 * import { TrustFailure } from '@eventiva/contracts/trust';
 * const denied = new TrustFailure({ gate: 'identity', reason: 'denied' });
 */
export class TrustFailure extends TrustFailureBase {}

/**
 * Live independent verification port returning `TrustEvidence` for its own gate and sanitizing all errors to `TrustFailure`; no verifier releases a key.
 *
 * @since 0.0.1
 * @example
 * import type { TrustVerifier } from '@eventiva/contracts/trust';
 * const runVerify = (verifier: TrustVerifier, request: TrustRequest, policy: TrustPolicy) => verifier.verify(request, policy);
 */
export interface TrustVerifier {
    /** Produce this port's live verified evidence for the exact request and explicit freshness/assurance policy. */
    readonly verify: (request: TrustRequest, policy: TrustPolicy) => Effect.Effect<TrustEvidence, TrustFailure>;
}
/**
 * Independent identity and delegation verifier gate, distinct from resource permission and custody authorities.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { IdentityGate } from '@eventiva/contracts/trust';
 * const check = Effect.flatMap(IdentityGate, (gate) => gate.verify(request, policy));
 */
export class IdentityGate extends Context.Tag('@eventiva/contracts/IdentityGate')<IdentityGate, TrustVerifier>() {}
/**
 * Independent exact-purpose resource-permission verifier gate; identity evidence alone cannot satisfy it.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { ResourceGate } from '@eventiva/contracts/trust';
 * const check = Effect.flatMap(ResourceGate, (gate) => gate.verify(request, policy));
 */
export class ResourceGate extends Context.Tag('@eventiva/contracts/ResourceGate')<ResourceGate, TrustVerifier>() {}
/**
 * Independent measured-workload assurance verifier gate; self-declared metadata claims are insufficient.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { WorkloadGate } from '@eventiva/contracts/trust';
 * const check = Effect.flatMap(WorkloadGate, (gate) => gate.verify(request, policy));
 */
export class WorkloadGate extends Context.Tag('@eventiva/contracts/WorkloadGate')<WorkloadGate, TrustVerifier>() {}
/**
 * Independent custody and key-policy verifier gate returning evidence only, never a usable key.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { BrokerGate } from '@eventiva/contracts/trust';
 * const check = Effect.flatMap(BrokerGate, (gate) => gate.verify(request, policy));
 */
export class BrokerGate extends Context.Tag('@eventiva/contracts/BrokerGate')<BrokerGate, TrustVerifier>() {}

/**
 * Atomic single-use nonce consumption port invoked after all verifier gates succeed, returning only an opaque audit receipt and failing closed on replay, revocation, or storage unavailability.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { TrustReplay } from '@eventiva/contracts/trust';
 * const consume = Effect.flatMap(TrustReplay, (replay) => replay.consume(request, policy));
 */
export class TrustReplay extends Context.Tag('@eventiva/contracts/TrustReplay')<
    TrustReplay,
    {
        /** Consume the exact request nonce atomically after verification, returning only its opaque audit receipt. */
        readonly consume: (request: TrustRequest, policy: TrustPolicy) => Effect.Effect<string, TrustFailure>;
    }
>() {}

/**
 * Schema for metadata-only trust preflight outcomes carrying audit receipt UUIDs with `release: 'denied'` and never any key, plaintext, or handle.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { TrustPreflight } from '@eventiva/contracts/trust';
 * const decodePreflight = Schema.decodeUnknownSync(TrustPreflight);
 */
export const TrustPreflight = Schema.Struct({
    decision: Schema.Literal('metadata-preflight-only'),
    release: Schema.Literal('denied'),
    audit: Schema.Struct({
        identity: Schema.UUID,
        resource: Schema.UUID,
        workload: Schema.UUID,
        broker: Schema.UUID,
        replay: Schema.UUID,
    }).annotations(strict),
}).annotations(strict);
/**
 * Decoded metadata-only trust preflight audit record across all four verifier gates and replay consumption.
 *
 * @since 0.0.1
 * @example
 * import type { TrustPreflight } from '@eventiva/contracts/trust';
 * const replayReceipt = (result: TrustPreflight) => result.audit.replay;
 */
export type TrustPreflight = typeof TrustPreflight.Type;

/**
 * Fail-closed wiring layer providing `unavailable` implementations for all four trust verifier gates and `TrustReplay`.
 *
 * @since 0.0.1
 * @example
 * import { TrustUnavailable } from '@eventiva/contracts/trust';
 * const defaultLayer = TrustUnavailable;
 */
export const TrustUnavailable = Layer.mergeAll(
    Layer.succeed(IdentityGate, {
        /**
         * Fail identity verification closed until a trusted verifier is composed.
         *
         * @returns A failing Effect carrying `TrustFailure` (`identity`, `unavailable`).
         */
        verify: () => Effect.fail(new TrustFailure({ gate: 'identity', reason: 'unavailable' })),
    }),
    Layer.succeed(ResourceGate, {
        /**
         * Refuse resource evidence rather than treating missing policy as permission.
         *
         * @returns A failing Effect carrying `TrustFailure` (`resource`, `unavailable`).
         */
        verify: () => Effect.fail(new TrustFailure({ gate: 'resource', reason: 'unavailable' })),
    }),
    Layer.succeed(WorkloadGate, {
        /**
         * Refuse workload assurance without an independently verified measurement.
         *
         * @returns A failing Effect carrying `TrustFailure` (`workload`, `unavailable`).
         */
        verify: () => Effect.fail(new TrustFailure({ gate: 'workload', reason: 'unavailable' })),
    }),
    Layer.succeed(BrokerGate, {
        /**
         * Refuse custody evidence without a live trusted broker verifier.
         *
         * @returns A failing Effect carrying `TrustFailure` (`broker`, `unavailable`).
         */
        verify: () => Effect.fail(new TrustFailure({ gate: 'broker', reason: 'unavailable' })),
    }),
    Layer.succeed(TrustReplay, {
        /**
         * Never claim nonce consumption when no approved replay store exists.
         *
         * @returns A failing Effect carrying `TrustFailure` (`replay`, `unavailable`).
         */
        consume: () => Effect.fail(new TrustFailure({ gate: 'replay', reason: 'unavailable' })),
    })
);
