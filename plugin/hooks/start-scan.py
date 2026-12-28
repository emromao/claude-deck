#!/usr/bin/env python3
"""SessionStart hook (startup, clear; async): adds the start size of each new session to the cache.

Reads the top-level <claude dir>/projects/*/*.jsonl transcripts (subagent files sit deeper) whose
session is not in the cache yet, up to the first assistant usage of each, and appends 1 row per
session (start_context.py holds the row shape). A session with no usage yet stays out of the cache,
so the next run retries it; after 1 day without usage it gets a final "no-usage" row.
First it stores the plugin counts of the workspace for the next start's banner (plugin_counts),
unless the stored ones are still good (counts_fresh).

A resumed session appends to its own file, so its first usage is still the original start and the
sid skip counts it once. Takes the scan lock without waiting: a second scanner exits at once.
Stops between files after limit_s and saves what it found; the next run goes on.

Prints nothing on stdout, ever: an async hook's output reaches Claude. Any error exits 0.
Runs only while the deck panel's hooks switch is On (when-on.sh). Standard library only.
"""
from __future__ import annotations

import fcntl
import functools
import importlib.util
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

_spec = importlib.util.spec_from_file_location("start_context", Path(__file__).with_name("start_context.py"))
sc = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(sc)

SMALL = 5000  # a start under this is a broken transcript
PENDING_S = 86400  # a file without usage this young may still get one
CHECKPOINT = 200  # rows per cache write during a long first scan
COUNT_TIMEOUT_S = 60  # the headless /reload-plugins takes about 4 s
COUNT_FRESH_S = 12 * 3600  # seconds: younger stored counts are not made again

_workspace = functools.lru_cache(maxsize=None)(sc.workspace_of)  # 1 git call per cwd in 1 run


def _prompt_text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(p["text"] for p in content if isinstance(p, dict) and isinstance(p.get("text"), str))
    return ""


def start_size(path: Path) -> dict | None:
    """The cache row of 1 transcript, or None while it is pending (no usage yet, file under 1 day old)."""
    cwd = first_ts = prompt_ts = None
    prompt = ""
    sdk = compact = False
    found = None
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            try:
                e = json.loads(line)
            except ValueError:
                continue
            if not isinstance(e, dict):
                continue
            cwd = cwd or e.get("cwd")
            first_ts = first_ts or e.get("timestamp")
            sdk = sdk or str(e.get("entrypoint") or "").startswith("sdk")
            msg = e.get("message") if isinstance(e.get("message"), dict) else {}
            if e.get("isCompactSummary"):
                compact = True
            elif e.get("type") == "user" and not e.get("isMeta") and prompt_ts is None:
                prompt_ts = e.get("timestamp") or ""
                prompt = _prompt_text(msg.get("content"))
            if e.get("type") == "assistant" and isinstance(msg.get("usage"), dict):
                found = msg["usage"]
                break
    why = "sdk" if sdk else "compact" if compact else None
    start = None
    if why is None and found is None:
        if time.time() - path.stat().st_mtime < PENDING_S:
            return None
        why = "no-usage"
    elif why is None:
        total = sum(int(found.get(k) or 0) for k in
                    ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"))
        start = total - len(prompt) // 4
        if start < SMALL:
            why, start = "small", None
    ts = prompt_ts or first_ts or datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).strftime(
        "%Y-%m-%dT%H:%M:%SZ")
    return {"sid": path.stem, "ts": ts, "ws": _workspace(cwd) if isinstance(cwd, str) and cwd else "",
            "start": start, "why": why}


def scan(projects: Path, now: float, limit_s: float = 120) -> int:
    """Add a row per new finished session; returns the rows added (0 when another scanner holds the lock)."""
    lock = sc.lock_path()
    lock.parent.mkdir(parents=True, exist_ok=True)
    with open(lock, "a") as held:
        try:
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 0  # another scanner runs; the kernel drops its lock if it dies
        known = {r.get("sid") for r in sc.read_rows()}
        rows: list[dict] = []
        added = 0
        tried = False
        for path in sorted(projects.glob("*/*.jsonl")):
            if path.stem in known:
                continue
            if tried and time.time() - now >= limit_s:
                break
            tried = True
            try:
                row = start_size(path)
            except Exception as err:  # noqa: BLE001 - a gone or malformed transcript is skipped, the scan goes on
                print(f"start-scan: {path.name}: {err!r}", file=sys.stderr)
                continue
            if row:
                rows.append(row)
            if len(rows) >= CHECKPOINT:  # Claude Code can kill the hook early: keep the work done so far
                sc.append_rows(rows)
                added, rows = added + len(rows), []
        if rows:
            sc.append_rows(rows)
        return added + len(rows)


