/**
 * @file packages/contracts/src/json-schema.ts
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

import { type Cause, Data, Effect, Either, Option, Schema, SchemaAST } from 'effect';
import type { ActionSchema } from './action.ts';

/**
 * Schema for conservative LLM tool-schema provider profiles, not provider request envelopes or strict-mode guarantees.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { Provider } from '@eventiva/contracts/json-schema';
 * const provider = Schema.decodeUnknownSync(Provider)('anthropic');
 */
export const Provider = Schema.Literal('anthropic', 'openai', 'google');
/**
 * Supported model provider target for conservative JSON Schema compilation.
 *
 * @since 0.0.1
 * @example
 * import type { Provider } from '@eventiva/contracts/json-schema';
 * const target: Provider = 'google';
 */
export type Provider = typeof Provider.Type;

/**
 * Conservative JSON-valued tool-schema subset; optional keys remain optional and arbitrary provider keywords are excluded.
 *
 * @since 0.0.1
 * @example
 * import type { ProviderSchema } from '@eventiva/contracts/json-schema';
 * const textSchema: ProviderSchema = { type: 'string', minLength: 1 };
 */
export interface ProviderSchema {
    readonly type: 'string' | 'number' | 'integer' | 'boolean' | 'null' | 'object' | 'array';
    readonly properties?: Readonly<Record<string, ProviderSchema>>;
    readonly required?: ReadonlyArray<string>;
    readonly additionalProperties?: false;
    readonly items?: ProviderSchema;
    readonly enum?: ReadonlyArray<string | number | boolean | null>;
    readonly description?: string;
    readonly minLength?: number;
    readonly maxLength?: number;
    readonly pattern?: string;
    readonly format?: 'date-time';
    readonly minimum?: number;
    readonly maximum?: number;
    readonly exclusiveMinimum?: number;
    readonly exclusiveMaximum?: number;
    readonly multipleOf?: number;
    readonly minItems?: number;
    readonly maxItems?: number;
}

/** Locate an unrepresentable schema node for one provider without retaining handlers or submitted input values. */
interface UnsupportedSchemaFields {
    readonly provider: Provider;
    readonly path: string;
    readonly reason: string;
}
/** Construct an exact yieldable conversion failure while keeping vendor constructor generics private. */
const UnsupportedSchemaBase: new (args: UnsupportedSchemaFields) => Cause.YieldableError &
    UnsupportedSchemaFields & {
        readonly _tag: 'UnsupportedSchema';
    } = Data.TaggedError('UnsupportedSchema');
/**
 * Error returned when schema compilation fails closed rather than advertising a weakened provider contract.
 *
 * @since 0.0.1
 * @example
 * import { UnsupportedSchema } from '@eventiva/contracts/json-schema';
 * const err = new UnsupportedSchema({ provider: 'google', path: '$.pattern', reason: 'Unsupported string keyword: pattern' });
 */
export class UnsupportedSchema extends UnsupportedSchemaBase {}

const constraints: Readonly<Record<string, ReadonlyArray<string>>> = {
    string: ['minLength', 'maxLength', 'pattern', 'format'],
    number: ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'],
    integer: ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'],
    array: ['minItems', 'maxItems'],
};

const Refinement = Schema.Struct({
    minLength: Schema.optionalWith(Schema.Number, { exact: true }),
    maxLength: Schema.optionalWith(Schema.Number, { exact: true }),
    pattern: Schema.optionalWith(Schema.String, { exact: true }),
    format: Schema.optionalWith(Schema.Literal('date-time'), { exact: true }),
    minimum: Schema.optionalWith(Schema.Number, { exact: true }),
    maximum: Schema.optionalWith(Schema.Number, { exact: true }),
    exclusiveMinimum: Schema.optionalWith(Schema.Number, { exact: true }),
    exclusiveMaximum: Schema.optionalWith(Schema.Number, { exact: true }),
    multipleOf: Schema.optionalWith(Schema.Number, { exact: true }),
    minItems: Schema.optionalWith(Schema.Number, { exact: true }),
    maxItems: Schema.optionalWith(Schema.Number, { exact: true }),
});
const isConstraint = Schema.is(Schema.keyof(Refinement));
// The pinned Effect UUID already spells out both ASCII cases; its i flag adds no accepted characters.
const uuidPattern = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
const uuidV7Pattern = '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';

