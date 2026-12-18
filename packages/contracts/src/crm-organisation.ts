/**
 * @file packages/contracts/src/crm-organisation.ts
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

import { Effect, Schema } from 'effect';
import { define, RateLimits } from './action.ts';
import { SubjectId } from './ids.ts';
import { declareResource } from './resource.ts';
import { UuidV7 } from './storage.ts';

const strict = { parseOptions: { onExcessProperty: 'error' } } as const;
const Name = Schema.NonEmptyTrimmedString.pipe(Schema.maxLength(200));
const Revision = Schema.Number.pipe(Schema.int(), Schema.between(1, Number.MAX_SAFE_INTEGER));
const names = {
    displayName: Name,
    legalName: Name,
    tradingName: Schema.optionalWith(Name, { exact: true }),
};

/**
 * Tenant-private organisation projection; one revision covers the atomic Party/Organisation pair. The pair shares
 * one caller-generated UUIDv7, and names are non-blank, trimmed and at most 200 characters. No input accepts
 * `createdBy` or `owner`: the runtime derives both from the resolved caller.
 *
 * @since 0.0.1
 * @example
 * const organisation = Schema.decodeUnknownSync(Organisation)(output);
 */
export const Organisation = Schema.Struct({
    id: UuidV7,
    revision: Revision,
    kind: Schema.Literal('organisation'),
    visibility: Schema.Literal('tenant'),
    ...names,
    createdBy: SubjectId,
    owner: SubjectId,
    archived: Schema.Boolean,
}).annotations(strict);
/**
 * The decoded type of `Organisation`: one tenant-private organisation record.
 *
 * @since 0.0.1
 * @example
 * const legalName: Organisation['legalName'] = 'Acme Ltd';
 */
export type Organisation = typeof Organisation.Type;

/**
 * Bounded public failure codes never include names, input, SQL diagnostics or parser context. It is the only error
 * the CRM organisation and contact-point actions declare: `conflict` reports a stale `expectedRevision` or a state
 * change that does not apply, and `invalid-value` an updated contact value that fails its stored kind's syntax.
 *
 * @since 0.0.1
 * @example
 * const failure = new OrganisationFailure({ reason: 'conflict' });
 */
export class OrganisationFailure extends Schema.TaggedError<OrganisationFailure>()('OrganisationFailure', {
    reason: Schema.Literal('not-found', 'conflict', 'denied', 'unavailable', 'invalid-value'),
}) {}

/**
 * Optional CRM capability; enabling it never grants record or action authority. Every organisation and contact-point
 * action names this flag, and its safe default is off.
 *
 * @since 0.0.1
 * @example
 * const { value } = yield* flags.evaluate(crmFlag);
 */
export const crmFlag = {
    key: 'crm.enabled',
    description: 'Enable tenant-private CRM organisation actions.',
    owner: 'crm',
    safeDefault: false,
};
const common = {
    version: 1,
    offline: 'online-only',
    sensitive: true,
    error: OrganisationFailure,
    flag: crmFlag.key,
} as const;
const write = { ...common, permission: 'crm.write', sideEffect: 'write', rateLimit: RateLimits.write } as const;
const read = { ...common, permission: 'crm.read', sideEffect: 'read', rateLimit: RateLimits.read } as const;
const expected = { id: UuidV7, expectedRevision: Revision };

/**
 * The `crm.organisation.create` action. Input is the caller-generated UUIDv7, the names and optionally
 * `visibility: 'tenant'`; any other field, such as an owner or a team visibility, is rejected.
 *
 * @since 0.0.1
 * @access crm.write
 * @example
 * const input = Schema.decodeUnknownSync(organisationCreate.input)({ id: '019b0000-0000-7000-8000-000000000001', displayName: 'Acme', legalName: 'Acme Ltd' });
 */
export const organisationCreate = define('crm.organisation.create', {
    ...write,
    description: 'Create a distinct tenant-private organisation and Party with one stable UUIDv7.',
    input: Schema.Struct({
        id: UuidV7,
        ...names,
        visibility: Schema.optionalWith(Schema.Literal('tenant'), { exact: true }),
    }).annotations(strict),
    output: Organisation,
});
/**
 * The `crm.organisation.update` action. It replaces the display and legal names, and the trading name when given, at
 * `expectedRevision`; an omitted trading name is retained, so it cannot currently be cleared.
 *
 * @since 0.0.1
 * @access crm.write
 * @example
 * const input = Schema.decodeUnknownSync(organisationUpdate.input)({ id: '019b0000-0000-7000-8000-000000000001', expectedRevision: 1, displayName: 'Acme', legalName: 'Acme Group Ltd' });
 */
