/**
 * @file packages/runtime/src/host.ts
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

import { ActionName, type ActionSpec, type RateLimitQuota } from '@eventiva/contracts/action';
import {
    ApprovalFailure,
    ApprovalPreparation,
    ApprovalStore,
    type ApprovalRecord,
    type ApprovalSettings,
} from '@eventiva/contracts/approval';
import { IdentityStore } from '@eventiva/contracts/identity';
import { Authorizer, Caller, type CallerIdentity } from '@eventiva/contracts/caller';
import { Forbidden, UnknownAction, Unavailable } from '@eventiva/contracts/errors';
import { type Flag, Flags } from '@eventiva/contracts/flags';
import { ActionInventory, validateDefinitions, validateInventory } from '@eventiva/contracts/inventory';
import type { JsonValue } from '@eventiva/contracts/storage';
import { Attributes, type Outcome, actionSpan } from '@eventiva/contracts/telemetry';
import { type ComposeError, type Composed, type Contribution, compose } from '@eventiva/schema/compose';
import { ModuleManifest } from '@eventiva/schema/manifest';
import type { Fields, Resource } from '@eventiva/schema/resource';
import {
    Cause,
    Context,
    Data,
    Effect,
    Either,
    ExecutionStrategy,
    Exit,
    HashMap,
    Layer,
    Option,
    Ref,
    Schema,
    Scope,
} from 'effect';
import type { ActionBinding } from './action.ts';
import { issueApproval, prepareApproval as prepareApprovalIntent } from './approval.ts';
import { type InvocationError, makeExecutor } from './execution.ts';
import {
    Approvals,
    Audit,
    ExecutionPolicy,
    IdentityResolver,
    InputDigest,
    canonicalJson,
    Integrity,
    type InvokeOptions,
    type InvocationResult,
    type AuditUnavailable,
} from './invocation.ts';

/**
 * The action host: modules register handlers for portable specifications,
 * and every surface invokes them through one authorised path. Registration is
 * scoped and all-or-nothing: a module is checked completely before anything
 * starts, its layer is built in its own scope, and closing the registering
 * scope first removes its actions and resources, then releases its layer.
 */

interface DuplicateActionFields {
    readonly action: string;
    readonly module: string;
    readonly registeredBy: string;
}
/** Construct collision evidence with both module owners without widening the public error shape. */
const DuplicateActionBase: new (args: DuplicateActionFields) => Cause.YieldableError &
    DuplicateActionFields & {
        readonly _tag: 'DuplicateAction';
    } = Data.TaggedError('DuplicateAction');
/** Two registrations claim the same canonical action name. */
export class DuplicateAction extends DuplicateActionBase {}

/** Identify the inconsistent registration and its safe diagnostic without retaining a module implementation or layer. */
interface InvalidModuleFields {
    readonly module: string;
    readonly reason: string;
}
/** Construct a typed registration rejection while hiding the vendor's open error constructor generic. */
const InvalidModuleBase: new (args: InvalidModuleFields) => Cause.YieldableError &
    InvalidModuleFields & {
        readonly _tag: 'InvalidModule';
    } = Data.TaggedError('InvalidModule');
/** A module's manifest, implementations or resources are not consistent. Nothing was registered. */
export class InvalidModule extends InvalidModuleBase {}

/** Attribute layer startup failure to its module using a fixed reason rather than arbitrary provider errors. */
interface ActivationFailedFields {
    readonly module: string;
    readonly reason: 'layer-failed';
}
/** Construct the sanitized activation failure exposed by registration, not the original provider failure. */
const ActivationFailedBase: new (args: ActivationFailedFields) => Cause.YieldableError &
    ActivationFailedFields & {
        readonly _tag: 'ActivationFailed';
    } = Data.TaggedError('ActivationFailed');
/** A module's layer failed to build. Whatever it had acquired was released and nothing was registered. */
export class ActivationFailed extends ActivationFailedBase {}

/** Untrusted manifest data paired with typed handlers and owned schema parts, reconciled before registration. */
interface ModuleParts<R> {
    /** The manifest as data; it is decoded and checked on registration. */
    readonly manifest: JsonValue;
    readonly actions: ReadonlyArray<ActionBinding<R>>;
    /** Resources the module owns, each listed in the manifest. */
    readonly resources?: ReadonlyArray<Resource>;
    /** Fields the module adds to resources other modules own. */
    readonly contributions?: ReadonlyArray<Contribution>;
}

/**
 * A backend module. When its handlers need services, `layer` provides them;
 * the layer is built once per registration and released once on removal.
 */
export type ServerModule<R = never, E = never> =
    (ModuleParts<R> & { readonly layer: Layer.Layer<R, E> }) | (ModuleParts<never> & { readonly layer?: undefined });

/** Every error registering a module can fail with. */
export type RegistrationError = DuplicateAction | InvalidModule | ActivationFailed | ComposeError;

/** Every error invoking an action can fail with. */
export type { InvocationError } from './execution.ts';

