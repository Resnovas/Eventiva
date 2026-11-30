"""HTTP transport, credential handling, redaction and the spend guard.

Security boundaries (EVE-370 rules and AI-PAY-1):

* Keys come only from TYPESAFE_API_KEY and AI_GATEWAY_API_KEY, read from the
  process environment or, failing that, a gitignored .env.local. A key is
  validated as a plain token, never printed, logged or written, and never
  placed in an exception message.
* Every saved record passes through Vault.scrub(): the Authorization header
  becomes "[REDACTED]", and any loaded key, or any 8-character-or-longer
  prefix or suffix of one, is removed from every string and object key.
  Image payloads are replaced by their size and digest.
* Requests never follow redirects, so a key is only ever sent to the host
  the plan named. Each call names one credential; nothing retries on
  another key or route (AI-PAY-1 check 1).
* The spend guard fails closed: it refuses a call that would take the
  recorded spend past the cap, and refuses everything if the ledger holds a
  value that is not a finite, non-negative number.
"""

from __future__ import annotations

import email.utils
import hashlib
import http.client
import json
import math
import os
import re
import time
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[2]

CREDENTIALS = {
    "typesafe": "TYPESAFE_API_KEY",
    "gateway": "AI_GATEWAY_API_KEY",
}

REDACTED = "[REDACTED]"
SECRET_HEADER_NAMES = {"authorization", "x-api-key", "api-key", "x-typesafe-api-key", "proxy-authorization", "cookie", "set-cookie"}
TOKEN = re.compile(r"^[A-Za-z0-9._~+/=:-]{16,512}$")
MIN_FRAGMENT = 8


class MissingCredential(Exception):
    """The named environment variable is not set. Carries only the name."""

    def __init__(self, variable: str) -> None:
        super().__init__(variable)
        self.variable = variable


class InvalidCredential(Exception):
    """The variable is set but is not a plain token. Carries only the name."""

    def __init__(self, variable: str) -> None:
        super().__init__(f"{variable} is not a plain token (whitespace, control characters or wrong length)")
        self.variable = variable


class SpendCapReached(Exception):
    pass


def _parse_dotenv(text: str) -> dict[str, str]:
    """KEY=value lines; quotes, a leading export, inline comments and a BOM handled."""
    values: dict[str, str] = {}
    for raw in text.lstrip("﻿").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        name, _, value = line.partition("=")
        name = re.sub(r"^export\s+", "", name.strip())
        value = value.strip()
        if value[:1] in ("'", '"'):
            end = value.find(value[0], 1)
            value = value[1:end] if end > 0 else value[1:]
        else:
            value = re.split(r"\s+#", value, maxsplit=1)[0].strip()
        values.setdefault(name, value)
    return values


def _dotenv_sources() -> list[tuple[Path, dict[str, str]]]:
    out = []
    for path in (HERE / ".env.local", REPO_ROOT / ".env.local"):
        if path.is_file():
            out.append((path, _parse_dotenv(path.read_text(encoding="utf-8", errors="replace"))))
    return out


def _lookup(var: str) -> tuple[str | None, str | None]:
    """The value and where it came from ("environment" or a .env.local path)."""
    value = os.environ.get(var)
    if value:
        return value, "environment"
    for path, values in _dotenv_sources():
        if values.get(var):
            return values[var], str(path.relative_to(REPO_ROOT))
    return None, None


def credential_status() -> dict[str, str]:
    """Per variable: "set (source)", "MISSING" or "INVALID". Never the value."""
    out = {}
    for var in CREDENTIALS.values():
        value, source = _lookup(var)
        if not value:
            out[var] = "MISSING"
        elif not TOKEN.match(value.strip()):
            out[var] = "INVALID"
        else:
            out[var] = f"set ({source})"
    return out


def credentials_distinct() -> bool:
    values = [(_lookup(v)[0] or "").strip() for v in CREDENTIALS.values()]
    return not (values[0] and values[0] == values[1])


