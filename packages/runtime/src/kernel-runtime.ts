/**
 * @file packages/runtime/src/kernel-runtime.ts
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

import { Caller } from '@eventiva/contracts/caller';
import {
    HookDenied,
    HookProducer,
    HookProducerPolicy,
    type HookOutboxFailure,
    type HookProducerBinding,
    type HookProducerTarget,
} from '@eventiva/contracts/hook';
import {
    KernelManifest,
    ModuleId,
    PlatformComposition,
    type LifecycleOperation,
    type ModuleState,
    type ProviderBinding,
    type ReadyReceipt,
    type UpdateResult,
} from '@eventiva/contracts/module-manifest';
import { KernelAuthority, KernelError } from '@eventiva/contracts/module-policy';
import { Cause, Context, Deferred, Effect, ExecutionStrategy, Exit, Layer, Option, Order, Schema, Scope } from 'effect';

/** A provider value is accessible only through the consumer's exact service Schema. */
export interface KernelProvider {
    /** Validate the retained service against the consumer's exact schema before exposing it. */
    readonly resolve: <A, I>(schema: Schema.Schema<A, I>) => Effect.Effect<A, KernelError>;
}

/** Validate the producer contract before publication; retain its decoded service, not its wire encoding. */
export const kernelProvider = <A, I>(
    schema: Schema.Schema<A, I>,
    value: NoInfer<A>
): Effect.Effect<KernelProvider, KernelError> =>
    Schema.validate(schema, { onExcessProperty: 'error' })(value).pipe(
        Effect.mapError(
            /** Hide schema details behind a stable provider contract error. */ () =>
                error('<provider>', 'invalid-contract')
        ),
        Effect.map(
            /** Retain the validated service for subsequent consumer-specific checks. */ (service): KernelProvider => ({
                /** Resolve only if the retained service also satisfies the requesting consumer. */
                resolve: (consumer) =>
                    Schema.validate(consumer, { onExcessProperty: 'error' })(service).pipe(
                        Effect.mapError(
                            /** Do not expose consumer schema diagnostics through the kernel. */ () =>
                                error('<provider>', 'invalid-contract')
                        )
                    ),
            })
        )
    );

/** Per-module access is restricted to explicitly bound, version-checked requirements. */
export class KernelEnvironment extends Context.Tag('@eventiva/runtime/KernelEnvironment')<
    KernelEnvironment,
    {
        /** Resolve a declared binding to a live provider and validate its value for this consumer. */
        readonly resolve: <A, I>(requirement: string, schema: Schema.Schema<A, I>) => Effect.Effect<A, KernelError>;
    }
>() {}

/**
 * A trusted module's scoped services. All acquired resources must have scope finalizers.
 * install may apply only coordinated additive migrations; no lifecycle hook deletes data.
 * ready verifies health; platform-ready delivery belongs to the receipt, not activation.
 */
export class KernelModule extends Context.Tag('@eventiva/runtime/KernelModule')<
    KernelModule,
    {
        readonly providers: ReadonlyMap<string, KernelProvider>;
        readonly install: Effect.Effect<void, KernelError>;
        readonly activate: Effect.Effect<void, KernelError>;
        readonly ready: Effect.Effect<void, KernelError>;
        readonly deactivate: Effect.Effect<void, KernelError>;
    }
>() {}

/** Trusted executable definition paired with a validated manifest and mutation-free preflight. */
export interface ModuleDefinition {
    /** Exact wire contract; register/update still validate all runtime constraints before use. */
    readonly manifest: KernelManifest;
    readonly layer: Layer.Layer<KernelModule, KernelError, KernelEnvironment>;
    /** Preflight only: Config, secret-safe admission and resource compatibility; no mutation. */
    readonly validate: Effect.Effect<void, KernelError>;
    /** Explicit hot-compatibility declaration naming exactly the previous version. */
    readonly compatibleWith?: string;
}

/** Public registry observation; deliberately excludes generation and resource ownership. */
export interface KernelSnapshot {
    readonly module: string;
    readonly version: string;
    readonly state: ModuleState;
}

/** Scoped process-local generation pin that prevents lifecycle mutation until released. */
export interface WorkflowLease {
    readonly module: string;
    readonly version: string;
    readonly generation: number;
}

/** Trusted, explicitly composed journal; keep its policy, tenant-captured producer and UUID source out of plugin context. */
export class KernelProducer extends Context.Tag('@eventiva/runtime/KernelProducer')<
    KernelProducer,
    {
        readonly producer: typeof HookProducer.Service;
        readonly policy: typeof HookProducerPolicy.Service;
        readonly requestId: Effect.Effect<string, HookOutboxFailure>;
    }
>() {}

/** Mutation-owner context for policy binding and callback idempotency/status, never a caller-supplied projection.
 * A null request denotes local-only operation or mandatory cleanup without durable admission, not replay permission.
 * Callback implementations namespace the request by callback slot; status reconciliation never invokes them again.
 */
export class KernelMutation extends Context.Tag('@eventiva/runtime/KernelMutation')<
    KernelMutation,
    { readonly request: string | null; readonly projection: HookProducerBinding['projection'] }
>() {}

type Operation<A = void> = Effect.Effect<A, KernelError, Caller>;

/** Administrative lifecycle only. Business execution still goes through ActionHost. */
export class Kernel extends Context.Tag('@eventiva/runtime/Kernel')<
    Kernel,
    {
        /** Admit and register a definition whose removal belongs to the caller's scope. */
        readonly register: (
            definition: ModuleDefinition
        ) => Effect.Effect<KernelManifest, KernelError, Caller | Scope.Scope>;
        /** Check dependency planning and mutation-free preflight before installation. */
        readonly validate: (id: string) => Operation;
        /** Build scoped services and run only supported online installation hooks. */
        readonly install: (id: string) => Operation;
        /** Activate installed services only while their dependencies are live. */
        readonly activate: (id: string) => Operation;
        readonly ready: Operation<ReadyReceipt>;
        /** Stop live services when no live dependent or workflow lease blocks disposal. */
        readonly deactivate: (id: string) => Operation;
        /** Remove a nonlive, nonretired registration after authorization. */
        readonly unregister: (id: string) => Operation;
        /** Retire an installed, inactive or failed module without deleting its data. */
        readonly retire: (id: string) => Operation;
        /** Stage a compatible replacement or return an explicit restart requirement. */
        readonly update: (id: string, definition: ModuleDefinition) => Operation<UpdateResult>;
        /** Restart a failed module locally; this does not reconcile journal ambiguity. */
        readonly recover: (id: string) => Operation;
        /** Exact wire contract, validated before registry mutation. */
        readonly compose: (
            composition: PlatformComposition,
            definitions: ReadonlyArray<ModuleDefinition>
        ) => Effect.Effect<ReadyReceipt, KernelError, Caller | Scope.Scope>;
        /** Authorize the consumer and return its exact version-checked provider binding. */
        readonly resolve: (consumer: string, requirement: string) => Operation<ProviderBinding>;
        /** Pin a ready generation for the caller's scope; reject degraded or closing kernels. */
        readonly workflow: (id: string) => Effect.Effect<WorkflowLease, KernelError, Caller | Scope.Scope>;
        readonly snapshot: Effect.Effect<ReadonlyArray<KernelSnapshot>>;
        /** Sticky recovery status survives module removal; only a rebuilt incarnation can resume ordinary mutation. */
        readonly durability: Effect.Effect<{
            readonly state: 'local' | 'healthy' | 'recovery-required';
            readonly unconfirmed: ReadonlyArray<string>;
        }>;
    }
>() {}

/** Private resource ownership for one built module service and its finalizers. */
interface Running {
    readonly scope: Scope.CloseableScope;
    readonly service: Context.Tag.Service<KernelModule>;
}
/** Mutable registration identity retained across hot replacement and scope cleanup. */
interface Entry {
    manifest: KernelManifest;
    definition: ModuleDefinition;
    state: ModuleState;
    running: Running | undefined;
    installed: boolean;
}

/** Construct a stable module-scoped failure without retaining underlying diagnostic payloads. */
const error = (module: string, reason: KernelError['reason']) => new KernelError({ module, reason });
const strict = { onExcessProperty: 'error' } as const;
/** Decode a strict wire contract and expose only the kernel's public contract failure. */
const decode = <A, I>(schema: Schema.Schema<A, I>, value: NoInfer<I>) =>
    Schema.decode(
        schema,
        strict
    )(value).pipe(
        Effect.mapError(
            /** Replace decoder diagnostics with a stable public reason. */ () =>
                error('<contract>', 'invalid-contract')
        )
    );
/** Detach validated wire metadata without cloning executable services or requiring platform globals. */
const copyManifest = (manifest: KernelManifest): KernelManifest => ({
    ...manifest,
    dependencies: manifest.dependencies.map(/** Detach an exact dependency pin. */ (item) => ({ ...item })),
    provides: manifest.provides.map(/** Detach a named provider declaration. */ (item) => ({ ...item })),
    requires: manifest.requires.map(/** Detach a consumer capability requirement. */ (item) => ({ ...item })),
    migrations: manifest.migrations.map(/** Detach migration admission metadata. */ (item) => ({ ...item })),
});
/** Check exact identifier uniqueness without normalizing or mutating caller input. */
const unique = (names: ReadonlyArray<string>) => new Set(names).size === names.length;
/** Identify states whose running services may satisfy consumers. */
const live = (entry: Entry) => entry.state === 'active' || entry.state === 'ready';
/** Combine declared dependency pins with explicit provider edges for graph traversal. */
const dependencies = (manifest: KernelManifest, bindings: ReadonlyArray<ProviderBinding>) => [
    ...manifest.dependencies.map(/** Preserve each exact declared dependency identifier. */ ({ id }) => id),
    ...bindings
        .filter(/** Include only bindings owned by this consumer. */ ({ consumer }) => consumer === manifest.id)
        .map(/** Add the provider as a dependency edge. */ ({ provider }) => provider),
];

type KernelOutcome = 'succeeded' | 'failed' | 'interrupted' | 'emitted' | 'unchanged' | 'updated' | 'restart-required';

/**
 * Annotate lifecycle outcomes without changing results or exporting raw failure causes.
 *
 * Operation observations only; central telemetry sanitizes Exit causes before export.
 */
const kernelSpan = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    name: `kernel.${LifecycleOperation | 'compose' | 'preflight' | 'release' | 'provider.select' | 'workflow.acquire' | 'workflow.release'}`,
    /** Classify a successful result without inspecting failures. */
    outcome: (value: A) => KernelOutcome = /** Default successful operations to the common outcome. */ () => 'succeeded'
) =>
    effect.pipe(
        Effect.onExit(
            /** Distinguish interruption from failure while leaving the original exit untouched. */ (exit) =>
                Effect.annotateCurrentSpan(
                    'eventiva.kernel.outcome',
                    Exit.isSuccess(exit)
                        ? outcome(exit.value)
                        : Cause.isInterruptedOnly(exit.cause)
                          ? 'interrupted'
                          : 'failed'
                )
        ),
        Effect.withSpan(name, { captureStackTrace: false })
    );

