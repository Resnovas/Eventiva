/**
 * @file tools/documentation/planning.test.mjs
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

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
    authoredArtifact,
    buildGraph,
    decisionSources,
    fingerprint,
    mergePlanning,
    renderPlanning,
    synchronizePlanning,
    validatePlanning,
} from './planning.mjs';

/**
 * Build a minimal archived issue fixture with a private description that must never reach generated output.
 *
 * @param {string} id - The EVE archive record identifier; EVE-1 and EVE-2 map to Plane EVE-101 and EVE-102, and EVE-3 has no work item.
 * @param {string} type - The captured status type, such as `started` or `completed`.
 * @param {string[]} [blockedBy] - Identifiers recorded as blocking this issue; defaults to none.
 * @param {string[]} [blocks] - Identifiers this issue is recorded as blocking; defaults to none.
 * @returns {object} The issue in snapshot shape.
 */
const issue = (id, type, blockedBy = [], blocks = []) => ({
    id,
    title: `${id} <safe & useful>`,
    status: type === 'started' ? 'In Progress' : type === 'completed' ? 'Done' : 'Backlog',
    statusType: type,
    labels: [],
    priority: { value: 0, name: 'No priority' },
    project: null,
    parentId: null,
    updatedAt: '2026-11-17T00:00:00Z',
    archivedAt: null,
    plane: id === 'EVE-3' ? null : `EVE-10${id.slice(4)}`,
    relations: { blockedBy, blocks, relatedTo: [], duplicateOf: null },
    description: 'Private specification, never copy into roadmap output.',
    comments: [],
});
/**
 * Record every inventoried source of a snapshot as pending review, the state a fresh fixture starts in.
 *
 * @param {object} snapshot - The snapshot to inventory.
 * @param {Record<string, string>} artifacts - Governed repository artifact text keyed by repository-relative path.
 * @returns {object[]} One pending review record per description, comment and artifact.
 */
const pendingSources = (snapshot, artifacts) =>
    decisionSources(snapshot, artifacts).map(
        /**
         * Record one source as pending review.
         *
         * @param {{ id: string, hash: string }} source - One inventoried source record.
         * @returns {object} A pending review record for the source.
         */
        (source) => ({
            id: source.id,
            hash: source.hash,
            disposition: 'pending-review',
            reason: 'Not yet semantically reviewed; no authority inferred.',
        })
    );
/**
 * Build a three-issue chain snapshot, one governed artifact and planning data with every source pending review.
 *
 * @returns {{ snapshot: object, artifacts: Record<string, string>, data: object }} Fresh, independently mutable fixtures.
 */
const fixture = () => {
    const snapshot = {
        version: 3,
        team: 'EVE',
        capturedOn: '2026-11-17',
        enumeratedAt: '2026-11-17T00:00:00Z',
        publication: 'descriptions-and-comments',
        enumeration: {
            includeArchived: true,
            firstIds: ['EVE-1', 'EVE-2', 'EVE-3'],
            independentIds: ['EVE-3', 'EVE-1', 'EVE-2'],
            firstTerminal: true,
            independentTerminal: true,
        },
        issues: [
            issue('EVE-1', 'completed', [], ['EVE-2']),
            issue('EVE-2', 'started', ['EVE-1'], ['EVE-3']),
            issue('EVE-3', 'backlog', ['EVE-2']),
        ],
    };
    const artifacts = { 'docs/architecture/example.md': '# Approved artifact\n' };
    const data = {
        version: 1,
        artifacts: Object.keys(artifacts),
        snapshotHash: fingerprint(JSON.stringify(snapshot)),
        decisions: [],
        sources: pendingSources(snapshot, artifacts),
    };
    return { snapshot, artifacts, data };
};
/**
 * Build a valid curated decision record citing the first issue's description.
 *
 * @returns {object} A fresh decision record with unknown authority and no timestamp.
 */
