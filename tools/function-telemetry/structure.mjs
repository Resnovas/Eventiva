/**
 * @file tools/function-telemetry/structure.mjs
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

import ts from 'typescript';

/** The most syntax nodes one inspected file may hold; a larger tree fails rather than being inventoried in part. */
const MAX_STRUCTURE_NODES = 5_000_000;

/**
 * Count one more occurrence of an identity group and return the occurrence's identity.
 *
 * @param {Map<string, number>} ordinals - Occurrences seen so far, by identity group.
 * @param {string} key - The identity group.
 * @returns {string} The group with this occurrence's one-based ordinal.
 */
const nextIdentity = (ordinals, key) => {
    const ordinal = (ordinals.get(key) ?? 0) + 1;
    ordinals.set(key, ordinal);
    return `${key}#${ordinal}`;
};

/**
 * Name a callable body from its own name or the variable it initializes.
 *
 * @param {import('typescript').Node} node - A function-like node with a body.
 * @param {import('typescript').SourceFile} parsed - The parsed file.
 * @returns {string} The body's name, or `<anonymous>`.
 */
const functionName = (node, parsed) =>
    node.name?.getText(parsed) ??
    (ts.isVariableDeclaration(node.parent) ? node.parent.name.getText(parsed) : '<anonymous>');

/**
 * Name a class, object literal or namespace from its own name or the variable or property it initializes.
 *
 * @param {import('typescript').Node} node - A class, object literal or namespace declaration.
 * @param {import('typescript').SourceFile} parsed - The parsed file.
 * @returns {string} The container's name, or `<anonymous>`.
 */
const containerName = (node, parsed) =>
    node.name?.getText(parsed) ??
    (ts.isVariableDeclaration(node.parent) || ts.isPropertyAssignment(node.parent)
        ? node.parent.name.getText(parsed)
        : '<anonymous>');

/**
 * Read the texts of every optimization tag attached to a body.
 *
 * @param {import('typescript').Node} node - A function-like node.
 * @returns {Array<string>} Each `@agent-optimization` tag's trimmed text, or an empty string for a tag without text.
 */
const optimizationRecords = (node) =>
    ts
        .getJSDocTags(node)
        .filter(
            /**
             * Keep optimization tags.
             *
             * @param {import('typescript').JSDocTag} tag - One attached JSDoc tag.
             * @returns {boolean} Whether it is `@agent-optimization`.
             */
            (tag) => tag.tagName.text === 'agent-optimization'
        )
        .map(
            /**
             * Read one tag's text.
             *
             * @param {import('typescript').JSDocTag} tag - One optimization tag.
             * @returns {string} Its trimmed comment, or an empty string.
             */
            (tag) => (typeof tag.comment === 'string' ? tag.comment.trim() : '')
        );

/**
 * Record one executable body in the inventory.
 *
 * @param {import('typescript').Node} node - A function-like node with a body.
 * @param {string} owner - The identity of the enclosing callable or container.
 * @param {{ parsed: import('typescript').SourceFile, ordinals: Map<string, number>, functions: Array<object> }} scope - The parsed file, identity ordinals and inventory.
 * @returns {string} The body's identity, which owns everything nested inside it.
 */
const recordFunction = (node, owner, { parsed, ordinals, functions }) => {
    const name = functionName(node, parsed);
    const kind = ts.SyntaxKind[node.kind];
    const key = `${owner}/${kind}:${name}`;
    const id = nextIdentity(ordinals, key);
    functions.push({
        id,
        identityGroup: key,
        name,
        kind,
        line: parsed.getLineAndCharacterOfPosition(node.getStart(parsed)).line + 1,
        text: node.getText(parsed),
        documentation: ts
            .getJSDocCommentsAndTags(node)
            .map(
                /**
                 * Read one attached documentation node.
                 *
                 * @param {import('typescript').Node} doc - A JSDoc comment or tag.
                 * @returns {string} Its source text.
                 */
                (doc) => doc.getText(parsed)
            )
            .join('\n'),
        optimization: optimizationRecords(node),
        status: 'blocked',
        reason: 'No emitted instrumentation proof. Apply the shared generator/target adapter; do not suppress this occurrence.',
    });
    return id;
};

