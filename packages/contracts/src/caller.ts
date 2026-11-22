/**
 * @file packages/contracts/src/caller.ts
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

import { Context, type Effect, Schema } from 'effect';
import type { ActionSpec, Input } from './action.ts';
import type { Forbidden } from './errors.ts';
import { SessionId, SubjectId, TenantId } from './ids.ts';

/**
 * Who is calling, and who decides what they may do. Every surface (UI,
 * HTTP, MCP, ACP, first-party and external agents) resolves the caller for
 * each call and invokes actions through the same authorised path; there is no
 * privileged agent or UI route.
 */

/**
 * Schema for the category of subject initiating an action invocation.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { CallerKind } from '@eventiva/contracts/caller';
 * const kind = Schema.decodeUnknownSync(CallerKind)('human');
 */
export const CallerKind = Schema.Literal('human', 'first-party-agent', 'external-agent', 'service');
/**
 * Subject classification distinguishing humans, first-party agents, external agents, and platform services.
 *
 * @since 0.0.1
 * @example
 * import type { CallerKind } from '@eventiva/contracts/caller';
 * const kind: CallerKind = 'service';
 */
export type CallerKind = typeof CallerKind.Type;

/**
 * Schema for the identity of one call, carrying only canonical identifiers and never credentials or personal data.
 *
 * @since 0.0.1
 * @example
 * import { Schema } from 'effect';
 * import { CallerIdentity } from '@eventiva/contracts/caller';
 * const decodeCaller = Schema.decodeUnknownSync(CallerIdentity);
 */
export const CallerIdentity = Schema.Struct({
    subject: SubjectId,
    kind: CallerKind,
    /** Absent only for platform services acting outside any tenant. */
    tenant: Schema.optional(TenantId),
    /** The person an agent acts for, when the session is delegated. */
    onBehalfOf: Schema.optional(SubjectId),
    session: SessionId,
});
/**
 * Verified caller context attached to an invocation across UI, HTTP, MCP, ACP, and agent surfaces.
 *
 * @since 0.0.1
 * @example
 * import type { CallerIdentity } from '@eventiva/contracts/caller';
 * const subjectOf = (caller: CallerIdentity) => caller.subject;
 */
export type CallerIdentity = typeof CallerIdentity.Type;

/**
 * Effect service tag supplying the current invocation's verified caller identity, provided per call by each surface.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { Caller } from '@eventiva/contracts/caller';
 * const currentSubject = Effect.map(Caller, (caller) => caller.subject);
 */
export class Caller extends Context.Tag('@eventiva/contracts/Caller')<Caller, CallerIdentity>() {}

/**
 * Authorization service deciding whether a caller may run an action.
 *
 * The runtime asks twice per call: `canInvoke` before decoding from the specification's permission, and `check` after decoding so policy can inspect the named target. Permissions are evaluated live on every call so revoked grants take effect immediately inside a running session.
 *
 * @since 0.0.1
 * @example
 * import { Effect } from 'effect';
 * import { Authorizer, Caller } from '@eventiva/contracts/caller';
 * const guard = Effect.all([Caller, Authorizer]);
 */
export class Authorizer extends Context.Tag('@eventiva/contracts/Authorizer')<
    Authorizer,
    {
        /** Check current permission before input decoding; success grants no authority over an input target. */
        readonly canInvoke: (caller: CallerIdentity, action: ActionSpec) => Effect.Effect<void, Forbidden>;
        /** Authorize the decoded target using live grants; retain the action's exact input type. */
        readonly check: <S extends ActionSpec>(
            caller: CallerIdentity,
            action: S,
            input: Input<NoInfer<S>>
        ) => Effect.Effect<void, Forbidden>;
    }
>() {}
