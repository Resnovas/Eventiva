/**
 * @file packages/contracts/src/ui-module.ts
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

import { Context, Effect, Schema, type Scope } from 'effect';
import { ActionName, Permission } from './action.ts';
import type { Caller } from './caller.ts';
import { FlagKey } from './flags.ts';
import { MessageKey } from './i18n.ts';

const Name = Schema.String.pipe(Schema.pattern(/^[a-z][a-z0-9-]{0,63}$/));
const Version = Schema.String.pipe(Schema.pattern(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/));
// Text is inert, never interpreted. Executable-looking input is rejected as an
// additional admission restriction, not as a JavaScript sandbox or sanitizer.
const Text = Schema.String.pipe(
    Schema.maxLength(4096),
    Schema.filter(
        /**
         * Reject executable-looking text as an admission restriction, not as proof that arbitrary text is safe to execute.
         *
         * @param text - Bounded string literal from a declarative UI module or config entry.
         * @returns `true` when `text` contains no disallowed script, `javascript:`, `eval`, dynamic `import`, or arrow syntax.
         */
        (text) => !/(?:javascript\s*:|<\s*script\b|\beval\s*\(|\bimport\s*\(|=>)/i.test(text)
    )
);
/**
 * Schema for bounded inert primitive values admitted inside declarative UI module configuration and projected fields.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { UiValue } from '@eventiva/contracts/ui-module';
 * const value = Schema.decodeUnknownSync(UiValue)('Ready');
 */
export const UiValue = Schema.Union(Text, Schema.Finite, Schema.Boolean, Schema.Null);
/**
 * Inert primitive value (`string`, finite `number`, `boolean`, or `null`) allowed in declarative UI configs and projections.
 *
 * @since 0.0.1
 * @example
 * import type { UiValue } from '@eventiva/contracts/ui-module';
 * const label: UiValue = 'Active';
 */
export type UiValue = typeof UiValue.Type;
/**
 * Schema for flat key-value configuration maps carrying only validated `UiValue` entries.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { UiConfig } from '@eventiva/contracts/ui-module';
 * const config = Schema.decodeUnknownSync(UiConfig)({ density: 'compact' });
 */
export const UiConfig = Schema.Record({ key: Name, value: UiValue });
/**
 * Flat configuration map of named inert `UiValue` entries passed to a declarative UI component or action binding.
 *
 * @since 0.0.1
 * @example
 * import type { UiConfig } from '@eventiva/contracts/ui-module';
 * const config: UiConfig = { columns: 2 };
 */
export type UiConfig = typeof UiConfig.Type;
const Component = Schema.Struct({ id: MessageKey, version: Version });

/**
 * Schema binding a UI node to one canonical action name, positive version, and flat inert input map; disallows UI-local handlers, expressions, imports, URLs, or alternate permissions.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { UiActionBinding } from '@eventiva/contracts/ui-module';
 * const decodeBinding = Schema.decodeUnknownSync(UiActionBinding);
 */
export const UiActionBinding = Schema.Struct({
    action: ActionName,
    version: Schema.Int.pipe(Schema.positive()),
    input: UiConfig,
});
/**
 * Declarative action binding attaching a canonical action invocation to a UI node.
 *
 * @since 0.0.1
 * @example
 * import type { UiActionBinding } from '@eventiva/contracts/ui-module';
 * const actionOf = (binding: UiActionBinding) => binding.action;
 */
export type UiActionBinding = typeof UiActionBinding.Type;

/**
 * Schema for one node in a flat, ordered declarative UI tree; format-1 fields are read-only with no implicit submit.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { UiNode } from '@eventiva/contracts/ui-module';
 * const decodeNode = Schema.decodeUnknownSync(UiNode);
 */
export const UiNode = Schema.Struct({
    id: Name,
    kind: Schema.Literal('view', 'layout', 'text', 'field', 'action', 'menu', 'slot'),
    component: Component,
    label: MessageKey,
    terminology: Schema.optional(MessageKey),
    permission: Schema.optional(Permission),
    protected: Schema.Boolean,
    project: Schema.Boolean,
    config: UiConfig,
    children: Schema.Array(Name).pipe(Schema.maxItems(128)),
    binding: Schema.optional(UiActionBinding),
    field: Schema.optional(MessageKey),
});
/**
 * Decoded node descriptor inside a `UiModuleDefinition`.
 *
 * @since 0.0.1
 * @example
 * import type { UiNode } from '@eventiva/contracts/ui-module';
 * const isProtected = (node: UiNode) => node.protected;
 */
export type UiNode = typeof UiNode.Type;

/**
 * Schema for a format-1 declarative UI module admitting only bounded flat JSON values and message keys, never executable expressions.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { UiModuleDefinition } from '@eventiva/contracts/ui-module';
 * const decodeDefinition = Schema.decodeUnknownSync(UiModuleDefinition);
 */
