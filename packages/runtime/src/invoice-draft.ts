/**
 * @file packages/runtime/src/invoice-draft.ts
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
import { Organisation, organisationResources } from '@eventiva/contracts/crm-organisation';
import type { Forbidden } from '@eventiva/contracts/errors';
import { Flags } from '@eventiva/contracts/flags';
import {
    InvoiceDraft,
    InvoiceDraftFailure,
    InvoiceRevision,
    invoiceDraft,
    invoiceUpdate,
    invoiceGet,
    invoiceList,
    invoiceDraftActions,
    invoiceDraftFlag,
} from '@eventiva/contracts/invoice';
import { declareResource, Resources, type Fields, type ResourceRecord } from '@eventiva/contracts/resource';
import { CurrentTenant, UuidV7 } from '@eventiva/contracts/storage';
import { type Context, Effect, Option, type ParseResult, Schema } from 'effect';
import { implement } from './action.ts';
import type { ServerModule } from './host.ts';
import { IdentityResolver, type InvocationDenied } from './invocation.ts';

/** One complete canonical snapshot per resource revision; existing Resources owns immutable history and transactions. */
export const invoiceDraftResources = declareResource({
    id: 'accounting.invoice-draft',
    owner: 'accounting.drafts',
    moduleVersion: '1.0.0',
    fields: {
        snapshot: { type: 'text', optional: false },
        createdBy: { type: 'text', optional: false },
        owner: { type: 'text', optional: false },
        state: { type: 'text', optional: false },
    },
});
const stored = Schema.Struct({ format: Schema.Literal(1), snapshot: InvoiceRevision }).annotations({
    parseOptions: { onExcessProperty: 'error' },
});
const codec = Schema.parseJson(stored);
const maxBytes = 1024 * 1024;

/**
 * Count actual UTF-8 bytes without DOM/Node dependencies; JSON encoding has already escaped lone surrogates.
 *
 * Iteration visits Unicode code points, so supplementary characters count once at four bytes.
 */
const utf8Bytes = (text: string) => {
    let bytes = 0;
    for (const character of text) {
        const code = character.codePointAt(0) ?? 0;
        bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    }
    return bytes;
};

/** Trusted tenant infrastructure one draft module captures; never the assembling user or mutable policy snapshots. */
interface InvoiceContext {
    readonly api: Context.Tag.Service<typeof Resources>;
    readonly route: Context.Tag.Service<typeof CurrentTenant>;
    readonly identity: Context.Tag.Service<typeof IdentityResolver>;
    readonly policy: Context.Tag.Service<typeof Authorizer>;
    readonly flags: Context.Tag.Service<typeof Flags>;
    readonly drafts: Effect.Effect.Success<typeof invoiceDraftResources>;
    readonly party: Effect.Effect.Success<typeof organisationResources>['party'];
    readonly organisation: Effect.Effect.Success<typeof organisationResources>['organisation'];
}

/** A fresh live admission check a handler reruns after reads and lock waits. */
type Recheck = Effect.Effect<
    Caller['Type'],
    InvoiceDraftFailure | InvocationDenied | Forbidden | ParseResult.ParseError
>;

/** One draft invocation: its exact action specification and detached decoded input. */
interface InvoiceRequest<S extends ActionSpec> {
    readonly spec: S & { readonly input: Schema.Schema<Input<S>, Schema.Schema.Encoded<S['input']>> };
    readonly input: Input<S>;
}

/**
 * Strictly decode the fixed persisted codec, with an actual UTF-8 bound before JSON parsing.
 *
 * @param text - The stored snapshot text.
 * @returns The canonical snapshot.
 */
const decode = (text: string) =>
    Effect.gen(
        /**
         * Refuse oversized or corrupt history instead of truncating financial data.
         *
         * Text length is not a byte bound for multibyte descriptions.
         */ function* () {
            if (utf8Bytes(text) > maxBytes) return yield* new InvoiceDraftFailure({ reason: 'limit' });
            return (yield* Schema.decode(codec)(text)).snapshot;
        }
    );

/**
 * Validate current stored state and alignment; never silently repair corrupt canonical/resource revisions.
 *
 * @param row - One stored draft row.
 * @returns The strict private draft projection.
 */
const project = (row: ResourceRecord<Fields>) =>
    Effect.gen(
        /**
         * Keep the persisted projection schema-checked before returning any private financial content.
         *
         * Canonical revision and resource revision represent the same immutable complete replacement.
         */ function* () {
            if (typeof row.value['snapshot'] !== 'string')
                return yield* new InvoiceDraftFailure({ reason: 'unavailable' });
            const snapshot = yield* decode(row.value['snapshot']);
            if (snapshot.invoice !== row.id || snapshot.revision !== row.revision)
                return yield* new InvoiceDraftFailure({ reason: 'unavailable' });
            return yield* Schema.decodeUnknown(InvoiceDraft)({
                id: row.id,
                revision: row.revision,
                state: row.value['state'],
                owner: row.value['owner'],
                createdBy: row.value['createdBy'],
                snapshot,
            });
        }
    );

