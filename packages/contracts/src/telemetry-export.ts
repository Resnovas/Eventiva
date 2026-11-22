/**
 * @file packages/contracts/src/telemetry-export.ts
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

import { Context, type Effect, Layer, Schema } from 'effect';
import { HookEvent } from './hook.ts';
import { TenantId } from './ids.ts';
import { ModuleId, ModuleVersion } from './module-manifest.ts';
import { TelemetryRecord, TelemetrySinkFailure } from './observability.ts';

/**
 * Schema for authenticated host export provenance, never derived from a telemetry record or plugin assertion.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { TelemetryExportBinding } from '@eventiva/contracts/telemetry-export';
 * const decodeBinding = Schema.decodeUnknownSync(TelemetryExportBinding);
 */
export const TelemetryExportBinding = Schema.Struct({
    tenantId: TenantId,
    moduleId: ModuleId,
    moduleVersion: ModuleVersion,
    generation: Schema.Number.pipe(Schema.int(), Schema.between(0, Number.MAX_SAFE_INTEGER)),
    profile: TelemetryRecord.fields.profile,
    /** Reuse the existing operation taxonomy; only ordinary scopes may export. */
    operation: HookEvent.fields.operation,
    purpose: ModuleId,
    /** Host-approved opaque export pseudonym, not a tenant/principal identifier. */
    destinationId: Schema.UUID,
}).annotations({ parseOptions: { onExcessProperty: 'error' } });
/**
 * Validated host provenance binding authorizing remote telemetry release to one destination pseudonym.
 *
 * @since 0.0.1
 * @example
 * import type { TelemetryExportBinding } from '@eventiva/contracts/telemetry-export';
 * const destinationOf = (binding: TelemetryExportBinding) => binding.destinationId;
 */
export type TelemetryExportBinding = typeof TelemetryExportBinding.Type;

/**
 * Schema for a static reviewed message catalog allowing at most 128 codes; raw input text and attributes never cross this boundary.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { TelemetryExportPolicy } from '@eventiva/contracts/telemetry-export';
 * const decodePolicy = Schema.decodeUnknownSync(TelemetryExportPolicy);
 */
export const TelemetryExportPolicy = Schema.Struct({
    messages: Schema.Record({ key: TelemetryRecord.fields.code, value: TelemetryRecord.fields.text }).pipe(
        Schema.filter(
            /**
             * Bound reviewed catalog size independently of application log volume.
             *
             * @param messages - Static map of allowed diagnostic codes to reviewed export texts.
             * @returns `true` when `messages` defines at most 128 codes.
             */
            (messages) => Object.keys(messages).length <= 128
        )
    ),
}).annotations({ parseOptions: { onExcessProperty: 'error' } });
/**
 * Decoded static telemetry export allowlist mapping reviewed codes to static messages.
 *
 * @since 0.0.1
 * @example
 * import type { TelemetryExportPolicy } from '@eventiva/contracts/telemetry-export';
 * const hasCode = (policy: TelemetryExportPolicy, code: string) => Object.hasOwn(policy.messages, code);
 */
export type TelemetryExportPolicy = typeof TelemetryExportPolicy.Type;

/**
 * Operation kind checked against `TelemetryExportAuthority`; every provider interaction, including a payload-free flush barrier, requires a fresh grant.
 *
 * @since 0.0.1
 * @example
 * import type { TelemetryExportOperation } from '@eventiva/contracts/telemetry-export';
 * const op: TelemetryExportOperation = 'flush';
 */
export type TelemetryExportOperation = TelemetryRecord['signal'] | 'flush';

/**
 * Live authorization port verifying tenant, purpose, and module-generation release grants; module registration alone grants no export authority.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { TelemetryExportAuthority } from '@eventiva/contracts/telemetry-export';
 * const check = Effect.flatMap(TelemetryExportAuthority, (auth) => auth.authorize(binding, 'log'));
 */
export class TelemetryExportAuthority extends Context.Tag('@eventiva/contracts/TelemetryExportAuthority/v1')<
    TelemetryExportAuthority,
    {
        /** Check the current complete tenant/destination grant, including payload-free flush barriers. */
        readonly authorize: (
            binding: TelemetryExportBinding,
            operation: TelemetryExportOperation
        ) => Effect.Effect<void, TelemetrySinkFailure>;
    }
>() {}

/**
 * Fail-closed `TelemetryExportAuthority` layer refusing all remote telemetry release until composition supplies an explicit live policy.
 *
 * @since 0.0.1
 * @example
 * import { TelemetryExportDeny } from '@eventiva/contracts/telemetry-export';
 * const defaultLayer = TelemetryExportDeny;
 */
