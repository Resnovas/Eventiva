/**
 * @file packages/integrations/telemetry.server/src/pseudonym.ts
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

import { createHmac, hkdfSync } from 'node:crypto';
import { TenantId } from '@eventiva/contracts/ids';
import { ModuleId } from '@eventiva/contracts/module-manifest';
import { TelemetrySinkFailure } from '@eventiva/contracts/observability';
import {
    CorrelationAuthority,
    CorrelationIdentity,
    CorrelationIssuer,
    TelemetryConsent,
    TelemetryCorrelation,
    TelemetryExportAuthority,
    TelemetryExportBinding,
    correlationEpochMs,
} from '@eventiva/contracts/telemetry-export';
import { Clock, Config, Effect, Layer, Redacted, Schema } from 'effect';

/**
 * Raw fixture identity stays redacted and server-local; this is not an authentication/issuer endpoint.
 *
 * @since 0.0.1
 * @example
 * const identity = Schema.decodeUnknownSync(FixtureCorrelationIdentity)({ namespace, subject, session, expiresAt });
 */
export const FixtureCorrelationIdentity = Schema.Struct({
    namespace: Schema.Redacted(Schema.NonEmptyString),
    subject: Schema.Redacted(Schema.NonEmptyString),
    session: Schema.Redacted(Schema.NonEmptyString),
    expiresAt: Schema.Number.pipe(Schema.int(), Schema.between(1, Number.MAX_SAFE_INTEGER)),
}).annotations({ parseOptions: { onExcessProperty: 'error' } });
/**
 * Decoded fixture identity whose namespace, subject and session remain redacted until HMAC derivation.
 *
 * @since 0.0.1
 * @example
 * const identity: FixtureCorrelationIdentity = { namespace, subject, session, expiresAt: Date.now() + 60_000 };
 */
export type FixtureCorrelationIdentity = typeof FixtureCorrelationIdentity.Type;

/**
 * Exact secret-store key scope; no environment, tenant, purpose, destination or epoch fallback is permitted.
 *
 * @since 0.0.1
 * @example
 * const scope: CorrelationKeyScope = { environment: 'staging', tenantId, destinationId, purpose, epoch };
 */
export interface CorrelationKeyScope {
    readonly environment: 'test' | 'development' | 'staging';
    readonly tenantId: TelemetryExportBinding['tenantId'];
    readonly destinationId: string;
    readonly purpose: string;
    readonly epoch: number;
}

/**
 * Server-only custody boundary; keys never enter portable contracts, identity tokens or transport attributes.
 *
 * @since 0.0.1
 * @example
 * const keys: CorrelationKeys = yield* rootCorrelationKeys;
 */
export interface CorrelationKeys {
    /** Return the active exact-scope 256-bit key, denying missing/revoked/future epochs without fallback. */
    readonly get: (scope: CorrelationKeyScope) => Effect.Effect<
        {
            readonly scope: CorrelationKeyScope;
            readonly material: Redacted.Redacted<Uint8Array>;
        },
        TelemetrySinkFailure
    >;
}

/**
 * Fixture alias for the exact key scope; fixtures follow the same no-fallback scoping as stored keys.
 *
 * @since 0.0.1
 * @example
 * const scope: FixtureCorrelationKeyScope = { environment: 'development', tenantId, destinationId, purpose, epoch };
 */
export type FixtureCorrelationKeyScope = CorrelationKeyScope;
/**
 * Fixture alias for the key custody boundary, so local proofs exercise the same provider contract.
 *
 * @since 0.0.1
 * @example
 * const keys: FixtureCorrelationKeys = { get: (scope) => Effect.succeed({ scope, material }) };
 */
export type FixtureCorrelationKeys = CorrelationKeys;

const KeyScope = Schema.Struct({
    environment: Schema.Literal('development', 'staging'),
    tenantId: TenantId,
    destinationId: Schema.UUID,
    purpose: ModuleId,
    epoch: Schema.Number.pipe(Schema.int(), Schema.between(0, Number.MAX_SAFE_INTEGER)),
}).annotations({ parseOptions: { onExcessProperty: 'error' } });

