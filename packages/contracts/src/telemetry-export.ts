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
 * The authenticated host provenance of one export pipeline: tenant, module identity and generation, data profile,
 * operation class, purpose and destination. The host supplies it; it is never derived from a record or plugin
 * assertion, and decoding rejects excess properties.
 *
 * @since 0.0.1
 * @example
 * const binding = yield* Schema.decode(TelemetryExportBinding)(hostBinding);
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
 * A decoded `TelemetryExportBinding`, passed to every authority and provider call so each sees the same release scope.
 *
 * @since 0.0.1
 * @example
 * const binding: TelemetryExportBinding = {
 *     tenantId,
 *     moduleId: 'example.logger',
 *     moduleVersion: '1.0.0',
 *     generation: 3,
 *     profile: 'baseline',
 *     operation: 'ordinary',
 *     purpose: 'diagnostics',
 *     destinationId: '99999999-9999-4999-8999-999999999999',
 * };
 */
export type TelemetryExportBinding = typeof TelemetryExportBinding.Type;

/**
 * The reviewed export catalog, mapping each exportable record code to static text. It is static reviewed source only:
 * input text and attributes never cross this boundary. It holds at most 128 codes and rejects excess properties.
 *
 * @since 0.0.1
 * @example
 * const policy = yield* Schema.decode(TelemetryExportPolicy)({ messages: { 'sample.completed': 'Completed.' } });
 */
export const TelemetryExportPolicy = Schema.Struct({
    messages: Schema.Record({ key: TelemetryRecord.fields.code, value: TelemetryRecord.fields.text }).pipe(
        Schema.filter(
            /**
             * Bound reviewed catalog size independently of application log volume.
             *
             * @param messages - The decoded code-to-text catalog.
             * @returns Whether the catalog lists at most 128 codes.
             */
            (messages) => Object.keys(messages).length <= 128
        )
    ),
}).annotations({ parseOptions: { onExcessProperty: 'error' } });
/**
 * A decoded `TelemetryExportPolicy`. The governed sink refuses records whose code it does not list and replaces the
 * text of the rest with the listed entry.
 *
 * @since 0.0.1
 * @example
 * const policy: TelemetryExportPolicy = { messages: { 'sample.completed': 'Completed.' } };
 */
export type TelemetryExportPolicy = typeof TelemetryExportPolicy.Type;

/**
 * The provider interaction an export grant covers: a `log` or `span` write, or a payload-free `flush` barrier. Every
 * provider interaction, including a flush, needs a fresh grant.
 *
 * @since 0.0.1
 * @example
 * const operation: TelemetryExportOperation = record.signal;
 */
export type TelemetryExportOperation = TelemetryRecord['signal'] | 'flush';

/**
 * The live export policy port. Implementations must check the current tenant, purpose and module-generation grant for
 * the complete binding on every call; registering a pipeline grants nothing.
 *
 * @since 0.0.1
 * @example
 * yield* (yield* TelemetryExportAuthority).authorize(binding, 'flush');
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
 * The default `TelemetryExportAuthority` layer, which refuses every write and flush. No remote release is permitted
 * until composition supplies an explicit live policy.
 *
 * @since 0.0.1
 * @example
 * const dependencies = Layer.merge(FlagsSafeDefaults, TelemetryExportDeny);
 */
export const TelemetryExportDeny = Layer.succeed(TelemetryExportAuthority, {
    /**
     * Missing release policy never permits diagnostic metadata to leave the host.
     *
     * @returns An Effect that always fails.
     * @fails {TelemetrySinkFailure} Always, with reason `unavailable`.
     */
    authorize: () => new TelemetrySinkFailure({ reason: 'unavailable' }),
});

/**
 * The trusted composition-only transport below the governed sink. It has no internal payload queue or retry, so a
 * flush or shutdown never releases records admitted under an old grant.
 *
 * @since 0.0.1
 * @example
 * yield* (yield* TelemetryExportProvider).write(binding, projected);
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
 * The length of one correlation epoch in milliseconds: one hour of UTC-aligned linkage, numbered as
 * `Math.floor(now / correlationEpochMs)`. Token expiry can shorten but never extend this interval.
 *
 * @since 0.0.1
 * @example
 * const epoch = Math.floor((yield* Clock.currentTimeMillis) / correlationEpochMs);
 */
export const correlationEpochMs = 3_600_000;

/**
 * A correlation token of 64-hex-character `session` and `person` pseudonyms, the hourly `epoch` they belong to and an
 * `expiresAt` in Unix milliseconds. It carries pseudonyms only: never a credential, raw identity, key locator or
 * arbitrary attribute channel. Decoding rejects excess properties.
 *
 * @since 0.0.1
 * @example
 * const token = yield* Schema.decode(TelemetryCorrelation)(input);
 */
