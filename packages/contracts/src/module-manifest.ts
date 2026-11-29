/**
 * @file packages/contracts/src/module-manifest.ts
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

import { Schema } from 'effect';

/**
 * Decode options that reject excess properties instead of stripping them. Kernel wire contracts apply them to each
 * struct, including nested declarations, so a manifest cannot carry an undeclared field such as SQL on a migration.
 */
const strict = { parseOptions: { onExcessProperty: 'error' } } as const;

/**
 * A canonical module or capability identifier: lower-case letters and digits in segments joined by single dots or
 * hyphens, starting with a letter, such as `storage` or `crm.organisation`. Provider instance and requirement names
 * are local strings, not module ids.
 *
 * @since 0.0.1
 * @example
 * const id = Schema.decodeUnknownSync(ModuleId)('crm.organisation');
 */
export const ModuleId = Schema.String.pipe(Schema.pattern(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/));
/**
 * The decoded type of `ModuleId`, a plain string; only decoding enforces the pattern.
 *
 * @since 0.0.1
 * @example
 * const id: ModuleId = 'storage';
 */
export type ModuleId = typeof ModuleId.Type;
/**
 * An exact `major.minor.patch` version pin of non-negative integers without leading zeros. Ranges, partial versions,
 * prerelease and build suffixes are rejected, so kernel compatibility never infers a range.
 *
 * @since 0.0.1
 * @example
 * const version = Schema.decodeUnknownSync(ModuleVersion)('12.3.47');
 */
export const ModuleVersion = Schema.String.pipe(Schema.pattern(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/));
/**
 * The decoded type of `ModuleVersion`, a plain string; only decoding enforces the exact three-part pin.
 *
 * @since 0.0.1
 * @example
 * const version: ModuleVersion = '1.0.0';
 */
export type ModuleVersion = typeof ModuleVersion.Type;
/**
 * A module id pinned to one exact version. In a manifest it names a dependency that the kernel requires to be
 * registered at exactly that version; in a `PlatformComposition` it pins a selected module.
 *
 * @since 0.0.1
 * @example
 * const dependency = Schema.decodeUnknownSync(ModuleDependency)({ id: 'storage', version: '1.0.0' });
 */
export const ModuleDependency = Schema.Struct({ id: ModuleId, version: ModuleVersion }).annotations(strict);
/**
 * A capability a module provides at an exact version. `name` is a non-empty local instance name, which may contain
 * spaces or slashes and must be unique within the module; `capability` uses the module-id grammar. A provider binding
 * succeeds only when this declaration's `capability` and `version` equal the consumer's requirement exactly.
 *
 * @since 0.0.1
 * @example
 * const declaration = Schema.decodeUnknownSync(CapabilityDeclaration)({ name: 'primary', capability: 'storage', version: '2.0.0' });
 */
export const CapabilityDeclaration = Schema.Struct({
    name: Schema.NonEmptyString,
    capability: ModuleId,
    version: ModuleVersion,
}).annotations(strict);
/**
 * A capability a module consumes, with the same shape as `CapabilityDeclaration`. `name` is the requirement slot that
 * exactly one `ProviderBinding` must fill, and it must be unique within the module.
 *
 * @since 0.0.1
 * @example
 * const requirement = Schema.decodeUnknownSync(CapabilityRequirement)({ name: 'Read records', capability: 'storage', version: '2.0.0' });
 */
export const CapabilityRequirement = CapabilityDeclaration;
/**
 * Portable metadata for one module migration, never the migration itself. The kernel installs or hot-updates a module
 * only when every migration is `additive` and `online`: otherwise install fails with `migration-required` and update
 * returns `restart-required`.
 *
 * @since 0.0.1
 * @example
 * const migration = Schema.decodeUnknownSync(MigrationDeclaration)({ id: 'expand', kind: 'additive', online: true });
 */
export const MigrationDeclaration = Schema.Struct({
    id: ModuleId,
    kind: Schema.Literal('additive', 'staged'),
    online: Schema.Boolean,
}).annotations(strict);
/**
 * The strict wire declaration a module presents to the kernel: identity, exact version, trust and isolation claims,
 * dependency pins, provided and required capabilities, migration metadata and whether every update needs a restart.
 * Decoding checks shape only. The kernel separately refuses `untrusted` modules and any isolation other than
 * `in-process`, and host policy must still admit the declared trust.
 *
 * @since 0.0.1
 * @example
 * const manifest = Schema.decodeUnknownSync(KernelManifest)({ id: 'feature', version: '1.0.0', trust: 'vetted', isolation: 'in-process', dependencies: [], provides: [], requires: [], migrations: [], restartRequired: false });
 */
