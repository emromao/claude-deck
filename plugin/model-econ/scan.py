# Scans Claude Code transcripts into per-session stats files for model economics:
# data/machines/<host>/sessions/<session-id>.json, one per main session with its
# subagents. A main transcript is re-read from the byte offset where its last
# exchange starts (that exchange may still have been open), and its exchanges are
# replaced from that one on; a file that shrank is rebuilt from 0. A changed
# subagent file is re-read whole. Project slugs starting -tmp- are skipped; a
# slug of another machine's stripped copy (`pc--home-x`) is scanned for that
# machine, or skipped where the machine's full copy (`pc-projects/`) exists.
# A session with no model turn yet keeps its files in state at offset 0, so an
# unchanged file is not re-read. A session file holds its main transcript's own size
# and offset, written with its exchanges, so a state.json that is lost or behind
# never adds an exchange twice; state.json is written at most once per STATE_EVERY_S
# and at the end, and forgets missing files. The session files are history: never
# pruned. No message text is stored. A state of an older price rule gets
# the stored costs priced again first. one_per_session merges the copies of a
# session that several machine folders hold.
# Version: 7
# Last Changed: 2026-12-24 UTC
import collections
import json
import os
import re
import time
from pathlib import Path

from transcript import (
    _is_operator,
    is_interactive,
    is_stripped,
    main_exchanges,
    read_rows,
    subagent_task,
    ts_parse,
)

# The price rule of the stored costs, in state.json and in each session file priced again by it. Raise it when
# usage_cost changes for a call already scanned. 2: the cache writes a total holds beyond its split.
VERSION = 2
STATE_EVERY_S = 60  # state.json holds every transcript's entry (over 10 MB on a busy machine): not one write per session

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


def _main(path: Path, host: str, session: dict, saved, size: int) -> dict:
    """The session with its exchanges replaced from the last saved one on, or rebuilt from 0. Its own size and offset
    count; `saved`, the state's entry, only for a file of an older release, which has none."""
    old = session.get("exchanges") or []
    saved = session.get("transcript") or saved
    if saved and size >= saved["size"] and old:
        rows, new, start = _read_main(path, saved["offset"], len(old) - 1)
        # Else the saved offset does not open the last stored exchange: the file was replaced.
        if new and new[0]["start"] == old[-1].get("start"):
            # The path too: Claude Code moves a transcript when its session changes folder.
            session.update(exchanges=old[:-1] + new, last_ts=_last_ts(rows, session.get("last_ts")),
                           project=path.parent.name, path=str(path), transcript={"size": size, "offset": start})
            return session
    rows, new, start = _read_main(path, 0, 0)
    out = {"session": path.stem, "host": host, "project": path.parent.name, "path": str(path),
           "interactive": is_interactive(rows), "last_ts": _last_ts(rows, None), "exchanges": new,
           "subagents": session.get("subagents") or [], "graded_to": -1, "read_to": -1, "tasks": [],
           "transcript": {"size": size, "offset": start}}
    if is_stripped(rows):
        out["stripped"] = True
    return out


def _owner(slug: str, host: str) -> "str | None":
    """The machine of a project folder: `host`, or the prefix of another machine's stripped copy; None with neither."""
    if slug.startswith("-") or DRIVE_RX.match(slug):
        return host
    m = MACHINE_RX.match(slug)
    return m.group(1) if m else None


def _prune(projects: Path, data: Path, host: str, files: dict) -> bool:
    """Drop the entries of missing files under `projects`; whether one was dropped. A main transcript whose session
    file has no offset of its own keeps its entry: with it, the file continues with its grades if it comes back."""
    dropped = False
    for f in [f for f in files if f.startswith(f"{projects}{os.sep}") and not os.path.exists(f)]:
        path = Path(f)
        if path.parent.parent == projects:
            session = _load(data / "machines" / str(_owner(path.parent.name, host)) / "sessions" / (path.stem + ".json"))
            if session and not session.get("transcript"):
                continue
        del files[f]
        dropped = True
    return dropped


def _same_task(old: dict, new: dict) -> bool:
    """Whether a subagent file read again holds the task already stored, so its grade still counts."""
    return all(old.get(k) == new[k] for k in ("start", "end", "turns", "output"))


def _reprice(data: Path, state: dict) -> None:
    """Price the stored exchanges and subagents again from their transcripts, and change nothing else: a rescan from 0
    would drop the grades. A session whose transcript is gone keeps its file. Each file done is marked, so a stopped run goes on."""
    found = False
    for target in data.glob("machines/*/sessions/*.json"):
        found, session = True, _load(target)
        path = Path(session.get("path") or "")
        if session.get("version") == VERSION or not path.is_file():
            continue
        fresh = {(e["n"], e["start"]): e for e in _read_main(path, 0, 0)[1]}
        pairs = [(e, fresh.get((e.get("n"), e.get("start")))) for e in session.get("exchanges") or []]
        for a in session.get("subagents") or []:
            sub = path.parent / path.stem / "subagents" / f"agent-{a.get('agent_id')}.jsonl"
            pairs.append((a, subagent_task(read_rows(sub, 0)[0], {}) if sub.is_file() else None))
        for stored, new in pairs:
            if new is not None:
                stored.update(cost=new["cost"], unpriced=new["unpriced"])
        write_json(target, dict(session, version=VERSION))
    state["version"] = VERSION
    if found:
        write_json(data / "state.json", state)


