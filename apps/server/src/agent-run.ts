/**
 * @file apps/server/src/agent-run.ts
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

import * as Entity from '@effect/cluster/Entity';
import { ShardGroup } from '@effect/cluster/ClusterSchema';
import * as Rpc from '@effect/rpc/Rpc';
import * as Activity from '@effect/workflow/Activity';
import * as Workflow from '@effect/workflow/Workflow';
import { AgentOutputLog, type OutputPayload } from '@eventiva/contracts/agent-output';
import { Caller, CallerIdentity } from '@eventiva/contracts/caller';
import {
    CurrentRunFence,
    Json,
    JsonValue,
    Storage,
    TenantRouter,
    UuidV7,
    type RunFence,
} from '@eventiva/contracts/storage';
import {
    GenAiAttributes,
    ToolCallError,
    ToolCallName,
    type ToolCallError as ToolCallErrorClass,
    toolCallSpan,
} from '@eventiva/contracts/telemetry';
import { canonicalJson, IdentityResolver } from '@eventiva/runtime/invocation';
import type { TelemetryPolicy } from '@eventiva/runtime/telemetry';
import { type Cause, Context, Data, Effect, Either, Exit, Layer, Option, Schema } from 'effect';
import { ClusterActions, entityId } from './cluster-actions.ts';
import { actionEntity } from './cluster-entity.ts';
import { ModuleRunCatalog, runArtifact } from './module-run.ts';

/** Sanitized run failures never carry stored inputs, provider output or transport diagnostics. */
interface RunFailureFields {
    readonly reason: 'denied' | 'conflict' | 'invalid' | 'unavailable' | 'missing' | 'recovery-required';
}
/** Keep the emitted error constructor exact rather than exporting the vendor's open generic. */
const runFailureBase: new (
    fields: RunFailureFields
) => Cause.YieldableError & RunFailureFields & { readonly _tag: 'AgentRunDenied' } = Data.TaggedError('AgentRunDenied');
/** A live access refusal, immutable-input conflict or unavailable mandatory execution adapter. */
export class AgentRunDenied extends runFailureBase {}
const Failure = Schema.Struct({
    _tag: Schema.Literal('AgentRunDenied'),
    reason: Schema.Literal('denied', 'conflict', 'invalid', 'unavailable', 'missing', 'recovery-required'),
});

const Input = Schema.Union(
    Schema.Struct({ _tag: Schema.Literal('Literal'), value: JsonValue }),
    Schema.Struct({ _tag: Schema.Literal('Previous') })
);
const Step = Schema.Union(
    Schema.Struct({ _tag: Schema.Literal('Model'), input: Input }),
    Schema.Struct({
        _tag: Schema.Literal('Action'),
        input: Input,
        action: Schema.NonEmptyString,
        entityKey: Schema.NonEmptyString,
        approvalId: Schema.optional(Schema.NonEmptyString),
        deadline: Schema.optional(Schema.Number),
        expectedState: Schema.optional(Schema.String),
        expectedVersion: Schema.optional(Schema.String),
    })
);

/** Module runs bind trusted retained executable identity at acceptance; input cannot supply a snapshot or owner token. */
export const AgentRunInput = Schema.Struct({
    caller: CallerIdentity,
    runId: UuidV7,
    definition: Schema.Literal('scripted-v1', 'module-v1'),
    steps: Schema.NonEmptyArray(Step),
});
export type AgentRunInput = typeof AgentRunInput.Type;
/** Control callers present their live identity, never a workflow execution id as bearer authority. */
export const AgentRunReference = Schema.Struct({ caller: CallerIdentity, runId: UuidV7 });
export type AgentRunReference = typeof AgentRunReference.Type;

/** Trusted policy must check current run/resource access and model-call approval, timing and state. No default grant exists. */
export class AgentRunAccess extends Context.Tag('@eventiva/server/AgentRunAccess')<
    AgentRunAccess,
    {
        /** Authorize every control operation and step boundary; completed Activities confer no current authority. */
        readonly check: (
            reference: AgentRunReference,
            operation: 'start' | 'status' | 'interrupt' | 'step',
            stepIndex?: number
        ) => Effect.Effect<void, AgentRunDenied>;
    }