export const TelemetryCorrelation = Schema.Struct({
    version: Schema.Literal(1),
    session: Schema.String.pipe(Schema.pattern(/^[0-9a-f]{64}$/)),
    person: Schema.String.pipe(Schema.pattern(/^[0-9a-f]{64}$/)),
    epoch: Schema.Number.pipe(Schema.int(), Schema.between(0, Number.MAX_SAFE_INTEGER)),
    expiresAt: Schema.Number.pipe(Schema.int(), Schema.between(1, Number.MAX_SAFE_INTEGER)),
}).annotations({ parseOptions: { onExcessProperty: 'error' } });
/**
 * A decoded `TelemetryCorrelation`. Decoding checks syntax only; holders still check that `epoch` is the current hour
 * and that `expiresAt` has not passed.
 *
 * @since 0.0.1
 * @example
 * const token: TelemetryCorrelation = yield* (yield* CorrelationIssuer).issue(true);
 */
export type TelemetryCorrelation = typeof TelemetryCorrelation.Type;

/**
 * The verified server identity a correlation derives from: the issuer `namespace`, `subject` and `session`, each
 * redacted and length-bounded, plus the live session deadline. It is verified server identity only; an OIDC adapter
 * supplies the exact issuer, subject and session. Decoding rejects excess properties.
 *
 * @since 0.0.1
 * @example
 * const principal = yield* Schema.decode(Schema.typeSchema(CorrelationIdentity))(identity);
 */
export const CorrelationIdentity = Schema.Struct({
    namespace: Schema.Redacted(Schema.NonEmptyString.pipe(Schema.maxLength(2048))),
    subject: Schema.Redacted(Schema.NonEmptyString.pipe(Schema.maxLength(512))),
    session: Schema.Redacted(Schema.NonEmptyString.pipe(Schema.maxLength(512))),
    expiresAt: Schema.Number.pipe(Schema.int(), Schema.between(1, Number.MAX_SAFE_INTEGER)),
}).annotations({ parseOptions: { onExcessProperty: 'error' } });
/**
 * A decoded `CorrelationIdentity`, whose redacted fields keep the issuer, subject and session out of logs.
 *
 * @since 0.0.1
 * @example
 * const identity: CorrelationIdentity = {
 *     namespace: Redacted.make(session.issuer),
 *     subject: Redacted.make(session.caller.subject),
 *     session: Redacted.make(session.caller.session),
 *     expiresAt: session.sessionExpiresAt,
 * };
 */
export type CorrelationIdentity = typeof CorrelationIdentity.Type;

/**
 * The composition-only persistent consent store. It is not a client API or a substitute for authenticated identity
 * or release policy.
 *
 * @since 0.0.1
 * @example
 * const consent = yield* (yield* TelemetryConsent).get(binding, identity);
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
 * The trusted issuer client. No raw subject, key or trust in request-carried consent is part of this port.
 *
 * @since 0.0.1
 * @example
 * const token = yield* (yield* CorrelationIssuer).issue(true);
 */
export class CorrelationIssuer extends Context.Tag('@eventiva/contracts/CorrelationIssuer/v1')<
    CorrelationIssuer,
    {
        /** Issue only for an explicitly opted-in request after current identity/consent/release checks. */
        readonly issue: (optIn: boolean) => Effect.Effect<TelemetryCorrelation, TelemetrySinkFailure>;
    }
>() {}

/**
 * The request-scoped correlation policy. Implementations must bind presented pseudonyms to the current subject,
 * session and exact release scope.
 *
 * @since 0.0.1
 * @example
 * yield* (yield* CorrelationAuthority).authorize(binding, token);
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
 * The default correlation layer, providing a `CorrelationIssuer` that never issues and a `CorrelationAuthority` that
 * never authorizes. Missing trusted issuer or consent composition never permits correlation.
 *
 * @since 0.0.1
 * @example
 * const session = yield* correlationSession.pipe(Effect.provide(CorrelationDeny));
 */
export const CorrelationDeny = Layer.merge(
    Layer.succeed(CorrelationIssuer, {
        /**
         * No fixture or production identity is inferred from a client request.
         *
         * @returns An Effect that always fails.
         * @fails {TelemetrySinkFailure} Always, with reason `unavailable`.
         */
        issue: () => new TelemetrySinkFailure({ reason: 'unavailable' }),
    }),
    Layer.succeed(CorrelationAuthority, {
        /**
         * Pseudonym syntax/possession cannot stand in for a current grant.
         *
         * @returns An Effect that always fails.
         * @fails {TelemetrySinkFailure} Always, with reason `unavailable`.
         */
        authorize: () => new TelemetrySinkFailure({ reason: 'unavailable' }),
    })
);

/**
 * The explicit correlated transport. It is a separate port so that old providers cannot silently ignore a new
 * optional correlation argument.
 *
 * @since 0.0.1
 * @example
 * yield* (yield* CorrelationProvider).write(binding, record, token, release);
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
