# The model-economics extract: every machines/*/sessions/*.json merged into one
# point per served model + effort, per range (7, 30, 90 days, all, cut by a task's
# end time) and kind (all, main, subagent, claude -p): means and medians of cost (USD), model
# time (s), output and input tokens (input + cache read + cache write), grade
# counts, the display name and newest-first order, the upper-left Pareto frontier and the
# quadrant corner per metric, and the spend totals. A main task is one graded span
# of exchanges, without its subagents' cost (that shows as sub_spend); an
# exchange in no span is undelivered once graded, else the ungraded tail.
# Version: 7
# Last Changed: 2026-12-14 UTC
import collections
import statistics
import time
from pathlib import Path

from grade_io import GRADES
from scan import _load, write_json
from scores import aa_score, display_name, family, gen_order, served_effort
from transcript import ts_parse, usage_cost

RANGE_DAYS = {"7d": 7, "30d": 30, "90d": 90, "all": None}
KINDS = ("all", "main", "subagent", "claude -p")
METRICS = ("cost", "time", "tokens")


def _num(x) -> float:
    return x if isinstance(x, (int, float)) and not isinstance(x, bool) else 0


def _epoch(ts) -> "float | None":
    d = ts_parse(ts) if isinstance(ts, str) else None
    return d.timestamp() if d else None


def _input(x: dict) -> float:
    """Input tokens of an exchange or a subagent: fresh input, cache read and cache write."""
    return _num(x.get("input")) + _num(x.get("cache_read")) + _num(x.get("cache_write"))


def _cost(x: dict) -> float:
    """The stored cost of an exchange or a subagent; one scanned before its model had a price row is priced now."""
    cost = _num(x.get("cost"))
    if cost or not x.get("unpriced"):
        return cost
    # shortcut: token sums only, so every cache write prices as 5m; a rescan would keep the 5m / 1h split.
    usage = {"input_tokens": _num(x.get("input")), "output_tokens": _num(x.get("output")),
             "cache_read_input_tokens": _num(x.get("cache_read")), "cache_creation_input_tokens": _num(x.get("cache_write"))}
    return usage_cost(usage, x.get("model")) or 0


def _top(exchanges: list, key: str):
    """The `key` value of most output tokens over `exchanges`; None when none has one."""
    votes = collections.Counter()
    for e in exchanges:
        if e.get(key):
            votes[e[key]] += _num(e.get("output"))
    return max(votes, key=votes.get) if votes else None


def _session_items(s: dict, sid: str) -> "tuple[list[dict], list[dict]]":
    """(tasks, other main spend) of one session file."""
    subs = [a for a in s.get("subagents") or [] if isinstance(a, dict)]
    sub_cost = {a.get("agent_id"): _cost(a) for a in subs}
    # A non-interactive session is a `claude -p` run: its tasks are print spend, not main.
    kind = "claude -p" if s.get("interactive") is False else "main"
    tasks = [{"kind": "subagent", "model": a.get("model"), "effort": a.get("effort"), "cost": _cost(a),
              "time": _num(a.get("wall_ms")) / 1000, "tokens": _num(a.get("output")), "input": _input(a),
              "grade": a.get("grade"), "unfinished": a.get("finished") is False, "sub_spend": 0, "end": _epoch(a.get("end"))} for a in subs]
    spans = [t for t in s.get("tasks") or [] if isinstance(t, dict) and type(t.get("first")) is int and type(t.get("last")) is int]
    # An exchange the grader read but put in no task is undelivered; read_to is missing in old data.
    graded_to = max(_num(s.get("graded_to")), _num(s.get("read_to", s.get("graded_to"))))
    by_span, others = collections.defaultdict(list), []
    for e in s.get("exchanges") or []:
        if not isinstance(e, dict) or type(e.get("n")) is not int:
            continue
        # The first span holding the exchange owns it, so overlapping spans never count it twice.
        i = next((i for i, t in enumerate(spans) if t["first"] <= e["n"] <= t["last"]), None)
        if i is not None:
            by_span[i].append(e)
        else:
            others.append({"kind": kind, "cost": _cost(e), "end": _epoch(e.get("end")), "sid": sid,
                           "bucket": "undelivered" if e["n"] <= graded_to else "tail"})
    for i, exs in by_span.items():
        ends = [t for t in (_epoch(e.get("end")) for e in exs) if t is not None]
        agent_ids = {a for e in exs for a in e.get("agent_ids") or [] if isinstance(a, str)}
        tasks.append({"kind": kind, "model": _top(exs, "model"), "effort": _top(exs, "effort"),
                      "cost": sum(_cost(e) for e in exs), "time": sum(_num(e.get("model_ms")) for e in exs) / 1000,
                      "tokens": sum(_num(e.get("output")) for e in exs), "input": sum(_input(e) for e in exs), "grade": spans[i].get("grade"), "unfinished": False,
                      "sub_spend": sum(sub_cost.get(a, 0) for a in agent_ids), "end": max(ends, default=None)})
    return tasks, others


