# Scans Claude Code transcripts into per-session stats files for model economics:
# data/machines/<host>/sessions/<session-id>.json, one per main session with its
# subagents. A main transcript is re-read from the byte offset where its last
# exchange starts (that exchange may still have been open), and its exchanges are
# replaced from that one on; a file that shrank is rebuilt from 0. A changed
# subagent file is re-read whole. Project slugs starting -tmp- are skipped; a
# slug of another machine's stripped copy (`pc--home-x`) is scanned for that
# machine, or skipped where the machine's full copy (`pc-projects/`) exists.
# A session with no model turn yet keeps its files in state at offset 0, so an
# unchanged file is not re-read. state.json is written after each session file,
# never before it. No message text is stored.
# Version: 5
# Last Changed: 2026-12-14 UTC
import json
import os
import re
from pathlib import Path

from transcript import (
    _is_operator,
    is_interactive,
    is_stripped,
    main_exchanges,
    read_rows,
    subagent_task,
)

MACHINE_RX = re.compile(r"^(.+?)-(?=-|[A-Za-z]--)")  # pc--home-x -> pc, old-vm9974--home-x -> old-vm9974
DRIVE_RX = re.compile(r"^[A-Za-z]--")  # a Windows drive slug (C--Users-x) is its own machine's home


def write_json(path: Path, obj) -> None:
    """Atomic write: <name>.tmp, then os.replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(obj), encoding="utf-8")
    os.replace(tmp, path)


def _load(path: Path) -> dict:
    try:
        obj = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return obj if isinstance(obj, dict) else {}


def _read_main(path: Path, offset: int, first_n: int):
    """read_rows' rule with each line's start kept: (rows, exchanges from `first_n`, start of the last exchange or 0)."""
    rows, opens, pos = [], [], offset
    with open(path, "rb") as f:
        f.seek(offset)
        for line in f:
            if not line.endswith(b"\n"):
                break
            try:
                row = json.loads(line.decode("utf-8", errors="replace"))
            except ValueError:
                row = None
            if isinstance(row, dict):
                rows.append(row)
                # The row main_exchanges opens an exchange on.
                if row.get("type") == "user" and not row.get("isSidechain") and _is_operator(row):
                    opens.append(pos)
            pos += len(line)
    return rows, main_exchanges(rows, first_n), (opens[-1] if opens else 0)


def _last_ts(rows, default):
    return next((r["timestamp"] for r in reversed(rows) if r.get("timestamp")), default)


def _main(path: Path, host: str, session: dict, saved, size: int):
    """(session, offset): exchanges replaced from the last saved one on, or the session rebuilt from 0."""
    old = session.get("exchanges") or []
    if saved and size >= saved["size"] and old:
        rows, new, start = _read_main(path, saved["offset"], len(old) - 1)
        if new:  # else the saved offset opens no exchange: the file was replaced
            session.update(exchanges=old[:-1] + new, last_ts=_last_ts(rows, session.get("last_ts")))
            return session, start
    rows, new, start = _read_main(path, 0, 0)
    out = {"session": path.stem, "host": host, "project": path.parent.name, "path": str(path),
           "interactive": is_interactive(rows), "last_ts": _last_ts(rows, None), "exchanges": new,
           "subagents": session.get("subagents") or [], "graded_to": -1, "read_to": -1, "tasks": []}
    if is_stripped(rows):
        out["stripped"] = True
    return out, start


def scan(projects: Path, data: Path, host: str, state: dict) -> dict:
    """Write the session file of every main transcript whose own or subagent files changed since `state`."""
    files = state.setdefault("files", {})
    counts = dict.fromkeys(("files_read", "sessions_written", "skipped"), 0)
    state_changed = False
    for path in sorted(projects.glob("*/*.jsonl")):
        name, owner = path.parent.name, host
        if name.startswith("-tmp-"):
            counts["skipped"] += 1
            continue
        # A slug that is not this host's own (no leading '-', no drive) is another machine's stripped copy.
        if not (name.startswith("-") or DRIVE_RX.match(name)):
            m = MACHINE_RX.match(name)
            if m is None or name[m.end():].startswith("-tmp-") or (projects.parent / f"{m.group(1)}-projects").is_dir():
                counts["skipped"] += 1
                continue
            owner = m.group(1)
        subs = sorted((path.parent / path.stem / "subagents").glob("agent-*.jsonl"))
        # Stat before reading: bytes written during the read show as a change next scan.
        sizes = {str(f): f.stat().st_size for f in (path, *subs, *(s.with_suffix(".meta.json") for s in subs)) if f.exists()}
        changed = {f for f, n in sizes.items() if files.get(f, {}).get("size") != n}
        if not changed:
            continue
        target = data / "machines" / owner / "sessions" / (path.stem + ".json")
        session, saved = _load(target), {}
        if str(path) in changed:
            session, offset = _main(path, owner, session, files.get(str(path)), sizes[str(path)])
            saved[str(path)] = {"size": sizes[str(path)], "offset": offset}
            counts["files_read"] += 1
        by_id = {s.get("agent_id"): s for s in session.get("subagents") or []}
        for sub in subs:
            meta_path = sub.with_suffix(".meta.json")
            if not {str(sub), str(meta_path)} & changed:
                continue
            meta = _load(meta_path)
            rows, end = read_rows(sub, 0)
            aid = sub.stem[len("agent-"):]
            old = {} if str(sub) in changed else by_id.get(aid, {})
            by_id[aid] = dict(subagent_task(rows, meta), agent_id=aid, grade=old.get("grade"), reason=old.get("reason"))
            saved[str(sub)] = {"size": sizes[str(sub)], "offset": end}
            if str(meta_path) in sizes:
                saved[str(meta_path)] = {"size": sizes[str(meta_path)], "offset": sizes[str(meta_path)]}
            counts["files_read"] += 1
        session["subagents"] = list(by_id.values())
        if session.get("stripped") and session.get("exchanges"):
            # One ungraded task over all exchanges: extract counts it, grade.py never selects it.
            last = session["exchanges"][-1]["n"]
            session.update(tasks=[{"first": session["exchanges"][0]["n"], "last": last, "grade": None, "reason": None}],
                           graded_to=last, read_to=last)
        if not any(e["turns"] for e in session.get("exchanges") or []):
            counts["skipped"] += 1  # no model turn yet: no session file, re-read from 0 when it grows
            files[str(path)] = {"size": sizes[str(path)], "offset": 0}  # its subagents are read again with it
            state_changed = True
            continue
        write_json(target, session)
        counts["sessions_written"] += 1
        files.update(saved)
        write_json(data / "state.json", state)
    if state_changed:
        write_json(data / "state.json", state)
    return counts
