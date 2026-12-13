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

/** A portable field name: 1 to 63 ASCII letters, digits or underscores starting with a lower-case letter. */
const Name = Schema.String.pipe(
    Schema.pattern(/^[a-z][a-zA-Z0-9_]{0,62}$/),
    Schema.filter(
        /**
         * Exclude special prototype-related property names from the portable field namespace.
         *
         * @param s - A name that already matched the field-name pattern.
         * @returns Whether the name is neither `constructor` nor `prototype`.
         */
        (s) => s !== 'constructor' && s !== 'prototype'
    )
);
/** A lower-case dotted or hyphenated identifier, such as `crm.contacts` or `platform-sql`, for resources and modules. */
const Namespace = Schema.String.pipe(Schema.pattern(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/));
/**
 * A module release as plain `major.minor.patch` with no leading zeros, prerelease or build metadata.
 *
 * @since 0.0.1
 * @example
 * const valid = Schema.is(ResourceModuleVersion)('1.2.3');
 */
export const ResourceModuleVersion = Schema.String.pipe(
    Schema.pattern(/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/)
);
/**
 * The named module instance that supplies resource storage, with its release; decoding refuses excess properties.
 *
 * @since 0.0.1
 * @example
 * const identity = Schema.decodeUnknownSync(ResourceProviderIdentity)({ key: { module: 'platform-sql', instance: 'operational' }, version: '1.0.0' });
 */
export const ResourceProviderIdentity = Schema.Struct({
    key: Schema.Struct({ module: Namespace, instance: Namespace }),
    version: ResourceModuleVersion,
}).annotations({ parseOptions: { onExcessProperty: 'error' } });
/**
 * A provider identity value; the runtime and SQL composition decode it again before trusting it.
 *
 * @since 0.0.1
 * @example
 * const identity: ResourceProviderIdentity = { key: { module: 'platform-sql', instance: 'operational' }, version: '1.0.0' };
 */
export type ResourceProviderIdentity = typeof ResourceProviderIdentity.Type;
/**
 * One portable field template: its scalar type and whether a record may omit it; decoding refuses excess properties.
 *
 * @since 0.0.1
 * @example
 * const seats = Schema.decodeUnknownSync(Field)({ type: 'integer', optional: false });
 */
export const Field = Schema.Struct({
    type: Schema.Literal('text', 'integer', 'boolean', 'decimal', 'uuid', 'timestamp'),
    optional: Schema.Boolean,
}).annotations({ parseOptions: { onExcessProperty: 'error' } });
/**
 * A field template; `text`, `decimal` and `uuid` values are strings, `integer` and `timestamp` values are numbers.
 *
 * @since 0.0.1
 * @example
 * const seats: Field = { type: 'integer', optional: false };
 */
export type Field = typeof Field.Type;
/**
 * A field map keyed by portable field names; a key outside the field-name grammar fails decoding.
 *
 * @since 0.0.1
 * @example
 * const fields = Schema.decodeUnknownSync(Fields)({ name: { type: 'text', optional: false } });
 */
export const Fields = Schema.Record({ key: Name, value: Field }).annotations({
    parseOptions: { onExcessProperty: 'error' },
});
/**
 * A field map value; declarations keep the caller's literal map type so record values stay correlated with it.
 *
 * @since 0.0.1
 * @example
 * const fields: Fields = { name: { type: 'text', optional: false }, seats: { type: 'integer', optional: true } };
 */
export type Fields = typeof Fields.Type;

/**
 * Versioned portable declarations contain data only, never SQL, codecs or connection configuration.
 * Schema versions run from 1 to 2147483647 and `owners` pins each field to the module release that contributed it.
 * Decoding checks shape only; `validateDefinition` also requires exactly one owner per field.
 *
 * @since 0.0.1
 * @example
 * const definition = yield* Schema.decodeUnknown(ResourceDefinition)(stored, { onExcessProperty: 'error' });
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
 * A declaration with widened field metadata, as drivers, migrations and checksums consume it.
 *
 * @since 0.0.1
 * @example
 * const definition: ResourceDefinition = yield* validateDefinition(contacts);
 */