class Vault:
    """Holds loaded keys in memory for one run and redacts them everywhere."""

    def __init__(self) -> None:
        self._keys: dict[str, str] = {}
        self.sources: dict[str, str] = {}

    def key(self, credential: str) -> str:
        var = CREDENTIALS[credential]
        if credential not in self._keys:
            value, source = _lookup(var)
            if not value:
                raise MissingCredential(var)
            value = value.strip()
            if not TOKEN.match(value):
                raise InvalidCredential(var)
            self._keys[credential] = value
            self.sources[credential] = source or "unknown"
        return self._keys[credential]

    def _fragments(self) -> list[str]:
        frags = set()
        for value in self._keys.values():
            for n in range(len(value), MIN_FRAGMENT - 1, -1):
                frags.add(value[:n])
                frags.add(value[-n:])
        return sorted(frags, key=len, reverse=True)

    def scrub_text(self, text: str) -> str:
        for frag in self._fragments():
            if frag in text:
                text = text.replace(frag, REDACTED)
        # Belt and braces: bearer tokens in any echoed text.
        return re.sub(r"(?i)(bearer\s+)[A-Za-z0-9._~+/=:-]{8,}", r"\1" + REDACTED, text)

    def scrub(self, value):
        if isinstance(value, str):
            return self.scrub_text(value)
        if isinstance(value, list):
            return [self.scrub(v) for v in value]
        if isinstance(value, dict):
            return {self.scrub_text(str(k)): self.scrub(v) for k, v in value.items()}
        return value

    def redact_headers(self, headers: dict[str, str]) -> dict[str, str]:
        out = {}
        for name, value in headers.items():
            out[self.scrub_text(name)] = REDACTED if name.lower() in SECRET_HEADER_NAMES else self.scrub_text(str(value))
        return out


def summarise_images(value):
    """Replace base64 image payloads with their length and digest for storage."""
    if isinstance(value, str):
        m = re.match(r"^(data:image/[a-z+]+;base64,)?([A-Za-z0-9+/=]{512,})$", value)
        if m:
            digest = hashlib.sha256(value.encode()).hexdigest()[:16]
            return f"<image base64 {len(value)} chars sha256:{digest}>"
        return value
    if isinstance(value, list):
        return [summarise_images(v) for v in value]
    if isinstance(value, dict):
        return {k: summarise_images(v) for k, v in value.items()}
    return value


@dataclass
class Response:
    status: int
    headers: dict[str, str]
    body: object
    raw_text: str
    latency_ms: float
    error: str | None = None
    reused_connection: bool = False


_CONNECTIONS: dict[tuple[str, str], http.client.HTTPConnection] = {}


def _connection(scheme: str, netloc: str, timeout: float) -> tuple[http.client.HTTPConnection, bool]:
    key = (scheme, netloc)
    conn = _CONNECTIONS.get(key)
    if conn is not None:
        conn.timeout = timeout
        if conn.sock is not None:
            conn.sock.settimeout(timeout)
        return conn, True
    cls = http.client.HTTPSConnection if scheme == "https" else http.client.HTTPConnection
    conn = cls(netloc, timeout=timeout)
    _CONNECTIONS[key] = conn
    return conn, False


def _drop(scheme: str, netloc: str) -> None:
    conn = _CONNECTIONS.pop((scheme, netloc), None)
    if conn is not None:
        try:
            conn.close()
        except Exception:  # noqa: BLE001 - closing a broken socket must not raise
            pass


def close_all() -> None:
    for scheme, netloc in list(_CONNECTIONS):
        _drop(scheme, netloc)