const decision = () => ({
    id: 'example-direction',
    authority: 'unknown',
    summary: 'A curated public-safe policy summary.',
    timestamp: null,
    scope: ['EVE-1'],
    sources: ['EVE-1/description'],
    implementation: 'Not independently verified.',
    parameters: 'Owner authority requires review.',
    supersededBy: [],
    supersessionNote: 'No supersession established.',
});

test('asymmetric prerequisite graph derives true layers, blockers and unlocks without confusing completion with dependencies', /** Layers, blockers and unlocks follow prerequisites, and a one-sided relation warns. */ () => {
    const { snapshot } = fixture();
    const graph = buildGraph(snapshot);
    assert.deepEqual(
        graph.nodes.map(
            /**
             * Summarize a node's position and planning state.
             *
             * @param {object} node - One graph node.
             * @returns {[string, number, string, boolean]} Its identifier, layer, state and blocked flag.
             */
            (node) => [node.id, node.layer, node.state, node.blocked]
        ),
        [
            ['EVE-1', 0, 'COMPLETED', false],
            ['EVE-2', 1, 'CURRENT', false],
            ['EVE-3', 2, 'UPCOMING', true],
        ]
    );
    assert.deepEqual(graph.nodes[1].unlocks, ['EVE-3']);
    assert.deepEqual(graph.nodes[2].blockers, ['EVE-2']);
    snapshot.issues[1].relations.blockedBy = [];
    assert.equal(buildGraph(snapshot).edges.length, 2);
    assert.deepEqual(buildGraph(snapshot).warnings, ['Asymmetric recorded relation: EVE-1 -> EVE-2']);
});

test('rejects dangling and cyclic prerequisites rather than fabricating order', /** Dangling and cyclic prerequisites raise errors. */ () => {
    const { snapshot } = fixture();
    snapshot.issues[0].relations.blocks.push('EVE-99');
    assert.throws(
        /** Build the graph from the altered snapshot. */ () => {
            buildGraph(snapshot);
        },
        /Dangling blocks/
    );
    snapshot.issues[0].relations.blocks.pop();
    snapshot.issues[2].relations.blocks.push('EVE-1');
    assert.throws(
        /** Build the graph from the altered snapshot. */ () => {
            buildGraph(snapshot);
        },
        /Blocking cycle/
    );
});

test('duplicate closure is not completed implementation and parents do not create prerequisite edges', /** A duplicate closure still blocks dependents, and parents add no edges. */ () => {
    const { snapshot } = fixture();
    snapshot.issues[1].statusType = 'duplicate';
    snapshot.issues[1].relations.duplicateOf = 'EVE-1';
    snapshot.issues[0].parentId = 'EVE-3';
    const graph = buildGraph(snapshot);
    assert.equal(graph.nodes[1].state, 'CLOSED');
    assert.equal(graph.nodes[2].blocked, true);
    assert.deepEqual(graph.nodes[2].blockers, ['EVE-2']);
    assert.equal(graph.edges.length, 2);
});

test('Blocked labels coexist with current status and are not discarded when prerequisites are complete', /** A Blocked label marks a current issue blocked even with no open prerequisites. */ () => {
    const { snapshot } = fixture();
    snapshot.issues[1].labels = ['Handoff: Blocked'];
    const node = buildGraph(snapshot).nodes[1];
    assert.equal(node.state, 'CURRENT');
    assert.equal(node.blocked, true);
    assert.deepEqual(node.blockers, []);
});

