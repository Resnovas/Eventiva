/**
 * @file packages/runtime/src/crm-organisation.ts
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

import type { ActionSpec, Input } from '@eventiva/contracts/action';
import { Authorizer, Caller, type CallerIdentity } from '@eventiva/contracts/caller';
import { Flags } from '@eventiva/contracts/flags';
import {
    crmFlag,
    Organisation,
    OrganisationFailure,
    organisationActions,
    organisationResources,
    organisationCreate,
    organisationUpdate,
    organisationArchive,
    organisationRestore,
    organisationGet,
    organisationList,
    ContactPoint,
    contactPointActions,
    contactPointAdd,
    contactPointUpdate,
    contactPointRemove,
    contactPointSetPrimary,
    contactPointGet,
    contactPointList,
} from '@eventiva/contracts/crm-organisation';
import { Resources, type ResourceFailure, type ResourceScope, type ResourceRecord } from '@eventiva/contracts/resource';
import { CurrentTenant } from '@eventiva/contracts/storage';
import { type Context, Effect, Option, Schema } from 'effect';
import { implement } from './action.ts';
import type { ServerModule } from './host.ts';
import { IdentityResolver } from './invocation.ts';

/** Translate resource errors into a finite private-data-free feature vocabulary. */
const resourceError = (error: ResourceFailure) =>
    new OrganisationFailure({
        reason: error.reason === 'conflict' ? 'conflict' : error.reason === 'denied' ? 'denied' : 'unavailable',
    });

/** The organisation, party, contact and primary-guard resources the CRM module persists. */
type CrmResourceSet = Effect.Effect.Success<typeof organisationResources>;

/** Tenant persistence and live security services captured at composition; Caller is read at execution only. */
interface CrmContext extends CrmResourceSet {
    readonly api: Context.Tag.Service<typeof Resources>;
    readonly tenant: Context.Tag.Service<typeof CurrentTenant>;
    readonly identity: Context.Tag.Service<typeof IdentityResolver>;
    readonly authorizer: Context.Tag.Service<typeof Authorizer>;
    readonly flags: Context.Tag.Service<typeof Flags>;
}

/** A contact mutation request: the contact, its parent, the expected revision and an optional replacement value. */
interface ContactChange {
    readonly id: string;
    readonly organisationId: string;
    readonly expectedRevision: number;
    readonly value?: string;
}

/** Organisation name fields an update may change. */
interface OrganisationFields {
    readonly displayName?: string;
    readonly legalName?: string;
    readonly tradingName?: string;
}

/**
 * Bind current caller scope without making an absent or mismatched host identity authoritative.
 *
 * @param ctx - The captured CRM capabilities.
 * @param operation - The resource operation to run for the live caller.
 * @returns The operation's result, with storage failures sanitized.
 */
const runCrm = <A>(
    ctx: CrmContext,
    operation: Effect.Effect<A, ResourceFailure | OrganisationFailure, ResourceScope>
) =>
    Effect.gen(
        /**
         * Refuse direct handler execution without canonical host context, then sanitize storage failures.
         *
         * Ambient tenant replacement must not select another route's captured resource provider.
         */ function* () {
            const caller = yield* Effect.serviceOption(Caller);
            if (Option.isNone(caller) || caller.value.tenant !== ctx.tenant.id)
                return yield* new OrganisationFailure({ reason: 'denied' });
            return yield* operation.pipe(
                Effect.provideService(Caller, caller.value),
                Effect.provideService(CurrentTenant, ctx.tenant),
                Effect.catchTag('ResourceFailure', resourceError)
            );
        }
    );

/**
 * Read a consistent pair; a missing half, unsupported Party kind or diverged revision is never repaired silently.
 *
 * @param ctx - The captured CRM capabilities.
 * @param id - The organisation id.
 * @returns The decoded organisation.
 */
