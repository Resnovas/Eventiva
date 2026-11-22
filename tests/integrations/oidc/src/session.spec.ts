/**
 * @file tests/integrations/oidc/src/session.spec.ts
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

import { IdentityStore, type IdentityKind, type IdentityRecords } from '@eventiva/contracts/identity';
import { SessionId, SubjectId, TenantId } from '@eventiva/contracts/ids';
import { StorageFailure } from '@eventiva/contracts/storage';
import { closeOidcSession, openOidcSession } from '@eventiva/integrations.oidc/session';
import { type OidcAccessClaims, oidcSessionId } from '@eventiva/integrations.oidc/token';
import { describe, expect, it } from '@effect/vitest';
import { Effect, TestClock } from 'effect';

const issuer = 'https://issuer.test/realms/eventiva';
const human = SubjectId.make('019a95c0-0000-7000-8000-000000000101');
const agent = SubjectId.make('019a95c0-0000-7000-8000-000000000102');
const inactive = SubjectId.make('019a95c0-0000-7000-8000-000000000103');

/**
 * Build a minimal in-memory IdentityStore with create-only and compare-and-set semantics for session provisioning tests.
 *
 * @returns The in-memory IdentityStore service, backing record map, and lock-acquisition counter accessor.
 */
const memoryStore = () => {
    // Keep optimistic versions and external links private to each test so revocation cannot borrow prior fixture state.
    const rows = new Map<string, { version: number; value: unknown }>();
    const links = new Map<string, SubjectId>();
    let locks = 0;
    /**
     * Build the composite map key for an identity record.
     *
     * @param kind - Identity record namespace such as principal or session.
     * @param id - Record identifier within the given kind.
     * @returns Colon-delimited composite lookup key for the in-memory map.
     */
    const key = (kind: IdentityKind, id: string) => `${kind}:${id}`;
    const store: IdentityStore['Type'] = {
        tenant: TenantId.make('019a95c0-0000-7000-8000-000000000001'),
        lock: Effect.sync(
            /**
             * Increment the lock counter so tests can verify revocation serialization.
             *
             * @returns Undefined after recording the lock acquisition.
             */
            () => void locks++
        ),
        /**
         * Fetch the stored identity record and optimistic version for a key.
         *
         * @param kind - Identity record namespace to read from.
         * @param id - Record identifier within that namespace.
         * @returns Effect yielding the versioned record entry, or undefined when absent.
         */
        get: (kind, id) =>
            Effect.sync(
                /**
                 * Read the backing map entry directly without cloning, since tests never mutate returned records.
                 *
                 * @returns Stored versioned record for the composite key, or undefined when missing.
                 */
                () => rows.get(key(kind, id)) as { version: number; value: IdentityRecords[typeof kind] } | undefined
            ),
        /**
         * Persist an identity record using create-only semantics for null or compare-and-set on an existing version.
         *
         * @param kind - Identity record namespace to write into.
         * @param value - Record payload carrying the target identifier.
         * @param expectedVersion - Expected current version number, or null to require creation.
         * @returns Effect succeeding with void when written, or failing with StorageFailure on a version mismatch.
         */
        put: (kind, value, expectedVersion) =>
            Effect.suspend(
                /**
                 * Check the expected version against the backing map and apply optimistic concurrency like the SQL store.
                 *
                 * @returns Effect failing with StorageFailure on version conflict, or succeeding with void after storing the bumped entry.
                 */
                () => {
                    // Check before mutation so a stale version cannot overwrite the inactive session under test.
                    const current = rows.get(key(kind, value.id));
                    if ((current?.version ?? null) !== expectedVersion)
                        return Effect.fail(
                            new StorageFailure({ operation: 'identity', reason: 'identity-version-conflict' })
                        );
                    rows.set(key(kind, value.id), { version: (current?.version ?? -1) + 1, value });
                    return Effect.void;
                }
            ),
        /**
         * Return an empty team membership list for this minimal session fixture.
         *
         * @returns Effect succeeding with an empty array of teams.
         */
        teams: () => Effect.succeed([]),
        /**
         * Bind an external OIDC issuer and subject pair to an internal subject identifier.
         *
         * @param external - External identity containing the OIDC issuer URL and provider subject.
         * @param subject - Internal Eventiva subject identifier to associate with the external identity.
         * @returns Effect succeeding with void once the external link is recorded.
         */
        link: (external, subject) =>
            Effect.sync(
                /**
                 * Write the null-separated issuer and subject mapping into the link table.
                 *
                 * @returns Undefined after storing the external-to-internal subject binding.
                 */
                () => void links.set(`${external.issuer}\u0000${external.subject}`, subject)
            ),
        /**
         * Resolve an exact external issuer and subject pair to its linked internal subject.
         *
         * @param external - External identity containing the OIDC issuer URL and provider subject.
         * @returns Effect yielding the linked internal subject identifier, or undefined when unlinked.
         */
        lookup: (external) =>
            Effect.sync(
                /**
                 * Look up the null-separated issuer and subject key in the link map.
                 *
                 * @returns Linked internal subject identifier, or undefined when no link exists.
                 */
                () => links.get(`${external.issuer}\u0000${external.subject}`)
            ),
        /**
         * Return an empty audit trail for this minimal session fixture.
         *
         * @returns Effect succeeding with an empty array of audit receipts.
         */
        audit: () => Effect.succeed([]),
    };
    return {
        store,
        rows,
        /**
         * Report how many times the store lock has been acquired.
         *
         * @returns Total count of lock acquisitions observed by this store instance.
         */
        locks: () => locks,
    };
};

