/**
 * @file packages/contracts/src/identity.ts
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

import { Context, type Effect, Schema } from 'effect';
import { define, Permission, RateLimits } from './action.ts';
import { CallerKind } from './caller.ts';
import { SessionId, SubjectId, type TenantId } from './ids.ts';
import { Receipt } from './receipt.ts';
import { EpochMillis, StorageFailure, Version } from './storage.ts';

const Name = Schema.NonEmptyTrimmedString.pipe(Schema.maxLength(200));
/**
 * A tenant role's UUID, branded so a team, subject or tenant id cannot stand in for it.
 *
 * @since 0.0.1
 * @example
 * const role = RoleId.make('019b0000-0000-7000-8000-000000000201');
 */
export const RoleId = Schema.UUID.pipe(Schema.brand('RoleId'));
/**
 * A tenant team's UUID, branded so a role, subject or tenant id cannot stand in for it.
 *
 * @since 0.0.1
 * @example
 * const team = TeamId.make('019b0000-0000-7000-8000-000000000301');
 */
export const TeamId = Schema.UUID.pipe(Schema.brand('TeamId'));
/**
 * Exact, case-sensitive issuer/subject pair. Never link accounts by email or display name. Both values are kept as
 * presented, without trimming or case folding; the issuer is at most 2048 characters and the subject at most 512.
 *
 * @since 0.0.1
 * @example
 * const external = Schema.decodeUnknownSync(FederatedSubject)({ issuer: 'https://id.example.test', subject: 'u-17' });
 */
export const FederatedSubject = Schema.Struct({
    issuer: Schema.NonEmptyString.pipe(Schema.maxLength(2048)),
    subject: Schema.NonEmptyString.pipe(Schema.maxLength(512)),
});
/**
 * A decoded issuer/subject pair, compared exactly when linking or looking up a principal.
 *
 * @since 0.0.1
 * @example
 * const external: FederatedSubject = { issuer: claims.issuer, subject: claims.subject };
 */
export type FederatedSubject = typeof FederatedSubject.Type;
/**
 * A tenant principal: its subject id, caller kind and whether it is active. Sign-in and authorization refuse an
 * inactive principal.
 *
 * @since 0.0.1
 * @example
 * yield* store.put('principal', { id: subject, kind: 'human', active: true }, null);
 */
export const Principal = Schema.Struct({ id: SubjectId, kind: CallerKind, active: Schema.Boolean });
/**
 * Resource identifiers are module-owned opaque strings. '*' explicitly means this tenant, never another DB. The
 * permission must be a dotted permission name, so '*' is not a wildcard permission, and an empty resource list grants
 * nothing.
 *
 * @since 0.0.1
 * @example
 * const grant = Schema.decodeUnknownSync(Grant)({ permission: 'identity.profile.read', resources: [viewer] });
 */
export const Grant = Schema.Struct({ permission: Permission, resources: Schema.Array(Schema.NonEmptyString) });
/**
 * A tenant role: a display name of at most 200 characters and the grants it confers. The name carries no authority;
 * only the grants do.
 *
 * @since 0.0.1
 * @example
 * const role = Schema.decodeUnknownSync(Role)({ id: roleId, name: 'Viewer', grants: [] });
 */
export const Role = Schema.Struct({ id: RoleId, name: Name, grants: Schema.Array(Grant) });
/**
 * A subject's tenant membership, keyed by the member's subject id, with its active state and directly assigned roles.
 * An inactive membership confers no authority. Writing one requires the principal and every role to exist.
 *
 * @since 0.0.1
 * @example
 * const membership = Schema.decodeUnknownSync(Membership)({ id: subject, active: true, roles: [roleId] });
 */
export const Membership = Schema.Struct({ id: SubjectId, active: Schema.Boolean, roles: Schema.Array(RoleId) });
/**
 * A tenant team: a display name, its members by subject id and the roles every member inherits. Writing one requires
 * each member's membership and every role to exist.
 *
 * @since 0.0.1
 * @example
 * const team = Schema.decodeUnknownSync(Team)({ id: teamId, name: 'Crew', members: [subject], roles: [roleId] });
 */