/** A lifecycle or platform-ready provenance fact bound to one producer attempt. */
type Projection = HookProducerBinding['projection'];
/** The module-lifecycle member of the provenance union. */
type LifecycleProjection = Extract<Projection, { readonly kind: 'module.lifecycle' }>;
/** Mutation-owner context supplied to module callbacks and producer policy. */
type Mutation = typeof KernelMutation.Service;

/** Mutable registry, lease and durability state owned by one built KernelLive layer; never shared between layers. */
interface KernelState {
    readonly runtimeId: string;
    readonly authority: typeof KernelAuthority.Service;
    readonly journal: Option.Option<typeof KernelProducer.Service>;
    readonly mutex: Effect.Semaphore;
    readonly entries: Map<string, Entry>;
    readonly unconfirmed: Set<string>;
    bindings: ReadonlyArray<ProviderBinding>;
    generation: number;
    readyGeneration: number;
    leases: number;
    closing: number;
    drained: Deferred.Deferred<void>;
    degraded: boolean;
}

/** One lifecycle transition: its operation, target state, generation advance, source state and candidate manifest. */
interface Transition {
    readonly operation: LifecycleOperation;
    readonly to: ModuleState | null;
    readonly advance?: boolean;
    readonly from?: ModuleState | null;
    readonly manifest?: KernelManifest;
}

/**
 * Derive lifecycle provenance while holding the mutation lock, including removal and candidate version.
 *
 * @param k - The kernel state whose current generation the fact names.
 * @param entry - The registration whose state and manifest are the defaults.
 * @param transition - The transition; omitted source state and manifest default to the entry's.
 * @returns The module-lifecycle projection for this transition.
 */
const projection = (k: KernelState, entry: Entry, transition: Transition): Projection => {
    const manifest = transition.manifest ?? entry.manifest;
    return {
        kind: 'module.lifecycle',
        operation: transition.operation,
        identity: {
            module: manifest.id,
            version: manifest.version,
            generation: k.generation + Number(transition.advance ?? false),
        },
        from: transition.from === undefined ? entry.state : transition.from,
        to: transition.to,
    };
};
/**
 * Compare every provenance field of two module-lifecycle facts.
 *
 * @param left - One lifecycle fact.
 * @param right - The other lifecycle fact.
 * @returns True only when operation, states and identity all agree.
 */
const sameLifecycle = (left: LifecycleProjection, right: LifecycleProjection) =>
    left.operation === right.operation &&
    left.from === right.from &&
    left.to === right.to &&
    left.identity.module === right.identity.module &&
    left.identity.version === right.identity.version &&
    left.identity.generation === right.identity.generation;
/**
 * Reject a host binding that contradicts the exact transition owned by this kernel.
 *
 * @param left - The binding's projection.
 * @param right - The kernel-owned projection.
 * @returns True only when both facts have the same kind and identical provenance.
 */
const sameProjection = (left: Projection, right: Projection) =>
    left.kind === 'platform.ready' && right.kind === 'platform.ready'
        ? left.runtimeId === right.runtimeId && left.generation === right.generation
        : left.kind === 'module.lifecycle' && right.kind === 'module.lifecycle' && sameLifecycle(left, right);
/**
 * Name the producer target for a fact without exposing module internals.
 *
 * @param fact - The kernel-owned projection.
 * @returns The platform generation or module/operation target.
 */
const producerTarget = (fact: Projection): HookProducerTarget =>
    fact.kind === 'platform.ready'
        ? { kind: fact.kind, generation: fact.generation }
        : {
              kind: fact.kind,
              module: fact.identity.module,
              operation: fact.operation,
          };
/**
 * Keep the host policy but require its binding to match the kernel-owned fact exactly.
 *
 * @param configured - The trusted producer captured at layer construction.
 * @param fact - The kernel-owned projection.
 * @returns A policy whose bind fails on conflicting provenance.
 */
const boundPolicy = (configured: typeof KernelProducer.Service, fact: Projection) =>
    HookProducerPolicy.of({
        ...configured.policy,
        /** Tenant/purpose/profile remain host-owned; the kernel alone fixes the transition identity. */
        bind: (tenant, runtime, incarnation, boundTarget) =>
            configured.policy.bind(tenant, runtime, incarnation, boundTarget).pipe(
                Effect.filterOrFail(
                    /** Field order is irrelevant; every actual provenance field must agree. */ (binding) =>
                        sameProjection(binding.projection, fact),
                    /** Conflicting provenance never authorizes callbacks. */ () =>
                        new HookDenied({ reason: 'policy-denied' })
                )
            ),
    });

/** One admission attempt: its fact, whether it is mandatory teardown, and the latest mutation context it created. */
interface Admission {
    readonly fact: Projection;
    readonly mandatory: boolean;
    mutation: Mutation;
}

/**
 * Validate retained projection before granting first callback execution.
 *
 * @param k - The kernel state recording unconfirmed requests.
 * @param configured - The trusted producer captured at layer construction.
 * @param admission - The attempt whose mutation context is updated once a request id exists.
 * @returns The admitted mutation context.
 */
const admitIntent = (k: KernelState, configured: typeof KernelProducer.Service, admission: Admission) =>
    Effect.gen(
        /**
         * Bind policy to core state, then require fresh admission rather than replaying any duplicate.
         *
         * Once outcome is ambiguous, ordinary callbacks stay fenced until reconciliation instead of retrying admission.
         */ function* () {
            if (k.degraded && !admission.mandatory) return yield* error('<platform>', 'recovery-required');
            const request = yield* configured.requestId;
            admission.mutation = { request, projection: admission.fact };
            const result = yield* configured.producer
                .begin(request, producerTarget(admission.fact))
                .pipe(
                    Effect.provideService(HookProducerPolicy, boundPolicy(configured, admission.fact)),
                    Effect.provideService(KernelMutation, admission.mutation)
                );
            k.unconfirmed.add(request);
            if (!result.fresh || !sameProjection(result.attempt.binding.projection, admission.fact))
                return yield* error('<platform>', 'recovery-required');
            return admission.mutation;
        }
    );

/** Mandatory cleanup cannot fail admission; missing evidence yields an explicitly unadmitted context. */
function begin(k: KernelState, fact: Projection, mandatory: true): Effect.Effect<Mutation>;
/** Ordinary mutation requires fresh durable intent before any callback can execute. */
function begin(k: KernelState, fact: Projection, mandatory?: boolean): Effect.Effect<Mutation, KernelError>;
/**
 * Persist intent before callbacks; mandatory teardown alone may proceed visibly without admission.
 *
 * @param k - The kernel state holding the optional journal and recovery fence.
 * @param fact - The kernel-owned projection to admit.
 * @param mandatory - Whether this is teardown that must proceed without durable admission.
 * @returns The mutation context for the transition's callbacks.
 */
function begin(k: KernelState, fact: Projection, mandatory = false) {
    return Effect.gen(
        /**
         * Journal opt-out returns an unadmitted context; otherwise admission failure is sticky.
         *
         * Journal opt-out is distinct from failed admission; only the former may omit intent during ordinary work.
         */ function* () {
            const admission: Admission = { fact, mandatory, mutation: { request: null, projection: fact } };
            if (Option.isNone(k.journal)) return admission.mutation;
            return yield* admitIntent(k, k.journal.value, admission).pipe(
                Effect.catchAllCause(
                    /**
                     * A failed admission can have lost its acknowledgement; never infer absence or replay.
                     *
                     * Mandatory cleanup still runs, but its null request prevents later confirmation from fabricating
                     * evidence.
                     */ () => {
                        k.degraded = true;
                        if (admission.mutation.request !== null) k.unconfirmed.add(admission.mutation.request);
                        return admission.mandatory
                            ? Effect.succeed({ ...admission.mutation, request: null })
                            : Effect.fail(error('<platform>', 'recovery-required'));
                    }
                )
            );
        }
    );
}
/**
 * Supply a stable key; release wrappers retain masked entry while ordinary module callbacks restore cancellation.
 *
 * @param k - The kernel state whose recovery fence a failed admitted callback sets.
 * @param effect - The module callback.
 * @param mutation - The mutation context provided to the callback.
 * @param interruptible - Whether ordinary cancellation is restored around the callback.
 * @returns The callback with its mutation context and sticky failure fence.
 */
const callback = <A, E, R>(k: KernelState, effect: Effect.Effect<A, E, R>, mutation: Mutation, interruptible = true) =>
    (interruptible ? Effect.interruptible(effect) : effect).pipe(
        Effect.provideService(KernelMutation, mutation),
        Effect.onError(
            /** Callback failure does not prove absence of external side effects. */ () =>
                Effect.sync(
                    /**
                     * Make callback ambiguity sticky for the lifetime of this kernel incarnation.
                     *
                     * A callback failure cannot establish that its external side effects were rolled back.
                     */ () => {
                        if (mutation.request !== null) k.degraded = true;
                    }
                )
        )
    );
/**
 * Confirm exactly where state commits, independently of later cleanup or public return values.
 *
 * @param k - The kernel state holding the journal and unconfirmed requests.
 * @param mutation - The admitted mutation context to confirm.
 * @returns Success once the producer reports the attempt committed.
 */
const confirm = (k: KernelState, mutation: Mutation): Effect.Effect<void, KernelError> =>
    Effect.gen(
        /**
         * Never fabricate a fact for mandatory teardown that lacked durable admission.
         *
         * Neither journal opt-out nor the mandatory-cleanup fallback grants durable intent that may be confirmed.
         */ function* () {
            const journal = k.journal;
            if (mutation.request === null || Option.isNone(journal)) return;
            const status = yield* journal.value.producer.confirm(mutation.request).pipe(
                Effect.provideService(HookProducerPolicy, journal.value.policy),
                Effect.provideService(KernelMutation, mutation),
                Effect.catchAllCause(
                    /**
                     * Commit acknowledgement loss requires reconciliation, not callback replay.
                     *
                     * Preserve the recovery fence even when the caller handles this typed failure.
                     */ () => {
                        k.degraded = true;
                        return Effect.fail(error('<platform>', 'recovery-required'));
                    }
                )
            );
            if (status !== 'committed') {
                k.degraded = true;
                return yield* error('<platform>', 'recovery-required');
            }
            k.unconfirmed.delete(mutation.request);
        }
    );
/**
 * Invalidate ready generations even after journal failure; readiness never survives a committed mutation.
 *
 * @param k - The kernel state whose generation and ready entries change.
 * @returns Success once every ready entry is demoted to active.
 */
const changed = (k: KernelState): Effect.Effect<void> =>
    Effect.gen(
        /**
         * Internal invalidation cannot undo the mutation that made readiness stale.
         *
         * Readiness describes the whole composition; one committed mutation invalidates every ready entry.
         */ function* () {
            k.generation += 1;
            k.readyGeneration = -1;
            for (const entry of k.entries.values()) {
                if (entry.state !== 'ready') continue;
                const mutation = yield* begin(k, projection(k, entry, { operation: 'ready', to: 'active' }), true);
                entry.state = 'active';
                yield* confirm(k, mutation).pipe(
                    Effect.catchAll(
                        /** Preserve physical invalidation while exposing sticky recovery status. */ () => Effect.void
                    )
                );
            }
        }
    );
