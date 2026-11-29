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
 * Measured workload assurance levels from `A1`, the weakest, to `A5`, the strongest.
 * `trustPreflight` ranks them by their position in this list, so the order is part of the contract.
 *
 * @since 0.0.1
 * @example
 * const floor = Schema.decodeUnknownSync(Assurance)('A4');
 */
export const Assurance = Schema.Literal('A1', 'A2', 'A3', 'A4', 'A5');
/**
 * One level from `A1` through `A5`, used for evidence and for a policy's minimum floor.
 *
 * @since 0.0.1
 * @example
 * const minimum: Assurance = 'A2';
 */
export type Assurance = typeof Assurance.Type;
/**
 * The stages a `TrustFailure` can name: the four independent verifier gates, `replay` for nonce
 * consumption and `preflight` for request and policy checks before any gate runs.
 *
 * @since 0.0.1
 * @example
 * const valid = Schema.is(TrustGate)('broker');
 */
export const TrustGate = Schema.Literal('identity', 'resource', 'workload', 'broker', 'replay', 'preflight');
/**
 * One stage label from `identity`, `resource`, `workload`, `broker`, `replay` or `preflight`.
 *
 * @since 0.0.1
 * @example
 * const gate: TrustGate = 'replay';
 */
export type TrustGate = typeof TrustGate.Type;

/**
 * Exact single-tenant target. No cross-tenant or hook-decryption operation exists here.
 * `trustPreflight` requires evidence to match every field exactly; `operation` is `metadata` or `server-decrypt`, and excess properties are refused.
 *
 * @since 0.0.1
 * @example
 * const scope = Schema.decodeUnknownSync(TrustScope)({ tenant, subject, audience: 'fixture.server', resource: 'fixture.record', resourceId, purpose: 'fixture.read', profile: 'sensitive', operation: 'metadata' });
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
 * A decoded preflight target.
 *
 * @since 0.0.1
 * @example
 * const operation: TrustScope['operation'] = 'server-decrypt';
 */
export type TrustScope = typeof TrustScope.Type;

/**
 * Algorithm-agnostic immutable rotation identity; counters are not rotation schedules.
 * Root is deployment-owned and non-universal. References name metadata, never key material.
 * Signing and encryption authority must remain distinct. KEK is scoped by the enclosing
 * request's tenant/resource; DEK is scoped by its exact record. Providers verify that binding.
 * The schema checks only that the two authority UUIDs differ, ignoring case; excess properties are refused.
 *
 * @since 0.0.1
 * @example
 * const keys = Schema.decodeUnknownSync(TrustKeyVersion)({ root, signingAuthority, encryptionAuthority, kek, kekVersion: 1, dek, dekVersion: 1 });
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
             * Keep signing and encryption authorities distinct even when UUID casing differs.
             *
             * @param v - The decoded key-version identifiers.
             * @returns `true` when the signing and encryption authority UUIDs differ ignoring case.
             */
            (v) => v.signingAuthority.toLowerCase() !== v.encryptionAuthority.toLowerCase()
        )
    );
/**
 * Decoded key-version identifiers for one request.
 *
 * @since 0.0.1
 * @example
 * const keys: TrustKeyVersion = request.keys;
 */
export type TrustKeyVersion = typeof TrustKeyVersion.Type;

/**
 * One exact preflight request: its scope, a UUID nonce that `TrustReplay` consumes once, and the
 * key versions the broker gate checks. It carries no credentials, ciphertext, plaintext or
 * signatures, and excess properties are refused.
 *
 * @since 0.0.1
 * @example
 * const request = Schema.decodeUnknownSync(TrustRequest)({ scope, nonce, keys });
 */
export const TrustRequest = Schema.Struct({
    scope: TrustScope,
    nonce: Schema.UUID,
    keys: TrustKeyVersion,
}).annotations(strict);
/**
 * A decoded preflight request, as gates, replay stores and `trustPreflight` receive it.
 *
 * @since 0.0.1
 * @example
 * const request: TrustRequest = { scope, nonce: randomUUID(), keys };
 */
export type TrustRequest = typeof TrustRequest.Type;

