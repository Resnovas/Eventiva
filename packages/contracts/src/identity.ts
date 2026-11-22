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
import { define, Permission } from './action.ts';
import { CallerKind } from './caller.ts';
import { SessionId, SubjectId, type TenantId } from './ids.ts';
import { Receipt } from './receipt.ts';
import { EpochMillis, StorageFailure, Version } from './storage.ts';

const Name = Schema.NonEmptyTrimmedString.pipe(Schema.maxLength(200));
/**
 * Branded UUID schema identifying a tenant-local authorization role.
 *
 * @since 0.0.1
 * @example
 * import { RoleId } from '@eventiva/contracts/identity';
 * const role = RoleId.make('019b0000-0000-7000-8000-000000000010');
 */
export const RoleId = Schema.UUID.pipe(Schema.brand('RoleId'));
/**
 * Branded UUID schema identifying a tenant-local team grouping subjects and roles.
 *
 * @since 0.0.1
 * @example
 * import { TeamId } from '@eventiva/contracts/identity';
 * const team = TeamId.make('019b0000-0000-7000-8000-000000000011');
 */
export const TeamId = Schema.UUID.pipe(Schema.brand('TeamId'));
/**
 * Schema for an exact, case-sensitive federated issuer/subject pair; accounts are never linked by email or display name.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { FederatedSubject } from '@eventiva/contracts/identity';
 * const link = Schema.decodeUnknownSync(FederatedSubject)({ issuer: 'https://idp.example', subject: 'sub-1' });
 */
export const FederatedSubject = Schema.Struct({
    issuer: Schema.NonEmptyString.pipe(Schema.maxLength(2048)),
    subject: Schema.NonEmptyString.pipe(Schema.maxLength(512)),
});
/**
 * Decoded external identity provider `(issuer, subject)` pair mapped to a tenant `SubjectId`.
 *
 * @since 0.0.1
 * @example
 * import type { FederatedSubject } from '@eventiva/contracts/identity';
 * const issuerOf = (fed: FederatedSubject) => fed.issuer;
 */
export type FederatedSubject = typeof FederatedSubject.Type;
/**
 * Schema for a tenant principal record binding a `SubjectId`, `CallerKind`, and active status.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { Principal } from '@eventiva/contracts/identity';
 * const decodePrincipal = Schema.decodeUnknownSync(Principal);
 */
export const Principal = Schema.Struct({ id: SubjectId, kind: CallerKind, active: Schema.Boolean });
/**
 * Schema pairing a `Permission` with module-owned opaque resource identifiers; `'*'` explicitly means this tenant, never another database.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { Grant } from '@eventiva/contracts/identity';
 * const grant = Schema.decodeUnknownSync(Grant)({ permission: 'crm.read', resources: ['*'] });
 */
export const Grant = Schema.Struct({ permission: Permission, resources: Schema.Array(Schema.NonEmptyString) });
/**
 * Schema for a tenant authorization role bundling a human-readable name and resource-scoped grants.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { Role } from '@eventiva/contracts/identity';
 * const decodeRole = Schema.decodeUnknownSync(Role);
 */
export const Role = Schema.Struct({ id: RoleId, name: Name, grants: Schema.Array(Grant) });
/**
 * Schema for a subject's active tenant membership and directly assigned role IDs.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { Membership } from '@eventiva/contracts/identity';
 * const decodeMembership = Schema.decodeUnknownSync(Membership);
 */
export const Membership = Schema.Struct({ id: SubjectId, active: Schema.Boolean, roles: Schema.Array(RoleId) });
/**
 * Schema for a tenant team assigning shared roles to a list of member subjects.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { Team } from '@eventiva/contracts/identity';
 * const decodeTeam = Schema.decodeUnknownSync(Team);
 */