>() {}

/** Provider-neutral model execution port; adapters own live model policy and external idempotency limitations. */
export class AgentRunModel extends Context.Tag('@eventiva/server/AgentRunModel')<
    AgentRunModel,
    {
        /** Execute one model call with a tenant-scoped, attempt-independent business key and validated JSON. */
        readonly call: (request: {
            readonly caller: CallerIdentity;
            readonly runId: string;
            readonly stepIndex: number;
            readonly idempotencyKey: string;
            readonly input: JsonValue;
            /** Emit approved text using a deterministic zero-based chunk index, reused unchanged on retry; await each emit. */
            readonly emit: (chunkIndex: number, text: string) => Effect.Effect<void, AgentRunDenied>;
        }) => Effect.Effect<JsonValue, AgentRunDenied>;
    }
>() {}

const Snapshot = Schema.Union(
    Schema.Struct({ state: Schema.Literal('pending') }),
    Schema.Struct({ state: Schema.Literal('succeeded'), output: JsonValue }),
    Schema.Struct({ state: Schema.Literal('failed') })
);

const Run = Workflow.make({
    name: 'EventivaAgentRun-v1',
    payload: { accepted: AgentRunInput },
    success: JsonValue,
    error: Failure,
    /** Input conflicts are rejected in Storage before this stable execution identity is used. */
    idempotencyKey: ({ accepted }) => entityId(accepted.caller, accepted.runId),
}).annotate(
    ShardGroup,
    /** Share the backend's registered workflow/action placement group in every edition. */
    () => 'eventiva-actions'
);

/** Per-run control stays independent of workflow execution; the core helper persists each RPC in the common group. */
const Control = actionEntity('EventivaAgentRunControl-v1', [
    Rpc.make('Start', { payload: AgentRunInput, success: Schema.String, error: Failure }),
    Rpc.make('Status', { payload: AgentRunReference, success: Snapshot, error: Failure }),
    Rpc.make('Interrupt', { payload: AgentRunReference, error: Failure }),
]);

/** Coarse closed classes for Cluster denial reasons; any other reason exports OpenTelemetry's `_OTHER` fallback. */
const toolCallErrors: ReadonlyMap<string, ToolCallErrorClass> = new Map([
    ['invocation-denied', 'denied'],
    ['tenant-route-mismatch', 'denied'],
    ['identity-unavailable', 'unavailable'],
    ['audit-unavailable', 'unavailable'],
    ['stale-attempt', 'stale'],
]);

/**
 * Trace one agent tool call as allow-listed metadata only (EVE-371): operation, tool type, a canonical tool name and a
 * closed failure class. Inputs, outputs, denial text and run, tenant or principal identifiers are never span attributes.
 */
const traceToolCall = <A, E, R>(action: string, call: Effect.Effect<A, E, R>) =>
    call.pipe(
        Effect.tapError(
            /** Export only the coarse closed class of a known denial reason, never reason text, transport errors or causes. */ (
                error
            ) =>
                Effect.annotateCurrentSpan(
                    GenAiAttributes.errorType,
                    (typeof error === 'object' &&
                    error !== null &&
                    'reason' in error &&
                    typeof error.reason === 'string'
                        ? toolCallErrors.get(error.reason)
                        : undefined) ?? '_OTHER'
                )
        ),
        Effect.withSpan(toolCallSpan, {
            captureStackTrace: false,
            attributes: {
                [GenAiAttributes.operationName]: 'execute_tool',
                [GenAiAttributes.toolType]: 'function',
                ...(Schema.is(ToolCallName)(action) ? { [GenAiAttributes.toolName]: action } : {}),
            },
        })
    );

/**
 * The trusted telemetry policy fragment that lets metadata-only tool-call spans leave the process. Merge it into the
 * deployment policy; `tools` must be registered action names, at most 32 (the policy's per-dimension limit), and any
 * name that is not a canonical action name is dropped.
 */
