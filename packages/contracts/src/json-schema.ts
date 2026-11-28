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
 * Conservative tool-schema profiles, not provider request envelopes or strict-mode guarantees. `make` compiles one
 * action schema per profile, and inventory validation requires every profile to succeed.
 *
 * @since 0.0.1
 * @example
 * const profiles = Provider.literals;
 */
export const Provider = Schema.Literal('anthropic', 'openai', 'google');
/**
 * The decoded type of `Provider`: one model-provider profile name.
 *
 * @since 0.0.1
 * @example
 * const provider: Provider = 'anthropic';
 */
export type Provider = typeof Provider.Type;

/**
 * Conservative JSON-valued tool-schema subset; optional keys remain optional and arbitrary provider keywords are
 * absent.
 *
 * @since 0.0.1
 * @example
 * const schema: ProviderSchema = { type: 'object', properties: { active: { type: 'boolean' } }, required: ['active'], additionalProperties: false };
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
 * Schema conversion failed closed rather than advertising a weakened provider contract. `path` locates the node from
 * the root `$`, such as `$.name` or `$.items[]`, and `reason` is a fixed message that never contains input values.
 *
 * @since 0.0.1
 * @example
 * const failure = new UnsupportedSchema({ provider: 'google', path: '$.name', reason: 'Unsupported string keyword: maxLength' });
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
/**
 * The source of the pinned Effect `Schema.UUID` regular expression. It already spells out both ASCII cases, so that
 * regex's `i` flag adds no accepted characters and this flagless source is an exact JSON Schema equivalent.
 */
const uuidPattern = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
/**
 * The exact lower-case `UuidV7` pattern. This subset implies the entire UUID pattern, so it is the one pattern that may
 * narrow `uuidPattern` in a composed refinement; no general regular-expression intersection is attempted.
 */
const uuidV7Pattern = '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';

/**
 * Classify a JSON literal without treating null as an object; callers reject nonfinite numeric literals.
 *
 * @param value - A string, number, boolean or null literal from the schema AST.
 * @returns The JSON Schema `type` name for the literal.
 */
const primitiveType = (value: string | number | boolean | null) =>
    value === null ? 'null' : typeof value === 'string' ? 'string' : typeof value === 'number' ? 'number' : 'boolean';

/**
 * Compile the structural, JSON-valued part of Effect Schema without executing user code.
 * Transformations, recursive schemas, unannotated filters, records, tuples and general
 * unions fail closed. Object composition via Schema.extend is already flattened in
 * the Effect AST. Explicit JSON Schema overrides are not trusted to replace the AST:
 * they fail on any node that is not a refinement, because a structural override could
 * hide transforms or validation absent from the advertised contract.
 * Refinement annotations are treated as the author's declared wire constraints, so a
 * keyword the provider profile cannot express, or one that conflicts with a composed
 * inner constraint, fails rather than weakening them. Google accepts only `minimum`,
 * `maximum`, `minItems`, `maxItems` and `format`. `Schema.UUID` compiles to its exact
 * pattern without `format: 'uuid'`: its runtime contract is exactly the pattern, not a
 * provider-specific format validator. `Schema.Int` gains `minimum` and `maximum` within
 * the safe-integer range.
 * encodedSchema is deliberately not used: it erases post-transform validation,
 * including the numeric-string constraint of NumberFromString.
 * Optional keys stay optional: the `undefined` arm of an optional property is dropped
 * because a missing key has no JSON value, while a required `undefined` remains
 * unsupported. Callers must not enable OpenAI strict mode implicitly.
 *
 * @since 0.0.1
 * @param schema - The schema to compile; only its AST is read.
 * @param provider - The provider profile whose supported keywords bound the result.
 * @returns An Effect that succeeds with the compiled provider schema.
 * @fails {UnsupportedSchema} When any node or constraint cannot be represented exactly for the provider.
 * @example
 * const schema = yield* make(Schema.Struct({ active: Schema.Boolean }), 'google');
 */
export const make = (
    schema: Pick<ActionSchema, 'ast'>,
    provider: Provider
): Effect.Effect<ProviderSchema, UnsupportedSchema> => {
    /**
     * Attribute unsupported syntax or constraints to the exact traversal path and requested provider.
     *
     * @param path - The location of the node being compiled, such as `$.name`.
     * @param reason - The fixed message that says what is unsupported.
     * @returns An Effect that always fails.
     * @fails {UnsupportedSchema} Always, carrying the provider, path and reason.
     */
    const fail = (path: string, reason: string) => Effect.fail(new UnsupportedSchema({ provider, path, reason }));
    /**
     * Recursively compile only explicitly supported structural nodes, never execute refinement predicates or
     * transformations. Each object property is defined as an own enumerable data property, so a schema key such as
     * `__proto__` cannot change the result's prototype.
     *
     * @param ast - The schema AST node to compile.
     * @param path - The node's location from the root `$`, with `.key` for properties and `[]` for array items.
     * @returns An Effect that succeeds with the node's provider schema.
     * @fails {UnsupportedSchema} When the node or any descendant cannot be represented for the provider.
     */
    const visit = (ast: SchemaAST.AST, path: string): Effect.Effect<ProviderSchema, UnsupportedSchema> =>
        Effect.gen(
            /** Preserve supported wire constraints or reject the node instead of silently erasing validation. */ function* () {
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
                                 * Only literal members can form this conservative nested enum subset.
                                 *
                                 * @param member - One member of the union.
                                 * @returns Whether the member is a literal.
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
                                const members = type.types.filter(
                                    /**
                                     * Remove only the undefined arm introduced for an optional property.
                                     *
                                     * @param member - One arm of the optional property's union.
                                     * @returns Whether the arm is kept because it is not `undefined`.
                                     */
                                    (member) => member._tag !== 'UndefinedKeyword'
                                );
                                type = SchemaAST.Union.make(members);
                            }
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
