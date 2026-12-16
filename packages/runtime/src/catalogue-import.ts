/**
 * @file packages/runtime/src/catalogue-import.ts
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

import {
    ApplyImportRow,
    CancelImport,
    GetImport,
    importActions,
    ImportFailure,
    ImportPlan,
    previewStockImport,
    ProductReference,
    StageImport,
    stockImportFlag,
    type StockImportEvidence,
    StockImportFailure,
    type StockImportPreview,
    StockImportSource,
    StockImportSources,
} from '@eventiva/contracts/catalogue';
import { type ActionSpec, type Input } from '@eventiva/contracts/action';
import { Authorizer, Caller, type CallerIdentity } from '@eventiva/contracts/caller';
import { ActionFailed, Forbidden } from '@eventiva/contracts/errors';
import { Flags } from '@eventiva/contracts/flags';
import { CreateProduct, inventoryFlag } from '@eventiva/contracts/inventory-product';
import { declareResource, Resources, type ResourceRecord } from '@eventiva/contracts/resource';
import { CurrentTenant, type JsonValue } from '@eventiva/contracts/storage';
import { Clock, type Context, Effect, Schema } from 'effect';
import { implement, type ActionBinding } from './action.ts';
import { ActionHost } from './host.ts';
import { canonicalJson, IdentityResolver, InputDigest, InvocationDenied, type PreparedAction } from './invocation.ts';

/** Private review projection only; readiness is neither a durable import token nor authorization for later writes. */
export interface StockImportPreparation {
    readonly source: string;
    readonly evidence: StockImportEvidence;
    readonly state: 'reviewable' | 'corrections-required';
    readonly rows: ReadonlyArray<StockImportPreview>;
}

const header = ['supplierSku', 'manufacturer', 'model', 'variant', 'quantity'];

/** Mutable tokenizer state for one CSV source: completed rows, the open row's fields and the current field. */
interface CsvState {
    readonly rows: Array<Array<string>>;
    fields: Array<string>;
    field: string;
    quoted: boolean;
    closed: boolean;
}

/**
 * Consume one character inside a quoted field, folding an escaped quote pair into one literal quote.
 *
 * @param state - The tokenizer state.
 * @param csv - The whole source.
 * @param index - The position of the character.
 * @returns How many following characters were also consumed.
 */
const quotedCsvCharacter = (state: CsvState, csv: string, index: number): number => {
    const character = csv.charAt(index);
    if (character !== '"') {
        state.field += character;
        return 0;
    }
    if (csv[index + 1] === '"') {
        state.field += '"';
        return 1;
    }
    state.quoted = false;
    state.closed = true;
    return 0;
};

/**
 * Close the current field at a comma or line break, closing the row at a CRLF or LF break.
 *
 * @param state - The tokenizer state.
 * @param csv - The whole source.
 * @param index - The position of the delimiter.
 * @returns How many following characters were also consumed, or undefined for a bare CR or too many rows.
 */
const csvDelimiter = (state: CsvState, csv: string, index: number): number | undefined => {
    const character = csv.charAt(index);
    state.fields.push(state.field);
    state.field = '';
    state.closed = false;
    if (character === ',') return 0;
    const skipped = character === '\r' ? 1 : 0;
    if (character === '\r' && csv[index + 1] !== '\n') return undefined;
    state.rows.push(state.fields);
    state.fields = [];
    return state.rows.length > 1001 ? undefined : skipped;
};

/**
 * Consume one character outside quotes: an opening quote at a fresh field, or a literal character.
 *
 * @param state - The tokenizer state.
 * @param character - The character to consume.
 * @returns False when the character breaks quoting rules.
 */
const plainCsvCharacter = (state: CsvState, character: string): boolean => {
    if (character === '"' && state.field === '' && !state.closed) {
        state.quoted = true;
        return true;
    }
    if (character === '"' || state.closed) return false;
    state.field += character;
    return true;
};

/**
 * Consume the character at one position in whichever tokenizer mode is active.
 *
 * @param state - The tokenizer state.
 * @param csv - The whole source.
 * @param index - The position of the character.
 * @returns How many following characters were also consumed, or undefined when the source is malformed.
 */
const csvStep = (state: CsvState, csv: string, index: number): number | undefined => {
    const character = csv.charAt(index);
    if (state.quoted) return quotedCsvCharacter(state, csv, index);
    if (character === ',' || character === '\n' || character === '\r') return csvDelimiter(state, csv, index);
    return plainCsvCharacter(state, character) ? 0 : undefined;
};

/**
 * Split a source into raw rows of fields; delimiters are structural only outside quotes.
 *
 * Delimiters are structural only outside quotes; fields remain literal private data, never spreadsheet formulas.
 *
 * @param csv - The source without its byte-order mark.
 * @returns The rows, or undefined when quoting or line breaks are malformed.
 */