export const organisationUpdate = define('crm.organisation.update', {
    ...write,
    description: 'Replace organisation names at the expected revision; omitted trading name is retained.',
    input: Schema.Struct({ ...expected, ...names }).annotations(strict),
    output: Organisation,
});
/**
 * The `crm.organisation.archive` action. It archives an active organisation at `expectedRevision` and keeps its Party
 * identity and history.
 *
 * @since 0.0.1
 * @access crm.write
 * @example
 * const input = Schema.decodeUnknownSync(organisationArchive.input)({ id: '019b0000-0000-7000-8000-000000000001', expectedRevision: 2 });
 */
export const organisationArchive = define('crm.organisation.archive', {
    ...write,
    description: 'Archive an active organisation without changing its stable Party identity.',
    input: Schema.Struct(expected).annotations(strict),
    output: Organisation,
});
/**
 * The `crm.organisation.restore` action. It restores an archived organisation at `expectedRevision`.
 *
 * @since 0.0.1
 * @access crm.write
 * @example
 * const input = Schema.decodeUnknownSync(organisationRestore.input)({ id: '019b0000-0000-7000-8000-000000000001', expectedRevision: 3 });
 */
export const organisationRestore = define('crm.organisation.restore', {
    ...write,
    description: 'Restore an archived organisation at its expected revision.',
    input: Schema.Struct(expected).annotations(strict),
    output: Organisation,
});
/**
 * The `crm.organisation.get` action. An archived organisation is treated as absent unless `includeArchived` is true.
 *
 * @since 0.0.1
 * @access crm.read
 * @example
 * const input = Schema.decodeUnknownSync(organisationGet.input)({ id: '019b0000-0000-7000-8000-000000000001' });
 */
export const organisationGet = define('crm.organisation.get', {
    ...read,
    description: 'Read an organisation; archived records are absent unless explicitly included.',
    input: Schema.Struct({
        id: UuidV7,
        includeArchived: Schema.optionalWith(Schema.Boolean, { exact: true }),
    }).annotations(strict),
    output: Organisation,
});
/**
 * The `crm.organisation.list` action. It pages organisations in UUID order after the exclusive `after` cursor, with
 * `limit` from 1 to 100 (default 50), and excludes archived records unless `includeArchived` is true. Pass the output's
 * `after` to read the next page, and stop when a page is empty.
 *
 * @since 0.0.1
 * @access crm.read
 * @example
 * const input = Schema.decodeUnknownSync(organisationList.input)({ limit: 100 });
 */
export const organisationList = define('crm.organisation.list', {
    ...read,
    description:
        'List organisations in exclusive UUID order, default 50, maximum 100; archived records are excluded by default.',
    input: Schema.Struct({
        after: Schema.optionalWith(UuidV7, { exact: true }),
        limit: Schema.optionalWith(Schema.Number.pipe(Schema.int(), Schema.between(1, 100)), { exact: true }),
        includeArchived: Schema.optionalWith(Schema.Boolean, { exact: true }),
    }).annotations(strict),
    output: Schema.Struct({
        items: Schema.Array(Organisation),
        after: Schema.optionalWith(UuidV7, { exact: true }),
    }).annotations(strict),
});
/**
 * The six organisation action specifications, in declaration order. Each is version 1, sensitive and online-only,
 * gated by `crm.enabled`, declares `OrganisationFailure` and needs `crm.write` to change records or `crm.read` to read
 * them. `validateInventory` currently refuses them because their bounded schemas do not compile for every provider.
 *
 * @since 0.0.1
 * @example
 * yield* validateDefinitions(organisationActions);
 */
export const organisationActions = [
    organisationCreate,
    organisationUpdate,
    organisationArchive,
    organisationRestore,
    organisationGet,
    organisationList,
];

/**
 * Deliberately conservative ASCII syntax, not ownership/deliverability checks or external normalization: an
 * unquoted dot-atom local part and a domain of at least two alphanumeric labels with single internal hyphens, at most
 * 254 characters in all, with no IDNA conversion.
 */
