/**
 * @file tests/telemetry/fixtures/bootstrap-diagnostics.mjs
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

import { subscribe } from 'node:diagnostics_channel';
import { fstatSync, writeSync } from 'node:fs';
import { registerHooks } from 'node:module';

// No Effect import here: child-start must precede the application's module graph.
const seen = new Set();
/**
 * The journal's mutable counters, held in one module-scoped record so the preload keeps no module-level bindings
 * that are reassigned: bytes written so far, whether descriptor 3 is a usable pipe, and modules loaded so far.
 */
const journal = { bytes: 0, available: false, modules: 0 };
try {
    const descriptor = fstatSync(3);
    journal.available = descriptor.isFIFO() || descriptor.isSocket();
} catch (error) {
    if (!error || typeof error !== 'object' || error.code !== 'EBADF') throw error;
}

/**
 * Keep a deduplicated, phase-only journal below one pipe buffer, including under malformed event floods.
 *
 * @param {unknown} phase - A lifecycle value from the diagnostics channel or this preload; only a known phase name of at most 64 characters is written.
 */
const record = (phase) => {
    if (!journal.available || typeof phase !== 'string' || phase.length > 64 || seen.has(phase)) return;
    // Reject terminal line breaks too: JavaScript's dollar anchor alone permits a final newline.
    if (
        !/^(?:child-start|module-first|module-64|module-256|module-1024|entry-source-loaded|effect-source-loaded|root-start|bootstrap-failure-logged|process-before-exit|process-exit-success|process-exit-failure|(?:main-use-exit|main-services-released|main-telemetry-released|bootstrap-use-exit|root-exit):(?:success|failure|interrupted))(?![\s\S])/.test(
            phase
        )
    )
        return;
    const line = `${JSON.stringify([phase, Math.round(performance.timeOrigin + performance.now())])}\n`;
    if (journal.bytes + Buffer.byteLength(line) > 4096) return;
    seen.add(phase);
    journal.bytes += Buffer.byteLength(line);
    try {
        writeSync(3, line);
    } catch {
        // Observability is optional even when the parent closes its journal pipe.
        journal.available = false;
    }
};

record('child-start');
subscribe('eventiva.bootstrap.lifecycle', record);
registerHooks({
    /**
     * Observe source availability, not evaluation; return the loader's result untouched.
     *
     * @param {string} url - The resolved URL of the module being loaded.
     * @param {object} context - The load context Node passes to the hook.
     * @param {Function} nextLoad - The next load hook in the chain.
     * @returns {object} The result of the next load hook, unchanged.
     */
    load(url, context, nextLoad) {
        const source = nextLoad(url, context);
        journal.modules += 1;
        if (journal.modules === 1) record('module-first');
        if (journal.modules === 64) record('module-64');
        if (journal.modules === 256) record('module-256');
        if (journal.modules === 1024) record('module-1024');
        if (url.endsWith('/apps/server/src/main.ts')) record('entry-source-loaded');
        if (url.endsWith('/effect/dist/esm/index.js')) record('effect-source-loaded');
        return source;
    },
});
process.on(
    'beforeExit',
    /**
     * Observe natural drain without scheduling work or retaining resources.
     *
     * @returns {void} Nothing; the phase is written to the journal.
     */
    () => record('process-before-exit')
);
process.on(
    'exit',
    /**
     * Observe Node teardown without replacing runMain's exit or installing signal handlers.
     *
     * @param {number} code - The process exit code.
     * @returns {void} Nothing; the success or failure phase is written to the journal.
     */
    (code) => record(code === 0 ? 'process-exit-success' : 'process-exit-failure')
);
