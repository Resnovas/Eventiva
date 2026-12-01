<!-- planning:generated:start -->
# EVE-38: Cut runner-loss failover from 36s and expose the cluster settings in config

Plane work item: [EVE-272](https://app.plane.so/tgtgamer/browse/EVE-272/) | [Issue index](README.md) | [Maintained timeline](../timeline.md)

Snapshot: 2026-11-17; source updated: 2026-11-15T21:55:42.001Z. Generated archive record; regenerate with node tools/documentation/issue-archive.mjs, do not edit this region.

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
| Blocks | [EVE-114](EVE-114.md) |
| Related to | [EVE-18](EVE-18.md), [EVE-76](EVE-76.md), [EVE-252](EVE-252.md) |
| Duplicate of | None recorded |

## Publication omissions and authority

Enumerated visible EVE set: 259; archived: 258. Enumeration timestamp: 2026-11-17T07:42:41.684Z. EVE-10 is deliberately excluded under Jonathan's 2026-11-17 instruction because it belongs to a different repository; its tracker and GitHub records are not deleted by this tool. The identifier hash above, when shown, covers archived issues only.

Descriptions and all returned comment pages are archived as captured, except reserved generation-marker escaping and the 2026-12-01 rewrite of tracker links and names (Plane EVE-375). Acceptance criteria, prose blockers and decisions stay in their source context below; no approval is inferred from a label, status, author name or automated summary. The latest binding owner comment governs until the human timeline/decision index is updated. Missing authors are marked unavailable; no comments means a successfully enumerated empty connection. Attachment titles are kept where the capture supplied them. Attachment binaries and signed links were not archived. Linked external documents and deleted or inaccessible comments are not proven captured.

## Description

## Goal

Runner loss is detected and its shards reassigned within a stated target (proposed: 10s), set through the platform's configuration schema, with sensible shard counts.

## Context

* Found in [EVE-18](https://app.plane.so/tgtgamer/browse/EVE-292/). Evidence: `/mnt/project-files/eve-18/killnorestart/`.
* SIGKILL of a runner: its shards were reassigned 36.2s later (kill 22:22:03.1, first delivery on the survivor 22:22:39.4), which is the 35s `shardLockExpiration` default. With a fast restart (20s) the killed runner reclaimed its own shards and the survivor never took them.
* SIGTERM: shards moved as soon as in-flight handlers finished or `entityTerminationTimeout` (15s) passed.
* `SHARDS_PER_GROUP` defaults to 2 in compose, `local-colocated-cluster-stack.ts` and FPK: at most two runners can ever hold shards. The library default is 300.
* `ShardingConfig` reads constant-case env vars (`HOST`, `PORT`, ...). `packages/databases/pg/src/pg-client-layer.ts` falls back to `PORT` and `HOST` for Postgres, so a runner without `PGPORT` tries to reach Postgres on its own cluster port (seen in [EVE-18](https://app.plane.so/tgtgamer/browse/EVE-292/): ECONNREFUSED 127.0.0.1:34431).

## Work

1. Add a `cluster` section to the platform configuration schema (Effect `Config`, not ad hoc `process.env`): `shardsPerGroup` (default 300), `shardLockRefreshInterval` (default 3s), `shardLockExpiration` (default 10s), `entityTerminationTimeout` (default 15s), `runnerHealthCheckInterval`. Feed it into `NodeClusterSocket.layer({ shardingConfig })`.
2. Remove the `PORT` and `HOST` fallbacks from `pgClientConfigFromEnv`; Postgres reads `DB_*` only, matching `postgresClusterSqlLayer`.
3. Fix `makeClusterSqlRunnerLayer` and `makeClusterSqlClientLayer` in `packages/core/src/cluster/sql-socket-layers.ts`: their types claim to output `SqlClient` but they use `Layer.provide`, so callers fail at runtime with `Service not found: @effect/sql/SqlClient`. Use `Layer.provideMerge` and drop the casts.
4. Re-run the [EVE-18](https://app.plane.so/tgtgamer/browse/EVE-292/) `killnorestart` scenario and record the new failover time.

## Acceptance

Failover at or under the configured `shardLockExpiration` plus 3s, measured with the [EVE-18](https://app.plane.so/tgtgamer/browse/EVE-292/) harness; docs list every option with its default.

## Done signal

Comment with before and after timings.

## Comments (1)

### Comment 448e8772-2c90-4189-85f8-df46d15ddba3

Author: GitHub. Created: 2026-10-31T22:29:53.995Z; updated: 2026-10-31T22:29:53.965Z. Parent: None. Resolved: Not recorded.

This comment thread is synced to a corresponding [GitHub issue](https://github.com/Resnovas/Eventiva/issues/805). All replies are displayed in both locations.
<!-- planning:generated:end -->

## Repository context (human-maintained)

Add implementation notes here, with source links. This section never grants owner approval.