/**
 * Classify a JSON literal without treating `null` as an object; callers reject nonfinite numeric literals beforehand.
 *
 * @param value - Finite JSON primitive literal being mapped to a JSON Schema type name.
 * @returns The JSON Schema primitive keyword (`null`, `string`, `number`, or `boolean`).
 */
const primitiveType = (value: string | number | boolean | null) =>
    value === null ? 'null' : typeof value === 'string' ? 'string' : typeof value === 'number' ? 'number' : 'boolean';

/**
 * Compile the structural, JSON-valued part of an Effect Schema for a provider without executing user code.
 *
 * Transformations, recursive schemas, unannotated filters, records, tuples, and general unions fail closed. Object composition via `Schema.extend` is already flattened in the Effect AST, and explicit JSON Schema overrides on non-refinement nodes are rejected. Refinement annotations are treated as declared wire constraints, `encodedSchema` is avoided so post-transform checks are never erased, and optional keys stay optional.
 *
 * @since 0.0.1
 * @param schema - Effect schema wrapper exposing the `ast` to compile.
 * @param provider - Target LLM provider profile whose supported keyword subset is enforced.
 * @returns An Effect yielding the compiled `ProviderSchema`, or failing with `UnsupportedSchema` on any unrepresentable node or constraint.
 * @fails {UnsupportedSchema} When the AST contains unsupported constructs, non-JSON literals, conflicting constraints, or provider-disallowed keywords.
 * @example
 * import { Schema } from 'effect';
 * import { make } from '@eventiva/contracts/json-schema';
 * const compiled = make(Schema.Struct({ id: Schema.String }), 'anthropic');
 */