test('curated blockers remove candidates and later status evidence changes planning without rewriting the capture', /** Curated annotations change planning state while the snapshot stays untouched, and invalid ones fail. */ () => {
    const { snapshot, data, artifacts } = fixture();
    const before = JSON.stringify(snapshot);
    data.annotations = [
        {
            issue: 'EVE-2',
            kind: 'blocker',
            date: '2026-11-17',
            summary: 'Adoption remains blocked pending independently verified component evidence.',
            sources: ['https://app.plane.so/tgtgamer/browse/EVE-102/'],
        },
    ];
    let result = renderPlanning(snapshot, data, artifacts);
    assert.equal(result.graph.nodes[1].blocked, true);
    assert.equal(result.graph.nodes[1].state, 'CURRENT');
    assert.match(result.files.get('docs/planning/roadmap/layer-01-01.md'), /CURRENT \/ BLOCKED/);
    assert.doesNotMatch(
        result.files
            .get('docs/planning/roadmap/README.md')
            .split('## Next-step discovery')[1]
            .split('## Navigable layers')[0],
        /EVE-2/
    );
    data.annotations = [
        {
            issue: 'EVE-2',
            kind: 'later-status',
            date: '2026-11-17',
            status: 'Done',
            statusType: 'completed',
            summary: 'Coordinator separately reports verified live completion after snapshot capture.',
            sources: ['https://ampcode.com/threads/T-evidence'],
        },
    ];
    result = renderPlanning(snapshot, data, artifacts);
    assert.equal(result.graph.nodes[1].status, 'In Progress');
    assert.equal(result.graph.nodes[1].state, 'COMPLETED');
    assert.equal(result.graph.nodes[2].blocked, false);
    assert.match(
        result.files.get('docs/planning/roadmap/layer-01-01.md'),
        /captured status: In Progress; later-status 2026-11-17/
    );
    assert.equal(JSON.stringify(snapshot), before);
    data.annotations[0].date = '2026-11-16';
    assert.throws(
        /** Render planning from the altered input. */ () => {
            renderPlanning(snapshot, data, artifacts);
        },
        /later-status evidence/
    );
    data.annotations[0].date = '2026-11-17';
    data.annotations.push(data.annotations[0]);
    assert.throws(
        /** Render planning from the altered input. */ () => {
            renderPlanning(snapshot, data, artifacts);
        },
        /duplicate curated annotation/
    );
    data.annotations.pop();
    data.annotations[0].sources = [];
    assert.throws(
        /** Render planning from the altered input. */ () => {
            renderPlanning(snapshot, data, artifacts);
        },
        /curated annotation/
    );
});

test('SVG legend matches hatch, dash and double semantics; unbroken wide titles are bounded without losing accessible titles', /** The legend encodes each state, long titles wrap to two lines, and decorative punctuation is normalized. */ () => {
    const { snapshot, data, artifacts } = fixture();
    const title = 'W'.repeat(90);
    snapshot.issues[0].title = title;
    snapshot.issues[1].title = '\u{1f680} Current \u2014 display';
    data.snapshotHash = fingerprint(JSON.stringify(snapshot));
    const { files } = renderPlanning(snapshot, data, artifacts);
    const svg = files.get('docs/planning/roadmap.svg');
    assert.match(svg, /aria-label="BLOCKED: hatched"><rect[^>]+\/><rect[^>]+fill="url\(#blocked-pattern\)"/);
    assert.match(svg, /aria-label="UPCOMING: dashed"><rect[^>]+stroke-dasharray="5 3"/);
    assert.match(svg, /aria-label="CURRENT: double"><rect[^>]+\/><rect[^>]+fill="none"/);
    const node = svg.split('<a id="EVE-1"')[1].split('</a>')[0];
    assert.ok(node.includes(title));
    const titleLines = [...node.matchAll(/font-size="12">([^<]+)<\/text>/g)].map(
        /**
         * Read the text of one title line.
         *
         * @param {RegExpMatchArray} match - One title text element match.
         * @returns {string} The line's text.
         */
        (match) => match[1]
    );
    assert.ok(
        titleLines.length === 2 &&
            titleLines.every(
                /**
                 * Check that a title line fits the node.
                 *
                 * @param {string} line - One rendered title line.
                 * @returns {boolean} Whether it has at most 23 characters.
                 */
                (line) => line.length <= 23
            )
    );
    assert.match([...files.values()].join('\n'), /Current - display/);
    assert.doesNotMatch([...files.values()].join('\n'), /[\p{Extended_Pictographic}\u2013\u2014]/u);
    assert.equal(snapshot.issues[1].title, '\u{1f680} Current \u2014 display');
});

