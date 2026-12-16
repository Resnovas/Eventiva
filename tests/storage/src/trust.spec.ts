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

/** Produce reproducible UUID-shaped fixture references without generating authority evidence. */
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
/** Configure a scoped PostgreSQL client for an already-validated disposable endpoint. */
const pg = (url: string) =>
    client.pipe(Layer.provide(Layer.setConfigProvider(ConfigProvider.fromMap(new Map([['DATABASE_URL', url]])))));
/** Rebuild the replay service against the same database to distinguish persistence from layer state. */
const replayFor = (sql: SqlClient.SqlClient) =>
    Layer.build(trustReplay.pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)))).pipe(
        Effect.map(
            /** Extract only the replay port from its scoped construction context. */ (context) =>
                Context.get(context, TrustReplay)
        )
    );
/** Allocate and migrate an isolated replay database whose lifetime belongs to the enclosing test scope. */
const fixture = (dialect: Dialect) =>
    Effect.gen(
        /**
         * Bind each replay port to fresh durable tables, never a production database.
         *
         * PostgreSQL cleanup belongs to the outer scope so its clients close before database removal.
         */ function* () {
            let connection;
            if (dialect === 'postgres') {
                const admin = Context.get(yield* Layer.build(pg(local)), SqlClient.SqlClient);
                const name = `trust_${randomUUID().replaceAll('-', '')}`;
                yield* admin`CREATE DATABASE ${admin(name)} TEMPLATE template0`;
                yield* Effect.addFinalizer(
                    /** Remove only the database allocated by this fixture after its clients close. */ () =>
                        admin`DROP DATABASE ${admin(name)}`.pipe(Effect.orDie)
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
 * Exact bounded fields and the private canary check cover both structural and serialized diagnostic leakage.
 */
const safe = (failure: TrustFailure, reason: TrustFailure['reason']) => {
    expect(failure).toEqual(new TrustFailure({ gate: 'replay', reason }));
    expect(failure).not.toHaveProperty('cause');
    expect(JSON.stringify(failure)).not.toContain('synthetic-private');
};

/**
 * Verify synthetic verifier composition remains metadata-only even after durable acceptance.
 *
 * @param dialect - The SQL dialect whose disposable migrated replay database the scenario runs against.
 * @returns The deferred test body passed to `it.scoped`.
 */
const composeSyntheticGates =
    (dialect: Dialect) =>
    /**
     * Build the four-gate preflight, replay and live-revocation scenario as a lazy Effect when `it.scoped` invokes it;
     * its replay database is released with the test scope.
     *
     * @returns The scoped scenario Effect; a fixture failure or failed assertion fails the test.
     */
    () =>
        Effect.gen(
            /**
             * Revoke live evidence after consumption so replay cannot bypass an earlier gate.
             *
             * Synthetic ports test orchestration, not actual authority or provider independence.
             */ function* () {
                const { sql, replay } = yield* fixture(dialect);
                let revoked = false;
                /** Model one revocable gate with a caller-supplied evidence reference, not real verification. */
                const verifier = (gate: TrustEvidence['gate'], reference: string): TrustVerifier => ({
                    /** Bind synthetic evidence to this request and explicit trusted time on every attempt. */
                    verify: (bound, trusted) =>
                        Effect.suspend(
                            /** Observe revocation when executed rather than when the verifier is constructed. */ () =>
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
                const gates = Layer.mergeAll(
                    Layer.succeed(IdentityGate, verifier('identity', id(201))),
                    Layer.succeed(ResourceGate, verifier('resource', id(202))),
                    Layer.succeed(WorkloadGate, verifier('workload', id(203))),
                    Layer.succeed(BrokerGate, verifier('broker', id(204))),
                    Layer.succeed(TrustReplay, replay)
                );
                /** Execute all synthetic gates and the durable replay check for the supplied metadata. */
                const preflight = (input: TrustRequest) => trustPreflight(input, policy).pipe(Effect.provide(gates));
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
        );

/**
 * Verify nonce uniqueness survives reconstruction and any attempted metadata rebinding.
 *
 * @param dialect - The SQL dialect whose disposable migrated replay database the scenario runs against.
 * @returns The deferred test body passed to `it.scoped`.
 */
const persistExactMetadata =
    (dialect: Dialect) =>
    /**
     * Build the retained-metadata and nonce-rebinding scenario as a lazy Effect when `it.scoped` invokes it; its replay
     * database is released with the test scope.
     *
     * @returns The scoped scenario Effect; a fixture failure or failed assertion fails the test.
     */
    () =>
        Effect.gen(
            /**
             * Compare retained evidence with the request before retrying alternate nonce bindings.
             *
             * Reconstructing only the service must not reset the database-owned consumption boundary.
             */ function* () {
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
        );

/**
 * Verify the nonce constraint arbitrates concurrent callers across service instances.
 *
 * @param dialect - The SQL dialect whose disposable migrated replay database the scenario runs against.
 * @returns The deferred test body passed to `it.scoped`.
 */
const admitOneConcurrentWinner =
    (dialect: Dialect) =>
    /**
     * Build the twelve-claim concurrent replay race as a lazy Effect when `it.scoped` invokes it; its replay database
     * is released with the test scope.
     *
     * @returns The scoped scenario Effect; a fixture failure or failed assertion fails the test.
     */
    () =>
        Effect.gen(
            /**
             * Race equivalent claims and verify exactly one retained evidence row.
             *
             * Alternating instances prevents a layer-local lock from being the sole arbiter.
             */ function* () {
                const { sql, replay } = yield* fixture(dialect);
                const other = yield* replayFor(sql);
                const results = yield* Effect.all(
                    Array.from(
                        { length: 12 },
                        /** Alternate identical requests across separately built replay ports. */ (_, index) =>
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
        );

/**
 * Verify nonce consumption cannot acknowledge a savepoint as an independent durable commit.
 *
 * @param dialect - The SQL dialect whose disposable migrated replay database the scenario runs against.
 * @returns The deferred test body passed to `it.scoped`.
 */
const rejectAmbientTransactions =
    (dialect: Dialect) =>
    /**
     * Build the same-client and foreign ambient-transaction rejection scenario as a lazy Effect when `it.scoped`
     * invokes it; its replay database is released with the test scope.
     *
     * @returns The scoped scenario Effect; a fixture failure or failed assertion fails the test.
     */
    () =>
        Effect.gen(
            /**
             * Exercise both ambient-client identities and observe that no acknowledgement escapes.
             *
             * Either ambient transaction could roll back after the replay port returns, so both must fail closed.
             */ function* () {
                const { sql, replay } = yield* fixture(dialect);
                const foreign = Context.get(yield* Layer.build(memory()), SqlClient.SqlClient);
                for (const owner of [sql, foreign]) {
                    let acknowledged = false;
                    const result = yield* Effect.either(
                        owner.withTransaction(
                            replay.consume(request, policy).pipe(
                                Effect.tap(
                                    /** Record only a successfully acknowledged consumption, never an attempted insert. */ () =>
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
        );

/**
 * Verify strict decoding is non-consuming and sanitized for request and trusted-policy inputs.
 *
 * @param dialect - The SQL dialect whose disposable migrated replay database the scenario runs against.
 * @returns The deferred test body passed to `it.scoped`.
 */
const rejectMalformedRequests =
    (dialect: Dialect) =>
    /**
     * Build the malformed request and policy decoding scenario as a lazy Effect when `it.scoped` invokes it; its replay
     * database is released with the test scope.
     *
     * @returns The scoped scenario Effect; a fixture failure or failed assertion fails the test.
     */
    () =>
        Effect.gen(
            /**
             * Reject malformed nested metadata before proving the original nonce remains usable.
             *
             * Successful consumption after all rejections detects validation paths that accidentally reserve a nonce.
             */ function* () {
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
        );

/**
 * Verify SQL failure cannot produce durable replay success or disclose driver details.
 *
 * @param dialect - The SQL dialect whose disposable migrated replay database the scenario runs against.
 * @returns The deferred test body passed to `it.scoped`.
 */
const rollBackWriteFailures =
    (dialect: Dialect) =>
    /**
     * Build the injected trigger-failure and missing-table scenario as a lazy Effect when `it.scoped` invokes it; its
     * replay database is released with the test scope.
     *
     * @returns The scoped scenario Effect; a fixture failure or failed assertion fails the test.
     */
    () =>
        Effect.gen(
            /**
             * Inject a disposable database failure, recover, then test a missing replay table.
             *
             * PostgreSQL's deferred trigger additionally exercises failure at commit, after an insert appears
             * successful.
             */ function* () {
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
        );

for (const dialect of ['postgres', 'sqlite'] as const)
    describe(
        `${dialect} standalone trust replay`,
        /** Apply the standalone nonce contract to both dialects without authorizing key release. */ () => {
            it.scoped(
                'composes four synthetic live gates with durable replay while every success still denies release',
                composeSyntheticGates(dialect)
            );

            it.scoped(
                'persists exact metadata and explicit time, survives layer reconstruction, and rejects all nonce rebinding',
                persistExactMetadata(dialect)
            );

            it.scoped(
                'concurrent public claims have exactly one winner and all losers are safe replay failures',
                admitOneConcurrentWinner(dialect)
            );

            it.scoped(
                'rejects same-client and foreign ambient transactions before acknowledging or inserting',
                rejectAmbientTransactions(dialect)
            );

            it.scoped(
                'strictly rejects malformed request and policy without leaking their payload or consuming a nonce',
                rejectMalformedRequests(dialect)
            );

            it.scoped(
                'database write failures roll back without a success receipt and outages stay sanitized',
                rollBackWriteFailures(dialect)
            );
        }
    );