def send(method: str, url: str, headers: dict[str, str], body: dict | None, timeout: float = 120.0) -> Response:
    """One HTTP call over a kept-alive connection. No redirects, no retries.

    A stale kept-alive connection that fails before any response byte is
    reopened once and the same request resent to the same host with the same
    headers (a transport detail, not a retry on another route or key). Any
    exception becomes status 0 with only the exception's type name, so no
    header value can reach a message or traceback.
    """
    parts = urlsplit(url)
    path = parts.path + (f"?{parts.query}" if parts.query else "")
    data = json.dumps(body).encode() if body is not None else None
    for reconnect in (False, True):
        conn, reused = _connection(parts.scheme, parts.netloc, timeout)
        start = time.perf_counter()
        try:
            conn.request(method, path, body=data, headers=headers)
            resp = conn.getresponse()
        except (http.client.RemoteDisconnected, BrokenPipeError, ConnectionResetError) as exc:
            _drop(parts.scheme, parts.netloc)
            if reused and not reconnect:
                continue
            return Response(0, {}, None, "", (time.perf_counter() - start) * 1000, error=type(exc).__name__)
        except Exception as exc:  # noqa: BLE001 - see docstring: type name only
            _drop(parts.scheme, parts.netloc)
            return Response(0, {}, None, "", (time.perf_counter() - start) * 1000, error=type(exc).__name__)
        status, rheaders, error = resp.status, dict(resp.getheaders()), None
        try:
            raw = resp.read()
        except Exception as exc:  # noqa: BLE001 - a cut body is recorded, not raised
            raw, error = b"", f"incomplete body: {type(exc).__name__}"
            _drop(parts.scheme, parts.netloc)
        latency = (time.perf_counter() - start) * 1000
        if resp.will_close:
            _drop(parts.scheme, parts.netloc)
        text = raw.decode("utf-8", "replace")
        try:
            parsed = json.loads(text) if text else None
        except json.JSONDecodeError:
            parsed = None
        return Response(status, rheaders, parsed, text, latency, error, reused)
    raise AssertionError("unreachable")


def retry_after_seconds(headers: dict[str, str], fallback: float, max_wait: float) -> float:
    """Retry-After as seconds or an HTTP date, clamped to [0, max_wait]."""
    found = next(((k.lower(), v) for k, v in headers.items() if k.lower() in ("retry-after", "retry-after-ms")), None)
    wait = fallback
    if found is not None:
        name, value = found
        try:
            wait = float(value) / (1000 if name == "retry-after-ms" else 1)
        except ValueError:
            try:
                when = email.utils.parsedate_to_datetime(value)
                wait = when.timestamp() - time.time()
            except (TypeError, ValueError, IndexError, OverflowError):
                wait = fallback
    if not math.isfinite(wait):
        wait = fallback
    return min(max(wait, 0.0), max_wait)


def read_jsonl(path: Path) -> list[dict]:
    """Parse a JSONL file, tolerating only a torn final line (interrupted write)."""
    if not path.is_file():
        return []
    lines = [l for l in path.read_text().splitlines() if l.strip()]
    out = []
    for i, line in enumerate(lines):
        try:
            out.append(json.loads(line))
        except json.JSONDecodeError:
            if i == len(lines) - 1:
                print(f"warning: ignoring torn last line in {path.name}")
                continue
            raise
    return out


def append_jsonl(path: Path, rec: dict, sync: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    data = (json.dumps(rec, sort_keys=True, allow_nan=False) + "\n").encode()
    fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
    try:
        os.write(fd, data)
        if sync:
            os.fsync(fd)
    finally:
        os.close(fd)


class SpendGuard:
    """Tracks recorded spend across runs in a ledger and enforces the cap.

    Before each attempt the guard needs a per-call estimate; after it, the
    harness records the observed cost when the response states one, else
    the estimate, and marks which.
    """

    def __init__(self, ledger: Path, cap_usd: float) -> None:
        self.ledger = ledger
        self.cap = cap_usd

    def spent(self) -> float:
        total = 0.0
        for rec in read_jsonl(self.ledger):
            usd = rec.get("usd")
            if not isinstance(usd, (int, float)) or not math.isfinite(usd) or usd < 0:
                return math.inf  # fail closed on a corrupt ledger
            total += usd
        return total

    def check(self, estimate_usd: float) -> None:
        spent = self.spent()
        if not (spent + estimate_usd <= self.cap):
            raise SpendCapReached(f"spent {spent:.4f} + next {estimate_usd:.4f} > cap {self.cap:.2f} USD")

    def record(self, usd: float, source: str, call_id: str, credential: str) -> None:
        append_jsonl(self.ledger, {"call": call_id, "usd": usd, "source": source, "credential": credential}, sync=True)
