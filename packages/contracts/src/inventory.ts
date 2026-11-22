/**
 * @file packages/contracts/src/inventory.ts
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

import { type Cause, Context, Data, Effect, Either, Option, ParseResult, Schema } from 'effect';
import { ActionName, type ActionSpec, Permission } from './action.ts';
import type { CallerIdentity } from './caller.ts';
import type { Forbidden } from './errors.ts';
import { make, Provider, type ProviderSchema, UnsupportedSchema } from './json-schema.ts';

/** Locate invalid portable metadata or schema identity without retaining the submitted action definition. */
interface InvalidActionDefinitionFields {
    readonly action: string;
    readonly field: string;
    readonly reason: string;
}
/** Construct the exact yieldable validation error without exporting vendor constructor generics. */
const InvalidActionDefinitionBase: new (args: InvalidActionDefinitionFields) => Cause.YieldableError &
    InvalidActionDefinitionFields & {
        readonly _tag: 'InvalidActionDefinition';
    } = Data.TaggedError('InvalidActionDefinition');
/**
 * Error raised when registration or inventory admission rejects a portable action definition before deriving provider metadata.
 *
 * @since 0.0.1
 * @example
 * import { InvalidActionDefinition } from '@eventiva/contracts/inventory';
 * const err = new InvalidActionDefinition({ action: 'crm.bad', field: 'input', reason: 'Invalid input schema' });
 */
export class InvalidActionDefinition extends InvalidActionDefinitionBase {}

/** Identify the repeated action name; version differences do not create separate registration identities. */
interface DuplicateActionFields {
    readonly action: string;
}
/** Construct a yieldable duplicate-name error with a stable public field shape. */
const DuplicateActionBase: new (args: DuplicateActionFields) => Cause.YieldableError &
    DuplicateActionFields & {
        readonly _tag: 'DuplicateAction';
    } = Data.TaggedError('DuplicateAction');
/**
 * Error raised when two registrations claim the same canonical action name rather than letting ordering pick a winner.
 *
 * @since 0.0.1
 * @example
 * import { DuplicateAction } from '@eventiva/contracts/inventory';
 * const err = new DuplicateAction({ action: 'crm.organisation.create' });
 */
export class DuplicateAction extends DuplicateActionBase {}

/** Identify the surface/action mismatch found by build-time parity validation, not caller-filtered discovery. */
interface InventoryParityErrorFields {
    readonly surface: string;
    readonly action: string;
    readonly reason: string;
}
/** Construct the exact yieldable parity diagnostic without exposing the vendor's open constructor generic. */
const InventoryParityErrorBase: new (args: InventoryParityErrorFields) => Cause.YieldableError &
    InventoryParityErrorFields & {
        readonly _tag: 'InventoryParityError';
    } = Data.TaggedError('InventoryParityError');
/**
 * Error raised when an unfiltered surface omits, duplicates, or alters a canonical action contract.
 *
 * @since 0.0.1
 * @example
 * import { InventoryParityError } from '@eventiva/contracts/inventory';
 * const err = new InventoryParityError({ surface: 'mcp', action: 'crm.read', reason: 'Missing action' });
 */
export class InventoryParityError extends InventoryParityErrorBase {}

/**
 * Union of portable action definition errors raised during host registration or pre-inventory validation.
 *
 * @since 0.0.1
 * @example
 * import type { DefinitionError } from '@eventiva/contracts/inventory';
 * const tagOf = (error: DefinitionError) => error._tag;
 */
export type DefinitionError = InvalidActionDefinition | DuplicateAction;
/**
 * Union of definition and provider JSON Schema compilation errors raised while building action inventory metadata.
 *
 * @since 0.0.1
 * @example
 * import type { InventoryError } from '@eventiva/contracts/inventory';
 * const tagOf = (error: InventoryError) => error._tag;
 */
export type InventoryError = DefinitionError | UnsupportedSchema;

/**
 * JSON-valued action discovery metadata omitting handlers, Effect schemas, caller data, and secrets.
 *
 * @since 0.0.1
 * @example
 * import type { ActionMetadata } from '@eventiva/contracts/inventory';
 * const idOf = (meta: ActionMetadata) => meta.id;
 */
export interface ActionMetadata {
    readonly id: string;
    readonly version: number;
    readonly description: string;
    readonly permission: Permission;
    readonly approval: ActionSpec['approval'];
    readonly risk: ActionSpec['risk'];
    readonly sensitive: boolean;
    readonly sideEffect: ActionSpec['sideEffect'];
    readonly offline: ActionSpec['offline'];
    readonly providerSchemas: Readonly<
        Record<
            Provider,
            {
                readonly input: ProviderSchema;
                readonly output: ProviderSchema;
            }
        >
    >;
}

/**
 * Live caller-filtered action discovery service backed directly by host entries rather than a separate registry.
 *
 * Both operations refresh identity and filter through `canInvoke` and live feature-flag state on every call; identity denial fails with `Forbidden`, while hidden, disabled, or unknown actions return `None` from `find`. Discovery never authorizes invocation.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { ActionInventory } from '@eventiva/contracts/inventory';
 * const listVisible = Effect.flatMap(ActionInventory, (inventory) => inventory.list(caller));
 */