export const toolCallTelemetryPolicy = (tools: ReadonlyArray<string>): TelemetryPolicy => ({
    messages: { [toolCallSpan]: 'Agent tool call completed.' },
    attributes: {
        [GenAiAttributes.operationName]: ['execute_tool'],
        [GenAiAttributes.toolType]: ['function'],
        [GenAiAttributes.toolName]: tools.filter(
            /** Approve only canonical action names; the span never carries any other tool name. */ (tool) =>
                Schema.is(ToolCallName)(tool)
        ),
        [GenAiAttributes.errorType]: ToolCallError.literals,
    },
});

/** Canonical JSON distinguishes changed definitions without depending on transport property ordering. */
const canonical = <A>(value: A) =>
    canonicalJson(value).pipe(
        Either.mapLeft(
            /** Do not expose rejected data or parser diagnostics across the run boundary. */
            () => new AgentRunDenied({ reason: 'invalid' })
        )
    );

/** Resolve current identity and enforce tenant/address integrity before any stored input/result is read. */
const authorize = (reference: AgentRunReference, operation: 'start' | 'status' | 'interrupt' | 'step', step?: number) =>
    Effect.gen(
        /**
         * Refresh authority before performing any tenant-routed lookup.
         *
         * Policy is live even when the requested workflow or its Activities have completed.
         */ function* () {
            const resolver = yield* IdentityResolver;
            const caller = yield* resolver.resolve(reference.caller);
            if (caller.tenant === undefined || (yield* canonical(caller)) !== (yield* canonical(reference.caller)))
                return yield* new AgentRunDenied({ reason: 'denied' });
            yield* (yield* AgentRunAccess).check({ ...reference, caller }, operation, step);
            return caller;
        }
    ).pipe(
        Effect.mapError(
            /** Identity diagnostics are not run data and must not escape this boundary. */
            () => new AgentRunDenied({ reason: 'denied' })
        )
    );

/** An authenticated tenant, as carried by a refreshed caller identity. */
type TenantId = NonNullable<CallerIdentity['tenant']>;

/** Bind the exact retained module snapshot together with acceptance; a missing artifact never selects a newer default. */
const acceptModuleRun = (store: Storage['Type'], tenant: TenantId, candidate: AgentRunInput) =>
    Effect.gen(
        /** Acceptance records and the exact snapshot either commit together or remain absent together. */ function* () {
            const catalog = yield* Effect.serviceOption(ModuleRunCatalog);
            if (
                Option.isNone(catalog) ||
                candidate.steps.some(
                    /** This increment binds action executables, not an unrecorded external model adapter. */ (step) =>
                        step._tag !== 'Action'
                )
            )
                return yield* new AgentRunDenied({ reason: 'recovery-required' });
            const previous = yield* store.getRun(tenant, candidate.runId);
            const snapshot = previous?.snapshot ?? catalog.value.current;
            yield* runArtifact(snapshot).pipe(Effect.provideService(ModuleRunCatalog, catalog.value));
            yield* store.acceptRun(
                tenant,
                candidate.runId,
                yield* canonical(candidate).pipe(Effect.flatMap(Schema.decode(Json))),
                snapshot
            );
        }
    );

/** Insert the immutable acceptance record once; a duplicate id falls through to exact-input comparison. */
const admitCandidate = (store: Storage['Type'], tenant: TenantId, candidate: AgentRunInput) =>
    Effect.gen(
        /**
         * Bind module identity first, then the unique tenant-local run record.
         *
         * A unique tenant-local record binds the logical id before Workflow.execute. A crash after acceptance can
         * safely retry Start with exactly the same definition.
         */ function* () {
            if (candidate.definition === 'module-v1') yield* acceptModuleRun(store, tenant, candidate);
            yield* store
                .create({
                    id: candidate.runId,
                    state: 'agent-run.accepted-v1',
                    version: 0,
                    leaseUntil: null,
                    payload: yield* canonical(candidate).pipe(Effect.flatMap(Schema.decode(Json))),
                })
                .pipe(
                    Effect.catchTag(
                        'StorageConflict',
                        /** Only a unique-id collision is eligible for immutable-input comparison. */
                        (error) => (error.reason === 'duplicate' ? Effect.void : Effect.fail(error))
                    )
                );
        }
    );

