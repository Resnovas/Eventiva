#!/usr/bin/env python3
"""EVE-370 live harness: test the Jev box assumptions against the real APIs.

Commands (run from this folder, standard library only):

  python3 -I -B harness.py preflight     which credential variables are set
  python3 -I -B harness.py plan          every planned call, no network
  python3 -I -B harness.py run           run the plan, append redacted raw results
  python3 -I -B harness.py run --mock    same plan against the local stub (not evidence)
  python3 -I -B analyse.py               raw results to summary.json and summary.md

Rules the code enforces:

* Each call names one credential: TypeSafe direct uses TYPESAFE_API_KEY, both
  gateway routes use AI_GATEWAY_API_KEY. A 401 or 403 stops every later call
  on that credential. Only 429, 529, 5xx and network errors are retried, on
  the same route and key; nothing ever moves to another route or key.
* Payer gate (AI-PAY-1): after the first successful gateway call, its
  generation is looked up. Unless the gateway reports is_byok false (billed
  to the named gateway key's credits), every later gateway call is skipped.
* Every record is scrubbed whole before it is written or printed
  (transport.Vault); images are stored as size and digest only.
* The spend guard stops the run before the recorded spend passes the cap
  (default 5 USD, per the EVE-370 brief).
* A call counts as done only when it got a definite API answer (200, or a
  4xx other than 401, 403, 408 and 429), so a rerun resumes without paying
  twice and retries anything left unanswered.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import random
import sys
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import codec  # noqa: E402
import gen_images  # noqa: E402
import transport  # noqa: E402

RESULTS = HERE / "results"
GROUND_TRUTH = HERE / "ground-truth.json"
DEFAULT_CAP_USD = 5.0
# Deliberately pessimistic per-call estimate for the guard: about 24k input
# tokens at the documented Jev price, far above a 640x400 image request.
ESTIMATE_USD = 0.001
MAX_WAIT_S = 120.0
RATE_STATUSES = {429, 529}
NOT_DEFINITE_4XX = {401, 403, 408, 429}
# Gateway follow-up calls need box to have worked on /typesafe with or without the header.
GW_BOX_OK = ("t1-gwts-box", "t1-gwts-box-noheader")
PAYER_POLL_S = 90.0


@dataclass
class Call:
    call_id: str
    test: str
    route: str
    pin: str
    header: bool
    questions: list[dict]
    image: bytes | None = None
    case_id: str | None = None
    run: int | None = None
    expect: str = ""
    requires: tuple[str, ...] = ()  # any one of these call ids must have answered fully first
    model: str | None = None  # send this model id verbatim instead of the pin mapping
    retry_network: bool = True
    timeout: float = 120.0
    meta: dict = field(default_factory=dict)


def definite(status: int) -> bool:
    return status == 200 or (400 <= status < 500 and status not in NOT_DEFINITE_4XX)


# ------------------------------------------------------------------ the plan


def load_cases() -> list[dict]:
    return json.loads(GROUND_TRUTH.read_text())["cases"]


def case_png(case: dict) -> bytes:
    return (HERE / case["file"]).read_bytes()


def case_questions(case: dict) -> list[dict]:
    """The paired request used for tests 3, 4 and 5 (and route parity)."""
    return [
        codec.box_q("target_box", case["target"]),
        codec.noul_q("target_present", case["presence_question"]),
        codec.count_q("target_count", case["target"]),
    ]


def probe_png(width: int, height: int, noise: bool, bit16: bool = False, alpha: bool = False) -> tuple[bytes, list[int] | None]:
    """A runtime-only image for the size probes.

    8-bit probes carry one red circle so the box can still be scored. 16-bit
    noise probes exist only to reach the 16 MiB per-file limit at the largest
    valid dimensions, so they carry no target.
    """
    rng = random.Random(370)
    if bit16:
        channels = 4 if alpha else 3
        rows = [bytearray(rng.randbytes(width * channels * 2)) for _ in range(height)]
        return gen_images.encode_png(width, height, rows, bit_depth=16, alpha=alpha, level=1), None
    if noise:
        canvas = gen_images.Canvas(width, height, [bytearray(rng.randbytes(width * 3)) for _ in range(height)])
    else:
        canvas = gen_images.light(width, height)
    r = max(8, min(width, height) // 8)
    box = gen_images.circle(canvas, width * 0.3, height * 0.35, r, gen_images.RED)
    return gen_images.encode_png(width, height, canvas.rows, level=1 if noise else 9), box


def build_plan(runs: int) -> list[Call]:
    cases = {c["id"]: c for c in load_cases()}
    c01 = cases["c01_single_circle"]
    img = case_png(c01)
    paired = [codec.box_q("target_box", "red circle"), codec.noul_q("target_present", "Is there a red circle in `image`?")]
    box_only = [codec.box_q("target_box", "red circle")]
    text_noul = [codec.noul_q("target_present", "Is there a red circle in `image`?")]
    gw_text = ("t1-gwts-text-control",)
    plan: list[Call] = []

    # Test 1: route. Controls first, so a key or route failure is told apart from a box failure.
    plan += [
        Call("t1-direct-box", "t1", "direct", "jev-1.14.0", True, paired, img, c01["id"], expect="200 with a box"),
        Call("t1-gwts-text-control", "t1", "gateway-typesafe", "jev-1.14.0", False, text_noul, None, expect="200; proves key, route and payer"),
        Call("t1-gwts-box", "t1", "gateway-typesafe", "jev-1.14.0", True, paired, img, c01["id"], requires=gw_text, expect="unknown: is the header forwarded?"),
        Call("t1-gwts-box-noheader", "t1", "gateway-typesafe", "jev-1.14.0", False, paired, img, c01["id"], requires=gw_text, expect="unknown: does the gateway add the header?"),
        Call("t1-gwdec-text-control", "t1", "gateway-decisions", "jev-1.14.0", False, text_noul, None, requires=gw_text, expect="200; proves the route"),
        Call("t1-gwdec-box-noimage", "t1", "gateway-decisions", "jev-1.14.0", False, box_only, None, requires=gw_text, expect="400: box not a /v1/decisions type"),
        Call("t1-gwdec-box-image", "t1", "gateway-decisions", "jev-1.14.0", False, paired, img, c01["id"], requires=gw_text, expect="400 per questions table; migration table says box maps to box"),
        Call("t1-gwdec-box-image-header", "t1", "gateway-decisions", "jev-1.14.0", True, paired, img, c01["id"], requires=gw_text, expect="as above, with the header"),
        Call("t1-gwdec-pred-image-pinned", "t1", "gateway-decisions", "jev-1.14.0", False, text_noul, img, c01["id"], requires=gw_text, expect="200: jev-1.14.0 lists image input"),
        Call("t1-gwdec-pred-image-pinned-header", "t1", "gateway-decisions", "jev-1.14.0", True, text_noul, img, c01["id"], requires=gw_text, expect="tells a missing upstream header from no image support"),
        Call("t1-gwdec-pred-image-alias", "t1", "gateway-decisions", "jev-latest", False, text_noul, img, c01["id"], requires=gw_text, expect="400: typesafe-ai/jev is text only"),
    ]
    # Route parity: one run per case through the gateway's /typesafe, only if box works there.
    for cid, case in cases.items():
        plan.append(Call(f"t1-parity-{cid}", "t1", "gateway-typesafe", "jev-1.14.0", True, case_questions(case),
                         case_png(case), cid, run=0, expect="same answer shape as direct", requires=GW_BOX_OK,
                         meta={"header_follows_gateway": True}))

    # Test 2: opt-in matrix, box question only, on both native-shaped routes.
    for route in ("direct", "gateway-typesafe"):
        for pin in ("jev-1.14.0", "jev-preview", "jev-latest", "jev-1.13.0"):
            for header in (True, False):
                for with_image in (True, False):
                    tag = f"{'hdr' if header else 'nohdr'}-{'img' if with_image else 'noimg'}"
                    plan.append(Call(f"t2-{route}-{pin}-{tag}", "t2", route, pin, header, box_only,
                                     img if with_image else None, c01["id"] if with_image else None,
                                     expect="answers only with a 1.14 model, the header and an image",
                                     requires=gw_text if route == "gateway-typesafe" else ()))
    # The gateway's TypeSafe page says only the base URL and key change, so also send native ids verbatim.
    for native in ("jev-1.14.0", "jev-latest", "jev-preview", "jev-1.13.0"):
        plan.append(Call(f"t2-gateway-typesafe-native-{native}-hdr-img", "t2", "gateway-typesafe", native, True, box_only,
                         img, c01["id"], model=native, requires=gw_text,
                         expect="unknown: does /typesafe accept TypeSafe ids?"))
    plan += [
        Call("t2-direct-control-noul-image-nohdr", "t2", "direct", "jev-1.14.0", False, text_noul, img, c01["id"], expect="400: images need the header"),
        Call("t2-direct-control-noul-image-1.13", "t2", "direct", "jev-1.13.0", True, text_noul, img, c01["id"], expect="200: 1.13 reads images"),
    ]

    # Tests 3, 4, 5: every case, `runs` times, direct and pinned. Run-major order spreads drift.
    for r in range(1, runs + 1):
        for cid, case in cases.items():
            plan.append(Call(f"t5-{cid}-r{r:02d}", "t5", "direct", "jev-1.14.0", True, case_questions(case),
                             case_png(case), cid, run=r, expect="box + presence + count"))

    # Test 6: size limits at the documented edges (280..1568 px per side, 16 MiB per file).
    probes = [
        ("min-280x280", 280, 280, False, False, False, "200"),
        ("under-279x280", 279, 280, False, False, False, "400 or 413"),
        ("max-1568x1568", 1568, 1568, False, False, False, "200"),
        ("over-1569x1568", 1569, 1568, False, False, False, "413"),
        ("max-noise-1568x1568", 1568, 1568, True, False, False, "200; 8-bit noise, about 7 MB"),
        ("noise16-rgb-1568x1568", 1568, 1568, True, True, False, "200; about 14.8 MiB, under the 16 MiB file limit"),
        ("noise16-rgba-1568x1568", 1568, 1568, True, True, True, "413; about 19.8 MiB, over the 16 MiB file limit"),
    ]
    for route in ("direct", "gateway-typesafe"):
        for label, w, h, noise, bit16, alpha, expect in probes:
            plan.append(Call(f"t6-{route}-{label}", "t6", route, "jev-1.14.0", True, paired, None, None,
                             expect=expect, requires=GW_BOX_OK if route == "gateway-typesafe" else (),
                             retry_network=not noise, timeout=300.0 if noise else 120.0,
                             meta={"probe": {"label": label, "width": w, "height": h, "noise": noise,
                                             "bit16": bit16, "alpha": alpha},
                                   "header_follows_gateway": route == "gateway-typesafe"}))
    return plan


# ------------------------------------------------------------------ records


def raw_path(out: Path, test: str) -> Path:
    return out / "raw" / f"{test}.jsonl"


def all_records(out: Path) -> list[dict]:
    recs = []
    for path in sorted((out / "raw").glob("t*.jsonl")):
        recs += transport.read_jsonl(path)
    return recs


def done_calls(out: Path) -> dict[str, dict]:
    """Calls whose last attempt got a definite API answer."""
    found: dict[str, dict] = {}
    for rec in all_records(out):
        if rec.get("call_id") and not rec.get("skipped") and "response" in rec:
            if definite(rec["response"]["status"]):
                found[rec["call_id"]] = rec
            else:
                found.pop(rec["call_id"], None)
    return found


def materialise_image(call: Call) -> tuple[bytes | None, dict]:
    if call.meta.get("probe"):
        p = call.meta["probe"]
        png, box = probe_png(p["width"], p["height"], p["noise"], p["bit16"], p["alpha"])
        return png, {"probe": p, "probe_box": box, "png_bytes": len(png)}
    return call.image, ({"png_bytes": len(call.image)} if call.image else {})


def skip(out: Path, call: Call, reason: str, stats: dict) -> None:
    transport.append_jsonl(raw_path(out, call.test), {"call_id": call.call_id, "test": call.test, "route": call.route,
                                                      "case_id": call.case_id, "skipped": reason})
    stats["skipped"][reason] = stats["skipped"].get(reason, 0) + 1


# ------------------------------------------------------------------ payer gate


def verify_payer(out: Path, base: str, vault: transport.Vault, generation_id: str, call_id: str) -> str | None:
    """AI-PAY-1: is the first gateway call billed to the gateway key's credits?

    Returns None when verified (is_byok false), else the reason to stop all
    gateway calls. Read-only and free.
    """
    hdrs = {"Authorization": f"Bearer {vault.key('gateway')}", "Accept": "application/json"}
    deadline = time.monotonic() + PAYER_POLL_S
    while True:
        resp = transport.send("GET", f"{base.rstrip('/')}/v1/generation?id={generation_id}", hdrs, None)
        if resp.status == 200 or time.monotonic() > deadline:
            break
        time.sleep(3)
    data = resp.body.get("data") if isinstance(resp.body, dict) else None
    rec = {"kind": "payer_gate", "call_id": call_id, "id": generation_id, "status": resp.status,
           "body": resp.body, "at": dt.datetime.now(dt.timezone.utc).isoformat()}
    transport.append_jsonl(out / "raw" / "billing.jsonl", vault.scrub(rec))
    if resp.status != 200 or not isinstance(data, dict):
        return f"payer unverified: generation lookup for {call_id} returned {resp.status}"
    if data.get("is_byok") is not False:
        return f"payer is not the gateway key's credits: is_byok={data.get('is_byok')!r} on {call_id}"
    return None


def _payer_verified(out: Path) -> bool:
    gates = [r for r in transport.read_jsonl(out / "raw" / "billing.jsonl") if r.get("kind") == "payer_gate"]
    if not gates or gates[-1].get("status") != 200:
        return False
    body = gates[-1].get("body")
    data = body.get("data") if isinstance(body, dict) else None
    return isinstance(data, dict) and data.get("is_byok") is False


# ------------------------------------------------------------------ running


def execute(plan: list[Call], out: Path, bases: dict[str, str], vault: transport.Vault,
            guard: transport.SpendGuard, delay: float, only: set[str] | None) -> dict:
    done = done_calls(out)
    stats: dict = {"sent": 0, "skipped_done": 0, "skipped": {}, "stopped": None}
    blocked: dict[str, str] = {}  # credential -> reason (401/403)
    payer: dict = {"state": "verified" if _payer_verified(out) else None, "reason": None}
    for call in plan:
        if only and call.test not in only:
            continue
        if call.call_id in done:
            stats["skipped_done"] += 1
            continue
        route = codec.ROUTES[call.route]
        if route.credential in blocked:
            skip(out, call, f"credential stopped: {blocked[route.credential]}", stats)
            continue
        if route.credential == "gateway" and payer["state"] == "blocked":
            skip(out, call, payer["reason"], stats)
            continue
        if call.requires:
            done = done_calls(out)
            ok_prior = [c for c in call.requires if done.get(c, {}).get("ok")]
            if not ok_prior:
                skip(out, call, f"requires one of {list(call.requires)} to answer fully", stats)
                continue
            if call.meta.get("header_follows_gateway"):
                # Send the header only if box worked with it on /typesafe.
                call.header = "t1-gwts-box" in ok_prior
        model = call.model or codec.PINS[call.route][call.pin]
        image, image_meta = materialise_image(call)
        body = codec.encode(route, model, call.questions, image)
        url = bases[route.credential].rstrip("/") + route.path
        attempt, ok, parsed = 0, False, None
        while True:
            attempt += 1
            try:
                guard.check(ESTIMATE_USD)
            except transport.SpendCapReached as exc:
                stats["stopped"] = str(exc)
                return stats
            try:
                key = vault.key(route.credential)
            except (transport.MissingCredential, transport.InvalidCredential) as exc:
                stats["stopped"] = str(exc)
                return stats
            hdrs = codec.headers(route, key, call.header)
            started = dt.datetime.now(dt.timezone.utc).isoformat()
            resp = transport.send("POST", url, hdrs, body, timeout=call.timeout)
            stats["sent"] += 1
            parsed = codec.parse(call.route, resp.body) if resp.status == 200 else None
            missing = codec.answers_complete(parsed, call.questions) if parsed is not None else None
            ok = resp.status == 200 and not missing and resp.error is None
            if resp.status == 200:
                cost, source = codec.cost_of(call.route, parsed, resp.headers)
                ledger_usd, ledger_source = (cost, source) if cost is not None else (ESTIMATE_USD, "estimate: no usable cost in response")
            elif resp.status == 0 or resp.status >= 500:
                cost, source = None, "unknown: no answer, may have been charged"
                ledger_usd, ledger_source = ESTIMATE_USD, source
            else:
                cost, source = 0.0, "no charge expected (4xx)"
                ledger_usd, ledger_source = 0.0, source
            guard.record(ledger_usd, ledger_source, call.call_id, route.credential)
            rate_limited = resp.status in RATE_STATUSES
            transient = resp.status == 0 or (resp.status >= 500 and not rate_limited)
            retry = (rate_limited and attempt < 5) or (transient and call.retry_network and attempt < 2)
            if resp.status == 0:
                error = f"network: {resp.error}"
            elif resp.status == 200 and resp.error is None:
                error = None if not missing else f"200 without a usable answer for {missing}: " + codec.error_summary(resp.body, resp.raw_text)
            else:
                error = codec.error_summary(resp.body, resp.raw_text) + (f" ({resp.error})" if resp.error else "")
            rec = vault.scrub({
                "call_id": call.call_id, "test": call.test, "route": call.route, "attempt": attempt,
                "retryable": retry, "ok": ok, "missing_answers": missing,
                "credential_var": transport.CREDENTIALS[route.credential],
                "credential_source": vault.sources.get(route.credential),
                "case_id": call.case_id, "run": call.run, "pin": call.pin, "model_sent": model,
                "header": call.header, "image": image is not None, "image_meta": image_meta,
                "question_types": [q["type"] for q in call.questions], "expect": call.expect,
                "started_at": started, "latency_ms": round(resp.latency_ms, 1),
                "reused_connection": resp.reused_connection,
                "request": {"method": "POST", "url": url, "headers": vault.redact_headers(hdrs),
                            "body": transport.summarise_images(body)},
                "response": {"status": resp.status, "headers": vault.redact_headers(resp.headers),
                             "body": resp.body,
                             "text": vault.scrub_text(resp.raw_text)[:2000] if resp.body is None else None,
                             "network_error": resp.error},
                "parsed": parsed, "cost_usd": cost, "cost_source": source, "error": error,
            })
            transport.append_jsonl(raw_path(out, call.test), rec)
            print(f"{rec['call_id']:52s} {rec['response']['status']:>3} {'ok' if rec['ok'] else '--'} "
                  f"{rec['latency_ms']:7.0f} ms  {(rec['error'] or '')[:70]}", flush=True)
            if resp.status in (401, 403):
                blocked[route.credential] = f"{resp.status} on {call.call_id}"
                stats["stopped"] = f"credential {transport.CREDENTIALS[route.credential]} got {resp.status}"
            if not retry:
                break
            fallback = 2.0 ** attempt
            time.sleep(transport.retry_after_seconds(resp.headers, fallback, MAX_WAIT_S) if rate_limited else fallback)
        if route.credential == "gateway" and payer["state"] is None and ok:
            gid = ((parsed or {}).get("gateway") or {}).get("generationId")
            reason = verify_payer(out, bases["gateway"], vault, gid, call.call_id) if gid else \
                f"payer unverified: no generationId on {call.call_id}"
            payer.update(state="blocked" if reason else "verified", reason=reason)
            if reason:
                print(f"gateway calls stopped: {reason}", flush=True)
                stats["stopped"] = reason
        if delay:
            time.sleep(delay)
    return stats


def billing_snapshot(out: Path, base: str, vault: transport.Vault, stage: str) -> None:
    """Gateway credits balance and lifetime spend. Read-only and free."""
    hdrs = {"Authorization": f"Bearer {vault.key('gateway')}", "Accept": "application/json"}
    resp = transport.send("GET", base.rstrip("/") + "/v1/credits", hdrs, None)
    transport.append_jsonl(out / "raw" / "billing.jsonl", vault.scrub(
        {"kind": "credits", "stage": stage, "status": resp.status, "body": resp.body,
         "at": dt.datetime.now(dt.timezone.utc).isoformat()}))


def generation_lookups(out: Path, base: str, vault: transport.Vault) -> None:
    """Per-generation cost and is_byok for every successful gateway call."""
    hdrs = {"Authorization": f"Bearer {vault.key('gateway')}", "Accept": "application/json"}
    for gid in gateway_generation_ids(out):
        for attempt in range(6):
            resp = transport.send("GET", base.rstrip("/") + f"/v1/generation?id={gid}", hdrs, None)
            if resp.status == 200:
                break
            time.sleep(3 + 3 * attempt)  # usage events land asynchronously
        transport.append_jsonl(out / "raw" / "billing.jsonl", vault.scrub(
            {"kind": "generation", "id": gid, "status": resp.status, "body": resp.body}))


def gateway_generation_ids(out: Path) -> list[str]:
    ids = []
    for rec in all_records(out):
        if rec.get("response", {}).get("status") == 200:
            gw = (rec.get("parsed") or {}).get("gateway") or {}
            if gw.get("generationId"):
                ids.append(gw["generationId"])
    have = {r["id"] for r in transport.read_jsonl(out / "raw" / "billing.jsonl")
            if r.get("kind") == "generation" and r.get("status") == 200}
    return [i for i in dict.fromkeys(ids) if i not in have]


def list_models(out: Path, bases: dict[str, str], vault: transport.Vault) -> None:
    """Free model listings on each native route, recorded once per run."""
    for credential, path in (("typesafe", "/v1/models"), ("gateway", "/typesafe/v1/models")):
        hdrs = {"Authorization": f"Bearer {vault.key(credential)}", "Accept": "application/json"}
        resp = transport.send("GET", bases[credential].rstrip("/") + path, hdrs, None)
        transport.append_jsonl(out / "raw" / "models.jsonl", vault.scrub(
            {"credential_var": transport.CREDENTIALS[credential], "path": path, "status": resp.status,
             "body": resp.body, "at": dt.datetime.now(dt.timezone.utc).isoformat()}))


# ---------------------------------------------------------------- commands

SETUP_HELP = """\
Set the credentials in the shell T3 Code launches from, then restart the thread:
  export TYPESAFE_API_KEY=...      (TypeSafe console API key)
  export AI_GATEWAY_API_KEY=...    (Vercel AI Gateway API key for the team that should pay)

