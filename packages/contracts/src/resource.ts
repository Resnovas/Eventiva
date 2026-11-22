/**
 * @file packages/contracts/src/resource.ts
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

import { type Cause, Context, Data, Effect, Redacted, Schema } from 'effect';
import { EpochMillis, ExactDecimal, UuidV7, type CurrentTenant, type JsonValue, type Storage } from './storage.ts';
import type { Caller } from './caller.ts';
import type { TenantId } from './ids.ts';

const Name = Schema.String.pipe(
    Schema.pattern(/^[a-z][a-zA-Z0-9_]{0,62}$/),
    Schema.filter(
        /**
         * Exclude special prototype-related property names from the portable field namespace.
         *
         * @param s - Candidate field identifier already matching the ASCII identifier pattern.
         * @returns `true` when `s` is neither `'constructor'` nor `'prototype'`.
         */
        (s) => s !== 'constructor' && s !== 'prototype'
    )
);
const Namespace = Schema.String.pipe(Schema.pattern(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/));
/**
 * Schema for a strict `major.minor.patch` module semantic version pinned onto resource providers and field owners.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ResourceModuleVersion } from '@eventiva/contracts/resource';
 * const version = Schema.decodeUnknownSync(ResourceModuleVersion)('1.0.0');
 */
export const ResourceModuleVersion = Schema.String.pipe(
    Schema.pattern(/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/)
);
/**
 * Schema identifying one concrete resource provider bundle by module, instance, and semantic version.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ResourceProviderIdentity } from '@eventiva/contracts/resource';
 * const id = Schema.decodeUnknownSync(ResourceProviderIdentity)({ key: { module: 'sql', instance: 'default' }, version: '1.0.0' });
 */
export const ResourceProviderIdentity = Schema.Struct({
    key: Schema.Struct({ module: Namespace, instance: Namespace }),
    version: ResourceModuleVersion,
}).annotations({ parseOptions: { onExcessProperty: 'error' } });
/**
 * Decoded provider identity binding a `(module, instance)` key to its `ResourceModuleVersion`.
 *
 * @since 0.0.1
 * @example
 * import type { ResourceProviderIdentity } from '@eventiva/contracts/resource';
 * const moduleOf = (identity: ResourceProviderIdentity) => identity.key.module;
 */
export type ResourceProviderIdentity = typeof ResourceProviderIdentity.Type;
/**
 * Schema for one portable scalar resource field descriptor specifying its wire type and whether it is optional.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { Field } from '@eventiva/contracts/resource';
 * const field = Schema.decodeUnknownSync(Field)({ type: 'text', optional: false });
 */
export const Field = Schema.Struct({
    type: Schema.Literal('text', 'integer', 'boolean', 'decimal', 'uuid', 'timestamp'),
    optional: Schema.Boolean,
}).annotations({ parseOptions: { onExcessProperty: 'error' } });
/**
 * Portable scalar field descriptor (`type` and `optional` flag) used in resource definitions.
 *
 * @since 0.0.1
 * @example
 * import type { Field } from '@eventiva/contracts/resource';
 * const field: Field = { type: 'uuid', optional: true };
 */
export type Field = typeof Field.Type;
/**
 * Schema for a strict record mapping validated portable field names to `Field` descriptors.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { Fields } from '@eventiva/contracts/resource';
 * const fields = Schema.decodeUnknownSync(Fields)({ title: { type: 'text', optional: false } });
 */
export const Fields = Schema.Record({ key: Name, value: Field }).annotations({
    parseOptions: { onExcessProperty: 'error' },
});
/**
 * Portable map of resource field names to `Field` descriptors.
 *
 * @since 0.0.1
 * @example
 * import type { Fields } from '@eventiva/contracts/resource';
 * const fields: Fields = { active: { type: 'boolean', optional: false } };
 */
export type Fields = typeof Fields.Type;

/**
 * Schema for a versioned portable resource declaration containing data only, never SQL, codecs, or connection configuration.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ResourceDefinition } from '@eventiva/contracts/resource';
 * const decodeDef = Schema.decodeUnknownSync(ResourceDefinition);
 */
export const ResourceDefinition = Schema.Struct({
    apiVersion: Schema.Literal(1),
    id: Namespace,
    owner: Namespace,
    moduleVersion: ResourceModuleVersion,
    version: Schema.Number.pipe(Schema.int(), Schema.between(1, 2147483647)),
    fields: Fields,
    owners: Schema.Record({ key: Name, value: Schema.Struct({ module: Namespace, version: ResourceModuleVersion }) }),
}).annotations({ parseOptions: { onExcessProperty: 'error' } });
/**
 * Decoded portable resource schema definition including per-field contributor ownership pins.
 *
 * @since 0.0.1
 * @example
 * import type { ResourceDefinition } from '@eventiva/contracts/resource';
 * const versionOf = (def: ResourceDefinition) => def.version;
 */
