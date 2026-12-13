/**
 * @file tests/resources/src/authorization.spec.ts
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
import { Cause, Effect, Exit, Option } from 'effect';
import { Caller } from '@eventiva/contracts/caller';
import {
    ResourceFailure,
    type ResourceOperation,
    type ResourceScope,
    type Resources,
} from '@eventiva/contracts/resource';
import { CurrentTenant } from '@eventiva/contracts/storage';
import { migrateResources, resourceProvider } from '@eventiva/integrations.sql/resource';
import {
    absent,
    auth,
    base,
    bind,
    caller,
    counting,
    data,
    denied,
    dialects,
    id,
    identity,
    observed,
    otherTenant,
    policy,
    rows,
    stranger,
    tenant,
    withDatabase,
} from './fixture.ts';

const canary = 'AUTHORIZATION-VALUE-CANARY';
const operations = ['get', 'query', 'create', 'update', 'history', 'transaction'] as const;
const permissions: ReadonlyArray<ResourceOperation> = ['read', 'write', 'history', 'transaction'];
const required = {
    get: 'read',
    query: 'read',
    create: 'write',
    update: 'write',
    history: 'history',
    transaction: 'transaction',
} as const;
const observedTables = ['resource_record', 'resource_revision', 'command_outbox'];
/** The contact declaration every matrix case reads and writes. */
type Contact = Effect.Effect.Success<ReturnType<typeof base>>;

/**
 * Build one public resource call that reads or writes the canary-bearing record or input.
 *
 * @param api - The bound resource service.
 * @param resource - The active contact declaration.
 * @param operation - The public operation to exercise.
 * @param records - The record ids the call uses.
 * @param records.target - The record the read, update and history calls address.
 * @param records.fresh - The new record id the create and transaction calls insert.
 * @returns The operation with its success value discarded.
 */
const call = (
    api: Resources['Type'],
    resource: Contact,
    operation: (typeof operations)[number],
    { target, fresh }: { readonly target: string; readonly fresh: string }
): Effect.Effect<void, ResourceFailure, ResourceScope> => {
    switch (operation) {
        case 'get':
            return api.get(resource, target).pipe(Effect.asVoid);
        case 'query':
            return api.query(resource, { where: { field: 'name', equals: canary }, limit: 10 }).pipe(Effect.asVoid);
        case 'create':
            return api.create(resource, fresh, { ...data, name: canary }).pipe(Effect.asVoid);
        case 'update':
            return api.update(resource, target, 1, { name: `${canary}-patch` }).pipe(Effect.asVoid);
        case 'history':
            return api.history(resource, target).pipe(Effect.asVoid);
        case 'transaction':
            return api.transaction(api.create(resource, fresh, { ...data, name: canary })).pipe(Effect.asVoid);
    }
};

/**
 * Restore the caller's original grants for the next scenario.
 *
 * @param grants - The mutable grant table the bound service consults.
 * @param original - The caller's original grants, or undefined when the caller had none.
 * @returns An Effect that reinstates the captured grant set.
 */
const restoreGrants = (
    grants: Map<string, ReadonlySet<ResourceOperation>>,
    original: ReadonlySet<ResourceOperation> | undefined
) =>
    Effect.sync(
        /** Reinstate the caller grant set captured before this scenario. */ () => {
            if (original) grants.set(caller.subject, original);
        }
    );