const splitCsv = (csv: string): Array<Array<string>> | undefined => {
    const state: CsvState = { rows: [], fields: [], field: '', quoted: false, closed: false };
    for (let index = 0; index < csv.length; index++) {
        const consumed = csvStep(state, csv, index);
        if (consumed === undefined) return undefined;
        index += consumed;
    }
    if (state.quoted) return undefined;
    if (state.fields.length > 0 || state.field !== '' || state.closed) state.rows.push([...state.fields, state.field]);
    return state.rows;
};

/** Decode the bounded canonical template, preserving quoted commas, escaped quotes and embedded newlines without evaluation. */
const parseCsv = (
    input: string
): Effect.Effect<ReadonlyArray<readonly [string, string, string, string, string]>, StockImportFailure> =>
    Effect.suspend(
        /**
         * Parse one complete source or refuse it; never guess column alignment after malformed quoting.
         *
         * Validate fixed field counts into tuples rather than asserting array indexes are present downstream.
         */ () => {
            if (input.length > 1_000_000) return Effect.fail(new StockImportFailure({ reason: 'invalid-csv' }));
            const rows = splitCsv(input.startsWith('\uFEFF') ? input.slice(1) : input);
            if (
                rows === undefined ||
                rows.length < 2 ||
                rows.length > 1001 ||
                rows[0]?.length !== header.length ||
                !header.every(
                    /** Header spelling and order are explicit; an unknown supplier export requires mapping, not a guess. */
                    (column, index) => rows[0]?.[index] === column
                )
            )
                return Effect.fail(new StockImportFailure({ reason: 'invalid-csv' }));
            return Schema.decodeUnknown(
                Schema.Array(Schema.Tuple(Schema.String, Schema.String, Schema.String, Schema.String, Schema.String))
            )(rows.slice(1), { onExcessProperty: 'error' }).pipe(
                Effect.mapError(
                    /** Ragged records are whole-file failures; private cell values never leave in parser diagnostics. */ () =>
                        new StockImportFailure({ reason: 'invalid-csv' })
                )
            );
        }
    );

/**
 * Prepare a private bulk-stock CSV for review using router-owned CurrentTenant and a trusted source authority.
 * Rights must be current, unrevoked and reviewed within 30 days. No source, evidence or tenant is accepted beside caller CSV.
 * This performs no stock write; a later commit must reauthorize/reload current rights and use the existing Resources path.
 */
export const prepareStockImport = (
    sourceId: string,
    references: JsonValue
): Effect.Effect<StockImportPreparation, StockImportFailure, CurrentTenant | StockImportSources> =>
    Effect.gen(
        /**
         * Snapshot public inputs before the authority lookup can suspend, then validate its tenant-bound source
         * response.
         *
         * Detach references before source IO; a retained request must not change the reviewed match while loading
         * rights.
         */ function* () {
            const id = yield* Schema.decodeUnknown(Schema.UUID)(sourceId).pipe(
                Effect.mapError(
                    /** Discard parser context; public error channels must never echo submitted values. */ () =>
                        new StockImportFailure({ reason: 'invalid' })
                )
            );
            const catalogue = yield* Schema.decodeUnknown(Schema.Array(ProductReference).pipe(Schema.maxItems(10000)))(
                references
            ).pipe(
                Effect.mapError(
                    /** Even a mistaken private field in the reference container must not leak in diagnostics. */ () =>
                        new StockImportFailure({ reason: 'invalid' })
                )
            );
            const source = yield* checkedSource(id);
            const evidence = source.evidence;
            const records = yield* parseCsv(source.csv);
            const rows = yield* previewStockImport(
                records.map(
                    /** Blank variant means no variant; strict integer text rejects exponent, decimal and leading-zero coercion. */
                    (record) => ({
                        supplierSku: record[0],
                        manufacturer: record[1],
                        model: record[2],
                        variant: record[3] === '' ? null : record[3],
                        quantity: /^(0|[1-9][0-9]*)$/.test(record[4]) ? Number(record[4]) : -1,
                    })
                ),
                catalogue
            ).pipe(
                Effect.mapError(
                    /** Container/ref failures are bounded here; invalid individual rows retain the existing correction states. */ () =>
                        new StockImportFailure({ reason: 'invalid' })
                )
            );
            return {
                source: id,
                evidence,
                state: rows.every(
                    /** Only an exact match for every row may proceed to human review, never directly to an inventory write. */
                    (row) => row.state === 'matched'
                )
                    ? 'reviewable'
                    : 'corrections-required',
                rows,
            };
        }
    );

