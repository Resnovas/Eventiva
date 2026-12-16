/**
 * @file packages/schema/src/compose.ts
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

import { isWeaker, type SecurityProfile } from '@eventiva/contracts/security';
import { type Cause, Data, Either, Schema } from 'effect';
import type { Field } from './field.ts';
import { type ModuleId, ResourceName } from './manifest.ts';
import { FieldName, type Fields, type Resource } from './resource.ts';

/**
 * Schema composition. Modules declare resources and contribute fields to
 * resources other modules own; `compose` combines them into one checked
 * description that storage, sync and agent adapters read. It is pure and
 * order-independent, holds no global registry, and either returns the whole
 * result or the first error in a fixed order, whatever order modules arrive in.
 */

/**
 * Fields one module adds to a resource another module owns.
 *
 * @since 0.0.1
 * @example
 * const extra: Contribution = contribute('events.event', 'tickets', { capacity: Field.integer() });
 */
export interface Contribution {
    readonly _tag: 'Contribution';
    readonly target: string;
    readonly module: ModuleId;
    readonly fields: Fields;
}

/**
 * Declares a contribution. Pure: it is checked when the schema is composed.
 *
 * @since 0.0.1
 * @param target - The resource receiving the fields, or its resource name.
 * @param module - The id of the contributing module.
 * @param fields - The fields to add, by field name.
 * @returns The contribution, unchecked until it is composed.
 * @example
 * const capacity = contribute(Event, 'tickets', { capacity: Field.integer() });
 */
export const contribute = (target: Resource | string, module: ModuleId, fields: Fields): Contribution => ({
    _tag: 'Contribution',
    target: typeof target === 'string' ? target : target.name,
    module,
    fields,
});

/**
 * A field of a composed resource, with the module that declared it.
 *
 * @since 0.0.1
 * @example
 * const owners = composed.fields.map((entry: ComposedField) => entry.module);
 */
export interface ComposedField {
    readonly name: string;
    readonly module: ModuleId;
    readonly field: Field;
}

/**
 * A resource with its own and contributed fields, sorted by field name.
 *
 * @since 0.0.1
 * @example
 * const event: ComposedResource | undefined = schema.resources.find((entry) => entry.resource.name === 'events.event');
 */
export interface ComposedResource {
    readonly resource: Resource;
    readonly fields: ReadonlyArray<ComposedField>;
}

/**
 * The checked schema: every resource with its composed fields, sorted by resource name.
 *
 * @since 0.0.1
 * @example
 * const names = Either.map(compose([Event, Venue], []), (schema: Composed) => schema.resources.length);
 */
export interface Composed {
    readonly resources: ReadonlyArray<ComposedResource>;
}

/** Identify colliding resource owners in deterministic module-name order. */
interface DuplicateResourceFields {
    readonly resource: string;
    readonly modules: ReadonlyArray<string>;
}

/** Identify a field collision and both declaring modules; composition never selects a winner. */
interface DuplicateFieldFields {
    readonly resource: string;
    readonly field: string;
    readonly modules: ReadonlyArray<string>;
}

/** Identify the contributing module and unresolved contribution or reference target. */
interface UnknownTargetFields {
    readonly resource: string;
    readonly module: string;
    readonly target: string;
}

/** Explain which field profile falls below its owning resource's protection floor. */
interface WeakerClassificationFields {
    readonly resource: string;
    readonly field: string;
    readonly module: string;
    readonly profile: SecurityProfile;
    readonly floor: SecurityProfile;
}

/** Identify a noncanonical resource or field name and the module that declared it. */
interface InvalidNameFields {
    readonly module: string;
    readonly name: string;
}

/**
 * Construct an exact yieldable resource-collision diagnostic without exporting open vendor generics.
 *
 * Concrete constructor annotations keep the vendor's open generic out of declarations.
 */