/**
 * Advance the process-local generation with its primary fact ordered before derived invalidations.
 *
 * @param k - The kernel state to confirm against.
 * @param mutation - The primary mutation context.
 * @param advance - Whether the committed state change invalidates readiness.
 * @returns Success once confirmed; invalidation runs even when confirmation fails.
 */
const committed = (k: KernelState, mutation: Mutation, advance = false): Effect.Effect<void, KernelError> =>
    Effect.gen(
        /**
         * Always invalidate readiness, including when confirmation fails after the state write.
         *
         * Capture failure as data so invalidation runs before the confirmation failure is propagated.
         */ function* () {
            const result = yield* Effect.exit(confirm(k, mutation));
            if (advance) yield* changed(k);
            if (Exit.isFailure(result)) return yield* result;
        }
    );
/**
 * Keep admission and state/confirmation boundaries atomic to interruption, but restore module callbacks.
 *
 * @param k - The kernel state holding the lifecycle mutex.
 * @param effect - The public lifecycle operation.
 * @returns The operation serialized under the lifecycle lock.
 */
const serialized = <A, E, R>(k: KernelState, effect: Effect.Effect<A, E, R>) =>
    k.mutex.withPermits(1)(
        effect.pipe(
            Effect.uninterruptible,
            Effect.onError(
                /** Unsettled intent is never permission to repeat an interrupted public operation. */ () =>
                    Effect.sync(
                        /**
                         * Preserve ambiguity even for a later phase that failed before its own callback.
                         *
                         * The public operation can fail after another phase created intent; fence on outstanding work,
                         * not only this error.
                         */ () => {
                            if (k.unconfirmed.size > 0) k.degraded = true;
                        }
                    )
            )
        )
    );
/**
 * Read the selected registry at execution time, failing for absent identifiers.
 *
 * @param k - The kernel state whose registry is the default.
 * @param id - The module identifier.
 * @param registry - The registry view to read.
 * @returns The registration current when the effect runs.
 */
const lookup = (k: KernelState, id: string, registry: ReadonlyMap<string, Entry> = k.entries) =>
    Effect.suspend(
        /**
         * Avoid capturing an entry before its serialized operation executes.
         *
         * Registry replacement may happen before this suspended lookup runs; resolve from the execution-time view.
         */ () => {
            const entry = registry.get(id);
            return entry === undefined ? Effect.fail(error(id, 'missing')) : Effect.succeed(entry);
        }
    );
/**
 * Check the current caller against the captured host authority and exact manifest.
 *
 * @param k - The kernel state holding the captured authority.
 * @param entry - The registration being operated on.
 * @param operation - The lifecycle operation to authorize.
 * @returns Success when the current caller may perform the operation.
 */
const authorize = (k: KernelState, entry: Entry, operation: LifecycleOperation) =>
    Effect.gen(
        /**
         * Caller identity remains operation-scoped rather than construction-scoped.
         *
         * Authority may inspect or retain its view, but cannot rewrite later planning or disposal.
         */ function* () {
            const caller = yield* Caller;
            yield* k.authority.authorize(caller, operation, copyManifest(entry.manifest));
        }
    );
/**
 * Reject ordinary mutations during ambiguity, disposal or active workflow leases.
 *
 * @param k - The kernel state holding the recovery fence, closing barrier and lease count.
 * @returns Success only when ordinary mutation is currently permitted.
 */
const mutable = (k: KernelState) =>
    k.degraded
        ? Effect.fail(error('<platform>', 'recovery-required'))
        : k.closing
          ? Effect.fail(error('<platform>', 'invalid-state'))
          : k.leases > 0
            ? Effect.fail(error('<platform>', 'workflow-active'))
            : Effect.void;
/**
 * Check that dependency, provider, requirement and migration identifiers are each unique within a manifest.
 *
 * @param manifest - The decoded manifest.
 * @returns True when no declaration list repeats an identifier.
 */
const declarationsUnique = (manifest: KernelManifest) =>
    unique(manifest.dependencies.map(/** Use dependency identifiers as uniqueness keys. */ ({ id }) => id)) &&
    unique(manifest.provides.map(/** Provider instance names are unique within the module. */ ({ name }) => name)) &&
    unique(manifest.requires.map(/** Requirement names distinguish consumer binding slots. */ ({ name }) => name)) &&
    unique(manifest.migrations.map(/** Migration identifiers cannot repeat within a manifest. */ ({ id }) => id));
/**
 * Reject unsupported execution isolation and duplicate declarations before publication.
 *
 * @param k - The kernel state holding the captured authority.
 * @param manifest - The decoded manifest.
 * @returns Success when the host admits the manifest and its declarations are unique.
 */
const admitted = (k: KernelState, manifest: KernelManifest) =>
    Effect.gen(
        /**
         * Require host admission in addition to trusted manifest declarations.
         *
         * A self-declared isolation mode is not an actual sandbox. No executable fallback.
         */ function* () {
            if (manifest.trust === 'untrusted') return yield* error(manifest.id, 'untrusted');
            if (manifest.isolation !== 'in-process') return yield* error(manifest.id, 'isolation-unavailable');
            yield* k.authority.admit(copyManifest(manifest));
            if (!declarationsUnique(manifest)) return yield* error(manifest.id, 'duplicate');
        }
    );

/** The registry view a provider selection reads: an unpublished candidate, an overlay registry and planned bindings. */
interface SelectionView {
    readonly candidate?: Entry;
    readonly registry?: ReadonlyMap<string, Entry>;
    readonly bindings?: ReadonlyArray<ProviderBinding>;
}

/**
 * Resolve exactly one declared requirement binding and verify its capability/version pin.
 *
 * @param k - The kernel state whose registry and bindings are the defaults.
 * @param consumer - The consuming module identifier.
 * @param requirement - The consumer's requirement slot.
 * @param view - The candidate, registry and bindings to select from instead of the published ones.
 * @returns The unique binding and its provider registration.
 */
const selected = (k: KernelState, consumer: string, requirement: string, view: SelectionView = {}) => {
    const registry = view.registry ?? k.entries;
    const selectionBindings = view.bindings ?? k.bindings;
    return Effect.gen(
        /**
         * Selection checks contracts only; service liveness is checked by resolution.
         *
         * Explicit binding and exact capability versions prevent inferred provider authority.
         */ function* () {
            const entry = view.candidate ?? (yield* lookup(k, consumer));
            const required = entry.manifest.requires.find(
                /** Match the consumer's declared requirement slot. */ ({ name }) => name === requirement
            );
            const matches = selectionBindings.filter(
                /** Restrict binding lookup to this consumer and requirement pair. */
                (binding) => binding.consumer === consumer && binding.requirement === requirement
            );
            if (required === undefined) return yield* error(consumer, 'undeclared-dependency');
            const [binding] = matches;
            if (binding === undefined) return yield* error(consumer, 'provider-unavailable');
            if (matches.length > 1) return yield* error(consumer, 'provider-ambiguous');
            const provider = registry.get(binding.provider);
            if (provider === undefined) return yield* error(consumer, 'provider-unavailable');
            const declaration = provider.manifest.provides.find(
                /** Locate the explicitly selected provider instance. */ ({ name }) => name === binding.instance
            );
            if (declaration === undefined) return yield* error(consumer, 'provider-unavailable');
            if (declaration.capability !== required.capability || declaration.version !== required.version)
                return yield* error(consumer, 'capability-version');
            return { binding, provider };
        }
    ).pipe(
        /** Observe selection without altering its contract failures. */ (effect) =>
            kernelSpan(effect, 'kernel.provider.select')
    );
};

/** Private traversal state for one dependency plan: the overlay registry, bindings and dependency-first output. */
interface PlanWalk {
    readonly all: ReadonlyMap<string, Entry>;
    readonly bindings: ReadonlyArray<ProviderBinding>;
    readonly ordered: Array<string>;
    readonly visiting: Set<string>;
    readonly visited: Set<string>;
    readonly path: Array<string>;
}
/** One open node on the explicit traversal stack and the index of the next dependency edge it follows. */
interface PlanFrame {
    readonly id: string;
    readonly edges: ReadonlyArray<string>;
    next: number;
}

/**
 * Reject bindings whose consumer is absent or lacks the bound requirement slot.
 *
 * @param all - The overlay registry.
 * @param plannedBindings - The bindings to check.
 * @returns Success when every binding names a declared consumer slot.
 */
const checkBindings = (all: ReadonlyMap<string, Entry>, plannedBindings: ReadonlyArray<ProviderBinding>) =>
    Effect.gen(
        /** Check every binding before traversal so no partial plan is produced. */ function* () {
            for (const binding of plannedBindings) {
                const consumer = all.get(binding.consumer);
                if (
                    consumer === undefined ||
                    !consumer.manifest.requires.some(
                        /** Reject bindings to undeclared consumer slots. */ ({ name }) => name === binding.requirement
                    )
                )
                    return yield* error(binding.consumer, 'invalid-contract');
            }
        }
    );
/**
 * Validate one node and open it on the traversal path, or skip it when already completed.
 *
 * @param k - The kernel state used for provider selection.
 * @param walk - The traversal state.
 * @param id - The module identifier to enter.
 * @returns The opened frame, or none for an already visited node.
 */
const enterNode = (k: KernelState, walk: PlanWalk, id: string) =>
    Effect.gen(
        /**
         * Validate each node before adding it to dependency-first output.
         *
         * The active path distinguishes a real cycle from an already completed shared dependency.
         */ function* () {
            if (walk.visiting.has(id))
                return yield* new KernelError({
                    module: id,
                    reason: 'cycle',
                    cycle: [...walk.path.slice(walk.path.indexOf(id)), id],
                });
            if (walk.visited.has(id)) return Option.none<PlanFrame>();
            const entry = walk.all.get(id);
            if (entry === undefined || entry.state === 'retired') return yield* error(id, 'missing');
            walk.visiting.add(id);
            walk.path.push(id);
            for (const dependency of entry.manifest.dependencies) {
                const target = walk.all.get(dependency.id);
                if (target === undefined) return yield* error(id, 'dependency-missing');
                if (target.manifest.version !== dependency.version) return yield* error(id, 'dependency-version');
            }
            for (const requirement of entry.manifest.requires) {
                yield* selected(k, id, requirement.name, {
                    candidate: entry,
                    registry: walk.all,
                    bindings: walk.bindings,
                });
            }
            return Option.some<PlanFrame>({ id, edges: dependencies(entry.manifest, walk.bindings), next: 0 });
        }
    );
/**
 * Close a node whose dependencies are all complete and append it to dependency-first output.
 *
 * @param walk - The traversal state.
 * @param id - The completed module identifier.
 */
const finishNode = (walk: PlanWalk, id: string) => {
    walk.path.pop();
    walk.visiting.delete(id);
    walk.visited.add(id);
    walk.ordered.push(id);
};
/**
 * Traverse exact dependency edges once from one root with an explicit stack, retaining the active path for cycles.
 *
 * @param k - The kernel state used for provider selection.
 * @param walk - The traversal state shared by every root.
 * @param root - The root module identifier.
 * @param bound - The node-plus-edge count; each step opens one edge or closes one node, so it is never exceeded.
 * @returns Success once every node reachable from the root is ordered.
 */
