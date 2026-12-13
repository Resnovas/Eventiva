/**
 * @file tools/documentation/check.mjs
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

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/**
 * Exclude only upstream/history and reproducible output, never editable tests or declarations.
 *
 * @since 0.0.1
 * @param {string} path - A repository-relative path using forward slashes.
 * @returns {boolean} Whether the path is TypeScript source that the documentation contract covers.
 * @example
 * isEditableTypeScript('packages/schema/src/index.ts'); // true
 */
export const isEditableTypeScript = (path) =>
    /\.(?:[cm]?ts|tsx)$/.test(path) &&
    !/^(?:Examples|examples|externals|graphify-out|\.amp)\//.test(path) &&
    !/^\.(?:claude\/(?:skills|commands)|cursor\/commands)\//.test(path) &&
    !/(?:^|\/)(?:node_modules|dist|out-tsc|coverage|test-output|test-results|playwright-report|\.nx|\.expo)(?:\/|$)/.test(
        path
    );

/**
 * Reject placeholders and name-only paraphrases; semantic accuracy still requires human review.
 *
 * @since 0.0.1
 * @param {string} text - The raw JSDoc body, with or without leading `*` gutters and tags.
 * @param {string} [name] - The documented declaration's identifier, whose words do not count as information.
 * @returns {boolean} Whether the prose has at least two distinct words and one that does not just repeat the name.
 * @example
 * usefulDescription('Load the catalogue from storage.', 'loadCatalogue'); // true
 */