export const Team = Schema.Struct({
    id: TeamId,
    name: Name,
    members: Schema.Array(SubjectId),
    roles: Schema.Array(RoleId),
});
/**
 * Schema for the single organization record inside a routed tenant database; its `'organization'` key is not a transport-selectable tenant ID.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { Organization } from '@eventiva/contracts/identity';
 * const org = Schema.decodeUnknownSync(Organization)({ id: 'organization', name: 'Acme Events' });
 */
export const Organization = Schema.Struct({ id: Schema.Literal('organization'), name: Name });
/**
 * Schema for a subject's tenant-scoped display profile.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { Profile } from '@eventiva/contracts/identity';
 * const decodeProfile = Schema.decodeUnknownSync(Profile);
 */
export const Profile = Schema.Struct({ id: SubjectId, displayName: Name });
/**
 * Schema for a time-bounded delegated session intersected with the human's live grants rather than a static snapshot or role assertion.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { Delegation } from '@eventiva/contracts/identity';
 * const decodeDelegation = Schema.decodeUnknownSync(Delegation);
 */
export const Delegation = Schema.Struct({
    human: SubjectId,
    session: SessionId,
    expiresAt: EpochMillis,
    grants: Schema.Array(Grant),
});
/**
 * Schema for trusted rolling-session timeout settings; tenant overrides may shorten but never exceed the bounded idle and absolute ceilings.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { SessionRenewalSettings } from '@eventiva/contracts/identity';
 * const settings = Schema.decodeUnknownSync(SessionRenewalSettings)({ idleMs: 900_000, absoluteMs: 28_800_000 });
 */
export const SessionRenewalSettings = Schema.Struct({
    idleMs: Schema.Number.pipe(Schema.int(), Schema.between(300_000, 3_600_000)),
    absoluteMs: Schema.Number.pipe(Schema.int(), Schema.between(300_000, 28_800_000)),
}).pipe(
    Schema.filter(
        /**
         * Ensure the absolute session deadline is at least as long as the configured idle window.
         *
         * @param value - Decoded session renewal settings candidate.
         * @returns `true` when `value.idleMs <= value.absoluteMs`.
         */
        (value) => value.idleMs <= value.absoluteMs
    )
);
/**
 * Schema for server-recorded session activity and original sign-in bounds; missing legacy metadata is never reconstructed from expiry alone.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { SessionActivity } from '@eventiva/contracts/identity';
 * const decodeActivity = Schema.decodeUnknownSync(SessionActivity);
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
 * Schema for live tenant session authority; optional `activity` enables bounded rolling renewal without silently upgrading legacy sessions.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { IdentitySession } from '@eventiva/contracts/identity';
 * const decodeSession = Schema.decodeUnknownSync(IdentitySession);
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
         * Verify that a session carrying rolling `activity` metadata is undelegated and has a consistent expiry clamped to its immutable absolute deadline.
         *
         * @param value - Decoded `IdentitySession` candidate.
         * @returns `true` when `activity` is absent or every timestamp and expiry bound satisfies rolling-session invariants.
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
 * Registry mapping every tenant identity record kind name to its Effect Schema codec.
 *
 * @since 0.0.1
 * @example
 * import { records } from '@eventiva/contracts/identity';
 * const roleSchema = records.role;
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
 * Union of supported tenant identity record kind keys in `records`.
 *
 * @since 0.0.1
 * @example
 * import type { IdentityKind } from '@eventiva/contracts/identity';
 * const kind: IdentityKind = 'role';
 */
export type IdentityKind = keyof typeof records;
/**
 * Mapped record type giving the decoded TypeScript value for each `IdentityKind`.
 *
 * @since 0.0.1
 * @example
 * import type { IdentityRecords } from '@eventiva/contracts/identity';
 * const roleName = (role: IdentityRecords['role']) => role.name;
 */
export type IdentityRecords = { readonly [K in IdentityKind]: Schema.Schema.Type<(typeof records)[K]> };
/**
 * Tenant identity record paired with the optimistic concurrency version required for subsequent updates.
 *
 * @since 0.0.1
 * @template K - Identity record kind key from `IdentityKind`.
 * @example
 * import type { StoredIdentity } from '@eventiva/contracts/identity';
 * const versionOf = (stored: StoredIdentity<'role'>) => stored.version;
 */
