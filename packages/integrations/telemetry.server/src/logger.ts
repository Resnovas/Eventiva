/**
 * @file packages/integrations/telemetry.server/src/logger.ts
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

import * as FileSystem from '@effect/platform/FileSystem';
import { TelemetryRecord, TelemetrySink, TelemetrySinkFailure } from '@eventiva/contracts/observability';
import { Clock, Config, Console, Effect, Layer, Option, Redacted, Schema } from 'effect';

/**
 * Read local telemetryFile settings with a redacted required directory; acquisition validates the numeric limits.
 *
 * @since 0.0.1
 * @example
 * const layer = serverLoggerLayer(serverLoggerConfig);
 */
export const serverLoggerConfig = Config.all({
    directory: Config.redacted('directory'),
    maxFileBytes: Config.integer('maxFileBytes').pipe(Config.withDefault(1048576)),
    maxFiles: Config.integer('maxFiles').pipe(Config.withDefault(7)),
    retentionDays: Config.integer('retentionDays').pipe(Config.withDefault(7)),
}).pipe(Config.nested('telemetryFile'));

/**
 * Dedicated private absolute directory and local retention limits: 1024-67108864
 * bytes per segment, 1-1024 segments and 1-365 UTC days, all integral.
 * The scoped sink validates injected settings as well as configuration-derived values.
 *
 * @since 0.0.1
 * @example
 * const options: ServerLoggerOptions = { directory: Redacted.make('/var/lib/eventiva/telemetry'), maxFileBytes: 1048576, maxFiles: 7, retentionDays: 7 };
 */
export interface ServerLoggerOptions {
    readonly directory: Redacted.Redacted<string>;
    readonly maxFileBytes: number;
    readonly maxFiles: number;
    readonly retentionDays: number;
}

/**
 * Trusted newlines survive verbatim after the header. Untrusted text never reaches this formatter.
 *
 * @param record - A record already decoded against the telemetry wire schema.
 * @returns A header line with timestamp, level, code, trace and span, followed by the record text.
 * @since 0.0.1
 * @example
 * const line = formatConsoleRecord(record);
 */
export const formatConsoleRecord = (record: TelemetryRecord): string =>
    `${record.timestamp} ${record.level} ${record.code} trace=${record.traceId || '-'} span=${record.spanId || '-'}\n${record.text}`;

const filenamePattern = /^\d{4}-\d{2}-\d{2}\.\d{6}\.jsonl$/;

/**
 * Write one formatted record through Effect's console service, so bootstrap output needs no application or file
 * configuration and no Node-only primitive.
 *
 * @param text - The formatted record to print.
 * @returns An Effect that logs the record and never fails.
 */
const writeToConsole = (text: string): Effect.Effect<void, TelemetrySinkFailure> => Console.log(text);

/**
 * Config-free bootstrap sink. Install before acquiring even the file sink or main configuration.
 *
 * @param write - The formatted-record writer; it defaults to Effect's console service.
 * @returns A sink layer that decodes every record and reports only closed failures.
 * @since 0.0.1
 * @example
 * const program = Effect.provide(main, consoleLoggerLayer());
 */
export const consoleLoggerLayer = (
    /** Accept only schema-validated formatted records; failures must use the closed sink error type. */
    write: (text: string) => Effect.Effect<void, TelemetrySinkFailure> = writeToConsole
): Layer.Layer<TelemetrySink> =>
    Layer.succeed(TelemetrySink, {
        /**
         * Decode even typed callers and replace all output failures or defects with a bounded write reason.
         *
         * @param input - The record to emit, decoded again before formatting.
         * @returns An effect that completes once the record is written.
         * @fails {TelemetrySinkFailure} With `invalid-record` for a malformed record, otherwise `write`.
         */
        write: (input) =>
            Schema.decode(TelemetryRecord)(input).pipe(
                Effect.mapError(
                    /**
                     * Do not retain malformed record contents in the decoder's error representation.
                     *
                     * @returns The bounded `invalid-record` failure.
                     */
                    () => new TelemetrySinkFailure({ reason: 'invalid-record' })
                ),
                Effect.flatMap(
                    /**
                     * Format only decoded records; caller-controlled text must already satisfy the wire schema.
                     *
                     * @param record - The decoded record.
                     * @returns The injected writer's effect for the formatted record.
                     */
                    (record) => write(formatConsoleRecord(record))
                ),
                Effect.catchAllCause(
                    /**
                     * Keep even defects in the injected writer from escaping as arbitrary diagnostic payloads.
                     *
                     * @returns A failure with the bounded `write` reason.
                     */
                    () => Effect.fail(new TelemetrySinkFailure({ reason: 'write' }))
                )
            ),
        flush: Effect.void,
    });