/** Read the persisted acceptance and compare it with the caller and any candidate, never overwriting it. */
const readAccepted = (store: Storage['Type'], reference: AgentRunReference, candidate: AgentRunInput | undefined) =>
    Effect.gen(
        /**
         * A missing, foreign or changed definition refuses the run without revealing stored input.
         *
         * The same tenant cannot read another principal's cached confidential output.
         */ function* () {
            const record = yield* store.get(reference.runId);
            if (record === undefined) return yield* new AgentRunDenied({ reason: 'missing' });
            if (record.state !== 'agent-run.accepted-v1') return yield* new AgentRunDenied({ reason: 'conflict' });
            const accepted = yield* Schema.decodeUnknown(AgentRunInput)(record.payload);
            if ((yield* canonical(accepted.caller)) !== (yield* canonical(reference.caller)))
                return yield* new AgentRunDenied({ reason: 'denied' });
            if (candidate !== undefined && (yield* canonical(accepted)) !== (yield* canonical(candidate)))
                return yield* new AgentRunDenied({ reason: 'conflict' });
            return accepted;
        }
    );

/** Route only after identity refresh and remove no tenant transaction context inside the route. */
const acceptedRun = (reference: AgentRunReference, candidate?: AgentRunInput) =>
    Effect.gen(
        /**
         * Admit immutable input inside the authenticated tenant route only.
         *
         * Caller is supplied only after live identity refresh; the reference is never a database selector.
         */ function* () {
            const routing = yield* TenantRouter;
            const caller = reference.caller;
            if (caller.tenant === undefined) return yield* new AgentRunDenied({ reason: 'denied' });
            const tenant = caller.tenant;
            return yield* routing
                .run(
                    caller.tenant,
                    Effect.gen(
                        /**
                         * Compare persisted acceptance after unique insertion, never overwrite it.
                         *
                         * The operational record and immutable module identity share one tenant transaction, including
                         * duplicate admission.
                         */ function* () {
                            const store = yield* Storage;
                            return yield* store.transaction(
                                Effect.gen(
                                    /** Admission and comparison run in the same tenant transaction. */ function* () {
                                        if (candidate !== undefined) yield* admitCandidate(store, tenant, candidate);
                                        return yield* readAccepted(store, reference, candidate);
                                    }
                                )
                            );
                        }
                    )
                )
                .pipe(Effect.provideService(Caller, caller));
        }
    ).pipe(
        Effect.catchTags({
            /** Distinguish exact-schema recovery refusal from transient storage failure without exposing diagnostics. */
            StorageFailure: (error) =>
                Effect.fail(
                    new AgentRunDenied({
                        reason: error.operation === 'run-recovery-required' ? 'recovery-required' : 'unavailable',
                    })
                ),
            /** Non-duplicate storage conflicts remain safe input conflicts. */
            StorageConflict: () => Effect.fail(new AgentRunDenied({ reason: 'conflict' })),
            /** Malformed stored data cannot be executed using a fallback definition. */
            ParseError: () => Effect.fail(new AgentRunDenied({ reason: 'invalid' })),
            /** Do not reveal another routed tenant's existence. */
            RoutingDenied: () => Effect.fail(new AgentRunDenied({ reason: 'denied' })),
            /** Missing retained executable/config/schema artifacts never select a newer admission default. */
            RunRecoveryRequired: () => Effect.fail(new AgentRunDenied({ reason: 'recovery-required' })),
        })
    );

