# Holdout section: held-out vs treated per-event cost, bootstrap interval and verdict. No writes or network calls.
# Version: 7
# Last Changed: 2026-12-14 UTC
import importlib.util
import pathlib
import random

_spec = importlib.util.spec_from_file_location("econ_features_holdout", pathlib.Path(__file__).with_name("features.py"))
features = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(features)

# The features with a `<feature>Holdout` row beside them in settings/list.json.
HOLDOUT_KEYS = {key[:-len("Holdout")] for key in features.SETTINGS if key.endswith("Holdout")}
MIN_HELD = 30  # Fewer held-out events give an interval too wide to act on.
RESAMPLES = 2000


def event_cost(context, event, next_call=False):
    """USD of the event's result chars, plus its follow-up result's, each carried to the segment end;
    with `next_call`, the result's alone, read by the next call only (no long tail, no re-run)."""
    file, i, result = features.event_result(context, event)
    if result is None:
        return None
    cost = features.changed_cost(context, file, i, result["chars"] / context["ratio"], stop=i + 1 if next_call else None)
    if cost is None or next_call:
        return cost
    tool = features.recovery_tool(file, i, result)
    follow = features.follow_up(file, tool) if tool is not None else None
    # A follow-up result with no later call is read by nothing: it costs 0.
    if follow is not None and follow["index"] < len(file["calls"]):
        extra = features.changed_cost(context, file, follow["index"], follow["chars"] / context["ratio"])
        if extra is None:
            return None
        cost += extra
    return cost


def mean(values):
    return sum(values) / len(values)


def interval(held, treated):
    """(mean held - mean treated, 2.5th, 97.5th percentile) by a seeded bootstrap."""
    rng = random.Random(0)
    diffs = sorted(mean(rng.choices(held, k=len(held))) - mean(rng.choices(treated, k=len(treated)))
                   for _ in range(RESAMPLES))
    return mean(held) - mean(treated), diffs[50], diffs[1949]


def verdict(n_held, mean, low, high, per_week):
    if n_held < MIN_HELD:
        return f"keep holdout: {n_held} of {MIN_HELD} held-out events", None
    if low > 0:
        return "keep: holdout done, end it", None
    if high < 0:
        return "disable: holdout shows a loss", None
    if mean == 0 or per_week <= 0:
        return "keep holdout: no effect yet", None
    # shortcut: normal approximation, replace with a power calculation if the estimate misleads
    needed = n_held * ((high - low) / 2 / abs(mean)) ** 2
    # A lopsided interval can need fewer events than held already: no negative wait.
    weeks = max((needed - n_held) / per_week, 0)
    return f"keep holdout: about {weeks:.0f} weeks", weeks


def compare(held, treated):
    """(held - treated) per event, its 95% interval and the treated arm's % cost change; all None without both arms."""
    if not (held and treated):
        return {"effect_usd": None, "low": None, "high": None, "pct_cost_change": None}
    effect, low, high = interval(held, treated)
    pct = (mean(treated) - mean(held)) / mean(held) * 100 if mean(held) > 0 else None
    return {"effect_usd": effect, "low": low, "high": high, "pct_cost_change": pct}


def holdout(context, key):
    if key not in HOLDOUT_KEYS:
        return None
    held_events = features.events_for(context, key, held=True)
    if not held_events:
        return None
    treated_events = features.events_for(context, key)
    # Both arms are matched and priced by one rule: event_result() and event_cost().
    costs, nexts = {}, {}  # group -> [(event, USD)] and [USD], priced events only
    for group, events in (("held", held_events), ("treated", treated_events)):
        costs[group] = [(e, c) for e in events for c in [event_cost(context, e)] if c is not None]
        nexts[group] = [c for e in events for c in [event_cost(context, e, next_call=True)] if c is not None]
    held, treated = [c for _, c in costs["held"]], [c for _, c in costs["treated"]]
    segment, following = compare(held, treated), compare(nexts["held"], nexts["treated"])
    # The next call's cost has no segment tail to drown the effect: it decides once both arms have enough priced.
    basis = "next call" if min(len(nexts["held"]), len(nexts["treated"])) >= MIN_HELD else "segment"
    judged, n_held = (following, len(nexts["held"])) if basis == "next call" else (segment, len(held))
    times = [e["time"] for e in held_events + treated_events]
    weeks_spanned = max(max(times) - min(times), 86400) / (7 * 86400)
    per_week = n_held / weeks_spanned  # the priced events, the same set the weeks estimate scales
    if judged["effect_usd"] is not None:
        text, weeks = verdict(n_held, judged["effect_usd"], judged["low"], judged["high"], per_week)
    else:
        weeks = None
        text = f"keep holdout: {len(held)} held-out and {len(treated)} treated events priced"
    out = {"treated": len(treated), "held": len(held), "treated_events": len(treated_events), "held_events": len(held_events),
           **segment, "next": following, "basis": basis, "verdict": text, "weeks": weeks}
    return out


def effect_text(one):
    pct = f", {one['pct_cost_change']:+.1f}% cost" if one["pct_cost_change"] is not None else ""
    effect, low, high, word = one["effect_usd"], one["low"], one["high"], "saving"
    if effect < 0:
        effect, low, high, word = -effect, -high, -low, "loss"
    return f"{word} ${effect:.5f}/event (95% ${low:.5f} to ${high:.5f}){pct}"


def note(result):
    if result["effect_usd"] is None:
        return "holdout: " + result["verdict"]
    priced = (f" (priced {result['held']} of {result['held_events']} held-out, {result['treated']} of {result['treated_events']} treated)"
              if "held_events" in result else "")
    following = result.get("next")
    tail = f"; next call only: {effect_text(following)}" if following and following["effect_usd"] is not None else ""
    return f"holdout: {result['held']} held-out vs {result['treated']} treated{priced}, {effect_text(result)}{tail}; {result['verdict']}"