/**
 * Opaque, access-controlled evidence reference, NOT a signature or cryptographic proof.
 * Only live trusted verifier ports may produce this metadata after verifying their own
 * independent gate, exact binding, authority, signature/attestation and current revocation.
 * Times are epoch milliseconds that `trustPreflight` checks against the gate's `freshAfter` floor and `now`.
 *
 * @since 0.0.1
 * @example
 * const valid = Schema.is(TrustEvidence)(observed);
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
 * Decoded evidence from one verifier gate.
 *
 * @since 0.0.1
 * @example
 * const evidence: TrustEvidence = { gate: 'identity', request, reference, issuedAt: now, expiresAt: now + 60_000, revocationCheckedAt: now, assurance: 'A2' };
 */
export type TrustEvidence = typeof TrustEvidence.Type;

/**
 * Trusted composition input, never caller-selected. Milliseconds since Unix epoch.
 * Each lower time bound is explicit; this schema selects no max-age, skew or rotation default.
 * `trustPolicyAt` builds one from the approved profile; excess properties are refused.
 *
 * @since 0.0.1
 * @example
 * const valid = Schema.is(TrustPolicy)(trustPolicyAt(trustedNow, 'A4'));
 */
export const TrustPolicy = Schema.Struct({
    now: Time,
    freshAfter: Schema.Struct({ identity: Time, resource: Time, workload: Time, broker: Time }).annotations(strict),
    minimumAssurance: Assurance,
}).annotations(strict);
/**
 * A decoded preflight policy: the evaluation instant, each gate's earliest acceptable evidence time and the assurance floor.
 *
 * @since 0.0.1
 * @example
 * const policy: TrustPolicy = { now: 100, freshAfter: { identity: 90, resource: 90, workload: 90, broker: 90 }, minimumAssurance: 'A1' };
 */
export type TrustPolicy = typeof TrustPolicy.Type;

/**
 * The closed reasons a `TrustFailure` may carry.
 * `trustPreflight` replaces any reason outside this list that an adapter reports with `unavailable`.
 *
 * @since 0.0.1
 * @example
 * const known = Schema.is(TrustFailureReason)(failure.reason);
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
 * Safe trust denial or unavailability; never evidence that a key or plaintext was released.
 * It carries only the failing `gate` and a closed `reason`, never the request, identifiers or a provider cause.
 *
 * @since 0.0.1
 * @example
 * const failure = new TrustFailure({ gate: 'broker', reason: 'stale' });
 */
export class TrustFailure extends TrustFailureBase {}

/**
 * Success is a live verified observation, not acceptance of caller-presented booleans.
 * Implementations must return their own gate label and sanitize all failures to TrustFailure.
 * Identity verifies delegation; resource verifies exact purpose permission; workload verifies
 * measured assurance; broker verifies current custody/key policy. No port releases a key.
 *
 * @since 0.0.1
 * @example
 * const evidence = yield* verifier.verify(request, policy);
 */
export interface TrustVerifier {
    /** Produce this port's live verified evidence for the exact request and explicit freshness/assurance policy. */
    readonly verify: (request: TrustRequest, policy: TrustPolicy) => Effect.Effect<TrustEvidence, TrustFailure>;
}
/**
 * Independent identity/delegation verifier, not a resource-permission or custody authority.
 *
 * @since 0.0.1
 * @example
 * const identity = Layer.succeed(IdentityGate, identityVerifier);
 */
export class IdentityGate extends Context.Tag('@eventiva/contracts/IdentityGate')<IdentityGate, TrustVerifier>() {}
/**
 * Independent exact-purpose resource-permission verifier; identity evidence alone cannot satisfy it.
 *
 * @since 0.0.1
 * @example
 * const resource = Layer.succeed(ResourceGate, resourceVerifier);
 */
export class ResourceGate extends Context.Tag('@eventiva/contracts/ResourceGate')<ResourceGate, TrustVerifier>() {}
/**
 * Independent measured-workload assurance verifier; metadata claims alone are insufficient.
 * Its evidence supplies the assurance that `trustPreflight` compares with the floors.
 *
 * @since 0.0.1
 * @example
 * const workload = Layer.succeed(WorkloadGate, workloadVerifier);
 */