/**
 * Derive independent exact-scope hourly HMAC keys from the dedicated 32-byte root (64 hexadecimal characters).
 * HKDF salt/version and framed info prevent cross-environment/tenant/destination/purpose/epoch reuse.
 * Missing/malformed roots deny; this server-only adapter never generates, prints or persists secrets.
 *
 * @since 0.0.1
 * @example
 * const keys = yield* rootCorrelationKeys;
 */
export const rootCorrelationKeys: Effect.Effect<CorrelationKeys, TelemetrySinkFailure> = Config.redacted(
    'TELEMETRY_CORRELATION_ROOT_KEY'
).pipe(
    Effect.mapError(
        /**
         * Configuration diagnostics may include a secret; retain only a bounded reason.
         *
         * @returns The bounded `configuration` failure.
         */
        () => new TelemetrySinkFailure({ reason: 'configuration' })
    ),
    Effect.flatMap(
        /**
         * Validate encoding before retaining the redacted root in the key provider closure.
         *
         * Refuse malformed root material before publishing a provider that could derive correlation keys from it.
         *
         * @param root - The redacted root key, which must be exactly 64 hexadecimal characters.
         * @returns The key provider, or a `configuration` failure for malformed material.
         */
        (root) => {
            if (!/^[0-9a-fA-F]{64}$/.test(Redacted.value(root)))
                return Effect.fail(new TelemetrySinkFailure({ reason: 'configuration' }));
            return Effect.succeed<CorrelationKeys>({
                /**
                 * Derive only the current UTC epoch; no old-key grace, cache or future-key provisioning path.
                 *
                 * @param input - The requested scope, decoded strictly before any secret bytes are read.
                 * @returns The derived 32-byte redacted key with its decoded scope.
                 * @fails {TelemetrySinkFailure} When the scope is invalid, not the current epoch, or HKDF fails.
                 */
                get: (input) =>
                    Effect.gen(
                        /** Snapshot and validate scope before reading secret bytes; no caller-owned scope is retained. */ function* () {
                            const scope = yield* Schema.decodeUnknown(KeyScope)(input).pipe(
                                Effect.mapError(
                                    /**
                                     * Reject out-of-scope derivation without exposing the rejected fields.
                                     *
                                     * @returns The bounded `unavailable` failure.
                                     */
                                    () => new TelemetrySinkFailure({ reason: 'unavailable' })
                                )
                            );
                            if (scope.epoch !== Math.floor((yield* Clock.currentTimeMillis) / correlationEpochMs))
                                return yield* new TelemetrySinkFailure({ reason: 'unavailable' });
                            return yield* Effect.try({
                                /**
                                 * Use local RFC 5869 HKDF-SHA256; raw identity never participates in key derivation.
                                 *
                                 * @returns The decoded scope and its redacted derived key; the owned root copy is zeroed.
                                 */
                                // effect-boundary: Node HKDF can fail; its inputs and secret material remain server-local.
                                try: () => {
                                    const owned = Buffer.from(Redacted.value(root), 'hex');
                                    // effect-boundary: clear only our owned input copy even when the crypto provider throws.
                                    try {
                                        return {
                                            scope,
                                            material: Redacted.make(
                                                new Uint8Array(
                                                    hkdfSync(
                                                        'sha256',
                                                        owned,
                                                        'eventiva.correlation.hkdf.v1',
                                                        JSON.stringify([
                                                            1,
                                                            scope.environment,
                                                            scope.tenantId,
                                                            scope.destinationId,
                                                            scope.purpose,
                                                            scope.epoch,
                                                        ]),
                                                        32
                                                    )
                                                )
                                            ),
                                        };
                                    } finally {
                                        owned.fill(0);
                                    }
                                },
                                /**
                                 * Never retain a crypto exception, root bytes or key scope in an error.
                                 *
                                 * @returns The bounded `unavailable` failure.
                                 */
                                catch: () => new TelemetrySinkFailure({ reason: 'unavailable' }),
                            });
                        }
                    ),
            });
        }
    )
);

