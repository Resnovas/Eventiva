/**
 * @file packages/contracts/src/settings.ts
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

import { Effect, Schema } from 'effect';
import { define, RateLimits } from './action.ts';
import { declareResource, resourceFieldSchema } from './resource.ts';
import type { JsonValue } from './storage.ts';

const Namespace = Schema.String.pipe(Schema.maxLength(100), Schema.pattern(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/));
const strict = { parseOptions: { onExcessProperty: 'error' } } as const;
/**
 * The universal bounded setting value: a string of at most 4096 UTF-16 code units, a safe integer or a boolean.
 * `decodeSettingValue` additionally checks the declared scalar type.
 *
 * @since 0.0.1
 * @example
 * const value = yield* Schema.decodeUnknown(SettingValue)(25);
 */
export const SettingValue = Schema.Union(Schema.String.pipe(Schema.maxLength(4096)), Schema.Int, Schema.Boolean);
/**
 * A decoded setting value; the settings resource stores it JSON-encoded.
 *
 * @since 0.0.1
 * @example
 * const pageSize: SettingValue = 25;
 */
export type SettingValue = typeof SettingValue.Type;
/**
 * Who a setting belongs to: one `user` in the tenant, the whole `tenant`, or the `app`. The runtime settings module
 * currently refuses `app` scope with reason `app-scope-unavailable`, because no app-global store exists.
 *
 * @since 0.0.1
 * @example
 * const scope = yield* Schema.decodeUnknown(SettingScope)('user');
 */
export const SettingScope = Schema.Literal('user', 'tenant', 'app');

/**
 * One declared preference: module, instance and key namespaces of at most 100 characters, scope, scalar `type` and an
 * explicit `default`. Only explicit non-secret preference declarations exist; there is no plaintext secret or
 * arbitrary-key mode, and decoding rejects excess properties.
 *
 * @since 0.0.1
 * @example
 * const definition = yield* Schema.decodeUnknown(SettingDefinition)({
 *     module: 'calendar',
 *     instance: 'primary',
 *     key: 'page-size',
 *     scope: 'user',
 *     classification: 'non-secret',
 *     purpose: 'preference',
 *     type: 'integer',
 *     default: 25,
 * });
 */
export const SettingDefinition = Schema.Struct({
    module: Namespace,
    instance: Namespace,
    key: Namespace,
    scope: SettingScope,
    classification: Schema.Literal('non-secret'),
    purpose: Schema.Literal('preference'),
    type: Schema.Literal('text', 'integer', 'boolean'),
    default: SettingValue,
}).annotations(strict);
/**
 * A decoded `SettingDefinition`. Obtain one through `declareSetting`, which also checks the default against its type.
 *
 * @since 0.0.1
 * @example
 * const definition: SettingDefinition = yield* declareSetting(input);
 */
export type SettingDefinition = typeof SettingDefinition.Type;

/**
 * The only failure settings declarations and actions expose, with one closed `reason`. Safe action and declaration
 * diagnostics deliberately retain neither rejected input nor parser causes.
 *
 * @since 0.0.1
 * @example
 * return yield* new SettingsFailure({ reason: 'undeclared' });
 */
export class SettingsFailure extends Schema.TaggedError<SettingsFailure>()('SettingsFailure', {
    reason: Schema.Literal(
        'invalid-definition',
        'undeclared',
        'invalid-value',
        'denied',
        'app-scope-unavailable',
        'conflict',
        'storage'
    ),
}) {}

/**
 * Validate a declared scalar family in addition to the universal bounded non-secret wire shape: `text` needs a
 * string, `integer` a safe integer and `boolean` a boolean, and the value must also satisfy `SettingValue`.
 *
 * @since 0.0.1
 * @param definition - The declaration whose `type` the value must match.
 * @param value - The candidate scalar to check against the declared type.
 * @returns An Effect that succeeds with the validated value.
 * @fails {SettingsFailure} With reason `invalid-value` when the value has the wrong type or exceeds the bounds; the rejected value is not retained.
 * @example
 * const value = yield* decodeSettingValue(definition, 25);
 */
export const decodeSettingValue = (definition: SettingDefinition, value: SettingValue) =>
    Schema.decodeUnknown(resourceFieldSchema({ type: definition.type, optional: false }))(value).pipe(
        Effect.flatMap(Schema.decodeUnknown(SettingValue)),
        Effect.mapError(
            /**
             * Never retain the rejected preference in public errors.
             *
             * @returns The sanitized `invalid-value` failure.
             */
            () => new SettingsFailure({ reason: 'invalid-value' })
        )
    );

/**
 * Detach and validate declaration defaults before any registration or resource publication occurs. Decoding copies
 * the declaration, so later mutation of `input` cannot change the result.
 *
 * @since 0.0.1
 * @param input - The untrusted declaration as JSON.
 * @returns An Effect that succeeds with the decoded definition once its default satisfies the declared type.
 * @fails {SettingsFailure} With reason `invalid-definition` for malformed or excess metadata, a secret or non-preference declaration, or a default that violates its type; neither the default nor the parser cause is disclosed.
 * @example
 * const definition = yield* declareSetting({
 *     module: 'calendar',
 *     instance: 'primary',
 *     key: 'page-size',
 *     scope: 'user',
 *     classification: 'non-secret',
 *     purpose: 'preference',
 *     type: 'integer',
 *     default: 25,
 * });
 */
