# Version: 8
# Last Changed: 2026-12-14 UTC
# Script suggestions: finds the inline Bash scripts Claude writes again and again in the local
# transcripts (<home>/projects/**/*.jsonl) and lists them for the deck tools tab. Stdlib only, no
# LLM and no network; it writes only under <home>/claude-deck/script-suggest/.
from __future__ import annotations

import argparse
import fcntl
import glob
import hashlib
import json
import os
import re
import sys
import time
from collections import Counter
from datetime import datetime, timezone

from _transcripts import claude_dir, iter_rows, ts_parse
from suggest_owner import Owners, start_owner, typed_skill
from suggest_store import fold_uses, unused, worth, write, write_samples

MIN_CHARS = 300
MIN_COUNT = 3
SIMILAR = 0.5
TOP = 10
DAYS = 30
EVERY_MS = 86_400_000
CHECK_MS = 3_600_000
# A heredoc is code when an interpreter reads its script from it (`python3 - <<`, `bash <<`) or
# cat/tee writes it to a code file (`cat > t.py <<`); fed to cat, tee or an existing script (`x.py post 12 - <<`) its body is data (a page or comment
# body) that no script replaces, so code_only drops it before the length check and the grouping.
HEREDOC = re.compile(r"(?<!<)<<(-?)\s*(['\"]?)([A-Za-z_]\w*)\2")
_INTERP = r"\b(?:python3?|bash|sh|zsh|node|perl|ruby)(?:\s+-[A-Za-z]+)*"
CODE_HEREDOC = re.compile(
    _INTERP + r"(?:\s+-(?:\s[^\n<]*)?|\s*)<<"
    # cat/tee and a code file name on the heredoc line, before or after the << (`cat <<EOF > t.py`).
    + r"|\b(?:cat|tee)\b(?=[^\n]*<<)[^\n]*\.(?:py|sh|bash|js|mjs|ts|pl|rb)\b"
)


def code_only(command: str) -> str:
    out, end, keep = [], None, True
    depth = 0
    for line in command.split("\n"):
        if end is not None:
            if (line.lstrip("\t") if end[1] else line) == end[0]:
                end = None
                out.append(line)
            elif keep:
                out.append(line)
            continue
        out.append(line)
        # A shift inside (( arithmetic )) is not a redirect; the expression may span lines.
        for token in re.finditer(r"\(\(|[()]|(?<!<)<<", line):
            op = token.group()
            if op == "((" or (depth and op == "("):
                depth += len(op)
            elif depth and op == ")":
                depth -= 1
            elif not depth and op == "<<":
                m = HEREDOC.match(line, token.start())
                if m:
                    end, keep = (m.group(3), m.group(1) == "-"), bool(CODE_HEREDOC.search(line))
                    break
    return "\n".join(out)

