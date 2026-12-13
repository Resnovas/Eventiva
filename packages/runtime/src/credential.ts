/**
 * @file packages/runtime/src/credential.ts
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

import type { Input } from '@eventiva/contracts/action';
import { Caller, CallerIdentity } from '@eventiva/contracts/caller';
import {
    CredentialActionFailure,
    CredentialDenied,
    CredentialEpochMillis,
    CredentialExpired,
    CredentialHandle,
    CredentialId,
    CredentialLabel,
    CredentialResolver,
    CredentialRevoked,
    CredentialUnavailable,
    SecretSealer,
    credentialResource,
    credentialsCreate,
    credentialsDescribe,
    credentialsRevoke,
    parseCredentialOrigin,
} from '@eventiva/contracts/credential';
import { Resources, type ResourceFailure, type ResourceRecord } from '@eventiva/contracts/resource';
import { CurrentTenant } from '@eventiva/contracts/storage';
import { Clock, type Context, Effect, Layer, Option, Redacted, Schema } from 'effect';
import { implement } from './action.ts';
import type { ServerModule } from './host.ts';

const SecretPayload = Schema.String.pipe(Schema.minLength(1), Schema.maxLength(8192));

/** Decode a value against a schema and map any parse failure into a bounded CredentialActionFailure reason. */
const decodeField = <A, I>(schema: Schema.Schema<A, I>, value: I, reason: CredentialActionFailure['reason']) =>
    Schema.decodeUnknown(schema)(value).pipe(
        Effect.mapError(
            /** Discard parse details so secret inputs cannot leak through validation errors. */ () =>
                new CredentialActionFailure({ reason })
        )
    );

/** The parts of a credential binding: tenant, id, scope, owner and endpoint origin. */
interface BindingParts {
    readonly tenant: string;
    readonly id: string;
    readonly scope: string;
    readonly owner: string | null;
    readonly endpoint: string;
}

/** Build the canonical binding string linking tenant, id, scope, owner and endpoint origin. */
const bindingOf = (parts: BindingParts) =>
    JSON.stringify([parts.tenant.toLowerCase(), parts.id.toLowerCase(), parts.scope, parts.owner, parts.endpoint]);

/** Validate canonical caller identity against the immutable composed tenant route. */
const resolveCaller = (route: { readonly id: string }) =>
    Effect.gen(
        /** Require an authenticated caller matching the composed tenant route. */ function* () {
            const presented = yield* Effect.serviceOption(Caller);
            if (Option.isNone(presented)) return yield* new CredentialActionFailure({ reason: 'denied' });
            const caller = yield* decodeField(CallerIdentity, presented.value, 'denied');
            if (!caller.tenant || caller.tenant !== route.id)
                return yield* new CredentialActionFailure({ reason: 'denied' });
            return Object.freeze(caller);
        }
    );

/** Map resource persistence failures into closed action failure categories without retaining raw causes. */
const mapActionError = (error: CredentialActionFailure | ResourceFailure | CredentialUnavailable) => {
    if (error._tag === 'CredentialActionFailure') return error;
    if (error._tag === 'CredentialUnavailable') return new CredentialActionFailure({ reason: error.reason });
    if (error.reason === 'conflict') return new CredentialActionFailure({ reason: 'conflict' });
    if (error.reason === 'denied') return new CredentialActionFailure({ reason: 'denied' });
    return new CredentialActionFailure({ reason: 'storage' });
};

/** The declared credential resource. */
type CredentialResource = Effect.Effect.Success<typeof credentialResource>;
/** One stored credential record. */
type StoredCredential = ResourceRecord<CredentialResource['fields']>;

/** Trusted Resources, SecretSealer, tenant route and declared resource captured at composition time. */
interface CredentialContext {
    readonly resources: Context.Tag.Service<typeof Resources>;
    readonly sealer: Context.Tag.Service<typeof SecretSealer>;
    readonly route: Readonly<Context.Tag.Service<typeof CurrentTenant>>;
    readonly resource: CredentialResource;
}

/**
 * Validate id, origin, label, expiry and secret before sealing and inserting into Resources.
 *
 * @param ctx - The captured credential capabilities.
 * @param input - The create request.
 * @returns The non-secret handle metadata of the stored credential.
 */
