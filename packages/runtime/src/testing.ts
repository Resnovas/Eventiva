/**
 * @file packages/runtime/src/testing.ts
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

import { Authorizer, type CallerIdentity } from '@eventiva/contracts/caller';
import { Forbidden } from '@eventiva/contracts/errors';
import { Json, JsonValue } from '@eventiva/contracts/storage';
import { Context, Effect, FiberRef, Layer, Ref, Schema } from 'effect';
import {
    type Approval,
    Approvals,
    Audit,
    AuditUnavailable,
    type Committed,
    ExecutionPolicy,
    type ExecutionRequirements,
    IdentityResolver,
    InputDigest,
    Integrity,
    InvocationDenied,
    type Receipt,
    canonicalJson,
} from './invocation.ts';

/**
 * TEST ONLY. This ledger is volatile and MUST NOT be used as a storage adapter.
 *
 * @since 0.0.1
 * @example
 * const current: TestOnlyLedgerState = yield* Ref.get(harness.state);
 */
export interface TestOnlyLedgerState {
    readonly domain: ReadonlyArray<JsonValue>;
    readonly history: ReadonlyArray<JsonValue>;
    readonly outbox: ReadonlyArray<JsonValue>;
    readonly receipts: ReadonlyArray<Receipt>;
    readonly dedup: ReadonlyMap<string, Committed & { readonly inputHash: string }>;
    readonly spool: ReadonlyArray<Receipt>;
}

/** Staged volatile ledger buckets committed atomically inside a test transaction. */
type Staged = Pick<TestOnlyLedgerState, 'domain' | 'history' | 'outbox'>;

/**
 * Handler writes participate in the test transaction through a fiber-local staging area.
 *
 * @since 0.0.1
 * @example
 * const ledger = yield* TestOnlyLedger;
 */
export class TestOnlyLedger extends Context.Tag('@eventiva/runtime/TestOnlyLedger')<
    TestOnlyLedger,
    {
        /** Append JSON-compatible test data to the current fiber's staged transaction; writes outside it are defects. */ readonly stage: <
            Value,
        >(
            part: keyof Staged,
            value: Value
        ) => Effect.Effect<void>;
    }
>() {}

/**
 * Not a cryptographic digest. Injective canonical text is useful ONLY in deterministic tests.
 *
 * @since 0.0.1
 * @param canonical - Canonical serialized payload input formatted into a synthetic test marker.
 * @returns Prefixed deterministic non-cryptographic digest string.
 * @example
 * const hash = testOnlyDigest('{"a":1}');
 */
export const testOnlyDigest = (canonical: string): string => `TEST-ONLY:${canonical}`;

/**
 * TEST ONLY. All state, receipts and spool entries disappear on process exit.
 * The returned TestOnly layer is explicitly not a durable platform implementation.
 * Refs are intentionally exposed for revocation, outage and live-policy tests.
 *
 * @since 0.0.1
 * @param initialIdentity - Initial caller identity seeded into the volatile identity Ref.
 * @returns Effect resolving to the TestOnly layer and controllable inspection/fault Refs.
 * @example
 * const harness = yield* makeTestOnlyHarness(caller);
 */