const loadOrganisation = (ctx: CrmContext, id: string) =>
    Effect.gen(
        /**
         * Validate persistence projections before they can become action output or input to another mutation.
         *
         * Returning either half alone could publish a torn Party identity after corrupt persistence.
         */ function* () {
            const p = yield* ctx.api.get(ctx.party, id);
            const o = yield* ctx.api.get(ctx.organisation, id);
            if (!p && !o) return yield* new OrganisationFailure({ reason: 'not-found' });
            if (!p || !o || p.revision !== o.revision) return yield* new OrganisationFailure({ reason: 'unavailable' });
            return yield* Schema.decodeUnknown(Organisation)({
                id,
                revision: p.revision,
                ...p.value,
                ...o.value,
            }).pipe(
                Effect.mapError(
                    /** Corrupt stored names and identities must not enter public schema-error diagnostics. */ () =>
                        new OrganisationFailure({ reason: 'unavailable' })
                )
            );
        }
    );

/**
 * Decode contact storage without exposing corrupt values or parser diagnostics.
 *
 * @param row - The stored contact row.
 * @returns The decoded contact point.
 */
const contactOutput = (row: ResourceRecord<CrmResourceSet['contactPoint']['fields']>) =>
    Schema.decodeUnknown(ContactPoint)({ id: row.id, revision: row.revision, ...row.value }).pipe(
        Effect.mapError(
            /** Stored contact corruption is not a public validation diagnostic. */ () =>
                new OrganisationFailure({ reason: 'unavailable' })
        )
    );

/**
 * Every fresh contact operation reads its active parent under the same provider transaction and live policy.
 *
 * @param ctx - The captured CRM capabilities.
 * @param organisationId - The parent organisation id.
 * @returns Success when the parent exists and is not archived.
 */
const activeParent = (ctx: CrmContext, organisationId: string) =>
    loadOrganisation(ctx, organisationId).pipe(
        Effect.flatMap(
            /** Archived parents hide contacts; an authorized durable replay is deliberately not this fresh read. */ (
                parent
            ) => (parent.archived ? Effect.fail(new OrganisationFailure({ reason: 'not-found' })) : Effect.void)
        )
    );

/**
 * Refuse reparenting and tombstones before a contact can become mutation input or a public live result.
 *
 * @param ctx - The captured CRM capabilities.
 * @param id - The contact id.
 * @param organisationId - The parent the contact must belong to.
 * @returns The live contact point.
 */
const loadContact = (ctx: CrmContext, id: string, organisationId: string) =>
    Effect.gen(
        /**
         * Compare the stored parent, never trusting a submitted organisation to authorize a foreign contact.
         *
         * Foreign-parent and removed identities use the absent-row refusal rather than exposing another organisation's
         * values.
         */ function* () {
            const row = yield* ctx.api.get(ctx.contactPoint, id);
            if (!row) return yield* new OrganisationFailure({ reason: 'not-found' });
            const contact = yield* contactOutput(row);
            if (contact.organisationId !== organisationId || contact.removed)
                return yield* new OrganisationFailure({ reason: 'not-found' });
            return contact;
        }
    );

/**
 * Acquire the kind-specific organisation CAS guard; losers fail closed and roll back their complete invocation.
 *
 * @param ctx - The captured CRM capabilities.
 * @param organisationId - The parent organisation id.
 * @param kind - The contact kind whose primary group to guard.
 * @returns Success once the guard row is written.
 */
const lockContacts = (ctx: CrmContext, organisationId: string, kind: ContactPoint['kind']) =>
    Effect.gen(
        /**
         * Use separate declarations, not derived UUID hashes, to keep groups independent without touching parent
         * revisions.
         *
         * The revision-checked write is the serialization point even when two first-use calls observe no guard row.
         */ function* () {
            const guard = kind === 'email' ? ctx.emailPrimary : ctx.phonePrimary;
            const previous = yield* ctx.api.get(guard, organisationId);
            yield* previous
                ? ctx.api.update(guard, organisationId, previous.revision, { marker: true })
                : ctx.api.create(guard, organisationId, { marker: true });
        }
    );

