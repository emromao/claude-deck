"""The start-context cache, the workspace of a cwd, the chart buckets and the warning rule.

Shared by the scanner hook, the banner hook and the economy report. One cache row per session:
{"sid": str, "ts": "<ISO 8601 UTC>", "ws": str, "start": int | None, "why": str | None};
start is None for an excluded session, and why then names the rule
("sdk", "compact", "small", "no-usage"). A resumed session appends to its own file, so its sid is already known.
"""
from __future__ import annotations

import json
import os
import re
import statistics
import subprocess
import tempfile
import time
from datetime import datetime
from pathlib import Path


def claude_dir() -> Path:
    """Claude's config dir: $CLAUDE_CONFIG_DIR when set, else ~/.claude."""
    return Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude")


def cache_path() -> Path:
    return claude_dir() / "claude-deck" / "start-context" / "sessions.jsonl"


def lock_path() -> Path:
    return claude_dir() / "claude-deck" / "start-context" / "scan.lock"


def read_rows(path: Path | None = None) -> list[dict]:
    """Every valid JSON object line of the cache; a cut or broken line is skipped."""
    try:
        with open(path or cache_path(), encoding="utf-8", errors="replace") as f:
            lines = f.readlines()
    except OSError:
        return []
    rows = []
    for line in lines:
        try:
            value = json.loads(line)
        except ValueError:
            continue
        if isinstance(value, dict):
            rows.append(value)
    return rows


def append_rows(rows: list[dict], path: Path | None = None) -> None:
    """Rewrite the cache as old rows + new rows through a temp file and os.replace, so it is never half-written."""
    path = path or cache_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    text = "".join(json.dumps(r) + "\n" for r in read_rows(path) + rows)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".sessions-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp, path)
    except BaseException:
        os.unlink(tmp)
        raise


def plugins_path() -> Path:
    return claude_dir() / "claude-deck" / "start-context" / "plugins.json"


def read_plugins(path: Path | None = None) -> dict:
    """{workspace: {"line": "6 plugins · 46 skills · ...", "ts": <epoch s>}}; a missing or bad file is {}."""
    try:
        value = json.loads((path or plugins_path()).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def save_plugins(ws: str, line: str, ts: float, path: Path | None = None) -> None:
    """Set the plugin counts of 1 workspace through a temp file and os.replace.

    shortcut: 2 sessions that start at once can drop each other's entry; the next start writes it again.
    """
    path = path or plugins_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    data = read_plugins(path)
    data[ws] = {"line": line, "ts": ts}
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".plugins-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False)
        os.replace(tmp, path)
    except BaseException:
        os.unlink(tmp)
        raise


def workspace_of(cwd: str) -> str:
    """The main checkout of cwd (a worktree maps to its repo); cwd itself when git fails or the path is gone."""
    try:
        out = subprocess.run(["git", "-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"],
                             capture_output=True, text=True, timeout=5, check=False, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        return cwd
    common = out.stdout.strip()
    return str(Path(common).parent) if out.returncode == 0 and common else cwd


def _ages(rows: list[dict], now: datetime, ws: str | None) -> list[tuple[int, int]]:
    """(age in local calendar days, start) of each counted row: a start set, the workspace matching."""
    today = now.astimezone().date()
    out = []
    for r in rows:
        start = r.get("start")
        if not isinstance(start, int) or isinstance(start, bool) or (ws is not None and r.get("ws") != ws):
            continue
        try:
            day = datetime.fromisoformat(str(r.get("ts")).replace("Z", "+00:00")).astimezone().date()
        except ValueError:
            continue
        out.append(((today - day).days, start))
    return out


def buckets(rows: list[dict], now: datetime, ws: str | None = None) -> list[float | None]:
    """19 medians, oldest first: 12 weekly (ages 7..90 days), then 7 daily (ages 0..6); an empty bucket is None."""
    groups: list[list[int]] = [[] for _ in range(19)]
    for age, start in _ages(rows, now, ws):
        if 0 <= age <= 6:
            groups[18 - age].append(start)
        elif 7 <= age <= 90:
            groups[11 - (age - 7) // 7].append(start)
    return [statistics.median(g) if g else None for g in groups]


def alert(rows: list[dict], now: datetime, ws: str | None, recent_days: int, base_days: int,
          pct: float) -> tuple[int, int, int] | None:
    """(base, recent, change %) when the recent median is at least pct% above the base median, each from 3+ sessions."""
    pairs = _ages(rows, now, ws)
    recent = [s for age, s in pairs if 0 <= age < recent_days]
    base = [s for age, s in pairs if recent_days <= age < recent_days + base_days]
    if len(recent) < 3 or len(base) < 3:
        return None
    r, b = statistics.median(recent), statistics.median(base)
    if b <= 0 or r * 100 < b * (100 + pct):
        return None
    return int(b), int(r), round((r / b - 1) * 100)


ONCE_S = 60  # a repeated SessionStart comes seconds after the first; a later compact passes
SAFE_PART = re.compile(r"[A-Za-z0-9_-]{1,80}")  # the session id and source go into a file name


def first_start(name: str, payload, now: float | None = None) -> bool:
    """False when hook `name` ran for this session and SessionStart source in the last ONCE_S seconds.

    Claude Code can send a plugin SessionStart twice, so a context hook would add its text twice.
    payload is the event JSON, as text or a dict. Any doubt or error is True: a doubled rule beats a lost one.
    """
    if isinstance(payload, str):
        try:
            payload = json.loads(payload)
        except (ValueError, RecursionError):
            return True
    if not isinstance(payload, dict) or payload.get("hook_event_name") != "SessionStart":
        return True
    sid, source = payload.get("session_id"), payload.get("source")
    if not isinstance(sid, str) or not SAFE_PART.fullmatch(sid):
        return True
    source = source if isinstance(source, str) and SAFE_PART.fullmatch(source) else "none"
    now = time.time() if now is None else now
    root = claude_dir() / "claude-deck" / "start-once"
    marker = root / f"{name}.{sid}.{source}"
    try:
        root.mkdir(parents=True, exist_ok=True)
        for old in root.iterdir():
            try:
                if now - old.stat().st_mtime > 86400:
                    old.unlink()
            except OSError:
                continue  # another session pruned it first
        try:
            os.close(os.open(marker, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
        except FileExistsError:
            if now - marker.stat().st_mtime < ONCE_S:
                return False
        os.utime(marker, (now, now))
    except OSError:
        return True
    return True


def read_setting(key: str, default, lo: float | None = None, hi: float | None = None):
    """A value from <claude dir>/claude-deck/config.json, the file when-on.sh reads; default on any doubt."""
    try:
        with open(claude_dir() / "claude-deck" / "config.json", encoding="utf-8") as f:
            value = json.load(f)[key]
    except (OSError, ValueError, KeyError, TypeError, IndexError):
        return default
    number = (int, float)
    if isinstance(default, bool) or isinstance(value, bool):
        same = type(value) is type(default)
    elif isinstance(default, number):
        same = isinstance(value, number)  # 25 and 25.0 are both a number
    else:
        same = type(value) is type(default)
    if not same:
        return default
    if isinstance(value, number) and not isinstance(value, bool) and (
            value != value or (lo is not None and value < lo) or (hi is not None and value > hi)):  # NaN != NaN
        return default
    return value