/** Logger settings after validation, with the private directory revealed only for filesystem work. */
interface LoggerSettings {
    /** Revealed absolute directory that the sink owns exclusively. */
    readonly directory: string;
    /** Largest byte size of one segment. */
    readonly maxFileBytes: number;
    /** Largest number of retained segments. */
    readonly maxFiles: number;
    /** Number of retained UTC days. */
    readonly retentionDays: number;
}

/** Mutable segment cursor shared by serialized writes: the open segment name and its accounted bytes. */
interface SegmentCursor {
    /** Name of the segment receiving appends, or empty when the next write must start a fresh segment. */
    current: string;
    /** Bytes already appended to the current segment. */
    size: number;
}

/** Everything one acquired file sink owns until its scope closes. */
interface FileSink {
    /** Filesystem capability used for every segment operation. */
    readonly fs: FileSystem.FileSystem;
    /** Validated settings with the revealed directory. */
    readonly settings: LoggerSettings;
    /** Segment cursor mutated only while holding the disk permit. */
    readonly cursor: SegmentCursor;
    /** Single permit serializing disk mutation and flush. */
    readonly lock: Effect.Semaphore;
    /** Formatted-record console writer used independently of the disk result. */
    readonly consoleWrite: (text: string) => Effect.Effect<void, TelemetrySinkFailure>;
}

/**
 * Check that a configured limit is an integer inside an inclusive range.
 *
 * @param value - Configured limit.
 * @param min - Smallest accepted value.
 * @param max - Largest accepted value.
 * @returns Whether the value is an integer within the range.
 */
const isWithin = (value: number, min: number, max: number) => Number.isInteger(value) && value >= min && value <= max;

/**
 * Reject directory spellings that could alias another location or carry control characters.
 *
 * @param directory - The revealed telemetry directory path.
 * @returns Whether the path is not a plain absolute path free of dot segments and control characters.
 */
const isUnsafeDirectory = (directory: string) =>
    !directory.startsWith('/') ||
    directory.endsWith('/') ||
    directory.includes('//') ||
    Array.from(directory).some(
        /**
         * Reject path control characters before any filesystem work or diagnostic rendering.
         *
         * @param character - One code point of the directory path.
         * @returns Whether the character is a C0 control or DEL.
         */
        (character) => (character.codePointAt(0) ?? 0) < 32 || character === '\u007f'
    ) ||
    directory.split('/').some(
        /**
         * Disallow dot-segment aliases rather than normalizing a caller's sensitive directory.
         *
         * @param part - One slash-separated path segment.
         * @returns Whether the segment is `.` or `..`.
         */
        (part) => part === '.' || part === '..'
    );

/**
 * Decide whether settings fall outside the documented directory, size, count and retention bounds.
 *
 * @param settings - Revealed logger settings.
 * @returns Whether any setting is unsafe or out of range.
 */
const hasInvalidSettings = (settings: LoggerSettings) =>
    isUnsafeDirectory(settings.directory) ||
    !isWithin(settings.maxFileBytes, 1024, 67108864) ||
    !isWithin(settings.maxFiles, 1, 1024) ||
    !isWithin(settings.retentionDays, 1, 365);

/**
 * Decide whether file metadata breaks exclusive private ownership: not a regular file, group or other permission bits,
 * or additional hard links.
 *
 * @param stat - Metadata of a managed segment.
 * @returns Whether the segment cannot be trusted.
 */