/**
 * Build normalized OIDC access-token claims as the verifier would return them for one provider session.
 *
 * @param subject - Provider subject identifier to embed in the claims.
 * @param sid - Provider session identifier used to derive the deterministic Eventiva session ID.
 * @returns Complete OidcAccessClaims payload bound to the test issuer and client.
 */
const claimsFor = (subject: string, sid = 'sid-1'): OidcAccessClaims => ({
    issuer,
    subject,
    audiences: ['eventiva-api'],
    scopes: ['eventiva.invoke'],
    session: oidcSessionId(issuer, sid),
    clientId: 'eventiva-web',
    expiresAt: 5000,
    notBefore: 500,
});

/** Seed one human, one agent and one inactive principal, each linked under the issuer. */
const seeded = Effect.gen(
    /** Build the store and its principals at a fixed clock. */ function* () {
        // Equal external-link setup isolates principal kind/activity as the reason provisioning accepts or refuses.
        yield* TestClock.setTime(1000);
        const memory = memoryStore();
        for (const [id, kind, active] of [
            [human, 'human', true],
            [agent, 'first-party-agent', true],
            [inactive, 'human', false],
        ] as const) {
            yield* memory.store.put('principal', { id, kind, active }, null);
            yield* memory.store.link({ issuer, subject: `ext-${id}` }, id);
        }
        return memory;
    }
);

