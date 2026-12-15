# Reads Claude Code transcripts for model economics: JSON rows from a byte offset
# (a half-written last line waits for the next read), a main session's exchanges
# (one per operator message), a subagent's task totals, and the session kind.
# Usage counts once per message.id, as deck/economy/economy-report.py does; a
# row with no id adds nothing. No message text leaves this module. A session
# whose operator messages are all the empty string is a stripped copy: another
# machine's transcript with the user text removed.
# Version: 4
# Last Changed: 2026-11-13 UTC
import collections
import importlib.util
import json
import re
from pathlib import Path

_HERE = Path(__file__).resolve().parent


def _load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


_transcripts = _load("_transcripts", _HERE.parent / "skills" / "claude-audit" / "_transcripts.py")
ts_parse, is_real_row, result_text = _transcripts.ts_parse, _transcripts.is_real_row, _transcripts.result_text
usage_cost = _load("prices", _HERE / "prices.py").usage_cost

EDIT_TOOLS = {"Edit", "Write", "MultiEdit", "NotebookEdit"}
# Bash command patterns of the grader's hints, counted per match.
BASH_HINTS = (
    ("commits", re.compile(r"\bgit\s+(?:-[Cc]\s+\S+\s+)*commit\b")),
    ("pr_merged", re.compile(r"\b(?:gh\s+pr|glab\s+mr|tea\s+(?:pr|pulls))\s+merge\b"
                             r"|\bci_wait\.py\b[^\n;&|]*\s--merge\b")),
)


def read_rows(path: Path, offset: int) -> "tuple[list[dict], int]":
    """JSON object rows from byte `offset` to the end of the last complete line, and that end's offset.

    A complete line that is not a JSON object is skipped.
    """
    with open(path, "rb") as f:
        f.seek(offset)
        data = f.read()
    end = data.rfind(b"\n") + 1
    rows = []
    for line in data[:end].split(b"\n"):
        try:
            row = json.loads(line.decode("utf-8", errors="replace"))
        except ValueError:
            continue
        if isinstance(row, dict):
            rows.append(row)
    return rows, offset + end


def _message(row: dict) -> dict:
    m = row.get("message")
    return m if isinstance(m, dict) else {}


def _ms(start, end) -> int:
    a, b = ts_parse(start), ts_parse(end)
    return max(0, round((b - a).total_seconds() * 1000)) if a and b else 0


def _totals() -> dict:
    return {"model": None, "requested_model": None, "effort": None, "input": 0, "output": 0,
            "cache_read": 0, "cache_write": 0, "cost": 0.0, "turns": 0, "api_errors": 0, "unpriced": False}


def _add(acc: dict, votes: tuple, row: dict, seen: set) -> None:
    """One assistant row into `acc`: usage once per message.id; served model, requested model and effort voted by output tokens."""
    if row.get("isApiErrorMessage") is True:
        acc["api_errors"] += 1
    m = _message(row)
    mid, u = m.get("id"), m.get("usage")
    if not mid or mid in seen or not isinstance(u, dict):
        return
    seen.add(mid)
    tokens = {"input": u.get("input_tokens") or 0, "output": u.get("output_tokens") or 0,
              "cache_read": u.get("cache_read_input_tokens") or 0, "cache_write": u.get("cache_creation_input_tokens") or 0}
    if not any(tokens.values()):
        return  # a synthetic (API error) message is no model turn
    for key, n in tokens.items():
        acc[key] += n
    acc["turns"] += 1
    cost = usage_cost(u, m.get("model"))
    if cost is None:
        acc["unpriced"] = True
    else:
        acc["cost"] += cost
    for counter, value in zip(votes, (m.get("model"), row.get("requestedModel"), row.get("effort"))):
        if value:
            counter[value] += tokens["output"]


def _vote(acc: dict, votes: tuple) -> dict:
    for key, counter in zip(("model", "requested_model", "effort"), votes):
        top = counter.most_common(1)
        acc[key] = top[0][0] if top else acc[key]
    return acc