/** What an issuer derives pseudonyms for: the trusted binding, the principal and the exact-scope key provider. */
interface CorrelationSubject {
    /** The trusted host export binding. */
    readonly binding: TelemetryExportBinding;
    /** The redacted principal whose pseudonyms are derived. */
    readonly identity: FixtureCorrelationIdentity;
    /** The exact-scope key provider. */
    readonly keys: CorrelationKeys;
}

/** How a calling wrapper admits environments and reads authoritative consent. */
interface CorrelationAdmission {
    /** The authoritative consent read returning an expiry in epoch milliseconds. */
    readonly consent: Effect.Effect<number, TelemetrySinkFailure>;
    /** The configuration naming the running environment; an omitted value must deny. */
    readonly environmentConfig: Config.Config<string>;
    /** The environments the calling wrapper admits. */
    readonly allowed: ReadonlyArray<CorrelationKeyScope['environment']>;
}

/** Scope revocation flag shared by every retained handle of one scope. */
interface Lifecycle {
    /** Whether the owning scope has closed. */
    closed: boolean;
}

/** Everything one admitted issuer scope retains. */
interface Issuer {
    /** The admitted environment named in every key scope. */
    readonly environment: CorrelationKeyScope['environment'];
    /** The decoded trusted binding. */
    readonly trusted: TelemetryExportBinding;
    /** The decoded principal whose pseudonyms are derived. */
    readonly principal: FixtureCorrelationIdentity;
    /** The exact-scope key provider. */
    readonly keys: CorrelationKeys;
    /** The authoritative consent read. */
    readonly consent: Effect.Effect<number, TelemetrySinkFailure>;
    /** The scope revocation flag. */
    readonly lifecycle: Lifecycle;
}

/** A derived key together with the scope the provider returned it for. */
type ScopedKey = Effect.Effect.Success<ReturnType<CorrelationKeys['get']>>;

/** The epoch a token is issued for and its expiry. */
interface CorrelationWindow {
    /** Current UTC correlation epoch. */
    readonly epoch: number;
    /** Token expiry in epoch milliseconds. */
    readonly expiresAt: number;
}

/** Values a stored session's live consent read closes over. */
interface StoredSession {
    /** Persistent consent store. */
    readonly store: TelemetryConsent['Type'];
    /** Live verified identity resolver with its services provided. */
    readonly resolve: Effect.Effect<CorrelationIdentity, TelemetrySinkFailure>;
    /** The session scope revocation flag. */
    readonly lifecycle: Lifecycle;
    /** The decoded trusted binding. */
    readonly trusted: TelemetryExportBinding;
    /** The decoded principal the session was opened for. */
    readonly principal: CorrelationIdentity;
}

/**
 * Local proof only. Deny by default unless NODE_ENV explicitly selects test/development.
 * Consent is a fresh fixture policy read returning its expiry, not a client-carried assertion.
 * Production has no accepting key, identity, issuer, consent-store or network composition.
 *
 * @param binding - The trusted host export binding the issuer is pinned to.
 * @param identity - The redacted fixture principal whose pseudonyms are derived.
 * @param keys - The exact-scope key provider.
 * @param consent - A fresh fixture policy read returning the consent expiry in epoch milliseconds.
 * @returns A layer providing the correlation issuer and authority for this binding and principal.
 * @fails {TelemetrySinkFailure} When NODE_ENV is not test/development, or the binding or identity is invalid.
 * @since 0.0.1
 * @example
 * const layer = fixtureCorrelationLayer(binding, identity, keys, Effect.succeed(Date.now() + 60_000));
 */
export const fixtureCorrelationLayer = (
    binding: TelemetryExportBinding,
    identity: FixtureCorrelationIdentity,
    keys: FixtureCorrelationKeys,
    consent: Effect.Effect<number, TelemetrySinkFailure>
): Layer.Layer<CorrelationIssuer | CorrelationAuthority, TelemetrySinkFailure> =>
    scopedCorrelationLayer(
        { binding, identity, keys },
        {
            consent,
            environmentConfig: Config.string('NODE_ENV').pipe(Config.withDefault('production')),
            allowed: ['test', 'development'],
        }
    );

/**
 * Refuse protected profiles and non-ordinary operations whatever a consent policy says.
 *
 * @param trusted - The decoded trusted binding.
 * @returns Whether the binding is outside the immutable host release floor.
 */
