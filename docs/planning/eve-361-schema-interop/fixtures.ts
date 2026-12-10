/**
 * @file docs/planning/eve-361-schema-interop/fixtures.ts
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

import { Schema } from 'effect';

/**
 * The constructs a schema converter can lose. Each fixture lists the ones it contains, so a conformance suite can
 * require a converter either to round-trip the case exactly or to name every listed construct in its fidelity report
 * or failure. The values match the loss codes proposed for the EVE-362 converter contract in this directory's
 * `README.md`; the contract adds `target.unsupported`, which any case may report.
 *
 * @since 0.0.1
 * @example
 * const codes = LossCode.literals;
 */
export const LossCode = Schema.Literal(
    'refinement.opaque',
    'transformation',
    'brand',
    'default.decoding',
    'default.constructor',
    'recursion',
    'non-json',
    'excess-properties',
    'optional.undefined',
    'annotation'
);
/**
 * One construct a converter can lose, as named by `LossCode`.
 *
 * @since 0.0.1
 * @example
 * const code: LossCode = 'brand';
 */
export type LossCode = typeof LossCode.Type;

/**
 * The fixture families the EVE-361 spike was asked to cover.
 *
 * @since 0.0.1
 * @example
 * const category: Category = 'recursion';
 */
export type Category =
    | 'primitive'
    | 'struct'
    | 'collection'
    | 'union'
    | 'recursion'
    | 'brand'
    | 'refinement'
    | 'transform'
    | 'optional'
    | 'default'
    | 'annotation'
    | 'non-json';

/**
 * The parse options every fixture's samples are judged under: the ones `ActionHost` decodes action input with in
 * `packages/runtime/src/action.ts`, so a converter is measured against Eventiva's actual wire contract.
 *
 * @since 0.0.1
 * @example
 * const result = Schema.decodeUnknownEither(Schema.String)('a', referenceParseOptions);
 */
export const referenceParseOptions = { onExcessProperty: 'error' } as const;

/**
 * One interop fixture: a service-free Effect schema with encoded wire samples. Every `valid` sample decodes with
 * `Schema.decodeUnknownEither(schema)(sample, referenceParseOptions)` and every `invalid` sample fails it. Samples
 * are synthetic and contain no personal data. `losses` names the constructs a converter must preserve or report; an
 * empty list means an exact conversion is expected. A case whose `note` cites a verification probe records an edge
 * that a converter (or Effect's own JSON Schema annotation) got silently wrong during the spike.
 *
 * @since 0.0.1
 * @example
 * const names = cases.map((fixture: Case) => fixture.name);
 */
export interface Case {
    readonly name: string;
    readonly category: Category;
    readonly losses: ReadonlyArray<LossCode>;
    readonly schema: Schema.Schema.AnyNoContext;
    readonly valid: ReadonlyArray<unknown>;
    readonly invalid: ReadonlyArray<unknown>;
    readonly note?: string;
}

/**
 * A self-referencing category tree, the plain recursion fixture.
 *
 * @since 0.0.1
 * @example
 * const leaf: CategoryNode = { name: 'leaf', children: [] };
 */
export interface CategoryNode {
    readonly name: string;
    readonly children: ReadonlyArray<CategoryNode>;
}

/**
 * Defer the tree's self-reference until the schema is first used.
 *
 * @returns The category tree schema.
 */
const categoryNodeThunk = (): Schema.Schema<CategoryNode> => CategoryNode;

/**
 * The recursive category tree schema. Its identifier gives JSON Schema exporters a stable `$defs` name.
 *
 * @since 0.0.1
 * @example
 * const tree = Schema.decodeUnknownSync(CategoryNode)({ name: 'root', children: [] });
 */
export const CategoryNode: Schema.Schema<CategoryNode> = Schema.Struct({
    name: Schema.String,
    children: Schema.Array(Schema.suspend(categoryNodeThunk)),
}).annotations({ identifier: 'CategoryNode' });

/**
 * A recursive expression whose recursion passes through a discriminated union.
 *
 * @since 0.0.1
 * @example
 * const one: Expr = { op: 'lit', value: 1 };
 */
export type Expr =
    { readonly op: 'lit'; readonly value: number } | { readonly op: 'add'; readonly args: ReadonlyArray<Expr> };

/**
 * Defer the expression's self-reference until the schema is first used.
 *
 * @returns The expression schema.
 */
const exprThunk = (): Schema.Schema<Expr> => Expr;

/**
 * The recursive expression schema: a literal leaf or an addition of nested expressions.
 *
 * @since 0.0.1
 * @example
 * const sum = Schema.decodeUnknownSync(Expr)({ op: 'add', args: [] });
 */
