/**
 * @file tests/contracts/src/telemetry.spec.ts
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

import {
    GenAiAttributes,
    ToolCallAttributes,
    ToolCallError,
    ToolCallName,
    toolCallSpan,
} from '@eventiva/contracts/telemetry';
import { describe, expect, it } from '@effect/vitest';
import { Either, Schema } from 'effect';

const metadata = { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.type': 'function' };

/**
 * Decode a candidate tool-call attribute set exactly as an exported record is checked.
 *
 * @param attributes - The candidate exported attributes.
 * @returns The decoding result; excess keys are failures.
 */
const decode = (attributes: unknown) =>
    Schema.decodeUnknownEither(ToolCallAttributes)(attributes, { onExcessProperty: 'error' });

describe(
    'Tool-call analytics contract',
    /** Pin the metadata-only GenAI span vocabulary (EVE-371). */ () => {
        it(
            'uses OpenTelemetry GenAI names and a static span code',
            /** Pin exported names so a rename cannot silently widen or break the allow-list. */ () => {
                expect(GenAiAttributes).toEqual({
                    operationName: 'gen_ai.operation.name',
                    toolName: 'gen_ai.tool.name',
                    toolType: 'gen_ai.tool.type',
                    errorType: 'error.type',
                });
                expect(toolCallSpan).toBe('gen_ai.execute_tool');
                expect(ToolCallError.literals).toEqual(['denied', 'unavailable', 'stale', '_OTHER']);
            }
        );

        it(
            'accepts only allow-listed metadata',
            /** Admit the minimal success and failure dimensions. */ () => {
                expect(Either.isRight(decode(metadata))).toBe(true);
                expect(Either.isRight(decode({ ...metadata, 'gen_ai.tool.name': 'events.tickets.create' }))).toBe(true);
                expect(Either.isRight(decode({ ...metadata, 'error.type': '_OTHER' }))).toBe(true);
            }
        );

        it(
            'rejects payload, identifier and free-text dimensions',
            /** Prove arguments, results, run identifiers and denial text are not representable. */ () => {
                for (const extra of [
                    { 'gen_ai.tool.call.arguments': '{"email":"alice@example.test"}' },
                    { 'gen_ai.tool.call.result': 'secret' },
                    { 'gen_ai.tool.call.id': '019b0000-0000-7000-8000-000000002001' },
                    { 'gen_ai.conversation.id': '019b0000-0000-7000-8000-000000002001' },
                    { 'error.message': 'invocation-denied' },
                ])
                    expect(Either.isLeft(decode({ ...metadata, ...extra }))).toBe(true);
                expect(Either.isLeft(decode({ ...metadata, 'error.type': 'invocation-denied' }))).toBe(true);
                expect(Either.isLeft(decode({ ...metadata, 'gen_ai.operation.name': 'chat' }))).toBe(true);
            }
        );

        it(
            'exports only canonical action names of bounded length as tool names',
            /** Reject user-shaped or oversized names before any allow-list check. */ () => {
                expect(Schema.is(ToolCallName)('fixture.echo')).toBe(true);
                for (const name of ['Fixture.Echo', 'alice@example.test', 'single', `a.${'b'.repeat(95)}`])
                    expect(Schema.is(ToolCallName)(name)).toBe(false);
            }
        );
    }
);
