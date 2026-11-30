"""Local stub of the three routes, for offline harness tests. NOT EVIDENCE.

It imitates the documented behaviour (docs read 2026-11-30) closely enough to
drive every code path in harness.py and analyse.py: the images header gate,
model pins, box on 1.13, image size limits, the /v1/decisions question
types, gateway cost metadata, /v1/credits and /v1/generation. Box answers
are the ground truth plus seeded noise, so the analysis has something to
measure. Nothing it returns says anything about Jev.

It also checks that each route received its own credential: the direct
route accepts only the stub TypeSafe key and the gateway routes only the
stub gateway key, so a wiring mistake shows up as a 401.
"""

from __future__ import annotations

import base64
import hashlib
import json
import random
import struct
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import transport

HERE = Path(__file__).resolve().parent
# Random-looking stub values, so the leak tests cannot be fooled by fragments that
# also occur in ordinary output (digits, model names).
MOCK_KEYS = {"typesafe": "stubTS_Q7xKp2vR9wLm4ZtBn8Jc", "gateway": "stubGW_H3nJf8sY1cVe6UaDq5Wk"}


class MockVault(transport.Vault):
    """Same redaction as the real vault, with stub keys and no environment reads."""

    def __init__(self) -> None:
        super().__init__()
        self._keys = dict(MOCK_KEYS)
        self.sources = {name: "stub" for name in MOCK_KEYS}

    def key(self, credential: str) -> str:
        return self._keys[credential]


def _truth_by_digest() -> dict[str, dict]:
    record = json.loads((HERE / "ground-truth.json").read_text())
    return {c["sha256"]: c for c in record["cases"]}


def _png_size(data: bytes) -> tuple[int, int] | None:
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        return None
    return struct.unpack(">II", data[16:24])


class State:
    def __init__(self, echo: bool = False) -> None:
        self.echo = echo
        self.lock = threading.Lock()
        self.rng = random.Random(370)
        self.truth = _truth_by_digest()
        self.generations: dict[str, dict] = {}
        self.used = 0.0


