<!-- planning:generated:start -->
# EVE-57: Telemetry F1: Spike Effect OTLP export of traces and metrics from Expo on Hermes

Plane work item: [EVE-258](https://app.plane.so/tgtgamer/browse/EVE-258/) | [Issue index](README.md) | [Maintained timeline](../timeline.md)

Snapshot: 2026-11-17; source updated: 2026-11-15T22:28:52.105Z. Generated archive record; regenerate with node tools/documentation/issue-archive.mjs, do not edit this region.

| Field | Value |
| --- | --- |
| Status | Backlog (backlog) |
| Priority | 0: No priority |
| Labels | Decision: Confirmed, Delivery: Implementation pending |
| Project | Eventiva platform foundations |
| Archived | No |
| Parent | [EVE-13](EVE-13.md) |
| Children | None recorded |
| Blocked by | None recorded |
| Blocks | None recorded |
| Related to | [EVE-19](EVE-19.md), [EVE-244](EVE-244.md) |
| Duplicate of | None recorded |

## Publication omissions and authority

Enumerated visible EVE set: 259; archived: 258. Enumeration timestamp: 2026-11-17T07:42:41.684Z. EVE-10 is deliberately excluded under Jonathan's 2026-11-17 instruction because it belongs to a different repository; its tracker and GitHub records are not deleted by this tool. The identifier hash above, when shown, covers archived issues only.

Descriptions and all returned comment pages are archived as captured, except reserved generation-marker escaping and the 2026-12-01 rewrite of tracker links and names (Plane EVE-375). Acceptance criteria, prose blockers and decisions stay in their source context below; no approval is inferred from a label, status, author name or automated summary. The latest binding owner comment governs until the human timeline/decision index is updated. Missing authors are marked unavailable; no comments means a successfully enumerated empty connection. Attachment titles are kept where the capture supplied them. Attachment binaries and signed links were not archived. Linked external documents and deleted or inaccessible comments are not proven captured.

## Description

## Goal

Prove that `@effect/opentelemetry` `Otlp.layer` can export traces and metrics from the Expo / React Native app on Hermes, because PostHog's React Native SDK has no tracing or metrics API ([EVE-19](https://app.plane.so/tgtgamer/browse/EVE-291/) matrix).

## Context

* Decided contract: [EVE-19](https://app.plane.so/tgtgamer/browse/EVE-291/) comment "S6 findings" (accepted by Jonathan 2026-10-31): traces, logs and metrics are vendor-neutral by OTLP config; no collector.
* `Otlp.layer({ baseUrl, headers, resource })` appends `/v1/traces`, `/v1/metrics`, `/v1/logs` to `baseUrl` and runs on Effect `HttpClient` (`@effect/opentelemetry@0.61.0`, `dist/esm/Otlp.js`). PostHog base URL: `https://<region>.i.posthog.com/i`.
* House rules: Effect-TS, `@effect/vitest`, spikes on `spike/*` branches only (Eventiva AGENTS.md house:local).

## Work

1. On a `spike/eve-telemetry-hermes` branch, create a minimal Expo app (or use the existing app if one exists by then) that provides `Otlp.layer` with `FetchHttpClient.layer`.
2. Emit one `Effect.withSpan` span with a child span and one `Metric.counter` and one `Metric.histogram`.
3. Point `baseUrl` at a local OTLP receiver (an OTel Collector in Docker with the `debug` exporter, or any OTLP HTTP sink), not PostHog. No PostHog project is authorised for this spike.
4. Run on iOS simulator and Android emulator in a Hermes release build. Try JSON and protobuf serialisation (`layerJson`, `layerProtobuf`).
5. Test: app backgrounded mid-batch, airplane mode then reconnect, app killed with a pending batch. Record what is lost.
6. Record bundle size added by the exporter.

## Acceptance

* A comment on this issue with: works / does not work per platform and serialisation, payload received at the sink (pasted), the loss behaviour from step 5, the bundle size delta.
* If it does not work: the fallback is native metrics sent as PostHog events behind the same Effect `Metric` API, and native spans dropped or sent from the server only. State which and why.

## Out of scope

PostHog provisioning, code on main, offline queue design (only measure behaviour).

## Done signal

Comment with results and one recommendation: use Effect OTLP on native, or use the fallback.

## Comments (1)

### Comment 2bd5d8c6-dd2c-425f-bddc-66963092d38b

Author: GitHub. Created: 2026-10-31T22:45:44.718Z; updated: 2026-10-31T22:45:44.692Z. Parent: None. Resolved: Not recorded.

This comment thread is synced to a corresponding [GitHub issue](https://github.com/Resnovas/Eventiva/issues/824). All replies are displayed in both locations.
<!-- planning:generated:end -->

## Repository context (human-maintained)

Add implementation notes here, with source links. This section never grants owner approval.