const createCredential = (ctx: CredentialContext, input: Input<typeof credentialsCreate>) =>
    Effect.gen(
        /** Validate id, origin, label, expiry and secret before sealing and inserting into Resources. */ function* () {
            const { resources, sealer, route, resource } = ctx;
            const secret = Redacted.make(input.secret);
            const caller = yield* resolveCaller(route);
            const id = yield* decodeField(CredentialId, input.id, 'invalid-request');
            const label = yield* decodeField(CredentialLabel, input.label, 'invalid-request');
            yield* decodeField(SecretPayload, Redacted.value(secret), 'invalid-request');
            const endpoint = yield* parseCredentialOrigin(input.endpoint).pipe(
                Effect.mapError(
                    /** Reject malformed or non-HTTPS/non-loopback origins safely. */ () =>
                        new CredentialActionFailure({ reason: 'invalid-endpoint' })
                )
            );
            const expiresAt = yield* decodeField(CredentialEpochMillis, input.expiresAt, 'invalid-expiry');
            const now = yield* Clock.currentTimeMillis;
            if (expiresAt <= now) return yield* new CredentialActionFailure({ reason: 'invalid-expiry' });
            const owner = input.scope === 'user' ? caller.subject.toLowerCase() : null;
            const binding = bindingOf({ tenant: route.id, id, scope: input.scope, owner, endpoint });
            const ciphertext = yield* sealer.seal(secret, { tenant: route.id, id });
            if (ciphertext.length === 0 || ciphertext === Redacted.value(secret))
                return yield* new CredentialActionFailure({ reason: 'sealer-unavailable' });
            yield* resources
                .create(resource, id, {
                    binding,
                    scope: input.scope,
                    ...(owner !== null ? { owner } : {}),
                    endpoint,
                    label,
                    ciphertext,
                    createdAt: now,
                    expiresAt,
                })
                .pipe(Effect.provideService(Caller, caller), Effect.provideService(CurrentTenant, route));
            return {
                id,
                tenant: route.id,
                scope: input.scope,
                endpoint,
                label,
                createdAt: now,
                expiresAt,
            };
        }
    ).pipe(Effect.mapError(mapActionError));

/**
 * Load the existing record, verify ownership and record `revokedAt` optimistically.
 *
 * @param ctx - The captured credential capabilities.
 * @param input - The revoke request.
 * @returns The credential id and its revocation time.
 */
const revokeCredential = (ctx: CredentialContext, input: Input<typeof credentialsRevoke>) =>
    Effect.gen(
        /** Load the existing record, verify ownership and record `revokedAt` optimistically. */ function* () {
            const { resources, route, resource } = ctx;
            const caller = yield* resolveCaller(route);
            const id = yield* decodeField(CredentialId, input.id, 'invalid-request');
            const existing = yield* resources
                .get(resource, id)
                .pipe(Effect.provideService(Caller, caller), Effect.provideService(CurrentTenant, route));
            if (!existing) return yield* new CredentialActionFailure({ reason: 'not-found' });
            if (existing.value.scope === 'user' && existing.value.owner !== caller.subject.toLowerCase())
                return yield* new CredentialActionFailure({ reason: 'denied' });
            if (existing.value.revokedAt !== undefined)
                return yield* new CredentialActionFailure({ reason: 'already-revoked' });
            const now = yield* Clock.currentTimeMillis;
            yield* resources
                .update(resource, id, existing.revision, { revokedAt: now })
                .pipe(Effect.provideService(Caller, caller), Effect.provideService(CurrentTenant, route));
            return { id, revokedAt: now };
        }
    ).pipe(Effect.mapError(mapActionError));

/**
 * Load metadata from Resources, verify scope/owner and project non-secret fields only.
 *
 * @param ctx - The captured credential capabilities.
 * @param input - The describe request.
 * @returns The non-secret handle metadata and revocation state.
 */
