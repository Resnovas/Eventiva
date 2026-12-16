/**
 * @file packages/runtime/src/identity.ts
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

import type { ActionSpec } from '@eventiva/contracts/action';
import { Authorizer, CallerIdentity } from '@eventiva/contracts/caller';
import { Forbidden } from '@eventiva/contracts/errors';
import {
    IdentityStore,
    IdentityFailure,
    type IdentityKind,
    type IdentityRecords,
    Grant,
    identityFlag,
    organizationGet,
    organizationSet,
    membershipSet,
    roleSet,
    teamSet,
    profileGet,
    profileSet,
    auditList,
    membershipGet,
    roleGet,
    teamGet,
} from '@eventiva/contracts/identity';
import { SessionId, type SubjectId } from '@eventiva/contracts/ids';
import { CurrentTenant, EpochMillis } from '@eventiva/contracts/storage';
import { Clock, Context, Effect, Layer, Redacted, Schema } from 'effect';
import { implement } from './action.ts';
import type { ServerModule } from './host.ts';
import { ExecutionPolicy, IdentityResolver, InvocationDenied } from './invocation.ts';

/** Identify principal kinds that must carry a live independent human delegation. */
const agent = (kind: CallerIdentity['kind']) => kind === 'first-party-agent' || kind === 'external-agent';
/** Reject identity checks with a fixed diagnostic that reveals no session, membership or grant details. */
const denied = () => new InvocationDenied({ action: '<identity>', reason: 'identity-denied' });
/** Require a matching permission with nonempty resource scope; discovery omits only the concrete target comparison. */
const permits = (grants: ReadonlyArray<typeof Grant.Type>, permission: string, resource?: string) =>
    grants.some(
        /** Match explicit target or wildcard authority without treating an empty grant scope as permission. */
        (grant) =>
            grant.permission === permission &&
            grant.resources.length > 0 &&
            (resource === undefined || grant.resources.includes('*') || grant.resources.includes(resource))
    );

/** Name the fixed singleton targets of organization and audit actions. */
const fixedTarget = (spec: ActionSpec): string | undefined => {
    if (spec.name === organizationGet.name || spec.name === organizationSet.name) return 'organization';
    if (spec.name === auditList.name) return 'audit';
    return undefined;
};

/** Read the profile subject a profile action addresses, only when its schema matches. */
const profileTarget = <Input>(spec: ActionSpec, input: Input): string | undefined => {
    if (spec.name === profileGet.name && Schema.is(profileGet.input)(input)) return input.subject;
    if (spec.name === profileSet.name && Schema.is(profileSet.input)(input)) return input.value.id;
    return undefined;
};

/** Read the record id a membership, role or team write addresses, only when its schema matches. */
const writeTarget = <Input>(spec: ActionSpec, input: Input): string | undefined => {
    if (spec.name === membershipSet.name && Schema.is(membershipSet.input)(input)) return input.value.id;
    if (spec.name === roleSet.name && Schema.is(roleSet.input)(input)) return input.value.id;
    if (spec.name === teamSet.name && Schema.is(teamSet.input)(input)) return input.value.id;
    return undefined;
};

/** Read the record id a membership, role or team read addresses, only when its schema matches. */
const readTarget = <Input>(spec: ActionSpec, input: Input): string | undefined => {
    if (spec.name === membershipGet.name && Schema.is(membershipGet.input)(input)) return input.id;
    if (spec.name === roleGet.name && Schema.is(roleGet.input)(input)) return input.id;
    if (spec.name === teamGet.name && Schema.is(teamGet.input)(input)) return input.id;
    return undefined;
};

/**
 * Only this module's resource grammar is known here. Other modules need their own explicit target policy.
 *
 * Action names select the grammar, but only a matching schema permits reading a caller-supplied target field.
 */
const target = <Input>(spec: ActionSpec, input: Input): string | undefined =>
    fixedTarget(spec) ?? profileTarget(spec, input) ?? writeTarget(spec, input) ?? readTarget(spec, input);

/** The tenant-routed trusted identity store every identity check reads. */
type IdentityStoreService = Context.Tag.Service<typeof IdentityStore>;
/** A live session row as the trusted store holds it. */
type SessionRecord = IdentityRecords['session'];
/** The human delegation a delegated agent session carries. */
type SessionDelegation = NonNullable<SessionRecord['delegation']>;

