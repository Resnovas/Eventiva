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
import { define } from './action.ts';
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
 * Schema for a tenant-private CRM organisation projection; one revision covers the atomic Party/Organisation pair.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { Organisation } from '@eventiva/contracts/crm-organisation';
 * const decodeOrg = Schema.decodeUnknownSync(Organisation);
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
 * Decoded tenant-private organisation record backed by a paired Party and Organisation row.
 *
 * @since 0.0.1
 * @example
 * import type { Organisation } from '@eventiva/contracts/crm-organisation';
 * const labelOf = (org: Organisation) => org.tradingName ?? org.displayName;
 */
export type Organisation = typeof Organisation.Type;

/**
 * Bounded public failure codes for CRM organisation and contact-point actions; omits names, input, SQL diagnostics, and parser context.
 *
 * @since 0.0.1
 * @example
 * import { OrganisationFailure } from '@eventiva/contracts/crm-organisation';
 * const missing = new OrganisationFailure({ reason: 'not-found' });
 */
export class OrganisationFailure extends Schema.TaggedError<OrganisationFailure>()('OrganisationFailure', {
    reason: Schema.Literal('not-found', 'conflict', 'denied', 'unavailable', 'invalid-value'),
}) {}

/**
 * Feature flag descriptor for optional CRM organisation capabilities; enabling it never grants record or action authority.
 *
 * @since 0.0.1
 * @example
 * import { crmFlag } from '@eventiva/contracts/crm-organisation';
 * const key = crmFlag.key;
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
const write = { ...common, permission: 'crm.write', sideEffect: 'write' } as const;
const read = { ...common, permission: 'crm.read', sideEffect: 'read' } as const;
const expected = { id: UuidV7, expectedRevision: Revision };

/**
 * Action specification creating a tenant-private organisation and paired Party under one client-generated UUIDv7.
 *
 * @since 0.0.1
 * @example
 * import { organisationCreate } from '@eventiva/contracts/crm-organisation';
 * const name = organisationCreate.name;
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
 * Action specification replacing organisation names at an expected revision while retaining an omitted trading name.
 *
 * @since 0.0.1
 * @example
 * import { organisationUpdate } from '@eventiva/contracts/crm-organisation';
 * const name = organisationUpdate.name;
 */
export const organisationUpdate = define('crm.organisation.update', {
    ...write,
    description: 'Replace organisation names at the expected revision; omitted trading name is retained.',
    input: Schema.Struct({ ...expected, ...names }).annotations(strict),
    output: Organisation,
});
/**
 * Action specification archiving an active organisation without altering its stable Party identity.
 *
 * @since 0.0.1
 * @example
 * import { organisationArchive } from '@eventiva/contracts/crm-organisation';
 * const name = organisationArchive.name;
 */
export const organisationArchive = define('crm.organisation.archive', {
    ...write,
    description: 'Archive an active organisation without changing its stable Party identity.',
    input: Schema.Struct(expected).annotations(strict),
    output: Organisation,
});
/**
 * Action specification restoring an archived organisation at its expected revision.
 *
 * @since 0.0.1
 * @example
 * import { organisationRestore } from '@eventiva/contracts/crm-organisation';
 * const name = organisationRestore.name;
 */
export const organisationRestore = define('crm.organisation.restore', {
    ...write,
    description: 'Restore an archived organisation at its expected revision.',
    input: Schema.Struct(expected).annotations(strict),
    output: Organisation,
});
/**
 * Action specification reading an organisation; archived records are omitted unless `includeArchived` is set.
 *
 * @since 0.0.1
 * @example
 * import { organisationGet } from '@eventiva/contracts/crm-organisation';
 * const name = organisationGet.name;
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
 * Action specification listing organisations in exclusive UUID order (default 50, maximum 100), excluding archived records by default.
 *
 * @since 0.0.1
 * @example
 * import { organisationList } from '@eventiva/contracts/crm-organisation';
 * const name = organisationList.name;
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
 * Ordered list of all CRM organisation action specifications for module registration and inventory parity.
 *
 * @since 0.0.1
 * @example
 * import { organisationActions } from '@eventiva/contracts/crm-organisation';
 * const names = organisationActions.map((spec) => spec.name);
 */
export const organisationActions = [
    organisationCreate,
    organisationUpdate,
    organisationArchive,
    organisationRestore,
    organisationGet,
    organisationList,
];