export const KernelManifest = Schema.Struct({
    id: ModuleId,
    version: ModuleVersion,
    /** Host policy must attest trust; this declaration does not grant authority. */
    trust: Schema.Literal('first-party', 'vetted', 'untrusted'),
    isolation: Schema.Literal('in-process', 'isolated'),
    dependencies: Schema.Array(ModuleDependency),
    provides: Schema.Array(CapabilityDeclaration),
    requires: Schema.Array(CapabilityRequirement),
    migrations: Schema.Array(MigrationDeclaration),
    restartRequired: Schema.Boolean,
}).annotations(strict);
/**
 * The decoded type of `KernelManifest`, with read-only fields and arrays.
 *
 * @since 0.0.1
 * @example
 * const trust: KernelManifest['trust'] = 'vetted';
 */
export type KernelManifest = typeof KernelManifest.Type;
/**
 * Identifies one provider instance by its module id and a non-empty local instance name, which is not a module id.
 *
 * @since 0.0.1
 * @example
 * const key = Schema.decodeUnknownSync(ProviderKey)({ module: 'storage', instance: 'Tenant A/primary' });
 */
export const ProviderKey = Schema.Struct({ module: ModuleId, instance: Schema.NonEmptyString }).annotations(strict);
/**
 * The decoded type of `ProviderKey`: a provider module id and its local instance name.
 *
 * @since 0.0.1
 * @example
 * const key: ProviderKey = { module: 'storage', instance: 'primary' };
 */
export type ProviderKey = typeof ProviderKey.Type;
/**
 * An explicit choice of provider instance for one consumer requirement slot. The kernel never infers a provider: each
 * declared requirement needs exactly one binding, to an instance the provider module declares in `provides` with the
 * required capability and version.
 *
 * @since 0.0.1
 * @example
 * const binding = Schema.decodeUnknownSync(ProviderBinding)({ consumer: 'feature', requirement: 'Read records', provider: 'storage', instance: 'primary' });
 */
export const ProviderBinding = Schema.Struct({
    consumer: ModuleId,
    requirement: Schema.NonEmptyString,
    provider: ModuleId,
    instance: Schema.NonEmptyString,
}).annotations(strict);
/**
 * The decoded type of `ProviderBinding`: one consumer requirement slot and the provider instance chosen for it.
 *
 * @since 0.0.1
 * @example
 * const requirement: ProviderBinding['requirement'] = 'Read records';
 */
export type ProviderBinding = typeof ProviderBinding.Type;
/**
 * The exact module pins and provider bindings that make up one platform. `Kernel.compose` decodes it and validates
 * the whole module graph before publishing any module.
 *
 * @since 0.0.1
 * @example
 * const composition = Schema.decodeUnknownSync(PlatformComposition)({ modules: [{ id: 'storage', version: '1.0.0' }], bindings: [] });
 */
export const PlatformComposition = Schema.Struct({
    modules: Schema.Array(ModuleDependency),
    bindings: Schema.Array(ProviderBinding),
}).annotations(strict);
/**
 * The decoded type of `PlatformComposition`: module pins and explicit provider bindings.
 *
 * @since 0.0.1
 * @example
 * const composition: PlatformComposition = { modules: [], bindings: [] };
 */
export type PlatformComposition = typeof PlatformComposition.Type;
/**
 * The immutable identity of one module run. It holds references only, never live services, credentials or executable
 * code: the platform composition, a non-empty configuration reference per provider instance, the storage migration
 * history as ordered `NNNN.sql` names with lower-case SHA-256 hex checksums, and the origin incarnation with a positive
 * safe-integer generation. The server selects exactly one retained artifact with the same composition, providers and
 * schema, and storage refuses recovery when the applied migration history differs.
 *
 * @since 0.0.1
 * @example
 * const snapshot = Schema.decodeUnknownSync(RunSnapshot)({ composition: { modules: [], bindings: [] }, providers: [], schema: [], origin: { incarnation: 'node-a', generation: 1 } });
 */
export const RunSnapshot = Schema.Struct({
    composition: PlatformComposition,
    providers: Schema.Array(
        Schema.Struct({
            module: ModuleId,
            instance: Schema.NonEmptyString,
            configuration: Schema.NonEmptyString,
        }).annotations(strict)
    ),
    schema: Schema.Array(
        Schema.Struct({
            name: Schema.String.pipe(Schema.pattern(/^\d{4}\.sql$/)),
            checksum: Schema.String.pipe(Schema.pattern(/^[a-f0-9]{64}$/)),
        }).annotations(strict)
    ),
    origin: Schema.Struct({
        incarnation: Schema.NonEmptyString,
        generation: Schema.Number.pipe(
            Schema.int(),
            Schema.positive(),
            Schema.lessThanOrEqualTo(Number.MAX_SAFE_INTEGER)
        ),
    }).annotations(strict),
}).annotations(strict);
/**
 * The decoded type of `RunSnapshot`, as storage records it and module-run recovery reads it back.
 *
 * @since 0.0.1
 * @example
 * const generation: RunSnapshot['origin']['generation'] = 1;
 */