/**
 * Require accessible active paired Organisation records; references are not legal or merchant-ownership evidence.
 *
 * @param context - The module's trusted infrastructure.
 * @param id - The referenced organisation id.
 * @returns Success when both halves exist at one revision and are not archived.
 */
const reference = (context: InvoiceContext, id: string) =>
    Effect.gen(
        /**
         * Reuse the canonical CRM declaration without writing or inventing Party data.
         *
         * Both halves must exist at one revision; a Person or torn pair cannot become an invoice party.
         */ function* () {
            const p = yield* context.api.get(context.party, id);
            const o = yield* context.api.get(context.organisation, id);
            if (!p || !o || p.revision !== o.revision) return yield* new InvoiceDraftFailure({ reason: 'reference' });
            const value = yield* Schema.decodeUnknown(Organisation)({
                id,
                revision: p.revision,
                ...p.value,
                ...o.value,
            });
            if (value.archived) return yield* new InvoiceDraftFailure({ reason: 'reference' });
        }
    );

/**
 * Decide whether a refreshed identity changed any security dimension of the presented caller or left the route.
 *
 * @param caller - The freshly resolved caller.
 * @param presented - The caller as presented on this invocation.
 * @param route - The composed tenant id.
 * @returns True when the refreshed identity must be refused.
 */
const identityChanged = (caller: CallerIdentity, presented: CallerIdentity, route: string) =>
    caller.subject !== presented.subject ||
    caller.session !== presented.session ||
    caller.kind !== presented.kind ||
    caller.onBehalfOf !== presented.onBehalfOf ||
    caller.tenant !== presented.tenant ||
    caller.tenant !== route;

/**
 * Fresh disposable views prevent retained observer mutations from rewriting enforced identity or input.
 *
 * @param context - The module's trusted infrastructure.
 * @param spec - The action being authorized.
 * @param presented - The frozen presented caller.
 * @param encoded - The detached encoded input policy decodes its own target from.
 * @returns A frozen copy of the refreshed caller once every check passes.
 */
const refreshInvoiceAuthority = <S extends ActionSpec>(
    context: InvoiceContext,
    spec: InvoiceRequest<S>['spec'],
    presented: CallerIdentity,
    encoded: string
) =>
    Effect.gen(
        /**
         * Fresh disposable views prevent retained observer mutations from rewriting enforced identity or input.
         *
         * Revocation is checked again after reads/lock waits, not cached as registration authority.
         */ function* () {
            const caller = Object.freeze({ ...(yield* context.identity.resolve({ ...presented })) });
            if (identityChanged(caller, presented, context.route.id))
                return yield* new InvoiceDraftFailure({ reason: 'denied' });
            if (!(yield* context.flags.evaluate(invoiceDraftFlag)).value)
                return yield* new InvoiceDraftFailure({ reason: 'denied' });
            yield* context.policy.canInvoke({ ...caller }, spec);
            yield* context.policy.check(
                { ...caller },
                spec,
                yield* Schema.decode(Schema.parseJson(spec.input))(encoded)
            );
            return Object.freeze({ ...caller });
        }
    );

/**
 * Domain categories are safe; raw parser, SQL and identity diagnostics are not feature output.
 *
 * @template Failure - The invocation's failure type.
 * @param error - Any failure from a draft invocation.
 * @returns The declared failure, or conflict/unavailable for anything else.
 */
const draftFailure = <Failure>(error: Failure): InvoiceDraftFailure =>
    Schema.is(InvoiceDraftFailure)(error)
        ? error
        : new InvoiceDraftFailure({
              reason:
                  typeof error === 'object' &&
                  error !== null &&
                  '_tag' in error &&
                  error._tag === 'ResourceFailure' &&
                  'reason' in error &&
                  error.reason === 'conflict'
                      ? 'conflict'
                      : 'unavailable',
          });

/**
 * Bind a detached per-invocation identity/input and refresh all policy gates inside the owned transaction.
 *
 * @param context - The module's trusted infrastructure.
 * @param request - The invocation's specification and input.
 * @param work - Runs only with the private decoded input and a fresh live admission effect.
 * @returns The handler result, or only a declared draft failure.
 */
