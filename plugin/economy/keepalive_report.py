# The Economy report's keepalive section: every session with a keepalive log
# (claude-deck/keepalive/<SID>.jsonl) gets its real spend (transcript cost plus
# the logged ping usage) replayed through every keepalive mode
# (replay.py keepalive_modes), a verdict against the 1h baseline, and a cheaper-mode
# suggestion when one beats the mode that ran by more than 1%. The pings are
# not in the transcript, the keepalive's compaction responses are dropped from
# it, so every mode replays the same user pauses. Local files only.
# Version: 14
# Last Changed: 2026-12-24 UTC
import collections
import datetime
import glob
import importlib.util
import json
import os
import pathlib
import re
import time

_rr = importlib.util.spec_from_file_location("econ_replay", pathlib.Path(__file__).resolve().with_name("replay.py"))
engine = importlib.util.module_from_spec(_rr)
_rr.loader.exec_module(engine)
_pr = importlib.util.spec_from_file_location("prices", pathlib.Path(__file__).resolve().parent.parent / "model-econ" / "prices.py")
prices = importlib.util.module_from_spec(_pr)
_pr.loader.exec_module(prices)

FOR_YOU = "── FOR YOU ──"


def waiting_for_user(text: str, asked: bool) -> bool:
    """True when the turn ended with the user owing an answer (the design replay's rule)."""
    if asked:
        return True
    t = text.strip()
    if t.endswith("?"):
        return True
    i = t.find(FOR_YOU)
    if i < 0:
        return False
    rest = t[i + len(FOR_YOU):].split("```")[0].lower()
    words = re.sub(r"[^a-z ]", " ", rest).split()
    return bool(words) and words != ["nothing"]


def assign_kinds(resps: list) -> None:
    """Gap kind of each response, from the response before it (the design's n4 rule):
    IN in-turn, BETWEEN after a user prompt, OTHER anything else. `resps` sorted by ts."""
    for j, r in enumerate(resps):
        if j == 0:
            r["kind"] = None
            continue
        p = resps[j - 1]
        if p.get("stop") == "tool_use" or r.get("pre") == "tool_result":
            r["kind"] = "IN"
        elif p.get("stop") == "end_turn" and r.get("pre") == "prompt":
            r["kind"] = "BETWEEN"
        else:
            r["kind"] = "OTHER"


def _user_kind(m: dict) -> "str | None":
    """The entry before a response, as n4.py tells it apart: tool_result or prompt."""
    c = m.get("content")
    if isinstance(c, str):
        return "prompt"
    if isinstance(c, list):
        if any(isinstance(b, dict) and b.get("type") == "tool_result" for b in c):
            return "tool_result"
        if any(isinstance(b, dict) and b.get("type") in ("text", "image") for b in c):
            return "prompt"
    return None


def _ts(v) -> "datetime.datetime | None":
    return engine._transcripts.ts_parse(v)


def _event_ts(v) -> "float | None":
    """A log event's `t`: epoch seconds, or an ISO string -> epoch seconds; None when unusable."""
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return float(v)
    dt = _ts(v) if isinstance(v, str) else None
    return None if dt is None else dt.timestamp()


def _rows(path: str):
    """A transcript's row dicts; lines with neither role are skipped unparsed."""
    with open(path, encoding="utf-8", errors="replace") as fh:
        for line in fh:
            if '"assistant"' not in line and '"user"' not in line:
                continue
            try:
                d = json.loads(line)
            except ValueError:
                continue
            if isinstance(d, dict):
                yield d


def _load_session(path: str) -> tuple:
    return session_of(_rows(path))


def session_of(rows) -> tuple:
    """One main transcript's rows -> (responses, their cost USD, the dominant model).

    Sidechain, usage-less and unknown-model responses stay out; streamed rows of
    one message id collapse into the earliest timestamp and price once.
    """
    result = {}
    for _ in session_rows(rows, result):
        pass
    return result["session"]


