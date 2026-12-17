/**
 * @file packages/runtime/src/telemetry-export.ts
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

import { Flags, type Flag } from '@eventiva/contracts/flags';
import { TelemetryRecord, TelemetrySink, TelemetrySinkFailure } from '@eventiva/contracts/observability';
import {
    TelemetryExportAuthority,
    TelemetryExportBinding,
    TelemetryExportPolicy,
    TelemetryExportProvider,
    type TelemetryExportOperation,
} from '@eventiva/contracts/telemetry-export';
import { ToolCallAttributes, toolCallSpan } from '@eventiva/contracts/telemetry';
import { type Context, Effect, Layer, Schema } from 'effect';

/** Optional remote export remains off even when existing local diagnostics are enabled. */
export const telemetryExportFlag: Flag = {
    key: 'telemetry.export.enabled',
    owner: 'platform',
    description: 'Allow explicitly authorized minimized diagnostic export.',
    safeDefault: false,
};

/**
 * Forward the four allow-listed GenAI attributes of agent tool-call spans through the governed export (owner decision,
 * 16 Dec 2026, EVE-371). It is on whenever `telemetry.export.enabled` admits export and can be turned off on its own;
 * with it off, tool-call spans leave with no attributes, like every other record.
 */
export const toolCallAttributesExportFlag: Flag = {
    key: 'telemetry.export.tool-call-attributes',
    owner: 'platform',
    description: 'Forward allow-listed agent tool-call metadata attributes with governed export.',
    safeDefault: true,
};

/** The only attributes a governed export forwards: a tool-call span's, decoded strictly, and nothing on failure. */
const decodeToolCallAttributes = Schema.decodeUnknownOption(ToolCallAttributes, { onExcessProperty: 'error' });

/**
 * Choose the attributes a projected record carries: none, except a tool-call span's allow-listed metadata while the
 * forwarding flag admits it.
 *
 * @param pipeline - The pipeline releasing the record.
 * @param record - The decoded, catalog-approved record.
 * @returns The strictly decoded tool-call attributes, or an empty record.
 */
const exportedAttributes = (pipeline: ExportPipeline, record: TelemetryRecord) =>
    Effect.gen(
        /** Evaluate the flag only for tool-call spans so other records never depend on it. */ function* () {
            if (record.signal !== 'span' || record.code !== toolCallSpan) return {};
            if (!(yield* pipeline.flags.evaluate(toolCallAttributesExportFlag)).value) return {};
            const decoded = decodeToolCallAttributes(record.attributes);
            return decoded._tag === 'Some' ? { ...decoded.value } : {};
        }
    );

/** One pipeline's admitted scope, reviewed catalog, live services and admission state. */
interface ExportPipeline {
    readonly trusted: TelemetryExportBinding;
    readonly catalog: TelemetryExportPolicy;
    readonly flags: Context.Tag.Service<typeof Flags>;
    readonly authority: Context.Tag.Service<typeof TelemetryExportAuthority>;
    readonly provider: Context.Tag.Service<typeof TelemetryExportProvider>;
    readonly scope: { closed: boolean };
}

/**
 * Recheck the host security floor and live grant at worker delivery, never at enqueue alone.
 *
 * @param pipeline - The pipeline releasing the operation.
 * @param operation - The export operation being released.
 * @returns Success only while the floor, flag and live grant all admit export.
 */
const authorizeExport = (pipeline: ExportPipeline, operation: TelemetryExportOperation) =>
    Effect.gen(
        /**
         * Enforce static classification before consulting the current flag and grant.
         *
         * A permissive injected authority cannot waive the host's protected-operation floor.
         * Adapters may retain or rewrite their view, never the private admitted scalar binding.
         */ function* () {
            const { trusted, scope } = pipeline;
            if (
                scope.closed ||
                trusted.operation !== 'ordinary' ||
                trusted.profile === 'restricted' ||
                trusted.profile === 'vault'
            )
                return yield* new TelemetrySinkFailure({ reason: 'unavailable' });
            const flag = yield* pipeline.flags.evaluate(telemetryExportFlag);
            if (!flag.value) return yield* new TelemetrySinkFailure({ reason: 'unavailable' });
            yield* pipeline.authority.authorize({ ...trusted }, operation);
            if (scope.closed) return yield* new TelemetrySinkFailure({ reason: 'unavailable' });
        }
    );