export type ResourceDefinition = typeof ResourceDefinition.Type;
/**
 * Portable resource declaration retaining literal field types so required keys and primitive types remain correlated at compile time.
 *
 * @since 0.0.1
 * @template F - Narrow literal `Fields` map declared on this resource.
 * @example
 * import type { Resource } from '@eventiva/contracts/resource';
 * type Named = Resource<{ readonly name: { readonly type: 'text'; readonly optional: false } }>;
 */
export interface Resource<F extends Fields = Fields> extends ResourceDefinition {
    readonly fields: F;
}
/**
 * Map a portable scalar `Field` descriptor onto its corresponding TypeScript primitive type.
 *
 * @template T - Concrete `Field` descriptor whose `type` literal selects the value type.
 */
type FieldValue<T extends Field> = {
    text: string;
    integer: number;
    boolean: boolean;
    decimal: string;
    uuid: string;
    timestamp: number;
}[T['type']];
/**
 * Typed record payload derived from a resource's `Fields` map, splitting required (`optional: false`) and optional (`optional: true`) properties.
 *
 * @since 0.0.1
 * @template F - Narrow literal `Fields` map describing the resource's schema.
 * @example
 * import type { ResourceValue } from '@eventiva/contracts/resource';
 * type Row = ResourceValue<{ readonly title: { readonly type: 'text'; readonly optional: false } }>;
 */
export type ResourceValue<F extends Fields> = {
    readonly [K in keyof F as F[K]['optional'] extends false ? K : never]: FieldValue<F[K]>;
} & {
    readonly [K in keyof F as F[K]['optional'] extends false ? never : K]?: FieldValue<F[K]>;
};
/**
 * Persisted resource revision pairing its record UUID, optimistic revision, writing schema version, and typed value without silently coercing historical shapes.
 *
 * @since 0.0.1
 * @template F - Narrow literal `Fields` map typing `value`.
 * @example
 * import type { ResourceRecord, Fields } from '@eventiva/contracts/resource';
 * const revOf = (record: ResourceRecord<Fields>) => record.revision;
 */
export interface ResourceRecord<F extends Fields> {
    readonly id: string;
    readonly revision: number;
    readonly schemaVersion: number;
    readonly value: ResourceValue<F>;
}
/**
 * Typed equality query and exclusive cursor pagination request over a resource's declared fields (at most 100 rows per page).
 *
 * @since 0.0.1
 * @template F - Narrow literal `Fields` map constraining `where.field` and `where.equals`.
 * @example
 * import type { ResourceQuery, Fields } from '@eventiva/contracts/resource';
 * const page: ResourceQuery<Fields> = { limit: 50 };
 */
export type ResourceQuery<F extends Fields> = {
    readonly where?: {
        [K in Extract<keyof F, string>]: { readonly field: K; readonly equals: FieldValue<F[K]> };
    }[Extract<keyof F, string>];
    /** Exclusive record-id cursor; results are sorted by id, at most 100 per page. */
    readonly after?: string;
    readonly limit: number;
};
/** Bounded resource failure category with a safe detail and optional redacted internal cause; public consumers must not unwrap it. */
interface ResourceFailureFields {
    readonly reason:
        | 'invalid-definition'
        | 'invalid-value'
        | 'unsafe-migration'
        | 'schema-mismatch'
        | 'denied'
        | 'conflict'
        | 'storage';
    readonly detail: string;
    readonly cause?: Redacted.Redacted<Error>;
}
/** Construct an exact yieldable resource failure without exposing the vendor's open error generic. */
const resourceFailureBase: new (
    fields: ResourceFailureFields
) => Cause.YieldableError & ResourceFailureFields & { readonly _tag: 'ResourceFailure' } = Data.TaggedError(
    'ResourceFailure'
)<ResourceFailureFields>;
/**
 * Bounded resource failure rejecting invalid values, unsafe schema evolution, policy denials, conflicts, or storage errors rather than returning partial success.
 *
 * @since 0.0.1
 * @example
 * import { ResourceFailure } from '@eventiva/contracts/resource';
 * const conflict = new ResourceFailure({ reason: 'conflict', detail: 'Revision mismatch' });
 */
export class ResourceFailure extends resourceFailureBase {}
/**
 * Effect service environment required by every `Resources` operation (`CurrentTenant | Caller`).
 *
 * @since 0.0.1
 * @example
 * import type { ResourceScope } from '@eventiva/contracts/resource';
 * type ScopeEnv = ResourceScope;
 */
export type ResourceScope = CurrentTenant | Caller;
/**
 * Closed union of resource operations authorized by runtime policy (`read`, `write`, `history`, or `transaction`).
 *
 * @since 0.0.1
 * @example
 * import type { ResourceOperation } from '@eventiva/contracts/resource';
 * const op: ResourceOperation = 'write';
 */
export type ResourceOperation = 'read' | 'write' | 'history' | 'transaction';

/**
 * Structurally implementable privileged persistence driver port; runtime owns authorization policy while adapters own tenant-bound storage.
 *
 * @since 0.0.1
 * @example
 * import type { ResourceDriver } from '@eventiva/contracts/resource';
 * const readRow = (driver: ResourceDriver, id: string) => driver.get('crm.party', id);
 */
