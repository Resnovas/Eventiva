# Cluster execution foundation (EVE-252)

## Delivery boundary

Phase B composes EVE-42's landed SQL storage with the common Node runner and persisted workflow engine. The PostgreSQL conformance target runs independent OS processes, checks actual shard ownership and recovery after both SIGTERM and externally forced SIGKILL, and checks committed business evidence. It provisions no managed service. The archived EVE-18 spike is not integrated.

The `main` executable remains an inventory/parity diagnostic, reports `unavailable`, and exits. An authenticated application composes `backend` from `apps/server/src/backend.ts` with its trusted identity, authorization, policy, approval, flag, tenant-router and SQL layers. No default public authentication provider or privileged shell-to-business fallback is added. Passing local recovery tests is not production readiness or managed-pooler certification.

## One execution path

For concurrent HTTP fixtures using the default host, bind a scoped TCP socket to `127.0.0.1` on port `0` and pass the open service to `backend`. The runner advertises the assigned port without changing the profile's host or rebinding the listener. The deployment profile still requires a port from 1 through 65535; ordinary servers bind their configured port.

Community defaults to one cluster-capable runner on one host. Self-hosted operators may increase the count. Cloud defaults to two independent runner processes, with disjoint acquired shard ownership. Two processes on one physical host are not host-level redundancy. Production requires independently failure-isolated hosts, shared reachable coordination storage and verified capacity and recovery before being called ready.

Both editions use `backend` and its `clusterRunner` in `apps/server/src/cluster.ts`, the same `EventivaAction` entity, serial mailbox handling and `ActionHost.execute`. No profile selects local/noop storage. The deployment schema, not a rollout flag, selects topology; the binding core security architecture cannot be disabled by a feature flag. Existing module/action feature gates remain enforced by ActionHost.

`ClusterActions.execute` refreshes trusted identity before sending. The receiving runner refreshes it again, validates the tenant-namespaced entity address, then invokes ActionHost. ActionHost rechecks live authorization, resource permissions, flags, approvals, timing, state/version, capacity, audit and A1 integrity. Transport identity claims and approval identifiers are not authority. Runner transport is internal-only: the default listener binds loopback. Do not expose these raw sockets publicly or treat them as authenticated HTTP/API ingress.

Persisted invocation inputs and successful outputs use the existing `JsonValue` wire contract. For example, `{ "value": 7 }` is accepted; functions, bigint, symbols and undefined properties are rejected instead of reaching persistence with an erased schema. This wire constraint does not serialize or widen callable kernel provider services.

The compute identity is the JSON tuple `[tenant-or-null, entityKey]`. It is not a tenant database route. Resolve the tenant database only through authenticated `CurrentTenant` and `TenantRouter`. Entity keys must identify the domain aggregate whose operations need ordering; a caller-selected key is not proof of ownership. Domain/resource authorization remains mandatory.

