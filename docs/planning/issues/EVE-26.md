<!-- planning:generated:start -->
# EVE-26: Port search and embeddings across every resource

Plane work item: [EVE-284](https://app.plane.so/tgtgamer/browse/EVE-284/) | [Issue index](README.md) | [Maintained timeline](../timeline.md)

Snapshot: 2026-11-17; source updated: 2026-11-15T21:55:13.246Z. Generated archive record; regenerate with node tools/documentation/issue-archive.mjs, do not edit this region.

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
| Blocks | [EVE-79](EVE-79.md), [EVE-202](EVE-202.md) |
| Related to | [EVE-14](EVE-14.md), [EVE-15](EVE-15.md), [EVE-17](EVE-17.md), [EVE-20](EVE-20.md), [EVE-62](EVE-62.md), [EVE-63](EVE-63.md), [EVE-64](EVE-64.md), [EVE-65](EVE-65.md), [EVE-66](EVE-66.md), [EVE-69](EVE-69.md), [EVE-76](EVE-76.md), [EVE-80](EVE-80.md), [EVE-102](EVE-102.md), [EVE-107](EVE-107.md), [EVE-108](EVE-108.md), [EVE-111](EVE-111.md) |
| Duplicate of | None recorded |

## Publication omissions and authority

Enumerated visible EVE set: 259; archived: 258. Enumeration timestamp: 2026-11-17T07:42:41.684Z. EVE-10 is deliberately excluded under Jonathan's 2026-11-17 instruction because it belongs to a different repository; its tracker and GitHub records are not deleted by this tool. The identifier hash above, when shown, covers archived issues only.

Descriptions and all returned comment pages are archived as captured, except reserved generation-marker escaping and the 2026-12-01 rewrite of tracker links and names (Plane EVE-375). Acceptance criteria, prose blockers and decisions stay in their source context below; no approval is inferred from a label, status, author name or automated summary. The latest binding owner comment governs until the human timeline/decision index is updated. Missing authors are marked unavailable; no comments means a successfully enumerated empty connection. Attachment titles are kept where the capture supplied them. Attachment binaries and signed links were not archived. Linked external documents and deleted or inaccessible comments are not proven captured.

## Description

## Goal

Users and agents search everything they are allowed to see (events, people, stock, files, comments) by keyword and by meaning, with results filtered by permission.

## Upstream reference (pinned tag from [EVE-15](https://app.plane.so/tgtgamer/browse/EVE-295/))

* `search/` (7 files): index registry, indexer, tokenizer, query parser, vector tables per namespace and embedding size.
* `embeddings/index.ts`: picks the embedding provider family per organisation and handles unreadable credentials.
* `embedding` package and `search-utils/`.

## Eventiva form

* `search` extension: modules register searchable resources with a Schema-described projection; actions `search.query` (keyword plus semantic, filters, pagination) and `search.reindex` (admin).
* Postgres full-text plus `pgvector` on the server; on device, SQLite FTS5 for offline keyword search over synced data. Semantic search is online-only and says so offline.
* Embedding provider is a neutral service; provider Layers via AI SDK; organisation chooses; no silent fallback to Eventiva-paid embeddings ([EVE-13](https://app.plane.so/tgtgamer/browse/EVE-46/) subscriptions rules).
* Permission filtering happens in the query, never after fetching.

## Acceptance

A user and an agent get identical results for the same query; a record the user cannot read never appears, including in counts; offline keyword search works on mobile; reindex after a schema change completes without downtime.

## Depends on

[EVE-14](https://app.plane.so/tgtgamer/browse/EVE-296/), [EVE-17](https://app.plane.so/tgtgamer/browse/EVE-293/), [EVE-20](https://app.plane.so/tgtgamer/browse/EVE-290/) (provider rules).

## Out of scope

External web search.

## Comments (1)

### Comment b21eb388-c1a5-4a21-9487-e0733d784a67

Author: GitHub. Created: 2026-10-31T21:59:04.089Z; updated: 2026-10-31T21:59:04.060Z. Parent: None. Resolved: Not recorded.

This comment thread is synced to a corresponding [GitHub issue](https://github.com/Resnovas/Eventiva/issues/793). All replies are displayed in both locations.
<!-- planning:generated:end -->

## Repository context (human-maintained)

Add implementation notes here, with source links. This section never grants owner approval.
