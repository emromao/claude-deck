#!/usr/bin/env python3
"""SessionStart hook: the computer's timezone and the local-time rule, as context for Claude.

Claude gets no timezone fact of its own, and tool output mixes UTC and local time. Runs only
while the Local time switch is On (when-on.sh, hooks.localTime). A second SessionStart of the same
session and source within a minute adds nothing (start_context.first_start). Standard library only.
"""
# Version: 3
# Last Changed: 2026-12-02 UTC
from __future__ import annotations

import datetime
import importlib.util
import json
import os
import re
import sys
from pathlib import Path

# The name goes into the context: an IANA-shaped name only.
SAFE_NAME = re.compile(r"[A-Za-z0-9_+-]+(/[A-Za-z0-9_+-]+){1,2}")
RULE = """Local timezone of this computer: {zone}. In a reply to the user, give each time of day in this zone, \
with the word "local" after it: "01:30 local" in place of "04:30 UTC". Convert a time from another zone \
first, and its date too when the day changes. Give the local time alone: no UTC or "Z" copy of it, \
in parentheses or anywhere else in the reply. Keep the time format you would use. A quote, a command \
and the content of a file stay exact."""


def zone_name() -> str:
    """The IANA name from TZ, else from the /etc/localtime link, else ""."""
    name = os.environ.get("TZ", "").lstrip(":")
    if not name:
        name = os.path.realpath("/etc/localtime").partition("zoneinfo/")[2]
    return name if SAFE_NAME.fullmatch(name) else ""


def zone() -> str:
    # shortcut: the offset is the one at session start, renew it mid-session once a clock change matters.
    offset = datetime.datetime.now().astimezone().strftime("%z") or "+0000"
    text = f"UTC{offset[:3]}:{offset[3:5]}"
    name = zone_name()
    return f"{text} ({name})" if name else text


def first_start(text: str) -> bool:
    # Fail open: a helper that does not load still gives the rule.
    try:
        spec = importlib.util.spec_from_file_location("start_context", Path(__file__).with_name("start_context.py"))
        ctx = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(ctx)
        return ctx.first_start("localTime", text)
    except (OSError, ImportError, AttributeError, SyntaxError) as err:
        print(f"deck local time: start_context.py unread: {err}", file=sys.stderr)
        return True


def main() -> int:
    if not first_start(sys.stdin.read()):
        return 0
    out = {"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": RULE.format(zone=zone())}}
    print(json.dumps(out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
