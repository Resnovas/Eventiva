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

/** The most directory entries the manifest walk may visit; a larger tree fails rather than being checked in part. */
const MAX_WALK_ENTRIES = 1_000_000;

/**
 * Read the catalog's reference ids, rejecting duplicates.
 *
 * @param {Array<{ id: string }>} catalog - The reference catalog.
 * @returns {Set<string>} Every catalogued id.
 */
const catalogIds = (catalog) => {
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
    return ids;
};

/**
 * Reject reference submodules and reference trees under `externals/upstream/` that the catalog does not list.
 *
 * @param {string} root - The repository root.
 * @param {Set<string>} ids - Every catalogued id.
 * @returns {void} Nothing; an uncatalogued reference throws.
 */
const checkUncatalogued = (root, ids) => {
    const paths = new Set([...ids].map(referencePath));
    for (const line of gitmodules(root, ['--get-regexp', '^submodule\\..*\\.path$'])) {
        const path = line.split(' ')[1];
        if (path.startsWith('externals/upstream/') && !paths.has(path))
            throw new Error(`Uncatalogued reference submodule: ${path}`);
    }
    const tree = join(root, 'externals/upstream');
    for (const name of existsSync(tree) ? readdirSync(tree) : [])
        if (!ids.has(name)) throw new Error(`Uncatalogued reference tree: externals/upstream/${name}`);
};

/**
 * Reject a catalog entry whose id, commit or sparse paths are malformed or unsafe.
 *
 * @param {{ id: string, commit: string, paths: Array<string> }} entry - One catalog entry.
 * @returns {void} Nothing; an invalid entry throws.
 */
const checkEntryIdentity = (entry) => {
    if (!/^[a-z0-9-]+$/.test(entry.id) || !/^[a-f0-9]{40}$/.test(entry.commit))
        throw new Error('Invalid source identity');
    for (const path of entry.paths)
        if (path !== '.' && (path.startsWith('/') || path.split('/').includes('..')))
            throw new Error('Unsafe source path');
};

/**
 * Check that a catalog entry is a submodule of its upstream, pinned to the catalog commit, with `update = none` and the
 * catalog's sparse paths.
 *
 * @param {string} root - The repository root.
 * @param {{ id: string, upstream: string, commit: string, paths: Array<string> }} entry - One catalog entry.
 * @returns {void} Nothing; any drift throws.
 */
const checkEntrySubmodule = (root, entry) => {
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
};

/**
 * Read a directory's entries as one frame of the manifest walk.
 *
 * @param {string} path - The directory to read.
 * @returns {{ path: string, entries: Array<import('node:fs').Dirent>, index: number }} The directory, its entries and
 * the next entry to visit.
 */
const walkFrame = (path) => ({ path, entries: readdirSync(path, { withFileTypes: true }), index: 0 });

/**
 * Collect every workspace package manifest below a directory, skipping dependencies, output and dot directories. The
 * walk is depth-first in directory-listing order on an explicit stack of directory frames, capped at
 * {@link MAX_WALK_ENTRIES} entries.
 *
 * @param {string} start - The directory to walk.
 * @param {Array<object>} manifests - The manifests found so far; each new one is appended in walk order.
 * @returns {void} Nothing; the manifests array is extended in place.
 */
const collectManifests = (start, manifests) => {
    const stack = [walkFrame(start)];
    let visited = 0;
    for (; stack.length > 0 && visited < MAX_WALK_ENTRIES; visited += 1) {
        const frame = stack.at(-1);
        const entry = frame.entries[frame.index];
        frame.index += 1;
        if (!entry) stack.pop();
        else if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
        else if (entry.isDirectory()) stack.push(walkFrame(join(frame.path, entry.name)));
        else if (entry.name === 'package.json')
            manifests.push(JSON.parse(readFileSync(join(frame.path, entry.name), 'utf8')));
    }
    if (stack.length > 0) throw new Error(`Manifest walk below ${start} exceeded ${MAX_WALK_ENTRIES} entries`);
};

/**
 * Map every catalogued package to its pinned version.
 *
 * @param {Array<{ packages: Array<{ name: string, version: string }> }>} catalog - The reference catalog.
 * @returns {Map<string, string>} Each pinned package's version, by name.
 */
const pinnedVersions = (catalog) =>
    new Map(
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

/**
 * Reject a manifest that depends on a reference checkout or pins a catalogued package to another version.
 *
 * @param {Array<object>} manifests - The root and workspace package manifests.
 * @param {Map<string, string>} pins - Each pinned package's version, by name.
 * @returns {void} Nothing; a dependency on a reference or version drift throws.
 */
const checkManifestPins = (manifests, pins) => {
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
};

/**
 * Check that the workspace, Nx and CodeQL keep the references out, and that the Effect catalog matches its reference.
 *
 * @param {string} root - The repository root.
 * @param {Map<string, string>} pins - Each pinned package's version, by name.
 * @returns {void} Nothing; a missing exclusion or Effect drift throws.
 */
const checkWorkspaceIsolation = (root, pins) => {
    const workspace = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8');
    if (
        !workspace.includes("'!externals/**'") ||
        !readFileSync(join(root, '.nxignore'), 'utf8').includes('externals/**')
    )
        throw new Error('Reference workspace exclusions are missing');
    if (!/^\s+- externals\/\*\*\s*$/m.test(readFileSync(join(root, '.github/codeql/codeql-config.yml'), 'utf8')))
        throw new Error('CodeQL reference exclusion is missing');
    if (!workspace.includes(`effect: ${pins.get('effect')}`)) throw new Error('Effect catalog/reference drift');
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
    const ids = catalogIds(catalog);
    checkUncatalogued(root, ids);
    for (const entry of catalog) {
        checkEntryIdentity(entry);
        checkEntrySubmodule(root, entry);
    }
    const manifests = [JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))];
    for (const path of ['apps', 'packages', 'tests', 'ai-docs']) collectManifests(join(root, path), manifests);
    const pins = pinnedVersions(catalog);
    checkManifestPins(manifests, pins);
    checkWorkspaceIsolation(root, pins);
    return { sources: catalog.length };
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const result = checkReferences(resolve(dirname(fileURLToPath(import.meta.url)), '../..'));
    console.log(
        `Upstream references: ${result.sources} pinned submodules match the catalog; versions and workspace isolation pass`
    );
}
