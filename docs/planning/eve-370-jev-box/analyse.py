#!/usr/bin/env python3
"""Turn the harness's raw results into summary.json and summary.md.

  python3 -I -B analyse.py               reads results/raw, writes results/summary.*
  python3 -I -B analyse.py --out DIR     any other harness output folder

Every number in the report is recomputed from the redacted raw records, so
the analysis can be rerun or corrected without new calls. If any response
came from the local stub server, the report says so at the top and must not
be used as evidence. Surprising shapes are reported, never crashed on.
"""

from __future__ import annotations

import argparse
import json
import statistics
import sys
from collections import Counter, defaultdict
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import codec  # noqa: E402
import metrics  # noqa: E402
import transport  # noqa: E402

DOCUMENTED = ("xyxy", "unit", "top_left")  # docs.typesafe.ai/primitives/box: left, top, right, bottom in 0..1
HOSTS = {"direct": "api.typesafe.ai", "gateway": "ai-gateway.vercel.sh"}
PICK_MIN_IOU, PICK_MARGIN = 0.3, 0.1
EXPECTED_RUNS = 10
BOX_TYPE_ERRORS = (ValueError, TypeError)


def load(out: Path) -> tuple[dict[str, dict], list[dict], list[dict]]:
    """Final record per call (a later real record beats a skip), all attempts, billing."""
    final: dict[str, dict] = {}
    attempts: list[dict] = []
    for path in sorted((out / "raw").glob("t*.jsonl")):
        for rec in transport.read_jsonl(path):
            if "response" in rec:
                attempts.append(rec)
                if rec.get("retryable"):
                    continue
            elif rec.get("call_id") in final and "response" in final[rec["call_id"]]:
                continue  # a skip never hides a real answer
            final[rec["call_id"]] = rec
    for rec in final.values():
        if rec.get("response", {}).get("status") == 200:
            rec["parsed"] = codec.parse(rec["route"], rec["response"].get("body"))
    return final, attempts, transport.read_jsonl(out / "raw" / "billing.jsonl")


def is_mock(records: dict[str, dict]) -> bool:
    return any("x-mock-server" in {k.lower() for k in (r.get("response", {}).get("headers") or {})}
               for r in records.values())


def call_row(rec: dict) -> dict:
    if "response" not in rec:
        return {"call": rec["call_id"], "route": rec.get("route"), "status": "skipped", "ok": None, "detail": rec.get("skipped")}
    return {
        "call": rec["call_id"], "route": rec["route"], "model": rec.get("model_sent"),
        "header": rec.get("header"), "image": rec.get("image"), "status": rec["response"]["status"],
        "ok": rec.get("ok"), "detail": rec.get("error") or answer_digest(rec), "expect": rec.get("expect", ""),
        "latency_ms": rec.get("latency_ms"),
    }


def answer_digest(rec: dict) -> str:
    parsed = rec.get("parsed") or {}
    bits = []
    for name, a in (parsed.get("answers") or {}).items():
        if a["type"] == "box":
            bits.append(f"{name}: box {json.dumps(a.get('box'))} conf {a.get('confidence')}")
        elif a["type"] in ("noul", "predicate"):
            bits.append(f"{name}: p={a.get('p')}")
        elif a["type"] == "choice":
            bits.append(f"{name}: {a.get('choice')}")
        else:
            bits.append(f"{name}: {a}")
    model = parsed.get("model")
    return "; ".join(bits) + (f" (model {model})" if model else "")


def box_of(rec: dict, name: str = "target_box") -> dict | None:
    a = ((rec.get("parsed") or {}).get("answers") or {}).get(name)
    return a if isinstance(a, dict) and a.get("type") == "box" else None


def contains_centre(box, gt) -> bool:
    cx, cy = (gt[0] + gt[2]) / 2, (gt[1] + gt[3]) / 2
    return box[0] <= cx <= box[2] and box[1] <= cy <= box[3]