export type ResourceDefinition = typeof ResourceDefinition.Type;
/**
 * A portable definition retaining literal field types so required keys and value primitives remain correlated.
 *
 * @since 0.0.1
 * @template F - The literal field map that decides each record's required keys and value types.
 * @example
 * const contacts: Resource<typeof fields> = yield* declareResource({ id: 'crm.contacts', owner: 'app.crm', moduleVersion: '1.0.0', fields });
 */
export interface Resource<F extends Fields = Fields> extends ResourceDefinition {
    readonly fields: F;
}
/**
 * Map a field template to its value type: strings for text, decimal and UUID fields, numbers for integers and timestamps.
 *
 * @template T - The field template whose `type` selects the value type.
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
 * A record value: fields whose `optional` is literally `false` are required and every other field may be omitted.
 *
 * @since 0.0.1
 * @template F - The resource's literal field map, which types each value.
 * @example
 * const value: ResourceValue<typeof contacts.fields> = { name: 'Ada', seats: 3 };
 */
export type ResourceValue<F extends Fields> = {
    readonly [K in keyof F as F[K]['optional'] extends false ? K : never]: FieldValue<F[K]>;
} & {
    readonly [K in keyof F as F[K]['optional'] extends false ? never : K]?: FieldValue<F[K]>;
};
/**
 * A stored revision with its writing schema version; historical values are not silently coerced to the current shape.
 *
 * @since 0.0.1
 * @template F - The field map that types the stored value.
 * @example
 * const record: ResourceRecord<typeof contacts.fields> = yield* resources.create(contacts, id, { name: 'Ada', seats: 3 });
 */
export interface ResourceRecord<F extends Fields> {
    readonly id: string;
    readonly revision: number;
    readonly schemaVersion: number;
    readonly value: ResourceValue<F>;
}
/**
 * One page request: an optional equality filter on one declared field, an exclusive record-id cursor and a page size.
 * The runtime accepts limits from 1 to 100, requires a UUIDv7 cursor and checks the filter value against its field.
 *
 * @since 0.0.1
 * @template F - The resource's literal field map, which types the filter field and value.
 * @example
 * const query: ResourceQuery<typeof contacts.fields> = { where: { field: 'seats', equals: 4 }, limit: 50 };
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
 * Reject invalid values, unsafe evolution, policy denial or persistence failure rather than returning partial success.
 *
 * @since 0.0.1
 * @example
 * return yield* new ResourceFailure({ reason: 'conflict', detail: 'Missing record or stale revision' });
 */
export class ResourceFailure extends resourceFailureBase {}
/**
 * The ambient services every `Resources` operation needs; the runtime denies a caller or tenant other than the provider's.
 *
 * @since 0.0.1
 * @example
 * const scoped = program.pipe(Effect.provideService(Caller, caller), Effect.provideService(CurrentTenant, { id: tenant }));
 */
export type ResourceScope = CurrentTenant | Caller;
/**
 * The operation an authorization check must permit: `get` and `query` ask for `read`, `create` and `update` for `write`.
 * `history` asks for `history`, and `transaction` asks for `transaction` on the `*` resource.
 *
 * @since 0.0.1
 * @example
 * const authorize = (caller: CallerIdentity, resource: string, operation: ResourceOperation) => Effect.void;
 */
export type ResourceOperation = 'read' | 'write' | 'history' | 'transaction';

/**
 * Structurally implementable privileged port. Runtime owns policy, adapters own persistence.
 *
 * @since 0.0.1
 * @example
 * const row = yield* provider.driver.get('crm.contacts', id);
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
 * Trusted composition bundle binding a named provider, definitions, driver and transaction owner to one authenticated tenant.
 *
 * @since 0.0.1
 * @example
 * const provider: ResourceProvider = yield* resourceProvider('postgres', tenant, identity, [contacts]);
 */
export interface ResourceProvider {
    readonly identity: ResourceProviderIdentity;
    readonly tenant: TenantId;
    readonly definitions: ReadonlyArray<ResourceDefinition>;
    readonly storage: Storage['Type'];
    readonly driver: ResourceDriver;
}
/**
 * Additive migration evidence reconstructed from immutable applied declarations/checksums, not authority to execute arbitrary migration SQL.
 *
 * @since 0.0.1
 * @example
 * const evidence: ReadonlyArray<ResourceMigrationEvidence> = plan.status === 'ready' ? plan.migrations : [];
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
 * A migration admission request: its kind, whether a restart is declared and how many older generations still run.
 * Online migration needs `additive`, no declared restart and zero retained generations.
 *
 * @since 0.0.1
 * @example
 * const policy = Schema.decodeUnknownSync(ResourceMigrationPolicy)({ kind: 'additive', restartRequired: false, retainedGenerations: 0 });
 */