/**
 * Require both a live principal and live tenant membership before deriving authority for a subject.
 *
 * @param store - The routed identity store.
 * @param subject - The subject to check.
 * @returns The live principal and membership records.
 */
const active = (store: IdentityStoreService, subject: SubjectId) =>
    Effect.gen(
        /**
         * Reject a deactivated principal or tenant membership even if the other record remains active.
         *
         * Principal activation alone cannot confer membership in this routed organization.
         */ function* () {
            const principal = yield* store.get('principal', subject);
            const membership = yield* store.get('membership', subject);
            if (!principal?.value.active || !membership?.value.active) return yield* denied();
            return { principal: principal.value, membership: membership.value };
        }
    );

/**
 * Decide whether a session cannot carry this caller now: inactive, someone else's, expired or of another kind.
 *
 * @param session - The stored session, if any.
 * @param caller - The decoded presented caller.
 * @param principalKind - The live principal's kind.
 * @param now - The trusted current instant.
 * @returns True when the session must be refused.
 */
const sessionDenied = (
    session: SessionRecord | undefined,
    caller: CallerIdentity,
    principalKind: CallerIdentity['kind'],
    now: number
) =>
    !session?.active || session.subject !== caller.subject || session.expiresAt <= now || principalKind !== caller.kind;

/**
 * Decide whether an agent's delegation fails to name a distinct presented human within the session's lifetime.
 *
 * @param delegation - The session's delegation.
 * @param caller - The decoded presented caller.
 * @param session - The agent's live session.
 * @param now - The trusted current instant.
 * @returns True when the delegation must be refused.
 */
const delegationDenied = (delegation: SessionDelegation, caller: CallerIdentity, session: SessionRecord, now: number) =>
    delegation.human === caller.subject ||
    delegation.human !== caller.onBehalfOf ||
    delegation.expiresAt <= now ||
    delegation.expiresAt > session.expiresAt;

/**
 * Require the delegating human to be independently live, with an undelegated live session of their own.
 *
 * @param store - The routed identity store.
 * @param delegation - The agent session's delegation.
 * @param now - The trusted current instant.
 * @returns Success when the human authority behind the delegation is live.
 */
const verifyDelegatingHuman = (store: IdentityStoreService, delegation: SessionDelegation, now: number) =>
    Effect.gen(
        /** A delegation is only as live as the human principal, membership and session that issued it. */ function* () {
            const human = yield* active(store, delegation.human);
            const humanSession = (yield* store.get('session', delegation.session))?.value;
            if (
                human.principal.kind !== 'human' ||
                !humanSession?.active ||
                humanSession.subject !== delegation.human ||
                humanSession.expiresAt <= now ||
                humanSession.delegation !== null
            )
                return yield* denied();
        }
    );

/**
 * Rebuild usable authority from live session/principal/membership and human-delegation records, not presented claims.
 *
 * @param store - The routed identity store.
 * @param tenant - The routed tenant id.
 * @param presented - The caller as presented.
 * @returns The validated caller and its live delegation, if any.
 */
const refresh = (store: IdentityStoreService, tenant: string, presented: CallerIdentity) =>
    Effect.gen(
        /**
         * Lock trusted identity state before checking session lifetime and independently active delegating human
         * authority.
         *
         * Keep authority observations under the store lock so revocation cannot be bypassed by mixing record versions.
         */ function* () {
            const caller = yield* Schema.decodeUnknown(CallerIdentity)(presented, {
                onExcessProperty: 'error',
            }).pipe(Effect.mapError(denied));
            if (caller.tenant !== tenant) return yield* denied();
            yield* store.lock;
            const now = yield* Clock.currentTimeMillis;
            const session = (yield* store.get('session', caller.session))?.value;
            const { principal } = yield* active(store, caller.subject);
            if (session === undefined || sessionDenied(session, caller, principal.kind, now)) return yield* denied();
            const delegation = session.delegation;
            if (agent(caller.kind)) {
                if (delegation === null || delegationDenied(delegation, caller, session, now)) return yield* denied();
                yield* verifyDelegatingHuman(store, delegation, now);
            } else if (delegation !== null || caller.onBehalfOf !== undefined) return yield* denied();
            return { caller, delegation };
        }
    ).pipe(
        Effect.catchTag(
            'StorageFailure',
            /** Loss of authoritative identity storage is denial, not permission to trust stale presented claims. */ () =>
                Effect.fail(denied())
        )
    );

