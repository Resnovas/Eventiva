/**
 * @file apps/server/tests/cluster-entity.spec.ts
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

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Persisted, ShardGroup } from '@effect/cluster/ClusterSchema';
import * as EntityId from '@effect/cluster/EntityId';
import * as Rpc from '@effect/rpc/Rpc';
import { describe, expect, it } from '@effect/vitest';
import { Context, Schema } from 'effect';
import { actionEntity, rpcDelivery, volatileRpc } from '../src/cluster-entity.ts';

const sourceRoot = fileURLToPath(new URL('../src/', import.meta.url));
const helper = 'cluster-entity.ts';

/** One directory entry still to visit in the source walk. */
interface SourceEntry {
    readonly path: string;
    readonly directory: boolean;
}

/** Upper bound on entries the source walk visits; the server source tree is far smaller, so reaching it fails loudly. */
const maxSourceEntries = 10_000;

/**
 * List the entries of one directory in the order the file system returns them.
 *
 * @param dir - The directory to read.
 * @returns Each child's absolute path and whether it is a directory.
 */
const childrenOf = (dir: string): ReadonlyArray<SourceEntry> =>
    readdirSync(dir, { withFileTypes: true }).map(
        /** Keep the path and kind the walk needs. */ (entry) => ({
            path: join(dir, entry.name),
            directory: entry.isDirectory(),
        })
    );

/**
 * List every TypeScript source file under a directory, depth first, using an explicit stack.
 *
 * @param root - The directory to walk.
 * @returns Absolute paths of the `.ts` files found, in depth-first directory order.
 * @throws Error when the walk would visit more than {@link maxSourceEntries} entries.
 */
const sources = (root: string): ReadonlyArray<string> => {
    const found: Array<string> = [];
    const stack: Array<SourceEntry> = [{ path: root, directory: true }];
    for (let visited = 0; visited < maxSourceEntries && stack.length > 0; visited += 1) {
        const entry = stack.pop();
        if (entry?.directory === true) stack.push(...[...childrenOf(entry.path)].reverse());
        else if (entry?.path.endsWith('.ts') === true) found.push(entry.path);
    }
    if (stack.length > 0) throw new Error(`Source walk under ${root} exceeded ${maxSourceEntries} entries`);
    return found;
};

/** Each pattern is a way to define an entity or choose RPC delivery without the core helper. */
const bypasses: ReadonlyArray<readonly [string, RegExp]> = [
    ['Entity.make or Entity.fromRpcGroup', /\bEntity\s*\.\s*(?:make|fromRpcGroup)\s*\(/],
    [
        'named make/fromRpcGroup import',
        /import\s*\{[^}]*\b(?:make|fromRpcGroup)\b[^}]*\}\s*from\s*'@effect\/cluster\/Entity'/,
    ],
    ['annotate(Persisted, ...)', /\.annotate(?:Rpcs)?(?:Context)?\s*\(\s*(?:[A-Za-z_$][\w$]*\s*\.\s*)?Persisted\b/],
    ['Persisted import', /import\s*\{[^}]*\bPersisted\b[^}]*\}\s*from\s*'@effect\/cluster\/ClusterSchema'/],
];

/**
 * Name each helper bypass found in one source text.
 *
 * @param text - The TypeScript source to scan.
 * @returns The labels of the bypass patterns that match; empty when the source only uses the helper.
 */
const bypassesIn = (text: string): ReadonlyArray<string> =>
    bypasses
        .filter(/** Keep the patterns present in this source. */ ([, pattern]) => pattern.test(text))
        .map(/** Report the readable label, not the expression. */ ([label]) => label);

const probe = Rpc.make('Probe', { payload: { value: Schema.Number }, success: Schema.Number });

