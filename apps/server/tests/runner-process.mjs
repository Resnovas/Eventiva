/**
 * @file apps/server/tests/runner-process.mjs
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

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NodeRuntime } from '@effect/platform-node';
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer';
import { Sharding } from '@effect/cluster/Sharding';
import { Cause, Effect, FiberSet, Layer, Schema } from 'effect';
import { ClusterStatus } from '../dist/cluster.js';
import { ClusterActions, ClusterInvocation } from '../dist/cluster-actions.js';
import { deploymentProfile } from '../dist/cluster-profile.js';

/**
 * Test-only process entry. Phase B supplies the real SQL + registered ActionHost dependencies. This file never creates
 * a memory storage or integrity substitute.
 */
const bootstrap = process.argv[2];
if (!bootstrap) throw new Error('Phase B SQL/action bootstrap module is required.');
if (resolve(bootstrap) !== fileURLToPath(new URL('./sql-fixture.mjs', import.meta.url)))
    throw new Error('Only the reviewed Phase B SQL/action fixture is supported.');
const { makeBackend, commands: extraCommands } = await import('./sql-fixture.mjs');

/** Calls one SQL fixture command by name over its closed command set; undefined for any other name. */
const fixtureCommand = (name, input) => {
    switch (name) {
        case 'workflow':
            return extraCommands.workflow(input);
        case 'poll':
            return extraCommands.poll(input);
        case 'agentOutput':
            return extraCommands.agentOutput(input);
        case 'agentOutputPoll':
            return extraCommands.agentOutputPoll(input);
        case 'agentStart':
            return extraCommands.agentStart(input);
        case 'agentStatus':
            return extraCommands.agentStatus(input);
        case 'agentInterrupt':
            return extraCommands.agentInterrupt(input);
        default:
            return undefined;
    }
};

const program = Effect.gen(function* () {
    const profile = yield* deploymentProfile;
    const socket = yield* NodeSocketServer.make({ host: profile.listenHost, port: Number(process.argv[3]) });
    const context = yield* Layer.build(makeBackend(profile, socket));
    const status = yield* ClusterStatus.pipe(Effect.provide(context));
    const actions = yield* ClusterActions.pipe(Effect.provide(context));
    const sharding = yield* Sharding.pipe(Effect.provide(context));
    const commands = yield* FiberSet.make();
    const runFork = yield* FiberSet.runtime(commands)();
    /** Picks the harness operation for one IPC message, calling fixture commands by name. */
    const operationFor = (message) => {
        switch (message?.command) {
            case 'status':
                return status.snapshot;
            case 'execute':
                return Schema.decodeUnknown(ClusterInvocation)(message.request).pipe(Effect.flatMap(actions.execute));
            case 'shard':
                return Effect.succeed(sharding.getShardId(message.entityId, 'eventiva-actions').id);
            default: {
                const extra = fixtureCommand(message?.command, message?.request ?? message?.executionId);
                return extra ? extra.pipe(Effect.provide(context)) : Effect.fail(new Error('Unknown harness command'));
            }
        }
    };
    const respond = (message) => {
        const operation = operationFor(message);
        runFork(
            operation.pipe(
                Effect.matchCause({
                    onFailure: (cause) => {
                        process.send?.({ messageId: message.messageId, error: Cause.pretty(cause) });
                    },
                    onSuccess: (value) => process.send?.({ messageId: message.messageId, value }),
                })
            )
        );
    };
    yield* Effect.acquireRelease(
        Effect.sync(() => process.on('message', respond)),
        () => Effect.sync(() => process.off('message', respond))
    );
    process.send?.({ ready: true, pid: process.pid, port: socket.address.port });
    yield* Effect.never;
});

NodeRuntime.runMain(program.pipe(Effect.scoped));
