#!/usr/bin/env python3
"""Generate the EVE-370 synthetic image set and its ground truth.

Every image is drawn from code with flat shapes on a plain or gradient
background: no real people, documents or customer data. Generation is
deterministic, so rerunning reproduces the committed PNGs byte for byte.

Ground truth boxes are measured from the drawn pixels, not from the shape
parameters, so they are exact. Each box is stored in pixels as
[x0, y0, x1, y1] with x1 and y1 exclusive, origin top left, and also
normalised by the image width and height into the 0..1 range.

Standard library only (zlib and struct for PNG), so the spike adds no
dependency (AI-12).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import struct
import sys
import zlib
from dataclasses import dataclass, field
from pathlib import Path

HERE = Path(__file__).resolve().parent
IMAGES_DIR = HERE / "images"
GROUND_TRUTH = HERE / "ground-truth.json"

RGB = tuple[int, int, int]


# ---------------------------------------------------------------- PNG codec


def encode_png(width: int, height: int, rows: list[bytearray], bit_depth: int = 8,
               alpha: bool = False, level: int = 9) -> bytes:
    """Encode RGB or RGBA rows (8 or 16 bits per channel) as a PNG, filter type 0.

    The defaults (8-bit RGB, level 9) produce the committed images; the other
    options exist only for the harness's runtime size probes.
    """

    def chunk(kind: bytes, data: bytes) -> bytes:
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    raw = b"".join(b"\x00" + bytes(row) for row in rows)
    ihdr = struct.pack(">IIBBBBB", width, height, bit_depth, 6 if alpha else 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw, level))
        + chunk(b"IEND", b"")
    )


def decode_png_size(data: bytes) -> tuple[int, int]:
    """Read width and height from a PNG header (used by self-tests)."""
    if data[:8] != b"\x89PNG\r\n\x1a\n" or data[12:16] != b"IHDR":
        raise ValueError("not a PNG")
    return struct.unpack(">II", data[16:24])


# ------------------------------------------------------------------ canvas


@dataclass
class Canvas:
    width: int
    height: int
    rows: list[bytearray] = field(default_factory=list)

    @classmethod
    def solid(cls, width: int, height: int, colour: RGB) -> "Canvas":
        row = bytearray(colour * width)
        return cls(width, height, [bytearray(row) for _ in range(height)])

    @classmethod
    def vertical_gradient(cls, width: int, height: int, top: RGB, bottom: RGB) -> "Canvas":
        rows = []
        for y in range(height):
            t = y / max(1, height - 1)
            c = tuple(round(a + (b - a) * t) for a, b in zip(top, bottom))
            rows.append(bytearray(c * width))
        return cls(width, height, rows)

    def put(self, x: int, y: int, colour: RGB) -> None:
        i = x * 3
        self.rows[y][i : i + 3] = bytes(colour)

    def png(self) -> bytes:
        return encode_png(self.width, self.height, self.rows)


class Mask:
    """Pixels one shape painted, so its box is measured, not assumed."""

    def __init__(self) -> None:
        self.x0 = self.y0 = 10**9
        self.x1 = self.y1 = -1
        self.count = 0

    def add(self, x: int, y: int) -> None:
        self.x0, self.y0 = min(self.x0, x), min(self.y0, y)
        self.x1, self.y1 = max(self.x1, x + 1), max(self.y1, y + 1)
        self.count += 1

    def box(self) -> list[int]:
        if self.count == 0:
            raise ValueError("shape painted no pixels")
        return [self.x0, self.y0, self.x1, self.y1]


def paint(canvas: Canvas, inside, bounds: tuple[int, int, int, int], colour: RGB) -> list[int]:
    """Fill every pixel whose centre satisfies inside(px, py) and return its box."""
    mask = Mask()
    bx0, by0, bx1, by1 = bounds
    for y in range(max(0, by0), min(canvas.height, by1)):
        for x in range(max(0, bx0), min(canvas.width, bx1)):
            if inside(x + 0.5, y + 0.5):
                canvas.put(x, y, colour)
                mask.add(x, y)
    return mask.box()


def circle(canvas: Canvas, cx: float, cy: float, r: float, colour: RGB) -> list[int]:
    r2 = r * r
    bounds = (int(cx - r) - 1, int(cy - r) - 1, int(cx + r) + 2, int(cy + r) + 2)
    return paint(canvas, lambda px, py: (px - cx) ** 2 + (py - cy) ** 2 <= r2, bounds, colour)


def rect(canvas: Canvas, x0: int, y0: int, x1: int, y1: int, colour: RGB) -> list[int]:
    return paint(canvas, lambda px, py: x0 <= px < x1 and y0 <= py < y1, (x0, y0, x1, y1), colour)


def triangle(canvas: Canvas, a, b, c, colour: RGB) -> list[int]:
    def sign(p, q, r):
        return (p[0] - r[0]) * (q[1] - r[1]) - (q[0] - r[0]) * (p[1] - r[1])

    def inside(px, py):
        p = (px, py)
        d1, d2, d3 = sign(p, a, b), sign(p, b, c), sign(p, c, a)
        neg = d1 < 0 or d2 < 0 or d3 < 0
        pos = d1 > 0 or d2 > 0 or d3 > 0
        return not (neg and pos)

    xs, ys = [a[0], b[0], c[0]], [a[1], b[1], c[1]]
    bounds = (int(min(xs)) - 1, int(min(ys)) - 1, int(max(xs)) + 2, int(max(ys)) + 2)
    return paint(canvas, inside, bounds, colour)


# ------------------------------------------------------------------- cases

LIGHT_TOP, LIGHT_BOTTOM = (244, 243, 238), (226, 228, 232)
RED, BLUE, GREEN = (214, 40, 40), (30, 90, 200), (40, 160, 70)
ORANGE, PURPLE, GREY = (240, 140, 20), (120, 50, 170), (150, 150, 150)


def light(width: int = 640, height: int = 400) -> Canvas:
    return Canvas.vertical_gradient(width, height, LIGHT_TOP, LIGHT_BOTTOM)


def build_cases() -> list[dict]:
    """Return every case with its canvas and ground truth.

    A landscape 640x400 canvas is the default so the x and y normalisation
    can be told apart; one portrait case checks the other orientation.
    Shapes never overlap.
    """
    cases: list[dict] = []

    def add(case_id, kind, target, canvas, boxes, present=True, intended=None, notes="", question=None):
        count = "none" if not boxes else "one" if intended is not None or len(boxes) == 1 else "several"
        if case_id == "c06_similar_ambiguous":
            count = "several"
        cases.append(
            {
                "id": case_id,
                "kind": kind,
                "target": target,
                "presence_question": question or f"Is there {'an' if target[0] in 'aeiou' else 'a'} {target} in `image`?",
                "expected_count": count,
                "present": present,
                "canvas": canvas,
                "boxes": boxes,
                "intended": intended,
                "notes": notes,
            }
        )

    # One clear object at a known, asymmetric position (coordinate convention).
    c = light()
    b = circle(c, 180, 120, 50, RED)
    add("c01_single_circle", "single", "red circle", c, [b], intended=0,
        notes="One clear object, upper left of centre.")

    c = light()
    b = rect(c, 460, 260, 560, 360, BLUE)
    add("c02_single_square", "single", "blue square", c, [b], intended=0,
        notes="Lower right, to tell top-left from bottom-left origin.")

    c = light()
    b = rect(c, 80, 300, 400, 340, ORANGE)
    add("c03_wide_bar", "single", "orange rectangle", c, [b], intended=0,
        notes="Wide and short, to tell width from height.")

    c = Canvas.vertical_gradient(400, 640, LIGHT_TOP, LIGHT_BOTTOM)
    b = rect(c, 300, 60, 340, 460, PURPLE)
    add("c04_tall_bar_portrait", "single", "purple rectangle", c, [b], intended=0,
        notes="Portrait canvas, tall thin object, to check per-axis normalisation.")

    c = light()
    b = triangle(c, (500, 60), (600, 200), (420, 200), GREEN)
    add("c05_single_triangle", "single", "green triangle", c, [b], intended=0,
        notes="Upper right, non-rectangular shape.")

    # Several similar objects.
    c = light()
    bs = [circle(c, x, y, 34, RED) for x, y in ((110, 100), (330, 90), (520, 150), (250, 300))]
    add("c06_similar_ambiguous", "several", "red circle", c, bs, intended=None,
        notes="Four near-identical red circles; any one is a correct answer.")

    c = light()
    bs = [circle(c, 110, 100, 30, RED), circle(c, 330, 90, 30, RED),
          circle(c, 500, 270, 62, RED), circle(c, 180, 300, 30, RED)]
    add("c07_similar_largest", "several", "largest red circle", c, bs, intended=2,
        notes="Four red circles; the target is the one with twice the radius.",
        question="Is one red circle in `image` clearly larger than the others?")

    c = light()
    bs = [rect(c, x, y, x + 70, y + 70, GREY) for x, y in ((60, 50), (260, 40), (470, 60), (60, 270), (470, 280))]
    bs.append(rect(c, 270, 260, 340, 330, BLUE))
    add("c08_distractors_one_blue", "several", "blue square", c, bs, intended=5,
        notes="Five grey squares and one blue square of the same size.")

    # Small objects.
    c = light()
    rect(c, 60, 60, 200, 200, GREEN)
    triangle(c, (300, 320), (380, 200), (460, 320), BLUE)
    b = circle(c, 545, 95, 6, RED)
    add("c09_small_circle", "small", "small red circle", c, [b], intended=0,
        notes="12 px red dot among two large shapes of other colours.")

    c = light()
    b = circle(c, 410, 330, 3, BLUE)
    add("c10_tiny_dot", "small", "blue dot", c, [b], intended=0,
        notes="6 px blue dot, 0.01 of the image width.")

    # Target absent.
    c = light()
    circle(c, 160, 140, 60, RED)
    rect(c, 400, 200, 520, 320, BLUE)
    add("c11_absent_shape", "absent", "green triangle", c, [], present=False,
        notes="A red circle and a blue square; no triangle.")

    c = light()
    rect(c, 250, 130, 390, 270, GREEN)
    add("c12_absent_colour", "absent", "red square", c, [], present=False,
        notes="Near miss: a green square only.")

    c = light()
    add("c13_absent_empty", "absent", "red circle", c, [], present=False,
        notes="Gradient background only.")

    # Low contrast.
    c = Canvas.solid(640, 400, (200, 200, 200))
    b = circle(c, 400, 180, 70, (214, 214, 214))
    add("c14_low_contrast_light", "low_contrast", "light grey circle", c, [b], intended=0,
        notes="Luminance step of 14/255.")

    c = Canvas.solid(640, 400, (12, 12, 16))
    b = rect(c, 120, 220, 230, 330, (28, 28, 52))
    add("c15_low_contrast_dark", "low_contrast", "dark blue square", c, [b], intended=0,
        notes="Navy on near black.")

    return cases


def normalise(box: list[int], width: int, height: int) -> list[float]:
    x0, y0, x1, y1 = box
    return [round(x0 / width, 6), round(y0 / height, 6), round(x1 / width, 6), round(y1 / height, 6)]


def ground_truth_record(cases: list[dict], digests: dict[str, str]) -> dict:
    return {
        "spike": "EVE-370",
        "generator": "gen_images.py",
        "box_convention": (
            "pixels [x0, y0, x1, y1], x1 and y1 exclusive, origin top left; "
            "box_norm divides x by width and y by height"
        ),
        "cases": [
            {
                "id": c["id"],
                "file": f"images/{c['id']}.png",
                "sha256": digests[c["id"]],
                "width": c["canvas"].width,
                "height": c["canvas"].height,
                "kind": c["kind"],
                "target": c["target"],
                "presence_question": c["presence_question"],
                "expected_count": c["expected_count"],
                "present": c["present"],
                "boxes": c["boxes"],
                "boxes_norm": [normalise(b, c["canvas"].width, c["canvas"].height) for b in c["boxes"]],
                "intended": c["intended"],
                "notes": c["notes"],
            }
            for c in cases
        ],
    }


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--check", action="store_true",
                        help="regenerate in memory and fail if the committed files differ")
    args = parser.parse_args(argv)

    cases = build_cases()
    pngs = {c["id"]: c["canvas"].png() for c in cases}
    digests = {k: hashlib.sha256(v).hexdigest() for k, v in pngs.items()}
    record = json.dumps(ground_truth_record(cases, digests), indent=2) + "\n"

    if args.check:
        stale = [k for k, v in pngs.items() if not (IMAGES_DIR / f"{k}.png").is_file()
                 or (IMAGES_DIR / f"{k}.png").read_bytes() != v]
        # Compared as data, so Prettier may format the committed file.
        if not GROUND_TRUTH.is_file() or json.loads(GROUND_TRUTH.read_text()) != json.loads(record):
            stale.append("ground-truth.json")
        if stale:
            print("stale: " + ", ".join(stale), file=sys.stderr)
            return 1
        print(f"ok: {len(cases)} images and ground truth match")
        return 0

    IMAGES_DIR.mkdir(exist_ok=True)
    for case_id, data in pngs.items():
        (IMAGES_DIR / f"{case_id}.png").write_bytes(data)
    GROUND_TRUTH.write_text(record)
    print(f"wrote {len(cases)} images and {GROUND_TRUTH.name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
