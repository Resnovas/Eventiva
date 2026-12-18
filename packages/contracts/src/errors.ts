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
 * No action with this canonical name is registered. It is also raised when the binding found at lookup was removed
 * or replaced before execution, so an earlier registration is never used.
 *
 * @since 0.0.1
 * @example
 * const error = new UnknownAction({ action: 'events.create' });
 */
export class UnknownAction extends Schema.TaggedError<UnknownAction>()('UnknownAction', {
    action: Schema.String,
}) {}

/**
 * The wire input does not decode against the action's input schema, including when it has excess properties or its
 * decoded value does not encode as JSON. Keep `message` a fixed public summary, never decoder detail or a rejected value.
 *
 * @since 0.0.1
 * @example
 * const error = new InvalidInput({ action: 'events.create', message: 'Input does not match its schema.' });
 */
export class InvalidInput extends Schema.TaggedError<InvalidInput>()('InvalidInput', {
    action: Schema.String,
    message: Schema.String,
}) {}

/**
 * The action exists but its controlling feature flag is off; `flag-off` is the only reason.
 *
 * @since 0.0.1
 * @example
 * const error = new Unavailable({ action: 'inventory.import.stage', reason: 'flag-off' });
 */
export class Unavailable extends Schema.TaggedError<Unavailable>()('Unavailable', {
    action: Schema.String,
    reason: Schema.Literal('flag-off'),
}) {}

/**
 * The caller may not invoke the action, or may not act on the target it named.
 * Raised before decoding when the caller lacks the permission, so an
 * unauthorised caller learns nothing about whether its input was valid.
 * `reason` is a short code such as `resource-policy-required`, never the rejected input.
 *
 * @since 0.0.1
 * @example
 * const error = new Forbidden({ action: 'events.create', reason: 'resource-policy-required' });
 */
export class Forbidden extends Schema.TaggedError<Forbidden>()('Forbidden', {
    action: Schema.String,
    reason: Schema.String,
}) {}

/**
 * The caller or its tenant has used up the action's declared rate limit for the current window. Raised after the
 * permission check and before decoding, so the refused input is never inspected. `retryAfterMillis` is when the
 * window that refused the call resets.
 *
 * @since 0.0.1
 * @example
 * const error = new RateLimited({ action: 'events.create', retryAfterMillis: 12_000 });
 */
export class RateLimited extends Schema.TaggedError<RateLimited>()('RateLimited', {
    action: Schema.String,
    retryAfterMillis: Schema.NonNegativeInt,
}) {}

/**
 * The handler failed with one of the action's declared errors, carried encoded. `error` is that error encoded by the
 * action's error schema, so it is plain JSON; undeclared failures stay defects and never become this error.
 *
 * @since 0.0.1
 * @example
 * const error = new ActionFailed({ action: 'events.create', error: { _tag: 'LimitReached', limit: 3 } });
 */
export class ActionFailed extends Schema.TaggedError<ActionFailed>()('ActionFailed', {
    action: Schema.String,
    error: JsonValue,
}) {}

/**
 * Every platform error an invocation can fail with. Decoding a wire value through this union restores the concrete
 * error class.
 *
 * @since 0.0.1
 * @example
 * const wire = Schema.encodeSync(PlatformError)(new UnknownAction({ action: 'events.create' }));
 */
export const PlatformError = Schema.Union(
    UnknownAction,
    InvalidInput,
    Unavailable,
    Forbidden,
    RateLimited,
    ActionFailed
);
/**
 * Any one decoded platform error, told apart by its `_tag`.
 *
 * @since 0.0.1
 * @example
 * const error: PlatformError = new Unavailable({ action: 'events.create', reason: 'flag-off' });
 */
export type PlatformError = typeof PlatformError.Type;