export class ActionInventory extends Context.Tag('@eventiva/contracts/ActionInventory')<
    ActionInventory,
    {
        /** Refresh identity and expose only currently enabled, permission-visible metadata for this caller. */
        readonly list: (
            caller: CallerIdentity
        ) => Effect.Effect<ReadonlyArray<ActionMetadata>, InventoryError | Forbidden>;
        /** Refresh identity and return a visible enabled action, or None without distinguishing hidden and unknown names. */
        readonly find: (
            caller: CallerIdentity,
            id: string
        ) => Effect.Effect<Option.Option<ActionMetadata>, InventoryError | Forbidden>;
    }
>() {}

const Definition = Schema.Struct({
    _tag: Schema.Literal('ActionSpec'),
    name: ActionName,
    version: Schema.Int.pipe(Schema.positive()),
    description: Schema.String.pipe(Schema.pattern(/\S/)),
    permission: Permission,
    approval: Schema.Literal('none', 'confirm', 'always'),
    risk: Schema.Literal('routine', 'irreversible', 'financial', 'permission', 'capacity', 'stock', 'live-production'),
    sensitive: Schema.Boolean,
    sideEffect: Schema.Literal('read', 'write', 'external'),
    offline: Schema.Literal('local', 'queued', 'online-only'),
});

/**
 * Pure, lazy validation shared by host registration and action inventory construction.
 *
 * @since 0.0.1
 * @param specs - Candidate portable `ActionSpec` entries to validate for metadata shape, schema identity, and name uniqueness.
 * @returns An Effect succeeding when all specifications are valid and unique, or failing with `DefinitionError`.
 * @fails {InvalidActionDefinition} When any specification's metadata or input/output schema identity is invalid.
 * @fails {DuplicateAction} When two specifications share the same canonical action name.
 * @example
 * import { validateDefinitions } from '@eventiva/contracts/inventory';
 * const check = validateDefinitions(specs);
 */
export const validateDefinitions = (specs: ReadonlyArray<ActionSpec>): Effect.Effect<void, DefinitionError> =>
    Effect.gen(
        /** Validate portable metadata and schema identities without executing handlers or schema filters. */ function* () {
            const names = new Set<string>();
            for (const spec of specs) {
                const definition = Schema.decodeUnknownEither(Definition)(spec);
                if (Either.isLeft(definition)) {
                    const key = ParseResult.ArrayFormatter.formatErrorSync(definition.left)[0]?.path[0];
                    const field = typeof key === 'string' ? key : 'definition';
                    return yield* new InvalidActionDefinition({ action: spec.name, field, reason: `Invalid ${field}` });
                }
                // Admission checks schema identity, not sample values: running filters here would execute author code.
                for (const field of ['input', 'output'] as const) {
                    if (!Schema.isSchema(spec[field])) {
                        return yield* new InvalidActionDefinition({
                            action: spec.name,
                            field,
                            reason: `Invalid ${field} schema`,
                        });
                    }
                }
                if (names.has(spec.name)) return yield* new DuplicateAction({ action: spec.name });
                names.add(spec.name);
            }
        }
    );

/**
 * Validate action definitions and derive all provider tool-schema profiles from the same portable specifications without I/O.
 *
 * @since 0.0.1
 * @param specs - Portable `ActionSpec` definitions whose metadata and provider schemas are validated together.
 * @returns An Effect yielding handler-free `ActionMetadata` entries for every specification, or failing with `InventoryError`.
 * @fails {InvalidActionDefinition} When any specification fails structural metadata or schema-identity checks.
 * @fails {DuplicateAction} When any canonical action name is duplicated in `specs`.
 * @fails {UnsupportedSchema} When an action's input is not an object or any schema cannot compile for Anthropic, OpenAI, or Google.
 * @example
 * import { validateInventory } from '@eventiva/contracts/inventory';
 * const metadata = validateInventory(specs);
 */
