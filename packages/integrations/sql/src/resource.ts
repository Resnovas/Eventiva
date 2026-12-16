/**
 * @file packages/integrations/sql/src/resource.ts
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

import { createHash } from 'node:crypto';
import { SqlClient } from '@effect/sql';
import { HookChangeFeed, HookOutbox, HookRecovery } from '@eventiva/contracts/hook';
import type { TenantId } from '@eventiva/contracts/ids';
import {
    canonicalDefinition,
    validateDefinition,
    validateEvolution,
    ResourceDefinition,
    ResourceFailure,
    ResourceMigrationPolicy,
    ResourceProviderIdentity,
    type Fields,
    type ResourceDriver,
    type ResourceMigrationEvidence,
    type ResourceMigrationPlan,
    type ResourceMigrationResult,
    type ResourceProvider,
    type ResourceRecord,
} from '@eventiva/contracts/resource';
import { CurrentTenant, JsonDocument, JsonDocumentText, UuidV7 } from '@eventiva/contracts/storage';
import { Context, Effect, Either, Option, Redacted, Schema } from 'effect';
import { hookContext } from './hook.ts';
import type { Dialect } from './migrations.ts';
import { transactionScope, type TransactionScope } from './transaction.ts';

/**
 * Construct a resource-domain failure with an explicit detail and a storage reason unless overridden.
 *
 * @param detail - The fixed, caller-safe explanation of the failure.
 * @param reason - The resource failure reason; defaults to `storage`.
 * @returns A ResourceFailure with that reason and detail.
 */
const fail = (detail: string, reason: ResourceFailure['reason'] = 'storage') => new ResourceFailure({ reason, detail });
/**
 * Keep underlying driver or codec errors redacted while exposing only a fixed resource-storage failure detail.
 *
 * @param cause - The driver or codec error to redact.
 * @returns A `storage` ResourceFailure whose cause is redacted.
 */
const sqlFailure = (cause: Error) =>
    new ResourceFailure({ reason: 'storage', detail: 'Resource SQL operation failed', cause: Redacted.make(cause) });
/**
 * Report a malformed composition input with a fixed detail, keeping the decoder diagnostics redacted.
 *
 * @param detail - The fixed, caller-safe name of the rejected input.
 * @returns A function from the decoder error to an `invalid-definition` ResourceFailure carrying it redacted.
 */
const invalidInput =
    (detail: string) =>
    /**
     * Wrap one decoder error as the redacted cause of the fixed-detail failure.
     *
     * @param cause - The decoder error to redact.
     * @returns An `invalid-definition` ResourceFailure with the fixed detail.
     */
    (cause: Error) =>
        new ResourceFailure({ reason: 'invalid-definition', detail, cause: Redacted.make(cause) });
/**
 * Refuse any ambient SQL transaction before migration or provider acquisition, including a different trusted root.
 *
 * Migrations and provider acquisition never inherit an ambient connection, even from a trusted root.
 *
 * @returns An effect that succeeds only when no SQL transaction is in scope.
 * @fails {ResourceFailure} With `denied` when any ambient SQL transaction is present.
 */
const checkTransaction = () =>
    Effect.gen(
        /**
         * Reject an inherited transaction instead of allowing Effect SQL to reuse a foreign connection.
         *
         * Even a trusted caller's ambient transaction would bypass this provider's acquisition boundary.
         */ function* () {
            const transaction = yield* Effect.serviceOption(SqlClient.TransactionConnection);
            if (Option.isNone(transaction)) return;
            return yield* fail(
                'Resource operation cannot inherit another provider or unowned SQL transaction',
                'denied'
            );
        }
    );
const definitionJson = Schema.parseJson(ResourceDefinition);
/**
 * Decode persisted definition JSON exactly; canonical agreement is checked separately by migration or binding.
 *
 * @param text - The stored definition JSON.
 * @returns The decoded resource definition.
 * @fails {ResourceFailure} With `storage` when the JSON or definition is malformed.
 */
const decodeDefinition = (text: string) =>
    Schema.decodeUnknown(definitionJson)(text, { onExcessProperty: 'error' }).pipe(Effect.mapError(sqlFailure));
const StoredSchemaRow = Schema.Struct({
    resource: ResourceDefinition.fields.id,
    version: ResourceDefinition.fields.version,
    definition: Schema.String,
    checksum: Schema.String.pipe(Schema.pattern(/^[a-f0-9]{64}$/)),
});
const StoredRow = Schema.Struct({
    id: UuidV7,
    revision: Schema.Number.pipe(Schema.int(), Schema.between(1, 2147483647)),
    schema_version: Schema.Number.pipe(Schema.int(), Schema.between(1, 2147483647)),
    payload: Schema.String,
});
/**
 * One stored resource record row as decoded from SQL, before its payload is parsed.
 */
type Row = typeof StoredRow.Type;
/**
 * Decode row identity, version pins and scalar payload shape; runtime retains resource-specific field validation.
 *
 * Vendor data stays private and is decoded, not asserted into a domain record by SqlClient's generic.
 *
 * @param input - The raw row returned by a record or revision query.
 * @returns The portable record with id, revision, schema version and scalar field values.
 * @fails {ResourceFailure} With `storage` when the row or payload is malformed.
 */