export const Team = Schema.Struct({
    id: TeamId,
    name: Name,
    members: Schema.Array(SubjectId),
    roles: Schema.Array(RoleId),
});
/**
 * One organization per routed tenant database. Its key is not a transport-selectable tenant ID.
 *
 * @since 0.0.1
 * @example
 * const organization = Schema.decodeUnknownSync(Organization)({ id: 'organization', name: 'Acme Events' });
 */
export const Organization = Schema.Struct({ id: Schema.Literal('organization'), name: Name });
/**
 * A member's public profile, keyed by subject id, with a display name of at most 200 characters. Writing one requires
 * the subject's membership to exist.
 *
 * @since 0.0.1
 * @example
 * const profile = Schema.decodeUnknownSync(Profile)({ id: subject, displayName: 'Sam Rivera' });
 */
export const Profile = Schema.Struct({ id: SubjectId, displayName: Name });
/**
 * Delegation is an intersection with the human's LIVE grants, not a snapshot or role assertion. It names the human, the
 * human's own session, its expiry and the grants the agent may use; authorization denies it once expired or when it
 * outlives the agent's session.
 *
 * @since 0.0.1
 * @example
 * const delegation = Schema.decodeUnknownSync(Delegation)({ human, session, expiresAt: 9_000, grants });
 */
export const Delegation = Schema.Struct({
    human: SubjectId,
    session: SessionId,
    expiresAt: EpochMillis,
    grants: Schema.Array(Grant),
});
/**
 * Trusted rolling-session settings; tenant overrides may shorten but never exceed the selected idle/absolute bounds.
 * Both windows are whole milliseconds: idle from five minutes to one hour, absolute from five minutes to eight hours.
 *
 * @since 0.0.1
 * @example
 * const settings = yield* Schema.decode(SessionRenewalSettings)({ idleMs: 3_600_000, absoluteMs: 28_800_000 });
 */
export const SessionRenewalSettings = Schema.Struct({
    idleMs: Schema.Number.pipe(Schema.int(), Schema.between(300_000, 3_600_000)),
    absoluteMs: Schema.Number.pipe(Schema.int(), Schema.between(300_000, 28_800_000)),
}).pipe(
    Schema.filter(
        /**
         * An absolute deadline cannot make the configured idle window an impossible initial lifetime.
         *
         * @param value - The decoded idle and absolute windows.
         * @returns Whether the idle window fits within the absolute window.
         */
        (value) => value.idleMs <= value.absoluteMs
    )
);
/**
 * Server-recorded activity and original sign-in boundary; missing legacy metadata is never reconstructed from expiry.
 * It also records the idle window in force and the issuer and client that opened the session.
 *
 * @since 0.0.1
 * @example
 * const renewed: typeof SessionActivity.Type = { ...activity, lastRealActivityAt: now };
 */
export const SessionActivity = Schema.Struct({
    issuedAt: EpochMillis,
    lastRealActivityAt: EpochMillis,
    absoluteExpiresAt: EpochMillis,
    idleMs: Schema.Number.pipe(Schema.int(), Schema.between(300_000, 3_600_000)),
    issuer: Schema.NonEmptyString.pipe(Schema.maxLength(2048)),
    clientId: Schema.NonEmptyString.pipe(Schema.maxLength(512)),
});
/**
 * Live session authority; optional lifecycle metadata enables bounded renewal without silently upgrading legacy sessions.
 * A delegated agent session carries its delegation; a human session has `delegation: null`.
 *
 * @since 0.0.1
 * @example
 * const session = yield* Schema.decode(IdentitySession)({ id, subject, expiresAt, active: true, delegation: null });
 */
