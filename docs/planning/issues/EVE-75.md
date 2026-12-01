<!-- planning:generated:start -->
# EVE-75: F5.1 Build the listing model, category taxonomy and listing actions

Plane work item: [EVE-187](https://app.plane.so/tgtgamer/browse/EVE-187/) | [Issue index](README.md) | [Maintained timeline](../timeline.md)

Snapshot: 2026-11-17; source updated: 2026-11-15T22:28:30.143Z. Generated archive record; regenerate with node tools/documentation/issue-archive.mjs, do not edit this region.

| Field | Value |
| --- | --- |
| Status | Backlog (backlog) |
| Priority | 0: No priority |
| Labels | Code, Decision: Confirmed, Delivery: Implementation pending, Feature |
| Project | Eventiva product features |
| Archived | No |
| Parent | [EVE-66](EVE-66.md) |
| Children | None recorded |
| Blocked by | [EVE-25](EVE-25.md), [EVE-40](EVE-40.md), [EVE-42](EVE-42.md), [EVE-43](EVE-43.md) |
| Blocks | [EVE-77](EVE-77.md), [EVE-78](EVE-78.md), [EVE-79](EVE-79.md), [EVE-119](EVE-119.md), [EVE-161](EVE-161.md) |
| Related to | [EVE-28](EVE-28.md), [EVE-51](EVE-51.md), [EVE-73](EVE-73.md), [EVE-236](EVE-236.md), [EVE-250](EVE-250.md), [EVE-251](EVE-251.md) |
| Duplicate of | None recorded |

## Publication omissions and authority

Enumerated visible EVE set: 259; archived: 258. Enumeration timestamp: 2026-11-17T07:42:41.684Z. EVE-10 is deliberately excluded under Jonathan's 2026-11-17 instruction because it belongs to a different repository; its tracker and GitHub records are not deleted by this tool. The identifier hash above, when shown, covers archived issues only.

Descriptions and all returned comment pages are archived as captured, except reserved generation-marker escaping and the 2026-12-01 rewrite of tracker links and names (Plane EVE-375). Acceptance criteria, prose blockers and decisions stay in their source context below; no approval is inferred from a label, status, author name or automated summary. The latest binding owner comment governs until the human timeline/decision index is updated. Missing authors are marked unavailable; no comments means a successfully enumerated empty connection. Attachment titles are kept where the capture supplied them. Attachment binaries and signed links were not archived. Linked external documents and deleted or inaccessible comments are not proven captured.

## Description

Status: Proposed (2026-11-01), part of [EVE-66](https://app.plane.so/tgtgamer/browse/EVE-41/) (F5 Directory and marketplace).

## Goal

A vendor, venue or professional tenant can create and maintain a structured listing (profile, spaces, offerings, media, service area) through actions that people and agents call the same way.

## Context

* [EVE-66](<https://app.plane.so/tgtgamer/browse/EVE-41/>) sections 4, 5 and 9 define the actions, entities and permissions; this issue builds the listing half of them.
* Storage, state machines and tenant guards come from [EVE-42](<https://app.plane.so/tgtgamer/browse/EVE-268/>); actions from [EVE-40](<https://app.plane.so/tgtgamer/browse/EVE-270/>); permissions and audit from [EVE-43](<https://app.plane.so/tgtgamer/browse/EVE-267/>); files from [EVE-25](<https://app.plane.so/tgtgamer/browse/EVE-285/>).
* Decision D5-1 (b), chosen 2026-11-08: listings are tenant-owned, and unclaimed seeded listings also exist. This issue adds the ownership (claimed, unclaimed), seededBy, seedSource and lastCheckedAt columns and the platform directory scope so F5.13 ([EVE-236](https://app.plane.so/tgtgamer/browse/EVE-175/)) can build seeding and claiming on top; Listing ids must never change on an ownership transfer.
* F1 ([EVE-73](https://app.plane.so/tgtgamer/browse/EVE-37/) section 5) points at F5 by id: Event.venue_ref is a Listing id of kind venue, and F1 Space carries an optional venue_room_ref to a VenueRoom. Keep both ids stable; never delete a referenced VenueRoom, archive it.

## Scope

1. A `directory` extension package with Drizzle tables for Listing, VenueRoom (named so it does not clash with the per-event F1 Space), Offering, ProfessionalProfile, MediaItem, ServiceArea and Category (versioned taxonomy with localised labels per [EVE-28](<https://app.plane.so/tgtgamer/browse/EVE-282/>) conventions), on Postgres and SQLite.
2. Listing status state machine: draft, pending verification, published, unpublished, suspended, archived. Only F5.3 moves a listing to published or suspended; this issue exposes the transitions as typed errors when blocked.
3. Actions: `directory.listing.create`, `.update`, `.archive`, `directory.venueRoom.upsert`, `.remove`, `directory.offering.upsert`, `.remove`, `directory.media.attach`, `.detach`, `directory.serviceArea.set`, `directory.category.manage`, with permissions listing:write and platform:taxonomy, approvals as in [EVE-66](<https://app.plane.so/tgtgamer/browse/EVE-41/>) section 4.
4. Validation in Effect Schema: alt text required on media; capacities are non-negative integers per layout; price from with ISO 4217 currency; venue-only fields rejected on other kinds; accessible-facility fields are enumerations.
5. A public projection schema (`ListingPublic`) that strips private fields (internal notes, contact settings) for use by F5.4 and F5.5.
6. Offline: listings and children sync to the publisher's devices; per-field last-writer-wins with version check; the description field is a Yjs text document embedded in the record via [EVE-51](<https://app.plane.so/tgtgamer/browse/EVE-259/>).
7. A seed taxonomy covering production disciplines (lighting, rigging, sound, staging, video and screens, power, staffing, catering, venues by type, transport, security, medical).

## Acceptance criteria

* `@effect/vitest` tests for every action: happy path, permission denied, invalid input, wrong kind fields rejected, tenant isolation (tenant B cannot update tenant A's listing).
* Each action has one audit row per call and appears in the action inventory parity check.
* Two devices edit the same listing offline (one the name, one the description) and converge after reconnect with both edits kept.
* The public projection never contains a field marked private (schema test).

## Constraints

Effect-TS v3 house rules; no zod; flag `directory-marketplace` default off; no new dependency without Jonathan approving it on this issue; ships to main per the AGENTS.md delivery exception with `node --run check` results pasted here; people docs and ai-docs updated in the same commit.

## Done signal

Merged to main with tests green, and a comment here listing the actions and tables.

## Blockers

[EVE-40](https://app.plane.so/tgtgamer/browse/EVE-270/), [EVE-42](https://app.plane.so/tgtgamer/browse/EVE-268/), [EVE-43](https://app.plane.so/tgtgamer/browse/EVE-267/), [EVE-25](https://app.plane.so/tgtgamer/browse/EVE-285/) (media), [EVE-51](https://app.plane.so/tgtgamer/browse/EVE-259/) for the shared description text (the rest can ship before it).

## Comments (1)

### Comment 139d943c-3d43-424b-8f69-b10e122d22f8

Author: GitHub. Created: 2026-11-01T13:06:53.361Z; updated: 2026-11-01T13:06:53.312Z. Parent: None. Resolved: Not recorded.

This comment thread is synced to a corresponding [GitHub issue](https://github.com/Resnovas/Eventiva/issues/842). All replies are displayed in both locations.
<!-- planning:generated:end -->

## Repository context (human-maintained)

Add implementation notes here, with source links. This section never grants owner approval.