/**
 * Derive current grants from active membership and its live teams, deduplicating role lookups.
 *
 * @param store - The routed identity store.
 * @param subject - The subject whose grants to derive.
 * @returns Every grant the subject's live roles confer.
 */
const grantsFor = (store: IdentityStoreService, subject: SubjectId) =>
    Effect.gen(
        /**
         * Resolve the union of membership/team roles from trusted storage rather than request-carried roles.
         *
         * Resolve role definitions live: retaining a role id must not preserve permissions removed from that role.
         */ function* () {
            const { membership } = yield* active(store, subject);
            const teams = yield* store.teams(subject);
            const roles = [
                ...new Set([
                    ...membership.roles,
                    ...teams.flatMap(
                        /** Include team-assigned role references in the same live authority set. */ (team) =>
                            team.roles
                    ),
                ]),
            ];
            const entries = yield* Effect.forEach(
                roles,
                /** Read each distinct role from the routed authoritative store. */ (id) => store.get('role', id)
            );
            return entries.flatMap(
                /** Missing role definitions confer no grants rather than retaining a stale permission snapshot. */ (
                    entry
                ) => entry?.value.grants ?? []
            );
        }
    );

/**
 * Require the principal's grants and, for delegation, both human and delegation grant scopes to permit the operation.
 *
 * @param scope - The routed identity store and tenant id.
 * @param caller - The presented caller.
 * @param spec - The action being authorized.
 * @param resource - The concrete decoded target, or undefined for discovery.
 * @returns Success when every applicable grant set permits the operation.
 */
const authorize = (
    scope: { readonly store: IdentityStoreService; readonly tenant: string },
    caller: CallerIdentity,
    spec: ActionSpec,
    resource?: string
) =>
    Effect.gen(
        /**
         * Revalidate session authority before intersecting current principal, human and delegated grants.
         *
         * Delegation narrows authority; it cannot union the agent's grants with otherwise unavailable human
         * permissions.
         */ function* () {
            const live = yield* refresh(scope.store, scope.tenant, caller);
            const own = yield* grantsFor(scope.store, caller.subject);
            if (!permits(own, spec.permission, resource)) return yield* denied();
            if (live.delegation !== null) {
                const human = yield* grantsFor(scope.store, live.delegation.human);
                if (
                    !permits(human, spec.permission, resource) ||
                    !permits(live.delegation.grants, spec.permission, resource)
                )
                    return yield* denied();
            }
        }
    ).pipe(
        Effect.mapError(
            /** Publish only a bounded action denial, never which private identity record or grant failed. */ () =>
                new Forbidden({ action: spec.name, reason: 'identity-policy-denied' })
        )
    );

/** Build inside a routed tenant. No presented principal, role, membership or delegation claim is authoritative. */
export const identitySecurity = Layer.unwrapEffect(
    Effect.gen(
        /**
         * Bind identity refresh, discovery and target policy to one tenant-routed trusted identity store.
         *
         * Store routing is established at composition, never inferred from a presented token or tenant claim.
         */ function* () {
            const store = yield* IdentityStore;
            const tenant = yield* CurrentTenant;
            if (store.tenant !== tenant.id) return yield* denied();
            const scope = { store, tenant: tenant.id };
            return Layer.mergeAll(
                Layer.succeed(IdentityResolver, {
                    /** Refresh authority without granting discovery or decoded-target permission. */
                    resolve: (caller) =>
                        refresh(store, tenant.id, caller).pipe(
                            Effect.map(
                                /** Return the validated caller, keeping trusted delegation evidence inside policy evaluation. */ (
                                    live
                                ) => live.caller
                            )
                        ),
                }),
                Layer.succeed(Authorizer, {
                    /** Check discovery-level permission before input decoding, without claiming authorization for a concrete target. */
                    canInvoke: (caller, spec) => authorize(scope, caller, spec),
                    /**
                     * Require this module's explicit decoded-target grammar; unknown module actions need a separate
                     * target policy.
                     *
                     * Discovery permission is insufficient when no module-owned resource target can be established.
                     */
                    check: (caller, spec, input) => {
                        const resource = target(spec, input);
                        return resource === undefined
                            ? Effect.fail(new Forbidden({ action: spec.name, reason: 'resource-policy-required' }))
                            : authorize(scope, caller, spec, resource);
                    },
                }),
                Layer.succeed(ExecutionPolicy, {
                    /** Apply identity actions' declared approval floor and permission-risk step-up; no resource capacity/state model is supplied here. */
                    inspect: (_caller, spec) =>
                        Effect.succeed({
                            approval: spec.approval,
                            routinePreauthorized: false,
                            stepUp: spec.risk === 'permission',
                            bounds: {},
                            dependenciesReady: true,
                            capacityAvailable: true,
                        }),
                })
            );
        }
    )
);

