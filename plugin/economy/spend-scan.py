#!/usr/bin/env python3
# Sums the API list-price cost and the tokens of every Claude call in the
# <claude dir>/projects transcripts for today and the month to date (local
# time) into <claude dir>/claude-deck/spend.txt, the one line the CPU
# and RAM card and the statusbar plugin read; deck's 1 s status tick starts
# this script. Incremental: spend-state.json keeps each
# file's read offset, day totals and the length of spend-seen.txt, which keeps the month's call ids.
# spend-unpriced.txt names the month's models with no price, 1 per line; no such model, no file.
# spend-drift.txt is what the health check model.prices reads: 1 line "none <id>" for a model that has
# no price row now, "older <id>" for one priced by an older model's row; no such model, no file.
# Version: 8
# Last Changed: 2026-12-24 UTC
import datetime
import fcntl
import glob
import importlib.util
import json
import os
import pathlib
import re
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
TOKEN_KEYS = ("input_tokens", "output_tokens")
# The state's price rule: 2 prices the cache writes a total holds beyond its split; a state with none gets them added once.
VERSION = 2
# A model id is outside data; deck/hooks/load.ts holds the same rule.
MODEL_ID = re.compile(r"[A-Za-z0-9._:/@\[\]-]{1,80}")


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
        return {"version": VERSION, "month": month, "files": {}, "days": {}, "seen": [], "unpriced": [], "older": []}
    for key in ("unpriced", "older"):
        state.setdefault(key, [])  # a state of an earlier release
    return state


def load_seen(path: str, month: str, size: "int | None") -> "set | None":
    """The month's ids. What the file holds past `size` came from a save that failed before its state: cut off,
    as the next scan reads those calls again."""
    try:
        if size is not None and os.path.getsize(path) > size:
            os.truncate(path, size)
        with open(path, encoding="utf-8") as stream:
            if stream.readline().rstrip("\n") == month:
                return {line.rstrip("\n") for line in stream}
    except FileNotFoundError:
        return None
    return None


def note_model(names: list, model: str) -> None:
    name = model if MODEL_ID.fullmatch(model) else "unknown"
    if name not in names:
        names.append(name)
        names.sort()


def add_line(raw: bytes, month: str, seen: set, added: list, days: dict, unpriced: list, older: list, cost=prices.usage_cost) -> None:
    """Adds one transcript line's call to its local day at `cost`, once per message id (else requestId).
    A model with no price counts as USD 0 and goes into `unpriced`; one priced by an older model's row, into `older`."""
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
    writes = prices.cache_writes(usage)
    if not any((*writes, *(usage.get(k) for k in (*TOKEN_KEYS, "cache_read_input_tokens")))):
        return  # no tokens: its id would only fill the seen file
    key = msg.get("id") or row.get("requestId")
    if isinstance(key, str):
        if key in seen:
            return
        seen.add(key)
        added.append(key)
    tokens = sum(n for n in (*(usage.get(k) for k in TOKEN_KEYS), *writes) if isinstance(n, int))
    model = str(msg.get("model") or "")
    try:
        usd = cost(usage, model)
    except (TypeError, ValueError):
        usd = 0.0
    if usd is None:
        usd = 0.0
        note_model(unpriced, model)
    elif prices.newer_than_table(model):
        note_model(older, model)
    total = days.setdefault(day, {"usd": 0.0, "tokens": 0})
    total["usd"] += usd
    total["tokens"] += tokens


def read_new(path: str, record: dict, month: str, seen: set, added: list, days: dict, unpriced: list, older: list) -> dict:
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
                add_line(raw, month, seen, added, days, unpriced, older)
    return {"offset": offset, "size": st.st_size, "inode": st.st_ino}


def missed_cost(usage: dict, model: str) -> float:
    """What the first price rule left out of a call: with a split it priced the split alone."""
    if not isinstance(usage.get("cache_creation"), dict):
        return 0.0
    split_only = dict(usage, cache_creation_input_tokens=0)
    return (prices.usage_cost(usage, model) or 0.0) - (prices.usage_cost(split_only, model) or 0.0)


# shortcut: 1 pass with no checkpoint, a kill starts it again; mark each file when a month takes over the card's 600 s limit.
def reprice(state: dict) -> None:
    """Adds the missed cost of every call counted so far to its day. Not a rescan: a transcript that
    is gone would then leave the month; here its calls keep their stored cost."""
    seen, days = set(), {}
    for path, record in state["files"].items():
        try:
            if os.stat(path).st_ino != record.get("inode"):
                continue  # replaced: the scan reads it from 0
            left = record.get("offset", 0)
            with open(path, "rb") as stream:
                for raw in stream:
                    left -= len(raw)
                    if left < 0:
                        break
                    add_line(raw, state["month"], seen, [], days, [], [], missed_cost)
        except OSError:
            continue
    for day, missed in days.items():
        state["days"].setdefault(day, {"usd": 0.0, "tokens": 0})["usd"] += missed["usd"]
    state["version"] = VERSION


def save(state_path: str, state: dict, seen_path: str, seen: set, added: list, rewrite_seen: bool) -> None:
    """The ids first, then the state with their file's length: load_seen drops the ids of a save that stops between."""
    if rewrite_seen:
        write_whole(seen_path, state["month"] + "\n" + "".join(f"{key}\n" for key in seen))
    elif added:
        with open(seen_path, "a", encoding="utf-8") as stream:
            stream.write("\n".join(added) + "\n")
    state["seen_size"] = os.path.getsize(seen_path)
    write_whole(state_path, json.dumps(state))
    added.clear()


def write_names(path: str, lines: list) -> None:
    if lines:
        write_whole(path, "".join(f"{line}\n" for line in lines))
    else:
        pathlib.Path(path).unlink(missing_ok=True)


def scan(now: datetime.datetime, base: str, out: str) -> None:
    month = now.strftime("%Y-%m")
    state_path = os.path.join(out, "spend-state.json")
    state = load_state(state_path, month)
    seen_path = os.path.join(out, "spend-seen.txt")
    legacy_seen = state.pop("seen", None)
    seen = set(legacy_seen) if legacy_seen is not None else load_seen(seen_path, month, state.get("seen_size"))
    rewrite_seen = legacy_seen is not None or seen is None
    if seen is None:
        seen = set()
    added = []
    dirty = legacy_seen is not None
    if state.get("version") != VERSION:
        reprice(state)
        dirty = True
    changed = 0
    files, days = state["files"], state["days"]
    month_start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0).timestamp()
    paths = sorted(glob.glob(os.path.join(glob.escape(base), "projects", "**", "*.jsonl"), recursive=True))
    for path in paths:
        try:
            if os.stat(path).st_mtime < month_start:
                continue
            old_record = files.get(path)
            record = read_new(path, old_record or {}, month, seen, added, days, state["unpriced"], state["older"])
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
    write_names(os.path.join(out, "spend-unpriced.txt"), state["unpriced"])
    # Judged by the table of now: an update that adds the row clears the line, though the past calls keep their cost.
    write_names(os.path.join(out, "spend-drift.txt"),
                [f"none {name}" for name in state["unpriced"] if prices.price_row(name) is None]
                + [f"older {name}" for name in state["older"] if prices.newer_than_table(name)])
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