describe(
    'persisted-by-default cluster entities',
    /** Register helper behavior and the source guard for EVE-39. */ () => {
        it(
            'annotates every RPC Persisted=true unless it is explicitly volatile',
            /** Read the same annotations the upstream entity manager consults. */ () => {
                const entity = actionEntity('FixtureEntity', [probe, Rpc.make('Second')]);
                for (const rpc of entity.protocol.requests.values())
                    expect(Context.get(rpc.annotations, Persisted)).toBe(true);
                expect(rpcDelivery(entity)).toEqual([
                    { tag: 'Probe', persisted: true },
                    { tag: 'Second', persisted: true },
                ]);
                /** Upstream's own default stays false, so the helper, not the library, is what persists these RPCs. */
                expect(Context.get(probe.annotations, Persisted)).toBe(false);
            }
        );

        it(
            'requires a non-empty reason before an RPC becomes volatile',
            /** Prove both the compile-time and the runtime refusal of an undocumented opt-out. */ () => {
                const reason = 'Liveness probe; a lost ping is retried by the caller.';
                const entity = actionEntity('FixtureVolatile', [volatileRpc(Rpc.make('Ping'), reason), probe]);
                for (const rpc of entity.protocol.requests.values())
                    expect(Context.get(rpc.annotations, Persisted)).toBe(rpc._tag !== 'Ping');
                expect(rpcDelivery(entity)).toEqual([
                    { tag: 'Ping', persisted: false, volatileReason: reason },
                    { tag: 'Probe', persisted: true },
                ]);
                // @ts-expect-error An empty literal reason is not an explicit opt-out.
                const empty = volatileRpc(Rpc.make('Empty'), '');
                const blank = volatileRpc(Rpc.make('Blank'), '   ');
                expect(rpcDelivery(actionEntity('FixtureBlank', [empty, blank]))).toEqual([
                    { tag: 'Empty', persisted: true },
                    { tag: 'Blank', persisted: true },
                ]);
            }
        );

        it(
            'places every helper entity in the eventiva-actions shard group',
            /** Match the group each runner profile assigns. */ () => {
                const entity = actionEntity('FixtureGroup', [probe]);
                expect(entity.getShardGroup(EntityId.make('["tenant","order:1"]'))).toBe('eventiva-actions');
                expect(Context.get(entity.protocol.annotations, ShardGroup)(EntityId.make('any'))).toBe(
                    'eventiva-actions'
                );
            }
        );

        it(
            'detects every way of bypassing the helper and accepts helper use',
            /** Negative and positive controls, so a passing source scan is not vacuous. */ () => {
                for (const forbidden of [
                    "const E = Entity.make('X', [Rpc.make('A')]);",
                    "const E = Entity . fromRpcGroup('X', group);",
                    "import { make } from '@effect/cluster/Entity';",
                    "Rpc.make('A').annotate(Persisted, false);",
                    "Rpc.make('A').annotate(ClusterSchema.Persisted, true);",
                    'entity.annotateRpcs(Persisted, false);',
                    "import { Persisted, ShardGroup } from '@effect/cluster/ClusterSchema';",
                ])
                    expect(bypassesIn(forbidden)).not.toEqual([]);
                for (const allowed of [
                    "const E = actionEntity('X', [Rpc.make('A')]);",
                    'const address = yield* Entity.CurrentAddress;',
                    "import { ShardGroup } from '@effect/cluster/ClusterSchema';",
                    '/** Persisted transport replies may bypass the receiver. */',
                ])
                    expect(bypassesIn(allowed)).toEqual([]);
            }
        );

        it(
            'defines every server entity through the helper',
            /** Scan production source so a new entity cannot silently default to volatile delivery. */ () => {
                const found = sources(sourceRoot)
                    .filter(
                        /** The helper itself is the one place allowed to call Entity.make. */ (file) =>
                            !file.endsWith(`/${helper}`)
                    )
                    .flatMap(
                        /** Attribute each bypass to its file for a readable failure. */ (file) =>
                            bypassesIn(readFileSync(file, 'utf8')).map(
                                /** Pair the bypass with the relative path. */ (label) =>
                                    `${relative(sourceRoot, file)}: ${label}`
                            )
                    );
                expect(found).toEqual([]);
                /** The two entities named by EVE-39 must exist and use the helper, so the scan cannot pass by deletion. */
                expect(readFileSync(join(sourceRoot, 'cluster-actions.ts'), 'utf8')).toMatch(
                    /actionEntity\('EventivaAction',/
                );
                expect(readFileSync(join(sourceRoot, 'agent-run.ts'), 'utf8')).toMatch(
                    /actionEntity\('EventivaAgentRunControl-v1',/
                );
            }
        );
    }
);