/** Recheck coherent rights and content after each authority suspension; return detached strictly decoded source data. */
const checkedSource = (id: string) =>
    Effect.gen(
        /**
         * Validate routing and exact clock boundaries before any private projection or source digest can escape.
         *
         * Neither an earlier preview nor a committed row grants lasting rights to source data.
         */ function* () {
            const tenant = (yield* CurrentTenant).id;
            const authority = yield* StockImportSources;
            const source = yield* Schema.decodeUnknown(StockImportSource)(yield* authority.load(tenant, id)).pipe(
                Effect.mapError(
                    /** Never expose malformed authority values through decoder diagnostics. */ () =>
                        new StockImportFailure({ reason: 'invalid' })
                )
            );
            if (source.csv.length > 1_000_000) return yield* new StockImportFailure({ reason: 'invalid-csv' });
            const now = yield* Clock.currentTimeMillis;
            const evidence = source.evidence;
            if (
                source.id !== id ||
                source.tenant !== tenant ||
                evidence.revoked ||
                evidence.reviewedAt > now ||
                evidence.validUntil <= now ||
                now - evidence.reviewedAt >= 30 * 86_400_000
            )
                return yield* new StockImportFailure({ reason: 'denied' });
            return source;
        }
    );

/** Only normalized scalar records are persisted; import owns no product or stock resource. */
export const importResources = Effect.gen(
    /**
     * Bind immutable review provenance separately from mutable row progress and optimistic plan revision.
     *
     * Normalize into scalar declarations so import does not invent a generic JSON field or bypass Resources validation.
     */ function* () {
        const plans = yield* declareResource({
            id: 'inventory-import.plan',
            owner: 'inventory-import',
            moduleVersion: '1.0.0',
            fields: {
                source: { type: 'uuid', optional: false },
                evidence: { type: 'uuid', optional: false },
                artifact: { type: 'uuid', optional: false },
                reviewer: { type: 'uuid', optional: false },
                basis: { type: 'text', optional: false },
                reviewedAt: { type: 'timestamp', optional: false },
                validUntil: { type: 'timestamp', optional: false },
                actor: { type: 'text', optional: false },
                sourceDigest: { type: 'text', optional: false },
                planDigest: { type: 'text', optional: false },
                state: { type: 'text', optional: false },
                total: { type: 'integer', optional: false },
                applied: { type: 'integer', optional: false },
            },
        });
        const rows = yield* declareResource({
            id: 'inventory-import.row',
            owner: 'inventory-import',
            moduleVersion: '1.0.0',
            fields: {
                plan: { type: 'uuid', optional: false },
                position: { type: 'integer', optional: false },
                product: { type: 'uuid', optional: false },
                reference: { type: 'uuid', optional: false },
                name: { type: 'text', optional: false },
                sku: { type: 'text', optional: false },
                category: { type: 'text', optional: false },
                tracking: { type: 'text', optional: false },
                unit: { type: 'text', optional: false },
                quantity: { type: 'integer', optional: false },
                state: { type: 'text', optional: false },
            },
        });
        return { plans, rows };
    }
);

/** Bind ownership to canonical principal/session/delegation, never to the request's ambient Caller object. */
const actorKey = (caller: CallerIdentity) =>
    JSON.stringify([caller.tenant, caller.subject, caller.session, caller.kind, caller.onBehalfOf ?? null]);

/** Fixed feature errors retain no private competing value or underlying storage diagnostic. */
const refused = (reason: ImportFailure['reason']): ImportFailure => ({ _tag: 'ImportFailure', reason });

/** The normalized plan and row resources the import module persists. */
type ImportResourceSet = Effect.Effect.Success<typeof importResources>;
/** One stored import plan. */
type Plan = ResourceRecord<ImportResourceSet['plans']['fields']>;
/** One stored import row. */
type PlanRow = ResourceRecord<ImportResourceSet['rows']['fields']>;

/** Provider capabilities the import module captures once at composition; each invocation refreshes its own authority. */
interface ImportModuleContext {
    readonly resources: Context.Tag.Service<typeof Resources>;
    readonly tenant: Context.Tag.Service<typeof CurrentTenant>;
    readonly sources: Context.Tag.Service<typeof StockImportSources>;
    readonly digest: Context.Tag.Service<typeof InputDigest>;
    readonly flags: Context.Tag.Service<typeof Flags>;
    readonly identity: Context.Tag.Service<typeof IdentityResolver>;
    readonly authority: Context.Tag.Service<typeof Authorizer>;
    readonly host: Context.Tag.Service<typeof ActionHost>;
    readonly plans: ImportResourceSet['plans'];
    readonly rows: ImportResourceSet['rows'];
}