const isProtectedBinding = (trusted: TelemetryExportBinding) =>
    trusted.operation !== 'ordinary' || trusted.profile === 'restricted' || trusted.profile === 'vault';

/**
 * Decide whether the live identity no longer matches the session principal or has expired.
 *
 * @param live - The freshly resolved verified identity.
 * @param principal - The principal the session was opened for.
 * @param now - Current Unix timestamp in milliseconds.
 * @returns Whether namespace, subject or session changed, or the live identity expired.
 */
const isIdentityChanged = (live: CorrelationIdentity, principal: CorrelationIdentity, now: number) =>
    Redacted.value(live.namespace) !== Redacted.value(principal.namespace) ||
    Redacted.value(live.subject) !== Redacted.value(principal.subject) ||
    Redacted.value(live.session) !== Redacted.value(principal.session) ||
    live.expiresAt <= now;

/**
 * Read live persistent consent for the exact authenticated principal.
 *
 * @param session - The stored session's store, resolver, lifecycle, binding and principal.
 * @returns An Effect yielding the earlier of the grant and identity expiries.
 * @fails {TelemetrySinkFailure} With `unavailable` when identity, scope or grant is not live.
 */
const liveConsent = (session: StoredSession) =>
    Effect.gen(
        /**
         * Recheck the exact authenticated principal after every suspension at issuance and dispatch.
         *
         * A database read can suspend past expiry; authorize only a current committed grant.
         */ function* () {
            const live = yield* session.resolve.pipe(
                Effect.flatMap(Schema.decode(Schema.typeSchema(CorrelationIdentity))),
                Effect.mapError(
                    /**
                     * A live identity failure is optional telemetry denial, never raw issuer diagnostics.
                     *
                     * @returns The bounded `unavailable` failure.
                     */
                    () => new TelemetrySinkFailure({ reason: 'unavailable' })
                )
            );
            const now = yield* Clock.currentTimeMillis;
            if (session.lifecycle.closed || isIdentityChanged(live, session.principal, now))
                return yield* new TelemetrySinkFailure({ reason: 'unavailable' });
            const grant = yield* session.store.get({ ...session.trusted }, { ...session.principal });
            const after = yield* Clock.currentTimeMillis;
            if (session.lifecycle.closed || !grant || grant.expiresAt <= after || live.expiresAt <= after)
                return yield* new TelemetrySinkFailure({ reason: 'unavailable' });
            return Math.min(grant.expiresAt, live.expiresAt);
        }
    );

/**
 * Build the release authority that requires exact live consent for the trusted binding.
 *
 * @param trusted - The decoded trusted binding.
 * @param consent - The live consent read.
 * @returns The export authority's authorize operation.
 */
const exportAuthorizer = (
    trusted: TelemetryExportBinding,
    consent: Effect.Effect<number, TelemetrySinkFailure>
): TelemetryExportAuthority['Type']['authorize'] => {
    /**
     * Ordinary diagnostic release still requires exact live persistent consent, even without pseudonyms.
     *
     * @param candidate - The binding a transport proposes to release under; it must equal the trusted one.
     * @returns An effect that succeeds only when release is authorized now.
     * @fails {TelemetrySinkFailure} When the binding differs, the profile is protected, or consent is not live.
     */
    const authorize = (candidate: TelemetryExportBinding) =>
        Effect.gen(
            /**
             * Enforce host profile and binding independently of a transport's own validation.
             *
             * Consent for one host binding cannot authorize a substituted destination or protected profile.
             */ function* () {
                const decoded = yield* Schema.decode(TelemetryExportBinding)(candidate).pipe(
                    Effect.mapError(
                        /**
                         * Hide rejected caller metadata from the release failure.
                         *
                         * @returns The bounded `unavailable` failure.
                         */
                        () => new TelemetrySinkFailure({ reason: 'unavailable' })
                    )
                );
                if (JSON.stringify(decoded) !== JSON.stringify(trusted) || isProtectedBinding(trusted))
                    return yield* new TelemetrySinkFailure({ reason: 'unavailable' });
                yield* consent;
            }
        );
    return authorize;
};

