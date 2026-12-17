# Agent tool-call analytics

Use tool-call spans to see which tools agent runs call, how long each call
takes and whether it succeeded, without exporting what the tool received or
returned. This is analytics metadata, not the run's output stream or audit
evidence ([ADR-0007](adr/0007-cluster-workflows-and-agent-runs.md), decision 7).

Owner decision, 10 Dec 2026 ([EVE-371](https://linear.app/resnovas/issue/EVE-371)): analytics are allow-listed
metadata only. Redacted payload analytics are deferred, not approved.

## What the telemetry record holds

Each `Action` step of an agent run executes inside one `gen_ai.execute_tool`
span. The minimized telemetry record that reaches the deployment's
`TelemetrySink` carries only:

| Eventiva record field               | OpenTelemetry GenAI                    | PostHog LLM analytics                          |
| ----------------------------------- | -------------------------------------- | ---------------------------------------------- |
| `code` `gen_ai.execute_tool`        | span for operation `execute_tool`      | `$ai_span` event                               |
| `gen_ai.operation.name`             | `gen_ai.operation.name` `execute_tool` | identifies the tool span                       |
| `gen_ai.tool.type` `function`       | `gen_ai.tool.type`                     | span property                                  |
| `gen_ai.tool.name`, when approved   | `gen_ai.tool.name`                     | `$ai_span_name`                                |
| `durationMs`                        | span start and end                     | `$ai_latency` (seconds)                        |
| `outcome` `succeeded` or `failed`   | span status                            | `$ai_is_error`                                 |
| `error.type`, on failure            | `error.type`                           | `$ai_error` (closed class only)                |
| `traceId`, `spanId`, `parentSpanId` | trace and span identifiers             | `$ai_trace_id`, `$ai_span_id`, `$ai_parent_id` |

`error.type` is one closed class: `denied`, `unavailable`, `stale` or
OpenTelemetry's `_OTHER` fallback. The OpenTelemetry display name would be
`execute_tool <tool>`; Eventiva exports the static code so a span name can never
carry a user-supplied string.

The PostHog column names the LLM analytics property each field corresponds to
when PostHog ingests the OpenTelemetry span. It is a mapping for consumers, not
Eventiva code, and it has not been run against a live PostHog project.

## External export

Owner decision, 16 Dec 2026: the governed export ([telemetry export](telemetry-export.md))
forwards the four GenAI attributes of a `gen_ai.execute_tool` span whenever
export is enabled. The separate flag `telemetry.export.tool-call-attributes`
(PostHog alias `eventiva-telemetry-export-tool-call-attributes`) defaults on,
so it follows `telemetry.export.enabled`; set it off to send tool-call spans
without attributes again. It grants nothing on its own: consent, opt-in, the
export flag and the live release authority still gate every record.

Both the governed sink and the OTLP encoder decode the attribute set strictly
against `ToolCallAttributes`. A set with any other key or value leaves with no
attributes, and every other record still drops all of its attributes. External
backends receive the span code, the four attributes, timing, the succeeded or
failed status and the trace, span and parent identifiers. PostHog LLM analytics
receives them through the OTLP trace export; the PostHog event export still
sends no attributes.

## What never leaves

- Tool inputs and outputs, raw or redacted (`gen_ai.tool.call.arguments`,
  `gen_ai.tool.call.result`, PostHog `$ai_input_state` and `$ai_output_state`).
- Previews, denial reasons, error messages, causes and stack traces.
- Screen or context content, conversation or transcript history, and secrets.
- Run, tenant, principal, session, entity and call identifiers
  (`gen_ai.tool.call.id`, `gen_ai.conversation.id`).
- A tool name that is not a canonical action name, or not on the allow-list.

Two independent gates enforce the tool name. The source records it only when it
matches `ToolCallName` (a canonical dotted action name of at most 96
characters). The central telemetry layer then exports it only when the
deployment policy lists that exact value. Every other attribute is dropped by
the same layer, and the span's Exit value never reaches the exporter.

Capture comes from the server's own Activity execution of the accepted,
tenant-stored run, never from client-sent history. A replayed Activity returns
its cached result and emits no span.

## Enable it

1. Merge `toolCallTelemetryPolicy(names)` from `apps/server/src/agent-run.ts`
   into the deployment's trusted `TelemetryPolicy`. It declares the span message
   and the exact allow-lists for the four attributes.
2. Pass registered action names only, at most 32 (the policy's per-dimension
   limit). Names that are not canonical are dropped.
3. Read the records from the deployment's `TelemetrySink`. Core has no PostHog
   dependency, and no PostHog-specific mapping exists.

No production composition installs this policy around agent runs yet, so
nothing is exported until a deployment opts in.

## Verify

- `apps/server/tests/agent-run.spec.ts` runs real ActionHost dispatch under the
  real minimizing telemetry layer. It proves the exported tool-call records hold
  exactly the metadata above, and that no tool input or output canary, denial
  text, unapproved or non-canonical name, run, tenant, subject, session or entity
  identifier appears in any exported record.
- `tests/contracts/src/telemetry.spec.ts` proves `ToolCallAttributes` rejects
  argument, result, identifier and free-text dimensions.

## Open decisions for Jonathan

- Retention periods for exported analytics.
- Egress of analytics or tool data to external agents (EVE-358).
- Whether to approve a pseudonymous run identifier, so calls can be grouped by
  run; sizes, token counts and cost (the model port reports no usage yet).
- Redacted payload analytics, deferred on 10 Dec 2026.
- Any per-tenant analytics policy.
