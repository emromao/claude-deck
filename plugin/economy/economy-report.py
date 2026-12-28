#!/usr/bin/env python3
# Read-only economy data. Transcript text stays inside the pass, never in the JSON.
# Version: 27
# Last Changed: 2026-12-24 UTC
import argparse
import collections
import datetime
import glob
import importlib.util
import json
import os
import pathlib
import statistics
import sys
import time


def module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    loaded = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(loaded)
    return loaded


HERE = pathlib.Path(__file__).resolve().parent
economy_scan = module("economy_scan", HERE / "economy-scan.py")
engine = module("econ_replay", HERE / "replay.py")
feature_report = module("econ_features", HERE / "features.py")
keepalive_report = module("keepalive_report", HERE / "keepalive_report.py")
start_banner = module("econ_start_banner", HERE.parent / "hooks" / "start-banner.py")
prices = engine.prices
REGISTRY = feature_report.REGISTRY
RATIO_MIN_PAIRS = 50  # Smaller samples vary too much with tool mix.
RATIO_FALLBACK = 3.0  # Conservative fallback when clean tool-result pairs are scarce.
GAP_WARN_PCT = 5  # A larger gap to Claude Code's own cost means a missing price or uncounted tokens, not rounding.
LOG_CAP = 5000  # The hook retains this many lines, not a complete event history.


def new_row():
    return {"input": 0, "output": 0, "cache_read": 0, "cache_write": 0, "cost": None,
            "turns": 0, "tool_calls": collections.Counter(), "api_errors": 0, "compactions": 0}


def usage_cost(usage, model):
    return prices.usage_cost(usage, model)


def utc(text):
    ts = engine.stamp(text)
    return datetime.datetime.fromtimestamp(ts, datetime.timezone.utc) if ts is not None else None


def add(rows, key, n=1):
    for row in rows:
        row[key] += n