/** Runs registered actions. */
export class ActionHost extends Context.Tag('@eventiva/runtime/ActionHost')<
    ActionHost,
    {
        /** Registers a module until the surrounding scope closes. */
        readonly register: <R = never, E = never>(
            module: ServerModule<R, E>
        ) => Effect.Effect<ModuleManifest, RegistrationError, Scope.Scope>;
        /** Canonical names of every registered action, sorted. */
        readonly actions: Effect.Effect<ReadonlyArray<string>>;
        /** Every registered resource with its own and contributed fields. */
        readonly schema: Effect.Effect<Composed, ComposeError>;
        /**
         * Invokes an action with wire input for the current `Caller`: flag
         * gates, permission, decode, policy check, handler, encode, all inside
         * the span `action.<name>`. The output and any declared error are encoded.
         */
        readonly invoke: (
            action: string,
            input: JsonValue,
            options?: InvokeOptions
        ) => Effect.Effect<JsonValue, InvocationError, Caller>;
        /** Every outcome carries a durable receipt; persistence failure is never disguised as success. */
        readonly execute: (
            action: string,
            input: JsonValue,
            options?: InvokeOptions
        ) => Effect.Effect<InvocationResult<InvocationError>, AuditUnavailable, Caller>;
        /** Derive review data from the live execution registry and refreshed caller; this never runs a handler or issues consent. */
        readonly prepareApproval: (
            action: string,
            input: JsonValue,
            writeKey: string,
            expectedActionVersion?: number
        ) => Effect.Effect<ApprovalPreparation, ApprovalFailure | InvocationError, Caller>;
        /** Trusted explicit human completion only: re-resolve the registered target and match the entire reviewed tuple before issuing. */
        readonly completeApproval: (
            action: string,
            input: JsonValue,
            principal: CallerIdentity,
            ...completion: readonly [
                review: ApprovalPreparation,
                expiresAt: number,
                settings: typeof ApprovalSettings.Encoded,
            ]
        ) => Effect.Effect<ApprovalRecord, ApprovalFailure | InvocationError, Caller>;
    }
>() {}

/** Captured live registration binding with its owner and conjunctive module/action flag gates. */
interface Entry extends ActionBinding {
    readonly module: string;
    readonly spec: ActionSpec;
    /** The module flag and the action flag, each of which must be on. */
    readonly gates: ReadonlyArray<Flag>;
}

/** Ownership inventory needed to remove exactly one module's actions and schema contributions on scope closure. */
interface Registered {
    readonly actions: ReadonlyArray<string>;
    readonly resources: ReadonlyArray<Resource>;
    readonly contributions: ReadonlyArray<Contribution>;
}

/** Immutable host registry snapshot; modules and action bindings must be replaced together through one Ref update. */
interface State {
    readonly modules: HashMap.HashMap<string, Registered>;
    readonly actions: HashMap.HashMap<string, Entry>;
}

type Parts<R> = Required<Omit<ModuleParts<R>, 'manifest'>>;

type Planned<R> = ReadonlyArray<readonly [string, Omit<Entry, 'prepare'>, ActionBinding<R>]>;

const emptyState: State = { modules: HashMap.empty(), actions: HashMap.empty() };

/** Recover only a string module id for decode-failure diagnostics, using a fixed marker when it is unavailable. */
const idOf = (manifest: JsonValue): string =>
    typeof manifest === 'object' &&
    manifest !== null &&
    !Array.isArray(manifest) &&
    'id' in manifest &&
    typeof manifest.id === 'string'
        ? manifest.id
        : '<unknown>';

/** Reject a registration plan with its module-bound consistency diagnostic, without mutating the registry. */
const invalid = (module: string, reason: string) => Either.left(new InvalidModule({ module, reason }));

/**
 * Compare declared and supplied names bidirectionally, reporting missing declarations before undeclared
 * implementations.
 *
 * Both directions matter: neither a manifest-only capability nor an undeclared implementation may enter the registry.
 */
const mismatch = (
    module: string,
    kind: string,
    declared: ReadonlyArray<string>,
    provided: ReadonlyArray<string>
): Option.Option<InvalidModule> => {
    const missing = declared.filter(
        /** Retain manifest claims that have no corresponding implementation/resource. */ (name) =>
            !provided.includes(name)
    );
    if (missing.length > 0)
        return Option.some(new InvalidModule({ module, reason: `declared but not ${kind}: ${missing.join(', ')}` }));
    const undeclared = provided.filter(
        /** Detect supplied capabilities outside the module's declared surface. */ (name) => !declared.includes(name)
    );
    if (undeclared.length > 0)
        return Option.some(new InvalidModule({ module, reason: `${kind} but not declared: ${undeclared.join(', ')}` }));
    return Option.none();
};

/**
 * Detach optional scalar metadata through Effect's public constructors, so a caller writing into one view reaches only
 * that view. Every Some is a fresh object per snapshot. None is one process-wide value, so it is frozen instead: Effect
 * never writes to it (its hash is a constant), and a frozen None stops one caller rewriting every module's absent
 * metadata.
 */
const snapshotOption = <A>(option: Option.Option<A>): Option.Option<A> =>
    Option.match(option, {
        /** Return the shared None frozen, since it is the one Option a snapshot cannot copy. */
        onNone: () => Object.freeze(Option.none<A>()),
        onSome: Option.some,
    });

/** Detach field metadata while preserving opaque Effect value schemas, ASTs and schema-compatible field operations. */
const snapshotFields = (fields: Fields): Fields =>
    Object.fromEntries(
        Object.entries(fields).map(
            /** Copy each declaration and its optional scalar metadata, never recursively cloning schema constructors. */ ([
                name,
                field,
            ]): readonly [string, Fields[string]] => [
                name,
                {
                    ...field,
                    label: snapshotOption(field.label),
                    target: snapshotOption(field.target),
                },
            ]
        )
    );

