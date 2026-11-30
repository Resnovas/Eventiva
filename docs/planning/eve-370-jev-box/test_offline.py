"""Offline self-tests for the EVE-370 harness. No network, no credentials.

Run: python3 -I -m unittest test_offline -v   (from this folder)

These prove the harness plumbing, not anything about Jev: image generation is
reproducible, the metrics are right on hand-checked values, keys never reach
saved output, the spend guard stops a run, and an end-to-end run against the
local stub server produces analysable records.
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import socket
import sys
import tempfile
import threading
import unittest
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import gen_images  # noqa: E402
import metrics  # noqa: E402
import transport  # noqa: E402


class ImageTests(unittest.TestCase):
    def test_committed_images_match_generator(self):
        cases = gen_images.build_cases()
        record = json.loads((HERE / "ground-truth.json").read_text())
        self.assertEqual(len(record["cases"]), len(cases))
        for case, entry in zip(cases, record["cases"]):
            data = (HERE / entry["file"]).read_bytes()
            self.assertEqual(data, case["canvas"].png(), entry["id"])
            self.assertEqual(gen_images.decode_png_size(data), (entry["width"], entry["height"]))

    def test_png_round_trips_pixels(self):
        canvas = gen_images.Canvas.solid(4, 3, (1, 2, 3))
        gen_images.rect(canvas, 1, 1, 3, 2, (9, 8, 7))
        data = canvas.png()
        idat_len = int.from_bytes(data[33:37], "big")
        raw = zlib.decompress(data[41:41 + idat_len])
        row1 = raw[1 * 13 + 1:2 * 13]
        self.assertEqual(row1, bytes((1, 2, 3, 9, 8, 7, 9, 8, 7, 1, 2, 3)))

    def test_ground_truth_boxes_are_measured(self):
        canvas = gen_images.Canvas.solid(100, 50, (0, 0, 0))
        self.assertEqual(gen_images.rect(canvas, 10, 5, 30, 25, (255, 0, 0)), [10, 5, 30, 25])
        self.assertEqual(gen_images.circle(canvas, 50, 25, 10, (0, 255, 0)), [40, 15, 60, 35])

    def test_case_mix_covers_the_spike(self):
        kinds = [c["kind"] for c in gen_images.build_cases()]
        for kind in ("single", "several", "small", "absent", "low_contrast"):
            self.assertIn(kind, kinds)
        self.assertGreaterEqual(len(kinds), 10)
        self.assertLessEqual(len(kinds), 15)


class MetricTests(unittest.TestCase):
    def test_iou(self):
        self.assertAlmostEqual(metrics.iou((0, 0, 2, 2), (1, 1, 3, 3)), 1 / 7)
        self.assertEqual(metrics.iou((0, 0, 1, 1), (2, 2, 3, 3)), 0.0)
        self.assertEqual(metrics.iou((0, 0, 1, 1), (0, 0, 1, 1)), 1.0)

    def test_box_vector_shapes(self):
        self.assertEqual(metrics.box_vector([0.1, 0.2, 0.3, 0.4]), ([0.1, 0.2, 0.3, 0.4], None))
        self.assertEqual(metrics.box_vector({"x": 1, "y": 2, "width": 3, "height": 4})[1], "xywh")
        self.assertEqual(metrics.box_vector({"box": {"x_min": 1, "y_min": 2, "x_max": 3, "y_max": 4}})[1], "xyxy")
        with self.assertRaises(ValueError):
            metrics.box_vector({"a": 1})

    def test_fit_convention_recovers_each_layout(self):
        truth = [((0.2, 0.1, 0.5, 0.3), 640, 400), ((0.6, 0.55, 0.9, 0.95), 640, 400), ((0.7, 0.1, 0.8, 0.7), 400, 640)]
        encoders = {
            ("xyxy", "unit", "top_left"): lambda b, w, h: list(b),
            ("xywh", "unit", "top_left"): lambda b, w, h: [b[0], b[1], b[2] - b[0], b[3] - b[1]],
            ("cxcywh", "unit", "top_left"): lambda b, w, h: [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2, b[2] - b[0], b[3] - b[1]],
            ("yxyx", "per_mille", "top_left"): lambda b, w, h: [b[1] * 1000, b[0] * 1000, b[3] * 1000, b[2] * 1000],
            ("xyxy", "pixels", "top_left"): lambda b, w, h: [b[0] * w, b[1] * h, b[2] * w, b[3] * h],
            ("xyxy", "unit", "bottom_left"): lambda b, w, h: [b[0], 1 - b[3], b[2], 1 - b[1]],
        }
        for expected, enc in encoders.items():
            rows = metrics.fit_convention((enc(b, w, h), b, w, h) for b, w, h in truth)
            best = rows[0]
            self.assertEqual((best["layout"], best["scale"], best["origin"]), expected)
            self.assertAlmostEqual(best["mean_iou"], 1.0, places=6)

    def test_flip_and_jitter(self):
        self.assertEqual(metrics.flip_stats([True] * 10)["flip_rate"], 0.0)
        s = metrics.flip_stats([True] * 7 + [False] * 3)
        self.assertEqual((s["majority"], s["flip_rate"], s["any_flip"]), (True, 0.3, True))
        j = metrics.jitter([(0.1, 0.1, 0.2, 0.2), (0.3, 0.1, 0.2, 0.2)], 100, 50)
        self.assertEqual(j["std_px"], [10.0, 0.0, 0.0, 0.0])

    def test_separation_and_percentile(self):
        s = metrics.separation([0.8, 0.9], [0.1, 0.2])
        self.assertTrue(s["clean"])
        self.assertEqual(s["auc"], 1.0)
        self.assertFalse(metrics.separation([0.5, 0.9], [0.6])["clean"])
        self.assertEqual(metrics.percentile([5, 1, 3, 2, 4], 50), 3)
        self.assertEqual(metrics.percentile(list(range(1, 101)), 95), 95)


class TransportTests(unittest.TestCase):
    # Built at runtime so no credential-shaped literal sits in the source.
    FAKE = "ts-test-" + "0123456789abcdef" * 2

    def setUp(self):
        self._saved = {v: os.environ.get(v) for v in transport.CREDENTIALS.values()}
        os.environ["TYPESAFE_API_KEY"] = self.FAKE
        os.environ.pop("AI_GATEWAY_API_KEY", None)

    def tearDown(self):
        for var, value in self._saved.items():
            if value is None:
                os.environ.pop(var, None)
            else:
                os.environ[var] = value

    def test_missing_credential_names_variable_only(self):
        vault = transport.Vault()
        with self.assertRaises(transport.MissingCredential) as ctx:
            vault.key("gateway")
        self.assertEqual(ctx.exception.variable, "AI_GATEWAY_API_KEY")

    def test_redaction_removes_key_everywhere(self):
        vault = transport.Vault()
        key = vault.key("typesafe")
        headers = vault.redact_headers({"Authorization": f"Bearer {key}", "X-Echo": f"k={key}", "Content-Type": "application/json"})
        body = vault.scrub({"error": {"message": f"bad key {key}", "nested": [key[:12] + key[12:]]}})
        dumped = json.dumps([headers, body])
        self.assertNotIn(self.FAKE, dumped)
        self.assertNotIn(self.FAKE[:8], dumped)
        self.assertEqual(headers["Authorization"], transport.REDACTED)
        self.assertEqual(headers["Content-Type"], "application/json")

    def test_image_payloads_are_summarised(self):
        b64 = "A" * 2000
        out = transport.summarise_images({"image": "data:image/png;base64," + b64, "text": "hello"})
        self.assertTrue(out["image"].startswith("<image base64"))
        self.assertEqual(out["text"], "hello")

    def test_spend_guard_stops_at_cap(self):
        with tempfile.TemporaryDirectory() as tmp:
            guard = transport.SpendGuard(Path(tmp) / "ledger.jsonl", cap_usd=0.05)
            guard.check(0.02)
            guard.record(0.03, "estimate", "c1", "typesafe")
            guard.check(0.02)
            guard.record(0.02, "observed", "c2", "typesafe")
            with self.assertRaises(transport.SpendCapReached):
                guard.check(0.01)


def quiet(fn, *args):
    """Run fn with stdout captured; return (result, captured text)."""
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        result = fn(*args)
    return result, buf.getvalue()


def key_fragments(value: str) -> list[str]:
    return [value, value[: transport.MIN_FRAGMENT], value[-transport.MIN_FRAGMENT:], value[:12], value[-10:]]


class EndToEndStubTests(unittest.TestCase):
    """The whole plan against mock_server.py: plumbing only, never evidence."""

    @classmethod
    def setUpClass(cls):
        import analyse
        import harness

        cls.tmp = tempfile.TemporaryDirectory()
        cls.out = Path(cls.tmp.name) / "stub"
        rc, cls.stdout = quiet(harness.main, ["run", "--mock", "--runs", "2", "--delay", "0", "--out", str(cls.out)])
        assert rc == 0, (rc, cls.stdout[-2000:])
        assert quiet(analyse.main, ["--out", str(cls.out)])[0] == 0
        cls.summary = json.loads((cls.out / "summary.json").read_text())

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_no_key_or_image_payload_reaches_disk_or_stdout(self):
        import mock_server

        texts = [("stdout", self.stdout)] + [(p.name, p.read_text()) for p in self.out.rglob("*") if p.is_file()]
        for name, text in texts:
            for key in mock_server.MOCK_KEYS.values():
                for frag in key_fragments(key):
                    self.assertNotIn(frag, text, name)
            self.assertNotIn("iVBORw0KGgo", text, f"{name} holds base64 PNG data")

    def test_every_saved_authorization_header_is_redacted(self):
        seen = 0
        for path in (self.out / "raw").glob("t*.jsonl"):
            for rec in transport.read_jsonl(path):
                if "request" in rec:
                    self.assertEqual(rec["request"]["headers"]["Authorization"], transport.REDACTED)
                    seen += 1
        self.assertGreater(seen, 90)

    def test_ai_pay_checks_all_pass_with_evidence(self):
        for check in self.summary["ai_pay"]:
            self.assertIs(check["ok"], True, check)
        self.assertNotIn(401, [r["status"] for r in self.summary["t1"]], "a route was sent the wrong stub key")

    def test_report_is_marked_as_stub_output(self):
        self.assertTrue(self.summary["mock"])
        self.assertIn("NOT EVIDENCE", (self.out / "summary.md").read_text())

    def test_analysis_recovers_documented_convention(self):
        conv = self.summary["cases"]["convention"]
        self.assertTrue(conv["documented_is_best"])
        self.assertAlmostEqual(conv["axis_fit_documented"]["x"]["slope"], 1.0, delta=0.05)
        self.assertEqual(self.summary["cases"]["per_case"]["c01_single_circle"]["runs"], 2)

    def test_opt_in_matrix_only_passes_with_pin_header_and_image(self):
        ok = {r["call"] for r in self.summary["t2"] if r["ok"]}
        self.assertIn("t2-direct-jev-1.14.0-hdr-img", ok)
        self.assertNotIn("t2-direct-jev-1.13.0-hdr-img", ok)
        self.assertNotIn("t2-direct-jev-1.14.0-nohdr-img", ok)
        self.assertNotIn("t2-direct-jev-1.14.0-hdr-noimg", ok)

    def test_size_probes_reach_the_file_limit(self):
        probes = {r["call"]: r for r in self.summary["cost_limits"]["probes"]}
        rgb = probes["t6-direct-noise16-rgb-1568x1568"]
        self.assertGreater(rgb["png_bytes"], 14 * 1024 * 1024)
        self.assertLess(rgb["png_bytes"], 16 * 1024 * 1024)
        self.assertGreater(probes["t6-direct-noise16-rgba-1568x1568"]["png_bytes"], 16 * 1024 * 1024)

    def test_rerun_skips_recorded_calls(self):
        import harness

        before = len(transport.read_jsonl(self.out / "ledger.jsonl"))
        quiet(harness.main, ["run", "--mock", "--runs", "2", "--delay", "0", "--out", str(self.out)])
        after = len(transport.read_jsonl(self.out / "ledger.jsonl"))
        self.assertEqual(before, after, "a rerun paid again for recorded calls")

    def test_mock_output_refused_in_results(self):
        import harness

        self.assertEqual(quiet(harness.main, ["run", "--mock", "--out", str(harness.RESULTS)])[0], 2)


class HostileServerTests(unittest.TestCase):
    """Servers that echo keys, redirect, or cut responses must not leak or crash."""

    def test_echoed_key_prefix_and_suffix_never_reach_stdout_or_disk(self):
        import analyse
        import harness
        import mock_server

        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "echo"
            rc, stdout = quiet(harness.main, ["run", "--mock", "--mock-echo", "--runs", "1", "--delay", "0", "--out", str(out)])
            self.assertEqual(rc, 1, "a 401 must stop the run")
            _, more = quiet(analyse.main, ["--out", str(out)])
            texts = [("stdout", stdout + more)] + [(p.name, p.read_text()) for p in out.rglob("*") if p.is_file()]
            for name, text in texts:
                for key in mock_server.MOCK_KEYS.values():
                    for frag in key_fragments(key):
                        self.assertNotIn(frag, text, name)
            sent = [r for r in transport.read_jsonl(out / "raw" / "t1.jsonl") if "response" in r]
            self.assertLessEqual(len([r for r in sent if r["route"] == "direct"]), 1, "kept sending a rejected key")

    def _serve(self, handler_cls):
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return f"http://127.0.0.1:{server.server_address[1]}"

    def test_redirects_are_not_followed(self):
        hits = []

        class Other(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                hits.append(self.headers.get("Authorization"))
                self.send_response(200)
                self.end_headers()

        other = self._serve(Other)

        class Redirect(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                self.rfile.read(int(self.headers.get("Content-Length") or 0))
                self.send_response(302)
                self.send_header("Location", other + "/elsewhere")
                self.send_header("Content-Length", "0")
                self.end_headers()

        base = self._serve(Redirect)
        resp = transport.send("POST", base + "/v1/systemone", {"Authorization": "Bearer x" * 3}, {"a": 1})
        transport.close_all()
        self.assertEqual(resp.status, 302)
        self.assertEqual(hits, [], "the key followed a redirect")

    def test_cut_body_is_recorded_not_raised(self):
        listener = socket.socket()
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        port = listener.getsockname()[1]

        def serve():
            conn, _ = listener.accept()
            conn.recv(65536)
            conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 5000\r\nContent-Type: application/json\r\n\r\n{\"model\": ")
            conn.close()

        threading.Thread(target=serve, daemon=True).start()
        resp = transport.send("POST", f"http://127.0.0.1:{port}/v1/systemone", {}, {"a": 1})
        transport.close_all()
        listener.close()
        self.assertEqual(resp.status, 200)
        self.assertTrue(resp.error and resp.error.startswith("incomplete body"))

    def test_invalid_header_value_never_echoes_the_value(self):
        resp = transport.send("POST", "http://127.0.0.1:9/x", {"Authorization": "Bearer abc\r\nInjected: 1"}, {})
        transport.close_all()
        self.assertEqual(resp.status, 0)
        self.assertNotIn("abc", resp.error or "")


class CredentialAndLedgerTests(unittest.TestCase):
    def setUp(self):
        self._saved = {v: os.environ.get(v) for v in transport.CREDENTIALS.values()}

    def tearDown(self):
        for var, value in self._saved.items():
            if value is None:
                os.environ.pop(var, None)
            else:
                os.environ[var] = value

    def test_key_with_control_characters_is_rejected_by_name_only(self):
        os.environ["TYPESAFE_API_KEY"] = "ts-good-0123456789abcdef\r\nnext: line"
        with self.assertRaises(transport.InvalidCredential) as ctx:
            transport.Vault().key("typesafe")
        self.assertNotIn("0123456789", str(ctx.exception))
        os.environ["TYPESAFE_API_KEY"] = "  ts-good-0123456789abcdef \n"
        self.assertEqual(transport.Vault().key("typesafe"), "ts-good-0123456789abcdef")

    def test_dotenv_parsing(self):
        parsed = transport._parse_dotenv(
            "﻿# comment\nexport\tA=abc123 # from console\nB=\"q1\" # c\nC='q2'\nD=x=y\n  E = spaced  \n")
        self.assertEqual(parsed, {"A": "abc123", "B": "q1", "C": "q2", "D": "x=y", "E": "spaced"})

    def test_same_key_in_both_variables_is_refused(self):
        import harness

        same = "dup-0123456789abcdef0123"
        os.environ["TYPESAFE_API_KEY"] = same
        os.environ["AI_GATEWAY_API_KEY"] = same
        rc, text = quiet(harness.cmd_preflight, None)
        self.assertEqual(rc, 2)
        self.assertNotIn(same, text)

    def test_retry_after_forms(self):
        f = transport.retry_after_seconds
        self.assertEqual(f({"Retry-After": "7"}, 1, 120), 7)
        self.assertEqual(f({"retry-after-ms": "1500"}, 1, 120), 1.5)
        self.assertEqual(f({"Retry-After": "-5"}, 1, 120), 0)
        self.assertEqual(f({"Retry-After": "Wed, 30 Nov 2001 14:00:00 GMT"}, 1, 120), 0)
        self.assertEqual(f({"Retry-After": "soon"}, 3, 120), 3)
        self.assertEqual(f({"Retry-After": "9999"}, 1, 120), 120)

    def test_ledger_fails_closed_and_tolerates_a_torn_last_line(self):
        with tempfile.TemporaryDirectory() as tmp:
            ledger = Path(tmp) / "ledger.jsonl"
            guard = transport.SpendGuard(ledger, 5.0)
            guard.record(0.01, "observed", "c1", "typesafe")
            with ledger.open("a") as fh:
                fh.write('{"call": "c2", "usd": 0.0')
            self.assertAlmostEqual(guard.spent(), 0.01)
            ledger.write_text('{"call": "c3", "usd": NaN}\n')
            with self.assertRaises(transport.SpendCapReached):
                guard.check(0.0001)

    def test_unusable_costs_are_rejected(self):
        import codec

        for bad in ("NaN", "-1", "inf", None, "abc"):
            parsed = {"gateway": {"cost": bad}, "usage": None}
            self.assertEqual(codec.cost_of("gateway-typesafe", parsed, {}), (None, "unknown"), bad)

    def test_a_200_without_the_box_is_not_success(self):
        import codec

        qs = [codec.box_q("target_box", "x"), codec.noul_q("target_present", "y?")]
        self.assertEqual(codec.answers_complete(codec.parse("direct", {"error": {"message": "no"}}), qs), ["target_box", "target_present"])
        full = {"answers": {"target_box": {"type": "box", "box": {"top": 0, "bottom": 1, "left": 0, "right": 1}, "confidence": None},
                            "target_present": {"type": "noul", "noul": 0.9}}}
        self.assertEqual(codec.answers_complete(codec.parse("direct", full), qs), [])

    def test_unanswered_calls_are_not_done(self):
        import harness

        self.assertTrue(harness.definite(200))
        self.assertTrue(harness.definite(422))
        for status in (0, 401, 403, 408, 429, 500, 529):
            self.assertFalse(harness.definite(status), status)


class MetricEdgeTests(unittest.TestCase):
    def test_letterbox_convention_is_recovered(self):
        truth = [((0.2, 0.1, 0.5, 0.3), 640, 400), ((0.6, 0.55, 0.9, 0.95), 640, 400), ((0.7, 0.1, 0.8, 0.7), 400, 640)]

        def letterbox(b, w, h):
            side = max(w, h)
            dx, dy = (side - w) / 2, (side - h) / 2
            return [(b[0] * w + dx) / side, (b[1] * h + dy) / side, (b[2] * w + dx) / side, (b[3] * h + dy) / side]

        best = metrics.fit_convention((letterbox(b, w, h), b, w, h) for b, w, h in truth)[0]
        self.assertEqual((best["layout"], best["scale"]), ("xyxy", "square_center"))

    def test_invariants_and_strict_iou(self):
        self.assertEqual(metrics.invariant_breaks([0.5, 0.6, 0.4, 0.2]), ["left > right", "top > bottom"])
        self.assertIn("edge outside 0..1", metrics.invariant_breaks([-0.1, 0, 0.5, 0.5]))
        self.assertEqual(metrics.iou((0.5, 0.5, 0.1, 0.1), (0.1, 0.1, 0.5, 0.5), strict=True), 0.0)
        self.assertEqual(metrics.iou((0.5, 0.5, 0.1, 0.1), (0.1, 0.1, 0.5, 0.5)), 1.0)

    def test_null_or_non_numeric_edges_raise_value_error(self):
        for raw in ({"top": None, "bottom": 1, "left": 0, "right": 1}, [0, 0, float("nan"), 1], [True, 0, 1, 1]):
            with self.assertRaises(ValueError):
                metrics.box_vector(raw)

    def test_analysis_survives_surprising_answers(self):
        import analyse
        import harness

        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "odd"
            quiet(harness.main, ["run", "--mock", "--runs", "1", "--delay", "0", "--tests", "t5", "--out", str(out)])
            path = out / "raw" / "t5.jsonl"
            recs = transport.read_jsonl(path)
            for i, rec in enumerate(recs):
                answers = rec["response"]["body"]["answers"]
                if i % 3 == 0:
                    answers["target_box"]["box"] = {"top": None, "bottom": None, "left": None, "right": None}
                elif i % 3 == 1:
                    answers["target_box"] = {"type": "bounding_box", "edges": [1, 2, 3, 4]}
                rec["response"]["body"]["usage"] = "not a dict"
            path.write_text("".join(json.dumps(r) + "\n" for r in recs))
            self.assertEqual(quiet(analyse.main, ["--out", str(out)])[0], 0)
            self.assertTrue((out / "summary.md").is_file())


if __name__ == "__main__":
    unittest.main()