export const UiModuleDefinition = Schema.Struct({
    format: Schema.Literal(1),
    id: Name,
    version: Version,
    flag: FlagKey,
    root: Name,
    nodes: Schema.Array(UiNode).pipe(Schema.minItems(1), Schema.maxItems(128)),
    messages: Schema.Record({ key: MessageKey, value: Text.pipe(Schema.minLength(1)) }),
    unavailable: MessageKey,
    offline: MessageKey,
});
/**
 * Decoded format-1 declarative UI module definition admitted by `UiPlatform`.
 *
 * @since 0.0.1
 * @example
 * import type { UiModuleDefinition } from '@eventiva/contracts/ui-module';
 * const rootOf = (definition: UiModuleDefinition) => definition.root;
 */
export type UiModuleDefinition = typeof UiModuleDefinition.Type;

/**
 * Schema for the viewer-specific, already-masked UI projection consumed by UI renderers and agents.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { UiProjection } from '@eventiva/contracts/ui-module';
 * const decodeProjection = Schema.decodeUnknownSync(UiProjection);
 */
export const UiProjection = Schema.Struct({
    format: Schema.Literal(1),
    module: Name,
    version: Version,
    state: Schema.Literal('available', 'offline', 'unavailable'),
    message: Schema.String,
    nodes: Schema.Array(
        Schema.Struct({
            id: Name,
            kind: UiNode.fields.kind,
            component: Component,
            label: Schema.String,
            terminology: Schema.optional(MessageKey),
            config: UiConfig,
            children: Schema.Array(Name),
            action: Schema.optional(Schema.Struct({ id: ActionName, version: Schema.Int.pipe(Schema.positive()) })),
            value: Schema.optional(UiValue),
        })
    ),
});
/**
 * Viewer-authorized, masked UI screen snapshot produced from an admitted `UiModuleDefinition`.
 *
 * @since 0.0.1
 * @example
 * import type { UiProjection } from '@eventiva/contracts/ui-module';
 * const isAvailable = (projection: UiProjection) => projection.state === 'available';
 */
export type UiProjection = typeof UiProjection.Type;

/**
 * Bounded UI module failure codes omitting submitted JSON, field values, policy causes, and secrets.
 *
 * @since 0.0.1
 * @example
 * import { UiModuleFailure } from '@eventiva/contracts/ui-module';
 * const denied = new UiModuleFailure({ reason: 'denied' });
 */
export class UiModuleFailure extends Schema.TaggedError<UiModuleFailure>()('UiModuleFailure', {
    reason: Schema.Literal(
        'invalid-definition',
        'invalid-config',
        'invalid-projection',
        'unknown-component',
        'unknown-action',
        'unbound-action',
        'denied',
        'protected-node',
        'duplicate',
        'stale',
        'offline',
        'unavailable'
    ),
}) {}

/**
 * App-owned UI platform adapter port, never supplied by a declarative package.
 *
 * `checkInput` must decode against the canonical action schema without running it; `invoke` must use the authorized action host; `admit` must recheck active profile, module consent, and revocation; and `visible`/`value` must recheck tenant, field masking, and current viewer policy on every call without granting protected plaintext release.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { UiPlatform } from '@eventiva/contracts/ui-module';
 * const isOnline = Effect.flatMap(UiPlatform, (platform) => platform.online);
 */
export class UiPlatform extends Context.Tag('@eventiva/contracts/UiPlatform')<
    UiPlatform,
    {
        /** Recheck active profile, module consent and revocation for this caller before admitting a declarative definition. */
        readonly admit: (definition: UiModuleDefinition) => Effect.Effect<void, UiModuleFailure, Caller>;
        /** Decode the binding against its canonical action schema without executing it or granting invocation authority. */
        readonly checkInput: (binding: UiActionBinding) => Effect.Effect<void, UiModuleFailure, Caller>;
        /** Dispatch through the authorized host with fresh identity, input, approval, audit and offline-policy checks. */
        readonly invoke: (binding: UiActionBinding) => Effect.Effect<void, UiModuleFailure, Caller>;
        /** Evaluate current tenant/viewer visibility for this node rather than trusting declaration permission claims. */
        readonly visible: (module: string, node: UiNode) => Effect.Effect<boolean, UiModuleFailure, Caller>;
        /** Read a field under live viewer masking; no protected plaintext release capability is implied. */
        readonly value: (module: string, field: string) => Effect.Effect<UiValue, UiModuleFailure, Caller>;
        readonly online: Effect.Effect<boolean>;
    }
>() {}

/**
 * Trusted EVE-50 application-state seam for scoped active screen capabilities, not a second screen registry.
 *
 * A host keeps only lazy caller-bound capabilities rather than cached viewer snapshots, treats denial or staleness as absence, and removes its scoped registration without deleting replacements.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { UiScreenContext } from '@eventiva/contracts/ui-module';
 * const mountScreen = Effect.flatMap(UiScreenContext, (ctx) => ctx.mount(screen));
 */
export class UiScreenContext extends Context.Tag('@eventiva/contracts/UiScreenContext')<
    UiScreenContext,
    {
        /** Register lazy caller-bound screen capabilities for this scope; cleanup must not remove a replacement registration. */
        readonly mount: (screen: {
            readonly read: Effect.Effect<UiProjection, UiModuleFailure, Caller>;
            /** Resolve a node against current authorized module state rather than invoking a retained stale projection. */
            readonly invoke: (node: string) => Effect.Effect<void, UiModuleFailure, Caller>;
        }) => Effect.Effect<void, UiModuleFailure, Caller | Scope.Scope>;
    }
>() {}
