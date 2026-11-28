/**
 * @file packages/contracts/src/flags.ts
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

import { Context, Effect, Layer, Schema } from 'effect';

/**
 * Feature flags as Eventiva-owned contracts. Domain and UI code evaluate flags
 * only through the `Flags` service; OpenFeature and PostHog stay behind
 * integration packages. Evaluation never fails: any missing value, provider
 * error or offline cold start yields the flag's safe default.
 */

/**
 * A canonical flag key: dotted, lower case, such as `client.shell.offline-banner`. It needs at least two segments,
 * the first starting with a letter, and hyphens are allowed within a segment.
 *
 * @since 0.0.1
 * @example
 * const key = Schema.decodeUnknownSync(FlagKey)('client.shell.offline-banner');
 */
export const FlagKey = Schema.String.pipe(Schema.pattern(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/));
/**
 * The decoded type of `FlagKey`, a plain string; only decoding enforces the dotted pattern.
 *
 * @since 0.0.1
 * @example
 * const key: FlagKey = 'crm.enabled';
 */
export type FlagKey = typeof FlagKey.Type;

/**
 * Where a flag value comes from, highest precedence first (2026-11-11 feature
 * configuration decision). A higher source always wins over a lower one.
 *
 * @since 0.0.1
 * @example
 * const highest = FlagSource.literals[0];
 */
export const FlagSource = Schema.Literal(
    'core-invariant',
    'emergency-policy',
    'entitlement',
    'deployment-policy',
    'git-baseline',
    'remote',
    'targeting'
);
/**
 * The decoded type of `FlagSource`: one precedence source name.
 *
 * @since 0.0.1
 * @example
 * const source: FlagSource = 'git-baseline';
 */
export type FlagSource = typeof FlagSource.Type;

/**
 * A boolean capability flag as declared in a module manifest. `description` and `owner` must be non-blank after
 * trimming; `expires`, when present, must have the `YYYY-MM-DD` shape, which decoding does not check against the
 * calendar.
 *
 * @since 0.0.1
 * @example
 * const flag = Schema.decodeUnknownSync(FlagDefinition)({ key: 'crm.enabled', description: 'Enable CRM actions.', owner: 'crm', safeDefault: false });
 */
export const FlagDefinition = Schema.Struct({
    key: FlagKey,
    description: Schema.NonEmptyTrimmedString,
    owner: Schema.NonEmptyTrimmedString,
    /** The value used whenever no source answers. Optional capabilities default off. */
    safeDefault: Schema.Boolean,
    /** ISO 8601 date after which the flag must be removed. */
    expires: Schema.optional(Schema.String.pipe(Schema.pattern(/^\d{4}-\d{2}-\d{2}$/))),
});
/**
 * The decoded type of `FlagDefinition`, which every `Flags.evaluate` call takes.
 *
 * @since 0.0.1
 * @example
 * const flag: Flag = { key: 'crm.enabled', description: 'Enable CRM actions.', owner: 'crm', safeDefault: false };
 */
export type Flag = typeof FlagDefinition.Type;

/**
 * Targeting input for one evaluation. It carries opaque identifiers only, never personal data.
 *
 * @since 0.0.1
 * @example
 * const context: EvaluationContext = { targetingKey: 'device-7f3a', attributes: { platform: 'ios' } };
 */
export interface EvaluationContext {
    readonly targetingKey?: string;
    readonly attributes?: Readonly<Record<string, string | number | boolean>>;
}

/**
 * The outcome of one flag evaluation: the key, the resolved boolean, the provider's reason and whether the safe
 * default stood in.
 *
 * @since 0.0.1
 * @example
 * const evaluation: Evaluation = { flag: 'crm.enabled', value: false, reason: 'SAFE_DEFAULT', fallback: true };
 */
export interface Evaluation {
    readonly flag: FlagKey;
    readonly value: boolean;
    /** The provider's reason, such as `STATIC`, `TARGETING_MATCH` or `SAFE_DEFAULT`. */
    readonly reason: string;
    /** True when the safe default was used because no source answered. */
    readonly fallback: boolean;
}

/**
 * Evaluates flags. Implementations never fail and never block on the network for longer than they must.
 *
 * @since 0.0.1
 * @example
 * const flags = yield* Flags;
 * const { value } = yield* flags.evaluate({ key: 'crm.enabled', description: 'Enable CRM actions.', owner: 'crm', safeDefault: false });
 */
export class Flags extends Context.Tag('@eventiva/contracts/Flags')<
    Flags,
    {
        /** Resolve one flag for this targeting context, returning its safe default when no provider can answer. */
        readonly evaluate: (flag: Flag, context?: EvaluationContext) => Effect.Effect<Evaluation>;
    }
>() {}

/**
 * Build the evaluation that answers a flag with its declared safe default and marks it as a fallback.
 *
 * @since 0.0.1
 * @param flag - The flag whose `safeDefault` becomes the value.
 * @param reason - The reason to report; it defaults to `SAFE_DEFAULT`, and integrations pass the provider's error code.
 * @returns An evaluation of the flag's safe default with `fallback: true`.
 * @example
 * const evaluation = safeDefault(flag, 'PROVIDER_NOT_READY');
 */
export const safeDefault = (flag: Flag, reason = 'SAFE_DEFAULT'): Evaluation => ({
    flag: flag.key,
    value: flag.safeDefault,
    reason,
    fallback: true,
});

/**
 * Order sourced entries by `FlagSource` precedence, highest first, without mutating the input. The sort is stable, so
 * entries from the same source keep their given order.
 *
 * @since 0.0.1
 * @param entries - Entries tagged with the source they speak for, in any order.
 * @returns A new array with the highest-precedence source first.
 * @example
 * const ordered = byPrecedence([{ source: 'remote', id: 1 }, { source: 'core-invariant', id: 2 }]);
 */
export const byPrecedence = <A extends { readonly source: FlagSource }>(entries: ReadonlyArray<A>): ReadonlyArray<A> =>
    [...entries].sort(
        /**
         * Compare only source rank so stable sorting preserves order among entries from the same source.
         *
         * @param a - The first entry to compare.
         * @param b - The second entry to compare.
         * @returns A negative number when `a`'s source ranks higher, a positive number when it ranks lower, else zero.
         */
        (a, b) => FlagSource.literals.indexOf(a.source) - FlagSource.literals.indexOf(b.source)
    );

/**
 * A `Flags` service that answers every flag with its safe default: tests, offline cold start, no provider. Each
 * evaluation reports `SAFE_DEFAULT` with `fallback: true` and ignores the targeting context.
 *
 * @since 0.0.1
 * @example
 * const flags = yield* Effect.provide(Flags, FlagsSafeDefaults);
 */
export const FlagsSafeDefaults: Layer.Layer<Flags> = Layer.succeed(Flags, {
    /**
     * Ignore targeting when no provider is configured; the declaration remains the safe source of truth.
     *
     * @param flag - The flag to answer.
     * @returns An Effect that succeeds with the flag's safe-default evaluation and never fails.
     */
    evaluate: (flag) => Effect.succeed(safeDefault(flag)),
});