export const Expr: Schema.Schema<Expr> = Schema.Union(
    Schema.Struct({ op: Schema.Literal('lit'), value: Schema.Number }),
    Schema.Struct({ op: Schema.Literal('add'), args: Schema.Array(Schema.suspend(exprThunk)) })
).annotations({ identifier: 'Expr' });

/**
 * An opaque predicate with no declarative form: only even numbers pass.
 *
 * @param n - The decoded number.
 * @returns Whether the number is even.
 */
const isEven = (n: number) => n % 2 === 0;

/**
 * Fixed failure text for the opaque even-number predicate; it never echoes the rejected value.
 *
 * @returns The failure message.
 */
const evenMessage = () => 'must be even';

/**
 * Decode an exact two-decimal amount string into integer minor units.
 *
 * @param amount - A string already matching `^\d+\.\d{2}$`.
 * @returns The amount in minor units.
 */
const centsFromDecimal = (amount: string) => Math.round(Number(amount) * 100);

/**
 * Encode integer minor units as an exact two-decimal amount string.
 *
 * @param cents - The amount in minor units.
 * @returns The two-decimal amount string.
 */
const decimalFromCents = (cents: number) => (cents / 100).toFixed(2);

/**
 * A custom transformation with validation on both sides: a two-decimal string on the wire, integer minor units once
 * decoded.
 *
 * @since 0.0.1
 * @example
 * const cents = Schema.decodeUnknownSync(CentsFromDecimal)('12.34');
 */
export const CentsFromDecimal = Schema.transform(Schema.String.pipe(Schema.pattern(/^\d+\.\d{2}$/)), Schema.Int, {
    strict: true,
    decode: centsFromDecimal,
    encode: decimalFromCents,
});

/**
 * The default visibility a decoder fills in when the key is missing.
 *
 * @returns The literal `'private'`, which the decoder stores when the key is absent.
 */
const privateVisibility = () => 'private' as const;

/**
 * The default seat count a constructor fills in; decoding never applies it.
 *
 * @returns The number 10, used only when a caller constructs the struct without a seat count.
 */
const tenSeats = () => 10;

/**
 * The fixed EVE-361 interop fixture set, proposed as the corpus for EVE-362's conformance suite. It covers primitives,
 * structs, collections, unions, recursion, brands, declarative and opaque refinements, transformations, optional
 * keys, decoding and constructor defaults, annotations and non-JSON values, plus the edge cases the spike's
 * verifiers found converters getting silently wrong (empty structs, unsafe integers, regex metacharacters in built-in
 * filters, decimal divisors, astral characters, stateful regular expressions and non-finite numbers). This file is
 * spike output: it imports only `effect` and is not part of any workspace project.
 *
 * @since 0.0.1
 * @example
 * const exact = cases.filter((fixture) => fixture.losses.length === 0);
 */
