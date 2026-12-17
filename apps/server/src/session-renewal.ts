/**
 * @file apps/server/src/session-renewal.ts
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

import { Flags, type Flag } from '@eventiva/contracts/flags';
import {
    IdentityStore,
    SessionActivity,
    SessionRenewalSettings,
    type IdentityRecords,
} from '@eventiva/contracts/identity';
import { Receipt } from '@eventiva/contracts/receipt';
import { CurrentTenant, EpochMillis, Json, Storage } from '@eventiva/contracts/storage';
import type { OidcAccessClaims, OidcVerifier } from '@eventiva/integrations.oidc/token';
import { canonicalJson, IdentityResolver, InputDigest } from '@eventiva/runtime/invocation';
import { Clock, Context, Effect, Either, Layer, Random, type Redacted, Schema } from 'effect';
import { IdentitySessionPolicy } from './identity-session-policy.ts';

/** Default-off capability; declaring this flag does not register an endpoint or classify a request as human activity. */
export const sessionRenewalFlag = {
    key: 'identity.session-renewal-enabled',
    owner: 'platform',
    description: 'Renew live human sessions only through trusted interactive application ingress.',
    safeDefault: false,
} satisfies Flag;

/** Trusted server registration, never a request field; CLI activity cannot renew sessions under the selected owner policy. */
export const InteractiveIngress = Schema.Struct({
    route: Schema.NonEmptyTrimmedString.pipe(Schema.maxLength(512)),
    clientId: Schema.NonEmptyTrimmedString.pipe(Schema.maxLength(512)),
    surface: Schema.Literal('web', 'native'),
    activity: Schema.Literal('human-mutation', 'interactive-read', 'navigation'),
});

/** Closed public denial contains no credentials, identity contents, configuration or SQL diagnostics. */
export class SessionRenewalFailure extends Schema.TaggedError<SessionRenewalFailure>()('SessionRenewalFailure', {
    reason: Schema.Literal('invalid', 'denied', 'unavailable'),
}) {}

/** Routed composition-only capability; a handler supplies its fixed allowlisted route, never a body/header/TTY boolean. */
export class SessionRenewal extends Context.Tag('@eventiva/server/SessionRenewal')<
    SessionRenewal,
    {
        /** Verify the bearer anew and atomically renew real activity; repeated token refresh alone never calls this method. */
        readonly renew: (
            route: string,
            token: Redacted.Redacted<string>
        ) => Effect.Effect<{ readonly expiresAt: number }, SessionRenewalFailure>;
    }
>() {}

/** The trusted verifier, closed allowlist and tenant-bound services one renewal capability captures at construction. */
interface RenewalServices {
    readonly verifier: OidcVerifier;
    readonly routes: ReadonlyArray<typeof InteractiveIngress.Type>;
    readonly tenant: CurrentTenant['Type']['id'];
    readonly store: IdentityStore['Type'];
    readonly storage: Storage['Type'];
    readonly resolver: IdentityResolver['Type'];
    readonly policy: IdentitySessionPolicy['Type'];
    readonly flags: Flags['Type'];
    readonly digest: InputDigest['Type'];
}

/** A stored session read for renewal. */
type StoredSessionRecord = IdentityRecords['session'];
/** The subject an exact federated pair resolves to. */
type RenewalSubject = NonNullable<Effect.Effect.Success<ReturnType<IdentityStore['Type']['lookup']>>>;

/**
 * Tell whether a stored session can no longer be renewed for this subject at this time.
 *
 * @param session - The stored session record.
 * @param subject - The subject the verified token resolves to.
 * @param now - The database-serialized current time.
 * @returns True when the session is inactive, foreign, delegated or expired.
 */
const sessionDenied = (session: StoredSessionRecord, subject: RenewalSubject, now: number) =>
    !session.active || session.subject !== subject || session.delegation !== null || session.expiresAt <= now;

/**
 * Tell whether recorded activity forbids renewal under the current idle policy.
 *
 * A newly tightened idle policy takes effect before, not after, activity admission.
 *
 * @param activity - The session's recorded real-activity anchor.
 * @param issuer - The verified token issuer.
 * @param now - The database-serialized current time.
 * @param idleMs - The currently configured idle window.
 * @returns True when the activity is in the future, past its absolute expiry, from another issuer or already idle.
 */