const describeCredential = (ctx: CredentialContext, input: Input<typeof credentialsDescribe>) =>
    Effect.gen(
        /** Load metadata from Resources, verify scope/owner and project non-secret fields only. */ function* () {
            const { resources, route, resource } = ctx;
            const caller = yield* resolveCaller(route);
            const id = yield* decodeField(CredentialId, input.id, 'invalid-request');
            const existing = yield* resources
                .get(resource, id)
                .pipe(Effect.provideService(Caller, caller), Effect.provideService(CurrentTenant, route));
            if (!existing) return yield* new CredentialActionFailure({ reason: 'not-found' });
            const scope = existing.value.scope === 'tenant' ? ('tenant' as const) : ('user' as const);
            if (scope === 'user' && existing.value.owner !== caller.subject.toLowerCase())
                return yield* new CredentialActionFailure({ reason: 'denied' });
            return {
                id,
                tenant: route.id,
                scope,
                endpoint: existing.value.endpoint,
                label: existing.value.label,
                createdAt: existing.value.createdAt,
                expiresAt: existing.value.expiresAt,
                revoked: existing.value.revokedAt !== undefined,
            };
        }
    ).pipe(Effect.mapError(mapActionError));

/**
 * Build the Resources-backed credentials action module (`credentials.create`, `credentials.revoke`,
 * `credentials.describe`). Plaintext secrets are sealed immediately through `SecretSealer` and never returned in
 * action outputs or errors.
 *
 * @since 0.0.1
 * @returns An Effect producing a `ServerModule` ready to register with `ActionHost`.
 * @fails {CredentialActionFailure} With reason `storage` if the resource declaration cannot be prepared.
 * @example
 * const mod = yield* credentialsModule;
 * yield* host.register(mod);
 */
export const credentialsModule: Effect.Effect<
    ServerModule,
    CredentialActionFailure,
    Resources | SecretSealer | CurrentTenant
> = Effect.gen(
    /** Capture trusted Resources, SecretSealer and tenant route at composition time. */ function* () {
        const resources = yield* Resources;
        const sealer = yield* SecretSealer;
        const route = Object.freeze({ ...(yield* CurrentTenant) });
        const resource = yield* credentialResource.pipe(
            Effect.mapError(
                /** Keep schema preparation errors bounded. */ () => new CredentialActionFailure({ reason: 'storage' })
            )
        );
        const ctx: CredentialContext = { resources, sealer, route, resource };

        const create = implement(
            credentialsCreate,
            /** Seal a write-only secret and store only its ciphertext and binding metadata. */ (input) =>
                createCredential(ctx, input)
        );

        const revoke = implement(
            credentialsRevoke,
            /** Permanently revoke a credential owned by the caller or tenant so resolution fails closed. */ (input) =>
                revokeCredential(ctx, input)
        );

        const describe = implement(
            credentialsDescribe,
            /** Return non-secret handle metadata and revocation state without reading or returning plaintext. */ (
                input
            ) => describeCredential(ctx, input)
        );

        return {
            manifest: {
                format: 1,
                id: 'credentials',
                version: '1.0.0',
                description: 'Write-only sealed secrets and revocable endpoint-bound credential handles.',
                actions: [credentialsCreate.name, credentialsRevoke.name, credentialsDescribe.name],
                flags: [
                    {
                        key: 'credentials.enabled',
                        description: 'Enable tenant-scoped credential handle management actions.',
                        owner: 'platform',
                        safeDefault: false,
                    },
                ],
            },
            actions: [create, revoke, describe],
        } satisfies ServerModule;
    }
);

/** The live request a stored credential is checked against before it may be unsealed. */
interface CredentialRequest {
    readonly tenant: string;
    readonly id: string;
    readonly target: string;
    readonly subject: string;
}

/**
 * Check a stored credential against the live request: origin, owner, binding, revocation and expiry, in that order.
 *
 * @param stored - The stored credential, if any.
 * @param request - The live tenant, handle id, normalized target origin and caller subject.
 * @returns The stored credential when it may be unsealed.
 */
