/**
 * @file apps/server/tests/module-run-process.mjs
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

import { NodeRuntime } from '@effect/platform-node';
import { Cause, Context, Effect, FiberSet, Layer } from 'effect';
import { ClusterStatus } from '../dist/cluster.js';
import { deploymentProfile } from '../dist/cluster-profile.js';
import { makeBackend, commands } from './module-run-fixture.mjs';

NodeRuntime.runMain(
    Effect.scoped(
        Effect.gen(
            /** Boot the module-run child worker and handle IPC test fixture commands until shutdown. */ function* () {
                const profile = yield* deploymentProfile;
                const context = yield* Layer.build(makeBackend(profile));
                const status = Context.get(context, ClusterStatus);
                const fibers = yield* FiberSet.make();
                const fork = yield* FiberSet.runtime(fibers)();
                /**
                 * Dispatch one IPC command message through the built worker fiber set and reply over `process.send`.
                 *
                 * @param message - IPC request carrying `id`, `command` and optional payload `request`.
                 */
                const respond = (message) => {
                    const effect =
                        message.command === 'status'
                            ? status.snapshot
                            : (commands[message.command]?.(message.request) ??
                              Effect.fail(new Error('Unknown module-run command')));
                    fork(
                        effect.pipe(
                            Effect.provide(context),
                            Effect.matchCause({
                                /**
                                 * Forward successful command output to the parent harness process.
                                 *
                                 * @param value - Serializable result produced by the fixture command.
                                 * @returns Boolean result of IPC `process.send`, or `undefined`.
                                 */
                                onSuccess: (value) => process.send?.({ id: message.id, value }),
                                /**
                                 * Format command failure causes into an IPC error response payload.
                                 *
                                 * @param cause - Full failure cause captured from the worker effect.
                                 * @returns Boolean result of IPC `process.send`, or `undefined`.
                                 */
                                onFailure: (cause) =>
                                    process.send?.({
                                        id: message.id,
                                        error: `${Cause.pretty(cause)} ${JSON.stringify(Cause.failureOption(cause))}`,
                                    }),
                            })
                        )
                    );
                };
                yield* Effect.acquireRelease(
                    Effect.sync(
                        /**
                         * Register the parent IPC command handler on worker startup.
                         *
                         * @returns The Node process event emitter reference.
                         */
                        () => process.on('message', respond)
                    ),
                    /**
                     * Unsubscribe the IPC command handler when the worker scope closes.
                     *
                     * @returns Effect removing the listener from `process`.
                     */
                    () =>
                        Effect.sync(
                            /**
                             * Detach `respond` from `process` message events cleanly.
                             *
                             * @returns The Node process event emitter reference.
                             */
                            () => process.off('message', respond)
                        )
                );
                process.send?.({ ready: true, pid: process.pid });
                yield* Effect.never;
            }
        )
    )
);
