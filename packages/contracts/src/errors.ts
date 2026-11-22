/**
 * @file packages/contracts/src/errors.ts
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
import { JsonValue } from './storage.ts';

/**
 * Platform errors every action surface can return. They cross HTTP, RPC, MCP
 * and agent transports, so they are `Schema.TaggedError` classes that encode.
 */

/**
 * Error returned when no action with the requested canonical name is registered.
 *
 * @since 0.0.1
 * @example
 * import { UnknownAction } from '@eventiva/contracts/errors';
 * const err = new UnknownAction({ action: 'billing.missing' });
 */
export class UnknownAction extends Schema.TaggedError<UnknownAction>()('UnknownAction', {
    action: Schema.String,
}) {}

/**
 * Error returned when the wire input does not decode against the action's input schema.
 *
 * @since 0.0.1
 * @example
 * import { InvalidInput } from '@eventiva/contracts/errors';
 * const err = new InvalidInput({ action: 'crm.org.create', message: 'Expected non-empty name' });
 */
export class InvalidInput extends Schema.TaggedError<InvalidInput>()('InvalidInput', {
    action: Schema.String,
    message: Schema.String,
}) {}

/**
 * Error returned when the action exists but its controlling feature flag is off.
 *
 * @since 0.0.1
 * @example
 * import { Unavailable } from '@eventiva/contracts/errors';
 * const err = new Unavailable({ action: 'invoice.issue', reason: 'flag-off' });
 */
export class Unavailable extends Schema.TaggedError<Unavailable>()('Unavailable', {
    action: Schema.String,
    reason: Schema.Literal('flag-off'),
}) {}

/**
 * Error returned when the caller may not invoke the action or act on the named target.
 *
 * Raised before decoding when the caller lacks permission, so an unauthorized caller learns nothing about whether its input was valid.
 *
 * @since 0.0.1
 * @example
 * import { Forbidden } from '@eventiva/contracts/errors';
 * const err = new Forbidden({ action: 'invoice.issue', reason: 'missing-permission' });
 */
export class Forbidden extends Schema.TaggedError<Forbidden>()('Forbidden', {
    action: Schema.String,
    reason: Schema.String,
}) {}

/**
 * Error returned when an action handler failed with one of its declared domain errors, carried in JSON-encoded form.
 *
 * @since 0.0.1
 * @example
 * import { ActionFailed } from '@eventiva/contracts/errors';
 * const err = new ActionFailed({ action: 'invoice.issue', error: { _tag: 'Conflict' } });
 */
export class ActionFailed extends Schema.TaggedError<ActionFailed>()('ActionFailed', {
    action: Schema.String,
    error: JsonValue,
}) {}

/**
 * Schema union of every platform error an action invocation can fail with across HTTP, RPC, MCP, and agent transports.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { PlatformError } from '@eventiva/contracts/errors';
 * const decodeError = Schema.decodeUnknownSync(PlatformError);
 */
export const PlatformError = Schema.Union(UnknownAction, InvalidInput, Unavailable, Forbidden, ActionFailed);
/**
 * Union type of all encoded platform errors returned by action surfaces.
 *
 * @since 0.0.1
 * @example
 * import type { PlatformError } from '@eventiva/contracts/errors';
 * const tagOf = (error: PlatformError) => error._tag;
 */
export type PlatformError = typeof PlatformError.Type;
