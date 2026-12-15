#!/usr/bin/env python3
"""PostToolUse and PostToolUseFailure hook (matcher `mcp__.*`): records MCP call results per server.

Every MCP tool result lands in `<claude dir>/claude-deck/health/mcp-calls.json` as
`{"<server>": {"ok": bool, "time": "<ISO 8601 UTC>", "error": "<≤120 chars>"}}`; `<server>` is
the segment between `mcp__` and the next `__`, so a plugin server reads `plugin_<p>_<s>`. A
failure records the server, the time and a short error text; a success clears it. The home tab
reads the file: a server whose newest result inside 24 h is a failure counts as failing.

Fail open: a bad payload or a failed write exits 0 quietly, never breaking the tool call. The
record has no on/off switch: the home row needs it on by default. Standard library only.
"""
# Version: 3
# Last Changed: 2026-12-08 UTC
# shortcut: 2 sessions writing at once lose 1 entry (last writer wins); add a lock if the row ever misses a failure.

import json
import os
import re
import sys
import tempfile
from datetime import datetime, timezone

MAX_SERVERS = 200
MAX_ERROR = 120
FILE_NAME = "mcp-calls.json"


def server_of(tool_name):
    """The configured MCP server segment, or None for built-in easel and non-MCP tools."""
    if not isinstance(tool_name, str) or not tool_name.startswith("mcp__"):
        return None
    rest = tool_name[5:]
    end = rest.find("__")
    return None if end <= 0 or rest[:end] == "easel" else rest[:end]


def record_path(claude_dir: str) -> str:
    return os.path.join(claude_dir, "claude-deck", "health", FILE_NAME)


def main(stdin_text: str, claude_dir: str) -> int:
    try:
        payload = json.loads(stdin_text)
        server = server_of(payload.get("tool_name")) if isinstance(payload, dict) else None
        if server is None:
            return 0
        ok = payload.get("hook_event_name") != "PostToolUseFailure"
        error = payload.get("error") if not ok and isinstance(payload.get("error"), str) else ""
        try:
            with open(record_path(claude_dir), encoding="utf-8") as fh:
                record = json.load(fh)
            if not isinstance(record, dict):
                record = {}  # a corrupt or half-written file is treated as empty and rewritten whole
        except (OSError, ValueError):
            record = {}
        record[server] = {
            "ok": ok,
            "time": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
            "error": re.sub(r"[A-Za-z0-9_\-+=]{20,}", "<redacted>", error)[:MAX_ERROR],
        }
        while len(record) > MAX_SERVERS:  # drop the oldest `time` when over the cap
            oldest = min(record, key=lambda name: str(record[name].get("time", "")) if isinstance(record[name], dict) else "")
            del record[oldest]
        os.makedirs(os.path.dirname(record_path(claude_dir)), exist_ok=True)
        # A fresh random name opened O_EXCL: no planted file or symlink is followed, no 2 writers share one.
        fd, tmp = tempfile.mkstemp(dir=os.path.dirname(record_path(claude_dir)), suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump(record, fh)
            os.replace(tmp, record_path(claude_dir))
        except BaseException:
            os.unlink(tmp)
            raise
    except Exception:  # noqa: BLE001 - a failed record never breaks a tool call
        return 0
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.stdin.read(), os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude")))