/** Capture a resource's admission metadata and field map without retaining caller-owned declaration objects. */
const snapshotResource = (resource: Resource): Resource => ({ ...resource, fields: snapshotFields(resource.fields) });

/** Capture contributor ownership, target and fields independently of the caller's array and map lifetime. */
const snapshotContribution = (contribution: Contribution): Contribution => ({
    ...contribution,
    fields: snapshotFields(contribution.fields),
});

/**
 * Validate combined schema on detached declarations so even a successful composed view cannot mutate registry metadata.
 *
 * Include existing and candidate contributions together so cross-module conflicts cannot pass isolated validation.
 */
const composeState = (state: State, extra: ReadonlyArray<Registered> = []) => {
    const all = [...HashMap.values(state.modules), ...extra];
    return compose(
        all.flatMap(
            /** Collect owned resource definitions from every participating module. */ (registered) =>
                registered.resources.map(snapshotResource)
        ),
        all.flatMap(
            /** Include extensions from other modules in the same composition validation. */ (registered) =>
                registered.contributions.map(snapshotContribution)
        )
    );
};

/**
 * Resolve the module-level gate, which must be one of the module's own declared flags.
 *
 * @param manifest - The decoded module manifest.
 * @param declaredFlags - The module's declared flags by key.
 * @returns The module gates every action inherits.
 */
const moduleGatesOf = (
    manifest: ModuleManifest,
    declaredFlags: ReadonlyMap<string, Flag>
): Either.Either<Array<Flag>, RegistrationError> => {
    const moduleGates: Array<Flag> = [];
    if (manifest.flag !== undefined) {
        const flag = declaredFlags.get(manifest.flag);
        if (flag === undefined) return invalid(manifest.id, `module flag ${manifest.flag} is not declared in flags`);
        moduleGates.push(flag);
    }
    return Either.right(moduleGates);
};

/** The registry snapshot and module facts every action of one registration plan is checked against. */
interface ActionPlanScope {
    readonly state: State;
    readonly module: string;
    readonly declaredFlags: ReadonlyMap<string, Flag>;
    readonly moduleGates: ReadonlyArray<Flag>;
    /** Names already planned in this module, so a module cannot implement one action twice. */
    readonly seen: Set<string>;
}

/** A quota the limiter can enforce: whole requests in a whole, non-empty window. */
const validQuota = (quota: RateLimitQuota): boolean =>
    Number.isSafeInteger(quota.requests) &&
    quota.requests > 0 &&
    Number.isSafeInteger(quota.windowMillis) &&
    quota.windowMillis > 0;

/**
 * Check one implementation's canonical name, description, rate limit, uniqueness and flag, and plan its registry entry.
 *
 * @param scope - The registry snapshot and module facts.
 * @param implementation - One supplied action binding.
 * @returns The planned entry, or the first registration error.
 */
const planAction = <R>(
    scope: ActionPlanScope,
    implementation: ActionBinding<R>
): Either.Either<Planned<R>[number], RegistrationError> => {
    const { spec } = implementation;
    const { name, description, flag } = spec;
    const { module } = scope;
    if (Either.isLeft(Schema.decodeUnknownEither(ActionName)(name)))
        return invalid(module, `${name} is not a canonical action name`);
    if (description.trim() === '') return invalid(module, `${name} has no description`);
    if (!validQuota(spec.rateLimit.caller) || !validQuota(spec.rateLimit.tenant))
        return invalid(module, `${name} has an invalid rate limit`);
    if (scope.seen.has(name)) return Either.left(new DuplicateAction({ action: name, module, registeredBy: module }));
    const existing = HashMap.get(scope.state.actions, name);
    if (Option.isSome(existing)) {
        return Either.left(new DuplicateAction({ action: name, module, registeredBy: existing.value.module }));
    }
    scope.seen.add(name);
    const gates = [...scope.moduleGates];
    if (Option.isSome(flag)) {
        const declared = scope.declaredFlags.get(flag.value);
        if (declared === undefined) return invalid(module, `${name} uses flag ${flag.value}, which is not declared`);
        gates.push(declared);
    }
    return Either.right([name, { module, spec, gates }, implementation]);
};

/**
 * Check schema parts are owned by this module, match its manifest and compose with every registered module.
 *
 * @param state - The registry snapshot.
 * @param manifest - The decoded module manifest.
 * @param parts - The module's supplied parts.
 * @returns The first schema registration error, if any.
 */
const planSchema = <R>(state: State, manifest: ModuleManifest, parts: Parts<R>): Option.Option<RegistrationError> => {
    const module = manifest.id;
    const foreign = [...parts.resources, ...parts.contributions].find(
        /** Reject schema parts whose claimed owner differs from the registering manifest. */ (part) =>
            part.module !== module
    );
    if (foreign !== undefined)
        return Option.some(
            new InvalidModule({ module, reason: `${foreign._tag.toLowerCase()} belongs to module ${foreign.module}` })
        );
    const resources = mismatch(
        module,
        'provided',
        manifest.resources ?? [],
        parts.resources.map(
            /** Compare resource names with manifest claims independently of field composition. */ (resource) =>
                resource.name
        )
    );
    if (Option.isSome(resources)) return resources;
    const composed = composeState(state, [
        { actions: [], resources: parts.resources, contributions: parts.contributions },
    ]);
    return Either.isLeft(composed) ? Option.some(composed.left) : Option.none();
};

