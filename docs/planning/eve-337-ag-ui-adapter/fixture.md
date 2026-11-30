# EVE-337 reference fixture

Part of the [EVE-337 spike record](README.md).

## The fixture

[`agui_mapping_fixture.py`](agui_mapping_fixture.py) with golden output [`expected-events.json`](expected-events.json), and [`agui_mapping_mutations.py`](agui_mapping_mutations.py), which reruns the mutation list. They are reference files, not a repository check. They were not ported to the TypeScript test stack because validating against the official JSON Schema needs a draft 2020-12 validator with `unevaluatedProperties` support (the schema's `$anchor` keywords are not used for resolution). The workspace has none as a direct dependency (ajv 8 reaches it only transitively through `@nx/vite`), so using one would be a new dependency under AI-12. An Effect Schema transcription would test Eventiva's own copy, not the official schema; that is EVE-352's job.

What it checks:

1. Outbound: the scripted turn (reasoning, text, two tool calls with results, sources, plan, declarative surface, approval) maps to 26 events; all are schema-valid; the adapter is deterministic across calls and does not mutate its input.
2. Negative controls: 9 malformed events and inputs are rejected, and AG-UI has no citation-like event type. With `--calibrate`, the validator agrees with AG-UI's own corpus on accept or reject (it does not compare the corpus's expected error keyword): 135 of 135 valid documents accepted and 84 of 84 invalid documents rejected, across 42 definitions.
3. Round trip: the 11 parts decode back unchanged and in order, with nothing added.
4. Lifecycle, by the fixture's own checker: every text message, reasoning span, reasoning message and tool call closes before its run ends; content arrives only for open items; an activity delta follows its snapshot; results and interrupts name real tool calls.
5. History filter: what a stock client holds after run 1 (built from the run's own events with a simplified reading of the AG-UI reference client, activity messages stripped) equals Eventiva's stored projection. Six run inputs then go through the strict, verify-or-reject and server-owned modes. The comparison covers id, role, content, tool calls and tool call id; a replayed history with a forged tool call is rejected. Every `RUN_ERROR` and the `MESSAGES_SNAPSHOT` restatement validate.
6. Resume: the first resume passes the filter, then consent and execution happen once under the interrupt and original-run keys. A retried resume under a new AG-UI run id passes the filter as a replay and executes nothing more, and a retry with a different answer is refused. Keying by the AG-UI run id instead gives two executions, an illustration of the rule rather than evidence about the runtime. Declines do not execute. An agent approving itself, another human, another tenant and an expired approval are refused.
7. Inbound: a dojo-style community stream over two runs (43 events, written for this fixture, all schema-valid) is translated and authorised as an external agent acting for the user. The offered read runs. The offered move pauses under the agent-write approval floor. Refused: the unoffered tool, the agent's results for a call Eventiva owns (also when translated one run at a time), the agent-authored user message, the inline surface, the unknown module, the mismatched reference and the malformed module id. A chunked message continues across an activity event. Eventiva's follow-up answers its two offered calls from its own executions (the gated one only after the human the agent acts for approves) and the unoffered call with an error. It also carries the agent's state back. The external interrupt stays an external prompt answered by a plain resume entry. Every refused or dropped item also becomes a notice part, and the run fails if one does not. With `--conformance`, all 48 AG-UI conformance streams that a client must complete translate without raising.
8. Layers 2 and 3 ([per-layer fidelity](layers.md)). Stock hosts get fallback text for each of the three Eventiva-only carriers, and Eventiva still decodes the same 11 parts. A foreign agent gets the masked screen as a schema-valid context entry and two tools; eight scripted calls cover a read, a write that waits for approval, presses by action name, with extra input, on a field and on a protected control, a press while offline and a read after revocation. Presses use the input kept in the definition, which never leaves Eventiva, and a protected control is refused even when the agent ignores the tool schema. A foreign host's context, state and tools are ignored with a notice and capabilities, and the next run is rejected unless the notice is stored. A module with a protected control is not exported as A2UI; another is lowered to the basic catalog with its unmapped node shown as text. Clicks resolve only through a handle issued on an emitted surface, and the A2UI middleware's click message, which the filter admits as user text, is intercepted. View patches refuse a protected target and report a removed one. A foreign A2UI surface inside the approved subset is classified as translatable; one with a repeated template, an unapproved component and an unoffered action, and an MCP Apps surface, are refused with reasons.

Each of the 49 mutations in `agui_mapping_mutations.py` fails at least one named check; the golden comparison does not count. Examples: dropping the id metadata, leaving a reasoning message open, sending a delta before its snapshot, keying execution by the AG-UI run id, skipping the approver, tenant or expiry check, letting a decline execute, comparing history by content only, and, inbound, running an unoffered tool, accepting a forged result, turning an external prompt into an approval, removing the agent-write floor or letting an activity event close a chunk stream, and, for layers 2 and 3, dropping a fallback, offering a protected control, pressing with agent input, sending bound input to the agent, ignoring host input silently, exporting a protected module as A2UI, trusting a click's handle alone, letting the middleware click reach the model or applying a patch to a protected node.

Run it (Python 3.11 or later; `jsonschema` and `referencing` are not Eventiva dependencies, so use a throwaway environment):

```sh
git clone --filter=blob:none --no-checkout https://github.com/ag-ui-protocol/ag-ui /tmp/ag-ui
git -C /tmp/ag-ui checkout 93d5833531cfa62ce5eb596dbea53ae01dbe3b80 -- spec/1.0
uv run --no-project --with jsonschema==4.25.1 --with referencing==0.36.2 python -I \
    docs/planning/eve-337-ag-ui-adapter/agui_mapping_fixture.py /tmp/ag-ui/spec/1.0/schema.json \
    --calibrate /tmp/ag-ui/spec/1.0/fixtures --conformance /tmp/ag-ui/spec/1.0/conformance/streams
uv run --no-project --with jsonschema==4.25.1 --with referencing==0.36.2 python -I \
    docs/planning/eve-337-ag-ui-adapter/agui_mapping_mutations.py /tmp/ag-ui/spec/1.0/schema.json
```

The script refuses a schema whose sha256 differs from the pin; the corpus directories are not digest-checked. After a deliberate change, rerun with `--write-expected` and format the golden file with `node --run format`.

What it does not prove:

- That a real AG-UI client (CopilotKit, `HttpAgent`) renders the stream as intended. The client view is a simplified reading of the reference reducer; tool-result re-pairing and multi-turn threads are not exercised.
- That Eventiva's runtime keeps exactly-once. The ledgers and the pending-interrupt record are stand-ins for ActionHost receipts and records that do not exist on main.
- That the inbound translation is a conforming AG-UI consumer. It has no stage that fails a run on fatal sequence violations, the 20 conformance streams a client must fail are not run, expected messages and state are not compared, `STATE_DELTA` is counted rather than applied, and encrypted reasoning is stored but not returned on the named message.
- That the native chat renders inbound parts. That belongs to EVE-352's acceptance on Android and web.
- That layers 2 and 3 work on a real host. The projections are hand-written in the `UiProjection` shape, not produced by the registry; views and patches are modelled from planning; the A2UI surfaces follow the middleware source and recorded traces but are not validated against an A2UI schema or rendered; and no foreign model was run, so whether one reads the context is untested.