/** The decoded target identifiers every import action carries in its canonical input. */
interface ImportTarget {
    readonly id: string;
    readonly source?: string | undefined;
    readonly row?: string | undefined;
}

/** Most row pages a plan read may take: 1000 rows in pages of 100, plus one page proving the end. */
const maxRowPages = 11;

/**
 * Hash canonical detached source/evidence bytes, not caller-supplied claims or lossy CSV projections.
 *
 * @param ctx - The captured module capabilities.
 * @param id - The source id to reload.
 * @returns The validated source and its digest.
 */
const sourceBinding = (ctx: ImportModuleContext, id: string) =>
    checkedSource(id).pipe(
        Effect.flatMap(
            /** Retain the exact validated evidence alongside its cryptographic binding. */ (source) =>
                canonicalJson(source).pipe(
                    Effect.flatMap(ctx.digest.digest),
                    Effect.map(
                        /** Private bytes never enter resource values or public diagnostics. */ (hash) => ({
                            source,
                            hash,
                        })
                    )
                )
        ),
        Effect.provideService(CurrentTenant, ctx.tenant),
        Effect.provideService(StockImportSources, ctx.sources)
    );

/**
 * Refuse absent or foreign-principal plans without disclosing which condition occurred.
 *
 * @param ctx - The captured module capabilities.
 * @param id - The plan id.
 * @param caller - The canonical caller.
 * @returns The plan owned by the caller.
 */
const ownedPlan = (ctx: ImportModuleContext, id: string, caller: CallerIdentity) =>
    ctx.resources
        .get(ctx.plans, id)
        .pipe(
            Effect.flatMap(
                /** Ownership includes the authenticated tenant and delegation/session identity. */ (plan) =>
                    plan && plan.value.actor === actorKey(caller)
                        ? Effect.succeed(plan)
                        : Effect.fail(refused('denied'))
            )
        );

/**
 * Evaluate both default-off feature gates, stopping at the first closed gate.
 *
 * @param ctx - The captured module capabilities.
 * @returns True only when the inventory and stock-import flags are both on.
 */
const importFlagsOn = (ctx: ImportModuleContext) =>
    Effect.gen(
        /** The stock-import gate is evaluated only after the inventory gate is open. */ function* () {
            if (!(yield* ctx.flags.evaluate(inventoryFlag)).value) return false;
            return (yield* ctx.flags.evaluate(stockImportFlag)).value;
        }
    );

/**
 * Decide whether a stored plan, if any, is visible to the caller for this validation.
 *
 * @param plan - The stored plan, if any.
 * @param caller - The canonical caller.
 * @param stagingSource - The source being staged, when no plan exists yet.
 * @returns True for an owned plan, or for no plan while staging.
 */
const planVisible = (plan: Plan | undefined, caller: CallerIdentity, stagingSource: string | undefined) =>
    plan ? plan.value.actor === actorKey(caller) : stagingSource !== undefined;

/**
 * Decide whether a stored plan's reviewed source no longer matches the reloaded source or the staged source id.
 *
 * @param plan - The stored plan, if any.
 * @param hash - The digest of the reloaded source.
 * @param stagingSource - The source being staged, if any.
 * @returns True when a stored plan's digest or source id differs.
 */
const sourceChanged = (plan: Plan | undefined, hash: string, stagingSource: string | undefined) =>
    plan !== undefined &&
    (hash !== plan.value.sourceDigest || (stagingSource !== undefined && stagingSource !== plan.value.source));

/**
 * Enforce both default-off gates and exact current source binding, including host commit replay.
 *
 * @param ctx - The captured module capabilities.
 * @param id - The plan id.
 * @param caller - The canonical caller.
 * @param stagingSource - The source being staged, when validating a new plan.
 * @returns Success when the gates are open and the source still matches the reviewed digest.
 */
const validateImport = (ctx: ImportModuleContext, id: string, caller: CallerIdentity, stagingSource?: string) =>
    Effect.gen(
        /**
         * A refreshed source cannot silently replace reviewed bytes, evidence identity or expiry under the same source
         * ID.
         *
         * A source ID is only a lookup key: immutable reviewed bytes and evidence are separately digest-bound.
         */ function* () {
            if (caller.tenant !== ctx.tenant.id || !(yield* importFlagsOn(ctx)))
                return yield* Effect.fail(refused('denied'));
            const plan = yield* ctx.resources.get(ctx.plans, id);
            if (!planVisible(plan, caller, stagingSource)) return yield* Effect.fail(refused('denied'));
            const binding = yield* sourceBinding(ctx, plan?.value.source ?? stagingSource ?? '');
            if (sourceChanged(plan, binding.hash, stagingSource)) return yield* Effect.fail(refused('denied'));
        }
    ).pipe(Effect.provideService(Caller, caller), Effect.provideService(CurrentTenant, ctx.tenant));

