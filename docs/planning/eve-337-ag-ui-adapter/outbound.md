# EVE-337 outbound: Q1 to Q5

Part of the [EVE-337 spike record](README.md). Eventiva produces AG-UI 1.0 for an external front end.

## Q1: Does a canonical part union or SSE encoder exist?

No. Searched `packages`, `apps`, `tests`, `tools` and `ai-docs/src` for part unions, thread and message tables and SSE responses, plus remote branches and open pull requests. Findings:

- The only agent stream schema is `OutputPayload`, a closed union of `Text` (at most 4096 characters) and `StepCompleted` (`packages/contracts/src/agent-output.ts:29-35`). Events carry `runId` (UUIDv7), a retry-stable `eventId` and a per-run `offset` (`:60-64`, `:101-104`; `storage/migrations/postgres/0010.sql:15-16`) that the SQL adapter allocates without gaps (`docs/agent-output.md:73-78`).
- It is read through an internal Effect seam polled every 200 ms with reauthorization on every page, "not an HTTP endpoint" (`docs/agent-output.md:25-26`, `apps/server/src/agent-output.ts:56-65`). Public SSE is explicitly separate (`docs/agent-output.md:137-139`).
- HTTP today is JSON-only action invocation on a loopback listener that excludes sensitive actions (`apps/server/src/http-actions.ts:47-48`, `:142`; `apps/server/src/http-entry.ts:41`). Streaming is outside the shipped slice (`docs/http-actions.md:9-10`).
- No thread, message or conversation table exists in migrations `0001` to `0014`.
- No branch or open pull request builds the union or the encoder.

What the adapter needs from EVE-350 and P1.7:

- One versioned part union, with no second copy: EVE-350 must replace or absorb `OutputPayload` rather than add a parallel union.
- A message id that groups parts, a stable part id for every kind (like today's `eventId`), a per-run sequence (like `offset`), the run id, and explicit start and end boundaries so every open item closes before a run ends.
- A tool-call id distinct from the receipt id, an approval request that carries the server interrupt id and review summary but never an approval proof, a reference-only declarative-surface part (`format: 1`, module id, version), a sources part, and a terminal run outcome in the stream (today it lives only in the separate status RPC, `apps/server/src/agent-run.ts:114-118`).
- An origin field on every part, so parts produced by an external agent can never be mistaken for Eventiva's own (needed by the inbound direction).
- An explicit release policy for tool input and output. ADR 0007 keeps them out of the stream today: "never implicitly copying tool inputs or outputs" (`docs/adr/0007-cluster-workflows-and-agent-runs.md:28`).

## Q2: Can every part map to AG-UI 1.0 as a pure function?

Yes, as a pure function over each run's parts (a deterministic fold: no clock, randomness or I/O). The fixture's scripted turn maps to 26 events, all valid against the pinned schema, and decodes back to the same 11 parts.

| Canonical part                 | AG-UI 1.0 events                                                                                                                      | Notes                                                                                                                                                                                                                                             |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Text                           | `TEXT_MESSAGE_START` / `CONTENT` / `END`, `messageId` = canonical message id                                                          | A closed message may be reopened and appends, so several text parts of one message share it                                                                                                                                                       |
| Reasoning                      | `REASONING_START`, `REASONING_MESSAGE_START` / `CONTENT` / `END`, `REASONING_END`                                                     | Separate reasoning message keyed by part id                                                                                                                                                                                                       |
| Tool call                      | `TOOL_CALL_START` (`toolCallName` = `action@version`, `parentMessageId` = canonical message id), `TOOL_CALL_ARGS`, `TOOL_CALL_END`    | Attaches to the same assistant message as the text, so a client assembles content plus `toolCalls`                                                                                                                                                |
| Tool result                    | `TOOL_CALL_RESULT` with `role: tool`                                                                                                  | Own tool message keyed by part id. AG-UI has no error flag here                                                                                                                                                                                   |
| Sources                        | `CUSTOM` `eventiva.sources`                                                                                                           | Gap: AG-UI has no citation event. Clients ignore unknown `CUSTOM` names and it is not kept in history; message `metadata` is the durable alternative                                                                                              |
| Progress (plan)                | `ACTIVITY_SNAPSHOT`, `activityType: eventiva.plan`                                                                                    | Then `ACTIVITY_DELTA` only after a snapshot                                                                                                                                                                                                       |
| Declarative surface            | `ACTIVITY_SNAPSHOT`, `activityType: eventiva.ui-module`, content `{module, format, definitionRef}`                                    | Gap: by reference only. Stock clients render nothing for it, and the host must fetch the masked projection through an authorised action                                                                                                           |
| Approval request               | `RUN_FINISHED` with `outcome: {type: interrupt}`; interrupt `id`, `toolCallId`, `responseSchema` (`{approved: boolean}`), `expiresAt` | The run suspends there; the next run carries a `resume` entry                                                                                                                                                                                     |
| Canonical message and part ids | `metadata.eventiva` on the first event of each part                                                                                   | AG-UI closes every event and message object (`unevaluatedProperties: false`). Eventiva data rides only in open slots (metadata, activity content, `CUSTOM` value, state, result, resume payload); ids go in `metadata` because every event has it |

Representation limits besides the two named gaps:

- One canonical message becomes several AG-UI messages (assistant, reasoning, tool and activity). The stream keeps text and tool-call order; the materialised AG-UI history does not.
- `TOOL_CALL_RESULT` has no error field, so a streamed failure travels only in content or metadata. `ToolMessage.error` exists and can be set by restating the message in `MESSAGES_SNAPSHOT`.
- An approval request is not materialised in AG-UI history; it exists only as the interrupt.
- AG-UI's SSE binding has no stream resumption (`Last-Event-ID` is not used), so a runner loss under P1.8c appears to an AG-UI client as a truncated run. Only when the client re-requests, under a new client-chosen `runId`, does a new run restate the material with snapshots.
- Schema validity is not conformance: ordering, close-before-finish and snapshot-before-delta rules are prose-only. The fixture checks those with its own lifecycle checker, not with an AG-UI client.

Eventiva-side gaps: reasoning and sources have no Eventiva concept yet, and no server action resolves a declarative-module reference. The registry is client-host-local (`packages/ui-modules/src/declarative-registry.ts:69`).

## Q3: Does interrupt and resume keep exactly-once execution and the audit trail?

PARTIAL. The AG-UI shape fits the existing approval model only under these adapter rules:

1. A resume entry is a claim. The adapter looks up the interrupt id in a server-held pending-interrupt record and never acts on the payload alone. This is stricter than AG-UI, which lets a producer trust the resume list (`docs/spec/1.0/basic/patterns/interrupt-resume.mdx:85-90`); its only related MUST is not to act on an absent entry (`:103-104`).
2. `approved: true` becomes `approvals.complete`, called by the live, undelegated human the agent acts for (`apps/server/src/approval-consent.ts:92-95`, `packages/runtime/src/approval.ts:112-124`), with the action, version, input and write key taken from the server record. Its transport key comes from the interrupt id, so a retried resume replays the same proof.
3. The original Eventiva run continues. Its business keys stay `${runId}:${stepIndex}` (`apps/server/src/agent-run.ts:403`, `docs/cluster.md:163`). AG-UI's continuing run is "a new run" with a client-chosen `runId` (`interrupt-resume.mdx:39-42`, `run-input.mdx:19-24`), so any key derived from it would re-execute completed writes. The fixture illustrates this: one execution under the original-run key, two under an AG-UI-run key, and a retried resume passes the filter as a replay.
4. ActionHost then rechecks everything at admission and again after the handler, inside the commit transaction: human approver, principal, tenant, action, version, input hash and expiry (`packages/runtime/src/execution.ts:116-142`, `:365-369`).
5. `approved: false` or `cancelled` issues no proof and must not execute. `editedArgs` is new input and needs a fresh review and consent; the fixture's response schema rejects it.

What main lacks:

- Agent runs cannot pause for approval. `approvalId` is fixed in the accepted step (`apps/server/src/agent-run.ts:65`), approval-required collapses into a plain denial (`:466-469`), and run states are only pending, succeeded and failed (`:114-118`). Approval delivery to a running agent is listed as separate work (`docs/cluster.md:175`), and the "waiting for approval" run state is P1.8c (Plane EVE-311) scope.
- There is no pending-interrupt record. `approvals.prepare` creates no approval or pending record; it leaves only ActionHost's generic audit receipt. The agent's own approval-required failure is recorded only as a generic `denied` receipt with no reason.
- There is no durable record that a run asked for approval or that a human declined: decision kinds are only issued, used and cancelled (`packages/contracts/src/approval.ts:305-309`).
- The consent actions are sensitive and excluded from HTTP (`apps/server/src/approval-consent.ts:48-55`, `apps/server/src/http-actions.ts:142`). An external front end therefore has no route to complete consent until a human-authenticated route is designed.
- The P1.8 end-to-end test (agent calls a write with approval, runner killed and resumed, audit shows one call) does not exist on main.

## Q4: Can the inbound side accept only thread, new input and resume?

PARTIAL: feasible and conformant, but the strict form breaks CopilotKit. Evidence:

- AG-UI lets a producer refuse input before the run starts. On the HTTP+SSE binding that is an HTTP error status with no stream (`docs/spec/1.0/basic/transports/http-sse.mdx:42-44`, `docs/spec/1.0/basic/run-input.mdx:135-139`). A stream that opens with `RUN_ERROR` is named only in `interrupt-resume.mdx:108-110`, which conflicts with those, so Eventiva should use the HTTP status.
- Client tools are frontend tools the application executes. Nothing obliges a producer to show them to its model, so ignoring them is conformant (`run-input.mdx:90-99`). Ignoring `forwardedProps` is conformant; dropping `context` breaks only a SHOULD.
- Unrecognised input members must be stripped with a warning, not rejected (`run-input.mdx:141-145`). `RunAgentInput` is a closed object in the schema, so validation must run on the stripped copy, and Eventiva's usual `onExcessProperty: 'error'` (for example `apps/server/src/http-action-batch.ts:174`) cannot apply at the top level.
- The AG-UI TypeScript client, which CopilotKit builds on, sends `tools`, `context`, `forwardedProps` and `state` on every run, with its message list minus activity messages and with tool results re-paired next to their calls (`sdks/typescript/packages/client/src/agent/agent.ts:621-655` at the pin). Verify-or-reject must compare against a stored projection built the same way. CopilotKit's main branch (unpinned) always adds `__copilotkitRequestId` to `forwardedProps` and attaches every registered frontend tool. Re-verify against a pinned release before building on this.
- Only inventory actions are tools: `ActionInventory` is refreshed per caller and no client-declared tool registry exists (`packages/contracts/src/inventory.ts:133-149`). A resume payload is never proof: "submitting a boolean or approval object is not proof" (`docs/identity.md:39`).

The fixture's verify-or-reject mode admits a CopilotKit-shaped input (history built from the run's own events as a stock client would hold it, a frontend tool, `forwardedProps` and an unknown member). It rejects a replayed history with a forged tool call, client-only tools without history, the hostile input and a forged resume.

