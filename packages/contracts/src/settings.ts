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
import { define } from './action.ts';
import { declareResource, resourceFieldSchema } from './resource.ts';
import type { JsonValue } from './storage.ts';

const Namespace = Schema.String.pipe(Schema.maxLength(100), Schema.pattern(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/));
const strict = { parseOptions: { onExcessProperty: 'error' } } as const;
/**
 * Schema for bounded non-secret preference values (text up to 4096 characters, integer, or boolean).
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { SettingValue } from '@eventiva/contracts/settings';
 * const value = Schema.decodeUnknownSync(SettingValue)(true);
 */
export const SettingValue = Schema.Union(Schema.String.pipe(Schema.maxLength(4096)), Schema.Int, Schema.Boolean);
/**
 * Decoded non-secret scalar preference value.
 *
 * @since 0.0.1
 * @example
 * import type { SettingValue } from '@eventiva/contracts/settings';
 * const theme: SettingValue = 'compact';
 */
export type SettingValue = typeof SettingValue.Type;
/**
 * Schema for the three supported preference scopes (`user`, `tenant`, `app`).
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { SettingScope } from '@eventiva/contracts/settings';
 * const scope = Schema.decodeUnknownSync(SettingScope)('tenant');
 */
export const SettingScope = Schema.Literal('user', 'tenant', 'app');

/**
 * Schema for explicit non-secret preference declarations; plaintext secrets and arbitrary undeclared keys are rejected.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { SettingDefinition } from '@eventiva/contracts/settings';
 * const decodeDefinition = Schema.decodeUnknownSync(SettingDefinition);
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
 * Validated declaration binding a setting key, scope, scalar type, and typed default value.
 *
 * @since 0.0.1
 * @example
 * import type { SettingDefinition } from '@eventiva/contracts/settings';
 * const keyOf = (definition: SettingDefinition) => definition.key;
 */
export type SettingDefinition = typeof SettingDefinition.Type;

/**
 * Bounded settings action and declaration failure deliberately retaining neither rejected inputs nor parser causes.
 *
 * @since 0.0.1
 * @example
 * import { SettingsFailure } from '@eventiva/contracts/settings';
 * const undeclared = new SettingsFailure({ reason: 'undeclared' });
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
 * Validate a candidate preference value against both its declaration's scalar family and the universal bounded non-secret wire shape.
 *
 * @since 0.0.1
 * @param definition - Declared setting metadata specifying the expected scalar `type`.
 * @param value - Candidate preference value to validate against `definition.type` and `SettingValue`.
 * @returns An Effect yielding the validated `SettingValue`, or failing with `SettingsFailure` (`invalid-value`).
 * @fails {SettingsFailure} With reason `invalid-value` when `value` violates the declared scalar type or length bounds.
 * @example
 * import { decodeSettingValue } from '@eventiva/contracts/settings';
 * const decoded = decodeSettingValue(definition, true);
 */
export const decodeSettingValue = (definition: SettingDefinition, value: SettingValue) =>
    Schema.decodeUnknown(resourceFieldSchema({ type: definition.type, optional: false }))(value).pipe(
        Effect.flatMap(Schema.decodeUnknown(SettingValue)),
        Effect.mapError(
            /**
             * Map any schema decode error to a closed failure without retaining the rejected preference value.
             *
             * @returns A `SettingsFailure` with reason `invalid-value`.
             */
            () => new SettingsFailure({ reason: 'invalid-value' })
        )
    );

/**
 * Decode and validate a setting declaration alongside its explicit default value before registration or resource publication.
 *
 * @since 0.0.1
 * @param input - Raw JSON declaration expected to match `SettingDefinition` with a default matching `type`.
 * @returns An Effect yielding the validated `SettingDefinition`, or failing with `SettingsFailure` (`invalid-definition`).
 * @fails {SettingsFailure} With reason `invalid-definition` when metadata or the default value fails validation.
 * @example
 * import { declareSetting } from '@eventiva/contracts/settings';
 * const declared = declareSetting({ module: 'crm', instance: 'default', key: 'density', scope: 'user', classification: 'non-secret', purpose: 'preference', type: 'text', default: 'compact' });
 */
