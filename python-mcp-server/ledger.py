"""Opt-in token ledger writer: appends one JSON line per call to the file named by CTX_LEDGER_FILE.

Python port of ctx-ledger's canonical/ledger.ts; the format is ctx-ledger's SPEC.md.  ctx-ledger's conformance test
makes this module write lines and checks each one with the real validator, so it stays in step with the spec.
Stdlib only.  Recording never raises: a tool call must not fail because its accounting failed.
"""

from __future__ import annotations

import json
import math
import os
import re
import secrets
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Optional

_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}")
MAX_LINE_BYTES = 4096
_MAX_META_KEYS = 12
_MAX_META_VALUE = 128


def _id_or(value: Optional[str], fallback: Optional[str]) -> Optional[str]:
    return value if value is not None and _ID.fullmatch(value) else fallback


def _count(n: Any) -> int:
    if isinstance(n, bool) or not isinstance(n, (int, float)) or not math.isfinite(n) or n < 0:
        raise ValueError("count")
    return int(math.floor(n + 0.5))  # round half up, as JavaScript's Math.round does


class LedgerRecorder:
    def __init__(self, path: str, layer: str, counter: str, session: str, task: Optional[str]) -> None:
        self._path = path
        self._layer = layer
        self._counter = counter
        self._session = session
        self._task = task
        #: Calls that could not be written (invalid, too large or an unwritable file).
        self.dropped = 0

    def record(
        self,
        kind: str,
        sent: float,
        baseline: Optional[float] = None,
        task: Optional[str] = None,
        meta: Optional[Mapping[str, Any]] = None,
    ) -> None:
        try:
            if not _ID.fullmatch(kind):
                raise ValueError("kind")
            now = datetime.now(timezone.utc)
            event: dict[str, Any] = {
                "v": 1,
                "ts": now.strftime("%Y-%m-%dT%H:%M:%S") + f".{now.microsecond // 1000:03d}Z",
                "session": self._session,
                "layer": self._layer,
                "kind": kind,
                "sent": _count(sent),
                "counter": self._counter,
            }
            if baseline is not None:
                event["baseline"] = _count(baseline)
            chosen = _id_or(task, self._task)
            if chosen is not None:
                event["task"] = chosen
            if meta is not None:
                kept: dict[str, Any] = {}
                for key, value in list(meta.items())[:_MAX_META_KEYS]:
                    if not isinstance(key, str) or not _ID.fullmatch(key):
                        continue
                    if isinstance(value, str):
                        kept[key] = value[:_MAX_META_VALUE]
                    elif isinstance(value, bool) or (isinstance(value, (int, float)) and math.isfinite(value)):
                        kept[key] = value
                if kept:
                    event["meta"] = kept
            line = json.dumps(event, separators=(",", ":"), ensure_ascii=False) + "\n"
            if len(line.encode("utf-8")) > MAX_LINE_BYTES:
                raise ValueError("size")
            Path(self._path).parent.mkdir(parents=True, exist_ok=True)
            with open(self._path, "a", encoding="utf-8", newline="") as handle:
                handle.write(line)
        except Exception:  # noqa: BLE001 - accounting must never break a tool call
            self.dropped += 1


def ledger_from_env(layer: str, counter: str, env: Optional[Mapping[str, str]] = None) -> Optional[LedgerRecorder]:
    """A recorder for one layer, or None when CTX_LEDGER_FILE is not set (the ledger is opt-in and costs nothing off).

    CTX_LEDGER_SESSION and CTX_LEDGER_TASK let a host that launches several layers give them one session or task id;
    without them each process is its own session and no task spans layers.
    """
    source = os.environ if env is None else env
    path = source.get("CTX_LEDGER_FILE")
    if not path:
        return None
    session = _id_or(source.get("CTX_LEDGER_SESSION"), f"p-{secrets.token_hex(4)}")
    return LedgerRecorder(path, layer, counter, session or "p-unknown", _id_or(source.get("CTX_LEDGER_TASK"), None))
