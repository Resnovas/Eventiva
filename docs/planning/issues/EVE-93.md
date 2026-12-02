<!-- planning:generated:start -->
# EVE-93: F3.7 Build recurring tasks on the shared scheduling rules

Plane work item: [EVE-215](https://app.plane.so/tgtgamer/browse/EVE-215/) | [Issue index](README.md) | [Maintained timeline](../timeline.md)

Snapshot: 2026-11-17; source updated: 2026-11-15T22:28:11.829Z. Generated archive record; regenerate with node tools/documentation/issue-archive.mjs, do not edit this region.

| Field | Value |
| --- | --- |
| Status | Backlog (backlog) |
| Priority | 0: No priority |
| Labels | Decision: Confirmed, Delivery: Implementation pending |
| Project | Eventiva product features |
| Archived | No |
| Parent | [EVE-62](EVE-62.md) |
| Children | None recorded |
| Blocked by | [EVE-33](EVE-33.md), [EVE-64](EVE-64.md) |
| Blocks | None recorded |
| Related to | None recorded |
| Duplicate of | None recorded |

## Publication omissions and authority

Enumerated visible EVE set: 259; archived: 258. Enumeration timestamp: 2026-11-17T07:42:41.684Z. EVE-10 is deliberately excluded under Jonathan's 2026-11-17 instruction because it belongs to a different repository; its tracker and GitHub records are not deleted by this tool. The identifier hash above, when shown, covers archived issues only.

Descriptions and all returned comment pages are archived as captured, except reserved generation-marker escaping and the 2026-12-01 rewrite of tracker links and names (Plane EVE-375). Acceptance criteria, prose blockers and decisions stay in their source context below; no approval is inferred from a label, status, author name or automated summary. The latest binding owner comment governs until the human timeline/decision index is updated. Missing authors are marked unavailable; no comments means a successfully enumerated empty connection. Attachment titles are kept where the capture supplied them. Attachment binaries and signed links were not archived. Linked external documents and deleted or inaccessible comments are not proven captured.

## Description

Status: Approved (2026-11-08, [EVE-62](https://app.plane.so/tgtgamer/browse/EVE-44/) decisions). Planning only until Jonathan asks for implementation.

## Goal

Repeating work (weekly kit checks, monthly vehicle inspections, daily show-ready checks during a run) creates itself on schedule without anyone remembering.

## Context

* Parent spec: [EVE-62](https://app.plane.so/tgtgamer/browse/EVE-44/) sections 4 (`recurrence.*`) and 5 (Recurrence).
* Recurrence rules and DST-safe expansion come from [EVE-33](https://app.plane.so/tgtgamer/browse/EVE-277/); F3 does not build its own.

## Scope

1. Recurrence table linking a template Task to an [EVE-33](https://app.plane.so/tgtgamer/browse/EVE-277/) rule (daily, weekly, monthly, every show day of an Event, until a date or count).
2. Actions `recurrence.set`, `recurrence.clear`, plus `recurrence.preview` (next 10 occurrences).
3. Generation: the next occurrence is created when the previous one is completed or at a lead time before its due date (default 7 days), never more than one open occurrence ahead; generation is a durable job, idempotent per occurrence key.
4. Editing the series changes future occurrences only; editing one occurrence detaches it.
5. "Every show day" resolves against the F1 Event's show days.
6. Flag: part of `tasks`.

## Acceptance criteria

* A weekly task completed early creates exactly one next occurrence on the right date.
* Running the generator twice creates no duplicate.
* A daily show-ready check on a 3-day run creates 3 occurrences and stops.
* DST does not move a 09:00 local recurrence.

## Constraints

Effect-TS v3; reuse [EVE-33](https://app.plane.so/tgtgamer/browse/EVE-277/) rules, no second recurrence engine; no new dependency without approval here; ships to main with `node --run check` results pasted here.

## Done signal

Merged to main with the occurrence, idempotency and DST tests green.

## Blockers

[EVE-64](https://app.plane.so/tgtgamer/browse/EVE-221/) (F3.1), [EVE-33](https://app.plane.so/tgtgamer/browse/EVE-277/).

## Comments (1)

### Comment ed59fce6-07ad-47c5-8967-bf3eb466a3b3

Author: GitHub. Created: 2026-11-01T13:07:15.591Z; updated: 2026-11-01T13:07:15.569Z. Parent: None. Resolved: Not recorded.

This comment thread is synced to a corresponding [GitHub issue](https://github.com/Resnovas/Eventiva/issues/860). All replies are displayed in both locations.
<!-- planning:generated:end -->

## Repository context (human-maintained)

Add implementation notes here, with source links. This section never grants owner approval.
