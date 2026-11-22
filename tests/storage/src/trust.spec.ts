/**
 * @file tests/storage/src/trust.spec.ts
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

import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SqlClient } from '@effect/sql';
import { TenantId } from '@eventiva/contracts/ids';
import {
    BrokerGate,
    IdentityGate,
    ResourceGate,
    TrustFailure,
    TrustPolicy,
    TrustReplay,
    TrustRequest,
    WorkloadGate,
    type TrustEvidence,
    type TrustVerifier,
} from '@eventiva/contracts/trust';
import { load, migrate, type Dialect } from '@eventiva/integrations.sql/migrations';
import { client } from '@eventiva/integrations.sql/postgres';
import { memory } from '@eventiva/integrations.sql/sqlite';
import { trustReplay } from '@eventiva/integrations.sql/trust';
import { trustPreflight } from '@eventiva/runtime/trust';
import { describe, expect, it } from '@effect/vitest';
import { ConfigProvider, Context, Effect, Either, Layer, Schema } from 'effect';

/**
 * Produce reproducible UUID-shaped fixture references without generating authority evidence.
 *
 * @param n - Numeric fixture index encoded into the deterministic UUIDv7 suffix.
 * @returns Deterministic UUID-shaped reference string for the given fixture index.
 */
const id = (n: number) => `019b0000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const request = Schema.decodeUnknownSync(TrustRequest)({
    scope: {
        tenant: id(1),
        subject: id(2),
        audience: 'trust.test',
        resource: 'record',
        resourceId: id(3),
        purpose: 'read',
        profile: 'restricted',
        operation: 'metadata',
    },
    nonce: id(100),
    keys: {
        root: id(4),
        signingAuthority: id(5),
        encryptionAuthority: id(6),
        kek: id(7),
        kekVersion: 1,
        dek: id(8),
        dekVersion: 1,
    },
});
const policy = Schema.decodeUnknownSync(TrustPolicy)({
    now: 1234,
    freshAfter: { identity: 0, resource: 0, workload: 0, broker: 0 },
    minimumAssurance: 'A2',
});
const local = process.env['STORAGE_TEST_POSTGRES_URL'] ?? 'postgres://postgres@127.0.0.1:5432/eventiva_test';
const target = new URL(local);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) || target.pathname !== '/eventiva_test')
    throw new Error('Trust replay conformance requires disposable loopback eventiva_test');
/**
 * Configure a scoped PostgreSQL client for an already-validated disposable endpoint.
 *
 * @param url - Validated loopback PostgreSQL connection URL for this replay fixture.
 * @returns Layer providing a configured PostgreSQL SqlClient bound to the given endpoint.
 */
const pg = (url: string) =>
    client.pipe(Layer.provide(Layer.setConfigProvider(ConfigProvider.fromMap(new Map([['DATABASE_URL', url]])))));
/**
 * Rebuild the replay service against the same database to distinguish persistence from layer state.
 *
 * @param sql - Active SQL client connected to the migrated trust replay database.
 * @returns Scoped effect resolving a fresh TrustReplay service bound to the supplied client.
 */
const replayFor = (sql: SqlClient.SqlClient) =>
    Layer.build(trustReplay.pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)))).pipe(
        Effect.map(
            /**
             * Extract only the replay port from its scoped construction context.
             *
             * @param context - Service context produced by building the trustReplay layer.
             * @returns TrustReplay service instance extracted from the layer context.
             */
            (context) => Context.get(context, TrustReplay)
        )
    );
/**
 * Allocate and migrate an isolated replay database whose lifetime belongs to the enclosing test scope.
 *
 * @param dialect - SQL dialect to allocate and migrate for this replay conformance test.
 * @returns Scoped effect yielding the migrated SqlClient and its TrustReplay service.
 */
const fixture = (dialect: Dialect) =>
    Effect.gen(
        /** Bind each replay port to fresh durable tables, never a production database. */ function* () {
            // PostgreSQL cleanup belongs to the outer scope so its clients close before database removal.
            let connection;
            if (dialect === 'postgres') {
                const admin = Context.get(yield* Layer.build(pg(local)), SqlClient.SqlClient);
                const name = `trust_${randomUUID().replaceAll('-', '')}`;
                yield* admin`CREATE DATABASE ${admin(name)} TEMPLATE template0`;
                yield* Effect.addFinalizer(
                    /**
                     * Remove only the database allocated by this fixture after its clients close.
                     *
                     * @returns Effect dropping the fixture-owned PostgreSQL database or dying on error.
                     */
                    () => admin`DROP DATABASE ${admin(name)}`.pipe(Effect.orDie)
                );
                const url = new URL(local);
                url.pathname = `/${name}`;
                connection = yield* Layer.build(pg(url.toString()));
            } else connection = yield* Layer.build(memory());
            const sql = Context.get(connection, SqlClient.SqlClient);
            yield* migrate(
                dialect,
                yield* load(fileURLToPath(new URL(`../../../storage/migrations/${dialect}`, import.meta.url)))
            ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
            return { sql, replay: yield* replayFor(sql) };
        }
    );
/**
 * Require bounded replay failures with no underlying cause or private sentinel disclosure.
 *
 * @param failure - Observed TrustFailure returned from the replay boundary.
 * @param reason - Expected bounded failure reason for the replay gate.
 */
const safe = (failure: TrustFailure, reason: TrustFailure['reason']) => {
    // Exact bounded fields and the private canary check cover both structural and serialized diagnostic leakage.
    expect(failure).toEqual(new TrustFailure({ gate: 'replay', reason }));
    expect(failure).not.toHaveProperty('cause');
    expect(JSON.stringify(failure)).not.toContain('synthetic-private');
};

for (const dialect of ['postgres', 'sqlite'] as const)
    describe(`${dialect} standalone trust replay`, /** Apply the standalone nonce contract to both dialects without authorizing key release. */ () => {
        it.scoped(
            'composes four synthetic live gates with durable replay while every success still denies release',
            /**
             * Verify synthetic verifier composition remains metadata-only even after durable acceptance.
             *
             * @returns Scoped effect verifying gate composition, replay denial, and revocation enforcement.
             */
            () =>
                Effect.gen(
                    /** Revoke live evidence after consumption so replay cannot bypass an earlier gate. */ function* () {
                        const { sql, replay } = yield* fixture(dialect);
                        let revoked = false;
                        /**
                         * Model one revocable gate with a caller-supplied evidence reference, not real verification.
                         *
                         * @param gate - Trust gate identifier represented by this synthetic verifier.
                         * @param reference - Deterministic evidence reference emitted when the gate is active.
                         * @returns TrustVerifier honoring the live revocation toggle on each verification call.
                         */
                        const verifier = (gate: TrustEvidence['gate'], reference: string): TrustVerifier => ({
                            /**
                             * Bind synthetic evidence to this request and explicit trusted time on every attempt.
                             *
                             * @param bound - TrustRequest metadata being verified for this attempt.
                             * @param trusted - Explicit TrustPolicy supplying the trusted timestamp window.
                             * @returns Effect succeeding with synthetic TrustEvidence or failing with a revoked TrustFailure.
                             */
                            verify: (bound, trusted) =>
                                Effect.suspend(
                                    /**
                                     * Observe revocation when executed rather than when the verifier is constructed.
                                     *
                                     * @returns Effect resolving synthetic gate evidence or failing once revoked is true.
                                     */
                                    () =>
                                        revoked
                                            ? Effect.fail(new TrustFailure({ gate, reason: 'revoked' }))
                                            : Effect.succeed({
                                                  gate,
                                                  request: bound,
                                                  reference,
                                                  issuedAt: trusted.now,
                                                  expiresAt: trusted.now + 1,
                                                  revocationCheckedAt: trusted.now,
                                                  assurance: 'A2',
                                              })
                                ),
                        });
                        // Synthetic ports test orchestration, not actual authority or provider independence.
                        const gates = Layer.mergeAll(
                            Layer.succeed(IdentityGate, verifier('identity', id(201))),
                            Layer.succeed(ResourceGate, verifier('resource', id(202))),
                            Layer.succeed(WorkloadGate, verifier('workload', id(203))),
                            Layer.succeed(BrokerGate, verifier('broker', id(204))),
                            Layer.succeed(TrustReplay, replay)
                        );
                        /**
                         * Execute all synthetic gates and the durable replay check for the supplied metadata.
                         *
                         * @param input - TrustRequest evaluated against the synthetic gates and durable replay store.
                         * @returns Effect producing the metadata-only preflight decision or a TrustFailure.
                         */
                        const preflight = (input: TrustRequest) =>
                            trustPreflight(input, policy).pipe(Effect.provide(gates));
                        const accepted = yield* preflight(request);
                        expect(accepted).toMatchObject({ decision: 'metadata-preflight-only', release: 'denied' });
                        expect(accepted.audit.replay).toBe(
                            (yield* sql<{ audit: string }>`SELECT audit FROM trust_replay`)[0]?.audit
                        );
                        safe(yield* Effect.flip(preflight(request)), 'replay');
                        revoked = true;
                        expect(yield* Effect.flip(preflight(request))).toEqual(
                            new TrustFailure({ gate: 'identity', reason: 'revoked' })
                        );
                        expect(yield* Effect.flip(preflight({ ...request, nonce: id(205) }))).toEqual(
                            new TrustFailure({ gate: 'identity', reason: 'revoked' })
                        );
                        expect(yield* sql`SELECT nonce FROM trust_replay`).toHaveLength(1);
                    }
                )
        );

        it.scoped(
            'persists exact metadata and explicit time, survives layer reconstruction, and rejects all nonce rebinding',
            /**
             * Verify nonce uniqueness survives reconstruction and any attempted metadata rebinding.
             *
             * @returns Scoped effect checking persisted replay rows across rebuilt service layers.
             */
            () =>
                Effect.gen(
                    /** Compare retained evidence with the request before retrying alternate nonce bindings. */ function* () {
                        // Reconstructing only the service must not reset the database-owned consumption boundary.
                        const { sql, replay } = yield* fixture(dialect);
                        const audit = yield* replay.consume(request, policy);
                        expect(Schema.is(Schema.UUID)(audit)).toBe(true);
                        const [row] = yield* sql<{
                            nonce: string;
                            request: string;
                            consumed_at: number | string;
                            audit: string;
                        }>`SELECT * FROM trust_replay`;
                        expect(row).toBeDefined();
                        if (!row) return;
                        expect(JSON.parse(row.request)).toEqual(request);
                        expect(Number(row.consumed_at)).toBe(policy.now);
                        expect(row.audit).toBe(audit);
                        const rebuilt = yield* replayFor(sql);
                        for (const changed of [
                            request,
                            { ...request, scope: { ...request.scope, purpose: 'changed' } },
                            { ...request, scope: { ...request.scope, tenant: TenantId.make(id(9)) } },
                            { ...request, keys: { ...request.keys, dekVersion: 2 } },
                            { ...request, nonce: request.nonce.toUpperCase() },
                        ])
                            safe(yield* Effect.flip(rebuilt.consume(changed, policy)), 'replay');
                        const another = yield* rebuilt.consume({ ...request, nonce: id(101) }, policy);
                        expect(another).not.toBe(audit);
                        expect(yield* sql`SELECT * FROM trust_replay`).toHaveLength(2);
                    }
                )
        );

        it.scoped(
            'concurrent public claims have exactly one winner and all losers are safe replay failures',
            /**
             * Verify the nonce constraint arbitrates concurrent callers across service instances.
             *
             * @returns Scoped effect racing concurrent consume calls and asserting a single winner.
             */
            () =>
                Effect.gen(
                    /** Race equivalent claims and verify exactly one retained evidence row. */ function* () {
                        // Alternating instances prevents a layer-local lock from being the sole arbiter.
                        const { sql, replay } = yield* fixture(dialect);
                        const other = yield* replayFor(sql);
                        const results = yield* Effect.all(
                            Array.from(
                                { length: 12 },
                                /**
                                 * Alternate identical requests across separately built replay ports.
                                 *
                                 * @param _ - Unused sparse array element placeholder passed by Array.from.
                                 * @param index - Zero-based contender index selecting between the two replay instances.
                                 * @returns Effect resolving to Either with the consumption outcome for this contender.
                                 */
                                (_, index) =>
                                    (index % 2 === 0 ? replay : other).consume(request, policy).pipe(Effect.either)
                            ),
                            { concurrency: 'unbounded' }
                        );
                        expect(results.filter(Either.isRight)).toHaveLength(1);
                        const failures = results.filter(Either.isLeft);
                        expect(failures).toHaveLength(11);
                        for (const failed of failures) safe(failed.left, 'replay');
                        expect(yield* sql`SELECT * FROM trust_replay`).toHaveLength(1);
                    }
                )
        );

        it.scoped(
            'rejects same-client and foreign ambient transactions before acknowledging or inserting',
            /**
             * Verify nonce consumption cannot acknowledge a savepoint as an independent durable commit.
             *
             * @returns Scoped effect asserting ambient transactions fail closed before any insert or acknowledgement.
             */
            () =>
                Effect.gen(
                    /** Exercise both ambient-client identities and observe that no acknowledgement escapes. */ function* () {
                        // Either ambient transaction could roll back after the replay port returns, so both must fail closed.
                        const { sql, replay } = yield* fixture(dialect);
                        const foreign = Context.get(yield* Layer.build(memory()), SqlClient.SqlClient);
                        for (const owner of [sql, foreign]) {
                            let acknowledged = false;
                            const result = yield* Effect.either(
                                owner.withTransaction(
                                    replay.consume(request, policy).pipe(
                                        Effect.tap(
                                            /**
                                             * Record only a successfully acknowledged consumption, never an attempted insert.
                                             *
                                             * @returns Effect marking that consumption unexpectedly succeeded inside the transaction.
                                             */
                                            () =>
                                                Effect.sync(
                                                    /** Mark the forbidden early-success observation for this transaction attempt. */ () => {
                                                        acknowledged = true;
                                                    }
                                                )
                                        )
                                    )
                                )
                            );
                            expect(Either.isLeft(result)).toBe(true);
                            if (Either.isLeft(result)) {
                                expect(result.left).toBeInstanceOf(TrustFailure);
                                if (result.left instanceof TrustFailure) safe(result.left, 'unavailable');
                            }
                            expect(acknowledged).toBe(false);
                            expect(yield* sql`SELECT * FROM trust_replay`).toHaveLength(0);
                        }
                        yield* replay.consume(request, policy);
                    }
                )
        );

        it.scoped(
            'strictly rejects malformed request and policy without leaking their payload or consuming a nonce',
            /**
             * Verify strict decoding is non-consuming and sanitized for request and trusted-policy inputs.
             *
             * @returns Scoped effect verifying malformed inputs are rejected without consuming the nonce.
             */
            () =>
                Effect.gen(
                    /** Reject malformed nested metadata before proving the original nonce remains usable. */ function* () {
                        // Successful consumption after all rejections detects validation paths that accidentally reserve a nonce.
                        const { sql, replay } = yield* fixture(dialect);
                        const secret = 'synthetic-private-trust-sentinel';
                        const extraRequest = { ...request, secret };
                        const extraScope = { ...request, scope: { ...request.scope, secret } };
                        const extraKeys = { ...request, keys: { ...request.keys, secret } };
                        const extraPolicy = { ...policy, secret };
                        const extraTime = { ...policy, freshAfter: { ...policy.freshAfter, secret } };
                        for (const invalid of [
                            extraRequest,
                            extraScope,
                            extraKeys,
                            { ...request, nonce: secret },
                            { ...request, keys: { ...request.keys, dekVersion: 0 } },
                            {
                                ...request,
                                keys: { ...request.keys, encryptionAuthority: request.keys.signingAuthority },
                            },
                        ])
                            safe(yield* Effect.flip(replay.consume(invalid, policy)), 'invalid');
                        for (const invalid of [extraPolicy, extraTime, { ...policy, now: -1 }, { ...policy, now: NaN }])
                            safe(yield* Effect.flip(replay.consume(request, invalid)), 'invalid');
                        expect(yield* sql`SELECT * FROM trust_replay`).toHaveLength(0);
                        yield* replay.consume(request, policy);
                    }
                )
        );

        it.scoped(
            'database write failures roll back without a success receipt and outages stay sanitized',
            /**
             * Verify SQL failure cannot produce durable replay success or disclose driver details.
             *
             * @returns Scoped effect asserting trigger aborts and missing tables yield sanitized failures.
             */
            () =>
                Effect.gen(
                    /** Inject a disposable database failure, recover, then test a missing replay table. */ function* () {
                        // PostgreSQL's deferred trigger additionally exercises failure at commit, after an insert appears successful.
                        const { sql, replay } = yield* fixture(dialect);
                        if (dialect === 'postgres') {
                            yield* sql`CREATE FUNCTION reject_trust() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''synthetic-private-database''; END;'`;
                            yield* sql`CREATE CONSTRAINT TRIGGER reject_trust AFTER INSERT ON trust_replay DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_trust()`;
                        } else
                            yield* sql`CREATE TRIGGER reject_trust AFTER INSERT ON trust_replay BEGIN SELECT RAISE(ABORT, 'synthetic-private-database'); END`;
                        safe(yield* Effect.flip(replay.consume(request, policy)), 'unavailable');
                        expect(yield* sql`SELECT * FROM trust_replay`).toHaveLength(0);
                        if (dialect === 'postgres') yield* sql`DROP TRIGGER reject_trust ON trust_replay`;
                        else yield* sql`DROP TRIGGER reject_trust`;
                        yield* replay.consume(request, policy);
                        yield* sql`DROP TABLE trust_replay`;
                        safe(yield* Effect.flip(replay.consume({ ...request, nonce: id(102) }, policy)), 'unavailable');
                    }
                )
        );
    });
