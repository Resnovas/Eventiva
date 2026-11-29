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

/**
 * Discover package and Nx project manifests without following symlinks into other source trees.
 *
 * @param directory - Workspace directory whose entries are in scope.
 * @returns Manifest paths outside the excluded directories.
 */
function manifestFiles(directory) {
    return readdirSync(directory, { withFileTypes: true }).flatMap(
        /**
         * Exclude hidden and generated entries before descending into directories.
         *
         * @param entry - Directory entry with its on-disk file type.
         * @returns Manifests contributed by this entry, possibly none.
         */ (entry) => {
            if (entry.name.startsWith('.') || ignored.has(entry.name)) return [];
            const path = join(directory, entry.name);
            if (entry.isDirectory()) return manifestFiles(path);
            return entry.isFile() && (entry.name === 'package.json' || entry.name === 'project.json') ? [path] : [];
        }
    );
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
        const literal = block && value.startsWith('|');
        const body = value && !block ? [[index + 1, value]] : [];
        let next = index + 1;
        for (; next < lines.length; next++) {
            const line = lines[next];
            if (line.trim() && line.length - line.trimStart().length <= column) break;
            body.push([next + 1, line.trim()]);
        }
        index = next - 1;
        let pending;
        for (const [line, content] of body) {
            if (!content) {
                if (pending) runs.push(pending);
                pending = undefined;
                continue;
            }
            if (!pending) pending = [line, content];
            else pending = [pending[0], `${pending[1]}${literal ? '\n' : ' '}${content}`];
            if (literal && !content.endsWith('\\')) {
                runs.push(pending);
                pending = undefined;
            }
        }
        if (pending) runs.push(pending);
    }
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
 * @param prefix - Slash-delimited path from the migration root, including its trailing separator when nonempty.
 * @returns Ledger keys paired with the exact candidate bytes.
 */
function sqlFiles(directory, prefix = '') {
    if (!lstatSync(directory).isDirectory()) throw new Error(`Not a migration directory: ${directory}`);
    return readdirSync(directory, { withFileTypes: true }).flatMap(
        /**
         * Reject links even for non-SQL entries; directories contribute their descendants.
         *
         * @param entry - Child inspected without resolving a symlink target.
         * @returns SQL path and buffer pairs under this child.
         */ (entry) => {
            const path = join(directory, entry.name);
            const name = prefix + entry.name;
            if (entry.isSymbolicLink()) throw new Error(`Migration symlinks are not allowed: ${name}`);
            if (entry.isDirectory()) return sqlFiles(path, `${name}/`);
            return entry.isFile() && /\.sql$/i.test(name) ? [[name, readFileSync(path)]] : [];
        }
    );
}

/**
 * Split SQL for policy inspection, treating quoted content as opaque and tracking leading annotations.
 *
 * @param sql - Decoded migration text from a single file.
 * @returns Nonempty token sequences with their start lines and annotation flags.
 */
function statements(sql) {
    const result = [];
    let words = [];
    let annotated = false;
    let line = 1;
    let startLine = 1;
    let i = 0;
    /**
     * Advance past a recognized token while preserving physical line numbers for diagnostics.
     *
     * @param end - Exclusive character offset in the migration text.
     */
    const consume = (end) => {
        line += (sql.slice(i, end).match(/\n/g) ?? []).length;
        i = end;
    };
    /** Close the statement and discard its annotation even when a stray semicolon had no preceding tokens. */
    const finish = () => {
        if (words.length) result.push({ words, annotated, line: startLine });
        words = [];
        annotated = false;
    };
    while (i < sql.length) {
        const rest = sql.slice(i);
        if (/^\s/.test(rest)) {
            consume(i + /^\s+/.exec(rest)[0].length);
        } else if (rest.startsWith('--')) {
            const end = sql.indexOf('\n', i);
            const comment = sql.slice(i, end === -1 ? sql.length : end).trimEnd();
            if (!words.length && /^--\s*migration-policy: allow-destructive\s+\S[^\r\n]*$/.test(comment)) {
                annotated = true;
            }
            consume(end === -1 ? sql.length : end);
        } else if (rest.startsWith('/*')) {
            let depth = 1;
            let end = i + 2;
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
            consume(end);
        } else if (rest[0] === ';') {
            finish();
            consume(i + 1);
        } else {
            if (!words.length) startLine = line;
            const dollar = /^\$(?:[A-Za-z_][\w]*)?\$/.exec(rest)?.[0];
            if (dollar) {
                const end = sql.indexOf(dollar, i + dollar.length);
                if (end === -1) throw new Error(`Unterminated SQL dollar quote at line ${line}`);
                words.push('<quoted>');
                consume(end + dollar.length);
            } else if (["'", '"', '`', '['].includes(rest[0])) {
                const close = rest[0] === '[' ? ']' : rest[0];
                const escaped = rest[0] === "'" && words.at(-1) === 'E' && /[eE]$/.test(sql.slice(0, i));
                let end = i + 1;
                let closed = false;
                while (end < sql.length) {
                    if (escaped && sql[end] === '\\') end += 2;
                    else if (sql[end] === close) {
                        end++;
                        if (close !== ']' && sql[end] === close) end++;
                        else {
                            closed = true;
                            break;
                        }
                    } else end++;
                }
                if (!closed) throw new Error(`Unterminated SQL quote at line ${line}`);
                words.push('<quoted>');
                consume(end);
            } else {
                const word = /^[A-Za-z_][\w$]*/.exec(rest)?.[0];
                words.push(word ? word.toUpperCase() : rest[0]);
                consume(i + (word?.length ?? 1));
            }
        }
    }
    finish();
    return result;
}