/** Reauthorize an accepted run for confidential output reads without treating an execution id as authority. */
export const authorizeAgentOutput = (reference: AgentRunReference) =>
    Effect.gen(
        /**
         * Current identity and run ownership precede every page, including reads after completion.
         *
         * A valid execution identifier cannot replace either live policy or the accepted caller's exact ownership
         * binding.
         */ function* () {
            yield* authorize(reference, 'status');
            yield* acceptedRun(reference);
        }
    );

/** Capture only trusted adapters and the routing services every run attempt and control handler reuses. */
const capturePorts = Effect.gen(
    /**
     * Missing execution adapters fail before either registration or acceptance.
     *
     * Do not capture bootstrap Scope, WorkflowInstance, Caller or transaction services.
     */ function* () {
        const modelPort = yield* Effect.serviceOption(AgentRunModel);
        const accessPort = yield* Effect.serviceOption(AgentRunAccess);
        const outputPort = yield* Effect.serviceOption(AgentOutputLog);
        if (Option.isNone(modelPort) || Option.isNone(accessPort) || Option.isNone(outputPort))
            return yield* new AgentRunDenied({ reason: 'unavailable' });
        const catalog = yield* Effect.serviceOption(ModuleRunCatalog);
        const baseDependencies = (yield* Effect.context<IdentityResolver | TenantRouter | ClusterActions>()).pipe(
            Context.pick(IdentityResolver, TenantRouter, ClusterActions),
            Context.add(AgentRunAccess, accessPort.value)
        );
        const dependencies = Option.isSome(catalog)
            ? Context.add(baseDependencies, ModuleRunCatalog, catalog.value)
            : baseDependencies;
        return {
            model: modelPort.value,
            output: outputPort.value,
            catalog,
            baseDependencies,
            dependencies,
            actions: Context.get(dependencies, ClusterActions),
        };
    }
);
/** The trusted adapters and service snapshot captured once at registration. */
type RunPorts = Effect.Effect.Success<typeof capturePorts>;

/** Acquire exactly once per workflow attempt; a stale attempt never refreshes its epoch after takeover. */
const claim = (ports: RunPorts, accepted: AgentRunInput) =>
    Effect.gen(
        /**
         * Resolve exact recorded artifacts before committing a tenant-local owner transfer.
         *
         * Scripted workflows have no recorded module identity; module attempts acquire once and retain that token until
         * exit.
         */ function* () {
            if (accepted.definition === 'scripted-v1') return undefined;
            const catalog = ports.catalog;
            const caller = yield* authorize(accepted, 'step', 1);
            if (caller.tenant === undefined || Option.isNone(catalog))
                return yield* new AgentRunDenied({ reason: 'recovery-required' });
            const tenant = caller.tenant;
            return yield* Context.get(ports.baseDependencies, TenantRouter)
                .run(
                    caller.tenant,
                    Effect.gen(
                        /**
                         * Read acceptance from tenant authority rather than Workflow payload or current defaults.
                         *
                         * Reject unavailable artifacts before advancing ownership so a bad deployment cannot steal a
                         * recoverable run.
                         */ function* () {
                            const store = yield* Storage;
                            const stored = yield* store.getRun(tenant, accepted.runId);
                            if (!stored || (yield* canonical(stored.input)) !== (yield* canonical(accepted)))
                                return yield* new AgentRunDenied({ reason: 'recovery-required' });
                            yield* runArtifact(stored.snapshot).pipe(
                                Effect.provideService(ModuleRunCatalog, catalog.value)
                            );
                            return yield* store.claimRun(
                                tenant,
                                accepted.runId,
                                stored.epoch,
                                catalog.value.incarnation
                            );
                        }
                    )
                )
                .pipe(Effect.provideService(Caller, caller));
        }
    ).pipe(
        Effect.provide(ports.dependencies),
        Effect.mapError(
            /** Refuse recovery without exposing stored identity, artifacts or database diagnostics. */ () =>
                new AgentRunDenied({ reason: 'recovery-required' })
        )
    );