/**
 * Project a catalog-approved record only after matching its static host classification.
 *
 * @param pipeline - The pipeline writing the record.
 * @param input - The caller's diagnostic record.
 * @returns Success once the minimized projection reaches the provider.
 */
const writeExport = (pipeline: ExportPipeline, input: TelemetryRecord) =>
    Effect.gen(
        /**
         * Detach and minimize input before granting one current provider release.
         *
         * Decode produces a detached value; caller mutation cannot change an in-flight projection.
         */ function* () {
            const { trusted, catalog } = pipeline;
            const record = yield* Schema.decode(TelemetryRecord)(input, {
                onExcessProperty: 'error',
            }).pipe(
                Effect.mapError(
                    /** Never expose rejected diagnostic payloads in validation errors. */ () =>
                        new TelemetrySinkFailure({ reason: 'invalid-record' })
                )
            );
            if (record.profile !== trusted.profile || !Object.hasOwn(catalog.messages, record.code))
                return yield* new TelemetrySinkFailure({ reason: 'unavailable' });
            const projected: TelemetryRecord = {
                ...record,
                profile: trusted.profile,
                text: catalog.messages[record.code] ?? '',
                attributes: yield* exportedAttributes(pipeline, record),
            };
            yield* authorizeExport(pipeline, record.signal);
            yield* pipeline.provider.write({ ...trusted }, projected);
        }
    );

/**
 * One trusted tenant/classification binding per pipeline. Use separate pipelines
 * for other tenants or security scopes; this cannot classify a mixed global logger.
 * The existing telemetryLayer owns bounded collection, deadlines and draining.
 */
export const governedTelemetrySinkLayer = (
    binding: TelemetryExportBinding,
    policy: TelemetryExportPolicy
): Layer.Layer<TelemetrySink, TelemetrySinkFailure, Flags | TelemetryExportAuthority | TelemetryExportProvider> =>
    Layer.scoped(
        TelemetrySink,
        Effect.gen(
            /**
             * Capture one immutable security scope and its reviewed projection policy for this pipeline.
             *
             * Decode once at acquisition; records and later callers cannot choose another release scope.
             */ function* () {
                const trusted = yield* Schema.decode(TelemetryExportBinding)(binding).pipe(
                    Effect.mapError(
                        /** Do not retain invalid binding values or decoder diagnostics. */ () =>
                            new TelemetrySinkFailure({ reason: 'configuration' })
                    )
                );
                const catalog = yield* Schema.decode(TelemetryExportPolicy)(policy).pipe(
                    Effect.mapError(
                        /** Hide rejected catalog text at the configuration boundary. */ () =>
                            new TelemetrySinkFailure({ reason: 'configuration' })
                    )
                );
                const flags = yield* Flags;
                const authority = yield* TelemetryExportAuthority;
                const provider = yield* TelemetryExportProvider;
                const scope = { closed: false };
                yield* Effect.addFinalizer(
                    /** Revoke retained sink handles when the owning scope closes. */ () =>
                        Effect.sync(
                            /** Close admission without flushing records under a stale authority. */ () => {
                                scope.closed = true;
                            }
                        )
                );
                const pipeline: ExportPipeline = { trusted, catalog, flags, authority, provider, scope };
                return TelemetrySink.of({
                    /** Project a catalog-approved record only after matching its static host classification. */
                    write: (input) => writeExport(pipeline, input),
                    flush: Effect.gen(
                        /**
                         * Reauthorize the payload-free provider barrier instead of replaying queued metadata.
                         *
                         * Flush still reaches the retained provider, so a revoked export grant must stop even this
                         * payload-free call.
                         */ function* () {
                            yield* authorizeExport(pipeline, 'flush');
                            yield* provider.flush({ ...trusted });
                        }
                    ),
                });
            }
        )
    );