const decodeRow = (input: Row) =>
    Effect.gen(
        /**
         * Translate validated SQL metadata and JSON scalar fields into the portable record representation.
         *
         * Stored scalar shape is not the active resource codec; historical records keep their writing schema version.
         */ function* () {
            const row = yield* Schema.decodeUnknown(StoredRow)(input);
            const value = yield* Schema.decodeUnknown(
                Schema.parseJson(
                    Schema.Record({
                        key: Schema.String,
                        value: Schema.Union(Schema.String, Schema.JsonNumber, Schema.Boolean),
                    })
                )
            )(row.payload);
            return {
                id: row.id,
                revision: row.revision,
                schemaVersion: row.schema_version,
                value,
            } satisfies ResourceRecord<Fields>;
        }
    ).pipe(Effect.mapError(sqlFailure));

/**
 * Derive the deterministic, version-linked evidence for one checked definition.
 *
 * @param definition - The checked resource definition version.
 * @param last - The previous version of the same resource, or undefined for version 1.
 * @returns The additive migration evidence for this version.
 */
const migrationEvidence = (
    definition: ResourceDefinition,
    last: ResourceDefinition | undefined
): ResourceMigrationEvidence => ({
    id: `${definition.id}.v${definition.version}`,
    checksum: createHash('sha256').update(canonicalDefinition(definition)).digest('hex'),
    resource: definition.id,
    from: last?.version ?? 0,
    to: definition.version,
    dependencies: last ? [`${last.id}.v${last.version}`] : [],
    kind: 'additive',
    online: true,
    compatibleFrom: 1,
    compatibleThrough: definition.version,
});

/**
 * Pure preflight. Retained generations/restarts/staged changes are refused before client acquisition or DDL.
 *
 * @param history - Every resource definition version in order, each history starting at version 1.
 * @param policy - The migration admission policy, decoded with excess properties refused.
 * @returns A ready plan with checked history and per-version evidence, or `restart-required` with its reason.
 * @fails {ResourceFailure} With `unsafe-migration` when a history does not start at version 1, or `invalid-definition` when a definition or the policy is invalid.
 * @since 0.0.1
 * @example
 * const plan = yield* planResourceMigrations(history, { kind: 'additive', retainedGenerations: 0, restartRequired: false });
 */
export const planResourceMigrations = (
    history: ReadonlyArray<ResourceDefinition>,
    policy: ResourceMigrationPolicy
): Effect.Effect<ResourceMigrationPlan, ResourceFailure> =>
    Effect.gen(
        /**
         * Refuse unsafe online admission before deriving deterministic, version-linked migration evidence.
         *
         * Only contiguous additive histories may be advertised as ready; planning does not execute or admit a provider.
         */ function* () {
            const admission = yield* Schema.decodeUnknown(ResourceMigrationPolicy)(policy, {
                onExcessProperty: 'error',
            }).pipe(Effect.mapError(invalidInput('Invalid resource migration policy')));
            if (admission.retainedGenerations > 0)
                return { status: 'restart-required', reason: 'active-generations' } as const;
            if (admission.restartRequired) return { status: 'restart-required', reason: 'declared' } as const;
            if (admission.kind === 'staged') return { status: 'restart-required', reason: 'migration' } as const;
            const previous = new Map<string, ResourceDefinition>();
            const checked: Array<ResourceDefinition> = [];
            const migrations: Array<ResourceMigrationEvidence> = [];
            for (const input of history) {
                const definition = yield* validateDefinition(input);
                const last = previous.get(definition.id);
                if (last) {
                    const compatible = yield* Effect.either(validateEvolution(last, definition));
                    if (Either.isLeft(compatible)) return { status: 'restart-required', reason: 'migration' } as const;
                } else if (definition.version !== 1)
                    return yield* fail('Resource history must start at version 1', 'unsafe-migration');
                migrations.push(migrationEvidence(definition, last));
                checked.push(definition);
                previous.set(definition.id, definition);
            }
            return { status: 'ready', history: checked, migrations } as const;
        }
    );

/**
 * Bind the resource database to exactly one tenant under the migration lock.
 *
 * @param sql - The tenant SQL client.
 * @param dialect - The SQL engine, which selects the advisory lock.
 * @param tenant - The tenant the database is, or becomes, bound to.
 * @returns An effect that completes once the database is bound to the tenant.
 * @fails {ResourceFailure} With `denied` when the database belongs to another tenant.
 */
const bindTenant = (sql: SqlClient.SqlClient, dialect: Dialect, tenant: TenantId) =>
    Effect.gen(
        /** Fence tenant writes and record or confirm the singleton tenant binding. */ function* () {
            if (dialect === 'postgres') yield* sql`SELECT pg_advisory_xact_lock(4217002)`;
            yield* sql`CREATE TABLE IF NOT EXISTS resource_tenant (singleton integer PRIMARY KEY CHECK (singleton = 1), tenant text NOT NULL)`;
            yield* sql`INSERT INTO resource_tenant (singleton, tenant) VALUES (1, ${tenant}) ON CONFLICT (singleton) DO NOTHING`;
            yield* sql`UPDATE resource_tenant SET tenant = tenant WHERE singleton = 1`;
            const [binding] = yield* sql<{
                tenant: string;
            }>`SELECT tenant FROM resource_tenant WHERE singleton = 1`;
            if (binding?.tenant !== tenant)
                return yield* fail('A resource database belongs to exactly one tenant', 'denied');
        }
    );

