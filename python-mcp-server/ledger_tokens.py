"""The "heuristic-v1" token estimator of lean-context, ported to Python for the ctx-ledger.

An estimate, not the model's tokenizer: never present it as billing.  ctx-ledger's conformance test runs this module and
the TypeScript original over the same texts and fails when they disagree, so the counter name in a ledger line means the
same thing in every layer.  Stdlib only.
"""

from __future__ import annotations

import math
import re

COUNTER = "heuristic-v1"

_SEGMENT = re.compile(
    r"[A-Z]?[a-z]+|[A-Z]+(?![a-z])|[0-9]+|[ \t]+|\r?\n|[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]+|[\u0080-\uffff]"
)
# JavaScript counts an astral character as two UTF-16 code units, Python as one code point; the original counts code units.
_ASTRAL = re.compile("[\U00010000-\U0010ffff]")


def count_tokens(text: str) -> int:
    text = _ASTRAL.sub("\u0080\u0080", text)
    tokens = 0
    for match in _SEGMENT.finditer(text):
        segment = match.group(0)
        first = ord(segment[0])
        if first in (32, 9):
            if len(segment) > 1:
                tokens += math.ceil(len(segment) / 4)
        elif first in (10, 13):
            tokens += 1
        elif 48 <= first <= 57:
            tokens += math.ceil(len(segment) / 3)
        elif 65 <= first <= 90 or 97 <= first <= 122:
            tokens += math.ceil(len(segment) / 6)
        elif first < 128:
            tokens += math.ceil(len(segment) / 2)
        else:
            tokens += 1
    return tokens
