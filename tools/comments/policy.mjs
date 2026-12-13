/**
 * @file tools/comments/policy.mjs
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

import { readFileSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import ts from 'typescript';

const CODE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const EXCLUDED_PREFIX =
    /^(?:Examples|examples|externals|graphify-out|\.amp|\.agents\/skills\/monitor-ci|\.claude|\.cursor|\.opencode|tests\/boundaries\/fixtures)\//;
const EXCLUDED_SEGMENT =
    /(?:^|\/)(?:node_modules|dist|out-tsc|coverage|test-output|test-results|playwright-report|\.nx|\.expo)(?:\/|$)/;
const TEST_FILE = /(?:^|\/)(?:tests?|__tests__)\/|(?:\.(?:test|spec|conformance)\.[cm]?[jt]sx?)$/;
const LICENSE_MARKER = 'DELETING THIS NOTICE AUTOMATICALLY VOIDS YOUR LICENSE.';
const SYNCED_MARKER = 'Synced from Resnovas/.github';
const EFFECT_BOUNDARY = /^\s*effect-boundary:\s+\S/;
const TS_EXPECT_ERROR = /^\s*@ts-expect-error\b/;

const DIRECTIVE = '/* @__PURE__ */';
const NO_STACK_TRACE_OPTIONS = /^\{\s*captureStackTrace\s*:\s*false\s*,?\s*\}$/;

/**
 * Report whether a statement imports the native `Effect` value binding from `effect`, unrenamed and not type-only.
 *
 * @param {ts.Statement} statement - One top-level statement.
 * @returns {boolean} Whether the statement brings the native `Effect` namespace into scope.
 */
const importsNativeEffect = (statement) => {
    if (!ts.isImportDeclaration(statement) || statement.moduleSpecifier.text !== 'effect') return false;
    if (statement.importClause?.isTypeOnly) return false;
    const imports = statement.importClause?.namedBindings;
    if (!imports || !ts.isNamedImports(imports)) return false;
    return imports.elements.some(
        /**
         * Keep the plain value import of `Effect`.
         *
         * @param {ts.ImportSpecifier} item - One named import.
         * @returns {boolean} Whether it is `Effect`, unrenamed and not type-only.
         */
        (item) => !item.isTypeOnly && !item.propertyName && item.name.text === 'Effect'
    );
};

/**
 * Report whether a call is exactly `Effect.fn('name')` or `Effect.fn('name', { captureStackTrace: false })`.
 *
 * @param {ts.CallExpression} factory - The inner call of a curried `Effect.fn(...)(...)` definition.
 * @param {ts.SourceFile} source - The parsed module, used to read node text.
 * @returns {boolean} Whether the factory is a named native `Effect.fn` with no other options.
 */
const isNamedEffectFn = (factory, source) => {
    const [name, options] = factory.arguments;
    if (factory.expression.getText(source) !== 'Effect.fn' || factory.questionDotToken) return false;
    if (!name || !ts.isStringLiteral(name) || !name.text.length) return false;
    return (
        factory.arguments.length === 1 ||
        (factory.arguments.length === 2 && NO_STACK_TRACE_OPTIONS.test(options.getText(source)))
    );
};

/**
 * Report whether the outer call passes an unmodified generator body and, optionally, one earlier pipeable constant.
 *
 * @param {ts.CallExpression} outer - The outer call of a curried `Effect.fn(...)(...)` definition.
 * @param {Set<string>} constants - Names of module-level constants initialized before this one.
 * @returns {boolean} Whether the body and optional pipeable match the native generator shape.
 */
const isGeneratorBody = (outer, constants) => {
    const [body, pipeable] = outer.arguments;
    if (!body || !ts.isFunctionExpression(body) || !body.asteriskToken || body.modifiers?.length) return false;
    return (
        outer.arguments.length === 1 ||
        (outer.arguments.length === 2 && ts.isIdentifier(pipeable) && constants.has(pipeable.text))
    );
};

/**
 * Find the offset of the exact outer directive on one const initializer, when it is a native Effect generator definition.
 *
 * @param {ts.Expression} outer - The const declaration's initializer.
 * @param {{ text: string, source: ts.SourceFile, constants: Set<string> }} scan - Module text, parsed module and earlier constants.
 * @returns {number | undefined} The directive's offset, or undefined when the initializer does not qualify.
 */
const directiveOffset = (outer, { text, source, constants }) => {
    if (!ts.isCallExpression(outer) || outer.questionDotToken || !ts.isCallExpression(outer.expression))
        return undefined;
    const trivia = text.slice(outer.pos, outer.getStart(source));
    if (trivia.trim() !== DIRECTIVE || !isNamedEffectFn(outer.expression, source)) return undefined;
    return isGeneratorBody(outer, constants) ? outer.pos + trivia.indexOf(DIRECTIVE) : undefined;
};

/**
 * Record qualifying directive offsets for one const statement, then remember its names as earlier constants.
 *
 * @param {ts.VariableStatement} statement - A module-level const statement.
 * @param {{ text: string, source: ts.SourceFile, constants: Set<string>, offsets: Set<number> }} scan - Shared scan state.
 * @returns {void} Nothing; the scan's offsets and constants are updated in place.
 */
const recordDeclarations = (statement, scan) => {
    for (const declaration of statement.declarationList.declarations) {
        const outer = declaration.initializer;
        if (!outer || !ts.isIdentifier(declaration.name)) continue;
        const offset = directiveOffset(outer, scan);
        if (offset !== undefined) scan.offsets.add(offset);
        scan.constants.add(declaration.name.text);
    }
};