def make_handler(state: State):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):  # keep test output quiet
            return

        def _send(self, status: int, body: dict) -> None:
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("x-mock-server", "not-evidence")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _auth(self, credential: str) -> bool:
            sent = (self.headers.get("Authorization") or "").removeprefix("Bearer ")
            if state.echo and self.command == "POST":
                # Hostile echo for the redaction test: the token, a prefix and a suffix.
                self._send(401, {"error": {"message": f"Invalid API key {sent}", "code": sent[:12],
                                           "type": f"bad_key_{sent[-10:]}"}, sent[:9]: "prefix as an object key"})
                return False
            if sent != MOCK_KEYS[credential]:
                self._send(401, {"message": "Authentication failed", "error_type": "authentication_error"})
                return False
            return True

        def do_GET(self):
            url = urlparse(self.path)
            if url.path == "/v1/models":
                if self._auth("typesafe"):
                    self._send(200, {"models": [{"name": n, "description": "stub", "release_date": "2026-10-14"}
                                                for n in ("jev-latest", "jev-preview")]})
                return
            if not self._auth("gateway"):
                return
            if url.path == "/typesafe/v1/models":
                self._send(200, {"models": [{"name": "typesafe-ai/jev-1.14.0"}, {"name": "typesafe-ai/jev-1.13.0"}]})
                return
            if url.path == "/v1/credits":
                with state.lock:
                    self._send(200, {"balance": f"{100 - state.used:.8f}", "total_used": f"{state.used:.8f}"})
                return
            if url.path == "/v1/generation":
                gid = parse_qs(url.query).get("id", [""])[0]
                gen = state.generations.get(gid)
                if not gen:
                    self._send(404, {"error": {"message": "Usage event not found", "type": "not_found"}})
                else:
                    self._send(200, {"data": gen})
                return
            self._send(404, {"error": {"message": "not found", "type": "not_found"}})

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(length) or b"{}")
            path = urlparse(self.path).path
            if path == "/v1/systemone":
                if self._auth("typesafe"):
                    self._native(body, gateway=False)
            elif path == "/typesafe/v1/systemone":
                if self._auth("gateway"):
                    self._native(body, gateway=True)
            elif path == "/v1/decisions":
                if self._auth("gateway"):
                    self._decisions(body)
            else:
                self._send(404, {"error": {"message": "not found", "type": "not_found"}})

        # -- native TypeSafe shape, direct and through the gateway
        def _native(self, body: dict, gateway: bool) -> None:
            model = body.get("model")
            direct_models = {"jev-1.14.0": "jev-1.14.0", "jev-preview": "jev-1.14.0",
                             "jev-latest": "jev-1.14.0", "jev-1.13.0": "jev-1.13.0"}
            gateway_models = {"typesafe-ai/jev-1.14.0": "jev-1.14.0", "typesafe-ai/jev-1.13.0": "jev-1.13.0",
                              "typesafe-ai/jev": "jev-text"}
            if gateway:
                gateway_models = {**direct_models, **gateway_models}  # stub guess: native ids pass through
            resolved = (gateway_models if gateway else direct_models).get(model)
            if resolved is None:
                if gateway:
                    return self._send(400, {"error": {"message": f"Model {model} not found", "type": "model_not_found"}})
                return self._send(400, {"detail": f"Unknown model {model}"})
            questions = body.get("questions") or {}
            has_box = any(q.get("type") == "box" for q in questions.values())
            assets = body.get("assets") or {}
            if (assets or has_box) and self.headers.get("TypeSafe-Danger-Zone-Images") != "true":
                return self._send(400, {"detail": {"error_type": "api_usage_error",
                                                   "message": "stub: images are not turned on"}})
            if assets and resolved == "jev-text":
                return self._send(400, {"error": {"message": "stub: model does not accept images", "type": "invalid_request_error"}})
            if has_box and resolved != "jev-1.14.0":
                return self._send(422, {"detail": [{"loc": ["body", "questions"], "msg": "stub: box needs jev-1.14", "type": "value_error"}]})
            if has_box and not assets:
                return self._send(422, {"detail": [{"loc": ["body", "assets"], "msg": "stub: box needs an image", "type": "missing"}]})
            png = b""
            for asset in assets.values():
                png = base64.b64decode(asset["data_base64"])
                size = _png_size(png)
                if not size:
                    return self._send(400, {"detail": "stub: not a PNG"})
                if len(png) > 16 * 1024 * 1024:
                    return self._send(413, {"detail": "stub: image file over 16 MiB"})
                if min(size) < 280:
                    return self._send(400, {"detail": "stub: image below 280 px"})
                if max(size) > 1568:
                    return self._send(413, {"detail": "stub: image over 1568 px"})
            case = state.truth.get(hashlib.sha256(png).hexdigest()) if png else None
            answers = {name: self._answer(q, case) for name, q in questions.items()}
            tokens = 300 + len(png) // 100
            out = {"model": model if gateway else resolved, "answers": answers,
                   "usage": {"input_tokens": tokens, "output_tokens": 20}}
            if gateway:
                out["provider_metadata"] = {"gateway": self._bill(model, tokens)}
            self._send(200, out)

        def _answer(self, q: dict, case: dict | None) -> dict:
            with state.lock:
                g = state.rng.gauss
                if q["type"] == "box":
                    if case and case["boxes_norm"]:
                        idx = case["intended"] if case["intended"] is not None else 0
                        x0, y0, x1, y1 = case["boxes_norm"][idx]
                        conf = min(1.0, max(0.0, 0.8 + g(0, 0.05)))
                    else:
                        x0, y0, x1, y1 = 0.4, 0.4, 0.6, 0.6
                        conf = min(1.0, max(0.0, 0.45 + g(0, 0.1)))
                    j = lambda v: min(1.0, max(0.0, v + g(0, 0.004)))
                    return {"type": "box", "box": {"top": j(y0), "bottom": j(y1), "left": j(x0), "right": j(x1)},
                            "confidence": conf}
                present = bool(case and case["present"])
                if q["type"] == "noul":
                    return {"type": "noul", "noul": min(1.0, max(0.0, (0.93 if present else 0.06) + g(0, 0.03)))}
                if q["type"] == "choice":
                    pick = case["expected_count"] if case else "one"
                    probs = {k: (0.8 if k == pick else 0.1) for k in q.get("criteria", {})}
                    return {"type": "choice", "choice": pick, "confidence": 0.8, "probabilities": probs}
                return {"type": q["type"]}

        def _bill(self, model: str, tokens: int) -> dict:
            cost = tokens * 0.042 / 1_000_000
            with state.lock:
                gid = f"gen_mock_{len(state.generations) + 1:04d}"
                state.generations[gid] = {"id": gid, "total_cost": cost, "is_byok": False,
                                          "provider_name": "typesafe-ai", "model": model}
                state.used += cost
            return {"routing": {"originalModelId": model, "resolvedProvider": "typesafe-ai",
                                "finalProvider": "typesafe-ai"},
                    "cost": f"{cost:.10f}", "generationId": gid}

        # -- OpenAI-compatible Decisions API on the gateway
        def _decisions(self, body: dict) -> None:
            model = body.get("model")
            for i, q in enumerate(body.get("questions") or []):
                if q.get("type") not in ("predicate", "choice", "score"):
                    return self._send(400, {"error": {"message": f"stub: invalid question type {q.get('type')!r}",
                                                      "type": "invalid_request_error", "param": f"questions[{i}].type",
                                                      "code": "invalid_request_error"}})
            content = (body.get("input") or [{}])[0].get("content", []) if isinstance(body.get("input"), list) else []
            images = [p for p in content if p.get("type") == "input_image"]
            if images and model == "typesafe-ai/jev":
                return self._send(400, {"error": {"message": "stub: model does not accept images",
                                                  "type": "invalid_request_error", "param": "input[0].content[1]",
                                                  "code": "invalid_request_error"}})
            if model not in ("typesafe-ai/jev-1.14.0", "typesafe-ai/jev-1.13.0", "typesafe-ai/jev"):
                return self._send(400, {"error": {"message": f"Model {model} not found", "type": "model_not_found"}})
            answers = [{"type": "predicate", "name": q.get("name"), "probability": 0.9} for q in body["questions"]]
            self._send(200, {"model": model, "answers": answers,
                             "usage": {"input_tokens": 120, "output_tokens": 0, "total_tokens": 120},
                             "provider_metadata": {"gateway": self._bill(model, 120)}})

    return Handler


def start(echo: bool = False) -> tuple[ThreadingHTTPServer, str]:
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(State(echo)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{server.server_address[1]}"
