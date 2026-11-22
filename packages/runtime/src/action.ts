/**
 * @file packages/runtime/src/action.ts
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

import type { ActionSpec, Failure, Input, Output } from '@eventiva/contracts/action';
import { ActionFailed, InvalidInput } from '@eventiva/contracts/errors';
import { Json } from '@eventiva/contracts/storage';
import { Effect, Option, Schema } from 'effect';
import { canonicalJson, type ActionBinding, type PreparedAction } from './invocation.ts';

/**
 * Core interfaces describing a registered action binding and prepared wire execution target.
 *
 * @since 0.0.1
 * @example
 * import type { ActionBinding, PreparedAction } from '@eventiva/runtime/action';
 */
export type { ActionBinding, PreparedAction } from './invocation.ts';

/**
 * Handlers for portable action specifications. A feature module's backend
 * package implements each specification once; the only way to run a handler
 * is `ActionHost.invoke`, so every surface shares the same path.
 */

/**
 * A handler bound to the specification it implements.
 *
 * @since 0.0.1
 * @template S - Action specification implemented by the bound handler.
 * @template R - Environment requirements needed when invoking the bound handler.
 * @example
 * const binding: Implementation<typeof mySpec> = implement(mySpec, (input) => Effect.succeed(input));
 */
export interface Implementation<S extends ActionSpec, R = never> extends ActionBinding<R> {
    readonly _tag: 'Implementation';
    readonly spec: S;
    /** Implement the exact decoded specification types; the host owns authorization, execution gates and wire encoding. */
    readonly handler: (input: Input<S>) => Effect.Effect<Output<S>, Failure<S>, R>;
}

/**
 * Implements a specification. The handler may need services `R`; the module
 * that registers it supplies them with its own layer, built when the module
 * registers and released when it is removed.
 *
 * @since 0.0.1
 * @param spec - Canonical action specification defining schemas, permission and safety metadata.
 * @param handler - Typed Effect handler executed once host authorization and gates succeed.
 * @returns Action implementation binding usable with ActionHost module registration.
 * @example
 * const binding = implement(mySpec, (input) => Effect.succeed({ ok: true }));
 */
