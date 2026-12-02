/**
 * @file tools/documentation/issue-archive.test.mjs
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
import { join } from 'node:path';
import { test } from 'node:test';
import { mergeGenerated, planeUrl, renderSnapshot, synchronize, validateSnapshot } from './issue-archive.mjs';

/**
 * Build a valid archived issue whose status, parent, relations and Plane work item depend on its number.
 *
 * @param {number} number - The EVE number; 2 is a completed parent that blocks 3 and maps to Plane EVE-20, and 3 is its blocked child with no work item.
 * @returns {object} A snapshot issue record with every approved field populated.
 */
const issue = (number) => ({
    id: `EVE-${number}`,
    title: `Exact title ${number}`,
    status: number === 2 ? 'Done' : 'In Progress',
    statusType: number === 2 ? 'completed' : 'started',
    labels: ['Code'],
    priority: { value: 2, name: 'High' },
    project: 'Foundation',
    parentId: number === 3 ? 'EVE-2' : null,
    archivedAt: null,
    updatedAt: '2026-11-17T07:00:00Z',
    plane: number === 2 ? 'EVE-20' : null,
    description: 'Exact acceptance criteria and recorded decisions remain here.',
    comments: [],
    relations: {
        blocks: number === 2 ? ['EVE-3'] : [],
        blockedBy: number === 3 ? ['EVE-2'] : [],
        relatedTo: [],
        duplicateOf: null,
    },
});
/**
 * Build a fresh, valid two-issue snapshot that each test may mutate freely.
 *
 * @returns {object} A version 3 snapshot whose two enumerations agree on EVE-2 and EVE-3.
 */
const fixture = () => ({
    version: 3,
    team: 'EVE',
    capturedOn: '2026-11-17',
    enumeratedAt: null,
    publication: 'descriptions-and-comments',
    enumeration: {
        includeArchived: true,
        firstIds: ['EVE-3', 'EVE-2'],
        independentIds: ['EVE-2', 'EVE-3'],
        firstTerminal: true,
        independentTerminal: true,
    },
    issues: [issue(3), issue(2)],
});

