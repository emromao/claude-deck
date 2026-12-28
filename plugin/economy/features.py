# Economy registry, replay-backed savings, and advice. No writes or network calls.
# Version: 51
# Last Changed: 2026-12-28 UTC
import collections
import datetime
import importlib.util
import itertools
import json
import math
import re
import statistics
from pathlib import Path

MIN_EVENTS = 20  # Avoid switching features on a handful of atypical calls.
CANCEL_SHARE = 0.1  # Below one useful cancellation in ten, the prompt is mostly friction.
TTL_GAIN = 0.05  # Require a 5% cost improvement before changing the cache TTL.
COMPACTION_OUTPUT_TOKENS = 4000  # A summary whose text the transcript lacks: the usual one runs near 15K characters.
IDLE_COMPACTION_GAP_S = 45 * 60  # Idle compaction fires near 90% of the 1h TTL; one by size follows a call within seconds.
RECOVERY_CALLS = 10  # Match the scan's recovery horizon, in tool calls, not transcript rows.


def load_json(path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def mtime(path):
    """A file's mtime; None when it is gone (removed between a glob and this stat)."""
    try:
        return path.stat().st_mtime
    except OSError:
        return None


def at_path(value, key):
    for part in key.split("."):
        value = value.get(part) if isinstance(value, dict) else None
    return value


def state(entry, config, settings):
    row = entry["row"]
    if row is None:
        return "unknown"
    applies, target = row.get("applies"), row.get("hold") or row.get("target", "")
    source = settings if applies in ("settings", "config", "env", "envFlags", "cacheTtl", "modelEffort", "deny") else config
    if not isinstance(source, dict):
        return "unknown"
    env = settings.get("env") if isinstance(settings, dict) else None
    env = env if isinstance(env, dict) else {}
    if applies == "cacheTtl":
        if env.get("DISABLE_PROMPT_CACHING") == "1":
            return "Off"
        target = row["target"]
        name = "CLAUDE_CODE_" + re.sub(r"([A-Z])", r"_\1", target).upper()
        value = env.get(name, settings.get(target))
        return value if value in ("5m", "1h") else "Auto" if value is None else "unknown"
    if applies == "envFlags":
        if not row.get("targets"):
            return "unknown"  # all([]) would read as On
        value = all((env.get(name) in ("true", "1")) != (row.get("invert") is True) for name in row.get("targets", []))
    elif applies == "env":
        value = env.get(row["target"], row["default"])
        if row["type"] == "bool" and isinstance(value, str):
            value = value in ("true", "1")
    elif applies == "deny":
        deny = at_path(settings, "permissions.deny")
        value = isinstance(deny, list) and any(rule in deny for rule in [row["target"], *row.get("aliases", [])])
    elif applies == "modelEffort":
        value = at_path(settings, "modelSettings." + row["target"] + ".effortLevel")
    elif source is settings:
        value = at_path(settings, target)
        if value is None:
            value = row["default"]
    else:
        value = source.get(row["key"], row["default"])
    if value is None:
        return "Auto" if row["type"] == "bool" else "not set"
    kind = row["type"]
    if kind == "bool" and not isinstance(value, bool):
        return "unknown"
    if kind in ("text", "choice") and not isinstance(value, str):
        return "unknown"
    if kind == "agentRules" and not isinstance(value, dict):
        return "unknown"
    if kind == "keepalive":
        return "unknown" if not isinstance(value, dict) else f"On ({value.get('profile')})" if value.get("on") is True else "Off"
    if kind == "number":
        try:
            numeric = float(value)
        except (ValueError, TypeError):
            return "unknown"
        if isinstance(value, bool) or not math.isfinite(numeric) or numeric < row.get("min", 0) or numeric > row.get("max", float("inf")):
            return "unknown"
    if isinstance(value, bool):
        return "On" if value else "Off"
    if isinstance(value, (dict, list)):
        return f"{len(value)} rules" if row["key"] == "agents.rules" else "configured"
    # A command may contain a credential; its contents never belong in a report.
    if row["key"] == "models.keyCommand":
        return "On" if value else "Off"
    return str(value)


def blank(n=0, note=""):
    return {"n": n, "tokens_saved": None, "usd_saved": None, "note": note}


COLD_PEERS = {"tool:cold-peer-out": "coldPeerOut", "tool:cold-peer-in": "coldPeerIn"}


def events_for(context, key, held=False):
    """The key's treated events, or with `held` its held-out ones."""
    name = {**COLD_PEERS, "tool:cold-guard": "coldGuard", "tool:loop-handoff": "loopHandoff"}.get(key) or key.rsplit(".", 1)[-1]
    return [e for e in context["events"] if e["feature"] == name and (e.get("holdout") is True) == held]


def blocks(context, key):
    n = len(events_for(context, key))
    return blank(n=n, note=f"{n} blocks")


def place(context, event, target=False):
    session = event.get("target") if target else event["session"]
    agent = event.get("agent") or "main"
    for file in context["files"]:
        if file["session"] != session or (file["agent"] != agent and not target):
            continue
        if target and file["kind"] != "main":
            continue
        for i, call in enumerate(file["calls"]):
            if call["time"] is not None and call["time"] >= event["time"]:
                return file, i
    return None, None


def changed_cost(context, file, start, tokens, stop=None):
    """USD of `tokens` more in each prompt from call `start` to `stop` or its segment's end: no other call's cost changes."""
    calls, engine = file["calls"], context["engine"]
    if "priced" not in file:
        file["priced"] = all(engine.prices.price_row(c["model"]) for c in calls)
    if not file["priced"]:
        return None  # as a replay of the whole file: a call with no price gives no cost
    part = list(itertools.takewhile(lambda c: c["segment"] == calls[start]["segment"], itertools.islice(calls, start, None)))
    return engine.replay(part, delta=lambda i: tokens if stop is None or start + i < stop else 0) - engine.replay(part)


def event_result(context, event):
    """(file, call index, result) of a logged event: the result of its logged tool_use_id, else the first result
    of its tool at the call placed after it; (None, None, None) when none matches."""
    tool_id = event.get("tool_use_id")
    if isinstance(tool_id, str):
        agent = event.get("agent") or "main"
        for file in context["files"]:
            if file["session"] == event["session"] and file["agent"] == agent:
                for r in file["results"]:
                    # A result with no later call is read by nothing, as place() finds no call for it.
                    if r["tool"] and r["tool"]["id"] == tool_id and r["index"] < len(file["calls"]):
                        return file, r["index"], r
        return None, None, None
    file, i = place(context, event)
    if file is None:
        return None, None, None
    tool = event.get("tool")
    # shortcut: a line with no tool_use_id (old lines, the output diet's) takes the first of 2 parallel same-tool
    # results; log the id there too when parallel same-tool calls skew a holdout.
    result = next((r for r in file["results"] if r["index"] == i and r["tool"] and (not tool or r["tool"]["name"] == tool)), None)
    return (file, i, result) if result is not None else (None, None, None)


def recovery_tool(file, start, result, rerun=True):
    """The tool call that reads the trim's saved file, or (with `rerun`) runs the same call again."""
    if result is None or result["tool"] is None:
        return None
    original = result["tool"]
    tools = [t for c in file["calls"][start:] for t in c["tools"]][:RECOVERY_CALLS]
    saved = result.get("saved")
    for tool in tools:
        reads_saved = saved and any(isinstance(v, str) and saved in v for v in tool["input"].values())
        if reads_saved or (rerun and tool["name"] == original["name"] and tool.get("call") == original.get("call")):
            return tool
    return None


def follow_up(file, tool):
    """The result of `tool` (a recovery_tool()), or None when it never came."""
    return next((r for r in file["results"] if r["tool"] and r["tool"]["id"] == tool["id"]), None)


def numeric(value):
    """A contextmon extra field, a string, as a number; None when it is none."""
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def contextmon_events(context, names):
    """(time, row) of the contextmon events log's rows named in `names`, inside the report's days, with a session."""
    engine = context["engine"]
    since = datetime.datetime.now().timestamp() - context["days"] * 86400
    for row in engine.read_rows(context["config_dir"] / "contextmon/events.jsonl"):
        if row.get("event") not in names:
            continue
        ts = engine.stamp(row.get("ts"))
        if ts is not None and ts >= since and isinstance(row.get("session"), str):
            yield ts, row


def number(value):
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value >= 0 else 0


def upper_bound(context, key):
    events = events_for(context, key)
    if key == "tool:cold-guard":
        for ts, row in contextmon_events(context, ("cold-ask",)):
            if row.get("reason") in ("send", "cancel", "error"):
                events.append({"time": ts, "session": row["session"], "feature": "coldGuard", "choice": row["reason"],
                               "tokens": row.get("tokens"), "ttl": row.get("ttl")})
    elif key in COLD_PEERS:
        for ts, row in contextmon_events(context, (key.split(":", 1)[1],)):
            events.append({"time": ts, "session": row["session"], "feature": COLD_PEERS[key], "target": row.get("target"),
                           "tokens": row.get("tokens"), "ttl": row.get("ttl")})
    choices = collections.Counter(e.get("choice") or "block" for e in events)
    usd, tokens, priced, legacy = 0.0, 0, 0, 0
    for event in events:
        if event["feature"] == "coldGuard" and event.get("choice") != "cancel":
            continue
        n = number(event.get("tokens"))
        if not n or event.get("ttl") not in ("5m", "1h"):
            legacy += 1
            continue
        file, _ = place(context, event, target=event["feature"] == "coldPeerOut" and bool(event.get("target")))
        if file is not None:
            priced += 1  # A subsequent send saves nothing, not another cache write.
            continue
        session = event.get("target") if event["feature"] == "coldPeerOut" else event["session"]
        previous = [c for f in context["files"] if f["session"] == session and f["kind"] == "main"
                    for c in f["calls"] if c["time"] is not None and c["time"] < event["time"]]
        tokens += n
        if previous:
            call = max(previous, key=lambda c: c["time"])
            usage = {"input_tokens": 0, "output_tokens": 0, "cache_read_input_tokens": 0,
                     "cache_creation_input_tokens": n, "speed": call["speed"],
                     "cache_creation": {"ephemeral_5m_input_tokens": n if event["ttl"] == "5m" else 0,
                                        "ephemeral_1h_input_tokens": n if event["ttl"] == "1h" else 0}}
            cost = context["engine"].prices.usage_cost(usage, call["model"])
            if cost is not None:
                usd += cost
                priced += 1
    return {"n": len(events), "tokens_saved": tokens, "usd_saved": usd if priced else None,
                "note": f"upper bound; {choices['send']} send, {choices['cancel']} cancel, {choices['error']} error, {choices['block']} block; {legacy} old lines without tokens/TTL have no USD; later sends save 0",
                "cancels": choices["cancel"]}


def ttl_savings(context, key):
    kind = "main" if key == "claude.cacheTtl" else "subagent"
    selected = [f for f in context["files"] if f["kind"] == kind]
    if context["states"][key] == "Off":
        return dict(blank(sum(len(f["calls"]) for f in selected),
                          "caching off: every prompt token priced as full input; the replay cannot price a cache it never saw"),
                    other=None, improvement=0)
    engine = context["engine"]
    totals = {ttl: sum(engine.replay(f["calls"], ttl) or 0 for f in selected) for ttl in ("5m", "1h")}
    actual = sum(engine.replay(f["calls"]) or 0 for f in selected)
    current = context["states"][key]
    current_cost = totals.get(current, actual)
    other = "1h" if current == "5m" else "5m" if current == "1h" else min(totals, key=totals.get)
    gain = totals[other] - current_cost
    return {"n": sum(len(f["calls"]) for f in selected), "tokens_saved": 0, "usd_saved": gain if selected else None,
                "note": f"{len(selected)} {kind} files; 5m ${totals['5m']:,.2f}, 1h ${totals['1h']:,.2f} API list price; current minus other comparison uses observed prefixes",
                "other": other, "improvement": -gain / current_cost if current_cost else 0}


def idle_boundary(boundary):
    # Claude Code logs trigger "auto" for an idle compaction too: only the pause before it, on the 1h cache, tells.
    trigger = str(boundary["trigger"]).lower()
    if "idle" in trigger:
        return True
    idle_s = boundary.get("idle_s")
    return trigger == "auto" and boundary.get("ttl") == "1h" and idle_s is not None and idle_s >= IDLE_COMPACTION_GAP_S


def compaction(context, key):
    idle = key == "claude.idleCompaction"
    engine = context["engine"]
    n, tokens, usd, placed, unknown = 0, 0, 0.0, 0, 0
    triggers = collections.Counter()
    for file in context["files"]:
        for boundary in file["boundaries"]:
            trigger = str(boundary["trigger"])
            if idle_boundary(boundary) != idle:
                continue
            n += 1
            triggers[trigger] += 1
            i = boundary["index"]
            if i >= len(file["calls"]) or not isinstance(boundary["pre"], (int, float)):
                unknown += 1
                continue
            call = file["calls"][i]
            saved = max(0, boundary["pre"] - call["prompt"])
            tokens += saved
            chars = boundary.get("summary_chars")
            output = round(chars / context["ratio"]) if chars else COMPACTION_OUTPUT_TOKENS
            cost = engine.prices.usage_cost({"cache_read_input_tokens": boundary["pre"],
                                            "output_tokens": output, "speed": call["speed"]}, call["model"])
            if cost is None:
                continue
            if saved == 0:
                usd -= cost
                placed += 1
                continue
            without = list(file["calls"])
            previous = file["calls"][i - 1] if i else None
            gap = call["time"] - previous["time"] if previous and call["time"] is not None and previous["time"] is not None else float("inf")
            for j in range(i, len(without)):
                current = without[j]
                if current["segment"] != call["segment"]:
                    break
                usage = dict(current["usage"])
                write_key = "ephemeral_1h_input_tokens" if current["ttl"] == "1h" else "ephemeral_5m_input_tokens"
                if j == i:
                    hit = gap < engine.TTL_SECONDS[call["ttl"]]
                    usage.update(input_tokens=0, cache_read_input_tokens=boundary["pre"] if hit else 0,
                                 cache_creation_input_tokens=0 if hit else boundary["pre"],
                                 cache_creation={write_key: 0 if hit else boundary["pre"]})
                elif usage.get("cache_read_input_tokens", 0) > 0:
                    usage["cache_read_input_tokens"] += saved
                else:
                    split = dict(usage.get("cache_creation") or {write_key: usage.get("cache_creation_input_tokens", 0)})
                    split[write_key] = split.get(write_key, 0) + saved
                    usage["cache_creation"] = split
                    usage["cache_creation_input_tokens"] = usage.get("cache_creation_input_tokens", 0) + saved
                without[j] = dict(current, usage=usage)
            before, actual = engine.replay(without), engine.replay(file["calls"])
            gain = before - actual if before is not None and actual is not None else None
            if gain is not None:
                usd += gain - cost
                placed += 1
    return {"n": n, "tokens_saved": round(tokens), "usd_saved": usd if placed else None,
                "note": f"by trigger: {dict(triggers)}; pre minus next prompt, less the summary call (its text length, else {COMPACTION_OUTPUT_TOKENS} output tokens); {unknown} missing pre/next call"}


def routing(context, key):
    engine = context["engine"]
    requests = {(f["session"], agent): model for f in context["files"] for agent, model in f["requests"].items()}
    n, usd, priced, missing = 0, 0.0, 0, 0
    for file in context["files"]:
        if file["kind"] != "subagent":
            continue
        n += 1
        calls = file["calls"]
        requested = engine.requested_model(requests.get((file["session"], file["agent"])) or next((c["requested"] for c in calls if c["requested"]), None), calls)
        if not requested:
            missing += 1
            continue
        if all(c["model"] == requested for c in calls):
            n -= 1
            continue
        before, actual = engine.replay(calls, model=requested), engine.replay(calls)
        if before is not None and actual is not None:
            usd += before - actual
            priced += 1
    return {"n": n, "tokens_saved": None, "usd_saved": usd if priced else None,
                "note": f"{missing} files without requested Claude model have no USD; set by the gateway, not by deck; another tokenizer and plan-billed routing make this an estimate"}


def deck_coders(context, key):
    # D2: a deck coder skips the user CLAUDE.md and each rule file whose head has no paths: key;
    # the project CLAUDE.md stays, so its size is not a saving.
    chars = 0
    for path in [context["config_dir"] / "CLAUDE.md", *(context["config_dir"] / "rules").rglob("*.md")]:
        try:
            text = path.read_text(encoding="utf-8")
        except OSError:
            continue
        head = text[4:].split("\n---", 1)[0] if text.startswith("---\n") else ""
        if path.name != "CLAUDE.md" and any(re.match(r"paths\s*:", line) for line in head.splitlines()):
            continue
        chars += len(text)
    types = {(f["session"], agent): name for f in context["files"] for agent, name in f["types"].items()}
    n, tokens, usd, priced = 0, 0.0, 0.0, 0
    for file in context["files"]:
        if file["kind"] != "subagent" or types.get((file["session"], file["agent"])) not in ("deck:coder", "deck:coder-expert"):
            continue
        n += 1
        tokens += chars / context["ratio"]
        gain = changed_cost(context, file, 0, chars / context["ratio"])
        if gain is not None:
            usd += gain
            priced += 1
    return {"n": n, "tokens_saved": round(tokens), "usd_saved": usd if priced else None,
            "note": "size of today's instruction files, priced up to the first compaction; the project CLAUDE.md the agent reads is not counted"}


def consult_runs(context, key):
    """The deck:manager subagents and the /deck:escalate sessions in the window: their price is a spend, no saving."""
    engine = context["engine"]
    rows = engine.read_rows(context["config_dir"] / "claude-deck/escalate/sessions.jsonl")
    # No timestamp filter: an escalation opened before the window counts by its calls inside it.
    escalated = {r["session"] for r in rows if isinstance(r, dict) and isinstance(r.get("session"), str)}
    types = {(f["session"], agent): name for f in context["files"] for agent, name in f["types"].items()}
    managers = [f for f in context["files"]
                if f["kind"] == "subagent" and types.get((f["session"], f["agent"])) == "deck:manager"]
    sessions = escalated & {f["session"] for f in context["files"]}
    # A file once: a manager subagent inside an escalated session is priced a single time.
    priced = {id(f): f for f in managers + [f for f in context["files"] if f["session"] in sessions]}
    calls = [c for f in priced.values() for c in f["calls"]]
    spend = sum(engine.prices.usage_cost(c["usage"], c["model"]) or 0 for c in calls)
    return {"n": len(managers) + len(sessions), "tokens_saved": None, "usd_saved": -spend if calls else None,
            "note": f"{len(managers)} consult{'s' * (len(managers) != 1)}, {len(sessions)} escalation{'s' * (len(sessions) != 1)}: "
                    "the stronger model's spend, no saving"}


def hygiene(context, key):
    root = context["config_dir"] / "claude-deck/hygiene"
    manifests = list(root.glob("backup-*/manifest.json"))
    backups = sum(isinstance(d := load_json(p), list) and bool(d) for p in manifests)
    runs = list(root.glob("*/summary.json"))
    latest = max((m for m in map(mtime, runs) if m is not None), default=None)
    when = datetime.datetime.fromtimestamp(latest).astimezone().isoformat() if latest else "unknown"
    return blank(backups, f"last hygiene run {when}; {backups} applied backups (shared audit/scout store; manifests have no gain or proposal id, no USD)")


def prompt_audit(context, key):
    runs = [p for p in (context["config_dir"] / "claude-deck/prompt-audit").glob("*/*/findings.json")
            if re.fullmatch(r"\d{8}-\d{6}", p.parent.name)]  # run dirs only, as the card's runDirs
    latest = max((m for m in map(mtime, runs) if m is not None), default=None)
    when = datetime.datetime.fromtimestamp(latest).astimezone().isoformat() if latest else "unknown"
    costs = []
    for path in runs:
        cost = at_path(load_json(path), "cost_usd")
        if type(cost) in (int, float) and 0 <= cost < math.inf:
            costs.append(cost)
    spend = (f"${sum(costs):.2f} logged by {len(costs)} of {len(runs)} runs" if costs
             else "no run cost logged")
    return blank(len(runs), f"last Doctor Prompt run {when}; {len(runs)} runs; {spend}")


def grader(context, key):
    path = context["config_dir"] / "claude-deck/model-econ/job.log"
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return blank(note="grading job.log unavailable; no spend measurement")
    match = re.search(r"tokens_today=(\d+)", text)
    tokens = int(match[1]) if match else 0
    row = context["engine"].prices.price_row("claude-haiku-5-5")
    cost = tokens * row[1] / 1e6 if row else None
    return {"n": int(bool(match)), "tokens_saved": -tokens if match else None, "usd_saved": -cost if match and cost is not None else None,
                "note": "grading input-only spend: latest job.log cumulative tokens for today, not the report window; requested Haiku <=100K API list price, an upper bound: tokens a Batch API batch graded bill at half; per-request tiers, output and gateway spend unavailable"}


def finish_line(context, key):
    since = datetime.datetime.now().timestamp() - context["days"] * 86400
    rows = context["engine"].read_rows(context["config_dir"] / "claude-deck/finish-line/blocks.jsonl")
    n = sum((context["engine"].stamp(r.get("ts")) or 0) >= since for r in rows)
    return blank(n, f"{n} turn-end blocks")


def research_gate(context, key):
    """The research gate's Stop blocks, or the search-first denies, in the report window."""
    since = datetime.datetime.now().timestamp() - context["days"] * 86400
    rows = context["engine"].read_rows(context["config_dir"] / "claude-deck/research-gate/events.jsonl")
    kind = "block" if key == "hooks.researchGate" else "deny"
    n = sum(r.get("kind") == kind and (context["engine"].stamp(r.get("ts")) or 0) >= since for r in rows)
    return blank(n, f"{n} turn-end blocks" if kind == "block" else f"{n} search denies")


def overhead(context, key):
    # A held-out refusal never reached the context: no overhead.
    chars = 0
    usd, placed, n = 0.0, 0, 0
    for file in context["files"]:
        for result in file["results"]:
            if result["marker_chars"]:
                chars += result["marker_chars"]
                n += 1
                i = result["index"]
                if i < len(file["calls"]):
                    gain = changed_cost(context, file, i, -result["marker_chars"] / context["ratio"])
                    if gain is not None:
                        usd += gain
                        placed += 1
    for event in context["events"]:
        if event["feature"] not in ("hookHint", "modelNotes") or event.get("holdout") is True:
            continue
        n += 1
        if event["feature"] in ("hookHint", "modelNotes"):
            chars += number(event.get("after_chars"))
        file, i = place(context, event)
        if file:
            gain = changed_cost(context, file, i, -number(event.get("after_chars")) / context["ratio"])
            if gain is not None:
                usd += gain
                placed += 1
    return {"n": n, "tokens_saved": -round(chars / context["ratio"]), "usd_saved": usd if placed else None,
                "note": "already inside each feature's net; shown, not added; negative saving: deny texts, output-diet note markers, logged hook hints/model notes; unlogged hints/model notes cannot be measured"}


def thinking_tokens(call):
    """The call's logged thinking tokens, a subset of its output tokens; None when the transcript omits them."""
    details = call["usage"].get("output_tokens_details")
    value = details.get("thinking_tokens") if isinstance(details, dict) else None
    return value if isinstance(value, int) and 0 <= value <= call["output"] else None


def thinking_note(calls, engine, total):
    logged = [(c, thinking_tokens(c)) for c in calls if thinking_tokens(c) is not None]
    output = sum(c["output"] for c, _ in logged)
    if not output:
        return "thinking tokens unlogged"
    thinking = sum(t for _, t in logged)
    usd = sum(t * (engine.prices.rates(c["usage"], c["model"]) or (0, 0))[1] / 1e6 for c, t in logged)
    return f"thinking: {thinking / output:.1%} of output tokens, {usd / total:.1%} of cost ({len(logged)} of {len(calls)} calls log it)"


CONTEXT_BUCKET = 50_000  # Tokens of prompt per context-size bucket.
CONTEXT_TOP = 200_000  # Prompts from here on share 1 open-ended bucket.


def context_note(calls, engine):
    """Spend share per prompt-size bucket: where a lower compact threshold would cut cost."""
    cost = collections.Counter()
    for c in calls:
        cost[min(c["prompt"], CONTEXT_TOP) // CONTEXT_BUCKET] += engine.prices.usage_cost(c["usage"], c["model"]) or 0
    total = sum(cost.values())
    if not total:
        return "cost by context size unknown"
    step, top = CONTEXT_BUCKET // 1000, CONTEXT_TOP // CONTEXT_BUCKET
    label = {b: f"{b * step}-{b * step + step}k" if b < top else f"{top * step}k+" for b in cost}
    return "cost by context size: " + ", ".join(f"{label[b]} {cost[b] / total:.0%}" for b in sorted(cost))


def style_sizes():
    # Body chars of each output style deck ships, by the name a transcript records ("deck:<name>").
    sizes = {}
    for path in (Path(__file__).resolve().parents[1] / "output-styles").glob("*.md"):
        parts = path.read_text(encoding="utf-8").split("---\n", 2)
        name = re.search(r"^name: *(.+)$", parts[1], re.M) if len(parts) == 3 else None
        if name:
            sizes["deck:" + name.group(1).strip()] = len(parts[2])
    return sizes


def output_style(context, key):
    # The style text rides in the system prompt of every call: price it as a cost, like deck's overhead.
    sizes, engine = style_sizes(), context["engine"]
    usd, tokens, n, placed = 0.0, 0.0, 0, 0
    for file in context["files"]:
        chars = sizes.get(file.get("style") or "")
        if not chars or not file["calls"]:
            continue
        n += 1
        cut = chars / context["ratio"]
        tokens += cut
        before, after = engine.replay(file["calls"], delta=lambda i: -cut), engine.replay(file["calls"])
        if before is not None and after is not None:
            usd += before - after
            placed += 1
    return {"n": n, "tokens_saved": -round(tokens), "usd_saved": usd if placed else None,
            "note": "negative saving: the deck style text in each session's prompt, at today's style size; an older, longer text cost more"}


def state_only(context, key):
    engine = context["engine"]
    calls = [c for f in context["files"] for c in f["calls"]]
    if key == "economy.cmdDiet":
        return blank(len(events_for(context, key)), "the log holds command lengths and rule names, not the output; no token or USD measurement")
    if key == "claude.pinModelEffort":
        # tool "fallback": the pin yielded to Claude Code's fallback model, nothing was sent back.
        n = sum(1 for one in events_for(context, key) if one.get("tool") != "fallback")
        return blank(n, f"{n} model or effort drifts sent back, each a prompt-cache rebuild avoided; no USD measurement")
    if key.startswith("claude.effort") or key in ("claude.thinking", "claude.thinkingSummaries", "claude.env.ultrathink"):
        total = sum(engine.prices.usage_cost(c["usage"], c["model"]) or 0 for c in calls)
        # Select the output rate using the original prompt tier, without charging input again.
        output = sum(c["output"] * (engine.prices.rates(c["usage"], c["model"]) or (0, 0))[1] / 1e6 for c in calls)
        if not total:
            return blank(len(calls), "output-token share unknown")
        return blank(len(calls), f"output-token share of API list price cost: {output / total:.1%}; {thinking_note(calls, engine, total)}")
    if key == "claude.autoCompactWindow":
        return blank(len(calls), context_note(calls, engine))
    if key == "claude.env.toolSearch":
        n = sum(t["name"] == "ToolSearch" for c in calls for t in c["tools"])
        return blank(n, f"{n} ToolSearch calls")
    if key in ("claude.bashOutput", "claude.env.fileReadTokens", "claude.env.mcpMaxOutputTokens"):
        value = context["states"][key]
        cap = float(value) if value.isdigit() else {"claude.bashOutput": 30_000, "claude.env.fileReadTokens": 25_000, "claude.env.mcpMaxOutputTokens": 25_000}[key]
        n = 0
        for file in context["files"]:
            for result in file["results"]:
                name = result["tool"]["name"] if result["tool"] else ""
                relevant = name == "Bash" if key == "claude.bashOutput" else name == "Read" if key == "claude.env.fileReadTokens" else name.startswith("mcp__")
                n += relevant and result["chars"] / (1 if key == "claude.bashOutput" else context["ratio"]) > cap
        return blank(n, f"{n} tool results over cap {cap:g}" + (" chars" if key == "claude.bashOutput" else " tokens"))
    if key == "tool:script-suggestions":
        since = datetime.datetime.now().timestamp() - context["days"] * 86400
        uses = engine.read_rows(context["config_dir"] / "claude-deck/script-suggest/uses.jsonl")
        n = sum((engine.stamp(r.get("ts")) or 0) >= since for r in uses)
        return blank(n, f"{n} script-suggest uses")
    return blank(note="state only; no isolated counterfactual measurement")


SPEND_CHOICES = ("continue", "stop", "auto-continue", "auto-stop")


def spend_guard(context, key):
    """The spend guard's questions at this bar: each answer, and the turn spend the asks came at."""
    events = events_for(context, key)
    if not events:
        return blank(note="0 asks")
    choices = collections.Counter(e.get("choice") for e in events)
    spends = [number(e.get("usd")) for e in events]
    note = (f"{len(events)} asks: " + ", ".join(f"{choices[c]} {c}" for c in SPEND_CHOICES)
            + f"; spend at the asks ${min(spends):.2f}-${max(spends):.2f}")
    return {**blank(len(events), note), "stops": choices["stop"] + choices["auto-stop"]}


HAIKU = "claude-haiku-5-5"
HAIKU_STEP = 100_000  # Haiku's price step: over it the input rates are 5x (model-econ/prices.py).


def loop_handoff(context, key):
    """A handed-off loop's saving: the main-context re-reads the scout's model requests replaced, at the main
    model's cache-read price, less the scout's own cost; both prices come from replay's engine."""
    engine = context["engine"]
    refusals = events_for(context, key)
    returns = [e for e in context["events"] if e["feature"] == "scoutReturn"]
    # contextmon 0.6.5 and later log the handoff in its events log, its extras as strings; old deck lines still count.
    for ts, row in contextmon_events(context, ("handoff-stop", "scout-return")):
        if row["event"] == "handoff-stop":
            refusals.append({"time": ts, "session": row["session"], "feature": "loopHandoff", "tokens": numeric(row.get("tokens")),
                             "calls": numeric(row.get("calls"))})
        else:
            returns.append({"time": ts, "session": row["session"], "feature": "scoutReturn", "agent": row.get("agent"),
                            "model": row.get("model"), **{name: numeric(row.get(field)) for name, field in (
                                ("calls", "calls"), ("read_tokens", "read"), ("write_tokens", "write"),
                                ("in_tokens", "in"), ("out_tokens", "out"))}})
    if not refusals and not returns:
        return blank(note="0 handoffs")
    tokens, usd, priced, unmatched = 0, 0.0, 0, 0
    for event in returns:
        calls = number(event.get("calls"))
        # The sums priced as `calls` average requests: one summed request would cross a long-context price step.
        per = {field: number(event.get(name)) / calls for field, name in (
            ("input_tokens", "in_tokens"), ("cache_read_input_tokens", "read_tokens"),
            ("cache_creation_input_tokens", "write_tokens"), ("output_tokens", "out_tokens"))} if calls else None
        one = engine.prices.usage_cost(per, event.get("model")) if per else None
        scout = one * calls if one is not None else None
        # The refusal that handed the loop over: the session's last one before the scout's report.
        handoff = max((e for e in refusals if e["session"] == event["session"] and e["time"] <= event["time"]
                       and number(e.get("tokens"))), key=lambda e: e["time"], default=None)
        file, i = place(context, handoff) if handoff else (None, None)
        model = file["calls"][i]["model"] if file is not None and i is not None and i < len(file["calls"]) else None
        # Estimate one main-context re-read per scout model request, priced as a cache read.
        reread = engine.prices.usage_cost({"cache_read_input_tokens": handoff["tokens"]}, model) if handoff and model else None
        if not calls or scout is None or reread is None:
            unmatched += 1
            continue
        tokens += calls * handoff["tokens"]
        usd += calls * reread - scout
        priced += 1
    return {"n": len(refusals), "tokens_saved": round(tokens), "usd_saved": usd if priced else None,
              "note": f"{len(returns)} scout returns; {priced} loops priced: the scout requests' main-context "
                      f"re-reads at the main model's cache-read rate less the scout's cost (its token sums priced "
                      f"as that many average requests); {unmatched} without the refusal, its transcript or a price row"}


def haiku_cap(context, key):
    """Upper bound: the Haiku long-context surcharge on the context re-read of one further request per cap note."""
    engine = context["engine"]
    events = events_for(context, key)
    if not events:
        return blank(note="0 notes at the cap")
    over = engine.prices.rates({"cache_read_input_tokens": HAIKU_STEP + 1}, HAIKU)
    under = engine.prices.rates({"cache_read_input_tokens": HAIKU_STEP}, HAIKU)
    surcharge = (over[4] - under[4]) / 1e6 if over and under else None
    tokens, usd, priced, unpriced = 0, 0.0, 0, 0
    for event in events:
        n = number(event.get("tokens"))
        if not n:
            unpriced += 1
            continue
        tokens += n
        if surcharge:
            usd += n * surcharge
            priced += 1
    return {"n": len(events), "tokens_saved": tokens, "usd_saved": usd if priced else None,
            "note": f"upper bound; per cap note, 1 further request re-reading the capped context at Haiku's "
                    f"over-{HAIKU_STEP // 1000}K read rate over the normal one; {unpriced} old lines without tokens; "
                    f"output and the requests past the first not counted; today's {HAIKU} list row"}


ADVISOR_CHOICES = ("switch", "keep", "cancel", "pass", "error")


def prompt_advisor(context, key):
    """The prompt advisor's checks: each choice, and their Haiku spend (a negative saving)."""
    events = events_for(context, key)
    if not events:
        return {**blank(note="0 checks"), "switches": 0}
    choices = collections.Counter(e.get("choice") for e in events)
    costs = [context["engine"].prices.usage_cost({"input_tokens": number(e.get("in_tokens")), "output_tokens": number(e.get("out_tokens"))},
                                                 "claude-haiku-5-5") for e in events]
    note = f"{len(events)} checks: " + ", ".join(f"{choices[c]} {c}" for c in ADVISOR_CHOICES)
    # An unpriced model is an unknown spend, never 0.
    return {"n": len(events), "tokens_saved": None, "usd_saved": None if None in costs else -sum(costs), "note": note, "switches": choices["switch"]}


def start_banner(context, key):
    """The cached session starts in the report window, their median, and the banner's active alerts."""
    since = datetime.datetime.now().timestamp() - context["days"] * 86400
    starts = [r["start"] for r in context.get("start_rows", [])
              if isinstance(r.get("start"), int) and not isinstance(r.get("start"), bool)
              and (context["engine"].stamp(r.get("ts")) or 0) >= since]
    note = f"{len(starts)} session starts" + (f"; median {int(statistics.median(starts)) // 1000}K" if starts else "")
    alerts = context.get("start_context", {}).get("alerts", [])
    return blank(len(starts), note + ("; " + "; ".join(alerts) if alerts else ""))


def keepalive(context, key):
    """Saving = the keepalive replay's no-feature mode minus the mode that ran (replay.py keepalive_modes)."""
    section = context.get("keepalive")
    if not section:
        return blank(note="no keepalive log in the window")
    ran, usd = section["ran"], {m["mode"]: m["usd"] for m in section["modes"]}
    if ran == "":
        return blank(note="no keepalive ping in the window")
    one_hour = ran.startswith("1h:")
    if key == "economy.keepaliveCompact":
        base = ran[:-8] if ran.endswith("+compact") else ran
        if one_hour or base + "+compact" not in usd or base not in usd:
            return blank(note=f"compact at stop does not apply to the mode that ran ({ran})")
        without, with_ = usd[base], usd[base + "+compact"]
    else:
        if one_hour != (key == "economy.keepaliveOneHour"):
            return blank(note=f"the other TTL's keepalive ran ({ran})")
        without, with_ = usd.get("A" if one_hour else "B0"), usd.get(ran)
        if without is None or with_ is None:
            return blank(note=f"the mode that ran ({ran}) is not in the ranking")
    # v2 has no hypothetical method or field; the note marks a saving the operator never ran.
    note = section["verdict"] if key != "economy.keepaliveCompact" or ran != base else "hypothetical: compact at stop did not run; " + section["verdict"]
    return {"n": section["sessions"], "tokens_saved": None, "usd_saved": round(without - with_, 4),
            "note": note, "suggest": section.get("suggest"), "ran": ran}


def keepalive_stop(context, key):
    """The stop key's saved pings: each press logs the pings its window still had (`saved`), each priced as the
    session's mean logged ping at its transcript's model."""
    engine, since = context["engine"], datetime.datetime.now().timestamp() - context["days"] * 86400
    models = {f["session"]: f["calls"][-1]["model"] for f in context["files"] if f["kind"] == "main" and f["calls"]}
    n, saved, usd, priced = 0, 0, 0.0, 0
    for path in sorted((context["config_dir"] / "claude-deck/keepalive").glob("*.jsonl")):
        rows = list(engine.read_rows(path))
        presses = [r for r in rows if r.get("event") == "stop" and r.get("reason") == "key" and (engine.stamp(r.get("t")) or 0) >= since]
        if not presses:
            continue
        left = sum(number(r.get("saved")) for r in presses)
        n, saved = n + len(presses), saved + left
        model = models.get(path.stem)
        costs = [c for r in rows if r.get("event") == "ping" and isinstance(r.get("usage"), dict) and model
                 for c in [engine.prices.usage_cost(r["usage"], model)] if c is not None]
        if costs:
            usd += left * sum(costs) / len(costs)
            priced += 1
    return {"n": n, "tokens_saved": None, "usd_saved": round(usd, 4) if priced else None, "saved": saved,
            "note": f"{saved} pings not sent after {n} stop key presses; each priced as its session's mean logged ping; a compaction at the stop is not counted"}


def idle_fallback(context, key):
    engine, since = context["engine"], datetime.datetime.now().timestamp() - context["days"] * 86400
    events, reasons = collections.Counter(), collections.Counter()
    for path in (context["config_dir"] / "claude-deck/idle-compact").glob("*.jsonl"):
        for row in engine.read_rows(path):
            if (engine.stamp(row.get("t")) or 0) >= since:
                event = row.get("event")
                if event in ("arm", "compact", "skip", "cancel"):
                    events[event] += 1
                if event == "skip" and isinstance(row.get("reason"), str):
                    reasons[row["reason"]] += 1
    note = f"{events['compact']} compactions, {events['skip']} skips"
    return blank(n=events["compact"], note=note + "".join(f", {reason} {n}" for reason, n in sorted(reasons.items())))


def keepalive_advice(context, result):
    """The cheapest ranked mode (>1% below the one that ran) as a setting the operator can make."""
    mode, pct = result["suggest"]["mode"], f" ({result['suggest']['saving_pct']:.1f}% below {result['ran']})"
    # a 1h run whose cheapest mode is a 5m one must first go back to the 5m cache
    back = "switch Main session cache to 5m; " if result["ran"].startswith("1h:") and mode != "A" and not mode.startswith("1h:") else ""
    if mode == "B0":
        return f"tune: {back}keepalive Off" + pct if back else "disable"
    if mode == "A":
        return "tune: switch Main session cache to 1h; keepalive Off" + pct
    if mode.startswith("1h:"):
        return f"tune: switch Main session cache to 1h; 1h row profile {mode[3:]}" + pct
    if mode.endswith("+compact"):
        return f"tune: {back}set {mode[:-8]}; Compact at stop On" + pct
    if mode != "n4" and context["states"].get("economy.keepaliveCompact") == "On":
        return f"tune: {back}set {mode}; Compact at stop Off" + pct
    return f"tune: {back}set {mode}" + pct


def advice(context, key, result):
    method = REGISTRY[key]["method"]
    if key == "tool:served-model":
        return "keep"
    if key == "tool:deck-overhead":
        return "shown, not a choice"  # deck's hints ride on every context; no setting to switch
    if key == "tool:deck-coder-agents":
        return "keep" if result["n"] else "keep: no deck coder spawn in the window"
    if key == "tool:keepalive-stop":
        return "keep" if result["saved"] else "keep: no ping saved by the stop key in the window"
    if key == "claude.outputStyle":
        # The style buys the reply format, so the row shows its cost and never advises a switch.
        if not result["n"]:
            return "keep: no deck output style in the window"
        return f"keep: costs ${-(result['usd_saved'] or 0):.2f} in {result['n']} sessions"
    n, gain = result["n"], result["usd_saved"]
    if key == "economy.spendSoft" and n >= MIN_EVENTS and result["stops"] == 0:
        return "tune: raise Spend soft bar"
    if key == "economy.promptAdvisor" and n >= MIN_EVENTS and result["switches"] == 0:
        return f"tune: turn Prompt advisor Off (no Switch in {n} checks)"
    if method in ("state-only", "cost-only"):
        return "no measurement: " + result["note"]
    if key in ("claude.autoCompact", "claude.idleCompaction"):
        if n < MIN_EVENTS:
            return f"keep: too few events ({n})"
        if gain is not None and gain <= 0:
            return "tune: raise Idle compact min tokens" if key.endswith("idleCompaction") else "tune: raise auto compact window"
        return "keep"
    if key in ("claude.cacheTtl", "claude.subagentCacheTtl"):
        if context["states"][key] == "Off":
            return "enable"
        if result["improvement"] >= TTL_GAIN:
            return "set " + result["other"]
    if key in ("tool:loop-handoff", "economy.haikuCap") and n and gain is not None and gain <= 0:
        return "disable"
    if n < MIN_EVENTS:
        return f"keep: too few events ({n})"
    if key in ("economy.keepaliveFiveMin", "economy.keepaliveOneHour") and result.get("suggest"):
        return keepalive_advice(context, result)
    if key == "tool:cold-guard" and result["cancels"] / n < CANCEL_SHARE:
        return "tune: raise coldGuardMinTokens in contextmon"
    # A keepalive row's On state names its profile: "On (balanced)".
    if (context["states"][key] == "On" or context["states"][key].startswith("On (")) and gain is not None and gain <= 0:
        return "disable"
    if context["states"][key] == "Off":
        # An Off row's numbers are its history, not a choice to keep.
        return "leave off" if gain is not None and gain <= 0 else "off"
    return "keep"


# Explicit keys: deriving this list from settings would hide missing-feature coverage.
GROUPS = [
    ("upper-bound", haiku_cap, "economy.haikuCap"),
    ("upper-bound", upper_bound, "hooks.cacheOffBlock"),
    ("measured", ttl_savings, "claude.cacheTtl claude.subagentCacheTtl"),
    ("estimated", keepalive, "economy.keepaliveFiveMin economy.keepaliveOneHour economy.keepaliveCompact"),
    ("cost-only", idle_fallback, "economy.idleCompactFallback"),
    ("estimated", compaction, "claude.autoCompact claude.idleCompaction"),
    ("estimated", output_style, "claude.outputStyle"),
    ("state-only", state_only, "agents.rules"),
    ("state-only", blocks, "claude.deny.rmRf claude.deny.pushForce claude.deny.resetHard claude.deny.clean claude.guard.findRoot claude.guard.pkillF"),
    ("state-only", blocks, "claude.blockFast claude.blockOpusplan claude.confirmModelSwitch"),
    ("state-only", spend_guard, "economy.spendSoft economy.spendHard"),
    ("cost-only", grader, "models.keyCommand"),
    ("cost-only", finish_line, "hooks.finishLine"),
    ("cost-only", research_gate, "hooks.researchGate hooks.searchFirst"),
    ("cost-only", prompt_advisor, "economy.promptAdvisor"),
    ("state-only", start_banner, "hooks.startBanner"),
    ("state-only", state_only, """
        economy.cmdDiet economy.cmdDietHoldout economy.keepaliveBlackout
        claude.effort claude.effort.opus claude.effort.sonnet claude.effort.haiku claude.effort.fable claude.pinModelEffort
        claude.thinking claude.thinkingSummaries claude.env.ultrathink claude.env.noAgentSummaries
        claude.autoCompactWindow claude.env.idleCompactMin claude.promptSuggestion claude.autoMemory
        claude.bashOutput claude.env.fileReadTokens claude.env.mcpMaxOutputTokens claude.env.toolSearch
        claude.env.perTurnEffort claude.env.codeMode
        claude.env.maxSubagents claude.env.workflowAgents claude.workflows claude.workflowSize claude.workflowKeywords
        plugins.ponytail.effort plugins.consultRule hooks.modelNotes hooks.localTime
        startBanner.layout startBanner.alertPct startBanner.recentDays startBanner.baseDays
    """),
]

def cold_guard_state(context, name="coldGuard"):
    config = load_json(context["config_dir"] / "contextmon/config.json")
    return "On" if at_path(config, name) is True else "Off"


def loop_handoff_state(context):
    config = load_json(context["config_dir"] / "contextmon/config.json")
    return "On" if at_path(config, "loopHandoff") is True else "Off"


def routing_state(context):
    # On when a transcript row in the window records a requested model: the rows the feature reads.
    return "On" if any(f["requests"] or any(c["requested"] for c in f["calls"]) for f in context["files"]) else "none seen"


def consult_state(context):
    return "On"  # the consult and escalate skills ship to every user; no setting gates them


def deck_coders_state(context):
    return "On"  # deck ships the coder agents with the CLAUDE.md skip built in; no setting gates it


def overhead_state(context):
    return "always"  # deck's deny texts, markers and hints ride on every context while deck runs


def keepalive_stop_state(context):
    # The stop key saves only pings a keepalive profile sends: its state is the profiles'.
    states = context.get("states") or {}
    for key in ("economy.keepaliveFiveMin", "economy.keepaliveOneHour"):
        if str(states.get(key, "")).startswith("On"):
            return states[key]
    return "Off"


SETTINGS = {r["key"]: r for r in json.loads((Path(__file__).resolve().parents[1] / "settings/list.json").read_text(encoding="utf-8"))}
REGISTRY = {key: {"label": SETTINGS.get(key, {}).get("label", key), "keys": [key], "method": method, "compute": compute,
                  "advice": advice, "row": SETTINGS.get(key)}
            for method, compute, keys in GROUPS for key in keys.split()}
for _key, _label, _method, _compute, _state in (
    ("tool:cold-guard", "Cold-send guard", "upper-bound", upper_bound, cold_guard_state),
    ("tool:cold-peer-out", "Cold peer msg out", "upper-bound", upper_bound, lambda ctx: cold_guard_state(ctx, "coldPeerOut")),
    ("tool:cold-peer-in", "Cold peer msg in", "upper-bound", upper_bound, lambda ctx: cold_guard_state(ctx, "coldPeerIn")),
    ("tool:loop-handoff", "Loop handoff", "estimated", loop_handoff, loop_handoff_state),
    ("tool:claude-audit", "Claude audit", "state-only", hygiene, None),
    ("tool:claude-scout", "Claude scout", "state-only", hygiene, None),
    ("tool:deck-overhead", "Deck's own context cost", "measured", overhead, overhead_state),
    ("tool:served-model", "Subagents served by another model", "estimated", routing, routing_state),
    ("tool:script-suggestions", "Script suggestions", "state-only", state_only, None),
    ("tool:prompt-audit", "Doctor Prompt audit", "state-only", prompt_audit, None),
    ("tool:deck-coder-agents", "Deck coder agents skip CLAUDE.md", "estimated", deck_coders, deck_coders_state),
    ("tool:keepalive-stop", "Cache warmer stop key", "estimated", keepalive_stop, keepalive_stop_state),
    ("tool:consult", "Consult and escalate runs", "cost-only", consult_runs, consult_state),
):
    REGISTRY[_key] = {"label": _label, "keys": [], "method": _method, "compute": _compute, "advice": advice, "row": None,
                      **({"state": _state} if _state else {})}


REGISTRY["plugins.ponytail.effort"]["label"] = "Ponytail effort"


def build(context):
    # Loaded here, not at import: holdout.py loads this module.
    spec = importlib.util.spec_from_file_location("econ_holdout", Path(__file__).with_name("holdout.py"))
    holdout = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(holdout)
    root = context["config_dir"]
    config, settings = load_json(root / "claude-deck/config.json"), load_json(root / "settings.json")
    states = context["states"] = {}
    for key, entry in REGISTRY.items():  # in order: keepalive-stop's state reads the keepalive rows' states
        states[key] = entry["state"](context) if "state" in entry else state(entry, config, settings)
    out = []
    results = []
    for key, entry in REGISTRY.items():
        result = entry["compute"](context, key)
        # A group function that caches one result for several keys must count once in the totals.
        shared = any(result is one for one in results)
        results.append(result)
        sample = any(e.get("sample") for e in events_for(context, key))
        note = result["note"] + ("; sample: session log at 5000-line cap" if sample else "")
        advice_text = entry["advice"](context, key, result)
        h = holdout.holdout(context, key)
        if h is not None:
            note += "; " + holdout.note(h)
            if h["verdict"].startswith(("keep: holdout done", "disable:")) or advice_text == "test: Off for 1 week, then compare":
                advice_text = h["verdict"]  # a running or decided holdout speaks over the try-it advice
        out.append({"key": key, "label": entry["label"], "state": states[key], "method": entry["method"],
                    "n": result["n"], "tokens_saved": result["tokens_saved"], "usd_saved": result["usd_saved"],
                    "advice": advice_text, "note": note, "holdout": h,
                    **({"shared_result": True} if shared else {})})
    order = {"measured": 0, "estimated": 1, "upper-bound": 2, "cost-only": 3, "state-only": 4}
    return sorted(out, key=lambda r: (-(r["usd_saved"] or 0), order[r["method"]], r["key"]))