/**
 * Locate exact outer compiler directives on module-level native Effect generator definitions.
 * Inspect only direct const initializers and previously initialized pipeable bindings: names inside functions cannot borrow the module import.
 *
 * @since 0.0.1
 * @param {string} text - Complete module text, including comment trivia.
 * @param {string} filename - Source path used for TS/TSX parsing.
 * @returns {Set<number>} Offsets of directives safe to exclude from the comment budget.
 * @example
 * pureDefinitionOffsets('const a = 1;', 'a.ts').size === 0;
 */
export const pureDefinitionOffsets = (text, filename) => {
    const offsets = new Set();
    if (!text.includes(DIRECTIVE)) return offsets;
    const source = ts.createSourceFile(filename, text, ts.ScriptTarget.Latest, true);
    if (source.parseDiagnostics.length) return offsets;
    const scan = { text, source, constants: new Set(), offsets };
    let native = false;
    for (const statement of source.statements) {
        native = native || importsNativeEffect(statement);
        if (!native || !ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const))
            continue;
        recordDeclarations(statement, scan);
    }
    return offsets;
};

/**
 * Normalize a file path to a workspace-relative POSIX string.
 *
 * @since 0.0.1
 * @param {string} filePath - An absolute or relative path.
 * @param {string} [root] - The workspace root, used to relativize absolute paths.
 * @returns {string} The path relative to the root, with forward slashes and no leading `./`.
 * @example
 * normalizeRelPath('/repo/packages/a.ts', '/repo'); // 'packages/a.ts'
 */
export const normalizeRelPath = (filePath, root) => {
    const rel = root && isAbsolute(filePath) ? relative(root, filePath) : filePath;
    return rel.replaceAll('\\', '/').replace(/^\.\//, '');
};

/**
 * Identify editable first-party JS/TS source files covered by the inline-comment ban.
 *
 * @since 0.0.1
 * @param {string} relativePath - A workspace-relative path.
 * @returns {boolean} Whether it is a JS/TS file outside vendored, generated, historical and fixture directories.
 * @example
 * isInScopeCommentFile('packages/runtime/src/host.ts'); // true
 */
export const isInScopeCommentFile = (relativePath) => {
    const normalized = relativePath.replaceAll('\\', '/').replace(/^\.\//, '');
    return CODE_FILE.test(normalized) && !EXCLUDED_PREFIX.test(normalized) && !EXCLUDED_SEGMENT.test(normalized);
};

/**
 * Detect files synced from Resnovas/.github whose contents are overwritten on house sync.
 *
 * @since 0.0.1
 * @param {string} text - The file's source text.
 * @returns {boolean} Whether one of its first 12 lines carries the house sync marker.
 * @example
 * isHouseSyncedSource('// Synced from Resnovas/.github templates/x.mjs.'); // true
 */
export const isHouseSyncedSource = (text) => text.split('\n', 12).join('\n').includes(SYNCED_MARKER);

/**
 * Determine whether a block comment is the licence header or a real JSDoc block.
 *
 * @param {string} value - The text inside the comment delimiters.
 * @param {string | undefined} raw - The full comment source, when the caller has it.
 * @returns {boolean} Whether the block comment is exempt.
 */
const isExemptBlock = (value, raw) => {
    if (value.includes(LICENSE_MARKER)) return true;
    const source = raw ?? `/*${value}*/`;
    return source.startsWith('/**') && !source.startsWith('/***') && source !== '/**/';
};

/**
 * Determine whether a line comment is an effect-boundary marker or a test-only `@ts-expect-error`.
 *
 * @param {string} value - The text after the `//` delimiter.
 * @param {string} filename - The workspace-relative file path.
 * @returns {boolean} Whether the line comment is exempt.
 */
const isExemptLine = (value, filename) => {
    if (EFFECT_BOUNDARY.test(value)) return true;
    const normalized = filename.replaceAll('\\', '/');
    return TEST_FILE.test(normalized) && TS_EXPECT_ERROR.test(value);
};

/**
 * Determine whether a comment is exempt under Eventiva's comment policy.
 *
 * @since 0.0.1
 * @param {{ type: string, value: string, raw?: string }} comment - The comment's kind, inner text and full source text.
 * @param {string} comment.type - `Line`, `Block` or `Shebang`.
 * @param {string} comment.value - The text inside the comment delimiters.
 * @param {string} [comment.raw] - The full comment source, including delimiters.
 * @param {{ filename?: string }} [options] - Where the comment lives.
 * @param {string} [options.filename] - The workspace-relative file path, used for the test-only `@ts-expect-error` exemption.
 * @returns {boolean} Whether the comment is a licence header, JSDoc, an effect-boundary marker, a shebang, or a test `@ts-expect-error`.
 * @example
 * isExemptComment({ type: 'Line', value: ' effect-boundary: vendor promise.' }); // true
 */
export const isExemptComment = ({ type, value, raw }, { filename = '' } = {}) => {
    if (/[@#]__PURE__/.test(value)) return false;
    if (type === 'Shebang') return true;
    if (type === 'Block') return isExemptBlock(value, raw);
    return type === 'Line' && isExemptLine(value, filename);
};

/**
 * Read a UTF-8 file, returning undefined only when it does not exist; every other error propagates.
 *
 * @since 0.0.1
 * @param {string} path - The file to read.
 * @returns {string | undefined} The file's text, or undefined when it does not exist.
 * @example
 * const ledger = readIfPresent('tools/comments/ratchet.json');
 */
export const readIfPresent = (path) => {
    try {
        return readFileSync(path, 'utf8');
    } catch (error) {
        if (error?.code === 'ENOENT') return undefined;
        throw error;
    }
};
