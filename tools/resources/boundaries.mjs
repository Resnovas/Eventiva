/**
 * @file tools/resources/boundaries.mjs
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
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const forbidden =
    /^(?:@effect\/sql(?:-|\/|$)|@eventiva\/integrations\.sql(?:\/|$)|@neondatabase\/|pg(?:-|\/|$)|postgres(?:\/|$)|mysql2?(?:\/|$)|mariadb(?:\/|$)|better-sqlite3(?:\/|$)|sqlite3?(?:\/|$)|expo-sqlite(?:\/|$)|(?:node:|bun:)?sqlite$|(?:node:)?(?:net|tls|dgram|http|https)$|drizzle-orm(?:\/|$)|knex(?:\/|$)|kysely(?:\/|$)|@prisma\/|sequelize(?:\/|$)|mssql(?:\/|$))/;
const privileged = new Set(['ResourceDriver', 'ResourceProvider']);
const ignored = new Set([
    'node_modules',
    'dist',
    'out-tsc',
    'test-output',
    'test-results',
    'playwright-report',
    '.expo',
    '.git',
    '.nx',
    'examples',
]);
const source = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const MAX_WALK_ENTRIES = 1_000_000;
const MAX_AST_NODES = 5_000_000;
const MAX_GRAPH_STEPS = 5_000_000;
/**
 * List every file below a directory, skipping build output, dependencies and archived examples.
 * Walks an explicit stack of directory listings in listing order; more than `MAX_WALK_ENTRIES` steps raises an error.
 *
 * @param {string} directory - The directory to walk; a missing directory yields no files.
 * @returns {string[]} The joined paths of every file found, depth first.
 */
const files = (directory) => {
    const found = [];
    if (!existsSync(directory)) return found;
    const frames = [{ directory, entries: readdirSync(directory, { withFileTypes: true }), index: 0 }];
    for (let step = 0; step < MAX_WALK_ENTRIES && frames.length > 0; step += 1) {
        const frame = frames.at(-1);
        if (frame.index === frame.entries.length) {
            frames.pop();
            continue;
        }
        const entry = frame.entries[frame.index];
        frame.index += 1;
        if (ignored.has(entry.name)) continue;
        const path = join(frame.directory, entry.name);
        if (!entry.isDirectory()) found.push(path);
        else if (existsSync(path))
            frames.push({ directory: path, entries: readdirSync(path, { withFileTypes: true }), index: 0 });
    }
    if (frames.length > 0) throw new Error(`Workspace walk exceeded ${MAX_WALK_ENTRIES} steps`);
    return found;
};

/**
 * List a syntax node's direct children in source order.
 *
 * @param {ts.Node} node - The parent node.
 * @returns {ts.Node[]} Its children, as `ts.forEachChild` yields them.
 */
const childNodes = (node) => {
    const children = [];
    ts.forEachChild(
        node,
        /**
         * Append one child in source order; returning nothing keeps the iteration going.
         *
         * @param {ts.Node} child - A direct child of the node.
         */
        (child) => {
            children.push(child);
        }
    );
    return children;
};

/**
 * Visit a syntax tree in pre-order over an explicit stack, letting the visitor prune or narrow the descent.
 * More than `MAX_AST_NODES` visits raises an error.
 *
 * @param {ts.Node} root - The subtree root.
 * @param {(node: ts.Node) => ts.Node[] | undefined} inspect - Called on each node; returns the nodes to descend into, or nothing for every child.
 */
const walkTree = (root, inspect) => {
    const stack = [root];
    for (let visited = 0; visited < MAX_AST_NODES && stack.length > 0; visited += 1) {
        const node = stack.pop();
        const next = inspect(node) ?? childNodes(node);
        for (let index = next.length - 1; index >= 0; index -= 1) stack.push(next[index]);
    }
    if (stack.length > 0) throw new Error(`Syntax walk exceeded ${MAX_AST_NODES} nodes`);
};

/**
 * Detect a dynamic `import()` or a `require` call.
 *
 * @param {ts.Node} node - The node to inspect.
 * @returns {boolean} Whether the node is a module-loading call.
 */
const isLoaderCall = (node) =>
    ts.isCallExpression(node) &&
    (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'));

/**
 * Find the module specifier a node loads: an import or re-export, an import type, `import =` or a loading call's first argument.
 *
 * @param {ts.Node} node - The node to inspect.
 * @returns {ts.Expression | undefined} The specifier expression, or nothing when the node loads no module.
 */
const loadedSpecifier = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier)
        return node.moduleSpecifier;
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference))
        return node.moduleReference.expression;
    return isLoaderCall(node) ? node.arguments[0] : undefined;
};

/**
 * Report every module specifier a source file loads: imports, re-exports, import types, `import =` and `import()` or `require` calls.
 *
 * @param {ts.SourceFile} ast - The parsed source file to walk.
 * @param {(specifier: ts.Expression, node: ts.Node) => void} dependency - Called with each specifier expression and the node that loads it.
 */
const references = (ast, dependency) => {
    walkTree(
        ast,
        /**
         * Report the specifier this node loads, if any, and descend into every child.
         *
         * @param {ts.Node} node - The syntax node to inspect.
         * @returns {undefined} Nothing, so the walk visits every child.
         */
        (node) => {
            const specifier = loadedSpecifier(node);
            if (specifier) dependency(specifier, node);
            return undefined;
        }
    );
};

/**
 * List every module a source file loads, in source order.
 *
 * @param {ts.SourceFile} ast - The parsed source file.
 * @returns {Array<{ specifier: ts.Expression, node: ts.Node }>} Each specifier with the node that loads it.
 */
const moduleLoads = (ast) => {
    const loads = [];
    references(
        ast,
        /**
         * Keep one load for later processing.
         *
         * @param {ts.Expression} specifier - The expression naming the loaded module.
         * @param {ts.Node} node - The node that loads it.
         */
        (specifier, node) => {
            loads.push({ specifier, node });
        }
    );
    return loads;
};
/**
 * Choose the compiler options that resolve a file's imports: the caller's overrides, else the nearest tsconfig.
 *
 * @param {string} root - The repository root, where `tsconfig.base.json` is the fallback.
 * @param {string} path - The file whose imports will be resolved.
 * @param {ts.CompilerOptions | undefined} overrides - Options that replace any discovered configuration.
 * @returns {ts.CompilerOptions} The overrides, the parsed nearest configuration, or empty options when none exists.
 */
const optionsFor = (root, path, overrides) => {
    if (overrides) return overrides;
    const config =
        ts.findConfigFile(dirname(path), ts.sys.fileExists, 'tsconfig.json') ??
        ts.findConfigFile(root, ts.sys.fileExists, 'tsconfig.base.json');
    return config
        ? ts.parseJsonConfigFileContent(ts.readConfigFile(config, ts.sys.readFile).config, ts.sys, dirname(config))
              .options
        : {};
};

/**
 * Find the emitted declaration file behind every package export, the public surface consumers type against.
 *
 * @param {string} root - The repository root whose `packages` directory holds the manifests.
 * @returns {string[]} The absolute path of each export's `types` target.
 */
