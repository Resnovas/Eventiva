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
 * Registration or inventory admission rejected one portable definition before deriving provider metadata.
 * `action` is the submitted name, `field` the first failing top-level key (`definition` when none is reported),
 * and `reason` the fixed text `Invalid <field>` or `Invalid <field> schema`, so the rejected value is never kept.
 *
 * @since 0.0.1
 * @example
 * const error = new InvalidActionDefinition({ action: 'events.get', field: 'version', reason: 'Invalid version' });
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
 * Reject ambiguous action-name registration instead of selecting a winner by ordering. Two specifications with
 * the same name collide even when their versions differ.
 *
 * @since 0.0.1
 * @example
 * const error = new DuplicateAction({ action: 'events.get' });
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
 * An unfiltered surface omitted, duplicated or changed the canonical action contract. `surface` is `inventory`
 * when the canonical list itself repeats an id, and `action` is empty when a whole required surface is missing.
 *
 * @since 0.0.1
 * @example
 * const error = new InventoryParityError({ surface: 'ui', action: 'events.get', reason: 'Mismatched version' });
 */
export class InventoryParityError extends InventoryParityErrorBase {}

/**
 * The failures `validateDefinitions` reports for one registration batch.
 *
 * @since 0.0.1
 * @example
 * const failure: DefinitionError = new DuplicateAction({ action: 'events.get' });
 */
export type DefinitionError = InvalidActionDefinition | DuplicateAction;
/**
 * The failures `validateInventory` reports: a definition failure, or a schema a provider cannot represent.
 *
 * @since 0.0.1
 * @example
 * const failure: InventoryError = new UnsupportedSchema({ provider: 'openai', path: '$', reason: 'Tool input for events.get must be an object' });
 */
export type InventoryError = DefinitionError | UnsupportedSchema;

/**
 * JSON-valued metadata only: no handlers, Effect schemas, caller data or secrets. It copies the version, description
 * and policy fields of one validated `ActionSpec`, with its name as `id`, and adds its input and output JSON Schema
 * for every provider.
 *
 * @since 0.0.1
 * @example
 * const inventory: ReadonlyArray<ActionMetadata> = yield* validateInventory(productActions);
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
 * Runtime implements this over live host entries, never a separately maintained registry.
 * Both operations must refresh identity and filter through canInvoke for this caller
 * and current flag state on every call. Identity denial fails with Forbidden;
 * a permission-filtered, disabled or unknown action returns None from find.
 * Discovery does not authorise invocation or replace the post-decode permission check.
 *
 * @since 0.0.1
 * @example
 * const visible = yield* (yield* ActionInventory).list(caller);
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
 * Pure, lazy validation shared by host registration and inventory construction. Each specification's top-level
 * policy fields are decoded against the `ActionSpec` shape. `input` and `output` are checked for schema identity
 * only, with `Schema.isSchema`, not with sample values: running decoders or filters here would execute author code.
 * Names must be unique across the batch whatever their version. `error` and `flag` are not checked here.
 * Checking stops at the first failure, in array order.
 *
 * @since 0.0.1
 * @param specs - The specifications to admit, in registration order.
 * @returns An Effect that succeeds with nothing when every specification is admissible.
 * @fails {InvalidActionDefinition} When a policy field or the `input` or `output` schema identity is invalid.
 * @fails {DuplicateAction} When a specification reuses an earlier name, even with a different version.
 * @example
 * yield* validateDefinitions(productActions);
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
 * Derive all provider profiles from the same validated portable specifications. No IO. The whole batch passes
 * `validateDefinitions` first, so a definition or duplicate failure is never hidden behind a schema conversion
 * failure. Each action then compiles its input and output for `anthropic`, `openai` and `google` in turn.
 *
 * @since 0.0.1
 * @param specs - The portable specifications to publish, in the order the inventory lists them.
 * @returns An Effect that succeeds with one handler-free `ActionMetadata` per specification, in input order.
 * @fails {InvalidActionDefinition} When a specification fails `validateDefinitions`.
 * @fails {DuplicateAction} When two specifications share a name.
 * @fails {UnsupportedSchema} When a provider cannot represent an input or output schema, or an input is not an object.
 * @example
 * const inventory = yield* validateInventory(locationActions);
 */