export interface ResourceDriver {
    /** Read a tenant-bound current record by resource identity; adapters do not replace runtime authorization. */
    readonly get: (resource: string, id: string) => Effect.Effect<ResourceRecord<Fields> | undefined, ResourceFailure>;
    /** Evaluate a bounded equality query against the active declaration, ordered by record id after an exclusive cursor. */
    readonly query: (
        resource: ResourceDefinition,
        query: ResourceQuery<Fields>
    ) => Effect.Effect<ReadonlyArray<ResourceRecord<Fields>>, ResourceFailure>;
    /** Create with expected revision zero or compare-and-set an existing revision, appending immutable history in the owned transaction. */
    readonly write: (
        resource: ResourceDefinition,
        id: string,
        revision: number,
        value: ResourceValue<Fields>
    ) => Effect.Effect<ResourceRecord<Fields>, ResourceFailure>;
    /** Return retained revisions with their original schema versions and values, not current-schema projections. */
    readonly history: (
        resource: string,
        id: string
    ) => Effect.Effect<ReadonlyArray<ResourceRecord<Fields>>, ResourceFailure>;
}
/**
 * Trusted composition bundle binding a named `ResourceProviderIdentity`, admitted definitions, driver, and transaction owner to one authenticated tenant.
 *
 * @since 0.0.1
 * @example
 * import type { ResourceProvider } from '@eventiva/contracts/resource';
 * const tenantOf = (provider: ResourceProvider) => provider.tenant;
 */
export interface ResourceProvider {
    readonly identity: ResourceProviderIdentity;
    readonly tenant: TenantId;
    readonly definitions: ReadonlyArray<ResourceDefinition>;
    readonly storage: Storage['Type'];
    readonly driver: ResourceDriver;
}
/**
 * Additive resource migration evidence reconstructed from immutable applied declarations and checksums, not authority to execute arbitrary SQL.
 *
 * @since 0.0.1
 * @example
 * import type { ResourceMigrationEvidence } from '@eventiva/contracts/resource';
 * const checksumOf = (evidence: ResourceMigrationEvidence) => evidence.checksum;
 */
export interface ResourceMigrationEvidence {
    readonly id: string;
    readonly checksum: string;
    readonly resource: string;
    readonly from: number;
    readonly to: number;
    readonly dependencies: ReadonlyArray<string>;
    readonly kind: 'additive';
    readonly online: true;
    readonly compatibleFrom: 1;
    readonly compatibleThrough: number;
}
/**
 * Schema governing whether a resource schema upgrade may apply online or requires a coordinated restart.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ResourceMigrationPolicy } from '@eventiva/contracts/resource';
 * const policy = Schema.decodeUnknownSync(ResourceMigrationPolicy)({ kind: 'additive', restartRequired: false, retainedGenerations: 0 });
 */
export const ResourceMigrationPolicy = Schema.Struct({
    kind: Schema.Literal('additive', 'staged'),
    restartRequired: Schema.Boolean,
    retainedGenerations: Schema.Number.pipe(Schema.int(), Schema.between(0, Number.MAX_SAFE_INTEGER)),
}).annotations({ parseOptions: { onExcessProperty: 'error' } });
/**
 * Decoded policy controlling online vs restart-required resource migration planning.
 *
 * @since 0.0.1
 * @example
 * import type { ResourceMigrationPolicy } from '@eventiva/contracts/resource';
 * const isStaged = (policy: ResourceMigrationPolicy) => policy.kind === 'staged';
 */
export type ResourceMigrationPolicy = typeof ResourceMigrationPolicy.Type;
/**
 * Dry-run resource migration plan indicating either `'ready'` with additive history/evidence or `'restart-required'` with a closed reason.
 *
 * @since 0.0.1
 * @example
 * import type { ResourceMigrationPlan } from '@eventiva/contracts/resource';
 * const isReady = (plan: ResourceMigrationPlan) => plan.status === 'ready';
 */
export type ResourceMigrationPlan =
    | {
          readonly status: 'ready';
          readonly history: ReadonlyArray<ResourceDefinition>;
          readonly migrations: ReadonlyArray<ResourceMigrationEvidence>;
      }
    | { readonly status: 'restart-required'; readonly reason: 'migration' | 'declared' | 'active-generations' };
/**
 * Outcome returned after executing resource migrations (`applied` with recorded evidence or `restart-required`).
 *
 * @since 0.0.1
 * @example
 * import type { ResourceMigrationResult } from '@eventiva/contracts/resource';
 * const wasApplied = (result: ResourceMigrationResult) => result.status === 'applied';
 */
export type ResourceMigrationResult =
    | { readonly status: 'applied'; readonly migrations: ReadonlyArray<ResourceMigrationEvidence> }
    | { readonly status: 'restart-required'; readonly reason: 'migration' | 'declared' | 'active-generations' };