/**
 * Decide whether the policy requires a reason, including opaque executable bodies it cannot inspect.
 *
 * @param words - Tokens of one statement, with unquoted words uppercased.
 * @returns Whether running this statement requires a preceding destructive-migration annotation.
 */
function destructive(words) {
    const text = words.join(' ');
    if (
        words.some(
            /**
             * Match unquoted removal keywords regardless of their position within the statement.
             *
             * @param word - Normalized token or opaque quoted placeholder.
             * @returns Whether the token alone triggers the annotation policy.
             */ (word) => word === 'DROP' || word === 'TRUNCATE'
        )
    )
        return true;
    if (words[0] === 'DELETE' || words[0] === 'REPLACE') return true;
    if (['WITH', 'EXPLAIN'].includes(words[0]) && words.includes('DELETE')) return true;
    if (/\bINSERT OR REPLACE\b/.test(text)) return true;
    if (words[0] === 'DO') return true;
    if (
        /^(?:CREATE (?:OR REPLACE )?(?:(?:TEMP|TEMPORARY|CONSTRAINT) )?|ALTER )(?:FUNCTION|PROCEDURE|TRIGGER)\b/.test(
            text
        )
    )
        return true;
    return (
        words[0] === 'ALTER' &&
        words[1] === 'TABLE' &&
        (/\bRENAME\b/.test(text) ||
            /\bALTER (?:COLUMN )?(?:[\w$]+|<quoted>) (?:TYPE|SET DATA TYPE|SET NOT NULL)\b/.test(text))
    );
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
    const problems = [];
    const commands = values.command.map(
        /**
         * Preserve command text for the same inspection used for package scripts.
         *
         * @param command - One explicit command from the argument vector.
         * @returns A diagnostic source label and the proposed command text.
         */ (command) => ['--command', command]
    );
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
        if (
            manifest.scripts !== undefined &&
            (!manifest.scripts || typeof manifest.scripts !== 'object' || Array.isArray(manifest.scripts))
        ) {
            throw new Error(`Invalid scripts in ${source}`);
        }
        for (const [name, command] of Object.entries(manifest.scripts ?? {})) {
            if (typeof command !== 'string') throw new Error(`Invalid script ${name} in ${source}`);
            commands.push([`${source}#scripts.${name}`, command]);
        }
        if (manifest.nx !== undefined) {
            entries(manifest.nx, `nx in ${source}`);
            for (const [name, target] of entries(manifest.nx.targets, `nx.targets in ${source}`))
                commands.push(...targetCommands(target, `${source}#nx.targets.${name}`));
        }
        packages++;
    }
    const workspace = workspaceConfig(root);
    if (workspace !== undefined) {
        const nx = JSON.parse(workspace);
        if (!nx || typeof nx !== 'object' || Array.isArray(nx)) throw new Error('Invalid nx.json');
        for (const [name, target] of entries(nx.targetDefaults, 'targetDefaults in nx.json'))
            commands.push(...targetCommands(target, `nx.json#targetDefaults.${name}`));
    }
    const workflows = workflowFiles(root);
    for (const path of workflows)
        for (const [line, command] of workflowRuns(readFileSync(path, 'utf8')))
            commands.push([`${relative(root, path)}:${line}#run`, command]);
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
    let migrations = new Map();
    let applied = {};
    if (values.migrations) {
        const directory = resolve(root, values.migrations);
        if (lstatSync(directory).isSymbolicLink()) throw new Error('Migration directory must not be a symlink');
        migrations = new Map(sqlFiles(directory));
        applied = JSON.parse(readFileSync(resolve(root, values.applied), 'utf8'));
        if (!applied || typeof applied !== 'object' || Array.isArray(applied)) {
            throw new Error('Applied ledger must be a JSON object of SQL paths to SHA-256 checksums');
        }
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
        for (const [name, bytes] of migrations) {
            for (const statement of statements(bytes.toString('utf8'))) {
                if (destructive(statement.words) && !statement.annotated) {
                    problems.push(
                        `${name}:${statement.line}: destructive statement requires -- migration-policy: allow-destructive <reason>`
                    );
                }
            }
        }
    }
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
