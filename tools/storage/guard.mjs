/**
 * @file tools/storage/guard.mjs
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

import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const help = `Usage: node tools/storage/guard.mjs [--root DIR]
  [--migrations DIR --applied FILE] [--command COMMAND ...]

Dependency-free EVE-42 forward-only migration policy check. Never executes SQL
or commands, connects to a database, or writes a checksum ledger.

--root DIR        Repository to scan (default: cwd): package.json scripts and
                  nx.targets, project.json targets and root nx.json
                  targetDefaults (target command/commands, including
                  configurations), and .github/workflows/*.yml|yaml run steps.
                  Skips hidden, archived examples, vendored and build directories;
                  only the root .github/workflows directory is read.
--migrations DIR  Recursively check every .sql file, relative to --root.
--applied FILE    Required with --migrations: trusted JSON object mapping applied
                  relative SQL paths to lowercase SHA-256 hashes of exact bytes.
                  Example: {"postgres/0001.sql":"<64 lowercase hex digits>"}
                  Supply from the deployment ledger or a protected baseline,
                  not a ledger editable alongside the candidate migrations.
--command TEXT    Also check a proposed command; repeatable. Does not execute it.
--help            Show this help and exit.

Examples:
  node tools/storage/guard.mjs
  node tools/storage/guard.mjs --migrations db/migrations --applied /trusted/applied.json
  node tools/storage/guard.mjs --command 'pnpm exec drizzle-kit push'
  node --test tools/storage/guard.test.mjs

Schema push via Drizzle/Prisma commands in scripts, Nx targets, workflow run
steps or --command is forbidden. Workflow run: keys, bare or quoted, are read
lexically: inline, plain or quoted multi-line, literal and folded values;
literal blocks are checked line by line after joining backslash continuations.
Flow-style mappings, composite actions, files outside .github/workflows and
targets inferred by Nx plugins are not read.
Every applied migration must still exist with its original checksum. New forward
migrations need no down step. No tenant-predicate checks are performed.

Before EACH destructive statement, add this line comment with a nonempty reason:
  -- migration-policy: allow-destructive compatibility window closed; restore tested
  ALTER TABLE events DROP COLUMN legacy_title;

Checks DROP, TRUNCATE, DELETE, REPLACE, INSERT OR REPLACE and ALTER TABLE/COLUMN
DROP, RENAME, TYPE, SET DATA TYPE or SET NOT NULL (including WITH-prefixed DML).
Opaque executable DO, function, procedure and trigger definitions also require
annotation because their bodies cannot be proven safe by this lexical check.
Comments, strings and quoted identifiers are not SQL keywords. An annotation
must precede the statement, not occur inside a string or a previous statement.

This is a static policy check, not a SQL parser, shell sandbox or proof of safe
recovery. Dynamic SQL, stored bodies and indirect shell wrappers require review.
Annotations record intent; compatibility, backfills and restore tests remain
deployment responsibilities. Root node --run check runs this guard through
tools/storage/policy.mjs, which derives --applied from a Git baseline (HEAD, or
the trusted STORAGE_MIGRATION_BASE commit in CI); deployment must still supply
the protected database ledger.
Without --migrations/--applied only command policy is checked; counts say so.
Exit 0: checked inputs pass. Exit 1: policy violation or invalid/unreadable input.
`;

const ignored = new Set([
    'examples',
    'externals',
    'node_modules',
    'dist',
    'coverage',
    'out-tsc',
    'test-output',
    'test-results',
    'playwright-report',
    'graphify-out',
    'tmp',
    'release',
]);

/** The most directory entries one walk may visit; a larger tree fails rather than being checked in part. */
const MAX_WALK_ENTRIES = 1_000_000;

/**
 * Read one directory as a frame of a depth-first walk.
 *
 * @param directory - Directory to list.
 * @param prefix - Slash-delimited path of the directory from the walk's origin.
 * @returns The directory, its prefix, its entries with their on-disk file types and the next entry to visit.
 */
function walkFrame(directory, prefix) {
    return { directory, prefix, entries: readdirSync(directory, { withFileTypes: true }), index: 0 };
}

/**
 * Visit a directory tree depth first in listing order, exactly as recursion over each listing would, on an explicit
 * stack of directory frames capped at {@link MAX_WALK_ENTRIES} entries.
 *
 * @param directory - Root directory to walk.
 * @param visit - Inspects one entry of a frame; returns the prefix to descend into the entry with, or undefined to skip it.
 * @returns Nothing; the visitor records what it finds.
 */