/**
 * Preserve nested callable ownership while counting anonymous, pure and internal bodies equally.
 *
 * @param {import('typescript').Node} node - The AST node to inspect.
 * @param {string} owner - The identity of the enclosing callable or container; the file at the top level.
 * @param {{ parsed: import('typescript').SourceFile, ordinals: Map<string, number>, functions: Array<object> }} scope - The parsed file, identity ordinals and inventory.
 * @returns {string} The identity that owns the node's children.
 */
const inspectNode = (node, owner, scope) => {
    let nextOwner = owner;
    if (ts.isClassLike(node) || ts.isObjectLiteralExpression(node) || ts.isModuleDeclaration(node))
        nextOwner = nextIdentity(
            scope.ordinals,
            `${owner}/${ts.SyntaxKind[node.kind]}:${containerName(node, scope.parsed)}`
        );
    if (ts.isFunctionLike(node) && node.body) nextOwner = recordFunction(node, owner, scope);
    return nextOwner;
};

/**
 * List a node's original AST children in source order; declarations without bodies do not invent executions.
 *
 * @param {import('typescript').Node} node - The visited node.
 * @returns {Array<import('typescript').Node>} Its direct AST children.
 */
const childrenOf = (node) => {
    const children = [];
    ts.forEachChild(
        node,
        /**
         * Collect one child; returning nothing keeps `forEachChild` iterating.
         *
         * @param {import('typescript').Node} child - One direct AST child of the visited node.
         * @returns {void} Nothing.
         */
        (child) => {
            children.push(child);
        }
    );
    return children;
};

/**
 * Inventory executable source bodies without granting coverage from syntax or a wrapper's name.
 * This initial stage deliberately reports every function as blocked until emitted instrumentation is proved.
 * Identities are offline source coordinates, never production telemetry attribute values.
 * The tree is walked depth-first in source order on an explicit stack capped at {@link MAX_STRUCTURE_NODES} nodes.
 *
 * @since 0.0.1
 * @param {string} source - The source text to parse.
 * @param {string} [file] - The repository path the source belongs to; it selects TSX parsing and owns top-level identities.
 * @returns {{ file: string, functions: Array<object>, diagnostics: Array<string>, capacityExceeded: boolean }} Every executable body with its identity and optimization record, the parse diagnostics, and whether the file exceeds the 8,192-function capacity.
 * @example
 * const { functions } = inspectStructure('export const run = () => 1;', 'src/run.ts');
 * @agent-optimization reviewed=2026-11-20; result=best-found; evidence=docs/architecture/function-telemetry.md#s1-implementation-evidence
 */