/**
 * Create the schema, record and revision tables and their schema-version indexes when absent.
 *
 * @param sql - The tenant SQL client.
 * @returns An effect that completes once every resource table exists.
 */
const createTables = (sql: SqlClient.SqlClient) =>
    Effect.gen(
        /** Issue the idempotent resource DDL in dependency order. */ function* () {
            yield* sql`CREATE TABLE IF NOT EXISTS resource_schema (resource text NOT NULL, version integer NOT NULL, definition text NOT NULL, checksum text NOT NULL, PRIMARY KEY (resource, version))`;
            yield* sql`CREATE TABLE IF NOT EXISTS resource_record (resource text NOT NULL, id text NOT NULL, revision integer NOT NULL, schema_version integer NOT NULL, payload text NOT NULL, PRIMARY KEY (resource, id), FOREIGN KEY (resource, schema_version) REFERENCES resource_schema(resource, version))`;
            yield* sql`CREATE INDEX IF NOT EXISTS resource_record_schema ON resource_record(resource, schema_version)`;
            yield* sql`CREATE TABLE IF NOT EXISTS resource_revision (resource text NOT NULL, id text NOT NULL, revision integer NOT NULL, schema_version integer NOT NULL, payload text NOT NULL, PRIMARY KEY (resource, id, revision), FOREIGN KEY (resource, id) REFERENCES resource_record(resource, id), FOREIGN KEY (resource, schema_version) REFERENCES resource_schema(resource, version))`;
            yield* sql`CREATE INDEX IF NOT EXISTS resource_revision_schema ON resource_revision(resource, schema_version)`;
        }
    );

/**
 * Install PostgreSQL row and statement triggers that keep history immutable and records retained.
 *
 * @param sql - The tenant SQL client.
 * @returns An effect that completes once every trigger exists.
 */
const protectPostgresHistory = (sql: SqlClient.SqlClient) =>
    Effect.gen(
        /** Create the shared trigger function, then each missing row and TRUNCATE trigger. */ function* () {
            yield* sql.unsafe(
                `CREATE OR REPLACE FUNCTION resource_reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF TG_TABLE_NAME = 'resource_record' THEN RAISE EXCEPTION 'Resource records are retained'; END IF; IF TG_TABLE_NAME = 'resource_tenant' AND TG_OP = 'UPDATE' THEN IF OLD.tenant = NEW.tenant AND OLD.singleton = NEW.singleton THEN RETURN NEW; END IF; END IF; RAISE EXCEPTION 'Resource history is immutable'; END $$`
            );
            for (const table of ['resource_schema', 'resource_revision', 'resource_tenant']) {
                const exists =
                    yield* sql`SELECT 1 FROM pg_trigger WHERE tgname = ${table + '_immutable'} AND tgrelid = ${table}::regclass`;
                if (exists.length === 0)
                    yield* sql`CREATE TRIGGER ${sql(`${table}_immutable`)} BEFORE UPDATE OR DELETE ON ${sql(table)} FOR EACH ROW EXECUTE FUNCTION resource_reject_mutation()`;
            }
            const retained =
                yield* sql`SELECT 1 FROM pg_trigger WHERE tgname = 'resource_record_retained' AND tgrelid = 'resource_record'::regclass`;
            if (retained.length === 0)
                yield* sql`CREATE TRIGGER resource_record_retained BEFORE DELETE ON resource_record FOR EACH ROW EXECUTE FUNCTION resource_reject_mutation()`;
            for (const table of ['resource_schema', 'resource_revision', 'resource_tenant', 'resource_record']) {
                const truncate =
                    yield* sql`SELECT 1 FROM pg_trigger WHERE tgname = ${table + '_truncate'} AND tgrelid = ${table}::regclass`;
                if (truncate.length === 0)
                    yield* sql`CREATE TRIGGER ${sql(`${table}_truncate`)} BEFORE TRUNCATE ON ${sql(table)} FOR EACH STATEMENT EXECUTE FUNCTION resource_reject_mutation()`;
            }
        }
    );

/**
 * Install SQLite triggers that keep history immutable, the tenant binding fixed and records retained.
 *
 * @param sql - The tenant SQL client.
 * @returns An effect that completes once every trigger exists.
 */
const protectSqliteHistory = (sql: SqlClient.SqlClient) =>
    Effect.gen(
        /** Create each missing update and delete trigger. */ function* () {
            for (const table of ['resource_schema', 'resource_revision', 'resource_tenant']) {
                for (const operation of table === 'resource_tenant' ? ['DELETE'] : ['UPDATE', 'DELETE'])
                    yield* operation === 'UPDATE'
                        ? sql`CREATE TRIGGER IF NOT EXISTS ${sql(`${table}_immutable_update`)} BEFORE UPDATE ON ${sql(table)} BEGIN SELECT RAISE(ABORT, 'Resource history is immutable'); END`
                        : sql`CREATE TRIGGER IF NOT EXISTS ${sql(`${table}_immutable_delete`)} BEFORE DELETE ON ${sql(table)} BEGIN SELECT RAISE(ABORT, 'Resource history is immutable'); END`;
            }
            yield* sql`CREATE TRIGGER IF NOT EXISTS resource_tenant_immutable_update BEFORE UPDATE ON resource_tenant WHEN OLD.tenant <> NEW.tenant OR OLD.singleton <> NEW.singleton BEGIN SELECT RAISE(ABORT, 'Resource tenant binding is immutable'); END`;
            yield* sql`CREATE TRIGGER IF NOT EXISTS resource_record_retained BEFORE DELETE ON resource_record BEGIN SELECT RAISE(ABORT, 'Resource records are retained'); END`;
        }
    );