const WorkEmail = Schema.NonEmptyTrimmedString.pipe(
    Schema.maxLength(254),
    Schema.pattern(
        /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*(?:\.[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)+$/
    )
);
const WorkPhone = Schema.String.pipe(Schema.maxLength(16), Schema.pattern(/^\+[1-9][0-9]{6,14}$/));
const contactIdentity = {
    id: UuidV7,
    organisationId: UuidV7,
    revision: Revision,
    label: Schema.Literal('work'),
    primary: Schema.Boolean,
    removed: Schema.Boolean,
};
/**
 * Sensitive current/tombstone projection; syntax never implies verification, and kind/parent/label cannot change.
 * A contact is a work email or an E.164 phone number (`+`, a non-zero digit and 6 to 14 more digits), and `removed`
 * marks a tombstone.
 *
 * @since 0.0.1
 * @example
 * const contact = Schema.decodeUnknownSync(ContactPoint)(output);
 */
export const ContactPoint = Schema.Union(
    Schema.Struct({ ...contactIdentity, kind: Schema.Literal('email'), value: WorkEmail }).annotations(strict),
    Schema.Struct({ ...contactIdentity, kind: Schema.Literal('phone'), value: WorkPhone }).annotations(strict)
);
/**
 * The decoded type of `ContactPoint`: a work email or phone contact, current or tombstoned.
 *
 * @since 0.0.1
 * @example
 * const kind: ContactPoint['kind'] = 'email';
 */
export type ContactPoint = typeof ContactPoint.Type;
const contactTarget = { id: UuidV7, organisationId: UuidV7 };
const contactExpected = { ...contactTarget, expectedRevision: Revision };
/**
 * The `crm.contact-point.add` action. It adds an unverified, non-primary work email or phone to an active
 * organisation; the value must match its kind's syntax, and fields such as `primary` or `verified` are rejected.
 *
 * @since 0.0.1
 * @access crm.write
 * @example
 * const input = Schema.decodeUnknownSync(contactPointAdd.input)({ id: '019b0000-0000-7000-8000-000000000011', organisationId: '019b0000-0000-7000-8000-000000000001', kind: 'email', label: 'work', value: 'sales@example.test' });
 */
export const contactPointAdd = define('crm.contact-point.add', {
    ...write,
    description: 'Add a distinct unverified work contact to an active organisation; initially non-primary.',
    input: Schema.Union(
        Schema.Struct({
            ...contactTarget,
            kind: Schema.Literal('email'),
            label: Schema.Literal('work'),
            value: WorkEmail,
        }).annotations(strict),
        Schema.Struct({
            ...contactTarget,
            kind: Schema.Literal('phone'),
            label: Schema.Literal('work'),
            value: WorkPhone,
        }).annotations(strict)
    ),
    output: ContactPoint,
});
/**
 * The `crm.contact-point.update` action. It replaces only the value at `expectedRevision`. Input accepts any non-blank
 * value of at most 254 characters; the runtime checks it against the stored kind's syntax and fails with
 * `invalid-value` when it does not match.
 *
 * @since 0.0.1
 * @access crm.write
 * @example
 * const input = Schema.decodeUnknownSync(contactPointUpdate.input)({ id: '019b0000-0000-7000-8000-000000000011', organisationId: '019b0000-0000-7000-8000-000000000001', expectedRevision: 1, value: 'new@example.test' });
 */
export const contactPointUpdate = define('crm.contact-point.update', {
    ...write,
    description: 'Replace only the contact value at its expected revision; stored kind determines syntax.',
    input: Schema.Struct({
        ...contactExpected,
        value: Schema.NonEmptyTrimmedString.pipe(Schema.maxLength(254)),
    }).annotations(strict),
    output: ContactPoint,
});
/**
 * The `crm.contact-point.remove` action. It tombstones a contact at `expectedRevision` and clears its primary status
 * without nominating a replacement.
 *
 * @since 0.0.1
 * @access crm.write
 * @example
 * const input = Schema.decodeUnknownSync(contactPointRemove.input)({ id: '019b0000-0000-7000-8000-000000000011', organisationId: '019b0000-0000-7000-8000-000000000001', expectedRevision: 2 });
 */
export const contactPointRemove = define('crm.contact-point.remove', {
    ...write,
    description: 'Tombstone a work contact and clear its primary status without nominating a replacement.',
    input: Schema.Struct(contactExpected).annotations(strict),
    output: ContactPoint,
});
/**
 * The `crm.contact-point.set-primary` action. It atomically makes a live contact the only primary for its
 * organisation and kind; a stale revision or a contact that is already primary fails with `conflict`.
 *
 * @since 0.0.1
 * @access crm.write
 * @example
 * const input = Schema.decodeUnknownSync(contactPointSetPrimary.input)({ id: '019b0000-0000-7000-8000-000000000011', organisationId: '019b0000-0000-7000-8000-000000000001', expectedRevision: 1 });
 */
export const contactPointSetPrimary = define('crm.contact-point.set-primary', {
    ...write,
    description: 'Atomically select a live work contact as the only primary for its organisation and kind.',
    input: Schema.Struct(contactExpected).annotations(strict),
    output: ContactPoint,
});
/**
 * The `crm.contact-point.get` action. It reads one live contact through its active, accessible organisation; a
 * removed contact or one under another organisation is treated as absent.
 *
 * @since 0.0.1
 * @access crm.read
 * @example
 * const input = Schema.decodeUnknownSync(contactPointGet.input)({ id: '019b0000-0000-7000-8000-000000000011', organisationId: '019b0000-0000-7000-8000-000000000001' });
 */
export const contactPointGet = define('crm.contact-point.get', {
    ...read,
    description: 'Read a live work contact only through its accessible active organisation.',
    input: Schema.Struct(contactTarget).annotations(strict),
    output: ContactPoint,
});
/**
 * The `crm.contact-point.list` action. It pages one organisation's live contacts in ID order after the exclusive
 * `after` cursor, with `limit` from 1 to 100 (default 50).
 *
 * @since 0.0.1
 * @access crm.read
 * @example
 * const input = Schema.decodeUnknownSync(contactPointList.input)({ organisationId: '019b0000-0000-7000-8000-000000000001', limit: 100 });
 */
export const contactPointList = define('crm.contact-point.list', {
    ...read,
    description: 'List live organisation work contacts in exclusive ID order, default 50, maximum 100.',
    input: Schema.Struct({
        organisationId: UuidV7,
        after: Schema.optionalWith(UuidV7, { exact: true }),
        limit: Schema.optionalWith(Schema.Number.pipe(Schema.int(), Schema.between(1, 100)), { exact: true }),
    }).annotations(strict),
    output: Schema.Struct({
        items: Schema.Array(ContactPoint),
        after: Schema.optionalWith(UuidV7, { exact: true }),
    }).annotations(strict),
});
/**
 * The six contact-point action specifications, in declaration order. They share the organisation actions' metadata:
 * version 1, sensitive, online-only, gated by `crm.enabled`, `OrganisationFailure`, and `crm.write` or `crm.read`.
 * `validateInventory` currently refuses them because their bounded schemas do not compile for every provider.
 *
 * @since 0.0.1
 * @example
 * yield* validateDefinitions(contactPointActions);
 */
export const contactPointActions = [
    contactPointAdd,
    contactPointUpdate,
    contactPointRemove,
    contactPointSetPrimary,
    contactPointGet,
    contactPointList,
];

/**
 * Declare organisation pairs, work contacts and primary guards; application composition owns migration and provider
 * admission. The Effect succeeds with the `party`, `organisation`, `contactPoint`, `emailPrimary` and `phonePrimary`
 * declarations, all owned by `app.crm` at module version `1.0.0`.
 * Party `createdBy` and `owner` are `text` fields because a canonical `SubjectId` may use any RFC UUID version, while
 * the resource `uuid` field type accepts only UUIDv7 record keys.
 * Email and phone primaries use separate guard resources keyed by the organisation UUID, so each kind serializes its
 * primary switch without a lossy derived UUID key or a write to the parent organisation.
 *
 * @since 0.0.1
 * @fails {ResourceFailure} When a declaration is invalid; these fixed declarations are expected to succeed.
 * @example
 * const { party, organisation, contactPoint } = yield* organisationResources;
 */
export const organisationResources = Effect.gen(
    /** Share stable record IDs between the supertype and subtype without copying tenant routing into domain rows. */ function* () {
        const party = yield* declareResource({
            id: 'crm.party',
            owner: 'app.crm',
            moduleVersion: '1.0.0',
            fields: {
                kind: { type: 'text', optional: false },
                displayName: { type: 'text', optional: false },
                visibility: { type: 'text', optional: false },
                createdBy: { type: 'text', optional: false },
                owner: { type: 'text', optional: false },
                archived: { type: 'boolean', optional: false },
            },
        });
        const organisation = yield* declareResource({
            id: 'crm.organisation',
            owner: 'app.crm',
            moduleVersion: '1.0.0',
            fields: {
                legalName: { type: 'text', optional: false },
                tradingName: { type: 'text', optional: true },
            },
        });
        const contactPoint = yield* declareResource({
            id: 'crm.contact-point',
            owner: 'app.crm',
            moduleVersion: '1.0.0',
            fields: {
                organisationId: { type: 'uuid', optional: false },
                kind: { type: 'text', optional: false },
                label: { type: 'text', optional: false },
                value: { type: 'text', optional: false },
                primary: { type: 'boolean', optional: false },
                removed: { type: 'boolean', optional: false },
            },
        });
        const emailPrimary = yield* declareResource({
            id: 'crm.email-primary-guard',
            owner: 'app.crm',
            moduleVersion: '1.0.0',
            fields: { marker: { type: 'boolean', optional: false } },
        });
        const phonePrimary = yield* declareResource({
            id: 'crm.phone-primary-guard',
            owner: 'app.crm',
            moduleVersion: '1.0.0',
            fields: { marker: { type: 'boolean', optional: false } },
        });
        return { party, organisation, contactPoint, emailPrimary, phonePrimary };
    }
);