/**
 * Read every relevant storage page; filtering after a single limited page cannot prove primary uniqueness.
 *
 * @param ctx - The captured CRM capabilities.
 * @param organisationId - The parent organisation id.
 * @param after - An exclusive contact-id cursor, if any.
 * @param maximum - The most live contacts to return.
 * @returns Live contacts in id order, at most `maximum` of them.
 */
const listContactPoints = (
    ctx: CrmContext,
    organisationId: string,
    after?: string,
    maximum = Number.POSITIVE_INFINITY
) =>
    Effect.gen(
        /**
         * Apply live/tombstone filtering before the public limit, advancing through even fully filtered storage pages.
         *
         * A fully filtered page is not end-of-data; only exhaustion of the resource cursor terminates the scan.
         */ function* () {
            const items: Array<ContactPoint> = [];
            let cursor = after;
            while (items.length < maximum) {
                const rows = yield* ctx.api.query(ctx.contactPoint, {
                    where: { field: 'organisationId', equals: organisationId },
                    limit: 100,
                    ...(cursor === undefined ? {} : { after: cursor }),
                });
                for (const row of rows) {
                    const contact = yield* contactOutput(row);
                    if (!contact.removed) items.push(contact);
                    if (items.length === maximum) return items;
                }
                if (rows.length < 100) return items;
                cursor = rows.at(-1)?.id;
            }
            return items;
        }
    );

/**
 * Decide whether a refreshed identity still matches the presented principal, session and delegation in this tenant.
 *
 * @param live - The freshly resolved identity.
 * @param presented - The identity the invocation was admitted with.
 * @param tenant - The captured tenant route.
 * @returns True when nothing that confers authority has changed.
 */
const sameAuthority = (live: CallerIdentity, presented: CallerIdentity, tenant: string) =>
    live.tenant === tenant &&
    live.subject === presented.subject &&
    live.session === presented.session &&
    live.kind === presented.kind &&
    live.onBehalfOf === presented.onBehalfOf;

/**
 * Build the reauthorization a lock wait requires: refreshed identity, flag and target policy.
 *
 * @param ctx - The captured CRM capabilities.
 * @param spec - The contact action being run.
 * @param presented - The admitted caller.
 * @param encoded - The canonical encoded target input.
 * @returns An effect that fails denied when any authority has lapsed.
 */
const refreshContactAuthority = <S extends ActionSpec>(
    ctx: CrmContext,
    spec: S & { readonly input: Schema.Schema<Input<S>, Schema.Schema.Encoded<S['input']>> },
    presented: CallerIdentity,
    encoded: string
) =>
    Effect.gen(
        /**
         * A lock wait can outlive permission/session/flag authority; admission alone is insufficient.
         *
         * Refreshed identity may revoke the original authority but cannot reroute the captured provider or delegation.
         */ function* () {
            const live = yield* ctx.identity.resolve(presented);
            if (!sameAuthority(live, presented, ctx.tenant.id) || !(yield* ctx.flags.evaluate(crmFlag)).value)
                return yield* new OrganisationFailure({ reason: 'denied' });
            yield* ctx.authorizer.canInvoke(live, spec);
            yield* ctx.authorizer.check(live, spec, yield* Schema.decode(Schema.parseJson(spec.input))(encoded));
        }
    ).pipe(
        Effect.mapError(
            /** Identity, flag and target-policy diagnostics stay outside the public contact error. */ () =>
                new OrganisationFailure({ reason: 'denied' })
        )
    );

/**
 * Refresh identity, flag and target policy on entry and after guard waits without changing durable replay semantics.
 *
 * @param ctx - The captured CRM capabilities.
 * @param spec - The contact action being run.
 * @param input - The decoded action input.
 * @param work - The contact work, given the reauthorization to run inside the acquired primary group.
 * @returns The work's result inside one provider transaction.
 */
