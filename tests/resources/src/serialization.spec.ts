/**
 * @file tests/resources/src/serialization.spec.ts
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

import { inspect } from 'node:util';
import { SqlClient } from '@effect/sql';
import { describe, expect, it } from '@effect/vitest';
import { Cause, Effect, Exit, Layer, Logger, LogLevel, Option, Redacted, Ref } from 'effect';
import { TelemetrySink, type TelemetryRecord } from '@eventiva/contracts/observability';
import { ResourceFailure, type ResourceScope } from '@eventiva/contracts/resource';
import { migrateResources, resourceProvider } from '@eventiva/integrations.sql/resource';
import { TelemetryControl, telemetryLayer } from '@eventiva/runtime/telemetry';
import { auth, base, bind, data, dialects, id, identity, policy, tenant, withDatabase } from './fixture.ts';

const canary = 'SERIALIZATION-VALUE-CANARY';
const messages = {
    'resource.fixture': 'Resource failure fixture.',
    'resource.get': 'Read resource.',
    'resource.query': 'Query resources.',
    'resource.create': 'Create resource.',
    'resource.update': 'Update resource.',
    'resource.history': 'Read resource history.',
    'resource.transaction': 'Resource transaction.',
};

for (const dialect of dialects)
    describe(
        `${dialect} resource failure serialization`,
        /** Register value-redaction proofs for induced storage failures per dialect. */ () => {
            it.effect(
                'keeps a canary record value out of every storage-failure exit, log and telemetry record while its redacted cause retains it',
                /**
                 * Verify corrupted rows, corrupted history and a dropped revision table fail as `storage` without disclosing the stored value.
                 *
                 * @returns The Effect that runs these assertions.
                 */
                () =>
                    withDatabase(
                        dialect,
                        auth(
                            Effect.gen(
                                /** Seed canary records, corrupt them through fixture SQL, then inspect every rendering of every failure. */ function* () {
                                    const resource = yield* base();
                                    yield* migrateResources(dialect, tenant, [resource], policy);
                                    const api = yield* bind(
                                        yield* resourceProvider(dialect, tenant, identity, [resource])
                                    );
                                    const sql = yield* SqlClient.SqlClient;
                                    for (const n of [1, 2, 3])
                                        yield* api.create(resource, id(n), { ...data, name: canary });
                                    const records = yield* Ref.make<ReadonlyArray<TelemetryRecord>>([]);
                                    const logs: Array<string> = [];
                                    const telemetry = telemetryLayer({ messages, attributes: {} }).pipe(
                                        Layer.provide(
                                            Layer.succeed(TelemetrySink, {
                                                /**
                                                 * Retain every emitted record, logs as well as spans, for the disclosure check.
                                                 *
                                                 * @param entry - One emitted telemetry record.
                                                 * @returns An Effect that appends the record to the capture list.
                                                 */
                                                write: (entry) =>
                                                    Ref.update(
                                                        records,
                                                        /**
                                                         * Append without altering previously captured evidence.
                                                         *
                                                         * @param all - The records captured so far.
                                                         * @returns A new list with the record appended.
                                                         */
                                                        (all) => [...all, entry]
                                                    ),
                                                flush: Effect.void,
                                            })
                                        )
                                    );
                                    const capture = Logger.make(
                                        /**
                                         * Render each log event the way a default logger would, including its cause.
                                         *
                                         * @param event - One log event.
                                         */
                                        (event) => {
                                            logs.push(
                                                inspect(
                                                    {
                                                        message: event.message,
                                                        annotations: event.annotations,
                                                        cause: event.cause,
                                                    },
                                                    { depth: 20 }
                                                )
                                            );
                                        }
                                    );
                                    const corruptHistory =
                                        dialect === 'postgres'
                                            ? sql`DROP TRIGGER resource_revision_immutable ON resource_revision`
                                            : sql`DROP TRIGGER resource_revision_immutable_update`;
                                    const cases: ReadonlyArray<
                                        readonly [
                                            string,
                                            Effect.Effect<void, ResourceFailure | Error, ResourceScope>,
                                            Effect.Effect<void, ResourceFailure, ResourceScope>,
                                            boolean,
                                        ]
                                    > = [
                                        [
                                            'get of a nested stored payload',
                                            sql`UPDATE resource_record SET payload = ${JSON.stringify({ name: canary, nested: { name: canary } })} WHERE id = ${id(2)}`.pipe(
                                                Effect.asVoid
                                            ),
                                            api.get(resource, id(2)).pipe(Effect.asVoid),
                                            true,
                                        ],
                                        [
                                            'query over a nested stored payload',
                                            Effect.void,
                                            api.query(resource, { limit: 10 }).pipe(Effect.asVoid),
                                            true,
                                        ],
                                        [
                                            'get of an out-of-range stored revision',
                                            sql`UPDATE resource_record SET revision = -1 WHERE id = ${id(1)}`.pipe(
                                                Effect.asVoid
                                            ),
                                            api.get(resource, id(1)).pipe(Effect.asVoid),
                                            false,
                                        ],
                                        [
                                            'history of a corrupted revision',
                                            corruptHistory.pipe(
                                                Effect.zipRight(
                                                    sql`UPDATE resource_revision SET payload = ${JSON.stringify({ name: canary, nested: [canary] })} WHERE id = ${id(3)}`
                                                ),
                                                Effect.asVoid
                                            ),
                                            api.history(resource, id(3)).pipe(Effect.asVoid),
                                            true,
                                        ],
                                        [
                                            'create without a revision table',
                                            sql`DROP TABLE resource_revision`.pipe(Effect.asVoid),
                                            api.create(resource, id(4), { ...data, name: canary }).pipe(Effect.asVoid),
                                            false,
                                        ],
                                        [
                                            'update without a revision table',
                                            sql`UPDATE resource_record SET revision = 1 WHERE id = ${id(1)}`.pipe(
                                                Effect.asVoid
                                            ),
                                            api
                                                .update(resource, id(1), 1, { name: `${canary}-patch` })
                                                .pipe(Effect.asVoid),
                                            false,
                                        ],
                                        [
                                            'transaction without a revision table',
                                            Effect.void,
                                            api
                                                .transaction(api.create(resource, id(5), { ...data, name: canary }))
                                                .pipe(Effect.asVoid),
                                            false,
                                        ],
                                    ];
                                    yield* Effect.gen(
                                        /** Induce each failure, check its exit renderings and redacted cause, then log the full cause. */ function* () {
                                            for (const [name, corrupt, operation, retainsValue] of cases) {
                                                yield* corrupt;
                                                const exit = yield* Effect.exit(operation);
                                                const failure = Exit.isFailure(exit)
                                                    ? Cause.failureOption(exit.cause)
                                                    : Option.none();
                                                expect(Option.isSome(failure), name).toBe(true);
                                                if (Exit.isFailure(exit) && Option.isSome(failure)) {
                                                    expect(failure.value, name).toBeInstanceOf(ResourceFailure);
                                                    expect(failure.value.reason, name).toBe('storage');
                                                    const hidden = failure.value.cause;
                                                    expect(hidden, name).toBeDefined();
                                                    if (hidden !== undefined) {
                                                        const revealed = inspect(Redacted.value(hidden), { depth: 20 });
                                                        expect(revealed.length, name).toBeGreaterThan(0);
                                                        if (retainsValue) expect(revealed, name).toContain(canary);
                                                    }
                                                    for (const text of [
                                                        JSON.stringify(exit),
                                                        inspect(exit, { depth: 20 }),
                                                        Cause.pretty(exit.cause),
                                                    ])
                                                        expect(text, name).not.toContain(canary);
                                                    yield* Effect.logError('resource.fixture', exit.cause);
                                                }
                                            }
                                            yield* (yield* TelemetryControl).flush;
                                        }
                                    ).pipe(
                                        Effect.provide(
                                            Layer.mergeAll(
                                                telemetry,
                                                Logger.replace(Logger.defaultLogger, capture),
                                                Logger.minimumLogLevel(LogLevel.All)
                                            )
                                        )
                                    );
                                    const emitted = yield* Ref.get(records);
                                    expect(
                                        logs.filter(
                                            /**
                                             * Keep the entries the fixture logged for each induced failure; product logs at any level are inspected too but have no fixed count.
                                             *
                                             * @param entry - One rendered log event.
                                             * @returns Whether it is a fixture failure entry.
                                             */
                                            (entry) => entry.includes('resource.fixture')
                                        )
                                    ).toHaveLength(cases.length);
                                    expect(logs.join('\n')).toContain('resource.fixture');
                                    expect(logs.join('\n')).toContain('ResourceFailure');
                                    expect(logs.join('\n')).not.toContain(canary);
                                    expect(
                                        emitted.filter(
                                            /**
                                             * Keep the failed log records the fixture emitted, proving logs reach the sink.
                                             *
                                             * @param entry - One captured telemetry record.
                                             * @returns Whether it is a failed fixture log record.
                                             */
                                            (entry) =>
                                                entry.signal === 'log' &&
                                                entry.code === 'resource.fixture' &&
                                                entry.outcome === 'failed'
                                        )
                                    ).toHaveLength(cases.length);
                                    expect(
                                        emitted.some(
                                            /**
                                             * Require a failed resource span so redaction cannot pass with tracing disabled.
                                             *
                                             * @param entry - One captured telemetry record.
                                             * @returns Whether it is a failed resource read span.
                                             */
                                            (entry) =>
                                                entry.signal === 'span' &&
                                                entry.code === 'resource.get' &&
                                                entry.outcome === 'failed'
                                        )
                                    ).toBe(true);
                                    expect(JSON.stringify(emitted)).not.toContain(canary);
                                    expect(inspect(emitted, { depth: 20 })).not.toContain(canary);
                                }
                            )
                        )
                    ),
                30000
            );
        }
    );
