<!-- planning:generated:start -->
# EVE-59: Telemetry F3: Implement Early Access enrollment on native and server through the Flags service

Plane work item: [EVE-256](https://app.plane.so/tgtgamer/browse/EVE-256/) | [Issue index](README.md) | [Maintained timeline](../timeline.md)

Snapshot: 2026-11-17; source updated: 2026-11-15T22:30:49.344Z. Generated archive record; regenerate with node tools/documentation/issue-archive.mjs, do not edit this region.

| Field | Value |
| --- | --- |
| Status | Backlog (backlog) |
| Priority | 0: No priority |
| Labels | Decision: Confirmed, Delivery: Implementation pending |
| Project | Eventiva platform foundations |
| Archived | No |
| Parent | [EVE-13](EVE-13.md) |
| Children | None recorded |
| Blocked by | None recorded |
| Blocks | None recorded |
| Related to | [EVE-19](EVE-19.md) |
| Duplicate of | None recorded |

## Publication omissions and authority

Enumerated visible EVE set: 259; archived: 258. Enumeration timestamp: 2026-11-17T07:42:41.684Z. EVE-10 is deliberately excluded under Jonathan's 2026-11-17 instruction because it belongs to a different repository; its tracker and GitHub records are not deleted by this tool. The identifier hash above, when shown, covers archived issues only.

Descriptions and all returned comment pages are archived as captured, except reserved generation-marker escaping and the 2026-12-01 rewrite of tracker links and names (Plane EVE-375). Acceptance criteria, prose blockers and decisions stay in their source context below; no approval is inferred from a label, status, author name or automated summary. The latest binding owner comment governs until the human timeline/decision index is updated. Missing authors are marked unavailable; no comments means a successfully enumerated empty connection. Attachment titles are kept where the capture supplied them. Attachment binaries and signed links were not archived. Linked external documents and deleted or inaccessible comments are not proven captured.

## Description

## Goal

Give every runtime the house-required Early Access capability, even though only posthog-js exposes it (`getEarlyAccessFeatures`, `updateEarlyAccessFeatureEnrollment`); posthog-react-native 4.85.1 and posthog-node 5.61.1 have no API for it.

## Context

* Decided contract: [EVE-19](https://app.plane.so/tgtgamer/browse/EVE-291/) comment "S6 findings" (accepted 2026-10-31). `Flags` is a `Context.Tag` service in core with `evaluate(flag: FlagDef<A>)` and `enrolEarlyAccess(flag, on)`; vendors are Layers in `packages/integrations/*`.
* House: `feature-flags` skill (safe in-code defaults, offline cached values); Effect-TS rule 3.

## Work

1. Read posthog-js `updateEarlyAccessFeatureEnrollment` source to get the exact event name and person property it sends (expected `$feature_enrollment_update` with `$feature_flag`, `$feature_enrollment`, and `$set` of `$feature_enrollment/<flag>`). Record the source file and version in a comment.
2. In the PostHog native and Node Layers, implement `Flags.enrolEarlyAccess` by sending that same capture, then reload flags.
3. Listing features: serve the list from Eventiva's server (one Effect action, permission-checked, agent-invocable like every action) that calls the PostHog early access API with a server-side key; clients call that action, not PostHog.
4. Web Layer keeps using posthog-js directly.
5. Tests with `@effect/vitest`: the native and Node Layers emit the same payload as posthog-js for a given flag (golden test); the Noop Layer is a no-op.

## Acceptance

Enrolling from web, native and server flips the same flag for the person in PostHog; tests pass; docs updated per house rule 6.

## Out of scope

UI for the early access list (belongs to the screen that hosts it).

## Done signal

Merged to main per the Eventiva ship-direct rule, with tests and docs.

## Comments (1)

### Comment c391b8c8-201f-4f29-b6b1-00bea139ca52

Author: GitHub. Created: 2026-10-31T22:45:47.775Z; updated: 2026-10-31T22:45:47.748Z. Parent: None. Resolved: Not recorded.

This comment thread is synced to a corresponding [GitHub issue](https://github.com/Resnovas/Eventiva/issues/826). All replies are displayed in both locations.
<!-- planning:generated:end -->

## Repository context (human-maintained)

Add implementation notes here, with source links. This section never grants owner approval.
