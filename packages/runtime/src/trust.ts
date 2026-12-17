/**
 * @file packages/runtime/src/trust.ts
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

import {
    Assurance,
    BrokerGate,
    IdentityGate,
    ResourceGate,
    TrustEvidence,
    TrustFailure,
    TrustFailureReason,
    TrustPolicy,
    TrustPreflight,
    TrustReplay,
    TrustRequest,
    WorkloadGate,
    type TrustGate,
    type TrustVerifier,
} from '@eventiva/contracts/trust';
import { Cause, Effect, Option, Schema } from 'effect';

/** Compare every scope component of two requests. */
const sameScope = (a: TrustRequest['scope'], b: TrustRequest['scope']): boolean =>
    a.tenant === b.tenant &&
    a.subject === b.subject &&
    a.audience === b.audience &&
    a.resource === b.resource &&
    a.resourceId === b.resourceId &&
    a.purpose === b.purpose &&
    a.profile === b.profile &&
    a.operation === b.operation;

/** Compare every key-version component of two requests. */
const sameKeys = (a: TrustRequest['keys'], b: TrustRequest['keys']): boolean =>
    a.root === b.root &&
    a.signingAuthority === b.signingAuthority &&
    a.encryptionAuthority === b.encryptionAuthority &&
    a.kek === b.kek &&
    a.kekVersion === b.kekVersion &&
    a.dek === b.dek &&
    a.dekVersion === b.dekVersion;

/** Bind evidence to every nonce, scope and key-version component, not just a resource or principal identifier. */
const sameRequest = (a: TrustRequest, b: TrustRequest): boolean =>
    a.nonce === b.nonce && sameScope(a.scope, b.scope) && sameKeys(a.keys, b.keys);

/** Preserve pure interruption but sanitize adapter failures/defects into this gate's closed failure vocabulary. */
const observe = <A>(
    gate: TrustGate,
    /** Defer adapter invocation so construction defects are sanitized with execution failures. */ check: () => Effect.Effect<
        A,
        TrustFailure
    >
) =>
    Effect.suspend(check).pipe(
        Effect.catchAllCause(
            /**
             * Reject adapter-controlled causes and gate labels without turning cancellation into a trust denial.
             *
             * Only a validated reason survives the boundary; stack traces, arbitrary identifiers and claimed gate
             * labels do not.
             */ (cause) => {
                if (Cause.isInterruptedOnly(cause)) return Effect.interrupt;
                const failure = Cause.failureOption(cause);
                return Effect.fail(
                    new TrustFailure({
                        gate,
                        reason:
                            Option.isSome(failure) &&
                            failure.value instanceof TrustFailure &&
                            Schema.is(TrustFailureReason)(failure.value.reason)
                                ? failure.value.reason
                                : 'unavailable',
                    })
                );
            }
        )
    );

/** Validate one independent gate's exact evidence binding and freshness against trusted policy; return no release authority. */
const verify = (
    gate: TrustEvidence['gate'],
    port: TrustVerifier,
    request: TrustRequest,
    policy: TrustPolicy
): Effect.Effect<TrustEvidence, TrustFailure> =>
    Effect.gen(
        /**
         * Check adapter output schema, request identity and time bounds before it contributes preflight evidence.
         *
         * Do not propagate adapter-controlled causes, identifiers or gate labels.
         */ function* () {
            const observed = yield* observe(
                gate,
                /** Execute this verifier only inside its cause-sanitizing boundary. */ () =>
                    port.verify(request, policy)
            );
            const evidence = yield* Schema.decodeUnknown(TrustEvidence)(observed).pipe(
                Effect.mapError(
                    /** Hide malformed evidence details while retaining the host-selected gate attribution. */ () =>
                        new TrustFailure({ gate, reason: 'invalid' })
                )
            );
            if (evidence.gate !== gate || !sameRequest(evidence.request, request)) {
                return yield* Effect.fail(new TrustFailure({ gate, reason: 'binding' }));
            }
            const earliest = policy.freshAfter[gate];
            if (
                evidence.issuedAt < earliest ||
                evidence.issuedAt > policy.now ||
                evidence.expiresAt <= policy.now ||
                evidence.revocationCheckedAt < earliest ||
                evidence.revocationCheckedAt > policy.now ||
                evidence.revocationCheckedAt < evidence.issuedAt
            ) {
                return yield* Effect.fail(new TrustFailure({ gate, reason: 'stale' }));
            }
            return evidence;
        }
    );

/**
 * Decode the caller request and detach every admitted record from caller aliases.
 *
 * @param input - The caller's trust request.
 * @returns The frozen, detached request, or a preflight invalid failure.
 */
const admitRequest = (input: TrustRequest) =>
    Schema.decodeUnknown(TrustRequest)(input).pipe(
        Effect.mapError(
            /** Reject malformed requests without exposing their scope or key material in diagnostics. */ () =>
                new TrustFailure({ gate: 'preflight', reason: 'invalid' })
        ),
        Effect.map(
            /** Detach every admitted record from caller aliases and prevent adapters from substituting the binding. */ (
                value
            ) =>
                Object.freeze({
                    ...value,
                    scope: Object.freeze({ ...value.scope }),
                    keys: Object.freeze({ ...value.keys }),
                })
        )
    );

/**
 * Decode trusted policy and detach its freshness floors so adapters cannot change them.
 *
 * @param trustedPolicy - The host-owned trust policy.
 * @returns The frozen, detached policy, or a preflight invalid failure.
 */