/**
 * Feature-facing typed resource persistence port with no raw SQL, driver, backend connection, delete, or schema-mutation escape hatch.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { Resources } from '@eventiva/contracts/resource';
 * const read = Effect.flatMap(Resources, (resources) => resources.get(def, id));
 */
export class Resources extends Context.Tag('@eventiva/contracts/Resources')<
    Resources,
    {
        /** Reauthorize the caller and active declaration before reading a typed record or returning genuine absence. */
        readonly get: <F extends Fields>(
            resource: Resource<F>,
            id: string
        ) => Effect.Effect<ResourceRecord<F> | undefined, ResourceFailure, ResourceScope>;
        /** Reauthorize and validate declared equality/cursor/limit inputs before returning up to one bounded page of typed records. */
        readonly query: <F extends Fields>(
            resource: Resource<F>,
            query: ResourceQuery<F>
        ) => Effect.Effect<ReadonlyArray<ResourceRecord<F>>, ResourceFailure, ResourceScope>;
        /** Validate a complete value and atomically create its first revision; an existing record conflicts rather than being replaced. */
        readonly create: <F extends Fields>(
            resource: Resource<F>,
            id: string,
            value: ResourceValue<F>
        ) => Effect.Effect<ResourceRecord<F>, ResourceFailure, ResourceScope>;
        /** Apply a validated partial patch only at the expected current revision, preserving omitted fields and appending history. */
        readonly update: <F extends Fields>(
            resource: Resource<F>,
            id: string,
            revision: number,
            patch: Partial<ResourceValue<F>>
        ) => Effect.Effect<ResourceRecord<F>, ResourceFailure, ResourceScope>;
        /** Raw historical values retain the schema version that wrote them; they are not coerced into today's shape. */
        readonly history: (
            resource: Resource,
            id: string
        ) => Effect.Effect<ReadonlyArray<ResourceRecord<Fields>>, ResourceFailure, ResourceScope>;
        /** Authorize the tenant transaction boundary and run nested operations on this provider's owner, never a foreign database transaction. */
        readonly transaction: <A, E, R>(
            effect: Effect.Effect<A, E, R>
        ) => Effect.Effect<A, E | ResourceFailure, R | ResourceScope>;
    }
>() {}

const strict = { onExcessProperty: 'error' } as const;
/**
 * Construct a `ResourceFailure` with module-owned detail and an optional redacted internal cause instead of exposing raw decoder or driver errors.
 *
 * @param reason - Closed resource failure category.
 * @param detail - Safe module-owned diagnostic text omitting input values.
 * @param cause - Optional internal `Error` stored behind `Redacted.make`.
 * @returns A `ResourceFailure` instance ready to yield into the Effect error channel.
 */
const failure = (reason: ResourceFailure['reason'], detail: string, cause?: Error) =>
    new ResourceFailure({ reason, detail, ...(cause ? { cause: Redacted.make(cause) } : {}) });
/**
 * Strictly decode a schema's encoded input, rejecting excess properties and wrapping any `ParseError` behind a redacted internal cause.
 *
 * @template A - Decoded output type of `schema`.
 * @template I - Encoded input type accepted by `schema`.
 * @param schema - Effect schema used to validate `input`.
 * @param input - Candidate encoded input passed to `Schema.decodeUnknown`.
 * @param reason - Failure category attached if validation fails.
 * @returns An Effect yielding the decoded value `A`, or failing with `ResourceFailure`.
 */
const decode = <A, I>(schema: Schema.Schema<A, I>, input: I, reason: ResourceFailure['reason']) =>
    Schema.decodeUnknown(schema)(input, strict).pipe(
        Effect.mapError(
            /**
             * Retain decoder diagnostics only behind the redacted internal cause with a fixed public detail string.
             *
             * @param cause - `ParseError` produced by `Schema.decodeUnknown`.
             * @returns A sanitized `ResourceFailure` carrying `reason`.
             */
            (cause) => failure(reason, 'Schema validation failed', cause)
        )
    );

/**
 * Decode a non-empty portable `ResourceDefinition` and verify a strict one-to-one mapping between declared fields and contributor ownership pins.
 *
 * @since 0.0.1
 * @param input - Candidate `ResourceDefinition` to validate for schema syntax, non-empty fields, and exact own-property owner entries.
 * @returns An Effect yielding the validated `ResourceDefinition`, or failing with `ResourceFailure` (`invalid-definition`).
 * @fails {ResourceFailure} With reason `invalid-definition` when schema decoding fails or fields and owners do not correspond one-to-one.
 * @example
 * import { validateDefinition } from '@eventiva/contracts/resource';
 * const checked = validateDefinition(definition);
 */