/**
 * Read every row of a plan page by page; never truncate a staged review at a query page boundary.
 *
 * @param ctx - The captured module capabilities.
 * @param plan - The plan whose rows to read.
 * @returns All rows of the plan, failing unavailable beyond the 1000-row bound.
 */
const readPlanRows = (ctx: ImportModuleContext, plan: Plan) =>
    Effect.gen(
        /**
         * Consume the cursor until a short page; the page bound follows from the row bound.
         *
         * Resource queries cap each page at 100; failing to consume the cursor would silently drop accepted rows.
         */ function* () {
            const found: Array<PlanRow> = [];
            let after: string | undefined;
            for (let pageNumber = 0; pageNumber < maxRowPages; pageNumber++) {
                const page = yield* ctx.resources.query(ctx.rows, {
                    where: { field: 'plan', equals: plan.id },
                    limit: 100,
                    ...(after ? { after } : {}),
                });
                found.push(...page);
                if (found.length > 1000) return yield* Effect.fail(refused('unavailable'));
                after = page.length === 100 ? page.at(-1)?.id : undefined;
                if (!after) return found;
            }
            return yield* Effect.fail(refused('unavailable'));
        }
    );

/**
 * Project a plan and its rows into the public import plan shape.
 *
 * @param plan - The stored plan.
 * @param found - Every stored row of the plan.
 * @returns The undecoded plan payload, rows in source order.
 */
const importPlanPayload = (plan: Plan, found: Array<PlanRow>) => ({
    id: plan.id,
    revision: plan.revision,
    source: plan.value.source,
    evidence: {
        id: plan.value.evidence,
        artifact: plan.value.artifact,
        reviewer: plan.value.reviewer,
        basis: plan.value.basis,
        purpose: 'private-stock-import',
        reviewedAt: plan.value.reviewedAt,
        validUntil: plan.value.validUntil,
        revoked: false,
    },
    sourceDigest: plan.value.sourceDigest,
    planDigest: plan.value.planDigest,
    state: plan.value.state,
    rows: found
        .sort(
            /** Preserve source position independently from UUID allocation order. */ (a, b) =>
                a.value.position - b.value.position
        )
        .map(
            /** Expose metadata progress with explicit unapplied quantities; no stock record is ever created. */ (
                row
            ) => ({
                id: row.id,
                revision: row.revision,
                row: row.value.position,
                product: row.value.product,
                reference: row.value.reference,
                name: row.value.name,
                sku: row.value.sku,
                category: row.value.category,
                tracking: row.value.tracking,
                unit: row.value.unit,
                quantity: row.value.quantity,
                quantityStatus: 'not-applied',
                stock: 'stock-pending',
                state: row.value.state,
            })
        ),
});

/**
 * Read all bounded normalized rows in one transaction; never truncate a staged review at a query page boundary.
 *
 * @param ctx - The captured module capabilities.
 * @param plan - The plan to project.
 * @returns The decoded public import plan.
 */
const planOutput = (ctx: ImportModuleContext, plan: Plan) =>
    Effect.gen(
        /**
         * Exact count and row membership are internal integrity invariants, not caller-controlled filters.
         *
         * PostgreSQL READ COMMITTED is not a repeatable snapshot: refuse if a row/plan transition crossed the paged
         * read.
         */ function* () {
            const found = yield* readPlanRows(ctx, plan);
            if (found.length !== plan.value.total) return yield* Effect.fail(refused('unavailable'));
            const current = yield* ctx.resources.get(ctx.plans, plan.id);
            if (current?.revision !== plan.revision) return yield* Effect.fail(refused('conflict'));
            return yield* Schema.decodeUnknown(ImportPlan)(importPlanPayload(plan, found));
        }
    );

/** One prepared import invocation: the captured capabilities, the action, its prepared target and decoded identifiers. */
interface ImportPreparation {
    readonly ctx: ImportModuleContext;
    readonly spec: ActionSpec;
    readonly prepared: PreparedAction<Caller | CurrentTenant>;
    readonly target: ImportTarget;
}

/**
 * Reload source first, then refresh identity/grants/gates after that possibly suspended authority call.
 *
 * @param scope - The prepared import invocation.
 * @param caller - The admitted canonical caller.
 * @returns Success when source rights, identity, gates and target authority are all still current.
 */