def analyse_cases(records: dict[str, dict], truth: dict[str, dict], test: str) -> dict:
    by_case: dict[str, list[dict]] = defaultdict(list)
    for rec in records.values():
        if rec.get("test") == test and rec.get("response", {}).get("status") == 200 and rec.get("case_id") in truth:
            by_case[rec["case_id"]].append(rec)
    if not by_case:
        return {"available": False}

    # Test 4a: which coordinate convention fits the single-object ground truth?
    samples, shape_errors, key_formats = [], [], Counter()
    axis = {"x": ([], []), "y": ([], [])}
    for cid, recs in by_case.items():
        case = truth[cid]
        for rec in recs:
            a = box_of(rec)
            if not a:
                continue
            try:
                vec, fmt = metrics.box_vector(a.get("box"))
            except BOX_TYPE_ERRORS as exc:
                shape_errors.append(f"{rec['call_id']}: {exc}")
                continue
            key_formats[fmt or "unnamed list"] += 1
            if case["kind"] == "single":
                gt = case["boxes_norm"][case["intended"]]
                samples.append((vec, gt, case["width"], case["height"]))
                for (raw, true) in ((vec[0], gt[0]), (vec[2], gt[2])):
                    axis["x"][0].append(true)
                    axis["x"][1].append(raw)
                for (raw, true) in ((vec[1], gt[1]), (vec[3], gt[3])):
                    axis["y"][0].append(true)
                    axis["y"][1].append(raw)
    fits = metrics.fit_convention(samples) if samples else []
    best = (fits[0]["layout"], fits[0]["scale"], fits[0]["origin"]) if fits else None
    decode_as = best or DOCUMENTED
    documented_row = next((f for f in fits if (f["layout"], f["scale"], f["origin"]) == DOCUMENTED), None)

    per_case = {}
    conf = {"present": [], "absent": []}
    nulls = {"present": [0, 0], "absent": [0, 0]}  # [null count, box answers]
    breaks_total = Counter()
    for cid in sorted(by_case):
        case = truth[cid]
        recs = sorted(by_case[cid], key=lambda r: r.get("run") or 0)
        group = "present" if case["present"] else "absent"
        boxes, ious, strict_ious, confs, ps, counts, chosen, breaks = [], [], [], [], [], [], Counter(), Counter()
        null_conf = 0
        for rec in recs:
            answers = (rec.get("parsed") or {}).get("answers") or {}
            p = (answers.get("target_present") or {}).get("p")
            if isinstance(p, (int, float)) and not isinstance(p, bool):
                ps.append(p)
            count = (answers.get("target_count") or {}).get("choice")
            if isinstance(count, str):
                counts.append(count)
            a = box_of(rec)
            if not a:
                continue
            c = a.get("confidence")
            nulls[group][1] += 1
            if c is None:
                null_conf += 1
                nulls[group][0] += 1
            elif isinstance(c, (int, float)):
                confs.append(c)
            try:
                vec, fmt = metrics.box_vector(a.get("box"))
            except BOX_TYPE_ERRORS:
                continue
            if fmt == "xyxy":
                for b in metrics.invariant_breaks(vec):
                    breaks[b] += 1
                    breaks_total[b] += 1
            box = metrics.decode(vec, *decode_as, case["width"], case["height"])
            boxes.append(box)
            if case["present"]:
                gts = case["boxes_norm"]
                scores = [metrics.iou(box, gt) for gt in gts]
                order = sorted(range(len(scores)), key=scores.__getitem__, reverse=True)
                top = order[0]
                runner = scores[order[1]] if len(order) > 1 else 0.0
                if scores[top] >= PICK_MIN_IOU and scores[top] - runner >= PICK_MARGIN:
                    chosen[str(top)] += 1
                elif sum(contains_centre(box, gt) for gt in gts) >= 2:
                    chosen["multiple"] += 1
                else:
                    chosen["missed"] += 1
                target = max(scores) if case["intended"] is None else scores[case["intended"]]
                ious.append(target)
                raw_box = metrics.decode(vec, *decode_as, case["width"], case["height"], reorder=False)
                strict = [metrics.iou(raw_box, gt, strict=True) for gt in gts]
                strict_ious.append(max(strict) if case["intended"] is None else strict[case["intended"]])
        decisions = [p >= 0.5 for p in ps]
        modal_count = Counter(counts).most_common(1)[0][0] if counts else None
        row = {
            "kind": case["kind"], "target": case["target"], "present": case["present"], "runs": len(recs),
            "short_of_runs": len(recs) < EXPECTED_RUNS if test == "t5" else None,
            "noul_mean": round(statistics.fmean(ps), 4) if ps else None,
            "noul_min": min(ps) if ps else None, "noul_max": max(ps) if ps else None,
            "noul_flip": metrics.flip_stats(decisions),
            "noul_correct_rate": round(sum(d == case["present"] for d in decisions) / len(decisions), 3) if decisions else None,
            "count_modal": modal_count, "count_expected": case["expected_count"],
            "count_flip_rate": round(sum(c != modal_count for c in counts) / len(counts), 3) if counts else None,
            "box_conf_mean": round(statistics.fmean(confs), 4) if confs else None,
            "box_conf_std": round(statistics.pstdev(confs), 4) if len(confs) > 1 else None,
            "box_conf_null": null_conf,
            "invariant_breaks": dict(breaks),
            "jitter": metrics.jitter(boxes, case["width"], case["height"]),
            "box_mean": [round(statistics.fmean(c), 4) for c in zip(*boxes)] if boxes else None,
        }
        if case["present"]:
            row.update({
                "iou_mean": round(statistics.fmean(ious), 4) if ious else None,
                "iou_strict_mean": round(statistics.fmean(strict_ious), 4) if strict_ious else None,
                "iou_run1": round(ious[0], 4) if ious else None,
                "iou_min": round(min(ious), 4) if ious else None,
                "hit_rate_iou50": round(sum(i >= 0.5 for i in ious) / len(ious), 3) if ious else None,
                "chosen_object": dict(chosen) if len(case["boxes"]) > 1 else None,
                "intended_object": case["intended"],
            })
        conf[group] += confs
        per_case[cid] = row

    present_rows = [r for r in per_case.values() if r["present"] and r.get("iou_mean") is not None]
    unambiguous = [(cid, r) for cid, r in per_case.items() if r["present"] and truth[cid]["intended"] is not None]
    flips = [r["noul_flip"]["flip_rate"] for r in per_case.values() if r["noul_flip"]["flip_rate"] is not None]
    jit = [r["jitter"]["max_std_px"] for _, r in unambiguous if r["jitter"]["max_std_px"] is not None]
    # Null treated as its own lowest value, so a null that only appears on absent targets shows up.
    conf_with_null = {g: [v for cid in by_case if truth[cid]["present"] == (g == "present")
                          for rec in by_case[cid] if (v := _conf_or_floor(rec)) is not None]
                      for g in ("present", "absent")}
    return {
        "available": True,
        "convention": {
            "key_formats_seen": dict(key_formats), "shape_errors": shape_errors[:10], "shape_error_count": len(shape_errors),
            "best": dict(zip(("layout", "scale", "origin"), best)) if best else None,
            "best_mean_iou": fits[0]["mean_iou"] if fits else None,
            "documented_mean_iou": documented_row["mean_iou"] if documented_row else None,
            "documented_is_best": (best == DOCUMENTED) if best else None,
            "top5": fits[:5], "samples": len(samples),
            "axis_fit_documented": {k: metrics.linear_fit(v[0], v[1]) for k, v in axis.items()},
            "invariant_breaks": dict(breaks_total),
        },
        "per_case": per_case,
        "absent_vs_present": {
            "box_confidence_numeric": metrics.separation(conf["present"], conf["absent"]),
            "box_confidence_null_as_lowest": metrics.separation(conf_with_null["present"], conf_with_null["absent"]),
            "null_rate": {g: (f"{n}/{t}" if t else "0/0") for g, (n, t) in nulls.items()},
            "noul": metrics.separation(
                [p for cid, r in per_case.items() if r["present"] for p in _ps(by_case[cid])],
                [p for cid, r in per_case.items() if not r["present"] for p in _ps(by_case[cid])]),
        },
        "accuracy": {
            "mean_iou_present": round(statistics.fmean(r["iou_mean"] for r in present_rows), 4) if present_rows else None,
            "by_kind": {k: round(statistics.fmean(r["iou_mean"] for r in present_rows if r["kind"] == k), 4)
                        for k in sorted({r["kind"] for r in present_rows})},
            "cases_hit_all_runs": sum(1 for r in present_rows if r["hit_rate_iou50"] == 1.0),
            "present_cases": len(present_rows),
        },
        "stability": {
            "mean_noul_flip_rate": round(statistics.fmean(flips), 4) if flips else None,
            "cases_with_any_noul_flip": sum(1 for r in per_case.values() if r["noul_flip"]["any_flip"]),
            "cases_with_count_flip": sum(1 for r in per_case.values() if (r["count_flip_rate"] or 0) > 0),
            "max_box_jitter_px_unambiguous": max(jit) if jit else None,
            "median_box_jitter_px_unambiguous": statistics.median(jit) if jit else None,
            "cases_short_of_runs": [cid for cid, r in per_case.items() if r["short_of_runs"]],
        },
    }