const checkStoredCredential = (stored: StoredCredential | undefined, request: CredentialRequest) =>
    Effect.gen(
        /** Refuse a missing, rebound, foreign-owner, revoked or expired credential before unsealing. */ function* () {
            if (!stored) return yield* new CredentialDenied({ reason: 'not-found' });
            if (stored.value.endpoint !== request.target)
                return yield* new CredentialDenied({ reason: 'origin-mismatch' });
            const expectedOwner = stored.value.scope === 'user' ? request.subject.toLowerCase() : null;
            if (stored.value.scope === 'user' && stored.value.owner !== expectedOwner)
                return yield* new CredentialDenied({ reason: 'owner-mismatch' });
            const expectedBinding = bindingOf({
                tenant: request.tenant,
                id: request.id,
                scope: stored.value.scope,
                owner: stored.value.owner ?? null,
                endpoint: stored.value.endpoint,
            });
            if (stored.value.binding !== expectedBinding)
                return yield* new CredentialDenied({ reason: 'tenant-mismatch' });
            if (stored.value.revokedAt !== undefined) return yield* new CredentialRevoked({ id: request.id });
            const now = yield* Clock.currentTimeMillis;
            if (now >= stored.value.expiresAt) return yield* new CredentialExpired({ id: request.id });
            return stored;
        }
    );

/**
 * Verify caller, tenant, handle schema, origin, owner, revocation and expiry, then unseal.
 *
 * @param ctx - The captured Resources, SecretSealer and declared resource.
 * @param handle - The presented credential handle.
 * @param targetOrigin - The origin the secret will be sent to.
 * @returns The unsealed secret.
 */
const resolveCredential = (
    ctx: Omit<CredentialContext, 'route'>,
    handle: Parameters<Context.Tag.Service<typeof CredentialResolver>['resolve']>[0],
    targetOrigin: string
) =>
    Effect.gen(
        /** Verify caller, tenant, handle schema, origin, owner, revocation and expiry, then unseal. */ function* () {
            const tenant = yield* CurrentTenant;
            const caller = yield* Caller;
            const validHandle = yield* Schema.decodeUnknown(CredentialHandle)(handle).pipe(
                Effect.mapError(
                    /** Reject malformed handle values safely. */ () =>
                        new CredentialDenied({ reason: 'invalid-request' })
                )
            );
            if (validHandle.tenant !== tenant.id || caller.tenant !== tenant.id)
                return yield* new CredentialDenied({ reason: 'tenant-mismatch' });
            const normalizedTarget = yield* parseCredentialOrigin(targetOrigin);
            const normalizedHandleOrigin = yield* parseCredentialOrigin(validHandle.endpoint);
            if (normalizedTarget !== normalizedHandleOrigin)
                return yield* new CredentialDenied({ reason: 'origin-mismatch' });
            const stored = yield* ctx.resources
                .get(ctx.resource, validHandle.id)
                .pipe(
                    Effect.mapError(
                        /** Keep storage failure details out of credential errors. */ (error) =>
                            error.reason === 'denied'
                                ? new CredentialDenied({ reason: 'unauthorized' })
                                : new CredentialUnavailable({ reason: 'storage' })
                    )
                );
            const checked = yield* checkStoredCredential(stored, {
                tenant: tenant.id,
                id: validHandle.id,
                target: normalizedTarget,
                subject: caller.subject,
            });
            return yield* ctx.sealer.open(checked.value.ciphertext, {
                tenant: tenant.id,
                id: validHandle.id,
            });
        }
    );

/**
 * Live `CredentialResolver` layer backed by `Resources` and `SecretSealer`. Rereads the persisted credential record on
 * every resolution call, checking tenant, binding, owner, endpoint origin, revocation (`CredentialRevoked`) and
 * exclusive expiry (`CredentialExpired`) before unsealing into `Redacted`.
 *
 * @since 0.0.1
 * @example
 * const resolverLayer = credentialResolverLive;
 */
export const credentialResolverLive: Layer.Layer<CredentialResolver, CredentialUnavailable, Resources | SecretSealer> =
    Layer.effect(
        CredentialResolver,
        Effect.gen(
            /** Capture Resources and SecretSealer; resolve caller and tenant freshly per call. */ function* () {
                const resources = yield* Resources;
                const sealer = yield* SecretSealer;
                const resource = yield* credentialResource.pipe(
                    Effect.mapError(
                        /** Keep resource preparation failures bounded. */ () =>
                            new CredentialUnavailable({ reason: 'storage' })
                    )
                );
                return CredentialResolver.of({
                    /** Reread the persisted credential record and enforce binding, revocation and expiry before unsealing. */
                    resolve: (handle, targetOrigin) =>
                        resolveCredential({ resources, sealer, resource }, handle, targetOrigin),
                });
            }
        )
    );