const isForeignFile = (stat: FileSystem.File.Info) =>
    stat.type !== 'File' || (stat.mode & 0o077) !== 0 || (Option.isSome(stat.nlink) && stat.nlink.value !== 1);

/**
 * Keep only date-and-sequence JSONL segment names, in lexical and therefore chronological order.
 *
 * @param entries - Directory entry names.
 * @returns The sorted managed segment names.
 */
const managedSegments = (entries: ReadonlyArray<string>) =>
    entries
        .filter(
            /**
             * Manage only date-and-sequence JSONL segments; unrelated directory entries are not retention targets.
             *
             * @param file - A directory entry name.
             * @returns Whether the entry is a managed segment name.
             */
            (file) => filenamePattern.test(file)
        )
        .sort();

/**
 * Format the UTC day of an instant as segment names spell it.
 *
 * @param millis - Unix timestamp in milliseconds.
 * @returns The YYYY-MM-DD UTC day.
 */
const utcDay = (millis: number) => new Date(millis).toISOString().slice(0, 10);

/**
 * Compute the oldest UTC day still inside the retention window.
 *
 * @param now - Current Unix timestamp in milliseconds.
 * @param retentionDays - Number of retained UTC days.
 * @returns The YYYY-MM-DD cutoff day.
 */
const retentionCutoff = (now: number, retentionDays: number) => utcDay(now - (retentionDays - 1) * 86400000);

/**
 * Decode a record against the wire schema at the exporter boundary.
 *
 * @param input - Record to decode, even when the caller is typed.
 * @returns An Effect yielding the decoded record.
 * @fails {TelemetrySinkFailure} With `invalid-record` for a malformed record.
 */
const decodeRecord = (input: TelemetryRecord) =>
    Schema.decode(TelemetryRecord)(input).pipe(
        Effect.mapError(
            /**
             * Malformed input is rejected without retaining its decoder details or contents.
             *
             * @returns The bounded `invalid-record` failure.
             */
            () => new TelemetrySinkFailure({ reason: 'invalid-record' })
        )
    );

/**
 * Read settings and create the private directory, refusing unsafe values, permissions or aliases.
 *
 * @param fs - Filesystem capability.
 * @param configuration - Logger settings source.
 * @returns An Effect yielding revealed, validated settings.
 * @fails {TelemetrySinkFailure} With `configuration` when settings or the directory are unsafe.
 */
const prepareDirectory = (fs: FileSystem.FileSystem, configuration: Config.Config<ServerLoggerOptions>) =>
    Effect.gen(
        /**
         * Validate every setting before any filesystem work, then confirm the created directory is private and
         * canonical.
         *
         * Validate injected settings too; aliases and permissive directories would undermine exclusive ownership.
         */ function* () {
            const config = yield* configuration.pipe(
                Effect.mapError(
                    /**
                     * Discard configuration errors that may retain the private directory or malformed values.
                     *
                     * @returns The bounded `configuration` failure.
                     */
                    () => new TelemetrySinkFailure({ reason: 'configuration' })
                )
            );
            const settings: LoggerSettings = { ...config, directory: Redacted.value(config.directory) };
            if (hasInvalidSettings(settings)) return yield* new TelemetrySinkFailure({ reason: 'configuration' });
            yield* fs.makeDirectory(settings.directory, { recursive: true, mode: 0o700 });
            const info = yield* fs.stat(settings.directory);
            if (
                info.type !== 'Directory' ||
                (info.mode & 0o077) !== 0 ||
                (yield* fs.realPath(settings.directory)) !== settings.directory
            )
                return yield* new TelemetrySinkFailure({ reason: 'configuration' });
            return settings;
        }
    );

/**
 * Create the exclusive ownership marker for the directory and remove it when the scope closes.
 *
 * @param fs - Filesystem capability.
 * @param directory - Revealed telemetry directory.
 * @returns A scoped Effect holding the lock file.
 * @fails PlatformError when another owner already holds the lock.
 */
