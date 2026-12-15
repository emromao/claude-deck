# One per-file cache replay for the economy report; all prices are API list prices.
# Version: 15
# Last Changed: 2026-11-24 UTC
import datetime
import hashlib
import importlib.util
import json
import pathlib
import re

_spec = importlib.util.spec_from_file_location("econ_prices", pathlib.Path(__file__).resolve().parents[1] / "model-econ" / "prices.py")
prices = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(prices)
_spec = importlib.util.spec_from_file_location("_transcripts", pathlib.Path(__file__).resolve().parents[1] / "skills" / "claude-audit" / "_transcripts.py")
_transcripts = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_transcripts)
read_rows = _transcripts.iter_rows
TTL_SECONDS = {"5m": 300, "1h": 3600}
# The saved file a trim's note names (output-diet-<id>.txt, or Claude Code's own persisted file); the scan uses it too.
SAVED_FILE = re.compile(r"tool-results/([^\s'\"\]]+?\.(?:txt|json))")
# A bare <persisted-output> preview (no deck trim) names its saved file on this line; group 1 is the file
# name, as for a trim marker, so recovery() matches both groups alike.
SAVED_PATH = re.compile(r"Full output saved to: \S*" + SAVED_FILE.pattern)


def rerun_key(inp):
    # A call's input as a re-run repeats it: the description may change.
    return {k: v for k, v in inp.items() if k != "description"}


def stamp(text):
    value = _transcripts.ts_parse(text)
    if value is None:
        return None
    try:
        return (value if value.tzinfo else value.replace(tzinfo=datetime.timezone.utc)).timestamp()
    except ValueError:
        return None