/**
 * Real non-production composition. Each issuance/release rereads verified identity and persistent consent.
 * The trusted identity resolver must recheck active session/tenant routing, not decode an unverified request.
 * No consent management capability or secret is exposed to clients. Production remains unconditionally denied.
 *
 * @template R - Services the live identity resolver needs.
 * @param binding - The trusted host export binding.
 * @param identity - The verified principal the session was opened for.
 * @param keys - The exact-scope key provider.
 * @param currentIdentity - The trusted resolver that rereads the live verified identity on every check.
 * @returns A layer providing the issuer, the correlation authority and the export authority for this session scope.
 * @fails {TelemetrySinkFailure} When the environment is not development/staging, or the binding or identity is invalid.
 * @since 0.0.1
 * @example
 * const layer = storedCorrelationLayer(binding, identity, keys, resolveVerifiedIdentity);
 */
export const storedCorrelationLayer = <R>(
    binding: TelemetryExportBinding,
    identity: CorrelationIdentity,
    keys: CorrelationKeys,
    currentIdentity: Effect.Effect<CorrelationIdentity, TelemetrySinkFailure, R>
): Layer.Layer<
    CorrelationIssuer | CorrelationAuthority | TelemetryExportAuthority,
    TelemetrySinkFailure,
    TelemetryConsent | R
> =>
    Layer.unwrapScoped(
        Effect.gen(
            /**
             * Close over persistent policy without caching a consent grant or trusting a request assertion.
             *
             * Retained handles share this scope's revocation state, not a cached authorization decision.
             */ function* () {
                const store = yield* TelemetryConsent;
                const context = yield* Effect.context<R>();
                const lifecycle: Lifecycle = { closed: false };
                yield* Effect.addFinalizer(
                    /**
                     * Revoke retained release handles on session-scope disposal.
                     *
                     * @returns The effect that marks this scope closed.
                     */
                    () =>
                        Effect.sync(
                            /** Scope closure cannot be reversed by a still-present database grant. */ () => {
                                lifecycle.closed = true;
                            }
                        )
                );
                const trusted = yield* Schema.decode(TelemetryExportBinding)(binding).pipe(
                    Effect.mapError(
                        /**
                         * Do not retain rejected host provenance in configuration errors.
                         *
                         * @returns The bounded `configuration` failure.
                         */
                        () => new TelemetrySinkFailure({ reason: 'configuration' })
                    )
                );
                const principal = yield* Schema.decode(Schema.typeSchema(CorrelationIdentity))(identity).pipe(
                    Effect.mapError(
                        /**
                         * Omit schema details containing raw identity.
                         *
                         * @returns The bounded `configuration` failure.
                         */
                        () => new TelemetrySinkFailure({ reason: 'configuration' })
                    )
                );
                const resolve = currentIdentity.pipe(Effect.provide(context));
                const consent = liveConsent({ store, resolve, lifecycle, trusted, principal });
                return Layer.merge(
                    scopedCorrelationLayer(
                        { binding: trusted, identity: principal, keys },
                        {
                            consent,
                            environmentConfig: Config.string('EVENTIVA_ENVIRONMENT').pipe(
                                Config.withDefault('production')
                            ),
                            allowed: ['development', 'staging'],
                        }
                    ),
                    Layer.succeed(TelemetryExportAuthority, { authorize: exportAuthorizer(trusted, consent) })
                );
            }
        )
    );

/**
 * Admit only a known non-production environment that the calling wrapper allows.
 *
 * @param environment - The configured environment name.
 * @param allowed - The environments the calling wrapper admits.
 * @returns Whether the environment is test, development or staging and allowed.
 */
const isAdmittedEnvironment = (
    environment: string,
    allowed: ReadonlyArray<CorrelationKeyScope['environment']>
): environment is CorrelationKeyScope['environment'] =>
    (environment === 'test' || environment === 'development' || environment === 'staging') &&
    allowed.includes(environment);

/**
 * Obtain a fresh consent deadline; policy must include exact destination/purpose release and live protection.
 *
 * @param issuer - The admitted issuer scope.
 * @returns An Effect yielding the earlier of the consent and principal expiries.
 * @fails {TelemetrySinkFailure} With `unavailable` when the scope closed, the binding is protected or consent is not live.
 */
