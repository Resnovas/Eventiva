<!-- planning:generated:start -->
# EVE-30: Port data widgets, saved dashboards and brand kits

Plane work item: [EVE-280](https://app.plane.so/tgtgamer/browse/EVE-280/) | [Issue index](README.md) | [Maintained timeline](../timeline.md)

Snapshot: 2026-11-17; source updated: 2026-11-15T21:55:20.690Z. Generated archive record; regenerate with node tools/documentation/issue-archive.mjs, do not edit this region.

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
| Blocks | [EVE-101](EVE-101.md), [EVE-159](EVE-159.md), [EVE-164](EVE-164.md), [EVE-195](EVE-195.md), [EVE-196](EVE-196.md), [EVE-222](EVE-222.md), [EVE-227](EVE-227.md), [EVE-234](EVE-234.md) |
| Related to | [EVE-14](EVE-14.md), [EVE-15](EVE-15.md), [EVE-65](EVE-65.md), [EVE-69](EVE-69.md), [EVE-76](EVE-76.md), [EVE-80](EVE-80.md), [EVE-107](EVE-107.md), [EVE-108](EVE-108.md), [EVE-111](EVE-111.md), [EVE-168](EVE-168.md), [EVE-219](EVE-219.md) |
| Duplicate of | None recorded |

## Publication omissions and authority

Enumerated visible EVE set: 259; archived: 258. Enumeration timestamp: 2026-11-17T07:42:41.684Z. EVE-10 is deliberately excluded under Jonathan's 2026-11-17 instruction because it belongs to a different repository; its tracker and GitHub records are not deleted by this tool. The identifier hash above, when shown, covers archived issues only.

Descriptions and all returned comment pages are archived as captured, except reserved generation-marker escaping and the 2026-12-01 rewrite of tracker links and names (Plane EVE-375). Acceptance criteria, prose blockers and decisions stay in their source context below; no approval is inferred from a label, status, author name or automated summary. The latest binding owner comment governs until the human timeline/decision index is updated. Missing authors are marked unavailable; no comments means a successfully enumerated empty connection. Attachment titles are kept where the capture supplied them. Attachment binaries and signed links were not archived. Linked external documents and deleted or inaccessible comments are not proven captured.

## Description

## Goal

The agent and the user can show data as tables, charts and insight cards inline in chat or on screens, save them to dashboards, and style output with each organisation's brand.

## Upstream reference (pinned tag from [EVE-15](https://app.plane.so/tgtgamer/browse/EVE-295/))

* `data-widgets/index.ts`: widget kinds `data-table`, `data-chart`, `data-insights` with typed columns, rows, truncation.
* `action-ui.ts` renderers (`core.data-table`, `core.data-chart`, `core.data-insights`, `core.record-change`).
* `dashboard-storage/` (4 files): saved dashboards with panel sources.
* `brand-kit/` (5 files): brand tokens, brand signals, Figma import.

## Eventiva form

* Widget kinds as Effect Schema in core-contracts; Rambo-UI renders them on web, iOS, Android; an action result may carry a widget so the agent can show what it found.
* `dashboards` extension: actions `dashboards.create`, `dashboards.addPanel`, `dashboards.update`, `dashboards.share`; a panel stores the query action and its input, never a data snapshot, so it re-runs under the viewer's permissions.
* `brand-kit` extension: organisation design tokens (colours, type, logo) feeding Rambo-UI theming and generated documents.

## Acceptance

Ask the agent for ticket sales by day and get a chart; save it to a dashboard; a colleague with less access sees only their permitted data in the same panel; switching brand kit restyles the dashboard.

## Depends on

[EVE-14](https://app.plane.so/tgtgamer/browse/EVE-296/), Rambo-UI base components.

## Out of scope

The visual website builder (separate product scope).

## Comments (1)

### Comment e2c1b2b6-0e9a-4a56-bd09-bf2fbb87cbc5

Author: GitHub. Created: 2026-10-31T21:59:11.308Z; updated: 2026-10-31T21:59:11.272Z. Parent: None. Resolved: Not recorded.

This comment thread is synced to a corresponding [GitHub issue](https://github.com/Resnovas/Eventiva/issues/797). All replies are displayed in both locations.
<!-- planning:generated:end -->

## Repository context (human-maintained)

Add implementation notes here, with source links. This section never grants owner approval.
