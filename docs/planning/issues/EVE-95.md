<!-- planning:generated:start -->
# EVE-95: F4.3 Build the activity timeline: interactions, notes and history from other sets

Plane work item: [EVE-196](https://app.plane.so/tgtgamer/browse/EVE-196/) | [Issue index](README.md) | [Maintained timeline](../timeline.md)

Snapshot: 2026-11-17; source updated: 2026-11-15T22:28:11.093Z. Generated archive record; regenerate with node tools/documentation/issue-archive.mjs, do not edit this region.

| Field | Value |
| --- | --- |
| Status | Backlog (backlog) |
| Priority | 0: No priority |
| Labels | Decision: Outstanding, Delivery: Implementation pending |
| Project | Eventiva product features |
| Archived | No |
| Parent | [EVE-65](EVE-65.md) |
| Children | None recorded |
| Blocked by | [EVE-45](EVE-45.md), [EVE-51](EVE-51.md), [EVE-68](EVE-68.md) |
| Blocks | [EVE-137](EVE-137.md), [EVE-139](EVE-139.md), [EVE-144](EVE-144.md) |
| Related to | [EVE-31](EVE-31.md), [EVE-107](EVE-107.md), [EVE-222](EVE-222.md) |
| Duplicate of | None recorded |

## Publication omissions and authority

Enumerated visible EVE set: 259; archived: 258. Enumeration timestamp: 2026-11-17T07:42:41.684Z. EVE-10 is deliberately excluded under Jonathan's 2026-11-17 instruction because it belongs to a different repository; its tracker and GitHub records are not deleted by this tool. The identifier hash above, when shown, covers archived issues only.

Descriptions and all returned comment pages are archived as captured, except reserved generation-marker escaping and the 2026-12-01 rewrite of tracker links and names (Plane EVE-375). Acceptance criteria, prose blockers and decisions stay in their source context below; no approval is inferred from a label, status, author name or automated summary. The latest binding owner comment governs until the human timeline/decision index is updated. Missing authors are marked unavailable; no comments means a successfully enumerated empty connection. Attachment titles are kept where the capture supplied them. Attachment binaries and signed links were not archived. Linked external documents and deleted or inaccessible comments are not proven captured.

## Description

## Goal

Opening a person or organisation shows everything that has happened with them, in time order, from calls and notes to orders and invoices, and the agent can read and add to it.

## Context

* Parent [EVE-65](https://app.plane.so/tgtgamer/browse/EVE-42/) sections 5 (Interaction, Note, timeline projection) and 7 (agent behaviour).
* Other sets publish domain events on the change feed ([EVE-45](https://app.plane.so/tgtgamer/browse/EVE-265/)) that name a party; the timeline subscribes, it does not own those records.
* Notes are Yjs documents embedded in the Party record ([EVE-51](https://app.plane.so/tgtgamer/browse/EVE-259/)).

## Scope

1. Table `interaction` (kinds call, meeting, email, message, visit, note; direction; occurred at; duration; summary; source; external message id; links to Event (F1), Opportunity, Task (F3)) with many-to-many `interaction_party`.
2. Actions `crm.interaction.log` / `update` / `delete`, `crm.note.create` / `update`, `crm.timeline.get` (filter by kind, source, date; cursor paging).
3. A timeline projection service that merges local rows with change feed entries registered by other sets through a `TimelineContributor` contract (kind, party ids, title, link action). F4 ships contributors for its own entities; other sets add theirs.
4. `lastInteractionAt` per party, maintained from the projection, used by F4.10 suggestions.
5. Screens: Timeline component on Person and Organisation detail; Log interaction dialog; Note editor (Rambo-UI RichTextEditor on Yjs).
6. Voice: when [EVE-31](https://app.plane.so/tgtgamer/browse/EVE-279/) exists, the log dialog accepts dictation; until then text only.

## Acceptance criteria

* Tests: log, edit and delete with undo; timeline paging stable under concurrent inserts; a fake contributor's event appears for the right party and not for others; a member without read on the source record does not see that entry.
* Two devices edit the same note offline and converge after reconnect ([EVE-51](https://app.plane.so/tgtgamer/browse/EVE-259/) harness).
* The agent answers "when did we last speak to this client and about what" with the interaction cited.
* `node --run check` green.

## Constraints

Effect-TS v3; no note text in telemetry or logs; WCAG 2.2 AA; no new dependency without approval here; ship to main with check results.

## Done signal

Merged with tests green, the contributor contract documented in ai-docs for other feature sets, and the offline note check recorded.

## Blockers

[EVE-68](https://app.plane.so/tgtgamer/browse/EVE-198/) (F4.1), [EVE-45](https://app.plane.so/tgtgamer/browse/EVE-265/), [EVE-51](https://app.plane.so/tgtgamer/browse/EVE-259/).

## Comments (1)

### Comment 630ec286-ac1a-4cb9-99cb-ef39840fe9e1

Author: GitHub. Created: 2026-11-01T13:07:16.766Z; updated: 2026-11-01T13:07:16.730Z. Parent: None. Resolved: Not recorded.

This comment thread is synced to a corresponding [GitHub issue](https://github.com/Resnovas/Eventiva/issues/862). All replies are displayed in both locations.
<!-- planning:generated:end -->

## Repository context (human-maintained)

Add implementation notes here, with source links. This section never grants owner approval.