def session_rows(rows, result):
    """Forward rows and save the session summary when the stream ends."""
    msgs, order, models = {}, [], collections.Counter()
    pending, cost = None, 0.0
    for d in rows:
        yield d
        if d.get("type") == "user":
            if not d.get("isSidechain"):
                m = d.get("message")
                k = _user_kind(m) if isinstance(m, dict) else None
                if k:
                    pending = k
            continue
        if d.get("type") != "assistant" or d.get("isSidechain"):
            continue
        m = d.get("message")
        if not isinstance(m, dict) or not m.get("id") or not d.get("timestamp"):
            continue
        u = m.get("usage")
        if not isinstance(u, dict):
            continue
        ts = _ts(d["timestamp"])
        if ts is None:
            continue
        rates = prices.rates(u, m.get("model"))
        if rates is None:
            continue
        r = msgs.get(m["id"])
        if r is None:
            cc = sum(prices.cache_writes(u))
            cr = u.get("cache_read_input_tokens") or 0
            r = msgs[m["id"]] = {
                "id": m["id"], "ts": ts, "cr": cr, "cc": cc, "T": cr + cc,
                "inp": u.get("input_tokens") or 0, "out": u.get("output_tokens") or 0,
                "model": m.get("model"), "cost": prices.usage_cost(u, m.get("model")) or 0.0,
                "row": (m.get("model"), *rates), "texts": [], "tools": [], "pre": pending, "stop": None,
            }
            order.append(m["id"])
            models[m.get("model")] += 1
            cost += r["cost"]
        elif ts < r["ts"]:
            r["ts"] = ts
        if m.get("stop_reason"):
            r["stop"] = m["stop_reason"]
        pending = None
        for b in m.get("content") or []:
            if isinstance(b, dict) and b.get("type") == "text":
                t = b.get("text") or ""
                if t and t not in r["texts"]:
                    r["texts"].append(t)
            elif isinstance(b, dict) and b.get("type") == "tool_use" and b.get("name"):
                if b["name"] not in r["tools"]:
                    r["tools"].append(b["name"])
    resps = sorted(msgs.values(), key=lambda one: one["ts"])
    assign_kinds(resps)
    model = models.most_common(1)[0][0] if models else None
    result["session"] = resps, cost, model


def _events(log_path: str) -> list:
    """A keepalive log's usable events; a broken line or file costs the session its pings."""
    try:
        with open(log_path, encoding="utf-8", errors="replace") as fh:
            out = []
            for line in fh:
                try:
                    e = json.loads(line)
                except ValueError:
                    continue
                if isinstance(e, dict):
                    out.append(e)
            return out
    except OSError:
        return []


def _add(acc: dict, replay: dict) -> None:
    """Adds one session's per-mode counters to the running totals."""
    for m, one in replay.items():
        tot = acc.setdefault(m, {"usd": 0.0, "pings": 0, "cold": 0, "compactions": 0})
        for k in ("usd", "pings", "cold", "compactions"):
            tot[k] += one[k]


def log_paths_of(claude_dir: str) -> list:
    """The keepalive logs, one per session id (<SID>.jsonl), in name order."""
    return sorted(glob.glob(os.path.join(claude_dir, "claude-deck", "keepalive", "*.jsonl")))