/**
 * Checks a decoded module against the current registrations. Pure, so the
 * host runs it once before building the module's layer and again inside
 * `Ref.modify` to commit atomically.
 *
 * This plan is reused inside the atomic commit; checks must depend only on this snapshot and supplied definitions.
 */
const plan = <R>(
    state: State,
    manifest: ModuleManifest,
    parts: Parts<R>
): Either.Either<Planned<R>, RegistrationError> => {
    const module = manifest.id;
    if (HashMap.has(state.modules, module)) return invalid(module, 'the module is already registered');
    const declaredFlags = new Map(
        manifest.flags.map(
            /** Resolve gates only from the module's declared flag definitions. */ (flag) => [flag.key, flag]
        )
    );
    const moduleGates = moduleGatesOf(manifest, declaredFlags);
    if (Either.isLeft(moduleGates)) return Either.left(moduleGates.left);
    const scope: ActionPlanScope = { state, module, declaredFlags, moduleGates: moduleGates.right, seen: new Set() };
    const entries: Array<Planned<R>[number]> = [];
    for (const implementation of parts.actions) {
        const entry = planAction(scope, implementation);
        if (Either.isLeft(entry)) return Either.left(entry.left);
        entries.push(entry.right);
    }
    const actions = mismatch(module, 'implemented', manifest.actions, [...scope.seen]);
    if (Option.isSome(actions)) return Either.left(actions.value);
    const schema = planSchema(state, manifest, parts);
    if (Option.isSome(schema)) return Either.left(schema.value);
    return Either.right(entries);
};

/** Remove one module's owned bindings and schema inventory; closing an already absent registration is a no-op. */
const remove = (state: State, module: string): State =>
    Option.match(HashMap.get(state.modules, module), {
        /** Preserve snapshot identity when the requested module is already absent. */
        onNone: () => state,
        /** Delete the module and only the action names recorded by its successful atomic registration. */
        onSome: (registered) => ({
            modules: HashMap.remove(state.modules, module),
            actions: registered.actions.reduce(
                /** Remove each owned action while preserving unrelated modules' bindings. */ (actions, name) =>
                    HashMap.remove(actions, name),
                state.actions
            ),
        }),
    });

const outcomes: Readonly<Record<string, Outcome>> = {
    UnknownAction: 'unknown-action',
    InvalidInput: 'invalid-input',
    Unavailable: 'unavailable',
    Forbidden: 'forbidden',
    RateLimited: 'rate-limited',
};

/** Project execution into bounded telemetry outcomes without sending failure messages, input or outputs. */
const outcomeOf = <A>(exit: Exit.Exit<A, { readonly _tag: string }>): Outcome =>
    Exit.match(exit, {
        /** Mark a successful Exit independently of its potentially sensitive value. */
        onSuccess: () => 'succeeded',
        /** Inspect typed error tags only; defects and interruptions use the generic failure category. */
        onFailure: (cause) =>
            Option.match(Cause.failureOption(cause), {
                /** Avoid exporting untyped cause details into telemetry dimensions. */
                onNone: () => 'failed',
                /** Allow only the known bounded failure vocabulary; unknown tags remain generic. */
                onSome: (error) => outcomes[error._tag] ?? 'failed',
            }),
    });

/** Trusted host services and the isolated registry one ActionHostLive instance binds every operation to. */
interface HostServices {
    readonly flags: Context.Tag.Service<typeof Flags>;
    readonly authorizer: Context.Tag.Service<typeof Authorizer>;
    readonly identity: Context.Tag.Service<typeof IdentityResolver>;
    readonly policy: Context.Tag.Service<typeof ExecutionPolicy>;
    readonly digest: Context.Tag.Service<typeof InputDigest>;
    readonly executor: Effect.Effect.Success<typeof makeExecutor>;
    readonly state: Ref.Ref<State>;
}

/**
 * Bind the built module environment only to execution, leaving preparation and host policy outside it.
 *
 * @param implementation - One supplied action binding needing module services.
 * @param context - The built module environment.
 * @returns A closed binding whose deferred run receives the module services and the ambient Caller.
 */
const bindModuleServices = <R>(implementation: ActionBinding<R>, context: Context.Context<R>): ActionBinding => ({
    spec: implementation.spec,
    /** Prepare wire input without services, then provide captured module services to the deferred run effect. */
    prepare: (input) =>
        implementation.prepare(input).pipe(
            Effect.map(
                /**
                 * Preserve captured policy operations and supply the handler's environment without rerunning the layer.
                 *
                 * Resolve only Caller at invocation time; every other captured module service keeps its precedence.
                 */ (prepared) => ({
                    ...prepared,
                    run: Effect.contextWithEffect(
                        /** Pick optional ambient Caller supplied by the executor without adding requirements to the closed module binding. */ (
                            environment: Context.Context<never>
                        ) => Effect.provide(prepared.run, Context.merge(context, Context.pick(Caller)(environment)))
                    ),
                })
            )
        ),
});

/**
 * Build a module's layer in its own scope and bind its actions to the built services.
 *
 * @param module - The module being registered.
 * @param moduleScope - The module's child scope.
 * @param manifestId - The decoded module id, for failure attribution.
 * @returns The closed action bindings; a failed activation closes the module scope with its cause.
 */