const declarationEntries = (root) =>
    files(join(root, 'packages'))
        .filter(
            /**
             * Keep only package manifests.
             *
             * @param {string} path - One file below `packages`.
             * @returns {boolean} Whether it is a `package.json`.
             */
            (path) => path.endsWith('/package.json')
        )
        .flatMap(
            /**
             * Read a manifest's exports and resolve each declared `types` target beside it.
             *
             * @param {string} path - The manifest's path.
             * @returns {string[]} The resolved declaration paths it exports.
             */
            (path) => {
                const manifest = JSON.parse(readFileSync(path, 'utf8'));
                return Object.values(manifest.exports ?? {}).flatMap(
                    /**
                     * Resolve one export condition object's declaration target.
                     *
                     * @param {unknown} target - One value of the manifest's `exports` map.
                     * @returns {string[]} Its resolved `types` path, or nothing for a string or untyped export.
                     */
                    (target) =>
                        typeof target === 'object' && target.types ? [resolve(dirname(path), target.types)] : []
                );
            }
        );

/**
 * Drop the source export condition so resolution lands on emitted declarations.
 *
 * @param {ts.CompilerOptions} options - The resolving file's compiler options.
 * @returns {ts.CompilerOptions} A copy without the `@eventiva/source` custom condition.
 */
const declarationOptions = (options) => ({
    ...options,
    customConditions: (options.customConditions ?? []).filter(
        /**
         * Drop the source condition so resolution lands on emitted declarations.
         *
         * @param {string} condition - One configured custom export condition.
         * @returns {boolean} Whether it is anything other than `@eventiva/source`.
         */
        (condition) => condition !== '@eventiva/source'
    ),
});

/**
 * Resolve one module specifier from a file, against emitted declarations when auditing them.
 *
 * @param {string} name - The module specifier text.
 * @param {string} path - The importing file.
 * @param {ts.CompilerOptions} options - The importing file's compiler options.
 * @param {boolean} declarations - Whether to resolve without the source condition.
 * @returns {ts.ResolvedModuleFull | undefined} The resolved module, or nothing when resolution fails.
 */
const resolveModule = (name, path, options, declarations) =>
    ts.resolveModuleName(name, path, declarations ? declarationOptions(options) : options, ts.sys).resolvedModule;

/**
 * Detect a specifier that must resolve inside the workspace: relative, absolute or an `@eventiva/` package.
 *
 * @param {string} name - The module specifier text.
 * @returns {boolean} Whether an unresolved specifier is a workspace failure.
 */
const isWorkspaceSpecifier = (name) => name.startsWith('.') || name.startsWith('@eventiva/') || isAbsolute(name);

/**
 * Detect an emitted declaration path.
 *
 * @param {string} path - A resolved file path.
 * @returns {boolean} Whether it is a `.d.ts`, `.d.cts` or `.d.mts` file.
 */
const isDeclarationFile = (path) => /\.d\.[cm]?ts$/.test(path);

/**
 * Name the workspace package a file belongs to, treating each integration as its own package.
 *
 * @param {string} root - The repository root.
 * @param {string} path - An absolute file path.
 * @returns {string | undefined} A key such as `runtime` or `integrations/sql`, or nothing outside `packages`.
 */
