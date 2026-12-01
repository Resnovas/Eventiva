<!-- planning:generated:start -->
# EVE-44: P1.5 Build telemetry: OpenTelemetry spans on every call and a vendor-neutral tracking port

Plane work item: [EVE-266](https://app.plane.so/tgtgamer/browse/EVE-266/) | [Issue index](README.md) | [Maintained timeline](../timeline.md)

Snapshot: 2026-11-17; source updated: 2026-11-17T06:00:55.872Z. Generated archive record; regenerate with node tools/documentation/issue-archive.mjs, do not edit this region.

| Field | Value |
| --- | --- |
| Status | In Progress (started) |
| Priority | 0: No priority |
| Labels | Code, Decision: Outstanding, Delivery: Implementation pending |
| Project | Eventiva platform foundations |
| Archived | No |
| Parent | [EVE-13](EVE-13.md) |
| Children | None recorded |
| Blocked by | [EVE-19](EVE-19.md), [EVE-21](EVE-21.md) |
| Blocks | [EVE-74](EVE-74.md), [EVE-87](EVE-87.md), [EVE-116](EVE-116.md), [EVE-164](EVE-164.md), [EVE-181](EVE-181.md), [EVE-205](EVE-205.md), [EVE-221](EVE-221.md), [EVE-228](EVE-228.md), [EVE-230](EVE-230.md), [EVE-231](EVE-231.md), [EVE-260](EVE-260.md), [EVE-261](EVE-261.md) |
| Related to | [EVE-50](EVE-50.md), [EVE-61](EVE-61.md), [EVE-62](EVE-62.md), [EVE-63](EVE-63.md), [EVE-65](EVE-65.md), [EVE-66](EVE-66.md), [EVE-67](EVE-67.md), [EVE-69](EVE-69.md), [EVE-71](EVE-71.md), [EVE-73](EVE-73.md), [EVE-76](EVE-76.md), [EVE-80](EVE-80.md), [EVE-107](EVE-107.md), [EVE-108](EVE-108.md), [EVE-111](EVE-111.md), [EVE-262](EVE-262.md), [EVE-263](EVE-263.md) |
| Duplicate of | None recorded |

## Publication omissions and authority

Enumerated visible EVE set: 259; archived: 258. Enumeration timestamp: 2026-11-17T07:42:41.684Z. EVE-10 is deliberately excluded under Jonathan's 2026-11-17 instruction because it belongs to a different repository; its tracker and GitHub records are not deleted by this tool. The identifier hash above, when shown, covers archived issues only.

Descriptions and all returned comment pages are archived as captured, except reserved generation-marker escaping and the 2026-12-01 rewrite of tracker links and names (Plane EVE-375). Acceptance criteria, prose blockers and decisions stay in their source context below; no approval is inferred from a label, status, author name or automated summary. The latest binding owner comment governs until the human timeline/decision index is updated. Missing authors are marked unavailable; no comments means a successfully enumerated empty connection. Attachment titles are kept where the capture supplied them. Attachment binaries and signed links were not archived. Linked external documents and deleted or inaccessible comments are not proven captured.

## Description

## Goal

Every action, agent turn and protocol call is traced through OpenTelemetry, and product analytics, errors and flags go through a port with PostHog as the default adapter.

## Context

* Phase-1 step 5 of the S2 capability map. Upstream reference at 6b5cf68: `observability/`, `tracking/` (includes `posthog-exception.ts`), `packages/otel` (replace with `@effect/opentelemetry`).
* [EVE-21](https://app.plane.so/tgtgamer/browse/EVE-289/) removes Sentry; [EVE-19](https://app.plane.so/tgtgamer/browse/EVE-291/) (S6) maps what PostHog supports per platform. D4: vendor-neutral, easy to switch.

## Scope

1. `@effect/opentelemetry` layer with OTLP export configured by `Config`; no vendor SDK in core.
2. Automatic spans for action calls (name, principal kind, outcome, duration), agent turns, model calls (tokens, model, provider) and protocol requests; secret fields never in attributes.
3. A tracking port (events, identify, exceptions, feature flags) with a PostHog adapter in an integration module and a no-op default.
4. Failure context for agent runs (upstream `observability/` failure context) attached to the span.

## Acceptance criteria

* An in-memory exporter test asserts the span tree for one action called by the agent: turn, model call, tool call, action.
* Swapping the tracking adapter to no-op changes no other code (test).
* No Sentry, LaunchDarkly or Amplitude import anywhere (lint).

## Constraints

Effect-TS v3; PostHog provisioning or production changes need Jonathan's go-ahead; no new dependency without approval here; ship to main with check results.

## Done signal

Merged with the span-tree test green.

## Owner continuity addendum — 2026-11-15 (binding implementation requirements)

This is part of the coordinated Eventiva modular-extension platform gate, not a completion claim. Original context: `Examples/preamp` historical extension/HookRegistry/onLoad/Effect.logInfo/structured annotations/Eventiva ASCII word-art; inspect exact archived source before implementing or copying artwork. Preserve original banner bytes/layout where compatible, do not fabricate an equivalent. User-approved directions: strict central typed database API for features; centrally approved declaration migrations; hybrid safe hot changes with controlled restarts; observational and additive hook events only (never mutation, veto, override, synchronous critical-path blockers); additional approval/security boundaries for accounting, payment, emergency and vault-protected operations. No module registration grants decryption rights. Existing security taxonomy Baseline/Sensitive/Restricted-Regulated/Vault-Zero-Knowledge and assurance A1-A5 take precedence; no competing independently granted hook trust taxonomy. Protected notifications only via explicitly authorized, minimized, audited boundary service, not arbitrary plugin callbacks inside protected execution.

Cross-cutting acceptance: install sample extension with manifest + lifecycle registration, receive platform.ready, print *exact archived Eventiva word art* through central structured console logging, emit OTel correlated spans/logs, observe execution and step events, provide an allowed declarative UI extension, and uninstall cleanly, all with NO modifications to host/core or original feature module. Verify hot enable/disable and replacement without listeners/leaks/duplicates; in-flight execution pinned to correct version, emergency operation never delayed; first-party/third-party boundary negative tests. Console and time/date-rotated file exporters, pluggable adapters, output routing and sanitation need explicit tests; UI extension telemetry must correlate actions, screen projections, hook delivery and errors under viewer permissions. Synchronous collection MUST NOT run arbitrary plugin code inside committed transactions; reliable notifications use outbox after commit, idempotent delivery and backpressure. Test authorization, field minimization, revocation, metadata leaks, tenant isolation, offline behavior, failure/retry/cancellation, shutdown/drain, upgrade recovery, exact-version compatibility, and PostgreSQL/SQLite gaps honestly. No unapproved dependencies, provisioning, payment activation, production migrations or settings changes. Code review, full checks, evidence and owner approval required before main integration. Details and gaps must remain self-contained in these tracker briefs even if Amp chat context disappears.

### Required observability/logging service expansion

Provide a single vendor-neutral Effect-native telemetry and logging service for platform and extensions: structured log levels, attributes, trace/span/execution/step/module/tenant correlation, console sink, date-rotated file sink for appropriate server/node targets, configurable bounded redaction/sampling/backpressure/retention, pluggable OTLP/PostHog etc adapters and safe no-op test target. File sink is target-dependent; mobile/web require supported alternatives, not file-system promises. Hook registration/delivery/failure, module transitions, UI extension lifecycle, action calls and per-step execution must emit telemetry without logging secrets or vault/regulated payloads. Pre-Amp Eventiva ASCII word-art startup sample must invoke central Effect.logInfo/structured logger via a platform.ready extension; verify exact archived banner, once-per-generation emission and sanitized output. Tests: exporter swap with no feature edits, trace tree across UI -> authorized action -> execution -> step -> hook event -> async side effect, console/file fixture, rotation boundary, exporter outages never break emergencies or payment transactions, sensitive payload non-disclosure. Existing policy requiring separate approval for new dependencies/providers remains.

## Modular-platform observability acceptance (2026-11-15)

Canonical spec [https://ampcode.com/artifacts/eventiva-modular-platform-b115f8c7-0edb-4b1b-9219-abf845e2f85c](<https://ampcode.com/artifacts/eventiva-modular-platform-b115f8c7-0edb-4b1b-9219-abf845e2f85c>). Preserve existing telemetry/tracking scope. Add core-controlled Effect spans/loggers/metrics around bootstrap, all module lifecycle transitions, dependency/provider decisions, resource transactions, durable hooks, workflow lease/update/recovery and failures. Features use central ports only: no feature logger factory/exporter, ad hoc console/file IO or telemetry bypass. Correlation crosses runner/workflow/hook boundaries; metric labels are bounded, payloads/principal PII/keys excluded.

Required local behavior: bootstrap logger installed before Config/layer acquisition; readable multiline console records; structured date-rotated bounded files (UTC rotation and explicit retention/size/shutdown policy); test exporter proves correlated spans/logs. Invalid Config/failed activation must still produce safe diagnosable bootstrap output. Optional product telemetry opt-out/no-op/exporter outage never suppresses separate mandatory tamper-evident security audit, A1 transactional evidence or fail-closed sensitive operations. No production OTLP/PostHog ingestion or provisioning without approval, no assumption every OTel signal is supported by each vendor/target.

Add tests for clock rollover, bounded buffers/outage, flush/interruption, no duplicate instrumentation after update, secret canary redaction, audit-vs-telemetry toggle and action->resource->observer correlation; inspect console/file output. Proposed portable constants remain contracts/telemetry.ts, orchestration runtime/telemetry.ts, node sinks integrations/telemetry.server and server/bootstrap composition, subject to coordinator path reservation/new dependency approval. The original lint vendor restriction remains; any later optional exporter needs explicit issue/owner reconciliation. [EVE-261](https://app.plane.so/tgtgamer/browse/EVE-245/) owns full integrated proof. AI-authored planning addition, not delivery evidence.

## Authorized isolated telemetry lane

Owner approved bounded continuation, no shared integration/push. OpenAI GPT-6.1 Sol lane: [https://ampcode.com/threads/T-01a1e12c-591d-7547-b19c-e44d0f38fb46](<https://ampcode.com/threads/T-01a1e12c-591d-7547-b19c-e44d0f38fb46>) . Exclusive NEW paths: packages/runtime/src/telemetry.ts; packages/integrations/telemetry.server/src/logger.ts; tests/telemetry/{vitest.config.mts,tsconfig.json,src/telemetry.spec.ts}; docs/telemetry.md; ai-docs/src/17_telemetry/index.md. Optional contracts/observability.ts only if existing Effect built-in Logger/Tracer/Metric types cannot own the needed portable port. Existing contracts/telemetry.ts, app bootstrap, manifests/exports/generated files remain held. No new package/version/OTel provider/ingestion; local console/date-file/test-sink proof only until separately integrated. Inspect exact historical banner/startup sources; do not implement word-art yet. Append commands/failures/gaps to single [EVE-261](https://app.plane.so/tgtgamer/browse/EVE-245/) packet.

## Escalation

Stop the blocked portion and report the exact missing contract, approved dependency/component, security evidence, provider approval or path conflict on this issue and in [EVE-261](https://app.plane.so/tgtgamer/browse/EVE-245/) review packet. Continue safe nonblocked isolated work. Do not guess a version/crypto provider, broaden scope, weaken security/tests or edit shared integration to make a check pass. Main push/merge and shared integration remain held for owner approval.

## Central telemetry lane evidence - 2026-11-15

AI-authored by Amp / OpenAI GPT-6.1 Sol. Bounded local implementation verified in [https://ampcode.com/threads/T-01a1e12c-591d-7547-b19c-e44d0f38fb46](<https://ampcode.com/threads/T-01a1e12c-591d-7547-b19c-e44d0f38fb46>); eight reserved new files are uncommitted over 58f05d5d8eee26f1987cb733ecb27abf84482fb1. No push, integration, package manifest/export/root changes, dependency addition or production action. Exact APIs, commands, observed failures, fixture links and [EVE-263](https://app.plane.so/tgtgamer/browse/EVE-244/) lines are in the Central telemetry lane section of the single packet: [https://ampcode.com/artifacts/eve-261-integration-review-packet-79ccdbb8-374a-4c4f-bd42-6e43e14b975c](<https://ampcode.com/artifacts/eve-261-integration-review-packet-79ccdbb8-374a-4c4f-bd42-6e43e14b975c>) . This is not full [EVE-44](https://app.plane.so/tgtgamer/browse/EVE-266/) completion.

Contracts/observability owns version-1 TelemetryRecord Schema/type, TelemetrySink Context.Tag and safe TelemetrySinkFailure. Runtime owns TelemetryPolicy, telemetryConfig, TelemetryHealth, TelemetryControl, telemetryLayer and bootstrapTelemetryLayer. Node adapter owns ServerLoggerOptions, serverLoggerConfig, formatConsoleRecord, consoleLoggerLayer and serverLoggerLayer. Dependency closure is runtime -> contracts <- integration (3 local files / 2 edges), never integration -> runtime. Neutral async sink is a composition/exporter port because Effect Logger callbacks are synchronous; features retain Effect.log/withSpan. Existing contracts/telemetry.ts remains untouched.

Verified: typed redacted Config, Config-free bootstrap outside main acquisition, correlated structured logs/spans, trusted multiline catalog preserving archived banner bytes, four profiles and finite allowlists, bounded nonblocking FIFO/single writer/deadlines/flush/shutdown, UTC date/size/count/age file rotation, private modes/exclusive ownership, injected sink and console fallback on disk outage. Optional telemetry is separate from mandatory fail-closed audit; the audit test is only an independent test service, not tamper-evident audit.

Executed: pnpm exec tsc -p tests/telemetry/tsconfig.json --pretty false (exit 0); scoped ESLint after real local Nx graph generation (exit 0); Prettier on all 8 owned files (pass); pnpm exec vitest run --config tests/telemetry/vitest.config.mts (20 passed). Coverage with the three production source includes and all four 90% thresholds: statements 97.10%, branches 95.23%, functions 95.45%, lines 97.92%; 20 passed. Strict declaration emission with --rootDir . passed. Permanent compiler fixture verifies exact environments/errors/exporter assignability, resolves alias/type-only/reexport/import-type cycles, and emits/AST-checks all three production declarations in memory with no any/unknown/casts/suppressions. Exact constructor annotation prevents Data.TaggedError factory generic any from leaking into public declarations without a cast. JSON file tests use Schema.parseJson, not untyped JSON.parse.

Inspected console/file fixture produced 5 records with redaction PASS / correlation PASS / exactHistoricalBytes PASS. Archived rendered Eventiva SHA-256 2f7a9edae1a136a81eafc4c71603ba8c9b686c77a7150757e52832e0df3e6c25; byResnovas 8ef1147ec2cd1ea1ff9816badfa8e788ca70a081b37166a4b54640e21fef1539. Reference text was read, archived architecture was not imported/executed. This is not actual ready, banner-extension implementation or crash exactly-once proof.

Failures/corrections: nested duplicate logger/tracer export fixed and regression-tested; acquisition-inherited uninterruptibility fixed for bounded drain; initial declaration CLI rootDir errors fixed explicitly; forbidden relative cross-project test import fixed using reserved test-local aliases; compiler/declaration audit exceeded default 5s only under coverage and now has its own 15s limit with assertions unchanged. node --run check still exits 1 at held LLMS.md regeneration; pins/surfaces/113 licence checks before it pass, later guards/combined verify not claimed. Generated LLMS/Graphify remain untouched as authorized.

BLOCKED before [EVE-263](https://app.plane.so/tgtgamer/browse/EVE-244/)/shared integration: explicit owner review of unavoidable PRIVATE Effect Logger/Tracer opacity. runtime/telemetry.ts:217-249 narrows Logger.Options unknown message/annotations and checks only Cause emptiness; :94/:254-302 discard vendor RuntimeFiber<any,any>, raw attributes/events/links/Exit contents and end the underlying span with Exit.void. Installed Effect Logger.d.ts:54-62 and Tracer.d.ts:24/37/72/97/101-103 are exact vendor sources. No authored explicit any/unknown, unsafe casts, erased public fields or suppression; emitted lane declarations are concrete. This containment is a review request, not an approved exception. Coordinator must prove actual exported package/source/declaration cycle/type CI and combined builds, wire app bootstrap and regenerate docs/graph only in its authorized window. Graphify Cloud/gateway memory unavailable; local graph/source plus direct connected Context7/tracker used.

Production OTLP/PostHog/metrics/provider selection, durable propagation, cryptographic mandatory audit, native alternatives, platform readiness and word-art remain held/unproved. Keep [EVE-44](https://app.plane.so/tgtgamer/browse/EVE-266/) In Progress; no isolated-green result clears [EVE-261](https://app.plane.so/tgtgamer/browse/EVE-245/)/[EVE-263](https://app.plane.so/tgtgamer/browse/EVE-244/) or authorizes integration/push.

## Diagnostic telemetry recovery checkpoint - 2026-11-16

AI-authored by Amp / OpenAI GPT-6.1 Sol under the owner's later recovery authorization, coordinated in [https://ampcode.com/threads/T-44ad5ce1-85ad-4006-81a8-99d781a8074f](<https://ampcode.com/threads/T-44ad5ce1-85ad-4006-81a8-99d781a8074f>) . Signed local checkpoint [f71b9d8](<amp-changes:commit/f71b9d8a6f2b5ed0bd2ddcdf83a688464b1cf530>), parent58f05d5. Eight paths only: contracts/src/observability.ts; runtime/src/telemetry.ts; integrations/telemetry.server/src/logger.ts; apps/server/src/main.ts; tests/telemetry/src/{telemetry,server}.spec.ts; docs/telemetry.md; ai-docs/src/17_telemetry/index.md (packages/ prefix on the first three). Author/committer/sign-off Jonathan [11413796+TGTGamer@users.noreply.github.com](<mailto:11413796+TGTGamer@users.noreply.github.com>); model credit retained. Good ED25519 signature SHA256:9xIVrQMyY/M/nHJP46kRUQnvGiFAdruy9G372eBY58Q verified. No push or shared integration here; coordinator owns both telemetry test configs, exports/manifests/Nx/LLMS/Graphify.

Main now acquires Config-free bootstrap outside main telemetry/FlagsLive/MainLive/Config, supervises the main scope in a child and uses Fiber.await/flatten rather than importing closed logger FiberRefs. Static diagnostic catalog and safe outer bootstrap.failure mapping replace free-text profile/action arrays and raw Cause reporting; runMain reporting/pretty logger off. Existing optional [telemetryFile.directory](<http://telemetryFile.directory>) chooses bounded files; absence selects console without provisioning. Existing parity/registration and FailClosed remain, no action execution, fake ready or banner. Ambient tracer receives empty Context and identifier-only external parent, never original rich context/parent, links/events or Exit payloads.

Executed: 28 tests /2 files PASS (20 original + tracer privacy regression +7 composed-server/real Audit); strict tsc INCLUDING main and declaration emission PASS. Coverage three telemetry source files:97.12% statements,95.23% branches,95.52% functions,97.94% lines, all90% thresholds passed. Main process tests verify console/file startup, exact correlated records, drain and lock release, safe Config/file failure exit1/empty stderr, opt-out-independent bootstrap and production AuditUnavailable denial. Historical fixture still5 records with redaction/correlation/exactHistoricalBytes PASS; archived architecture not imported. Compiler-resolved main closure29 files/65 edges/no cycles; telemetry3-file2-edge A->C<-B unchanged.394 bindings/zero inferred any; one private vendor attribute unknown at runtime/telemetry.ts:267. Main exactly Effect<void,TelemetrySinkFailure,never>.

Commands, exact outputs/failures and public names are in Central telemetry lane recovery subsection of [https://ampcode.com/artifacts/eve-261-integration-review-packet-79ccdbb8-374a-4c4f-bd42-6e43e14b975c](<https://ampcode.com/artifacts/eve-261-integration-review-packet-79ccdbb8-374a-4c4f-bd42-6e43e14b975c>) . Scratch command: TELEMETRY_TEST_SOURCE_LOADER=.amp/in/orb-backup/telemetry-source-aliases.mjs pnpm exec vitest run --config .amp/in/orb-backup/telemetry-remediation-vitest.config.mts, with documented coverage flags. Strict tsc uses .amp/in/orb-backup/telemetry-remediation-tsconfig.json. Production+original unit lint PASS; full focused lint remains exactly one Nx error at tests/telemetry/src/server.spec.ts:24:1 (project tags missing), coordinator-owned. Root check fails held LLMS after toolchain/surfaces/114 licensed files pass. No suppressions or shared metadata workaround. Six initial real-main cases all failed on baseline; naive wrapper then lost2 fallback cases, fixed by child/await. Other compile/ELS corrections are recorded, not hidden.

Transfer uploaded to coordinator .amp/in/orb-backup/telemetry-remediation-f71b9d8.tar.gz,83273 bytes, SHA256 ad1e21e665ec8eb5cefcf379ef954b59ff25f95a92e1f900c6bba74cb5332fbc. Contains eight-file source, evidence/unchanged held configs and verified incremental git bundle SHA256 99695646768adef11ecc76eb50989a230dcbdb6c79e54b3c6b2fec6062a010b3. Original recovery archive preserved unchanged. Do not overwrite coordinator configs with evidence copies.

UNAPPROVED [EVE-263](https://app.plane.so/tgtgamer/browse/EVE-244/) private vendor review: runtime/telemetry.ts:217-251 Logger.Options opaque message/Cause/annotations (Effect Logger.d.ts:54-62); :94 Tracer.context ignored RuntimeFiber<any,any> (Tracer.d.ts:24); :254-311 attribute/Exit callbacks (Tracer.d.ts:37/72/97/101-103), direct inferred unknown :267. Required built-in signatures are privately narrowed/ignored, not exported or cast away. Owner must explicitly review; no exception inferred. Combined package/export/Nx/declaration/type-cycle gates must run without scratch aliases after coordinator wiring. No full OTel/production ingestion, durable propagation, tamper-evident audit/provider, native sink, readiness/banner or crash exactly-once claim. [EVE-44](https://app.plane.so/tgtgamer/browse/EVE-266/) stays In Progress; Graphify Cloud memory unavailable, local graph/source used.

## Comments (6)

### Comment 9ac3cbb7-76ce-418e-8ada-e9c766611e03

Author: GitHub. Created: 2026-10-31T22:31:31.342Z; updated: 2026-10-31T22:31:31.283Z. Parent: None. Resolved: Not recorded.

This comment thread is synced to a corresponding [GitHub issue](https://github.com/Resnovas/Eventiva/issues/811). All replies are displayed in both locations.


### Comment 1594ed02-5ddd-4e69-bbe7-140675a9fee6

Author: Amp. Created: 2026-11-17T01:21:51.428Z; updated: 2026-11-17T01:21:51.307Z. Parent: None. Resolved: Not recorded.

Agent delivery checkpoint, 2026-11-17 01:22 London. Direct-main push independently confirmed at https://github.com/Resnovas/Eventiva/commit/b751f10cbf0c492560eba143c62e827283219b0c . Signed commits: a7abd828e885cc10312a4f4ca7420202230d76ba real hook-worker spans; d127d85a3566936b139383003e249c9465cdfa3d portable scoped lazy screen context; b751f10cbf0c492560eba143c62e827283219b0c clean-source graph. Central bash .amp/in/orb-backup/run-storage.sh node --run verify exited 0: all 85 Nx tasks and smoke pass. Root node --run check, graph check, canonical UI suite 52/52 (99.5% lines), real-worker/telemetry suite 61/61, canonical test and agent-doc typechecks pass. Workspace graph156 files/534 source edges/28 packages, zero violations/cycles. All three signatures G; remote CI pending with exact-head subscription. Only existing internal workspace example linkage added; frozen install validates unchanged external pins and supply-chain policy. No app activation, native execution, persisted trace handoff, production auth adapter or new external dependency. EVE-261/50/44 acceptance remains open. Next audited implementation-only work: actual Resources operation spans and distinct-process resource transaction/replay proof; no producer semantics or component adoption.


### Comment 9be9f7b2-8b1b-4681-9b56-085c3fe5d3bd

Author: jonathan@resnovas.com. Created: 2026-11-17T01:35:15.518Z; updated: 2026-11-17T01:35:15.473Z. Parent: None. Resolved: Not recorded.

Agent delivery checkpoint, 2026-11-17 01:36 UTC. Independent remote main readback: https://github.com/Resnovas/Eventiva/commit/61daeda73e748d5cc365604223adca541998c13f . Signed commits 32b2d290c239bc6e9518d6b94c5cb96e1806b61e (real Resources operation telemetry and distinct-process recovery evidence) and 61daeda73e748d5cc365604223adca541998c13f (clean-source graph), both signatures G. Direct-main delivery uses the owner's standing authorization; no production migration/deployment, settings, dependency or provider change.

Actual public get/query/create/update/history/transaction Effects now emit static spans with stack capture off and no application attributes. Tests use real providers and central sanitization, preserve live authorization, failed/conflicting/invalid outcomes, cancellation/rollback, opt-out and successful commit despite exporter failure. Red baseline lacked resource transaction spans; final resource suite passes 22/22 on SQLite/PostgreSQL, unchanged aggregate coverage 98.8% lines/98.12% branches/97.93% functions. Parentage assertions follow actual SQL span ancestry rather than assuming direct children. This is current-process correlation, not persisted trace handoff.

Real-export resource process suite passes 2/2: each dialect uses three distinct workers and real SIGKILL exits. Before the outer Resources.transaction commit all five provisional record/revision/outbox/commit/receipt sets disappear; after commit/lost acknowledgement one unchanged row per set survives, fresh-process exact-key replay runs zero work, and immutable evidence update/delete probes fail. Migrations complete normally before crash workers; this is not migration-crash, external exactly-once, power-loss/native or production-policy proof.

Central command: bash .amp/in/orb-backup/run-storage.sh bash -c 'pnpm exec nx run-many --projects=@eventiva/contracts,@eventiva/runtime,@eventiva/integrations.sql --targets=build --parallel=1 && pnpm exec vitest run --config tests/storage/vitest.config.mts tests/storage/src/resource-process.spec.ts --coverage.enabled=false && node --run verify' exited 0. All 85 Nx lint/typecheck/test/build/parity tasks and smoke passed. Workspace graph157 files/536 source edges/28 packages: zero source violations/cycles;61 declaration files clean. Final node --run check and sh tools/graphify/graphify check pass on the committed snapshot; worktree clean. Remote CI pending with exact-head event subscription. Broader EVE-261/44/258 gates remain open; EVE-260 stays blocked. Next read-only audit identifies real kernel lifecycle instrumentation as an existing-seam gap, not new producer semantics. Full queue ledger: https://ampcode.com/artifacts/durable-change-feed-delivery-8219b3a6-b1d3-4f5b-b221-9aba60bae596 .


### Comment 9bca970c-c067-4420-8dc7-b7b93773db3b

Author: Amp. Created: 2026-11-17T01:50:45.426Z; updated: 2026-11-17T01:50:45.411Z. Parent: None. Resolved: Not recorded.

Agent delivery checkpoint (Amp / OpenAI GPT-6.1 Sol, autonomous), 2026-11-17 01:50 UTC: verified safe kernel lifecycle telemetry is pushed directly to main under standing owner authorization. Signed commits: https://github.com/Resnovas/Eventiva/commit/27987bbb17b15c74b3db8087d97423b4ad6e0f19 (real private lifecycle/cleanup spans) and https://github.com/Resnovas/Eventiva/commit/079326e16dba3109edf7971ce25734fd9ff1ab29 (clean-source graph). Independent remote readback matches079326e16dba3109edf7971ce25734fd9ff1ab29, worktree clean.

Priority: EVE-243/244 remain Done and EVE-260 still requires actual acceptance. EVE-261 gate H and EVE-44/257 require actual lifecycle observations; compose calls private install/activate/ready, so wrapper-only tracing would omit them. Thirteen fixed names and finite outcomes preserve actual readiness/update distinctions, authorization, mutexes, candidate rollback, retained generations and scoped cleanup. No identifiers/config/errors/payloads added; central sanitization remains required. No dependency, production, settings, provider or producer choice.

Evidence: new red baseline12 missing-span failures/disabled control pass with unchanged kernel39/39. Combined kernel/hook/telemetry86/86. bash .amp/in/orb-backup/run-storage.sh node --run verify exited0: all85 Nx lint/typecheck/test/build/parity tasks plus smoke passed (49 cached), real disposable SQLite/PostgreSQL. Exact committed node --run check and graph check exited0. Boundaries158files/543edges/28packages, zero violations/cycles,61declarations clean; strict types/lint/format/ASCII passed. People/agent docs and LLMS included. Exact-head CI subscription a2ab50f5-882f-4486-8e91-2039822fc85c enabled; remote CI pending, not green.

Prior resource-head CI retains existing server subprocess timeout: same suite passed twice in that CI; focused local7/7 and96 fresh subprocesses (72 matching failing config,48 concurrent) did not reproduce. Cause remains unresolved; no speculative fix, timeout increase, weakened assertion or workflow rerun. Prior smoke/house/Code Quality passed. No broad acceptance closed: process-local spans do not prove durable lifecycle delivery, restart trace continuity, workflow fencing, native/security/production readiness. EVE-43 clearance and three EVE-45 producer decisions remain open. Ledger: https://ampcode.com/artifacts/durable-change-feed-delivery-8219b3a6-b1d3-4f5b-b221-9aba60bae596


### Comment ce75918f-ac7a-48d2-ab15-956ce37f2f35

Author: Amp. Created: 2026-11-17T05:59:38.725Z; updated: 2026-11-17T05:59:38.693Z. Parent: None. Resolved: Not recorded.

Actual private provider selection, including internal environment resolution, and short workflow-lease acquisition/owning-Scope release now use the existing central kernelSpan. Fixed names/finite outcomes only; no identifiers, requirements, configs, payloads or errors. No authority/mutex/lease mutation/finalizer placement changed. Clean red baseline showed five absent-observation failures; final kernel pair passed 60/60 and combined kernel/hook/telemetry suite passed 94/94. New cases prove no selection on earlier authorization denial, delayed/exactly-once release, held-update refusal and successful replacement after release, refused admission without leaks, opt-out/outage and canary redaction. Acquisition duration is not workflow duration. This is process-local evidence, not durable recovery or full telemetry completion.

AI-authored delivery evidence by Amp / OpenAI GPT-6.1 Sol, under Jonathan's standing direct-main queue authorization. Four signed local commits are ready for the authorized push: 9923cc81f6543e5850f8baa743e3637824076bd9 (emitted declaration graph), ab2b2acb4fc12e11f63c1f311f3f07aff6e5d370 (actual provider/scoped lease observations), 173be7af541a9e7066351c04f0c353feed655796 (migration rollback/retry tests), and 05e07b6dee66cddb594c089959df45bbd9a4c0aa (clean-source graph). Fresh fetch still reads remote main 079326e16dba3109edf7971ce25734fd9ff1ab29; no rebase/divergence exists.

Executed: bash .amp/in/orb-backup/run-storage.sh node --run verify exited 0 on the final combined tree: all 85 Nx lint/typecheck/test/build/parity tasks (59 cache hits), all 95 checker/compiler fixtures, and smoke for 3 projects plus 12 dependencies passed. Source graph: 158 files/543 edges/28 packages, zero violations/cycles. Public declaration types: 61 clean; emitted graph: 63 files/245 edges, zero violations/cycles. Exact committed node --run check and sh tools/graphify/graphify check exited 0. Four signatures verify G; whitespace/added-line ASCII/format checks passed. The first follow-on aggregate attempt stopped at a copied scratch file's incorrect @file header; the existing targeted header tool corrected that scratch copy, then the complete gate passed without guard changes.

No deployment, production DB write, setting/billing/access change, dependency/version addition or security-provider adoption occurred. Only the approved disposable pinned loopback PostgreSQL fixture was used and removed. Native execution, production readiness, durable lease fencing and automatic producer semantics are not established. Remote CI will follow the exact pushed head; pending is not green. Graphify Cloud/gateway memory and GitButler were unavailable; local graph/source and the authorized Git fallback were used. Full ledger: https://ampcode.com/artifacts/durable-change-feed-delivery-8219b3a6-b1d3-4f5b-b221-9aba60bae596 .


### Comment 9bab40d3-f4cb-40ef-814b-5e4f2bc123ef

Author: Amp. Created: 2026-11-17T06:00:55.887Z; updated: 2026-11-17T06:00:55.872Z. Parent: ce75918f-ac7a-48d2-ab15-956ce37f2f35. Resolved: Not recorded.

Delivery confirmed: the authorized direct-main push succeeded, and independent ls-remote returned exactly 05e07b6dee66cddb594c089959df45bbd9a4c0aa. All four commits verify good signatures and the worktree is clean. Commit: https://github.com/Resnovas/Eventiva/commit/05e07b6dee66cddb594c089959df45bbd9a4c0aa . Exact-head CI subscription df6613cc-8d15-4dba-97ab-509785b82b24 is enabled; remote checks are pending, not claimed passed. Updated combined evidence/approvals/limits: https://ampcode.com/artifacts/durable-change-feed-delivery-8219b3a6-b1d3-4f5b-b221-9aba60bae596 . This is Amp / OpenAI GPT-6.1 Sol reporting, not the accountable human or acceptance sign-off.
<!-- planning:generated:end -->

## Repository context (human-maintained)

Add implementation notes here, with source links. This section never grants owner approval.