/** Backend verification boundary. MUST validate signature, algorithm, key provenance and token type before returning.
 * No production implementation is supplied. Decoding a JWT is NOT verification.
 */
export class StandardsTokenVerifier extends Context.Tag('@eventiva/runtime/StandardsTokenVerifier')<
    StandardsTokenVerifier,
    {
        /** Verify token cryptography/provenance/type and return claims for subsequent trusted issuer/audience/session binding. */
        readonly verify: (
            token: Redacted.Redacted<string>
        ) => Effect.Effect<typeof VerifiedTokenClaims.Encoded, InvocationDenied>;
    }
>() {}
export const VerifiedTokenClaims = Schema.Struct({
    issuer: Schema.NonEmptyString,
    subject: Schema.NonEmptyString,
    audiences: Schema.Array(Schema.NonEmptyString),
    scopes: Schema.Array(Schema.NonEmptyString),
    session: SessionId,
    expiresAt: EpochMillis,
    notBefore: EpochMillis,
});

/** Trusted server policy for accepting a verified token: exact issuer, one audience and every required scope. */
export interface TokenPolicy {
    readonly issuer: string;
    readonly audience: string;
    readonly scopes: ReadonlyArray<string>;
}

/** A caller authenticated from a verified token, with the matched issuer and the live SQL session's expiry. */
export interface AuthenticatedSession {
    readonly caller: CallerIdentity;
    /** The server-configured issuer the token matched exactly; use it as the identity namespace. */
    readonly issuer: string;
    /** Expiry of the live Eventiva session row; re-authenticate rather than caching beyond it. */
    readonly sessionExpiresAt: typeof EpochMillis.Type;
}

/**
 * Decide whether trusted token policy leaves issuer, audience or scopes unset, which would accept any token.
 *
 * @param expected - The server-configured token policy.
 * @returns True when the policy is incomplete.
 */
const policyIncomplete = (expected: TokenPolicy) =>
    !expected.issuer || !expected.audience || expected.scopes.length === 0;

/**
 * Decide whether verified claims miss the configured issuer, audience or any scope, or lie outside their validity window.
 *
 * @param claims - The verified, decoded token claims.
 * @param expected - The server-configured token policy.
 * @param now - The trusted current instant.
 * @returns True when the claims must be refused.
 */
const claimsDenied = (claims: typeof VerifiedTokenClaims.Type, expected: TokenPolicy, now: number) =>
    claims.issuer !== expected.issuer ||
    !claims.audiences.includes(expected.audience) ||
    expected.scopes.some(
        /** Require every nonempty server-configured scope in the verified token. */ (scope) =>
            !scope || !claims.scopes.includes(scope)
    ) ||
    claims.expiresAt <= now ||
    claims.notBefore > now ||
    claims.notBefore >= claims.expiresAt;

/**
 * Map verified claims to the federated subject, its principal and the claimed session row that subject owns.
 *
 * @param store - The routed identity store.
 * @param claims - The verified, decoded token claims.
 * @returns The subject, its principal and the session row.
 */
const federatedSession = (store: IdentityStoreService, claims: typeof VerifiedTokenClaims.Type) =>
    Effect.gen(
        /**
         * Resolve the federated identity namespace before reading any tenant record.
         *
         * The session may outlive this short-lived token; the resolver still requires it to be live and the subject's.
         */ function* () {
            const subject = yield* store.lookup({ issuer: claims.issuer, subject: claims.subject });
            if (subject === undefined) return yield* denied();
            const principal = (yield* store.get('principal', subject))?.value;
            const session = (yield* store.get('session', claims.session))?.value;
            if (principal === undefined || session === undefined || session.subject !== subject) return yield* denied();
            return { subject, principal, session };
        }
    );

/**
 * Policy values come from trusted server configuration, never from a token or tenant header. No routing authority.
 * Returns the resolved caller together with the issuer namespace and live session expiry for per-call consumers.
 */