export const validateInventory = (
    specs: ReadonlyArray<ActionSpec>
): Effect.Effect<ReadonlyArray<ActionMetadata>, InventoryError> =>
    Effect.gen(
        /** Reject invalid or duplicate registrations before deriving any provider-facing inventory. */ function* () {
            // Validate the whole registry first so duplicate/definition failures are not hidden behind profile conversion errors.
            yield* validateDefinitions(specs);
            return yield* Effect.forEach(
                specs,
                /**
                 * Derive handler-free discovery metadata and provider schemas for one validated portable action.
                 *
                 * @param spec - Validated `ActionSpec` whose input/output schemas are compiled for every provider.
                 * @returns An Effect yielding the action's `ActionMetadata` or failing with `UnsupportedSchema`.
                 */
                (spec) =>
                    Effect.gen(
                        /** Compile every supported profile from this action's same input/output pair. */ function* () {
                            /**
                             * Compile one provider's input and output schemas, requiring object-shaped tool arguments while allowing scalar outputs.
                             *
                             * @param provider - Target LLM provider profile (`anthropic`, `openai`, or `google`).
                             * @returns An Effect yielding `{ input, output }` `ProviderSchema` definitions for `provider`.
                             */
                            const profile = (provider: Provider) =>
                                Effect.gen(
                                    /** Reject unsupported tool inputs before exposing either half of a provider schema pair. */ function* () {
                                        const input = yield* make(spec.input, provider);
                                        // Tool arguments must be objects even when a valid output schema is a primitive or array.
                                        if (input.type !== 'object') {
                                            return yield* new UnsupportedSchema({
                                                provider,
                                                path: '$',
                                                reason: `Tool input for ${spec.name} must be an object`,
                                            });
                                        }
                                        const output = yield* make(spec.output, provider);
                                        return { input, output };
                                    }
                                );
                            // One profile failure rejects the action rather than advertising incomplete provider support.
                            const providerSchemas = yield* Effect.all({
                                anthropic: profile('anthropic'),
                                openai: profile('openai'),
                                google: profile('google'),
                            });
                            return {
                                id: spec.name,
                                version: spec.version,
                                description: spec.description,
                                permission: spec.permission,
                                approval: spec.approval,
                                risk: spec.risk,
                                sensitive: spec.sensitive,
                                sideEffect: spec.sideEffect,
                                offline: spec.offline,
                                providerSchemas,
                            };
                        }
                    )
            );
        }
    );

/**
 * Unfiltered surface advertisement entry; permission must be explicitly declared rather than inferred from `id`.
 *
 * @since 0.0.1
 * @example
 * import type { SurfaceAction } from '@eventiva/contracts/inventory';
 * const advertised: SurfaceAction = { id: 'crm.organisation.get', version: 1, permission: 'crm.read' };
 */
export interface SurfaceAction {
    readonly id: string;
    readonly version: number;
    readonly permission: Permission;
}

/**
 * Verify that every required unfiltered surface advertises exactly the canonical action ids, versions, and permissions.
 *
 * Intended for tests and build validation rather than caller-filtered discovery; required surface names are listed explicitly so omitting an entire adapter fails closed.
 *
 * @since 0.0.1
 * @param inventory - Canonical validated `ActionMetadata` list acting as the source of truth.
 * @param surfaces - Map from surface name (for example `http`, `mcp`, `ui`) to the unfiltered actions that surface exposes.
 * @param requiredSurfaces - Surface names that must exist as own keys in `surfaces`.
 * @returns An Effect succeeding when every surface matches `inventory` exactly, or failing with `InventoryParityError`.
 * @fails {InventoryParityError} When a required surface is missing or any action is unknown, duplicated, omitted, or mismatched in version or permission.
 * @example
 * import { validateParity } from '@eventiva/contracts/inventory';
 * const parity = validateParity(inventory, { http: httpActions, mcp: mcpActions }, ['http', 'mcp']);
 */
export const validateParity = (
    inventory: ReadonlyArray<ActionMetadata>,
    surfaces: Readonly<Record<string, ReadonlyArray<SurfaceAction>>>,
    requiredSurfaces: ReadonlyArray<string>
): Effect.Effect<void, InventoryParityError> =>
    Effect.gen(
        /** Compare unique canonical actions and all explicit surface contracts without permission filtering. */ function* () {
            /**
             * Attribute the first parity mismatch to its surface and action without retaining implementation objects.
             *
             * @param surface - Name of the surface (or `'inventory'`) where the mismatch occurred.
             * @param action - Canonical action id involved, or `''` when an entire surface is missing.
             * @param reason - Concise explanation of the parity violation.
             * @returns An `InventoryParityError` instance ready to yield into the Effect error channel.
             */
            const fail = (surface: string, action: string, reason: string) =>
                new InventoryParityError({ surface, action, reason });
            const canonical = new Map<string, ActionMetadata>();
            for (const action of inventory) {
                if (canonical.has(action.id)) return yield* fail('inventory', action.id, 'Duplicate action');
                canonical.set(action.id, action);
            }
            // Check required names independently: iterating supplied surfaces alone cannot detect an omitted adapter.
            for (const surface of requiredSurfaces) {
                if (!Object.hasOwn(surfaces, surface)) return yield* fail(surface, '', 'Missing surface');
            }
            for (const [surface, actions] of Object.entries(surfaces)) {
                const seen = new Set<string>();
                for (const action of actions) {
                    const expected = canonical.get(action.id);
                    if (expected === undefined) return yield* fail(surface, action.id, 'Unknown action');
                    if (seen.has(action.id)) return yield* fail(surface, action.id, 'Duplicate action');
                    if (!Schema.is(Permission)(action.permission) || action.permission !== expected.permission) {
                        return yield* fail(surface, action.id, 'Missing or mismatched permission');
                    }
                    if (action.version !== expected.version)
                        return yield* fail(surface, action.id, 'Mismatched version');
                    seen.add(action.id);
                }
                for (const id of canonical.keys()) {
                    if (!seen.has(id)) return yield* fail(surface, id, 'Missing action');
                }
            }
        }
    );