export const ResourceMigrationPolicy = Schema.Struct({
    kind: Schema.Literal('additive', 'staged'),
    restartRequired: Schema.Boolean,
    retainedGenerations: Schema.Number.pipe(Schema.int(), Schema.between(0, Number.MAX_SAFE_INTEGER)),
}).annotations({ parseOptions: { onExcessProperty: 'error' } });
/**
 * A migration policy value; SQL planning decodes it again with excess properties refused.
 *
 * @since 0.0.1
 * @example
 * const policy: ResourceMigrationPolicy = { kind: 'additive', restartRequired: false, retainedGenerations: 0 };
 */
export type ResourceMigrationPolicy = typeof ResourceMigrationPolicy.Type;
/**
 * A migration preflight outcome: the checked history with evidence per version, or why online admission was refused.
 * `migration` means a staged or incompatible change, `declared` a declared restart and `active-generations` older runtimes.
 *
 * @since 0.0.1
 * @example
 * const plan: ResourceMigrationPlan = yield* planResourceMigrations([initial, annotated], policy);
 */
export type ResourceMigrationPlan =
    | {
          readonly status: 'ready';
          readonly history: ReadonlyArray<ResourceDefinition>;
          readonly migrations: ReadonlyArray<ResourceMigrationEvidence>;
      }
    | { readonly status: 'restart-required'; readonly reason: 'migration' | 'declared' | 'active-generations' };
/**
 * A forward-only migration outcome: the applied evidence, or the same restart reasons as `ResourceMigrationPlan`.
 *
 * @since 0.0.1
 * @example
 * const result: ResourceMigrationResult = yield* migrateResources('sqlite', tenant, [initial, annotated], policy);
 */
export type ResourceMigrationResult =
    | { readonly status: 'applied'; readonly migrations: ReadonlyArray<ResourceMigrationEvidence> }
    | { readonly status: 'restart-required'; readonly reason: 'migration' | 'declared' | 'active-generations' };

/**
 * The feature-facing surface has no SQL, driver, backend connection, delete or schema mutation escape hatch.
 *
 * @since 0.0.1
 * @example
 * const resources = yield* Resources;
 * const record = yield* resources.create(contacts, id, { name: 'Ada', seats: 3 });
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
 * Keep diagnostic detail module-owned and wrap optional internal causes instead of exposing decoder or driver objects directly.
 *
 * @param reason - The bounded failure category.
 * @param detail - A fixed, safe message that never includes rejected values.
 * @param cause - An optional internal error, kept only in redacted form.
 * @returns A yieldable `ResourceFailure`, carrying the redacted cause when one is given.
 */
const failure = (reason: ResourceFailure['reason'], detail: string, cause?: Error) =>
    new ResourceFailure({ reason, detail, ...(cause ? { cause: Redacted.make(cause) } : {}) });
/**
 * Strictly decode the concrete schema's encoded input, rejecting excess properties and redacting decoder details on failure.
 *
 * @template A - The decoded type.
 * @template I - The encoded type the input must already have.
 * @param schema - The Effect Schema to decode with.
 * @param input - The caller's value, decoded as unknown so no unchecked value reaches the result.
 * @param reason - The failure category reported when decoding fails.
 * @returns An Effect of the decoded value.
 * @fails {ResourceFailure} With the given `reason` and the fixed detail `Schema validation failed`.
 */
const decode = <A, I>(schema: Schema.Schema<A, I>, input: I, reason: ResourceFailure['reason']) =>
    Schema.decodeUnknown(schema)(input, strict).pipe(
        Effect.mapError(
            /**
             * Retain decoder diagnostics only behind the internal redacted cause, with a fixed public detail.
             *
             * @param cause - The decoder's parse error.
             * @returns The resource failure for the requested reason.
             */
            (cause) => failure(reason, 'Schema validation failed', cause)
        )
    );