export const makeTestOnlyHarness = (initialIdentity: CallerIdentity) =>
    Effect.gen(
        /** Build an isolated volatile authority/audit/integrity fixture with externally controllable revocation and outage state. */ function* () {
            const identity = yield* Ref.make<CallerIdentity>(initialIdentity);
            const identityActive = yield* Ref.make(true);
            const authorization = yield* Ref.make({ invoke: true, input: true });
            const resolved = yield* Ref.make<ReadonlyArray<CallerIdentity>>([]);
            const approvals = yield* Ref.make<ReadonlyMap<string, Approval>>(new Map());
            const policy = yield* Ref.make<ExecutionRequirements>({
                approval: 'none',
                routinePreauthorized: false,
                stepUp: false,
                bounds: {},
                currentVersion: '1',
                currentState: 'open',
                dependenciesReady: true,
                capacityAvailable: true,
            });
            const auditOnline = yield* Ref.make(true);
            const spoolCapacity = yield* Ref.make(2);
            // A deterministic pause at the adapter boundary, after host preflight and before lock-protected lookup/run.
            const beforeIntegrity = yield* Ref.make<Effect.Effect<void>>(Effect.void);
            const state = yield* Ref.make<TestOnlyLedgerState>({
                domain: [],
                history: [],
                outbox: [],
                receipts: [],
                dedup: new Map(),
                spool: [],
            });
            const transaction = yield* FiberRef.make<Ref.Ref<Staged> | undefined>(undefined);
            // Global serialization is stricter than per-key serialization, but models identical-key races correctly.
            const lock = yield* Effect.makeSemaphore(1);
            /**
             * Model durable-audit readiness using the test's explicit outage switch, not actual persistence.
             *
             * @param action - Requested action name attributed when simulated audit is offline.
             * @returns Effect succeeding when online or failing with AuditUnavailable.
             */
            const ready = (action: string) =>
                Ref.get(auditOnline).pipe(
                    Effect.flatMap(
                        /**
                         * Deny readiness during simulated audit outage before the protected handler runs.
                         *
                         * @param online - Boolean reflecting whether simulated durable audit is enabled.
                         * @returns Effect succeeding immediately or failing with AuditUnavailable.
                         */ (online) => (online ? Effect.void : Effect.fail(new AuditUnavailable({ action })))
                    )
                );
            /**
             * Model deduplicated receipt recording with an explicitly allowed capacity-bounded volatile spool.
             *
             * @param receipt - Invocation audit receipt persisted or spooled in volatile state.
             * @param allowSpool - Whether volatile spool fallback is allowed during simulated outages.
             * @returns Effect resolving to `'durable'` or `'spooled'`, or failing closed.
             */
            const record = (receipt: Receipt, allowSpool: boolean) =>
                Effect.gen(
                    /** Snapshot simulated readiness/capacity and atomically choose receipt storage, spool or rejection. */ function* () {
                        // This is a deterministic conformance model, not process-crash durability or a production audit fallback.
                        const online = yield* Ref.get(auditOnline);
                        const capacity = yield* Ref.get(spoolCapacity);
                        return yield* Ref.modify(
                            state,
                            /**
                             * Deduplicate by receipt id before applying outage/capacity rules, leaving state unchanged on failure.
                             *
                             * @param current - Current volatile test ledger state snapshot.
                             * @returns Tuple pairing the outcome Effect with the next ledger state.
                             */ (
                                current
                            ): readonly [
                                Effect.Effect<'durable' | 'spooled', AuditUnavailable>,
                                TestOnlyLedgerState,
                            ] => {
                                // Identical retries retain their original storage class; they do not consume spool capacity twice.
                                if (
                                    current.receipts.some(
                                        /**
                                         * Recognize an already recorded invocation id without appending duplicate evidence.
                                         *
                                         * @param entry - Existing stored durable receipt record.
                                         * @returns True when the stored receipt matches the incoming ID.
                                         */ (entry) => entry.id === receipt.id
                                    )
                                )
                                    return [Effect.succeed('durable'), current];
                                if (
                                    current.spool.some(
                                        /**
                                         * Recognize a previously spooled receipt even while the simulated sink remains unavailable.
                                         *
                                         * @param entry - Existing spooled receipt record.
                                         * @returns True when the spooled receipt matches the incoming ID.
                                         */ (entry) => entry.id === receipt.id
                                    )
                                )
                                    return [Effect.succeed('spooled'), current];
                                if (online)
                                    return [
                                        Effect.succeed('durable'),
                                        { ...current, receipts: [...current.receipts, receipt] },
                                    ];
                                if (allowSpool && current.spool.length < capacity)
                                    return [
                                        Effect.succeed('spooled'),
                                        { ...current, spool: [...current.spool, receipt] },
                                    ];
                                return [Effect.fail(new AuditUnavailable({ action: receipt.action })), current];
                            }
                        ).pipe(Effect.flatten);
                    }
                );
            const ledger = TestOnlyLedger.of({
                /**
                 * Stage a canonical JSON value in the current test transaction without publishing it to shared ledger state.
                 *
                 * @param part - Target ledger bucket (`'domain'`, `'history'`, or `'outbox'`).
                 * @param value - Value canonicalized as JSON before entering fiber-local staging.
                 * @returns Effect appending the canonical JSON entry to the current transaction bucket.
                 */
                stage: (part, value) =>
                    Effect.gen(
                        /** Reject writes outside Integrity execution and isolate successful writes until the atomic test commit point. */ function* () {
                            // Fiber-local staging disappears on failed execution, so failed mutations cannot leak domain/history/outbox writes.
                            const staged = yield* FiberRef.get(transaction);
                            if (staged === undefined)
                                return yield* Effect.dieMessage('TestOnlyLedger write outside Integrity transaction');
                            const decoded = yield* canonicalJson(value).pipe(
                                Effect.flatMap(Schema.decode(Json)),
                                Effect.orDie
                            );
                            yield* Ref.update(
                                staged,
                                /**
                                 * Append only to this transaction's selected ledger partition.
                                 *
                                 * @param current - Current fiber-local staged ledger partition arrays.
                                 * @returns Updated staged partition record containing the newly appended entry.
                                 */ (current) => ({
                                    ...current,
                                    [part]: [...current[part], decoded],
                                })
                            );
                        }
                    ),
            });
            const integrity = Integrity.of({
                /**
                 * Serialize test mutations, reject changed-input retries and atomically publish staged writes with receipt/dedup evidence.
                 *
                 * @param request - Integrity request specifying dedup key, input hash and action context.
                 * @param execute - Transactional effect producing handler output and receipt evidence.
                 * @returns Effect resolving to newly committed or replayed Committed envelope.
                 */
                commit: (request, execute) =>
                    lock.withPermits(1)(
                        Effect.gen(
                            /** Resolve retries under the test lock or run a new mutation in private fiber-local staging. */ function* () {
                                yield* Ref.get(beforeIntegrity).pipe(Effect.flatten);
                                const existing = (yield* Ref.get(state)).dedup.get(request.key);
                                if (existing !== undefined) {
                                    if (existing.inputHash !== request.inputHash)
                                        return yield* new InvocationDenied({
                                            action: request.action,
                                            reason: 'idempotency-conflict',
                                        });
                                    return { ...existing, replayed: true };
                                }
                                const staged = yield* Ref.make<Staged>({ domain: [], history: [], outbox: [] });
                                const completed = yield* execute.pipe(Effect.locally(transaction, staged));
                                const output = yield* canonicalJson(completed.output).pipe(
                                    Effect.flatMap(Schema.decode(Json)),
                                    Effect.mapError(
                                        /**
                                         * Refuse test commit output that cannot cross the same canonical JSON boundary as durable output.
                                         *
                                         * @returns AuditUnavailable failure rejecting non-JSON test output.
                                         */ () => new AuditUnavailable({ action: request.action })
                                    )
                                );
                                yield* ready(request.action);
                                const writes = yield* Ref.get(staged);
                                const saved = { ...completed, output, inputHash: request.inputHash, replayed: false };
                                // One Ref update is the test commit point: nothing staged becomes visible before it.
                                yield* Ref.update(
                                    state,
                                    /**
                                     * Publish all staged partitions and success evidence together, preserving concurrent unrelated ledger entries.
                                     *
                                     * @param current - Current volatile test ledger state snapshot.
                                     * @returns Next ledger state incorporating staged writes, receipt and dedup entry.
                                     */ (current) => ({
                                        ...current,
                                        domain: [...current.domain, ...writes.domain],
                                        history: [...current.history, ...writes.history],
                                        outbox: [...current.outbox, ...writes.outbox],
                                        receipts: [...current.receipts, completed.receipt],
                                        dedup: new Map([...current.dedup, [request.key, saved]]),
                                    })
                                );
                                return saved;
                            }
                        )
                    ),
            });
            /**
             * Resolve the volatile map afresh for both lookup and accepting use; this fixture is not durable consent storage.
             *
             * @param id - Opaque approval token identifier resolved in volatile state.
             * @returns Effect resolving to the stored Approval record or failing with approval-revoked.
             */
            const testApproval: Approvals['Type']['get'] = (id) =>
                Ref.get(approvals).pipe(
                    Effect.flatMap(
                        /**
                         * Removing evidence models revocation rather than preserving an earlier successful observation.
                         *
                         * @param all - Current volatile map of active approval records.
                         * @returns Effect resolving with the matching Approval or failing with InvocationDenied.
                         */
                        (all) => {
                            // No absent id can inherit another fixture approval, including during accepting use.
                            const approval = all.get(id);
                            return approval === undefined
                                ? Effect.fail(
                                      new InvocationDenied({ action: '<approval>', reason: 'approval-revoked' })
                                  )
                                : Effect.succeed(approval);
                        }
                    )
                );
            const TestOnly = Layer.mergeAll(
                Layer.succeed(IdentityResolver, {
                    /**
                     * Resolve the test-controlled current identity on every call, recording successful refreshes for assertions.
                     *
                     * @returns Effect resolving to the active test caller identity or failing with identity-revoked.
                     */
                    resolve: () =>
                        Effect.gen(
                            /** Simulate identity revocation before returning or recording the refreshed caller. */ function* () {
                                // Presented claims do not override the fixture's live identity state, matching the host's trusted-resolver contract.
                                if (!(yield* Ref.get(identityActive)))
                                    return yield* new InvocationDenied({
                                        action: '<identity>',
                                        reason: 'identity-revoked',
                                    });
                                const current = yield* Ref.get(identity);
                                yield* Ref.update(
                                    resolved,
                                    /**
                                     * Retain each successful refresh so tests can distinguish live revalidation from cached authority.
                                     *
                                     * @param all - Previously recorded resolved caller snapshots.
                                     * @returns Appended history array including the latest resolved caller.
                                     */ (all) => [...all, current]
                                );
                                return current;
                            }
                        ),
                }),
                Layer.succeed(InputDigest, {
                    /**
                     * Supply deterministic injective test text, explicitly not production cryptography.
                     *
                     * @param canonical - Canonical serialized string digested for tests.
                     * @returns Effect resolving to the synthetic prefixed digest string.
                     */
                    digest: (canonical) => Effect.succeed(testOnlyDigest(canonical)),
                }),
                Layer.succeed(Approvals, {
                    /** Resolve only currently present test approvals; deleting an id simulates immediate revocation. */
                    get: testApproval,
                    /**
                     * Recheck volatile evidence at acceptance; SQL tests separately prove durable use and rollback.
                     *
                     * @param id - Opaque approval token identifier.
                     * @param target - Bound target context checked during approval consumption.
                     * @returns Effect succeeding when present or failing with approval-revoked.
                     */
                    use: (id, target) => testApproval(id, target).pipe(Effect.asVoid),
                    /**
                     * This explicit test-only adapter provides no SQL or durable approved-read transaction claim.
                     *
                     * @param effect - Inner approved-read Effect returned unchanged.
                     * @returns Unmodified approved-read Effect.
                     */
                    transaction: (effect) => effect,
                }),
                Layer.succeed(ExecutionPolicy, {
                    /**
                     * Read the test-controlled policy afresh so lock-wait and replay checks observe changes.
                     *
                     * @returns Effect resolving to current mutable ExecutionRequirements snapshot.
                     */
                    inspect: () => Ref.get(policy),
                }),
                Layer.succeed(Authorizer, {
                    /**
                     * Model pre-decode permission revocation independently of decoded-target authorization.
                     *
                     * @param _caller - Resolved caller identity unused by the boolean test switch.
                     * @param action - Target action specification named in Forbidden refusals.
                     * @returns Effect succeeding when invoke is allowed or failing with Forbidden.
                     */
                    canInvoke: (_caller, action) =>
                        Ref.get(authorization).pipe(
                            Effect.flatMap(
                                /**
                                 * Allow only the current discovery/invocation permission bit.
                                 *
                                 * @param live - Current mutable invoke and input authorization switches.
                                 * @returns Effect succeeding when invoke is true or failing with Forbidden.
                                 */ (live) =>
                                    live.invoke
                                        ? Effect.void
                                        : Effect.fail(
                                              new Forbidden({ action: action.name, reason: 'permission-revoked' })
                                          )
                            )
                        ),
                    /**
                     * Model decoded-target revocation independently of permission discovery.
                     *
                     * @param _caller - Resolved caller identity unused by the boolean test switch.
                     * @param action - Target action specification named in Forbidden refusals.
                     * @returns Effect succeeding when input access is allowed or failing with Forbidden.
                     */
                    check: (_caller, action) =>
                        Ref.get(authorization).pipe(
                            Effect.flatMap(
                                /**
                                 * Reject when the fixture's current target policy has been revoked.
                                 *
                                 * @param live - Current mutable invoke and input authorization switches.
                                 * @returns Effect succeeding when input is true or failing with Forbidden.
                                 */ (live) =>
                                    live.input
                                        ? Effect.void
                                        : Effect.fail(new Forbidden({ action: action.name, reason: 'target-revoked' }))
                            )
                        ),
                }),
                Layer.succeed(Audit, { ready, record }),
                Layer.succeed(Integrity, integrity),
                Layer.succeed(TestOnlyLedger, ledger)
            );
            const recover = lock.withPermits(1)(
                Effect.gen(
                    /** Drain the volatile test spool only when simulated audit readiness has recovered, under the mutation lock. */ function* () {
                        // Recovery shares serialization with mutation commits so receipt deduplication cannot overwrite a newly committed receipt.
                        yield* ready('<recovery>');
                        yield* Ref.update(
                            state,
                            /**
                             * Merge recorded and spooled evidence by invocation id before clearing the test spool.
                             *
                             * @param current - Current volatile test ledger state containing receipts and spool.
                             * @returns Updated ledger state with deduplicated receipts and empty spool.
                             */ (current) => {
                                // Deduplicate by receipt id rather than appending, matching retry-safe durable draining semantics.
                                const receipts = new Map(
                                    current.receipts.map(
                                        /**
                                         * Index existing evidence so recovery preserves one receipt per invocation.
                                         *
                                         * @param receipt - Persisted receipt record indexed by ID.
                                         * @returns Two-element entry mapping receipt ID to receipt record.
                                         */ (receipt) => [receipt.id, receipt]
                                    )
                                );
                                for (const receipt of current.spool) receipts.set(receipt.id, receipt);
                                return { ...current, receipts: [...receipts.values()], spool: [] };
                            }
                        );
                    }
                )
            );
            return {
                TestOnly,
                identity,
                identityActive,
                authorization,
                resolved,
                approvals,
                policy,
                auditOnline,
                spoolCapacity,
                beforeIntegrity,
                state,
                recover,
                ledger,
            };
        }
    );