const duplicateResourceBase: new (
    fields: DuplicateResourceFields
) => Cause.YieldableError & DuplicateResourceFields & { readonly _tag: 'DuplicateResource' } = Data.TaggedError(
    'DuplicateResource'
)<DuplicateResourceFields>;
/** Construct a yieldable field-collision diagnostic retaining both module identities. */
const duplicateFieldBase: new (
    fields: DuplicateFieldFields
) => Cause.YieldableError & DuplicateFieldFields & { readonly _tag: 'DuplicateField' } = Data.TaggedError(
    'DuplicateField'
)<DuplicateFieldFields>;
/** Construct a yieldable unresolved-target diagnostic for contribution and reference validation. */
const unknownTargetBase: new (
    fields: UnknownTargetFields
) => Cause.YieldableError & UnknownTargetFields & { readonly _tag: 'UnknownTarget' } = Data.TaggedError(
    'UnknownTarget'
)<UnknownTargetFields>;
/** Construct a yieldable protection-floor violation without weakening the requested resource profile. */
const weakerClassificationBase: new (
    fields: WeakerClassificationFields
) => Cause.YieldableError & WeakerClassificationFields & { readonly _tag: 'WeakerClassification' } = Data.TaggedError(
    'WeakerClassification'
)<WeakerClassificationFields>;
/** Construct an exact yieldable canonical-name failure for the declaring module. */
const invalidNameBase: new (
    fields: InvalidNameFields
) => Cause.YieldableError & InvalidNameFields & { readonly _tag: 'InvalidName' } = Data.TaggedError(
    'InvalidName'
)<InvalidNameFields>;

/**
 * Two resources share a name.
 *
 * @since 0.0.1
 * @example
 * const failure = new DuplicateResource({ resource: 'events.event', modules: ['events', 'legacy'] });
 */
export class DuplicateResource extends duplicateResourceBase {}

/**
 * Two declarations give a resource the same field.
 *
 * @since 0.0.1
 * @example
 * const failure = new DuplicateField({ resource: 'events.event', field: 'title', modules: ['events', 'tickets'] });
 */
export class DuplicateField extends duplicateFieldBase {}

/**
 * A contribution or reference names a resource nobody declares.
 *
 * @since 0.0.1
 * @example
 * const failure = new UnknownTarget({ resource: 'events.event', module: 'tickets', target: 'venues.venue' });
 */
export class UnknownTarget extends unknownTargetBase {}

/**
 * A field would be stored with less protection than its resource requires.
 *
 * @since 0.0.1
 * @example
 * const failure = new WeakerClassification({ resource: 'venues.venue', field: 'id', module: 'venues', profile: 'baseline', floor: 'restricted' });
 */
export class WeakerClassification extends weakerClassificationBase {}

/**
 * A resource or field name is not canonical.
 *
 * @since 0.0.1
 * @example
 * const failure = new InvalidName({ module: 'events', name: 'Events.Event' });
 */
export class InvalidName extends invalidNameBase {}

/**
 * Every failure `compose` can report; it reports only the first, in a fixed order.
 *
 * @since 0.0.1
 * @example
 * const message = Either.match(compose(resources, contributions), { onLeft: (error: ComposeError) => error._tag, onRight: () => 'ok' });
 */
export type ComposeError = DuplicateResource | DuplicateField | UnknownTarget | WeakerClassification | InvalidName;

/**
 * Compare projected keys by code-unit order, avoiding locale-dependent schema and diagnostic ordering.
 *
 * @template A - The type of the values being sorted.
 * @param key - Project the deterministic resource, module or field ordering key without mutating the declaration.
 * @returns A comparator for `Array.prototype.sort`.
 */
const byName =
    <A>(/** Project one value to its ordering key. */ key: (a: A) => string) =>
    /**
     * Preserve equal-key order while comparing without locale-specific collation.
     *
     * @param a - The first value.
     * @param b - The second value.
     * @returns A negative number, zero or a positive number as the first key sorts before, with or after the second.
     */
    (a: A, b: A) =>
        key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;

/**
 * Return sorted diagnostic module names without reordering caller-owned arrays.
 *
 * @param modules - The module names to report.
 * @returns A new array of the names in code-unit order.
 */
const sortedModules = (...modules: ReadonlyArray<string>) => [...modules].sort();