export const make = (
    schema: Pick<ActionSchema, 'ast'>,
    provider: Provider
): Effect.Effect<ProviderSchema, UnsupportedSchema> => {
    /**
     * Attribute unsupported syntax or constraints to the exact traversal path and requested provider.
     *
     * @param path - JSONPath-like location (rooted at `$`) where compilation stopped.
     * @param reason - Short diagnostic explaining which schema construct or keyword is rejected.
     * @returns A failing Effect carrying `UnsupportedSchema` for the current `provider`.
     */
    const fail = (path: string, reason: string) => Effect.fail(new UnsupportedSchema({ provider, path, reason }));
    /**
     * Recursively compile only explicitly supported structural nodes without executing refinement predicates or transformations.
     *
     * @param ast - Current Effect `SchemaAST.AST` node under inspection.
     * @param path - Traversal path from `$` to `ast` for error reporting.
     * @returns An Effect yielding the compiled `ProviderSchema` subtree or failing with `UnsupportedSchema`.
     */
    const visit = (ast: SchemaAST.AST, path: string): Effect.Effect<ProviderSchema, UnsupportedSchema> =>
        Effect.gen(
            /** Preserve supported wire constraints or reject the node instead of silently erasing validation. */ function* () {
                // Structural overrides could hide transforms or validation absent from the advertised contract.
                const annotation = SchemaAST.getJSONSchemaAnnotation(ast);
                if (ast._tag !== 'Refinement' && Option.isSome(annotation)) {
                    return yield* fail(path, 'JSON Schema overrides are unsupported');
                }
                const description = Option.getOrUndefined(SchemaAST.getDescriptionAnnotation(ast));
                let result: ProviderSchema;
                switch (ast._tag) {
                    case 'StringKeyword':
                        result = { type: 'string' };
                        break;
                    case 'NumberKeyword':
                        result = { type: 'number' };
                        break;
                    case 'BooleanKeyword':
                        result = { type: 'boolean' };
                        break;
                    case 'Literal':
                        if (
                            typeof ast.literal === 'bigint' ||
                            (typeof ast.literal === 'number' && !Number.isFinite(ast.literal))
                        ) {
                            return yield* fail(path, 'Non-JSON literals are unsupported');
                        }
                        result = { type: primitiveType(ast.literal), enum: [ast.literal] };
                        break;
                    case 'Union': {
                        if (
                            path === '$' ||
                            !ast.types.every(
                                /**
                                 * Check whether a union member is a literal eligible for this conservative nested enum subset.
                                 *
                                 * @param member - Union arm AST node being inspected.
                                 * @returns `true` when `member` is a `Literal` node.
                                 */
                                (member) => member._tag === 'Literal'
                            )
                        ) {
                            return yield* fail(path, 'Only nested homogeneous literal unions are supported');
                        }
                        const values: Array<string | number | boolean | null> = [];
                        for (const member of ast.types) {
                            if (member._tag !== 'Literal') return yield* fail(path, 'Only literal enums are supported');
                            const value = member.literal;
                            if (
                                typeof value === 'bigint' ||
                                value === null ||
                                (typeof value === 'number' && !Number.isFinite(value)) ||
                                (values.length > 0 && typeof value !== typeof values[0])
                            ) {
                                return yield* fail(path, 'Mixed, non-JSON or nullable enums are unsupported');
                            }
                            values.push(value);
                        }
                        const first = values[0];
                        if (first === undefined) return yield* fail(path, 'Empty literal enums are unsupported');
                        result = { type: primitiveType(first), enum: values };
                        break;
                    }
                    case 'TypeLiteral': {
                        if (ast.indexSignatures.length > 0)
                            return yield* fail(path, 'Index signatures are unsupported');
                        const properties: Record<string, ProviderSchema> = {};
                        const required: Array<string> = [];
                        for (const property of ast.propertySignatures) {
                            if (typeof property.name !== 'string')
                                return yield* fail(path, 'Non-string keys are unsupported');
                            let type = property.type;
                            if (property.isOptional && type._tag === 'Union') {
                                // Missing optional keys have no JSON value; required undefined remains unsupported.
                                const members = type.types.filter(
                                    /**
                                     * Remove only the `UndefinedKeyword` arm introduced for an optional property.
                                     *
                                     * @param member - Union arm AST node on the optional property signature.
                                     * @returns `true` for every arm other than `UndefinedKeyword`.
                                     */
                                    (member) => member._tag !== 'UndefinedKeyword'
                                );
                                type = SchemaAST.Union.make(members);
                            }
                            // Define an own data property so a schema key such as __proto__ cannot change the result's prototype.
                            Object.defineProperty(properties, property.name, {
                                value: yield* visit(type, `${path}.${property.name}`),
                                enumerable: true,
                            });
                            if (!property.isOptional) required.push(property.name);
                        }
                        result = { type: 'object', properties, required, additionalProperties: false };
                        break;
                    }
                    case 'TupleType': {
                        const element = ast.rest[0];
                        if (ast.elements.length > 0 || ast.rest.length !== 1 || element === undefined) {
                            return yield* fail(path, 'Only homogeneous arrays are supported');
                        }
                        result = { type: 'array', items: yield* visit(element.type, `${path}[]`) };
                        break;
                    }
                    case 'Refinement': {
                        if (Option.isNone(annotation))
                            return yield* fail(path, 'Refinement needs a JSON Schema annotation');
                        const base = yield* visit(ast.from, path);
                        const parsed = Schema.decodeUnknownEither(
                            Schema.Record({
                                key: Schema.String,
                                value: Schema.Union(Schema.String, Schema.Number, Schema.Boolean, Schema.Null),
                            })
                        )(annotation.value);
                        if (Either.isLeft(parsed)) return yield* fail(path, 'Invalid refinement annotation');
                        const pattern = ast.annotations[Schema.PatternSchemaId];
                        const exactUuid =
                            Option.getOrUndefined(SchemaAST.getSchemaIdAnnotation(ast)) === Schema.UUIDSchemaId &&
                            typeof pattern === 'object' &&
                            pattern !== null &&
                            'regex' in pattern &&
                            pattern.regex instanceof RegExp &&
                            pattern.regex.source === uuidPattern &&
                            pattern.regex.flags === 'i' &&
                            parsed.right.pattern === uuidPattern &&
                            parsed.right.format === 'uuid' &&
                            Object.keys(parsed.right).length === 2;
                        // UUID's runtime contract is exactly the pattern, not a provider-specific format validator.
                        const additions = exactUuid ? { pattern: uuidPattern } : parsed.right;
                        if (Object.keys(additions).length === 0)
                            return yield* fail(path, 'Empty refinement annotation');
                        if (
                            typeof pattern === 'object' &&
                            pattern !== null &&
                            'regex' in pattern &&
                            pattern.regex instanceof RegExp &&
                            pattern.regex.flags !== '' &&
                            !exactUuid
                        ) {
                            return yield* fail(path, 'Regular expression flags are unsupported');
                        }
                        const type = additions.type === 'integer' && base.type === 'number' ? 'integer' : base.type;
                        const allowed = constraints[type] ?? [];
                        // An annotation declares wire constraints; unsupported or conflicting composition must not weaken them.
                        for (const [key, value] of Object.entries(additions)) {
                            if (key === 'type' && value === type) continue;
                            if (
                                !allowed.includes(key) ||
                                (provider === 'google' &&
                                    !['minimum', 'maximum', 'minItems', 'maxItems', 'format'].includes(key))
                            ) {
                                return yield* fail(path, `Unsupported ${type} keyword: ${key}`);
                            }
                            if (key === 'format' && value !== 'date-time')
                                return yield* fail(path, `Unsupported format: ${String(value)}`);
                            if (key === 'pattern' && typeof value !== 'string')
                                return yield* fail(path, 'Invalid pattern');
                            if (
                                key !== 'format' &&
                                key !== 'pattern' &&
                                (typeof value !== 'number' ||
                                    !Number.isFinite(value) ||
                                    (['minLength', 'maxLength', 'minItems', 'maxItems'].includes(key) &&
                                        (!Number.isInteger(value) || value < 0)) ||
                                    (key === 'multipleOf' && value <= 0))
                            ) {
                                return yield* fail(path, `Invalid constraint: ${key}`);
                            }
                            // This exact lower-case v7 subset implies the entire UUID pattern; no general regex intersection is attempted.
                            const uuidV7Narrowing =
                                key === 'pattern' && base.pattern === uuidPattern && value === uuidV7Pattern;
                            if (
                                isConstraint(key) &&
                                base[key] !== undefined &&
                                base[key] !== value &&
                                !uuidV7Narrowing
                            ) {
                                return yield* fail(path, `Conflicting composed constraint: ${key}`);
                            }
                        }
                        const refined = Schema.decodeUnknownEither(Refinement)(additions);
                        if (Either.isLeft(refined)) return yield* fail(path, 'Invalid refinement annotation');
                        result = { ...base, ...refined.right, type };
                        if (Option.getOrUndefined(SchemaAST.getSchemaIdAnnotation(ast)) === Schema.IntSchemaId) {
                            result = {
                                ...result,
                                minimum: Math.max(
                                    typeof result.minimum === 'number' ? result.minimum : Number.MIN_SAFE_INTEGER,
                                    Number.MIN_SAFE_INTEGER
                                ),
                                maximum: Math.min(
                                    typeof result.maximum === 'number' ? result.maximum : Number.MAX_SAFE_INTEGER,
                                    Number.MAX_SAFE_INTEGER
                                ),
                            };
                        }
                        break;
                    }
                    default:
                        return yield* fail(path, `Unsupported Effect schema: ${ast._tag}`);
                }
                return description === undefined ? result : { ...result, description };
            }
        );
    return visit(schema.ast, '$');
};
