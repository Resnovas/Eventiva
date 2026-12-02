<!-- planning:generated:start -->
# EVE-77: F5.2 Build the listing editor screens for vendors, venues and professionals

Plane work item: [EVE-186](https://app.plane.so/tgtgamer/browse/EVE-186/) | [Issue index](README.md) | [Maintained timeline](../timeline.md)

Snapshot: 2026-11-17; source updated: 2026-11-15T22:28:27.315Z. Generated archive record; regenerate with node tools/documentation/issue-archive.mjs, do not edit this region.

| Field | Value |
| --- | --- |
| Status | Backlog (backlog) |
| Priority | 0: No priority |
| Labels | Code, Decision: Confirmed, Delivery: Implementation pending, Feature |
| Project | Eventiva product features |
| Archived | No |
| Parent | [EVE-66](EVE-66.md) |
| Children | None recorded |
| Blocked by | [EVE-16](EVE-16.md), [EVE-50](EVE-50.md), [EVE-75](EVE-75.md) |
| Blocks | None recorded |
| Related to | [EVE-25](EVE-25.md) |
| Duplicate of | None recorded |

## Publication omissions and authority

Enumerated visible EVE set: 259; archived: 258. Enumeration timestamp: 2026-11-17T07:42:41.684Z. EVE-10 is deliberately excluded under Jonathan's 2026-11-17 instruction because it belongs to a different repository; its tracker and GitHub records are not deleted by this tool. The identifier hash above, when shown, covers archived issues only.

Descriptions and all returned comment pages are archived as captured, except reserved generation-marker escaping and the 2026-12-01 rewrite of tracker links and names (Plane EVE-375). Acceptance criteria, prose blockers and decisions stay in their source context below; no approval is inferred from a label, status, author name or automated summary. The latest binding owner comment governs until the human timeline/decision index is updated. Missing authors are marked unavailable; no comments means a successfully enumerated empty connection. Attachment titles are kept where the capture supplied them. Attachment binaries and signed links were not archived. Linked external documents and deleted or inaccessible comments are not proven captured.

## Description

Status: Proposed (2026-11-01), part of [EVE-66](https://app.plane.so/tgtgamer/browse/EVE-41/) (F5 Directory and marketplace).

## Goal

A vendor builds and previews their listing on phone, desktop or web, and the agent sees and can operate every part of the editor.

## Context

* [EVE-66](https://app.plane.so/tgtgamer/browse/EVE-41/) section 6 (Listing editor row) lists the screen, components, projection and controls.
* Actions come from F5.1. Screen awareness rules from [EVE-50](https://app.plane.so/tgtgamer/browse/EVE-260/): every control binds to an action id, every screen declares a projection.
* UI comes from Rambo-UI (D8); no local component library.

## Scope

1. Listing editor screen with sections: profile, venue rooms (venue), offerings, professional profile (professional), media manager, service area, preview.
2. Venue room editor with a capacity-per-layout grid, rigging and power fields, accessibility checklist and floor plan upload.
3. Offering editor with unit and price from, inclusions list.
4. Media manager: upload via [EVE-25](<https://app.plane.so/tgtgamer/browse/EVE-285/>), reorder, required alt text with an inline error.
5. Service area: point plus radius input with a map preview (map rendering from the F10 stack; if F10 is not built, a plain address and radius form ships first).
6. Preview that renders the `ListingPublic` projection exactly as F5.5 will.
7. Publish blockers panel listing what stops publishing (missing verification, missing alt text, no category), each item a navigation action.
8. Screen-context projection: listing id, active section, dirty fields, publish blockers, selected venue room or offering.
9. Offline: edits work offline and show a pending-sync badge.

## Acceptance criteria

* Every interactive element is bound; the unbound-element check from [EVE-50](<https://app.plane.so/tgtgamer/browse/EVE-260/>) passes, and a fixture with an unbound button fails.
* The agent answers "what is missing before I can publish" from the projection and fixes a missing alt text by calling `directory.media.attach` with the same result as the UI.
* WCAG 2.2 AA: axe or Lighthouse run on the web build recorded here; keyboard-only completion of the venue room editor.
* Verified on web and Android (record commands and device).

## Constraints

Effect-TS v3 for anything with IO; Rambo-UI components only; whitelabel ASCII copy; flag `directory-marketplace`; no new dependency without Jonathan approving it on this issue; ships to main with `node --run check` results pasted here.

## Done signal

Merged with web and Android checks recorded and an accessibility report attached.

## Blockers

F5.1, [EVE-50](https://app.plane.so/tgtgamer/browse/EVE-260/) (screen awareness), [EVE-16](https://app.plane.so/tgtgamer/browse/EVE-294/) (Expo stack).

## Comments (1)

### Comment 88fb6a29-7abf-41f9-bcde-358b5a409a2e

Author: GitHub. Created: 2026-11-01T13:06:55.134Z; updated: 2026-11-01T13:06:55.099Z. Parent: None. Resolved: Not recorded.

This comment thread is synced to a corresponding [GitHub issue](https://github.com/Resnovas/Eventiva/issues/844). All replies are displayed in both locations.
<!-- planning:generated:end -->

## Repository context (human-maintained)

Add implementation notes here, with source links. This section never grants owner approval.