const acquireLock = (fs: FileSystem.FileSystem, directory: string) => {
    const lockPath = `${directory}/.eventiva-telemetry.lock`;
    return Effect.acquireRelease(
        fs.open(lockPath, { flag: 'wx', mode: 0o600 }),
        /**
         * Release the ownership marker on scope exit; cleanup failure must not silently imply reacquisition is safe.
         *
         * @returns The lock removal effect, which dies with a bounded `flush` failure.
         */
        () =>
            fs.remove(lockPath).pipe(
                Effect.orDieWith(
                    /**
                     * Replace path-bearing cleanup errors even when shutdown must report a defect.
                     *
                     * @returns The bounded `flush` failure used as the defect.
                     */
                    () => new TelemetrySinkFailure({ reason: 'flush' })
                )
            )
    );
};

/**
 * Refuse a retained segment whose metadata, size or canonical path breaks exclusive ownership.
 *
 * @param fs - Filesystem capability.
 * @param settings - Validated settings with the revealed directory.
 * @param file - Managed segment name to inspect.
 * @returns An Effect succeeding when the segment is private, canonical and within the byte bound.
 * @fails {TelemetrySinkFailure} With `configuration` when the segment cannot be trusted.
 */
const checkSegment = (fs: FileSystem.FileSystem, settings: LoggerSettings, file: string) =>
    Effect.gen(
        /** Inspect metadata first and resolve the canonical path only for an otherwise trusted segment. */ function* () {
            const path = `${settings.directory}/${file}`;
            const stat = yield* fs.stat(path);
            if (isForeignFile(stat) || Number(stat.size) > settings.maxFileBytes || (yield* fs.realPath(path)) !== path)
                return yield* new TelemetrySinkFailure({ reason: 'configuration' });
        }
    );

/**
 * Apply retention to segments left by an earlier owner and verify every survivor before promising a byte bound.
 *
 * @param fs - Filesystem capability.
 * @param settings - Validated settings with the revealed directory.
 * @returns An Effect succeeding once expired or excess segments are removed and survivors are verified.
 * @fails {TelemetrySinkFailure} With `configuration` when a surviving segment cannot be trusted.
 */
const checkSurvivingSegments = (fs: FileSystem.FileSystem, settings: LoggerSettings) =>
    Effect.gen(
        /**
         * Remove by age and count first; only segments that remain are inspected.
         *
         * Validate surviving segments before promising a byte bound. Never truncate an oversized file.
         */ function* () {
            const initial = managedSegments(yield* fs.readDirectory(settings.directory));
            const initialDay = retentionCutoff(yield* Clock.currentTimeMillis, settings.retentionDays);
            for (const file of initial) {
                if (file.slice(0, 10) < initialDay || initial.indexOf(file) < initial.length - settings.maxFiles) {
                    yield* fs.remove(`${settings.directory}/${file}`);
                } else {
                    yield* checkSegment(fs, settings, file);
                }
            }
        }
    );

/**
 * Delete segments older than the retention cutoff, forgetting the open segment when it was removed.
 *
 * @param sink - The owning file sink.
 * @param files - Sorted managed segment names.
 * @param cutoff - Oldest retained UTC day.
 * @returns An Effect yielding the retained segment names.
 */
const pruneExpired = (sink: FileSink, files: Array<string>, cutoff: string) =>
    Effect.gen(
        /** Remove expired segments in order before count and sequence calculations. */ function* () {
            for (const file of files) {
                if (file.slice(0, 10) < cutoff) {
                    yield* sink.fs.remove(`${sink.settings.directory}/${file}`);
                    if (sink.cursor.current === file) sink.cursor.current = '';
                }
            }
            return files.filter(
                /**
                 * Exclude expired segments from subsequent count and sequence calculations.
                 *
                 * @param file - A managed segment name.
                 * @returns Whether the segment's day is within retention.
                 */
                (file) => file.slice(0, 10) >= cutoff
            );
        }
    );

/**
 * Start the next segment of the day and remove the oldest segments so the count bound holds after creation.
 *
 * @param sink - The owning file sink.
 * @param files - Retained segment names, consumed from the oldest end.
 * @param day - Current UTC day.
 * @returns An Effect completing once the cursor names a fresh segment.
 * @fails {TelemetrySinkFailure} With `unavailable` when the day's sequence numbers are exhausted.
 */