def _conf_or_floor(rec: dict) -> float | None:
    """Box confidence with null mapped to -1, below any real confidence."""
    a = box_of(rec)
    if not a:
        return None
    c = a.get("confidence")
    if c is None:
        return -1.0
    return float(c) if isinstance(c, (int, float)) and not isinstance(c, bool) else None


def _ps(recs: list[dict]) -> list[float]:
    out = []
    for rec in recs:
        p = (((rec.get("parsed") or {}).get("answers") or {}).get("target_present") or {}).get("p")
        if isinstance(p, (int, float)) and not isinstance(p, bool):
            out.append(p)
    return out


def analyse_cost_and_limits(records: dict[str, dict], billing: list[dict]) -> dict:
    lat: dict[str, list[float]] = defaultdict(list)
    cost: dict[str, list[float]] = defaultdict(list)
    sources: dict[str, Counter] = defaultdict(Counter)
    tokens: dict[str, list[int]] = defaultdict(list)
    for rec in records.values():
        if rec.get("response", {}).get("status") != 200:
            continue
        bucket = f"{rec['route']}:{rec['test']}" + (":parity" if rec["call_id"].startswith("t1-parity") else "")
        lat[bucket].append(rec["latency_ms"])
        if isinstance(rec.get("cost_usd"), (int, float)):
            cost[bucket].append(rec["cost_usd"])
            sources[bucket][rec["cost_source"]] += 1
        usage = (rec.get("parsed") or {}).get("usage") or {}
        if isinstance(usage.get("input_tokens"), int):
            tokens[bucket].append(usage["input_tokens"])
    probes = []
    for rec in sorted((r for r in records.values() if r.get("test") == "t6"), key=lambda r: r["call_id"]):
        if "response" not in rec:
            probes.append({"call": rec["call_id"], "status": "skipped", "error": rec.get("skipped")})
            continue
        meta = rec.get("image_meta") or {}
        p = meta.get("probe") or {}
        row = {"call": rec["call_id"], "route": rec["route"], "size": f"{p.get('width')}x{p.get('height')}",
               "kind": ("16-bit " + ("RGBA" if p.get("alpha") else "RGB") + " noise") if p.get("bit16") else ("noise" if p.get("noise") else "flat"),
               "png_bytes": meta.get("png_bytes"), "status": rec["response"]["status"], "ok": rec.get("ok"),
               "latency_ms": rec["latency_ms"], "error": rec.get("error")}
        a = box_of(rec)
        if a and meta.get("probe_box"):
            try:
                vec, _ = metrics.box_vector(a.get("box"))
                x0, y0, x1, y1 = meta["probe_box"]
                w, h = p["width"], p["height"]
                row["iou"] = round(metrics.iou(metrics.decode(vec, *DOCUMENTED, w, h), (x0 / w, y0 / h, x1 / w, y1 / h)), 4)
            except BOX_TYPE_ERRORS:
                pass
        probes.append(row)
    accepted = [r for r in probes if r.get("status") == 200]
    credits = [b for b in billing if b.get("kind") == "credits" and b.get("status") == 200]
    used = []
    for c in credits:
        body = c.get("body") if isinstance(c.get("body"), dict) else {}
        try:
            used.append(float(body["total_used"]))
        except (KeyError, TypeError, ValueError):
            pass
    gateway_cost = sum(v for k, vs in cost.items() if not k.startswith("direct") for v in vs)
    return {
        "latency_ms": {k: {"n": len(v), "p50": metrics.percentile(v, 50), "p95": metrics.percentile(v, 95)}
                       for k, v in sorted(lat.items())},
        "cost_usd": {k: {"n": len(v), "mean": statistics.fmean(v) if v else None, "sum": sum(v),
                         "sources": dict(sources[k])} for k, v in sorted(cost.items())},
        "input_tokens": {k: {"n": len(v), "mean": round(statistics.fmean(v), 1), "max": max(v)} for k, v in sorted(tokens.items())},
        "probes": probes,
        "largest_accepted": max(accepted, key=lambda r: (r.get("png_bytes") or 0), default=None),
        "gateway_credits": {"snapshots": len(credits),
                            "total_used_delta": (used[-1] - used[0]) if len(used) >= 2 else None,
                            "summed_gateway_cost": gateway_cost},
    }