const contactRun = <S extends ActionSpec, A>(
    ctx: CrmContext,
    spec: S & { readonly input: Schema.Schema<Input<S>, Schema.Schema.Encoded<S['input']>> },
    input: Input<S>,
    /** The second authorization runs only inside the acquired primary group, before contact state is changed. */
    work: (
        refresh: Effect.Effect<void, OrganisationFailure>
    ) => Effect.Effect<A, ResourceFailure | OrganisationFailure, ResourceScope>
) =>
    runCrm(
        ctx,
        Effect.gen(
            /**
             * Detach target input before policy observers receive it, preserving exact canonical mutation intent.
             *
             * Canonical bytes prevent a policy observer from retaining and mutating the handler's live target.
             */ function* () {
                const presented = yield* Caller;
                const encoded = yield* Schema.encode(Schema.parseJson(spec.input))(input).pipe(
                    Effect.mapError(
                        /** Broken internal encoding must not disclose contact bytes. */ () =>
                            new OrganisationFailure({ reason: 'unavailable' })
                    )
                );
                const refresh = refreshContactAuthority(ctx, spec, presented, encoded);
                return yield* ctx.api.transaction(refresh.pipe(Effect.zipRight(work(refresh))));
            }
        )
    );

/**
 * Clear every other live primary of the same kind, across all contact pages.
 *
 * @param ctx - The captured CRM capabilities.
 * @param organisationId - The parent organisation id.
 * @param kind - The contact kind whose primary to clear.
 * @returns Success once every previous primary is cleared.
 */
const clearPrimaries = (ctx: CrmContext, organisationId: string, kind: ContactPoint['kind']) =>
    Effect.gen(
        /** Complete pagination and the shared guard make this an atomic switch, including a previous primary on a later page. */ function* () {
            for (const other of yield* listContactPoints(ctx, organisationId))
                if (other.kind === kind && other.primary)
                    yield* ctx.api.update(ctx.contactPoint, other.id, other.revision, { primary: false });
        }
    );

/**
 * Serialize every contact mutation with its primary group, preserving immutable identity and unrelated parent revisions.
 *
 * @param ctx - The captured CRM capabilities.
 * @param input - The contact change request.
 * @param mode - Whether to update the value, remove the contact or make it primary.
 * @param refresh - The reauthorization to run after acquiring the group guard.
 * @returns The changed contact point.
 */
const changeContact = (
    ctx: CrmContext,
    input: ContactChange,
    mode: 'update' | 'remove' | 'primary',
    refresh: Effect.Effect<void, OrganisationFailure>
) =>
    Effect.gen(
        /** Reread after guard acquisition so stale revisions and an intervening removal cannot be overwritten. */ function* () {
            const before = yield* loadContact(ctx, input.id, input.organisationId);
            yield* lockContacts(ctx, input.organisationId, before.kind);
            yield* refresh;
            yield* activeParent(ctx, input.organisationId);
            const current = yield* loadContact(ctx, input.id, input.organisationId);
            if (current.revision !== input.expectedRevision || (mode === 'primary' && current.primary))
                return yield* new OrganisationFailure({ reason: 'conflict' });
            const next = yield* Schema.decodeUnknown(ContactPoint)({
                ...current,
                ...(mode === 'update'
                    ? { value: input.value }
                    : { primary: mode === 'primary', removed: mode === 'remove' }),
            }).pipe(
                Effect.mapError(
                    /** Validate replacement syntax against immutable stored kind without leaking the submitted value. */ () =>
                        new OrganisationFailure({ reason: 'invalid-value' })
                )
            );
            if (mode === 'primary') yield* clearPrimaries(ctx, input.organisationId, current.kind);
            return yield* contactOutput(
                yield* ctx.api.update(ctx.contactPoint, current.id, current.revision, {
                    value: next.value,
                    primary: next.primary,
                    removed: next.removed,
                })
            );
        }
    );

/**
 * Advance both halves at one optimistic revision, including archive-only changes, inside the provider transaction.
 *
 * @param ctx - The captured CRM capabilities.
 * @param input - The organisation id and expected revision.
 * @param fields - The name fields to change.
 * @param archived - The archive state to write.
 * @returns The reloaded organisation.
 */