const rotate = (sink: FileSink, files: Array<string>, day: string) =>
    Effect.gen(
        /**
         * Advance the per-day sequence and enforce the segment count before the new file exists.
         *
         * Remove before create, keeping managed bytes <= maxFiles * maxFileBytes.
         */ function* () {
            const today = files.filter(
                /**
                 * Sequence numbers advance within the current UTC day, not across day boundaries.
                 *
                 * @param file - A managed segment name.
                 * @returns Whether the segment belongs to the current UTC day.
                 */
                (file) => file.startsWith(`${day}.`)
            );
            const last = today.at(-1);
            const next = last === undefined ? 0 : Number(last.slice(11, 17)) + 1;
            if (next > 999999) return yield* new TelemetrySinkFailure({ reason: 'unavailable' });
            sink.cursor.current = `${day}.${String(next).padStart(6, '0')}.jsonl`;
            sink.cursor.size = 0;
            while (files.length >= sink.settings.maxFiles) {
                const oldest = files.shift();
                if (oldest !== undefined) yield* sink.fs.remove(`${sink.settings.directory}/${oldest}`);
            }
        }
    );

/**
 * Append one encoded record to the current segment and sync it, after verifying the opened file.
 *
 * @param sink - The owning file sink.
 * @param bytes - Encoded JSONL record.
 * @param fresh - Whether the segment must be newly created.
 * @returns A scoped-out Effect completing once the record is synced.
 * @fails {TelemetrySinkFailure} With `write` when the opened file cannot be trusted.
 */
const appendRecord = (sink: FileSink, bytes: Uint8Array, fresh: boolean) => {
    const path = `${sink.settings.directory}/${sink.cursor.current}`;
    return Effect.scoped(
        Effect.gen(
            /**
             * Own the open descriptor only through validation, append and sync for this record.
             *
             * Recheck the opened file, not just its name, before trusting permissions and byte accounting.
             */ function* () {
                const file = yield* sink.fs.open(path, {
                    flag: fresh ? 'wx' : 'a',
                    mode: 0o600,
                });
                const stat = yield* file.stat;
                if (
                    isForeignFile(stat) ||
                    Number(stat.size) !== sink.cursor.size ||
                    (yield* sink.fs.realPath(path)) !== path
                )
                    return yield* new TelemetrySinkFailure({ reason: 'write' });
                yield* file.writeAll(bytes);
                yield* file.sync;
            }
        )
    );
};

/**
 * Persist one record to disk under retention and rotation; the caller holds the disk permit.
 *
 * @param sink - The owning file sink.
 * @param input - The record to persist, decoded again here.
 * @returns An Effect completing once the record is synced to disk.
 */
const persist = (sink: FileSink, input: TelemetryRecord) =>
    Effect.gen(
        /**
         * Apply retention and rotation under the disk permit before appending one bounded encoded record.
         *
         * Exporter boundary: validate even typed input (JS, IPC and malformed callers exist).
         * File and console failures are independent; console still gets a chance below.
         */ function* () {
            const record = yield* decodeRecord(input);
            const bytes = new TextEncoder().encode(`${JSON.stringify(record)}\n`);
            if (bytes.length > sink.settings.maxFileBytes)
                return yield* new TelemetrySinkFailure({ reason: 'invalid-record' });
            const now = yield* Clock.currentTimeMillis;
            const day = utcDay(now);
            const cutoff = retentionCutoff(now, sink.settings.retentionDays);
            const files = yield* pruneExpired(
                sink,
                managedSegments(yield* sink.fs.readDirectory(sink.settings.directory)),
                cutoff
            );
            const fresh =
                !sink.cursor.current.startsWith(`${day}.`) ||
                sink.cursor.size + bytes.length > sink.settings.maxFileBytes;
            if (fresh) yield* rotate(sink, files, day);
            yield* appendRecord(sink, bytes, fresh);
            sink.cursor.size += bytes.length;
        }
    );