export interface StoredIdentity<K extends IdentityKind> {
    readonly version: number;
    readonly value: IdentityRecords[K];
}

/**
 * Trusted backend identity persistence port bound to one routed tenant database; not a transport API.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { IdentityStore } from '@eventiva/contracts/identity';
 * const org = Effect.flatMap(IdentityStore, (store) => store.get('organization', 'organization'));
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
        /** Create only when expectedVersion is null; all updates are optimistic, never unconditional upserts. */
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
 * Safe public identity domain error omitting database details and personal data.
 *
 * @since 0.0.1
 * @example
 * import { IdentityFailure } from '@eventiva/contracts/identity';
 * const missing = new IdentityFailure({ reason: 'not-found' });
 */
export class IdentityFailure extends Schema.TaggedError<IdentityFailure>()('IdentityFailure', {
    reason: Schema.Literal('unavailable', 'missing-reference', 'not-found'),
}) {}

/**
 * Feature flag descriptor gating tenant identity administration actions through `ActionHost`; defaults off.
 *
 * @since 0.0.1
 * @example
 * import { identityFlag } from '@eventiva/contracts/identity';
 * const flagKey = identityFlag.key;
 */
export const identityFlag = {
    key: 'identity.foundation-enabled',
    owner: 'identity',
    description: 'Enable tenant identity administration through the authorized ActionHost.',
    safeDefault: false,
};
const common = { version: 1, offline: 'online-only', sensitive: true, error: IdentityFailure } as const;
const write = { ...common, sideEffect: 'write', risk: 'permission', approval: 'always' } as const;
const expectedVersion = Schema.NullOr(Version);
/**
 * Pair a record codec with its optimistic `Version` while preserving its decoded and encoded value types.
 *
 * @template A - Decoded identity record type.
 * @template I - Encoded wire representation type.
 * @param schema - Identity record schema wrapped alongside a `version` field.
 * @returns A `Schema.Struct` containing `{ value: schema, version: Version }`.
 */
const stored = <A, I>(schema: Schema.Schema<A, I>) => Schema.Struct({ value: schema, version: Version });
/**
 * Action specification reading the current tenant organization record and its optimistic version.
 *
 * @since 0.0.1
 * @example
 * import { organizationGet } from '@eventiva/contracts/identity';
 * const name = organizationGet.name;
 */
export const organizationGet = define('identity.organization.get', {
    ...common,
    description: 'Read the current tenant organization.',
    input: Schema.Struct({}),
    output: Schema.NullOr(stored(Organization)),
    permission: 'identity.organization.read',
    sideEffect: 'read',
});
/**
 * Action specification updating the current tenant organization under an optimistic version check and mandatory approval.
 *
 * @since 0.0.1
 * @example
 * import { organizationSet } from '@eventiva/contracts/identity';
 * const name = organizationSet.name;
 */
export const organizationSet = define('identity.organization.set', {
    ...write,
    description: 'Update the current organization.',
    input: Schema.Struct({ value: Organization, expectedVersion }),
    output: Schema.Null,
    permission: 'identity.organization.write',
});
/**
 * Action specification granting or revoking tenant membership and assigned roles under mandatory approval.
 *
 * @since 0.0.1
 * @example
 * import { membershipSet } from '@eventiva/contracts/identity';
 * const name = membershipSet.name;
 */
export const membershipSet = define('identity.membership.set', {
    ...write,
    description: 'Grant or revoke tenant membership.',
    input: Schema.Struct({ value: Membership, expectedVersion }),
    output: Schema.Null,
    permission: 'identity.membership.write',
});
/**
 * Action specification creating or updating a tenant role and its resource grants under mandatory approval.
 *
 * @since 0.0.1
 * @example
 * import { roleSet } from '@eventiva/contracts/identity';
 * const name = roleSet.name;
 */
