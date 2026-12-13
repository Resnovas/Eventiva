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
 * The deepest chain of nested schema nodes `make` compiles. Each property, array item and refinement layer is one
 * level; a deeper schema fails as unsupported instead of growing the traversal stack without a bound.
 */
const maxSchemaDepth = 128;
/** Keywords the Google profile can express; every other annotation keyword fails for that provider. */
const googleKeywords: ReadonlyArray<string> = ['minimum', 'maximum', 'minItems', 'maxItems', 'format'];
/** Length and count keywords, which must be non-negative integers rather than any finite number. */
const countKeywords: ReadonlyArray<string> = ['minLength', 'maxLength', 'minItems', 'maxItems'];

/** The JSON type of each primitive keyword node; every other tag is compiled by its own case. */
const keywordTypes: Partial<Record<SchemaAST.AST['_tag'], ProviderSchema['type']>> = {
    StringKeyword: 'string',
    NumberKeyword: 'number',
    BooleanKeyword: 'boolean',
};

/** One pending child of a schema node: a node to compile at a path, or the fixed reason the node fails there. */
type Step = { readonly ast: SchemaAST.AST; readonly path: string } | { readonly reason: string };

/**
 * A schema node whose children are compiled before it. `results` collects one compiled child per visited step, in
 * step order, and `close` builds the node's own schema from them once every step has been taken.
 */
interface Frame {
    readonly path: string;
    readonly steps: ReadonlyArray<Step>;
    readonly results: Array<ProviderSchema>;
    /** Build the node's schema from its compiled children, or return the fixed reason it is unsupported. */
    readonly close: (results: ReadonlyArray<ProviderSchema>) => Either.Either<ProviderSchema, string>;
}

/** Where compilation failed and why, before it is attributed to a provider. */
interface Failure {
    readonly path: string;
    readonly reason: string;
}

/**
 * Attach the node's own description annotation, if it has one, to its compiled schema.
 *
 * @param ast - The schema AST node that was compiled.
 * @param result - The node's compiled schema without its description.
 * @returns The schema, with `description` added when the node is described.
 */
const described = (ast: SchemaAST.AST, result: ProviderSchema): ProviderSchema => {
    const description = Option.getOrUndefined(SchemaAST.getDescriptionAnnotation(ast));
    return description === undefined ? result : { ...result, description };
};

/**
 * Compile a JSON literal into a single-value enum, rejecting bigint and nonfinite numbers.
 *
 * @param ast - The literal node.
 * @returns The described enum schema, or the fixed reason the literal is not JSON.
 */
const openLiteral = (ast: SchemaAST.Literal): Either.Either<ProviderSchema, string> =>
    typeof ast.literal === 'bigint' || (typeof ast.literal === 'number' && !Number.isFinite(ast.literal))
        ? Either.left('Non-JSON literals are unsupported')
        : Either.right(described(ast, { type: primitiveType(ast.literal), enum: [ast.literal] }));

/**
 * Whether a union member's literal cannot join the enum collected so far: bigint, null, nonfinite or of a different
 * JSON type from the first value.
 *
 * @param value - The member's literal.
 * @param values - The enum values accepted before this member.
 * @returns True when the member makes the enum mixed, non-JSON or nullable.
 */
const isRejectedEnumValue = (
    value: SchemaAST.LiteralValue,
    values: ReadonlyArray<string | number | boolean | null>
): value is bigint | null =>
    typeof value === 'bigint' ||
    value === null ||
    (typeof value === 'number' && !Number.isFinite(value)) ||
    (values.length > 0 && typeof value !== typeof values[0]);

/**
 * Compile a nested union of literals of one JSON type into an enum; a root union or any other member fails.
 *
 * @param ast - The union node.
 * @param path - The node's location, used only to reject a union at the root `$`.
 * @returns The described enum schema, or the fixed reason the union is unsupported.
 */
const openUnion = (ast: SchemaAST.Union, path: string): Either.Either<ProviderSchema, string> => {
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
        return Either.left('Only nested homogeneous literal unions are supported');
    }
    const values: Array<string | number | boolean | null> = [];
    for (const member of ast.types) {
        if (member._tag !== 'Literal') return Either.left('Only literal enums are supported');
        const value = member.literal;
        if (isRejectedEnumValue(value, values)) return Either.left('Mixed, non-JSON or nullable enums are unsupported');
        values.push(value);
    }
    const first = values[0];
    if (first === undefined) return Either.left('Empty literal enums are unsupported');
    return Either.right(described(ast, { type: primitiveType(first), enum: values }));
};