const moduleBindings = <R, E>(module: ServerModule<R, E>, moduleScope: Scope.CloseableScope, manifestId: string) =>
    Effect.gen(
        /** The no-layer union member can contain only service-free actions. */ function* () {
            /** Close the partially built module scope with the failure cause when activation or publication fails. */
            const release = <Failure>(cause: Cause.Cause<Failure>) => Scope.close(moduleScope, Exit.failCause(cause));
            const bindings: ReadonlyArray<ActionBinding> =
                module.layer === undefined
                    ? module.actions
                    : yield* Layer.buildWithScope(module.layer, moduleScope).pipe(
                          Effect.catchAllDefect(
                              /** Sanitize arbitrary layer defects before they escape module activation. */ () =>
                                  Effect.dieMessage('Module activation defect.')
                          ),
                          Effect.mapError(
                              /** Convert typed provider failures to the fixed public activation-failure reason. */
                              () => new ActivationFailed({ module: manifestId, reason: 'layer-failed' })
                          ),
                          Effect.onError(release),
                          Effect.map(
                              /** Retain the portable specification while capturing services required by its handler. */ (
                                  context
                              ) =>
                                  module.actions.map(
                                      /** Bind one action to the built module environment. */ (implementation) =>
                                          bindModuleServices(implementation, context)
                                  )
                          )
                      );
            return { bindings, release };
        }
    );

/**
 * Replan against the latest registry and publish modules/actions together, leaving the snapshot untouched on failure.
 *
 * @param manifest - The decoded module manifest.
 * @param boundParts - The module's parts with closed action bindings.
 * @returns The atomic Ref.modify step.
 */
const commitRegistration =
    (manifest: ModuleManifest, boundParts: Parts<never>) =>
    /**
     * Plan against the snapshot `Ref.modify` supplies and, only when the plan succeeds, add the module record and its
     * bound actions to a new snapshot. The input snapshot is never mutated.
     *
     * Another registration may have won during layer startup, so the preflight plan is not sufficient authority to
     * publish.
     *
     * @param current - The registry snapshot at the atomic publication point.
     * @returns The plan result paired with the next snapshot, which is `current` itself when the plan is rejected.
     */
    (current: State): readonly [Either.Either<Planned<never>, RegistrationError>, State] => {
        const result = plan(current, manifest, boundParts);
        if (Either.isLeft(result)) return [result, current];
        const next: State = {
            modules: HashMap.set(current.modules, manifest.id, {
                actions: result.right.map(/** Record exact owned names for later scoped removal. */ ([name]) => name),
                resources: boundParts.resources,
                contributions: boundParts.contributions,
            }),
            actions: result.right.reduce(
                /** Install bound handlers with their captured owner and flag metadata into the next immutable snapshot. */
                (actions, [name, entry, implementation]) =>
                    HashMap.set(actions, name, {
                        ...entry,
                        prepare: implementation.prepare,
                    }),
                current.actions
            ),
        };
        return [result, next];
    };

/**
 * Decode and preflight a module before layer startup, returning the decoded manifest and its admitted parts.
 *
 * @param state - The host registry.
 * @param module - The module being registered.
 * @returns The decoded manifest and one admitted declaration snapshot.
 */
const preflightModule = <R, E>(state: Ref.Ref<State>, module: ServerModule<R, E>) =>
    Effect.gen(
        /**
         * Check first, so an invalid module never starts its layer.
         *
         * One admitted declaration snapshot governs preflight, activation waits and atomic publication.
         */ function* () {
            const manifest = yield* Schema.decodeUnknown(ModuleManifest)(module.manifest).pipe(
                Effect.mapError(
                    /** Expose only a bounded manifest-shape diagnostic rather than raw decoding details. */
                    () =>
                        new InvalidModule({
                            module: idOf(module.manifest),
                            reason: 'Manifest does not match its schema.',
                        })
                )
            );
            const parts: Parts<R> = {
                actions: module.actions,
                resources: (module.resources ?? []).map(snapshotResource),
                contributions: (module.contributions ?? []).map(snapshotContribution),
            };
            yield* plan(yield* Ref.get(state), manifest, parts);
            yield* validateDefinitions(
                parts.actions.map(
                    /** Validate portable action definitions before any module services start. */ ({ spec }) => spec
                )
            ).pipe(
                Effect.mapError(
                    /** Attribute action-definition validation failure to this module's registration. */ (error) =>
                        new InvalidModule({ module: manifest.id, reason: error.message })
                )
            );
            return { manifest, parts };
        }
    );

/**
 * Validate and atomically register a module for the caller's scope, releasing its layer after unregistering its surface.
 *
 * @param state - The host registry.
 * @param module - The module being registered.
 * @returns The decoded manifest once the module's surface is published.
 */