/**
 * Group the planned history by resource, re-validating every definition and its evolution.
 *
 * @param history - The planned history, in order.
 * @returns Each resource's checked versions in order.
 * @fails {ResourceFailure} With `unsafe-migration` when a history does not start at version 1, or the validation failure.
 */
const candidateVersions = (history: ReadonlyArray<ResourceDefinition>) =>
    Effect.gen(
        /** Rebuild each resource's contiguous version list from the planned history. */ function* () {
            const candidates = new Map<string, Array<ResourceDefinition>>();
            for (const input of history) {
                const definition = yield* validateDefinition(input);
                const versions = candidates.get(definition.id) ?? [];
                const previous = versions.at(-1);
                if (previous) yield* validateEvolution(previous, definition);
                else if (definition.version !== 1)
                    return yield* fail('Resource history must start at version 1', 'unsafe-migration');
                versions.push(definition);
                candidates.set(definition.id, versions);
            }
            return candidates;
        }
    );

/**
 * Find the planned evidence for one resource version.
 *
 * @param migrations - The planned migration evidence.
 * @param resource - The resource id.
 * @param version - The resource version.
 * @returns The matching evidence, or undefined when none was planned.
 */
const plannedEvidence = (migrations: ReadonlyArray<ResourceMigrationEvidence>, resource: string, version: number) =>
    migrations.find(
        /**
         * Match one planned migration evidence entry to the resource and version.
         *
         * @param migration - One planned migration evidence entry.
         * @returns Whether it is the evidence for this resource and version.
         */
        (migration) => migration.resource === resource && migration.to === version
    );

/**
 * Refuse any applied schema row that the candidate history removed or changed.
 *
 * @param applied - The immutable applied schema rows.
 * @param candidates - Each resource's checked candidate versions.
 * @param migrations - The independently recomputed migration evidence.
 * @returns An effect that completes when every applied row matches its candidate and evidence.
 * @fails {ResourceFailure} With `unsafe-migration` when applied history was removed or changed, or `storage` for a malformed stored definition.
 */
const verifyApplied = (
    applied: ReadonlyArray<typeof StoredSchemaRow.Type>,
    candidates: ReadonlyMap<string, ReadonlyArray<ResourceDefinition>>,
    migrations: ReadonlyArray<ResourceMigrationEvidence>
) =>
    Effect.gen(
        /** Match immutable applied rows to their independently recomputed migration evidence. */ function* () {
            for (const row of applied) {
                const candidate = candidates.get(row.resource)?.[row.version - 1];
                const previous = yield* decodeDefinition(row.definition);
                const evidence = plannedEvidence(migrations, row.resource, row.version);
                if (
                    !candidate ||
                    canonicalDefinition(previous) !== canonicalDefinition(candidate) ||
                    row.checksum !== evidence?.checksum
                )
                    return yield* fail('Applied resource history was removed or changed', 'unsafe-migration');
            }
        }
    );

/**
 * Insert every checked candidate version that is not already applied, with its planned checksum.
 *
 * @param sql - The tenant SQL client.
 * @param candidates - Each resource's checked candidate versions.
 * @param applied - The immutable applied schema rows, which are never rewritten.
 * @param migrations - The planned migration evidence.
 * @returns The evidence of the versions this call installed.
 * @fails {ResourceFailure} With `unsafe-migration` when planned evidence is missing, or `storage` when encoding fails.
 */
const installVersions = (
    sql: SqlClient.SqlClient,
    candidates: ReadonlyMap<string, ReadonlyArray<ResourceDefinition>>,
    applied: ReadonlyArray<typeof StoredSchemaRow.Type>,
    migrations: ReadonlyArray<ResourceMigrationEvidence>
) =>
    Effect.gen(
        /** Install only checked additive versions, never rewriting an applied one. */ function* () {
            const executed: Array<ResourceMigrationEvidence> = [];
            for (const definition of [...candidates.values()].flat()) {
                if (
                    applied.some(
                        /**
                         * Do not rewrite an already validated immutable schema version.
                         *
                         * @param row - One already applied schema row.
                         * @returns Whether that row is this definition's resource and version.
                         */
                        (row) => row.resource === definition.id && row.version === definition.version
                    )
                )
                    continue;
                const json = yield* Schema.encode(definitionJson)(definition).pipe(Effect.mapError(sqlFailure));
                const evidence = plannedEvidence(migrations, definition.id, definition.version);
                if (!evidence) return yield* fail('Missing planned resource migration evidence', 'unsafe-migration');
                yield* sql`INSERT INTO resource_schema (resource, version, definition, checksum) VALUES (${definition.id}, ${definition.version}, ${json}, ${evidence.checksum})`;
                executed.push(evidence);
            }
            return executed;
        }
    );