export const IdentitySession = Schema.Struct({
    id: SessionId,
    subject: SubjectId,
    expiresAt: EpochMillis,
    active: Schema.Boolean,
    delegation: Schema.NullOr(Delegation),
    activity: Schema.optional(SessionActivity),
}).pipe(
    Schema.filter(
        /**
         * A renewed session carries one internally consistent expiry and an absolute anchor that activity cannot move.
         * With activity present, the session must be undelegated, its last activity must fall between sign-in and the
         * absolute deadline, that deadline must be at most eight hours after sign-in, and `expiresAt` must equal the
         * earlier of the idle and absolute deadlines.
         *
         * @param value - The decoded session.
         * @returns True when the session has no activity metadata or that metadata is consistent.
         */
        (value) =>
            value.activity === undefined ||
            (value.delegation === null &&
                value.activity.issuedAt >= 0 &&
                value.activity.lastRealActivityAt >= value.activity.issuedAt &&
                value.activity.lastRealActivityAt < value.activity.absoluteExpiresAt &&
                value.activity.absoluteExpiresAt <= value.activity.issuedAt + 28_800_000 &&
                value.expiresAt ===
                    Math.min(
                        value.activity.lastRealActivityAt + value.activity.idleMs,
                        value.activity.absoluteExpiresAt
                    ))
    )
);
/**
 * The codec for each identity kind the store persists, keyed by kind. Stores decode every record through these.
 *
 * @since 0.0.1
 * @example
 * const team = yield* Schema.decode(Schema.parseJson(records.team))(row.body);
 */
export const records = {
    principal: Principal,
    session: IdentitySession,
    organization: Organization,
    membership: Membership,
    team: Team,
    role: Role,
    profile: Profile,
};
/**
 * One stored identity kind, such as `session` or `team`.
 *
 * @since 0.0.1
 * @example
 * const kind: IdentityKind = 'membership';
 */
export type IdentityKind = keyof typeof records;
/**
 * The decoded record type for each identity kind.
 *
 * @since 0.0.1
 * @example
 * const role: IdentityRecords['role'] = { id: roleId, name: 'Viewer', grants: [] };
 */
export type IdentityRecords = { readonly [K in IdentityKind]: Schema.Schema.Type<(typeof records)[K]> };
/**
 * A tenant identity record paired with the optimistic version required for a subsequent update. A created record
 * starts at version 0 and each update advances it by one.
 *
 * @since 0.0.1
 * @template K - The identity kind of the stored record.
 * @example
 * const entry: StoredIdentity<'role'> | undefined = yield* store.get('role', roleId);
 */
export interface StoredIdentity<K extends IdentityKind> {
    readonly version: number;
    readonly value: IdentityRecords[K];
}

/**
 * Trusted backend persistence port. Not a transport API; provisioning must supply its own authorization. Every
 * operation fails only with `StorageFailure`.
 *
 * @since 0.0.1
 * @example
 * const subject = yield* (yield* IdentityStore).lookup({ issuer: claims.issuer, subject: claims.subject });
 */
export class IdentityStore extends Context.Tag('@eventiva/contracts/IdentityStore')<
    IdentityStore,
    {
        /** Captured route identity; a store must never be reused under another CurrentTenant. */
        readonly tenant: TenantId;
        /** Serialize policy refresh with revocations; participates in the SAME Storage.commit transaction. */
        readonly lock: Effect.Effect<void, StorageFailure>;
        /** Read a typed identity by kind and key in the captured tenant; absence is not an authorization decision. */
        readonly get: <K extends IdentityKind>(
            kind: K,
            id: string
        ) => Effect.Effect<StoredIdentity<K> | undefined, StorageFailure>;
        /** `expectedVersion` null creates only; every update is optimistic, never an unconditional upsert. */
        readonly put: <K extends IdentityKind>(
            kind: K,
            value: IdentityRecords[K],
            expectedVersion: number | null
        ) => Effect.Effect<void, StorageFailure>;
        /** Return teams containing this subject so policy can resolve current team-derived roles. */
        readonly teams: (subject: SubjectId) => Effect.Effect<ReadonlyArray<IdentityRecords['team']>, StorageFailure>;
        /** Bind an exact issuer/subject pair to an active principal; conflicting existing links must fail. */
        readonly link: (external: FederatedSubject, subject: SubjectId) => Effect.Effect<void, StorageFailure>;
        /** Resolve only the exact federated pair; missing links never fall back to email or display names. */
        readonly lookup: (external: FederatedSubject) => Effect.Effect<SubjectId | undefined, StorageFailure>;
        /** Read recent tenant action receipts with a validated limit of 1 through 100, never cross-tenant receipts. */
        readonly audit: (limit: number) => Effect.Effect<ReadonlyArray<Receipt>, StorageFailure>;
    }
>() {}