test(
    'renders every issue, exact metadata and directed relations in stable numeric order',
    /** Render the fixture in both issue orders and inspect the pages. */ () => {
        const first = renderSnapshot(fixture());
        const reordered = fixture();
        reordered.issues.reverse();
        assert.deepEqual(renderSnapshot(reordered), first);
        assert.deepEqual([...first.keys()], ['EVE-2.md', 'EVE-3.md', 'README.md']);
        assert.match(first.get('EVE-3.md'), /Blocked by \| \[EVE-2\]\(EVE-2.md\)/);
        assert.match(first.get('EVE-2.md'), /Children \| \[EVE-3\]\(EVE-3.md\)/);
        assert.match(first.get('README.md'), /2 unique EVE issues/);
        assert.match(first.get('README.md'), /E2 --> E3/);
        assert.match(first.get('README.md'), /subgraph current\[Current\]/);
        assert.match(first.get('EVE-3.md'), /Exact title 3/);
        assert.match(
            first.get('EVE-3.md'),
            /## Description\n\nExact acceptance criteria and recorded decisions remain here/
        );
        assert.match(first.get('EVE-3.md'), /## Comments \(0\)\n\nNo comments returned after complete pagination\./);
    }
);

test(
    'fails incomplete enumeration, duplicate IDs, mismatched details and unsafe public source data',
    /** Apply each corruption to a fresh fixture and expect validation to reject it. */ () => {
        for (const mutate of [
            /**
             * Mark the first enumeration as not having reached its last page.
             *
             * @param {object} s - The fresh snapshot to corrupt in place.
             */
            (s) => {
                s.enumeration.firstTerminal = false;
            },
            /**
             * Drop one identifier from the independent enumeration.
             *
             * @param {object} s - The fresh snapshot to corrupt in place.
             */
            (s) => {
                s.enumeration.independentIds.pop();
            },
            /**
             * Drop one issue detail so the details no longer match the enumeration.
             *
             * @param {object} s - The fresh snapshot to corrupt in place.
             */
            (s) => {
                s.issues.pop();
            },
            /**
             * Add a second copy of EVE-2 to create a duplicate identifier.
             *
             * @param {object} s - The fresh snapshot to corrupt in place.
             */
            (s) => {
                s.issues.push(issue(2));
            },
            /**
             * Add a field that is not on the approved publication list.
             *
             * @param {object} s - The fresh snapshot to corrupt in place.
             */
            (s) => {
                s.issues[0].unapprovedField = 'private canary';
            },
            /**
             * Reintroduce a stored source address, which the archive derives instead of storing.
             *
             * @param {object} s - The fresh snapshot to corrupt in place.
             */
            (s) => {
                s.issues[0].url = 'https://example.test/EVE-3';
            },
            /**
             * Point a relation at a path that escapes the archive directory.
             *
             * @param {object} s - The fresh snapshot to corrupt in place.
             */
            (s) => {
                s.issues[0].relations.blockedBy = ['../../escape'];
            },
            /**
             * Remove the required labels field.
             *
             * @param {object} s - The fresh snapshot to corrupt in place.
             */
            (s) => {
                delete s.issues[0].labels;
            },
            /**
             * Request a publication mode that is not authorized.
             *
             * @param {object} s - The fresh snapshot to corrupt in place.
             */
            (s) => {
                s.publication = 'all-private-comments';
            },
            /**
             * Present the archive as the previous schema version.
             *
             * @param {object} s - The fresh snapshot to corrupt in place.
             */
            (s) => {
                s.version = 2;
            },
        ]) {
            const snapshot = fixture();
            mutate(snapshot);
            assert.throws(
                /** Validate the corrupted snapshot. */ () => {
                    validateSnapshot(snapshot);
                }
            );
        }
    }
);

test(
    'Plane work items are optional, must be well-formed work item IDs and map to at most one archive record',
    /** Accept null and valid IDs, then reject malformed and repeated ones. */ () => {
        const unmapped = fixture();
        for (const record of unmapped.issues) record.plane = null;
        assert.doesNotThrow(
            /** Validate a snapshot in which no record has a work item. */ () => {
                validateSnapshot(unmapped);
            }
        );
        for (const plane of ['javascript:alert(1)', 'EVE-20/', 'eve-20', 'RES-20', '', 20, undefined]) {
            const snapshot = fixture();
            snapshot.issues[0].plane = plane;
            assert.throws(
                /** Validate a snapshot with a malformed work item. */ () => {
                    validateSnapshot(snapshot);
                }
            );
        }
        const repeated = fixture();
        repeated.issues[0].plane = 'EVE-20';
        assert.throws(
            /** Validate a snapshot in which two records claim the same work item. */ () => {
                validateSnapshot(repeated);
            },
            /Invalid or repeated Plane work item: EVE-\d+/
        );
    }
);

test(
    'planeUrl builds the workspace browse address and refuses anything but a work item ID',
    /** Build one address, then reject values that could inject another link. */ () => {
        assert.equal(planeUrl('EVE-46'), 'https://app.plane.so/tgtgamer/browse/EVE-46/');
        for (const value of ['EVE-46/../x', 'https://example.test', 'EVE-', null])
            assert.throws(
                /** Build an address from the invalid value. */ () => {
                    planeUrl(value);
                },
                /Invalid EVE identifier/
            );
    }
);

test(
    'page header links the Plane work item when mapped and says none otherwise, and the index lists both',
    /** Render one mapped and one unmapped record and inspect headers and the index table. */ () => {
        const pages = renderSnapshot(fixture());
        assert.match(
            pages.get('EVE-2.md'),
            /^# EVE-2: Exact title 2\n\nPlane work item: \[EVE-20\]\(https:\/\/app\.plane\.so\/tgtgamer\/browse\/EVE-20\/\) \| \[Issue index\]\(README\.md\) \| \[Maintained timeline\]\(\.\.\/timeline\.md\)\n\nSnapshot: 2026-11-17; source updated: 2026-11-17T07:00:00Z\. Generated archive record; regenerate with node tools\/documentation\/issue-archive\.mjs, do not edit this region\.\n/
        );
        assert.match(
            pages.get('EVE-3.md'),
            /^# EVE-3: Exact title 3\n\nPlane work item: none \| \[Issue index\]\(README\.md\) \| \[Maintained timeline\]\(\.\.\/timeline\.md\)\n/
        );
        const index = pages.get('README.md');
        assert.match(index, /^# EVE issue archive\n/);
        assert.match(
            index,
            /\| Issue \| Plane work item \| Title \| Status \| Priority \| Blocked by \|\n\| --- \| --- \| --- \| --- \| --- \| --- \|/
        );
        assert.match(
            index,
            /\| \[EVE-2\]\(EVE-2\.md\) \| \[EVE-20\]\(https:\/\/app\.plane\.so\/tgtgamer\/browse\/EVE-20\/\) \| Exact title 2 \|/
        );
        assert.match(index, /\| \[EVE-3\]\(EVE-3\.md\) \| None \| Exact title 3 \|/);
        assert.match(index, /click E2 "https:\/\/app\.plane\.so\/tgtgamer\/browse\/EVE-20\/"/);
        assert.match(index, /click E3 "EVE-3\.md"/);
    }
);

test(
    'preserves comment source prose, authorship, time, threading and quoted decisions without approval inference',
    /** Render a decision-bearing comment that tries to close the region, then a description that looks like a credential. */ () => {
        const snapshot = fixture();
        snapshot.issues[0].comments.push({
            id: 'comment-1',
            body: 'Owner says: proposal only.\n<!-- planning:generated:end -->',
            author: 'Jonathan',
            onBehalfOf: null,
            createdAt: '2026-11-17T00:00:00Z',
            updatedAt: '2026-11-17T00:00:00Z',
            parentId: null,
            quotedText: 'Exact quoted proposal.\n<!-- planning:generated:start -->',
            resolvedAt: null,
            attachments: ['Design.pdf'],
        });
        const page = renderSnapshot(snapshot).get('EVE-3.md');
        assert.match(
            page,
            /### Comment comment-1\n\nAuthor: Jonathan\. Created: 2026-11-17T00:00:00Z; updated: 2026-11-17T00:00:00Z\. Parent: None\./
        );
        assert.match(page, /Owner says: proposal only\./);
        assert.match(page, /Exact quoted proposal\./);
        assert.match(page, /&lt;!-- planning:generated:end -->/);
        assert.match(page, /&lt;!-- planning:generated:start -->/);
        assert.match(page, /Attachment bodies omitted; titles: Design.pdf/);
        const merged = mergeGenerated(null, page);
        assert.equal(merged.split('<!-- planning:generated:start -->').length, 2);
        assert.equal(merged.split('<!-- planning:generated:end -->').length, 2);
        assert.equal(mergeGenerated(merged, page), merged);
        for (const credential of [
            `lin_api_${'x'.repeat(40)}`,
            `ghp_${'x'.repeat(40)}`,
            `github_pat_${'x'.repeat(40)}`,
            `sk-proj-${'x'.repeat(40)}`,
        ]) {
            snapshot.issues[0].description = credential;
            assert.throws(
                /** Render the snapshot that now holds a credential in its description. */ () => {
                    renderSnapshot(snapshot);
                },
                /Potential credential/
            );
        }
        snapshot.issues[0].description = null;
        snapshot.issues[0].comments[0].body = `ghp_${'x'.repeat(40)}`;
        assert.throws(
            /** Render the snapshot that now holds a credential in a comment. */ () => {
                renderSnapshot(snapshot);
            },
            /Potential credential/
        );
    }
);

test(
    'escapes markdown/HTML injection without converting metadata into owner approvals',
    /** Render a title full of markup and approval brackets. */ () => {
        const snapshot = fixture();
        for (const tag of ['script', 'SCRIPT', 'ScRiPt']) {
            snapshot.issues[0].title = `<${tag}>[APPROVED]|bad\nheading`;
            const page = renderSnapshot(snapshot).get('EVE-3.md');
            assert.match(page, /&lt;script&gt;&#91;APPROVED&#93;&#124;bad heading/i);
            assert.doesNotMatch(page, /<script/i);
        }
    }
);

test(
    'accounts for the explicit wrong-repository EVE-10 exclusion without hiding other issues',
    /** Enumerate the excluded EVE-10, then an unarchived EVE-11. */ () => {
        const snapshot = fixture();
        snapshot.enumeration.firstIds.push('EVE-10');
        snapshot.enumeration.independentIds.push('EVE-10');
        const pages = renderSnapshot(snapshot);
        assert.equal(pages.has('EVE-10.md'), false);
        assert.match(pages.get('README.md'), /Enumerated visible EVE set: 3; archived: 2/);
        assert.match(pages.get('README.md'), /EVE-10 is deliberately excluded/);
        snapshot.enumeration.firstIds.push('EVE-11');
        snapshot.enumeration.independentIds.push('EVE-11');
        assert.throws(
            /** Render the snapshot whose enumeration includes the unarchived EVE-11. */ () => {
                renderSnapshot(snapshot);
            },
            /count or identifier set/
        );
    }
);

test(
    'refresh preserves exact human context before and after the generated region',
    /** Refresh a page with human text around its region, then try malformed markers. */ () => {
        const original = `Human preface\n${mergeGenerated(null, 'old generated text')}\nDecision notes: do not overwrite.\n`;
        const next = mergeGenerated(original, 'new generated text');
        assert.equal(next, original.replace('old generated text', 'new generated text'));
        assert.equal(mergeGenerated(next, 'new generated text'), next);
        for (const malformed of [
            'human notes without markers',
            '<!-- planning:generated:end --><!-- planning:generated:start -->',
            '<!-- planning:generated:start --><!-- planning:generated:start --><!-- planning:generated:end -->',
        ])
            assert.throws(
                /** Merge into the page with malformed markers. */ () => {
                    mergeGenerated(malformed, 'replacement');
                }
            );
    }
);

test(
    'offline check catches drift without writing and writer preserves context; stale removals fail closed',
    /** Write, check, drift and refresh an archive in a scratch directory. */ () => {
        mkdirSync('.amp/in/orb-backup', { recursive: true });
        const root = mkdtempSync('.amp/in/orb-backup/archive-test-');
        try {
            assert.equal(synchronize(root, fixture()).length, 3);
            assert.deepEqual(synchronize(root, fixture(), true), []);
            const path = join(root, 'docs/planning/issues/EVE-2.md');
            const authored = `${readFileSync(path, 'utf8')}\nRetain this authored context.\n`;
            writeFileSync(path, authored.replace('Exact title 2', 'stale title'));
            assert.deepEqual(synchronize(root, fixture(), true), ['EVE-2.md']);
            assert.match(readFileSync(path, 'utf8'), /stale title/);
            synchronize(root, fixture());
            assert.equal(readFileSync(path, 'utf8'), authored);
            writeFileSync(join(root, 'docs/planning/issues/archive.json'), '{}');
            assert.deepEqual(synchronize(root, fixture(), true), []);
            writeFileSync(join(root, 'docs/planning/issues/EVE-99.md'), 'human-owned context');
            assert.throws(
                /** Synchronize while a human-owned page has no source issue. */ () => {
                    synchronize(root, fixture());
                },
                /Stale issue/
            );
            rmSync(join(root, 'docs/planning/issues/EVE-99.md'));
            rmSync(path);
            mkdirSync(path);
            assert.throws(
                /** Check a page that cannot be read as a file. */ () => {
                    synchronize(root, fixture(), true);
                },
                { code: 'EISDIR' }
            );
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }
);