/**
 * Privileged forward-only gate re-plans rather than trusting a caller-forged plan. Kernel must fence leases first.
 *
 * @param dialect - The SQL engine of the tenant client.
 * @param tenant - The tenant the resource database is, or becomes, bound to.
 * @param history - Every resource definition version in order; applied versions must be unchanged.
 * @param policy - The migration admission policy, re-checked here rather than trusting a prior plan.
 * @returns The applied migration evidence, or the `restart-required` plan when online admission is refused.
 * @fails {ResourceFailure} With `invalid-definition` for a malformed definition or policy, `denied` inside an ambient transaction or for a database bound to another tenant, `unsafe-migration` when applied history was changed or removed, or `storage` when SQL fails.
 * @since 0.0.1
 * @example
 * const result = yield* migrateResources('postgres', tenant, history, policy);
 */
export const migrateResources = (
    dialect: Dialect,
    tenant: TenantId,
    history: ReadonlyArray<ResourceDefinition>,
    policy: ResourceMigrationPolicy
): Effect.Effect<ResourceMigrationResult, ResourceFailure, SqlClient.SqlClient> =>
    Effect.gen(
        /**
         * Recompute admission before touching SQL, then apply tenant-bound history under one transaction.
         *
         * Caller-supplied history cannot bypass preflight or borrow an existing transaction's migration authority.
         */ function* () {
            const plan = yield* planResourceMigrations(history, policy);
            if (plan.status === 'restart-required') return plan;
            yield* checkTransaction();
            const sql = yield* SqlClient.SqlClient;
            return yield* sql.withTransaction(
                Effect.gen(
                    /**
                     * Fence tenant writes, preserve immutable schema history and install only checked additive
                     * versions.
                     *
                     * Both dialects enforce history immutability and record retention even against accidental
                     * privileged writes; PostgreSQL row triggers skip TRUNCATE, so statement triggers refuse it.
                     */ function* () {
                        yield* bindTenant(sql, dialect, tenant);
                        yield* createTables(sql);
                        yield* dialect === 'postgres' ? protectPostgresHistory(sql) : protectSqliteHistory(sql);
                        const applied = yield* Schema.decodeUnknown(Schema.Array(StoredSchemaRow))(
                            yield* sql`SELECT resource, version, definition, checksum FROM resource_schema ORDER BY resource, version`
                        ).pipe(Effect.mapError(sqlFailure));
                        const candidates = yield* candidateVersions(plan.history);
                        yield* verifyApplied(applied, candidates, plan.migrations);
                        const migrations = yield* installVersions(sql, candidates, applied, plan.migrations);
                        return { status: 'applied', migrations } as const;
                    }
                )
            );
        }
    ).pipe(
        Effect.catchTag(
            'SqlError',
            /**
             * Redact database details without changing explicit migration/admission failures.
             *
             * @param cause - The SQL error, kept only in redacted form.
             * @returns A failure carrying the redacted SQL error as a `storage` ResourceFailure.
             */
            (cause) => Effect.fail(sqlFailure(cause))
        )
    );

/**
 * Redact database details behind the fixed resource-storage failure.
 *
 * @param cause - The SQL error, kept only in redacted form.
 * @returns A failure carrying the redacted SQL error as a `storage` ResourceFailure.
 */
const redactSql = (cause: Error) => Effect.fail(sqlFailure(cause));

/** The captured client, dialect and owner check every driver operation shares. */
interface DriverScope {
    /** The tenant SQL client. */
    readonly sql: SqlClient.SqlClient;
    /** The SQL engine, which selects JSON comparison and write fencing. */
    readonly dialect: Dialect;
    /** Rejects any ambient transaction that is not the provider's private owner. */
    readonly checkOwner: Effect.Effect<void, ResourceFailure>;
}

/**
 * Read a record from the captured database, rejecting foreign ambient transactions and preserving schema pins.
 *
 * @param scope - The captured client and owner check.
 * @param resource - The resource id.
 * @param id - The identifier of the stored record to load.
 * @returns The record, or undefined when it does not exist.
 * @fails {ResourceFailure} With `denied` under a foreign transaction, or `storage` when SQL or decoding fails.
 */
const getRecord = (scope: DriverScope, resource: string, id: string) =>
    Effect.gen(
        /** Check transaction provenance before loading and decoding an optional stored row. */ function* () {
            yield* scope.checkOwner;
            const [row] =
                yield* scope.sql<Row>`SELECT id, revision, schema_version, payload FROM resource_record WHERE resource = ${resource} AND id = ${id}`;
            return row ? yield* decodeRow(row) : undefined;
        }
    ).pipe(Effect.catchTag('SqlError', redactSql));

/**
 * Build the dialect-specific scalar JSON equality predicate for an optional single-field filter.
 *
 * Identifiers and JSON paths come only from validated declarations, values remain bound parameters.
 *
 * @param scope - The captured client and dialect.
 * @param where - The validated equality filter, or undefined for every record.
 * @returns The SQL predicate fragment, with the compared value bound as a parameter.
 */
const equalityPredicate = (scope: DriverScope, where: Parameters<ResourceDriver['query']>[1]['where']) => {
    const { sql, dialect } = scope;
    if (!where) return sql.literal('1 = 1');
    const key = String(where.field);
    const path = '$.' + key;
    if (dialect === 'postgres') return sql`${sql`payload::jsonb ->> ${key}`} = ${String(where.equals)}`;
    const value = typeof where.equals === 'boolean' ? Number(where.equals) : where.equals;
    return sql`${sql`json_extract(payload, ${path})`} = ${value}`;
};