const consentDeadline = (issuer: Issuer) =>
    Effect.gen(
        /**
         * The immutable host floor cannot be waived by a permissive fixture policy.
         *
         * Consent can suspend across expiry or scope disposal; both checks need post-consent state.
         */ function* () {
            if (issuer.lifecycle.closed || isProtectedBinding(issuer.trusted))
                return yield* new TelemetrySinkFailure({ reason: 'unavailable' });
            const expiry = yield* issuer.consent;
            const now = yield* Clock.currentTimeMillis;
            if (
                issuer.lifecycle.closed ||
                !Number.isSafeInteger(expiry) ||
                expiry <= now ||
                issuer.principal.expiresAt <= now
            )
                return yield* new TelemetrySinkFailure({ reason: 'unavailable' });
            return Math.min(expiry, issuer.principal.expiresAt);
        }
    );

/**
 * Decide whether a provider returned a key for a different scope or of the wrong length.
 *
 * @param issuer - The admitted issuer scope.
 * @param key - The derived key and its reported scope.
 * @param epoch - The epoch the key was requested for.
 * @returns Whether the key cannot be used for this issuance.
 */
const isForeignKey = (issuer: Issuer, key: ScopedKey, epoch: number) =>
    key.scope.epoch !== epoch ||
    key.scope.environment !== issuer.environment ||
    key.scope.tenantId !== issuer.trusted.tenantId ||
    key.scope.destinationId !== issuer.trusted.destinationId ||
    key.scope.purpose !== issuer.trusted.purpose ||
    Redacted.value(key.material).byteLength !== 32;

/**
 * Compute the person and session HMAC pseudonyms for one epoch.
 *
 * @param issuer - The admitted issuer scope.
 * @param key - The derived exact-scope key.
 * @param window - The epoch and expiry of the token.
 * @returns An Effect yielding the correlation token.
 * @fails {TelemetrySinkFailure} With `unavailable` when HMAC fails.
 */
const derivePseudonyms = (issuer: Issuer, key: ScopedKey, window: CorrelationWindow) =>
    Effect.try({
        /**
         * Canonical JSON arrays frame opaque UTF-8 strings without delimiter collisions or normalization.
         *
         * Clear only our copy, never the injected owner's buffer; JS strings/crypto copies cannot be proven zeroized.
         *
         * @returns The correlation token; the owned key copy is zeroed before returning.
         */
        // effect-boundary: Node HMAC can throw; raw preimages and owned key copies never leave this integration.
        try: () => {
            const ownedKey = Uint8Array.from(Redacted.value(key.material));
            const scope = [
                'eventiva.correlation.v1',
                issuer.environment,
                issuer.trusted.tenantId,
                issuer.trusted.destinationId,
                issuer.trusted.purpose,
                window.epoch,
            ];
            /**
             * Separate session/person domains; raw identifiers are neither returned nor logged.
             *
             * @param kind - The pseudonym domain; only `session` includes the session identifier.
             * @returns The hexadecimal HMAC-SHA256 digest for that domain.
             */
            const hash = (kind: 'person' | 'session') =>
                createHmac('sha256', ownedKey)
                    .update(
                        JSON.stringify([
                            ...scope,
                            kind,
                            Redacted.value(issuer.principal.namespace),
                            Redacted.value(issuer.principal.subject),
                            ...(kind === 'session' ? [Redacted.value(issuer.principal.session)] : []),
                        ]),
                        'utf8'
                    )
                    .digest('hex');
            // effect-boundary: Release our HMAC key copy even when the Node crypto primitive throws.
            try {
                return {
                    version: 1,
                    person: hash('person'),
                    session: hash('session'),
                    epoch: window.epoch,
                    expiresAt: window.expiresAt,
                } satisfies TelemetryCorrelation;
            } finally {
                ownedKey.fill(0);
            }
        },
        /**
         * Discard crypto/key details instead of retaining a vendor cause.
         *
         * @returns The bounded `unavailable` failure.
         */
        catch: () => new TelemetrySinkFailure({ reason: 'unavailable' }),
    });