export const validateDefinition = (input: ResourceDefinition) =>
    Effect.gen(
        /** Check declaration shape and complete ownership before it can participate in composition or evolution. */ function* () {
            const definition = yield* decode(ResourceDefinition, input, 'invalid-definition');
            const names = Object.keys(definition.fields);
            // Equal counts alone can hide a missing owner paired with an unrelated owner key.
            if (
                names.length === 0 ||
                names.length !== Object.keys(definition.owners).length ||
                names.some(
                    /**
                     * Require each declared field to have its own explicit entry in `definition.owners`, not an inherited prototype key.
                     *
                     * @param key - Field name from `definition.fields`.
                     * @returns `true` when `definition.owners` lacks an own entry for `key`.
                     */
                    (key) => !Object.hasOwn(definition.owners, key)
                )
            )
                return yield* failure('invalid-definition', 'Every field requires exactly one contributing owner');
            return definition;
        }
    );

/**
 * Declare schema version one of a portable `Resource` with every initial field pinned to the creating module and version, returning detached field templates.
 *
 * @since 0.0.1
 * @template F - Narrow literal `Fields` map preserved on the returned `Resource<F>`.
 * @param input - Initial resource identity, owning module/version, and scalar field templates.
 * @param input.id - Canonical lowercase dotted resource identifier.
 * @param input.owner - Canonical lowercase owning module namespace.
 * @param input.moduleVersion - Strict `major.minor.patch` semantic version of the owning module.
 * @param input.fields - Non-empty map of initial portable scalar field descriptors.
 * @returns An Effect yielding a validated version-1 `Resource<F>`, or failing with `ResourceFailure` (`invalid-definition`).
 * @fails {ResourceFailure} With reason `invalid-definition` when identity, version, or field templates fail validation.
 * @example
 * import { declareResource } from '@eventiva/contracts/resource';
 * const resource = declareResource({ id: 'crm.tag', owner: 'app.crm', moduleVersion: '1.0.0', fields: { label: { type: 'text', optional: false } } });
 */
export const declareResource = <const F extends Fields>(input: {
    readonly id: string;
    readonly owner: string;
    readonly moduleVersion: string;
    readonly fields: F;
}): Effect.Effect<Resource<F>, ResourceFailure> =>
    Effect.gen(
        /** Validate identity and field templates before constructing the initial complete ownership map. */ function* () {
            const checked = yield* decode(
                Schema.Struct({
                    id: Namespace,
                    owner: Namespace,
                    moduleVersion: ResourceModuleVersion,
                    fields: Fields,
                }),
                input,
                'invalid-definition'
            );
            // Detach templates while retaining caller-proven literal field types; decoded metadata alone widens that correlation.
            const fields = copyFields(input.fields);
            const definition = yield* validateDefinition({
                ...checked,
                fields,
                apiVersion: 1,
                version: 1,
                owners: Object.fromEntries(
                    Object.keys(checked.fields).map(
                        /**
                         * Pin each initial field to the creating module's immutable namespace and version.
                         *
                         * @param key - Initial field name declared on the resource.
                         * @returns Tuple `[key, { module, version }]` for `Object.fromEntries`.
                         */
                        (key) => [key, { module: checked.owner, version: checked.moduleVersion }]
                    )
                ),
            });
            return { ...definition, fields };
        }
    );

/**
 * Append a non-empty set of new optional fields to `resource` as its next contiguous schema version while preserving all prior fields and contributor pins.
 *
 * @since 0.0.1
 * @template F - Existing literal `Fields` map on `resource`.
 * @template G - Narrow literal `Fields` map contributed by the extending module.
 * @param resource - Previously declared `Resource<F>` to evolve additively.
 * @param input - Contributing module identity, version, and newly added optional fields.
 * @param input.owner - Canonical namespace of the contributing module.
 * @param input.moduleVersion - Strict semantic version of the contributing module.
 * @param input.fields - Non-empty map of strictly new optional field descriptors.
 * @returns An Effect yielding the evolved `Resource<F & G>` at `resource.version + 1`, or failing with `ResourceFailure`.
 * @fails {ResourceFailure} With `invalid-definition` or `unsafe-migration` when fields collide, are empty, or include non-optional additions.
 * @example
 * import { contributeFields } from '@eventiva/contracts/resource';
 * const evolved = contributeFields(baseResource, { owner: 'app.notes', moduleVersion: '1.0.0', fields: { note: { type: 'text', optional: true } } });
 */