function walkTree(directory, visit) {
    const stack = [walkFrame(directory, '')];
    let visited = 0;
    for (; stack.length > 0 && visited < MAX_WALK_ENTRIES; visited++) {
        const frame = stack.at(-1);
        const entry = frame.entries[frame.index];
        frame.index += 1;
        if (!entry) {
            stack.pop();
            continue;
        }
        const prefix = visit(entry, frame);
        if (prefix !== undefined) stack.push(walkFrame(join(frame.directory, entry.name), prefix));
    }
    if (stack.length > 0) throw new Error(`Directory walk below ${directory} exceeded ${MAX_WALK_ENTRIES} entries`);
}

/**
 * Discover package and Nx project manifests without following symlinks into other source trees.
 *
 * @param directory - Workspace directory whose entries are in scope.
 * @returns Manifest paths outside the excluded directories.
 */
function manifestFiles(directory) {
    const found = [];
    walkTree(
        directory,
        /**
         * Exclude hidden and generated entries before descending into directories.
         *
         * @param entry - Directory entry with its on-disk file type.
         * @param frame - The directory the entry belongs to.
         * @returns An empty prefix to descend into a directory, otherwise undefined.
         */ (entry, frame) => {
            if (entry.name.startsWith('.') || ignored.has(entry.name)) return undefined;
            const path = join(frame.directory, entry.name);
            if (entry.isDirectory()) return '';
            if (entry.isFile() && (entry.name === 'package.json' || entry.name === 'project.json')) found.push(path);
            return undefined;
        }
    );
    return found;
}

/**
 * Require a JSON object where a manifest declares a keyed section, so malformed input cannot pass as empty.
 *
 * @param value - Parsed section value, possibly absent.
 * @param label - Diagnostic location of the section.
 * @returns The section entries, or none when the section is absent.
 */