const traverse = (k: KernelState, walk: PlanWalk, root: string, bound: number) =>
    Effect.gen(
        /** Follow the next unvisited edge of the innermost open node, or close it when none remain. */ function* () {
            const stack: Array<PlanFrame> = [];
            const first = yield* enterNode(k, walk, root);
            if (Option.isSome(first)) stack.push(first.value);
            for (let step = 0; step < bound; step += 1) {
                const frame = stack.at(-1);
                if (frame === undefined) return;
                const edge = frame.edges[frame.next];
                if (edge === undefined) {
                    stack.pop();
                    finishNode(walk, frame.id);
                    continue;
                }
                frame.next += 1;
                const next = yield* enterNode(k, walk, edge);
                if (Option.isSome(next)) stack.push(next.value);
            }
            return yield* Effect.dieMessage('Kernel dependency traversal exceeded its node and edge bound.');
        }
    );
/**
 * Validate all graph edges and return dependency-first order without publishing candidates.
 *
 * @param k - The kernel state whose registry and bindings are the defaults.
 * @param candidate - A private replacement overlaid on the registry.
 * @param registry - The registry to plan.
 * @param plannedBindings - The bindings to plan.
 * @returns Every nonretired module identifier, dependencies first.
 */
const plan = (
    k: KernelState,
    candidate?: Entry,
    registry: ReadonlyMap<string, Entry> = k.entries,
    plannedBindings: ReadonlyArray<ProviderBinding> = k.bindings
) =>
    Effect.gen(
        /**
         * Overlay a replacement privately so incompatibility cannot mutate the registry.
         *
         * A private overlay lets hot-update planning include every existing consumer.
         */ function* () {
            const all = new Map(registry);
            if (candidate !== undefined) all.set(candidate.manifest.id, candidate);
            yield* checkBindings(all, plannedBindings);
            const walk: PlanWalk = {
                all,
                bindings: plannedBindings,
                ordered: [],
                visiting: new Set(),
                visited: new Set(),
                path: [],
            };
            const bound = [...all.values()].reduce(
                /** Count one close per node plus one step per dependency edge, and one final empty-stack check. */ (
                    total,
                    entry
                ) => total + dependencies(entry.manifest, plannedBindings).length + 1,
                1
            );
            for (const [id, entry] of all) if (entry.state !== 'retired') yield* traverse(k, walk, id, bound);
            return walk.ordered;
        }
    );
/**
 * Preserve interruption while redacting module callback failures and defects.
 *
 * @param id - The module the failure is attributed to.
 * @param effect - The module callback.
 * @returns The callback with every non-interruption failure replaced by a stable module failure.
 */
const guardFailure = <A, E, R>(id: string, effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
        Effect.catchAllCause(
            /** Do not turn cancellation into an ordinary module failure. */ (cause) =>
                Cause.isInterruptedOnly(cause) ? Effect.interrupt : Effect.fail(error(id, 'module-failed'))
        )
    );
/**
 * Run interruptible validation without allocating module services or mutating lifecycle state.
 *
 * @param entry - The registration whose preflight runs.
 * @returns Success, or a migration-required or invalid-config failure.
 */
const preflight = (entry: Entry) =>
    entry.definition.validate.pipe(
        Effect.interruptible,
        Effect.catchAllCause(
            /**
             * Preserve only actionable migration status from private validation diagnostics.
             *
             * Cancellation is control flow; all other details remain behind public kernel reasons.
             */ (cause) => {
                if (Cause.isInterruptedOnly(cause)) return Effect.interrupt;
                const failure = Cause.failureOption(cause);
                return Effect.fail(
                    error(
                        entry.manifest.id,
                        Option.isSome(failure) && failure.value.reason === 'migration-required'
                            ? 'migration-required'
                            : 'invalid-config'
                    )
                );
            }
        ),
        /** Observe validation without exposing its underlying cause. */ (effect) =>
            kernelSpan(effect, 'kernel.preflight')
    );
/**
 * Once entered, close the private scope after deactivation, preferring the hook's failure if both fail.
 *
 * @param id - The module the failure is attributed to.
 * @param running - The built services and their private scope.
 * @returns Success once deactivation and every owned finalizer have run.
 */
const release = (id: string, running: Running) =>
    Effect.uninterruptibleMask(
        /** Permit cancellation only around the module hook, not release entry or resource finalizers. */ () =>
            Effect.gen(
                /**
                 * Capture both exits so deactivation failure cannot skip owned finalizers.
                 *
                 * Finalizers run even when deactivation fails or is interrupted.
                 */ function* () {
                    const result = yield* Effect.exit(
                        Effect.interruptible(guardFailure(id, running.service.deactivate))
                    );
                    const closed = yield* Effect.exit(guardFailure(id, Scope.close(running.scope, Exit.void)));
                    if (Exit.isFailure(result)) return yield* result;
                    if (Exit.isFailure(closed)) return yield* closed;
                }
            )
    ).pipe(
        /** Observe disposal without replacing the release result. */ (effect) => kernelSpan(effect, 'kernel.release')
    );
/**
 * Best-effort release for an unpublished candidate, logging typed cleanup failure.
 *
 * @param id - The module the failure is attributed to.
 * @param running - The unpublished candidate's services.
 * @returns Success even when release fails, after logging the failure.
 */
const cleanup = (id: string, running: Running) =>
    release(id, running).pipe(
        Effect.catchAll(
            /** Keep the original preparation failure while making cleanup failure observable. */ () =>
                Effect.logError('Kernel scope cleanup failed', { module: id, reason: 'module-failed' })
        )
    );
/**
 * Attempt release and record inactivity; mandatory disposal may proceed without durable intent.
 *
 * @param k - The kernel state used for admission and confirmation.
 * @param entry - The registration to stop.
 * @param mandatory - Whether teardown must proceed without durable admission.
 * @returns Success once the entry is inactive and its transition confirmed.
 */
const close = (k: KernelState, entry: Entry, mandatory = false) =>
    Effect.gen(
        /**
         * Clear running ownership after release and confirm the physical inactive transition.
         *
         * Never restore interruption before release installs its finalization mask.
         */ function* () {
            const running = entry.running;
            if (running === undefined) return;
            const mutation = yield* begin(
                k,
                projection(k, entry, { operation: 'deactivate', to: 'inactive', advance: true }),
                mandatory
            );
            const result = yield* Effect.exit(callback(k, release(entry.manifest.id, running), mutation, false));
            entry.running = undefined;
            entry.state = 'inactive';
            const confirmed = yield* Effect.exit(committed(k, mutation, true));
            if (Exit.isFailure(result)) return yield* result;
            if (Exit.isFailure(confirmed)) return yield* confirmed;
        }
    );
/**
 * Find only live consumers whose declared or bound provider edges require this module.
 *
 * @param k - The kernel state whose registry and bindings are read.
 * @param id - The provider module identifier.
 * @returns The live dependents, computed once at call time.
 */
const dependents = (k: KernelState, id: string) =>
    [...k.entries.values()].filter(
        /** Inactive registrations do not prevent stopping a dependency. */ (entry) =>
            live(entry) && dependencies(entry.manifest, k.bindings).includes(id)
    );

/** One open registration in a dependent cascade, with its dependents captured when it was opened. */
interface CascadeFrame {
    readonly id: string;
    readonly entry: Entry;
    readonly children: ReadonlyArray<Entry>;
    next: number;
}
/** How a cascade admits a registration when its turn comes, and the teardown it runs after its dependents. */
interface CascadeStep {
    /**
     * Decide, when a registration's turn comes, whether the cascade opens it; a refused registration and its dependents
     * are skipped and never finished.
     *
     * @param id - The registration identifier.
     * @param entry - The registration reached by the cascade.
     * @returns Whether to open the registration and later finish it.
     */
    readonly enter: (id: string, entry: Entry) => boolean;
    /**
     * Tear down one opened registration after every dependent it captured has been finished.
     *
     * @param frame - The finished registration and the dependents captured when it was opened.
     * @returns An effect that completes the teardown and never fails.
     */
    readonly finish: (frame: CascadeFrame) => Effect.Effect<void>;
}

/** Cap on cascade steps: each step opens one dependent or finishes one registration; reaching it is a visible defect. */
const maxCascadeSteps = 65_536;

/**
 * Tear down live dependents depth-first before each registration, in exactly the order nested calls would.
 *
 * @param k - The kernel state whose dependents are read.
 * @param id - The root registration identifier.
 * @param entry - The root registration.
 * @param step - The admission check and post-dependent teardown.
 * @returns Success once the root and every admitted dependent are finished.
 */
const cascade = (k: KernelState, id: string, entry: Entry, step: CascadeStep): Effect.Effect<void> =>
    Effect.gen(
        /** Open each dependent when its turn comes, capturing its own dependents then, and finish it after them. */ function* () {
            const stack: Array<CascadeFrame> = [];
            if (step.enter(id, entry)) stack.push({ id, entry, children: dependents(k, id), next: 0 });
            for (let count = 0; count < maxCascadeSteps; count += 1) {
                const frame = stack.at(-1);
                if (frame === undefined) return;
                const child = frame.children[frame.next];
                if (child === undefined) {
                    stack.pop();
                    yield* step.finish(frame);
                    continue;
                }
                frame.next += 1;
                const childId = child.manifest.id;
                if (step.enter(childId, child))
                    stack.push({ id: childId, entry: child, children: dependents(k, childId), next: 0 });
            }
            return yield* Effect.dieMessage('Kernel dependent cascade exceeded its step bound.');
        }
    );
/**
 * Close a failed registration and record its failed state after its dependents.
 *
 * @param k - The kernel state used for admission and confirmation.
 * @param entry - The registration to fail.
 * @param operation - The lifecycle operation that failed.
 * @returns Success; cleanup and confirmation failures are logged or left in sticky status.
 */
const failEntry = (k: KernelState, entry: Entry, operation: LifecycleOperation) =>
    Effect.gen(
        /** Preserve physical failure state. */ function* () {
            yield* close(k, entry, true).pipe(
                Effect.catchAllCause(
                    /** Hook interruption cannot abort mandatory dependent cleanup or erase sticky recovery. */ () =>
                        Effect.logError('Kernel failed-module cleanup failed', {
                            module: entry.manifest.id,
                        })
                )
            );
            const mutation = yield* begin(k, projection(k, entry, { operation, to: 'failed' }), true);
            entry.state = 'failed';
            yield* confirm(k, mutation).pipe(
                Effect.catchAll(
                    /** Sticky durability status retains confirmation failure after mandatory teardown. */ () =>
                        Effect.void
                )
            );
        }
    );
/**
 * Fail live dependents first and dispose resources even if durable admission is unavailable.
 *
 * Consumers lose their providers, so teardown propagates before the provider is marked failed.
 *
 * @param k - The kernel state used for admission and confirmation.
 * @param entry - The failed registration.
 * @param operation - The lifecycle operation that failed.
 * @returns Success once the registration and its live dependents are failed.
 */
