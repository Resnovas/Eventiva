/**
 * @file packages/contracts/src/telemetry.ts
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
import { ActionName } from './action.ts';

/**
 * OpenTelemetry-ready names. Instrumentation uses Effect's own tracer, logger
 * and metrics (`Effect.withSpan`); an exporter is chosen by the application,
 * never by a contract. Attribute values carry identifiers, never personal data.
 */

/**
 * Span and attribute names, in the style of the OpenTelemetry semantic conventions. Values recorded under these keys
 * are identifiers such as action and module names, never personal data.
 *
 * @since 0.0.1
 * @example
 * yield* Effect.annotateCurrentSpan(Attributes.moduleId, module);
 */
export const Attributes = {
    actionName: 'eventiva.action.name',
    actionVersion: 'eventiva.action.version',
    actionOutcome: 'eventiva.action.outcome',
    moduleId: 'eventiva.module.id',
    /** OpenTelemetry semantic convention for feature flags. */
    flagKey: 'feature_flag.key',
} as const;

/**
 * The closed set of outcomes recorded on an action span under `Attributes.actionOutcome`.
 *
 * @since 0.0.1
 * @example
 * const outcome: Outcome = 'invalid-input';
 */
export type Outcome =
    'succeeded' | 'failed' | 'invalid-input' | 'unavailable' | 'forbidden' | 'rate-limited' | 'unknown-action';

/**
 * The span name for one invocation of an action: the action name prefixed with `action.`.
 *
 * @since 0.0.1
 * @param name - The invoked action's name, for example `settings.read`.
 * @returns The span name, for example `action.settings.read`.
 * @example
 * const traced = Effect.withSpan(actionSpan(action), { attributes: { [Attributes.actionName]: action } });
 */
export const actionSpan = (name: string): string => `action.${name}`;

/**
 * OpenTelemetry GenAI semantic-convention attribute names for metadata-only tool-call analytics. A tool-call span
 * exports only these keys: tool inputs, outputs, previews, error text and run, tenant or principal identifiers are never
 * attributes (owner decision, 10 Dec 2026, EVE-371).
 *
 * @since 0.0.1
 * @example
 * const traced = Effect.withSpan(call, toolCallSpan, { attributes: { [GenAiAttributes.operationName]: 'execute_tool' } });
 */
export const GenAiAttributes = {
    operationName: 'gen_ai.operation.name',
    toolName: 'gen_ai.tool.name',
    toolType: 'gen_ai.tool.type',
    /** OpenTelemetry's general error classification, restricted here to the closed `ToolCallError` classes. */
    errorType: 'error.type',
} as const;

/**
 * The declared telemetry code of one agent tool-call span. A static code, not the OpenTelemetry display name
 * `execute_tool <tool>`, so the span name can never carry a user-supplied string.
 *
 * @since 0.0.1
 * @example
 * const policy = { messages: { [toolCallSpan]: 'Agent tool call completed.' }, attributes: {} };
 */
export const toolCallSpan = 'gen_ai.execute_tool';

/**
 * A tool name that may be exported: a canonical dotted action name of at most 96 characters. It is checked again
 * against the deployment's exact telemetry allow-list before it leaves the process.
 *
 * @since 0.0.1
 * @example
 * const exportable = Schema.is(ToolCallName)('fixture.run');
 */
export const ToolCallName = ActionName.pipe(Schema.maxLength(96));

/**
 * The closed, coarse failure classes a tool-call span may export as `error.type`; `_OTHER` is OpenTelemetry's
 * fallback for any failure outside the known classes. No failure message, reason text or cause is ever exported.
 *
 * @since 0.0.1
 * @example
 * const failure: ToolCallError = 'denied';
 */
export const ToolCallError = Schema.Literal('denied', 'unavailable', 'stale', '_OTHER');
/**
 * One closed tool-call failure class.
 *
 * @since 0.0.1
 * @example
 * const failure: ToolCallError = '_OTHER';
 */
export type ToolCallError = typeof ToolCallError.Type;

/**
 * The complete exported attribute set of one tool-call span. Decode an exported record's attributes with
 * `onExcessProperty: 'error'` to prove it carries nothing beyond this metadata. Timing and the succeeded or failed
 * outcome travel in the record's own `durationMs` and `outcome` fields.
 *
 * @since 0.0.1
 * @example
 * const metadata = yield* Schema.decodeUnknown(ToolCallAttributes)(record.attributes, { onExcessProperty: 'error' });
 */
export const ToolCallAttributes = Schema.Struct({
    [GenAiAttributes.operationName]: Schema.Literal('execute_tool'),
    [GenAiAttributes.toolType]: Schema.Literal('function'),
    [GenAiAttributes.toolName]: Schema.optional(ToolCallName),
    [GenAiAttributes.errorType]: Schema.optional(ToolCallError),
});
/**
 * A decoded tool-call attribute set.
 *
 * @since 0.0.1
 * @example
 * const metadata: ToolCallAttributes = { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.type': 'function' };
 */
export type ToolCallAttributes = typeof ToolCallAttributes.Type;