const changeOrganisation = (
    ctx: CrmContext,
    input: { readonly id: string; readonly expectedRevision: number },
    fields: OrganisationFields,
    archived: boolean
) =>
    runCrm(
        ctx,
        ctx.api.transaction(
            Effect.gen(
                /**
                 * Compare state before paired writes; a second-half conflict rolls the first half and its history back.
                 *
                 * Validate the shared revision and state transition before creating either tentative history entry.
                 */ function* () {
                    const current = yield* loadOrganisation(ctx, input.id);
                    if (
                        current.revision !== input.expectedRevision ||
                        (current.archived === archived && fields.displayName === undefined) ||
                        (fields.displayName !== undefined && current.archived)
                    )
                        return yield* new OrganisationFailure({ reason: 'conflict' });
                    yield* ctx.api.update(ctx.party, input.id, input.expectedRevision, {
                        ...(fields.displayName === undefined ? {} : { displayName: fields.displayName }),
                        archived,
                    });
                    yield* ctx.api.update(ctx.organisation, input.id, input.expectedRevision, {
                        ...(fields.legalName === undefined ? {} : { legalName: fields.legalName }),
                        ...(fields.tradingName === undefined ? {} : { tradingName: fields.tradingName }),
                    });
                    return yield* loadOrganisation(ctx, input.id);
                }
            )
        )
    );

/**
 * Create distinct records even when another organisation has identical names.
 *
 * @param ctx - The captured CRM capabilities.
 * @param input - The create request.
 * @returns The created organisation.
 */
const createOrganisation = (ctx: CrmContext, input: Input<typeof organisationCreate>) =>
    runCrm(
        ctx,
        ctx.api.transaction(
            Effect.gen(
                /**
                 * Persist creator and owner from this invocation's resolved identity, never submitted fields.
                 *
                 * Delegation belongs to the live host identity, not to the session that composed this module.
                 */ function* () {
                    const caller = yield* Caller;
                    yield* ctx.api.create(ctx.party, input.id, {
                        kind: 'organisation',
                        displayName: input.displayName,
                        visibility: 'tenant',
                        createdBy: caller.subject,
                        owner: caller.onBehalfOf ?? caller.subject,
                        archived: false,
                    });
                    yield* ctx.api.create(ctx.organisation, input.id, {
                        legalName: input.legalName,
                        ...(input.tradingName === undefined ? {} : { tradingName: input.tradingName }),
                    });
                    return yield* loadOrganisation(ctx, input.id);
                }
            )
        )
    );

/**
 * Read inside the provider transaction; reject diverged revisions rather than return a torn pair.
 *
 * @param ctx - The captured CRM capabilities.
 * @param input - The get request.
 * @returns The organisation, hiding archived records unless explicitly requested.
 */
const getOrganisation = (ctx: CrmContext, input: Input<typeof organisationGet>) =>
    runCrm(
        ctx,
        ctx.api.transaction(
            Effect.gen(
                /**
                 * Archived existence is disclosed only through the explicit already-authorized option.
                 *
                 * Use the same refusal as an absent row so ordinary reads do not reveal archived existence.
                 */ function* () {
                    const record = yield* loadOrganisation(ctx, input.id);
                    if (record.archived && !input.includeArchived)
                        return yield* new OrganisationFailure({ reason: 'not-found' });
                    return record;
                }
            )
        )
    );

/**
 * Return a bounded ID-ordered page; its last ID is an exclusive continuation cursor.
 *
 * @param ctx - The captured CRM capabilities.
 * @param input - The list request.
 * @returns One page of organisations and its continuation cursor.
 */
const listOrganisations = (ctx: CrmContext, input: Input<typeof organisationList>) =>
    runCrm(
        ctx,
        ctx.api.transaction(
            Effect.gen(
                /**
                 * Filter archive state in the resource query before limiting, avoiding empty/missing page boundaries.
                 *
                 * Filtering after the limit would lose page slots around archived IDs and truncate active results.
                 */ function* () {
                    const rows = yield* ctx.api.query(ctx.party, {
                        limit: input.limit ?? 50,
                        ...(input.after === undefined ? {} : { after: input.after }),
                        ...(input.includeArchived ? {} : { where: { field: 'archived', equals: false } }),
                    });
                    const items = yield* Effect.forEach(
                        rows,
                        /** Validate the matching subtype under the same read transaction before returning any page. */ (
                            row
                        ) => loadOrganisation(ctx, row.id)
                    );
                    const last = rows.at(-1);
                    return { items, ...(last === undefined ? {} : { after: last.id }) };
                }
            )
        )
    );

