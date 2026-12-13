/**
 * @file tests/boundaries/src/boundary-docs.spec.ts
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
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@effect/vitest';
import { Schema } from 'effect';
import { ESLint } from 'eslint';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const guide = 'docs/foundation.md';
const anyTarget = '*';

const Constraint = Schema.Struct({
    sourceTag: Schema.String,
    onlyDependOnLibsWithTags: Schema.optional(Schema.Array(Schema.String)),
    allowedExternalImports: Schema.optional(Schema.Array(Schema.String)),
});

/** One Nx dependency constraint, reduced to the fields the guide documents. */
type Constraint = typeof Constraint.Type;

const BoundaryRule = Schema.Tuple(
    Schema.Literal(2, 'error'),
    Schema.Struct({ depConstraints: Schema.Array(Constraint) })
);

const ProjectTags = Schema.parseJson(
    Schema.Struct({
        tags: Schema.optionalWith(Schema.Array(Schema.String), {
            /**
             * Treat a project without tags as carrying none, so the boundary rule still reports it.
             *
             * @returns An empty tag list.
             */
            default: () => [],
        }),
    })
);

/** Source tag to its sorted allowed target tags, for one tag family. */
type Rows = ReadonlyMap<string, ReadonlyArray<string>>;

/**
 * Read the boundary rule exactly as ESLint resolves it for real package source.
 *
 * @returns Every dependency constraint the Nx module-boundary rule enforces.
 */
const lintConstraints = async (): Promise<ReadonlyArray<Constraint>> => {
    const config = await new ESLint({ cwd: root }).calculateConfigForFile(
        join(root, 'packages/contracts/src/action.ts')
    );
    const [, options] = Schema.decodeUnknownSync(BoundaryRule)(config.rules?.['@nx/enforce-module-boundaries']);
    return options.depConstraints;
};

/**
 * Collect one tag family's target rows from the resolved lint constraints.
 *
 * @param constraints - The resolved dependency constraints.
 * @param family - The tag prefix, such as `type:`.
 * @returns Each source tag with its sorted allowed targets.
 */
const lintRows = (constraints: ReadonlyArray<Constraint>, family: string): Rows =>
    new Map(
        constraints.flatMap(
            /**
             * Keep only target-tag constraints of the requested family.
             *
             * @param constraint - One resolved constraint.
             * @returns The row, or nothing for external-import or other-family constraints.
             */
            (constraint) =>
                constraint.sourceTag.startsWith(family) && constraint.onlyDependOnLibsWithTags !== undefined
                    ? [[constraint.sourceTag, [...constraint.onlyDependOnLibsWithTags].sort()] as const]
                    : []
        )
    );

/**
 * Extract the backticked tags of one family from a Markdown fragment.
 *
 * @param text - A table cell or sentence.
 * @param family - The tag prefix, such as `type:`; empty matches every family.
 * @returns The tags in order of appearance.
 */
const tagsIn = (text: string, family: string): ReadonlyArray<string> =>
    [...text.matchAll(/`([a-z]+:[a-z0-9.-]+)`/g)].flatMap(
        /**
         * Keep a captured tag when it belongs to the family.
         *
         * @param match - One backticked token.
         * @returns The tag, or nothing.
         */
        (match) => (match[1]?.startsWith(family) === true ? [match[1]] : [])
    );

/**
 * Split a Markdown table line into trimmed cells, keeping the empty edges.
 *
 * @param line - One guide line.
 * @returns The cells between and around the pipes.
 */
const cellsOf = (line: string): ReadonlyArray<string> =>
    line.split('|').map(
        /**
         * Drop the padding Prettier adds to align columns.
         *
         * @param cell - One raw cell.
         * @returns The cell without surrounding whitespace.
         */
        (cell) => cell.trim()
    );

/**
 * Parse the guide's two-column tables whose first cell is a single source tag of one family.
 * A target cell starting with "Any" is the wildcard row lint spells `*`.
 *
 * @param markdown - The guide text.
 * @param family - The tag prefix, such as `type:`.
 * @returns Each documented source tag with its sorted allowed targets.
 */
