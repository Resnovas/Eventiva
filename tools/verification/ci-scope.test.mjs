/**
 * @file tools/verification/ci-scope.test.mjs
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
import test from 'node:test';
import { classify, forcesFullRun, isDocsOnlyPath } from './ci-scope.mjs';

await test('only prose that no job reads takes the docs-only path', /** Pin both sides of the docs-only boundary. */ () => {
    for (const path of [
        'AGENTS.md',
        'README.md',
        'LLMS.md',
        'docs/foundation.md',
        'docs/planning/timeline.md',
        'docs/images/flow.png',
        '.github/PULL_REQUEST_TEMPLATE.md',
        '.github/ISSUE_TEMPLATE/bug_report.yml',
        '.agents/skills/graphify/SKILL.md',
    ])
        assert.equal(isDocsOnlyPath(path), true, path);
    for (const path of [
        'docs/verification/registry.md',
        '.github/workflows/ci.yml',
        '.github/actions/setup/action.yml',
        '.github/smartcloud.yml',
        'apps/server/README.md',
        'packages/contracts/README.md',
        'tests/storage/README.md',
        'tools/documentation/check.mjs',
        'ai-docs/src/13_storage/index.md',
        'storage/migrations/postgres/0001.sql',
        'nx.json',
        'package.json',
        'pnpm-lock.yaml',
        'eslint.config.mjs',
    ])
        assert.equal(isDocsOnlyPath(path), false, path);
});

await test('the safety-net events always run everything and unknown changes never shrink a run', /** Keep the merge queue and main as complete verification. */ () => {
    for (const event of ['push', 'merge_group', 'workflow_dispatch', 'schedule', ''])
        assert.equal(classify(event, ['docs/foundation.md']), 'full', event);
    assert.equal(classify('pull_request', null), 'full');
    assert.equal(classify('pull_request', ['docs/foundation.md', 'AGENTS.md']), 'docs');
    assert.equal(classify('pull_request', ['docs/foundation.md', 'apps/client/src/App.tsx']), 'affected');
    assert.equal(classify('pull_request', []), 'docs');
});

await test('a pull request that changes CI or the workspace manifest proves the whole pipeline', /** Nx affected cannot see workflow or catalogue changes. */ () => {
    for (const path of ['.github/workflows/ci.yml', '.github/actions/postgres/action.yml', 'pnpm-workspace.yaml', '.nx/workflows/agents.yaml'])
        assert.equal(forcesFullRun(path), true, path);
    for (const path of ['.github/workflows/house-codeql.yml', 'nx.json', 'apps/client/src/App.tsx', '.nx/workflowsX/agents.yaml'])
        assert.equal(forcesFullRun(path), false, path);
    assert.equal(classify('pull_request', ['docs/foundation.md', '.github/workflows/ci.yml']), 'full');
});
