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

const strict = { parseOptions: { onExcessProperty: 'error' } } as const;

/**
 * Schema for a canonical lowercase module or capability identifier; kernel wire contracts reject extra fields across nested declarations.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ModuleId } from '@eventiva/contracts/module-manifest';
 * const id = Schema.decodeUnknownSync(ModuleId)('app.crm');
 */
export const ModuleId = Schema.String.pipe(Schema.pattern(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/));
/**
 * Validated canonical lowercase module or capability identifier string.
 *
 * @since 0.0.1
 * @example
 * import type { ModuleId } from '@eventiva/contracts/module-manifest';
 * const id: ModuleId = 'inventory';
 */
export type ModuleId = typeof ModuleId.Type;
/**
 * Schema for a strict major.minor.patch semantic version string without pre-release suffixes.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ModuleVersion } from '@eventiva/contracts/module-manifest';
 * const version = Schema.decodeUnknownSync(ModuleVersion)('1.0.0');
 */
export const ModuleVersion = Schema.String.pipe(Schema.pattern(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/));
/**
 * Validated `major.minor.patch` semantic version string for kernel modules and capabilities.
 *
 * @since 0.0.1
 * @example
 * import type { ModuleVersion } from '@eventiva/contracts/module-manifest';
 * const version: ModuleVersion = '1.0.0';
 */
export type ModuleVersion = typeof ModuleVersion.Type;
/**
 * Schema pairing a required module identifier with its declared semantic version.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ModuleDependency } from '@eventiva/contracts/module-manifest';
 * const dep = Schema.decodeUnknownSync(ModuleDependency)({ id: 'storage', version: '1.0.0' });
 */
export const ModuleDependency = Schema.Struct({ id: ModuleId, version: ModuleVersion }).annotations(strict);
/**
 * Schema describing a named capability provided by a kernel module at a specific semantic version.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { CapabilityDeclaration } from '@eventiva/contracts/module-manifest';
 * const cap = Schema.decodeUnknownSync(CapabilityDeclaration)({ name: 'primary', capability: 'sql.store', version: '1.0.0' });
 */
export const CapabilityDeclaration = Schema.Struct({
    name: Schema.NonEmptyString,
    capability: ModuleId,
    version: ModuleVersion,
}).annotations(strict);
/**
 * Schema describing a named capability required by a kernel module, sharing the exact shape of `CapabilityDeclaration`.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { CapabilityRequirement } from '@eventiva/contracts/module-manifest';
 * const req = Schema.decodeUnknownSync(CapabilityRequirement)({ name: 'store', capability: 'sql.store', version: '1.0.0' });
 */
export const CapabilityRequirement = CapabilityDeclaration;
/**
 * Schema describing a module schema migration (`additive` or `staged`) and whether it may run online.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { MigrationDeclaration } from '@eventiva/contracts/module-manifest';
 * const mig = Schema.decodeUnknownSync(MigrationDeclaration)({ id: 'crm.init', kind: 'additive', online: true });
 */
export const MigrationDeclaration = Schema.Struct({
    id: ModuleId,
    kind: Schema.Literal('additive', 'staged'),
    online: Schema.Boolean,
}).annotations(strict);
/**
 * Schema for a module's static kernel manifest declaring dependencies, provided/required capabilities, isolation, and migrations.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { KernelManifest } from '@eventiva/contracts/module-manifest';
 * const decodeManifest = Schema.decodeUnknownSync(KernelManifest);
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
 * Decoded kernel module manifest submitted for provenance admission and lifecycle validation.
 *
 * @since 0.0.1
 * @example
 * import type { KernelManifest } from '@eventiva/contracts/module-manifest';
 * const moduleIdOf = (manifest: KernelManifest) => manifest.id;
 */
export type KernelManifest = typeof KernelManifest.Type;
/**
 * Schema identifying a concrete provider instance by its owning module identifier and non-empty instance key.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ProviderKey } from '@eventiva/contracts/module-manifest';
 * const key = Schema.decodeUnknownSync(ProviderKey)({ module: 'sql', instance: 'default' });
 */
export const ProviderKey = Schema.Struct({ module: ModuleId, instance: Schema.NonEmptyString }).annotations(strict);
/**
 * Decoded provider instance key pairing `module` and `instance`.
 *
 * @since 0.0.1
 * @example
 * import type { ProviderKey } from '@eventiva/contracts/module-manifest';
 * const key: ProviderKey = { module: 'sql', instance: 'default' };
 */
export type ProviderKey = typeof ProviderKey.Type;
/**
 * Schema binding a consumer module's named capability requirement to a specific provider module and instance.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ProviderBinding } from '@eventiva/contracts/module-manifest';
 * const binding = Schema.decodeUnknownSync(ProviderBinding)({ consumer: 'app.crm', requirement: 'store', provider: 'sql', instance: 'default' });
 */
