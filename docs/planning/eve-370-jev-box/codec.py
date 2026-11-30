"""Request builders and response parsers for the three routes under test.

Wire shapes are taken from the docs read on 2026-11-30 (see README.md,
"Docs checked"):

* TypeSafe native, POST https://api.typesafe.ai/v1/systemone. Questions are
  an object keyed by name; images go in a top-level "assets" map keyed by a
  reference string that appears in the state; box answers carry
  {"box": {"top", "bottom", "left", "right"}, "confidence"}.
* AI Gateway TypeSafe-compatible, POST https://ai-gateway.vercel.sh/typesafe/v1/systemone.
  Same shapes, gateway model slugs ("typesafe-ai/jev-1.14.0"), plus
  provider_metadata.gateway with cost, routing and generationId.
* AI Gateway OpenAI-compatible, POST https://ai-gateway.vercel.sh/v1/decisions.
  Questions are an array of predicate, choice and score; images are
  input_image parts with base64 data URLs. Box is not a documented type
  here; the spike sends it anyway to record the exact rejection.

A "logical" question list is route independent. Each route encodes it, and
parse() turns any route's response into the same normalised answers.
"""

from __future__ import annotations

import base64
import math
import uuid
from dataclasses import dataclass

IMAGES_HEADER = "TypeSafe-Danger-Zone-Images"
JEV_PRICE_PER_INPUT_TOKEN_USD = 0.042 / 1_000_000  # docs.typesafe.ai/models, Jev 1.13 and 1.14


@dataclass(frozen=True)
class Route:
    name: str
    path: str
    credential: str  # key in transport.CREDENTIALS
    wire: str  # "native" or "openai"


ROUTES = {
    "direct": Route("direct", "/v1/systemone", "typesafe", "native"),
    "gateway-typesafe": Route("gateway-typesafe", "/typesafe/v1/systemone", "gateway", "native"),
    "gateway-decisions": Route("gateway-decisions", "/v1/decisions", "gateway", "openai"),
}

BASES = {
    "typesafe": "https://api.typesafe.ai",
    "gateway": "https://ai-gateway.vercel.sh",
}

# Logical pin -> model id sent on each route. The gateway has no jev-preview
# slug in its public model list; it is sent anyway to record the error.
PINS = {
    "direct": {
        "jev-1.14.0": "jev-1.14.0",
        "jev-preview": "jev-preview",
        "jev-latest": "jev-latest",
        "jev-1.13.0": "jev-1.13.0",
    },
    "gateway-typesafe": {
        "jev-1.14.0": "typesafe-ai/jev-1.14.0",
        "jev-preview": "typesafe-ai/jev-preview",
        "jev-latest": "typesafe-ai/jev",
        "jev-1.13.0": "typesafe-ai/jev-1.13.0",
    },
    "gateway-decisions": {
        "jev-1.14.0": "typesafe-ai/jev-1.14.0",
        "jev-preview": "typesafe-ai/jev-preview",
        "jev-latest": "typesafe-ai/jev",
        "jev-1.13.0": "typesafe-ai/jev-1.13.0",
    },
}

NO_IMAGE_STATE = "No picture is attached to this request."


def box_q(name: str, target: str) -> dict:
    return {"name": name, "type": "box", "instructions": f"the {target} in `image`"}


def noul_q(name: str, text: str) -> dict:
    return {"name": name, "type": "noul", "instructions": text}


def count_q(name: str, target: str) -> dict:
    return {
        "name": name,
        "type": "choice",
        "instructions": f"How many of the {target} are in `image`?",
        "criteria": {
            "none": f"There is no {target} in `image`.",
            "one": f"There is exactly one {target} in `image`.",
            "several": f"There is more than one {target} in `image`.",
        },
    }


def encode(route: Route, model: str, questions: list[dict], image_png: bytes | None) -> dict:
    """Build the JSON body for one call. A fresh image reference each call."""
    if route.wire == "native":
        body: dict = {"model": model, "questions": {}}
        if image_png is not None:
            ref = f"img-{uuid.uuid4()}"
            body["state"] = {"image": ref}
            body["assets"] = {ref: {"type": "image", "format": "png",
                                    "data_base64": base64.b64encode(image_png).decode("ascii")}}
        else:
            body["state"] = {"image": NO_IMAGE_STATE}
        for q in questions:
            wire_q = {"type": q["type"], "instructions": q["instructions"]}
            if "criteria" in q:
                wire_q["criteria"] = q["criteria"]
            body["questions"][q["name"]] = wire_q
        return body

    # OpenAI-compatible Decisions API.
    content: list[dict] = [{"type": "input_text", "text": "The picture below is called `image`." if image_png else NO_IMAGE_STATE}]
    if image_png is not None:
        content.append({"type": "input_image",
                        "image_url": "data:image/png;base64," + base64.b64encode(image_png).decode("ascii"),
                        "detail": "high"})
    wire_questions = []
    for q in questions:
        kind = {"noul": "predicate"}.get(q["type"], q["type"])
        wq = {"type": kind, "name": q["name"], "instructions": q["instructions"]}
        if q["type"] == "choice":
            wq["choices"] = [{"value": k, "description": v} for k, v in q["criteria"].items()]
        wire_questions.append(wq)
    return {"model": model, "input": [{"role": "user", "content": content}], "questions": wire_questions}