export const contributeFields = <F extends Fields, const G extends Fields>(
    resource: Resource<F>,
    input: { readonly owner: string; readonly moduleVersion: string; readonly fields: G }
): Effect.Effect<Resource<F & G>, ResourceFailure> =>
    Effect.gen(
        /** Validate and detach both declaration sides before checking additive-only ownership-preserving evolution. */ function* () {
            const previous = yield* validateDefinition(resource);
            const priorFields = copyFields(resource.fields);
            const checked = yield* decode(
                Schema.Struct({ owner: Namespace, moduleVersion: ResourceModuleVersion, fields: Fields }),
                input,
                'invalid-definition'
            );
            const fields = copyFields(input.fields);
            // Contributions cannot replace owner fields, even with an identical value type or a different module pin.
            if (
                Object.keys(checked.fields).length === 0 ||
                Object.keys(checked.fields).some(
                    /**
                     * Detect collisions with any existing own field before merging contributor metadata.
                     *
                     * @param key - Candidate contributed field name.
                     * @returns `true` when `priorFields` already owns `key`.
                     */
                    (key) => Object.hasOwn(priorFields, key)
                )
            )
                return yield* failure(
                    'unsafe-migration',
                    'Contributions must add new fields, never replace existing fields'
                );
            const combinedFields = { ...priorFields, ...fields };
            const next = yield* validateDefinition({
                ...previous,
                version: previous.version + 1,
                fields: combinedFields,
                owners: {
                    ...previous.owners,
                    ...Object.fromEntries(
                        Object.keys(checked.fields).map(
                            /**
                             * Attach the contributing module namespace and version solely to newly introduced fields.
                             *
                             * @param key - Newly contributed field name.
                             * @returns Tuple `[key, { module, version }]` for `Object.fromEntries`.
                             */
                            (key) => [key, { module: checked.owner, version: checked.moduleVersion }]
                        )
                    ),
                },
            });
            yield* validateEvolution(previous, next);
            return { ...next, fields: combinedFields };
        }
    );

/**
 * Shallow-copy both the field map and each nested field descriptor so caller mutations cannot alias a validated `Resource`, while retaining narrow literal types.
 *
 * @template F - Narrow literal `Fields` map being detached.
 * @param fields - Field descriptor map whose top-level record and entry objects are cloned.
 * @returns A detached copy of `fields` preserving its exact TypeScript type `F`.
 */
const copyFields = <F extends Fields>(fields: F): F => {
    // Both map and template objects are mutable at ingress; copying only the map would retain aliases to field flags/types.
    const copied = { ...fields };
    for (const key in copied) copied[key] = { ...copied[key] };
    return copied;
};

/**
 * Deterministically serialize a validated `ResourceDefinition` with code-unit sorted fields and contributor pins for equality and checksum comparison (not authentication).
 *
 * @since 0.0.1
 * @param definition - Validated `ResourceDefinition` to serialize canonically.
 * @returns Stable JSON string independent of JavaScript property insertion order or host locale.
 * @example
 * import { canonicalDefinition } from '@eventiva/contracts/resource';
 * const digestInput = canonicalDefinition(definition);
 */
export const canonicalDefinition = (definition: ResourceDefinition) =>
    JSON.stringify({
        apiVersion: definition.apiVersion,
        id: definition.id,
        owner: definition.owner,
        moduleVersion: definition.moduleVersion,
        version: definition.version,
        fields: Object.fromEntries(
            Object.entries(definition.fields)
                .sort(
                    /**
                     * Sort field entries by UTF-16 code-unit order so canonical bytes never depend on insertion order or locale.
                     *
                     * @param root0 - Left `[key, field]` entry tuple.
                     * @param root0."0" - Left field name.
                     * @param root1 - Right `[key, field]` entry tuple.
                     * @param root1."0" - Right field name.
                     * @returns `-1`, `0`, or `1` ordering the two field names.
                     */
                    ([a], [b]) => (a === b ? 0 : a < b ? -1 : 1)
                )
                .map(
                    /**
                     * Pair each field descriptor with its contributor module and version so ownership changes never compare equal.
                     *
                     * @param root0 - Sorted `[key, field]` tuple from `definition.fields`.
                     * @param root0."0" - Field identifier.
                     * @param root0."1" - Scalar field descriptor (`type` and `optional`).
                     * @returns Canonical `[key, { type, optional, module, version }]` tuple.
                     */
                    ([key, field]) => [
                        key,
                        {
                            type: field.type,
                            optional: field.optional,
                            module: definition.owners[key]?.module,
                            version: definition.owners[key]?.version,
                        },
                    ]
                )
        ),
    });

/**
 * Verify that `next` is a strictly additive, contiguous (`version + 1`) expansion of `previous` preserving identity, prior fields, and contributor pins.
 *
 * Dropping, retyping, tightening, or backfilling fields requires a separately approved staged protocol.
 *
 * @since 0.0.1
 * @param previous - Earlier validated `ResourceDefinition` version.
 * @param next - Candidate successor `ResourceDefinition` expected at `previous.version + 1`.
 * @returns An Effect succeeding when `next` is a safe additive expansion, or failing with `ResourceFailure`.
 * @fails {ResourceFailure} With `invalid-definition` or `unsafe-migration` when identity, version contiguity, existing fields, or optional-only addition rules are violated.
 * @example
 * import { validateEvolution } from '@eventiva/contracts/resource';
 * const check = validateEvolution(v1Definition, v2Definition);
 */