const registerModule = <R = never, E = never>(
    state: Ref.Ref<State>,
    module: ServerModule<R, E>
): Effect.Effect<ModuleManifest, RegistrationError, Scope.Scope> =>
    Effect.gen(
        /**
         * Decode and preflight before layer startup, then revalidate against current state at the atomic publication
         * point.
         *
         * The module scope is a child of the caller's scope. Its finalizer is added before the registration's, so
         * removal runs first and release second.
         */ function* () {
            const { manifest, parts } = yield* preflightModule(state, module);
            const moduleScope = yield* Scope.fork(yield* Effect.scope, ExecutionStrategy.sequential);
            const { bindings, release } = yield* moduleBindings(module, moduleScope, manifest.id);
            const boundParts: Parts<never> = { ...parts, actions: bindings };
            yield* Effect.acquireRelease(
                Ref.modify(state, commitRegistration(manifest, boundParts)).pipe(
                    Effect.flatMap(
                        /** Lift the atomic plan result so a rejected registration triggers scope cleanup. */ (
                            result
                        ): Effect.Effect<Planned<never>, RegistrationError> => result
                    )
                ),
                /** Unpublish the registered surface before the earlier module-layer finalizer releases services. */ () =>
                    Ref.update(
                        state,
                        /** Remove from the latest snapshot without losing later unrelated registrations. */ (
                            current
                        ) => remove(current, manifest.id)
                    )
            ).pipe(Effect.onError(release));
            return manifest;
        }
    );

/**
 * Reject removed/replaced bindings and reevaluate every captured gate for this execution checkpoint.
 *
 * @param host - The host services and registry.
 * @param action - The canonical action name.
 * @param entry - The captured registry entry.
 * @returns Success while the same binding is registered and every gate is on.
 */
const entryAvailable = (host: HostServices, action: string, entry: Entry) =>
    Effect.gen(
        /**
         * Reject removed/replaced bindings and reevaluate every captured gate for this execution checkpoint.
         *
         * A same-name replacement is not the captured implementation; never authorize it using the earlier snapshot.
         */ function* () {
            const current = HashMap.get((yield* Ref.get(host.state)).actions, action);
            if (Option.isNone(current) || current.value !== entry) return yield* new UnknownAction({ action });
            for (const gate of entry.gates) {
                const evaluation = yield* host.flags.evaluate(gate);
                if (!evaluation.value) return yield* new Unavailable({ action, reason: 'flag-off' });
            }
        }
    );

/**
 * Resolve one live execution-registry binding, shared by invocation and consent preparation without inventory dispatch.
 *
 * @param host - The host services and registry.
 * @param action - The canonical action name.
 * @param options - The caller's expected action version, if any.
 * @returns The captured specification, preparation and live availability check.
 */
const lookupAction = (host: HostServices, action: string, options?: Pick<InvokeOptions, 'expectedActionVersion'>) =>
    Effect.gen(
        /**
         * Reject version drift before decoding and retain the exact registration for later availability checks.
         *
         * Compare the intent with this captured entry, never a separate inventory lookup. Resource-state
         * expectedVersion is an unrelated policy gate.
         */ function* () {
            const entry = HashMap.get((yield* Ref.get(host.state)).actions, action);
            if (Option.isNone(entry)) return yield* new UnknownAction({ action });
            const { spec, prepare, module } = entry.value;
            const expectedActionVersion = options?.expectedActionVersion;
            if (expectedActionVersion !== undefined && expectedActionVersion !== spec.version)
                return yield* new Forbidden({ action, reason: 'action-version-conflict' });
            yield* Effect.annotateCurrentSpan(Attributes.moduleId, module);
            yield* Effect.annotateCurrentSpan(Attributes.actionVersion, spec.version);
            return { spec, prepare, available: entryAvailable(host, action, entry.value) };
        }
    );

/** One review request: the action, its wire input, the write key and the expected action version. */
interface ReviewRequest {
    readonly action: string;
    readonly input: JsonValue;
    readonly writeKey: string;
    readonly expectedActionVersion?: number | undefined;
}

/**
 * Prepare only a bounded review projection; registered handlers and raw encoded input never escape this operation.
 *
 * @param host - The host services and registry.
 * @param request - The review request.
 * @returns The bounded review projection.
 */
const prepareReview = (host: HostServices, request: ReviewRequest) =>
    Effect.gen(
        /**
         * Refresh authority and bracket codec/policy waits with the same availability gates as execution.
         *
         * Preparation is not consent: a later completion must independently resolve and compare this tuple again.
         */
        function* () {
            const caller = yield* host.identity.resolve(yield* Caller);
            const entry = yield* lookupAction(host, request.action, {
                expectedActionVersion: request.expectedActionVersion,
            });
            yield* entry.available;
            const review = yield* prepareApprovalIntent(entry, request.input, caller, request.writeKey).pipe(
                Effect.provideService(Authorizer, host.authorizer),
                Effect.provideService(ExecutionPolicy, host.policy),
                Effect.provideService(InputDigest, host.digest)
            );
            yield* entry.available;
            return review;
        }
    );

/** One completion request: the reviewed target, the acting principal and the human's reviewed consent. */
interface CompletionRequest {
    readonly action: string;
    readonly input: JsonValue;
    readonly principal: CallerIdentity;
    readonly review: ApprovalPreparation;
    readonly expiresAt: number;
    readonly settings: typeof ApprovalSettings.Encoded;
}

/** The routed SQL stores an approval completion must use. */
interface CompletionStores {
    readonly approvals: Context.Tag.Service<typeof ApprovalStore>;
    readonly identities: Context.Tag.Service<typeof IdentityStore>;
}

/**
 * Decide whether a fresh review projection differs from the reviewed one in canonical form.
 *
 * @param current - The freshly prepared review.
 * @param reviewed - The decoded reviewed tuple.
 * @returns True when the reviewed binding no longer matches.
 */