const recheckImport = (scope: ImportPreparation, caller: CallerIdentity) =>
    Effect.gen(
        /**
         * Post-wait authority cannot inherit an earlier source lookup's principal or gate snapshot.
         *
         * Source access may suspend, so it must not be the last permission check before acknowledgement.
         */ function* () {
            const { ctx, spec, prepared, target } = scope;
            yield* validateImport(ctx, target.id, caller, target.source);
            const fresh = yield* ctx.identity.resolve({ ...caller });
            if (actorKey(fresh) !== actorKey(caller) || !(yield* importFlagsOn(ctx)))
                return yield* Effect.fail(refused('denied'));
            yield* ctx.authority.canInvoke({ ...fresh }, spec);
            yield* prepared.authorize(ctx.authority, { ...fresh });
        }
    );

/**
 * Wrap a prepared import so source rights are rechecked on authorization and again before transaction completion.
 *
 * @param scope - The prepared import invocation.
 * @returns The guarded prepared action, with Caller and CurrentTenant provided to its run.
 */
const guardImport = (scope: ImportPreparation): PreparedAction => {
    const { ctx, spec, prepared, target } = scope;
    const admission: { caller: CallerIdentity | undefined } = { caller: undefined };
    return {
        ...prepared,
        /** Recheck source rights on first execution, after host waits and on identical saved-result replay. */
        authorize: (authorizer, caller) =>
            Effect.gen(
                /**
                 * Disposable authority prevents a mutating policy adapter from changing plan ownership.
                 *
                 * Clear admission before a suspended or failed recheck so stale authority cannot reach the handler.
                 */ function* () {
                    admission.caller = undefined;
                    const snapshot = Object.freeze({ ...caller });
                    yield* prepared.authorize(authorizer, { ...snapshot });
                    yield* recheckImport(scope, snapshot).pipe(
                        Effect.mapError(
                            /** A denial never discloses source identity, contents or persistence diagnostics. */ () =>
                                new Forbidden({ action: spec.name, reason: 'import-authority' })
                        )
                    );
                    admission.caller = snapshot;
                }
            ),
        /** Require exactly the preallocated row key so acknowledgement loss cannot generate a replacement mutation. */
        inspect: (policy, caller, intent) =>
            spec.name === ApplyImportRow.name && intent.idempotencyKey !== target.row
                ? Effect.fail(new InvocationDenied({ action: spec.name, reason: 'row-key-required' }))
                : prepared.inspect(policy, caller, intent),
        run: Effect.suspend(
            /**
             * Consume canonical authority once; the host still refreshes identity and policy before each run/replay.
             *
             * Feature transactions deliberately join the outer Integrity owner, including nested product savepoints.
             */ () => {
                const caller = admission.caller;
                admission.caller = undefined;
                if (!caller) return Effect.dieMessage('Import requires canonical authorization.');
                return ctx.resources
                    .transaction(
                        prepared.run.pipe(
                            Effect.tap(
                                /** Recheck immediately before transaction completion, including source revocation during nested product writes. */ () =>
                                    recheckImport(scope, caller)
                            )
                        )
                    )
                    .pipe(
                        Effect.provideService(Caller, caller),
                        Effect.provideService(CurrentTenant, ctx.tenant),
                        Effect.mapError(
                            /** Retain declared wire failures; sanitize post-handler validation and transaction failures. */ (
                                error
                            ) =>
                                error instanceof ActionFailed
                                    ? error
                                    : new ActionFailed({
                                          action: spec.name,
                                          error: refused('unavailable'),
                                      })
                        )
                    );
            }
        ),
    };
};

/**
 * Attach source reauthorization to the host's existing replay-safe hook, not just its skipped-on-replay handler.
 *
 * @param ctx - The captured module capabilities.
 * @param spec - The import action.
 * @param binding - The implementation binding to guard.
 * @returns The guarded binding the host registers.
 */
const bindImport = (
    ctx: ImportModuleContext,
    spec: ActionSpec,
    binding: ActionBinding<Caller | CurrentTenant>
): ActionBinding => ({
    spec,
    /** Capture an immutable encoded target before any external authorizer can retain decoded references. */
    prepare: (wire) =>
        Effect.gen(
            /**
             * Scope canonical authority to this preparation and invalidate it before every potentially suspended check.
             *
             * Use the already snapshotted canonical input, never the mutable wire or a policy adapter's decoded view.
             */ function* () {
                const prepared = yield* binding.prepare(wire);
                const encoded = yield* prepared.canonicalInput;
                const target = yield* Schema.decode(
                    Schema.parseJson(
                        Schema.Struct({
                            id: Schema.String,
                            source: Schema.optional(Schema.String),
                            row: Schema.optional(Schema.String),
                        })
                    )
                )(encoded).pipe(Effect.orDie);
                return guardImport({ ctx, spec, prepared, target });
            }
        ),
});

/**
 * Sanitize infrastructure errors while preserving bounded conflicts and declared feature failures.
 *
 * @param effect - The feature effect to sanitize.
 * @returns The same effect with every failure mapped to a fixed import failure.
 */