/** One declaration of fields for a target resource: the owner's own fields or another module's contribution. */
interface DeclarationSource {
    /** The resource name receiving the fields. */
    readonly target: string;
    /** The declaring module. */
    readonly module: ModuleId;
    /** The declared fields, by field name. */
    readonly fields: Fields;
}

/**
 * Register sorted resources by name, refusing a non-canonical name or a second owner.
 *
 * @param ordered - Resources in deterministic order.
 * @returns The resources by name on the right, or the first naming or duplicate failure on the left.
 */
const declareResources = (ordered: ReadonlyArray<Resource>): Either.Either<Map<string, Resource>, ComposeError> => {
    const declared = new Map<string, Resource>();
    for (const resource of ordered) {
        if (!Schema.is(ResourceName)(resource.name)) {
            return Either.left(new InvalidName({ module: resource.module, name: resource.name }));
        }
        const existing = declared.get(resource.name);
        if (existing !== undefined) {
            return Either.left(
                new DuplicateResource({
                    resource: resource.name,
                    modules: sortedModules(existing.module, resource.module),
                })
            );
        }
        declared.set(resource.name, resource);
    }
    return Either.right(declared);
};

/**
 * Break target/module ties using only canonical metadata that can affect validation diagnostics.
 *
 * @param contribution - The contribution to order.
 * @returns Its target, module and serialised field metadata, joined by NUL separators.
 */
const contributionKey = (contribution: Contribution) =>
    `${contribution.target}\u0000${contribution.module}\u0000${JSON.stringify(
        Object.entries(contribution.fields)
            .sort(
                byName(
                    /**
                     * Ignore field-object insertion order when ordering tied sources.
                     *
                     * @param entry - The field name and its declaration.
                     * @returns The field name.
                     */
                    (entry) => entry[0]
                )
            )
            .map(
                /**
                 * Keep schemas opaque; only names, protection and reference targets affect first-error selection.
                 *
                 * @param entry - The field name and its declaration.
                 * @returns The name, security profile and reference target, or `null` when there is none.
                 */
                (entry) => [entry[0], entry[1].security, entry[1].target._tag === 'Some' ? entry[1].target.value : null]
            )
    )}`;

/**
 * List owner fields first, then contributions in deterministic order.
 *
 * @param ordered - Resources in deterministic order.
 * @param contributions - Every field contribution, in arrival order.
 * @returns The declaration sources in validation order.
 */
const declarationSources = (
    ordered: ReadonlyArray<Resource>,
    contributions: ReadonlyArray<Contribution>
): ReadonlyArray<DeclarationSource> => [
    ...ordered.map(
        /**
         * Treat owner fields as the first declaration source while retaining their original module provenance.
         *
         * @param resource - The declared resource.
         * @returns A declaration source targeting the resource with its own fields and owner.
         */
        (resource) => ({ target: resource.name, module: resource.module, fields: resource.fields })
    ),
    ...[...contributions].sort(byName(contributionKey)),
];

/**
 * Check one declared field against the names already composed, the resource floor and the declared resources.
 *
 * @param source - The declaration source of the field.
 * @param resource - The resource receiving the field.
 * @param composed - Fields already composed for that resource, by name.
 * @param declared - Every declared resource, by name.
 * @returns The first failure for this field, or undefined when it is admissible.
 */
const fieldFailure =
    (
        source: DeclarationSource,
        resource: Resource,
        composed: ReadonlyMap<string, ComposedField>,
        declared: ReadonlyMap<string, Resource>
    ) =>
    /**
     * Check one field name and declaration in the fixed failure order.
     *
     * @param name - The field name.
     * @param field - The field declaration.
     * @returns The first failure for this field, or undefined when it is admissible.
     */
    (name: string, field: Field): ComposeError | undefined => {
        if (!Schema.is(FieldName)(name)) return new InvalidName({ module: source.module, name });
        const existing = composed.get(name);
        if (existing !== undefined) {
            return new DuplicateField({
                resource: source.target,
                field: name,
                modules: sortedModules(existing.module, source.module),
            });
        }
        if (isWeaker(field.security, resource.security)) {
            return new WeakerClassification({
                resource: source.target,
                field: name,
                module: source.module,
                profile: field.security,
                floor: resource.security,
            });
        }
        if (field.target._tag === 'Some' && !declared.has(field.target.value)) {
            return new UnknownTarget({ resource: source.target, module: source.module, target: field.target.value });
        }
        return undefined;
    };