/**
 * Decode a nonempty portable resource definition and require a one-to-one field-to-contributor ownership map.
 * Equal key counts alone could hide a missing owner paired with an unrelated owner key, so each field also needs its own entry.
 *
 * @since 0.0.1
 * @param input - The definition to check, decoded strictly with excess properties refused.
 * @returns An Effect of the decoded definition.
 * @fails {ResourceFailure} With `invalid-definition` when decoding fails, no field is declared, or owners and fields do not pair one to one.
 * @example
 * const definition = yield* validateDefinition(contacts);
 */
export const validateDefinition = (input: ResourceDefinition) =>
    Effect.gen(
        /** Check declaration shape and complete ownership before it can participate in composition or evolution. */ function* () {
            const definition = yield* decode(ResourceDefinition, input, 'invalid-definition');
            const names = Object.keys(definition.fields);
            if (
                names.length === 0 ||
                names.length !== Object.keys(definition.owners).length ||
                names.some(
                    /**
                     * Require each declared field to have its own explicit owner entry, not an inherited property.
                     *
                     * @param key - A declared field name.
                     * @returns Whether the owner map lacks an own entry for that field.
                     */
                    (key) => !Object.hasOwn(definition.owners, key)
                )
            )
                return yield* failure('invalid-definition', 'Every field requires exactly one contributing owner');
            return definition;
        }
    );

/**
 * Declare schema version one with every initial field pinned to the creating module/version; returned templates are detached copies.
 * The copy is taken from the caller's input after decoding, because the decoded metadata alone would widen the literal
 * field types that correlate record values with their keys.
 *
 * @since 0.0.1
 * @template F - The caller's literal field map, preserved in the returned resource type.
 * @param input - The resource identity and its initial fields.
 * @param input.id - The resource id, a lower-case dotted or hyphenated name such as `crm.contacts`.
 * @param input.owner - The creating module, which also owns every initial field.
 * @param input.moduleVersion - The creating module's `major.minor.patch` release.
 * @param input.fields - The initial field templates; at least one is required.
 * @returns An Effect of the version 1 resource with copied field templates.
 * @fails {ResourceFailure} With `invalid-definition` when the identity, release or fields do not decode, or no field is declared.
 * @example
 * const contacts = yield* declareResource({ id: 'crm.contacts', owner: 'app.crm', moduleVersion: '1.0.0', fields: { name: { type: 'text', optional: false }, seats: { type: 'integer', optional: false } } });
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
                    fields: Fields
                }),
                input,
                'invalid-definition'
            );
            const fields = copyFields(input.fields);
            const definition = yield* validateDefinition({
                ...checked,
                fields,
                apiVersion: 1,
                version: 1,
                owners: Object.fromEntries(
                    Object.keys(checked.fields).map(
                        /**
                         * Pin each initial field to the creating module's immutable version.
                         *
                         * @param key - An initial field name.
                         * @returns The owner entry pairing that field with the creating module and release.
                         */
                        (key) => [
                            key,
                            { module: checked.owner, version: checked.moduleVersion },
                        ]
                    )
                ),
            });
            return { ...definition, fields };
        }
    );

/**
 * Add a nonempty set of new optional fields as the next schema version, preserving all prior field shapes and ownership pins.
 * A contribution can never replace an existing field, even with an identical value type or a different module pin.
 *
 * @since 0.0.1
 * @template F - The existing resource's literal field map.
 * @template G - The contributed literal field map, merged into the result type.
 * @param resource - The current resource version to extend; it is validated and copied, never changed.
 * @param input - The contributing module and its new fields.
 * @param input.owner - The contributing module, which owns only the fields it adds.
 * @param input.moduleVersion - The contributing module's `major.minor.patch` release.
 * @param input.fields - The new field templates; each must be optional and must not reuse an existing name.
 * @returns An Effect of the next schema version carrying both field maps.
 * @fails {ResourceFailure} With `invalid-definition` when the resource or contribution does not decode, or `unsafe-migration` when no field is added, a name already exists or an added field is required.
 * @example
 * const annotated = yield* contributeFields(contacts, { owner: 'annotation', moduleVersion: '1.2.3', fields: { annotation: { type: 'text', optional: true } } });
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
            if (
                Object.keys(checked.fields).length === 0 ||
                Object.keys(checked.fields).some(
                    /**
                     * Detect collisions with any existing own field before merging contributor metadata.
                     *
                     * @param key - A contributed field name.
                     * @returns Whether the resource already has an own field with that name.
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
                             * Attach the contributing module/version only to newly introduced fields.
                             *
                             * @param key - A contributed field name.
                             * @returns The owner entry pairing that field with the contributing module and release.
                             */
                            (key) => [
                                key,
                                { module: checked.owner, version: checked.moduleVersion },
                            ]
                        )
                    ),
                },
            });
            yield* validateEvolution(previous, next);
            return { ...next, fields: combinedFields };
        }
    );