/**
 * Build the issuance operation for one admitted scope.
 *
 * @param issuer - The admitted issuer scope.
 * @returns The correlation issuer's issue operation.
 */
const issuerOf = (issuer: Issuer): CorrelationIssuer['Type']['issue'] => {
    /**
     * Derive with current exact-scope keys and recheck policy after asynchronous key preparation.
     *
     * @param optIn - The caller's explicit opt-in; anything other than `true` denies.
     * @returns Version 1 person and session pseudonyms for the current epoch, with their expiry.
     * @fails {TelemetrySinkFailure} When opt-in, consent, scope, epoch or key checks fail, or HMAC fails.
     */
    const issue = (optIn: boolean) =>
        Effect.gen(
            /**
             * A token is not authority; every issuance and presentation reruns live fixture consent.
             *
             * Key access may suspend across revocation or rotation; an earlier consent result is insufficient.
             */ function* () {
                if (optIn !== true) return yield* new TelemetrySinkFailure({ reason: 'unavailable' });
                yield* consentDeadline(issuer);
                const epoch = Math.floor((yield* Clock.currentTimeMillis) / correlationEpochMs);
                const key = yield* issuer.keys.get({
                    environment: issuer.environment,
                    tenantId: issuer.trusted.tenantId,
                    destinationId: issuer.trusted.destinationId,
                    purpose: issuer.trusted.purpose,
                    epoch,
                });
                const expiresAt = Math.min(yield* consentDeadline(issuer), (epoch + 1) * correlationEpochMs);
                const currentEpoch = Math.floor((yield* Clock.currentTimeMillis) / correlationEpochMs);
                if (currentEpoch !== epoch || isForeignKey(issuer, key, epoch))
                    return yield* new TelemetrySinkFailure({ reason: 'unavailable' });
                return yield* derivePseudonyms(issuer, key, { epoch, expiresAt });
            }
        );
    return issue;
};

/**
 * Compare every binding field a correlation release depends on.
 *
 * @param decoded - The binding proposed for release, already decoded.
 * @param trusted - The decoded trusted binding.
 * @returns Whether any field differs.
 */
const differsFromTrusted = (decoded: TelemetryExportBinding, trusted: TelemetryExportBinding) =>
    decoded.tenantId !== trusted.tenantId ||
    decoded.destinationId !== trusted.destinationId ||
    decoded.purpose !== trusted.purpose ||
    decoded.moduleId !== trusted.moduleId ||
    decoded.moduleVersion !== trusted.moduleVersion ||
    decoded.generation !== trusted.generation ||
    decoded.profile !== trusted.profile ||
    decoded.operation !== trusted.operation;

/**
 * Decide whether a presented token differs from a fresh derivation or is outside its validity.
 *
 * @param token - The presented, decoded token.
 * @param current - The freshly derived token.
 * @param now - Current Unix timestamp in milliseconds.
 * @returns Whether the token must be refused.
 */
const isRejectedToken = (token: TelemetryCorrelation, current: TelemetryCorrelation, now: number) =>
    token.person !== current.person ||
    token.session !== current.session ||
    token.epoch !== current.epoch ||
    token.expiresAt <= now ||
    token.expiresAt > current.expiresAt;

/**
 * Build the correlation release authority that re-derives every presented token.
 *
 * @param issuer - The admitted issuer scope.
 * @param issue - The issuance operation of the same scope.
 * @returns The correlation authority's authorize operation.
 */
