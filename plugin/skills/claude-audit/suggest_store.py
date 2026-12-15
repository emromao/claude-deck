# Version: 4
# Last Changed: 2026-11-15 UTC
# Store for script_suggest.py: the atomic file write, the full samples, the worth mark, the fold of
# the hint hook's uses.jsonl into decisions.json and the unused list. Stdlib only, no network.
from __future__ import annotations

import json
import os
import tempfile
from datetime import datetime, timedelta, timezone

from _transcripts import ts_parse

MAKE_COST = 10_000
WORTH_SESSIONS = 3
UNUSED_DAYS = 30


def put(path: str, text: str) -> None:
    # Temp file + os.replace: a reader never sees a half-written file. mkstemp makes it 0600, and
    # a sample can hold a secret.
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".tmp-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp, path)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise


def write(path: str, data) -> None:
    put(path, json.dumps(data, indent=1))


def worth(tokens: int, sessions: int) -> bool:
    return tokens >= MAKE_COST and sessions >= WORTH_SESSIONS


def write_samples(out: str, texts: dict[str, str]) -> None:
    # One <id>.txt per listed item; any other file in samples/ (an id that left the list, a temp
    # file of a crashed run) is deleted, since it can hold a secret.
    sdir = os.path.join(out, "samples")
    os.makedirs(sdir, mode=0o700, exist_ok=True)
    for item_id, text in texts.items():
        put(os.path.join(sdir, item_id + ".txt"), text)
    for name in set(os.listdir(sdir)) - {i + ".txt" for i in texts}:
        os.unlink(os.path.join(sdir, name))


def when(stamp) -> datetime | None:
    t = ts_parse(stamp)
    return t if t is None or t.tzinfo else t.replace(tzinfo=timezone.utc)


def later(a, b):
    return max((s for s in (a, b) if when(s)), key=when, default=None)


def fold_uses(out: str, decisions: list) -> None:
    # Called under run()'s job.lock. The hook appends to uses.jsonl by name, so a line written after
    # the rename starts a new file for the next fold. A .fold left by a crashed run is read first and
    # never replaced; this run's uses.jsonl then waits for the next fold.
    uses, fold = os.path.join(out, "uses.jsonl"), os.path.join(out, "uses.jsonl.fold")
    if not os.path.exists(fold):
        try:
            os.replace(uses, fold)
        except FileNotFoundError:
            return
    tally: dict[str, tuple] = {}
    with open(fold, encoding="utf-8", errors="replace") as f:
        for line in f:
            try:
                rec = json.loads(line)
            except ValueError:
                continue
            if isinstance(rec, dict) and isinstance(rec.get("id"), str):
                n, last = tally.get(rec["id"], (0, None))
                tally[rec["id"]] = (n + 1, later(last, rec.get("ts")))
    for d in decisions:
        if isinstance(d, dict) and d.get("status") == "made" and d.get("id") in tally:
            n, last = tally[d["id"]]
            d["uses"] = (d["uses"] if isinstance(d.get("uses"), int) else 0) + n
            d["last_used"] = later(d.get("last_used"), last)
    # decisions.json first: a crash before the unlink counts these uses twice, never zero times.
    write(os.path.join(out, "decisions.json"), decisions)
    os.unlink(fold)


def unused(decisions: list, now: datetime) -> list[dict]:
    # Made scripts with a path, not used (else not made) within UNUSED_DAYS; one row per id.
    out = []
    seen = set()
    for d in decisions:
        if not (isinstance(d, dict) and d.get("status") == "made" and isinstance(d.get("path"), str)):
            continue
        if d.get("id") in seen:
            continue
        seen.add(d.get("id"))
        t = when(d.get("last_used")) or when(d.get("ts"))
        if t is not None and now - t > timedelta(days=UNUSED_DAYS):
            out.append({
                "id": d.get("id"),
                "path": d["path"],
                "uses": d.get("uses", 0),
                "last_used": d.get("last_used"),
                "owner": d.get("owner"),
            })
    return out
