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
 * A canonical action name: dotted and lower case, such as `events.create`.
 * It needs at least two segments, and each segment starts with a letter followed by letters, digits or hyphens.
 *
 * @since 0.0.1
 * @example
 * const valid = Schema.is(ActionName)('events.tickets.create');
 */
export const ActionName = Schema.String.pipe(Schema.pattern(/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/));
/**
 * A string already checked against the canonical action-name pattern.
 *
 * @since 0.0.1
 * @example
 * const name: ActionName = 'inventory.import.stage';
 */
export type ActionName = typeof ActionName.Type;

/**
 * The permission a caller needs to invoke an action, dotted and lower case,
 * such as `events.tickets.create`. The `Authorizer` decides who holds it.
 * Only the first segment must start with a letter; later segments may start with a digit or hyphen.
 *
 * @since 0.0.1
 * @example
 * const permission = Schema.decodeUnknownSync(Permission)('inventory.catalogue.write');
 */
export const Permission = Schema.String.pipe(Schema.pattern(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/));
/**
 * A string already checked against the dotted permission pattern.
 *
 * @since 0.0.1
 * @example
 * const permission: Permission = 'inventory.catalogue.read';
 */
export type Permission = typeof Permission.Type;

/**
 * What running the action changes. The runtime requires an idempotency key for anything other than `read`, and an
 * `external` handler stages an outbox command rather than sending the effect inside a transaction.
 *
 * @since 0.0.1
 * @example
 * const sideEffect: SideEffect = 'write';
 */
export type SideEffect = 'read' | 'write' | 'external';

/**
 * How the action behaves offline (2026-11-11 offline-first decision). Every action declares it.
 * The value never grants authorization or authoritative offline success.
 *
 * @since 0.0.1
 * @example
 * const offline: Offline = 'online-only';
 */
export type Offline = 'local' | 'queued' | 'online-only';

/**
 * Whether invocation needs an explicit approval decision. A declared policy is a minimum: the action's risk and
 * live tenant policy can raise it, never lower it.
 *
 * @since 0.0.1
 * @example
 * const approval: ApprovalPolicy = 'confirm';
 */
export type ApprovalPolicy = 'none' | 'confirm' | 'always';

/**
 * The operational risk of an action, independent of its side effect. Every value except `routine` makes the
 * runtime require approval on each invocation.
 *
 * @since 0.0.1
 * @example
 * const risk: Risk = 'irreversible';
 */
export type Risk = 'routine' | 'irreversible' | 'financial' | 'permission' | 'capacity' | 'stock' | 'live-production';

/**
 * How many requests one key may make in each fixed window. Registration rejects a quota whose `requests` or
 * `windowMillis` is not a positive integer.
 *
 * @since 0.0.1
 * @example
 * const quota: RateLimitQuota = { requests: 60, windowMillis: 60_000 };
 */
export interface RateLimitQuota {
    readonly requests: number;
    readonly windowMillis: number;
}

/**
 * The rate-limit policy every action declares. The runtime enforces both quotas on every invocation, after the
 * permission check and before input is decoded: `caller` per subject within its tenant, `tenant` across every caller
 * in that tenant. Platform services outside any tenant share one tenant quota.
 *
 * @since 0.0.1
 * @example
 * const limit: RateLimit = { caller: { requests: 60, windowMillis: 60_000 }, tenant: { requests: 600, windowMillis: 60_000 } };
 */
export interface RateLimit {
    readonly caller: RateLimitQuota;
    readonly tenant: RateLimitQuota;
}

/**
 * Shared rate-limit tiers, per minute. `read` suits cheap reads, `write` suits ordinary writes and external effects,
 * and `sensitive` suits credentials, identity and other actions an attacker would repeat. An action may declare its
 * own `RateLimit` when no tier fits.
 *
 * @since 0.0.1
 * @example
 * const Status = define('platform.status', { ...options, rateLimit: RateLimits.read });
 */
export const RateLimits = {
    read: { caller: { requests: 600, windowMillis: 60_000 }, tenant: { requests: 6_000, windowMillis: 60_000 } },
    write: { caller: { requests: 120, windowMillis: 60_000 }, tenant: { requests: 1_200, windowMillis: 60_000 } },
    sensitive: { caller: { requests: 10, windowMillis: 60_000 }, tenant: { requests: 100, windowMillis: 60_000 } },
} as const satisfies Readonly<Record<string, RateLimit>>;

/**
 * Discovery needs the AST, not a widened decoder or encoder. `Context` is `never`, so a schema that requires
 * services cannot describe an action.
 *
 * @since 0.0.1
 * @example
 * const schema: ActionSchema = Schema.Struct({ id: Schema.UUID });
 */
export interface ActionSchema {
    readonly ast: SchemaAST.AST;
    readonly Context: never;
}

