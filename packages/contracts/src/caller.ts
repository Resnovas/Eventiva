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
 * The kind of subject behind a call. The runtime treats both agent kinds as agents when it sets approval floors and
 * accepts approval evidence only from a `human`; no kind grants a privileged route.
 *
 * @since 0.0.1
 * @example
 * const kind = Schema.decodeUnknownSync(CallerKind)('first-party-agent');
 */
export const CallerKind = Schema.Literal('human', 'first-party-agent', 'external-agent', 'service');
/**
 * One of the four decoded caller kinds.
 *
 * @since 0.0.1
 * @example
 * const kind: CallerKind = 'service';
 */
export type CallerKind = typeof CallerKind.Type;

/**
 * The identity of one call. It carries identifiers only, never credentials or personal data.
 *
 * @since 0.0.1
 * @example
 * const caller = Schema.decodeUnknownSync(CallerIdentity)({ subject, kind: 'human', tenant, session });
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
 * A decoded caller identity whose subject, tenant, delegator and session are branded UUIDs.
 *
 * @since 0.0.1
 * @example
 * const caller: CallerIdentity = { subject: agent, kind: 'external-agent', tenant, onBehalfOf: person, session };
 */
export type CallerIdentity = typeof CallerIdentity.Type;

/**
 * The caller of the current invocation. A surface provides it per call.
 *
 * @since 0.0.1
 * @example
 * const status = yield* host.invoke('platform.status', {}).pipe(Effect.provideService(Caller, caller));
 */
export class Caller extends Context.Tag('@eventiva/contracts/Caller')<Caller, CallerIdentity>() {}

/**
 * Decides whether a caller may run an action. The runtime asks twice per
 * call: `canInvoke` before decoding, from the specification's permission, and
 * `check` after decoding, so a policy can look at the target the input names.
 * It looks permissions up on every call, so a revoked grant stops working
 * inside a running session. Both methods deny by failing with `Forbidden`.
 *
 * @since 0.0.1
 * @example
 * yield* (yield* Authorizer).canInvoke(caller, spec);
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