def _median(values: list):
    return statistics.median(values) if values else None


def _point(model, effort, tasks: list) -> dict:
    p = {"id": f"{model}|{effort}", "model": model, "name": display_name(model), "gen_order": gen_order(model),
         "family": family(model), "effort": effort, "label": effort or "effort unknown", "y": aa_score(model, effort), "n": len(tasks)}
    for m in METRICS + ("input",):
        values = [t[m] for t in tasks]
        p[f"{m}_mean"], p[f"{m}_median"] = statistics.fmean(values), statistics.median(values)
    p["grades"] = dict({g: sum(t["grade"] == g for t in tasks) for g in GRADES}, ungraded=sum(t["grade"] not in GRADES for t in tasks))
    p["failed"] = sum(t["grade"] in ("failed", "blocked") or t["unfinished"] for t in tasks)
    p["sub_spend"] = sum(t["sub_spend"] for t in tasks)
    return p


def pareto(points: list, metric: str) -> list:
    """Ids of the upper-left frontier on `metric`'s mean: each point above every point left of it."""
    out, best = [], None
    for p in sorted(points, key=lambda p: (p[f"{metric}_mean"], -p["y"])):
        if best is None or p["y"] > best:
            out.append(p["id"])
            best = p["y"]
    return out


def _kind(tasks: list, others: list, grade_tokens: int) -> dict:
    groups = collections.defaultdict(list)
    for t in tasks:
        model = t["model"] and t["model"].lower()  # a provider may answer "GLM-5.3-Flash"
        groups[(model, served_effort(model, t["effort"]))].append(t)
    table = sorted((_point(m, e, ts) for (m, e), ts in groups.items()), key=lambda p: p["id"])
    points = [p for p in table if p["y"] is not None and all(p[f"{m}_mean"] > 0 for m in METRICS)]
    items = tasks + others
    return {"points": points, "table": table,
            "pareto": {m: pareto(points, m) for m in METRICS},
            "quadrant": {m: {"x": _median([p[f"{m}_mean"] for p in points]), "y": _median([p["y"] for p in points])} for m in METRICS},
            "totals": {"tasks": len(tasks), "spend": sum(x["cost"] for x in items),
                       "main_spend": sum(x["cost"] for x in items if x["kind"] == "main"),
                       "sub_spend": sum(x["cost"] for x in items if x["kind"] == "subagent"),
                       "print_spend": sum(x["cost"] for x in items if x["kind"] == "claude -p"),
                       "undelivered_spend": sum(x["cost"] for x in others if x["bucket"] == "undelivered"),
                       # One per session with an ungraded tail: its task count is not known before grading.
                       "ungraded": sum(t["grade"] not in GRADES for t in tasks) + len({x["sid"] for x in others if x["bucket"] == "tail"}),
                       "grade_tokens_today": grade_tokens}}


def _pick(items: list, kind: str, cut: "float | None") -> list:
    """The items of `kind` that end at or after `cut` (every one with no cut)."""
    return [x for x in items if kind in ("all", x["kind"]) and (cut is None or (x["end"] is not None and x["end"] >= cut))]


def build_extract(data: Path, now: float) -> dict:
    """The extract of every machine's session files under `data`, ranges counted back from `now` (epoch s)."""
    tasks, others = [], []
    for path in sorted(data.glob("machines/*/sessions/*.json")):
        t, o = _session_items(_load(path), str(path))
        tasks += t
        others += o
    grade = _load(data / "state.json").get("grade")
    grade_tokens = _num(grade.get("tokens")) if isinstance(grade, dict) and grade.get("day") == time.strftime("%Y-%m-%d", time.gmtime(now)) else 0
    ranges = {}
    for rng, days in RANGE_DAYS.items():
        cut = None if days is None else now - days * 86400
        ranges[rng] = {kind: _kind(_pick(tasks, kind, cut), _pick(others, kind, cut), grade_tokens) for kind in KINDS}
    return {"generated": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)), "ranges": ranges}


def write_extract(data: Path, extract: dict) -> Path:
    """`extract` atomically to data/extract.json; that path."""
    path = data / "extract.json"
    write_json(path, extract)
    return path