const markFailed = (k: KernelState, entry: Entry, operation: LifecycleOperation = 'activate'): Effect.Effect<void> =>
    cascade(k, entry.manifest.id, entry, {
        /** Every live dependent is failed, even one reached twice. */
        enter: () => true,
        /** Fail each registration after its dependents. */
        finish: (frame) => failEntry(k, frame.entry, operation),
    });
/**
 * Remove one owned registration and its bindings after closing it.
 *
 * @param k - The kernel state whose registry and bindings change.
 * @param id - The registration identifier.
 * @param entry - The owned registration.
 * @returns Success; disposal cannot be rolled back and confirmation failure stays in sticky status.
 */
const removeEntry = (k: KernelState, id: string, entry: Entry) =>
    Effect.gen(
        /** Mandatory scope disposal continues without inventing durable admission evidence. */ function* () {
            yield* close(k, entry, true).pipe(
                Effect.catchAllCause(
                    /** A self-interrupting hook cannot skip scope removal or the remaining owned finalizers. */ () =>
                        Effect.logError('Kernel scope cleanup failed', { module: id })
                )
            );
            const mutation = yield* begin(
                k,
                projection(k, entry, { operation: 'unregister', to: null, advance: true }),
                true
            );
            k.entries.delete(id);
            k.bindings = k.bindings.filter(
                /** Remove both incoming and outgoing bindings for the deleted registration. */ (binding) =>
                    binding.consumer !== id && binding.provider !== id
            );
            yield* committed(k, mutation, true).pipe(
                Effect.catchAll(
                    /** Disposal cannot be rolled back; durability remains visibly degraded on failure. */ () =>
                        Effect.void
                )
            );
        }
    );
/**
 * Remove only the owned registration identity, first disposing its live dependents.
 *
 * A stale finalizer must not remove a later registration with the same identifier.
 *
 * @param k - The kernel state whose registry changes.
 * @param id - The registration identifier.
 * @param entry - The owned registration.
 * @returns Success once the registration and its live dependents are removed.
 */
const removeScoped = (k: KernelState, id: string, entry: Entry): Effect.Effect<void> =>
    cascade(k, id, entry, {
        /** Skip a registration already replaced or removed when its turn comes. */
        enter: (key, owned) => k.entries.get(key) === owned,
        /** Remove each registration after its dependents. */
        finish: (frame) => removeEntry(k, frame.id, frame.entry),
    });
/**
 * Block new mutation, drain workflow ownership and remove the scope's registration under lock.
 *
 * @param k - The kernel state holding the mutex, barrier and lease count.
 * @param id - The registration identifier.
 * @param entry - The owned registration.
 * @returns Success once leases drain and the registration is removed.
 */
const dispose = (k: KernelState, id: string, entry: Entry) =>
    Effect.gen(
        /**
         * Keep lease draining outside the mutex needed by lease release.
         *
         * Do not hold the lifecycle mutex while waiting: workflow releases must progress.
         */ function* () {
            if (k.entries.get(id) !== entry) return;
            const wait = yield* k.mutex.withPermits(1)(
                Effect.sync(
                    /** Establish the closing barrier before observing outstanding leases. */ () => {
                        k.closing += 1;
                        return k.leases > 0 ? Deferred.await(k.drained) : Effect.void;
                    }
                )
            );
            yield* wait;
            yield* k.mutex
                .withPermits(1)(removeScoped(k, id, entry))
                .pipe(
                    Effect.ensuring(
                        Effect.sync(
                            /** Release this disposal's barrier even if removal fails. */ () => {
                                k.closing -= 1;
                            }
                        )
                    )
                );
        }
    );
/**
 * Install scope ownership before publication can fail its durable confirmation.
 *
 * @param k - The kernel state whose registry gains the entry.
 * @param entry - The admitted registration.
 * @returns Success once the entry is published and its removal belongs to the current scope.
 */
const publish = (k: KernelState, entry: Entry) =>
    Effect.gen(
        /**
         * Admit registration before transferring its removal to the caller's scope.
         *
         * The finalizer is installed before visibility, including confirmation-loss paths.
         */ function* () {
            const id = entry.manifest.id;
            const mutation = yield* begin(
                k,
                projection(k, entry, { operation: 'register', to: entry.state, advance: true, from: null })
            );
            yield* Effect.addFinalizer(
                /** Retain entry identity so hot replacement remains owned by this registration. */ () =>
                    dispose(k, id, entry)
            );
            k.entries.set(id, entry);
            yield* committed(k, mutation, true);
        }
    );
/**
 * Decode and authorize a unique registration before publishing scoped ownership.
 *
 * @param k - The kernel state whose registry gains the entry.
 * @param definition - The trusted executable definition.
 * @returns A detached copy of the registered manifest.
 */
const register = (k: KernelState, definition: ModuleDefinition) =>
    Effect.gen(
        /**
         * No executable module layer is built during registration.
         *
         * Validate and admit the manifest before it becomes registry-visible.
         * Only wire metadata is copied; executable layers and decoded provider services stay intact.
         */ function* () {
            yield* mutable(k);
            const manifest = yield* decode(KernelManifest, definition.manifest);
            const entry: Entry = {
                manifest,
                definition,
                state: 'registered',
                running: undefined,
                installed: false,
            };
            yield* authorize(k, entry, 'register');
            yield* admitted(k, manifest);
            const previous = k.entries.get(manifest.id);
            if (previous !== undefined)
                return yield* error(
                    manifest.id,
                    previous.manifest.version === manifest.version ? 'duplicate' : 'incompatible'
                );
            yield* publish(k, entry);
            return copyManifest(manifest);
        }
    ).pipe(
        /** Observe registration without changing its publication result. */ (effect) =>
            kernelSpan(effect, 'kernel.register')
    );
/**
 * Plan dependencies and run preflight before committing the validated lifecycle state.
 *
 * @param k - The kernel state used for planning and admission.
 * @param id - The module identifier.
 * @returns Success once the module is validated, or its health rechecked.
 */
const validate = (k: KernelState, id: string) =>
    Effect.gen(
        /**
         * Revalidation checks health without recording a duplicate validated transition.
         *
         * Authorization precedes state inspection; only the first transition needs durable intent.
         */ function* () {
            const entry = yield* lookup(k, id);
            yield* authorize(k, entry, 'validate');
            yield* mutable(k);
            if (!['registered', 'validated'].includes(entry.state)) return yield* error(id, 'invalid-state');
            yield* plan(k);
            yield* admitted(k, entry.manifest);
            if (entry.state === 'validated') return yield* preflight(entry);
            const mutation = yield* begin(k, projection(k, entry, { operation: 'validate', to: 'validated' }));
            yield* callback(k, preflight(entry), mutation);
            entry.state = 'validated';
            yield* committed(k, mutation);
        }
    ).pipe(
        /** Observe validation without exposing private module diagnostics. */ (effect) =>
            kernelSpan(effect, 'kernel.validate')
    );
/**
 * Give a module layer access only to its declared live providers through its consumer schema boundary.
 *
 * @param k - The kernel state used for provider selection.
 * @param entry - The consuming registration.
 * @returns The module's provider environment.
 */
const moduleEnvironment = (k: KernelState, entry: Entry) =>
    KernelEnvironment.of({
        /** Resolve only a declared live provider through its consumer schema boundary. */
        resolve: (requirement, schema) =>
            Effect.gen(
                /**
                 * Binding validity does not imply service availability; check both.
                 *
                 * Provider values never bypass the schema selected by this consumer.
                 */ function* () {
                    const { binding, provider } = yield* selected(k, entry.manifest.id, requirement, {
                        candidate: entry,
                    });
                    if (!live(provider) || provider.running === undefined)
                        return yield* error(entry.manifest.id, 'provider-unavailable');
                    const service = provider.running.service.providers.get(binding.instance);
                    if (service === undefined) return yield* error(entry.manifest.id, 'provider-unavailable');
                    return yield* service.resolve(schema);
                }
            ),
    });
/**
 * Build services in a private scope, closing it if layer construction or provider validation fails.
 *
 * @param k - The kernel state used for provider selection.
 * @param entry - The registration whose layer is built.
 * @returns The built services and their private scope.
 */
const build = (k: KernelState, entry: Entry) =>
    Effect.gen(
        /**
         * Supply only the module's explicit provider environment to its layer.
         *
         * Kernel and registration finalizers drain leases before closing these private scopes.
         */ function* () {
            const scope = yield* Scope.make();
            const environment = moduleEnvironment(k, entry);
            const prepared = Effect.gen(
                /**
                 * Require runtime provider keys to match the admitted manifest exactly.
                 *
                 * Layer construction remains private until its declared provider surface is verified.
                 */ function* () {
                    const context = yield* Layer.buildWithScope(entry.definition.layer, scope).pipe(
                        Effect.provideService(KernelEnvironment, environment)
                    );
                    const service = Context.get(context, KernelModule);
                    const provided = [...service.providers.keys()];
                    if (
                        provided.length !== entry.manifest.provides.length ||
                        !entry.manifest.provides.every(
                            /** Every declared provider must have a runtime value. */ ({ name }) =>
                                service.providers.has(name)
                        )
                    )
                        return yield* error(entry.manifest.id, 'invalid-contract');
                    return { scope, service };
                }
            );
            return yield* guardFailure(entry.manifest.id, prepared).pipe(
                Effect.onError(
                    /** Failed construction never transfers ownership of this private scope. */ () =>
                        Scope.close(scope, Exit.void)
                )
            );
        }
    );
/**
 * Detect coordinated migrations that cannot run online.
 *
 * @param manifest - The manifest whose migrations are checked.
 * @returns True when any migration is staged or offline.
 */
const coordinatedMigration = (manifest: KernelManifest) =>
    manifest.migrations.some(/** Detect coordinated migrations. */ ({ kind, online }) => kind === 'staged' || !online);
/**
 * Install validated modules only when migration metadata permits online execution.
 *
 * @param k - The kernel state used for planning and admission.
 * @param id - The module identifier.
 * @returns Success once the module is installed with built services.
 */
const install = (k: KernelState, id: string) =>
    Effect.gen(
        /**
         * Admit installation before building services or invoking the module hook.
         *
         * Unsupported migrations stop before durable intent or resource acquisition.
         */ function* () {
            const entry = yield* lookup(k, id);
            yield* authorize(k, entry, 'install');
            yield* mutable(k);
            if (entry.state !== 'validated') return yield* error(id, 'invalid-state');
            yield* plan(k);
            if (coordinatedMigration(entry.manifest)) return yield* error(id, 'migration-required');
            const mutation = yield* begin(k, projection(k, entry, { operation: 'install', to: 'installed' }));
            const prepared = Effect.gen(
                /**
                 * Release newly built resources if the install hook fails.
                 *
                 * Until installation succeeds, cleanup belongs to this preparation branch.
                 */ function* () {
                    const running = yield* build(k, entry);
                    yield* guardFailure(id, running.service.install).pipe(
                        Effect.onError(
                            /** Dispose the unpublished running candidate on hook failure. */ () => cleanup(id, running)
                        )
                    );
                    return running;
                }
            );
            entry.running = yield* callback(k, prepared, mutation).pipe(
                Effect.onError(
                    /** Installation failure invalidates this module and its live dependents. */ () =>
                        markFailed(k, entry, 'install')
                )
            );
            entry.installed = true;
            entry.state = 'installed';
            yield* committed(k, mutation);
        }
    ).pipe(
        /** Observe installation without changing its commit semantics. */ (effect) =>
            kernelSpan(effect, 'kernel.install')
    );