def text_of(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(b.get("text", "") for b in content if isinstance(b, dict) and isinstance(b.get("text"), str))
    return ""


def call_ttl(usage, previous):
    """The cache TTL a call wrote with; a call with no cache write keeps the previous call's."""
    if not usage.get("cache_creation_input_tokens") and previous:
        return previous
    split = usage.get("cache_creation") or {}
    return "1h" if isinstance(split, dict) and split.get("ephemeral_1h_input_tokens", 0) > 0 else "5m"


def calls_from_rows(rows, since=float("-inf")):
    """Keep numeric usage and tool metadata, never prompt/result text in report data."""
    calls, boundaries, ratios, results = [], [], [], []
    seen, tool_ids = set(), set()
    segment, between, clean = 0, [], True
    tools, requests, types = {}, {}, {}
    style = None  # the output style the session ran: the last output_style attachment
    last = None  # (time, ttl) of the newest call, also one before `since`: the pause before a boundary tells an idle compaction
    for row in rows:
        ts = stamp(row.get("timestamp"))
        message = row.get("message")
        message = message if isinstance(message, dict) else {}
        if ts is not None and ts < since:
            if row.get("type") == "assistant" and isinstance(message.get("usage"), dict):
                last = (ts, call_ttl(message["usage"], last[1] if last else None))
            continue
        content = message.get("content")
        blocks = content if isinstance(content, list) else []
        if row.get("subtype") == "compact_boundary":
            segment += 1
            meta = row.get("compactMetadata")
            meta = meta if isinstance(meta, dict) else {}
            idle_s = ts - last[0] if last and ts is not None and last[0] is not None else None
            boundaries.append({"index": len(calls), "pre": meta.get("preTokens"), "trigger": meta.get("trigger", "unknown"),
                               "idle_s": idle_s, "ttl": last[1] if last else None})
            clean = False
        if row.get("isCompactSummary") and boundaries and "summary_chars" not in boundaries[-1]:
            boundaries[-1]["summary_chars"] = len(text_of(content))  # the summary call's output, by its text
        if row.get("type") == "assistant":
            usage, mid = message.get("usage"), message.get("id")
            if (isinstance(usage, dict) and mid and mid not in seen
                    and prices.prompt_tokens(usage) + (usage.get("output_tokens") or 0) > 0):
                seen.add(mid)
                prompt = prices.prompt_tokens(usage)
                if calls and clean and len(between) == 1 and between[0] >= 2000:
                    previous = calls[-1]
                    delta = prompt - previous["prompt"] - previous["output"]
                    if delta > 0:
                        ratios.append(between[0] / delta)
                ttl = call_ttl(usage, calls[-1]["ttl"] if calls else last[1] if last else None)
                last = (ts, ttl)
                calls.append({"id": mid, "time": ts, "model": message.get("model") or "", "speed": usage.get("speed"),
                              "prompt": prompt, "output": usage.get("output_tokens") or 0, "usage": usage,
                              "ttl": ttl, "segment": segment, "session": row.get("sessionId"),
                              "requested": row.get("requestedModel"), "tools": []})
                between, clean = [], True
            for block in blocks:
                if not isinstance(block, dict) or block.get("type") != "tool_use" or not block.get("id") or not block.get("name"):
                    continue
                if block["id"] in tool_ids:
                    continue
                tool_ids.add(block["id"])
                inp = block.get("input")
                inp = inp if isinstance(inp, dict) else {}
                tool = {"id": block["id"], "name": block["name"],
                        "input": {k: inp[k] for k in ("file_path", "offset", "limit", "command", "model", "subagent_type") if k in inp},
                        # A digest, not the text: two calls with any other argument apart are no re-run.
                        "call": hashlib.sha256(json.dumps(rerun_key(inp), sort_keys=True, default=str).encode()).hexdigest(),
                        "index": max(0, len(calls) - 1)}
                tools[block["id"]] = tool
                if calls:
                    calls[-1]["tools"].append(tool)
        elif row.get("type") == "user":
            response = row.get("toolUseResult")
            if isinstance(response, dict) and isinstance(response.get("agentId"), str):
                for block in blocks:
                    tool = tools.get(block.get("tool_use_id")) if isinstance(block, dict) else None
                    if tool and tool["name"] == "Agent" and isinstance(tool["input"].get("model"), str):
                        requests[response["agentId"]] = tool["input"]["model"]
                    if tool and tool["name"] == "Agent" and isinstance(tool["input"].get("subagent_type"), str):
                        types[response["agentId"]] = tool["input"]["subagent_type"]
            if not blocks:
                clean = False
            for block in blocks:
                if not isinstance(block, dict) or block.get("type") != "tool_result":
                    clean = False
                    continue
                raw = block.get("content")
                text = text_of(raw)
                between.append(len(text))
                if "<system-reminder>" in text:
                    clean = False
                if isinstance(raw, list) and any(not isinstance(b, dict) or b.get("type") != "text" for b in raw):
                    clean = False
                if row.get("isMeta"):
                    clean = False
                marker = text.split("\n", 1)[0] if text.startswith("[output-diet:") else ""
                saved = SAVED_PATH.search(text) if text.startswith("<persisted-output>") else SAVED_FILE.search(marker)
                results.append({"index": len(calls), "chars": len(text), "tool": tools.get(block.get("tool_use_id")),
                                "error": bool(block.get("is_error")), "marker_chars": len(marker),
                                "saved": saved.group(1) if saved else None})
        elif row.get("type") in ("attachment", "system"):
            attachment = row.get("attachment")
            if isinstance(attachment, dict) and attachment.get("type") == "output_style" and isinstance(attachment.get("style"), str):
                style = attachment["style"]
            clean = False
    return {"calls": calls, "boundaries": boundaries, "ratios": ratios, "results": results, "requests": requests,
            "types": types, "style": style}


def replay(calls, ttl=None, delta=None, omit=(), model=None):
    """Anchor on observed cache breakpoints; change only the affected prefix."""
    total, previous, previous_change = 0.0, None, 0
    for i, call in enumerate(calls):
        if i in omit:
            continue
        usage = call["usage"]
        plain = usage.get("input_tokens") or 0
        read = usage.get("cache_read_input_tokens") or 0
        split = usage.get("cache_creation")
        if isinstance(split, dict):
            w5, w1 = split.get("ephemeral_5m_input_tokens") or 0, split.get("ephemeral_1h_input_tokens") or 0
        else:
            w5, w1 = usage.get("cache_creation_input_tokens") or 0, 0
        chosen = ttl or call["ttl"]
        same_segment = previous is not None and previous["segment"] == call["segment"] and previous["model"] == call["model"]
        gap = call["time"] - previous["time"] if same_segment and call["time"] is not None and previous["time"] is not None else float("inf")
        if ttl is not None and ttl != call["ttl"]:
            if TTL_SECONDS["5m"] <= gap < TTL_SECONDS["1h"]:
                if ttl == "5m":
                    w5, w1, read = w5 + w1 + read, 0, 0
                elif previous is not None:
                    prefix = min(w5 + w1 + read, previous["prompt"])
                    w5, w1, read = 0, w5 + w1 + read - prefix, prefix
            else:
                w5, w1 = (w5 + w1, 0) if ttl == "5m" else (0, w5 + w1)
        change = delta(i) if delta else 0
        cached = previous_change if same_segment and read > 0 else 0
        read = max(0, read + cached)
        # New content is written once; only the inherited delta can be a cache hit.
        if not (usage.get("cache_read_input_tokens") or usage.get("cache_creation_input_tokens")):
            plain = max(0, plain + change)
        elif chosen == "1h":
            w1 = max(0, w1 + change - cached)
        else:
            w5 = max(0, w5 + change - cached)
        previous_change = change
        changed_usage = {"input_tokens": plain, "output_tokens": call["output"], "cache_read_input_tokens": read,
                         "cache_creation_input_tokens": w5 + w1, "speed": call["speed"],
                         "cache_creation": {"ephemeral_5m_input_tokens": w5, "ephemeral_1h_input_tokens": w1}}
        cost = prices.usage_cost(changed_usage, model or call["model"])
        if cost is None:
            return None
        total += cost
        previous = call
    return total


def fidelity(calls):
    """Gap prediction vs observed cache hits; not a fitted cost-error score."""
    matches, previous = 0, None
    for call in calls:
        gap = call["time"] - previous["time"] if previous and call["time"] is not None and previous["time"] is not None else float("inf")
        predicted = bool(previous and call["segment"] == previous["segment"] and call["model"] == previous["model"] and 0 <= gap < TTL_SECONDS[call["ttl"]])
        matches += predicted == bool(call["usage"].get("cache_read_input_tokens"))
        previous = call
    return {"calls": len(calls), "matches": matches, "share": matches / len(calls) if calls else None}


def actual_cost(calls):
    costs = [prices.usage_cost(c["usage"], c["model"]) for c in calls]
    return sum(costs) if all(c is not None for c in costs) else None


REBUILD_CAUSES = ("compaction", "expired", "model switch", "other")


def cache_rebuilds(files):
    """The cache misses of the main files by cause, first match wins: n, the tokens the miss call
    wrote or sent uncached, their USD as billed and as cache reads; main_usd is all main calls' cost.
    A call counts once across files: a resume copies the old rows into its new file."""
    causes = {cause: {"n": 0, "tokens": 0, "usd": 0.0, "usd_warm": 0.0} for cause in REBUILD_CAUSES}
    main_usd, seen = 0.0, set()
    for f in files:
        if f["kind"] != "main":
            continue
        previous = None
        for call in f["calls"]:
            usage, new = call["usage"], call["id"] not in seen
            seen.add(call["id"])
            rate = prices.rates(usage, call["model"])  # the price tier of the whole prompt, not of the tokens rewritten
            if new and rate is not None:
                main_usd += prices.usage_cost(usage, call["model"])
            if not call["prompt"]:
                continue  # a call with no prompt is no rebuild and no previous call to compare with
            if new and previous is not None and _transcripts.cache_missed(previous["prompt"], usage):
                gap = call["time"] - previous["time"] if call["time"] is not None and previous["time"] is not None else 0
                cause = ("compaction" if call["segment"] != previous["segment"]
                         else "expired" if gap > TTL_SECONDS[previous["ttl"]]
                         else "model switch" if call["model"] != previous["model"] else "other")
                split = usage.get("cache_creation")
                w5, w1 = ((split.get("ephemeral_5m_input_tokens") or 0, split.get("ephemeral_1h_input_tokens") or 0)
                          if isinstance(split, dict) else (usage.get("cache_creation_input_tokens") or 0, 0))
                fresh = usage.get("input_tokens") or 0
                one = causes[cause]
                one["n"] += 1
                one["tokens"] += fresh + w5 + w1
                if rate is not None:
                    one["usd"] += (fresh * rate[0] + w5 * rate[2] + w1 * rate[3]) / 1e6
                    one["usd_warm"] += (fresh + w5 + w1) * rate[4] / 1e6
            previous = call
    return {"causes": causes, "main_usd": main_usd}


def requested_model(requested, calls):
    """Full id of the model a dispatch asked for: short names to full ids, else the first
    Claude model in calls; Claude Code prices a routed call at the requested model."""
    if requested in prices.ALIASES:
        return prices.ALIASES[requested]
    return requested or next((c["model"] for c in calls if c["model"].startswith("claude-")), None)

# Keepalive modes: every keepalive mode priced over one session's responses for the
# report's mode ranking. Port of the design evidence's replay (A/B/B0 and n4's
# per-profile variants). Pure: responses in, per-mode counters out; no I/O.
TTL_5M_MIN = 5.0      # minutes
TTL_1H_MIN = 60.0     # minutes
PING_AT_1H = TTL_1H_MIN - 1.0  # minutes: the runtime pings 60 s before expiry (keepalive-rules.ts nextPingAt)
PING_EVERY = 4.5  # minutes between pings
PING_OUT = 300    # output tokens per ping
COMP_OUT = 10_000  # output tokens of one compaction summary; also the context the cold return rewrites after it

PROFILES = ("short", "balanced", "aggressive", "max")
# Mirror deck/hooks/keepalive-row.ts PROFILE_VALUES (minutes for 5m, ping counts for 1h).
PROFILE_MINUTES_5M = {
    "short": {"waiting": 45.0, "delivered": 20.0, "mid": 30.0},
    "balanced": {"waiting": 60.0, "delivered": 25.0, "mid": 45.0},
    "aggressive": {"waiting": 60.0, "delivered": 25.0, "mid": 60.0},
    "max": {"waiting": 60.0, "delivered": 60.0, "mid": 60.0},
    "n4": {"waiting": 60.0, "delivered": 25.0, "mid": 0.0},
}
PROFILE_PINGS_1H = {
    "short": {"waiting": 1, "delivered": 0, "mid": 0},
    "balanced": {"waiting": 1, "delivered": 0, "mid": 1},
    "aggressive": {"waiting": 2, "delivered": 0, "mid": 1},
    "max": {"waiting": 2, "delivered": 1, "mid": 2},
}
KEEPALIVE_MODES = (("A", "B0") + tuple(m for p in (*PROFILES, "B") for m in (p, p + "+compact"))
         + ("n4",) + tuple("1h:" + p for p in PROFILES))


def _keepalive_prefix(prev: "dict | None", r: dict) -> "tuple[float, float | None, float]":
    """Shared prefix S (tokens reusable from the previous response), the gap g in
    minutes, and the previous context Tp. A real miss (cr < 0.5 x Tp, e.g. a
    compaction) keeps the cache read when the context shrank, else the prefix
    that could have been reused."""
    if prev is None:
        return r["cr"], None, 0
    tp = prev["T"]
    g = (r["ts"] - prev["ts"]).total_seconds() / 60.0
    if tp > 0 and r["cr"] < 0.5 * tp:
        s = r["cr"] if r["T"] < 0.5 * tp else min(tp, r["T"])
    else:
        s = r["cr"]
    return s, g, tp


def keepalive_mode(resps: list, mode: str, custom_windows: "dict | None" = None) -> dict:
    """Counters of one mode. A: 1h TTL, no pings. B0: 5m, no pings. B: 5m plus
    pings paid from a savings ledger. n4: balanced+compact with no pings in
    IN gaps. Profiles: 5m plus pings every 4.5 min inside the profile's window;
    +compact compacts at the stop point when pings ran and the return is cold.
    The pause after the last response is priced too, by the last response's state."""
    name = mode[:-8] if mode.endswith("+compact") else mode
    compact = name != mode or name == "n4"
    windows = custom_windows if name == "custom" else PROFILE_MINUTES_5M.get(name, PROFILE_MINUTES_5M["balanced"])
    usd = 0.0
    n = {"pings": 0, "cold": 0, "compactions": 0}
    ledger = 0.0
    prev = None
    for r in resps:
        _, inp_p, out_p, w5, w1, rd = r["row"]
        t = r["T"]
        s, g, tp = _keepalive_prefix(prev, r)
        usd += (r["inp"] * inp_p + r["out"] * out_p) / 1e6
        warm_cost = (s * rd + (t - s) * w5) / 1e6
        cost, ping, comp = warm_cost, 0.0, 0.0
        if mode == "A":
            cost = (s * rd + (t - s) * w1) / 1e6 if (g is None or g <= TTL_1H_MIN) else t * w1 / 1e6
        elif name.startswith("1h:"):
            cost = (s * rd + (t - s) * w1) / 1e6
            if g is not None:
                state = "mid" if r.get("kind") == "IN" else prev.get("state", "delivered")
                k = 0
                while PING_AT_1H * (k + 1) < g and k < (custom_windows if name == "1h:custom" else PROFILE_PINGS_1H[name[3:]])[state]:
                    k += 1
                ping = k * (tp * prev["row"][5] + PING_OUT * prev["row"][2]) / 1e6
                n["pings"] += k
                if g > TTL_1H_MIN + PING_AT_1H * k:
                    cost = t * w1 / 1e6
                    n["cold"] += 1
        elif g is None or g <= TTL_5M_MIN:
            cost = warm_cost
        elif mode == "B0":
            cost = t * w5 / 1e6
            n["cold"] += 1
        else:
            cpi = (tp * prev["row"][5] + PING_OUT * prev["row"][2]) / 1e6
            # a gap inside a running turn is a mid-task pause; state is set only on final responses
            state = "mid" if r.get("kind") == "IN" else prev.get("state", "delivered")
            window = windows[state]
            k = 0
            while PING_EVERY * (k + 1) < min(g, window) and (name != "B" or ledger >= cpi):
                if name == "B":
                    ledger -= cpi
                k += 1
            ping = k * cpi
            n["pings"] += k
            if g <= TTL_5M_MIN + PING_EVERY * k:
                cost = warm_cost
            else:
                n["cold"] += 1
                if compact and k >= 1:
                    tail = max(t - tp, 0)
                    comp = (tp * prev["row"][5] + COMP_OUT * prev["row"][2]) / 1e6
                    cost = (COMP_OUT + tail) * w5 / 1e6
                    n["compactions"] += 1
                else:
                    cost = t * w5 / 1e6
        if name == "B":
            # the ledger gains each response's 1h-vs-5m saving, ping excluded (replay.py)
            a = (s * rd + (t - s) * w1) / 1e6 if (g is None or g <= TTL_1H_MIN) else t * w1 / 1e6
            ledger += a - cost - comp
        usd += cost + ping + comp
        prev = r
    # The pause after the last response has no return: a profile pings through its whole window there,
    # and +compact compacts at the stop. An upper bound: a closed session sends no ping.
    if prev is not None and mode not in ("A", "B0"):
        cpi = (prev["T"] * prev["row"][5] + PING_OUT * prev["row"][2]) / 1e6
        state = prev.get("state", "delivered")
        if name.startswith("1h:"):
            k = (custom_windows if name == "1h:custom" else PROFILE_PINGS_1H[name[3:]])[state]
        else:
            k = 0
            while PING_EVERY * (k + 1) < windows[state] and (name != "B" or ledger >= cpi):
                if name == "B":
                    ledger -= cpi
                k += 1
        n["pings"] += k
        usd += k * cpi
        if compact and k >= 1:
            usd += (prev["T"] * prev["row"][5] + COMP_OUT * prev["row"][2]) / 1e6
            n["compactions"] += 1
    return {"usd": usd, "pings": n["pings"], "cold": n["cold"], "compactions": n["compactions"]}


def keepalive_modes(resps: list, custom_windows: "dict | None" = None) -> dict:
    """Per-mode counters over a session; custom modes only with logged windows."""
    modes = KEEPALIVE_MODES
    if custom_windows is not None:
        modes = KEEPALIVE_MODES[:-len(PROFILES)] + ("custom", "custom+compact") + KEEPALIVE_MODES[-len(PROFILES):]
    return {m: keepalive_mode(resps, m, custom_windows) for m in modes}
