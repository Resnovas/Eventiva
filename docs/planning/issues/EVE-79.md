<!-- planning:generated:start -->
# EVE-79: F5.4 Build directory search, filters, geo radius and transparent ranking

Plane work item: [EVE-184](https://app.plane.so/tgtgamer/browse/EVE-184/) | [Issue index](README.md) | [Maintained timeline](../timeline.md)

Snapshot: 2026-11-17; source updated: 2026-11-15T22:28:25.369Z. Generated archive record; regenerate with node tools/documentation/issue-archive.mjs, do not edit this region.

| Field | Value |
| --- | --- |
| Status | Backlog (backlog) |
| Priority | 0: No priority |
| Labels | Code, Decision: Confirmed, Delivery: Implementation pending, Feature |
| Project | Eventiva product features |
| Archived | No |
| Parent | [EVE-66](EVE-66.md) |
| Children | None recorded |
| Blocked by | [EVE-26](EVE-26.md), [EVE-45](EVE-45.md), [EVE-75](EVE-75.md) |
| Blocks | [EVE-113](EVE-113.md), [EVE-115](EVE-115.md), [EVE-164](EVE-164.md), [EVE-165](EVE-165.md) |
| Related to | None recorded |
| Duplicate of | None recorded |

## Publication omissions and authority

Enumerated visible EVE set: 259; archived: 258. Enumeration timestamp: 2026-11-17T07:42:41.684Z. EVE-10 is deliberately excluded under Jonathan's 2026-11-17 instruction because it belongs to a different repository; its tracker and GitHub records are not deleted by this tool. The identifier hash above, when shown, covers archived issues only.

Descriptions and all returned comment pages are archived as captured, except reserved generation-marker escaping and the 2026-12-01 rewrite of tracker links and names (Plane EVE-375). Acceptance criteria, prose blockers and decisions stay in their source context below; no approval is inferred from a label, status, author name or automated summary. The latest binding owner comment governs until the human timeline/decision index is updated. Missing authors are marked unavailable; no comments means a successfully enumerated empty connection. Attachment titles are kept where the capture supplied them. Attachment binaries and signed links were not archived. Linked external documents and deleted or inaccessible comments are not proven captured.

## Description

Status: Proposed (2026-11-01), part of [EVE-66](https://app.plane.so/tgtgamer/browse/EVE-41/) (F5 Directory and marketplace).

## Goal

Organisers and anonymous visitors find the right supplier by text, category, location, date, capacity and budget, and can see why results are ranked as they are.

## Context

* [EVE-66](https://app.plane.so/tgtgamer/browse/EVE-41/) sections 4 (`directory.search`, `directory.listing.get`), 8 and 11 (P2B ranking transparency).
* Text and semantic search come from the [EVE-26](https://app.plane.so/tgtgamer/browse/EVE-284/) search port (Postgres full text plus vectors).
* Decision D5-4 default: PostGIS on Neon for radius and polygon service areas. PostGIS on Neon was approved by Jonathan on 2026-11-08 (decision card on [EVE-66](https://app.plane.so/tgtgamer/browse/EVE-41/), D5-4 a), so it may be enabled for this issue.

## Scope

1. A search read model fed from the change feed ([EVE-45](https://app.plane.so/tgtgamer/browse/EVE-265/)) with published `ListingPublic` rows only.
2. `directory.search` input: query text, kind, categories, location (point or place resolved by a `Geocoder` port), radius, date range, capacity per layout, budget ceiling, sort (relevance, distance, rating, response time), cursor. Output: ListingSummary page plus a ranking explanation per result (matched terms, distance, rating, response time weight).
3. Ranking formula documented and published as the "main ranking parameters" page; no paid boosts, commission never used as a ranking input (F5.14), and an unclaimed listing ranks below a claimed one at equal relevance (F5.13); all three are stated on the page.
4. Service area matching: a listing appears when the search point lies inside its service area, or within radius of its point.
5. Search screen per [EVE-66](https://app.plane.so/tgtgamer/browse/EVE-41/) section 6 with list and map toggle, projection with result ids, ranks and reasons.
6. Offline: last result pages cached read-only with a "results from <time>" banner; search itself requires connectivity and says so.
7. Anonymous access with rate limiting.

## Acceptance criteria

* Fixture of 200 listings: category, radius, capacity and budget filters each have a test; results outside a service area never appear.
* The ranking explanation matches the documented formula in a property test.
* p95 under 300 ms for the fixture on the CI database (recorded).
* The agent answers "why is this first" from the projection.

## Constraints

Effect-TS v3; PostGIS approved; no geocoding vendor until Jonathan approves on this issue; flag `directory-marketplace`; ships to main with `node --run check` results pasted here.

## Done signal

Merged with tests and the performance number recorded here, and the ranking page committed to the people docs.

## Blockers

F5.1, [EVE-26](https://app.plane.so/tgtgamer/browse/EVE-284/) (search port), [EVE-45](https://app.plane.so/tgtgamer/browse/EVE-265/) (change feed), decision D5-4.

## Comments (1)

### Comment 67f09eb9-3fc1-44b6-84e2-14b47269d2bc

Author: GitHub. Created: 2026-11-01T13:06:58.851Z; updated: 2026-11-01T13:06:58.813Z. Parent: None. Resolved: Not recorded.

This comment thread is synced to a corresponding [GitHub issue](https://github.com/Resnovas/Eventiva/issues/846). All replies are displayed in both locations.
<!-- planning:generated:end -->

## Repository context (human-maintained)

Add implementation notes here, with source links. This section never grants owner approval.
