#!/usr/bin/env python3
# Sums the API list-price cost and the tokens of every Claude call in the
# <claude dir>/projects transcripts for today and the month to date (local
# time) into <claude dir>/claude-deck/spend.txt, the one line the status line
# and the CPU and RAM card read. Incremental: spend-state.json keeps each
# file's read offset and day totals; spend-seen.txt keeps the month's call ids.
# Version: 3
# Last Changed: 2026-12-14 UTC
import datetime
import fcntl
import glob
import importlib.util
import json
import os
import pathlib
import sys

_root = pathlib.Path(__file__).resolve().parents[1]
_spec = importlib.util.spec_from_file_location("econ_prices", _root / "model-econ" / "prices.py")
prices = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(prices)
_spec = importlib.util.spec_from_file_location("_transcripts", _root / "skills" / "claude-audit" / "_transcripts.py")
_transcripts = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_transcripts)

# A killed first run keeps the progress of every this many files.
CHECKPOINT_FILES = 200
# Cache reads stay out: they dominate the volume and cost about 1/50 of an input token.
TOKEN_KEYS = ("input_tokens", "output_tokens", "cache_creation_input_tokens")


def write_whole(path: str, text: str) -> None:
    temp = f"{path}.{os.getpid()}.tmp"
    try:
        with open(temp, "w", encoding="utf-8") as stream:
            stream.write(text)
        os.replace(temp, path)
    except BaseException:
        # A full disk must leave no temp file behind: each failed scan would add one.
        try:
            os.remove(temp)
        except OSError:
            pass
        raise


def load_state(path: str, month: str) -> dict:
    try:
        with open(path, encoding="utf-8") as stream:
            state = json.load(stream)
    except (OSError, ValueError):
        state = None
    if not isinstance(state, dict) or state.get("month") != month:
        return {"month": month, "files": {}, "days": {}, "seen": []}
    return state


def load_seen(path: str, month: str) -> "set | None":
    try:
        with open(path, encoding="utf-8") as stream:
            if stream.readline().rstrip("\n") == month:
                return {line.rstrip("\n") for line in stream}
    except FileNotFoundError:
        return None
    return None


def add_line(raw: bytes, month: str, seen: set, added: list, days: dict) -> None:
    """Adds one transcript line's call to its local day, once per message id (else requestId)."""
    if b'"usage"' not in raw:
        return
    try:
        row = json.loads(raw)
    except ValueError:
        return
    if not isinstance(row, dict) or row.get("type") != "assistant":
        return
    msg = row.get("message")
    usage = msg.get("usage") if isinstance(msg, dict) else None
    at = _transcripts.ts_parse(row.get("timestamp"))
    if not isinstance(usage, dict) or at is None or at.tzinfo is None:
        return
    day = at.astimezone().date().isoformat()
    if not day.startswith(month):
        return
    key = msg.get("id") or row.get("requestId")
    if isinstance(key, str):
        if key in seen:
            return
        seen.add(key)
        added.append(key)
    tokens = sum(n for n in (usage.get(k) for k in TOKEN_KEYS) if isinstance(n, int))
    try:
        usd = prices.usage_cost(usage, str(msg.get("model") or "")) or 0.0
    except (TypeError, ValueError):
        usd = 0.0
    total = days.setdefault(day, {"usd": 0.0, "tokens": 0})
    total["usd"] += usd
    total["tokens"] += tokens


def read_new(path: str, record: dict, month: str, seen: set, added: list, days: dict) -> dict:
    """Reads the complete lines after the record's offset; a shrunk or replaced file from 0."""
    st = os.stat(path)
    offset = record.get("offset", 0)
    if record.get("inode") != st.st_ino or st.st_size < record.get("size", 0):
        offset = 0
    if st.st_size > offset:
        with open(path, "rb") as stream:
            stream.seek(offset)
            for raw in stream:
                if not raw.endswith(b"\n"):
                    break  # a line still being written: the next run reads it whole
                offset += len(raw)
                add_line(raw, month, seen, added, days)
    return {"offset": offset, "size": st.st_size, "inode": st.st_ino}


# shortcut: a kill between the 2 writes can count a call copied into another file twice; add a journal if the totals ever drift.
def save(state_path: str, state: dict, seen_path: str, seen: set, added: list, rewrite_seen: bool) -> None:
    write_whole(state_path, json.dumps(state))
    if rewrite_seen:
        write_whole(seen_path, state["month"] + "\n" + "".join(f"{key}\n" for key in seen))
    elif added:
        with open(seen_path, "a", encoding="utf-8") as stream:
            stream.write("\n".join(added) + "\n")
    added.clear()


def scan(now: datetime.datetime, base: str, out: str) -> None:
    month = now.strftime("%Y-%m")
    state_path = os.path.join(out, "spend-state.json")
    state = load_state(state_path, month)
    seen_path = os.path.join(out, "spend-seen.txt")
    legacy_seen = state.pop("seen", None)
    seen = set(legacy_seen) if legacy_seen is not None else load_seen(seen_path, month)
    rewrite_seen = legacy_seen is not None or seen is None
    if seen is None:
        seen = set()
    added = []
    dirty = legacy_seen is not None
    changed = 0
    files, days = state["files"], state["days"]
    month_start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0).timestamp()
    paths = sorted(glob.glob(os.path.join(glob.escape(base), "projects", "**", "*.jsonl"), recursive=True))
    for path in paths:
        try:
            if os.stat(path).st_mtime < month_start:
                continue
            old_record = files.get(path)
            record = read_new(path, old_record or {}, month, seen, added, days)
        except OSError:
            continue  # gone or unreadable: the next run tries it again
        if record != old_record:
            files[path] = record
            changed += 1
            dirty = True
            if changed == CHECKPOINT_FILES:
                save(state_path, state, seen_path, seen, added, rewrite_seen)
                changed = 0
                dirty = rewrite_seen = False
    if dirty or added:
        save(state_path, state, seen_path, seen, added, rewrite_seen)
    today = now.date().isoformat()
    day = days.get(today, {"usd": 0.0, "tokens": 0})
    mtd_usd = sum(d["usd"] for d in days.values())
    mtd_tokens = sum(d["tokens"] for d in days.values())
    write_whole(os.path.join(out, "spend.txt"),
                f"{today} {day['usd']:.2f} {mtd_usd:.2f} {day['tokens']} {mtd_tokens}\n")


def main(now: "datetime.datetime | None" = None) -> int:
    base = _transcripts.claude_dir()
    out = os.path.join(base, "claude-deck")
    try:
        os.makedirs(out, exist_ok=True)
        with open(os.path.join(out, "spend.lock"), "w", encoding="utf-8") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return 0  # another reader started a scan: it writes the line
            scan(now or datetime.datetime.now().astimezone(), base, out)
    except OSError as err:
        print(f"spend-scan: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