const admitPolicy = (trustedPolicy: TrustPolicy) =>
    Schema.decodeUnknown(TrustPolicy)(trustedPolicy).pipe(
        Effect.mapError(
            /** Treat malformed trusted policy as preflight failure, not permission to use weaker defaults. */ () =>
                new TrustFailure({ gate: 'preflight', reason: 'invalid' })
        ),
        Effect.map(
            /** Keep assurance and freshness host-owned even across suspended or reference-retaining adapters. */ (
                value
            ) =>
                Object.freeze({
                    ...value,
                    freshAfter: Object.freeze({ ...value.freshAfter }),
                })
        )
    );

/**
 * Resolve every gate port, failing on the first one this host does not provide.
 *
 * @returns The four verifier ports and the replay port, in their fixed gate order.
 */
const requirePorts = () =>
    Effect.gen(
        /** Look up every port before checking availability, then fail in fixed gate order. */ function* () {
            const identityPort = yield* Effect.serviceOption(IdentityGate);
            const resourcePort = yield* Effect.serviceOption(ResourceGate);
            const workloadPort = yield* Effect.serviceOption(WorkloadGate);
            const brokerPort = yield* Effect.serviceOption(BrokerGate);
            const replayPort = yield* Effect.serviceOption(TrustReplay);
            if (Option.isNone(identityPort))
                return yield* Effect.fail(new TrustFailure({ gate: 'identity', reason: 'unavailable' }));
            if (Option.isNone(resourcePort))
                return yield* Effect.fail(new TrustFailure({ gate: 'resource', reason: 'unavailable' }));
            if (Option.isNone(workloadPort))
                return yield* Effect.fail(new TrustFailure({ gate: 'workload', reason: 'unavailable' }));
            if (Option.isNone(brokerPort))
                return yield* Effect.fail(new TrustFailure({ gate: 'broker', reason: 'unavailable' }));
            if (Option.isNone(replayPort))
                return yield* Effect.fail(new TrustFailure({ gate: 'replay', reason: 'unavailable' }));
            return {
                identity: identityPort.value,
                resource: resourcePort.value,
                workload: workloadPort.value,
                broker: brokerPort.value,
                replay: replayPort.value,
            };
        }
    );

/** Compare only validated assurance literals in their declared increasing-strength order. */
const rank = (value: Assurance): number => Assurance.literals.indexOf(value);

/**
 * Select the assurance floor the request's profile and operation mandate before policy can raise it.
 *
 * @param scope - The admitted request scope.
 * @returns The mandatory assurance literal.
 */
const mandatoryAssurance = (scope: TrustRequest['scope']): Assurance => {
    if (scope.profile === 'restricted' && scope.operation === 'server-decrypt') return 'A4';
    return scope.profile === 'baseline' ? 'A1' : 'A2';
};

/** Preflight only. Four live independent gates plus atomic replay are necessary but NOT
 * sufficient for release. Concrete custody/client-release policy is deliberately unresolved.
 * No hook policy, crypto implementation, decryption or broker release is called here.
 */
export const trustPreflight = (
    input: TrustRequest,
    trustedPolicy: TrustPolicy
): Effect.Effect<TrustPreflight, TrustFailure> =>
    Effect.gen(
        /**
         * Collect four live gate proofs and consume replay protection, while explicitly denying any custody or data
         * release.
         *
         * Policy is trusted input but still shape-checked; impossible freshness windows and vault server-decryption
         * fail before adapters run.
         * Decoding may preserve input identity; only detached, immutable records may cross an adapter boundary.
         * Consume the one-use replay token only after every independent proof and the strongest assurance floor
         * succeeds.
         */ function* () {
            const request = yield* admitRequest(input);
            const policy = yield* admitPolicy(trustedPolicy);
            if (
                Object.values(policy.freshAfter).some(
                    /** Reject gate freshness floors that lie beyond the trusted evaluation instant. */ (time) =>
                        time > policy.now
                )
            ) {
                return yield* Effect.fail(new TrustFailure({ gate: 'preflight', reason: 'invalid' }));
            }
            if (request.scope.profile === 'vault' && request.scope.operation === 'server-decrypt') {
                return yield* Effect.fail(new TrustFailure({ gate: 'preflight', reason: 'vault' }));
            }
            const ports = yield* requirePorts();
            const identity = yield* verify('identity', ports.identity, request, policy);
            const resource = yield* verify('resource', ports.resource, request, policy);
            const workload = yield* verify('workload', ports.workload, request, policy);
            const broker = yield* verify('broker', ports.broker, request, policy);
            const mandatory = mandatoryAssurance(request.scope);
            if (rank(workload.assurance) < Math.max(rank(mandatory), rank(policy.minimumAssurance))) {
                return yield* Effect.fail(new TrustFailure({ gate: 'workload', reason: 'assurance' }));
            }
            const replay = yield* observe(
                'replay',
                /** Consume through the replay boundary so provider failures cannot escape as arbitrary causes. */ () =>
                    ports.replay.consume(request, policy)
            );
            return yield* Schema.decodeUnknown(TrustPreflight)({
                decision: 'metadata-preflight-only',
                release: 'denied',
                audit: {
                    identity: identity.reference,
                    resource: resource.reference,
                    workload: workload.reference,
                    broker: broker.reference,
                    replay,
                },
            }).pipe(
                Effect.mapError(
                    /** Reject malformed replay references instead of emitting an unchecked preflight record. */ () =>
                        new TrustFailure({ gate: 'replay', reason: 'invalid' })
                )
            );
        }
    );