/**
 * Run the runtime-validated keyset query with bound values and dialect-specific scalar JSON equality.
 *
 * @param scope - The captured client, dialect and owner check.
 * @param resource - The validated resource definition being queried.
 * @param query - The validated keyset query: optional single-field equality, `after` cursor and limit.
 * @returns Up to `limit` records after the cursor in id order.
 * @fails {ResourceFailure} With `denied` under a foreign transaction, or `storage` when SQL or decoding fails.
 */
const queryRecords = (
    scope: DriverScope,
    resource: ResourceDefinition,
    query: Parameters<ResourceDriver['query']>[1]
) =>
    Effect.gen(
        /** Preserve transaction ownership and normalize only dialect-specific comparison representations. */ function* () {
            yield* scope.checkOwner;
            const predicate = equalityPredicate(scope, query.where);
            const rows =
                yield* scope.sql<Row>`SELECT id, revision, schema_version, payload FROM resource_record WHERE resource = ${resource.id} AND id > ${query.after ?? ''} AND ${predicate} ORDER BY id LIMIT ${query.limit}`;
            return yield* Effect.forEach(rows, decodeRow);
        }
    ).pipe(Effect.catchTag('SqlError', redactSql));

/**
 * Perform an optimistic write and append its revision; callers must supply the atomic storage transaction. Zero means create.
 *
 * @param scope - The captured client, dialect and owner check.
 * @param resource - The active resource definition the write is validated against.
 * @param write - The id, expected revision and payload of the write.
 * @param write.id - The identifier of the record to create or update.
 * @param write.revision - The expected current revision, or zero to create the record.
 * @param write.value - The record payload, decoded as JSON before it is stored.
 * @returns The record as written, with its new revision.
 * @fails {ResourceFailure} With `conflict` when the record exists on create or the revision changed, `schema-mismatch` when a migration changed the active definition, `denied` under a foreign transaction, or `storage` when SQL or encoding fails.
 */
const writeRecord = (
    scope: DriverScope,
    resource: ResourceDefinition,
    write: { readonly id: string; readonly revision: number; readonly value: Parameters<ResourceDriver['write']>[3] }
) =>
    Effect.gen(
        /**
         * Fence migrations and recheck the active schema before updating the record and immutable revision history.
         *
         * Migration takes an exclusive tenant lock. PG writes share it; SQLite serializes writes.
         */ function* () {
            const { sql } = scope;
            const { id, revision, value } = write;
            yield* scope.checkOwner;
            if (scope.dialect === 'postgres')
                yield* sql`SELECT singleton FROM resource_tenant WHERE singleton = 1 FOR SHARE`;
            else yield* sql`UPDATE resource_tenant SET tenant = tenant WHERE singleton = 1`;
            const [schema] = yield* sql<{
                readonly definition: string;
            }>`SELECT definition FROM resource_schema WHERE resource = ${resource.id} ORDER BY version DESC LIMIT 1`;
            if (
                !schema ||
                canonicalDefinition(yield* decodeDefinition(schema.definition)) !== canonicalDefinition(resource)
            )
                return yield* fail(
                    'Migration changed the active resource; recompose before writing',
                    'schema-mismatch'
                );
            const json = yield* Schema.decodeUnknown(JsonDocument)(value).pipe(Effect.mapError(sqlFailure));
            const payload = yield* Schema.encode(JsonDocumentText)(json).pipe(Effect.mapError(sqlFailure));
            const rows =
                revision === 0
                    ? yield* sql<Row>`INSERT INTO resource_record (resource, id, revision, schema_version, payload) VALUES (${resource.id}, ${id}, 1, ${resource.version}, ${payload}) ON CONFLICT (resource, id) DO NOTHING RETURNING id, revision, schema_version, payload`
                    : yield* sql<Row>`UPDATE resource_record SET revision = revision + 1, schema_version = ${resource.version}, payload = ${payload} WHERE resource = ${resource.id} AND id = ${id} AND revision = ${revision} RETURNING id, revision, schema_version, payload`;
            const row = rows[0];
            if (!row) return yield* fail('Record exists or revision changed', 'conflict');
            yield* sql`INSERT INTO resource_revision (resource, id, revision, schema_version, payload) VALUES (${resource.id}, ${id}, ${row.revision}, ${resource.version}, ${payload})`;
            return yield* decodeRow(row);
        }
    ).pipe(Effect.catchTag('SqlError', redactSql));

/**
 * Read all immutable revisions in ascending order, retaining each version's original schema pin.
 *
 * @param scope - The captured client and owner check.
 * @param resource - The resource id.
 * @param id - The identifier of the record whose revisions are read.
 * @returns Every stored revision of the record in ascending revision order.
 * @fails {ResourceFailure} With `denied` under a foreign transaction, or `storage` when SQL or decoding fails.
 */