export const declareSetting = (input: JsonValue) =>
    Schema.decodeUnknown(SettingDefinition)(input).pipe(
        Effect.flatMap(
            /**
             * A declaration is unusable if its explicit default violates its own scalar schema.
             *
             * @param definition - The structurally decoded declaration.
             * @returns An Effect that succeeds with the same definition once its default decodes.
             */
            (definition) => decodeSettingValue(definition, definition.default).pipe(Effect.as(definition))
        ),
        Effect.mapError(
            /**
             * Invalid metadata must not disclose defaults or unsupported secret declarations.
             *
             * @returns The sanitized `invalid-definition` failure.
             */
            () => new SettingsFailure({ reason: 'invalid-definition' })
        )
    );

/**
 * The address of one declared setting: module, instance, key and scope, with namespaces checked as in
 * `SettingDefinition` and excess properties rejected.
 *
 * @since 0.0.1
 * @example
 * const target = yield* Schema.decodeUnknown(SettingsTarget)({ module: 'calendar', instance: 'primary', key: 'page-size', scope: 'user' });
 */
export const SettingsTarget = Schema.Struct({
    module: Namespace,
    instance: Namespace,
    key: Namespace,
    scope: SettingScope,
}).annotations(strict);
/**
 * A decoded `SettingsTarget`, the declaration address the settings module resolves.
 *
 * @since 0.0.1
 * @example
 * const target: SettingsTarget = { module: 'calendar', instance: 'primary', key: 'page-size', scope: 'user' };
 */
export type SettingsTarget = typeof SettingsTarget.Type;
/**
 * A setting value as JSON text, the form `settings.write` accepts. A JSON-encoded scalar keeps generic action schemas
 * within every current inventory provider's common subset. The 24578-code-unit bound is the worst-case encoding of a
 * 4096-character string: two quotes plus a six-character escape per character.
 *
 * @since 0.0.1
 * @example
 * const wire = yield* Schema.decodeUnknown(SettingWireValue)(JSON.stringify(37));
 */
export const SettingWireValue = Schema.String.pipe(Schema.maxLength(24578));
/**
 * The coarse wire form of `SettingsTarget` in action schemas. Provider discovery deliberately supports no string
 * constraints for every provider, so the namespaces are plain strings; domain decoding below the host enforces names
 * and byte-independent string bounds.
 */
const WireTarget = Schema.Struct({
    module: Schema.String,
    instance: Schema.String,
    key: Schema.String,
    scope: SettingScope,
});
/**
 * The result of `settings.read` and `settings.write`: the JSON-encoded scalar `value`, whether it is the declared
 * `default` or a `stored` value, and its `revision`, which is 0 for an unstored default. Decoding rejects excess
 * properties.
 *
 * @since 0.0.1
 * @example
 * const result = yield* Schema.decodeUnknown(SettingsResult)({ value: '25', source: 'default', revision: 0 });
 */
export const SettingsResult = Schema.Struct({
    value: Schema.String,
    source: Schema.Literal('default', 'stored'),
    revision: Schema.Int,
}).annotations(strict);

/**
 * The `settings.value` resource declaration, with required text `binding` and `value` fields, as an Effect that
 * validates it. Existing Resources owns persistence and revisions; this declaration adds no SQL migration or
 * alternate store.
 *
 * @since 0.0.1
 * @example
 * const resource = yield* settingsResource;
 */
export const settingsResource = declareResource({
    id: 'settings.value',
    owner: 'settings',
    moduleVersion: '1.0.0',
    fields: { binding: { type: 'text', optional: false }, value: { type: 'text', optional: false } },
});

/**
 * The `settings.read` action: read one declared non-secret preference in the authenticated scope. It is online-only,
 * behind the `settings.enabled` flag, and returns the declared default without storing it while no value exists.
 *
 * @since 0.0.1
 * @access settings.read The server authorizer requires this permission on every invocation.
 * @example
 * const before = yield* host.invoke(settingsRead.name, { module: 'calendar', instance: 'primary', key: 'page-size', scope: 'user' });
 */
export const settingsRead = define('settings.read', {
    version: 1,
    description: 'Read a declared non-secret preference in the authenticated scope.',
    input: WireTarget,
    output: SettingsResult,
    error: SettingsFailure,
    permission: 'settings.read',
    sideEffect: 'read',
    rateLimit: RateLimits.read,
    offline: 'online-only',
    flag: 'settings.enabled',
});
/**
 * The `settings.write` action: replace one declared non-secret preference at its expected revision. `value` is a
 * JSON-encoded scalar, `expectedRevision` 0 means create-only, and a stale revision fails with reason `conflict`
 * instead of overwriting. It is online-only and behind the `settings.enabled` flag.
 *
 * @since 0.0.1
 * @access settings.write The server authorizer requires this permission on every invocation.
 * @example
 * const stored = yield* host.invoke(settingsWrite.name, { ...target, value: '37', expectedRevision: 0 }, { idempotencyKey: 'example-first-preference' });
 */
export const settingsWrite = define('settings.write', {
    version: 1,
    description: 'Replace a declared non-secret preference at its expected revision.',
    input: Schema.Struct({
        ...WireTarget.fields,
        value: Schema.String,
        expectedRevision: Schema.Int,
    }).annotations(strict),
    output: SettingsResult,
    error: SettingsFailure,
    permission: 'settings.write',
    sideEffect: 'write',
    rateLimit: RateLimits.write,
    offline: 'online-only',
    flag: 'settings.enabled',
});