/** One explicitly selected output event and the run fence it is released under. */
interface OutputEntry {
    readonly accepted: AgentRunInput;
    readonly stepIndex: number;
    readonly eventId: string;
    readonly payload: OutputPayload;
    readonly fence: RunFence | undefined;
}

/** Persist only explicitly selected output through the same authenticated tenant route as run acceptance. */
const append = (ports: RunPorts, entry: OutputEntry) =>
    Effect.gen(
        /**
         * The identity is allocated by orchestration before the retryable SQL effect, never by the adapter.
         *
         * Model execution permission can be revoked while producing text, so each release refreshes step authority.
         */ function* () {
            const caller = yield* authorize(entry.accepted, 'step', entry.stepIndex);
            if (caller.tenant === undefined) return yield* new AgentRunDenied({ reason: 'denied' });
            const write = ports.output.append({
                runId: entry.accepted.runId,
                eventId: entry.eventId,
                payload: entry.payload,
            });
            yield* Context.get(ports.dependencies, TenantRouter)
                .run(
                    caller.tenant,
                    entry.fence === undefined ? write : write.pipe(Effect.provideService(CurrentRunFence, entry.fence))
                )
                .pipe(Effect.provideService(Caller, caller));
        }
    ).pipe(
        Effect.provide(ports.dependencies),
        Effect.mapError(
            /** Output failure cannot expose raw provider text or SQL diagnostics. */ () =>
                new AgentRunDenied({ reason: 'unavailable' })
        )
    );

/** Everything one step Activity needs: the trusted ports, the accepted run, its fence and the selected input. */
interface StepContext {
    readonly ports: RunPorts;
    readonly accepted: AgentRunInput;
    readonly fence: RunFence | undefined;
    readonly stepIndex: number;
    readonly input: JsonValue;
}
/** An accepted action step. */
type ActionStep = Extract<typeof Step.Type, { readonly _tag: 'Action' }>;

/**
 * Record safe completion metadata for one step; never implicitly copy tool output or its input into this log.
 *
 * @param context - The step being completed.
 * @returns The output append for the step's completion event.
 */
const appendCompletion = (context: StepContext) =>
    append(context.ports, {
        accepted: context.accepted,
        stepIndex: context.stepIndex,
        eventId: `step:${context.stepIndex}:complete`,
        payload: {
            _tag: 'StepCompleted',
            stepIndex: context.stepIndex,
        },
        fence: context.fence,
    });

/**
 * Stable producer ordinals deduplicate an unfinished model Activity after runner loss.
 *
 * Reject unusable ordinals before constructing retry identity; attempts must share the same logical key.
 */
const emitText = (context: StepContext, chunkIndex: number, text: string) => {
    if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0)
        return Effect.fail(new AgentRunDenied({ reason: 'invalid' }));
    return append(context.ports, {
        accepted: context.accepted,
        stepIndex: context.stepIndex,
        eventId: `step:${context.stepIndex}:text:${chunkIndex}`,
        payload: { _tag: 'Text', text },
        fence: context.fence,
    });
};

/** Invoke the injected model port for one step, then record its completion. */
const modelStep = (context: StepContext, caller: CallerIdentity, idempotencyKey: string) =>
    Effect.gen(
        /** Text is released chunk by chunk under refreshed step authority. */ function* () {
            const result: JsonValue = yield* context.ports.model.call({
                caller,
                runId: context.accepted.runId,
                stepIndex: context.stepIndex,
                idempotencyKey,
                input: context.input,
                /** Stable producer ordinals deduplicate an unfinished model Activity after runner loss. */
                emit: (chunkIndex, text) => emitText(context, chunkIndex, text),
            });
            yield* appendCompletion(context);
            return result;
        }
    );