export type RunSnapshot = typeof RunSnapshot.Type;
/**
 * A kernel lifecycle step. The host authorizes each step separately per module, and the step names its telemetry span.
 * `recover` returns a `failed` module to `registered`, `retire` keeps the entry as `retired`, and `unregister`
 * removes it.
 *
 * @since 0.0.1
 * @example
 * const operation = Schema.decodeUnknownSync(LifecycleOperation)('install');
 */
export const LifecycleOperation = Schema.Literal(
    'register',
    'validate',
    'install',
    'activate',
    'ready',
    'deactivate',
    'unregister',
    'retire',
    'update',
    'recover'
);
/**
 * The decoded type of `LifecycleOperation`: one lifecycle step name.
 *
 * @since 0.0.1
 * @example
 * const operation: LifecycleOperation = 'activate';
 */
export type LifecycleOperation = typeof LifecycleOperation.Type;
/**
 * A module's lifecycle state in the kernel registry. The normal path is `registered`, `validated`, `installed`,
 * `active` and `ready`; `deactivate` leaves a module `inactive`, a failed hook or readiness check leaves it `failed`,
 * and `retire` leaves it `retired`, which dependency planning treats as missing.
 *
 * @since 0.0.1
 * @example
 * const state = Schema.decodeUnknownSync(ModuleState)('ready');
 */
export const ModuleState = Schema.Literal(
    'registered',
    'validated',
    'installed',
    'active',
    'ready',
    'inactive',
    'failed',
    'retired'
);
/**
 * The decoded type of `ModuleState`: one registry state name.
 *
 * @since 0.0.1
 * @example
 * const state: ModuleState = 'installed';
 */
export type ModuleState = typeof ModuleState.Type;
/**
 * The result of one platform readiness check. The kernel emits at most one receipt per local `generation`: `emitted`
 * is `false` when that generation was already reported ready, and any committed lifecycle mutation advances it.
 *
 * @since 0.0.1
 * @example
 * const receipt = Schema.decodeUnknownSync(ReadyReceipt)({ runtimeId: 'platform', generation: 3, emitted: true });
 */
export const ReadyReceipt = Schema.Struct({
    runtimeId: ModuleId,
    generation: Schema.Number.pipe(Schema.int(), Schema.nonNegative()),
    emitted: Schema.Boolean,
}).annotations(strict);
/**
 * The decoded type of `ReadyReceipt`: the runtime, its generation and whether this check emitted the receipt.
 *
 * @since 0.0.1
 * @example
 * const emitted: ReadyReceipt['emitted'] = false;
 */
export type ReadyReceipt = typeof ReadyReceipt.Type;
/**
 * The outcome of a hot module update. `updated` carries the new exact version. `restart-required` means nothing was
 * replaced: `declared` when the manifest sets `restartRequired`, `migration` when a migration is staged or offline,
 * `cycle` (with the closed `cycle` path witness) when the candidate introduces a dependency or provider cycle, and
 * `incompatible` when another compatibility check fails, such as a changed trust, isolation or major version, a
 * dropped pin or a version that does not increase.
 *
 * @since 0.0.1
 * @example
 * const result = Schema.decodeUnknownSync(UpdateResult)({ status: 'restart-required', reason: 'migration' });
 */
export const UpdateResult = Schema.Union(
    Schema.Struct({ status: Schema.Literal('updated'), version: ModuleVersion }),
    Schema.Struct({
        status: Schema.Literal('restart-required'),
        reason: Schema.Literal('incompatible', 'migration', 'declared'),
    }),
    Schema.Struct({
        status: Schema.Literal('restart-required'),
        reason: Schema.Literal('cycle'),
        cycle: Schema.Array(ModuleId).pipe(Schema.minItems(2)),
    })
).annotations(strict);
/**
 * The decoded type of `UpdateResult`: either the updated version or the reason a restart is required.
 *
 * @since 0.0.1
 * @example
 * const result: UpdateResult = { status: 'updated', version: '1.1.0' };
 */
export type UpdateResult = typeof UpdateResult.Type;
