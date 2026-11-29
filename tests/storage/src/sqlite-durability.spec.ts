/**
 * @file tests/storage/src/sqlite-durability.spec.ts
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

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqlClient } from '@effect/sql';
import { localFile } from '@eventiva/integrations.sql/sqlite';
import { expect, it } from '@effect/vitest';
import { Context, Effect, Exit, Layer, Redacted } from 'effect';

/**
 * Open one localFile connection, read its durability pragmas and prove foreign keys are enforced, then close it.
 *
 * @param filename - Database file inside a test-owned temporary directory.
 * @returns An effect yielding the journal mode, synchronous level, foreign-key flag and orphan-insert outcome.
 */
const open = (filename: string) =>
    Effect.scoped(
        Effect.gen(
            /** Build a fresh layer per open so the second call reopens the existing file on a new connection. */ function* () {
                const sql = Context.get(yield* Layer.build(localFile(Redacted.make(filename))), SqlClient.SqlClient);
                const [journal] = yield* sql<{ journal_mode: string }>`PRAGMA journal_mode`;
                const [synchronous] = yield* sql<{ synchronous: number }>`PRAGMA synchronous`;
                const [foreignKeys] = yield* sql<{ foreign_keys: number }>`PRAGMA foreign_keys`;
                yield* sql`CREATE TABLE IF NOT EXISTS parent (id integer PRIMARY KEY)`;
                yield* sql`CREATE TABLE IF NOT EXISTS child (id integer PRIMARY KEY, parent integer NOT NULL REFERENCES parent(id))`;
                const orphan = yield* Effect.exit(sql`INSERT INTO child (id, parent) VALUES (1, 99)`);
                return {
                    journal: journal?.journal_mode,
                    synchronous: synchronous?.synchronous,
                    foreignKeys: foreignKeys?.foreign_keys,
                    orphanRejected: Exit.isFailure(orphan),
                };
            }
        )
    );

it.scoped(
    'localFile opens and reopens a file database with WAL, FULL synchronous commits and enforced foreign keys',
    /**
     * Verify the durability configuration on a new file and again after the file already uses WAL.
     *
     * The synchronous check is the one that discriminates localFile's own pragma: without it the reopen reads NORMAL.
     * The WAL and foreign-key checks guard the observable configuration only, because the SQLite client already opens
     * in WAL mode and this better-sqlite3 build enables foreign keys by default; localFile keeps its explicit
     * `foreign_keys = ON` as defence in depth.
     */ () =>
        Effect.gen(
            /** Reopening matters: the bundled driver defaults an existing WAL database to NORMAL synchronous. */ function* () {
                const directory = yield* Effect.acquireRelease(
                    Effect.sync(
                        /** Allocate a private directory for this test's database files. */ () =>
                            mkdtempSync(join(tmpdir(), 'eventiva-sqlite-durability-'))
                    ),
                    /** Remove the database, WAL and shared-memory files after the connections close. */ (path) =>
                        Effect.sync(
                            /** Delete only this test's directory. */ () =>
                                rmSync(path, { recursive: true, force: true })
                        )
                );
                const filename = join(directory, 'tenant.sqlite');
                const expected = { journal: 'wal', synchronous: 2, foreignKeys: 1, orphanRejected: true };
                expect(yield* open(filename)).toEqual(expected);
                expect(yield* open(filename)).toEqual(expected);
            }
        )
);
