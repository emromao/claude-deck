#!/usr/bin/env python3
"""PermissionRequest hook: a subagent's permission prompt is answered with a deny at once.

Nobody sees a prompt a subagent raises (an IDE shows none, a background agent runs
unseen), so the agent would wait until the main session stops the run. The hook fires
only for a payload with a non-empty `agent_id` string; a main session has none (one started
with `claude --agent` has `agent_type` alone) and its prompt shows as before. The deny message tells the agent how to rewrite
the call, so it goes on instead of waiting.

Fails open: an unreadable payload or any error prints nothing, and the prompt shows.
Runs only while the deck panel's hooks switch is On (when-on.sh). Standard library only.
"""
# Version: 3
# Last Changed: 2026-12-24 UTC

import json
import sys

MESSAGE = ("Denied without a prompt: a subagent's permission prompt reaches "
           "nobody, so the call would wait until main stops the run. Claude "
           "Code asks when it cannot check a call, for example a `bash -c` "
           "or `eval` script that it cannot prove free of `rm`. Rewrite the "
           "call so it needs no prompt: write the script to a script file "
           "under your scratchpad and run that file, or test the code "
           "through its own test suite. If no such form exists, stop and "
           "report BLOCKED with the exact call.")


def main() -> int:
    try:
        payload = json.loads(sys.stdin.read())
        agent = payload.get("agent_id") if isinstance(payload, dict) else None
        if not isinstance(agent, str) or not agent:
            return 0
        print(json.dumps({"hookSpecificOutput": {
            "hookEventName": "PermissionRequest",
            "decision": {"behavior": "deny", "message": MESSAGE, "interrupt": False},
        }}))
    except Exception:  # noqa: BLE001, S110 - fail open, and a hook's stderr stays empty
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