/**
 * Plan an object node: one step per property in declaration order, stopping at the first non-string key. The
 * `undefined` arm an optional property adds is dropped, because a missing key has no JSON value. Each compiled
 * property is defined as an own enumerable data property, so a key such as `__proto__` cannot change the prototype.
 *
 * @param ast - The type-literal node.
 * @param path - The node's location from the root `$`.
 * @returns The node's frame, or the fixed reason index signatures are unsupported.
 */
const openTypeLiteral = (ast: SchemaAST.TypeLiteral, path: string): Either.Either<Frame, string> => {
    if (ast.indexSignatures.length > 0) return Either.left('Index signatures are unsupported');
    const steps: Array<Step> = [];
    const fields: Array<{ readonly name: string; readonly optional: boolean }> = [];
    for (const property of ast.propertySignatures) {
        if (typeof property.name !== 'string') {
            steps.push({ reason: 'Non-string keys are unsupported' });
            break;
        }
        const type =
            property.isOptional && property.type._tag === 'Union'
                ? SchemaAST.Union.make(
                      property.type.types.filter(
                          /**
                           * Remove only the undefined arm introduced for an optional property.
                           *
                           * @param member - One arm of the optional property's union.
                           * @returns Whether the arm is kept because it is not `undefined`.
                           */
                          (member) => member._tag !== 'UndefinedKeyword'
                      )
                  )
                : property.type;
        steps.push({ ast: type, path: `${path}.${property.name}` });
        fields.push({ name: property.name, optional: property.isOptional });
    }
    return Either.right({
        path,
        steps,
        results: [],
        /**
         * Assemble the object schema from its compiled properties, in declaration order.
         *
         * @param results - One compiled schema per property, in the same order as `fields`.
         * @returns The described closed object schema.
         */
        close: (results) => {
            const properties: Record<string, ProviderSchema> = {};
            const required: Array<string> = [];
            for (const [index, field] of fields.entries()) {
                Object.defineProperty(properties, field.name, { value: results[index], enumerable: true });
                if (!field.optional) required.push(field.name);
            }
            return Either.right(described(ast, { type: 'object', properties, required, additionalProperties: false }));
        },
    });
};

/**
 * Plan an array node: only a homogeneous array with one rest element is supported.
 *
 * @param ast - The tuple node.
 * @param path - The node's location from the root `$`; its items compile at `${path}[]`.
 * @returns The node's frame, or the fixed reason the tuple is unsupported.
 */
const openTuple = (ast: SchemaAST.TupleType, path: string): Either.Either<Frame, string> => {
    const element = ast.rest[0];
    if (ast.elements.length > 0 || ast.rest.length !== 1 || element === undefined) {
        return Either.left('Only homogeneous arrays are supported');
    }
    return Either.right({
        path,
        steps: [{ ast: element.type, path: `${path}[]` }],
        results: [],
        /**
         * Wrap the compiled item schema as an array schema.
         *
         * @param results - The single compiled item schema.
         * @returns The described array schema.
         */
        close: (results) =>
            results[0] === undefined
                ? Either.left('Only homogeneous arrays are supported')
                : Either.right(described(ast, { type: 'array', items: results[0] })),
    });
};

/**
 * The regular expression a refinement's `Schema.PatternSchemaId` annotation carries, when it carries one.
 *
 * @param ast - The refinement node whose pattern annotation is read.
 * @returns The annotated regular expression, or undefined when there is none.
 */
const patternRegex = (ast: SchemaAST.Refinement): RegExp | undefined => {
    const pattern = ast.annotations[Schema.PatternSchemaId];
    return typeof pattern === 'object' && pattern !== null && 'regex' in pattern && pattern.regex instanceof RegExp
        ? pattern.regex
        : undefined;
};

/** The JSON Schema annotation a refinement must carry: string keywords mapped to JSON scalar values. */
const RefinementAnnotation = Schema.Record({
    key: Schema.String,
    value: Schema.Union(Schema.String, Schema.Number, Schema.Boolean, Schema.Null),
});
/** One keyword value decoded from a refinement's JSON Schema annotation. */
type AnnotationValue = (typeof RefinementAnnotation.Type)[string];

/**
 * Whether a refinement is exactly the pinned `Schema.UUID`: its schema id, its case-insensitive regular expression
 * and an annotation of only `pattern` and `format: 'uuid'`.
 *
 * @param ast - The refinement node.
 * @param regex - The refinement's annotated regular expression, if any.
 * @param annotation - The decoded JSON Schema annotation.
 * @returns True when the node can compile to the flagless UUID pattern alone.
 */