/**
 * Compose every source's fields onto its target, stopping at the first failure.
 *
 * @param sources - Declaration sources in validation order.
 * @param declared - Every declared resource, by name.
 * @returns The composed fields per resource on the right, or the first failure on the left.
 */
const composeFields = (
    sources: ReadonlyArray<DeclarationSource>,
    declared: ReadonlyMap<string, Resource>
): Either.Either<Map<string, Map<string, ComposedField>>, ComposeError> => {
    const fields = new Map<string, Map<string, ComposedField>>();
    for (const source of sources) {
        const resource = declared.get(source.target);
        if (resource === undefined) {
            return Either.left(
                new UnknownTarget({ resource: source.target, module: source.module, target: source.target })
            );
        }
        const composed = fields.get(source.target) ?? new Map<string, ComposedField>();
        fields.set(source.target, composed);
        const check = fieldFailure(source, resource, composed, declared);
        for (const [name, field] of Object.entries(source.fields).sort(
            byName(
                /**
                 * Use field identity, not object insertion order, to select validation order.
                 *
                 * @param entry - The field name and its declaration.
                 * @returns The field name.
                 */
                (entry: [string, Field]) => entry[0]
            )
        )) {
            const failure = check(name, field);
            if (failure !== undefined) return Either.left(failure);
            composed.set(name, { name, module: source.module, field });
        }
    }
    return Either.right(fields);
};

/**
 * Composes resources and contributions into one checked schema, independent of the order either arrives in.
 *
 * Sorting first makes every error, and the result, independent of input order.
 *
 * @since 0.0.1
 * @param resources - Every resource the installed modules declare.
 * @param contributions - Every field contribution the installed modules declare.
 * @returns The composed schema on the right, or the first failure in a fixed order on the left.
 * @fails {InvalidName} When a resource or field name is not canonical.
 * @fails {DuplicateResource} When two resources share a name.
 * @fails {DuplicateField} When two declarations give a resource the same field.
 * @fails {WeakerClassification} When a field's profile is weaker than its resource's protection floor.
 * @fails {UnknownTarget} When a contribution or reference names an undeclared resource.
 * @example
 * const schema = compose([Event, Venue], [contribute(Event, 'tickets', { capacity: Field.integer() })]);
 */
export const compose = (
    resources: ReadonlyArray<Resource>,
    contributions: ReadonlyArray<Contribution>
): Either.Either<Composed, ComposeError> => {
    const ordered = [...resources].sort(
        byName(
            /**
             * Order resource identities before validating ownership collisions.
             *
             * @param resource - The resource to order.
             * @returns Its name and owning module, joined by a NUL separator.
             */
            (resource) => `${resource.name}\u0000${resource.module}`
        )
    );
    const declaredOrFailure = declareResources(ordered);
    if (Either.isLeft(declaredOrFailure)) return Either.left(declaredOrFailure.left);
    const declared = declaredOrFailure.right;
    const composedOrFailure = composeFields(declarationSources(ordered, contributions), declared);
    if (Either.isLeft(composedOrFailure)) return Either.left(composedOrFailure.left);
    const fields = composedOrFailure.right;

    return Either.right({
        resources: [...declared.values()].map(
            /**
             * Publish each checked resource with its owner/contributor provenance in field-name order.
             *
             * @param resource - The checked resource.
             * @returns The resource with its composed fields.
             */
            (resource) => ({
                resource,
                fields: [...(fields.get(resource.name)?.values() ?? [])].sort(
                    byName(
                        /**
                         * Keep the composed field sequence independent of declaration insertion order.
                         *
                         * @param field - The composed field.
                         * @returns Its field name.
                         */
                        (field) => field.name
                    )
                ),
            })
        ),
    });
};