export const declareSetting = (input: JsonValue) =>
    Schema.decodeUnknown(SettingDefinition)(input).pipe(
        Effect.flatMap(
            /**
             * Reject any declaration whose explicit default value violates its own declared scalar type.
             *
             * @param definition - Decoded setting declaration whose `default` is being verified.
             * @returns An Effect yielding `definition` once `definition.default` passes `decodeSettingValue`.
             */
            (definition) => decodeSettingValue(definition, definition.default).pipe(Effect.as(definition))
        ),
        Effect.mapError(
            /**
             * Collapse invalid metadata or default errors so defaults and unsupported secret fields are never disclosed.
             *
             * @returns A `SettingsFailure` with reason `invalid-definition`.
             */
            () => new SettingsFailure({ reason: 'invalid-definition' })
        )
    );

/**
 * Schema identifying one declared setting slot by module, instance, key, and scope.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { SettingsTarget } from '@eventiva/contracts/settings';
 * const decodeTarget = Schema.decodeUnknownSync(SettingsTarget);
 */
export const SettingsTarget = Schema.Struct({
    module: Namespace,
    instance: Namespace,
    key: Namespace,
    scope: SettingScope,
}).annotations(strict);
/**
 * Validated target addressing one declared setting within a scope.
 *
 * @since 0.0.1
 * @example
 * import type { SettingsTarget } from '@eventiva/contracts/settings';
 * const scopeOf = (target: SettingsTarget) => target.scope;
 */
export type SettingsTarget = typeof SettingsTarget.Type;
/**
 * Schema for a JSON-encoded scalar wire value (up to 24,578 characters) staying within every inventory provider's common JSON Schema subset.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { SettingWireValue } from '@eventiva/contracts/settings';
 * const encoded = Schema.decodeUnknownSync(SettingWireValue)('"compact"');
 */
export const SettingWireValue = Schema.String.pipe(Schema.maxLength(24578));
// Provider discovery deliberately supports no string constraints for every provider. Domain decoding below the host enforces names and byte-independent string bounds.
const WireTarget = Schema.Struct({
    module: Schema.String,
    instance: Schema.String,
    key: Schema.String,
    scope: SettingScope,
});
/**
 * Schema for the result returned by `settings.read` and `settings.write`, carrying the JSON-encoded value, origin (`default` or `stored`), and integer revision.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { SettingsResult } from '@eventiva/contracts/settings';
 * const decodeResult = Schema.decodeUnknownSync(SettingsResult);
 */
export const SettingsResult = Schema.Struct({
    value: Schema.String,
    source: Schema.Literal('default', 'stored'),
    revision: Schema.Int,
}).annotations(strict);

/**
 * Effect declaring the normalized `settings.value` resource backed by `Resources` without adding a custom SQL migration or alternate store.
 *
 * @since 0.0.1
 * @example
 * import { settingsResource } from '@eventiva/contracts/settings';
 * const declare = settingsResource;
 */
export const settingsResource = declareResource({
    id: 'settings.value',
    owner: 'settings',
    moduleVersion: '1.0.0',
    fields: { binding: { type: 'text', optional: false }, value: { type: 'text', optional: false } },
});

/**
 * Action specification reading a declared non-secret preference in the authenticated caller's scope.
 *
 * @since 0.0.1
 * @example
 * import { settingsRead } from '@eventiva/contracts/settings';
 * const actionName = settingsRead.name;
 */
export const settingsRead = define('settings.read', {
    version: 1,
    description: 'Read a declared non-secret preference in the authenticated scope.',
    input: WireTarget,
    output: SettingsResult,
    error: SettingsFailure,
    permission: 'settings.read',
    sideEffect: 'read',
    offline: 'online-only',
    flag: 'settings.enabled',
});
/**
 * Action specification replacing a declared non-secret preference at its expected revision.
 *
 * @since 0.0.1
 * @example
 * import { settingsWrite } from '@eventiva/contracts/settings';
 * const actionName = settingsWrite.name;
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
    offline: 'online-only',
    flag: 'settings.enabled',
});
