/**
 * @file packages/contracts/src/module-policy.ts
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

import { type Cause, Context, Data, type Effect } from 'effect';
import type { CallerIdentity } from './caller.ts';
import type { KernelManifest, LifecycleOperation, ModuleId } from './module-manifest.ts';

/** Deliberately excludes inputs, configuration, secrets and arbitrary failure causes. */
interface KernelErrorFields {
    readonly module: string;
    /** Closed dependency path, present only for cycle failures. */
    readonly cycle?: ReadonlyArray<ModuleId>;
    /** Required capability not bound to a listed provider, present only on `provider-unavailable` failures naming it. */
    readonly capability?: ModuleId;
    readonly reason:
        | 'invalid-contract'
        | 'duplicate'
        | 'missing'
        | 'incompatible'
        | 'cycle'
        | 'invalid-state'
        | 'denied'
        | 'untrusted'
        | 'isolation-unavailable'
        | 'dependency-active'
        | 'workflow-active'
        | 'module-failed'
        | 'provider-unavailable'
        | 'dependency-missing'
        | 'dependency-version'
        | 'provider-ambiguous'
        | 'capability-version'
        | 'undeclared-dependency'
        | 'assurance-unmet'
        | 'invalid-config'
        | 'not-ready'
        | 'migration-required'
        | 'recovery-required';
}

/** Constrain the vendor's open generic constructor so declarations retain the exact error contract. */
const KernelErrorBase: new (
    fields: KernelErrorFields
) => Cause.YieldableError & KernelErrorFields & { readonly _tag: 'KernelError' } = Data.TaggedError('KernelError');
/**
 * Report a closed lifecycle/admission failure without leaking module configuration or arbitrary causes.
 * `module` is the module ID concerned, or a bracketed scope such as `<platform>` when no single module is at fault.
 * A `provider-unavailable` failure that names its `capability` also explains how to fix it in `message`.
 *
 * @since 0.0.1
 * @example
 * const error = new KernelError({ module: 'feature', reason: 'assurance-unmet' });
 */
export class KernelError extends KernelErrorBase {
    /**
     * Keep the closed failure fields. When a `provider-unavailable` failure names the missing `capability`, set a
     * fixed operator message built only from the module and capability identifiers; every other failure keeps an
     * empty message. The message is not enumerable, so equality, keys and JSON still hold the fields alone.
     *
     * @param fields - The closed failure fields; never configuration, secrets or raw causes.
     * @example
     * const unbound = new KernelError({ module: 'ecommerce', reason: 'provider-unavailable', capability: 'records' });
     */
    constructor(fields: KernelErrorFields) {
        super(fields);
        if (fields.reason === 'provider-unavailable' && fields.capability !== undefined)
            Object.defineProperty(this, 'message', {
                configurable: true,
                writable: true,
                value: `Module ${fields.module} requires capability ${fields.capability}, but it is not bound to a provider in the module list. List a provider module for ${fields.capability} and bind it explicitly.`,
            });
    }
}

/**
 * No permissive default. Admission verifies provenance, not just the manifest's self-assertion.
 * Both methods refuse by failing with `KernelError`, for example with reason `denied` or `assurance-unmet`.
 *
 * @since 0.0.1
 * @example
 * yield* (yield* KernelAuthority).authorize(caller, operation, manifest);
 */
export class KernelAuthority extends Context.Tag('@eventiva/contracts/KernelAuthority')<
    KernelAuthority,
    {
        /** Verify manifest provenance before kernel admission; self-declared trust is not evidence. */
        readonly admit: (manifest: KernelManifest) => Effect.Effect<void, KernelError>;
        /** Recheck this caller's authority for the exact lifecycle operation and manifest; admission alone is insufficient. */
        readonly authorize: (
            caller: CallerIdentity,
            operation: LifecycleOperation,
            manifest: KernelManifest
        ) => Effect.Effect<void, KernelError>;
    }
>() {}
