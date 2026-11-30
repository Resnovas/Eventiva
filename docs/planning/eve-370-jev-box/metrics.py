"""Pure metrics for the EVE-370 spike: no network, no credentials.

The box answer's coordinate format is one of the things under test, so the
analysis never assumes it. Each candidate convention is a decoder from the
raw four numbers to a normalised top-left [x0, y0, x1, y1] box, and the
convention that best fits the single-object ground truth wins. All candidate
scores are kept so the report shows the margin, not just the winner. A
per-axis linear fit of predicted against true edges backs the choice up
independently of the candidate list.
"""

from __future__ import annotations

import math
import statistics
from typing import Callable, Iterable, Sequence

Box = tuple[float, float, float, float]

# ------------------------------------------------------------------ boxes


def iou(a: Sequence[float], b: Sequence[float], strict: bool = False) -> float:
    """Intersection over union of two [x0, y0, x1, y1] boxes (any units).

    strict=True scores an inverted or zero-area first box as 0 instead of
    reordering its edges, so a broken box invariant costs accuracy visibly.
    """
    if strict and (a[2] <= a[0] or a[3] <= a[1]):
        return 0.0
    ax0, ay0, ax1, ay1 = min(a[0], a[2]), min(a[1], a[3]), max(a[0], a[2]), max(a[1], a[3])
    bx0, by0, bx1, by1 = min(b[0], b[2]), min(b[1], b[3]), max(b[0], b[2]), max(b[1], b[3])
    iw = max(0.0, min(ax1, bx1) - max(ax0, bx0))
    ih = max(0.0, min(ay1, by1) - max(ay0, by0))
    inter = iw * ih
    union = (ax1 - ax0) * (ay1 - ay0) + (bx1 - bx0) * (by1 - by0) - inter
    return inter / union if union > 0 else 0.0


# Known key sets for object-shaped box answers, in [a, b, c, d] order. The
# order matters only for naming the convention; fitting still checks it.
KEY_ORDERS: list[tuple[tuple[str, ...], str]] = [
    (("left", "top", "right", "bottom"), "xyxy"),
    (("x0", "y0", "x1", "y1"), "xyxy"),
    (("x_min", "y_min", "x_max", "y_max"), "xyxy"),
    (("xmin", "ymin", "xmax", "ymax"), "xyxy"),
    (("x1", "y1", "x2", "y2"), "xyxy"),
    (("x", "y", "width", "height"), "xywh"),
    (("x", "y", "w", "h"), "xywh"),
    (("left", "top", "width", "height"), "xywh"),
    (("cx", "cy", "w", "h"), "cxcywh"),
    (("center_x", "center_y", "width", "height"), "cxcywh"),
]


def _number(value) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(f"box value is not a finite number: {value!r}")
    return float(value)


def box_vector(raw) -> tuple[list[float], str | None]:
    """Flatten a raw box answer into four numbers plus the format its keys name.

    Lists and tuples of four numbers are taken in order with no named format.
    Objects are matched against KEY_ORDERS; a nested "box" or "bbox" key is
    followed first. Anything else, including null or non-finite edges, raises
    ValueError so a surprising shape is reported rather than guessed.
    """
    if isinstance(raw, dict):
        for nested in ("box", "bbox", "bounding_box", "boundingBox", "coordinates"):
            if nested in raw:
                return box_vector(raw[nested])
        keys = set(raw)
        for order, name in KEY_ORDERS:
            if set(order) <= keys:
                return [_number(raw[k]) for k in order], name
        raise ValueError(f"unrecognised box keys: {sorted(keys)}")
    if isinstance(raw, (list, tuple)) and len(raw) == 4:
        return [_number(v) for v in raw], None
    raise ValueError(f"unrecognised box value: {str(raw)[:120]}")


def invariant_breaks(vec: list[float]) -> list[str]:
    """Documented invariants for named edges: 0..1, left < right, top < bottom."""
    left, top, right, bottom = vec
    out = []
    if any(v < 0 or v > 1 for v in vec):
        out.append("edge outside 0..1")
    if left > right:
        out.append("left > right")
    if top > bottom:
        out.append("top > bottom")
    if left == right or top == bottom:
        out.append("zero area")
    return out


def _layouts() -> dict[str, Callable[[list[float]], Box]]:
    return {
        "xyxy": lambda v: (v[0], v[1], v[2], v[3]),
        "xywh": lambda v: (v[0], v[1], v[0] + v[2], v[1] + v[3]),
        "cxcywh": lambda v: (v[0] - v[2] / 2, v[1] - v[3] / 2, v[0] + v[2] / 2, v[1] + v[3] / 2),
        "yxyx": lambda v: (v[1], v[0], v[3], v[2]),
        "yxhw": lambda v: (v[1], v[0], v[1] + v[3], v[0] + v[2]),
    }


# unit: fractions of width and height. per_mille: the same times 1000.
# pixels: original pixels. square_tl and square_center: fractions of a square
# canvas whose side is the longest image side, with the image at the top
# left or centred (letterboxing), a common vision-model convention.
SCALES = ("unit", "per_mille", "pixels", "square_tl", "square_center")
ORIGINS = ("top_left", "bottom_left")


