<!-- planning:generated:start -->
# EVE-85: F12.3 Build timesheets: draft from roster, submit and approve

Plane work item: [EVE-228](https://app.plane.so/tgtgamer/browse/EVE-228/) | [Issue index](README.md) | [Maintained timeline](../timeline.md)

Snapshot: 2026-11-17; source updated: 2026-11-15T22:28:15.748Z. Generated archive record; regenerate with node tools/documentation/issue-archive.mjs, do not edit this region.

| Field | Value |
| --- | --- |
| Status | Duplicate (duplicate) |
| Priority | 0: No priority |
| Labels | None recorded |
| Project | Eventiva product features |
| Archived | No |
| Parent | [EVE-61](EVE-61.md) |
| Children | None recorded |
| Blocked by | None recorded |
| Blocks | None recorded |
| Related to | None recorded |
| Duplicate of | [EVE-138](EVE-138.md) |

## Publication omissions and authority

Enumerated visible EVE set: 259; archived: 258. Enumeration timestamp: 2026-11-17T07:42:41.684Z. EVE-10 is deliberately excluded under Jonathan's 2026-11-17 instruction because it belongs to a different repository; its tracker and GitHub records are not deleted by this tool. The identifier hash above, when shown, covers archived issues only.

Descriptions and all returned comment pages are archived as captured, except reserved generation-marker escaping and the 2026-12-01 rewrite of tracker links and names (Plane EVE-375). Acceptance criteria, prose blockers and decisions stay in their source context below; no approval is inferred from a label, status, author name or automated summary. The latest binding owner comment governs until the human timeline/decision index is updated. Missing authors are marked unavailable; no comments means a successfully enumerated empty connection. Attachment titles are kept where the capture supplied them. Attachment binaries and signed links were not archived. Linked external documents and deleted or inaccessible comments are not proven captured.

## Description

## Goal

Each worker's hours for a period are gathered into one timesheet, drafted from their roster, checked against what they actually clocked, and approved by the right person before anything is paid.

## Context

* Parent: [EVE-61](https://app.plane.so/tgtgamer/browse/EVE-45/), sections 4 to 6 and 9. Builds on F12.2 time entries and F12.1 pay profiles (pay frequency sets the period).
* Rosters and shifts are F2's ([EVE-33](https://app.plane.so/tgtgamer/browse/EVE-277/)). State machines come from [EVE-42](https://app.plane.so/tgtgamer/browse/EVE-268/); scoped roles (crew chief per event or team) from [EVE-43](https://app.plane.so/tgtgamer/browse/EVE-267/); change notifications use [EVE-45](https://app.plane.so/tgtgamer/browse/EVE-265/) and, once ported, [EVE-24](https://app.plane.so/tgtgamer/browse/EVE-286/).

## Scope

1. Timesheet entity with a state machine: draft, submitted, approved, rejected, locked. Only a run lock (F12.4) moves it to locked.
2. `time.timesheet.draftFromRoster`: build draft entries from rostered shifts for a worker or team and period, marked source = roster draft, merged with clocked entries (clocked wins, roster kept as the expected value).
3. Variance per entry and per timesheet: clocked versus rostered, with an org threshold (default 15 minutes) that marks it for review.
4. `time.timesheet.submit`, `time.timesheet.approve`, `time.timesheet.reject` (reason required), `payroll.allowance.add`; approver scope is the event or team the entries belong to; a timesheet spanning two events needs each event's approver for its entries.
5. Offline: draft and submit work offline; an approval queued offline against a timesheet that changed since is rejected on sync and shown to the approver.
6. Screens "My timesheet" and "Team approvals" (grouped by event and team, diff against roster, bulk approve) with projections and action bindings ([EVE-50](https://app.plane.so/tgtgamer/browse/EVE-260/)).

## Acceptance criteria

* A roster of 5 shifts drafts 5 entries; a 30-minute late finish shows as a variance; the crew chief approves it and adds a late-finish allowance.
* A crew chief for event A cannot approve entries for event B, on UI, HTTP and MCP.
* The offline stale-approval case is rejected and flagged, in a test.
* Bulk approve of 50 timesheets is one action call per timesheet with one audit receipt each.

## Constraints

Effect-TS v3 house rules; no zod; behind the `payroll` flag; no new dependency without approval on this issue; ships to main with `node --run check` results pasted here.

## Done signal

Tests green on main; a comment with the state diagram and the action list.

## Comments (1)

### Comment 650c6db0-937b-4d6b-8725-10cdb693cb79

Author: GitHub. Created: 2026-11-01T13:07:08.993Z; updated: 2026-11-01T13:07:08.972Z. Parent: None. Resolved: Not recorded.

This comment thread is synced to a corresponding [GitHub issue](https://github.com/Resnovas/Eventiva/issues/852). All replies are displayed in both locations.
<!-- planning:generated:end -->

## Repository context (human-maintained)

Add implementation notes here, with source links. This section never grants owner approval.
