<!-- planning:generated:start -->
# EVE-89: F3.6 Build task reminders, watchers and notifications

Plane work item: [EVE-216](https://app.plane.so/tgtgamer/browse/EVE-216/) | [Issue index](README.md) | [Maintained timeline](../timeline.md)

Snapshot: 2026-11-17; source updated: 2026-11-15T22:28:14.915Z. Generated archive record; regenerate with node tools/documentation/issue-archive.mjs, do not edit this region.

| Field | Value |
| --- | --- |
| Status | Backlog (backlog) |
| Priority | 0: No priority |
| Labels | Decision: Confirmed, Delivery: Implementation pending |
| Project | Eventiva product features |
| Archived | No |
| Parent | [EVE-62](EVE-62.md) |
| Children | None recorded |
| Blocked by | [EVE-24](EVE-24.md), [EVE-45](EVE-45.md), [EVE-54](EVE-54.md), [EVE-64](EVE-64.md) |
| Blocks | None recorded |
| Related to | [EVE-18](EVE-18.md), [EVE-235](EVE-235.md) |
| Duplicate of | None recorded |

## Publication omissions and authority

Enumerated visible EVE set: 259; archived: 258. Enumeration timestamp: 2026-11-17T07:42:41.684Z. EVE-10 is deliberately excluded under Jonathan's 2026-11-17 instruction because it belongs to a different repository; its tracker and GitHub records are not deleted by this tool. The identifier hash above, when shown, covers archived issues only.

Descriptions and all returned comment pages are archived as captured, except reserved generation-marker escaping and the 2026-12-01 rewrite of tracker links and names (Plane EVE-375). Acceptance criteria, prose blockers and decisions stay in their source context below; no approval is inferred from a label, status, author name or automated summary. The latest binding owner comment governs until the human timeline/decision index is updated. Missing authors are marked unavailable; no comments means a successfully enumerated empty connection. Attachment titles are kept where the capture supplied them. Attachment binaries and signed links were not archived. Linked external documents and deleted or inaccessible comments are not proven captured.

## Description

Status: Approved (2026-11-08, [EVE-62](https://app.plane.so/tgtgamer/browse/EVE-44/) decisions). Planning only until Jonathan asks for implementation.

## Goal

People hear about the tasks that matter to them (assigned, due soon, overdue, unblocked, commented) on the channel they choose, without duplicates.

## Context

* Parent spec: [EVE-62](https://app.plane.so/tgtgamer/browse/EVE-44/) sections 4 (`reminder.*`, `task.watch`), 8 (notifications through [EVE-24](https://app.plane.so/tgtgamer/browse/EVE-286/)).
* Task events come from [EVE-45](https://app.plane.so/tgtgamer/browse/EVE-265/); durable timers from [EVE-54](https://app.plane.so/tgtgamer/browse/EVE-311/) (Effect Cluster and Workflow).

## Scope

1. Tables Reminder and TaskWatch; assignees and creators watch by default.
2. Actions `reminder.set`, `reminder.clear`, `task.watch`, `task.unwatch`.
3. A durable reminder scheduler on Effect Cluster that fires once per reminder, survives runner loss ([EVE-18](https://app.plane.so/tgtgamer/browse/EVE-292/) behaviour) and re-arms when a due date changes.
4. Notification rules: assigned to you, due in 24 hours (default, user-changeable), overdue, unblocked, mentioned, completed (for watchers). Sent through [EVE-24](https://app.plane.so/tgtgamer/browse/EVE-286/) with a per-user channel and quiet hours setting.
5. Offline devices raise local reminders for synced tasks and suppress the server push when the local one already fired (dedupe key per reminder).
6. Flag: part of `tasks`.

## Acceptance criteria

* A reminder fires once when the runner holding it is killed before the fire time.
* Changing a due date re-arms its relative reminder; clearing it cancels it.
* A phone offline at fire time shows the local reminder and gets no duplicate push on reconnect.
* Watchers get one notification per completed task; quiet hours delay non-urgent sends.

## Constraints

Effect-TS v3; channels behind [EVE-24](https://app.plane.so/tgtgamer/browse/EVE-286/) ports, no vendor coupling; no new dependency without approval here; ships to main with `node --run check` results pasted here.

## Done signal

Merged to main with the runner-kill and dedupe tests green.

## Blockers

[EVE-64](https://app.plane.so/tgtgamer/browse/EVE-221/) (F3.1), [EVE-24](https://app.plane.so/tgtgamer/browse/EVE-286/), [EVE-45](https://app.plane.so/tgtgamer/browse/EVE-265/), [EVE-54](https://app.plane.so/tgtgamer/browse/EVE-311/).

## Comments (1)

### Comment 71d25889-ace4-44fd-a03e-12e7186b4f3f

Author: GitHub. Created: 2026-11-01T13:07:13.937Z; updated: 2026-11-01T13:07:13.912Z. Parent: None. Resolved: Not recorded.

This comment thread is synced to a corresponding [GitHub issue](https://github.com/Resnovas/Eventiva/issues/856). All replies are displayed in both locations.
<!-- planning:generated:end -->

## Repository context (human-maintained)

Add implementation notes here, with source links. This section never grants owner approval.