def _host(url: str) -> str | None:
    try:
        return urlsplit(url).hostname
    except ValueError:
        return None


def ai_pay_checks(records: dict[str, dict], attempts: list[dict], billing: list[dict], mock: bool) -> list[dict]:
    """Evidence that each call ran on, and was billed to, the credential the plan named.

    Checks 1 and 2 are plan conformance plus the exact host each key was sent
    to (the transport never follows redirects). Checks 3 to 7 come from the
    responses and the gateway's billing records. Missing evidence is a fail.
    """
    hosts = {"direct": "127.0.0.1", "gateway": "127.0.0.1"} if mock else HOSTS
    direct = [a for a in attempts if a["route"] == "direct"]
    gateway = [a for a in attempts if a["route"] != "direct"]
    gw_final_200 = [r for r in records.values() if r.get("route", "").startswith("gateway") and r.get("response", {}).get("status") == 200]
    by_call: dict[str, set] = defaultdict(set)
    for a in attempts:
        by_call[a["call_id"]].add((a["route"], _host(a["request"]["url"]), a.get("credential_var")))
    multi = sorted(c for c, s in by_call.items() if len(s) > 1)
    fallback_headers = sorted({a["call_id"] for a in gateway
                               if any(k.lower().startswith(("x-ai-gateway-decision-fallback", "x-ai-gateway-evaluation-fallback"))
                                      for k in (a["response"].get("headers") or {}))})
    routing_issues, providers = [], Counter()
    for r in gw_final_200:
        routing = ((r.get("parsed") or {}).get("gateway") or {}).get("routing")
        routing = routing if isinstance(routing, dict) else {}
        providers[routing.get("finalProvider")] += 1
        attempts_list = routing.get("modelAttempts") if isinstance(routing.get("modelAttempts"), list) else []
        if len(attempts_list) > 1 or any(isinstance(x, dict) and x.get("triggeredBy") for x in attempts_list):
            routing_issues.append(f"{r['call_id']}: {len(attempts_list)} model attempts")
        slug = routing.get("canonicalSlug")
        if slug and slug != r.get("model_sent"):
            routing_issues.append(f"{r['call_id']}: sent {r.get('model_sent')} answered as {slug}")
    gates = [b for b in billing if b.get("kind") == "payer_gate"]
    gens = {b["id"]: b for b in billing if b.get("kind") == "generation" and b.get("status") == 200}
    expected = [((r.get("parsed") or {}).get("gateway") or {}).get("generationId") for r in gw_final_200]
    expected = [g for g in expected if g]

    def gen_data(b):
        body = b.get("body") if isinstance(b.get("body"), dict) else {}
        return body.get("data") if isinstance(body.get("data"), dict) else {}

    byok = Counter(str(gen_data(gens[g]).get("is_byok")) for g in expected if g in gens)
    missing = [g for g in expected if g not in gens]
    zero_cost = [g for g in expected if g in gens and not gen_data(gens[g]).get("total_cost")]
    gate_ok = bool(gates) and gates[-1].get("status") == 200 and gen_data(gates[-1]).get("is_byok") is False
    return [
        {"check": "1. direct calls sent TYPESAFE_API_KEY to api.typesafe.ai only (no redirects followed)",
         "ok": all(a.get("credential_var") == "TYPESAFE_API_KEY" and _host(a["request"]["url"]) == hosts["direct"] for a in direct) if direct else None,
         "evidence": f"{len(direct)} attempts; key sources {dict(Counter(a.get('credential_source') for a in direct))}"},
        {"check": "2. gateway calls sent AI_GATEWAY_API_KEY to ai-gateway.vercel.sh only (no redirects followed)",
         "ok": all(a.get("credential_var") == "AI_GATEWAY_API_KEY" and _host(a["request"]["url"]) == hosts["gateway"] for a in gateway) if gateway else None,
         "evidence": f"{len(gateway)} attempts; key sources {dict(Counter(a.get('credential_source') for a in gateway))}"},
        {"check": "3. no call was retried on another route, host or credential",
         "ok": not multi if attempts else None, "evidence": f"{len(by_call)} calls, {len(attempts)} attempts; mixed: {multi or 'none'}"},
        {"check": "4. no gateway fallback: no fallback headers, one model attempt, answered by the slug sent",
         "ok": (not fallback_headers and not routing_issues) if gw_final_200 else None,
         "evidence": f"fallback headers: {fallback_headers or 'none'}; routing: {routing_issues[:5] or 'clean'}"},
        {"check": "5. gateway answers came from typesafe-ai",
         "ok": (set(providers) == {"typesafe-ai"}) if gw_final_200 else None, "evidence": f"finalProvider counts: {dict(providers)}"},
        {"check": "6. every gateway answer billed to the gateway key's credits (is_byok false), payer gate passed first",
         "ok": (gate_ok and not missing and set(byok) == {"False"}) if expected else None,
         "evidence": f"gate {'passed' if gate_ok else 'not passed'}; generations found {len(expected) - len(missing)}/{len(expected)}; "
                     f"is_byok {dict(byok)}; zero-cost {len(zero_cost)}; missing {missing[:3]}"},
    ]