export const roleSet = define('identity.role.set', {
    ...write,
    description: 'Set a tenant role and its resource grants.',
    input: Schema.Struct({ value: Role, expectedVersion }),
    output: Schema.Null,
    permission: 'identity.role.write',
});
/**
 * Action specification creating or updating a tenant team, its members, and its roles under mandatory approval.
 *
 * @since 0.0.1
 * @example
 * import { teamSet } from '@eventiva/contracts/identity';
 * const name = teamSet.name;
 */
export const teamSet = define('identity.team.set', {
    ...write,
    description: 'Set a tenant team, members and roles.',
    input: Schema.Struct({ value: Team, expectedVersion }),
    output: Schema.Null,
    permission: 'identity.team.write',
});
/**
 * Action specification reading a permitted user's display profile and optimistic version.
 *
 * @since 0.0.1
 * @example
 * import { profileGet } from '@eventiva/contracts/identity';
 * const name = profileGet.name;
 */
export const profileGet = define('identity.profile.get', {
    ...common,
    description: 'Read a permitted user profile.',
    input: Schema.Struct({ subject: SubjectId }),
    output: Schema.NullOr(stored(Profile)),
    permission: 'identity.profile.read',
    sideEffect: 'read',
});
/**
 * Action specification updating a permitted user's display profile at an expected optimistic version.
 *
 * @since 0.0.1
 * @example
 * import { profileSet } from '@eventiva/contracts/identity';
 * const name = profileSet.name;
 */
export const profileSet = define('identity.profile.set', {
    ...common,
    description: 'Update a permitted user profile.',
    input: Schema.Struct({ value: Profile, expectedVersion }),
    output: Schema.Null,
    permission: 'identity.profile.write',
    sideEffect: 'write',
});
/**
 * Action specification reading a permitted tenant membership record and optimistic version.
 *
 * @since 0.0.1
 * @example
 * import { membershipGet } from '@eventiva/contracts/identity';
 * const name = membershipGet.name;
 */
export const membershipGet = define('identity.membership.get', {
    ...common,
    description: 'Read a permitted tenant membership.',
    input: Schema.Struct({ id: SubjectId }),
    output: Schema.NullOr(stored(Membership)),
    permission: 'identity.membership.read',
    sideEffect: 'read',
});
/**
 * Action specification reading a permitted tenant role definition and optimistic version.
 *
 * @since 0.0.1
 * @example
 * import { roleGet } from '@eventiva/contracts/identity';
 * const name = roleGet.name;
 */
export const roleGet = define('identity.role.get', {
    ...common,
    description: 'Read a permitted tenant role.',
    input: Schema.Struct({ id: RoleId }),
    output: Schema.NullOr(stored(Role)),
    permission: 'identity.role.read',
    sideEffect: 'read',
});
/**
 * Action specification reading a permitted tenant team definition and optimistic version.
 *
 * @since 0.0.1
 * @example
 * import { teamGet } from '@eventiva/contracts/identity';
 * const name = teamGet.name;
 */
export const teamGet = define('identity.team.get', {
    ...common,
    description: 'Read a permitted tenant team.',
    input: Schema.Struct({ id: TeamId }),
    output: Schema.NullOr(stored(Team)),
    permission: 'identity.team.read',
    sideEffect: 'read',
});
/**
 * Action specification listing bounded recent tenant action audit receipts (1 to 100 entries).
 *
 * @since 0.0.1
 * @example
 * import { auditList } from '@eventiva/contracts/identity';
 * const name = auditList.name;
 */
export const auditList = define('identity.audit.list', {
    ...common,
    description: 'Read bounded tenant action receipts.',
    input: Schema.Struct({ limit: Schema.Int.pipe(Schema.between(1, 100)) }),
    output: Schema.Array(Receipt),
    permission: 'identity.audit.read',
    sideEffect: 'read',
});
