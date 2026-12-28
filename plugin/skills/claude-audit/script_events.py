# Version: 1
# Last Changed: 2026-12-24 UTC
# The script scan's extractor for transcript_index.py: the events script_suggest.py replays, and the
# code_only and normalize a command goes through first. Stdlib only, no network. An event never holds
# command text, only hashes of its lines: a command can hold a secret.
from __future__ import annotations

import hashlib
import json
import re

from suggest_owner import typed_skill

MIN_CHARS = 300
MARKS = (b'"tool_use"', b"<command-name>", b'"toolUseResult"')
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


def line_hash(line: str) -> str:
    # surrogatepass: a JSON string can hold a lone surrogate.
    return hashlib.blake2b(line.encode("utf-8", "surrogatepass"), digest_size=8).hexdigest()


def line_hashes(command: str) -> set[str]:
    return {line_hash(line) for line in normalize(command)}


def parse(line: bytes) -> dict:
    # One transcript row as _transcripts.transcript_lines reads it; {} for one it skips.
    try:
        row = json.loads(line.decode("utf-8", "replace"))
    except ValueError:
        return {}
    return row if isinstance(row, dict) else {}


def tool_uses(row: dict):
    msg = row.get("message")
    content = msg.get("content") if isinstance(msg, dict) else None
    for block in content if isinstance(content, list) else ():
        if isinstance(block, dict) and block.get("type") == "tool_use":
            yield block, block.get("input") if isinstance(block.get("input"), dict) else {}


def script_events(line: bytes):
    # In row order: owner (a skill, typed or called), workflow [runId, scriptPath], spawn (an
    # Agent call's id) and bash [id, timestamp, chars, line hashes] of MIN_CHARS or more.
    if not any(mark in line for mark in MARKS):
        return
    row = parse(line)
    name = typed_skill(row)
    if name:
        yield "owner", name
    result = row.get("toolUseResult")
    if isinstance(result, dict) and isinstance(result.get("runId"), str) and isinstance(result.get("scriptPath"), str):
        yield "workflow", [result["runId"], result["scriptPath"]]
    for block, args in tool_uses(row):
        kind, tid, command = block.get("name"), block.get("id"), args.get("command")
        if kind == "Skill":
            if isinstance(args.get("skill"), str):
                yield "owner", args["skill"]
        elif not isinstance(tid, str):
            continue
        elif kind in ("Agent", "Task"):
            yield "spawn", tid
        elif kind == "Bash" and isinstance(command, str):
            command = code_only(command)
            if len(command) >= MIN_CHARS:
                stamp = row.get("timestamp")
                yield "bash", [tid, stamp if isinstance(stamp, str) else "", len(command), sorted(line_hashes(command))]