def _spans(session: dict) -> list:
    """The session's main tasks with a usable first and last exchange."""
    return [t for t in session.get("tasks") or [] if isinstance(t, dict) and type(t.get("first")) is int and type(t.get("last")) is int]


def _subagents(session: dict) -> list:
    return [a for a in session.get("subagents") or [] if isinstance(a, dict)]


def _take_grades(kept: dict, other: dict) -> None:
    """Give `kept` the grades only `other` has: a subagent by its agent id, a main task by its exchange span."""
    mine = {a.get("agent_id"): a for a in _subagents(kept)} | {(t["first"], t["last"]): t for t in _spans(kept)}
    for t in _subagents(other) + _spans(other):
        if t.get("grade") is None:
            continue
        is_span = "agent_id" not in t
        same = mine.get((t["first"], t["last"]) if is_span else t["agent_id"])
        if same is not None:
            if same.get("grade") is None:
                same.update(grade=t["grade"], reason=t.get("reason"))
        elif is_span and not any(k["first"] <= t["last"] and t["first"] <= k["last"] for k in _spans(kept)):
            kept["tasks"] = (kept.get("tasks") or []) + [t]
            for mark in ("graded_to", "read_to"):
                if mark in other:
                    kept[mark] = max(kept.get(mark, -1), other[mark])


# shortcut: by session id only, a fork or resume that repeats exchanges under a new id counts them again; compare message ids when that share matters.
def one_per_session(paths):
    """(path, session) once per session id over the session files `paths` of every machine: the copy with the latest
    last_ts, then the most grades, then the first machine folder, with the grades only another copy has. Writes nothing."""
    copies = collections.defaultdict(list)
    for path in sorted(paths, key=lambda f: f.parent.parent.name):
        copies[path.stem].append(path)

    def rank(copy):
        last = ts_parse(copy[1].get("last_ts"))
        return (last.timestamp() if last else float("-inf"),
                sum(t.get("grade") is not None for t in _spans(copy[1]) + _subagents(copy[1])))

    for same in copies.values():
        loaded = [(path, _load(path)) for path in same]
        path, kept = max(loaded, key=rank)
        for _, other in loaded:
            if other is not kept:
                _take_grades(kept, other)
        yield path, kept


def scan(projects: Path, data: Path, host: str, state: dict) -> dict:
    """Write the session file of every main transcript whose own or subagent files changed since `state`."""
    if state.get("version") != VERSION:
        _reprice(data, state)
    files = state.setdefault("files", {})
    counts = dict.fromkeys(("files_read", "sessions_written", "skipped"), 0)
    state_changed, written = _prune(projects, data, host, files), time.monotonic()
    for path in sorted(projects.glob("*/*.jsonl")):
        name = path.parent.name
        owner = _owner(name, host)
        # A slug that is not this host's own (no leading '-', no drive) is another machine's stripped copy.
        copied = not (name.startswith("-") or DRIVE_RX.match(name))
        if owner is None or name.startswith("-tmp-") or (copied and (
                name[len(owner) + 1:].startswith("-tmp-") or (projects.parent / f"{owner}-projects").is_dir())):
            counts["skipped"] += 1
            continue
        subs = sorted((path.parent / path.stem / "subagents").glob("agent-*.jsonl"))
        # Stat before reading: bytes written during the read show as a change next scan.
        sizes = {str(f): f.stat().st_size for f in (path, *subs, *(s.with_suffix(".meta.json") for s in subs)) if f.exists()}
        changed = {f for f, n in sizes.items() if files.get(f, {}).get("size") != n}
        if not changed:
            continue
        target = data / "machines" / owner / "sessions" / (path.stem + ".json")
        session, saved = _load(target), {}
        if str(path) in changed:
            session = _main(path, owner, session, files.get(str(path)), sizes[str(path)])
            saved[str(path)] = session["transcript"]
            counts["files_read"] += 1
        by_id = {s.get("agent_id"): s for s in session.get("subagents") or []}
        for sub in subs:
            meta_path = sub.with_suffix(".meta.json")
            if not {str(sub), str(meta_path)} & changed:
                continue
            meta = _load(meta_path)
            rows, end = read_rows(sub, 0)
            aid = sub.stem[len("agent-"):]
            old, task = by_id.get(aid, {}), subagent_task(rows, meta)
            if str(sub) in changed and not _same_task(old, task):
                old = {}
            by_id[aid] = dict(task, agent_id=aid, grade=old.get("grade"), reason=old.get("reason"))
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
        else:
            write_json(target, session)
            counts["sessions_written"] += 1
            files.update(saved)
        state_changed = True
        if time.monotonic() - written >= STATE_EVERY_S:
            write_json(data / "state.json", state)
            state_changed, written = False, time.monotonic()
    if state_changed:
        write_json(data / "state.json", state)
    return counts