const reviewChanged = (current: ApprovalPreparation, reviewed: ApprovalPreparation) => {
    const currentJson = canonicalJson(current);
    const reviewedJson = canonicalJson(reviewed);
    return Either.isLeft(currentJson) || Either.isLeft(reviewedJson) || currentJson.right !== reviewedJson.right;
};

/**
 * Match fresh review data after transaction waits, then bracket issuance with current availability checks.
 *
 * @param host - The host services and registry.
 * @param request - The completion request.
 * @param stores - The routed approval and identity stores.
 * @returns The issued approval record.
 */
const completeInTransaction = (host: HostServices, request: CompletionRequest, stores: CompletionStores) =>
    Effect.gen(
        /**
         * Match fresh review data after transaction waits, then bracket issuance with current availability checks.
         *
         * A removed/disabled registration cannot leave an issued proof behind on completion.
         */
        function* () {
            const checked = yield* Schema.decode(ApprovalPreparation)(request.review, {
                onExcessProperty: 'error',
            }).pipe(
                Effect.mapError(
                    /** A typed completion still crosses a trust boundary; parser diagnostics must not escape. */
                    () => new ApprovalFailure({ reason: 'invalid' })
                )
            );
            const human = yield* host.identity.resolve(yield* Caller);
            if (human.kind !== 'human' || human.onBehalfOf !== undefined)
                return yield* new ApprovalFailure({ reason: 'denied' });
            const actor = yield* host.identity.resolve(request.principal);
            const entry = yield* lookupAction(host, request.action, { expectedActionVersion: checked.binding.version });
            const current = yield* prepareReview(host, {
                action: request.action,
                input: request.input,
                writeKey: checked.binding.writeKey,
                expectedActionVersion: checked.binding.version,
            }).pipe(Effect.provideService(Caller, actor));
            if (reviewChanged(current, checked)) return yield* new ApprovalFailure({ reason: 'binding' });
            yield* entry.available;
            const record = yield* issueApproval(
                entry,
                request.input,
                actor,
                checked.binding.writeKey,
                request.settings,
                request.expiresAt
            ).pipe(
                Effect.provideService(Authorizer, host.authorizer),
                Effect.provideService(IdentityResolver, host.identity),
                Effect.provideService(ExecutionPolicy, host.policy),
                Effect.provideService(InputDigest, host.digest),
                Effect.provideService(IdentityStore, stores.identities),
                Effect.provideService(ApprovalStore, stores.approvals),
                Effect.provideService(Caller, human)
            );
            yield* entry.available;
            return record;
        }
    );

/**
 * Complete only against current registration and current SQL identity; no caller-carried handler or policy is accepted.
 *
 * @param host - The host services and registry.
 * @param request - The completion request.
 * @returns The issued approval record.
 */
const completeReview = (host: HostServices, request: CompletionRequest) =>
    Effect.gen(
        /**
         * Serialize proof issue with live identity while keeping the target handler entirely outside consent
         * completion.
         *
         * Optional construction does not grant a fallback: a host without routed SQL stores cannot issue any approval.
         */
        function* () {
            const stores = yield* Effect.serviceOption(ApprovalStore);
            const identities = yield* Effect.serviceOption(IdentityStore);
            if (Option.isNone(stores) || Option.isNone(identities))
                return yield* new ApprovalFailure({ reason: 'unavailable' });
            return yield* stores.value.transaction(
                completeInTransaction(host, request, { approvals: stores.value, identities: identities.value })
            );
        }
    );

/**
 * Execute against one captured registration, retaining durable invocation evidence and payload-free span outcomes.
 *
 * @param host - The host services and registry.
 * @param action - The canonical action name.
 * @param input - The wire input.
 * @param options - The caller's execution intent.
 * @returns The audited execution result.
 */
const executeAction = (host: HostServices, action: string, input: JsonValue, options?: InvokeOptions) =>
    host.executor(action, input, lookupAction(host, action, options), options).pipe(
        Effect.onExit(
            /** Annotate both outer audit failure and captured execution failure through the same bounded outcome vocabulary. */ (
                exit
            ) =>
                Effect.annotateCurrentSpan(
                    Attributes.actionOutcome,
                    Exit.isFailure(exit) ? outcomeOf(exit) : outcomeOf(exit.value.result)
                )
        ),
        Effect.withSpan(actionSpan(action), { attributes: { [Attributes.actionName]: action } })
    );

/**
 * Decide whether one registered action is visible to a refreshed caller: discovery permission and every gate.
 *
 * @param host - The host services and registry.
 * @param caller - The refreshed caller.
 * @param entry - One registry entry.
 * @returns Whether discovery may reveal its specification.
 */
const discoverable = (host: HostServices, caller: CallerIdentity, entry: Entry) =>
    Effect.gen(
        /** Omit denied or disabled actions rather than expose their definitions. */ function* () {
            const permitted = yield* host.authorizer.canInvoke(caller, entry.spec).pipe(
                Effect.as(true),
                Effect.catchTag(
                    'Forbidden',
                    /** Omit denied actions from discovery rather than expose their definitions. */ () =>
                        Effect.succeed(false)
                )
            );
            if (!permitted) return false;
            const enabled = yield* Effect.forEach(
                entry.gates,
                /** Evaluate module and action gates with the same trusted flag service used by invocation. */ (gate) =>
                    host.flags.evaluate(gate)
            );
            return enabled.every(
                /** Require every gate, not merely one enabled flag, before revealing this specification. */ (
                    evaluation
                ) => evaluation.value
            );
        }
    );

