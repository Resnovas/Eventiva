/**
 * @file packages/contracts/src/action.ts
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

import { Option, Schema, type SchemaAST } from 'effect';
import type { FlagKey } from './flags.ts';

/**
 * Portable action specifications. A specification describes an action and
 * holds no handler, so web, Expo, agents and the backend can all import it
 * without pulling in runtime code. Handlers are registered against a
 * specification in `@eventiva/runtime/action`.
 */

/**
 * Schema for a canonical lowercase dotted action name, such as `events.create`.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { ActionName } from '@eventiva/contracts/action';
 * const name = Schema.decodeUnknownSync(ActionName)('events.create');
 */
export const ActionName = Schema.String.pipe(Schema.pattern(/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/));
/**
 * Validated lowercase dotted action name string.
 *
 * @since 0.0.1
 * @example
 * import type { ActionName } from '@eventiva/contracts/action';
 * const name: ActionName = 'events.create';
 */
export type ActionName = typeof ActionName.Type;

/**
 * Schema for the lowercase dotted permission key a caller needs to invoke an action, such as `events.tickets.create`; `Authorizer` decides who holds it.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { Permission } from '@eventiva/contracts/action';
 * const perm = Schema.decodeUnknownSync(Permission)('events.tickets.create');
 */
export const Permission = Schema.String.pipe(Schema.pattern(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/));
/**
 * Validated lowercase dotted permission identifier string.
 *
 * @since 0.0.1
 * @example
 * import type { Permission } from '@eventiva/contracts/action';
 * const perm: Permission = 'crm.read';
 */
export type Permission = typeof Permission.Type;

/**
 * Classification of what running an action changes (`read`, `write`, or `external`).
 *
 * @since 0.0.1
 * @example
 * import type { SideEffect } from '@eventiva/contracts/action';
 * const effect: SideEffect = 'write';
 */
export type SideEffect = 'read' | 'write' | 'external';

/**
 * Offline execution policy declared by every action (`local`, `queued`, or `online-only`).
 *
 * @since 0.0.1
 * @example
 * import type { Offline } from '@eventiva/contracts/action';
 * const offline: Offline = 'online-only';
 */
export type Offline = 'local' | 'queued' | 'online-only';

/**
 * Approval requirement controlling whether invocation needs an explicit human approval decision (`none`, `confirm`, or `always`).
 *
 * @since 0.0.1
 * @example
 * import type { ApprovalPolicy } from '@eventiva/contracts/action';
 * const approval: ApprovalPolicy = 'always';
 */
export type ApprovalPolicy = 'none' | 'confirm' | 'always';

/**
 * Operational risk category of an action, tracked independently of its `SideEffect`.
 *
 * @since 0.0.1
 * @example
 * import type { Risk } from '@eventiva/contracts/action';
 * const risk: Risk = 'financial';
 */
export type Risk = 'routine' | 'irreversible' | 'financial' | 'permission' | 'capacity' | 'stock' | 'live-production';

/**
 * Minimal service-free Effect Schema contract required by action discovery (AST only, no widened decoder or encoder).
 *
 * @since 0.0.1
 * @example
 * import type { ActionSchema } from '@eventiva/contracts/action';
 * const astOf = (schema: ActionSchema) => schema.ast;
 */
export interface ActionSchema {
    readonly ast: SchemaAST.AST;
    readonly Context: never;
}

/**
 * Retain the exact schema type while requiring a real, service-free Effect schema.
 *
 * @template S - Concrete `ActionSchema` subtype constrained to a service-free `Schema.Schema`.
 */
type Portable<S extends ActionSchema> = S & Schema.Schema<Schema.Schema.Type<S>, Schema.Schema.Encoded<S>>;

/**
 * Portable specification describing one discoverable operation without coupling consumers to its handler.
 *
 * Exact input, output, and error schemas survive inference; authorization, approval, and offline metadata travel with the specification across every transport, while registration and invocation enforce those policies.
 *
 * @since 0.0.1
 * @template Name - Literal canonical action name string.
 * @template In - Service-free Effect schema for the action's input payload.
 * @template Out - Service-free Effect schema for the action's output payload.
 * @template Err - Service-free Effect schema for the action's declared domain error union.
 * @example
 * import type { ActionSpec } from '@eventiva/contracts/action';
 * const versionOf = (spec: ActionSpec) => spec.version;
 */
export interface ActionSpec<
    Name extends string = string,
    In extends ActionSchema = ActionSchema,
    Out extends ActionSchema = ActionSchema,
    Err extends ActionSchema = ActionSchema,
> {
    readonly _tag: 'ActionSpec';
    readonly name: Name;
    /** Bumped only on a breaking change to input, output or meaning. */
    readonly version: number;
    /** Agent-facing description in en-GB. */
    readonly description: string;
    readonly input: In;
    readonly output: Out;
    /** The action's own errors, if it declares any; platform errors are added by the runtime. */
    readonly error: Option.Option<Err>;
    /** Checked by the runtime's `Authorizer` on every invocation, before and after decoding. */
    readonly permission: Permission;
    readonly sideEffect: SideEffect;
    readonly offline: Offline;
    readonly approval: ApprovalPolicy;
    readonly risk: Risk;
    readonly sensitive: boolean;
    /** The flag that switches an optional capability on, declared in the module manifest. */
    readonly flag: Option.Option<FlagKey>;
}