/**
 * Copy the field map and its scalar templates without erasing caller-proven literal field types.
 * Both the map and each template are mutable at ingress, so copying only the map would keep aliases to the caller's
 * field flags and types.
 *
 * @template F - The literal field map type, kept unchanged.
 * @param fields - The caller-owned field map.
 * @returns A new map whose templates are new objects with the same type and optionality.
 */
const copyFields = <F extends Fields>(fields: F): F => {
    const copied = { ...fields };
    for (const key in copied) copied[key] = { ...copied[key] };
    return copied;
};

/**
 * Serialize validated declaration identity, sorted field shapes and owner pins for equality/checksum comparison, not authentication.
 *
 * @since 0.0.1
 * @param definition - A declaration already accepted by `validateDefinition`; this function does not validate it.
 * @returns JSON text that is identical for declarations with the same identity, version, field shapes and owner pins, in any key order.
 * @example
 * const checksum = createHash('sha256').update(canonicalDefinition(definition)).digest('hex');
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
                     * Use code-unit field order so canonical bytes do not depend on insertion order or host locale.
                     *
                     * @param left - The first field entry.
                     * @param left."0" - Its field name.
                     * @param right - The second field entry.
                     * @param right."0" - Its field name.
                     * @returns `-1`, `0` or `1`, ordering the two names by UTF-16 code unit.
                     */
                    ([a], [b]) => (a === b ? 0 : a < b ? -1 : 1)
                )
                .map(
                    /**
                     * Include field shape and contributor pins together so ownership changes cannot compare equal.
                     *
                     * @param entry - One field entry.
                     * @param entry."0" - The field name.
                     * @param entry."1" - The field template.
                     * @returns The name paired with the field's type, optionality, contributing module and its release.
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
 * Whether a successor keeps the resource id, owner and creating release and is exactly one schema version higher.
 *
 * @param previous - The currently applied declaration.
 * @param next - The proposed successor declaration.
 * @returns True when identity and owner pin are stable and the version is contiguous.
 */
const isContiguousSuccessor = (previous: ResourceDefinition, next: ResourceDefinition) =>
    previous.id === next.id &&
    previous.owner === next.owner &&
    previous.moduleVersion === next.moduleVersion &&
    next.version === previous.version + 1;

/**
 * Whether a prior field survives in the successor with the same type, optionality and contributor pin.
 *
 * @param previous - The currently applied declaration, which owns the field.
 * @param next - The proposed successor declaration.
 * @param key - The name of a field of `previous`.
 * @returns True when the field is present and unchanged in `next`.
 */
const isFieldPreserved = (previous: ResourceDefinition, next: ResourceDefinition, key: string) => {
    const field = previous.fields[key];
    const candidate = next.fields[key];
    return (
        field !== undefined &&
        candidate !== undefined &&
        candidate.type === field.type &&
        candidate.optional === field.optional &&
        previous.owners[key]?.module === next.owners[key]?.module &&
        previous.owners[key]?.version === next.owners[key]?.version
    );
};

/**
 * Expand only. Contract/drop/backfill require a separately approved staged protocol.
 * Existing records and older generations keep their original field contract, so every prior field keeps its exact type,
 * optionality and owner pin; even loosening optionality is refused.
 *
 * @since 0.0.1
 * @param previous - The currently applied declaration.
 * @param next - The proposed successor declaration.
 * @returns An Effect that succeeds with no value when `next` is a safe additive successor of `previous`.
 * @fails {ResourceFailure} With `invalid-definition` when either declaration is invalid, or `unsafe-migration` when the id, owner or creating release changes, the version is not exactly one higher, a prior field is removed, retyped, reassigned or changes optionality, or no field or a required field is added.
 * @example
 * yield* validateEvolution(contacts, annotated);
 */
export const validateEvolution = (previous: ResourceDefinition, next: ResourceDefinition) =>
    Effect.gen(
        /** Require contiguous additive history with stable identity, original fields and contributor pins. */ function* () {
            yield* validateDefinition(previous);
            yield* validateDefinition(next);
            if (!isContiguousSuccessor(previous, next))
                return yield* failure(
                    'unsafe-migration',
                    'Resource identity and owner pin are stable; schema versions must be contiguous'
                );
            for (const key of Object.keys(previous.fields)) {
                if (!isFieldPreserved(previous, next, key))
                    return yield* failure(
                        'unsafe-migration',
                        `Existing field cannot be removed, retyped, reassigned or tightened: ${key}`
                    );
            }
            const additions = Object.keys(next.fields).filter(
                /**
                 * Isolate truly new fields after proving all previous fields remain unchanged.
                 *
                 * @param key - A field name of the successor declaration.
                 * @returns Whether the previous declaration lacks an own field with that name.
                 */
                (key) => !Object.hasOwn(previous.fields, key)
            );
            if (
                additions.length === 0 ||
                additions.some(
                    /**
                     * Reject required additions because historical records have no backfilled values.
                     *
                     * @param key - An added field name.
                     * @returns Whether the added field is not optional.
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
 * Select the exact portable scalar validator without coercion, including safe integers, UUIDv7 and bounded epoch milliseconds.
 * JavaScript primitive types are not enough: integers and instants need numeric bounds and decimals need exact strings.
 *
 * @param field - The field template whose `type` selects the validator.
 * @returns A type guard that accepts only values valid for that field type.
 */
const fieldPredicate = (field: Field) => {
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
 * Build a scalar-only schema refined by the field's portable wire constraints; optional presence is handled by the record codec.
 * The scalar union rejects objects and `null` before refinement, and no transformation coerces a value into an accepted one.
 *
 * @since 0.0.1
 * @param field - The field template; its `optional` flag is ignored here.
 * @returns A schema that decodes a string, number or boolean unchanged when it satisfies the field type.
 * @example
 * const seats = yield* Schema.decodeUnknown(resourceFieldSchema({ type: 'integer', optional: false }))(4);
 */
export const resourceFieldSchema = (field: Field) => {
    const accepts = fieldPredicate(field);
    return Schema.Union(Schema.String, Schema.Number, Schema.Boolean).pipe(
        Schema.filter(
            /**
             * Keep only already-decoded scalars satisfying this field's exact validator.
             *
             * @param value - A string, number or boolean accepted by the scalar union.
             * @returns Whether the value satisfies the field type.
             */
            (value) => accepts(value)
        )
    );
};
/**
 * JSON object ingress permits malformed field values to be rejected by the resource codec, never asserted.
 *
 * @since 0.0.1
 * @example
 * const input: ResourceInput = { name: 'Ada', seats: 3 };
 */
export type ResourceInput = Readonly<Record<string, JsonValue | undefined>>;
/** A record of scalar or `undefined` values; decoding it builds a new object before any field refinement runs. */
const ResourceScalars = Schema.Record({
    key: Schema.String,
    value: Schema.Union(Schema.String, Schema.Number, Schema.Boolean, Schema.Undefined),
});
/**
 * Decode a complete detached record, requiring every nonoptional field and rejecting excess keys and explicit undefined.
 *
 * @since 0.0.1
 * @template F - The resource's literal field map.
 * @param resource - The declaration whose field templates the value must satisfy.
 * @param input - The JSON object to decode; the result is a copy, never the same object.
 * @param partial - Omitted or `false` to decode a complete value.
 * @returns An Effect of the typed complete value.
 * @fails {ResourceFailure} With `invalid-value` when a required field is missing, a key is unknown, or a value is `undefined` or invalid.
 * @example
 * const value = yield* decodeResource(contacts, { name: 'Ada', seats: 3 });
 */
export function decodeResource<F extends Fields>(
    resource: Resource<F>,
    input: ResourceInput,
    partial?: false
): Effect.Effect<ResourceValue<F>, ResourceFailure>;
/**
 * Decode a detached patch with omitted fields allowed, without relaxing value types or admitting explicit undefined.
 *
 * @since 0.0.1
 * @template F - The resource's literal field map.
 * @param resource - The declaration whose field templates each present value must satisfy.
 * @param input - The JSON patch to decode; the result is a copy, never the same object.
 * @param partial - `true` to allow any field, required or not, to be omitted.
 * @returns An Effect of the typed partial value.
 * @fails {ResourceFailure} With `invalid-value` when a key is unknown, or a value is `undefined` or invalid.
 * @example
 * const changes = yield* decodeResource(contacts, { seats: 4 }, true);
 */
export function decodeResource<F extends Fields>(
    resource: Resource<F>,
    input: ResourceInput,
    partial: true
): Effect.Effect<Partial<ResourceValue<F>>, ResourceFailure>;
/**
 * Refine a copied scalar record against the strict dynamic field schema; partial mode changes presence only, never value constraints.
 * The refinement checks the complete dynamic struct, including required fields and excess keys, and the scalar record
 * decoder copies the input first, so no unchecked value reaches the typed output.
 *
 * @since 0.0.1
 * @template F - The resource's literal field map.
 * @param resource - The declaration whose field templates the value must satisfy.
 * @param input - The JSON object or patch to decode.
 * @param partial - Whether omitted fields are allowed; `false` when not given.
 * @returns An Effect of the typed value, partial when `partial` is `true`.
 * @fails {ResourceFailure} With `invalid-value` and the fixed detail `Schema validation failed`; decoder diagnostics stay in the redacted cause.
 * @example
 * const value = yield* decodeResource(contacts, { ...previous.value, ...changes });
 */
export function decodeResource<F extends Fields>(
    resource: Resource<F>,
    input: ResourceInput,
    partial = false
): Effect.Effect<Partial<ResourceValue<F>>, ResourceFailure> {
    const fields = Object.fromEntries(
        Object.entries(resource.fields).map(
            /**
             * Compile each declared field with exact optionality for a complete record or partial patch.
             * Patch mode relaxes required presence only; exact optional properties still reject explicit `undefined`.
             *
             * @param entry - One declared field entry.
             * @param entry."0" - The field name.
             * @param entry."1" - The field template.
             * @returns The name paired with its value schema, optional when patching or when the field is optional.
             */
            ([key, field]) => {
                const schema = resourceFieldSchema(field);
                return [key, partial || field.optional ? Schema.optionalWith(schema, { exact: true }) : schema];
            }
        )
    );
    const accepts = Schema.is(Schema.Struct(fields), strict);
    if (partial)
        return Schema.decodeUnknown(
            ResourceScalars.pipe(
                Schema.filter(
                    /**
                     * Narrow only after strict dynamic validation proves this detached scalar record is a valid patch.
                     *
                     * @param value - The copied scalar record.
                     * @returns Whether the record is a valid patch for the resource.
                     */
                    (value): value is Partial<ResourceValue<F>> => accepts(value)
                )
            )
        )(input, strict).pipe(
            Effect.mapError(
                /**
                 * Hide rejected values and detailed codec diagnostics behind a redacted internal cause.
                 *
                 * @param cause - The decoder's parse error.
                 * @returns The `invalid-value` resource failure.
                 */
                (cause) => failure('invalid-value', 'Schema validation failed', cause)
            )
        );
    return Schema.decodeUnknown(
        ResourceScalars.pipe(
            Schema.filter(
                /**
                 * Narrow only after the strict dynamic schema proves required keys and all field values.
                 *
                 * @param value - The copied scalar record.
                 * @returns Whether the record is a complete, valid value for the resource.
                 */
                (value): value is ResourceValue<F> => accepts(value)
            )
        )
    )(input, strict).pipe(
        Effect.mapError(
            /**
             * Expose a fixed invalid-value failure while retaining decoder details only in redacted internal context.
             *
             * @param cause - The decoder's parse error.
             * @returns The `invalid-value` resource failure.
             */
            (cause) => failure('invalid-value', 'Schema validation failed', cause)
        )
    );
}