const activityDenied = (activity: typeof SessionActivity.Type, issuer: string, now: number, idleMs: number) =>
    activity.lastRealActivityAt > now ||
    activity.absoluteExpiresAt <= now ||
    activity.issuer !== issuer ||
    activity.lastRealActivityAt + idleMs <= now;

/** Take the shared guard, then admit only a currently valid token under the enabled flag and this tenant's policy. */
const renewalWindow = (services: RenewalServices, claims: OidcAccessClaims) =>
    Effect.gen(
        /**
         * Serialize identity, policy observation, renewal and durable evidence with logout/revocation.
         *
         * First transactional statement is the shared guard; time spent waiting cannot resurrect expiry.
         */
        function* () {
            const { store, policy, flags, tenant } = services;
            yield* store.lock;
            const now = yield* Schema.decode(EpochMillis)(yield* Clock.currentTimeMillis);
            if (
                now < 0 ||
                claims.notBefore > now ||
                claims.expiresAt <= now ||
                !(yield* flags.evaluate(sessionRenewalFlag)).value
            )
                return yield* new SessionRenewalFailure({ reason: 'denied' });
            const configured = yield* policy.current;
            const settings = yield* Schema.decode(SessionRenewalSettings)({
                idleMs: configured.sessionLifetimeMs,
                absoluteMs: 28_800_000,
            });
            if (configured.tenant !== tenant) return yield* new SessionRenewalFailure({ reason: 'denied' });
            return { now, settings };
        }
    );

/** Resolve the token's live human and read the exact session it names, refusing anything not renewable now. */
const renewableSession = (
    services: RenewalServices,
    claims: OidcAccessClaims,
    window: { readonly now: number; readonly settings: typeof SessionRenewalSettings.Type }
) =>
    Effect.gen(
        /** Identity resolution precedes the session read, so a revoked subject never reaches renewal. */
        function* () {
            const { store, resolver, tenant } = services;
            const { now, settings } = window;
            const subject = yield* store.lookup({ issuer: claims.issuer, subject: claims.subject });
            if (subject === undefined) return yield* new SessionRenewalFailure({ reason: 'denied' });
            yield* resolver.resolve({ subject, session: claims.session, tenant, kind: 'human' });
            const stored = yield* store.get('session', claims.session);
            const session = stored?.value;
            const activity = session?.activity;
            if (stored === undefined || session === undefined || activity === undefined)
                return yield* new SessionRenewalFailure({ reason: 'denied' });
            if (sessionDenied(session, subject, now) || activityDenied(activity, claims.issuer, now, settings.idleMs))
                return yield* new SessionRenewalFailure({ reason: 'denied' });
            return { subject, version: stored.version, session, activity };
        }
    );

/** Everything one admitted renewal writes: the session, its activity anchor and the serialized time and policy. */
interface AdmittedRenewal {
    readonly route: string;
    readonly now: typeof EpochMillis.Type;
    readonly settings: typeof SessionRenewalSettings.Type;
    readonly subject: RenewalSubject;
    readonly version: number;
    readonly session: StoredSessionRecord;
    readonly activity: typeof SessionActivity.Type;
}

/** Renew the session and write hashed, bearer-free lifecycle evidence in the same transaction. */
const recordRenewal = (services: RenewalServices, claims: OidcAccessClaims, renewal: AdmittedRenewal) =>
    Effect.gen(
        /**
         * The renewed expiry never passes the absolute anchor, and the receipt carries no bearer or external subject.
         *
         * Hash actual server classification and lifecycle evidence; never persist a bearer or external subject.
         */
        function* () {
            const { store, storage, digest, tenant } = services;
            const { route, now, settings, subject, session, activity } = renewal;
            const expiresAt = yield* Schema.decode(EpochMillis)(
                Math.min(now + settings.idleMs, activity.absoluteExpiresAt)
            );
            yield* store.put(
                'session',
                {
                    ...session,
                    expiresAt,
                    activity: {
                        ...activity,
                        lastRealActivityAt: now,
                        idleMs: settings.idleMs,
                    },
                },
                renewal.version
            );
            const canonical = canonicalJson({ route, session: claims.session, now, expiresAt });
            if (Either.isLeft(canonical)) return yield* new SessionRenewalFailure({ reason: 'invalid' });
            const inputHash = yield* digest.digest(canonical.right);
            const id = `${now}-${yield* Random.nextInt}-${yield* Random.nextInt}`;
            const receipt = yield* Schema.decode(Receipt)({
                id,
                caller: { subject, session: claims.session, tenant, kind: 'human' },
                action: 'identity.session.renew',
                version: 1,
                inputHash,
                outcome: 'succeeded',
                startedAt: now,
                durationMs: 0,
            });
            const body = yield* Schema.encode(Schema.parseJson(Receipt))(receipt).pipe(
                Effect.flatMap(Schema.decodeUnknown(Json))
            );
            yield* storage.audit(id, body);
            return { expiresAt };
        }
    );

