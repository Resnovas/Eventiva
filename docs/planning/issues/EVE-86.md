<!-- planning:generated:start -->
# EVE-86: F3.5 Build the task screens with screen projections on web and mobile

Plane work item: [EVE-217](https://app.plane.so/tgtgamer/browse/EVE-217/) | [Issue index](README.md) | [Maintained timeline](../timeline.md)

Snapshot: 2026-11-17; source updated: 2026-11-15T22:28:17.912Z. Generated archive record; regenerate with node tools/documentation/issue-archive.mjs, do not edit this region.

| Field | Value |
| --- | --- |
| Status | Backlog (backlog) |
| Priority | 0: No priority |
| Labels | Decision: Confirmed, Delivery: Implementation pending |
| Project | Eventiva product features |
| Archived | No |
| Parent | [EVE-62](EVE-62.md) |
| Children | None recorded |
| Blocked by | [EVE-16](EVE-16.md), [EVE-27](EVE-27.md), [EVE-50](EVE-50.md), [EVE-64](EVE-64.md), [EVE-70](EVE-70.md), [EVE-72](EVE-72.md) |
| Blocks | [EVE-110](EVE-110.md) |
| Related to | [EVE-13](EVE-13.md) |
| Duplicate of | None recorded |

## Publication omissions and authority

Enumerated visible EVE set: 259; archived: 258. Enumeration timestamp: 2026-11-17T07:42:41.684Z. EVE-10 is deliberately excluded under Jonathan's 2026-11-17 instruction because it belongs to a different repository; its tracker and GitHub records are not deleted by this tool. The identifier hash above, when shown, covers archived issues only.

Descriptions and all returned comment pages are archived as captured, except reserved generation-marker escaping and the 2026-12-01 rewrite of tracker links and names (Plane EVE-375). Acceptance criteria, prose blockers and decisions stay in their source context below; no approval is inferred from a label, status, author name or automated summary. The latest binding owner comment governs until the human timeline/decision index is updated. Missing authors are marked unavailable; no comments means a successfully enumerated empty connection. Attachment titles are kept where the capture supplied them. Attachment binaries and signed links were not archived. Linked external documents and deleted or inaccessible comments are not proven captured.

## Description

Status: Approved (2026-11-08, [EVE-62](https://app.plane.so/tgtgamer/browse/EVE-44/) decisions). Planning only until Jonathan asks for implementation.

## Goal

People see and work their tasks on any device, and the agent sees exactly what they see and can press every button they can.

## Context

* Parent spec: [EVE-62](https://app.plane.so/tgtgamer/browse/EVE-44/) section 6 (screens, Rambo-UI parts, projections, control-to-action map) and section 9 (what each role sees).
* Screen awareness contract from [EVE-13](https://app.plane.so/tgtgamer/browse/EVE-46/) and [EVE-50](https://app.plane.so/tgtgamer/browse/EVE-260/): every control binds an action id, every screen declares an Effect Schema projection, navigation is an action.
* UI from Rambo-UI only; Rambo-UI has no components yet, so the needed parts (list, board, sheet, checkbox, date picker, assignee picker, rich text editor, timeline) are requested there.

## Scope

1. Screens: My tasks, Event tasks (list and board), Task detail sheet, Checklist run (mobile first, large targets, offline badge, pending-sync count), Dependencies and timeline (wide screens; blockers list on mobile), Templates library and editor.
2. A screen-context projection per screen as listed in [EVE-62](https://app.plane.so/tgtgamer/browse/EVE-44/) section 6, filtered by the viewer's permissions.
3. Every control bound to its action; the unbound-element check ([EVE-50](https://app.plane.so/tgtgamer/browse/EVE-260/)) passes.
4. Navigation actions: `nav.open` for a Task, a TaskList and My tasks.
5. Comments and mentions on the Task detail through [EVE-27](https://app.plane.so/tgtgamer/browse/EVE-283/).
6. Accessibility: WCAG 2.2 AA; every drag has a menu and keyboard alternative; sync and offline state announced.
7. The task screens ship as a federated module per [EVE-16](https://app.plane.so/tgtgamer/browse/EVE-294/) with a bundled fallback.

## Acceptance criteria

* On web and Android: the agent answers "what tasks am I looking at" from the projection and completes a visible task by action id with the same result as a tap.
* The unbound-element check fails on a fixture button and passes on the real screens.
* axe (web) shows no serious or critical issues on each screen; keyboard-only move of a card between board columns works.
* Checklist run works in airplane mode with the offline badge and pending count correct.
* A guest sees only the My tasks screen with their tasks.

## Constraints

Effect-TS v3 for IO; Rambo-UI components only, no local component library; whitelabel ASCII copy; no new dependency without approval here; ships to main with `node --run check` results pasted here.

## Done signal

Merged to main with the web and Android checks recorded and axe results attached.

## Blockers

[EVE-64](https://app.plane.so/tgtgamer/browse/EVE-221/), [EVE-70](https://app.plane.so/tgtgamer/browse/EVE-220/), [EVE-72](https://app.plane.so/tgtgamer/browse/EVE-219/) (F3.1 to F3.3), [EVE-50](https://app.plane.so/tgtgamer/browse/EVE-260/), [EVE-16](https://app.plane.so/tgtgamer/browse/EVE-294/), [EVE-27](https://app.plane.so/tgtgamer/browse/EVE-283/); Rambo-UI components listed above.

## Comments (1)

### Comment 89a75570-ad3e-4e79-862f-31c74297e921

Author: GitHub. Created: 2026-11-01T13:07:11.180Z; updated: 2026-11-01T13:07:11.146Z. Parent: None. Resolved: Not recorded.

This comment thread is synced to a corresponding [GitHub issue](https://github.com/Resnovas/Eventiva/issues/853). All replies are displayed in both locations.
<!-- planning:generated:end -->

## Repository context (human-maintained)

Add implementation notes here, with source links. This section never grants owner approval.