export const validateEvolution = (previous: ResourceDefinition, next: ResourceDefinition) =>
    Effect.gen(
        /** Require contiguous additive history with stable identity, original fields and contributor pins. */ function* () {
            yield* validateDefinition(previous);
            yield* validateDefinition(next);
            if (
                previous.id !== next.id ||
                previous.owner !== next.owner ||
                previous.moduleVersion !== next.moduleVersion ||
                next.version !== previous.version + 1
            )
                return yield* failure(
                    'unsafe-migration',
                    'Resource identity and owner pin are stable; schema versions must be contiguous'
                );
            // Existing records and older generations keep their original field contract; even optionality loosening changes it.
            for (const [key, field] of Object.entries(previous.fields)) {
                const candidate = next.fields[key];
                if (
                    !candidate ||
                    candidate.type !== field.type ||
                    candidate.optional !== field.optional ||
                    previous.owners[key]?.module !== next.owners[key]?.module ||
                    previous.owners[key]?.version !== next.owners[key]?.version
                )
                    return yield* failure(
                        'unsafe-migration',
                        `Existing field cannot be removed, retyped, reassigned or tightened: ${key}`
                    );
            }
            const additions = Object.keys(next.fields).filter(
                /**
                 * Isolate truly new field names after proving every prior field stayed identical.
                 *
                 * @param key - Field name declared on `next.fields`.
                 * @returns `true` when `key` was not present on `previous.fields`.
                 */
                (key) => !Object.hasOwn(previous.fields, key)
            );
            if (
                additions.length === 0 ||
                additions.some(
                    /**
                     * Reject required additions because historical records have no backfilled values.
                     *
                     * @param key - Newly added field name in `next.fields`.
                     * @returns `true` when the added field is not marked `optional: true`.
                     */
                    (key) => !next.fields[key]?.optional
                )
            )
                return yield* failure(
                    'unsafe-migration',
                    'A new version must add optional fields without rewriting historical data'
                );
        }
    );

/**
 * Select the exact portable scalar type guard for `field` without coercion (including safe integers, UUIDv7, exact decimals, and bounded epoch milliseconds).
 *
 * @param field - Portable scalar `Field` descriptor whose runtime validator is selected.
 * @returns Predicate returning `true` only for values satisfying `field.type`.
 */
const fieldPredicate = (field: Field) => {
    // Primitive JavaScript types are insufficient: numeric instants/integers and exact decimal strings need distinct wire constraints.
    switch (field.type) {
        case 'text':
            return Schema.is(Schema.String);
        case 'integer':
            return Schema.is(
                Schema.Number.pipe(Schema.int(), Schema.between(Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER))
            );
        case 'boolean':
            return Schema.is(Schema.Boolean);
        case 'decimal':
            return Schema.is(ExactDecimal);
        case 'uuid':
            return Schema.is(UuidV7);
        case 'timestamp':
            return Schema.is(EpochMillis);
    }
};
/**
 * Build a scalar-only Effect Schema refined by `field`'s portable wire constraints; optional property presence is handled by `decodeResource`.
 *
 * @since 0.0.1
 * @param field - Portable scalar `Field` descriptor specifying the allowed wire primitive and format.
 * @returns A scalar `Schema` rejecting objects, `null`, and values outside `field.type`.
 * @example
 * import { Schema } from 'effect';
 * import { resourceFieldSchema } from '@eventiva/contracts/resource';
 * const intSchema = resourceFieldSchema({ type: 'integer', optional: false });
 */
export const resourceFieldSchema = (field: Field) => {
    const accepts = fieldPredicate(field);
    // The structural scalar decoder rejects objects/null before refinement; no conversion invents an accepted field value.
    return Schema.Union(Schema.String, Schema.Number, Schema.Boolean).pipe(
        Schema.filter(
            /**
             * Keep only already-decoded scalars satisfying this field's exact predicate.
             *
             * @param value - Candidate string, number, or boolean scalar.
             * @returns `true` when `value` matches `fieldPredicate(field)`.
             */
            (value) => accepts(value)
        )
    );
};
/**
 * Untrusted JSON object ingress type passed to `decodeResource` so malformed field values are rejected by schema validation rather than asserted.
 *
 * @since 0.0.1
 * @example
 * import type { ResourceInput } from '@eventiva/contracts/resource';
 * const raw: ResourceInput = { name: 'Warehouse A' };
 */
export type ResourceInput = Readonly<Record<string, JsonValue | undefined>>;
const ResourceScalars = Schema.Record({
    key: Schema.String,
    value: Schema.Union(Schema.String, Schema.Number, Schema.Boolean, Schema.Undefined),
});
/**
 * Decode a complete detached resource record, requiring every non-optional field and rejecting excess keys and explicit `undefined`.
 *
 * @since 0.0.1
 * @template F - Narrow literal `Fields` map declared on `resource`.
 * @param resource - Declared `Resource<F>` supplying the dynamic field schema.
 * @param input - Untrusted JSON object candidate to copy and validate.
 * @param partial - Omit or pass `false` to require all non-optional fields.
 * @returns An Effect yielding a detached typed `ResourceValue<F>`, or failing with `ResourceFailure` (`invalid-value`).
 * @fails {ResourceFailure} With reason `invalid-value` when required keys are missing, excess keys appear, or any field value fails validation.
 * @example
 * import { decodeResource } from '@eventiva/contracts/resource';
 * const value = decodeResource(resource, { name: 'Main Hall' });
 */