const correlationAuthorizer = (
    issuer: Issuer,
    issue: CorrelationIssuer['Type']['issue']
): CorrelationAuthority['Type']['authorize'] => {
    /**
     * Recompute from this scope's trusted fixture identity; possession never authorizes another caller.
     *
     * @param candidate - The binding proposed for release; every field must equal the trusted one.
     * @param input - The presented correlation token, re-derived and compared before release.
     * @returns An effect that succeeds only when the token matches a fresh derivation.
     * @fails {TelemetrySinkFailure} When the binding or token differs, has expired, or issuance is denied.
     */
    const authorize = (candidate: TelemetryExportBinding, input: TelemetryCorrelation) =>
        Effect.gen(
            /**
             * Validate every binding field and token before any provider can serialize correlation.
             *
             * Re-derivation binds possession to this trusted principal without a stored reverse-ID map.
             */ function* () {
                const decoded = yield* Schema.decode(TelemetryExportBinding)(candidate).pipe(
                    Effect.mapError(
                        /**
                         * Caller-selected provenance cannot enter public errors.
                         *
                         * @returns The bounded `unavailable` failure.
                         */
                        () => new TelemetrySinkFailure({ reason: 'unavailable' })
                    )
                );
                if (differsFromTrusted(decoded, issuer.trusted))
                    return yield* new TelemetrySinkFailure({ reason: 'unavailable' });
                const token = yield* Schema.decode(TelemetryCorrelation)(input).pipe(
                    Effect.mapError(
                        /**
                         * No input or schema cause crosses the failure boundary.
                         *
                         * @returns The bounded `unavailable` failure.
                         */
                        () => new TelemetrySinkFailure({ reason: 'unavailable' })
                    )
                );
                const current = yield* issue(true);
                const now = yield* Clock.currentTimeMillis;
                if (isRejectedToken(token, current, now))
                    return yield* new TelemetrySinkFailure({ reason: 'unavailable' });
            }
        );
    return authorize;
};

/**
 * Shared HMAC implementation; wrappers select environment admission and authoritative consent, never crypto variants.
 *
 * @param subject - The trusted binding, the redacted principal and the exact-scope key provider.
 * @param admission - The authoritative consent read, the environment configuration and the admitted environments.
 * @returns A layer providing the correlation issuer and authority, revoked when its scope closes.
 * @fails {TelemetrySinkFailure} When the environment is not admitted, or the binding or identity is invalid.
 */
const scopedCorrelationLayer = (
    subject: CorrelationSubject,
    admission: CorrelationAdmission
): Layer.Layer<CorrelationIssuer | CorrelationAuthority, TelemetrySinkFailure> =>
    Layer.unwrapScoped(
        Effect.gen(
            /**
             * Keep raw identities and key access within this scoped server integration.
             *
             * An omitted environment must never turn fixture cryptography into an accepting production issuer.
             */ function* () {
                const environment = yield* admission.environmentConfig.pipe(
                    Effect.mapError(
                        /**
                         * Configuration diagnostics are not safe identity diagnostics.
                         *
                         * @returns The bounded `configuration` failure.
                         */
                        () => new TelemetrySinkFailure({ reason: 'configuration' })
                    )
                );
                if (!isAdmittedEnvironment(environment, admission.allowed))
                    return yield* new TelemetrySinkFailure({ reason: 'unavailable' });
                const trusted = yield* Schema.decode(TelemetryExportBinding)(subject.binding).pipe(
                    Effect.mapError(
                        /**
                         * Never expose rejected binding fields through schema diagnostics.
                         *
                         * @returns The bounded `configuration` failure.
                         */
                        () => new TelemetrySinkFailure({ reason: 'configuration' })
                    )
                );
                const principal = yield* Schema.decode(Schema.typeSchema(FixtureCorrelationIdentity))(
                    subject.identity
                ).pipe(
                    Effect.mapError(
                        /**
                         * Raw fixture identity never appears in the public failure channel.
                         *
                         * @returns The bounded `configuration` failure.
                         */
                        () => new TelemetrySinkFailure({ reason: 'configuration' })
                    )
                );
                const lifecycle: Lifecycle = { closed: false };
                yield* Effect.addFinalizer(
                    /**
                     * Invalidate retained issuer/authority handles after trusted session disposal.
                     *
                     * @returns The effect that marks this scope closed.
                     */
                    () =>
                        Effect.sync(
                            /** Scope closure cannot mint, replay or prolong linkage. */ () => {
                                lifecycle.closed = true;
                            }
                        )
                );
                const issuer: Issuer = {
                    environment,
                    trusted,
                    principal,
                    keys: subject.keys,
                    consent: admission.consent,
                    lifecycle,
                };
                const issue = issuerOf(issuer);
                return Layer.merge(
                    Layer.succeed(CorrelationIssuer, { issue }),
                    Layer.succeed(CorrelationAuthority, { authorize: correlationAuthorizer(issuer, issue) })
                );
            }
        )
    );