const guideRows = (markdown: string, family: string): Rows =>
    new Map(
        markdown.split('\n').flatMap(
            /**
             * Read one table row of the family, ignoring prose, headers and other tables.
             *
             * @param line - One guide line.
             * @returns The row, or nothing.
             */
            (line) => {
                const [open, source = '', targets = '', close, ...rest] = cellsOf(line);
                const [tag, ...extra] = tagsIn(source, family);
                if (open !== '' || close !== '' || rest.length > 0 || tag === undefined || extra.length > 0) return [];
                return [[tag, targets.startsWith('Any') ? [anyTarget] : [...tagsIn(targets, family)].sort()] as const];
            }
        )
    );

/**
 * Describe every difference between the documented rows and the enforced rows.
 *
 * @param documented - Rows parsed from the guide.
 * @param enforced - Rows resolved from lint.
 * @returns One message per missing, extra or different row; empty when they agree.
 */
const drift = (documented: Rows, enforced: Rows): ReadonlyArray<string> =>
    [...new Set([...documented.keys(), ...enforced.keys()])].sort().flatMap(
        /**
         * Compare one source tag's row in both places.
         *
         * @param tag - A source tag from either side.
         * @returns A message when the rows differ.
         */
        (tag) => {
            const doc = documented.get(tag);
            const lint = enforced.get(tag);
            if (doc === undefined) return [`${tag}: enforced by lint but missing from ${guide}`];
            if (lint === undefined) return [`${tag}: documented in ${guide} but not enforced by lint`];
            if (doc.join() === lint.join()) return [];
            return [`${tag}: ${guide} lists [${doc.join(', ')}], lint allows [${lint.join(', ')}]`];
        }
    );

const maxManifestDepth = 16;

/**
 * Walk the workspace for project manifests outside dependency, archive and violation-fixture trees. The walk keeps an
 * explicit stack and refuses a tree deeper than `maxManifestDepth`, so its work is bounded (Power of Ten R1).
 *
 * @param directory - The directory to scan, relative to the root.
 * @returns The relative paths of the `project.json` files below it.
 */
const manifestsUnder = (directory: string): ReadonlyArray<string> => {
    const manifests: string[] = [];
    const pending = [{ path: directory, depth: 0 }];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
        if (next.depth > maxManifestDepth)
            throw new Error(`${next.path} is deeper than ${maxManifestDepth} directories`);
        for (const entry of readdirSync(join(root, next.path), { withFileTypes: true })) {
            const path = join(next.path, entry.name);
            const skipped = ['node_modules', 'examples', 'externals', 'fixtures', 'dist'].includes(entry.name);
            if (entry.isDirectory() && !skipped && !entry.name.startsWith('.'))
                pending.push({ path, depth: next.depth + 1 });
            else if (entry.isFile() && entry.name === 'project.json') manifests.push(path);
        }
    }
    return manifests.sort();
};

/**
 * Read one project's tags from its manifest.
 *
 * @param file - A project manifest path relative to the root.
 * @returns The tags it declares, in manifest order.
 */
const projectTags = (file: string): ReadonlyArray<string> =>
    Schema.decodeUnknownSync(ProjectTags)(readFileSync(join(root, file), 'utf8')).tags;

/**
 * List the capability tags carried by active workspace projects.
 *
 * @returns Every distinct `capability:*` tag in an active `project.json`, sorted.
 */
const activeCapabilities = (): ReadonlyArray<string> =>
    [
        ...new Set(
            manifestsUnder('.').flatMap(
                /**
                 * Keep one manifest's capability tags.
                 *
                 * @param file - A project manifest path.
                 * @returns Its capability tags.
                 */
                (file) =>
                    projectTags(file).filter(
                        /**
                         * Keep the capability family only.
                         *
                         * @param tag - One project tag.
                         * @returns Whether it is a capability tag.
                         */
                        (tag) => tag.startsWith('capability:')
                    )
            )
        ),
    ].sort();

/**
 * Parse the guide's workspace table rows that name exactly one project path.
 *
 * @param markdown - The guide text.
 * @returns Each documented project directory with its sorted documented tags.
 */