/**
 * Safe public domain error; database details and personal data never cross action errors. `unavailable` covers every
 * store failure, including a stale `expectedVersion`; `missing-reference` means a write names a principal, membership
 * or role that does not exist. Reads return null for an absent record rather than `not-found`.
 *
 * @since 0.0.1
 * @example
 * const failure = new IdentityFailure({ reason: 'missing-reference' });
 */
export class IdentityFailure extends Schema.TaggedError<IdentityFailure>()('IdentityFailure', {
    reason: Schema.Literal('unavailable', 'missing-reference', 'not-found'),
}) {}

/**
 * The default-off flag that gates tenant identity administration; the identity module declares it in its manifest.
 *
 * @since 0.0.1
 * @example
 * const manifest = { format: 1, id: 'identity', flag: identityFlag.key, flags: [identityFlag] };
 */
export const identityFlag = {
    key: 'identity.foundation-enabled',
    owner: 'identity',
    description: 'Enable tenant identity administration through the authorized ActionHost.',
    safeDefault: false,
};
const common = { version: 1, offline: 'online-only', sensitive: true, error: IdentityFailure } as const;
const write = {
    ...common,
    sideEffect: 'write',
    rateLimit: RateLimits.sensitive,
    risk: 'permission',
    approval: 'always',
} as const;
const expectedVersion = Schema.NullOr(Version);
/**
 * Pair a record codec with its optimistic version while preserving its decoded and encoded value types.
 *
 * @template A - The record's decoded type.
 * @template I - The record's encoded type.
 * @param schema - The record codec.
 * @returns A codec for the record under `value` and its version under `version`.
 */
const stored = <A, I>(schema: Schema.Schema<A, I>) => Schema.Struct({ value: schema, version: Version });
/**
 * Read the tenant's singleton organization with its version, or null before one exists. Grants are matched against
 * the resource `organization`.
 *
 * @since 0.0.1
 * @access identity.organization.read
 * @example
 * const organization = yield* host.invoke(organizationGet.name, {});
 */
export const organizationGet = define('identity.organization.get', {
    ...common,
    description: 'Read the current tenant organization.',
    input: Schema.Struct({}),
    output: Schema.NullOr(stored(Organization)),
    permission: 'identity.organization.read',
    sideEffect: 'read',
    rateLimit: RateLimits.sensitive,
});
/**
 * Create the organization with `expectedVersion: null` or replace it at its current version. It always needs an explicit approval and, because its risk is `permission`, step-up.
 * Grants are matched against the resource `organization`.
 *
 * @since 0.0.1
 * @access identity.organization.write
 * @example
 * yield* host.invoke(organizationSet.name, { value, expectedVersion: 0 }, { idempotencyKey, approvalId });
 */
export const organizationSet = define('identity.organization.set', {
    ...write,
    description: 'Update the current organization.',
    input: Schema.Struct({ value: Organization, expectedVersion }),
    output: Schema.Null,
    permission: 'identity.organization.write',
});
/**
 * Create or replace a subject's membership at its expected version, after checking that the principal and every role
 * exist. It always needs an explicit approval and, because its risk is `permission`, step-up. Grants are matched against the member's subject id.
 *
 * @since 0.0.1
 * @access identity.membership.write
 * @example
 * yield* host.invoke(membershipSet.name, { value: membership, expectedVersion: 2 }, { idempotencyKey, approvalId });
 */
export const membershipSet = define('identity.membership.set', {
    ...write,
    description: 'Grant or revoke tenant membership.',
    input: Schema.Struct({ value: Membership, expectedVersion }),
    output: Schema.Null,
    permission: 'identity.membership.write',
});
/**
 * Create or replace a role and its grants at its expected version. It always needs an explicit approval and, because its risk is `permission`, step-up. Grants are
 * matched against the role id.
 *
 * @since 0.0.1
 * @access identity.role.write
 * @example
 * yield* host.invoke(roleSet.name, { value: role, expectedVersion: null }, { idempotencyKey, approvalId });
 */
export const roleSet = define('identity.role.set', {
    ...write,
    description: 'Set a tenant role and its resource grants.',
    input: Schema.Struct({ value: Role, expectedVersion }),
    output: Schema.Null,
    permission: 'identity.role.write',
});
/**
 * Create or replace a team at its expected version, after checking that every member's membership and every role
 * exist. It always needs an explicit approval and, because its risk is `permission`, step-up. Grants are matched against the team id.
 *
 * @since 0.0.1
 * @access identity.team.write
 * @example
 * yield* host.invoke(teamSet.name, { value: team, expectedVersion: 0 }, { idempotencyKey, approvalId });
 */