export const validateInventory = (
    specs: ReadonlyArray<ActionSpec>
): Effect.Effect<ReadonlyArray<ActionMetadata>, InventoryError> =>
    Effect.gen(
        /** Reject invalid or duplicate registrations before deriving any provider-facing inventory. */ function* () {
            yield* validateDefinitions(specs);
            return yield* Effect.forEach(
                specs,
                /**
                 * Derive handler-free metadata for one validated portable action. One profile failure rejects the
                 * action, and so the whole inventory, rather than advertising incomplete provider support.
                 *
                 * @param spec - One specification that already passed `validateDefinitions`.
                 * @returns An Effect that succeeds with the action's metadata and its schemas for every provider.
                 * @fails {UnsupportedSchema} When any provider cannot compile the input or output, or the input is not an object.
                 */
                (spec) =>
                    Effect.gen(
                        /** Compile every supported profile from this action's same input/output pair. */ function* () {
                            /**
                             * Compile one provider's schemas. Tool arguments must be objects even when a valid output
                             * schema is a primitive or array, and the input is checked before the output is compiled.
                             *
                             * @param provider - The provider whose JSON Schema profile to compile.
                             * @returns An Effect that succeeds with that provider's input and output schemas.
                             * @fails {UnsupportedSchema} When either schema cannot be compiled, or the input is not an object.
                             */
                            const profile = (provider: Provider) =>
                                Effect.gen(
                                    /** Reject unsupported tool inputs before exposing either half of a provider schema pair. */ function* () {
                                        const input = yield* make(spec.input, provider);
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
 * What a surface advertises; permission is required, never inferred from the id. `validateParity` compares all
 * three fields with the canonical inventory entry of the same id.
 *
 * @since 0.0.1
 * @example
 * const advertised: SurfaceAction = { id: 'inventory.product.get', version: 1, permission: 'inventory.catalogue.read' };
 */
export interface SurfaceAction {
    readonly id: string;
    readonly version: number;
    readonly permission: Permission;
}

/**
 * The parity failure reason for one advertised action, checked in the fixed order unknown, duplicate, permission and
 * version, or undefined when it matches its canonical entry.
 *
 * @param expected - The canonical metadata with the same id, or undefined when the inventory has none.
 * @param action - The action the surface advertises.
 * @param seen - The ids this surface has already advertised before this action.
 * @returns The fixed failure text for the first mismatch, or undefined when the action matches.
 */
const actionMismatch = (
    expected: ActionMetadata | undefined,
    action: SurfaceAction,
    seen: ReadonlySet<string>
): string | undefined => {
    if (expected === undefined) return 'Unknown action';
    if (seen.has(action.id)) return 'Duplicate action';
    if (!Schema.is(Permission)(action.permission) || action.permission !== expected.permission) {
        return 'Missing or mismatched permission';
    }
    if (action.version !== expected.version) return 'Mismatched version';
    return undefined;
};

/**
 * The first parity mismatch of one surface against the canonical index: each advertised action in order, then every
 * canonical id the surface omits.
 *
 * @param canonical - The canonical metadata keyed by unique action id, in inventory order.
 * @param actions - The actions one surface advertises, in advertised order.
 * @returns The offending action id and fixed failure text, or undefined when the surface matches exactly.
 */
const surfaceMismatch = (
    canonical: ReadonlyMap<string, ActionMetadata>,
    actions: ReadonlyArray<SurfaceAction>
): { readonly action: string; readonly reason: string } | undefined => {
    const seen = new Set<string>();
    for (const action of actions) {
        const reason = actionMismatch(canonical.get(action.id), action, seen);
        if (reason !== undefined) return { action: action.id, reason };
        seen.add(action.id);
    }
    for (const id of canonical.keys()) {
        if (!seen.has(id)) return { action: id, reason: 'Missing action' };
    }
    return undefined;
};

/**
 * Compare unfiltered inventories in tests/build validation, not caller-filtered discovery.
 * Required surfaces are explicit and checked on their own, because iterating the supplied surfaces alone cannot
 * detect an omitted adapter. Every supplied surface, required or not, must expose exactly the canonical ids, once
 * each, with the same version and a valid, equal permission. Checking stops at the first mismatch.
 *
 * @since 0.0.1
 * @param inventory - The canonical metadata, usually from `validateInventory`; a repeated id fails as surface `inventory`.
 * @param surfaces - The actions each surface advertises, keyed by surface name.
 * @param requiredSurfaces - The surface names that must be present in `surfaces`.
 * @returns An Effect that succeeds with nothing when every supplied surface matches the inventory exactly.
 * @fails {InventoryParityError} With reason `Duplicate action`, `Missing surface`, `Unknown action`, `Missing or mismatched permission`, `Mismatched version` or `Missing action`.
 * @example
 * yield* validateParity(inventory, { server: [advertised] }, ['server']);
 */
export const validateParity = (
    inventory: ReadonlyArray<ActionMetadata>,
    surfaces: Readonly<Record<string, ReadonlyArray<SurfaceAction>>>,
    requiredSurfaces: ReadonlyArray<string>
): Effect.Effect<void, InventoryParityError> =>
    Effect.gen(
        /** Compare unique canonical actions and all explicit surface contracts without permission filtering. */ function* () {
            /**
             * Attribute the first parity failure to its surface and action without carrying implementation objects.
             *
             * @param surface - The surface name, or `inventory` for a repeated canonical id.
             * @param action - The offending action id, or an empty string when a whole surface is missing.
             * @param reason - The fixed parity failure text.
             * @returns The error to yield, naming only the surface, action and reason.
             */
            const fail = (surface: string, action: string, reason: string) =>
                new InventoryParityError({ surface, action, reason });
            const canonical = new Map<string, ActionMetadata>();
            for (const action of inventory) {
                if (canonical.has(action.id)) return yield* fail('inventory', action.id, 'Duplicate action');
                canonical.set(action.id, action);
            }
            for (const surface of requiredSurfaces) {
                if (!Object.hasOwn(surfaces, surface)) return yield* fail(surface, '', 'Missing surface');
            }
            for (const [surface, actions] of Object.entries(surfaces)) {
                const mismatch = surfaceMismatch(canonical, actions);
                if (mismatch !== undefined) return yield* fail(surface, mismatch.action, mismatch.reason);
            }
        }
    );
