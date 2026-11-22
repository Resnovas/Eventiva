/**
 * @file tests/storage/src/trust-process.spec.ts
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

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@effect/vitest';

for (const dialect of ['sqlite', 'postgres'] as const)
    describe(`${dialect} trust replay process recovery`, /** Register nonce durability proofs for both SQL dialects. */ () => {
        it('rolls back before commit and refuses a consumed nonce after SIGKILL and reopen', /** Verify process loss never resurrects a committed nonce or retains an uncommitted claim. */ async () => {
            // A fresh process must consult persisted nonce evidence, not a surviving verifier cache.
            const stdout = await new Promise<string>(
                /**
                 * Execute the bounded trust crash harness and retain diagnostic output.
                 *
                 * @param resolve - Resolves with the child process stdout report when nonce durability holds.
                 * @param reject - Rejects with the failure message and captured stdio streams on child error.
                 */
                (resolve, reject) => {
                    execFile(
                        process.execPath,
                        [fileURLToPath(new URL('../fixtures/trust-process.mjs', import.meta.url)), 'proof', dialect],
                        { timeout: 60000, maxBuffer: 1024 * 1024 },
                        /**
                         * Reject failed crash proofs with captured streams or resolve their completed report.
                         *
                         * @param error - Execution error reported by `execFile`, or null on clean child exit.
                         * @param stdout - Captured standard output containing the serialized trust recovery report.
                         * @param stderr - Captured standard error output included in failure diagnostics.
                         */
                        (error, stdout, stderr) => {
                            // A truncated crash-proof report cannot count as success even when stdout contains valid JSON.
                            if (error) reject(new Error(`${error.message}\n${stdout}\n${stderr}`));
                            else resolve(stdout);
                        }
                    );
                }
            );
            expect(JSON.parse(stdout.trim())).toEqual({
                event: 'trust-process-recovery-passed',
                dialect,
                beforeCommitRolledBack: true,
                lostAcknowledgementReplayed: false,
                retained: 1,
                release: 'not-implemented',
            });
        }, 65000);
    });