const isExactUuid = (
    ast: SchemaAST.Refinement,
    regex: RegExp | undefined,
    annotation: Readonly<Record<string, string | number | boolean | null>>
) =>
    Option.getOrUndefined(SchemaAST.getSchemaIdAnnotation(ast)) === Schema.UUIDSchemaId &&
    regex !== undefined &&
    regex.source === uuidPattern &&
    regex.flags === 'i' &&
    annotation.pattern === uuidPattern &&
    annotation.format === 'uuid' &&
    Object.keys(annotation).length === 2;

/**
 * Decode a refinement's JSON Schema annotation into the keywords it adds, rejecting empty annotations and regular
 * expression flags other than those of the exact UUID pattern.
 *
 * @param ast - The refinement node.
 * @param annotation - The raw JSON Schema annotation value.
 * @returns The keywords to add, or the fixed reason the annotation is unsupported.
 */
const refinementAdditions = (ast: SchemaAST.Refinement, annotation: SchemaAST.JSONSchemaAnnotation) => {
    const parsed = Schema.decodeUnknownEither(RefinementAnnotation)(annotation);
    if (Either.isLeft(parsed)) return Either.left('Invalid refinement annotation');
    const regex = patternRegex(ast);
    const exactUuid = isExactUuid(ast, regex, parsed.right);
    const additions = exactUuid ? { pattern: uuidPattern } : parsed.right;
    if (Object.keys(additions).length === 0) return Either.left('Empty refinement annotation');
    if (regex !== undefined && regex.flags !== '' && !exactUuid) {
        return Either.left('Regular expression flags are unsupported');
    }
    return Either.right(additions);
};

/** What one refinement keyword is checked against: the keywords its type allows, the provider and the base schema. */
interface ConstraintContext {
    readonly allowed: ReadonlyArray<string>;
    readonly provider: Provider;
    readonly type: ProviderSchema['type'];
    readonly base: ProviderSchema;
}

/**
 * Whether a numeric keyword's value is unusable: not a finite number, a negative or fractional count, or a
 * non-positive `multipleOf`.
 *
 * @param key - The keyword name.
 * @param value - The keyword's annotated value.
 * @returns True when the value is invalid for that keyword.
 */
const isInvalidNumber = (key: string, value: AnnotationValue) =>
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    (countKeywords.includes(key) && (!Number.isInteger(value) || value < 0)) ||
    (key === 'multipleOf' && value <= 0);

/**
 * The fixed reason a keyword conflicts with the same keyword already composed into the base schema. The exact
 * `UuidV7` pattern may narrow the UUID pattern; no other differing value may replace an inner constraint.
 *
 * @param key - The keyword name.
 * @param value - The keyword's annotated value.
 * @param base - The schema compiled from the refinement's inner node.
 * @returns The conflict reason, or undefined when the keyword composes.
 */
const conflictFailure = (key: string, value: AnnotationValue, base: ProviderSchema) => {
    const uuidV7Narrowing = key === 'pattern' && base.pattern === uuidPattern && value === uuidV7Pattern;
    return isConstraint(key) && base[key] !== undefined && base[key] !== value && !uuidV7Narrowing
        ? `Conflicting composed constraint: ${key}`
        : undefined;
};

/**
 * Whether the compiled type allows a keyword and, for Google, whether that profile can express it.
 *
 * @param key - The keyword name.
 * @param context - The allowed keywords and provider.
 * @returns True when the keyword may appear in the provider schema.
 */
const isSupportedKeyword = (key: string, context: ConstraintContext) =>
    context.allowed.includes(key) && (context.provider !== 'google' || googleKeywords.includes(key));

/**
 * The fixed reason one refinement keyword cannot be represented exactly, checked in the order support, format,
 * pattern, numeric value and composition conflict.
 *
 * @param key - The keyword name.
 * @param value - The keyword's annotated value.
 * @param context - The allowed keywords, provider, compiled type and base schema.
 * @returns The first failure reason, or undefined when the keyword is representable.
 */
const constraintFailure = (key: string, value: AnnotationValue, context: ConstraintContext) => {
    if (!isSupportedKeyword(key, context)) return `Unsupported ${context.type} keyword: ${key}`;
    if (key === 'format' && value !== 'date-time') return `Unsupported format: ${String(value)}`;
    if (key === 'pattern' && typeof value !== 'string') return 'Invalid pattern';
    if (key !== 'format' && key !== 'pattern' && isInvalidNumber(key, value)) return `Invalid constraint: ${key}`;
    return conflictFailure(key, value, context.base);
};