export const cases: ReadonlyArray<Case> = [
    {
        name: 'string',
        category: 'primitive',
        losses: [],
        schema: Schema.String,
        valid: ['', 'abc'],
        invalid: [1, null, {}],
    },
    {
        name: 'number',
        category: 'primitive',
        losses: [],
        schema: Schema.Number,
        valid: [0, -1.5, 1e9],
        invalid: ['1', null, true],
    },
    {
        name: 'boolean',
        category: 'primitive',
        losses: [],
        schema: Schema.Boolean,
        valid: [true, false],
        invalid: [0, 'true', null],
    },
    { name: 'null', category: 'primitive', losses: [], schema: Schema.Null, valid: [null], invalid: [0, ''] },
    {
        name: 'literal',
        category: 'primitive',
        losses: [],
        schema: Schema.Literal('draft'),
        valid: ['draft'],
        invalid: ['Draft', 1, null],
    },
    {
        name: 'literal-enum',
        category: 'primitive',
        losses: [],
        schema: Schema.Literal('draft', 'published', 'archived'),
        valid: ['draft', 'archived'],
        invalid: ['deleted', 0],
    },
    {
        name: 'int',
        category: 'primitive',
        losses: [],
        schema: Schema.Int,
        valid: [0, 42, -7, 2 ** 53 - 1],
        invalid: [1.5, '1', 2 ** 53, 1e21],
        note: 'Effect Int is a safe integer; JSON Schema integer and TypeBox Integer accept 2^53 (verification probe, TypeBox).',
    },
    {
        name: 'struct',
        category: 'struct',
        losses: [],
        schema: Schema.Struct({
            id: Schema.String,
            title: Schema.String,
            capacity: Schema.Number,
            tags: Schema.Array(Schema.String),
            venue: Schema.Struct({ name: Schema.String, city: Schema.String }),
        }),
        valid: [{ id: 'e1', title: 'Gig', capacity: 100, tags: ['a'], venue: { name: 'Hall', city: 'Leeds' } }],
        invalid: [
            { id: 'e1', title: 'Gig', capacity: '100', tags: [], venue: { name: 'Hall', city: 'Leeds' } },
            { id: 'e1', title: 'Gig', capacity: 100, tags: [], venue: { name: 'Hall' } },
            { id: 'e1', title: 'Gig', capacity: 100, tags: [1], venue: { name: 'Hall', city: 'Leeds' } },
            null,
        ],
    },
    {
        name: 'struct-excess-property',
        category: 'struct',
        losses: ['excess-properties'],
        schema: Schema.Struct({ id: Schema.String }),
        valid: [{ id: 'e1' }],
        invalid: [{}, { id: 'e1', extra: true }],
        note: 'Rejected only because ActionHost decodes with onExcessProperty error; Effect default decoding would accept it. Zod 4 z.object omits additionalProperties on its input side.',
    },
    {
        name: 'struct-empty',
        category: 'struct',
        losses: [],
        schema: Schema.Struct({}),
        valid: ['x', 1, true, [], {}, { a: 1 }],
        invalid: [null],
        note: 'An empty Effect struct accepts every non-nullish value even with onExcessProperty error, while packages/contracts/src/json-schema.ts advertises a closed empty object (verification probe, Zod).',
    },
    {
        name: 'tuple',
        category: 'collection',
        losses: [],
        schema: Schema.Tuple(Schema.String, Schema.Number),
        valid: [['a', 1]],
        invalid: [['a'], [1, 'a'], ['a', 1, 2]],
    },
    {
        name: 'record',
        category: 'collection',
        losses: [],
        schema: Schema.Record({ key: Schema.String, value: Schema.Number }),
        valid: [{}, { a: 1, b: 2 }],
        invalid: [{ a: '1' }, []],
    },
    {
        name: 'non-empty-array',
        category: 'collection',
        losses: [],
        schema: Schema.NonEmptyArray(Schema.String),
        valid: [['a']],
        invalid: [[]],
    },
    {
        name: 'union-primitive',
        category: 'union',
        losses: [],
        schema: Schema.Union(Schema.String, Schema.Number),
        valid: ['a', 1],
        invalid: [true, null],
    },
    {
        name: 'nullable',
        category: 'union',
        losses: [],
        schema: Schema.NullOr(Schema.String),
        valid: [null, 'a'],
        invalid: [1],
    },
    {
        name: 'tagged-union',
        category: 'union',
        losses: [],
        schema: Schema.Union(
            Schema.TaggedStruct('online', { url: Schema.String }),
            Schema.TaggedStruct('venue', { address: Schema.String })
        ),
        valid: [
            { _tag: 'online', url: 'https://example.invalid' },
            { _tag: 'venue', address: '1 High St' },
        ],
        invalid: [{ _tag: 'online', address: '1 High St' }, { _tag: 'hybrid' }, {}],
    },
    {
        name: 'recursive-tree',
        category: 'recursion',
        losses: ['recursion'],
        schema: CategoryNode,
        valid: [
            { name: 'root', children: [] },
            { name: 'root', children: [{ name: 'a', children: [{ name: 'b', children: [] }] }] },
        ],
        invalid: [{ name: 'root' }, { name: 'root', children: [{ name: 1, children: [] }] }],
    },
    {
        name: 'recursive-union',
        category: 'recursion',
        losses: ['recursion'],
        schema: Expr,
        valid: [
            { op: 'lit', value: 1 },
            {
                op: 'add',
                args: [
                    { op: 'lit', value: 1 },
                    { op: 'add', args: [] },
                ],
            },
        ],
        invalid: [
            { op: 'add', args: [{ op: 'lit' }] },
            { op: 'mul', args: [] },
        ],
    },
    {
        name: 'brand-string',
        category: 'brand',
        losses: ['brand'],
        schema: Schema.String.pipe(Schema.brand('UserId')),
        valid: ['u_1'],
        invalid: [1],
        note: 'The brand is nominal; at runtime only the base string check applies.',
    },
    {
        name: 'brand-refined',
        category: 'brand',
        losses: ['brand'],
        schema: Schema.Int.pipe(Schema.positive(), Schema.brand('TicketCount')),
        valid: [1, 99],
        invalid: [0, -1, 1.5],
    },
    {
        name: 'refine-string-declarative',
        category: 'refinement',
        losses: [],
        schema: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(16), Schema.pattern(/^[a-z0-9-]+$/)),
        valid: ['gig-1'],
        invalid: ['', 'UPPER', 'a'.repeat(17)],
    },
    {
        name: 'refine-number-between',
        category: 'refinement',
        losses: [],
        schema: Schema.Int.pipe(Schema.between(1, 10000)),
        valid: [1, 10000],
        invalid: [0, 10001, 5.5],
    },
    {
        name: 'refine-uuid',
        category: 'refinement',
        losses: [],
        schema: Schema.UUID,
        valid: ['123e4567-e89b-12d3-a456-426614174000'],
        invalid: ['not-a-uuid'],
    },
    {
        name: 'refine-opaque-predicate',
        category: 'refinement',
        losses: ['refinement.opaque'],
        schema: Schema.Number.pipe(Schema.filter(isEven, { message: evenMessage })),
        valid: [2, 0],
        invalid: [3],
        note: 'Effect 3.22.5 JSONSchema.make emits only {type:number} here, silently.',
    },
    {
        name: 'refine-annotated-predicate',
        category: 'refinement',
        losses: [],
        schema: Schema.Number.pipe(Schema.filter(isEven, { jsonSchema: { multipleOf: 2 } })),
        valid: [2],
        invalid: [3],
        note: 'The jsonSchema annotation is trusted as the author-declared wire constraint, as in ADR-0003.',
    },
    {
        name: 'refine-array-length',
        category: 'refinement',
        losses: [],
        schema: Schema.Array(Schema.String).pipe(Schema.minItems(1), Schema.maxItems(3)),
        valid: [['a'], ['a', 'b', 'c']],
        invalid: [[], ['a', 'b', 'c', 'd']],
    },
    {
        name: 'refine-starts-with-metachar',
        category: 'refinement',
        losses: [],
        schema: Schema.String.pipe(Schema.startsWith('a.b')),
        valid: ['a.bc'],
        invalid: ['axbc', 'b'],
        note: 'Effect 3.22.5 annotates this with the unescaped pattern ^a.b, which accepts axbc; json-schema.ts inherits it (verification probe, ArkType).',
    },
    {
        name: 'refine-ends-with-metachar',
        category: 'refinement',
        losses: [],
        schema: Schema.String.pipe(Schema.endsWith('.x')),
        valid: ['a.x'],
        invalid: ['abx'],
        note: 'Effect 3.22.5 annotates this with the unescaped pattern ^.*.x$, which accepts abx.',
    },
    {
        name: 'refine-includes-metachar',
        category: 'refinement',
        losses: [],
        schema: Schema.String.pipe(Schema.includes('+')),
        valid: ['a+b'],
        invalid: ['ab'],
        note: 'Effect 3.22.5 annotates this with .*+.*, which is not a valid regular expression.',
    },
    {
        name: 'refine-lowercased-non-ascii',
        category: 'refinement',
        losses: [],
        schema: Schema.Lowercased,
        valid: ['abc', String.fromCharCode(0xe9)],
        invalid: ['Abc', String.fromCharCode(0xc9)],
        note: 'Effect compares with toLowerCase; its annotation pattern ^[^A-Z]*$ is ASCII-only and accepts an upper-case E-acute.',
    },
    {
        name: 'refine-decimal-multiple-of',
        category: 'refinement',
        losses: [],
        schema: Schema.Number.pipe(Schema.multipleOf(0.01)),
        valid: [19.99, 0.1, 0.3],
        invalid: [0.001, 1.005],
        note: 'Effect uses a decimal-aware remainder; a plain floating-point remainder rejects 19.99 (verification probe, Valibot).',
    },
    {
        name: 'refine-length-astral',
        category: 'refinement',
        losses: [],
        schema: Schema.String.pipe(Schema.maxLength(2)),
        valid: ['ab', '\u{1F600}'],
        invalid: ['\u{1F600}\u{1F600}', 'abc'],
        note: 'Effect counts UTF-16 units; JSON Schema validators and typebox 1.x count code points and accept two emoji (verification probe, TypeBox).',
    },
    {
        name: 'refine-pattern-global-flag',
        category: 'refinement',
        losses: [],
        schema: Schema.String.pipe(Schema.pattern(/^a+$/g)),
        valid: ['a', 'aa', 'aaa'],
        invalid: ['b'],
        note: 'A converter that hands the same stateful RegExp to its target rejects valid input on repeated calls; json-schema.ts rejects regular-expression flags (verification probe, Valibot).',
    },
    {
        name: 'transform-number-from-string',
        category: 'transform',
        losses: ['transformation'],
        schema: Schema.NumberFromString,
        valid: ['1.5', '-2'],
        invalid: ['abc', 1],
    },
    {
        name: 'transform-date',
        category: 'transform',
        losses: ['transformation'],
        schema: Schema.Date,
        valid: ['2026-11-30T10:00:00.000Z'],
        invalid: ['not a date', 1],
    },
    {
        name: 'transform-trim',
        category: 'transform',
        losses: ['transformation'],
        schema: Schema.Trim,
        valid: ['  a  ', 'a'],
        invalid: [1],
    },
    {
        name: 'transform-custom',
        category: 'transform',
        losses: ['transformation'],
        schema: CentsFromDecimal,
        valid: ['12.34'],
        invalid: ['12.3', 12.34],
    },
    {
        name: 'transform-in-struct',
        category: 'transform',
        losses: ['transformation'],
        schema: Schema.Struct({ startsAt: Schema.Date, price: Schema.NumberFromString }),
        valid: [{ startsAt: '2026-11-30T10:00:00.000Z', price: '9.99' }],
        invalid: [
            { startsAt: 'nope', price: '9.99' },
            { startsAt: '2026-11-30T10:00:00.000Z', price: 9.99 },
        ],
    },
    {
        name: 'optional-fields',
        category: 'optional',
        losses: ['optional.undefined'],
        schema: Schema.Struct({
            required: Schema.String,
            maybe: Schema.optional(Schema.String),
            exact: Schema.optionalWith(Schema.Number, { exact: true }),
            nullable: Schema.optionalWith(Schema.String, { nullable: true }),
        }),
        valid: [
            { required: 'a' },
            { required: 'a', maybe: 'b', exact: 1, nullable: null },
            { required: 'a', maybe: undefined },
        ],
        invalid: [{}, { required: 'a', exact: undefined }, { required: 'a', maybe: 1 }],
        note: 'maybe accepts an explicit undefined, exact does not, and nullable decodes null to a missing key.',
    },
    {
        name: 'optional-to-option',
        category: 'optional',
        losses: ['transformation'],
        schema: Schema.Struct({ note: Schema.optionalWith(Schema.String, { as: 'Option' }) }),
        valid: [{}, { note: 'x' }],
        invalid: [{ note: 1 }],
        note: 'Decodes to Option<string>: a transformation inside a property signature.',
    },
    {
        name: 'default-decoding',
        category: 'default',
        losses: ['default.decoding'],
        schema: Schema.Struct({
            name: Schema.String,
            visibility: Schema.optionalWith(Schema.Literal('public', 'private'), { default: privateVisibility }),
        }),
        valid: [{ name: 'a' }, { name: 'a', visibility: 'public' }],
        invalid: [{ name: 'a', visibility: 'secret' }],
        note: 'A missing key decodes to private; Effect 3.22.5 JSONSchema.make emits no default keyword.',
    },
    {
        name: 'default-constructor',
        category: 'default',
        losses: ['default.constructor'],
        schema: Schema.Struct({
            name: Schema.String,
            seats: Schema.Number.pipe(Schema.propertySignature, Schema.withConstructorDefault(tenSeats)),
        }),
        valid: [{ name: 'a', seats: 1 }],
        invalid: [{ name: 'a' }],
        note: 'A constructor default only: decoding still requires the key.',
    },
    {
        name: 'annotations',
        category: 'annotation',
        losses: ['annotation'],
        schema: Schema.Struct({
            title: Schema.String.annotations({ title: 'Title', description: 'Event title', examples: ['Gig'] }),
        }).annotations({ identifier: 'AnnotatedEvent', description: 'An event' }),
        valid: [{ title: 'Gig' }],
        invalid: [{ title: 1 }],
    },
    {
        name: 'bigint-from-self',
        category: 'non-json',
        losses: ['non-json'],
        schema: Schema.BigIntFromSelf,
        valid: [1n],
        invalid: [1, '1'],
    },
    {
        name: 'bigint-from-string',
        category: 'non-json',
        losses: ['transformation'],
        schema: Schema.BigInt,
        valid: ['123'],
        invalid: ['1.5', 1],
    },
    {
        name: 'symbol',
        category: 'non-json',
        losses: ['non-json'],
        schema: Schema.SymbolFromSelf,
        valid: [Symbol.for('eve-361')],
        invalid: ['eve-361'],
    },
    {
        name: 'number-non-finite',
        category: 'non-json',
        losses: ['non-json'],
        schema: Schema.Number,
        valid: [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
        invalid: ['1'],
        note: 'Effect Number accepts NaN and the infinities in process; Zod 4, ArkType and TypeBox reject them. JSON cannot carry them.',
    },
];