const runInvoice = <S extends ActionSpec, A, E>(
    context: InvoiceContext,
    request: InvoiceRequest<S>,
    /**
     * Run the draft operation inside the owned transaction on a private re-decoded copy of the input, only after the
     * live authority refresh has admitted the bound caller again; that same refresh is passed as its recheck.
     */
    work: (value: Input<S>, recheck: Recheck) => Effect.Effect<A, E, Caller | CurrentTenant>
) =>
    Effect.gen(
        /**
         * A shared binding or policy observer must never retain reusable authority or the eventual mutation input.
         *
         * The protected host seam does not propagate a replacement canonical Caller: refuse mismatch locally.
         */ function* () {
            const ambient = yield* Effect.serviceOption(Caller);
            if (Option.isNone(ambient)) return yield* new InvoiceDraftFailure({ reason: 'denied' });
            const presented = Object.freeze({ ...ambient.value });
            const encoded = yield* Schema.encode(Schema.parseJson(request.spec.input))(request.input);
            const detached = yield* Schema.decode(Schema.parseJson(request.spec.input))(encoded);
            const authorize = refreshInvoiceAuthority(context, request.spec, presented, encoded);
            const caller = yield* authorize;
            return yield* context.api
                .transaction(
                    Effect.gen(
                        /**
                         * Reauthorize at transaction admission and let every Resource access apply its own current
                         * policy.
                         *
                         * The same Storage owner encloses domain writes, history and the host's durable successful
                         * receipt.
                         */ function* () {
                            yield* authorize;
                            return yield* work(detached, authorize);
                        }
                    )
                )
                .pipe(Effect.provideService(Caller, caller), Effect.provideService(CurrentTenant, context.route));
        }
    ).pipe(Effect.mapError(draftFailure));

/**
 * Validate a complete replacement and encode it within the persisted byte bound.
 *
 * @param snapshot - The complete replacement snapshot.
 * @param expected - The revision the caller expects to replace.
 * @returns The encoded snapshot text.
 */
const encodeSnapshot = (snapshot: InvoiceRevision, expected: number) =>
    Effect.gen(
        /**
         * Reject a non-UUIDv7 id or a skipped revision before encoding within the byte bound.
         *
         * The storage pilot uses UUIDv7 without narrowing the existing provider-neutral InvoiceRevision schema.
         */ function* () {
            if (!Schema.is(UuidV7)(snapshot.invoice) || snapshot.revision !== expected + 1)
                return yield* new InvoiceDraftFailure({ reason: 'invalid' });
            const text = yield* Schema.encode(codec)({ format: 1, snapshot });
            if (utf8Bytes(text) > maxBytes) return yield* new InvoiceDraftFailure({ reason: 'limit' });
            return text;
        }
    );

/**
 * Require an unchanged party pair across revisions and active referenced organisations.
 *
 * @param context - The module's trusted infrastructure.
 * @param previous - The current stored row, if any.
 * @param snapshot - The complete replacement snapshot.
 * @returns Success when the parties are unchanged and still valid references.
 */
const checkParties = (
    context: InvoiceContext,
    previous: ResourceRecord<Fields> | undefined,
    snapshot: InvoiceRevision
) =>
    Effect.gen(
        /** No totals, tax, currency, commission or identity may be inferred or corrected. */ function* () {
            const original = previous ? yield* project(previous) : undefined;
            if (
                original &&
                (original.snapshot.supplier !== snapshot.supplier || original.snapshot.customer !== snapshot.customer)
            )
                return yield* new InvoiceDraftFailure({ reason: 'conflict' });
            yield* reference(context, snapshot.supplier);
            yield* reference(context, snapshot.customer);
        }
    );

/**
 * Complete replacement only; no totals, tax, currency, commission or identity may be inferred or corrected.
 *
 * @param context - The module's trusted infrastructure.
 * @param snapshot - The complete replacement snapshot.
 * @param expected - The revision the caller expects to replace.
 * @param recheck - The live admission check to rerun around the write.
 * @returns The stored draft projection.
 */
const save = (context: InvoiceContext, snapshot: InvoiceRevision, expected: number, recheck: Recheck) =>
    Effect.gen(
        /**
         * Validate before mutation, then use one CAS write to align canonical state, history and resource revision.
         *
         * Recheck after CAS/SQL lock contention too; revocation rolls back the tentative write and history.
         */ function* () {
            const { api, drafts } = context;
            const text = yield* encodeSnapshot(snapshot, expected);
            const previous = yield* api.get(drafts, snapshot.invoice);
            if ((previous?.revision ?? 0) !== expected) return yield* new InvoiceDraftFailure({ reason: 'conflict' });
            yield* checkParties(context, previous, snapshot);
            const caller = yield* recheck;
            const row = previous
                ? yield* api.update(drafts, snapshot.invoice, expected, { snapshot: text })
                : yield* api.create(drafts, snapshot.invoice, {
                      snapshot: text,
                      state: 'draft',
                      createdBy: caller.subject,
                      owner: caller.onBehalfOf ?? caller.subject,
                  });
            yield* recheck;
            return yield* project(row);
        }
    );