VOLATILE = (
    (re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"), "<uuid>"),
    (re.compile(r"(?<![\w.])/(?:[\w.@+-]+/)*[\w.@+-]+/?"), "<path>"),
    (re.compile(r"\b[0-9a-f]{7,}\b"), "<hex>"),
    (re.compile(r"\b\d+\b"), "<n>"),
)


def normalize(command: str) -> set[str]:
    for pattern, token in VOLATILE:
        command = pattern.sub(token, command)
    return {" ".join(line.split()) for line in command.splitlines()} - {""}


def jaccard(a: set[str], b: set[str]) -> float:
    union = len(a | b)
    return len(a & b) / union if union else 0.0


def tool_rows(path: str):
    return iter_rows(path, ('"tool_use"', "<command-name>", '"toolUseResult"'))


def commands(home: str, days: int) -> list[dict]:
    # One dict per unique Bash tool_use id (a resumed session copies rows, ids included) of
    # MIN_CHARS or more, from the transcripts changed within `days`. Main files go first, so a
    # subagent file finds the owner at the call that spawned it.
    root = os.path.join(home, "projects")
    cutoff = time.time() - days * 86400
    seen: set[str] = set()
    owners = Owners()
    out = []
    paths = glob.glob(os.path.join(glob.escape(root), "**", "*.jsonl"), recursive=True)
    for path in sorted(paths, key=lambda p: ("subagents" in os.path.relpath(p, root).split(os.sep)[1:], p)):
        try:
            if os.path.getmtime(path) < cutoff:
                continue
        except OSError:
            continue
        session = os.path.basename(path)[: -len(".jsonl")]
        parts = os.path.relpath(path, root).split(os.sep)
        if "subagents" in parts[1:]:
            # <project>/<session>/subagents/[workflows/<run>/]agent-*.jsonl counts under its session.
            session = parts[parts.index("subagents", 1) - 1]
        tag = start_owner(path, root, owners)
        for row in tool_rows(path):
            tag = typed_skill(row) or tag
            result = row.get("toolUseResult")
            if isinstance(result, dict) and isinstance(result.get("runId"), str) and isinstance(result.get("scriptPath"), str):
                owners.workflows[result["runId"]] = result["scriptPath"]
            msg = row.get("message")
            content = msg.get("content") if isinstance(msg, dict) else None
            for block in content if isinstance(content, list) else ():
                if not isinstance(block, dict) or block.get("type") != "tool_use":
                    continue
                args = block.get("input") if isinstance(block.get("input"), dict) else {}
                if block.get("name") == "Skill":
                    tag = args["skill"] if isinstance(args.get("skill"), str) else tag
                    continue
                if block.get("name") in ("Agent", "Task") and isinstance(block.get("id"), str):
                    owners.spawn[block["id"]] = tag
                    continue
                tid, command = block.get("id"), args.get("command")
                if block.get("name") != "Bash" or not isinstance(tid, str) or tid in seen:
                    continue
                if not isinstance(command, str):
                    continue
                command = code_only(command)
                if len(command) < MIN_CHARS:
                    continue
                seen.add(tid)
                stamp = row.get("timestamp")
                out.append({
                    "id": tid,
                    "session": session,
                    "ts": stamp if isinstance(stamp, str) else "",
                    "command": command,
                    "lines": normalize(command),
                    "skill": tag,
                })
    return out


def group(cmds: list[dict]) -> list[list[dict]]:
    # First fit in time order: a command joins the first group whose first member it resembles.
    # The line index only narrows the candidates: a group sharing no line has jaccard 0.
    groups: list[list[dict]] = []
    index: dict[str, list[int]] = {}
    for cmd in sorted(cmds, key=lambda c: c["ts"]):
        near = sorted({i for line in cmd["lines"] for i in index.get(line, ())})
        for i in near:
            if jaccard(groups[i][0]["lines"], cmd["lines"]) >= SIMILAR:
                groups[i].append(cmd)
                break
        else:
            for line in cmd["lines"]:
                index.setdefault(line, []).append(len(groups))
            groups.append([cmd])
    return groups


def item(members: list[dict]) -> dict:
    first, latest = members[0], members[-1]
    lines = sorted(first["lines"])
    tag, n = Counter(c["skill"] for c in members).most_common(1)[0]
    head = next((line.strip() for line in latest["command"].splitlines() if line.strip()), "")
    sessions, tokens = len({c["session"] for c in members}), sum(len(c["command"]) for c in members) // 4
    return {
        "id": hashlib.sha1("\n".join(lines).encode("utf-8")).hexdigest()[:10],
        "count": len(members),
        "sessions": sessions,
        "tokens": tokens,
        "worth": worth(tokens, sessions),
        "skill": tag if n * 2 > len(members) else None,
        "head": head[:80],
        # The newest copy: the shape in use now (in full in samples/<id>.txt).
        "sample": latest["command"][:1200],
        "lines": lines,
        "last_seen": latest["ts"],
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
        except OSError:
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
            {x for x in d["lines"] if isinstance(x, str)}
            for d in decisions
            if isinstance(d, dict) and d.get("status") != "removed" and isinstance(d.get("lines"), list)
        ]
        # (item, the newest member's full text): the text goes to samples/<id>.txt only.
        listed = [
            (item(g), g[-1]["command"])
            for g in group(cmds)
            if len(g) >= MIN_COUNT and not any(jaccard(g[0]["lines"], d) >= SIMILAR for d in decided)
        ]
        listed.sort(key=lambda p: p[0]["tokens"], reverse=True)
        listed = listed[:TOP]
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