/**
 * Retain the exact schema while requiring a real, service-free Effect schema.
 *
 * @template S - The supplied schema, which must also be an Effect schema of its own decoded and encoded types.
 */
type Portable<S extends ActionSchema> = S & Schema.Schema<Schema.Schema.Type<S>, Schema.Schema.Encoded<S>>;

/**
 * Describe one discoverable operation without coupling consumers to its handler.
 * Exact input/output/error schemas survive inference; authorization, approval and
 * offline metadata travel with the operation across every supported transport.
 * Registration and invocation, not this portable value, enforce those policies.
 * Without type arguments it is a discovery view of metadata and schema ASTs, not a callable decoder.
 *
 * @since 0.0.1
 * @template Name - The literal canonical action name.
 * @template In - The input schema the runtime decodes wire input with.
 * @template Out - The output schema the runtime encodes handler results with.
 * @template Err - The schema of the action's own declared errors.
 * @example
 * const discovered: ReadonlyArray<ActionSpec> = [StageImport, GetImport];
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
    /** Enforced by the runtime per caller and per tenant on every invocation. */
    readonly rateLimit: RateLimit;
    /** The flag that switches an optional capability on, declared in the module manifest. */
    readonly flag: Option.Option<FlagKey>;
}

/**
 * The decoded input of a specification, as its handler and `Authorizer.check` receive it.
 *
 * @since 0.0.1
 * @template S - The specification whose input schema is read.
 * @example
 * type StageInput = Input<typeof StageImport>;
 */
export type Input<S extends ActionSpec> = Schema.Schema.Type<S['input']>;
/**
 * The decoded output of a specification, before the runtime encodes it for the wire.
 *
 * @since 0.0.1
 * @template S - The specification whose output schema is read.
 * @example
 * type StagedPlan = Output<typeof StageImport>;
 */
export type Output<S extends ActionSpec> = Schema.Schema.Type<S['output']>;
/**
 * The decoded error of a specification; `never` when it declares none.
 *
 * @since 0.0.1
 * @template S - The specification whose optional error schema is read.
 * @example
 * type StageFailure = Failure<typeof StageImport>;
 */
export type Failure<S extends ActionSpec> =
    S['error'] extends Option.Option<infer E extends ActionSchema> ? Schema.Schema.Type<E> : never;

/**
 * Build a portable specification while retaining the exact supplied schema types.
 * Omitted approval/risk/sensitivity metadata defaults to routine unconfirmed use;
 * this pure declaration neither grants permission nor validates registration.
 *
 * @since 0.0.1
 * @param name - The canonical dotted action name; registration, not this function, rejects one that is not an `ActionName`.
 * @param options - The action's schemas and policy metadata, copied into the specification.
 * @param options.version - The action's version, bumped only on a breaking change to input, output or meaning.
 * @param options.description - The non-blank, agent-facing en-GB description.
 * @param options.input - The service-free schema the runtime decodes wire input with.
 * @param options.output - The service-free schema the runtime encodes handler results with.
 * @param options.error - The action's own tagged error schema; when omitted, `error` is `Option.none()` and the failure type is `never`.
 * @param options.permission - The permission checked before decoding and again against the decoded target.
 * @param options.sideEffect - Whether the action reads, writes or stages an external effect.
 * @param options.offline - The declared offline behaviour; it never grants authorization.
 * @param options.approval - The minimum approval policy; defaults to `none`.
 * @param options.risk - The operational risk; defaults to `routine`.
 * @param options.sensitive - Whether the action handles sensitive data; defaults to `false`.
 * @param options.rateLimit - The per-caller and per-tenant quotas the runtime enforces; required, usually a `RateLimits` tier.
 * @param options.flag - The manifest flag that switches an optional capability on; when omitted, `flag` is `Option.none()`.
 * @returns A handler-free `ActionSpec` that keeps the exact name and schema types.
 * @example
 * const Status = define('platform.status', { version: 1, description: 'Report the running runtime.', input: Schema.Struct({}), output: Schema.Struct({ runtime: Schema.Literal('eventiva') }), permission: 'platform.status', sideEffect: 'read', offline: 'local', rateLimit: RateLimits.read });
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
        readonly rateLimit: RateLimit;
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
    rateLimit: options.rateLimit,
    flag: Option.fromNullable(options.flag),
});

/**
 * Adapt a canonical dotted action name to a model-provider tool identifier.
 * The caller supplies a validated ActionName; this pure formatter does not
 * validate arbitrary input or authorize the operation behind the name.
 *
 * @since 0.0.1
 * @param name - A canonical action name the caller has already validated.
 * @returns The name with every `.` replaced by `_`.
 * @example
 * wireName('events.tickets.create'); // 'events_tickets_create'
 */
export const wireName = (name: string): string => name.replaceAll('.', '_');