export const authenticateTokenSession = (
    token: Redacted.Redacted<string>,
    expected: TokenPolicy
): Effect.Effect<
    AuthenticatedSession,
    InvocationDenied,
    StandardsTokenVerifier | IdentityStore | CurrentTenant | IdentityResolver
> =>
    Effect.gen(
        /**
         * Bind verified external token claims to configured issuer/audience/scopes and live tenant identity records.
         *
         * Verification establishes token provenance, not tenant routing or current session/delegation authority.
         */ function* () {
            const verifier = yield* StandardsTokenVerifier;
            const store = yield* IdentityStore;
            const tenant = yield* CurrentTenant;
            const resolver = yield* IdentityResolver;
            if (store.tenant !== tenant.id) return yield* denied();
            const claims = yield* verifier
                .verify(token)
                .pipe(Effect.flatMap(Schema.decode(VerifiedTokenClaims)), Effect.mapError(denied));
            const now = yield* Clock.currentTimeMillis;
            if (policyIncomplete(expected) || claimsDenied(claims, expected, now)) return yield* denied();
            const { subject, principal, session } = yield* federatedSession(store, claims);
            const caller = yield* resolver.resolve({
                subject,
                session: claims.session,
                tenant: tenant.id,
                kind: principal.kind,
                ...(session.delegation === null ? {} : { onBehalfOf: session.delegation.human }),
            });
            return { caller, issuer: claims.issuer, sessionExpiresAt: session.expiresAt };
        }
    ).pipe(
        Effect.catchTag(
            'StorageFailure',
            /** Fail authentication closed when federation/session lookup loses its trusted store. */ () =>
                Effect.fail(denied())
        )
    );

/** Authenticate a verified token and return only the resolved caller. See `authenticateTokenSession`. */
export const authenticateToken = (token: Redacted.Redacted<string>, expected: TokenPolicy) =>
    authenticateTokenSession(token, expected).pipe(
        Effect.map(
            /** Keep the original caller-only result for existing composition roots. */ (result) => result.caller
        )
    );

/**
 * Sanitize store/domain failures into the identity module's declared bounded action error.
 *
 * @param effect - A store operation.
 * @returns The same operation with every failure hidden behind `unavailable`.
 */
const safe = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
        Effect.mapError(
            /** Hide store internals and record details from the action's wire error. */ () =>
                new IdentityFailure({ reason: 'unavailable' })
        )
    );

/**
 * Require referenced identity records before writing an association; absence is distinct from store unavailability.
 *
 * @param store - The routed identity store.
 * @param kind - The referenced record kind.
 * @param id - The referenced record id.
 * @returns Success when the record exists.
 */
const requireRecord = (store: IdentityStoreService, kind: IdentityKind, id: string) =>
    Effect.gen(
        /** Reject associations to missing principals, memberships or roles using the declared reference failure. */ function* () {
            if ((yield* safe(store.get(kind, id))) === undefined)
                return yield* new IdentityFailure({ reason: 'missing-reference' });
        }
    );

/**
 * Persist one typed identity record with its optimistic precondition and return the action's null success payload.
 *
 * @param store - The routed identity store.
 * @param kind - The record kind.
 * @param value - The replacement record.
 * @param version - The expected stored version, or null for creation.
 * @returns The null success payload.
 */
const put = <K extends IdentityKind>(
    store: IdentityStoreService,
    kind: K,
    value: IdentityRecords[K],
    version: number | null
) => safe(store.put(kind, value, version)).pipe(Effect.as(null));

/**
 * Read one stored record with explicit null absence.
 *
 * @param store - The routed identity store.
 * @param kind - The record kind.
 * @param id - The record id.
 * @returns The stored entry, or null when absent.
 */
const getOrNull = <K extends IdentityKind>(store: IdentityStoreService, kind: K, id: string) =>
    safe(store.get(kind, id)).pipe(
        Effect.map(
            /** Preserve the portable nullable result instead of serializing undefined. */ (entry) => entry ?? null
        )
    );

/**
 * Describe the identity module and advertise exactly the canonical names it implements.
 *
 * @returns A fresh manifest for one module instance.
 */
const identityManifest = () => ({
    format: 1,
    id: 'identity',
    version: '1.0.0',
    description: 'Tenant identity foundation.',
    flag: identityFlag.key,
    flags: [identityFlag],
    actions: [
        organizationGet,
        organizationSet,
        membershipSet,
        roleSet,
        teamSet,
        profileGet,
        profileSet,
        auditList,
        membershipGet,
        roleGet,
        teamGet,
    ].map(/** Advertise exactly the canonical names implemented by this tenant module. */ (spec) => spec.name),
});

