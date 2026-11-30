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
