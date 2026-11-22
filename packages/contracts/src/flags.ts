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
 * Schema for a canonical lowercase dotted flag key, such as `client.shell.offline-banner`.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { FlagKey } from '@eventiva/contracts/flags';
 * const key = Schema.decodeUnknownSync(FlagKey)('client.shell.offline-banner');
 */
export const FlagKey = Schema.String.pipe(Schema.pattern(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/));
/**
 * Validated lowercase dotted feature-flag key string.
 *
 * @since 0.0.1
 * @example
 * import type { FlagKey } from '@eventiva/contracts/flags';
 * const key: FlagKey = 'crm.enabled';
 */
export type FlagKey = typeof FlagKey.Type;

/**
 * Schema for flag value provenance ordered highest precedence first; a higher source always overrides a lower one.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { FlagSource } from '@eventiva/contracts/flags';
 * const source = Schema.decodeUnknownSync(FlagSource)('emergency-policy');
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
 * Flag resolution source literal ranked from `core-invariant` (highest) to `targeting` (lowest).
 *
 * @since 0.0.1
 * @example
 * import type { FlagSource } from '@eventiva/contracts/flags';
 * const source: FlagSource = 'git-baseline';
 */
export type FlagSource = typeof FlagSource.Type;

/**
 * Schema for a boolean capability flag declaration inside a module manifest.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { FlagDefinition } from '@eventiva/contracts/flags';
 * const decodeFlag = Schema.decodeUnknownSync(FlagDefinition);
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
 * Decoded boolean capability flag declaration passed to `Flags.evaluate`.
 *
 * @since 0.0.1
 * @example
 * import type { Flag } from '@eventiva/contracts/flags';
 * const defaultValue = (flag: Flag) => flag.safeDefault;
 */
export type Flag = typeof FlagDefinition.Type;

/**
 * Targeting input for one flag evaluation carrying opaque identifiers only, never personal data.
 *
 * @since 0.0.1
 * @example
 * import type { EvaluationContext } from '@eventiva/contracts/flags';
 * const ctx: EvaluationContext = { targetingKey: 'tenant-1', attributes: { tier: 'pro' } };
 */
export interface EvaluationContext {
    readonly targetingKey?: string;
    readonly attributes?: Readonly<Record<string, string | number | boolean>>;
}

/**
 * Resolved flag outcome including the evaluated boolean value, provider reason, and whether the safe default was used.
 *
 * @since 0.0.1
 * @example
 * import type { Evaluation } from '@eventiva/contracts/flags';
 * const isEnabled = (evaluation: Evaluation) => evaluation.value;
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
 * Feature-flag evaluation service; implementations never fail and never block on network I/O beyond their budget, falling back to `safeDefault`.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { Flags } from '@eventiva/contracts/flags';
 * const check = Effect.flatMap(Flags, (flags) => flags.evaluate(flag));
 */
export class Flags extends Context.Tag('@eventiva/contracts/Flags')<
    Flags,
    {
        /** Resolve one flag for this targeting context, returning its safe default when no provider can answer. */
        readonly evaluate: (flag: Flag, context?: EvaluationContext) => Effect.Effect<Evaluation>;
    }
>() {}

/**
 * Construct a fallback `Evaluation` returning the flag's declared `safeDefault`.
 *
 * @since 0.0.1
 * @param flag - Declared feature flag whose key and `safeDefault` populate the evaluation.
 * @param reason - Machine-readable fallback reason recorded on the evaluation (defaults to `'SAFE_DEFAULT'`).
 * @returns An `Evaluation` marked `fallback: true` with `flag.safeDefault`.
 * @example
 * import { safeDefault } from '@eventiva/contracts/flags';
 * const fallback = safeDefault(flag, 'OFFLINE');
 */
export const safeDefault = (flag: Flag, reason = 'SAFE_DEFAULT'): Evaluation => ({
    flag: flag.key,
    value: flag.safeDefault,
    reason,
    fallback: true,
});

/**
 * Sort sourced flag entries from highest to lowest `FlagSource` precedence while preserving input order within the same source.
 *
 * @since 0.0.1
 * @template A - Entry shape carrying a readonly `source` tag from `FlagSource`.
 * @param entries - Unordered list of sourced flag entries to sort without mutating the caller's array.
 * @returns A new array ordered by ascending `FlagSource.literals` rank.
 * @example
 * import { byPrecedence } from '@eventiva/contracts/flags';
 * const ordered = byPrecedence([{ source: 'remote' }, { source: 'core-invariant' }]);
 */
export const byPrecedence = <A extends { readonly source: FlagSource }>(entries: ReadonlyArray<A>): ReadonlyArray<A> =>
    [...entries].sort(
        /**
         * Compare two entries solely by `FlagSource` rank so ties retain their original relative order.
         *
         * @param a - Left sourced entry being compared.
         * @param b - Right sourced entry being compared.
         * @returns Negative when `a.source` outranks `b.source`, zero when equal, positive otherwise.
         */
        (a, b) => FlagSource.literals.indexOf(a.source) - FlagSource.literals.indexOf(b.source)
    );

/**
 * `Flags` layer answering every evaluation with `safeDefault(flag)` for tests, offline cold starts, and unconfigured hosts.
 *
 * @since 0.0.1
 * @example
 * import { FlagsSafeDefaults } from '@eventiva/contracts/flags';
 * const layer = FlagsSafeDefaults;
 */
export const FlagsSafeDefaults: Layer.Layer<Flags> = Layer.succeed(Flags, {
    /**
     * Ignore targeting when no provider is configured; the declaration remains the safe source of truth.
     *
     * @param flag - Feature flag declaration being evaluated.
     * @returns A succeeding Effect carrying `safeDefault(flag)`.
     */
    evaluate: (flag) => Effect.succeed(safeDefault(flag)),
});