export function decodeResource<F extends Fields>(
    resource: Resource<F>,
    input: ResourceInput,
    partial?: false
): Effect.Effect<ResourceValue<F>, ResourceFailure>;
/**
 * Decode a detached partial resource patch allowing omitted fields without relaxing scalar value constraints or admitting explicit `undefined`.
 *
 * @since 0.0.1
 * @template F - Narrow literal `Fields` map declared on `resource`.
 * @param resource - Declared `Resource<F>` supplying the dynamic field schema.
 * @param input - Untrusted JSON object patch candidate to copy and validate.
 * @param partial - Pass `true` to relax required field presence for an update patch.
 * @returns An Effect yielding a detached `Partial<ResourceValue<F>>`, or failing with `ResourceFailure` (`invalid-value`).
 * @fails {ResourceFailure} With reason `invalid-value` when excess keys, explicit `undefined`, or invalid scalar values appear.
 * @example
 * import { decodeResource } from '@eventiva/contracts/resource';
 * const patch = decodeResource(resource, { name: 'Annex' }, true);
 */
export function decodeResource<F extends Fields>(
    resource: Resource<F>,
    input: ResourceInput,
    partial: true
): Effect.Effect<Partial<ResourceValue<F>>, ResourceFailure>;
/**
 * Refine a copied scalar record against `resource.fields`; `partial` relaxes required key presence only and never weakens value constraints or allows explicit `undefined`.
 *
 * @since 0.0.1
 * @template F - Narrow literal `Fields` map declared on `resource`.
 * @param resource - Declared `Resource<F>` whose field definitions drive validation.
 * @param input - Untrusted JSON object candidate to decode into a detached scalar map.
 * @param partial - When `true`, allows omitting non-optional fields for patch validation (defaults to `false`).
 * @returns An Effect yielding a validated detached record or patch, or failing with `ResourceFailure` (`invalid-value`).
 * @fails {ResourceFailure} With reason `invalid-value` when schema validation rejects any key or scalar value.
 * @example
 * import { decodeResource } from '@eventiva/contracts/resource';
 * const decoded = decodeResource(resource, rawInput, false);
 */
export function decodeResource<F extends Fields>(
    resource: Resource<F>,
    input: ResourceInput,
    partial = false
): Effect.Effect<Partial<ResourceValue<F>>, ResourceFailure> {
    const fields = Object.fromEntries(
        Object.entries(resource.fields).map(
            /**
             * Compile one declared resource field with exact optionality for complete-record or partial-patch validation.
             *
             * @param root0 - `[key, field]` entry from `resource.fields`.
             * @param root0."0" - Field identifier.
             * @param root0."1" - Scalar field descriptor.
             * @returns Tuple `[key, fieldSchema]` for `Schema.Struct`.
             */
            ([key, field]) => {
                const schema = resourceFieldSchema(field);
                // Patch mode relaxes required presence only; exact optional properties still reject explicit undefined.
                return [key, partial || field.optional ? Schema.optionalWith(schema, { exact: true }) : schema];
            }
        )
    );
    // The refinement checks the complete dynamic Struct, including required fields and excess keys.
    // The scalar record decoder copies input before refinement; no unchecked value reaches the typed output.
    const accepts = Schema.is(Schema.Struct(fields), strict);
    if (partial)
        return Schema.decodeUnknown(
            ResourceScalars.pipe(
                Schema.filter(
                    /**
                     * Narrow only after strict dynamic validation proves this detached scalar record is a valid patch.
                     *
                     * @param value - Copied scalar record decoded by `ResourceScalars`.
                     * @returns `true` when `value` satisfies the strict partial `Schema.Struct`.
                     */
                    (value): value is Partial<ResourceValue<F>> => accepts(value)
                )
            )
        )(input, strict).pipe(
            Effect.mapError(
                /**
                 * Hide rejected values and detailed codec diagnostics behind a redacted internal cause.
                 *
                 * @param cause - `ParseError` from patch decoding.
                 * @returns A sanitized `ResourceFailure` (`invalid-value`).
                 */
                (cause) => failure('invalid-value', 'Schema validation failed', cause)
            )
        );
    return Schema.decodeUnknown(
        ResourceScalars.pipe(
            Schema.filter(
                /**
                 * Narrow only after the strict dynamic schema proves all required keys and field values.
                 *
                 * @param value - Copied scalar record decoded by `ResourceScalars`.
                 * @returns `true` when `value` satisfies the strict complete `Schema.Struct`.
                 */
                (value): value is ResourceValue<F> => accepts(value)
            )
        )
    )(input, strict).pipe(
        Effect.mapError(
            /**
             * Expose a fixed `invalid-value` failure while retaining decoder details only in redacted internal context.
             *
             * @param cause - `ParseError` from full-record decoding.
             * @returns A sanitized `ResourceFailure` (`invalid-value`).
             */
            (cause) => failure('invalid-value', 'Schema validation failed', cause)
        )
    );
}