export function inspectStructure(source, file = 'source.ts') {
    const parsed = ts.createSourceFile(
        file,
        source,
        ts.ScriptTarget.Latest,
        true,
        /\.[jt]sx$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    );
    const scope = { parsed, ordinals: new Map(), functions: [] };
    const stack = [{ node: parsed, owner: file }];
    let visited = 0;
    for (; stack.length > 0 && visited < MAX_STRUCTURE_NODES; visited += 1) {
        const { node, owner } = stack.pop();
        const nextOwner = inspectNode(node, owner, scope);
        const children = childrenOf(node);
        for (let index = children.length - 1; index >= 0; index -= 1)
            stack.push({ node: children[index], owner: nextOwner });
    }
    if (stack.length > 0)
        throw new Error(`Structure inspection of ${file} exceeded ${MAX_STRUCTURE_NODES} syntax nodes`);
    const diagnostics = parsed.parseDiagnostics.map(
        /**
         * Flatten one parse diagnostic to text.
         *
         * @param {import('typescript').Diagnostic} diagnostic - One parse diagnostic.
         * @returns {string} Its message text.
         */
        (diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')
    );
    return { file, functions: scope.functions, diagnostics, capacityExceeded: scope.functions.length > 8192 };
}

/**
 * Check one precise optimization-evidence line, not the truth or quality of an optimization claim.
 * Reject impossible dates, duplicated tags, multiline text and traversal/absolute report references.
 *
 * @param {Array<string>} lines - The texts of every optimization tag on one body.
 * @returns {boolean} Whether there is exactly one well-formed record with a real date and a safe relative evidence path.
 * @agent-optimization reviewed=2026-11-20; result=best-found; evidence=docs/architecture/function-telemetry.md#s1-implementation-evidence
 */
function validOptimization(lines) {
    if (lines.length !== 1) return false;
    const match =
        /^reviewed=(\d{4}-\d{2}-\d{2}); result=(best-found|candidate-rejected|candidate-adopted); evidence=([a-zA-Z0-9_./#-]+)$/.exec(
            lines[0]
        );
    if (!match) return false;
    const date = new Date(`${match[1]}T00:00:00Z`);
    if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== match[1]) return false;
    const reference = match[3];
    return !reference.startsWith('/') && !reference.split('/').includes('..') && /\.(md|json)(#|$)/.test(reference);
}

/**
 * Count the bodies in each identity group.
 *
 * @param {Array<object>} functions - Inventoried bodies.
 * @returns {Map<string, number>} The number of bodies per identity group.
 */
const groupSizes = (functions) => {
    const sizes = new Map();
    for (const entry of functions) sizes.set(entry.identityGroup, (sizes.get(entry.identityGroup) ?? 0) + 1);
    return sizes;
};

/**
 * Decide whether a candidate body is the same as its base body: same identity, same group multiplicity, text and
 * documentation.
 *
 * @param {object} entry - One candidate body.
 * @param {object | undefined} prior - The base body with the same identity, if any.
 * @param {{ previous: Map<string, number>, current: Map<string, number> }} groups - Group sizes in the base and candidate.
 * @returns {boolean} Whether the body is unchanged and needs no new record.
 */
const isUnchanged = (entry, prior, groups) =>
    Boolean(prior) &&
    groups.previous.get(entry.identityGroup) === groups.current.get(entry.identityGroup) &&
    prior.text === entry.text &&
    prior.documentation === entry.documentation;

/**
 * Require an attached optimization record for added/changed bodies or documentation, including nested helpers.
 * Syntax/identity uncertainty blocks the comparison. Unchanged source creates no migration baseline.
 * This in-memory proof does not replace trusted Git-base acquisition, emitted coverage or report review.
 *
 * @since 0.0.1
 * @param {string} before - The trusted base version of the file.
 * @param {string} after - The candidate version of the file.
 * @param {string} [file] - The repository path both versions belong to.
 * @returns {Array<object>} One finding per added or changed body without a valid record, or a single parse-blocked finding.
 * @example
 * const findings = inspectOptimizationChange(baseText, candidateText, 'src/run.ts');
 * @agent-optimization reviewed=2026-11-20; result=best-found; evidence=docs/architecture/function-telemetry.md#s1-implementation-evidence
 */
export function inspectOptimizationChange(before, after, file = 'source.ts') {
    const previous = inspectStructure(before, file);
    const current = inspectStructure(after, file);
    const findings = [];
    if (previous.diagnostics.length || current.diagnostics.length) {
        return [
            {
                file,
                rule: 'parse-blocked',
                message: 'Resolve source parse errors before asserting changed-function coverage.',
            },
        ];
    }
    const byIdentity = new Map(
        previous.functions.map(
            /**
             * Key a base body by its identity.
             *
             * @param {object} entry - One base body.
             * @returns {[string, object]} Its identity and the body.
             */
            (entry) => [entry.id, entry]
        )
    );
    const groups = { previous: groupSizes(previous.functions), current: groupSizes(current.functions) };
    for (const entry of current.functions) {
        if (isUnchanged(entry, byIdentity.get(entry.id), groups)) continue;
        if (!validOptimization(entry.optimization)) {
            findings.push({
                file,
                line: entry.line,
                name: entry.name,
                rule: 'optimization-record',
                message:
                    'Add one attached @agent-optimization reviewed=YYYY-MM-DD; result=best-found|candidate-rejected|candidate-adopted; evidence=<relative .md/.json report>. Benchmark any candidate against the current version before commit; do not invent evidence.',
            });
        }
    }
    return findings;
}
