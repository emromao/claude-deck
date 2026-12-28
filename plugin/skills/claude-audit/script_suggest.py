# Version: 11
# Last Changed: 2026-12-24 UTC
# Script suggestions: finds the inline Bash scripts Claude writes again and again in the local
# transcripts (<home>/projects/**/*.jsonl) and lists them for the deck tools tab. Stdlib only, no
# LLM and no network; it writes only under <home>/claude-deck/script-suggest/ and, through
# transcript_index.py, <home>/claude-deck/transcript-index/.
from __future__ import annotations

import argparse
import fcntl
import glob
import hashlib
import json
import os
import sys
import time
from collections import Counter
from datetime import datetime, timezone

import transcript_index
from _transcripts import claude_dir, ts_parse
from script_events import code_only, line_hash, line_hashes, normalize, parse, tool_uses
from suggest_owner import Owners, start_owner
from suggest_store import fold_uses, unused, worth, write, write_samples

MIN_COUNT = 3
SIMILAR = 0.5
TOP = 10
DAYS = 30
EVERY_MS = 86_400_000
CHECK_MS = 3_600_000


def jaccard(a: set[str], b: set[str]) -> float:
    union = len(a | b)
    return len(a & b) / union if union else 0.0


def commands(home: str, days: int) -> list[dict]:
    # One dict per unique Bash tool_use id (a resumed session copies rows, ids included) of
    # MIN_CHARS or more, from the transcripts changed within `days`. Main files go first, so a
    # subagent file finds the owner at the call that spawned it.
    root = os.path.join(home, "projects")
    cutoff = time.time() - days * 86400
    paths = []
    for path in glob.glob(os.path.join(glob.escape(root), "**", "*.jsonl"), recursive=True):
        try:
            if os.path.getmtime(path) >= cutoff:
                paths.append(path)
        except OSError:
            continue
    paths.sort(key=lambda p: ("subagents" in os.path.relpath(p, root).split(os.sep)[1:], p))

    def work(db) -> list[dict]:
        transcript_index.prune(db)
        transcript_index.update(db, paths)
        return replay(db, root, paths)

    return transcript_index.with_index(home, work)


def replay(db, root: str, paths: list[str]) -> list[dict]:
    seen: set[str] = set()
    owners = Owners()
    out = []
    for path in paths:
        session = os.path.basename(path)[: -len(".jsonl")]
        parts = os.path.relpath(path, root).split(os.sep)
        if "subagents" in parts[1:]:
            # <project>/<session>/subagents/[workflows/<run>/]agent-*.jsonl counts under its session.
            session = parts[parts.index("subagents", 1) - 1]
        tag = start_owner(path, root, owners)
        for pos, kind, data in transcript_index.events(db, path):
            if kind == "owner":
                tag = data
            elif kind == "workflow":
                owners.workflows[data[0]] = data[1]
            elif kind == "spawn":
                owners.spawn[data] = tag
            elif kind == "bash" and data[0] not in seen:
                tid, stamp, chars, hashes = data
                seen.add(tid)
                out.append({
                    "id": tid,
                    "session": session,
                    "ts": stamp,
                    "chars": chars,
                    "lines": set(hashes),
                    "skill": tag,
                    "path": path,
                    "pos": pos,
                })
    return out


def read_back(cmd: dict) -> str | None:
    # The index holds no text: the command comes from its transcript row, None when that changed.
    try:
        with open(cmd["path"], "rb") as f:
            f.seek(cmd["pos"])
            line = f.readline()
    except OSError:
        return None
    for block, args in tool_uses(parse(line)):
        if block.get("id") == cmd["id"] and isinstance(args.get("command"), str):
            command = code_only(args["command"])
            if len(command) == cmd["chars"] and line_hashes(command) == cmd["lines"]:
                return command
    return None