const workspaceRows = (markdown: string): Rows =>
    new Map(
        markdown.split('\n').flatMap(
            /**
             * Read a four-column workspace row whose path cell is a single backticked directory.
             *
             * @param line - One guide line.
             * @returns The row, or nothing for other lines and grouped rows.
             */
            (line) => {
                const [open, , path = '', tags = '', , close, ...rest] = cellsOf(line);
                const directory = /^`([a-z0-9./-]+)`$/.exec(path)?.[1];
                if (open !== '' || close !== '' || rest.length > 0 || directory === undefined) return [];
                return [[directory, [...tagsIn(tags, '')].sort()] as const];
            }
        )
    );

/**
 * Find the guide line that carries a sentence, failing loudly when the sentence is reworded away.
 *
 * @param markdown - The guide text.
 * @param marker - A phrase unique to the sentence.
 * @returns The first line containing the phrase.
 */
const lineWith = (markdown: string, marker: string): string => {
    const line = markdown.split('\n').find(
        /**
         * Match the line that states the rule.
         *
         * @param candidate - One guide line.
         * @returns Whether it contains the phrase.
         */
        (candidate) => candidate.includes(marker)
    );
    expect(line, `${guide} no longer contains "${marker}"`).toBeDefined();
    return line ?? '';
};