/**
 * Extract the decoded TypeScript input type of an `ActionSpec`.
 *
 * @since 0.0.1
 * @template S - Concrete `ActionSpec` subtype whose `input` schema is inspected.
 * @example
 * import type { ActionSpec, Input } from '@eventiva/contracts/action';
 * type AnyInput = Input<ActionSpec>;
 */
export type Input<S extends ActionSpec> = Schema.Schema.Type<S['input']>;
/**
 * Extract the decoded TypeScript output type of an `ActionSpec`.
 *
 * @since 0.0.1
 * @template S - Concrete `ActionSpec` subtype whose `output` schema is inspected.
 * @example
 * import type { ActionSpec, Output } from '@eventiva/contracts/action';
 * type AnyOutput = Output<ActionSpec>;
 */
export type Output<S extends ActionSpec> = Schema.Schema.Type<S['output']>;
/**
 * Extract the decoded TypeScript domain error type of an `ActionSpec`, or `never` when the action declares no error schema.
 *
 * @since 0.0.1
 * @template S - Concrete `ActionSpec` subtype whose optional `error` schema is inspected.
 * @example
 * import type { ActionSpec, Failure } from '@eventiva/contracts/action';
 * type AnyFailure = Failure<ActionSpec>;
 */
export type Failure<S extends ActionSpec> =
    S['error'] extends Option.Option<infer E extends ActionSchema> ? Schema.Schema.Type<E> : never;

/**
 * Build a portable `ActionSpec` while preserving the exact supplied input, output, and optional error schema types.
 *
 * Omitted `approval`, `risk`, and `sensitive` options default to routine unconfirmed non-sensitive use; this pure constructor neither grants permission nor validates registration.
 *
 * @since 0.0.1
 * @template Name - Literal canonical action name string.
 * @template In - Service-free input schema type preserved on the returned spec.
 * @template Out - Service-free output schema type preserved on the returned spec.
 * @template Err - Optional service-free domain error schema type (defaults to `never`).
 * @param name - Canonical lowercase dotted action identifier.
 * @param options - Declarative metadata and portable Effect schemas describing the action.
 * @param options.version - Positive integer contract version bumped only on breaking changes.
 * @param options.description - Agent- and operator-facing en-GB summary of what the action does.
 * @param options.input - Service-free Effect schema validating the action's input object.
 * @param options.output - Service-free Effect schema validating the action's return value.
 * @param options.error - Optional service-free Effect schema describing declared domain errors.
 * @param options.permission - Permission key checked by `Authorizer` before and after input decoding.
 * @param options.sideEffect - Whether the action reads, writes, or triggers external side effects.
 * @param options.offline - Offline behavior mode (`local`, `queued`, or `online-only`).
 * @param options.approval - Approval requirement override (defaults to `'none'`).
 * @param options.risk - Operational risk category override (defaults to `'routine'`).
 * @param options.sensitive - Whether payloads carry sensitive data requiring redaction (defaults to `false`).
 * @param options.flag - Optional feature flag key gating action availability.
 * @returns An immutable `ActionSpec` retaining the exact schema types and normalized defaults.
 * @example
 * import { Schema } from 'effect';
 * import { define } from '@eventiva/contracts/action';
 * const ping = define('system.ping', { version: 1, description: 'Check liveness.', input: Schema.Struct({}), output: Schema.Boolean, permission: 'system.read', sideEffect: 'read', offline: 'local' });
 */
export const define = <
    const Name extends string,
    In extends ActionSchema,
    Out extends ActionSchema,
    Err extends ActionSchema = never,
>(
    name: Name,
    options: {
        readonly version: number;
        readonly description: string;
        readonly input: Portable<In>;
        readonly output: Portable<Out>;
        readonly error?: Portable<Err>;
        readonly permission: Permission;
        readonly sideEffect: SideEffect;
        readonly offline: Offline;
        readonly approval?: ApprovalPolicy;
        readonly risk?: Risk;
        readonly sensitive?: boolean;
        readonly flag?: FlagKey;
    }
): ActionSpec<Name, In, Out, Err> => ({
    _tag: 'ActionSpec',
    name,
    version: options.version,
    description: options.description,
    input: options.input,
    output: options.output,
    error: Option.fromNullable(options.error),
    permission: options.permission,
    sideEffect: options.sideEffect,
    offline: options.offline,
    approval: options.approval ?? 'none',
    risk: options.risk ?? 'routine',
    sensitive: options.sensitive ?? false,
    flag: Option.fromNullable(options.flag),
});

/**
 * Adapt a canonical dotted action name to an underscore-separated model-provider tool identifier.
 *
 * Callers must pass a validated `ActionName`; this pure formatter neither validates arbitrary strings nor authorizes the underlying operation.
 *
 * @since 0.0.1
 * @param name - Canonical dot-separated action name (for example `inventory.product.create`).
 * @returns Tool identifier with every `.` replaced by `_` (for example `inventory_product_create`).
 * @example
 * import { wireName } from '@eventiva/contracts/action';
 * const toolId = wireName('inventory.product.create');
 */
export const wireName = (name: string): string => name.replaceAll('.', '_');