def keepalive_section(projects: str, claude_dir: str, days: int = 7, loaded: "dict | None" = None,
                      cache_ttl: "str | None" = None) -> "dict | None":
    """The report's keepalive section, or None when no session has a keepalive log. `loaded` maps a
    transcript path to its session_of() result, so economy-report parses each transcript once. `cache_ttl`
    is the live main-session cache TTL state (features.state "claude.cacheTtl"): with no ping in the
    window it names the no-ping mode the current row anchors on."""
    log_paths = log_paths_of(claude_dir)
    if not log_paths:
        return None
    cutoff = time.time() - days * 86400
    per_session, modes_acc = [], {m: {"usd": 0.0, "pings": 0, "cold": 0, "compactions": 0} for m in engine.KEEPALIVE_MODES}
    replayed_rows = []
    latest_custom = {}  # ttl -> (time, windows) of the newest custom ping of that TTL
    real_total = a_total = 0.0
    ran_profile, any_compact = "", False  # one switch serves every session
    for log_path in log_paths:
        try:
            if os.path.getmtime(log_path) < cutoff:
                continue
        except OSError:
            continue
        sid = pathlib.Path(log_path).stem
        matches = glob.glob(os.path.join(projects, "*", sid + ".jsonl"))
        if not matches:
            continue
        # the newest copy wins across project folders, as collect.find_transcript
        newest = max(matches, key=os.path.getmtime)
        every, _, _ = (loaded or {}).get(newest) or _load_session(newest)
        resps = [r for r in every if r["ts"].timestamp() >= cutoff]
        if not resps:
            continue
        cost = sum(r["cost"] for r in resps)
        model = collections.Counter(r["model"] for r in resps).most_common(1)[0][0]
        style, profile, ping_cost = "", "", 0.0
        ttl = "5m"
        pings, compact_at = [], []
        for e in _events(log_path):
            event = e.get("event")
            if event == "arm":
                if not style:
                    style = str(e.get("style") or "")
                continue
            t = _event_ts(e.get("t"))
            # A compact before the window stays: its response can sit inside it.
            if t is None or (t < cutoff and event != "compact"):
                continue
            if event == "ping":
                pings.append((t, str(e.get("state") or "")))
                if not profile:
                    profile = str(e.get("profile") or "")
                    ttl = e.get("ttl", "5m")
                windows = e.get("windows")
                cap = {"5m": 60, "1h": 3}.get(e.get("ttl"))
                if (e.get("profile") == "custom" and cap is not None and isinstance(windows, dict)
                        and all(type(windows.get(s)) is int and 0 <= windows[s] <= cap
                                for s in ("waiting", "delivered", "mid"))
                        and (e["ttl"] not in latest_custom or t >= latest_custom[e["ttl"]][0])):
                    latest_custom[e["ttl"]] = (t, {s: windows[s] for s in ("waiting", "delivered", "mid")})
                if isinstance(e.get("usage"), dict):
                    ping_cost += prices.usage_cost(e["usage"], model) or 0.0
            elif event == "compact":
                compact_at.append(t)
        # A gap's pause state sits on the response before it (the replay prices a
        # gap from the previous response's state): the log's state when its pings
        # fall inside the gap, else the design's waiting_for_user guess on the
        # turn-ending text.
        for r in resps:
            r["state"] = "delivered"
        # The last response owns the pause after it: the replay prices that pause too.
        for prev, r in zip(resps, resps[1:] + [None]):
            start, end = prev["ts"].timestamp(), r["ts"].timestamp() if r else float("inf")
            # An old or edited line without a known state takes the guess below.
            inside = [state for at, state in pings if start < at <= end and state in ("waiting", "delivered", "mid")]
            if inside:
                prev["state"] = inside[-1]
            else:
                asked = "AskUserQuestion" in prev["tools"]
                prev["state"] = "waiting" if waiting_for_user("\n".join(prev["texts"]), asked) else "delivered"
        # The compaction request's own response (the first after the logged compact
        # time) leaves the replay; its cost stays real spend.
        compacted = any(t >= cutoff for t in compact_at)
        if compact_at:
            pending = sorted(compact_at)
            own = set()
            for r in every:
                # Every compact before this response asked for it: one response is owned once.
                if pending and r["ts"].timestamp() >= pending[0]:
                    while pending and r["ts"].timestamp() >= pending[0]:
                        pending.pop(0)
                    own.add(r["id"])
            compacted = compacted or any(r["id"] in own for r in resps)
            resps = [r for r in resps if r["id"] not in own]
        rows = [
            {"ts": r["ts"], "T": r["T"], "cr": r["cr"], "inp": r["inp"], "out": r["out"],
             "row": r["row"], "state": r["state"], "kind": r["kind"]}
            for r in resps
        ]
        replayed_rows.append(rows)
        replay = engine.keepalive_modes(rows)
        real = cost + ping_cost
        per_session.append({"id": sid, "real_usd": round(real, 4), "a_usd": round(replay["A"]["usd"], 4), "style": style})
        real_total += real
        a_total += replay["A"]["usd"]
        if not ran_profile:
            ran_profile = ("1h:" if ttl == "1h" else "") + profile
        any_compact = any_compact or compacted
        _add(modes_acc, replay)
    # custom replays every session with the newest logged custom windows, so it ranks on the same sessions.
    for ttl_of, names in (("5m", ("custom", "custom+compact")), ("1h", ("1h:custom",))):
        if ttl_of in latest_custom:
            for rows in replayed_rows:
                _add(modes_acc, {m: engine.keepalive_mode(rows, m, latest_custom[ttl_of][1]) for m in names})
    ranked = sorted(modes_acc.items(), key=lambda kv: kv[1]["usd"])
    modes = [
        {"mode": m, "usd": round(one["usd"], 4), "pings": one["pings"], "cold": one["cold"], "compactions": one["compactions"]}
        for m, one in ranked
    ]
    ran = ran_profile + ("+compact" if any_compact and ran_profile != "n4" else "")
    suggest = None
    if ran in modes_acc and modes_acc[ran]["usd"] > 0 and ranked[0][0] != ran:
        saving = (modes_acc[ran]["usd"] - ranked[0][1]["usd"]) / modes_acc[ran]["usd"] * 100
        if saving > 1.0:
            suggest = {"mode": ranked[0][0], "saving_pct": round(saving, 1)}
    diff, pct = a_total - real_total, 0.0
    if a_total > 0:
        pct = abs(diff) / a_total * 100
    word, sign = ("less", "-") if diff >= 0 else ("more", "+")
    verdict = f"{ran} cost ${abs(diff):,.2f} {word} than 1h with no pings ({sign}{pct:.1f}%)" if ran else "no keepalive ping in the window"
    # The current row anchors the table on what actually ran: the live config's counters with the real spend.
    one = modes_acc.get(ran) if ran else None
    current = None
    if one is not None:
        current = {"mode": f"current ({ran})", "usd": round(real_total, 4),
                   "pings": one["pings"], "cold": one["cold"], "compactions": one["compactions"]}
    elif not ran:
        # No ping ran: anchor on the no-ping mode of the live TTL; an Auto/unknown/Off TTL names no mode.
        mode = {"1h": "A", "5m": "B0"}.get(cache_ttl or "")
        one = modes_acc.get(mode) if mode else None
        if one is not None:
            label = "A: 1h cache, no pings" if mode == "A" else "B0: 5m cache, no pings"
            current = {"mode": f"current ({label})", "usd": round(real_total, 4),
                       "pings": one["pings"], "cold": one["cold"], "compactions": one["compactions"]}
    return {
        "sessions": len(per_session),
        "real_usd": round(real_total, 4),
        "per_session": per_session,
        "ran": ran,
        "modes": modes,
        "current": current,
        "suggest": suggest,
        "verdict": verdict,
    }
