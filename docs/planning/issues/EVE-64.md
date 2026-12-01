<!-- planning:generated:start -->
# EVE-64: F3.1 Build task lists and tasks as synced records with actions

Plane work item: [EVE-221](https://app.plane.so/tgtgamer/browse/EVE-221/) | [Issue index](README.md) | [Maintained timeline](../timeline.md)

Snapshot: 2026-11-17; source updated: 2026-11-15T22:28:45.293Z. Generated archive record; regenerate with node tools/documentation/issue-archive.mjs, do not edit this region.

| Field | Value |
| --- | --- |
| Status | Backlog (backlog) |
| Priority | 0: No priority |
| Labels | Decision: Confirmed, Delivery: Implementation pending |
| Project | Eventiva product features |
| Archived | No |
| Parent | [EVE-62](EVE-62.md) |
| Children | None recorded |
| Blocked by | [EVE-17](EVE-17.md), [EVE-23](EVE-23.md), [EVE-40](EVE-40.md), [EVE-42](EVE-42.md), [EVE-43](EVE-43.md), [EVE-45](EVE-45.md), [EVE-51](EVE-51.md) |
| Blocks | [EVE-70](EVE-70.md), [EVE-72](EVE-72.md), [EVE-84](EVE-84.md), [EVE-86](EVE-86.md), [EVE-89](EVE-89.md), [EVE-93](EVE-93.md), [EVE-109](EVE-109.md), [EVE-110](EVE-110.md), [EVE-235](EVE-235.md) |
| Related to | [EVE-26](EVE-26.md), [EVE-46](EVE-46.md), [EVE-48](EVE-48.md), [EVE-73](EVE-73.md) |
| Duplicate of | None recorded |

## Publication omissions and authority

Enumerated visible EVE set: 259; archived: 258. Enumeration timestamp: 2026-11-17T07:42:41.684Z. EVE-10 is deliberately excluded under Jonathan's 2026-11-17 instruction because it belongs to a different repository; its tracker and GitHub records are not deleted by this tool. The identifier hash above, when shown, covers archived issues only.

Descriptions and all returned comment pages are archived as captured, except reserved generation-marker escaping and the 2026-12-01 rewrite of tracker links and names (Plane EVE-375). Acceptance criteria, prose blockers and decisions stay in their source context below; no approval is inferred from a label, status, author name or automated summary. The latest binding owner comment governs until the human timeline/decision index is updated. Missing authors are marked unavailable; no comments means a successfully enumerated empty connection. Attachment titles are kept where the capture supplied them. Attachment binaries and signed links were not archived. Linked external documents and deleted or inaccessible comments are not proven captured.

## Description

Status: Approved (2026-11-08, [EVE-62](https://app.plane.so/tgtgamer/browse/EVE-44/) decisions). Planning only until Jonathan asks for implementation.

## Goal

People and agents create, assign, update and complete tasks on any Event, offline or online, through one set of actions.

## Context

* Parent spec: [EVE-62](<https://app.plane.so/tgtgamer/browse/EVE-44/>) sections 4 (actions), 5 (data model and conflict rules), 9 (permissions). Decisions 1, 3 and 4 there set the status rule, status categories and description model.
* F1 ([EVE-73](https://app.plane.so/tgtgamer/browse/EVE-37/) section 5) owns Event, Phase, Department and Segment; a TaskList scopes to an Event (optionally a Phase and Department) or to the tenant, and a Task may carry Phase, Department and Segment refs. Reference them by id only. F1 readiness checks read open tasks per Department, so `task.list` must filter by Department.
* Record sync and Yjs come from [EVE-51](<https://app.plane.so/tgtgamer/browse/EVE-259/>) on the engine [EVE-17](<https://app.plane.so/tgtgamer/browse/EVE-293/>) picks; tenant guards and state machines from [EVE-42](<https://app.plane.so/tgtgamer/browse/EVE-268/>); actions from [EVE-40](<https://app.plane.so/tgtgamer/browse/EVE-270/>).

## Scope

1. A `tasks` extension package (Nx `type:extension`), schemas in the shared schema package ([EVE-23](https://app.plane.so/tgtgamer/browse/EVE-287/)), no driver imports.
2. Tables: TaskList, Task, TaskAssignee, TaskLink, on Postgres and SQLite through Drizzle, tenant-scoped, soft delete.
3. Task status as an [EVE-42](https://app.plane.so/tgtgamer/browse/EVE-268/) state machine over the five categories (todo, in_progress, blocked, done, cancelled) with tenant-renameable labels.
4. Actions: `taskList.create`, `taskList.update`, `taskList.archive`, `task.create`, `task.update`, `task.assign`, `task.unassign`, `task.claim`, `task.setStatus`, `task.complete`, `task.reopen`, `task.move`, `task.delete`, `task.bulkUpdate`, `task.get`, `task.list`, `task.search` (filter-based; full text arrives with [EVE-26](https://app.plane.so/tgtgamer/browse/EVE-284/)), `task.myTasks`, `task.link`, `task.unlink`, with the permissions and approval policies in [EVE-62](https://app.plane.so/tgtgamer/browse/EVE-44/) section 4.
5. Description as a Yjs document embedded in the Task record ([EVE-51](https://app.plane.so/tgtgamer/browse/EVE-259/) embedded-document rules).
6. Field conflict rules from [EVE-62](https://app.plane.so/tgtgamer/browse/EVE-44/) section 5, including "completion wins until explicit reopen".
7. Domain events (`task.created`, `task.updated`, `task.completed`, `task.assigned`) through [EVE-45](https://app.plane.so/tgtgamer/browse/EVE-265/).
8. Feature flag `tasks`, default off.

## Acceptance criteria

* Every action is in the inventory and the parity check passes; each is callable through HTTP ([EVE-46](https://app.plane.so/tgtgamer/browse/EVE-264/)) and MCP ([EVE-48](https://app.plane.so/tgtgamer/browse/EVE-262/)) with identical results to the UI path in a test.
* Offline test: client A completes a task while client B renames it, both offline; after reconnect the task is done with B's title.
* Assignee set merge: A adds X and B adds Y offline; both are assigned after sync.
* Permission matrix test: crew can complete own task, cannot delete; an agent acting for a crew member cannot assign others; cross-tenant read denied.
* Undo of `task.delete` restores the task with its assignees and links.

## Constraints

Effect-TS v3 house rules (`Data.TaggedError`, `Context.Tag` services, Schema, `@effect/vitest`); no zod; no new dependency without Jonathan approving it on this issue; docs for people and agents; graph refreshed; ships to main per the AGENTS.md delivery exception with `node --run check` results pasted here.

## Done signal

Merged to main with the offline, merge and permission tests green, and a comment here listing the actions and their JSON Schema snapshots.

## Blockers

[EVE-40](<https://app.plane.so/tgtgamer/browse/EVE-270/>), [EVE-42](<https://app.plane.so/tgtgamer/browse/EVE-268/>), [EVE-43](<https://app.plane.so/tgtgamer/browse/EVE-267/>), [EVE-45](<https://app.plane.so/tgtgamer/browse/EVE-265/>), [EVE-51](<https://app.plane.so/tgtgamer/browse/EVE-259/>), [EVE-17](<https://app.plane.so/tgtgamer/browse/EVE-293/>), [EVE-23](<https://app.plane.so/tgtgamer/browse/EVE-287/>); F1 Event, Phase and Department records ([EVE-73](https://app.plane.so/tgtgamer/browse/EVE-37/)).

## Comments (1)

### Comment 4afbe055-ee20-440f-8c5d-ae98038339b7

Author: GitHub. Created: 2026-11-01T13:05:53.709Z; updated: 2026-11-01T13:05:53.582Z. Parent: None. Resolved: Not recorded.

This comment thread is synced to a corresponding [GitHub issue](https://github.com/Resnovas/Eventiva/issues/831). All replies are displayed in both locations.
<!-- planning:generated:end -->

## Repository context (human-maintained)

Add implementation notes here, with source links. This section never grants owner approval.