def transcripts(projects, days, keepalive_ids=frozenset()):
    cutoff = time.time() - days * 86400
    per_day = collections.defaultdict(new_row)
    sessions, files, snapshots, starts = {}, [], collections.defaultdict(list), {}
    seen_messages, seen_tools, unpriced = set(), set(), set()
    inferred = 0
    # One parse per transcript: the success checks' scan and the keepalive section read these rows too.
    scan, keepalive_loaded = economy_scan.Scan(days, cutoff), {}
    for path in economy_scan.transcript_paths(projects, cutoff):
        main_file = "/subagents/" not in path
        stem = pathlib.Path(path).stem
        rows = scan.track(path, engine.read_rows(path))
        keepalive = {}
        if main_file and stem in keepalive_ids:
            rows = keepalive_report.session_rows(rows, keepalive)

        def counted_rows(rows, stem, main_file):
            nonlocal inferred
            last_ts = None
            for r in rows:
                yield r
                ts = utc(r.get("timestamp"))
                if ts is not None:
                    last_ts = ts
                if r.get("type") == "cost-state":
                    value = r.get("totalCostUSD")
                    cost_ts = ts or last_ts
                    if isinstance(value, (int, float)) and not isinstance(value, bool) and value >= 0 and cost_ts is not None:
                        snapshots[r.get("sessionId") or stem].append((cost_ts.timestamp(), value))
                        inferred += ts is None
                    continue
                row_type = r.get("type")
                if row_type not in ("assistant", "user", "system"):
                    continue
                sid = r.get("sessionId") or stem
                if ts is not None and (sid not in starts or ts < starts[sid]):
                    starts[sid] = ts  # true session start, from activity rows, even before the window
                if ts is not None and ts.timestamp() < cutoff:
                    continue
                if sid not in sessions:
                    sessions[sid] = dict(new_row(), session=sid, project=None, models=collections.Counter(), start=None, end=None)
                s = sessions[sid]
                if s["project"] is None and r.get("cwd"):
                    s["project"] = r["cwd"]
                if ts is not None:
                    s["start"] = min(s["start"], ts) if s["start"] else ts
                    s["end"] = max(s["end"], ts) if s["end"] else ts
                both = [s] if ts is None else [s, per_day[ts.astimezone().date().isoformat()]]
                if r.get("subtype") == "compact_boundary":
                    add(both, "compactions")
                if r.get("isApiErrorMessage") is True:
                    add(both, "api_errors")
                message = r.get("message")
                message = message if isinstance(message, dict) else {}
                if row_type == "assistant":
                    count_assistant(message, both, s, (seen_messages, seen_tools, unpriced))
                elif row_type == "user" and main_file:
                    content = message.get("content")
                    if isinstance(content, str) and not r.get("isMeta") and not content.startswith("<"):
                        add(both, "turns")
        parsed = engine.calls_from_rows(counted_rows(rows, stem, main_file), cutoff)
        if parsed["calls"]:
            parsed.update(path=path, kind="main" if main_file else "subagent",
                          session=next((c["session"] for c in parsed["calls"] if c["session"]),
                                       stem if main_file else pathlib.Path(path).parents[1].name),
                          agent="main" if main_file else stem[6:] if stem.startswith("agent-") else stem)
            files.append(parsed)
        if keepalive:
            keepalive_loaded[path] = keepalive["session"]
    # The reconciliation alone prices at the requested model: Claude Code's cost-state does the same.
    requests = {(f["session"], agent): model for f in files for agent, model in f["requests"].items()}
    # Only the price shift of routed calls is added to the session cost, each message id once across files.
    shift, seen = collections.defaultdict(float), set()
    for f in files:
        sid = f["session"] or pathlib.Path(f["path"]).stem
        for c in f["calls"]:
            asked = requests.get((f["session"], f["agent"])) or c["requested"]
            # No request on record: the answering model is the price, so a /model switch keeps each call's own model.
            model = engine.requested_model(asked, f["calls"]) if asked else None
            if not model or model == c["model"] or c["id"] in seen:
                continue
            seen.add(c["id"])  # 1 seen set for every file, as the session cost counts a message
            wanted, answered = prices.usage_cost(c["usage"], model), prices.usage_cost(c["usage"], c["model"])
            if wanted is not None and answered is not None:
                shift[sid] += wanted - answered
    own_cost, matched_report, matched, left_out = 0.0, 0.0, 0, 0
    for sid, s in sessions.items():
        start = starts.get(sid) or s["start"]
        if start is not None and start.timestamp() < cutoff:
            left_out += 1  # its snapshot carries spend from before the cutoff, with no earlier snapshot to subtract
            continue
        points = sorted(snapshots.get(sid, []))
        inside = [p for p in points if p[0] >= cutoff]
        before = [p for p in points if p[0] < cutoff]
        if inside:
            own_cost += inside[-1][1] - (before[-1][1] if before else 0)
            matched_report += (s["cost"] or 0) + shift.get(sid, 0.0)
            matched += 1
    reconciliation = {"claude_cost": own_cost if matched else None, "report_cost": matched_report if matched else None,
                      "gap_pct": abs(own_cost - matched_report) / own_cost * 100 if own_cost else None,
                      "sessions": len(sessions), "sessions_with_cost_state": matched, "sessions_before_window": left_out,
                      "note": f"{inferred} snapshots timed by preceding transcript row (cost-state has no timestamp); report side prices each call at its requested model; gateway pricing may differ"}
    return per_day, sessions, unpriced, {"files": files, "reconciliation": reconciliation,
                                         "scan": scan, "keepalive_loaded": keepalive_loaded}


def count_assistant(message, both, session, seen):
    seen_messages, seen_tools, unpriced = seen
    mid, usage = message.get("id"), message.get("usage")
    if mid and mid not in seen_messages and isinstance(usage, dict):
        seen_messages.add(mid)
        tokens = {"input": usage.get("input_tokens") or 0, "output": usage.get("output_tokens") or 0,
                  "cache_read": usage.get("cache_read_input_tokens") or 0,
                  "cache_write": prices.prompt_tokens(usage) - (usage.get("input_tokens") or 0) - (usage.get("cache_read_input_tokens") or 0)}
        cost = usage_cost(usage, message.get("model"))
        if cost is None and any(tokens.values()):
            unpriced.add(str(message.get("model")))
        for row in both:
            for key, n in tokens.items():
                row[key] += n
            if cost is not None:
                row["cost"] = (row["cost"] or 0) + cost
        if economy_scan.is_real_row(message):
            session["models"][message.get("model")] += 1
    content = message.get("content")
    for block in content if isinstance(content, list) else []:
        if (isinstance(block, dict) and block.get("type") == "tool_use" and block.get("name")
                and block.get("id") and block["id"] not in seen_tools):
            seen_tools.add(block["id"])
            for row in both:
                row["tool_calls"][block["name"]] += 1