def decode(vec: list[float], layout: str, scale: str, origin: str, width: int, height: int,
           reorder: bool = True) -> Box:
    """Decode four raw numbers to a normalised top-left [x0, y0, x1, y1] box."""
    x0, y0, x1, y1 = _layouts()[layout](vec)
    side = max(width, height)
    if scale == "per_mille":
        x0, y0, x1, y1 = x0 / 1000, y0 / 1000, x1 / 1000, y1 / 1000
    elif scale == "pixels":
        x0, x1, y0, y1 = x0 / width, x1 / width, y0 / height, y1 / height
    elif scale in ("square_tl", "square_center"):
        dx = (side - width) / 2 if scale == "square_center" else 0
        dy = (side - height) / 2 if scale == "square_center" else 0
        x0, x1 = (x0 * side - dx) / width, (x1 * side - dx) / width
        y0, y1 = (y0 * side - dy) / height, (y1 * side - dy) / height
    if origin == "bottom_left":
        y0, y1 = 1 - y1, 1 - y0
    if reorder:
        return (min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1))
    return (x0, y0, x1, y1)


def conventions() -> list[tuple[str, str, str]]:
    return [(l, s, o) for l in _layouts() for s in SCALES for o in ORIGINS]


def fit_convention(samples: Iterable[tuple[list[float], Sequence[float], int, int]]) -> list[dict]:
    """Score every convention on (raw vector, truth box normalised, width, height).

    Returns one row per convention, best mean IoU first.
    """
    samples = list(samples)
    rows = []
    for layout, scale, origin in conventions():
        scores = [iou(decode(v, layout, scale, origin, w, h), truth) for v, truth, w, h in samples]
        rows.append({
            "layout": layout, "scale": scale, "origin": origin,
            "mean_iou": statistics.fmean(scores) if scores else 0.0,
            "min_iou": min(scores) if scores else 0.0,
            "n": len(scores),
        })
    rows.sort(key=lambda r: (-r["mean_iou"], -r["min_iou"]))
    return rows


def linear_fit(xs: Sequence[float], ys: Sequence[float]) -> dict | None:
    """Least-squares y = slope * x + intercept, with r squared."""
    if len(xs) < 2 or len(set(xs)) < 2:
        return None
    mx, my = statistics.fmean(xs), statistics.fmean(ys)
    sxx = sum((x - mx) ** 2 for x in xs)
    sxy = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
    slope = sxy / sxx
    intercept = my - slope * mx
    ss_tot = sum((y - my) ** 2 for y in ys)
    ss_res = sum((y - (slope * x + intercept)) ** 2 for x, y in zip(xs, ys))
    return {"slope": round(slope, 4), "intercept": round(intercept, 4),
            "r2": round(1 - ss_res / ss_tot, 4) if ss_tot else None, "n": len(xs)}


# --------------------------------------------------------------- stability


def flip_stats(decisions: Sequence[bool]) -> dict:
    """Repeat-run flips for one case.

    flip_rate is the share of runs that disagree with the majority decision,
    so 0 means every run agreed and 0.5 is the worst possible.
    """
    n = len(decisions)
    if n == 0:
        return {"n": 0, "majority": None, "flip_rate": None, "any_flip": None}
    yes = sum(1 for d in decisions if d)
    majority = yes * 2 >= n
    minority = n - yes if majority else yes
    return {"n": n, "majority": majority, "flip_rate": minority / n, "any_flip": 0 < yes < n}


def jitter(boxes: Sequence[Sequence[float]], width: int, height: int) -> dict:
    """Population standard deviation of each corner across repeat runs.

    Inputs are normalised boxes; pixel values use the image size.
    """
    if len(boxes) < 2:
        return {"n": len(boxes), "std_norm": None, "std_px": None, "max_std_px": None}
    cols = list(zip(*boxes))
    std_norm = [statistics.pstdev(c) for c in cols]
    scale = (width, height, width, height)
    std_px = [s * k for s, k in zip(std_norm, scale)]
    return {
        "n": len(boxes),
        "std_norm": [round(s, 6) for s in std_norm],
        "std_px": [round(s, 3) for s in std_px],
        "max_std_px": round(max(std_px), 3),
    }


# -------------------------------------------------------------- separation


def auc(positives: Sequence[float], negatives: Sequence[float]) -> float | None:
    """Probability a random positive scores above a random negative (ties 0.5)."""
    if not positives or not negatives:
        return None
    wins = 0.0
    for p in positives:
        for q in negatives:
            wins += 1.0 if p > q else 0.5 if p == q else 0.0
    return wins / (len(positives) * len(negatives))


def separation(positives: Sequence[float], negatives: Sequence[float]) -> dict:
    """Whether one threshold cleanly separates present from absent, and the gap."""
    if not positives or not negatives:
        return {"auc": None, "clean": None, "gap": None, "n_present": len(positives), "n_absent": len(negatives)}
    gap = min(positives) - max(negatives)
    return {"auc": auc(positives, negatives), "clean": gap > 0, "gap": round(gap, 6),
            "present_min": min(positives), "absent_max": max(negatives),
            "n_present": len(positives), "n_absent": len(negatives)}


# ---------------------------------------------------------------- latency


def percentile(values: Sequence[float], q: float) -> float | None:
    """Nearest-rank percentile, q in 0..100."""
    if not values:
        return None
    ordered = sorted(values)
    rank = max(1, math.ceil(q / 100 * len(ordered)))
    return ordered[rank - 1]