const packageOf = (root, path) => relative(root, path).match(/^packages\/(integrations\/[^/]+|[^/]+)\//)?.[1];

/**
 * Name the vendor package a resolved file belongs to, the last `node_modules` segment of its path.
 *
 * @param {string} path - An absolute resolved file path.
 * @returns {string | undefined} A bare or scoped package name, or nothing for a first-party file.
 */
const vendorOf = (path) => {
    const parts = path.split('/node_modules/');
    if (parts.length < 2) return undefined;
    const [scope, name] = (parts.at(-1) ?? '').split('/');
    return scope?.startsWith('@') ? `${scope}/${name}` : scope;
};

/**
 * Start visiting one file of the resource-rooted graph: report a re-entered file as a cycle, skip a seen one, report a
 * missing declaration, and otherwise mark it active and stack its loads for processing.
 *
 * @param {object} state - The graph audit's settings and accumulated results.
 * @param {Array<object>} frames - The stack of files being visited.
 * @param {string} file - The file to visit.
 * @param {string[]} chain - The root-relative import chain that reached it, for reporting.
 */
const enterGraphFile = (state, frames, file, chain) => {
    const path = resolve(file);
    if (state.active.has(path)) {
        state.findings.push({
            path: relative(state.root, path),
            reason: 'Resolved dependency cycle',
            chain: chain.slice(chain.indexOf(relative(state.root, path))),
        });
        return;
    }
    if (state.seen.has(path)) return;
    state.seen.add(path);
    if (state.declarations && !existsSync(path)) {
        state.findings.push({ path: relative(state.root, path), reason: 'Missing emitted public declaration', chain });
        return;
    }
    state.active.add(path);
    const ast = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
    const options = optionsFor(state.root, path, state.compilerOptions);
    frames.push({ path, chain, options, loads: moduleLoads(ast), index: 0 });
};

/**
 * Resolve one load of a graph file, reporting a nonliteral specifier, a direct SQL driver from an SQL-free package, or an
 * unresolved workspace specifier.
 *
 * @param {object} state - The graph audit's settings and accumulated results.
 * @param {{ path: string, chain: string[], options: ts.CompilerOptions }} frame - The file being visited.
 * @param {ts.Expression} specifier - The expression naming the loaded module.
 * @returns {{ name: string, owner: string | undefined, target: string } | undefined} The resolved load, or nothing when it stops here.
 */
const resolveGraphLoad = (state, frame, specifier) => {
    const from = relative(state.root, frame.path);
    if (!ts.isStringLiteralLike(specifier)) {
        state.findings.push({ path: from, reason: 'Nonliteral dependency', chain: frame.chain });
        return undefined;
    }
    const name = specifier.text;
    const owner = packageOf(state.root, frame.path);
    if (state.sqlFree.includes(owner) && forbidden.test(name)) {
        state.findings.push({
            path: from,
            reason: 'Resource package reaches SQL driver',
            chain: [...frame.chain, name],
        });
        return undefined;
    }
    const resolved = resolveModule(name, frame.path, frame.options, state.declarations);
    if (!resolved) {
        if (isWorkspaceSpecifier(name))
            state.findings.push({ path: from, reason: `Unresolved workspace dependency: ${name}`, chain: frame.chain });
        return undefined;
    }
    return { name, owner, target: resolve(resolved.resolvedFileName) };
};

/**
 * Name why a resolved load must not be followed: an SQL vendor from an SQL-free package, or reference-only upstream source.
 *
 * @param {object} state - The graph audit's settings.
 * @param {string | undefined} owner - The importing file's package.
 * @param {string} target - The resolved file.
 * @returns {string | undefined} The finding reason, or nothing when the load may continue.
 */
const blockedGraphTarget = (state, owner, target) => {
    const vendor = vendorOf(target);
    if (state.sqlFree.includes(owner) && vendor && forbidden.test(vendor)) return 'Resource package reaches SQL driver';
    if (relative(state.root, target).split(/[\\/]/)[0] === 'externals')
        return 'Executable/type dependency reaches reference-only upstream source';
    return undefined;
};

/**
 * Check one resolved load of a graph file: report forbidden targets and reverse package edges, record the first-party edge,
 * and name the file to follow next.
 *
 * @param {object} state - The graph audit's settings and accumulated results.
 * @param {{ path: string, chain: string[] }} frame - The file being visited.
 * @param {{ owner: string | undefined, target: string }} load - The resolved load.
 * @returns {{ target: string, chain: string[] } | undefined} The file to visit with its chain, or nothing when the load stops here.
 */
const followGraphLoad = (state, frame, load) => {
    const from = relative(state.root, frame.path);
    const { owner, target } = load;
    const destination = packageOf(state.root, target);
    const next = [...frame.chain, relative(state.root, target)];
    const blocked = blockedGraphTarget(state, owner, target);
    if (blocked) {
        state.findings.push({ path: from, reason: blocked, chain: next });
        return undefined;
    }
    if (destination && state.permitted[owner] && !state.permitted[owner].includes(destination))
        state.findings.push({ path: from, reason: `Reverse package edge: ${owner} -> ${destination}`, chain: next });
    if (target.includes('/node_modules/')) return undefined;
    if (state.declarations && !isDeclarationFile(target)) {
        state.findings.push({
            path: from,
            reason: 'Emitted declaration dependency resolves to non-declaration source',
            chain: next,
        });
        return undefined;
    }
    state.edges.push([from, relative(state.root, target)]);
    return { target, chain: next };
};

/**
 * Walk one entry's resolved dependencies depth first over an explicit stack of files, in load order, recording edges,
 * cycles and forbidden package edges. More than `MAX_GRAPH_STEPS` steps raises an error.
 *
 * @param {object} state - The graph audit's settings and accumulated results.
 * @param {string} entry - The absolute entry file.
 * @param {string[]} chain - The entry's root-relative chain.
 */
const traverseGraph = (state, entry, chain) => {
    const frames = [];
    enterGraphFile(state, frames, entry, chain);
    for (let step = 0; step < MAX_GRAPH_STEPS && frames.length > 0; step += 1) {
        const frame = frames.at(-1);
        if (frame.index === frame.loads.length) {
            state.active.delete(frame.path);
            frames.pop();
            continue;
        }
        const { specifier } = frame.loads[frame.index];
        frame.index += 1;
        const load = resolveGraphLoad(state, frame, specifier);
        const next = load && followGraphLoad(state, frame, load);
        if (next) enterGraphFile(state, frames, next.target, next.chain);
    }
    if (frames.length > 0) throw new Error(`Dependency graph walk exceeded ${MAX_GRAPH_STEPS} steps`);
};

/**
 * Resource-rooted resolved graph audit, not a replacement for the coordinator's complete Nx/TS graph gate.
 *
 * @since 0.0.1
 * @param {string} root - The repository root every reported path is relative to.
 * @param {object} [options] - Which entries to start from and which package edges are allowed.
 * @param {string[]} [options.entries] - Root-relative files to start from; defaults to the three resource modules.
 * @param {ts.CompilerOptions} [options.compilerOptions] - Options that replace each file's discovered tsconfig.
 * @param {boolean} [options.declarations] - Audit emitted `.d.ts` files instead of source, ignoring the source condition.
 * @param {Record<string, string[]>} [options.permitted] - For each package, the packages it may depend on.
 * @param {string[]} [options.sqlFree] - Packages that may never load an SQL, database or network driver, even a vendor one; defaults to contracts and runtime.
 * @returns {{ scanned: number, edges: string[][], findings: object[] }} How many files were visited, the resolved first-party edges and every violation with its import chain.
 * @example
 * const { findings } = checkResourceGraph(process.cwd());
 */
export const checkResourceGraph = (
    root,
    {
        entries = [
            'packages/contracts/src/resource.ts',
            'packages/runtime/src/resource.ts',
            'packages/integrations/sql/src/resource.ts',
        ],
        compilerOptions,
        declarations = false,
        permitted = {
            contracts: ['contracts'],
            runtime: ['contracts', 'runtime'],
            'integrations/sql': ['contracts', 'integrations/sql'],
        },
        sqlFree = ['contracts', 'runtime'],
    } = {}
) => {
    const state = {
        root,
        compilerOptions,
        declarations,
        permitted,
        sqlFree,
        findings: [],
        seen: new Set(),
        active: new Set(),
        edges: [],
    };
    for (const path of entries) traverseGraph(state, resolve(root, path), [relative(root, resolve(root, path))]);
    return { scanned: state.seen.size, edges: state.edges, findings: state.findings };
};

/**
 * Closed paths include type-only and manifest edges; a shared dependency is not a cycle.
 * The depth-first search runs over an explicit stack; more than `MAX_GRAPH_STEPS` steps raises an error.
 *
 * @since 0.0.1
 * @param {Array<[string, string]>} edges - Directed `[from, to]` pairs, file or package names.
 * @returns {string[][]} Each cycle found, as the node sequence that returns to its first node.
 * @example
 * const cycles = dependencyCycles([['a', 'b'], ['b', 'a']]);
 */
export const dependencyCycles = (edges) => {
    const adjacency = new Map();
    for (const [from, to] of edges) {
        if (!adjacency.has(from)) adjacency.set(from, new Set());
        adjacency.get(from).add(to);
    }
    const done = new Set();
    const active = new Set();
    const cycles = [];
    const frames = [];
    /**
     * Enter a node: record a cycle when it is still on the current path, skip it when finished, else stack it.
     *
     * @param {string} node - The node to explore.
     * @param {string[]} path - The nodes on the current path before this one.
     */
    const enter = (node, path) => {
        if (active.has(node)) {
            cycles.push([...path.slice(path.indexOf(node)), node]);
            return;
        }
        if (done.has(node)) return;
        active.add(node);
        frames.push({ node, path, next: [...(adjacency.get(node) ?? [])], index: 0 });
    };
    for (const node of adjacency.keys()) {
        enter(node, []);
        for (let step = 0; step < MAX_GRAPH_STEPS && frames.length > 0; step += 1) {
            const frame = frames.at(-1);
            if (frame.index === frame.next.length) {
                active.delete(frame.node);
                done.add(frame.node);
                frames.pop();
                continue;
            }
            frame.index += 1;
            enter(frame.next[frame.index - 1], [...frame.path, frame.node]);
        }
        if (frames.length > 0) throw new Error(`Cycle search exceeded ${MAX_GRAPH_STEPS} steps`);
    }
    return cycles;
};

/**
 * EVE-263, reviewed by Jonathan on 2026-12-13. Pin each complete iterative walk, including its limits,
 * descriptor checks, helper calls and error propagation. Structural changes require a fresh owner review.
 */
const reflectionPins = new Map([
    [
        'packages/runtime/src/invocation.ts',
        {
            binding: 'child',
            reader: 'stepJson',
            end: 'canonicalJson',
            digest: 'fac8b52fd48e635babc172b313bd43176b8a2f64115552f26b4310c085ec026e',
        },
    ],
    [
        'packages/contracts/src/storage.ts',
        {
            binding: 'member',
            reader: 'admitMember',
            end: 'JsonDocument',
            digest: '00242a3fc609c198308614f139e844f3c005df0cbcef766537c6de5a2db6553a',
        },
    ],
]);
/**
 * Serialise a syntax subtree as nested `[kind, flags, children or leaf text]` tuples, ignoring comments and whitespace.
 * Builds the tuples bottom up over an explicit stack; more than `MAX_AST_NODES` steps raises an error.
 *
 * @param {ts.Node} node - The subtree root.
 * @param {ts.SourceFile} ast - The source file the node belongs to, for leaf text.
 * @returns {Array<unknown>} The structural shape used in the reviewed validator digest.
 */
const astShape = (node, ast) => {
    const frames = [{ node, kids: childNodes(node), index: 0, children: [] }];
    let shape;
    for (let step = 0; step < MAX_AST_NODES && frames.length > 0; step += 1) {
        const frame = frames.at(-1);
        if (frame.index < frame.kids.length) {
            const child = frame.kids[frame.index];
            frame.index += 1;
            frames.push({ node: child, kids: childNodes(child), index: 0, children: [] });
            continue;
        }
        frames.pop();
        shape = [frame.node.kind, frame.node.flags, frame.children.length ? frame.children : frame.node.getText(ast)];
        if (frames.length > 0) frames.at(-1).children.push(shape);
    }
    if (frames.length > 0) throw new Error(`Syntax shape exceeded ${MAX_AST_NODES} nodes`);
    return shape;
};
/**
 * Check an `unknown` keyword types the approved binding initialised from `descriptor.value`.
 *
 * @param {ts.Node} binding - The keyword's parent.
 * @param {ts.Node} node - The `unknown` keyword.
 * @param {ts.SourceFile} ast - The parsed file containing it.
 * @param {string} name - Local name approved for this reader.
 * @returns {boolean} Whether the binding has the approved shape.
 */
const isDescriptorChild = (binding, node, ast, name) =>
    ts.isVariableDeclaration(binding) &&
    binding.type === node &&
    ts.isIdentifier(binding.name) &&
    binding.name.text === name &&
    Boolean(binding.initializer) &&
    ts.isPropertyAccessExpression(binding.initializer) &&
    binding.initializer.getText(ast) === 'descriptor.value';
/**
 * Find the top-level statement that contains a node.
 *
 * @param {ts.Node} node - A node inside the file.
 * @param {ts.SourceFile} ast - The parsed file.
 * @returns {ts.Node} The ancestor whose parent is the source file, or the outermost ancestor reached.
 */
const topLevelStatement = (node, ast) => {
    let statement = node;
    while (statement.parent && statement.parent !== ast) statement = statement.parent;
    return statement;
};
/**
 * Locate exactly one top-level declaration for each boundary of the reviewed walk.
 *
 * @param {ts.SourceFile} ast - Parsed source.
 * @param {string} name - Declaration name.
 * @returns {number} Its statement index, or -1 for a missing or ambiguous declaration.
 */
const uniqueStatement = (ast, name) => {
    let found = -1;
    for (const [index, statement] of ast.statements.entries()) {
        if (!ts.isVariableStatement(statement)) continue;
        for (const declaration of statement.declarationList.declarations) {
            if (declaration.name.getText(ast) !== name) continue;
            if (found !== -1 || statement.declarationList.declarations.length !== 1) return -1;
            found = index;
        }
    }
    return found;
};

/**
 * Approve only the reviewed data read in its original source file. Hash the whole validator so replacing a
 * downstream helper cannot preserve the approval by keeping the descriptor statement intact.
 *
 * @param {ts.Node} node - The unknown keyword under review.
 * @param {ts.SourceFile} ast - Parsed source containing the reader.
 * @param {string} path - Root-relative source path.
 * @param {boolean} declarations - Emitted declarations are never approved.
 * @returns {boolean} Whether this exact reader belongs to the reviewed validator.
 */
const approvedReflectionIngress = (node, ast, path, declarations) => {
    const pin = reflectionPins.get(path);
    if (declarations || !pin || ast.parseDiagnostics.length) return false;
    if (!isDescriptorChild(node.parent, node, ast, pin.binding)) return false;
    const start = uniqueStatement(ast, 'maxJsonDepth');
    const reader = uniqueStatement(ast, pin.reader);
    const end = uniqueStatement(ast, pin.end);
    if (start < 0 || reader <= start || end <= reader) return false;
    if (topLevelStatement(node, ast) !== ast.statements[reader]) return false;
    const shapes = [];
    for (const statement of ast.statements.slice(start, end + 1)) shapes.push(astShape(statement, ast));
    return createHash('sha256').update(JSON.stringify(shapes)).digest('hex') === pin.digest;
};

/**
 * Canonical paths keep workspace symlinks owned and dependency symlinks outside the audit.
 *
 * @param {string} repository - The repository's real path.
 * @param {string} path - A declaration path, possibly a symlink or not yet emitted.
 * @returns {boolean} Whether its real location is inside the repository, outside `externals` and `node_modules`.
 */
const ownedDeclaration = (repository, path) => {
    const location = relative(repository, existsSync(path) ? realpathSync(path) : resolve(path));
    const segments = location.split(/[\\/]/);
    return (
        !isAbsolute(location) &&
        segments[0] !== '..' &&
        segments[0] !== 'externals' &&
        !segments.includes('node_modules')
    );
};

/**
 * List the default type audit entries: every exported declaration, or production TypeScript source under `packages` and `apps`.
 *
 * @param {string} root - The repository root.
 * @param {boolean} declarations - Whether emitted declarations are audited.
 * @returns {string[]} The absolute entry paths.
 */
const typeAuditEntries = (root, declarations) =>
    declarations
        ? declarationEntries(root)
        : ['packages', 'apps']
              .flatMap(
                  /**
                   * List every file under one top-level workspace directory.
                   *
                   * @param {string} top - `packages` or `apps`.
                   * @returns {string[]} The files below it.
                   */
                  (top) => files(join(root, top))
              )
              .filter(
                  /**
                   * Keep TypeScript source under `src`, excluding tests and fixtures.
                   *
                   * @param {string} path - One workspace file.
                   * @returns {boolean} Whether it is production TypeScript source.
                   */
                  (path) => /\/src\/.*\.[cm]?tsx?$/.test(path) && !/\/(?:tests|fixtures)\//.test(path)
              );

/**
 * Queue each owned emitted declaration a declaration imports, so the audit covers its closure.
 *
 * @param {{ root: string, repository: string, paths: Set<string> }} context - The audit's root, real repository path and growing file set.
 * @param {string} path - The declaration being audited.
 * @param {ts.SourceFile} ast - Its parsed text.
 */
const queueDeclarationImports = (context, path, ast) => {
    const options = optionsFor(context.root, path);
    for (const { specifier } of moduleLoads(ast)) {
        if (!ts.isStringLiteralLike(specifier)) continue;
        const target = resolveModule(specifier.text, path, options, true)?.resolvedFileName;
        if (target && isDeclarationFile(target) && ownedDeclaration(context.repository, target))
            context.paths.add(realpathSync(target));
    }
};

/**
 * Collect every `unknown` keyword in a file that the fingerprinted reflection ingress approves.
 *
 * @param {ts.SourceFile} ast - The parsed file.
 * @param {string} path - The file's root-relative path.
 * @param {boolean} declarations - Whether emitted declarations are being audited.
 * @returns {Set<ts.Node>} The approved keywords.
 */
const reflectionApprovals = (ast, path, declarations) => {
    const approvals = new Set();
    walkTree(
        ast,
        /**
         * Approve this node when it is the fingerprinted reflection keyword, and descend into every child.
         *
         * @param {ts.Node} node - The syntax node to inspect.
         * @returns {undefined} Nothing, so the walk visits every child.
         */
        (node) => {
            if (node.kind === ts.SyntaxKind.UnknownKeyword && approvedReflectionIngress(node, ast, path, declarations))
                approvals.add(node);
            return undefined;
        }
    );
    return approvals;
};

/**
 * Bind local symbols for one parsed file without reading anything else.
 *
 * @param {string} path - The file's path.
 * @param {ts.SourceFile} ast - Its parsed text.
 * @returns {ts.TypeChecker} A checker over that file alone.
 */
const localChecker = (path, ast) => {
    const options = { noResolve: true, noLib: true, target: ts.ScriptTarget.Latest };
    const host = ts.createCompilerHost(options);
    /**
     * Serve only the already parsed file, so the checker binds local symbols without reading anything else.
     *
     * @param {string} name - The file the program asks for.
     * @returns {ts.SourceFile | undefined} The parsed file when it is the audited one, else nothing.
     */
    host.getSourceFile = (name) => (name === path ? ast : undefined);
    return ts.createProgram([path], options, host).getTypeChecker();
};

/**
 * Classify an import specifier by whether it is Effect's root module or its Schema module.
 *
 * @param {string} name - The module specifier text.
 * @returns {'effect' | 'schema' | 'other'} The origin used to trace Schema members.
 */
const moduleOrigin = (name) => (name === 'effect' ? 'effect' : name === 'effect/Schema' ? 'schema' : 'other');
/**
 * Follow one member access from a known origin: `Schema` leads into the Schema module, and its erasing members are flagged.
 *
 * @param {string | undefined} origin - Where the accessed object came from.
 * @param {string} name - The member name being read.
 * @returns {'schema' | 'erased' | undefined} The member's origin, `erased` for `Unknown`, `Any` or `AnyNoContext`, or nothing when untracked.
 */
const memberOrigin = (origin, name) => {
    if ((origin === 'effect' || origin === 'schema') && name === 'Schema') return 'schema';
    if (origin === 'schema' && ['Unknown', 'Any', 'AnyNoContext'].includes(name)) return 'erased';
    return undefined;
};
/**
 * Read the module an import binding comes from.
 *
 * @param {ts.Declaration} binding - An import specifier or namespace import.
 * @returns {string | undefined} The enclosing import declaration's literal specifier, or nothing when there is none.
 */
const importedFrom = (binding) => {
    let declaration = binding.parent;
    while (declaration && !ts.isImportDeclaration(declaration)) declaration = declaration.parent;
    if (!declaration || !ts.isStringLiteralLike(declaration.moduleSpecifier)) return undefined;
    return declaration.moduleSpecifier.text;
};
/**
 * Detect a named or namespace import binding with a literal module specifier.
 *
 * @param {ts.Declaration} binding - One declaration of a symbol.
 * @returns {boolean} Whether the binding traces to an import.
 */
const isTracedImport = (binding) =>
    (ts.isImportSpecifier(binding) || ts.isNamespaceImport(binding)) && importedFrom(binding) !== undefined;
/**
 * Trace a local symbol back to the import that introduced it, if it came from Effect.
 *
 * @param {ts.Symbol | undefined} symbol - The symbol an identifier binds to.
 * @returns {'effect' | 'schema' | 'erased' | 'other' | undefined} The import's origin, or nothing for a non-import symbol.
 */
const symbolOrigin = (symbol) => {
    const binding = (symbol?.declarations ?? []).find(isTracedImport);
    if (!binding) return undefined;
    const origin = moduleOrigin(importedFrom(binding));
    return ts.isNamespaceImport(binding) ? origin : memberOrigin(origin, (binding.propertyName ?? binding.name).text);
};
/**
 * Detect a dotted name: a property access or qualified name.
 *
 * @param {ts.Node} node - The node to inspect.
 * @returns {boolean} Whether the node reads a member of another name.
 */
const isDottedName = (node) => ts.isPropertyAccessExpression(node) || ts.isQualifiedName(node);
/**
 * Resolve where a name or dotted access such as `S.Unknown` or `Schema.Any` comes from.
 * Unwinds the dotted chain to its leftmost name with a bounded loop, then folds the members back left to right.
 *
 * @param {ts.Node} node - An identifier, property access or qualified name.
 * @param {string | undefined} origin - A known origin for the leftmost name, used inside `import()` types.
 * @param {ts.TypeChecker} checker - The file's local checker.
 * @returns {string | undefined} `erased` for an erasing Schema member, another origin, or nothing when untracked.
 */
const schemaOrigin = (node, origin, checker) => {
    const members = [];
    let current = node;
    for (let depth = 0; depth < MAX_AST_NODES && isDottedName(current); depth += 1) {
        members.push((ts.isQualifiedName(current) ? current.right : current.name).text);
        current = ts.isQualifiedName(current) ? current.left : current.expression;
    }
    if (isDottedName(current)) throw new Error(`Dotted name exceeded ${MAX_AST_NODES} members`);
    let resolved = ts.isIdentifier(current) ? identifierOrigin(current, origin, checker) : undefined;
    for (const member of members.toReversed()) resolved = memberOrigin(resolved, member);
    return resolved;
};
/**
 * Resolve where the leftmost name of a dotted access comes from.
 *
 * @param {ts.Identifier} node - The leftmost identifier.
 * @param {string | undefined} origin - A known origin for it, used inside `import()` types.
 * @param {ts.TypeChecker} checker - The file's local checker.
 * @returns {string | undefined} The name's origin, or nothing when untracked.
 */
const identifierOrigin = (node, origin, checker) => {
    if (origin) return memberOrigin(origin, node.text);
    const symbol = checker.getSymbolAtLocation(node);
    return symbolOrigin(symbol) ?? (!symbol?.declarations && node.text === 'Schema' ? 'schema' : undefined);
};
/**
 * Detect an `any` keyword, or an `unknown` keyword the reflection ingress does not approve.
 *
 * @param {ts.Node} node - The node to inspect.
 * @param {Set<ts.Node>} approvals - The approved `unknown` keywords.
 * @returns {boolean} Whether the node erases a type.
 */
const isErasedKeyword = (node, approvals) =>
    node.kind === ts.SyntaxKind.AnyKeyword || (node.kind === ts.SyntaxKind.UnknownKeyword && !approvals.has(node));
/**
 * Detect a type assertion other than `as const`.
 *
 * @param {ts.Node} node - The node to inspect.
 * @param {ts.SourceFile} ast - The parsed file, for the asserted type's text.
 * @returns {boolean} Whether the node asserts a type without checking it.
 */
const isUncheckedAssertion = (node, ast) =>
    (ts.isAsExpression(node) && node.type.getText(ast) !== 'const') || ts.isTypeAssertionExpression(node);
/**
 * Report an export specifier that re-exports an erasing Schema member.
 *
 * @param {{ checker: ts.TypeChecker, report: (node: ts.Node, reason: string) => number }} context - The file audit's checker and reporter.
 * @param {ts.ExportSpecifier} node - The re-export binding to check.
 */
const auditExportSpecifier = (context, node) => {
    const declaration = node.parent.parent;
    const origin = declaration.moduleSpecifier
        ? memberOrigin(moduleOrigin(declaration.moduleSpecifier.text), (node.propertyName ?? node.name).text)
        : symbolOrigin(context.checker.getExportSpecifierLocalTargetSymbol(node));
    if (origin === 'erased') context.report(node, 'Erased schema contract');
};
/**
 * Report an unapproved `any` or `unknown`, an unchecked type or non-null assertion, or an erased Schema reference at one node.
 *
 * @param {{ ast: ts.SourceFile, checker: ts.TypeChecker, approvals: Set<ts.Node>, report: (node: ts.Node, reason: string) => number }} context - The file audit's state.
 * @param {ts.Node} node - The node to inspect.
 */
const auditTypeEscape = (context, node) => {
    if (isErasedKeyword(node, context.approvals)) context.report(node, 'Erased any/unknown type');
    if (isUncheckedAssertion(node, context.ast)) context.report(node, 'Unchecked type assertion');
    if (ts.isNonNullExpression(node)) context.report(node, 'Unchecked non-null assertion');
    if ((isDottedName(node) || ts.isIdentifier(node)) && schemaOrigin(node, undefined, context.checker) === 'erased')
        context.report(node, 'Erased schema contract');
};
/**
 * Audit one node and choose where the walk descends: imports are skipped, export specifiers are checked alone, and an
 * `import()` type is checked by its qualifier with only its type arguments visited.
 *
 * @param {{ ast: ts.SourceFile, checker: ts.TypeChecker, approvals: Set<ts.Node>, report: (node: ts.Node, reason: string) => number }} context - The file audit's state.
 * @param {ts.Node} node - The node to inspect.
 * @returns {ts.Node[] | undefined} The nodes to descend into, or nothing for every child.
 */
const inspectTypeNode = (context, node) => {
    if (ts.isImportDeclaration(node)) return [];
    if (ts.isExportSpecifier(node)) {
        auditExportSpecifier(context, node);
        return [];
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && node.qualifier) {
        if (schemaOrigin(node.qualifier, moduleOrigin(node.argument.literal.text), context.checker) === 'erased')
            context.report(node, 'Erased schema contract');
        return node.typeArguments ?? [];
    }
    auditTypeEscape(context, node);
    return undefined;
};
/**
 * Audit one file: report it when missing, queue the owned declarations it imports, then report every type escape and any diagnostic suppression.
 *
 * @param {{ root: string, repository: string, declarations: boolean, paths: Set<string>, findings: object[] }} audit - The type audit's settings, file set and findings.
 * @param {string} path - The file to audit.
 */
const auditTypeFile = (audit, path) => {
    if (!existsSync(path)) {
        audit.findings.push({ path: relative(audit.root, path), reason: 'Missing emitted public declaration' });
        return;
    }
    const text = readFileSync(path, 'utf8');
    const ast = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    if (audit.declarations) queueDeclarationImports(audit, path, ast);
    const approvals = reflectionApprovals(ast, relative(audit.root, path), audit.declarations);
    const context = {
        ast,
        checker: localChecker(path, ast),
        approvals,
        /**
         * Record a finding at the node's one-based line.
         *
         * @param {ts.Node} node - The offending syntax.
         * @param {string} reason - Why it is a type escape.
         * @returns {number} The new findings count, from `Array.prototype.push`.
         */
        report: (node, reason) =>
            audit.findings.push({
                path: relative(audit.root, path),
                line: ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1,
                reason,
            }),
    };
    walkTree(
        ast,
        /**
         * Audit one node of the file and choose where to descend.
         *
         * @param {ts.Node} node - The syntax node to inspect.
         * @returns {ts.Node[] | undefined} The nodes to descend into, or nothing for every child.
         */
        (node) => inspectTypeNode(context, node)
    );
    if (/@ts-(?:ignore|expect-error|nocheck)|@effect-diagnostics[^\n]*:off|eslint-disable/.test(text))
        audit.findings.push({ path: relative(audit.root, path), reason: 'Suppressed type or lint diagnostic' });
};

/**
 * Audit owned syntax escapes, following first-party declaration closure but never policing dependency internals.
 *
 * @since 0.0.1
 * @param {string} root - The repository root every reported path is relative to.
 * @param {object} [options] - Which files to audit.
 * @param {string[]} [options.entries] - Root-relative files to audit; defaults to every source under `packages` and `apps`, or every exported declaration.
 * @param {boolean} [options.declarations] - Audit emitted declarations and the owned declarations they import, instead of source.
 * @returns {{ scanned: number, findings: object[] }} How many files were audited and each `any`, `unknown`, assertion, erased schema or suppression found, with its line.
 * @example
 * const { findings } = checkTypeEscapes(process.cwd(), { declarations: true });
 */
export const checkTypeEscapes = (root, { entries, declarations = false } = {}) => {
    const repository = realpathSync(root);
    const starts =
        entries?.map(
            /**
             * Anchor a caller-supplied entry at the repository root.
             *
             * @param {string} path - A root-relative or absolute entry.
             * @returns {string} Its absolute path.
             */
            (path) => resolve(root, path)
        ) ?? typeAuditEntries(root, declarations);
    const paths = new Set(
        declarations
            ? starts.filter(
                  /**
                   * Keep entries whose real location is owned by the repository.
                   *
                   * @param {string} path - One declaration entry.
                   * @returns {boolean} Whether it is an owned declaration.
                   */
                  (path) => ownedDeclaration(repository, path)
              )
            : starts
    );
    const audit = { root, repository, declarations, paths, findings: [] };
    for (const path of paths) auditTypeFile(audit, path);
    return { scanned: paths.size, findings: audit.findings };
};

/**
 * Audit every active source and the declared package graph, including packages with no incoming imports.
 *
 * @since 0.0.1
 * @param {string} root - The repository root every reported path is relative to.
 * @param {object} [options] - Whether to audit source or emitted declarations.
 * @param {boolean} [options.declarations] - Start from every exported declaration instead of every source file.
 * @returns {{ scanned: number, edges: string[][], findings: object[], packages: number, packageEdges: string[][], packageCycles: string[][] }} The file graph result plus the manifest and import package edges and any package cycles.
 * @example
 * const { packageCycles } = checkWorkspaceGraph(process.cwd());
 */
export const checkWorkspaceGraph = (root, { declarations = false } = {}) => {
    const all = ['packages', 'apps', 'tests', 'ai-docs'].flatMap(
        /**
         * List every file under one top-level workspace directory.
         *
         * @param {string} top - One of the audited top-level directories.
         * @returns {string[]} The files below it.
         */
        (top) => files(join(root, top))
    );
    const entries = declarations
        ? declarationEntries(root)
        : all.filter(
              /**
               * Keep source files that are not test fixtures.
               *
               * @param {string} path - One workspace file.
               * @returns {boolean} Whether it is source outside a `fixtures` directory.
               */
              (path) => source.test(path) && !path.includes('/fixtures/')
          );
    const result = checkResourceGraph(root, { entries, permitted: {}, declarations });
    const manifests = all
        .filter(
            /**
             * Keep only package manifests.
             *
             * @param {string} path - One workspace file.
             * @returns {boolean} Whether it is a `package.json`.
             */
            (path) => path.endsWith('/package.json')
        )
        .map(
            /**
             * Read a manifest and remember the directory it owns.
             *
             * @param {string} path - The manifest's path.
             * @returns {{ directory: string, manifest: object }} The package directory and its parsed manifest.
             */
            (path) => ({
                directory: dirname(path),
                manifest: JSON.parse(readFileSync(path, 'utf8')),
            })
        );
    const names = new Set(
        manifests.map(
            /**
             * Read a workspace package's name.
             *
             * @param {{ manifest: object }} entry - One read manifest.
             * @returns {string} Its `name` field.
             */
            (entry) => entry.manifest.name
        )
    );
    /**
     * Name the innermost workspace package that contains a file.
     *
     * @param {string} path - A root-relative file path.
     * @returns {string | undefined} The deepest enclosing manifest's name, or nothing outside every package.
     */
    const owner = (path) =>
        manifests
            .filter(
                /**
                 * Keep packages whose directory contains the file.
                 *
                 * @param {{ directory: string }} entry - One read manifest.
                 * @returns {boolean} Whether the file lies below its directory.
                 */
                (entry) => resolve(root, path).startsWith(entry.directory + '/')
            )
            .sort(
                /**
                 * Order enclosing packages deepest first.
                 *
                 * @param {{ directory: string }} a - One enclosing package.
                 * @param {{ directory: string }} b - Another enclosing package.
                 * @returns {number} Positive when `b` is deeper than `a`.
                 */
                (a, b) => b.directory.length - a.directory.length
            )[0]?.manifest.name;
    const edges = manifests.flatMap(
        /**
         * List a package's declared dependencies on other workspace packages.
         *
         * @param {{ manifest: object }} entry - One read manifest.
         * @returns {string[][]} A `[package, dependency]` edge per workspace dependency, of any kind.
         */
        (entry) =>
            Object.keys({
                ...entry.manifest.dependencies,
                ...entry.manifest.devDependencies,
                ...entry.manifest.peerDependencies,
            })
                .filter(
                    /**
                     * Keep only dependencies that are workspace packages.
                     *
                     * @param {string} name - One dependency name.
                     * @returns {boolean} Whether a workspace manifest has that name.
                     */
                    (name) => names.has(name)
                )
                .map(
                    /**
                     * Pair the package with one of its workspace dependencies.
                     *
                     * @param {string} name - The dependency's name.
                     * @returns {string[]} The `[package, dependency]` edge.
                     */
                    (name) => [entry.manifest.name, name]
                )
    );
    for (const [from, to] of result.edges) {
        const a = owner(from);
        const b = owner(to);
        if (a && b && a !== b) edges.push([a, b]);
    }
    const cycles = dependencyCycles(edges);
    return { ...result, packages: manifests.length, packageEdges: edges, packageCycles: cycles };
};

/**
 * List the directories of Nx projects tagged as a feature or extension.
 *
 * @param {string[]} all - Every file under `packages` and `apps`.
 * @returns {string[]} The tagged project directories.
 */
const featureRoots = (all) =>
    all
        .filter(
            /**
             * Keep only Nx project files.
             *
             * @param {string} path - One workspace file.
             * @returns {boolean} Whether it is a `project.json`.
             */
            (path) => path.endsWith('/project.json')
        )
        .flatMap(
            /**
             * Keep the directory of a project tagged as a feature or extension.
             *
             * @param {string} path - The project file's path.
             * @returns {string[]} The project directory when tagged, else nothing.
             */
            (path) => {
                const project = JSON.parse(readFileSync(path, 'utf8'));
                return project.tags?.some(
                    /**
                     * Recognise a feature or extension project tag.
                     *
                     * @param {string} tag - One Nx project tag.
                     * @returns {boolean} Whether it is `type:extension` or `type:feature`.
                     */
                    (tag) => ['type:extension', 'type:feature'].includes(tag)
                )
                    ? [dirname(path)]
                    : [];
            }
        );

/**
 * Keep the candidate files that are source inside a feature or extension project or directory.
 *
 * @param {string[]} candidates - Every source file, or every exported declaration.
 * @param {string[]} roots - The tagged feature and extension project directories.
 * @returns {string[]} The candidates the boundary audit starts from.
 */
const featureEntries = (candidates, roots) =>
    candidates.filter(
        /**
         * Keep source inside a feature or extension project or directory.
         *
         * @param {string} path - One candidate file.
         * @returns {boolean} Whether it is feature source.
         */
        (path) =>
            source.test(path) &&
            (roots.some(
                /**
                 * Check whether the file sits inside a tagged project.
                 *
                 * @param {string} dir - One feature or extension project directory.
                 * @returns {boolean} Whether the file lies below it.
                 */
                (dir) => path.startsWith(dir + '/')
            ) ||
                /\/(?:features|extensions)\//.test(path))
    );

/**
 * Start visiting one feature file: skip a seen one, report a missing declaration or the privileged SQL implementation,
 * and otherwise stack its loads for processing.
 *
 * @param {object} state - The feature audit's settings and accumulated results.
 * @param {Array<object>} frames - The stack of files being visited.
 * @param {string} file - The file to visit.
 * @param {string[]} chain - The import chain that reached it, for reporting.
 */
const enterFeatureFile = (state, frames, file, chain) => {
    const path = resolve(file);
    if (state.seen.has(path)) return;
    state.seen.add(path);
    if (state.declarations && !existsSync(path)) {
        state.findings.push({ path: relative(state.root, path), reason: 'Missing emitted public declaration', chain });
        return;
    }
    if (/\/packages\/integrations\/sql\//.test(path)) {
        state.findings.push({
            path: relative(state.root, path),
            reason: 'Feature reaches privileged SQL implementation',
            chain,
        });
        return;
    }
    const text = readFileSync(path, 'utf8');
    const ast = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    frames.push({ path, chain, ast, loads: moduleLoads(ast), index: 0 });
};

/**
 * Read the first segment of an import type's qualifier, such as `ResourceDriver` in `import('x').ResourceDriver.Shape`.
 *
 * @param {ts.Node} node - The node that loads a module.
 * @param {ts.SourceFile} ast - The parsed file, for the qualifier text.
 * @returns {string | undefined} The leftmost qualifier name, or nothing for any other load.
 */
const portQualifier = (node, ast) =>
    ts.isImportTypeNode(node) ? node.qualifier?.getText(ast).split('.')[0] : undefined;

/**
 * Detect a named import or export of a privileged port, by its exported name.
 *
 * @param {ts.NamedImportBindings | ts.NamedExportBindings | undefined} bindings - The load's named bindings.
 * @returns {boolean} Whether a binding names `ResourceDriver` or `ResourceProvider`.
 */
const namesPrivilegedBinding = (bindings) =>
    Boolean(
        bindings?.elements?.some(
            /**
             * Detect a named binding of a privileged port, by its exported name.
             *
             * @param {ts.ImportSpecifier | ts.ExportSpecifier} element - One named import or export.
             * @returns {boolean} Whether it names `ResourceDriver` or `ResourceProvider`.
             */
            (element) => privileged.has((element.propertyName ?? element.name).text)
        )
    );

/**
 * Detect a load that exposes a privileged resource port: a named `ResourceDriver` or `ResourceProvider` binding or
 * qualifier, a bare import, or a namespace import of the port module.
 *
 * @param {ts.Node} node - The import, export, import type or call that loads the port module.
 * @param {ts.SourceFile} ast - The parsed file, for the import type's qualifier text.
 * @returns {boolean} Whether the load can reach a privileged port.
 */
const exposesPrivilegedPort = (node, ast) => {
    const bindings = node.importClause?.namedBindings ?? node.exportClause;
    const qualifier = portQualifier(node, ast);
    return Boolean(
        namesPrivilegedBinding(bindings) ||
        (qualifier && privileged.has(qualifier)) ||
        (!bindings && !qualifier) ||
        (bindings && ts.isNamespaceImport(bindings))
    );
};

/**
 * Detect the resource contract module, by specifier or by its resolved source or declaration path.
 *
 * @param {string} name - The module specifier text.
 * @param {string} target - The resolved file, or an empty string.
 * @returns {boolean} Whether the load targets the privileged port module.
 */
const isPortModule = (name, target) =>
    name === '@eventiva/contracts/resource' ||
    /\/packages\/contracts\/(?:src|dist)\/resource(?:\.d)?\.[cm]?[jt]s$/.test(target);

/**
 * Resolve one load of a feature file, refusing a nonliteral specifier or a privileged dependency.
 *
 * @param {object} state - The feature audit's settings and accumulated results.
 * @param {{ path: string, chain: string[], ast: ts.SourceFile }} frame - The file being visited.
 * @param {{ specifier: ts.Expression, node: ts.Node }} load - The specifier and the node that loads it.
 * @returns {{ name: string, next: string[], resolution: ts.ResolvedModuleFull | undefined, target: string } | undefined} The load and its resolution, which may have failed, or nothing when it was refused.
 */
const resolveFeatureLoad = (state, frame, load) => {
    const from = relative(state.root, frame.path);
    if (!ts.isStringLiteralLike(load.specifier)) {
        state.findings.push({
            path: from,
            reason: 'Nonliteral module loading hides the feature dependency graph',
            chain: frame.chain,
        });
        return undefined;
    }
    const name = load.specifier.text;
    const next = [...frame.chain, name];
    const options = optionsFor(state.root, frame.path, state.compilerOptions);
    const resolution = resolveModule(name, frame.path, options, state.declarations);
    const target = resolution?.resolvedFileName ?? '';
    const hiddenPort = isPortModule(name, target) && exposesPrivilegedPort(load.node, frame.ast);
    const vendor = target.split('/node_modules/').at(-1) ?? '';
    if (forbidden.test(name) || forbidden.test(vendor) || hiddenPort) {
        state.findings.push({ path: from, reason: `Feature reaches privileged dependency: ${name}`, chain: next });
        return undefined;
    }
    return { name, next, resolution, target };
};

/**
 * Check one load of a feature file: refuse a nonliteral, privileged, non-declaration or unresolved workspace dependency,
 * and name the first-party file to follow next.
 *
 * @param {object} state - The feature audit's settings and accumulated results.
 * @param {{ path: string, chain: string[], ast: ts.SourceFile }} frame - The file being visited.
 * @param {{ specifier: ts.Expression, node: ts.Node }} load - The specifier and the node that loads it.
 * @returns {{ target: string, chain: string[] } | undefined} The file to visit with its chain, or nothing when the load stops here.
 */
const followFeatureLoad = (state, frame, load) => {
    const resolved = resolveFeatureLoad(state, frame, load);
    if (!resolved) return undefined;
    const { name, next, target } = resolved;
    const from = relative(state.root, frame.path);
    if (!resolved.resolution) {
        if (isWorkspaceSpecifier(name))
            state.findings.push({ path: from, reason: `Unresolved workspace dependency: ${name}`, chain: next });
        return undefined;
    }
    if (target.includes('/node_modules/')) return undefined;
    if (state.declarations && !isDeclarationFile(target)) {
        state.findings.push({
            path: from,
            reason: 'Emitted declaration dependency resolves to non-declaration source',
            chain: next,
        });
        return undefined;
    }
    return { target, chain: next };
};

/**
 * Follow one feature entry's dependencies depth first over an explicit stack of files, in load order, until they leave the
 * workspace or reach something privileged. More than `MAX_GRAPH_STEPS` steps raises an error.
 *
 * @param {object} state - The feature audit's settings and accumulated results.
 * @param {string} entry - The feature entry file.
 */
const traverseFeature = (state, entry) => {
    const frames = [];
    enterFeatureFile(state, frames, entry, [relative(state.root, entry)]);
    for (let step = 0; step < MAX_GRAPH_STEPS && frames.length > 0; step += 1) {
        const frame = frames.at(-1);
        if (frame.index === frame.loads.length) {
            frames.pop();
            continue;
        }
        const load = frame.loads[frame.index];
        frame.index += 1;
        const next = followFeatureLoad(state, frame, load);
        if (next) enterFeatureFile(state, frames, next.target, next.chain);
    }
    if (frames.length > 0) throw new Error(`Feature dependency walk exceeded ${MAX_GRAPH_STEPS} steps`);
};

/**
 * Audit feature dependency closure in source or exported declarations using TypeScript resolution, not import-text matching.
 *
 * @since 0.0.1
 * @param {string} root - The repository root every reported path is relative to.
 * @param {object} [options] - Which feature files to start from and how to resolve them.
 * @param {string[]} [options.entries] - Root-relative files to start from; defaults to every source in a `type:feature` or `type:extension` project or a `features` or `extensions` directory.
 * @param {ts.CompilerOptions} [options.compilerOptions] - Options that replace each file's discovered tsconfig.
 * @param {boolean} [options.declarations] - Audit the emitted declarations of feature packages instead of source.
 * @returns {{ scanned: number, findings: object[] }} How many feature entries were audited and each route to SQL, a database or network driver, or a privileged resource port, with its chain.
 * @example
 * const { findings } = checkResourceBoundaries(process.cwd());
 */
export const checkResourceBoundaries = (root, { entries, compilerOptions, declarations = false } = {}) => {
    const all = ['packages', 'apps'].flatMap(
        /**
         * List every file under one top-level workspace directory.
         *
         * @param {string} top - `packages` or `apps`.
         * @returns {string[]} The files below it.
         */
        (top) => files(join(root, top))
    );
    const roots = featureRoots(all);
    const starts =
        entries?.map(
            /**
             * Anchor a caller-supplied entry at the repository root.
             *
             * @param {string} path - A root-relative or absolute entry.
             * @returns {string} Its absolute path.
             */
            (path) => resolve(root, path)
        ) ?? featureEntries(declarations ? declarationEntries(root) : all, roots);
    const state = { root, compilerOptions, declarations, findings: [], seen: new Set() };
    for (const path of starts) traverseFeature(state, path);
    return { scanned: starts.length, findings: state.findings };
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
    const result = checkResourceBoundaries(root);
    const graph = checkResourceGraph(root);
    const workspace = checkWorkspaceGraph(root);
    const types = checkTypeEscapes(root, { declarations: process.argv.includes('--declarations') });
    const emitted = process.argv.includes('--declarations')
        ? checkWorkspaceGraph(root, { declarations: true })
        : undefined;
    const emittedResources = process.argv.includes('--declarations')
        ? checkResourceBoundaries(root, { declarations: true })
        : undefined;
    for (const finding of result.findings)
        console.error(`${finding.path}: ${finding.reason}\n  ${finding.chain.join(' -> ')}`);
    for (const finding of graph.findings)
        console.error(`${finding.path}: ${finding.reason}\n  ${finding.chain.join(' -> ')}`);
    for (const finding of workspace.findings)
        console.error(`${finding.path}: ${finding.reason}\n  ${finding.chain.join(' -> ')}`);
    for (const cycle of workspace.packageCycles) console.error(`Package cycle: ${cycle.join(' -> ')}`);
    for (const finding of types.findings) console.error(`${finding.path}:${finding.line ?? 1}: ${finding.reason}`);
    for (const finding of emitted?.findings ?? [])
        console.error(`${finding.path}: ${finding.reason}\n  ${finding.chain.join(' -> ')}`);
    for (const finding of emittedResources?.findings ?? [])
        console.error(`${finding.path}: ${finding.reason}\n  ${finding.chain.join(' -> ')}`);
    for (const cycle of emitted?.packageCycles ?? []) console.error(`Emitted package cycle: ${cycle.join(' -> ')}`);
    console.log(`Type boundaries: ${types.scanned} files, ${types.findings.length} violations`);
    console.log(`Resource boundaries: ${result.scanned} feature files, ${result.findings.length} violations`);
    if (emittedResources)
        console.log(
            `Emitted resource boundaries: ${emittedResources.scanned} feature declarations, ` +
                `${emittedResources.findings.length} violations`
        );
    console.log(
        `Resource-rooted graph: ${graph.scanned} files, ${graph.edges.length} edges, ${graph.findings.length} violations`
    );
    console.log(
        `Workspace graph: ${workspace.scanned} files, ${workspace.edges.length} source edges, ` +
            `${workspace.packages} packages, ${workspace.findings.length} source violations, ` +
            `${workspace.packageCycles.length} package cycles`
    );
    if (emitted)
        console.log(
            `Emitted graph: ${emitted.scanned} files, ${emitted.edges.length} declaration edges, ` +
                `${emitted.findings.length} violations, ${emitted.packageCycles.length} package cycles`
        );
    process.exitCode =
        result.findings.length ||
        graph.findings.length ||
        workspace.findings.length ||
        workspace.packageCycles.length ||
        types.findings.length ||
        emittedResources?.findings.length ||
        emitted?.findings.length ||
        emitted?.packageCycles.length
            ? 1
            : 0;
}