def md_table(rows: list[dict], cols: list[str]) -> str:
    if not rows:
        return "_none_\n"
    out = ["| " + " | ".join(cols) + " |", "| " + " | ".join("---" for _ in cols) + " |"]
    for r in rows:
        out.append("| " + " | ".join(str(r.get(c, "")).replace("|", "\\|").replace("\n", " ")[:160] for c in cols) + " |")
    return "\n".join(out) + "\n"


def fmt(v, spec: str = ".4f") -> str:
    return format(v, spec) if isinstance(v, (int, float)) else "n/a"


def render_md(s: dict) -> str:
    lines = []
    if s["mock"]:
        lines += ["> **STUB SERVER OUTPUT. NOT EVIDENCE.** These numbers come from mock_server.py.", ""]
    lines += ["# EVE-370 results summary", "", f"Calls recorded: {s['calls']}. Generated by analyse.py from the redacted raw records.", ""]
    lines += ["## Test 1: route", "", md_table(s["t1"], ["call", "route", "model", "header", "image", "status", "ok", "detail"])]
    lines += ["## Test 2: opt-in", "", md_table(s["t2"], ["call", "model", "header", "image", "status", "ok", "detail"])]
    c = s["cases"]
    if c.get("available"):
        conv = c["convention"]
        if conv["best"] is None:
            lines += ["## Test 4: shape and accuracy", "", f"No box answer could be parsed. Shape errors ({conv['shape_error_count']}): {conv['shape_errors']}", ""]
        else:
            lines += ["## Test 4: shape and accuracy", "",
                      f"Box key formats seen: {conv['key_formats_seen']}. Best-fitting convention on single-object cases: {conv['best']} "
                      f"(mean IoU {fmt(conv['best_mean_iou'])} over {conv['samples']} boxes); documented reading "
                      f"(left, top, right, bottom as fractions, top-left origin) mean IoU {fmt(conv['documented_mean_iou'])}. "
                      f"Documented reading is best: {conv['documented_is_best']}. Per-axis fit of raw edges against truth "
                      f"(slope 1, intercept 0 means the documented reading): {conv['axis_fit_documented']}. "
                      f"Invariant breaks: {conv['invariant_breaks'] or 'none'}. Shape errors: {conv['shape_error_count']}.", "",
                      md_table(conv["top5"], ["layout", "scale", "origin", "mean_iou", "min_iou", "n"]),
                      f"Mean IoU over present cases: {c['accuracy']['mean_iou_present']}; by kind: {c['accuracy']['by_kind']}; "
                      f"cases with IoU >= 0.5 on every run: {c['accuracy']['cases_hit_all_runs']} of {c['accuracy']['present_cases']}. "
                      f"chosen_object counts an object only at IoU >= {PICK_MIN_IOU} and {PICK_MARGIN} above the runner-up.", ""]
        rows = [{"case": k, **{x: v.get(x) for x in ("kind", "runs", "iou_mean", "iou_strict_mean", "iou_min", "hit_rate_iou50",
                                                       "chosen_object", "intended_object", "invariant_breaks", "count_modal", "count_expected")}}
                for k, v in c["per_case"].items() if v["present"]]
        lines += [md_table(rows, ["case", "kind", "runs", "iou_mean", "iou_strict_mean", "iou_min", "hit_rate_iou50",
                                  "chosen_object", "intended_object", "invariant_breaks", "count_modal", "count_expected"])]
        av = c["absent_vs_present"]
        lines += ["## Test 3: absent targets", "",
                  f"Box confidence (numbers only), present vs absent: {av['box_confidence_numeric']}.", "",
                  f"Box confidence with null as the lowest value: {av['box_confidence_null_as_lowest']}. Null rate: {av['null_rate']}.", "",
                  f"Paired presence question (noul), present vs absent: {av['noul']}.", ""]
        rows = [{"case": k, **{x: v.get(x) for x in ("present", "target", "box_conf_mean", "box_conf_std", "box_conf_null",
                                                       "noul_mean", "noul_min", "noul_max", "count_modal", "box_mean")}}
                for k, v in c["per_case"].items()]
        lines += [md_table(rows, ["case", "present", "target", "box_conf_mean", "box_conf_std", "box_conf_null",
                                  "noul_mean", "noul_min", "noul_max", "count_modal", "box_mean"])]
        st = c["stability"]
        lines += ["## Test 5: stability", "", f"{st}. Jitter aggregates cover present cases with one intended object only.", ""]
        rows = [{"case": k, "runs": v["runs"], "noul_flip_rate": v["noul_flip"]["flip_rate"], "noul_correct_rate": v["noul_correct_rate"],
                 "count_flip_rate": v["count_flip_rate"], "jitter_std_px": v["jitter"]["std_px"], "max_std_px": v["jitter"]["max_std_px"],
                 "box_conf_std": v["box_conf_std"]} for k, v in c["per_case"].items()]
        lines += [md_table(rows, ["case", "runs", "noul_flip_rate", "noul_correct_rate", "count_flip_rate", "jitter_std_px", "max_std_px", "box_conf_std"])]
    p = s.get("parity", {})
    if p.get("available"):
        lines += ["## Route parity (gateway /typesafe, one run per case)", "",
                  f"Mean IoU {p['accuracy']['mean_iou_present']}; convention {p['convention']['best']}; "
                  f"absent vs present noul {p['absent_vs_present']['noul']}.", ""]
    cl = s["cost_limits"]
    lines += ["## Test 6: limits and cost", "", "Latency (ms, successful calls, per route and test):", "",
              md_table([{"bucket": k, **v} for k, v in cl["latency_ms"].items()], ["bucket", "n", "p50", "p95"]),
              "Cost per successful call (USD):", "",
              md_table([{"bucket": k, **v} for k, v in cl["cost_usd"].items()], ["bucket", "n", "mean", "sum", "sources"]),
              "Input tokens:", "", md_table([{"bucket": k, **v} for k, v in cl["input_tokens"].items()], ["bucket", "n", "mean", "max"]),
              "Size probes:", "", md_table(cl["probes"], ["call", "size", "kind", "png_bytes", "status", "ok", "latency_ms", "iou", "error"]),
              f"Gateway credits: {cl['gateway_credits']}.", "",
              "## AI-PAY-1 checks for spike calls", "", md_table(s["ai_pay"], ["check", "ok", "evidence"]),
              f"Ledger total: {s['ledger_total_usd']:.6f} USD.", ""]
    return "\n".join(lines)


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--out", default=str(HERE / "results"))
    args = ap.parse_args(argv)
    out = Path(args.out)
    records, attempts, billing = load(out)
    if not records:
        print(f"no raw records under {out}/raw", file=sys.stderr)
        return 2
    truth = {c["id"]: c for c in json.loads((HERE / "ground-truth.json").read_text())["cases"]}
    mock = is_mock(records)
    summary = {
        "mock": mock,
        "calls": sum(1 for r in records.values() if "response" in r),
        "t1": [call_row(r) for k, r in sorted(records.items()) if r.get("test") == "t1" and not k.startswith("t1-parity")],
        "t2": [call_row(r) for k, r in sorted(records.items()) if r.get("test") == "t2"],
        "cases": analyse_cases(records, truth, "t5"),
        "parity": analyse_cases({k: r for k, r in records.items() if k.startswith("t1-parity")}, truth, "t1"),
        "cost_limits": analyse_cost_and_limits(records, billing),
        "ai_pay": ai_pay_checks(records, attempts, billing, mock),
        "models": transport.read_jsonl(out / "raw" / "models.jsonl"),
        "ledger_total_usd": transport.SpendGuard(out / "ledger.jsonl", 0).spent(),
    }
    (out / "summary.json").write_text(json.dumps(summary, indent=2, default=str) + "\n")
    (out / "summary.md").write_text(render_md(summary))
    print(f"wrote {out / 'summary.json'} and {out / 'summary.md'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