describe('OIDC session provisioning', /** Trusted open/close of Eventiva sessions for provider sessions. */ () => {
    it.effect(
        'opens a session only for a linked, active human and is idempotent for the same subject',
        /**
         * Verify that opening a session succeeds for a linked active human and repeats idempotently.
         *
         * @returns Effect exercising first-time session creation and idempotent repeat open.
         */
        () =>
            Effect.gen(
                /** The created row carries the server-chosen expiry, not the token's. */ function* () {
                    // Repeat the same request without advancing revision to distinguish idempotent open from a refresh write.
                    const { store, rows, locks } = yield* seeded;
                    const claims = claimsFor(`ext-${human}`);
                    /**
                     * Provide this test's in-memory IdentityStore to a session provisioning effect.
                     *
                     * @param effect - Session provisioning effect requiring an IdentityStore service.
                     * @returns Effect with its IdentityStore dependency satisfied by the test store.
                     */
                    const run = <A, E>(effect: Effect.Effect<A, E, IdentityStore>) =>
                        Effect.provideService(effect, IdentityStore, store);
                    expect(yield* run(openOidcSession(claims, 90000))).toBe(claims.session);
                    expect(rows.get(`session:${claims.session}`)).toEqual({
                        version: 0,
                        value: { id: claims.session, subject: human, expiresAt: 90000, active: true, delegation: null },
                    });
                    expect(yield* run(openOidcSession(claims, 90000))).toBe(claims.session);
                    expect(rows.get(`session:${claims.session}`)?.version).toBe(0);
                    expect(locks()).toBe(2);
                }
            )
    );

    it.effect(
        'refuses unlinked, inactive, non-human, expired and conflicting sessions',
        /**
         * Verify that every invalid session open attempt fails with the expected refusal reason and persists no row.
         *
         * @returns Effect exercising all refusal conditions and checking that no session rows are stored.
         */
        () =>
            Effect.gen(
                /** Map each case to its closed refusal reason. */ function* () {
                    const { store, rows } = yield* seeded;
                    /**
                     * Attempt to open an OIDC session and extract the refusal reason or error tag from the failure.
                     *
                     * @param claims - Normalized OIDC access claims for the session open attempt.
                     * @param expiresAt - Server-chosen session expiration timestamp in epoch milliseconds.
                     * @returns Effect yielding the refusal reason when OidcSessionRefused occurs, or the raw error tag otherwise.
                     */
                    const reason = (claims: OidcAccessClaims, expiresAt = 90000) =>
                        openOidcSession(claims, expiresAt).pipe(
                            Effect.provideService(IdentityStore, store),
                            Effect.flip,
                            Effect.map(
                                /**
                                 * Project a failed open attempt down to its closed refusal reason or error tag.
                                 *
                                 * @param error - Typed failure returned by openOidcSession.
                                 * @returns Refusal reason string for OidcSessionRefused errors, or the error tag for other failures.
                                 */
                                (error) => (error._tag === 'OidcSessionRefused' ? error.reason : error._tag)
                            )
                        );
                    expect(yield* reason(claimsFor('never-linked'))).toBe('unlinked');
                    expect(yield* reason(claimsFor(`ext-${inactive}`))).toBe('inactive-principal');
                    expect(yield* reason(claimsFor(`ext-${agent}`))).toBe('not-human');
                    expect(yield* reason(claimsFor(`ext-${human}`), 1000)).toBe('expired');
                    expect(yield* reason({ ...claimsFor(`ext-${human}`), expiresAt: 1000 })).toBe('expired');
                    expect(
                        [...rows.keys()].filter(
                            /**
                             * Keep only composite keys belonging to persisted session rows.
                             *
                             * @param k - Composite record key from the in-memory store map.
                             * @returns True when the key refers to a session record.
                             */
                            (k) => k.startsWith('session:')
                        )
                    ).toEqual([]);
                    // A provider session already bound to another subject, or closed, is never reused.
                    const taken = claimsFor(`ext-${human}`, 'sid-taken');
                    yield* store.put(
                        'session',
                        { id: taken.session, subject: agent, expiresAt: 90000, active: true, delegation: null },
                        null
                    );
                    expect(yield* reason(taken)).toBe('conflict');
                }
            )
    );

    it.effect(
        'closes a session with compare-and-set and never reopens it',
        /**
         * Verify that closing a session uses compare-and-set and permanently prevents reopening that provider session.
         *
         * @returns Effect exercising session close idempotency, unknown close no-op, and reopen conflict.
         */
        () =>
            Effect.gen(
                /** Close twice and close an unknown session; then a reopen attempt conflicts. */ function* () {
                    // Keep the same provider session identifier through revocation; opening a fresh identifier would miss resurrection.
                    const { store, rows } = yield* seeded;
                    const claims = claimsFor(`ext-${human}`);
                    /**
                     * Provide this test's in-memory IdentityStore to a session open or close effect.
                     *
                     * @param effect - Session lifecycle effect requiring an IdentityStore service.
                     * @returns Effect with its IdentityStore dependency satisfied by the test store.
                     */
                    const run = <A, E>(effect: Effect.Effect<A, E, IdentityStore>) =>
                        Effect.provideService(effect, IdentityStore, store);
                    yield* run(openOidcSession(claims, 90000));
                    yield* run(closeOidcSession(claims.session));
                    expect(rows.get(`session:${claims.session}`)).toMatchObject({
                        version: 1,
                        value: { active: false },
                    });
                    yield* run(closeOidcSession(claims.session));
                    yield* run(closeOidcSession(SessionId.make('019a95c0-0000-7000-8000-0000000009ff')));
                    expect(rows.get(`session:${claims.session}`)?.version).toBe(1);
                    const reopened = yield* Effect.flip(run(openOidcSession(claims, 90000)));
                    expect(reopened).toMatchObject({ _tag: 'OidcSessionRefused', reason: 'conflict' });
                }
            )
    );

    it.effect(
        'records bounded rolling policy once and refuses invalid settings, overflow and an expired existing sign-in',
        /**
         * Verify that rolling session settings persist initial anchors once and refuse invalid bounds, overflow, and expired rows.
         *
         * @returns Effect exercising rolling policy validation, anchor stability on repeat open, expiry refusal, and timestamp overflow.
         */
        () =>
            Effect.gen(
                /** Keep legacy numeric issuance covered above and exercise only the new trusted settings overload here. */
                function* () {
                    // A repeat uses the same row and later clock; recreating a fixture would conceal a refresh-induced anchor reset.
                    const { store, rows } = yield* seeded;
                    const claims = { ...claimsFor(`ext-${human}`), expiresAt: 100_000_000 };
                    const settings = { idleMs: 3_600_000, absoluteMs: 28_800_000 };
                    /**
                     * Route a provisioning effect through this test's shared store so repeat calls observe existing rows.
                     *
                     * @param effect - Session provisioning effect requiring an IdentityStore service.
                     * @returns Effect with its IdentityStore dependency satisfied by the shared test store.
                     */
                    const run = <A, E>(effect: Effect.Effect<A, E, IdentityStore>) =>
                        Effect.provideService(effect, IdentityStore, store);
                    for (const invalid of [
                        { ...settings, idleMs: 3_600_001 },
                        { ...settings, idleMs: 299_999 },
                        { ...settings, absoluteMs: 28_800_001 },
                        { idleMs: 600_000, absoluteMs: 300_000 },
                    ])
                        expect(yield* Effect.flip(run(openOidcSession(claims, invalid)))).toMatchObject({
                            reason: 'conflict',
                        });
                    yield* run(openOidcSession(claims, settings));
                    const original = rows.get(`session:${claims.session}`);
                    expect(original).toMatchObject({
                        version: 0,
                        value: {
                            expiresAt: 3_601_000,
                            activity: {
                                issuedAt: 1000,
                                lastRealActivityAt: 1000,
                                absoluteExpiresAt: 28_801_000,
                                idleMs: 3_600_000,
                                issuer,
                                clientId: 'eventiva-web',
                            },
                        },
                    });
                    yield* TestClock.setTime(1001);
                    yield* run(openOidcSession(claims, settings));
                    expect(rows.get(`session:${claims.session}`)).toEqual(original);
                    yield* TestClock.setTime(3_601_000);
                    expect(yield* Effect.flip(run(openOidcSession(claims, settings)))).toMatchObject({
                        reason: 'conflict',
                    });
                    yield* TestClock.setTime(253402300799999);
                    expect(
                        yield* Effect.flip(
                            run(
                                openOidcSession(
                                    {
                                        ...claims,
                                        expiresAt: 253402300800000,
                                        session: claimsFor(`ext-${human}`, 'overflow').session,
                                    },
                                    settings
                                )
                            )
                        )
                    ).toMatchObject({ reason: 'conflict' });
                }
            )
    );
});