test('all-issue views retain full metadata links, stable accessible SVG nodes and safe escaping without source prose', /** Generated views link and escape every issue, omit private prose, and render deterministically. */ () => {
    const { snapshot, artifacts, data } = fixture();
    const { files } = renderPlanning(snapshot, data, artifacts);
    const svg = files.get('docs/planning/roadmap.svg');
    assert.match(svg, /id="EVE-1"/);
    assert.match(svg, /id="edge-EVE-2-EVE-3"/);
    assert.match(svg, /<svg[^>]+role="group" aria-labelledby="roadmap-title roadmap-desc"/);
    assert.match(svg, /<g role="img" aria-label="BLOCKED: hatched"/);
    assert.match(svg, /<a id="EVE-1"[^>]+tabindex="0" aria-label=/);
    assert.doesNotMatch(svg, /opacity="0\.5"/);
    assert.match(svg, /aria-labelledby="roadmap-title roadmap-desc"/);
    assert.match(svg, /UPCOMING \/ BLOCKED/);
    assert.match(svg, /&lt;safe &amp; useful&gt;/);
    assert.match(svg, /<a id="EVE-1" href="https:\/\/app\.plane\.so\/tgtgamer\/browse\/EVE-101\/" xlink:href="https:\/\/app\.plane\.so\/tgtgamer\/browse\/EVE-101\/"/);
    assert.match(svg, /<a id="EVE-3" href="issues\/EVE-3\.md" xlink:href="issues\/EVE-3\.md"/);
    assert.match(svg, /Captured status: Backlog\./);
    const all = [...files.values()].join('\n');
    assert.doesNotMatch(all, /Private specification/);
    assert.match(files.get('docs/planning/roadmap/layer-02-01.md'), /EVE-2\.md/);
    assert.match(files.get('docs/planning/roadmap/graph.mmd'), /EVE_2 --> EVE_3/);
    assert.deepEqual([...renderPlanning(snapshot, data, artifacts).files], [...files]);
});

test('archive citations render relative to every output and must name an existing record or comment', /** Repository archive evidence links resolve from each generated file, and unknown or unsafe citations fail. */ () => {
    const { snapshot, data, artifacts } = fixture();
    const comment = '11111111-2222-4333-8444-555555555555';
    snapshot.issues[1].comments.push({
        id: comment,
        body: 'Owner evidence for the adoption hold.',
        author: 'Jonathan',
        onBehalfOf: null,
        createdAt: '2026-11-17T01:00:00Z',
        updatedAt: '2026-11-17T01:00:00Z',
        parentId: null,
        quotedText: null,
        resolvedAt: null,
        attachments: [],
    });
    data.snapshotHash = fingerprint(JSON.stringify(snapshot));
    data.sources = pendingSources(snapshot, artifacts);
    data.annotations = [
        {
            issue: 'EVE-2',
            kind: 'blocker',
            date: '2026-11-17',
            summary: 'Adoption remains blocked pending the owner evidence recorded in the archive.',
            sources: [
                `docs/planning/issues/EVE-2.md#comment-${comment}`,
                'docs/planning/issues/EVE-1.md#description',
                'docs/planning/issues/EVE-3.md',
            ],
        },
    ];
    const { files } = renderPlanning(snapshot, data, artifacts);
    const cited = `\\[evidence\\]\\(PREFIX/EVE-2\\.md#comment-${comment}\\), \\[evidence\\]\\(PREFIX/EVE-1\\.md#description\\), \\[evidence\\]\\(PREFIX/EVE-3\\.md\\)`;
    for (const [path, prefix] of [
        ['docs/planning/roadmap/layer-01-01.md', '\\.\\./issues'],
        ['docs/planning/roadmap/README.md', '\\.\\./issues'],
        ['docs/planning/timeline.md', 'issues'],
    ])
        assert.match(files.get(path), new RegExp(cited.replaceAll('PREFIX', prefix)));
    assert.match(
        files.get('docs/planning/roadmap/decision-sources.md'),
        new RegExp(`\\| \\[EVE-2/${comment}\\]\\(\\.\\./issues/EVE-2\\.md#comment-${comment}\\) \\|`)
    );
    for (const source of [
        'docs/planning/issues/EVE-2.md#comment-99999999-2222-4333-8444-555555555555',
        'docs/planning/issues/EVE-9.md',
        'docs/planning/issues/EVE-2.md#elsewhere',
        '../issues/EVE-2.md',
        'http://app.plane.so/tgtgamer/browse/EVE-102/',
        'https://example.test/EVE-2',
    ]) {
        data.annotations[0].sources = [source];
        assert.throws(
            /** Render planning with the unacceptable citation. */ () => {
                renderPlanning(snapshot, data, artifacts);
            },
            /Invalid or duplicate curated annotation/
        );
    }
});

