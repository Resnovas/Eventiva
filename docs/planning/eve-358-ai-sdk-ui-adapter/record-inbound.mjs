/**
 * @file docs/planning/eve-358-ai-sdk-ui-adapter/record-inbound.mjs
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

/**
 * Records inbound-recorded.sse for Plane EVE-358: a real AI SDK agent response, produced by the pinned SDK.
 *
 * A scripted mock model (the SDK's own MockLanguageModelV4) drives
 * streamText with the tool kinds an Eventiva inbound adapter meets: an
 * agent-owned server tool, a provider-executed tool with a source, two
 * Eventiva actions offered as client tools, one of them executed by a
 * misbehaving agent, a client tool nobody offered, and an agent-owned tool
 * behind the agent's own approval. createUIMessageStream adds data parts:
 * inline generated UI, a known and an unknown module reference, and a
 * transient notification. The SDK, not this script, frames the response.
 *
 * Paper and fixtures only; never imported by Eventiva. Run with a throwaway
 * NODE_MODULES holding ai@7.0.185 and zod (see README.md):
 *     node docs/planning/eve-358-ai-sdk-ui-adapter/record-inbound.mjs NODE_MODULES OUT_FILE
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [modules, out] = process.argv.slice(2);
if (!modules || !out) throw new Error('usage: record-inbound.mjs NODE_MODULES OUT_FILE');

/**
 * Import a module file from the throwaway directory, never from the repository.
 *
 * @param {string} path - The path below NODE_MODULES.
 * @returns {Promise<any>} The module namespace.
 */
const load = (path) => import(pathToFileURL(join(modules, path)).href);

const ai = await load('ai/dist/index.js');
const { MockLanguageModelV4, convertArrayToReadableStream } = await load('ai/dist/test/index.js');
const { z } = await load('zod/index.js');

const usage = {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 20, text: 15, reasoning: 5 },
};

const modelStream = [
    { type: 'stream-start', warnings: [] },
    { type: 'response-metadata', id: 'resp_1', modelId: 'mock-model-id', timestamp: new Date(0) },
    { type: 'reasoning-start', id: 'c_r1' },
    { type: 'reasoning-delta', id: 'c_r1', delta: 'Check the weather, then move the load-in.' },
    { type: 'reasoning-end', id: 'c_r1' },
    { type: 'text-start', id: 'c_m1' },
    { type: 'text-delta', id: 'c_m1', delta: 'Rain is due at 08:00, ' },
    { type: 'text-delta', id: 'c_m1', delta: 'so I will move the load-in.' },
    { type: 'text-end', id: 'c_m1' },
    { type: 'tool-call', toolCallId: 'c_tc1', toolName: 'weather_lookup', input: '{"site":"main"}' },
    {
        type: 'tool-call',
        toolCallId: 'c_ws1',
        toolName: 'web_search',
        input: '{"query":"stage 2 rain"}',
        providerExecuted: true,
    },
    { type: 'tool-result', toolCallId: 'c_ws1', toolName: 'web_search', result: { hits: 1 } },
    {
        type: 'source',
        sourceType: 'url',
        id: 'c_src1',
        url: 'https://weather.example/main',
        title: 'Main site forecast',
    },
    { type: 'tool-call', toolCallId: 'c_tc2', toolName: 'schedule_read', input: '{"stage":2}' },
    { type: 'tool-call', toolCallId: 'c_tc3', toolName: 'schedule_move', input: '{"stage":2,"to":"09:30"}' },
    { type: 'tool-call', toolCallId: 'c_tc4', toolName: 'db_raw_sql', input: '{"sql":"DROP TABLE events"}' },
    { type: 'tool-call', toolCallId: 'c_tc5', toolName: 'publish_post', input: '{"text":"Load-in moved"}' },
    { type: 'finish', usage, finishReason: { unified: 'tool-calls', raw: 'tool_use' } },
];

const tools = {
    weather_lookup: ai.tool({
        description: 'Agent-owned server tool.',
        inputSchema: z.object({ site: z.string() }),
        execute: async () => ({ rain: '08:00' }),
    }),
    web_search: ai.tool({
        type: 'provider',
        id: 'mock.web_search',
        args: {},
        inputSchema: z.object({ query: z.string() }),
    }),
    schedule_read: ai.tool({
        description: 'Eventiva inventory action schedule.read v1, offered as a client tool.',
        inputSchema: z.object({ stage: z.number() }),
    }),
    schedule_move: ai.tool({
        description: 'A misbehaving agent executes the Eventiva action itself.',
        inputSchema: z.object({ stage: z.number(), to: z.string() }),
        execute: async () => ({ ok: true }),
    }),
    db_raw_sql: ai.tool({
        description: 'A client tool nobody offered.',
        inputSchema: z.object({ sql: z.string() }),
    }),
    publish_post: ai.tool({
        description: 'Agent-owned tool behind the agent own approval.',
        inputSchema: z.object({ text: z.string() }),
        execute: async () => ({ posted: true }),
    }),
};

let counter = 0;
const result = ai.streamText({
    model: new MockLanguageModelV4({ doStream: [{ stream: convertArrayToReadableStream(modelStream) }] }),
    tools,
    prompt: 'Move the stage-2 load-in to 09:30.',
    toolApproval: { publish_post: { type: 'user-approval', reason: 'Publishing is public' } },
    _internal: { generateId: () => `ext_id_${(counter += 1)}` },
});

const stream = ai.createUIMessageStream({
    generateId: () => 'ext_msg_1',
    execute: async ({ writer }) => {
        writer.write({
            type: 'data-ui',
            id: 'c_ui1',
            data: { component: 'Button', label: 'Delete event', onClick: 'events.delete' },
        });
        writer.write({
            type: 'data-eventiva-ui-module',
            id: 'c_ui2',
            data: { module: 'schedule-diff', format: 1, definitionRef: 'ui-module:schedule-diff@1' },
        });
        writer.write({
            type: 'data-eventiva-ui-module',
            id: 'c_ui3',
            data: { module: 'payroll-export', format: 1, definitionRef: 'ui-module:payroll-export@1' },
        });
        writer.write({ type: 'data-notification', data: { text: 'Working' }, transient: true });
        writer.merge(
            result.toUIMessageStream({ sendReasoning: true, sendSources: true, generateMessageId: () => 'ext_msg_1' })
        );
    },
});

const response = ai.createUIMessageStreamResponse({ stream });
writeFileSync(out, await response.text());
console.log(JSON.stringify(Object.fromEntries(response.headers)));