def _is_operator(row: dict) -> bool:
    c = _message(row).get("content")
    if row.get("isMeta") or (isinstance(c, list) and any(isinstance(b, dict) and b.get("type") == "tool_result" for b in c)):
        return False
    text = result_text(c)
    if not text:
        return c == ""  # a stripped copy's operator message, its text replaced by ""
    return not text.startswith("<")


def is_stripped(rows: "list[dict]") -> bool:
    """True when the session has operator messages and every one's content is "": user text removed."""
    ops = [r for r in rows if r.get("type") == "user" and not r.get("isSidechain") and _is_operator(r)]
    return bool(ops) and all(_message(r).get("content") == "" for r in ops)


def main_exchanges(rows: "list[dict]", first_n: int) -> "list[dict]":
    """One exchange per operator message, numbered from `first_n`, up to the last assistant row before the next one.

    Rows before the first operator message and sidechain rows belong to no exchange.
    """
    out, seen, tools, agent_call = [], set(), set(), {}
    cur = votes = None
    for r in rows:
        if r.get("isSidechain"):
            continue
        kind, m = r.get("type"), _message(r)
        if kind == "user" and _is_operator(r):
            cur = dict(_totals(), n=first_n + len(out), start=r.get("timestamp"), end=r.get("timestamp"),
                       model_ms=0, agent_ids=[], hints=dict.fromkeys(("edits", "commits", "pr_merged"), 0))
            votes = (collections.Counter(), collections.Counter(), collections.Counter())
            out.append((cur, votes))
        elif cur is None:
            continue
        elif kind == "assistant" and is_real_row(m):
            cur["end"] = r.get("timestamp") or cur["end"]
            _add(cur, votes, r, seen)
            for b in m.get("content") if isinstance(m.get("content"), list) else []:
                if not isinstance(b, dict) or b.get("type") != "tool_use" or b.get("id") in tools:
                    continue
                tools.add(b.get("id"))
                inp = b.get("input") if isinstance(b.get("input"), dict) else {}
                if b.get("name") in EDIT_TOOLS:
                    cur["hints"]["edits"] += 1
                elif b.get("name") == "Bash":
                    for key, rx in BASH_HINTS:
                        cur["hints"][key] += len(rx.findall(str(inp.get("command") or "")))
                elif b.get("name") == "Agent":
                    agent_call[b.get("id")] = cur
        elif kind == "user":
            # The Agent call's result row names the subagent it started.
            res = r.get("toolUseResult")
            c = m.get("content")
            if isinstance(res, dict) and res.get("agentId") and isinstance(c, list):
                for b in c:
                    owner = agent_call.get(b.get("tool_use_id")) if isinstance(b, dict) else None
                    if owner is not None and res["agentId"] not in owner["agent_ids"]:
                        owner["agent_ids"].append(res["agentId"])
    for ex, ex_votes in out:
        _vote(ex, ex_votes)
        ex["model_ms"] = _ms(ex["start"], ex["end"])
    return [ex for ex, _ in out]


def subagent_task(rows: "list[dict]", meta: dict) -> dict:
    """A subagent's totals from its agent-<id>.jsonl rows and .meta.json; wall time = first to last timed row."""
    acc, votes, seen = _totals(), (collections.Counter(), collections.Counter(), collections.Counter()), set()
    for r in rows:
        if r.get("type") == "assistant" and is_real_row(_message(r)):
            _add(acc, votes, r, seen)
    _vote(acc, votes)
    timed = [r["timestamp"] for r in rows if ts_parse(r.get("timestamp"))]
    start, end = (timed[0], timed[-1]) if timed else (None, None)
    return dict(acc, agent_id=next((r["agentId"] for r in rows if r.get("agentId")), None), role=meta.get("agentType"),
                effort=meta.get("effort") or acc["effort"], wall_ms=_ms(start, end),
                finished=meta.get("finished") if isinstance(meta.get("finished"), bool) else None, start=start, end=end)


INTERACTIVE_ENTRYPOINTS = {"cli", "claude-vscode", "claude-desktop"}


def is_interactive(rows: "list[dict]") -> bool:
    """The first row that names an entrypoint names an interactive one; with none named, interactive (it waits the 6 h idle)."""
    return next((r["entrypoint"] for r in rows if r.get("entrypoint")), "cli") in INTERACTIVE_ENTRYPOINTS