/**
 * Recheck after the read before returning content, without changing historical references.
 *
 * @param context - The module's trusted infrastructure.
 * @param value - The decoded read request.
 * @param check - The live admission check.
 * @returns The strict private projection.
 */
const getDraft = (context: InvoiceContext, value: Input<typeof invoiceGet>, check: Recheck) =>
    Effect.gen(
        /**
         * Recheck after the read before returning content, without changing historical references.
         *
         * A missing row and inaccessible content must not disclose stored financial fields.
         */ function* () {
            const row = yield* context.api.get(context.drafts, value.id);
            if (!row) return yield* new InvoiceDraftFailure({ reason: 'not-found' });
            yield* check;
            return yield* project(row);
        }
    );

/**
 * All rows are read and validated on the same tenant transaction owner.
 *
 * @param context - The module's trusted infrastructure.
 * @param value - The decoded page request.
 * @param check - The live admission check.
 * @returns One page of projections and its continuation id.
 */
const listDrafts = (context: InvoiceContext, value: Input<typeof invoiceList>, check: Recheck) =>
    Effect.gen(
        /**
         * All rows are read and validated on the same tenant transaction owner.
         *
         * Do not filter after paging or silently truncate invalid stored documents.
         */ function* () {
            const rows = yield* context.api.query(context.drafts, {
                limit: value.limit ?? 50,
                ...(value.after ? { after: value.after } : {}),
            });
            const items = yield* Effect.forEach(rows, project);
            yield* check;
            const last = rows.at(-1);
            return { items, ...(last ? { after: last.id } : {}) };
        }
    );

/**
 * Implement every draft action against one module's trusted infrastructure.
 *
 * @param context - The module's trusted infrastructure.
 * @returns The four draft action bindings, in declaration order.
 */
const invoiceBindings = (context: InvoiceContext) => [
    implement(
        invoiceDraft,
        /** Creation is revision one, not an implicit upsert. */ (input) =>
            runInvoice(
                context,
                { spec: invoiceDraft, input },
                /** Work receives only the private decoded invocation snapshot. */ (value, check) =>
                    save(context, value.snapshot, 0, check)
            )
    ),
    implement(
        invoiceUpdate,
        /** Preserve immutable prior snapshots at each optimistic next revision. */ (input) =>
            runInvoice(
                context,
                { spec: invoiceUpdate, input },
                /** Expected revision is an explicit complete-replacement precondition. */ (value, check) =>
                    save(context, value.snapshot, value.expectedRevision, check)
            )
    ),
    implement(
        invoiceGet,
        /** Reads do not revalidate archived party contents or claim legal validity. */ (input) =>
            runInvoice(
                context,
                { spec: invoiceGet, input },
                /** Return a strict private projection under current access. */ (value, check) =>
                    getDraft(context, value, check)
            )
    ),
    implement(
        invoiceList,
        /** Exclusive bounded pages use existing tenant resource policy, never a process-local index. */ (input) =>
            runInvoice(
                context,
                { spec: invoiceList, input },
                /** Preserve exact ID ordering and fail closed on corrupt rows. */ (value, check) =>
                    listDrafts(context, value, check)
            )
    ),
];

/** Assemble on the exact tenant Resources/Storage/Integrity owner; importing this module never registers or activates actions. */
export const invoiceDraftModule = Effect.gen(
    /**
     * Retain infrastructure only, never the user who assembles the module or mutable policy snapshots.
     *
     * The provider route cannot be redirected by ambient identity replacement during an invocation.
     */ function* () {
        const api = yield* Resources;
        const route = Object.freeze({ ...(yield* CurrentTenant) });
        const identity = yield* IdentityResolver;
        const policy = yield* Authorizer;
        const flags = yield* Flags;
        const drafts = yield* invoiceDraftResources;
        const { party, organisation } = yield* organisationResources;
        const context: InvoiceContext = { api, route, identity, policy, flags, drafts, party, organisation };
        return {
            manifest: {
                format: 1,
                id: 'accounting.drafts',
                version: '1.0.0',
                description: 'Private preparation-only canonical invoice drafts.',
                flags: [invoiceDraftFlag],
                actions: invoiceDraftActions.map(
                    /** Use portable declarations as inventory authority. */ (a) => a.name
                ),
            },
            actions: invoiceBindings(context),
        } satisfies ServerModule;
    }
);
