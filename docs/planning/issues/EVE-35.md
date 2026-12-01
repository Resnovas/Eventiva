<!-- planning:generated:start -->
# EVE-35: Keep a long agent run from blocking its entity's other messages

Plane work item: [EVE-275](https://app.plane.so/tgtgamer/browse/EVE-275/) | [Issue index](README.md) | [Maintained timeline](../timeline.md)

Snapshot: 2026-11-17; source updated: 2026-11-15T21:55:37.643Z. Generated archive record; regenerate with node tools/documentation/issue-archive.mjs, do not edit this region.

| Field | Value |
| --- | --- |
| Status | Backlog (backlog) |
| Priority | 0: No priority |
| Labels | Code, Decision: Audit needed, Delivery: Implementation pending, Enhancement |
| Project | Eventiva platform foundations |
| Archived | No |
| Parent | [EVE-13](EVE-13.md) |
| Children | None recorded |
| Blocked by | None recorded |
| Blocks | [EVE-142](EVE-142.md) |
| Related to | [EVE-18](EVE-18.md) |
| Duplicate of | None recorded |

## Publication omissions and authority

Enumerated visible EVE set: 259; archived: 258. Enumeration timestamp: 2026-11-17T07:42:41.684Z. EVE-10 is deliberately excluded under Jonathan's 2026-11-17 instruction because it belongs to a different repository; its tracker and GitHub records are not deleted by this tool. The identifier hash above, when shown, covers archived issues only.

Descriptions and all returned comment pages are archived as captured, except reserved generation-marker escaping and the 2026-12-01 rewrite of tracker links and names (Plane EVE-375). Acceptance criteria, prose blockers and decisions stay in their source context below; no approval is inferred from a label, status, author name or automated summary. The latest binding owner comment governs until the human timeline/decision index is updated. Missing authors are marked unavailable; no comments means a successfully enumerated empty connection. Attachment titles are kept where the capture supplied them. Attachment binaries and signed links were not archived. Linked external documents and deleted or inaccessible comments are not proven captured.

## Description

## Goal

A long-running agent step never blocks other messages to the same entity (cancel, status, user input, approvals).

## Context

* Found in [EVE-18](https://app.plane.so/tgtgamer/browse/EVE-292/). Evidence: `/mnt/project-files/eve-18/killnorestart/analysis.txt`, "per-entity outage" section.
* Cluster entity mailboxes process one message at a time by default. While `Long` (25s) ran on entities e-000..e-003, every `Deliver` to those entities waited behind it. Worst case e-003: 73s with no deliveries (36s failover plus a re-run of the 25s job plus queueing). Other entities saw at most 36s.
* For agents this means a "stop" or "approve" button would wait until the current step finishes.

## Work

1. Split the agent surface into two entity types: `AgentRun` (the workflow handle from the restart issue, one per run) and `AgentSession` (one per conversation, short handlers only: start run, cancel run, read status, post user input).
2. Handlers on `AgentSession` must return in under 1s; enforce with a test that sends `Cancel` while a run is mid-step and asserts the cancel reply arrives in under 1s.
3. If a handler legitimately needs concurrency, use `Entity.toLayer(..., { concurrency })` and document why.

## Acceptance

Cancel-while-busy test passes with the latency assertion.

## Out of scope

UI for cancel and approve.

## Done signal

Test green in `node --run check`; comment with the measured cancel latency.

## Comments (1)

### Comment fc3bc9de-bfd8-47f5-9a44-c1c8244880b5

Author: GitHub. Created: 2026-10-31T22:29:49.738Z; updated: 2026-10-31T22:29:49.706Z. Parent: None. Resolved: Not recorded.

This comment thread is synced to a corresponding [GitHub issue](https://github.com/Resnovas/Eventiva/issues/802). All replies are displayed in both locations.
<!-- planning:generated:end -->

## Repository context (human-maintained)

Add implementation notes here, with source links. This section never grants owner approval.