export class WorkloadGate extends Context.Tag('@eventiva/contracts/WorkloadGate')<WorkloadGate, TrustVerifier>() {}
/**
 * Independent current custody/key-policy verifier that returns evidence, never a usable key.
 *
 * @since 0.0.1
 * @example
 * const broker = Layer.succeed(BrokerGate, brokerVerifier);
 */
export class BrokerGate extends Context.Tag('@eventiva/contracts/BrokerGate')<BrokerGate, TrustVerifier>() {}

/**
 * Atomically consume a nonce once for the exact request, after all checks. Return only an
 * opaque audit receipt. Providers define approved persistence/retention and fail closed on
 * replay, revoked versions or unavailable storage; retries need a fresh authorized request.
 *
 * @since 0.0.1
 * @example
 * const receipt = yield* (yield* TrustReplay).consume(request, policy);
 */
export class TrustReplay extends Context.Tag('@eventiva/contracts/TrustReplay')<
    TrustReplay,
    {
        /** Consume the exact request nonce atomically after verification, returning only its opaque audit receipt. */
        readonly consume: (request: TrustRequest, policy: TrustPolicy) => Effect.Effect<string, TrustFailure>
    }
>() {}

/**
 * Metadata only: there is deliberately no key, plaintext, handle, or usable release grant.
 * `audit` holds the opaque UUID references from each gate's evidence and the replay receipt;
 * they are sensitive lookup references, and excess properties are refused.
 *
 * @since 0.0.1
 * @example
 * const valid = Schema.is(TrustPreflight)(result);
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
 * A decoded preflight result; `decision` is always `metadata-preflight-only` and `release` always `denied`.
 *
 * @since 0.0.1
 * @example
 * const result: TrustPreflight = yield* trustPreflight(request, policy);
 */
export type TrustPreflight = typeof TrustPreflight.Type;

/**
 * Safe wiring placeholder, not a production verifier. Missing ports also fail unavailable.
 * It provides all four gates and `TrustReplay`, so `trustPreflight` with valid input fails at the identity gate and never reaches a later port.
 *
 * @since 0.0.1
 * @example
 * const refused = trustPreflight(request, policy).pipe(Effect.provide(TrustUnavailable));
 */
export const TrustUnavailable = Layer.mergeAll(
    Layer.succeed(IdentityGate, {
        /**
         * Fail identity verification closed until a trusted verifier is composed.
         *
         * @returns An Effect that never yields evidence.
         * @fails {TrustFailure} Always, for the `identity` gate with `unavailable`.
         */
        verify: () => Effect.fail(new TrustFailure({ gate: 'identity', reason: 'unavailable' })),
    }),
    Layer.succeed(ResourceGate, {
        /**
         * Refuse resource evidence rather than treating missing policy as permission.
         *
         * @returns An Effect that never yields evidence.
         * @fails {TrustFailure} Always, for the `resource` gate with `unavailable`.
         */
        verify: () => Effect.fail(new TrustFailure({ gate: 'resource', reason: 'unavailable' })),
    }),
    Layer.succeed(WorkloadGate, {
        /**
         * Refuse workload assurance without an independently verified measurement.
         *
         * @returns An Effect that never yields evidence.
         * @fails {TrustFailure} Always, for the `workload` gate with `unavailable`.
         */
        verify: () => Effect.fail(new TrustFailure({ gate: 'workload', reason: 'unavailable' })),
    }),
    Layer.succeed(BrokerGate, {
        /**
         * Refuse custody evidence without a live trusted broker verifier.
         *
         * @returns An Effect that never yields evidence.
         * @fails {TrustFailure} Always, for the `broker` gate with `unavailable`.
         */
        verify: () => Effect.fail(new TrustFailure({ gate: 'broker', reason: 'unavailable' })),
    }),
    Layer.succeed(TrustReplay, {
        /**
         * Never claim nonce consumption when no approved replay store exists.
         *
         * @returns An Effect that never yields a receipt.
         * @fails {TrustFailure} Always, for the `replay` gate with `unavailable`.
         */
        consume: () => Effect.fail(new TrustFailure({ gate: 'replay', reason: 'unavailable' })),
    })
);