def mcp_part(servers) -> str | None:
    """'10 MCP servers', with each status other than connected: '10 MCP servers (1 failed: gitea)'; None for no list."""
    if not isinstance(servers, list):
        return None
    by_status: dict[str, list[str]] = {}
    for one in servers:
        if isinstance(one, dict) and isinstance(one.get("name"), str):
            by_status.setdefault(str(one.get("status") or "unknown"), []).append(one["name"])
    total = sum(len(names) for names in by_status.values())
    part = "%d MCP server%s" % (total, "" if total == 1 else "s")
    bad = ["%d %s: %s" % (len(names), status, ", ".join(names))
           for status, names in sorted(by_status.items()) if status != "connected"]
    return part + (" (%s)" % "; ".join(bad) if bad else "")


def plugin_counts(cwd: str) -> str | None:
    """The plugin counts of a headless `/reload-plugins` in cwd ("6 plugins · 46 skills · ..."), or None.

    0 tokens: Claude Code runs the local command and calls no model. The child gets DECK_PLUGIN_COUNT=1,
    so when-on.sh starts no deck hook in it (else this hook would start itself again), and an sdk entrypoint.
    It also gets CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1: an sdk start fetches feature flags with
    other values and writes them to the shared cache in ~/.claude.json, and the next interactive start
    reads them, so a built-in mod gated on a flag (the easel charts) goes missing in that session.
    A headless reload leaves out the MCP count, so the MCP part comes from the stream's init message
    (every MCP server, user and plugin, with its status), before the LSP part.
    """
    env = dict(os.environ, DECK_PLUGIN_COUNT="1", CLAUDE_CODE_ENTRYPOINT="sdk-cli",
               CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1")
    out = subprocess.run(["claude", "-p", "/reload-plugins", "--no-session-persistence",
                          "--output-format", "stream-json", "--verbose"],
                         cwd=cwd, env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True,
                         timeout=COUNT_TIMEOUT_S, check=False)
    result = mcp = None
    for line in out.stdout.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if not isinstance(event, dict):
            continue
        if event.get("type") == "system" and event.get("subtype") == "init":
            mcp = mcp_part(event.get("mcp_servers"))
        elif event.get("type") == "result" and isinstance(event.get("result"), str):
            result = event["result"]
    if not (result and result.startswith("Reloaded: ")):
        return None
    parts = result[len("Reloaded: "):].split("\n")[0].split(" · ")
    if mcp:
        at = len(parts) - 1 if parts[-1].endswith("LSP servers") or parts[-1].endswith("LSP server") else len(parts)
        parts.insert(at, mcp)
    return " · ".join(parts)


def counts_fresh(ws: str, now: float) -> bool:
    """True when the stored counts of `ws` are under COUNT_FRESH_S old and no plugin setting changed since."""
    entry = sc.read_plugins().get(ws)
    ts = entry.get("ts") if isinstance(entry, dict) else None
    if not isinstance(ts, (int, float)) or not 0 <= now - ts < COUNT_FRESH_S:
        return False
    for path in (sc.claude_dir() / "settings.json", sc.claude_dir() / "plugins" / "installed_plugins.json"):
        try:
            if path.stat().st_mtime > ts:
                return False
        except FileNotFoundError:
            continue
    return True


def main() -> int:
    try:
        payload = json.loads(sys.stdin.read() or "{}")
        if os.environ.get("CLAUDE_CODE_ENTRYPOINT", "").startswith("sdk"):
            return 0  # a claude -p run exits fast and would cut the scan short
        cwd = payload.get("cwd") if isinstance(payload, dict) else None
        cwd = cwd if isinstance(cwd, str) and os.path.isdir(cwd) else os.getcwd()
        try:
            ws = sc.workspace_of(cwd)
            line = None if counts_fresh(ws, time.time()) else plugin_counts(cwd)
            if line:
                sc.save_plugins(ws, line, time.time())
        except Exception as err:  # noqa: BLE001 - a failed count leaves the old entry; the scan goes on
            print(f"start-scan: plugin counts: {err!r}", file=sys.stderr)
        scan(sc.claude_dir() / "projects", time.time())
    except Exception as err:  # noqa: BLE001 - never fail the hook
        print(f"start-scan: {err!r}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