/** Reverify tokens before taking the transaction guard so provider verification never holds the identity lock. */
const renewSession = (services: RenewalServices, route: string, token: Redacted.Redacted<string>) =>
    Effect.gen(
        /**
         * Classification is an exact registration/client pair, not an HTTP method, scope or caller assertion.
         *
         * A matching server route is insufficient without a freshly verified token from its registered app.
         */
        function* () {
            const { verifier, routes, storage } = services;
            const claims = yield* verifier.verify(token).pipe(
                Effect.mapError(
                    /** Authentication refusal does not expose provider details. */
                    () => new SessionRenewalFailure({ reason: 'denied' })
                )
            );
            if (
                claims.issuer !== verifier.issuer ||
                !routes.some(
                    /** Similar route names or another first-party client do not inherit this registration. */
                    (entry) => entry.route === route && entry.clientId === claims.clientId
                )
            )
                return yield* new SessionRenewalFailure({ reason: 'denied' });
            return yield* storage.transaction(
                Effect.gen(
                    /** Serialize identity, policy observation, renewal and durable evidence with logout/revocation. */
                    function* () {
                        const window = yield* renewalWindow(services, claims);
                        const current = yield* renewableSession(services, claims, window);
                        return yield* recordRenewal(services, claims, { route, ...window, ...current });
                    }
                )
            );
        }
    ).pipe(
        Effect.mapError(
            /** Rollback is owned by Storage; only fixed categories leave this capability. */
            (error) =>
                error._tag === 'SessionRenewalFailure'
                    ? error
                    : new SessionRenewalFailure({
                          reason: error._tag === 'InvocationDenied' ? 'denied' : 'unavailable',
                      })
        )
    );

/**
 * Build inside the authenticated tenant route with the SAME IdentityStore/Storage transaction owner. Register only
 * explicit interactive handlers after accepted human activity, never generic HTTP middleware, polling or token refresh.
 * The verifier and registrations are trusted server composition. No CLI registration, endpoint or scheduler is installed.
 */
export const sessionRenewal = (verifier: OidcVerifier, registrations: ReadonlyArray<typeof InteractiveIngress.Type>) =>
    Layer.effect(
        SessionRenewal,
        Effect.gen(
            /**
             * Detach the closed allowlist and capture only tenant-bound services, not a request Caller or mutable
             * configuration.
             *
             * Decode before capturing services: an invalid registration must never publish a partially accepting
             * capability.
             */
            function* () {
                const allowed = yield* Schema.decode(Schema.Array(InteractiveIngress))(registrations, {
                    onExcessProperty: 'error',
                }).pipe(
                    Effect.mapError(
                        /** Invalid trusted registrations must prevent capability publication. */
                        () => new SessionRenewalFailure({ reason: 'invalid' })
                    )
                );
                const routes = allowed.map(
                    /** Copy scalars so a later mutation of the supplied configuration cannot authorize another client or route. */
                    (entry) => ({ ...entry })
                );
                const { id: tenant } = yield* CurrentTenant;
                const store = yield* IdentityStore;
                const storage = yield* Storage;
                const resolver = yield* IdentityResolver;
                const policy = yield* IdentitySessionPolicy;
                const flags = yield* Flags;
                const digest = yield* InputDigest;
                if (store.tenant !== tenant) return yield* new SessionRenewalFailure({ reason: 'denied' });
                const services = { verifier, routes, tenant, store, storage, resolver, policy, flags, digest };
                return SessionRenewal.of({
                    /** Reverify tokens before taking the transaction guard so provider verification never holds the identity lock. */
                    renew: (route, token) => renewSession(services, route, token),
                });
            }
        )
    );