## Q5: Is AG-UI worth a third surface beside MCP and ACP?

On repository evidence alone the spike would defer: the approved surface set is "Agents, HTTP, MCP, ACP" (`docs/architecture/eventiva-platform-and-marketplace.md:44-49`), neither MCP nor ACP code exists on main, and no planning document names an AG-UI client. The closest precedent, the A2UI evaluation, parked that spike until inbound MCP and the Rambo adapter exist (`docs/planning/decisions.md:31`).

The owner has since decided to build it, for inbound community interoperability as much as outbound. Which client first:

| Candidate                                                      | Role toward Eventiva                                                                                                                                                                                                            | Fit                                                                                                                                                                                                                                 |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CopilotKit (an integrator's `CopilotRuntime` plus `HttpAgent`) | AG-UI client of Eventiva's outbound endpoint                                                                                                                                                                                    | First realistic consumer. The Zod and `@ag-ui/client` dependencies stay on the integrator's side                                                                                                                                    |
| Microsoft Agent Framework (`AGUIChatClient`)                   | AG-UI client                                                                                                                                                                                                                    | Second. Its Python client sends client tool metadata by default, which the filter must neutralise                                                                                                                                   |
| AWS Bedrock AgentCore                                          | Hosts AG-UI servers                                                                                                                                                                                                             | Not a client of Eventiva. It could host a community agent for the inbound direction                                                                                                                                                 |
| Slack and Teams                                                | Through a chat-platform AG-UI client. The listed first-party one is CopilotKit's Channels SDK, whose managed Slack and Teams connections run through CopilotKit Intelligence (CopilotKit-hosted, or self-hosted for enterprise) | Poor fit with the hosted relay, which would hold platform credentials and tenant events. A self-hosted relay or a custom client is possible, but Eventiva's own messaging-channel integrations (Plane EVE-286) are the better route |