/**
 * Keep parent validation and contact persistence in one provider transaction without rewriting the parent.
 *
 * @param ctx - The captured CRM capabilities.
 * @param input - The add request.
 * @param refresh - The reauthorization to run after acquiring the group guard.
 * @returns The created contact point.
 */
const addContact = (
    ctx: CrmContext,
    input: Input<typeof contactPointAdd>,
    refresh: Effect.Effect<void, OrganisationFailure>
) =>
    Effect.gen(
        /**
         * Keep parent validation and contact persistence in one provider transaction without rewriting the parent.
         *
         * All mutations use guard-first ordering so add/remove and primary selection share one concurrency boundary.
         */ function* () {
            yield* lockContacts(ctx, input.organisationId, input.kind);
            yield* refresh;
            yield* activeParent(ctx, input.organisationId);
            return yield* contactOutput(
                yield* ctx.api.create(ctx.contactPoint, input.id, {
                    organisationId: input.organisationId,
                    kind: input.kind,
                    label: 'work',
                    value: input.value,
                    primary: false,
                    removed: false,
                })
            );
        }
    );

/**
 * Require the parent route before looking up a possibly foreign contact identity.
 *
 * @param ctx - The captured CRM capabilities.
 * @param input - The get request.
 * @returns The live contact point.
 */
const getContact = (ctx: CrmContext, input: Input<typeof contactPointGet>) =>
    Effect.gen(
        /**
         * Require the parent route before looking up a possibly foreign contact identity.
         *
         * A contact ID alone never authorizes bypassing current organisation visibility or archive state.
         */ function* () {
            yield* activeParent(ctx, input.organisationId);
            return yield* loadContact(ctx, input.id, input.organisationId);
        }
    );

/**
 * Fresh parent authority is required even for empty pages, preventing a contact-existence oracle.
 *
 * @param ctx - The captured CRM capabilities.
 * @param input - The list request.
 * @returns One page of live contacts and its continuation cursor.
 */
const listContacts = (ctx: CrmContext, input: Input<typeof contactPointList>) =>
    Effect.gen(
        /**
         * Fresh parent authority is required even for empty pages, preventing a contact-existence oracle.
         *
         * Check the parent before scanning, including after an exclusive cursor beyond the last contact.
         */ function* () {
            yield* activeParent(ctx, input.organisationId);
            const items = yield* listContactPoints(ctx, input.organisationId, input.after, input.limit ?? 50);
            const last = items.at(-1);
            return { items, ...(last === undefined ? {} : { after: last.id }) };
        }
    );

/**
 * Bind the organisation actions to the captured CRM capabilities.
 *
 * @param ctx - The captured CRM capabilities.
 * @returns The create, update, archive, restore, get and list implementations.
 */
const organisationBindings = (ctx: CrmContext) => [
    implement(
        organisationCreate,
        /** Create distinct records even when another organisation has identical names. */ (input) =>
            createOrganisation(ctx, input)
    ),
    implement(
        organisationUpdate,
        /** Omitted trading name retains its stored value; names never change Party identity. */ (input) =>
            changeOrganisation(ctx, input, input, false)
    ),
    implement(
        organisationArchive,
        /** Preserve the paired immutable history while hiding the record from default reads. */ (input) =>
            changeOrganisation(ctx, input, {}, true)
    ),
    implement(
        organisationRestore,
        /** Restore only a currently archived record at the expected revision. */ (input) =>
            changeOrganisation(ctx, input, {}, false)
    ),
    implement(
        organisationGet,
        /** Read inside the provider transaction; reject diverged revisions rather than return a torn pair. */ (
            input
        ) => getOrganisation(ctx, input)
    ),
    implement(
        organisationList,
        /** Return a bounded ID-ordered page; its last ID is an exclusive continuation cursor. */ (input) =>
            listOrganisations(ctx, input)
    ),
];