const recordHistory = (scope: DriverScope, resource: string, id: string) =>
    Effect.gen(
        /** Verify transaction provenance before decoding the ordered stored revision sequence. */ function* () {
            yield* scope.checkOwner;
            const rows =
                yield* scope.sql<Row>`SELECT id, revision, schema_version, payload FROM resource_revision WHERE resource = ${resource} AND id = ${id} ORDER BY revision`;
            return yield* Effect.forEach(rows, decodeRow);
        }
    ).pipe(Effect.catchTag('SqlError', redactSql));

/**
 * Expose the captured client as a resource driver whose every operation rechecks transaction ownership.
 *
 * @param scope - The captured client, dialect and owner check.
 * @returns The driver whose get, query, write and history operations share the captured client.
 */
const resourceDriver = (scope: DriverScope): ResourceDriver => ({
    /**
     * Read a record from the captured database, rejecting foreign ambient transactions and preserving schema pins.
     *
     * @param resource - The resource id.
     * @param id - The record id.
     * @returns The record, or undefined when it does not exist.
     * @fails {ResourceFailure} With `denied` under a foreign transaction, or `storage` when SQL or decoding fails.
     */
    get: (resource, id) => getRecord(scope, resource, id),
    /**
     * Run the runtime-validated keyset query with bound values and dialect-specific scalar JSON equality.
     *
     * @param resource - The validated resource definition being queried.
     * @param query - The validated keyset query: optional single-field equality, `after` cursor and limit.
     * @returns Up to `limit` records after the cursor in id order.
     * @fails {ResourceFailure} With `denied` under a foreign transaction, or `storage` when SQL or decoding fails.
     */
    query: (resource, query) => queryRecords(scope, resource, query),
    /**
     * Perform an optimistic write and append its revision; callers must supply the atomic storage transaction. Zero means create.
     *
     * @param resource - The active resource definition the write is validated against.
     * @param id - The record id.
     * @param revision - The expected current revision, or zero to create the record.
     * @param value - The record payload, decoded as JSON before it is stored.
     * @returns The record as written, with its new revision.
     * @fails {ResourceFailure} With `conflict` when the record exists on create or the revision changed, `schema-mismatch` when a migration changed the active definition, `denied` under a foreign transaction, or `storage` when SQL or encoding fails.
     */
    write: (resource, id, revision, value) => writeRecord(scope, resource, { id, revision, value }),
    /**
     * Read all immutable revisions in ascending order, retaining each version's original schema pin.
     *
     * @param resource - The resource id.
     * @param id - The record id.
     * @returns Every stored revision of the record in ascending revision order.
     * @fails {ResourceFailure} With `denied` under a foreign transaction, or `storage` when SQL or decoding fails.
     */
    history: (resource, id) => recordHistory(scope, resource, id),
});

/**
 * Accept only definitions that equal their resource's highest applied version.
 *
 * @param definitions - The declared active definitions.
 * @param active - The highest applied schema row of each resource.
 * @returns The checked definitions, in declaration order.
 * @fails {ResourceFailure} With `schema-mismatch` when a definition is not the applied active version, `invalid-definition` for a malformed definition, or `storage` for a malformed stored definition.
 */
const checkActiveDefinitions = (
    definitions: ReadonlyArray<ResourceDefinition>,
    active: ReadonlyArray<typeof StoredSchemaRow.Type>
) =>
    Effect.gen(
        /**
         * Compare each declaration canonically with its resource's applied active schema.
         *
         * Binding accepts only the applied active schema; a merely compatible or forged declaration is insufficient.
         */ function* () {
            const checked: Array<ResourceDefinition> = [];
            for (const input of definitions) {
                const definition = yield* validateDefinition(input);
                const applied = active.find(
                    /**
                     * Locate this resource's highest applied version for canonical comparison.
                     *
                     * @param row - One active applied schema row.
                     * @returns Whether that row belongs to this definition's resource.
                     */
                    (row) => row.resource === definition.id
                );
                if (
                    !applied ||
                    canonicalDefinition(yield* decodeDefinition(applied.definition)) !== canonicalDefinition(definition)
                )
                    return yield* fail('Resource declaration is not the applied active version', 'schema-mismatch');
                checked.push(definition);
            }
            return checked;
        }
    );

/** What a provider binds: its engine, tenant, identity and declared active definitions. */
interface ProviderRequest {
    /** The SQL engine of the tenant client. */
    readonly dialect: Dialect;
    /** The tenant the resource database must already be bound to. */
    readonly tenant: TenantId;
    /** The provider identity, decoded with excess properties refused. */
    readonly identity: ResourceProviderIdentity;
    /** The active resource definitions; each must equal its highest applied version. */
    readonly definitions: ReadonlyArray<ResourceDefinition>;
}

/**
 * Bind checked active definitions and provider identity to a tenant database and its private transaction owner.
 *
 * @param request - The engine, tenant, identity and active definitions to bind.
 * @param owner - The private transaction scope whose storage the provider exposes.
 * @returns The resource provider with checked definitions, the owner's storage and a SQL driver.
 * @fails {ResourceFailure} With `invalid-definition` for a malformed identity or definition, `denied` inside an ambient transaction or for another tenant's database, `schema-mismatch` when a definition is not the applied active version, or `storage` when SQL or decoding fails.
 */