export const implement = <S extends ActionSpec, R = never>(
    spec: S & {
        readonly input: Schema.Schema<Input<S>, Schema.Schema.Encoded<S['input']>>;
        readonly output: Schema.Schema<Output<S>, Schema.Schema.Encoded<S['output']>>;
        readonly error: Option.Option<
            Schema.Schema<Failure<S>, Schema.Schema.Encoded<Option.Option.Value<S['error']>>>
        >;
    },
    /** Bind decoded input/output/error types without allowing the handler to widen the specification inferred from spec. */
    handler: (input: Input<NoInfer<S>>) => Effect.Effect<Output<NoInfer<S>>, Failure<NoInfer<S>>, R>
): Implementation<S, R> => ({
    _tag: 'Implementation',
    spec,
    handler,
    /**
     * Reject excess wire properties before any target policy or handler can observe decoded input.
     *
     * @param input - Untrusted unknown input value arriving at the invocation seam.
     * @returns Effect resolving to a PreparedAction encapsulating isolated target copies.
     */
    prepare: (input) =>
        Schema.decodeUnknown(spec.input)(input, { onExcessProperty: 'error' }).pipe(
            Effect.mapError(
                /**
                 * Hide decoder details and rejected values behind the fixed public invalid-input message.
                 *
                 * @returns Bounded InvalidInput failure omitting rejected payload fields.
                 */ () => new InvalidInput({ action: spec.name, message: 'Input does not match its schema.' })
            ),
            Effect.flatMap(
                /**
                 * Snapshot encoded input before an adapter can retain or mutate the decoded target.
                 *
                 * @param decoded - Schema-validated action input prior to canonical JSON snapshotting.
                 * @returns Effect resolving to an isolated PreparedAction bound to canonical JSON bytes.
                 */ (decoded) =>
                    Schema.encode(spec.input)(decoded).pipe(
                        Effect.catchAll(
                            /**
                             * Treat a broken declared input encoder as a sanitized implementation defect, not a caller failure.
                             *
                             * @returns Defect effect indicating action input encoding failed.
                             */ () => Effect.dieMessage('Action input cannot be encoded.')
                        ),
                        Effect.flatMap(canonicalJson),
                        Effect.mapError(
                            /**
                             * Refuse non-JSON input hashes without exposing the rejected encoded value.
                             *
                             * @returns Bounded InvalidInput failure stating JSON encoding is required.
                             */ () => new InvalidInput({ action: spec.name, message: 'Input must encode as JSON.' })
                        ),
                        Effect.map(
                            /**
                             * Reconstruct isolated typed targets from private immutable wire bytes for every observer.
                             *
                             * @param canonical - Canonical JSON string snapshot representing decoded input.
                             * @returns Isolated PreparedAction exposing fresh authorization, inspection and execution effects.
                             */ (canonical): PreparedAction<R> => {
                                // Round-trip the encoded representation, never the decoded domain object or shared schema AST.
                                const fresh = Effect.suspend(
                                    /**
                                     * Schema decoding can be eager; rerun it rather than sharing a successful decoded object.
                                     *
                                     * @returns Effect re-decoding a fresh isolated input instance from canonical JSON.
                                     */ () =>
                                        Schema.decode(Schema.parseJson(spec.input))(canonical, {
                                            onExcessProperty: 'error',
                                        })
                                ).pipe(
                                    Effect.catchAll(
                                        /**
                                         * A declared codec must decode its own encoded input; hide broken implementation details.
                                         *
                                         * @returns Defect effect indicating declared schema round-trip failure.
                                         */ () => Effect.dieMessage('Action input cannot be decoded.')
                                    )
                                );
                                return {
                                    canonicalInput: Effect.succeed(canonical),
                                    /**
                                     * Check target-level permission on the decoded schema type rather than the wire representation.
                                     *
                                     * @param authorizer - Authorizer service verifying target resource permissions.
                                     * @param caller - Resolved caller identity requesting execution.
                                     * @returns Effect succeeding when authorized or failing with Forbidden.
                                     */
                                    authorize: (authorizer, caller) =>
                                        fresh.pipe(
                                            Effect.flatMap(
                                                /**
                                                 * Give resource authorization its own decoded target, including during revalidation.
                                                 *
                                                 * @param value - Freshly decoded isolated input passed to the authorizer.
                                                 * @returns Effect completing resource-level authorization verification.
                                                 */ (value) => authorizer.check<S>(caller, spec, value)
                                            )
                                        ),
                                    /**
                                     * Keep the specification's exact decoded type when querying trusted live execution policy.
                                     *
                                     * @param policy - Execution policy service evaluating state, capacity and approval bounds.
                                     * @param caller - Resolved caller identity requesting execution.
                                     * @param intent - Caller-supplied invocation options and concurrency preconditions.
                                     * @returns Effect resolving to live execution requirements from the host policy.
                                     */
                                    inspect: (policy, caller, intent) =>
                                        fresh.pipe(
                                            Effect.flatMap(
                                                /**
                                                 * Isolate policy references from authorization, subsequent inspections and handler execution.
                                                 *
                                                 * @param value - Freshly decoded isolated input supplied to policy inspection.
                                                 * @returns Effect resolving to live execution policy requirements.
                                                 */ (value) => policy.inspect<S>(caller, spec, value, intent)
                                            )
                                        ),
                                    run: fresh.pipe(
                                        Effect.flatMap(
                                            /**
                                             * Construct the handler only after live gates, with an unshared decoded target.
                                             *
                                             * @param value - Freshly decoded isolated input delivered to the domain handler.
                                             * @returns Effect executing the action handler with its isolated input.
                                             */ (value) => handler(value)
                                        ),
                                        Effect.catchAllDefect(
                                            /**
                                             * Replace arbitrary handler defects before they can retain implementation or input details.
                                             *
                                             * @returns Sanitized defect effect concealing raw implementation throwables.
                                             */ () => Effect.dieMessage('Action handler defect.')
                                        ),
                                        Effect.catchAll(
                                            /**
                                             * Publish declared errors only after encoding and JSON validation; undeclared failures are defects.
                                             *
                                             * @param error - Typed failure emitted by the action handler.
                                             * @returns Failed Effect carrying an encoded ActionFailed payload or defect.
                                             */ (error) =>
                                                Option.match(spec.error, {
                                                    /**
                                                     * Refuse typed failure output when the specification declares no error codec.
                                                     *
                                                     * @returns Defect effect indicating an undeclared action failure occurred.
                                                     */
                                                    onNone: () => Effect.dieMessage('Undeclared action failure.'),
                                                    /**
                                                     * Encode only through the declared error schema before exposing an ActionFailed wire payload.
                                                     *
                                                     * @param schema - Declared error Schema encoding the typed failure.
                                                     * @returns Failed Effect holding JSON-encoded ActionFailed payload or defect.
                                                     */
                                                    onSome: (schema) =>
                                                        Schema.encode(schema)(error).pipe(
                                                            Effect.flatMap(canonicalJson),
                                                            Effect.flatMap(Schema.decode(Json)),
                                                            Effect.catchAll(
                                                                /**
                                                                 * Treat error-codec or JSON incompatibility as a sanitized defect, never unchecked error output.
                                                                 *
                                                                 * @returns Sanitized defect effect rejecting unencodable error output.
                                                                 */ () =>
                                                                    Effect.dieMessage('Action error cannot be encoded.')
                                                            ),
                                                            Effect.flatMap(
                                                                /**
                                                                 * Wrap only the validated JSON representation, not the original handler error object.
                                                                 *
                                                                 * @param encodedError - Canonical JSON-validated error value.
                                                                 * @returns Failed Effect carrying the bounded ActionFailed wrapper.
                                                                 */ (encodedError) =>
                                                                    Effect.fail(
                                                                        new ActionFailed({
                                                                            action: spec.name,
                                                                            error: encodedError,
                                                                        })
                                                                    )
                                                            )
                                                        ),
                                                })
                                        ),
                                        Effect.flatMap(
                                            /**
                                             * Encode successful values through the exact declared schema and reject non-JSON transport output.
                                             *
                                             * @param output - Raw typed return value produced by the action handler.
                                             * @returns Effect resolving to canonical JSON output or dying on codec failure.
                                             */ (output) =>
                                                Schema.encode(spec.output)(output).pipe(
                                                    Effect.flatMap(canonicalJson),
                                                    Effect.flatMap(Schema.decode(Json)),
                                                    Effect.catchAll(
                                                        /**
                                                         * Do not turn invalid implementation output into an apparently successful unchecked response.
                                                         *
                                                         * @returns Sanitized defect effect when handler output cannot be JSON-encoded.
                                                         */ () => Effect.dieMessage('Action output cannot be encoded.')
                                                    )
                                                )
                                        )
                                    ),
                                };
                            }
                        )
                    )
            )
        ),
});
