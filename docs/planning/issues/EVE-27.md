<!-- planning:generated:start -->
# EVE-27: Port comments, mentions and review suggestions on any resource

Plane work item: [EVE-283](https://app.plane.so/tgtgamer/browse/EVE-283/) | [Issue index](README.md) | [Maintained timeline](../timeline.md)

Snapshot: 2026-11-17; source updated: 2026-11-15T21:55:16.184Z. Generated archive record; regenerate with node tools/documentation/issue-archive.mjs, do not edit this region.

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
| Blocks | [EVE-86](EVE-86.md), [EVE-150](EVE-150.md), [EVE-167](EVE-167.md), [EVE-200](EVE-200.md) |
| Related to | [EVE-14](EVE-14.md), [EVE-15](EVE-15.md), [EVE-17](EVE-17.md), [EVE-62](EVE-62.md), [EVE-63](EVE-63.md), [EVE-65](EVE-65.md), [EVE-66](EVE-66.md), [EVE-67](EVE-67.md), [EVE-69](EVE-69.md), [EVE-71](EVE-71.md), [EVE-73](EVE-73.md), [EVE-76](EVE-76.md), [EVE-80](EVE-80.md), [EVE-108](EVE-108.md), [EVE-111](EVE-111.md), [EVE-185](EVE-185.md) |
| Duplicate of | None recorded |

## Publication omissions and authority

Enumerated visible EVE set: 259; archived: 258. Enumeration timestamp: 2026-11-17T07:42:41.684Z. EVE-10 is deliberately excluded under Jonathan's 2026-11-17 instruction because it belongs to a different repository; its tracker and GitHub records are not deleted by this tool. The identifier hash above, when shown, covers archived issues only.

Descriptions and all returned comment pages are archived as captured, except reserved generation-marker escaping and the 2026-12-01 rewrite of tracker links and names (Plane EVE-375). Acceptance criteria, prose blockers and decisions stay in their source context below; no approval is inferred from a label, status, author name or automated summary. The latest binding owner comment governs until the human timeline/decision index is updated. Missing authors are marked unavailable; no comments means a successfully enumerated empty connection. Attachment titles are kept where the capture supplied them. Attachment binaries and signed links were not archived. Linked external documents and deleted or inaccessible comments are not proven captured.

## Description

## Goal

People and agents comment on any record or document, mention others, and propose changes that a person accepts or rejects, so agent work can be reviewed before it lands.

## Upstream reference (pinned tag from [EVE-15](https://app.plane.so/tgtgamer/browse/EVE-295/))

* `review/` (11 files): reviewable-resource registration (`ReviewableResourceRegistration`), threads, mentions, attachments, notifications, suggestions, thread delete, identity of the reviewer.
* `comments-review/` (stub).

## Eventiva form

* `review` extension: modules register reviewable resources; actions `comments.add`, `comments.resolve`, `comments.delete`, `suggestions.propose`, `suggestions.accept`, `suggestions.reject`.
* Suggestions are pending actions: accepting runs the original action with its stored input under the accepter's authority, so approval and audit come for free. This is also the approval path for agent runs that need human sign-off.
* Comments sync offline with the S4 engine; anchored comments on text and canvas use the document model's stable positions.
* Mentions trigger the notifications issue.

## Acceptance

An agent proposes a change to an event; a manager accepts it and the change is applied and audited as accepted-by-manager, proposed-by-agent; a viewer without edit rights can comment but cannot accept; an anchored comment survives concurrent text edits.

## Depends on

[EVE-14](https://app.plane.so/tgtgamer/browse/EVE-296/), [EVE-17](https://app.plane.so/tgtgamer/browse/EVE-293/), notifications issue.

## Out of scope

Public comments from anonymous users.

## Comments (1)

### Comment 00af3850-a0e9-4d66-9f83-9b9deb860328

Author: GitHub. Created: 2026-10-31T21:59:05.569Z; updated: 2026-10-31T21:59:05.543Z. Parent: None. Resolved: Not recorded.

This comment thread is synced to a corresponding [GitHub issue](https://github.com/Resnovas/Eventiva/issues/794). All replies are displayed in both locations.
<!-- planning:generated:end -->

## Repository context (human-maintained)

Add implementation notes here, with source links. This section never grants owner approval.