/**
 * Activate installed or inactive modules after verifying all provider dependencies are live.
 *
 * @param k - The kernel state used for admission and dependency checks.
 * @param id - The module identifier.
 * @returns Success once the module is active and healthy.
 */
const activate = (k: KernelState, id: string) =>
    Effect.gen(
        /**
         * Rebuild disposed services when needed and commit only after readiness succeeds.
         *
         * Provider liveness is checked before admitting activation or executing module code.
         */ function* () {
            const entry = yield* lookup(k, id);
            yield* authorize(k, entry, 'activate');
            yield* mutable(k);
            if (entry.state !== 'installed' && entry.state !== 'inactive') return yield* error(id, 'invalid-state');
            for (const dependency of dependencies(entry.manifest, k.bindings)) {
                if (!live(yield* lookup(k, dependency))) return yield* error(id, 'provider-unavailable');
            }
            const mutation = yield* begin(
                k,
                projection(k, entry, { operation: 'activate', to: 'active', advance: true })
            );
            if (entry.running === undefined)
                entry.running = yield* callback(k, build(k, entry), mutation).pipe(
                    Effect.onError(
                        /** Failed reconstruction propagates mandatory failure cleanup. */ () => markFailed(k, entry)
                    )
                );
            yield* callback(
                k,
                guardFailure(id, Effect.zipRight(entry.running.service.activate, entry.running.service.ready)),
                mutation
            ).pipe(
                Effect.onError(
                    /** Failed activation or health checks revoke live dependent services. */ () => markFailed(k, entry)
                )
            );
            entry.state = 'active';
            yield* committed(k, mutation, true);
        }
    ).pipe(
        /** Observe activation without masking readiness failure. */ (effect) => kernelSpan(effect, 'kernel.activate')
    );
/**
 * Check graph-wide authority and health before durable intent; none means this generation already emitted.
 *
 * @param k - The kernel state used for planning and authorization.
 * @returns The dependency-first order to ready, or none when the current generation is already ready.
 */
const readyOrder = (k: KernelState) =>
    Effect.gen(
        /**
         * Reject degraded or closing kernels and empty graphs before inspecting module health.
         *
         * Precheck the whole graph before durable intent or callbacks; a missing provider is not a mutation.
         */ function* () {
            if (k.degraded) return yield* error('<platform>', 'recovery-required');
            if (k.closing) return yield* error('<platform>', 'invalid-state');
            const order = yield* plan(k);
            if (order.length === 0) return yield* error('<platform>', 'invalid-state');
            for (const id of order) yield* authorize(k, yield* lookup(k, id), 'ready');
            if (k.readyGeneration === k.generation) return Option.none<ReadonlyArray<string>>();
            for (const id of order) {
                const entry = yield* lookup(k, id);
                if (!live(entry) || entry.running === undefined) return yield* error(id, 'not-ready');
            }
            return Option.some<ReadonlyArray<string>>(order);
        }
    );
/**
 * Admit and run every module's readiness check in dependency order.
 *
 * @param k - The kernel state used for admission.
 * @param order - The dependency-first module order.
 * @returns The admitted mutation context of each module, in order.
 */
const readyChecks = (k: KernelState, order: ReadonlyArray<string>) =>
    Effect.gen(
        /** Fail unhealthy modules and their live dependents before any readiness commits. */ function* () {
            const mutations = new Map<string, Mutation>();
            for (const id of order) {
                const entry = yield* lookup(k, id);
                if (!live(entry) || entry.running === undefined) return yield* error(id, 'not-ready');
                const mutation = yield* begin(k, projection(k, entry, { operation: 'ready', to: 'ready' }));
                mutations.set(id, mutation);
                yield* callback(k, guardFailure(id, entry.running.service.ready), mutation).pipe(
                    Effect.onError(
                        /** Readiness failure removes unhealthy services and their live dependents. */ () =>
                            markFailed(k, entry, 'ready')
                    )
                );
            }
            return mutations;
        }
    );
/**
 * Check graph-wide health and emit at most one successful receipt per local generation.
 *
 * @param k - The kernel state whose ready generation advances.
 * @returns The ready receipt, marked emitted only for a new generation.
 */
const ready = (k: KernelState) =>
    Effect.gen(
        /** Commit every module's readiness, then the platform fact, only after all checks pass. */ function* () {
            const order = yield* readyOrder(k);
            if (Option.isNone(order)) return { runtimeId: k.runtimeId, generation: k.generation, emitted: false };
            const platform = Option.isNone(k.journal)
                ? undefined
                : yield* begin(k, {
                      kind: 'platform.ready',
                      runtimeId: k.journal.value.producer.runtime.incarnation,
                      generation: k.generation,
                  });
            const mutations = yield* readyChecks(k, order.value);
            for (const [id, mutation] of mutations) {
                (yield* lookup(k, id)).state = 'ready';
                yield* committed(k, mutation);
            }
            k.readyGeneration = k.generation;
            if (platform !== undefined) yield* committed(k, platform);
            return { runtimeId: k.runtimeId, generation: k.generation, emitted: true };
        }
    ).pipe(
        /** Classify readiness receipts without creating additional delivery events. */ (effect) =>
            kernelSpan(
                effect,
                'kernel.ready',
                /** Classify receipt emission. */ (receipt) => (receipt.emitted ? 'emitted' : 'unchanged')
            )
    );
/** An ordinary stop operation. */
type StopOperation = 'deactivate' | 'unregister' | 'retire';
/**
 * Decide whether the registration's state forbids the requested stop operation.
 *
 * @param entry - The registration to stop.
 * @param operation - The requested stop operation.
 * @returns True when the state is invalid for the operation.
 */
const stopDenied = (entry: Entry, operation: StopOperation) =>
    (operation === 'deactivate' && !live(entry)) ||
    (operation === 'unregister' && (live(entry) || entry.state === 'retired')) ||
    (operation === 'retire' && !['installed', 'inactive', 'failed'].includes(entry.state));
/**
 * Apply authorized ordinary stop/removal only when dependents and leases permit mutation.
 *
 * @param k - The kernel state whose registry may change.
 * @param id - The module identifier.
 * @param operation - The requested stop operation.
 * @returns Success once the module is stopped, removed or retired.
 */
const stop = (k: KernelState, id: string, operation: StopOperation) =>
    Effect.gen(
        /**
         * Finish resource shutdown before committing removal or retirement.
         *
         * Ordinary stop is fail-closed; mandatory scope disposal uses a separate path.
         */ function* () {
            const entry = yield* lookup(k, id);
            yield* authorize(k, entry, operation);
            yield* mutable(k);
            if (dependents(k, id).length > 0) return yield* error(id, 'dependency-active');
            if (stopDenied(entry, operation)) return yield* error(id, 'invalid-state');
            yield* close(k, entry);
            if (operation === 'deactivate') return;
            const mutation = yield* begin(
                k,
                projection(k, entry, {
                    operation,
                    to: operation === 'unregister' ? null : 'retired',
                    advance: true,
                })
            );
            if (operation === 'unregister') k.entries.delete(id);
            if (operation === 'retire') entry.state = 'retired';
            yield* committed(k, mutation, true);
        }
    ).pipe(
        /** Attribute stop outcomes to the requested lifecycle operation. */ (effect) =>
            kernelSpan(effect, `kernel.${operation}`)
    );
/**
 * Require each previous declaration to survive with its exact serialized structure.
 *
 * @param before - The previous declarations.
 * @param after - The candidate declarations.
 * @returns True when every previous declaration appears unchanged in the candidate.
 */
const retained = <A>(before: ReadonlyArray<A>, after: ReadonlyArray<A>) =>
    before.every(
        /** Check every old pin rather than inferring semantic compatibility. */ (item) =>
            after.some(
                /** Compare the existing contract representation without normalization. */ (other) =>
                    JSON.stringify(item) === JSON.stringify(other)
            )
    );
/**
 * Decide whether a candidate breaks hot compatibility: explicit pin, trust, isolation, declarations or version order.
 *
 * Exact dependencies stay pinned. No inferred range, downgrade or major compatibility.
 *
 * @param entry - The current registration.
 * @param definition - The candidate definition and its compatibility declaration.
 * @param manifest - The decoded candidate manifest.
 * @returns True when the candidate cannot replace the registration in place.
 */
const incompatibleUpdate = (entry: Entry, definition: ModuleDefinition, manifest: KernelManifest) =>
    definition.compatibleWith !== entry.manifest.version ||
    manifest.trust !== entry.manifest.trust ||
    manifest.isolation !== entry.manifest.isolation ||
    !retained(entry.manifest.dependencies, manifest.dependencies) ||
    !retained(entry.manifest.requires, manifest.requires) ||
    !retained(entry.manifest.provides, manifest.provides) ||
    entry.manifest.version.split('.')[0] !== manifest.version.split('.')[0] ||
    Order.array(Order.bigint)(manifest.version.split('.').map(BigInt), entry.manifest.version.split('.').map(BigInt)) <=
        0;
/**
 * Classify declared restart requirements before planning: explicit restart, coordinated migration or incompatibility.
 *
 * @param entry - The current registration.
 * @param definition - The candidate definition.
 * @param manifest - The decoded candidate manifest.
 * @returns The restart result, or none when the candidate may be planned.
 */
const declaredRestart = (entry: Entry, definition: ModuleDefinition, manifest: KernelManifest) => {
    if (manifest.restartRequired) return Option.some<UpdateResult>({ status: 'restart-required', reason: 'declared' });
    if (coordinatedMigration(manifest))
        return Option.some<UpdateResult>({ status: 'restart-required', reason: 'migration' });
    if (incompatibleUpdate(entry, definition, manifest))
        return Option.some<UpdateResult>({ status: 'restart-required', reason: 'incompatible' });
    return Option.none<UpdateResult>();
};
/**
 * Plan and preflight a private candidate, mapping cycles, incompatibility and migrations to restart results.
 *
 * @param k - The kernel state used for planning.
 * @param candidate - The unpublished replacement.
 * @returns The restart result, or none when the candidate may replace the registration.
 */
const plannedRestart = (k: KernelState, candidate: Entry): Effect.Effect<Option.Option<UpdateResult>, KernelError> =>
    Effect.gen(
        /** Preflight only a candidate whose overlaid graph plans successfully. */ function* () {
            const compatible = yield* Effect.either(plan(k, candidate));
            if (compatible._tag === 'Left') {
                if (compatible.left.reason === 'cycle' && compatible.left.cycle !== undefined)
                    return Option.some<UpdateResult>({
                        status: 'restart-required',
                        reason: 'cycle',
                        cycle: compatible.left.cycle,
                    });
                return Option.some<UpdateResult>({ status: 'restart-required', reason: 'incompatible' });
            }
            const checked = yield* Effect.either(preflight(candidate));
            if (checked._tag === 'Left') {
                if (checked.left.reason === 'migration-required')
                    return Option.some<UpdateResult>({ status: 'restart-required', reason: 'migration' });
                return yield* checked.left;
            }
            return Option.none<UpdateResult>();
        }
    );