export const TelemetryExportDeny = Layer.succeed(TelemetryExportAuthority, {
    /**
     * Refuse export whenever no explicit release policy has been composed so diagnostic metadata never leaves the host.
     *
     * @returns A failing `TelemetrySinkFailure` with reason `unavailable`.
     */
    authorize: () => new TelemetrySinkFailure({ reason: 'unavailable' }),
});

/**
 * Trusted composition-only telemetry exporter port below the governed sink.
 *
 * Implementations must keep no internal payload queue or retry buffer so flush and shutdown never release records admitted under a revoked grant.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { TelemetryExportProvider } from '@eventiva/contracts/telemetry-export';
 * const flush = Effect.flatMap(TelemetryExportProvider, (provider) => provider.flush(binding));
 */
export class TelemetryExportProvider extends Context.Tag('@eventiva/contracts/TelemetryExportProvider/v1')<
    TelemetryExportProvider,
    {
        /** Send one minimized authorized record for this exact binding without retaining it for replay. */
        readonly write: (
            binding: TelemetryExportBinding,
            record: TelemetryRecord
        ) => Effect.Effect<void, TelemetrySinkFailure>;
        /** Complete an authorized barrier without releasing payloads queued under an earlier grant. */
        readonly flush: (binding: TelemetryExportBinding) => Effect.Effect<void, TelemetrySinkFailure>;
    }
>() {}

/**
 * UTC-aligned hourly correlation rotation interval in milliseconds (`3,600,000` ms); token expiry may shorten but never extend this window.
 *
 * @since 0.0.1
 * @example
 * import { correlationEpochMs } from '@eventiva/contracts/telemetry-export';
 * const epoch = Math.floor(Date.now() / correlationEpochMs);
 */
export const correlationEpochMs = 3_600_000;

/**
 * Schema for rotated telemetry pseudonyms only; never carries credentials, raw identities, key locators, or arbitrary attributes.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { TelemetryCorrelation } from '@eventiva/contracts/telemetry-export';
 * const decodeCorrelation = Schema.decodeUnknownSync(TelemetryCorrelation);
 */
export const TelemetryCorrelation = Schema.Struct({
    version: Schema.Literal(1),
    session: Schema.String.pipe(Schema.pattern(/^[0-9a-f]{64}$/)),
    person: Schema.String.pipe(Schema.pattern(/^[0-9a-f]{64}$/)),
    epoch: Schema.Number.pipe(Schema.int(), Schema.between(0, Number.MAX_SAFE_INTEGER)),
    expiresAt: Schema.Number.pipe(Schema.int(), Schema.between(1, Number.MAX_SAFE_INTEGER)),
}).annotations({ parseOptions: { onExcessProperty: 'error' } });
/**
 * Decoded hourly-rotated pseudonym pair (`session`, `person`) with epoch and expiry bound.
 *
 * @since 0.0.1
 * @example
 * import type { TelemetryCorrelation } from '@eventiva/contracts/telemetry-export';
 * const epochOf = (correlation: TelemetryCorrelation) => correlation.epoch;
 */
export type TelemetryCorrelation = typeof TelemetryCorrelation.Type;

/**
 * Schema for verified server identity supplied by an OIDC adapter (`namespace`, `subject`, `session` redacted plus live `expiresAt`).
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { CorrelationIdentity } from '@eventiva/contracts/telemetry-export';
 * const decodeIdentity = Schema.decodeUnknownSync(CorrelationIdentity);
 */
export const CorrelationIdentity = Schema.Struct({
    namespace: Schema.Redacted(Schema.NonEmptyString.pipe(Schema.maxLength(2048))),
    subject: Schema.Redacted(Schema.NonEmptyString.pipe(Schema.maxLength(512))),
    session: Schema.Redacted(Schema.NonEmptyString.pipe(Schema.maxLength(512))),
    expiresAt: Schema.Number.pipe(Schema.int(), Schema.between(1, Number.MAX_SAFE_INTEGER)),
}).annotations({ parseOptions: { onExcessProperty: 'error' } });
/**
 * Redacted server-verified identity tuple used to scope telemetry correlation consent.
 *
 * @since 0.0.1
 * @example
 * import type { CorrelationIdentity } from '@eventiva/contracts/telemetry-export';
 * const expiresAtOf = (identity: CorrelationIdentity) => identity.expiresAt;
 */
