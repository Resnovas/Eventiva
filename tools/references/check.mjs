/**
 * @file tools/references/check.mjs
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
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { referencePath, sparsePatterns } from './pin.mjs';

/**
 * Read `.gitmodules` keys, treating an absent key as no values.
 *
 * @param {string} root - The repository root.
 * @param {Array<string>} args - The `git config` arguments after `-f .gitmodules`.
 * @returns {Array<string>} The values, one per line.
 */
const gitmodules = (root, args) => {
    try {
        return execFileSync('git', ['config', '-f', '.gitmodules', ...args], {
            cwd: root,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
        })
            .split('\n')
            .filter(Boolean);
    } catch (error) {
        if (error.status === 1) return [];
        throw error;
    }
};

/**
 * The commit a submodule path is pinned to in the index, or undefined when the path is not a gitlink.
 *
 * @param {string} root - The repository root.
 * @param {string} path - The submodule path.
 * @returns {string | undefined} The pinned commit.
 */
const gitlink = (root, path) => {
    const [mode, commit] = execFileSync('git', ['ls-files', '--stage', '--', path], {
        cwd: root,
        encoding: 'utf8',
    }).split(/\s+/);
    return mode === '160000' ? commit : undefined;
};

/**
 * Check that every catalog entry is a submodule of its upstream repository under `externals/upstream/`, pinned to
 * the catalog commit, with `update = none` and the catalog's sparse paths; that nothing else lives there; that the
 * pinned package versions match the workspace manifests; and that the workspace, Nx and CodeQL keep the references
 * out. Git verifies a checkout's bytes against the pinned commit, so the files themselves need no second hash.
 *
 * @since 0.0.1
 * @param {string} root - The repository root.
 * @returns {{ sources: number }} The number of pinned references.
 * @example
 * checkReferences(process.cwd()).sources; // 45
 */
export const checkReferences = (root) => {
    const catalog = JSON.parse(readFileSync(join(root, 'tools/references/catalog.json'), 'utf8'));
    const ids = new Set(
        catalog.map(
            /**
             * Read a catalog entry's id.
             *
             * @param {{ id: string }} entry - One catalog entry.
             * @returns {string} Its id.
             */
            (entry) => entry.id
        )
    );
    if (ids.size !== catalog.length) throw new Error('Duplicate reference id');
    const paths = new Set([...ids].map(referencePath));
    for (const line of gitmodules(root, ['--get-regexp', '^submodule\\..*\\.path$'])) {
        const path = line.split(' ')[1];
        if (path.startsWith('externals/upstream/') && !paths.has(path))
            throw new Error(`Uncatalogued reference submodule: ${path}`);
    }
    const tree = join(root, 'externals/upstream');
    for (const name of existsSync(tree) ? readdirSync(tree) : [])
        if (!ids.has(name)) throw new Error(`Uncatalogued reference tree: externals/upstream/${name}`);
    for (const entry of catalog) {
        if (!/^[a-z0-9-]+$/.test(entry.id) || !/^[a-f0-9]{40}$/.test(entry.commit))
            throw new Error('Invalid source identity');
        for (const path of entry.paths)
            if (path !== '.' && (path.startsWith('/') || path.split('/').includes('..')))
                throw new Error('Unsafe source path');
        const name = `submodule.upstream/${entry.id}`;
        const path = referencePath(entry.id);
        if (gitmodules(root, ['--get', `${name}.path`])[0] !== path)
            throw new Error(`Reference is not a submodule: ${entry.id}`);
        if (gitmodules(root, ['--get', `${name}.url`])[0] !== entry.upstream)
            throw new Error(`Reference url drift: ${entry.id}`);
        if (gitmodules(root, ['--get', `${name}.update`])[0] !== 'none')
            throw new Error(`Reference must set update = none: ${entry.id}`);
        if (
            JSON.stringify(gitmodules(root, ['--get-all', `${name}.sparse`])) !==
            JSON.stringify(sparsePatterns(entry.paths))
        )
            throw new Error(`Reference sparse paths drift: ${entry.id}`);
        if (gitlink(root, path) !== entry.commit) throw new Error(`Reference pin drift: ${entry.id}`);
    }
    const rootManifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const manifests = [rootManifest];
    /**
     * Collect every workspace package manifest below a directory, skipping dependencies, output and dot directories.
     *
     * @param {string} path - The directory to walk.
     */
    const walk = (path) => {
        for (const entry of readdirSync(path, { withFileTypes: true })) {
            if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
            const file = join(path, entry.name);
            if (entry.isDirectory()) walk(file);
            else if (entry.name === 'package.json') manifests.push(JSON.parse(readFileSync(file, 'utf8')));
        }
    };
    for (const path of ['apps', 'packages', 'tests', 'ai-docs']) walk(join(root, path));
    const pins = new Map(
        catalog.flatMap(
            /**
             * List a catalogue entry's pinned packages.
             *
             * @param {{ packages: Array<{ name: string, version: string }> }} entry - One catalogue entry.
             * @returns {Array<[string, string]>} Each package name with its pinned version.
             */
            (entry) =>
                entry.packages.map(
                    /**
                     * Pair a package with its pinned version.
                     *
                     * @param {{ name: string, version: string }} pin - One pinned package.
                     * @returns {[string, string]} The name and version.
                     */
                    (pin) => [pin.name, pin.version]
                )
        )
    );
    for (const manifest of manifests)
        for (const [name, version] of Object.entries({
            ...manifest.dependencies,
            ...manifest.devDependencies,
            ...manifest.peerDependencies,
        })) {
            if (/externals(?:\/|\\)/.test(version)) throw new Error(`Reference used as a package dependency: ${name}`);
            if (pins.has(name) && version !== pins.get(name) && version !== 'catalog:')
                throw new Error(`Reference version drift: ${name}@${version}`);
        }
    const workspace = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8');
    if (
        !workspace.includes("'!externals/**'") ||
        !readFileSync(join(root, '.nxignore'), 'utf8').includes('externals/**')
    )
        throw new Error('Reference workspace exclusions are missing');
    if (!/^\s+- externals\/\*\*\s*$/m.test(readFileSync(join(root, '.github/codeql/codeql-config.yml'), 'utf8')))
        throw new Error('CodeQL reference exclusion is missing');
    if (!workspace.includes(`effect: ${pins.get('effect')}`)) throw new Error('Effect catalog/reference drift');
    return { sources: catalog.length };
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const result = checkReferences(resolve(dirname(fileURLToPath(import.meta.url)), '../..'));
    console.log(
        `Upstream references: ${result.sources} pinned submodules match the catalog; versions and workspace isolation pass`
    );
}