def read_logs(logs, days):
    since = time.time() - days * 86400
    events, capped = [], 0
    for path in glob.iglob(os.path.join(logs, "*.jsonl")):
        try:
            with open(path, encoding="utf-8", errors="replace") as stream:
                line_count = sum(1 for _ in stream)
        except OSError:
            continue
        rows = list(engine.read_rows(path))
        sample = line_count >= LOG_CAP
        capped += sample
        for row in rows:
            ts = engine.stamp(row.get("time"))
            if ts is not None and ts >= since and isinstance(row.get("feature"), str):
                events.append(dict(row, session=pathlib.Path(path).stem, time=ts, sample=sample))
    return events, capped


def finish(row):
    out = dict(row, tool_calls=dict(sorted(row["tool_calls"].items())))
    out["cost"] = None if row["cost"] is None else round(row["cost"], 6)
    return out


def start_context(config_dir, cwd):
    """The cache rows, and the banner's chart lines and alerts for cwd, as the banner hook draws them (A3)."""
    ctx = start_banner.ctx
    ctx.claude_dir = lambda: config_dir  # the report's config dir for the cache and the settings, never $CLAUDE_CONFIG_DIR
    layout = ctx.read_setting("startBanner.layout", "side")
    rows = ctx.read_rows()
    got = start_banner.parts(rows, datetime.datetime.now(), cwd, layout if layout in ("side", "stacked") else "side",
                             ctx.read_setting("startBanner.recentDays", 3, 1, 14),
                             ctx.read_setting("startBanner.baseDays", 30, 7, 90),
                             ctx.read_setting("startBanner.alertPct", 20, 5, 200))
    # The banner's chart and warning lines, without its header and box: the report section has its own heading.
    lines, alerts = got if got else ([start_banner.BUILDING], [])
    return rows, {"lines": lines, "alerts": alerts}