/**
 * Bind the contact-point mutation actions to the captured CRM capabilities.
 *
 * @param ctx - The captured CRM capabilities.
 * @returns The add, update, remove and set-primary implementations.
 */
const contactBindings = (ctx: CrmContext) => [
    implement(
        contactPointAdd,
        /** Creation never deduplicates values or infers primary/verified status from submitted text. */ (input) =>
            contactRun(
                ctx,
                contactPointAdd,
                input,
                /** Guard before checking parent state; all contact/history writes join the existing durable owner. */ (
                    refresh
                ) => addContact(ctx, input, refresh)
            )
    ),
    implement(
        contactPointUpdate,
        /** Retain parent, kind, label and primary state while revisioning only the value. */ (input) =>
            contactRun(
                ctx,
                contactPointUpdate,
                input,
                /** Reauthorize after acquiring this contact's immutable group. */ (refresh) =>
                    changeContact(ctx, input, 'update', refresh)
            )
    ),
    implement(
        contactPointRemove,
        /** Tombstone the contact without promoting a replacement. */ (input) =>
            contactRun(
                ctx,
                contactPointRemove,
                input,
                /** Removal uses the same group as primary selection so it cannot race a new selection. */ (refresh) =>
                    changeContact(ctx, input, 'remove', refresh)
            )
    ),
    implement(
        contactPointSetPrimary,
        /** Atomically clear all previous live same-kind primaries before selecting this revision. */ (input) =>
            contactRun(
                ctx,
                contactPointSetPrimary,
                input,
                /** Never use a registration-time authority snapshot after waiting for the guard. */ (refresh) =>
                    changeContact(ctx, input, 'primary', refresh)
            )
    ),
];

/**
 * Bind the contact-point read actions to the captured CRM capabilities.
 *
 * @param ctx - The captured CRM capabilities.
 * @returns The get and list implementations.
 */
const contactReadBindings = (ctx: CrmContext) => [
    implement(
        contactPointGet,
        /** Fresh reads refuse archived/denied parents and removed or foreign contacts. */ (input) =>
            contactRun(
                ctx,
                contactPointGet,
                input,
                /** Parent and contact reads share the transaction, with all storage projections decoded. */ () =>
                    getContact(ctx, input)
            )
    ),
    implement(
        contactPointList,
        /** Return live contacts only, with an exclusive last-returned-ID cursor. */ (input) =>
            contactRun(
                ctx,
                contactPointList,
                input,
                /** Scan past tombstones before applying the caller's bounded page size. */ () =>
                    listContacts(ctx, input)
            )
    ),
];

/**
 * Assemble within a trusted tenant route using the same Resources/Storage owner as durable Integrity.
 * Composition supplies live crm.read/write action and resource policy; this module never grants authority.
 * Caller is read at execution, not captured at registration. No import registers or activates the capability.
 */
export const crmOrganisationModule = Effect.gen(
    /**
     * Capture tenant persistence and live security services, never a registration-time Caller snapshot.
     *
     * Capturing Caller here would pin the registration user's authority across later invocations and revocations.
     */ function* () {
        const api = yield* Resources;
        const tenant = yield* CurrentTenant;
        const identity = yield* IdentityResolver;
        const authorizer = yield* Authorizer;
        const flags = yield* Flags;
        const resources = yield* organisationResources;
        const ctx: CrmContext = { ...resources, api, tenant, identity, authorizer, flags };
        return {
            manifest: {
                format: 1,
                id: 'crm',
                version: '1.0.0',
                description: 'Tenant-private CRM organisations.',
                flag: crmFlag.key,
                flags: [crmFlag],
                actions: [...organisationActions, ...contactPointActions].map(
                    /** Keep registration bound to the exported portable specifications. */ (spec) => spec.name
                ),
            },
            actions: [...organisationBindings(ctx), ...contactBindings(ctx), ...contactReadBindings(ctx)],
        } satisfies ServerModule;
    }
);
