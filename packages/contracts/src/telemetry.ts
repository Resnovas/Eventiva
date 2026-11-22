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

/**
 * OpenTelemetry-ready names. Instrumentation uses Effect's own tracer, logger
 * and metrics (`Effect.withSpan`); an exporter is chosen by the application,
 * never by a contract. Attribute values carry identifiers, never personal data.
 */

/**
 * Span and attribute names following OpenTelemetry semantic conventions for action invocations and feature flags.
 *
 * @since 0.0.1
 * @example
 * import { Attributes } from '@eventiva/contracts/telemetry';
 * const key = Attributes.actionName;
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
 * Closed set of action invocation outcomes recorded on an OpenTelemetry span.
 *
 * @since 0.0.1
 * @example
 * import type { Outcome } from '@eventiva/contracts/telemetry';
 * const outcome: Outcome = 'succeeded';
 */
export type Outcome = 'succeeded' | 'failed' | 'invalid-input' | 'unavailable' | 'forbidden' | 'unknown-action';

/**
 * Build the OpenTelemetry span name for one invocation of a named action.
 *
 * @since 0.0.1
 * @param name - Canonical dot-separated action name (for example `inventory.product.create`).
 * @returns The prefixed span name `action.<name>`.
 * @example
 * import { actionSpan } from '@eventiva/contracts/telemetry';
 * const span = actionSpan('inventory.product.create');
 */
export const actionSpan = (name: string): string => `action.${name}`;