/**
 * Discover a validated sorted inventory for refreshed caller authority; decoded-target permission remains invocation-only.
 *
 * @param host - The host services and registry.
 * @param presented - The presented caller.
 * @returns The validated visible inventory.
 */
const listInventory = (host: HostServices, presented: CallerIdentity) =>
    Effect.gen(
        /**
         * Filter one registry snapshot by current discovery permission and every flag before validating the visible
         * inventory.
         *
         * Discovery uses trusted refreshed identity, not caller-supplied grants, but does not authorize a yet-unknown
         * decoded target.
         */ function* () {
            const caller = yield* host.identity
                .resolve(presented)
                .pipe(
                    Effect.mapError(
                        /** Hide resolver failure details behind a fixed inventory denial. */ () =>
                            new Forbidden({ action: '<inventory>', reason: 'identity-unavailable' })
                    )
                );
            const entries = [...HashMap.values((yield* Ref.get(host.state)).actions)].sort(
                /** Keep inventory order stable by canonical action name, independently of registration order. */ (
                    a,
                    b
                ) => a.spec.name.localeCompare(b.spec.name)
            );
            const visible: Array<ActionSpec> = [];
            for (const entry of entries) {
                if (yield* discoverable(host, caller, entry)) visible.push(entry.spec);
            }
            return yield* validateInventory(visible);
        }
    );

/**
 * Assemble the ActionHost service over one isolated registry.
 *
 * @param host - The host services and registry.
 * @returns The ActionHost service.
 */
const actionHostOf = (host: HostServices) => {
    /** Execute against one captured registration, retaining durable invocation evidence and payload-free span outcomes. */
    const execute = (action: string, input: JsonValue, options?: InvokeOptions) =>
        executeAction(host, action, input, options);
    return ActionHost.of({
        /**
         * Register a module in this host's isolated registry for the caller's scope.
         *
         * @param module - The module being registered.
         * @returns The decoded manifest once the module's surface is published; closing the scope unregisters it.
         */
        register: (module) => registerModule(host.state, module),
        actions: Ref.get(host.state).pipe(
            Effect.map(
                /** Expose sorted registered names without claiming caller-specific discovery visibility. */ (
                    current
                ) => [...HashMap.keys(current.actions)].sort()
            )
        ),
        schema: Ref.get(host.state).pipe(
            Effect.flatMap(
                /** Compose the current complete registry schema, including all registered contributions. */ (
                    current
                ) => composeState(current)
            )
        ),
        /** Return the action's encoded result through the same audited engine, omitting receipt metadata only from the projection. */
        invoke: (action, input, options) =>
            execute(action, input, options).pipe(
                Effect.flatMap(
                    /** Restore the captured execution Exit to the result channel after receipt persistence. */ ({
                        result,
                    }) => result
                )
            ),
        execute,
        /** Prepare only a bounded review projection; registered handlers and raw encoded input never escape this operation. */
        prepareApproval: (action, input, writeKey, expectedActionVersion) =>
            prepareReview(host, { action, input, writeKey, expectedActionVersion }),
        /** Complete only against current registration and current SQL identity; no caller-carried handler or policy is accepted. */
        completeApproval: (action, input, principal, ...[review, expiresAt, settings]) =>
            completeReview(host, { action, input, principal, review, expiresAt, settings }),
    });
};

/** The in-process action host. It evaluates flag gates with `Flags` and asks `Authorizer` on every call. */
export const ActionHostLive: Layer.Layer<
    ActionHost | ActionInventory,
    never,
    Flags | Authorizer | IdentityResolver | InputDigest | ExecutionPolicy | Approvals | Audit | Integrity
> = Layer.effectContext(
    Effect.gen(
        /**
         * Build one isolated registry and bind invocation/discovery to the same trusted host services.
         *
         * Registry state belongs to this layer instance; service capture must not create a process-global module
         * registry.
         */ function* () {
            const flags = yield* Flags;
            const authorizer = yield* Authorizer;
            const identity = yield* IdentityResolver;
            const policy = yield* ExecutionPolicy;
            const digest = yield* InputDigest;
            const executor = yield* makeExecutor;
            const state = yield* Ref.make(emptyState);
            const host: HostServices = { flags, authorizer, identity, policy, digest, executor, state };
            /** Discover a validated sorted inventory for refreshed caller authority; decoded-target permission remains invocation-only. */
            const list = (presented: CallerIdentity) => listInventory(host, presented);
            return Context.make(ActionHost, actionHostOf(host)).pipe(
                Context.add(ActionInventory, {
                    list,
                    /** Find only within the caller's refreshed, filtered inventory; hidden actions remain indistinguishable from absent ones. */
                    find: (caller, id) =>
                        list(caller).pipe(
                            Effect.map(
                                /** Preserve absence as Option after applying the same discovery gates as list. */ (
                                    items
                                ) =>
                                    Option.fromNullable(
                                        items.find(
                                            /** Match the portable definition id rather than treating an unchecked lookup as authorization. */ (
                                                item
                                            ) => item.id === id
                                        )
                                    )
                            )
                        ),
                })
            );
        }
    )
);
