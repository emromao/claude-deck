# Counts the rule breaks of 1 reply; shipped with the deck plugin, style_report.py loads this file.
# Version: 5
# Last Changed: 2026-11-15 UTC
from __future__ import annotations

import re

_NEG = re.compile(r"\b(?:not|no|never|cannot)\b", re.IGNORECASE)
_BOLD = re.compile(r"\*\*.+?\*\*", re.DOTALL)
_MODAL = re.compile(r"\b(?:should|may|might|could|would)\b", re.IGNORECASE)
_CONTRACTION = re.compile(r"[A-Za-z](?:n['’]t|['’](?:re|ve|ll|m|d))")
_SENTENCE_SPLIT = re.compile(r"[.!?:](?=\s)|\n")


def _strip(text: str) -> str:
    # Text columns never read code: fences (also an unterminated last fence), inline code, table rows.
    text = re.sub(r"```.*?(?:```|$)", "", text, flags=re.DOTALL)
    text = re.sub(r"`[^`]*`", " ", text)
    return re.sub(r"(?m)^[ \t]*\|.*$", "", text)


def _negs(text: str) -> tuple[int, int]:
    "Plain and bold negative counts of 1 text; bold sits inside a **...** span."
    bold = [(m.start(), m.end()) for m in _BOLD.finditer(text)]
    plain = bold_n = 0
    for m in _NEG.finditer(text):
        if any(a <= m.start() < b for a, b in bold):
            bold_n += 1
        else:
            plain += 1
    return plain, bold_n


def _for_you_last(raw: str) -> int:
    "1 when the FOR YOU block ends the reply: after its last line at most 10 lines, each a numbered item, a fence line or an indented continuation. The text of a paste block that opens after the header is skipped."
    lines = raw.split("\n")
    last = max((i for i, ln in enumerate(lines) if "FOR YOU" in ln), default=-1)
    if last < 0:
        return 0
    rest = []
    opened = -1  # index of the open fence line, -1 outside a fence
    for i, ln in enumerate(lines):
        fence = ln.lstrip().startswith("```")
        if i > last and ln.strip() and (fence or opened <= last):
            rest.append(ln)
        if fence:
            opened = -1 if opened >= 0 else i
    if len(rest) > 10:
        return 0
    for ln in rest:
        s = ln.lstrip()
        if not (s[:1].isdigit() or s.startswith("```") or len(s) < len(ln)):
            return 0
    return 1


def counts(text: str) -> dict[str, int]:
    stripped = _strip(text)
    plain, bold_n = _negs(stripped)
    # Line 1 as the reader sees it: the first line with text after the code is stripped.
    first_line = next((ln for ln in stripped.split("\n") if ln.strip()), "")
    first_plain, _ = _negs(first_line)
    sentences = [p for p in (s.strip() for s in _SENTENCE_SPLIT.split(stripped)) if len(p.split()) >= 3]
    return {
        "words": len(stripped.split()),
        "for_you_last": _for_you_last(text),
        "first_line_plain_neg": 1 if first_plain else 0,
        "plain_neg": plain,
        "bold_neg": bold_n,
        "sentences": len(sentences),
        "long_sentences": sum(1 for s in sentences if len(s.split()) > 15),
        "dashes": stripped.count("—") + stripped.count("–"),
        "semicolons": stripped.count(";"),
        "contractions": len(_CONTRACTION.findall(stripped)),
        "modals": len(_MODAL.findall(stripped)),
    }