export const teamSet = define('identity.team.set', {
    ...write,
    description: 'Set a tenant team, members and roles.',
    input: Schema.Struct({ value: Team, expectedVersion }),
    output: Schema.Null,
    permission: 'identity.team.write',
});
/**
 * Read a subject's profile with its version, or null when none exists. Grants are matched against the subject id.
 *
 * @since 0.0.1
 * @access identity.profile.read
 * @example
 * const profile = yield* host.invoke(profileGet.name, { subject });
 */
export const profileGet = define('identity.profile.get', {
    ...common,
    description: 'Read a permitted user profile.',
    input: Schema.Struct({ subject: SubjectId }),
    output: Schema.NullOr(stored(Profile)),
    permission: 'identity.profile.read',
    sideEffect: 'read',
    rateLimit: RateLimits.sensitive,
});
/**
 * Create or replace a profile at its expected version, after checking that the subject's membership exists. A human
 * caller needs no approval for it, but an agent does, as for any routine write. Grants are matched against the
 * subject id.
 *
 * @since 0.0.1
 * @access identity.profile.write
 * @example
 * yield* host.invoke(profileSet.name, { value: profile, expectedVersion: null }, { idempotencyKey });
 */
export const profileSet = define('identity.profile.set', {
    ...common,
    description: 'Update a permitted user profile.',
    input: Schema.Struct({ value: Profile, expectedVersion }),
    output: Schema.Null,
    permission: 'identity.profile.write',
    sideEffect: 'write',
    rateLimit: RateLimits.sensitive,
});
/**
 * Read a subject's membership with its version, or null when none exists. Grants are matched against the subject id.
 *
 * @since 0.0.1
 * @access identity.membership.read
 * @example
 * const membership = yield* host.invoke(membershipGet.name, { id: subject });
 */
export const membershipGet = define('identity.membership.get', {
    ...common,
    description: 'Read a permitted tenant membership.',
    input: Schema.Struct({ id: SubjectId }),
    output: Schema.NullOr(stored(Membership)),
    permission: 'identity.membership.read',
    sideEffect: 'read',
    rateLimit: RateLimits.sensitive,
});
/**
 * Read a role definition with its version, or null when none exists. Grants are matched against the role id.
 *
 * @since 0.0.1
 * @access identity.role.read
 * @example
 * const role = yield* host.invoke(roleGet.name, { id: roleId });
 */
export const roleGet = define('identity.role.get', {
    ...common,
    description: 'Read a permitted tenant role.',
    input: Schema.Struct({ id: RoleId }),
    output: Schema.NullOr(stored(Role)),
    permission: 'identity.role.read',
    sideEffect: 'read',
    rateLimit: RateLimits.sensitive,
});
/**
 * Read a team with its version, or null when none exists. Grants are matched against the team id.
 *
 * @since 0.0.1
 * @access identity.team.read
 * @example
 * const team = yield* host.invoke(teamGet.name, { id: teamId });
 */
export const teamGet = define('identity.team.get', {
    ...common,
    description: 'Read a permitted tenant team.',
    input: Schema.Struct({ id: TeamId }),
    output: Schema.NullOr(stored(Team)),
    permission: 'identity.team.read',
    sideEffect: 'read',
    rateLimit: RateLimits.sensitive,
});
/**
 * Read up to `limit` recent action receipts for this tenant, where `limit` is 1 to 100. Grants are matched against
 * the resource `audit`.
 *
 * @since 0.0.1
 * @access identity.audit.read
 * @example
 * const receipts = yield* host.invoke(auditList.name, { limit: 20 });
 */
export const auditList = define('identity.audit.list', {
    ...common,
    description: 'Read bounded tenant action receipts.',
    input: Schema.Struct({ limit: Schema.Int.pipe(Schema.between(1, 100)) }),
    output: Schema.Array(Receipt),
    permission: 'identity.audit.read',
    sideEffect: 'read',
    rateLimit: RateLimits.sensitive,
});