def group(cmds: list[dict]) -> list[list[dict]]:
    # First fit in time order: a command joins the first group whose first member it resembles.
    # The line index only narrows the candidates: a jaccard of SIMILAR (0.5) needs half of the larger
    # set in common, so 2 such sets share one of their rarest n // 2 + 1 lines (1 order for all sets),
    # and neither holds over twice the lines of the other.
    groups: list[list[dict]] = []
    index: dict[str, list[int]] = {}
    freq = Counter(line for cmd in cmds for line in cmd["lines"])
    for cmd in sorted(cmds, key=lambda c: c["ts"]):
        size = len(cmd["lines"])
        rare = sorted(cmd["lines"], key=lambda line: (freq[line], line))[: size // 2 + 1]
        for i in sorted({i for line in rare for i in index.get(line, ())}):
            lines = groups[i][0]["lines"]
            if size <= 2 * len(lines) and len(lines) <= 2 * size and jaccard(lines, cmd["lines"]) >= SIMILAR:
                groups[i].append(cmd)
                break
        else:
            for line in rare:
                index.setdefault(line, []).append(len(groups))
            groups.append([cmd])
    return groups


def tokens_of(members: list[dict]) -> int:
    return sum(c["chars"] for c in members) // 4


def item(members: list[dict], first: str, latest: str) -> dict:
    # first, latest: the command text of the first and the newest member.
    lines = sorted(normalize(first))
    tag, n = Counter(c["skill"] for c in members).most_common(1)[0]
    head = next((line.strip() for line in latest.splitlines() if line.strip()), "")
    sessions, tokens = len({c["session"] for c in members}), tokens_of(members)
    return {
        "id": hashlib.sha1("\n".join(lines).encode("utf-8")).hexdigest()[:10],
        "count": len(members),
        "sessions": sessions,
        "tokens": tokens,
        "worth": worth(tokens, sessions),
        "skill": tag if n * 2 > len(members) else None,
        "head": head[:80],
        # The newest copy: the shape in use now (in full in samples/<id>.txt).
        "sample": latest[:1200],
        "lines": lines,
        "last_seen": members[-1]["ts"],
    }


def out_dir(home: str) -> str:
    return os.path.join(home, "claude-deck", "script-suggest")


def load(path: str):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def fresh(data, now: datetime) -> bool:
    # ts is the scan start. One CHECK_MS of slack: the hourly check writes its stamp just before
    # it starts this run, so a 24 h gate here would skip it and scan only every 48 h. A ts in the
    # future (the clock was set back) is not fresh.
    try:
        age_ms = (now - ts_parse(data["ts"])).total_seconds() * 1000
    except (KeyError, TypeError, ValueError):
        return False
    return 0 <= age_ms < EVERY_MS - CHECK_MS


def find(data, item_id: str, key: str = "items"):
    items = data.get(key) if isinstance(data, dict) else None
    for it in items if isinstance(items, list) else ():
        if isinstance(it, dict) and it.get("id") == item_id:
            return it
    return None


def run(home: str, days: int, force: bool) -> int:
    out = out_dir(home)
    os.makedirs(out, exist_ok=True)
    path = os.path.join(out, "suggestions.json")
    with open(os.path.join(out, "job.lock"), "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 0  # another session's scan runs now
        start = datetime.now(timezone.utc)
        if not force and fresh(load(path), start):
            return 0
        cmds = commands(home, days)
        decisions = load(os.path.join(out, "decisions.json"))
        if isinstance(decisions, list):
            fold_uses(out, decisions)
        else:
            decisions = []
        decided = [
            {line_hash(x) for x in d["lines"] if isinstance(x, str)}
            for d in decisions
            if isinstance(d, dict) and d.get("status") != "removed" and isinstance(d.get("lines"), list)
        ]
        groups = [
            g for g in group(cmds)
            if len(g) >= MIN_COUNT and not any(jaccard(g[0]["lines"], d) >= SIMILAR for d in decided)
        ]
        groups.sort(key=tokens_of, reverse=True)
        # (item, the newest member's full text): the text goes to samples/<id>.txt only.
        listed = []
        for g in groups:
            if len(listed) == TOP:
                break
            first, latest = read_back(g[0]), read_back(g[-1])
            if first is None or latest is None:
                changed = g[0] if first is None else g[-1]
                print(f"script_suggest: {changed['path']} changed during the scan; a group is left out", file=sys.stderr)
                continue
            listed.append((item(g, first, latest), latest))
        write_samples(out, {it["id"]: text for it, text in listed})
        write(path, {
            "ts": start.isoformat(),
            "days": days,
            "scanned": len(cmds),
            "items": [it for it, _ in listed],
            "unused": unused(decisions, start),
        })
    return 0


def unknown(item_id: str) -> int:
    print(f"script_suggest: no suggestion {item_id}", file=sys.stderr)
    return 2


def sample_path(home: str, item_id: str) -> str:
    return os.path.join(out_dir(home), "samples", item_id + ".txt")


def show(home: str, item_id: str, full: bool = False) -> int:
    data = load(os.path.join(out_dir(home), "suggestions.json"))
    it = find(data, item_id)
    if it is None:
        # An unused made script: make-script's remove mode reads its path and owner here.
        it = find(data, item_id, "unused")
    elif full:
        try:
            with open(sample_path(home, item_id), encoding="utf-8") as f:
                it["sample"] = f.read()
        except OSError:
            pass  # a scan from before samples/: the stored 1200 chars
    if it is None:
        return unknown(item_id)
    print(json.dumps(it, indent=1))
    return 0


def decide(home: str, item_id: str, status: str, path_arg: str | None = None) -> int:
    out = out_dir(home)
    if not os.path.isdir(out):
        return unknown(item_id)
    path, dpath = os.path.join(out, "suggestions.json"), os.path.join(out, "decisions.json")
    with open(os.path.join(out, "job.lock"), "a") as lock:
        # Waits out a running scan, so its write can neither bring the item back nor lose this decision.
        fcntl.flock(lock, fcntl.LOCK_EX)
        data = load(path)
        it = find(data, item_id)
        if it is None and status != "removed":
            return unknown(item_id)
        decisions = load(dpath) if os.path.exists(dpath) else []
        if not isinstance(decisions, list):
            # The only record of past decisions: never overwrite a garbled one.
            print(f"script_suggest: {dpath} is not a JSON list; fix or remove it", file=sys.stderr)
            return 1
        if status == "removed":
            # The made entry lives in decisions.json only: its item left the list when it was made.
            gone = [d for d in decisions if isinstance(d, dict) and d.get("id") == item_id and d.get("status") == "made"]
            if not gone:
                return unknown(item_id)
            for d in gone:
                d["status"] = "removed"
            write(dpath, decisions)
            if isinstance(data, dict) and isinstance(data.get("unused"), list):
                data["unused"] = [u for u in data["unused"] if not (isinstance(u, dict) and u.get("id") == item_id)]
                write(path, data)
            return 0
        stamp = datetime.now(timezone.utc).isoformat()
        entry = {"id": item_id, "status": status, "lines": it.get("lines", []), "ts": stamp}
        if status == "made":
            entry["owner"] = it.get("skill")
            if path_arg:
                entry["path"] = os.path.abspath(os.path.expanduser(path_arg))
        decisions.append(entry)
        write(dpath, decisions)
        data["items"] = [i for i in data["items"] if i is not it]
        write(path, data)
        # The id left the list, and its sample can hold a secret.
        if os.path.exists(sample_path(home, item_id)):
            os.unlink(sample_path(home, item_id))
    return 0


def main(argv=None) -> int:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument(
        "--home",
        default=claude_dir(),
        help="the Claude config dir (default: $CLAUDE_CONFIG_DIR or ~/.claude)",
    )
    parser = argparse.ArgumentParser(description="Repeated inline Bash scripts in the local transcripts.")
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("run", parents=[common], help="scan, at most once a day unless --force")
    p.add_argument("--days", type=int, default=DAYS)
    p.add_argument("--force", action="store_true")
    p = sub.add_parser("show", parents=[common], help="print one suggestion (or unused made script) as JSON")
    p.add_argument("id")
    p.add_argument("--full", action="store_true", help="the whole sample, not its first 1200 chars")
    p = sub.add_parser(
        "decide", parents=[common],
        help="reject or mark made (the group stays hidden), or mark a made script removed",
    )
    p.add_argument("id")
    p.add_argument("status", choices=("rejected", "made", "removed"))
    p.add_argument("--path", help="made: the script file")
    args = parser.parse_args(argv)
    if args.cmd == "run":
        return run(args.home, args.days, args.force)
    if args.cmd == "show":
        return show(args.home, args.id, args.full)
    return decide(args.home, args.id, args.status, args.path)


if __name__ == "__main__":
    sys.exit(main())