function entries(value, label) {
    if (value === undefined) return [];
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid ${label}`);
    return Object.entries(value);
}

/**
 * Collect every shell command an Nx target can run, from the target shorthand, its options and each configuration.
 *
 * Executors are not filtered: any `command` or `commands` option is inspected, which covers `nx:run-commands`
 * without trusting an executor name to decide whether a string is a shell command.
 *
 * @param target - One parsed target definition.
 * @param label - Diagnostic location of the target.
 * @returns Diagnostic labels paired with command text.
 */
function targetCommands(target, label) {
    if (!target || typeof target !== 'object' || Array.isArray(target)) throw new Error(`Invalid target ${label}`);
    const commands = [];
    /**
     * Accept only the run-commands shapes: a command string, or a list of strings or `{ command }` objects.
     *
     * @param options - Option object that may declare commands.
     * @param prefix - Diagnostic location of the option object.
     */
    const collect = (options, prefix) => {
        if (options.command !== undefined) {
            if (typeof options.command !== 'string') throw new Error(`Invalid command at ${prefix}.command`);
            commands.push([`${prefix}.command`, options.command]);
        }
        if (options.commands === undefined) return;
        if (!Array.isArray(options.commands)) throw new Error(`Invalid commands at ${prefix}.commands`);
        options.commands.forEach(
            /**
             * Record one listed command by its index.
             *
             * @param entry - A command string or an object carrying a command string.
             * @param index - Position of the entry in the list.
             */ (entry, index) => {
                const text = typeof entry === 'string' ? entry : entry?.command;
                if (typeof text !== 'string') throw new Error(`Invalid command at ${prefix}.commands[${index}]`);
                commands.push([`${prefix}.commands[${index}]`, text]);
            }
        );
    };
    collect(target, label);
    if (target.options !== undefined) {
        entries(target.options, `options in ${label}`);
        collect(target.options, `${label}.options`);
    }
    for (const [name, options] of entries(target.configurations, `configurations in ${label}`)) {
        entries(options, `configuration ${name} in ${label}`);
        collect(options, `${label}.configurations.${name}`);
    }
    return commands;
}

/**
 * Extract the shell lines of `run:` steps from workflow YAML without a parser dependency.
 *
 * Bare, single-quoted and double-quoted `run` keys are read. Literal blocks yield one command per line after joining
 * backslash continuations. Folded blocks and plain or quoted values, together with their continuation lines indented
 * deeper than the key, yield one command per paragraph, matching how YAML folds them; quote characters are left for
 * the command check to strip.
 *
 * @param text - Workflow file contents.
 * @returns One-based line numbers paired with the command text starting there.
 */
function workflowRuns(text) {
    const lines = text.split(/\r?\n/);
    const runs = [];
    for (let index = 0; index < lines.length; index++) {
        const match = /^(\s*)(-\s+)?(["']?)run\3:(?:\s+(.*?))?\s*$/.exec(lines[index]);
        if (!match) continue;
        const column = match[1].length + (match[2]?.length ?? 0);
        const value = match[4] ?? '';
        const block = /^[|>](?:[1-9][+-]?|[+-][1-9]?)?(?:\s+#.*)?$/.test(value);
        const { body, next } = runBody(lines, index, column, value && !block ? value : '');
        index = next - 1;
        runs.push(...runParagraphs(body, block && value.startsWith('|')));
    }
    return runs;
}

/**
 * Gather a `run:` value's inline text and the continuation lines indented deeper than its key.
 *
 * @param lines - Workflow file lines.
 * @param index - Zero-based line of the `run:` key.
 * @param column - Indentation of the key; a nonblank line at or left of it ends the value.
 * @param inline - Inline plain or quoted value text, or empty for a block or missing value.
 * @returns One-based line numbers paired with trimmed text, and the index of the first line after the value.
 */
function runBody(lines, index, column, inline) {
    const body = inline ? [[index + 1, inline]] : [];
    let next = index + 1;
    for (; next < lines.length; next++) {
        const line = lines[next];
        if (line.trim() && line.length - line.trimStart().length <= column) break;
        body.push([next + 1, line.trim()]);
    }
    return { body, next };
}

/**
 * Join a value's lines into commands: one per line after backslash continuations for literal blocks, otherwise one per
 * blank-line-separated paragraph.
 *
 * @param body - One-based line numbers paired with trimmed text.
 * @param literal - Whether the value is a literal (`|`) block.
 * @returns One-based start lines paired with command text.
 */
function runParagraphs(body, literal) {
    const runs = [];
    let pending;
    for (const [line, content] of body) {
        if (!content) {
            if (pending) runs.push(pending);
            pending = undefined;
            continue;
        }
        pending = pending ? [pending[0], `${pending[1]}${literal ? '\n' : ' '}${content}`] : [line, content];
        if (literal && !content.endsWith('\\')) {
            runs.push(pending);
            pending = undefined;
        }
    }
    if (pending) runs.push(pending);
    return runs;
}

/**
 * Read the root nx.json through one descriptor, so the regular-file check and the read cannot see different files.
 *
 * The descriptor is opened without following a final symlink and checked with fstat; a separate existence or lstat
 * check followed by a read by path would let the file change between the two calls.
 *
 * @param root - Repository root being scanned.
 * @returns The nx.json text, or undefined when the repository has no nx.json.
 */
function workspaceConfig(root) {
    let descriptor;
    try {
        descriptor = openSync(join(root, 'nx.json'), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
        if (error?.code === 'ENOENT') return undefined;
        if (error?.code === 'ELOOP') throw new Error('nx.json must be a regular file', { cause: error });
        throw error;
    }
    try {
        if (!fstatSync(descriptor).isFile()) throw new Error('nx.json must be a regular file');
        return readFileSync(descriptor, 'utf8');
    } finally {
        closeSync(descriptor);
    }
}

/**
 * Read root workflow files only; a missing directory means the repository declares no workflows.
 *
 * @param root - Repository root being scanned.
 * @returns Workflow paths with a YAML extension, in name order.
 */
function workflowFiles(root) {
    const directory = join(root, '.github', 'workflows');
    if (!existsSync(directory)) return [];
    if (!lstatSync(directory).isDirectory()) throw new Error('.github/workflows must be a directory');
    return readdirSync(directory, { withFileTypes: true })
        .filter(
            /**
             * Keep regular YAML files; nested directories are not workflow definitions.
             *
             * @param entry - Workflow directory entry with its on-disk file type.
             * @returns Whether the entry is a workflow file.
             */ (entry) => entry.isFile() && /\.ya?ml$/i.test(entry.name)
        )
        .map(
            /**
             * Resolve one workflow entry to its path.
             *
             * @param entry - Workflow file entry.
             * @returns The workflow file path.
             */ (entry) => join(directory, entry.name)
        )
        .sort();
}

/**
 * Read migration bytes without normalizing line endings or following links.
 *
 * @param directory - Physical migration directory to enumerate.
 * @returns Ledger keys paired with the exact candidate bytes.
 */
function sqlFiles(directory) {
    if (!lstatSync(directory).isDirectory()) throw new Error(`Not a migration directory: ${directory}`);
    const found = [];
    walkTree(
        directory,
        /**
         * Reject links even for non-SQL entries; directories contribute their descendants.
         *
         * @param entry - Child inspected without resolving a symlink target.
         * @param frame - The directory the child belongs to, with its slash-delimited path from the migration root.
         * @returns The child's prefix when it is a directory to descend into, otherwise undefined.
         */ (entry, frame) => {
            const path = join(frame.directory, entry.name);
            const name = frame.prefix + entry.name;
            if (entry.isSymbolicLink()) throw new Error(`Migration symlinks are not allowed: ${name}`);
            if (entry.isDirectory()) {
                if (!lstatSync(path).isDirectory()) throw new Error(`Not a migration directory: ${path}`);
                return `${name}/`;
            }
            if (entry.isFile() && /\.sql$/i.test(name)) found.push([name, readFileSync(path)]);
            return undefined;
        }
    );
    return found;
}

/**
 * Find the end of a nested block comment.
 *
 * @param sql - Decoded migration text.
 * @param start - Offset of the opening `/*`.
 * @param line - Line of the opening, for the diagnostic.
 * @returns Exclusive offset after the matching close.
 */
function blockCommentEnd(sql, start, line) {
    let depth = 1;
    let end = start + 2;
    while (end < sql.length && depth) {
        if (sql.startsWith('/*', end)) {
            depth++;
            end += 2;
        } else if (sql.startsWith('*/', end)) {
            depth--;
            end += 2;
        } else end++;
    }
    if (depth) throw new Error(`Unterminated SQL comment at line ${line}`);
    return end;
}

/**
 * Find the end of a quoted string or identifier, honouring doubled quotes and, in `E'...'` strings, backslash escapes.
 *
 * @param sql - Decoded migration text.
 * @param start - Offset of the opening quote or bracket.
 * @param escaped - Whether backslashes escape the next character.
 * @param line - Line of the opening, for the diagnostic.
 * @returns Exclusive offset after the closing quote.
 */
function quoteEnd(sql, start, escaped, line) {
    const close = sql[start] === '[' ? ']' : sql[start];
    let end = start + 1;
    while (end < sql.length) {
        if (escaped && sql[end] === '\\') end += 2;
        else if (sql[end] !== close) end++;
        else if (close !== ']' && sql[end + 1] === close) end += 2;
        else return end + 1;
    }
    throw new Error(`Unterminated SQL quote at line ${line}`);
}

/**
 * Advance past a recognized token while preserving physical line numbers for diagnostics.
 *
 * @param state - Tokenizer state with the current offset and line.
 * @param sql - Decoded migration text.
 * @param end - Exclusive character offset in the migration text.
 * @returns Nothing; the state's offset and line move forward.
 */
function consume(state, sql, end) {
    state.line += (sql.slice(state.i, end).match(/\n/g) ?? []).length;
    state.i = end;
}

/**
 * Close the statement and discard its annotation even when a stray semicolon had no preceding tokens.
 *
 * @param state - Tokenizer state with the open statement.
 * @returns Nothing; a nonempty statement is appended to the result.
 */
function finish(state) {
    if (state.words.length)
        state.result.push({ words: state.words, annotated: state.annotated, line: state.startLine });
    state.words = [];
    state.annotated = false;
}

/**
 * Skip a line comment, recording a destructive-migration annotation when it leads the statement.
 *
 * @param state - Tokenizer state positioned at `--`.
 * @param sql - Decoded migration text.
 * @returns Exclusive offset of the comment's end, before its newline.
 */
function lineCommentEnd(state, sql) {
    const end = sql.indexOf('\n', state.i);
    const stop = end === -1 ? sql.length : end;
    const comment = sql.slice(state.i, stop).trimEnd();
    if (!state.words.length && /^--\s*migration-policy: allow-destructive\s+\S[^\r\n]*$/.test(comment)) {
        state.annotated = true;
    }
    return stop;
}

/**
 * Read an opaque quoted token: a dollar-quoted body, or a quoted string or identifier.
 *
 * @param state - Tokenizer state positioned at the token.
 * @param sql - Decoded migration text.
 * @param rest - Text from the current offset.
 * @returns Exclusive offset after the token, or undefined when the token is not quoted.
 */
function quotedTokenEnd(state, sql, rest) {
    const dollar = /^\$(?:[A-Za-z_][\w]*)?\$/.exec(rest)?.[0];
    if (dollar) {
        const end = sql.indexOf(dollar, state.i + dollar.length);
        if (end === -1) throw new Error(`Unterminated SQL dollar quote at line ${state.line}`);
        return end + dollar.length;
    }
    if (!["'", '"', '`', '['].includes(rest[0])) return undefined;
    const escaped = rest[0] === "'" && state.words.at(-1) === 'E' && /[eE]$/.test(sql.slice(0, state.i));
    return quoteEnd(sql, state.i, escaped, state.line);
}

/**
 * Read one statement token: a quoted body, string or identifier, a word or a single symbol.
 *
 * @param state - Tokenizer state positioned at the token.
 * @param sql - Decoded migration text.
 * @param rest - Text from the current offset.
 * @returns Exclusive offset after the token, which has been appended to the statement's words.
 */
function tokenEnd(state, sql, rest) {
    if (!state.words.length) state.startLine = state.line;
    const quoted = quotedTokenEnd(state, sql, rest);
    if (quoted !== undefined) {
        state.words.push('<quoted>');
        return quoted;
    }
    const word = /^[A-Za-z_][\w$]*/.exec(rest)?.[0];
    state.words.push(word ? word.toUpperCase() : rest[0]);
    return state.i + (word?.length ?? 1);
}

/**
 * Find where the next lexical item ends: whitespace, a comment, a statement separator or a token.
 *
 * @param state - Tokenizer state at the item's start.
 * @param sql - Decoded migration text.
 * @returns Exclusive offset after the item.
 */
function itemEnd(state, sql) {
    const rest = sql.slice(state.i);
    if (/^\s/.test(rest)) return state.i + /^\s+/.exec(rest)[0].length;
    if (rest.startsWith('--')) return lineCommentEnd(state, sql);
    if (rest.startsWith('/*')) return blockCommentEnd(sql, state.i, state.line);
    if (rest[0] !== ';') return tokenEnd(state, sql, rest);
    finish(state);
    return state.i + 1;
}

/**
 * Split SQL for policy inspection, treating quoted content as opaque and tracking leading annotations.
 *
 * @param sql - Decoded migration text from a single file.
 * @returns Nonempty token sequences with their start lines and annotation flags.
 */
function statements(sql) {
    const state = { result: [], words: [], annotated: false, line: 1, startLine: 1, i: 0 };
    while (state.i < sql.length) consume(state, sql, itemEnd(state, sql));
    finish(state);
    return state.result;
}

/**
 * Match statements that remove rows, tables or other objects.
 *
 * @param words - Tokens of one statement, with unquoted words uppercased.
 * @param text - The tokens joined by single spaces.
 * @returns Whether the statement drops, truncates, deletes or replaces data.
 */
function removesData(words, text) {
    return (
        words.some(
            /**
             * Match unquoted removal keywords regardless of their position within the statement.
             *
             * @param word - Normalized token or opaque quoted placeholder.
             * @returns Whether the token alone triggers the annotation policy.
             */ (word) => word === 'DROP' || word === 'TRUNCATE'
        ) ||
        words[0] === 'DELETE' ||
        words[0] === 'REPLACE' ||
        (['WITH', 'EXPLAIN'].includes(words[0]) && words.includes('DELETE')) ||
        /\bINSERT OR REPLACE\b/.test(text)
    );
}

/**
 * Match opaque executable bodies the lexical check cannot inspect.
 *
 * @param words - Tokens of one statement, with unquoted words uppercased.
 * @param text - The tokens joined by single spaces.
 * @returns Whether the statement is a `DO` block or a function, procedure or trigger definition.
 */
function opaqueBody(words, text) {
    return (
        words[0] === 'DO' ||
        /^(?:CREATE (?:OR REPLACE )?(?:(?:TEMP|TEMPORARY|CONSTRAINT) )?|ALTER )(?:FUNCTION|PROCEDURE|TRIGGER)\b/.test(
            text
        )
    );
}

/**
 * Decide whether the policy requires a reason, including opaque executable bodies it cannot inspect.
 *
 * @param words - Tokens of one statement, with unquoted words uppercased.
 * @returns Whether running this statement requires a preceding destructive-migration annotation.
 */
function destructive(words) {
    const text = words.join(' ');
    if (removesData(words, text) || opaqueBody(words, text)) return true;
    return (
        words[0] === 'ALTER' &&
        words[1] === 'TABLE' &&
        (/\bRENAME\b/.test(text) ||
            /\bALTER (?:COLUMN )?(?:[\w$]+|<quoted>) (?:TYPE|SET DATA TYPE|SET NOT NULL)\b/.test(text))
    );
}

/**
 * Collect the commands one package manifest declares in its scripts and `nx.targets`.
 *
 * @param manifest - Parsed package.json.
 * @param source - Workspace-relative manifest path, for diagnostics.
 * @returns Diagnostic labels paired with command text.
 */
function packageCommands(manifest, source) {
    if (
        manifest.scripts !== undefined &&
        (!manifest.scripts || typeof manifest.scripts !== 'object' || Array.isArray(manifest.scripts))
    ) {
        throw new Error(`Invalid scripts in ${source}`);
    }
    const commands = [];
    for (const [name, command] of Object.entries(manifest.scripts ?? {})) {
        if (typeof command !== 'string') throw new Error(`Invalid script ${name} in ${source}`);
        commands.push([`${source}#scripts.${name}`, command]);
    }
    if (manifest.nx !== undefined) {
        entries(manifest.nx, `nx in ${source}`);
        for (const [name, target] of entries(manifest.nx.targets, `nx.targets in ${source}`))
            commands.push(...targetCommands(target, `${source}#nx.targets.${name}`));
    }
    return commands;
}

/**
 * Collect the commands every package and project manifest below the root declares.
 *
 * @param root - Repository root being scanned.
 * @param commands - Commands found so far; manifest commands are appended in walk order.
 * @returns How many package and project manifests were read.
 */
function manifestCommands(root, commands) {
    let packages = 0;
    let projects = 0;
    for (const path of manifestFiles(root)) {
        const manifest = JSON.parse(readFileSync(path, 'utf8'));
        const source = relative(root, path);
        if (path.endsWith('project.json')) {
            for (const [name, target] of entries(manifest?.targets, `targets in ${source}`))
                commands.push(...targetCommands(target, `${source}#targets.${name}`));
            projects++;
            continue;
        }
        commands.push(...packageCommands(manifest, source));
        packages++;
    }
    return { packages, projects };
}

/**
 * Collect the commands the root nx.json target defaults declare.
 *
 * @param root - Repository root being scanned.
 * @returns Diagnostic labels paired with command text, or none without an nx.json.
 */
function workspaceCommands(root) {
    const workspace = workspaceConfig(root);
    if (workspace === undefined) return [];
    const nx = JSON.parse(workspace);
    if (!nx || typeof nx !== 'object' || Array.isArray(nx)) throw new Error('Invalid nx.json');
    const commands = [];
    for (const [name, target] of entries(nx.targetDefaults, 'targetDefaults in nx.json'))
        commands.push(...targetCommands(target, `nx.json#targetDefaults.${name}`));
    return commands;
}

/**
 * Report every command that pushes a schema with Drizzle or Prisma instead of applying migrations.
 *
 * @param commands - Diagnostic labels paired with command text.
 * @returns One problem per schema push.
 */
function schemaPushProblems(commands) {
    const problems = [];
    for (const [source, command] of commands) {
        const normalized = command.replace(/\\\r?\n/g, ' ').replace(/["'`]/g, '');
        if (
            /\b(?:drizzle(?:-kit)?|prisma)(?:@[\w.^~/-]+)?\s+(?:[^\s;&|]+\s+)*?push(?::(?:pg|mysql|sqlite))?\b/i.test(
                normalized
            )
        ) {
            problems.push(`${source}: schema push is prohibited; use forward-only checksummed migrations`);
        }
    }
    return problems;
}

/**
 * Read the trusted applied-migration ledger, rejecting anything but SQL paths mapped to SHA-256 checksums.
 *
 * @param path - Absolute ledger path.
 * @returns The ledger object.
 */
function appliedLedger(path) {
    const applied = JSON.parse(readFileSync(path, 'utf8'));
    if (!applied || typeof applied !== 'object' || Array.isArray(applied)) {
        throw new Error('Applied ledger must be a JSON object of SQL paths to SHA-256 checksums');
    }
    return applied;
}

/**
 * Report applied migrations that are missing or whose bytes changed.
 *
 * @param migrations - Candidate SQL paths with their exact bytes.
 * @param applied - Applied SQL paths with their SHA-256 checksums.
 * @returns One problem per missing or changed applied migration.
 */
function appliedProblems(migrations, applied) {
    const problems = [];
    for (const [name, hash] of Object.entries(applied)) {
        if (
            !/^(?!\/)(?!.*\\)(?!.*(?:^|\/)\.{1,2}(?:\/|$))[^\r\n]+\.sql$/i.test(name) ||
            typeof hash !== 'string' ||
            !/^[a-f0-9]{64}$/.test(hash)
        ) {
            throw new Error(`Invalid applied migration entry: ${name}`);
        }
        const bytes = migrations.get(name);
        if (!bytes) problems.push(`${name}: applied migration is missing (deleted or renamed)`);
        else if (createHash('sha256').update(bytes).digest('hex') !== hash) {
            problems.push(`${name}: applied migration checksum changed; add a forward migration instead`);
        }
    }
    return problems;
}

/**
 * Report destructive statements without a preceding annotation.
 *
 * @param migrations - Candidate SQL paths with their exact bytes.
 * @returns One problem per unannotated destructive statement.
 */
function destructiveProblems(migrations) {
    const problems = [];
    for (const [name, bytes] of migrations) {
        for (const statement of statements(bytes.toString('utf8'))) {
            if (destructive(statement.words) && !statement.annotated) {
                problems.push(
                    `${name}:${statement.line}: destructive statement requires -- migration-policy: allow-destructive <reason>`
                );
            }
        }
    }
    return problems;
}

/**
 * Check the migration directory against the applied ledger when both are supplied.
 *
 * @param root - Repository root the paths are relative to.
 * @param values - Parsed options, with `migrations` and `applied` paths when supplied.
 * @returns The migrations read, the applied ledger and every migration problem; empty when not supplied.
 */
function migrationCheck(root, values) {
    if (!values.migrations) return { migrations: new Map(), applied: {}, problems: [] };
    const directory = resolve(root, values.migrations);
    if (lstatSync(directory).isSymbolicLink()) throw new Error('Migration directory must not be a symlink');
    const migrations = new Map(sqlFiles(directory));
    const applied = appliedLedger(resolve(root, values.applied));
    return {
        migrations,
        applied,
        problems: [...appliedProblems(migrations, applied), ...destructiveProblems(migrations)],
    };
}

/** Check commands without executing them; only inspect migrations when both their directory and ledger are supplied. */
function main() {
    const { values } = parseArgs({
        options: {
            root: { type: 'string', default: process.cwd() },
            migrations: { type: 'string' },
            applied: { type: 'string' },
            command: { type: 'string', multiple: true, default: [] },
            help: { type: 'boolean', default: false },
        },
    });
    if (values.help) {
        console.log(help);
        return;
    }
    if (Boolean(values.migrations) !== Boolean(values.applied)) {
        throw new Error('--migrations and --applied must be supplied together');
    }
    const root = resolve(values.root);
    const commands = values.command.map(
        /**
         * Preserve command text for the same inspection used for package scripts.
         *
         * @param command - One explicit command from the argument vector.
         * @returns A diagnostic source label and the proposed command text.
         */ (command) => ['--command', command]
    );
    const { packages, projects } = manifestCommands(root, commands);
    commands.push(...workspaceCommands(root));
    const workflows = workflowFiles(root);
    for (const path of workflows)
        for (const [line, command] of workflowRuns(readFileSync(path, 'utf8')))
            commands.push([`${relative(root, path)}:${line}#run`, command]);
    const problems = schemaPushProblems(commands);
    const { migrations, applied, problems: migrationProblems } = migrationCheck(root, values);
    problems.push(...migrationProblems);
    if (problems.length) throw new Error(problems.join('\n'));
    console.log(
        `Migration policy passed: ${packages} package manifests, ${projects} project manifests, ${workflows.length} workflows, ${commands.length} commands, ${migrations.size} SQL migrations, ${Object.keys(applied).length} applied checksums.`
    );
}

try {
    main();
} catch (error) {
    console.error(`Migration policy failed: ${error.message}`);
    process.exitCode = 1;
}