def build(projects, logs, days, cwd=None):
    started = time.monotonic()
    config_dir = pathlib.Path(logs).parent.parent
    try:
        start_rows, start_block = start_context(config_dir, cwd or os.getcwd())
    except Exception as err:  # noqa: BLE001 - the charts are 1 section; the rest of the report still runs
        print(f"economy-report: start context: {err!r}", file=sys.stderr)
        start_rows, start_block = [], {"lines": [], "alerts": []}
    # The keepalive log lives beside the economy logs, under <claude dir>/claude-deck/.
    keepalive_ids = {pathlib.Path(p).stem for p in keepalive_report.log_paths_of(str(config_dir))}
    per_day, sessions, unpriced, context = transcripts(projects, days, keepalive_ids)
    scan, keepalive_loaded = context.pop("scan"), context.pop("keepalive_loaded")
    files = context["files"]
    pairs = [ratio for f in files for ratio in f["ratios"]]
    ratio = statistics.median(pairs) if len(pairs) >= RATIO_MIN_PAIRS else RATIO_FALLBACK
    events, capped = read_logs(logs, days)
    # The current keepalive row needs the live main-cache TTL: the same source the feature rows read.
    ttl = feature_report.state(feature_report.REGISTRY["claude.cacheTtl"],
                               feature_report.load_json(config_dir / "claude-deck/config.json"),
                               feature_report.load_json(config_dir / "settings.json"))
    keepalive = keepalive_report.keepalive_section(projects, str(config_dir), days, keepalive_loaded, cache_ttl=ttl)
    context.update(engine=engine, ratio=ratio, events=events, config_dir=config_dir, days=days, keepalive=keepalive,
                   start_rows=start_rows, start_context=start_block)
    feature_rows = feature_report.build(context)
    unplaced = sum(e["feature"] in ("hookHint", "modelNotes")
                   and e.get("holdout") is not True and feature_report.place(context, e)[0] is None for e in events)
    session_rows = []
    for s in sorted(sessions.values(), key=lambda one: (one["start"] is None, one["start"] or 0, one["session"])):
        s = dict(s)
        top = s.pop("models").most_common(1)
        s["model"] = top[0][0] if top else None
        for key in ("start", "end"):
            s[key] = s[key].isoformat() if s[key] else None
        session_rows.append(finish(s))
    day_rows = [finish(dict(row, day=day)) for day, row in sorted(per_day.items())]
    checks = economy_scan.report(scan.finish())
    priced = [row["cost"] for row in day_rows if row["cost"] is not None]
    tokens = sum(row[key] for row in day_rows for key in ("input", "output", "cache_read", "cache_write"))
    cost = f"${sum(priced):,.2f} API list price" if priced else "API list price unknown"
    if unpriced:
        cost += f" (not priced, outside the price table: {', '.join(sorted(unpriced))})"
    reconciliation = context["reconciliation"]
    fidelity, outside, priced_files, fast_unpriced = {}, 0, 0, 0
    models = set()
    for kind in ("main", "subagent"):
        scores = [engine.fidelity(f["calls"]) for f in files if f["kind"] == kind]
        n, matches = sum(s["calls"] for s in scores), sum(s["matches"] for s in scores)
        fidelity[kind] = {"files": len(scores), "calls": n, "matches": matches, "share": matches / n if n else None}
    for f in files:
        actual, replayed = engine.actual_cost(f["calls"]), engine.replay(f["calls"])
        if actual is not None and replayed is not None:
            priced_files += 1
            outside += bool(actual and abs(actual - replayed) / actual > 0.02)
        for call in f["calls"]:
            model = call["model"]
            models.add(model)
            row = prices.price_row(model)
            fast_unpriced += call["speed"] == "fast" and (row is None or row[0] not in prices.FAST_MODELS)
    # The overhead/served-model rows stay out as before; a shared group result (one result for
    # several keys) counts once: each row keeps its numbers, the totals do not sum it twice.
    counted = [r for r in feature_rows
               if r["key"] not in ("tool:deck-overhead", "tool:served-model") and not r.get("shared_result")]
    totals = {method: sum(r["usd_saved"] or 0 for r in counted if r["method"] == method) for method in ("measured", "estimated")}
    savings_tokens = {method: sum(r["tokens_saved"] or 0 for r in counted if r["method"] == method) for method in ("measured", "estimated")}
    # The checks, the to-do list and the accuracy figures are report sections drawn from the data (report-text.ts).
    summary = [f"{days} days: {cost}, {tokens:,} tokens, {len(session_rows)} sessions",
               (f"Saving at API list price: measured ${totals['measured']:.2f}, {savings_tokens['measured']:,.0f} tokens; "
                f"estimated ${totals['estimated']:.2f}, {savings_tokens['estimated']:,.0f} tokens")]
    if (reconciliation["gap_pct"] or 0) > GAP_WARN_PCT:
        side = "below" if reconciliation["report_cost"] < reconciliation["claude_cost"] else "above"
        summary.append(f"Warning: this report's cost is {reconciliation['gap_pct']:.1f}% {side} Claude Code's own for the same sessions "
                       f"(over {GAP_WARN_PCT}%): a price can be wrong, or calls not counted; see Report accuracy")
    return {"summary": summary, "data": {
        "elapsed_s": round(time.monotonic() - started, 1),
        "days": days, "generated": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
        "tz": str(datetime.datetime.now().astimezone().tzinfo), "usd_basis": "API list price",
        "prices": {model: list(prices.price_row(model)[1:]) for model in sorted(models) if prices.price_row(model)},
        "per_day": day_rows, "sessions": session_rows, "features": feature_rows, "success_checks": checks,
        "chars_per_token": ratio, "ratio_pairs": len(pairs), "reconciliation": reconciliation,
        "replay_fidelity": fidelity, "actual_replay": {"priced_files": priced_files, "outside_2pct": outside},
        "logs_at_cap": capped, "unplaced_lines": unplaced, "fast_unpriced": fast_unpriced, "savings": totals,
        "tokens_total": tokens, "savings_tokens": savings_tokens, "start_context": start_block,
        "cache_rebuilds": engine.cache_rebuilds(files),
        **({"keepalive": keepalive} if keepalive is not None else {})}}


def main(argv):
    home = os.environ.get("CLAUDE_CONFIG_DIR", os.path.expanduser("~/.claude"))
    parser = argparse.ArgumentParser(description="Read-only economy report; USD at API list price.")
    parser.add_argument("--days", type=int, default=7)
    parser.add_argument("--projects", default=os.path.join(home, "projects"))
    parser.add_argument("--logs", default=os.path.join(home, "claude-deck", "economy"))
    parser.add_argument("--cwd", default=os.getcwd(), help="the workspace of the start-context chart")
    args = parser.parse_args(argv)
    if args.days <= 0:
        parser.error("--days must be positive")
    try:
        text = json.dumps(build(args.projects, args.logs, args.days, args.cwd))
    except Exception as err:  # noqa: BLE001 - CLI boundary: reason on stderr and exit 1
        print(f"economy-report: {type(err).__name__}: {err}", file=sys.stderr)
        return 1
    print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