describe(
    'module boundary documentation',
    /** Lint is the source of truth for boundaries (EVE-13, 2026-10-31); a rule change the foundation guide does not mirror, or a guide row no rule backs, fails here instead of drifting. */ () => {
        const markdown = readFileSync(join(root, guide), 'utf8');

        it.each(['type:', 'layer:', 'capability:'])(
            'documents every %s constraint exactly as lint enforces it',
            /**
             * Compare one tag family's guide table with the resolved rule.
             *
             * @param family - The tag prefix under test.
             */
            async (family) => {
                const enforced = lintRows(await lintConstraints(), family);
                expect(enforced.size).toBeGreaterThan(0);
                expect(drift(guideRows(markdown, family), enforced)).toEqual([]);
            }
        );

        it(
            'names exactly the tags whose external imports lint limits to effect',
            /** Keep the portable-external sentence in step with the rule. */ async () => {
                const limited = (await lintConstraints()).flatMap(
                    /**
                     * Keep constraints that restrict external imports.
                     *
                     * @param constraint - One resolved constraint.
                     * @returns Its source tag when it lists allowed external imports.
                     */
                    (constraint) => (constraint.allowedExternalImports === undefined ? [] : [constraint.sourceTag])
                );
                expect([...tagsIn(lineWith(markdown, 'allow only `effect`'), '')].sort()).toEqual(
                    [...new Set(limited)].sort()
                );
            }
        );

        it(
            'names every active capability that has no capability-specific row',
            /** A new capability tag must be documented with its constraint status. */ async () => {
                const constrained = new Set(lintRows(await lintConstraints(), 'capability:').keys());
                const named = [
                    ...lineWith(markdown, 'no capability-specific ESLint row').matchAll(/`([a-z0-9-]+)`/g),
                ].map(
                    /**
                     * Restore the family prefix the sentence omits for readability.
                     *
                     * @param match - One backticked capability name.
                     * @returns The full capability tag.
                     */
                    (match) => `capability:${match[1] ?? ''}`
                );
                const unconstrained = activeCapabilities().filter(
                    /**
                     * Keep capabilities that no capability row governs.
                     *
                     * @param tag - One active capability tag.
                     * @returns Whether lint has no row for it.
                     */
                    (tag) => !constrained.has(tag)
                );
                expect(unconstrained.length).toBeGreaterThan(0);
                expect([...named].sort()).toEqual(unconstrained);
            }
        );

        it(
            'lists every non-test project in the workspace table with its exact tags',
            /** A reviewer reads a project's tags from the guide to predict its lint result. */ () => {
                const documented = workspaceRows(markdown);
                const manifests = manifestsUnder('.');
                const problems = manifests.flatMap(
                    /**
                     * Compare one project's manifest tags with its guide row.
                     *
                     * @param file - A project manifest path.
                     * @returns A message when the row is missing or its tags differ.
                     */
                    (file) => {
                        const directory = dirname(file);
                        const tags = [...projectTags(file)].sort();
                        const row = documented.get(directory);
                        const tested = directory.startsWith('tests/') || directory === 'ai-docs';
                        if (row === undefined)
                            return tested ? [] : [`${directory}: missing from the ${guide} workspace table`];
                        if (row.join() === tags.join()) return [];
                        return [
                            `${directory}: ${guide} lists [${row.join(', ')}], project.json has [${tags.join(', ')}]`,
                        ];
                    }
                );
                const orphans = [...documented.keys()].flatMap(
                    /**
                     * Report documented directories with no project manifest.
                     *
                     * @param directory - A documented project directory.
                     * @returns A message when no active manifest lives there.
                     */
                    (directory) =>
                        manifests.includes(join(directory, 'project.json'))
                            ? []
                            : [`${directory}: documented but has no project.json`]
                );
                expect(documented.size).toBeGreaterThan(0);
                expect([...problems, ...orphans]).toEqual([]);
            }
        );

        it(
            'gives every project exactly one type, layer and capability tag that lint knows',
            /** A project missing a family tag silently skips that family's constraints. */ async () => {
                const constraints = await lintConstraints();
                const known = new Set([
                    ...lintRows(constraints, 'type:').keys(),
                    ...lintRows(constraints, 'layer:').keys(),
                ]);
                /**
                 * Check one family on one manifest.
                 *
                 * @param file - A project manifest path.
                 * @param family - The tag prefix.
                 * @returns A message when the family is not exactly one tag that lint has a row for.
                 */
                const familyProblem = (file: string, family: string): ReadonlyArray<string> => {
                    const tags = projectTags(file).filter(
                        /**
                         * Keep this family's tags.
                         *
                         * @param tag - One project tag.
                         * @returns Whether it belongs to the family.
                         */
                        (tag) => tag.startsWith(family)
                    );
                    const [tag = ''] = tags;
                    if (tags.length !== 1) return [`${file}: ${tags.length} ${family} tags`];
                    return family === 'capability:' || known.has(tag) ? [] : [`${file}: ${tag} has no lint row`];
                };
                const problems = manifestsUnder('.').flatMap(
                    /**
                     * Check every family on one manifest.
                     *
                     * @param file - A project manifest path.
                     * @returns Its family problems.
                     */
                    (file) => [
                        ...familyProblem(file, 'type:'),
                        ...familyProblem(file, 'layer:'),
                        ...familyProblem(file, 'capability:'),
                    ]
                );
                expect(problems).toEqual([]);
            }
        );

        it(
            'rejects a guide that drifts from lint and accepts one that matches',
            /** Prove the comparison fails on real drift, not only that the current guide passes. */ () => {
                const enforced: Rows = new Map([
                    ['type:core', ['type:core']],
                    ['type:test', [anyTarget]],
                ]);
                const header = '| Source type tag | Allowed target type tags |\n| --- | --- |\n';
                const matching = `${header}| \`type:core\` | \`type:core\` |\n| \`type:test\` | Any type, subject to its layer |`;
                const widened = `${header}| \`type:core\` | \`type:core\`, \`type:shared\` |\n| \`type:test\` | Any type |`;
                const missing = `${header}| \`type:core\` | \`type:core\` |`;
                const invented = `${matching}\n| \`type:database\` | \`type:core\` |`;
                expect(drift(guideRows(matching, 'type:'), enforced)).toEqual([]);
                expect(drift(guideRows(widened, 'type:'), enforced)).toEqual([
                    `type:core: ${guide} lists [type:core, type:shared], lint allows [type:core]`,
                ]);
                expect(drift(guideRows(missing, 'type:'), enforced)).toEqual([
                    `type:test: enforced by lint but missing from ${guide}`,
                ]);
                expect(drift(guideRows(invented, 'type:'), enforced)).toEqual([
                    `type:database: documented in ${guide} but not enforced by lint`,
                ]);
            }
        );
    }
);
