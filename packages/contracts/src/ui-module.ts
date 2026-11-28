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
/**
 * Module text of at most 4096 UTF-16 code units. Text is inert and never interpreted. Executable-looking input, such
 * as `javascript:`, a `<script` tag, `eval(`, `import(` or `=>`, is rejected as an additional admission restriction,
 * not as a JavaScript sandbox or sanitizer.
 */
const Text = Schema.String.pipe(
    Schema.maxLength(4096),
    Schema.filter(
        /**
         * Reject executable-looking text as an admission restriction, not as proof that arbitrary text is safe to
         * execute.
         *
         * @param text - The candidate module text.
         * @returns Whether the text contains none of the rejected executable-looking forms, ignoring case.
         */
        (text) => !/(?:javascript\s*:|<\s*script\b|\beval\s*\(|\bimport\s*\(|=>)/i.test(text)
    )
);
/**
 * One flat UI value: inert text, a finite number, a boolean or `null`. Nested objects, arrays and expressions are not
 * admitted in format 1.
 *
 * @since 0.0.1
 * @example
 * const value = Schema.decodeUnknownSync(UiValue)('summary');
 */
export const UiValue = Schema.Union(Text, Schema.Finite, Schema.Boolean, Schema.Null);
/**
 * The decoded type of `UiValue`: a string, finite number, boolean or `null`.
 *
 * @since 0.0.1
 * @example
 * const value: UiValue = 42;
 */
export type UiValue = typeof UiValue.Type;
/**
 * A flat record of node configuration or action input, keyed by lower-case names of at most 64 characters that start
 * with a letter, with `UiValue` values. Each approved renderer validates its own config, and the host decodes action
 * input against the action's schema.
 *
 * @since 0.0.1
 * @example
 * const config = Schema.decodeUnknownSync(UiConfig)({ target: 'summary' });
 */
export const UiConfig = Schema.Record({ key: Name, value: UiValue });
/**
 * The decoded type of `UiConfig`: a read-only record of flat values.
 *
 * @since 0.0.1
 * @example
 * const config: UiConfig = { target: 'summary', limit: 10 };
 */
export type UiConfig = typeof UiConfig.Type;
const Component = Schema.Struct({ id: MessageKey, version: Version });

/**
 * No UI-local handlers, input expressions, imports, URLs or alternate permissions. A binding names an existing
 * canonical action and positive version with flat wire input, which the authorized host decodes against that action's
 * schema when the node is invoked.
 *
 * @since 0.0.1
 * @example
 * const binding = Schema.decodeUnknownSync(UiActionBinding)({ action: 'status.open', version: 1, input: { target: 'summary' } });
 */
export const UiActionBinding = Schema.Struct({
    action: ActionName,
    version: Schema.Int.pipe(Schema.positive()),
    input: UiConfig,
});
/**
 * The decoded type of `UiActionBinding`: the canonical action, its version and the flat input.
 *
 * @since 0.0.1
 * @example
 * const binding: UiActionBinding = { action: 'status.open', version: 1, input: { target: 'summary' } };
 */
export type UiActionBinding = typeof UiActionBinding.Type;

/**
 * One node of a flat, ordered tree. Fields are read-only in format 1; no implicit submit. Each node lists at most 128
 * child ids, and the registry checks that the nodes form one tree. `permission` is passed to viewer policy and cannot
 * replace action or resource authorization, and `protected` grants no trust until the host validates it in
 * `UiPlatform.admit`.
 *
 * @since 0.0.1
 * @example
 * const node = Schema.decodeUnknownSync(UiNode)({ id: 'screen', kind: 'view', component: { id: 'approved.status', version: '1.0.0' }, label: 'status.title', protected: false, project: true, config: {}, children: [] });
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
 * The decoded type of `UiNode`: one node of a format-1 module tree.
 *
 * @since 0.0.1
 * @example
 * const kind: UiNode['kind'] = 'view';
 */
export type UiNode = typeof UiNode.Type;

/**
 * Format 1 deliberately admits only bounded flat JSON values, not expressions. A definition names the module, its
 * exact version, the flag that gates it, its root node id, 1 to 128 nodes, an en-GB default for every message key and
 * the keys shown when it is unavailable or offline. The registry validates the tree, components and bindings after
 * decoding.
 *
 * @since 0.0.1
 * @example
 * const definition = yield* Schema.decodeUnknown(Schema.parseJson(UiModuleDefinition))(json);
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
 * The decoded type of `UiModuleDefinition`, as the registry holds it after decoding.
 *
 * @since 0.0.1
 * @example
 * const root: UiModuleDefinition['root'] = 'screen';
 */
export type UiModuleDefinition = typeof UiModuleDefinition.Type;

/**
 * UI and agents consume exactly this viewer-specific, already-masked snapshot. `state` says whether the module is
 * `available`, `offline` or `unavailable`. Nodes carry resolved label text, the bound action's id and version but never
 * its input, and any field value already read under the viewer's masking; `children` lists only released nodes.
 *
 * @since 0.0.1
 * @example
 * const projection = yield* registration.project;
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
 * The decoded type of `UiProjection`: one viewer's masked snapshot of a module.
 *
 * @since 0.0.1
 * @example
 * const state: UiProjection['state'] = 'offline';
 */
export type UiProjection = typeof UiProjection.Type;

/**
 * Bounded codes only: no submitted JSON, field values, policy causes or secrets.
 *
 * @since 0.0.1
 * @example
 * const failure = new UiModuleFailure({ reason: 'denied' });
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
 * App-owned adapters, never supplied by a declarative package. checkInput must
 * decode against the canonical action schema without running it. invoke must
 * use the existing authorized host (including fresh identity, approval, audit,
 * offline policy and input checks); discovery is not invocation authority.
 * admit must recheck active profile, module consent and revocation. visible/value
 * must recheck tenant, field masking and current viewer policy on every call.
 * None of these ports grants protected release or a decrypt capability.
 *
 * @since 0.0.1
 * @example
 * const platform = yield* UiPlatform;
 * yield* platform.admit(definition);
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
 * Trusted EVE-50 application-state seam, not a second screen registry. A host
 * keeps only these lazy capabilities, never a cached viewer snapshot. It runs
 * read/invoke under the current authenticated Caller, treats denial/staleness
 * as absence, and removes its scoped registration without deleting replacements.
 *
 * @since 0.0.1
 * @example
 * const screens = yield* UiScreenContext;
 * yield* screens.mount({ read: registration.project, invoke: registration.invoke });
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