/**
 * The first keyword of a refinement's additions that cannot be represented, in annotation order; a `type` keyword
 * equal to the compiled type is not a constraint and is skipped.
 *
 * @param additions - The keywords the refinement adds.
 * @param context - The allowed keywords, provider, compiled type and base schema.
 * @returns The first failure reason, or undefined when every keyword is representable.
 */
const firstConstraintFailure = (
    additions: Readonly<Record<string, AnnotationValue>>,
    context: ConstraintContext
): string | undefined => {
    for (const [key, value] of Object.entries(additions)) {
        if (key === 'type' && value === context.type) continue;
        const reason = constraintFailure(key, value, context);
        if (reason !== undefined) return reason;
    }
    return undefined;
};

/**
 * Widen an integer schema's bounds to the safe-integer range, keeping any tighter annotated bound.
 *
 * @param result - The refined integer schema.
 * @returns The same schema with `minimum` and `maximum` clamped to the safe-integer range.
 */
const clampSafeInteger = (result: ProviderSchema): ProviderSchema => ({
    ...result,
    minimum: Math.max(
        typeof result.minimum === 'number' ? result.minimum : Number.MIN_SAFE_INTEGER,
        Number.MIN_SAFE_INTEGER
    ),
    maximum: Math.min(
        typeof result.maximum === 'number' ? result.maximum : Number.MAX_SAFE_INTEGER,
        Number.MAX_SAFE_INTEGER
    ),
});

/**
 * Apply a refinement's annotated keywords to its compiled base schema, failing on any keyword the provider profile
 * cannot express or that conflicts with a composed inner constraint, so validation is never silently weakened.
 *
 * @param ast - The refinement node.
 * @param annotation - The raw JSON Schema annotation value.
 * @param base - The schema compiled from the refinement's inner node.
 * @param provider - The provider profile whose supported keywords bound the result.
 * @returns The described refined schema, or the fixed reason the refinement is unsupported.
 */
const closeRefinement = (
    ast: SchemaAST.Refinement,
    annotation: SchemaAST.JSONSchemaAnnotation,
    base: ProviderSchema,
    provider: Provider
): Either.Either<ProviderSchema, string> => {
    const planned = refinementAdditions(ast, annotation);
    if (Either.isLeft(planned)) return Either.left(planned.left);
    const additions = planned.right;
    const type = additions.type === 'integer' && base.type === 'number' ? 'integer' : base.type;
    const reason = firstConstraintFailure(additions, { allowed: constraints[type] ?? [], provider, type, base });
    if (reason !== undefined) return Either.left(reason);
    const refined = Schema.decodeUnknownEither(Refinement)(additions);
    if (Either.isLeft(refined)) return Either.left('Invalid refinement annotation');
    const result: ProviderSchema = { ...base, ...refined.right, type };
    const integer = Option.getOrUndefined(SchemaAST.getSchemaIdAnnotation(ast)) === Schema.IntSchemaId;
    return Either.right(described(ast, integer ? clampSafeInteger(result) : result));
};

/**
 * Plan a refinement node: it needs a JSON Schema annotation, and its inner node compiles first at the same path.
 *
 * @param ast - The refinement node.
 * @param path - The node's location from the root `$`.
 * @param provider - The provider profile whose supported keywords bound the result.
 * @returns The node's frame, or the fixed reason an unannotated refinement is unsupported.
 */
const openRefinement = (ast: SchemaAST.Refinement, path: string, provider: Provider): Either.Either<Frame, string> => {
    const annotation = SchemaAST.getJSONSchemaAnnotation(ast);
    if (Option.isNone(annotation)) return Either.left('Refinement needs a JSON Schema annotation');
    return Either.right({
        path,
        steps: [{ ast: ast.from, path }],
        results: [],
        /**
         * Refine the compiled inner schema with the node's annotation.
         *
         * @param results - The single schema compiled from the inner node.
         * @returns The described refined schema, or the fixed reason it is unsupported.
         */
        close: (results) =>
            results[0] === undefined
                ? Either.left('Refinement needs a JSON Schema annotation')
                : closeRefinement(ast, annotation.value, results[0], provider),
    });
};

/**
 * Start compiling one node by its tag: keywords, literals and enums finish at once, while objects, arrays and
 * refinements return a frame whose children compile first. Any other node fails closed.
 *
 * @param ast - The schema AST node to compile.
 * @param path - The node's location from the root `$`.
 * @param provider - The provider profile whose supported keywords bound the result.
 * @returns The finished schema or the node's frame, or the fixed reason the node is unsupported.
 */