Define every Cluster entity with `actionEntity(type, rpcs)` from `apps/server/src/cluster-entity.ts`; `EventivaAction` and `EventivaAgentRunControl-v1` both use it. It annotates every RPC `ClusterSchema.Persisted = true` (upstream's default is false) and places the entity in the `eventiva-actions` shard group, without changing type names, tags, schemas or handlers. Persisted is the default. An RPC is volatile only when wrapped in `volatileRpc(rpc, reason)`, which records the reason on the RPC: an empty literal is a type error, and a blank string leaves the RPC persisted. A volatile RPC loses its request when a runner dies, so never use one for a financial, dispatch or safety-critical effect. `rpcDelivery(entity)` lists each RPC's mode. `apps/server/tests/cluster-entity.spec.ts` fails if any other file under `apps/server/src` calls `Entity.make` or `Entity.fromRpcGroup`, or annotates `Persisted` itself. Workflows keep their own `Workflow.make` definitions.

Each new client invocation receives a fresh upstream transport request id. Do not add a transport primary key derived from the business idempotency key: cached transport replies could hide changed input or bypass replay authorization. EVE-271 asked for that primary key; this is why it was not adopted. ActionHost already refuses a non-read action without `intent.idempotencyKey`, and A1 commits the domain record, history, outbox, dedup result and success receipt in one transaction, keyed by tenant, subject, action, version and business key rather than by entity address. New invocations with the same business key still enter ActionHost and that transaction. Retransmission of an existing in-flight RPC is not a new authenticated invocation. Never expose internal cached replies as a public result lookup. At-least-once execution is not exactly-once business mutation.

## Configure topology

Set `EVENTIVA_CLUSTER_PROFILE` to a JSON object. It contains no database credentials. Unknown options, invalid values, insufficient shards and unsafe lease ratios fail validation. All runners sharing coordination storage must use the same shard count and available group list. Change those settings only with a separately verified migration/drain plan, not a rolling mixed configuration.

The exported `deploymentProfile` loader returns `DeploymentProfileFailure` with reason `configuration` for Config-provider or JSON/schema failures. It retains no rejected input, provider message or underlying cause, so serialized failures and formatted Causes cannot disclose those values. Correct the profile through secure configuration rather than logging its raw value. The default profile and topology validation remain unchanged.

Community defaults:

```json
{ "edition": "community" }
```

One of two cloud processes on a single host:

```json
{
    "edition": "cloud",
    "expectedRunners": 2,
    "host": "127.0.0.1",
    "listenHost": "127.0.0.1",
    "port": 34431,
    "shards": 300
}
```

Use a distinct port, for example 34432, for the second process. Across hosts, set `host` to the peer-reachable internal address and `listenHost` to the appropriate private interface. Increasing `expectedRunners` changes the health expectation; it does not spawn processes, provision machines or autoscale anything.

| Option                | Default                                  | Meaning                                            |
| --------------------- | ---------------------------------------- | -------------------------------------------------- |
| `edition`             | Required; loader defaults to `community` | `community` or `cloud`                             |
| `expectedRunners`     | Community 1; cloud 2                     | Positive count; cloud minimum 2                    |
| `host`                | `127.0.0.1`                              | Advertised internal peer address                   |
| `listenHost`          | `127.0.0.1`                              | Internal socket bind address                       |
| `port`                | 34431                                    | Integer 1 to 65535; unique per process on a host   |
| `shards`              | 300                                      | Integer 1 to 10000, at least expected runner count |
| `weight`              | 1                                        | Positive integer relative shard allocation weight  |
| `mailboxCapacity`     | 4096                                     | Positive bounded entity mailbox capacity           |
| `lockRefreshMs`       | 3000                                     | Positive lease refresh interval                    |
| `lockExpiryMs`        | 10000                                    | Must exceed three refresh intervals                |
| `assignmentRefreshMs` | 3000                                     | Positive membership/assignment refresh interval    |
| `healthCheckMs`       | 5000                                     | Positive upstream health-check interval            |
| `drainMs`             | 15000                                    | Positive entity termination timeout                |
| `messagePollMs`       | 1000                                     | Positive persisted-message polling interval        |
| `replyPollMs`         | 200                                      | Positive persisted-reply polling interval          |
| `storage`             | `sql`                                    | Only accepted storage mode                         |

With the default 10000 ms lease, a runner lost without a graceful drain hands its shards to a survivor in about `lockExpiryMs` plus 3 s, roughly 13 s. The upstream-equal defaults used before were 10000 ms refresh and 35000 ms expiry, about 38 s. A shorter lease also means a coordination-database stall longer than about the expiry window moves shards sooner. Correctness across such a move still comes from A1 business deduplication and the module-run epoch fence, not from the lease. A profile that sets only `lockRefreshMs` above 3333 now fails validation; raise `lockExpiryMs` with it.

The composition uses the full validated ShardingConfig, not upstream environment overrides. Upstream remaining defaults include 100ms send retries and one-minute entity idle/registration timeouts. `RunnerHealth.layerPing` can take multiple timed attempts; `healthCheckMs` is not a hard failover SLA. Relative shard weight and bounded mailboxes provide basic placement/backpressure, not load-based autoscaling or measured free capacity.

## Observe health

`ClusterStatus.snapshot` reports expected, registered, live-responding and registration-mismatched runner counts, this process's actually acquired shard ids, active entity count, mailbox capacity and shard weight. It ignores registered processes without the action shard group. `healthy` requires the expected live count, at least one locally owned shard and `mismatchedRunners` of 0; `degraded` means this requirement is not achieved; `draining` reports shutdown; storage observation failure reports `unavailable`, not an empty healthy cluster. These are point-in-time observations, not quorum or availability guarantees. Collect a snapshot from every process to establish distribution and check disjoint ownership.

Spans are `cluster.action.send`, `cluster.action.receive`, `cluster.status` plus existing ActionHost spans. Do not log inputs, sessions, credentials or approval tokens. No ingestion provider or paid telemetry resource is created here.

## Compose the backend

1. Decode the deployment profile before opening sockets. Build the application security services and trusted `TenantRouter`. Do not construct routes from unverified transport headers.
2. Supply the compute database's `SqlClient` to `backend(profile, initialize, registerWorkflows)`. Every runner in this deployment uses that same coordination database and registers the same entity/workflow definitions. The database is independent of tenant database routing.
3. In `initialize(host)`, register application modules. This callback runs inside each authenticated tenant route. Capture that route's `Storage` in module handlers, or provide it through the module's layer. The backend constructs `durable` there before building ActionHost, so Integrity, audit and handler writes use the same Storage transaction. The initial implementation scopes a host per invocation rather than caching tenant-bound services across requests. Keep module acquisition reversible and scoped; it is not a once-per-process startup hook.
4. Register workflows in the optional `registerWorkflows` Effect (default `Effect.void`). It runs once per process, before runner membership and assignment reads are admitted. Register workflows with the `eventiva-actions` shard group. The backend provides `WorkflowEngine`, Sharding and MessageStorage from the same transport. Workflow activities that mutate business state invoke `ClusterActions`, not a privileged direct handler.
5. Build the layer inside an Effect scope. Use `ClusterActions.execute` for ingress and collect `ClusterStatus.snapshot` on every runner. Keep the scope alive with the application's server lifetime; scope closure drains the runner. `backend` does not export ActionHost or ClusterActionExecutor to consumers.

Use `apps/server/tests/backend.spec.ts` as a compiling, typed composition example. The complete two-tenant SQL/bootstrap example is `apps/server/tests/sql-fixture.mjs`; its identities and policy switches are synthetic fixtures, not production security adapters. No environment variable can replace those required security services or turn Cluster off.

### Registration consistency

Every runner sharing a coordination database must register identical entity and workflow types and the same shard count. A runner that owns a shard for a type it never registered would wait the upstream one-minute registration timeout and then persist a defect reply for that message. Before readiness opens, each runner fingerprints its registration (shard group, shard count and the sorted entity types, including `Workflow/<name>`) and records it in `eventiva_cluster_registrations` inside one PostgreSQL transaction serialized by `pg_advisory_xact_lock`. Startup fails with `ClusterRegistrationMismatch` while any live runner (a registered action-group member, or a claim younger than `lockExpiryMs`) records a different fingerprint or no claim at all, so the refused runner never registers membership or acquires shard locks. The error names only counts and entity types. Other dialects fail closed.

To change registrations, including the first rollout of this guard, drain every old runner before starting the new build: mixed rolling registration is refused, not tolerated. `ClusterStatus` reports `mismatchedRunners` for members whose claim is missing or differs, including a type registered after readiness, and is then `degraded`. The table is created at acquisition like the upstream cluster tables, under the same open bootstrap and least-privilege gate below.

### SQL boundaries and remaining production gates

Use the existing EVE-42 exports, not a new workflow persistence abstraction:

- `client` from `@eventiva/integrations.sql/postgres` supplies Effect `SqlClient` and `PgClient`. Share a single client instance for a tenant's `storage('postgres')`, handler writes and Integrity. The coordination database may use a different client. Never create a separate handler client behind Integrity or detach transaction work.
- Inside authenticated `TenantRouter.run`, compose `durable` from `@eventiva/runtime/storage` against the same `Storage` and `CurrentTenant` supplied to handlers. `Storage.commit` owns atomic domain state, dedup output/receipt, history and outbox. CAS, leases and deadlines use its existing v1 operations.
- EVE-42 migration locking uses transaction-scoped `pg_advisory_xact_lock`; runtime dedup uses row/transaction locks. These are distinct from Cluster ownership locks.
- This composition sets `shardLockDisableAdvisory: true`, selecting upstream SQL lease rows rather than session advisory locks. This does not establish transaction-pooler compatibility: Cluster 0.60.5 still reserves a PostgreSQL client connection. Verify every query/transaction and any session behavior through the actual approved adapter/pooler before claiming support. The default upstream advisory-lock path needs a session-affine connection; its locks do not simply expire after 35 seconds.
- Upstream SQL layers perform DDL at acquisition, including legacy-table cleanup. Resolve migration/bootstrap ownership and least-privilege runtime access before production activation. A table prefix is not sufficient isolation for the default advisory lock namespace. Use an isolated coordination database for each deployment.
- Upstream transport acquisition starts background membership loops. The composition gates both runner registration and assignment reads until the action entity and workflow registrations finish. The SQL harness holds registration open and observes zero membership and zero acquired lock rows before release. A responding socket alone is still not application readiness. Module activation failures on an invocation fail closed, not through an unprotected local path.
- `ClusterWorkflowEngine.layer` requires both Sharding and MessageStorage and is supplied by the common runner. The fixture kills workflows after the business commit but before the Activity reply, then checks automatic persisted recovery on the survivor without calling resume or resubmitting the workflow. Business idempotency, not an exactly-once transport claim, prevents duplicate mutation.
- Effect SQL 0.52.2 shares `SqlClient.TransactionConnection` across client instances. A query on client B inside client A's transaction uses A's connection unless the effect explicitly removes that tag. The backend clears inherited request/storage/transaction scopes before tenant routing and never captures a bootstrap caller as a live caller. Independently routed SQL control-plane identity/policy queries must similarly omit that ambient transaction tag. Keep it intact for tenant handlers, domain policy reads, Integrity and nested Storage operations. The SQL fixture explicitly separates its control-plane reads; two client objects alone are not isolation.

No SQLite-only Cluster support, managed database compatibility or safe managed direct route is claimed. No managed database, paid resource or CDC setting is provisioned by this change. Tests use generated local credentials and disposable databases only.

## Run validation

Follow the disposable PostgreSQL fixture instructions in `docs/storage.md` and its bounded image-risk exception. Export `STORAGE_TEST_POSTGRES_URL` from secure local configuration. The tests accept only a loopback host and an administrative fixture database named `eventiva_test`; they create and clean up randomly named databases. Do not point them at Neon, production or user data. The typed backend fixture also retains an OS-assigned listener, so it reserves no fixed port. The independent-process harness allocates initial listeners through the OS and retains each socket through backend composition; ports 34561 and 34562 are no longer reserved. Each replacement, including the final community restart, reuses the replaced runner's assigned port so persisted endpoint identity remains stable. Port zero is a fixture listener request, never a deployment-profile value. The module-run handover harness follows the same rule: its second runner refuses the first runner's just-released port, so the two addresses stay distinct, and each restart reuses its own runner's assigned port.

Run `pnpm nx run @eventiva/server:cluster-conformance` to build and run the process harness. Run `pnpm nx run @eventiva/server:test` for that harness plus policy/protocol, health and typed SQL backend tests. Neither target caches database evidence. `node --run verify` includes them through the server test target; existing CI uses its bounded PostgreSQL fixture, with no new job, image, dependency or paid service. Existing editor Test actions reach these same targets.

The harness forks `runner-process.mjs` with the reviewed SQL fixture. Each child composes the real backend, a shared compute database and two independently migrated tenant databases. It verifies distinct OS PIDs and disjoint ownership of all 24 shards. For each signal it pauses an actual A1 transaction after domain/history/outbox writes but before commit, observes no externally visible record, kills the owner, and requires the original persisted invocation to finish on the survivor. It separately pauses a workflow Activity after business commit but before its reply, kills that workflow owner, observes degraded count 1 with all shards acquired, and polls automatic completion. SQL assertions require exactly one domain record/version, history entry, outbox intent, completed dedup result and successful receipt per logical operation.

Each SIGTERM and SIGKILL transaction-recovery case fails when the recovered successful reply arrives more than `lockExpiryMs` plus 3000 ms after the external stop, measured on a monotonic clock, with `lockExpiryMs` read from the same profile object passed to every runner (4000 ms, so a 7000 ms bound). Shard ownership convergence, logged as `takeover`, never counts as delivery; the `useful-delivery` event prints the measured time, the bound and the distinct victim and survivor PIDs.

The persisted-stream scenario (EVE-271) uses the harness `shard` command to pick 120 fresh invocations, 60 routed to the victim's shards and 60 to the survivor's. It interleaves them and sends all of them from the survivor, 12 in flight. Once at least 10 victim-routed records have committed, it SIGKILLs the victim, waits 500 ms for PostgreSQL to settle any commit the victim had sent, and requires that some victim-routed records were still uncommitted. Every request must then resolve with output matching its input; `replayed` may be true or false. Row counts, not log lines, require exactly one domain record, history entry, outbox intent, dedup result and successful receipt per logical operation. The fixture's append-only `fixture_action_entry` table, written outside the business transaction, records every handler entry with its PID. Every operation entered its handler at least once, the survivor's handler finished every record left uncommitted at the kill, and `duplicateExecutions` reports the extra entries that A1 absorbed. The event is `persisted-action-stream-kill-passed`; the victim then restarts on its own port.

Security probes reject changed-input retries, forged tenant claims, unknown actions, revoked identity/permission, newly required but missing approval and unavailable audit storage. The same record and business key can commit independently in two authorized tenant databases. A final full runner restart selects the community profile, acquires all shards on one process, and reads persisted workflow completion and business replay. Output ends with `sql-cluster-conformance-passed`; a missing fixture or failed assertion fails the target, never skips it.

This proves process failure and SQL-backed recovery on one local host, not host/network partitions, restricted-role DML/RLS, autosuspend, managed-pooler behavior, CDC, cross-project isolation, an external outbox dispatcher, autoscaling or an operational SLA. The fixture stages outbox intents; it does not execute external effects. PostgreSQL driver query-concurrency deprecation warnings remain visible and are not a clean-security claim.

## Bounded AgentRun checkpoint (EVE-34 / EVE-54)

An agent run is a Workflow, not a long entity RPC. `apps/server/src/agent-run.ts` registers `EventivaAgentRun-v1` on the existing SQL-backed ClusterWorkflowEngine and a separate `EventivaAgentRunControl-v1` entity per `[tenant, runId]`. Its Start handler persists acceptance and submits with `discard: true`; Status polls and Interrupt signals the Workflow. None waits for the run lifetime. Register both through `registerAgentRuns` inside the existing `registerWorkflows` callback, before readiness opens. Obtain the internal client with `yield* agentRuns` from the backend's Sharding context. Do not expose that client or raw execution ids as public ingress.

Supply `AgentRunModel` and `AgentRunAccess` explicitly as well as the existing IdentityResolver, TenantRouter and ClusterActions. Missing model/access adapters fail registration with `AgentRunDenied: unavailable`; there is no model SDK, default provider or permissive policy. AgentRunAccess must enforce current run/resource permissions and model approval, deadlines and state; the model adapter remains responsible for its live provider boundary. It receives the reference, operation (`start`, `status`, `interrupt` or `step`) and, for steps, the 1-based index. Both orchestration and Activity entry recheck live identity/access; tool calls additionally enter ClusterActions -> ActionHost -> routed tenant Storage and all existing action gates. No cached output grants authority to a new request.

Use a fresh UUIDv7 `runId`, reserved as the accepted run's operational record id in its tenant database. Acceptance stores the complete caller, `scripted-v1` definition and ordered steps in existing Storage with state `agent-run.accepted-v1`. Unique insertion plus canonical input comparison binds that id before submitting the Workflow. Repeating identical input returns the same execution id; changed input gives a typed conflict, including after total runner restart. After an acceptance-before-submission crash, retry identical Start. Cross-principal access is denied; another tenant's same id cannot select the original tenant's storage. This checkpoint binds the original session as part of caller identity; session migration is not implemented.

Each step selects either literal JSON or the previous step's JSON output. The first step cannot select Previous. A Model step invokes exactly one injected model call; an Action step invokes one ClusterActions action. The following complete input illustrates the wire contract (trusted composition supplies the adapters separately):

```json
{
    "caller": {
        "subject": "019b0000-0000-7000-8000-000000000011",
        "session": "019b0000-0000-7000-8000-000000000021",
        "tenant": "019b0000-0000-7000-8000-000000000001",
        "kind": "human"
    },
    "runId": "019b0000-0000-7000-8000-000000002001",
    "definition": "scripted-v1",
    "steps": [
        {
            "_tag": "Model",
            "input": { "_tag": "Literal", "value": { "id": "019b0000-0000-7000-8000-000000003001", "seed": 11 } }
        },
        { "_tag": "Action", "action": "fixture.change", "entityKey": "order:example", "input": { "_tag": "Previous" } },
        { "_tag": "Model", "input": { "_tag": "Previous" } }
    ]
}
```

The synthetic fixture's model returns `{ id, value }` for the registered `fixture.change` action; a real adapter must return the registered action's validated input. All wire inputs/results are JSON, not functions or provider objects. Action steps require `action` and `entityKey`; optional `approvalId`, `deadline`, `expectedState` and `expectedVersion` default to absent and pass unchanged to ActionHost. They cannot supply their own business idempotency key. No retry count, topology, provider, module pin or rollout switch is part of this input. Only `definition: scripted-v1` is supported. Status returns `pending`, `succeeded` with JSON output, or `failed` without confidential failure detail. Interrupt acknowledges submission of the engine's persisted internal signal, not cancellation completion. In the pinned engine a busy run may continue until a suspension boundary. The measured EVE-35 checkpoint below covers signal submission while blocked, not immediate cancellation; the full EVE-54 cancellation lifecycle remains separate.

Step numbering is **1-based** and immutable. Activity names are `step:1:Model`, `step:2:Action`, etc. Keep those names stable across runner placement and retries: the engine persists each Activity reply under its execution/name/attempt. Separately pass the literal business/provider key `runId:stepIndex`, scoped by tenant. Never put the PID or retry attempt into it; intentional later calls allocate new indices. Upstream Activity.idempotencyKey hashes execution/name and is not this literal key. Do not use either business key as a control RPC primary key: each new control invocation must reauthorize and compare input rather than read a cached transport response.

### Measured busy-control checkpoint (EVE-35)

Run `pnpm nx run @eventiva/server:cluster-conformance --skip-nx-cache` with the approved disposable PostgreSQL fixture above. The `agent-run-busy-control-responsive` event prints `interruptAcknowledgementMs` and `boundMs: 1000`. The harness first checks healthy registered runners with disjoint complete shard ownership and routes Status successfully. It then measures monotonic elapsed time from submission of the actual authorized Interrupt request through its reply, including parent/child IPC and the SQL-backed RPC. The single attempt must take strictly less than 1,000 ms; a deadline fails a blocked request without releasing the held work. There is no measurement retry, increased entity concurrency or bypass of live authorization.

Two distinct scripted runs share the exact caller/session and remain held before step 2, with executor counts `[1,0,0]`. Status returns `pending` while busy. Forged foreign-tenant Interrupt requests are denied for both runs and leave no persisted interrupt signal for either. After the authorized timed reply, SQL must already contain exactly one `Workflow/InterruptSignal` addressed to the selected execution and none for the independent run. Both runs remain pending behind their barriers: acknowledgement establishes **persisted signal submission**, not completed cancellation.

Releasing either run must produce the unchanged seed 11 -> value 34 -> answer 172 result, counts `[1,1,1]`, and exactly one business commit/receipt set per run. The `agent-run-busy-control-release-passed` event reports both counts and the successful terminal result. Cluster 0.60.5's `ClusterWorkflowEngine` reads `InterruptSignal` only on suspension or failure, not by immediately cancelling busy work. The volatile `agent-run.spec.ts` companion holds a real model call, denies a different session and checks independent same-session run controls; it is not SQL latency evidence.

The [slice brief, revision 4](https://ampcode.com/artifacts/eventiva-next-parallel-slices-current-main-readiness-f4c31b8c-2405-4743-ad32-bedc11c633a5) incorrectly claimed an existing `failed` snapshot for this scenario. The 2026-11-17 SQL probe acknowledged in 16.22 ms, persisted the exact signal and remained pending while held, then returned `succeeded` with output 172 after release; asserting `failed` failed the test. [EVE-35 evidence](https://linear.app/resnovas/issue/EVE-35#comment-b06cb0d8-09d1-4d31-bdb2-7e75ca7f274e) records the correction and subsequent full checks. Preserve observed behavior rather than manufacturing a failed/cancelled result. Interrupt-to-failed termination belongs to EVE-54 lifecycle work, not this test-accuracy correction.

This is a healthy local SQL-runner responsiveness checkpoint, not a production cancellation/failover SLA or whole-issue acceptance. EVE-35's full per-conversation orchestration, post-user-input and approval delivery, plus EVE-54's terminal cancellation lifecycle, remain separate. No AgentSession, second engine or public transport is introduced.

### Execution-count proof and limits

Run the same uncached cluster-conformance and server:test targets described above. `agent-run.spec.ts` covers the typed protocol and mandatory services with explicitly volatile fixtures; `two-runners.mjs` supplies the independent-process SQL proof using the real AgentRun source. No extra fixture provisioning or dependency approval is introduced; the existing image exception, expiry, resource caps, synthetic loopback-only URL checks and unconditional teardown remain required.

The named scenario is `agent-run resumes after SIGKILL between completed steps 2 and 3 without re-executing completed Activities`. A three-step Model/Action/Model run computes seed 11 -> value 34 -> answer 172. The fixture appends every raw executor entry before business deduplication to a separate coordination table with tenant/run/step, sequence, PID and business key. It pauses in the injected next-step access check after Activity 2 has returned to orchestration, inspects its successful persisted SQL reply, and asserts counts `[1,1,0]`. It externally kills the checkpoint owner, requires the survivor to reach that boundary automatically without Start/resume/victim restart, releases it, and asserts `[1,1,1]`, ordered output equal to the no-fault control, a different final-step PID and one complete domain/history/outbox/dedup/success-receipt set for the writing step. It repeats for SIGTERM and resumes an in-flight run after all processes restart into Community mode. Counts and duplicate-start identity also persist.

Negative cases cover changed input, forged/foreign tenant access, invalid steps/definitions, missing execution ports, and identity/permission revocation or newly required approval between steps. Revoked callers cannot read cached output, repeat Start or interrupt; the next protected effect fails with no additional business write. The existing commit-before-Activity-reply crash scenario remains separate: an unfinished Activity may execute again while A1 commits its business mutation once. Append-only counters deliberately do not deduplicate, so restarting completed calls would fail the assertions even if A1 hid duplicate writes.

This is the fixed-definition prerequisite portion of [EVE-34](https://linear.app/resnovas/issue/EVE-34), not full [EVE-54](https://linear.app/resnovas/issue/EVE-54) or [EVE-47](https://linear.app/resnovas/issue/EVE-47) acceptance. Module-bound production definitions are rejected, not silently resolved to latest. Persisted module/provider/schema resolution and distributed fencing, real EVE-52 agent turns, public ingress, streaming, schedule/reaping and cross-transport cancellation remain unimplemented here. There is no second run engine. Completed-Activity recovery does not prove exactly-once external model spending, email or physical output, nor a production failover SLA.

## Troubleshooting

- `unavailable` in server smoke is intentional for the inventory diagnostic. Compose the backend with trusted adapters to run business requests; do not replace them with memory services.
- A cloud snapshot with one live runner is degraded even on a single host. Start the missing independent process; do not lower the cloud minimum to hide failure.
- No local shards while peers respond can indicate assignment convergence or unsafe topology mismatch. Inspect every runner's profile and acquired shards.
- Startup DDL permission failure is a bootstrap/runtime-role gate, not a reason to grant administrator privileges to a runner.
- `ClusterRegistrationMismatch` at startup means a live runner registers different entity or workflow types or shard count. Drain the old runners, then start the new build; do not delete claim rows to force admission.
- A process exiting before ready or a convergence deadline fails the harness. Inspect sanitized child logs and the isolated SQL database; do not count it as recovery evidence.
- `AgentRunDenied: unavailable` at registration means a required execution port is absent; inject reviewed adapters rather than adding a permissive fallback. A conflict means the run id is already bound; retry identical input or allocate a fresh id for intentional new work. A denied Status/Interrupt requires fresh authorization, not a raw Workflow.poll bypass.
