"""Mutation list for the EVE-337 fixture: every mutant must fail a named check.

Run with the same interpreter, packages and schema as the fixture:
    python3 -I agui_mapping_mutations.py SCHEMA_JSON

Each mutation replaces one exact snippet of agui_mapping_fixture.py in a
temporary copy (with expected-events.json beside it), runs the copy and
reads its failures. A mutant counts as killed only when a failure other than
the golden-output comparison appears, so the golden file cannot make a weak
check look strong. The script exits non-zero if any snippet is missing or
any mutant is not killed.
"""

import pathlib
import shutil
import subprocess
import sys
import tempfile

HERE = pathlib.Path(__file__).parent
GOLDEN = "output differs from expected-events.json"

MUTATIONS = [
    ("drop text id metadata", '"role": "assistant", "metadata": meta},', '"role": "assistant"},'),
    ("tool name without version", '"toolCallName": f"{part[\'action\']}@{part[\'version\']}",', '"toolCallName": part["action"] + "@1",'),
    ("leave text open", '{"type": "TEXT_MESSAGE_END", "messageId": part["messageId"]},', ""),
    ("leave reasoning message open", '{"type": "REASONING_MESSAGE_END", "messageId": part["id"]},', ""),
    ("activity delta before snapshot", 'elif tag == "Progress":\n            events.append(', 'elif tag == "Progress":\n            events.append({"type": "ACTIVITY_DELTA", "messageId": part["id"], "activityType": "eventiva.plan", "patch": []})\n            events.append('),
    ("surface sent inline", '"content": {"module": part["module"], "format": part["format"], "definitionRef": part["definitionRef"]},', '"content": "<schedule-diff/>",'),
    ("sources emptied", '"value": {"items": part["items"]}', '"value": {"items": []}'),
    ("decoder adds a part", "    return parts\n\n\ndef lifecycle_problems", "    return parts + parts[:1]\n\n\ndef lifecycle_problems"),
    ("accept client tools", 'neutralise(bool(run_input.get("tools")), "client_tools")', "pass"),
    ("trust client history", "if comparable(own) != comparable(message):", "if False:"),
    ("compare content only", 'COMPARED_MEMBERS = ("id", "role", "content", "toolCalls", "toolCallId")', 'COMPARED_MEMBERS = ("id", "role", "content")'),
    ("accept unknown interrupt", 'errors.append("eventiva.unknown_interrupt")', "pass"),
    ("allow uncovered interrupt", 'errors.append("eventiva.uncovered_interrupt")', "pass"),
    ("refuse every retry", 'if (entry["status"], entry.get("payload")) != record["answer"]:', "if True:"),
    ("skip approver check", 'if caller["kind"] != "human" or caller["subject"] != record["approver"]:', "if False:"),
    ("skip tenant check", 'if caller["tenant"] != record["tenant"]:', "if False:"),
    ("skip expiry check", 'if now >= record["expiresAt"]:', "if False:"),
    ("decline executes", 'if claim["status"] == "cancelled" or not claim["payload"]["approved"]:', 'if claim["status"] == "cancelled":'),
    ("key execution by AG-UI run", "original_key = lambda record: f\"{record['serverRunId']}:{record['stepIndex']}\"", "original_key = lambda record: f\"{len(actions.entries)}:{record['toolCallId']}\""),
    ("inbound runs an unoffered tool", 'target = offered.get(call["name"])', 'target = offered.get(call["name"]) or {"action": call["name"], "version": 1}'),
    ("inbound accepts a result for an owned call", 'elif not call.get("external"):', "elif False:"),
    ("inbound accepts a result for an unknown call", 'note(f"refused: agent-supplied result for unknown tool call {event[\'toolCallId\']}")', 'part({"_tag": "ToolResult", "id": event["messageId"], "messageId": event["messageId"], "callId": event["toolCallId"], "output": event["content"]})'),
    ("inbound keeps agent-authored user text", 'if event.get("role", "assistant") != "assistant":', "if False:"),
    ("inbound admits an unknown module", "if (module, fmt) not in modules:", "if False:"),
    ("inbound ignores a mismatched reference", 'if content.get("definitionRef", expected) != expected:', "if False:"),
    ("inbound drops the external origin", 'parts.append({**body, "origin": origin})', "parts.append(dict(body))"),
    ("inbound prompt becomes an approval", '"_tag": "ExternalPrompt", "id": interrupt["id"]', '"_tag": "ApprovalRequest", "id": interrupt["id"]'),
    ("inbound drops agent state", 'held["state"] = event["snapshot"]', "pass"),
    ("inbound without the agent-write floor", 'elif spec["sideEffect"] != "read" or spec["approval"] != "none":', 'elif spec["approval"] != "none":'),
    ("inbound answers before approval", 'if approver is None or approver["kind"] != "human" or approver["subject"] != outcome["onBehalfOf"]:', "if False:"),
    ("activity closes a chunk stream", 'CHUNK_PASSTHROUGH = {"RAW", "ACTIVITY_SNAPSHOT", "ACTIVITY_DELTA", "REASONING_ENCRYPTED_VALUE"}', 'CHUNK_PASSTHROUGH = {"RAW"}'),
    ("stock host loses sources", 'text = "Sources: " + "; ".join(item["title"] for item in event["value"]["items"])', "pass"),
    ("decoder keeps fallback text", 'if kind == "TEXT_MESSAGE_START" and "fallbackFor" in ids:', "if False:"),
    ("inbound refusal without notice", 'if text.startswith(("refused:", "dropped:")):', "if False:"),
    ("absent screen sent as nothing", 'return [{"description": description, "value": json.dumps({"available": False})}], [read]', "return [], [read]"),
    ("protected control offered to agent", 'invocable = sorted(set(controls) - definition["protected"])', "invocable = sorted(controls)"),
    ("host trusts the tool schema for protection", 'if target is None or "action" not in target or target["id"] in definition["protected"]:', 'if target is None or "action" not in target:'),
    ("agent write without approval", 'if SCREEN_ACTIONS[binding["action"]] == "write":', "if False:"),
    ("press uses agent input", 'binding = definition["bindings"][target["id"]]', 'binding = dict(definition["bindings"][target["id"]], input=call["args"])'),
    ("bound input sent to agent", '"humanOnly": human_only}},', '"humanOnly": human_only, "binding": definition["bindings"]}},'),
    ("host input ignored silently", "    if ignored:\n        message_id", "    if False:\n        message_id"),
    ("protected module exported as A2UI", '    if definition["protected"]:\n        return None', "    if False:\n        return None"),
    ("unmapped component dropped silently", """components.append({"id": name, "component": "Text", "text": f"{item['label']} is only available in Eventiva: {link}"})""", "pass"),
    ("A2UI claim trusts the handle alone", 'if node_id is None or user_action.get("sourceComponentId") != a2ui_name(node_id):', "if node_id is None:"),
    ("middleware click reaches the model", 'if str(message.get("name", "")).startswith(A2UI_ACTION_MESSAGE):', "if False:"),
    ("patch on a protected node applied", 'if target in view["protected"]:', "if False:"),
    ("skipped patch unreported", "skipped.append(patch)", "pass"),
    ("foreign repeated template accepted", 'if isinstance(component.get("children"), dict):', "if False:"),
    ("MCP Apps surface accepted", 'return "refused", ["MCP Apps surfaces run executable HTML"]', 'return "translatable", []'),
]


def main(argv):
    """Run every mutation and print one line per mutant; return a process exit code."""
    if not argv:
        sys.exit(__doc__)
    source = (HERE / "agui_mapping_fixture.py").read_text()
    survivors = []
    with tempfile.TemporaryDirectory() as work:
        shutil.copy(HERE / "expected-events.json", work)
        target = pathlib.Path(work) / "agui_mapping_fixture.py"
        for name, old, new in MUTATIONS:
            if source.count(old) != 1:
                survivors.append(name)
                print(f"MISSING  {name}: snippet found {source.count(old)} times")
                continue
            target.write_text(source.replace(old, new))
            result = subprocess.run([sys.executable, "-I", str(target), argv[0]], capture_output=True, text=True)
            named = [line[5:] for line in result.stdout.splitlines() if line.startswith("FAIL ") and GOLDEN not in line]
            if named:
                print(f"KILLED   {name}: {named[0][:110]}")
            else:
                survivors.append(name)
                print(f"SURVIVED {name}: exit {result.returncode}, {'raised' if 'Traceback' in result.stderr else 'golden only or passing'}")
    print(f"{len(MUTATIONS) - len(survivors)}/{len(MUTATIONS)} mutants killed by a named check")
    return 1 if survivors else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