test('annotation sources that share one target render a single evidence link', /** Cited comments that resolve to the same parent work item appear once in tables and accessible SVG labels. */ () => {
    const { snapshot, data, artifacts } = fixture();
    const parent = 'https://app.plane.so/tgtgamer/browse/EVE-101/';
    data.annotations = [
        {
            issue: 'EVE-2',
            kind: 'blocker',
            date: '2026-11-17',
            summary: 'Adoption remains blocked until both recorded checkpoints are reconciled.',
            sources: [parent, parent, 'https://github.com/Resnovas/Eventiva/issues/1#issuecomment-1'],
        },
    ];
    const { files } = renderPlanning(snapshot, data, artifacts);
    const layer = files.get('docs/planning/roadmap/layer-01-01.md');
    assert.equal(layer.split(`[evidence](${parent})`).length - 1, 1);
    assert.match(layer, /\[evidence\]\(https:\/\/github\.com\/Resnovas\/Eventiva\/issues\/1#issuecomment-1\)/);
    assert.match(files.get('docs/planning/roadmap.svg'), new RegExp(`Sources: ${parent.replaceAll('.', '\\.')}, https://github\\.com/`));
});

test('roadmap nodes link the Plane work item when mapped and otherwise the archive page relative to each output', /** SVG and Mermaid node links choose Plane or the archive page and resolve from their own directory. */ () => {
    const { snapshot, data, artifacts } = fixture();
    const { files } = renderPlanning(snapshot, data, artifacts);
    assert.match(files.get('docs/planning/roadmap.svg'), /<a id="EVE-2" href="https:\/\/app\.plane\.so\/tgtgamer\/browse\/EVE-102\/"/);
    assert.match(files.get('docs/planning/roadmap.svg'), /<a id="EVE-3" href="issues\/EVE-3\.md"/);
    assert.match(files.get('docs/planning/roadmap/layer-00-01.svg'), /<a id="EVE-1" href="https:\/\/app\.plane\.so\/tgtgamer\/browse\/EVE-101\/"/);
    assert.match(files.get('docs/planning/roadmap/layer-02-01.svg'), /<a id="EVE-3" href="\.\.\/issues\/EVE-3\.md" xlink:href="\.\.\/issues\/EVE-3\.md"/);
    const mermaid = files.get('docs/planning/roadmap/graph.mmd');
    assert.match(mermaid, /click EVE_1 "https:\/\/app\.plane\.so\/tgtgamer\/browse\/EVE-101\/"/);
    assert.match(mermaid, /click EVE_3 "\.\.\/issues\/EVE-3\.md"/);
    assert.match(
        files.get('docs/planning/roadmap/layer-02-01.md'),
        /\| Issue \/ source specification \| Planning \/ captured state \| Recorded phase \/ project \| All prerequisites \| Open prerequisite blockers \| Unlocks \/ precedes \| Parent \|\n(?:\| --- ){7}\|\n/
    );
});

test('decision evidence links resolve to archive anchors and governed artifacts from each generated index', /** Decision and review-queue links point at the archive description and the artifact from their own directory. */ () => {
    const { snapshot, data, artifacts } = fixture();
    data.sources.find(
        /**
         * Match the first issue's description review.
         *
         * @param {{ id: string }} source - One source review record.
         * @returns {boolean} Whether it reviews `EVE-1/description`.
         */
        (source) => source.id === 'EVE-1/description'
    ).disposition = 'decision';
    data.decisions.push(decision());
    const { files } = renderPlanning(snapshot, data, artifacts);
    assert.match(files.get('docs/planning/decisions.md'), /Evidence: \[EVE-1\/description\]\(issues\/EVE-1\.md#description\)\./);
    const queue = files.get('docs/planning/roadmap/decision-sources.md');
    assert.match(queue, /\| \[EVE-1\/description\]\(\.\.\/issues\/EVE-1\.md#description\) \|/);
    assert.match(queue, /\| \[docs\/architecture\/example\.md\]\(\.\.\/\.\.\/architecture\/example\.md\) \|/);
});

test('rejects incomplete issue enumeration, snapshot status drift and relation drift', /** Snapshot drift and incomplete enumeration raise errors. */ () => {
    const { snapshot, data, artifacts } = fixture();
    snapshot.issues[1].status = 'Done';
    assert.throws(
        /** Render planning from the altered input. */ () => {
            renderPlanning(snapshot, data, artifacts);
        },
        /Snapshot changed/
    );
    data.snapshotHash = fingerprint(JSON.stringify(snapshot));
    snapshot.enumeration.firstIds.push('EVE-4');
    data.snapshotHash = fingerprint(JSON.stringify(snapshot));
    assert.throws(
        /** Render planning from the altered input. */ () => {
            renderPlanning(snapshot, data, artifacts);
        },
        /count or identifier set/
    );
});

test('every source needs exact review coverage, including new comments and changed governed artifacts', /** A missing review or a changed artifact raises an error. */ () => {
    const { snapshot, data, artifacts } = fixture();
    data.sources.pop();
    assert.throws(
        /** Validate the altered planning data. */ () => {
            validatePlanning(snapshot, data, artifacts);
        },
        /source omission/
    );
    data.sources = decisionSources(snapshot, artifacts).map(
        /**
         * Record one source as pending review.
         *
         * @param {{ id: string, hash: string }} source - One inventoried source record.
         * @returns {object} A pending review record for the source.
         */
        (source) => ({
            id: source.id,
            hash: source.hash,
            disposition: 'pending-review',
            reason: 'Still pending full semantic review.',
        })
    );
    artifacts['docs/architecture/example.md'] += 'New owner direction.';
    assert.throws(
        /** Validate the altered planning data. */ () => {
            validatePlanning(snapshot, data, artifacts);
        },
        /source drift/
    );
});

test('source record labeled a decision cannot omit its curated record; invalid authority and invented times fail', /** Decision sources need a record, and invented timestamps or authority fail. */ () => {
    const { snapshot, data, artifacts } = fixture();
    data.sources.find(
        /**
         * Match the first issue's description review.
         *
         * @param {{ id: string }} source - One source review record.
         * @returns {boolean} Whether it reviews `EVE-1/description`.
         */
        (source) => source.id === 'EVE-1/description'
    ).disposition = 'decision';
    assert.throws(
        /** Validate the altered planning data. */ () => {
            validatePlanning(snapshot, data, artifacts);
        },
        /Decision omission/
    );
    data.decisions.push(decision());
    validatePlanning(snapshot, data, artifacts);
    data.decisions[0].timestamp = '2026-11-16T00:00:00Z';
    assert.throws(
        /** Validate the altered planning data. */ () => {
            validatePlanning(snapshot, data, artifacts);
        },
        /Invented decision timestamp/
    );
    data.decisions[0].timestamp = null;
    data.decisions[0].authority = 'auto-approved';
    assert.throws(
        /** Validate the altered planning data. */ () => {
            validatePlanning(snapshot, data, artifacts);
        },
        /authority/
    );
});

test('unreviewed work differs from genuinely ambiguous evidence and remains visible in the strict queue', /** Ambiguous and pending sources both count as unresolved and stay visible. */ () => {
    const { snapshot, data, artifacts } = fixture();
    data.sources[0].disposition = 'ambiguous';
    data.sources[0].reason = 'Conflicting instructions need an owner resolution.';
    const result = renderPlanning(snapshot, data, artifacts);
    assert.equal(result.unresolved, 4);
    assert.match(result.files.get('docs/planning/roadmap/decision-sources.md'), /ambiguous/);
    assert.match(result.files.get('docs/planning/roadmap/decision-sources.md'), /pending-review/);
    assert.match(result.files.get('docs/planning/decisions.md'), /NOT a claim/);
});

test('authored evidence excludes generated content but never ignores changed authored context', /** Fingerprinting ignores the generated region but not authored text, and bad markers fail. */ () => {
    const a = 'Owner record\n<!-- planning:generated:start -->\nold\n<!-- planning:generated:end -->\nContext';
    assert.equal(authoredArtifact(a), authoredArtifact(a.replace('old', 'new')));
    assert.notEqual(authoredArtifact(a), authoredArtifact(a.replace('Context', 'New context')));
    assert.throws(
        /** Strip generated content from text with an unmatched marker. */ () => {
            authoredArtifact('<!-- planning:generated:start -->only');
        },
        /Malformed/
    );
});

test('generated updates preserve delivered human checkpoint and later repository context exactly', /** Merging keeps authored text around the region exactly, and bad markers fail. */ () => {
    const before = '# Delivered human checkpoint\n\nExact command evidence.  \n\n\n';
    const first = mergePlanning(before, 'Generated v1');
    const withContext = `${first}\n## Human context\nKeep verbatim.\n`;
    const next = mergePlanning(withContext, 'Generated v2');
    assert.ok(next.startsWith(before));
    assert.ok(next.endsWith('\n## Human context\nKeep verbatim.\n'));
    assert.doesNotMatch(next, /Generated v1/);
    assert.throws(
        /** Merge into a document with an unmatched marker. */ () => {
            mergePlanning('<!-- planning:generated:end -->', 'new');
        },
        /Malformed/
    );
});

test('filesystem check is read-only, detects SVG drift and strict review blocks incomplete decision acceptance', /** Check mode reports drift without writing, and strict review fails while sources are unresolved. */ () => {
    const { snapshot, data, artifacts } = fixture();
    const scratch = resolve('.amp/in/orb-backup');
    mkdirSync(scratch, { recursive: true });
    const root = mkdtempSync(join(scratch, 'planning-test-'));
    try {
        mkdirSync(join(root, 'tools/documentation'), { recursive: true });
        mkdirSync(join(root, 'docs/architecture'), { recursive: true });
        mkdirSync(join(root, 'docs/planning/issues'), { recursive: true });
        writeFileSync(join(root, 'docs/planning/issues/archive.json'), JSON.stringify(snapshot));
        writeFileSync(join(root, 'tools/documentation/planning-data.json'), JSON.stringify(data));
        for (const [path, text] of Object.entries(artifacts)) writeFileSync(join(root, path), text);
        synchronizePlanning(root);
        assert.deepEqual(synchronizePlanning(root, true).stale, []);
        assert.throws(
            /** Check the fixture while requiring complete review. */ () => {
                synchronizePlanning(root, true, true);
            },
            /Decision review incomplete/
        );
        const svg = join(root, 'docs/planning/roadmap.svg');
        writeFileSync(svg, 'bad SVG');
        assert.deepEqual(synchronizePlanning(root, true).stale, ['docs/planning/roadmap.svg']);
        assert.equal(readFileSync(svg, 'utf8'), 'bad SVG');
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