/**
 * Serialize disk mutation and sync before console delivery; preserve the disk result if console succeeds.
 *
 * @param sink - The owning file sink.
 * @param input - The record to persist and print, decoded again on both paths.
 * @returns An effect that completes once the record is synced to disk and printed.
 * @fails {TelemetrySinkFailure} With `invalid-record`, `unavailable` or `write`; console failure takes precedence.
 */
const writeRecord = (sink: FileSink, input: TelemetryRecord): Effect.Effect<void, TelemetrySinkFailure> =>
    sink.lock
        .withPermits(1)(
            persist(sink, input).pipe(
                Effect.catchAllCause(
                    /**
                     * Sanitize all disk failures and force a fresh segment after an uncertain append.
                     *
                     * Never append after a partial/uncertain write.
                     *
                     * @returns A failure with the bounded `write` reason.
                     */
                    () => {
                        sink.cursor.current = '';
                        return Effect.fail(new TelemetrySinkFailure({ reason: 'write' }));
                    }
                )
            )
        )
        .pipe(
            Effect.exit,
            Effect.flatMap(
                /**
                 * Attempt independent console delivery before replaying the disk result; console failure takes precedence.
                 *
                 * @param result - The settled disk outcome, replayed after console delivery succeeds.
                 * @returns The console effect followed by the disk outcome.
                 */
                (result) =>
                    decodeRecord(input).pipe(
                        Effect.flatMap(
                            /**
                             * Console delivery still runs after disk failure, but only with a decoded record.
                             *
                             * @param record - The decoded record.
                             * @returns The console writer's effect for the formatted record.
                             */
                            (record) => sink.consoleWrite(formatConsoleRecord(record))
                        ),
                        Effect.zipRight(result)
                    )
            )
        );

/**
 * One scoped owner per dedicated private directory. Never a production audit
 * store. No Node filesystem capability leaks into runtime or feature packages.
 * Disk writes rotate bounded JSONL segments and sync each record; valid records
 * still reach the console after disk failure. Flush waits for serialized disk work.
 *
 * @param configuration - The logger settings; defaults to {@link serverLoggerConfig}.
 * @param consoleWrite - The formatted-record console writer; defaults to Effect's console service.
 * @returns A scoped sink layer that owns the directory lock until its scope closes.
 * @fails {TelemetrySinkFailure} With `configuration` when settings, the directory, the lock or existing segments are unsafe.
 * @since 0.0.1
 * @example
 * const program = Effect.provide(main, serverLoggerLayer().pipe(Layer.provide(NodeFileSystem.layer)));
 */
export const serverLoggerLayer = (
    configuration: Config.Config<ServerLoggerOptions> = serverLoggerConfig,
    /** Emit schema-validated formatted records independently of the file result, with closed sink failures only. */
    consoleWrite: (text: string) => Effect.Effect<void, TelemetrySinkFailure> = writeToConsole
): Layer.Layer<TelemetrySink, TelemetrySinkFailure, FileSystem.FileSystem> =>
    Layer.scoped(
        TelemetrySink,
        Effect.gen(
            /**
             * Own directory locking and rotation state for one scope; publish no sink until acquisition succeeds.
             *
             * Acquire the exclusive lock before looking at or changing managed files.
             */ function* () {
                const fs = yield* FileSystem.FileSystem;
                const settings = yield* prepareDirectory(fs, configuration);
                yield* acquireLock(fs, settings.directory);
                const lock = yield* Effect.makeSemaphore(1);
                yield* checkSurvivingSegments(fs, settings);
                const sink: FileSink = { fs, settings, cursor: { current: '', size: 0 }, lock, consoleWrite };
                return TelemetrySink.of({
                    /**
                     * Persist and print one record through the serialized disk path and the independent console path.
                     *
                     * @param input - The record to persist and print.
                     * @returns An effect that completes once the record is synced to disk and printed.
                     */
                    write: (input) => writeRecord(sink, input),
                    flush: lock.withPermits(1)(Effect.void),
                });
            }
        ).pipe(
            Effect.mapError(
                /**
                 * Hide filesystem paths and configuration details from every acquisition error.
                 *
                 * @returns The bounded `configuration` failure.
                 */
                () => new TelemetrySinkFailure({ reason: 'configuration' })
            )
        )
    );