const safeImport = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
        Effect.mapError(
            /** Raw schema, source and SQL failures never become action error payloads. */ (error): ImportFailure =>
                Schema.is(ImportFailure)(error)
                    ? error
                    : typeof error === 'object' && error !== null && 'reason' in error && error.reason === 'conflict'
                      ? refused('conflict')
                      : refused('unavailable')
        )
    );

/**
 * Persist each reviewed row in order, refusing any review that is unmatched, repeated or reuses an identity.
 *
 * @param ctx - The captured module capabilities.
 * @param input - The stage request.
 * @param matches - The previewed rows, in source order.
 * @returns Success once every row is created.
 */
const stageRows = (
    ctx: ImportModuleContext,
    input: Input<typeof StageImport>,
    matches: ReadonlyArray<StockImportPreview>
) =>
    Effect.gen(
        /** Validate and create rows one at a time, in review order. */ function* () {
            const positions = new Set<number>();
            const identities = new Set<string>([input.id]);
            for (const review of input.reviews) {
                const matched = matches[review.row - 1];
                if (
                    !matched ||
                    matched.state !== 'matched' ||
                    positions.has(review.row) ||
                    identities.has(review.id) ||
                    identities.has(review.product) ||
                    review.id === review.product
                )
                    return yield* Effect.fail(refused('invalid'));
                positions.add(review.row);
                identities.add(review.id);
                identities.add(review.product);
                yield* ctx.resources.create(ctx.rows, review.id, {
                    plan: input.id,
                    position: review.row,
                    product: review.product,
                    reference: matched.reference,
                    name: review.name,
                    sku: matched.stock.supplierSku,
                    category: review.category,
                    tracking: review.tracking,
                    unit: review.unit,
                    quantity: matched.stock.quantity,
                    state: 'pending',
                });
            }
        }
    );

/**
 * Persist one immutable reviewed plan and its normalized rows in the host's existing transaction.
 *
 * @param ctx - The captured module capabilities.
 * @param input - The stage request.
 * @returns The staged import plan.
 */
const stageImport = (ctx: ImportModuleContext, input: Input<typeof StageImport>) =>
    Effect.gen(
        /**
         * Source binding and product proposals are snapshots; all rows must match before any durable review exists.
         *
         * All normalized rows and the plan share the outer success receipt's transaction owner.
         */ function* () {
            const caller = yield* Caller;
            if (yield* ctx.resources.get(ctx.plans, input.id)) return yield* Effect.fail(refused('conflict'));
            const binding = yield* sourceBinding(ctx, input.source);
            const preparation = yield* prepareStockImport(input.source, input.references).pipe(
                Effect.provideService(StockImportSources, {
                    /** Reuse the exact validated authority snapshot, avoiding a second incoherent source load. */
                    load: () => Effect.succeed(binding.source),
                })
            );
            if (preparation.state !== 'reviewable' || preparation.rows.length !== input.reviews.length)
                return yield* Effect.fail(refused('invalid'));
            const planDigest = yield* canonicalJson({
                input,
                sourceDigest: binding.hash,
            }).pipe(Effect.flatMap(ctx.digest.digest));
            yield* stageRows(ctx, input, preparation.rows);
            const evidence = binding.source.evidence;
            const plan = yield* ctx.resources.create(ctx.plans, input.id, {
                source: input.source,
                evidence: evidence.id,
                artifact: evidence.artifact,
                reviewer: evidence.reviewer,
                basis: evidence.basis,
                reviewedAt: evidence.reviewedAt,
                validUntil: evidence.validUntil,
                actor: actorKey(caller),
                sourceDigest: binding.hash,
                planDigest,
                state: 'staged',
                total: input.reviews.length,
                applied: 0,
            });
            return yield* planOutput(ctx, plan);
        }
    );

/**
 * Compete with row confirmation through the plan CAS, not a second uncoordinated status store.
 *
 * @param ctx - The captured module capabilities.
 * @param input - The cancel request.
 * @returns The cancelled import plan.
 */
const cancelImport = (ctx: ImportModuleContext, input: Input<typeof CancelImport>) =>
    Effect.gen(
        /**
         * Compete with row confirmation through the plan CAS, not a second uncoordinated status store.
         *
         * A stale cancel must not hide a concurrently committed row; retain every earlier product and row revision.
         */ function* () {
            const plan = yield* ownedPlan(ctx, input.id, yield* Caller);
            if (plan.revision !== input.revision || plan.value.state !== 'staged')
                return yield* Effect.fail(refused('conflict'));
            return yield* planOutput(
                ctx,
                yield* ctx.resources.update(ctx.plans, input.id, input.revision, {
                    state: 'cancelled',
                })
            );
        }
    );