/** Execute one action step through ClusterActions, then record its completion. */
const actionStep = (context: StepContext, step: ActionStep, caller: CallerIdentity, idempotencyKey: string) =>
    Effect.gen(
        /**
         * Tool output is returned to the run but never copied into the output log.
         *
         * ClusterActions reaches the same authorized ActionHost and tenant A1 transaction.
         * Completion metadata is safe; never implicitly copy tool output or its input into this log.
         */ function* () {
            const fence = context.fence;
            const result: Effect.Effect.Success<ReturnType<ClusterActions['Type']['execute']>> = yield* traceToolCall(
                step.action,
                context.ports.actions.execute({
                    caller,
                    entityKey: step.entityKey,
                    action: step.action,
                    input: context.input,
                    ...(fence === undefined ? {} : { fence }),
                    intent: {
                        idempotencyKey,
                        ...(step.approvalId === undefined ? {} : { approvalId: step.approvalId }),
                        ...(step.deadline === undefined ? {} : { deadline: step.deadline }),
                        ...(step.expectedState === undefined ? {} : { expectedState: step.expectedState }),
                        ...(step.expectedVersion === undefined ? {} : { expectedVersion: step.expectedVersion }),
                    },
                })
            ).pipe(
                Effect.mapError(
                    /** Preserve fail-closed tool denial without leaking action internals. */
                    () => new AgentRunDenied({ reason: 'denied' })
                )
            );
            yield* appendCompletion(context);
            return result.output;
        }
    );

/** The raw effect of one step Activity. */
const stepEffect = (context: StepContext, step: typeof Step.Type) =>
    Effect.gen(
        /** Reauthorize at the raw effect boundary before invoking the injected executor. */ function* () {
            const caller = yield* authorize(context.accepted, 'step', context.stepIndex);
            const idempotencyKey = `${context.accepted.runId}:${context.stepIndex}`;
            if (step._tag === 'Model') return yield* modelStep(context, caller, idempotencyKey);
            return yield* actionStep(context, step, caller, idempotencyKey);
        }
    );

/** Replay only pure input selection; each raw model/action entry belongs to one persisted Activity. */
const runSteps = (ports: RunPorts, accepted: AgentRunInput) =>
    Effect.gen(
        /**
         * Recover ordered Activity outputs before selecting the next call's input.
         *
         * This boundary runs after the previous Activity's durable reply, including on replay.
         */ function* () {
            const fence = yield* claim(ports, accepted);
            let previous: JsonValue = null;
            for (const [offset, step] of accepted.steps.entries()) {
                const stepIndex = offset + 1;
                const input: JsonValue = step.input._tag === 'Previous' ? previous : step.input.value;
                yield* authorize(accepted, 'step', stepIndex);
                previous = yield* Activity.make<AgentRunAccess | IdentityResolver, typeof JsonValue, typeof Failure>({
                    name: `step:${stepIndex}:${step._tag}`,
                    success: JsonValue,
                    error: Failure,
                    execute: stepEffect({ ports, accepted, fence, stepIndex, input }, step),
                });
            }
            return previous;
        }
    ).pipe(Effect.provide(ports.dependencies));

/** Live access and entity-address validation for one control operation. */
type ControlAccess = (
    reference: AgentRunReference,
    operation: 'start' | 'status' | 'interrupt'
) => Effect.Effect<void, AgentRunDenied>;

/** Persist acceptance then submit without awaiting the Workflow lifetime. */
const startRun = (ports: RunPorts, access: ControlAccess, payload: AgentRunInput) =>
    Effect.gen(
        /**
         * Bind the complete accepted definition before enqueueing durable execution.
         *
         * Acceptance must win unique insertion before Workflow idempotency can hide input changes.
         */ function* () {
            yield* access(payload, 'start');
            const first = payload.steps[0];
            if (first.input._tag === 'Previous') return yield* new AgentRunDenied({ reason: 'invalid' });
            const accepted = yield* acceptedRun(payload, payload).pipe(Effect.provide(ports.dependencies));
            return yield* Run.execute({ accepted }, { discard: true });
        }
    );