export type CorrelationIdentity = typeof CorrelationIdentity.Type;

/**
 * Composition-only persistent telemetry consent port; neither a client API nor a substitute for authenticated identity and release policy.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { TelemetryConsent } from '@eventiva/contracts/telemetry-export';
 * const lookup = Effect.flatMap(TelemetryConsent, (store) => store.get(binding, identity));
 */
export class TelemetryConsent extends Context.Tag('@eventiva/contracts/TelemetryConsent/v1')<
    TelemetryConsent,
    {
        /** Read the exact identity/session and complete release scope; absence and expired grants never authorize. */
        readonly get: (
            binding: TelemetryExportBinding,
            identity: CorrelationIdentity
        ) => Effect.Effect<{ readonly version: number; readonly expiresAt: number } | undefined, TelemetrySinkFailure>;
        /** Trusted consent management only: null creates, a matching version updates; zero expiry durably revokes. */
        readonly put: (
            binding: TelemetryExportBinding,
            identity: CorrelationIdentity,
            expiresAt: number,
            expectedVersion: number | null
        ) => Effect.Effect<void, TelemetrySinkFailure>;
    }
>() {}

/**
 * Trusted server-side pseudonym issuer port; excludes raw subjects, signing keys, and client-asserted consent.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { CorrelationIssuer } from '@eventiva/contracts/telemetry-export';
 * const issue = Effect.flatMap(CorrelationIssuer, (issuer) => issuer.issue(true));
 */
export class CorrelationIssuer extends Context.Tag('@eventiva/contracts/CorrelationIssuer/v1')<
    CorrelationIssuer,
    {
        /** Issue only for an explicitly opted-in request after current identity/consent/release checks. */
        readonly issue: (optIn: boolean) => Effect.Effect<TelemetryCorrelation, TelemetrySinkFailure>;
    }
>() {}

/**
 * Request-scoped correlation release gate binding presented pseudonyms to the current subject, session, and complete export binding.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { CorrelationAuthority } from '@eventiva/contracts/telemetry-export';
 * const check = Effect.flatMap(CorrelationAuthority, (auth) => auth.authorize(binding, correlation));
 */
export class CorrelationAuthority extends Context.Tag('@eventiva/contracts/CorrelationAuthority/v1')<
    CorrelationAuthority,
    {
        /** Recheck current consent, protection, epoch and complete binding immediately before release. */
        readonly authorize: (
            binding: TelemetryExportBinding,
            correlation: TelemetryCorrelation
        ) => Effect.Effect<void, TelemetrySinkFailure>;
    }
>() {}

/**
 * Fail-closed layer denying both `CorrelationIssuer` and `CorrelationAuthority` when no trusted issuer and consent store are composed.
 *
 * @since 0.0.1
 * @example
 * import { CorrelationDeny } from '@eventiva/contracts/telemetry-export';
 * const defaultLayer = CorrelationDeny;
 */
export const CorrelationDeny = Layer.merge(
    Layer.succeed(CorrelationIssuer, {
        /**
         * Refuse pseudonym issuance when no trusted issuer is composed so identity is never inferred from a client request.
         *
         * @returns A failing `TelemetrySinkFailure` with reason `unavailable`.
         */
        issue: () => new TelemetrySinkFailure({ reason: 'unavailable' }),
    }),
    Layer.succeed(CorrelationAuthority, {
        /**
         * Refuse correlated export when no live consent authority is composed so pseudonym possession never substitutes for a grant.
         *
         * @returns A failing `TelemetrySinkFailure` with reason `unavailable`.
         */
        authorize: () => new TelemetrySinkFailure({ reason: 'unavailable' }),
    })
);

/**
 * Explicit correlated telemetry transport port ensuring older providers cannot silently drop correlation or release-barrier parameters.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { CorrelationProvider } from '@eventiva/contracts/telemetry-export';
 * const send = Effect.flatMap(CorrelationProvider, (provider) => provider.write(binding, record, correlation, release));
 */
export class CorrelationProvider extends Context.Tag('@eventiva/contracts/CorrelationProvider/v1')<
    CorrelationProvider,
    {
        /** No queue/retry; invoke release after preparation, immediately before dispatch. Logs may explicitly fail unavailable. */
        readonly write: (
            binding: TelemetryExportBinding,
            record: TelemetryRecord,
            correlation: TelemetryCorrelation,
            release: Effect.Effect<void, TelemetrySinkFailure>
        ) => Effect.Effect<void, TelemetrySinkFailure>;
    }
>() {}