/**
 * Authorize the current registration and its decoded candidate before any compatibility decision.
 *
 * @param k - The kernel state used for admission.
 * @param id - The module identifier.
 * @param definition - The candidate definition.
 * @returns The current registration and its unpublished candidate.
 */
const updateCandidate = (k: KernelState, id: string, definition: ModuleDefinition) =>
    Effect.gen(
        /** Reject wrong states, identities and same-version candidates before compatibility checks. */ function* () {
            const entry = yield* lookup(k, id);
            yield* authorize(k, entry, 'update');
            yield* mutable(k);
            if (!['installed', 'inactive', 'active', 'ready'].includes(entry.state))
                return yield* error(id, 'invalid-state');
            const manifest = yield* decode(KernelManifest, definition.manifest);
            if (manifest.id !== id) return yield* error(id, 'invalid-contract');
            const candidate: Entry = {
                manifest,
                definition,
                state: 'registered',
                running: undefined,
                installed: false,
            };
            yield* authorize(k, candidate, 'update');
            yield* admitted(k, manifest);
            if (manifest.version === entry.manifest.version) return yield* error(id, 'duplicate');
            return { entry, candidate };
        }
    );
/**
 * Install the candidate and verify live replacements before publication.
 *
 * @param entry - The current registration, whose liveness decides activation.
 * @param running - The candidate's built services.
 * @returns Success once the candidate is installed and, when replacing a live module, active and healthy.
 */
const candidateHooks = (entry: Entry, running: Running) =>
    Effect.gen(
        /**
         * Install the candidate and verify live replacements before publication.
         *
         * Inactive replacements stay inactive; live replacements must pass readiness first.
         */ function* () {
            yield* running.service.install;
            if (live(entry)) {
                yield* running.service.activate;
                yield* running.service.ready;
            }
        }
    );
/**
 * Build and verify the candidate, then swap it into the existing registration identity.
 *
 * @param k - The kernel state used for admission and confirmation.
 * @param id - The module identifier.
 * @param entry - The registration whose identity is kept.
 * @param candidate - The planned and preflighted replacement.
 * @returns The updated result once the old services are released.
 */
const replaceEntry = (k: KernelState, id: string, entry: Entry, candidate: Entry) =>
    Effect.gen(
        /**
         * Keep the old service installed until the candidate has passed compatibility and hooks.
         *
         * Keep the registration identity so its scope finalizer owns the replacement too.
         * Release old code only after the candidate is ready. Cleanup failure is visible.
         */ function* () {
            const { manifest, definition } = candidate;
            const nextState = live(entry) ? 'active' : entry.state;
            const mutation = yield* begin(
                k,
                projection(k, entry, { operation: 'update', to: nextState, advance: true, from: entry.state, manifest })
            );
            const running = yield* callback(k, build(k, candidate), mutation);
            candidate.running = running;
            yield* callback(k, guardFailure(id, candidateHooks(entry, running)), mutation).pipe(
                Effect.onError(
                    /** A candidate that fails its hooks retains no published resource ownership. */ () =>
                        cleanup(id, running)
                )
            );
            const previous = entry.running;
            if (nextState === 'inactive') {
                yield* callback(k, release(id, running), mutation, false);
                candidate.running = undefined;
            }
            entry.manifest = manifest;
            entry.definition = definition;
            entry.running = candidate.running;
            entry.installed = true;
            entry.state = nextState;
            const confirmation = yield* Effect.exit(committed(k, mutation, true));
            if (previous !== undefined) {
                const released = yield* Effect.exit(callback(k, release(id, previous), mutation, false));
                if (Exit.isFailure(confirmation)) return yield* Effect.failCause(confirmation.cause);
                if (Exit.isFailure(released)) return yield* Effect.failCause(released.cause);
            }
            if (Exit.isFailure(confirmation)) return yield* Effect.failCause(confirmation.cause);
            return { status: 'updated', version: manifest.version } satisfies UpdateResult;
        }
    );
/**
 * Stage an explicitly compatible same-major upgrade before replacing the owned registration.
 *
 * @param k - The kernel state whose registration may be replaced.
 * @param id - The module identifier.
 * @param definition - The candidate definition.
 * @returns The updated result, or the reason a restart is required.
 */
const update = (k: KernelState, id: string, definition: ModuleDefinition): Operation<UpdateResult> =>
    Effect.gen(
        /** Return restart requirements before any candidate service is built. */ function* () {
            const { entry, candidate } = yield* updateCandidate(k, id, definition);
            const declared = declaredRestart(entry, definition, candidate.manifest);
            if (Option.isSome(declared)) return declared.value;
            const planned = yield* plannedRestart(k, candidate);
            if (Option.isSome(planned)) return planned.value;
            return yield* replaceEntry(k, id, entry, candidate);
        }
    ).pipe(
        /** Record restart requirements separately from completed hot replacements. */ (effect) =>
            kernelSpan(
                effect,
                'kernel.update',
                /** Use only the public update status for telemetry. */ (result) => result.status
            )
    );
/**
 * Reuse installation history without rerunning an already successful install hook.
 *
 * @param k - The kernel state used for lifecycle operations.
 * @param id - The module identifier.
 * @param entry - The recovering registration.
 * @returns Success once the module is validated, installed and active again.
 */
const rebuild = (k: KernelState, id: string, entry: Entry) =>
    Effect.gen(
        /**
         * Reuse installation history without rerunning an already successful install hook.
         *
         * Rebuild prior installations; fresh failures still follow the normal install contract.
         */ function* () {
            yield* validate(k, id);
            if (entry.installed) {
                const mutation = yield* begin(k, projection(k, entry, { operation: 'install', to: 'installed' }));
                entry.running = yield* callback(k, build(k, entry), mutation);
                entry.state = 'installed';
                yield* committed(k, mutation);
            } else {
                yield* install(k, id);
            }
            yield* activate(k, id);
        }
    );
/**
 * Recover a failed local module; sticky producer ambiguity still rejects this ordinary mutation.
 *
 * @param k - The kernel state used for lifecycle operations.
 * @param id - The module identifier.
 * @returns Success once the module is active again.
 */
const recover = (k: KernelState, id: string) =>
    Effect.gen(
        /**
         * Revalidate before reconstructing services, retaining whether installation already succeeded.
         *
         * This lifecycle operation is not durable-attempt reconciliation or permission to replay callbacks.
         */ function* () {
            const entry = yield* lookup(k, id);
            yield* authorize(k, entry, 'recover');
            yield* mutable(k);
            if (entry.state !== 'failed') return yield* error(id, 'invalid-state');
            const mutation = yield* begin(k, projection(k, entry, { operation: 'recover', to: 'registered' }));
            entry.state = 'registered';
            yield* committed(k, mutation);
            yield* rebuild(k, id, entry).pipe(
                Effect.onError(
                    /** Restore failed state and mandatory cleanup if recovery cannot complete. */ () =>
                        markFailed(k, entry, 'recover')
                )
            );
        }
    ).pipe(
        /** Observe module recovery without implying journal reconciliation. */ (effect) =>
            kernelSpan(effect, 'kernel.recover')
    );
/**
 * Decode a composition and every definition manifest, rejecting duplicate identities and binding slots.
 *
 * @param input - The composition wire contract.
 * @param definitions - The executable definitions supplied with it.
 * @returns The decoded composition and each definition paired with its decoded manifest.
 */
const decodeComposition = (input: PlatformComposition, definitions: ReadonlyArray<ModuleDefinition>) =>
    Effect.gen(
        /** Reject invalid composition contracts before any module layer is published. */ function* () {
            const composition = yield* decode(PlatformComposition, input);
            if (!unique(composition.modules.map(/** Extract pinned identity. */ ({ id }) => id)))
                return yield* error('<platform>', 'duplicate');
            if (
                !unique(
                    composition.bindings.map(
                        /** Identify binding slots. */ ({ consumer, requirement }) => `${consumer}/${requirement}`
                    )
                )
            )
                return yield* error('<platform>', 'provider-ambiguous');
            const decoded = yield* Effect.forEach(
                definitions,
                /** Decode each definition without constructing its executable layer. */ (definition) =>
                    decode(KernelManifest, definition.manifest).pipe(
                        Effect.map(
                            /** Preserve the definition associated with its decoded manifest. */ (manifest) => ({
                                manifest,
                                definition,
                            })
                        )
                    )
            );
            if (
                !unique(decoded.map(/** Extract executable identity. */ ({ manifest }) => manifest.id)) ||
                decoded.length !== composition.modules.length
            )
                return yield* error('<platform>', 'invalid-contract');
            return { composition, decoded };
        }
    );
/**
 * Pair each exact composition version pin with its executable definition as a private candidate.
 *
 * @param composition - The decoded composition.
 * @param decoded - Each definition paired with its decoded manifest.
 * @returns The unpublished candidates, keyed by module identifier.
 */
const pinCandidates = (
    composition: PlatformComposition,
    decoded: ReadonlyArray<{ readonly manifest: KernelManifest; readonly definition: ModuleDefinition }>
) =>
    Effect.gen(
        /**
         * Every pin needs an executable with exactly its identifier and version.
         *
         * Plan and preflight private candidates; no registration or layer is published yet.
         */ function* () {
            const candidates = new Map<string, Entry>();
            for (const pin of composition.modules) {
                const chosen = decoded.find(
                    /** Select only the executable matching this exact composition version pin. */
                    ({ manifest }) => manifest.id === pin.id && manifest.version === pin.version
                );
                if (chosen === undefined) return yield* error(pin.id, 'incompatible');
                candidates.set(pin.id, {
                    ...chosen,
                    state: 'registered',
                    running: undefined,
                    installed: false,
                });
            }
            return candidates;
        }
    );
/**
 * Authorize every lifecycle step for each candidate, then plan and preflight them in dependency order.
 *
 * @param k - The kernel state used for admission and planning.
 * @param composition - The decoded composition, whose bindings are planned.
 * @param candidates - The unpublished candidates.
 * @returns The dependency-first start order.
 */
const admitCandidates = (k: KernelState, composition: PlatformComposition, candidates: ReadonlyMap<string, Entry>) =>
    Effect.gen(
        /** No candidate is published until every one is authorized, planned and preflighted. */ function* () {
            for (const entry of candidates.values()) {
                yield* authorize(k, entry, 'register');
                yield* admitted(k, entry.manifest);
                yield* authorize(k, entry, 'validate');
                yield* authorize(k, entry, 'install');
                yield* authorize(k, entry, 'activate');
                yield* authorize(k, entry, 'ready');
            }
            const order = yield* plan(k, undefined, candidates, composition.bindings);
            for (const id of order) {
                const entry = yield* lookup(k, id, candidates);
                yield* preflight(entry);
                if (coordinatedMigration(entry.manifest)) return yield* error(id, 'migration-required');
            }
            return order;
        }
    );