or put the same KEY=value lines in a gitignored .env.local at the repository
root or in this folder. Never paste a key into chat, Plane or the PR.
"""


def cmd_preflight(_args) -> int:
    status = transport.credential_status()
    for var, state in status.items():
        print(f"{var}: {state}")
    bad = [v for v, s in status.items() if not s.startswith("set")]
    if bad:
        print(f"\nNot usable: {', '.join(bad)}\n\n{SETUP_HELP}")
        return 2
    if not transport.credentials_distinct():
        print("\nBoth variables hold the same value. Each route must run on its own key (AI-PAY-1).")
        return 2
    return 0


def cmd_plan(args) -> int:
    plan = build_plan(args.runs)
    by: dict[tuple[str, str], int] = {}
    for call in plan:
        by[(call.test, call.route)] = by.get((call.test, call.route), 0) + 1
    for call in plan:
        model = call.model or codec.PINS[call.route][call.pin]
        has_image = bool(call.image or call.meta.get("probe"))
        print(f"{call.call_id:52s} {call.route:18s} {model:24s} "
              f"hdr={'y' if call.header else 'n'} img={'y' if has_image else 'n'}  {call.expect}")
    print()
    for (test, route), n in sorted(by.items()):
        print(f"{test} {route:18s} {n:4d} calls")
    print(f"total {len(plan)} calls; guard estimate {len(plan) * ESTIMATE_USD:.3f} USD "
          f"(pessimistic; the documented price is 0.042 USD per million input tokens)")
    return 0


def cmd_run(args) -> int:
    only = set(args.tests.split(",")) if args.tests else None
    plan = build_plan(args.runs)
    server = None
    if args.mock:
        import mock_server

        out = Path(args.out) if args.out else Path(tempfile.mkdtemp(prefix="eve370-mock-"))
        if out.resolve() == RESULTS.resolve():
            print("refusing to write mock output into results/: it is not evidence", file=sys.stderr)
            return 2
        server, base = mock_server.start(echo=args.mock_echo)
        vault = mock_server.MockVault()
        bases = {"typesafe": base, "gateway": base}
    else:
        if cmd_preflight(args) != 0:
            return 2
        out = Path(args.out) if args.out else RESULTS
        vault = transport.Vault()
        bases = dict(codec.BASES)
    guard = transport.SpendGuard(out / "ledger.jsonl", args.cap)
    print(f"output: {out}  cap: {args.cap} USD  spent so far: {guard.spent():.6f} USD")
    gateway_used = any(codec.ROUTES[c.route].credential == "gateway" for c in plan if not only or c.test in only)
    stats: dict = {"stopped": "did not start"}
    try:
        list_models(out, bases, vault)
        if gateway_used:
            billing_snapshot(out, bases["gateway"], vault, "before")
        stats = execute(plan, out, bases, vault, guard, args.delay, only)
    finally:
        # Billing evidence is collected even when the run stops early.
        if gateway_used:
            generation_lookups(out, bases["gateway"], vault)
            billing_snapshot(out, bases["gateway"], vault, "after")
        transport.close_all()
        print(json.dumps(stats))
        print(f"spent: {guard.spent():.6f} USD")
        if server:
            server.shutdown()
            server.server_close()
            print(f"mock output in {out}")
    return 1 if stats.get("stopped") else 0


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("preflight").set_defaults(fn=cmd_preflight)
    p = sub.add_parser("plan")
    p.add_argument("--runs", type=int, default=10)
    p.set_defaults(fn=cmd_plan)
    r = sub.add_parser("run")
    r.add_argument("--runs", type=int, default=10)
    r.add_argument("--tests", help="comma list of t1,t2,t5,t6 (default all)")
    r.add_argument("--cap", type=float, default=DEFAULT_CAP_USD)
    r.add_argument("--delay", type=float, default=0.25, help="seconds between calls")
    r.add_argument("--out", help="output folder (default results/, or a temp folder with --mock)")
    r.add_argument("--mock", action="store_true", help="run against the local stub server")
    r.add_argument("--mock-echo", action="store_true", help=argparse.SUPPRESS)  # stub echoes keys in 401s (redaction test)
    r.set_defaults(fn=cmd_run)
    args = parser.parse_args(argv)
    return args.fn(args)


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