const openByTag = (
    ast: SchemaAST.AST,
    path: string,
    provider: Provider
): Either.Either<ProviderSchema | Frame, string> => {
    const keyword = keywordTypes[ast._tag];
    if (keyword !== undefined) return Either.right(described(ast, { type: keyword }));
    switch (ast._tag) {
        case 'Literal':
            return openLiteral(ast);
        case 'Union':
            return openUnion(ast, path);
        case 'TypeLiteral':
            return openTypeLiteral(ast, path);
        case 'TupleType':
            return openTuple(ast, path);
        case 'Refinement':
            return openRefinement(ast, path, provider);
        default:
            return Either.left(`Unsupported Effect schema: ${ast._tag}`);
    }
};

/**
 * Start compiling one node, rejecting an explicit JSON Schema override on anything but a refinement, because a
 * structural override could hide transforms or validation absent from the advertised contract.
 *
 * @param ast - The schema AST node to compile.
 * @param path - The node's location from the root `$`.
 * @param provider - The provider profile whose supported keywords bound the result.
 * @returns The finished schema or the node's frame, or the located failure.
 */
const openNode = (
    ast: SchemaAST.AST,
    path: string,
    provider: Provider
): Either.Either<ProviderSchema | Frame, Failure> => {
    if (ast._tag !== 'Refinement' && Option.isSome(SchemaAST.getJSONSchemaAnnotation(ast))) {
        return Either.left({ path, reason: 'JSON Schema overrides are unsupported' });
    }
    return Either.mapLeft(
        openByTag(ast, path, provider),
        /**
         * Locate a node-level failure at the node's own path.
         *
         * @param reason - The fixed failure message.
         * @returns The failure located at the node.
         */
        (reason): Failure => ({ path, reason })
    );
};

/**
 * Take a frame's next step: open its next child with the frame kept on the ancestor stack, report a planned failure,
 * or close the frame once every child is compiled. Opening a child beyond `maxSchemaDepth` fails.
 *
 * @param frame - The frame whose next step is due; it is not on `ancestors`.
 * @param ancestors - The frames still waiting for a child, innermost last.
 * @param provider - The provider profile whose supported keywords bound the result.
 * @returns The opened child or the closed frame's schema, or the located failure.
 */
const advance = (
    frame: Frame,
    ancestors: Array<Frame>,
    provider: Provider
): Either.Either<ProviderSchema | Frame, Failure> => {
    const step = frame.steps[frame.results.length];
    if (step === undefined) {
        return Either.mapLeft(
            frame.close(frame.results),
            /**
             * Locate a close-time failure at the frame's own path.
             *
             * @param reason - The fixed failure message.
             * @returns The failure located at the frame.
             */
            (reason): Failure => ({ path: frame.path, reason })
        );
    }
    if ('reason' in step) return Either.left({ path: frame.path, reason: step.reason });
    if (ancestors.length + 1 >= maxSchemaDepth) {
        return Either.left({
            path: step.path,
            reason: `Schemas nested deeper than ${maxSchemaDepth} levels are unsupported`,
        });
    }
    ancestors.push(frame);
    return openNode(step.ast, step.path, provider);
};

/**
 * Compile a schema tree depth first with an explicit ancestor stack instead of recursion. Children compile in
 * declaration order before their parent, so the first failure reported is the one a recursive walk would reach first.
 *
 * @param root - The schema AST to compile.
 * @param provider - The provider profile whose supported keywords bound the result.
 * @returns The compiled provider schema, or the first located failure.
 */
const compileTree = (root: SchemaAST.AST, provider: Provider): Either.Either<ProviderSchema, Failure> => {
    const ancestors: Array<Frame> = [];
    let opened = openNode(root, '$', provider);
    while (Either.isRight(opened)) {
        const node = opened.right;
        let frame: Frame;
        if ('steps' in node) {
            frame = node;
        } else {
            const parent = ancestors.pop();
            if (parent === undefined) return Either.right(node);
            parent.results.push(node);
            frame = parent;
        }
        opened = advance(frame, ancestors, provider);
    }
    return Either.left(opened.left);
};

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
     * Compile lazily, when the returned Effect runs, and attribute any failure to the requested provider.
     *
     * @returns The compiled schema, or the unsupported-schema failure.
     */
    const compile = () => {
        const outcome = compileTree(schema.ast, provider);
        return Either.isRight(outcome)
            ? Effect.succeed(outcome.right)
            : Effect.fail(new UnsupportedSchema({ provider, ...outcome.left }));
    };
    return Effect.suspend(compile);
};