const bindResourceProvider = (request: ProviderRequest, owner: TransactionScope) =>
    Effect.gen(
        /** Validate provider identity and applied schema agreement before exposing a captured SQL driver. */ function* () {
            const { dialect, tenant } = request;
            const providerIdentity = yield* Schema.decodeUnknown(ResourceProviderIdentity)(request.identity, {
                onExcessProperty: 'error',
            }).pipe(Effect.mapError(invalidInput('Invalid resource provider identity')));
            yield* checkTransaction();
            const sql = yield* SqlClient.SqlClient;
            const checkOwner = owner.check.pipe(
                Effect.mapError(
                    /**
                     * Translate a foreign-root connection into a denied resource operation without exposing its details.
                     *
                     * @returns A `denied` ResourceFailure.
                     */
                    () => fail('Resource operation cannot inherit an unowned SQL transaction', 'denied')
                )
            );
            const [binding] = yield* sql<{ tenant: string }>`SELECT tenant FROM resource_tenant WHERE singleton = 1`;
            if (binding?.tenant !== tenant) return yield* fail('Resource provider tenant binding mismatch', 'denied');
            const active = yield* Schema.decodeUnknown(Schema.Array(StoredSchemaRow))(
                yield* sql`SELECT resource, version, definition, checksum FROM resource_schema WHERE (resource, version) IN (SELECT resource, MAX(version) FROM resource_schema GROUP BY resource)`
            ).pipe(Effect.mapError(sqlFailure));
            const checked = yield* checkActiveDefinitions(request.definitions, active);
            return {
                identity: providerIdentity,
                tenant,
                definitions: checked,
                storage: owner.storage,
                driver: resourceDriver({ sql, dialect, checkOwner }),
            } satisfies ResourceProvider;
        }
    ).pipe(
        Effect.catchTag(
            'SqlError',
            /**
             * Do not expose provider-acquisition SQL details in the public error representation.
             *
             * @param cause - The SQL error, kept only in redacted form.
             * @returns A failure carrying the redacted SQL error as a `storage` ResourceFailure.
             */
            (cause) => Effect.fail(sqlFailure(cause))
        )
    );

/**
 * Captures one scoped client and private transaction root. Runtime owns policy orchestration.
 *
 * @param dialect - The SQL engine of the tenant client.
 * @param tenant - The tenant the resource database must already be bound to.
 * @param identity - The provider identity, decoded with excess properties refused.
 * @param definitions - The active resource definitions; each must equal its highest applied version.
 * @returns The resource provider bound to a fresh private transaction root.
 * @fails {ResourceFailure} With `invalid-definition`, `denied`, `schema-mismatch` or `storage` when binding fails.
 * @fails {StorageFailure} When the paired storage layer cannot be built.
 * @since 0.0.1
 * @example
 * const provider = yield* resourceProvider('postgres', tenant, identity, definitions);
 */
export const resourceProvider = (
    dialect: Dialect,
    tenant: TenantId,
    identity: ResourceProviderIdentity,
    definitions: ReadonlyArray<ResourceDefinition>
) =>
    Effect.gen(
        /**
         * Acquire a private transaction root, then bind only this tenant's applied active resource definitions.
         *
         * Definitions must be bound to the newly acquired owner; a shared client alone is not transaction authority.
         */ function* () {
            const owner = yield* transactionScope(dialect, 'resource-provider-boundary');
            return yield* bindResourceProvider({ dialect, tenant, identity, definitions }, owner);
        }
    );

/**
 * Trusted composition: resources, durable Integrity and hook staging use ONE Storage transaction owner.
 * This grants no release/sink authority and executes no observer in the originating transaction.
 *
 * @param dialect - The SQL engine of the tenant client.
 * @param tenant - The tenant, which must equal the authenticated CurrentTenant and the database binding.
 * @param identity - The provider identity, decoded with excess properties refused.
 * @param definitions - The active resource definitions; each must equal its highest applied version.
 * @returns The resource provider plus the hook outbox, change feed and recovery sharing its transaction owner.
 * @fails {ResourceFailure} With `invalid-definition` for a malformed identity or definition, `denied` for a tenant mismatch, or `schema-mismatch` or `storage` when binding fails.
 * @fails {StorageFailure} When the paired storage layer cannot be built.
 * @fails {HookOutboxFailure} With `transaction-required` when the owner's client is not the ambient SQL client.
 * @since 0.0.1
 * @example
 * const provider = yield* resourceHookProvider('postgres', tenant, identity, definitions);
 */
export const resourceHookProvider = (
    dialect: Dialect,
    tenant: TenantId,
    identity: ResourceProviderIdentity,
    definitions: ReadonlyArray<ResourceDefinition>
) =>
    Effect.gen(
        /**
         * Compose resource and hook capabilities only after checking their shared authenticated tenant.
         *
         * Resource writes and hook staging must share both the tenant and the exact transaction owner, not just a SQL
         * client.
         */ function* () {
            if ((yield* CurrentTenant).id !== tenant)
                return yield* fail('Hook resource tenant binding mismatch', 'denied');
            const owner = yield* transactionScope(dialect, 'resource-provider-boundary');
            const provider = yield* bindResourceProvider({ dialect, tenant, identity, definitions }, owner);
            const context = yield* hookContext(dialect, owner);
            return {
                ...provider,
                outbox: Context.get(context, HookOutbox),
                feed: Context.get(context, HookChangeFeed),
                recovery: Context.get(context, HookRecovery),
            };
        }
    );
