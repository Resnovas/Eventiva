<!-- planning:generated:start -->
# EVE-78: F5.3 Build business verification, publishing and content moderation

Plane work item: [EVE-185](https://app.plane.so/tgtgamer/browse/EVE-185/) | [Issue index](README.md) | [Maintained timeline](../timeline.md)

Snapshot: 2026-11-17; source updated: 2026-11-15T22:28:26.220Z. Generated archive record; regenerate with node tools/documentation/issue-archive.mjs, do not edit this region.

| Field | Value |
| --- | --- |
| Status | Backlog (backlog) |
| Priority | 0: No priority |
| Labels | Code, Decision: Confirmed, Delivery: Implementation pending, Feature |
| Project | Eventiva product features |
| Archived | No |
| Parent | [EVE-66](EVE-66.md) |
| Children | None recorded |
| Blocked by | [EVE-24](EVE-24.md), [EVE-43](EVE-43.md), [EVE-75](EVE-75.md) |
| Blocks | [EVE-113](EVE-113.md), [EVE-163](EVE-163.md), [EVE-236](EVE-236.md) |
| Related to | [EVE-13](EVE-13.md) |
| Duplicate of | None recorded |

## Publication omissions and authority

Enumerated visible EVE set: 259; archived: 258. Enumeration timestamp: 2026-11-17T07:42:41.684Z. EVE-10 is deliberately excluded under Jonathan's 2026-11-17 instruction because it belongs to a different repository; its tracker and GitHub records are not deleted by this tool. The identifier hash above, when shown, covers archived issues only.

Descriptions and all returned comment pages are archived as captured, except reserved generation-marker escaping and the 2026-12-01 rewrite of tracker links and names (Plane EVE-375). Acceptance criteria, prose blockers and decisions stay in their source context below; no approval is inferred from a label, status, author name or automated summary. The latest binding owner comment governs until the human timeline/decision index is updated. Missing authors are marked unavailable; no comments means a successfully enumerated empty connection. Attachment titles are kept where the capture supplied them. Attachment binaries and signed links were not archived. Linked external documents and deleted or inaccessible comments are not proven captured.

## Description

Status: Proposed (2026-11-01), part of [EVE-66](https://app.plane.so/tgtgamer/browse/EVE-41/) (F5 Directory and marketplace).

## Goal

Only verified traders publish to the directory, anyone can report unlawful or misleading content, and every moderation decision is recorded with a statement of reasons.

## Context

* [EVE-66](https://app.plane.so/tgtgamer/browse/EVE-41/) section 11: trader traceability and notice and action (EU DSA, UK Online Safety Act where applicable), DMCC fake review rules.
* Verification is manual in v1 behind a `TraderVerifier` port so a registry lookup service can be added later without domain changes ([EVE-13](https://app.plane.so/tgtgamer/browse/EVE-46/) no vendor coupling).
* Professionals are individuals: publishing their profile needs explicit consent (UK GDPR).

## Scope

1. VerificationCase entity and actions `directory.verification.request` (trader name, registered address, registration number, VAT number optional, contact, evidence files) and `directory.verification.decide` (platform:moderate).
2. `directory.listing.publish` and `.unpublish`: publish requires an approved verification for the tenant and, for professionals, a recorded consent; approval policy confirm.
3. ModerationCase entity and actions `directory.content.report` (signed-in, or anonymous through a `HumanCheck` port) and `directory.moderation.decide` with outcomes keep, edit request, remove, suspend listing, plus a mandatory statement of reasons sent to the affected tenant.
4. An appeal: the affected tenant can contest once; a second moderator decides.
5. Moderation queue screen (platform role) with projection and bound controls.
6. Notifications through [EVE-24](https://app.plane.so/tgtgamer/browse/EVE-286/) to the reporter and the affected tenant.
7. A platform role `moderator` in [EVE-43](https://app.plane.so/tgtgamer/browse/EVE-267/) that can read reported content only, never other private threads.

## Acceptance criteria

* A listing without approved verification cannot be published (typed error), and the agent gets the same error.
* A report creates a case, a decision sends the statement of reasons, and an appeal is decided by a different moderator (test enforces this).
* A moderator cannot read an unreported enquiry thread (negative test).
* Audit rows for every decision.

## Constraints

Effect-TS v3; manual verification only, no verification vendor without Jonathan approving it here; whitelabel copy; flag `directory-marketplace`; ships to main with `node --run check` results pasted here.

## Done signal

Merged with the tests green and the moderation policy text (people docs) committed.

## Blockers

F5.1, [EVE-43](https://app.plane.so/tgtgamer/browse/EVE-267/) (roles and approvals), [EVE-24](https://app.plane.so/tgtgamer/browse/EVE-286/) (notifications; in-app only until it lands).

## Comments (1)

### Comment de464248-94d2-45d4-b16f-d540eae56d2d

Author: GitHub. Created: 2026-11-01T13:06:56.872Z; updated: 2026-11-01T13:06:56.833Z. Parent: None. Resolved: Not recorded.

This comment thread is synced to a corresponding [GitHub issue](https://github.com/Resnovas/Eventiva/issues/845). All replies are displayed in both locations.
<!-- planning:generated:end -->

## Repository context (human-maintained)

Add implementation notes here, with source links. This section never grants owner approval.