/**
 * Implement the organization, membership, role and team write actions.
 *
 * @param store - The routed identity store.
 * @returns The bindings in manifest order.
 */
const structureBindings = (store: IdentityStoreService) => [
    implement(
        organizationGet,
        /** Read this tenant's singleton organization with explicit null absence. */ () =>
            getOrNull(store, 'organization', 'organization')
    ),
    implement(
        organizationSet,
        /** Apply the organization's optimistic version precondition through the captured store. */ ({
            value,
            expectedVersion,
        }) => put(store, 'organization', value, expectedVersion)
    ),
    implement(
        membershipSet,
        /** Require principal and role references before replacing a membership at its expected version. */ ({
            value,
            expectedVersion,
        }) =>
            Effect.gen(
                /**
                 * Keep membership reference checks and the write within the host-provided mutation transaction.
                 *
                 * Membership must not create implicit principals or roles merely by naming them.
                 */ function* () {
                    yield* requireRecord(store, 'principal', value.id);
                    for (const role of value.roles) yield* requireRecord(store, 'role', role);
                    return yield* put(store, 'membership', value, expectedVersion);
                }
            )
    ),
    implement(
        roleSet,
        /** Replace a role's grants only at the supplied optimistic version. */ ({ value, expectedVersion }) =>
            put(store, 'role', value, expectedVersion)
    ),
    implement(
        teamSet,
        /** Require all membership and role references before updating a team's assignments. */ ({
            value,
            expectedVersion,
        }) =>
            Effect.gen(
                /**
                 * Validate team associations before the version-checked write in the host's mutation transaction.
                 *
                 * A team cannot bootstrap authority by referencing identities or roles absent from the tenant store.
                 */ function* () {
                    for (const member of value.members) yield* requireRecord(store, 'membership', member);
                    for (const role of value.roles) yield* requireRecord(store, 'role', role);
                    return yield* put(store, 'team', value, expectedVersion);
                }
            )
    ),
];

/**
 * Implement the profile, audit and record read actions.
 *
 * @param store - The routed identity store.
 * @returns The bindings in manifest order.
 */
const profileAndReadBindings = (store: IdentityStoreService) => [
    implement(
        profileGet,
        /** Read the authorized subject's profile without manufacturing a default profile. */ ({ subject }) =>
            getOrNull(store, 'profile', subject)
    ),
    implement(
        profileSet,
        /** Require tenant membership before writing a profile at its expected version. */ ({
            value,
            expectedVersion,
        }) =>
            Effect.gen(
                /**
                 * Check profile ownership has a membership record before storing the public profile value.
                 *
                 * A profile cannot introduce a new tenant principal through an otherwise authorized profile write.
                 */ function* () {
                    yield* requireRecord(store, 'membership', value.id);
                    return yield* put(store, 'profile', value, expectedVersion);
                }
            )
    ),
    implement(
        auditList,
        /** Read the requested bounded identity receipt history through the tenant store. */ ({ limit }) =>
            safe(store.audit(limit))
    ),
    implement(
        membershipGet,
        /** Read the authorized membership id with portable null absence. */ ({ id }) =>
            getOrNull(store, 'membership', id)
    ),
    implement(
        roleGet,
        /** Read the authorized role definition, not a cached grant expansion. */ ({ id }) =>
            getOrNull(store, 'role', id)
    ),
    implement(
        teamGet,
        /** Read the authorized team's stored assignments with explicit absence. */ ({ id }) =>
            getOrNull(store, 'team', id)
    ),
];

/** Registered once per routed tenant host. Store and durable Integrity must capture the same SQL client. */
export const identityModule = Effect.gen(
    /**
     * Assemble tenant-bound identity actions whose mutations join the host's durable transaction owner.
     *
     * Handlers close over the routed store, but ActionHost still owns invocation authorization and atomic mutation
     * execution.
     */ function* () {
        const store = yield* IdentityStore;
        const tenant = yield* CurrentTenant;
        if (store.tenant !== tenant.id) return yield* denied();
        return {
            manifest: identityManifest(),
            actions: [...structureBindings(store), ...profileAndReadBindings(store)],
        } satisfies ServerModule;
    }
);