/**
 * Invoke the sole product writer and atomically confirm this row; never call a product driver directly.
 *
 * @param ctx - The captured module capabilities.
 * @param input - The apply request.
 * @returns The updated import plan.
 */
const applyImportRow = (ctx: ImportModuleContext, input: Input<typeof ApplyImportRow>) =>
    Effect.gen(
        /**
         * Plan CAS precedes product lock acquisition so cancel/apply use one lock order without partial progress.
         *
         * The nested public host joins this provider's fiber-local SQL savepoints, including success receipts.
         */ function* () {
            const caller = yield* Caller;
            const plan = yield* ownedPlan(ctx, input.id, caller);
            if (plan.value.state === 'cancelled') return yield* Effect.fail(refused('cancelled'));
            const row = yield* ctx.resources.get(ctx.rows, input.row);
            if (
                plan.revision !== input.revision ||
                !row ||
                row.value.plan !== input.id ||
                row.revision !== input.rowRevision ||
                row.value.state !== 'pending'
            )
                return yield* Effect.fail(refused('conflict'));
            const updated = yield* ctx.resources.update(ctx.plans, input.id, input.revision, {
                applied: plan.value.applied + 1,
                state: plan.value.applied + 1 === plan.value.total ? 'metadata-applied' : 'staged',
            });
            yield* validateImport(ctx, input.id, caller);
            yield* ctx.host.invoke(
                CreateProduct.name,
                {
                    id: row.value.product,
                    product: {
                        name: row.value.name,
                        sku: row.value.sku,
                        category: row.value.category,
                        tracking: row.value.tracking,
                        unit: row.value.unit,
                    },
                },
                { idempotencyKey: row.id }
            );
            yield* ctx.resources.update(ctx.rows, row.id, input.rowRevision, {
                state: 'metadata-applied',
            });
            return yield* planOutput(ctx, updated);
        }
    );

/**
 * Register the four import actions behind the replay-safe source reauthorization guard.
 *
 * @param ctx - The captured module capabilities.
 * @returns The guarded stage, get, cancel and apply bindings.
 */
const importBindings = (ctx: ImportModuleContext): Array<ActionBinding> => [
    bindImport(
        ctx,
        StageImport,
        implement(
            StageImport,
            /** Persist one immutable reviewed plan and its normalized rows in the host's existing transaction. */ (
                input
            ) => safeImport(stageImport(ctx, input))
        )
    ),
    bindImport(
        ctx,
        GetImport,
        implement(
            GetImport,
            /** Read private progress only through the replay-safe canonical ownership/source check. */ (input) =>
                safeImport(
                    Effect.gen(
                        /** Read plan and rows on the same provider transaction for a coherent revision. */ function* () {
                            return yield* planOutput(ctx, yield* ownedPlan(ctx, input.id, yield* Caller));
                        }
                    )
                )
        )
    ),
    bindImport(
        ctx,
        CancelImport,
        implement(
            CancelImport,
            /** Advance only the plan revision; committed row/product history is deliberately retained. */ (input) =>
                safeImport(cancelImport(ctx, input))
        )
    ),
    bindImport(
        ctx,
        ApplyImportRow,
        implement(
            ApplyImportRow,
            /** Invoke the sole product writer and atomically confirm this row; never call a product driver directly. */ (
                input
            ) => safeImport(applyImportRow(ctx, input))
        )
    ),
];

/** Compose an uninstalled import module on the SAME tenant Resources, durable Integrity and common host as products. */
export const stockImportModule = Effect.gen(
    /**
     * Capture provider capabilities only; each prepared invocation captures its own refreshed canonical authority.
     *
     * The captured host and Resources must share the durable provider owner; sharing a database name alone is
     * insufficient.
     */ function* () {
        const resources = yield* Resources;
        const tenant = { ...(yield* CurrentTenant) };
        const sources = yield* StockImportSources;
        const digest = yield* InputDigest;
        const flags = yield* Flags;
        const identity = yield* IdentityResolver;
        const authority = yield* Authorizer;
        const host = yield* ActionHost;
        const { plans, rows } = yield* importResources;
        const ctx: ImportModuleContext = {
            resources,
            tenant,
            sources,
            digest,
            flags,
            identity,
            authority,
            host,
            plans,
            rows,
        };
        return {
            manifest: {
                format: 1,
                id: 'inventory-import',
                version: '1.0.0',
                description: 'Reviewed private metadata imports; no stock or real-source acceptance.',
                flags: [inventoryFlag, stockImportFlag],
                flag: inventoryFlag.key,
                actions: importActions.map(
                    /** Retain the portable action registration list. */ (action) => action.name
                ),
            },
            actions: importBindings(ctx),
        };
    }
);