export const usefulDescription = (text, name = '') => {
    const prose = text
        .replace(/^\s*\*\s?/gm, '')
        .replace(/@(internal|public|private|protected|readonly|deprecated)\b\s*/g, '')
        .replace(/@[\w-]+[^\n]*/g, '')
        .replace(/[`{}]/g, '')
        .trim();
    if (/\b(?:todo|fixme|tbd|placeholder|documentation goes here)\b/i.test(prose)) return false;
    const words = prose.toLowerCase().match(/[a-z][a-z'-]*/g) ?? [];
    const names = new Set(
        name
            .replace(/([a-z])([A-Z])/g, '$1 $2')
            .toLowerCase()
            .match(/[a-z]+/g) ?? []
    );
    const informative = words.filter(
        /**
         * Keep words that add meaning beyond the declaration name and filler words.
         *
         * @param {string} word - One lower-case word from the description.
         * @returns {boolean} Whether the word is neither part of the name nor a filler word.
         */
        (word) => !names.has(word) && !['the', 'a', 'an', 'function', 'method', 'class', 'interface'].includes(word)
    );
    return words.length >= 2 && informative.length >= 1 && new Set(words).size >= 2;
};

/** The most syntax nodes one inspected file may hold; a larger tree fails rather than being inspected in part. */
const MAX_DOCUMENTATION_NODES = 5_000_000;

/** Recognizers for every callable, class and interface form that requires a contract. */
const documentedForms = [
    ts.isFunctionDeclaration,
    ts.isFunctionExpression,
    ts.isArrowFunction,
    ts.isMethodDeclaration,
    ts.isMethodSignature,
    ts.isConstructorDeclaration,
    ts.isGetAccessorDeclaration,
    ts.isSetAccessorDeclaration,
    ts.isClassDeclaration,
    ts.isClassExpression,
    ts.isInterfaceDeclaration,
    ts.isFunctionTypeNode,
    ts.isConstructorTypeNode,
    ts.isCallSignatureDeclaration,
    ts.isConstructSignatureDeclaration,
];

/**
 * Include executable and type-level callable syntax, including anonymous callbacks and accessors.
 *
 * @param {ts.Node} node - Any syntax node of the parsed file.
 * @returns {boolean} Whether the node is a callable, class or interface declaration that requires a contract.
 */
const needsDocumentation = (node) =>
    documentedForms.some(
        /**
         * Apply one form recognizer.
         *
         * @param {(node: ts.Node) => boolean} isForm - A TypeScript node-kind predicate.
         * @returns {boolean} Whether the node has that form.
         */
        (isForm) => isForm(node)
    );

/**
 * Climb out of parentheses, `as` and `satisfies` wrappers around a declaration.
 *
 * @param {ts.Node} node - A declaration selected by `needsDocumentation`.
 * @returns {ts.Node} The outermost wrapper expression, or the node itself.
 */
const unwrapExpression = (node) => {
    let owner = node;
    while (
        ts.isParenthesizedExpression(owner.parent) ||
        ts.isAsExpression(owner.parent) ||
        ts.isSatisfiesExpression(owner.parent)
    )
        owner = owner.parent;
    return owner;
};

/**
 * Find the variable statement, variable or property a declaration initializes.
 *
 * @param {ts.Node} owner - The unwrapped declaration.
 * @returns {ts.Node | undefined} The single-declaration statement, the variable or the property, or undefined when the
 * declaration initializes none of them.
 */
const initializedOwner = (owner) => {
    const parent = owner.parent;
    if (ts.isVariableDeclaration(parent) && (parent.initializer === owner || parent.type === owner))
        return parent.parent.declarations.length === 1 ? parent.parent.parent : parent;
    if ((ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) && parent.initializer === owner)
        return parent;
    return undefined;
};

/**
 * Find the type alias, property signature or parameter whose type a declaration is.
 *
 * @param {ts.Node} owner - The unwrapped declaration.
 * @returns {ts.Node} The alias, signature or parameter, or the declaration itself.
 */
const typedOwner = (owner) =>
    (ts.isTypeAliasDeclaration(owner.parent) || ts.isPropertySignature(owner.parent) || ts.isParameter(owner.parent)) &&
    owner.parent.type === owner
        ? owner.parent
        : owner;

/**
 * A binding's doc describes its direct initializer, not arbitrary callbacks nested inside it.
 *
 * @param {ts.Node} node - A declaration selected by `needsDocumentation`.
 * @returns {ts.Node} The statement, property, alias or parameter whose leading comment documents the node, or the node itself.
 */
const documentationOwner = (node) => {
    const owner = unwrapExpression(node);
    return initializedOwner(owner) ?? typedOwner(owner);
};

/**
 * Select only the adjacent contract, allowing the required vendor-boundary marker between it and its owner.
 *
 * @param {ts.Node} node - A declaration selected by `needsDocumentation`.
 * @param {ts.SourceFile} source - The parsed file that holds the node.
 * @param {string} text - The full source text the file was parsed from.
 * @returns {ts.CommentRange | undefined} The range of the JSDoc block directly above the owner, or undefined when none is attached.
 */
const documentationRange = (node, source, text) => {
    const owner = documentationOwner(node);
    const ranges = [
        ...(ts.getLeadingCommentRanges(text, owner.pos) ?? []),
        ...(ts.getTrailingCommentRanges(text, owner.pos) ?? []),
    ].sort(
        /**
         * Order comment ranges by where they start in the file.
         *
         * @param {ts.CommentRange} a - The first range to compare.
         * @param {ts.CommentRange} b - The second range to compare.
         * @returns {number} A negative number when `a` starts first, positive when `b` does.
         */
        (a, b) => a.pos - b.pos
    );
    const last = ranges.findLast(
        /**
         * Skip vendor-boundary markers so the comment above them is found.
         *
         * @param {ts.CommentRange} range - One leading or trailing comment of the owner.
         * @returns {boolean} Whether the comment is anything other than an `effect-boundary` marker.
         */
        (range) => !/^\/\/\s*effect-boundary:/.test(text.slice(range.pos, range.end))
    );
    return last &&
        text.slice(last.pos, last.end).startsWith('/**') &&
        text
            .slice(last.end, owner.getStart(source))
            .replace(/\/\/\s*effect-boundary:[^\r\n]*/g, '')
            .trim() === ''
        ? last
        : undefined;
};

/**
 * List a node's direct children with `forEachChild`, in source order.
 *
 * @param {ts.Node} node - The parent node.
 * @returns {Array<ts.Node>} Its AST children.
 */
const astChildren = (node) => {
    const children = [];
    ts.forEachChild(
        node,
        /**
         * Collect one child; returning nothing keeps `forEachChild` iterating.
         *
         * @param {ts.Node} child - One direct child.
         * @returns {void} Nothing.
         */
        (child) => {
            children.push(child);
        }
    );
    return children;
};

/**
 * Gather every declaration that needs a contract, depth first in source order, on an explicit stack capped at
 * {@link MAX_DOCUMENTATION_NODES} nodes.
 *
 * @param {ts.SourceFile} source - The parsed file.
 * @returns {Array<ts.Node>} The declarations, parents before the declarations nested in them.
 */
const collectDeclarations = (source) => {
    const declarations = [];
    const stack = [source];
    let visited = 0;
    for (; stack.length > 0 && visited < MAX_DOCUMENTATION_NODES; visited += 1) {
        const node = stack.pop();
        if (needsDocumentation(node)) declarations.push(node);
        stack.push(...astChildren(node).reverse());
    }
    if (stack.length > 0)
        throw new Error(`Documentation scan of ${source.fileName} exceeded ${MAX_DOCUMENTATION_NODES} syntax nodes`);
    return declarations;
};

/**
 * List the text of every non-JSDoc token below a node in source order, so editing docs keeps a finding's id stable.
 * The walk uses an explicit stack capped at {@link MAX_DOCUMENTATION_NODES} nodes.
 *
 * @param {ts.Node} node - The declaration whose tokens are collected.
 * @param {ts.SourceFile} source - The parsed file that holds the node.
 * @returns {Array<string>} The token texts.
 */
const codeTokens = (node, source) => {
    const tokens = [];
    const stack = [node];
    let visited = 0;
    for (; stack.length > 0 && visited < MAX_DOCUMENTATION_NODES; visited += 1) {
        const child = stack.pop();
        if (child.kind === ts.SyntaxKind.JSDocComment) continue;
        if (!ts.isToken(child)) stack.push(...child.getChildren(source).toReversed());
        else if (child.kind !== ts.SyntaxKind.EndOfFileToken) tokens.push(child.getText(source));
    }
    if (stack.length > 0)
        throw new Error(`Token fingerprint in ${source.fileName} exceeded ${MAX_DOCUMENTATION_NODES} syntax nodes`);
    return tokens;
};

/**
 * List the scanner tokens of a node's text, JSDoc included, as older trusted history fingerprinted them.
 *
 * @param {ts.Node} node - The declaration whose tokens are collected.
 * @param {ts.SourceFile} source - The parsed file that holds the node.
 * @returns {Array<string>} The token texts.
 */
const legacyTokens = (node, source) => {
    const tokens = [];
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, source.languageVariant, node.getText(source));
    while (scanner.scan() !== ts.SyntaxKind.EndOfFileToken) tokens.push(scanner.getTokenText());
    return tokens;
};

/**
 * Choose the node whose name a declaration borrows: a function or constructor type names itself when it types a
 * parameter or variable, otherwise its documentation owner does.
 *
 * @param {ts.Node} node - A declaration that needs a contract.
 * @returns {ts.Node} The node to read a name from.
 */
const namingOwner = (node) =>
    (ts.isFunctionTypeNode(node) || ts.isConstructorTypeNode(node)) &&
    (ts.isParameter(node.parent) || ts.isVariableDeclaration(node.parent))
        ? node
        : documentationOwner(node);

/**
 * Name a declaration from itself, its documentation owner, or the owner's first variable.
 *
 * @param {ts.Node} node - A declaration that needs a contract.
 * @param {ts.SourceFile} source - The parsed file that holds the node.
 * @returns {string} The declaration's name, or `<anonymous>`.
 */
const declarationName = (node, source) => {
    const owner = namingOwner(node);
    return (
        node.name?.getText(source) ??
        owner.name?.getText(source) ??
        owner.declarationList?.declarations[0]?.name.getText(source) ??
        '<anonymous>'
    );
};

/**
 * Record one parse-error finding per diagnostic; these carry no id.
 *
 * @param {string} file - The repository-relative path recorded on every finding.
 * @param {ts.SourceFile} source - The parsed file.
 * @returns {Array<{ file: string, line: number, kind: string, name: string, rule: string }>} The parse-error findings.
 */
const parseFindings = (file, source) =>
    source.parseDiagnostics.map(
        /**
         * Describe one parse diagnostic as a finding.
         *
         * @param {ts.Diagnostic} diagnostic - One parse diagnostic.
         * @returns {{ file: string, line: number, kind: string, name: string, rule: string }} The finding.
         */
        (diagnostic) => ({
            file,
            line: source.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1,
            kind: 'Syntax',
            name: '',
            rule: 'parse-error',
        })
    );

/**
 * Inspect the same declarations in both modes; the internal legacy option exists only for trusted-history reconciliation.
 *
 * @since 0.0.1
 * @param {string} file - The repository-relative path recorded on every finding and hashed into its id.
 * @param {string} text - The TypeScript source to parse.
 * @param {object} [options] - How finding ids are fingerprinted.
 * @param {boolean} [options.internalLegacyFingerprint] - Hash scanner tokens, including JSDoc, as older trusted history did; defaults to false.
 * @returns {Array<{ id?: string, file: string, line: number, kind: string, name: string, rule: string }>} One finding per parse error, undocumented declaration or uninformative description.
 * @example
 * const findings = inspectSource('src/a.ts', 'export const a = () => 1;');
 */
export const inspectSource = (file, text, { internalLegacyFingerprint = false } = {}) => {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const declarations = collectDeclarations(source);
    const contracts = new Map(
        declarations.map(
            /**
             * Pair a declaration with its attached JSDoc range.
             *
             * @param {ts.Node} node - A declaration that needs a contract.
             * @returns {[ts.Node, ts.CommentRange | undefined]} The declaration and its JSDoc range, if any.
             */
            (node) => [node, documentationRange(node, source, text)]
        )
    );
    const findings = parseFindings(file, source);
    const occurrences = new Map();
    /**
     * Record a finding whose id is a stable hash of the declaration's code tokens, numbered per duplicate.
     *
     * @param {ts.Node} node - The declaration being reported.
     * @param {string} rule - Either `missing-jsdoc` or `review-jsdoc`.
     * @param {string} name - The declaration's name, or `<anonymous>`.
     * @returns {void} Nothing; the finding is appended.
     */
    const report = (node, rule, name) => {
        const tokens = internalLegacyFingerprint ? legacyTokens(node, source) : codeTokens(node, source);
        const hash = createHash('sha256')
            .update(JSON.stringify([file, node.kind, name, rule, tokens]))
            .digest('hex');
        const occurrence = occurrences.get(hash) ?? 0;
        occurrences.set(hash, occurrence + 1);
        findings.push({
            id: `${hash}:${occurrence}`,
            file,
            line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
            kind: ts.SyntaxKind[node.kind],
            name,
            rule,
        });
    };
    for (const node of declarations) {
        const name = declarationName(node, source);
        const attached = contracts.get(node);
        const doc = attached ? text.slice(attached.pos + 3, attached.end - 2) : '';
        if (!doc || /@file\b/.test(doc)) report(node, 'missing-jsdoc', name);
        else if (!usefulDescription(doc, name)) report(node, 'review-jsdoc', name);
    }
    return findings;
};

/**
 * Enumerate Git-visible source, including new files, without traversing ignored builds or upstream trees.
 *
 * @since 0.0.1
 * @param {string} root - The repository root to list with `git ls-files`.
 * @returns {{ checked: number, findings: object[] }} How many files were read and every finding from `inspectSource`.
 * @example
 * const { checked, findings } = inspectRepository(process.cwd());
 */
export const inspectRepository = (root) => {
    const paths = [
        ...new Set(
            execFileSync(
                'git',
                [
                    'ls-files',
                    '-z',
                    '--cached',
                    '--others',
                    '--exclude-standard',
                    '--',
                    '*.ts',
                    '*.tsx',
                    '*.mts',
                    '*.cts',
                    ':!:Examples/**',
                    ':!:examples/**',
                    ':!:externals/**',
                ],
                { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }
            ).split('\0')
        ),
    ]
        .filter(isEditableTypeScript)
        .sort();
    const findings = [];
    let checked = 0;
    for (const file of paths) {
        let text;
        try {
            text = readFileSync(join(root, file), 'utf8');
        } catch (error) {
            if (error.code === 'ENOENT') continue;
            throw error;
        }
        checked += 1;
        findings.push(...inspectSource(file, text));
    }
    return { checked, findings };
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const result = inspectRepository(resolve(dirname(fileURLToPath(import.meta.url)), '../..'));
    if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
    else {
        for (const finding of result.findings)
            console.log(`${finding.file}:${finding.line} ${finding.rule} ${finding.kind} ${finding.name}`);
        console.log(
            `Documentation: ${result.checked} editable TypeScript files; ${result.findings.length} findings (missing docs and heuristic review candidates). No baseline or suppressions applied.`
        );
    }
    process.exitCode = result.findings.length === 0 ? 0 : 1;
}