/** Reauthorize before looking up even a previously completed Workflow result. */
const runStatus = (ports: RunPorts, access: ControlAccess, payload: AgentRunReference) =>
    Effect.gen(
        /**
         * Live access precedes any potentially confidential cached output lookup.
         *
         * Reconstruct the execution id from accepted input, never from a bearer-supplied id.
         */ function* () {
            yield* access(payload, 'status');
            const accepted = yield* acceptedRun(payload).pipe(Effect.provide(ports.dependencies));
            const result = yield* Run.poll(yield* Run.executionId({ accepted }));
            if (result?._tag !== 'Complete') return { state: 'pending' as const };
            return Exit.isSuccess(result.exit)
                ? { state: 'succeeded' as const, output: result.exit.value }
                : { state: 'failed' as const };
        }
    );

/** Send the engine's interrupt signal; do not await completion or disclose output. */
const interruptRun = (ports: RunPorts, access: ControlAccess, payload: AgentRunReference) =>
    Effect.gen(
        /**
         * Only an authorized principal may signal this exact accepted run.
         *
         * Use accepted identity so cancellation cannot target a different cached execution.
         */ function* () {
            yield* access(payload, 'interrupt');
            const accepted = yield* acceptedRun(payload).pipe(Effect.provide(ports.dependencies));
            yield* Run.interrupt(yield* Run.executionId({ accepted }));
        }
    );

/** Bind short control handlers to their tenant-namespaced entity address. */
const controlHandlers = (ports: RunPorts) =>
    Effect.gen(
        /** Validate the receiving entity address before accepting, querying or interrupting work. */ function* () {
            const address = yield* Entity.CurrentAddress;
            /** Validate the receiving entity address before accepting, querying or interrupting work. */
            const access: ControlAccess = (reference, operation) =>
                Effect.gen(
                    /**
                     * Reject mismatched addresses even when identity resolution succeeds.
                     *
                     * A valid tenant identity still cannot address another run's control mailbox.
                     */ function* () {
                        const caller = yield* authorize(reference, operation);
                        if (entityId(caller, reference.runId) !== address.entityId)
                            return yield* new AgentRunDenied({ reason: 'denied' });
                    }
                ).pipe(Effect.provide(ports.dependencies));
            return {
                /** Persist acceptance then submit without awaiting the Workflow lifetime. */
                Start: ({ payload }: { readonly payload: AgentRunInput }) => startRun(ports, access, payload),
                /** Reauthorize before looking up even a previously completed Workflow result. */
                Status: ({ payload }: { readonly payload: AgentRunReference }) => runStatus(ports, access, payload),
                /** Send the engine's interrupt signal; do not await completion or disclose output. */
                Interrupt: ({ payload }: { readonly payload: AgentRunReference }) =>
                    interruptRun(ports, access, payload),
            };
        }
    );

/** Register the reusable run and short control entity before backend membership readiness. Required adapters have no fallback. */
export const registerAgentRuns = Effect.gen(
    /** Capture only trusted adapters and register before backend readiness opens. */ function* () {
        const ports = yield* capturePorts;
        yield* Layer.build(
            Run.toLayer(
                /** Replay only pure input selection; each raw model/action entry belongs to one persisted Activity. */
                ({ accepted }) => runSteps(ports, accepted)
            )
        );
        yield* Layer.build(Control.toLayer(controlHandlers(ports), { concurrency: 1 }));
    }
);

/** Obtain an internal run handle from the existing Sharding service; never expose raw persisted replies publicly. */
export const agentRuns = Effect.gen(
    /** Create fresh per-invocation transports over the existing internal Sharding service. */ function* () {
        const client = yield* Control.client;
        return {
            /** Fresh transport invocation ids preserve conflict and live-access checks for duplicate starts. */
            start: (input: AgentRunInput) => client(entityId(input.caller, input.runId)).Start(input),
            /** Query by tenant/principal-bound logical run identity, not a caller-selected execution id. */
            status: (reference: AgentRunReference) =>
                client(entityId(reference.caller, reference.runId)).Status(reference),
            /** Signal cancellation through a short per-run handler without occupying the execution entity. */
            interrupt: (reference: AgentRunReference) =>
                client(entityId(reference.caller, reference.runId)).Interrupt(reference),
        };
    }
);