export const ProviderBinding = Schema.Struct({
    consumer: ModuleId,
    requirement: Schema.NonEmptyString,
    provider: ModuleId,
    instance: Schema.NonEmptyString,
}).annotations(strict);
/**
 * Decoded binding connecting a consumer requirement to an admitted provider instance.
 *
 * @since 0.0.1
 * @example
 * import type { ProviderBinding } from '@eventiva/contracts/module-manifest';
 * const targetOf = (binding: ProviderBinding) => binding.provider;
 */
export type ProviderBinding = typeof ProviderBinding.Type;
/**
 * Schema for the complete module graph and explicit provider bindings active in a platform composition.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { PlatformComposition } from '@eventiva/contracts/module-manifest';
 * const decodeComposition = Schema.decodeUnknownSync(PlatformComposition);
 */
export const PlatformComposition = Schema.Struct({
    modules: Schema.Array(ModuleDependency),
    bindings: Schema.Array(ProviderBinding),
}).annotations(strict);
/**
 * Decoded platform module and binding topology.
 *
 * @since 0.0.1
 * @example
 * import type { PlatformComposition } from '@eventiva/contracts/module-manifest';
 * const moduleCount = (composition: PlatformComposition) => composition.modules.length;
 */
export type PlatformComposition = typeof PlatformComposition.Type;
/**
 * Schema for an immutable run identity snapshot containing references only: never live services, credentials, or executable code.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { RunSnapshot } from '@eventiva/contracts/module-manifest';
 * const decodeSnapshot = Schema.decodeUnknownSync(RunSnapshot);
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
 * Decoded immutable snapshot pinning composition, provider configs, migration checksums, and runtime incarnation for a run.
 *
 * @since 0.0.1
 * @example
 * import type { RunSnapshot } from '@eventiva/contracts/module-manifest';
 * const generationOf = (snapshot: RunSnapshot) => snapshot.origin.generation;
 */
export type RunSnapshot = typeof RunSnapshot.Type;
/**
 * Schema for the closed set of kernel module lifecycle operations authorized through `KernelAuthority`.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { LifecycleOperation } from '@eventiva/contracts/module-manifest';
 * const op = Schema.decodeUnknownSync(LifecycleOperation)('activate');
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
 * Closed union of kernel module lifecycle transition operations.
 *
 * @since 0.0.1
 * @example
 * import type { LifecycleOperation } from '@eventiva/contracts/module-manifest';
 * const op: LifecycleOperation = 'ready';
 */
export type LifecycleOperation = typeof LifecycleOperation.Type;
/**
 * Schema for the closed lifecycle states a module occupies in the kernel state machine.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ModuleState } from '@eventiva/contracts/module-manifest';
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
 * Closed union of kernel module lifecycle states.
 *
 * @since 0.0.1
 * @example
 * import type { ModuleState } from '@eventiva/contracts/module-manifest';
 * const state: ModuleState = 'active';
 */
export type ModuleState = typeof ModuleState.Type;
/**
 * Schema recording whether a runtime incarnation generation emitted its ready transition.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ReadyReceipt } from '@eventiva/contracts/module-manifest';
 * const receipt = Schema.decodeUnknownSync(ReadyReceipt)({ runtimeId: 'kernel', generation: 1, emitted: true });
 */
export const ReadyReceipt = Schema.Struct({
    runtimeId: ModuleId,
    generation: Schema.Number.pipe(Schema.int(), Schema.nonNegative()),
    emitted: Schema.Boolean,
}).annotations(strict);
/**
 * Decoded readiness receipt returned when a module generation transitions to ready.
 *
 * @since 0.0.1
 * @example
 * import type { ReadyReceipt } from '@eventiva/contracts/module-manifest';
 * const wasEmitted = (receipt: ReadyReceipt) => receipt.emitted;
 */
export type ReadyReceipt = typeof ReadyReceipt.Type;
/**
 * Schema for the outcome of an online module update request, either completing immediately or signalling a required restart.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { UpdateResult } from '@eventiva/contracts/module-manifest';
 * const result = Schema.decodeUnknownSync(UpdateResult)({ status: 'updated', version: '1.1.0' });
 */
export const UpdateResult = Schema.Union(
    Schema.Struct({ status: Schema.Literal('updated'), version: ModuleVersion }),
    Schema.Struct({
        status: Schema.Literal('restart-required'),
        reason: Schema.Literal('incompatible', 'migration', 'declared'),
    })
).annotations(strict);
/**
 * Discriminated union describing whether a module update succeeded live or requires a restart.
 *
 * @since 0.0.1
 * @example
 * import type { UpdateResult } from '@eventiva/contracts/module-manifest';
 * const needsRestart = (result: UpdateResult) => result.status === 'restart-required';
 */
export type UpdateResult = typeof UpdateResult.Type;