for (const dialect of dialects)
    describe(
        `${dialect} resource authorization matrix`,
        /** Register one denial matrix per public operation against a real provider. */ () => {
            for (const operation of operations)
                it.effect(
                    `${operation} denies every missing, revoked, switched, foreign or narrowed scope before any persistence work`,
                    /**
                     * Verify each denial returns `denied` with no driver call, SQL statement, storage transaction or commit, row change or value disclosure.
                     *
                     * @returns The Effect that runs these assertions.
                     */
                    () =>
                        withDatabase(
                            dialect,
                            Effect.gen(
                                /** Prove the counters see an allowed call, then require every denial to leave all of them untouched. */ function* () {
                                    const resource = yield* base();
                                    yield* migrateResources(dialect, tenant, [resource], policy);
                                    const sql = yield* SqlClient.SqlClient;
                                    const statements = counting(sql);
                                    const provider = yield* resourceProvider(dialect, tenant, identity, [
                                        resource,
                                    ]).pipe(Effect.provideService(SqlClient.SqlClient, statements.client));
                                    const watched = observed(provider);
                                    const grants = new Map<string, ReadonlySet<ResourceOperation>>([
                                        [caller.subject, new Set(permissions)],
                                    ]);
                                    const api = yield* bind(
                                        watched.provider,
                                        /**
                                         * Grant only the subjects and operations currently recorded, consulted on every call.
                                         *
                                         * @param who - The authenticated caller presented by the runtime.
                                         * @param _resource - The resource or transaction wildcard being authorized.
                                         * @param permission - The operation class the runtime requested.
                                         * @returns An Effect that permits a recorded grant and fails as denied otherwise.
                                         */
                                        (who, _resource, permission) =>
                                            grants.get(who.subject)?.has(permission)
                                                ? Effect.void
                                                : Effect.fail(denied('Fixture policy refused the operation'))
                                    );
                                    const seeded = id(10);
                                    yield* auth(api.create(resource, seeded, { ...data, name: canary }));
                                    yield* auth(api.create(resource, id(11), data));
                                    /**
                                     * Capture every counter so a later call's side effects are measured as a difference.
                                     *
                                     * @returns The current driver, transaction, commit and statement counts.
                                     */
                                    const counts = () => ({
                                        driver: watched.calls.driver,
                                        transactions: watched.calls.transactions,
                                        commits: watched.calls.commits,
                                        statements: statements.counter.statements,
                                    });
                                    const control = counts();
                                    yield* auth(call(api, resource, operation, { target: id(11), fresh: id(20) }));
                                    expect(watched.calls.driver).toBeGreaterThan(control.driver);
                                    expect(statements.counter.statements).toBeGreaterThan(control.statements);
                                    if (required[operation] === 'write' || operation === 'transaction')
                                        expect(watched.calls.transactions).toBeGreaterThan(control.transactions);
                                    const before = yield* rows(sql, observedTables);
                                    expect(before['resource_record']?.join()).toContain(canary);
                                    const target = call(api, resource, operation, { target: seeded, fresh: id(30) });
                                    /**
                                     * Temporarily replace the fixture grant set for one denial, restoring it even on failure.
                                     *
                                     * @param next - The grants to apply, or undefined to revoke the caller entirely.
                                     * @returns The denial attempt under those grants with the original caller scope.
                                     */
                                    const withGrants = (next: ReadonlySet<ResourceOperation> | undefined) =>
                                        Effect.acquireUseRelease(
                                            Effect.sync(
                                                /**
                                                 * Apply the scenario grants and remember the original set.
                                                 *
                                                 * @returns The caller's original grants.
                                                 */
                                                () => {
                                                    const original = grants.get(caller.subject);
                                                    if (next === undefined) grants.delete(caller.subject);
                                                    else grants.set(caller.subject, next);
                                                    return original;
                                                }
                                            ),
                                            /**
                                             * Attempt the operation as the normally granted caller.
                                             *
                                             * @returns The scoped operation.
                                             */
                                            () => auth(target),
                                            /**
                                             * Restore the original grants for the next scenario.
                                             *
                                             * @param original - The caller's original grants.
                                             * @returns An Effect that restores them.
                                             */
                                            (original) => restoreGrants(grants, original)
                                        );
                                    const narrowed = new Set(
                                        permissions.filter(
                                            /**
                                             * Keep every operation class except the one this public call needs.
                                             *
                                             * @param permission - One operation class.
                                             * @returns Whether it remains granted.
                                             */
                                            (permission) => permission !== required[operation]
                                        )
                                    );
                                    const scenarios: ReadonlyArray<
                                        readonly [string, Effect.Effect<void, ResourceFailure>]
                                    > = [
                                        ['no caller or tenant', auth(absent(target))],
                                        [
                                            'tenant without caller',
                                            auth(
                                                absent(
                                                    target.pipe(Effect.provideService(CurrentTenant, { id: tenant }))
                                                )
                                            ),
                                        ],
                                        [
                                            'caller without tenant',
                                            auth(absent(target.pipe(Effect.provideService(Caller, caller)))),
                                        ],
                                        ['revoked grant', withGrants(undefined)],
                                        [
                                            'caller tenant switch',
                                            target.pipe(
                                                Effect.provideService(Caller, { ...caller, tenant: otherTenant }),
                                                Effect.provideService(CurrentTenant, { id: tenant })
                                            ),
                                        ],
                                        [
                                            'current tenant switch',
                                            target.pipe(
                                                Effect.provideService(Caller, caller),
                                                Effect.provideService(CurrentTenant, { id: otherTenant })
                                            ),
                                        ],
                                        ['cross principal', auth(target, stranger)],
                                        [`${required[operation]} denied, others granted`, withGrants(narrowed)],
                                    ];
                                    for (const [scenario, attempt] of scenarios) {
                                        const start = counts();
                                        const exit = yield* Effect.exit(attempt);
                                        const failure = Exit.isFailure(exit)
                                            ? Cause.failureOption(exit.cause)
                                            : Option.none();
                                        expect(Option.isSome(failure), scenario).toBe(true);
                                        if (Option.isSome(failure)) {
                                            expect(failure.value, scenario).toBeInstanceOf(ResourceFailure);
                                            expect(failure.value.reason, scenario).toBe('denied');
                                        }
                                        expect(counts(), scenario).toEqual(start);
                                        expect(yield* rows(sql, observedTables), scenario).toEqual(before);
                                        if (Exit.isFailure(exit))
                                            for (const text of [
                                                JSON.stringify(exit),
                                                inspect(exit, { depth: 20 }),
                                                Cause.pretty(exit.cause),
                                            ])
                                                expect(text, scenario).not.toContain(canary);
                                    }
                                    grants.set(caller.subject, narrowed);
                                    const other = required[operation] === 'read' ? 'history' : 'get';
                                    const allowed = counts();
                                    yield* auth(call(api, resource, other, { target: seeded, fresh: id(40) }));
                                    expect(watched.calls.driver).toBeGreaterThan(allowed.driver);
                                }
                            )
                        ),
                    30000
                );
        }
    );
