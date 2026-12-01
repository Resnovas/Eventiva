<!-- planning:generated:start -->
# EVE-83: F12.2 Build time capture: clock in and out and time entries, offline

Plane work item: [EVE-229](https://app.plane.so/tgtgamer/browse/EVE-229/) | [Issue index](README.md) | [Maintained timeline](../timeline.md)

Snapshot: 2026-11-17; source updated: 2026-11-15T22:28:17.081Z. Generated archive record; regenerate with node tools/documentation/issue-archive.mjs, do not edit this region.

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

Crew clock in and out on site from a phone, including with no signal, and every worked interval is recorded once against the right shift, event and phase.

## Context

* Parent: [EVE-61](https://app.plane.so/tgtgamer/browse/EVE-45/), sections 4, 5, 6 and 11.
* Shifts come from F2 (Shift, Roster assignment on [EVE-33](https://app.plane.so/tgtgamer/browse/EVE-277/)); events and phases from F1. A time entry without a shift is allowed (walk-on crew) but needs an Event.
* Offline record sync is [EVE-51](https://app.plane.so/tgtgamer/browse/EVE-259/) with the engine chosen in [EVE-17](https://app.plane.so/tgtgamer/browse/EVE-293/) (S4).

## Scope

1. TimeEntry entity ([EVE-61](https://app.plane.so/tgtgamer/browse/EVE-45/) section 5) and append-only ClockEvent (in, out, break start, break end) with device time, server receive time and source (clock, manual, roster draft, agent).
2. TimeEntry is derived from ClockEvents, so two devices clocking the same worker never overwrite each other; duplicates with the same idempotency key collapse.
3. Actions `time.clock.in`, `time.clock.out`, `time.entry.upsert` with the permissions in [EVE-61](https://app.plane.so/tgtgamer/browse/EVE-45/) section 4.
4. Optional location at clock in and out only, behind the `payroll-clock-location` flag and the org setting (decision D5); no tracking between.
5. "My shift" mobile screen: shift card, clock button, break toggle, offline badge showing queued writes; screen-context projection and action bindings ([EVE-50](https://app.plane.so/tgtgamer/browse/EVE-260/)).
6. Device clock skew: store both times; flag entries where skew exceeds 5 minutes for the approver.

## Acceptance criteria

* On a real Android device in airplane mode: clock in, break, clock out, restart the app, reconnect; exactly one TimeEntry appears on the server with the right duration.
* Two devices clock the same worker out at different times while offline; on reconnect both events are kept, the entry uses the later, and the conflict is flagged.
* The agent clocks a worker in through MCP and the same audit record appears as for the UI.
* No location is stored when the flag or org setting is off, in a test.

## Constraints

Effect-TS v3 house rules; no zod; behind the `payroll` flag; location is personal data ([EVE-61](https://app.plane.so/tgtgamer/browse/EVE-45/) section 11): stored only at the two moments, retention as configured; no new dependency without approval on this issue; ships to main with `node --run check` results pasted here.

## Done signal

Device run recorded with commands and evidence in a comment, tests green on main.

## Comments (1)

### Comment 709afc24-3a3d-462a-bf61-41ee40d9e58a

Author: GitHub. Created: 2026-11-01T13:07:07.456Z; updated: 2026-11-01T13:07:07.407Z. Parent: None. Resolved: Not recorded.

This comment thread is synced to a corresponding [GitHub issue](https://github.com/Resnovas/Eventiva/issues/850). All replies are displayed in both locations.
<!-- planning:generated:end -->

## Repository context (human-maintained)

Add implementation notes here, with source links. This section never grants owner approval.