def headers(route: Route, key: str, images_header: bool) -> dict[str, str]:
    h = {"Authorization": f"Bearer {key}", "Content-Type": "application/json", "Accept": "application/json"}
    if images_header:
        h[IMAGES_HEADER] = "true"
    return h


def parse(route_name: str, body) -> dict:
    """Normalise a 200 response into {model, answers{name: {...}}, usage, gateway}.

    Box answers keep the raw "box" value untouched; metrics.box_vector reads
    it. Probabilities: noul -> "p", predicate -> "p".
    """
    out = {"model": None, "answers": {}, "usage": None, "gateway": None}
    if not isinstance(body, dict):
        return out
    out["model"] = body.get("model")
    out["usage"] = body.get("usage") if isinstance(body.get("usage"), dict) else None
    pm = body.get("provider_metadata")
    gw = pm.get("gateway") if isinstance(pm, dict) else None
    out["gateway"] = gw if isinstance(gw, dict) else None
    answers = body.get("answers")
    items: list[tuple[str, dict]] = []
    if isinstance(answers, dict):
        items = [(k, v) for k, v in answers.items() if isinstance(v, dict)]
    elif isinstance(answers, list):
        items = [(a.get("name") or f"#{i}", a) for i, a in enumerate(answers) if isinstance(a, dict)]
    for name, a in items:
        kind = a.get("type")
        rec = {"type": kind}
        if kind == "box":
            rec["box"] = a.get("box")
            rec["confidence"] = a.get("confidence")
        elif kind == "noul":
            rec["p"] = a.get("noul")
        elif kind == "predicate":
            rec["p"] = a.get("probability")
        elif kind == "choice":
            rec["choice"] = a.get("choice")
            rec["confidence"] = a.get("confidence")
            rec["probabilities"] = a.get("probabilities")
        else:
            rec["raw"] = a
        out["answers"][name] = rec
    return out


def _usd(value) -> float | None:
    """A finite, non-negative amount, or None (so a NaN can never reach the guard)."""
    try:
        usd = float(value)
    except (TypeError, ValueError):
        return None
    return usd if math.isfinite(usd) and usd >= 0 else None


def cost_of(route_name: str, parsed: dict, response_headers: dict[str, str]) -> tuple[float | None, str]:
    """Observed cost of one call and where the number came from."""
    gw = parsed.get("gateway") or {}
    if gw.get("cost") not in (None, ""):
        usd = _usd(gw["cost"])
        if usd is not None:
            return usd, "provider_metadata.gateway.cost"
    for name, value in response_headers.items():
        if "cost" in name.lower():
            usd = _usd(value)
            if usd is not None:
                return usd, f"header:{name}"
    tokens = (parsed.get("usage") or {}).get("input_tokens")
    if isinstance(tokens, int) and not isinstance(tokens, bool) and tokens >= 0:
        return tokens * JEV_PRICE_PER_INPUT_TOKEN_USD, "usage.input_tokens x documented price"
    return None, "unknown"


def answers_complete(parsed: dict | None, questions: list[dict]) -> list[str]:
    """Names of requested questions with no usable answer of the right type.

    An empty list means the call fully answered: a 200 that lacks the box (or
    carries an error body) is not counted as success anywhere in the spike.
    """
    answers = (parsed or {}).get("answers") or {}
    missing = []
    for q in questions:
        a = answers.get(q["name"])
        want = {"noul": ("noul", "predicate")}.get(q["type"], (q["type"],))
        if not a or a.get("type") not in want:
            missing.append(q["name"])
        elif q["type"] == "box" and not isinstance(a.get("box"), (dict, list)):
            missing.append(q["name"])
        elif q["type"] == "noul" and not isinstance(a.get("p"), (int, float)):
            missing.append(q["name"])
    return missing


def error_summary(body, text: str) -> str:
    """One line describing an error body in any of the documented shapes."""
    if isinstance(body, dict):
        err = body.get("error")
        if isinstance(err, dict):
            parts = [str(err.get(k)) for k in ("type", "code", "param") if err.get(k)]
            return f"{err.get('message')} [{', '.join(parts)}]" if parts else str(err.get("message"))
        if "message" in body or "error_type" in body:
            return f"{body.get('message')} [{body.get('error_type')}]"
        if "detail" in body:
            detail = body["detail"]
            if isinstance(detail, dict):
                return f"{detail.get('message')} [{detail.get('error_type') or detail.get('type')}]"
            if isinstance(detail, list):
                return "; ".join(f"{d.get('msg')} [{d.get('type')} at {'.'.join(map(str, d.get('loc', [])))}]"
                                 for d in detail if isinstance(d, dict))[:400]
            return str(detail)[:400]
        return str(body)[:400]
    return (text or "")[:400]