// Deliberately conservative ASCII syntax, not ownership/deliverability checks or external normalization.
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
 * Schema for a sensitive work contact-point projection or tombstone; syntax validation never implies ownership verification, and `kind`, parent, and `label` are immutable.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ContactPoint } from '@eventiva/contracts/crm-organisation';
 * const decodeContact = Schema.decodeUnknownSync(ContactPoint);
 */
export const ContactPoint = Schema.Union(
    Schema.Struct({ ...contactIdentity, kind: Schema.Literal('email'), value: WorkEmail }).annotations(strict),
    Schema.Struct({ ...contactIdentity, kind: Schema.Literal('phone'), value: WorkPhone }).annotations(strict)
);
/**
 * Decoded email or phone work contact point belonging to an organisation.
 *
 * @since 0.0.1
 * @example
 * import type { ContactPoint } from '@eventiva/contracts/crm-organisation';
 * const isPrimaryEmail = (contact: ContactPoint) => contact.kind === 'email' && contact.primary;
 */
export type ContactPoint = typeof ContactPoint.Type;
const contactTarget = { id: UuidV7, organisationId: UuidV7 };
const contactExpected = { ...contactTarget, expectedRevision: Revision };
/**
 * Action specification adding a distinct unverified work contact to an active organisation as initially non-primary.
 *
 * @since 0.0.1
 * @example
 * import { contactPointAdd } from '@eventiva/contracts/crm-organisation';
 * const name = contactPointAdd.name;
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
 * Action specification replacing a work contact's value at its expected revision while enforcing the stored kind's syntax.
 *
 * @since 0.0.1
 * @example
 * import { contactPointUpdate } from '@eventiva/contracts/crm-organisation';
 * const name = contactPointUpdate.name;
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
 * Action specification tombstoning a work contact and clearing its primary flag without promoting another contact.
 *
 * @since 0.0.1
 * @example
 * import { contactPointRemove } from '@eventiva/contracts/crm-organisation';
 * const name = contactPointRemove.name;
 */
export const contactPointRemove = define('crm.contact-point.remove', {
    ...write,
    description: 'Tombstone a work contact and clear its primary status without nominating a replacement.',
    input: Schema.Struct(contactExpected).annotations(strict),
    output: ContactPoint,
});
/**
 * Action specification atomically selecting one live work contact as the sole primary for its organisation and kind.
 *
 * @since 0.0.1
 * @example
 * import { contactPointSetPrimary } from '@eventiva/contracts/crm-organisation';
 * const name = contactPointSetPrimary.name;
 */
export const contactPointSetPrimary = define('crm.contact-point.set-primary', {
    ...write,
    description: 'Atomically select a live work contact as the only primary for its organisation and kind.',
    input: Schema.Struct(contactExpected).annotations(strict),
    output: ContactPoint,
});
/**
 * Action specification reading one live work contact through its accessible active organisation.
 *
 * @since 0.0.1
 * @example
 * import { contactPointGet } from '@eventiva/contracts/crm-organisation';
 * const name = contactPointGet.name;
 */
export const contactPointGet = define('crm.contact-point.get', {
    ...read,
    description: 'Read a live work contact only through its accessible active organisation.',
    input: Schema.Struct(contactTarget).annotations(strict),
    output: ContactPoint,
});
/**
 * Action specification listing live work contacts for an organisation in exclusive UUID order (default 50, maximum 100).
 *
 * @since 0.0.1
 * @example
 * import { contactPointList } from '@eventiva/contracts/crm-organisation';
 * const name = contactPointList.name;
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
 * Ordered list of all CRM contact-point action specifications for module registration and inventory parity.
 *
 * @since 0.0.1
 * @example
 * import { contactPointActions } from '@eventiva/contracts/crm-organisation';
 * const names = contactPointActions.map((spec) => spec.name);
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
 * Effect declaring organisation pairs, work contacts, and primary-selection guards through `Resources`; application composition owns migration and provider admission.
 *
 * @since 0.0.1
 * @example
 * import { organisationResources } from '@eventiva/contracts/crm-organisation';
 * const declare = organisationResources;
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
                // Canonical SubjectId permits RFC UUID versions beyond the resource UUIDv7 record-key codec.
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
        // Separate resources let the organisation UUID serialize each kind without lossy UUID key derivation or parent writes.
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
