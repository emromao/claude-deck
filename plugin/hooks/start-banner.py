"""SessionStart banner: 2 bar charts of the start-context size, deck's version and health, and the plugin counts.

Reads caches only: the start-context rows, health.json and the counts of the previous start (start-scan.py).

Never opens a transcript; prints 1 JSON object {"systemMessage": ...} on stdout, or nothing.
"""
from __future__ import annotations

import importlib.util
import json
import os
import sys
import textwrap
import time
from datetime import datetime
from pathlib import Path


def _load(name: str):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


ch = _load("start_chart")
ctx = _load("start_context")


HEADER = "deck: start context of new sessions (tokens before your first prompt)"
BUILDING = "deck: start-context history builds in the background; it shows next session."
GAP = 5  # blank rows after the box
BLANK = "⠀"  # a blank row that Claude Code keeps; a plain empty last line can be trimmed


def parts(rows: list[dict], now: datetime, cwd: str, layout: str, recent_days: int,
          base_days: int, pct: float) -> tuple[list[str], list[str]] | None:
    """The chart lines and the warning lines; None while the cache holds no start."""
    if not any(isinstance(r.get("start"), int) for r in rows):
        return None
    ws = ctx.workspace_of(cwd)
    charts = ch.render(("all sessions (median)", ctx.buckets(rows, now)),
                       ("this workspace (%s)" % os.path.basename(ws), ctx.buckets(rows, now, ws)), layout)
    alerts = []
    for name, scope in (("all sessions", None), ("this workspace", ws)):
        hit = ctx.alert(rows, now, scope, recent_days, base_days, pct)
        if hit:
            base, recent, change = hit
            alerts.append("△ %s: start %dK → %dK (%+d%%) in %d days. /context shows what fills it."
                          % (name, base // 1000, recent // 1000, change, recent_days))
    return charts, alerts


def _age(seconds: float) -> str:
    minutes = max(0, int(seconds // 60))
    if minutes < 60:
        return "%d min ago" % minutes
    return "%dh ago" % (minutes // 60) if minutes < 1440 else "%dd ago" % (minutes // 1440)


def _json(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def deck_line(root: Path, health: Path, now_s: float) -> str:
    """deck's version and the problems of the last health run, minus the ignored ones (health-run.ts)."""
    manifest = _json(root / ".claude-plugin" / "plugin.json")
    version = manifest.get("version") if isinstance(manifest, dict) else None
    head = "deck %s" % (version if isinstance(version, str) else "?")
    result = _json(health / "health.json")
    if not isinstance(result, dict) or not isinstance(result.get("checks"), list) \
            or not isinstance(result.get("time"), (int, float)):
        return head + " · health: no run yet"
    ignored = _json(health / "ignored.json")
    ignored = ignored if isinstance(ignored, list) else []
    hidden = {(i.get("id"), i.get("fact")) for i in ignored if isinstance(i, dict)}
    # shortcut: counts the BY_ROOT checks of another release too (health-run.ts judges them per release).
    problems = [c["id"] for c in result["checks"] if isinstance(c, dict) and c.get("status") == "problem"
                and isinstance(c.get("id"), str) and (c["id"], c.get("ignoreKey") or c.get("fact")) not in hidden]
    state = ("%d problem%s (%s)" % (len(problems), "" if len(problems) == 1 else "s", ", ".join(problems))
             if problems else "ok")
    return "%s · health: %s, checked %s" % (head, state, _age(now_s - result["time"] / 1000))


def plugins_line(entry, now_s: float) -> str | None:
    """The plugin counts that the previous start in this workspace stored (start-scan.py); None without one."""
    if not isinstance(entry, dict) or not isinstance(entry.get("line"), str) \
            or not isinstance(entry.get("ts"), (int, float)):
        return None
    return "loaded: %s (previous start, %s)" % (entry["line"][:120], _age(now_s - entry["ts"]))


def info_lines(cwd: str, now_s: float) -> list[str]:
    deck_dir = ctx.claude_dir() / "claude-deck"
    lines = [deck_line(Path(__file__).resolve().parent.parent, deck_dir / "health", now_s)]
    counts = plugins_line(ctx.read_plugins().get(ctx.workspace_of(cwd)), now_s)
    return lines + ([counts] if counts else [])


RULE = object()  # a line of frame() drawn as a horizontal rule across the box


def frame(lines: list) -> list[str]:
    """A box around lines, 1 space of padding on each side; a RULE line is ├───┤."""
    w = max(len(line) for line in lines if line is not RULE) + 2
    body = ["├" + "─" * w + "┤" if line is RULE else "│ " + line.ljust(w - 1) + "│" for line in lines]
    return ["╭" + "─" * w + "╮"] + body + ["╰" + "─" * w + "╯"]


def banner(rows: list[dict], now: datetime, cwd: str, layout: str, recent_days: int,
           base_days: int, pct: float, info: list[str] | None = None) -> str:
    got = parts(rows, now, cwd, layout, recent_days, base_days, pct)
    if got is None:
        return "\n".join([BUILDING] + (info or []))
    charts, alerts = got
    # The header stays outside the box: Claude Code puts "SessionStart:startup says: " before the first line only.
    # GAP blank rows keep the next prompt apart from the box.
    # The alerts belong to the charts, so they stay above the rule; the info lines go below it.
    # The text lines wrap at the chart width, so a long line never widens the box past the charts.
    width = max(len(line) for line in charts)
    wrap = lambda lines: [part for line in lines for part in (textwrap.wrap(line, width) or [""])]
    extra = ([""] + wrap(alerts) if alerts else []) + ([RULE] + wrap(info) if info else [])
    return "\n".join([HEADER] + frame(charts + extra) + [BLANK] * GAP)


def main() -> int:
    try:
        payload = json.load(sys.stdin)
        # Non-interactive: `claude -p` runs carry CLAUDE_CODE_ENTRYPOINT=sdk-cli; an interactive start leaves it unset or "cli".
        if os.environ.get("CLAUDE_CODE_ENTRYPOINT", "").startswith("sdk"):
            return 0
        cwd = payload.get("cwd") or os.getcwd()
        layout = ctx.read_setting("startBanner.layout", "side")
        if layout not in ("side", "stacked"):
            layout = "side"
        recent = ctx.read_setting("startBanner.recentDays", 3, 1, 14)
        base = ctx.read_setting("startBanner.baseDays", 30, 7, 90)
        pct = ctx.read_setting("startBanner.alertPct", 20, 5, 200)
        print(json.dumps({"systemMessage": banner(ctx.read_rows(), datetime.now(), cwd, layout,
                                                  recent, base, pct, info_lines(cwd, time.time()))}))
    except Exception as err:  # noqa: BLE001 - never fail the hook; stderr stays out of the context
        print(f"start-banner: {err!r}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