/**
 * Publish preflighted candidates into a rollback-owned child scope, then install, activate and ready them.
 *
 * @param k - The kernel state whose registry and bindings change.
 * @param composition - The decoded composition.
 * @param candidates - The preflighted candidates.
 * @param order - The dependency-first start order.
 * @returns The ready receipt; on failure every published candidate is removed.
 */
const startComposition = (
    k: KernelState,
    composition: PlatformComposition,
    candidates: ReadonlyMap<string, Entry>,
    order: ReadonlyArray<string>
) =>
    Effect.gen(
        /**
         * Start in dependency order under the caller's scope, rolling back directly on failure.
         *
         * Rollback finalizers cannot acquire the mutex already held by compose.
         */ function* () {
            const scope = yield* Scope.fork(yield* Effect.scope, ExecutionStrategy.sequential);
            const previous = k.bindings;
            const start = Effect.gen(
                /**
                 * Publish preflighted registrations into the rollback-owned child scope.
                 *
                 * Provider bindings must be visible before dependency-ordered installation and activation.
                 */ function* () {
                    k.bindings = composition.bindings;
                    for (const entry of candidates.values()) {
                        yield* publish(k, entry);
                    }
                    for (const entry of candidates.values()) {
                        const mutation = yield* begin(
                            k,
                            projection(k, entry, { operation: 'validate', to: 'validated' })
                        );
                        entry.state = 'validated';
                        yield* committed(k, mutation);
                    }
                    for (const id of order) {
                        yield* install(k, id);
                        yield* activate(k, id);
                    }
                    return yield* ready(k);
                }
            ).pipe(Effect.provideService(Scope.Scope, scope));
            return yield* start.pipe(
                Effect.onError(
                    /** Undo owned registrations directly while compose still holds the lifecycle lock. */ () =>
                        Effect.gen(
                            /**
                             * Remove published candidates before closing their registration finalizers.
                             *
                             * Direct removal makes finalizers identity no-ops and avoids recursive mutex acquisition.
                             */ function* () {
                                for (const [id, entry] of [...k.entries].reverse()) yield* removeScoped(k, id, entry);
                                k.bindings = previous;
                                yield* Scope.close(scope, Exit.void);
                            }
                        )
                )
            );
        }
    );
/**
 * Preflight an exact empty-registry composition, then publish and start it with scoped rollback.
 *
 * @param k - The kernel state, which must have an empty registry.
 * @param input - The composition wire contract.
 * @param definitions - The executable definitions supplied with it.
 * @returns The ready receipt for the started composition.
 */
const compose = (k: KernelState, input: PlatformComposition, definitions: ReadonlyArray<ModuleDefinition>) =>
    Effect.gen(
        /** Reject a nonempty registry before decoding, then admit every candidate before publishing any. */ function* () {
            yield* mutable(k);
            if (k.entries.size !== 0) return yield* error('<platform>', 'invalid-state');
            const { composition, decoded } = yield* decodeComposition(input, definitions);
            const candidates = yield* pinCandidates(composition, decoded);
            const order = yield* admitCandidates(k, composition, candidates);
            return yield* startComposition(k, composition, candidates, order);
        }
    ).pipe(
        /** Observe composition through its final public readiness receipt. */ (effect) =>
            kernelSpan(
                effect,
                'kernel.compose',
                /** Classify emission. */ (receipt) => (receipt.emitted ? 'emitted' : 'unchanged')
            )
    );
/**
 * Pin a ready generation until the caller's scope closes, waking disposal when the last lease releases.
 *
 * @param k - The kernel state holding the lease count and drain barrier.
 * @param id - The module identifier.
 * @returns The scoped workflow lease.
 */
const acquireWorkflow = (k: KernelState, id: string) =>
    Effect.gen(
        /**
         * Reject stale readiness before increasing process-local workflow ownership.
         *
         * The shared lock makes readiness validation and lease acquisition atomic to mutation.
         */ function* () {
            const entry = yield* lookup(k, id);
            yield* authorize(k, entry, 'activate');
            if (k.degraded) return yield* error(id, 'recovery-required');
            if (k.closing || k.readyGeneration !== k.generation || entry.state !== 'ready')
                return yield* error(id, 'invalid-state');
            if (k.leases === 0) k.drained = yield* Deferred.make<void>();
            return yield* Effect.acquireRelease(
                Effect.sync(
                    /** Pin the current module version and generation until this lease's scope closes. */ () => {
                        k.leases += 1;
                        return { module: id, version: entry.manifest.version, generation: k.generation };
                    }
                ),
                /** Wake waiting disposals only when the last workflow owner releases its lease. */ () =>
                    Effect.suspend(
                        /**
                         * Release cannot wait on the lifecycle mutex held by acquisition.
                         *
                         * The last release resolves the barrier that mandatory disposal awaits.
                         */ () => {
                            k.leases -= 1;
                            return k.leases === 0
                                ? Deferred.succeed(k.drained, undefined).pipe(Effect.asVoid)
                                : Effect.void;
                        }
                    ).pipe(
                        /** Observe lease release without extending its ownership lifetime. */ (effect) =>
                            kernelSpan(effect, 'kernel.workflow.release')
                    )
            );
        }
    ).pipe(
        /** Observe acquisition independently from its eventual scoped release. */ (effect) =>
            kernelSpan(effect, 'kernel.workflow.acquire')
    );
/** The serialized lifecycle members of the Kernel service. */
type KernelLifecycle = Omit<typeof Kernel.Service, 'resolve' | 'workflow' | 'durability' | 'snapshot'>;
/**
 * Serialize every lifecycle mutation under one lock.
 *
 * @param k - The kernel state whose mutex serializes the operations.
 * @returns The lifecycle members of the Kernel service.
 */
const kernelLifecycle = (k: KernelState): KernelLifecycle => ({
    /** Serialize registration with all other lifecycle mutations. */
    register: (definition) => serialized(k, register(k, definition)),
    /** Serialize validation so planning observes one registry state. */
    validate: (id) => serialized(k, validate(k, id)),
    /** Serialize installation and its service ownership transfer. */
    install: (id) => serialized(k, install(k, id)),
    /** Serialize activation against dependency and workflow changes. */
    activate: (id) => serialized(k, activate(k, id)),
    ready: serialized(k, ready(k)),
    /** Serialize ordinary deactivation without mandatory-admission fallback. */
    deactivate: (id) => serialized(k, stop(k, id, 'deactivate')),
    /** Serialize authorized registration removal. */
    unregister: (id) => serialized(k, stop(k, id, 'unregister')),
    /** Serialize retirement while preserving module data. */
    retire: (id) => serialized(k, stop(k, id, 'retire')),
    /** Serialize candidate preparation, replacement and old-service release. */
    update: (id, definition) => serialized(k, update(k, id, definition)),
    /** Serialize local recovery without clearing durable ambiguity. */
    recover: (id) => serialized(k, recover(k, id)),
    /** Serialize composition preflight and rollback as one lifecycle operation. */
    compose: (composition, definitions) => serialized(k, compose(k, composition, definitions)),
});
/** The nonmutating members of the Kernel service. */
type KernelObservers = Pick<typeof Kernel.Service, 'resolve' | 'workflow' | 'durability' | 'snapshot'>;
/**
 * Read bindings, leases and status under the lifecycle lock without mutating module state.
 *
 * @param k - The kernel state observed.
 * @returns The observing members of the Kernel service.
 */
const kernelObservers = (k: KernelState): KernelObservers => ({
    /** Read an authorized binding under the lifecycle lock without mutating state. */
    resolve: (consumer, requirement) =>
        k.mutex.withPermits(1)(
            Effect.gen(
                /**
                 * Authorize the consumer before exposing provider selection.
                 *
                 * Provider selection can reveal composition metadata, so even a nonmutating resolve needs current
                 * consumer authority.
                 */ function* () {
                    const entry = yield* lookup(k, consumer);
                    yield* authorize(k, entry, 'validate');
                    return (yield* selected(k, consumer, requirement)).binding;
                }
            )
        ),
    /** Acquire a scoped ready-generation lease while holding the same lock as mutations. */
    workflow: (id) => k.mutex.withPermits(1)(acquireWorkflow(k, id)),
    durability: k.mutex.withPermits(1)(
        Effect.sync(
            /** Return a copied status view; observation never reconciles or retries attempts. */ () => ({
                state: Option.isNone(k.journal)
                    ? ('local' as const)
                    : k.degraded
                      ? ('recovery-required' as const)
                      : ('healthy' as const),
                unconfirmed: [...k.unconfirmed],
            })
        )
    ),
    snapshot: Effect.suspend(
        /**
         * Read current public registry state without exposing resources or generation.
         *
         * Empty preflight state is observable without waiting for its lifecycle lock.
         */ () =>
            k.entries.size === 0
                ? Effect.succeed([])
                : k.mutex.withPermits(1)(
                      Effect.sync(
                          /** Copy registry fields while the lifecycle lock protects their consistency. */ () =>
                              [...k.entries.values()].map(
                                  /** Copy public fields. */ ({ manifest, state }) => ({
                                      module: manifest.id,
                                      version: manifest.version,
                                      state,
                                  })
                              )
                      )
                  )
    ),
});

/**
 * One independent registry per built layer; no globals or ambient singleton.
 * Leases and ready receipts are process-local, not durable fencing or outbox delivery.
 * The optional trusted producer is host opt-in, not production activation or journal recovery.
 */
export const KernelLive = (runtimeId: string): Layer.Layer<Kernel, KernelError, KernelAuthority> =>
    Layer.scoped(
        Kernel,
        Effect.gen(
            /**
             * Capture trusted services once; a later caller cannot substitute producer provenance.
             *
             * Producer capability is captured from layer construction, never from a lifecycle caller.
             */ function* () {
                yield* decode(ModuleId, runtimeId);
                const authority = yield* KernelAuthority;
                const journal = yield* Effect.serviceOption(KernelProducer);
                if (Option.isSome(journal) && journal.value.producer.runtime.logical !== runtimeId)
                    return yield* error('<platform>', 'invalid-contract');
                const mutex = yield* Effect.makeSemaphore(1);
                const drained = yield* Deferred.make<void>();
                const k: KernelState = {
                    runtimeId,
                    authority,
                    journal,
                    mutex,
                    entries: new Map(),
                    unconfirmed: new Set(),
                    bindings: [],
                    generation: 0,
                    readyGeneration: -1,
                    leases: 0,
                    closing: 0,
                    drained,
                    degraded: false,
                };
                yield* Effect.addFinalizer(
                    /** Dispose remaining registrations in reverse insertion order when the kernel scope closes. */ () =>
                        Effect.forEach(
                            [...k.entries].reverse(),
                            /** Each disposal retains the exact registration identity it owns. */ ([id, entry]) =>
                                dispose(k, id, entry),
                            { discard: true }
                        )
                );
                return Kernel.of({ ...kernelLifecycle(k), ...kernelObservers(k) });
            }
        )
    );
