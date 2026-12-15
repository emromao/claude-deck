#!/usr/bin/env python3
"""Research gate hooks: a question answered with no lookup gets 1 second look at Stop.

1 script, 1 mode argument per hook event:
- prompt (UserPromptSubmit): a prompt that reads as a question marks the session `asked`.
- researched (PostToolUse): a web, docs or prefix-tool call that did not fail marks it `researched`.
- stop (Stop): `asked` with no `researched` blocks the stop 1 time with the cut-off question.
- end (SessionEnd): removes the session's markers.

Web search tool (`hooks.searchFirst`): prefer the chosen MCP server, or use built-in tools directly.
- pre (PreToolUse on WebSearch, WebFetch): denies the call 1 time per prompt with advice to use
  the chosen server; the retry passes. Local, private and `search.directHosts` URLs pass at once.
- prompt-reset (UserPromptSubmit): arms the deny again for the next prompt.
- post (PostToolUse, PostToolUseFailure on MCP tools): a credit, quota or rate-limit error from a
  chosen tool writes the exhausted flag, so every session skips the deny for 1 hour.

State is 1 empty marker file per session and flag under <deck dir>/research-gate/, because
hooks of 1 event run in parallel and a shared file would lose a write. Each block and deny
is logged to events.jsonl there for the economy report.

Fails open: an unreadable payload or any error prints nothing and exits 0. Runs only while
the matching panel control is enabled (when-on.sh). Standard library only.
"""
# Version: 2
# Last Changed: 2026-11-28 UTC
from __future__ import annotations

import ipaddress
import json
import os
import re
import sys
import time
import urllib.parse

MARKERS = ("asked", "researched", "denied")
FIRST_WORDS = {"how", "what", "why", "which", "when", "where", "who", "does", "do", "did", "can", "could", "is",
               "are", "should", "will", "como", "qual", "quais", "quando", "onde", "porque", "pode"}
ERROR_PATTERN = re.compile(r"\b402\b|\b429\b|insufficient.credits|credits.exhausted|quota.exceeded"
                           r"|rate.limit.exceeded|spend.limit|KEYLESS_QUOTA_EXHAUSTED|KEYLESS_LIMIT_REACHED", re.I)
RESPONSE_CAP_CHARS = 2000  # a longer response is page content, for example a pricing page, not an error
EXHAUSTED_TTL_S = 3600
CGNAT = ipaddress.ip_network("100.64.0.0/10")  # shared address space, for example a mesh VPN: no public host
DENY = ("Use the `{prefix}` search or scrape tool first. If it fails, or those tools are absent in this session, "
        "call this tool again: the retry is allowed.")
REASON = ("Before this answer stands: does it rely on facts that can be newer than your training cut-off, "
          "such as versions, APIs, flags, prices, products or events? If yes, check the current docs or the "
          "web{via}, then answer again. If the check fails, say so in the answer. If no, add 1 line "
          "`No search needed: <reason>`, then finish any other open step.")


def deck_dir():
    """<Claude config dir>/claude-deck, where the hook wrapper finds the config; None without a home."""
    root = os.environ.get("CLAUDE_CONFIG_DIR")
    if not root:
        home = os.environ.get("HOME")
        root = os.path.join(home, ".claude") if home else None
    return os.path.join(root, "claude-deck") if root else None


def settings(deck: str) -> dict:
    try:
        with open(os.path.join(deck, "config.json"), encoding="utf-8") as fh:
            config = json.load(fh)
    except (OSError, ValueError):
        return {}
    return config if isinstance(config, dict) else {}


def search_prefix(deck: str) -> str:
    config = settings(deck)
    value = config.get("hooks.searchFirst")
    if isinstance(value, str) and value and value != "built-in":
        return "mcp__" + re.sub(r"[^A-Za-z0-9_-]", "_", value) + "__"
    legacy = config.get("search.tools") if value is True else None
    return legacy if isinstance(legacy, str) else ""


def marker(deck: str, sid: str, name: str) -> str:
    return os.path.join(deck, "research-gate", f"{re.sub(r'[^A-Za-z0-9._-]', '_', sid)}.{name}")


def mark(deck: str, sid: str, name: str, on: bool) -> None:
    path = marker(deck, sid, name)
    try:
        if on:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            open(path, "a", encoding="utf-8").close()
        else:
            os.remove(path)
    except OSError:
        pass  # a missing marker or a failed write is not fatal


def marked(deck: str, sid: str, name: str) -> bool:
    return os.path.exists(marker(deck, sid, name))


def log_event(deck: str, sid: str, kind: str) -> None:
    row = {"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "session": sid, "kind": kind}
    try:
        os.makedirs(os.path.join(deck, "research-gate"), exist_ok=True)
        with open(os.path.join(deck, "research-gate", "events.jsonl"), "a", encoding="utf-8") as fh:
            fh.write(json.dumps(row) + "\n")
    except OSError:
        pass  # a failed log write is not fatal


def lookup_failed(payload: dict) -> bool:
    """True when the tool reported a credit, quota or rate-limit error."""
    error = payload.get("error")
    if isinstance(error, str) and error:
        return bool(ERROR_PATTERN.search(error))
    text = "\n".join(strings(payload.get("tool_response")))
    return len(text) < RESPONSE_CAP_CHARS and bool(ERROR_PATTERN.search(text))


def strings(value):
    """The string values in a tool response: a number such as {"creditsUsed": 402} is no error text."""
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from strings(item)
    elif isinstance(value, list):
        for item in value:
            yield from strings(item)


def is_question(prompt: str) -> bool:
    """Loose on purpose: the model judges at Stop whether a search was needed."""
    prompt = prompt.strip()
    if prompt.startswith("/"):
        return False
    if "?" in prompt:
        return True
    lower = prompt.lower()
    if lower.startswith(("por que ", "o que ")):
        return True
    words = lower.split()
    return bool(words) and words[0].strip(",.:;!") in FIRST_WORDS


def is_research(tool: str, prefix: str) -> bool:
    return tool in ("WebSearch", "WebFetch") or tool.startswith("mcp__context7__") or bool(prefix and tool.startswith(prefix))


def on_prompt(deck, sid, payload):
    prompt = payload.get("prompt")
    if is_question(prompt if isinstance(prompt, str) else ""):
        mark(deck, sid, "asked", True)
        mark(deck, sid, "researched", False)
    else:
        mark(deck, sid, "asked", False)  # an `asked` left by an interrupted turn blocks no later turn
    return 0, ""


def on_researched(deck, sid, payload):
    tool = payload.get("tool_name")
    if not isinstance(tool, str) or not is_research(tool, search_prefix(deck)):
        return 0, ""
    # A failed built-in call arrives as PostToolUseFailure, never here: its text is page content.
    if tool.startswith("mcp__") and lookup_failed(payload):
        return 0, ""
    mark(deck, sid, "researched", True)
    return 0, ""


def on_stop(deck, sid, payload):
    if payload.get("stop_hook_active") is True or not marked(deck, sid, "asked"):
        return 0, ""
    mark(deck, sid, "asked", False)
    if marked(deck, sid, "researched"):
        return 0, ""
    log_event(deck, sid, "block")
    prefix = search_prefix(deck)
    via = f" with the `{prefix}` tools" if prefix else ""
    return 0, json.dumps({"decision": "block", "reason": REASON.format(via=via)})


def on_end(deck, sid, payload):
    for name in MARKERS:
        mark(deck, sid, name, False)
    return 0, ""


def exhausted_path(deck: str) -> str:
    return os.path.join(deck, "research-gate", "exhausted")


def exhausted(deck: str) -> bool:
    """True while the flag is younger than the TTL: the credits belong to the account, so all sessions share it."""
    try:
        return time.time() - os.path.getmtime(exhausted_path(deck)) < EXHAUSTED_TTL_S
    except OSError:
        return False


def direct_host(url, suffixes: object) -> bool:
    """True for a URL the preferred tool cannot or must not reach: no host, local, private, or a listed suffix."""
    if not isinstance(url, str):
        return True
    try:
        host = (urllib.parse.urlsplit(url).hostname or "").lower()
    except ValueError:
        return True
    if not host or host == "localhost" or host.endswith(".localhost"):
        return True
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        address = None
    if address is not None:
        return address.is_private or address.is_loopback or address.is_link_local or address in CGNAT
    if "." not in host:
        return True
    names = [s.strip().lower().lstrip(".") for s in suffixes.split(",")] if isinstance(suffixes, str) else []
    return any(host == name or host.endswith("." + name) for name in names if name)


def on_prompt_reset(deck, sid, payload):
    mark(deck, sid, "denied", False)
    return 0, ""


def on_pre(deck, sid, payload):
    prefix = search_prefix(deck)
    if not prefix or exhausted(deck) or marked(deck, sid, "denied"):
        return 0, ""
    tool_input = payload.get("tool_input")
    url = tool_input.get("url") if isinstance(tool_input, dict) else None
    if payload.get("tool_name") == "WebFetch" and direct_host(url, settings(deck).get("search.directHosts")):
        return 0, ""
    mark(deck, sid, "denied", True)
    log_event(deck, sid, "deny")
    return 0, json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
                                                 "permissionDecisionReason": DENY.format(prefix=prefix)}})


def on_post(deck, sid, payload):
    prefix, tool = search_prefix(deck), payload.get("tool_name")
    if prefix and isinstance(tool, str) and tool.startswith(prefix) and lookup_failed(payload):
        path = exhausted_path(deck)
        try:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            open(path, "a", encoding="utf-8").close()
            os.utime(path, None)
        except OSError:
            pass  # a failed flag write is not fatal: the deny still allows a retry
    return 0, ""


MODES = {"prompt": on_prompt, "researched": on_researched, "stop": on_stop, "end": on_end,
         "prompt-reset": on_prompt_reset, "pre": on_pre, "post": on_post}


def run(mode: str, payload, deck: str | None = None) -> tuple[int, str]:
    """(exit code, stdout) of 1 hook event; any error fails open."""
    try:
        deck = deck or deck_dir()
        sid = payload.get("session_id") if isinstance(payload, dict) else None
        handler = MODES.get(mode)
        if not deck or not isinstance(sid, str) or not sid or handler is None:
            return 0, ""
        return handler(deck, sid, payload)
    except Exception:  # noqa: BLE001 - fail open: never break the session on a bug here
        return 0, ""


def main() -> int:
    try:
        payload = json.loads(sys.stdin.read())
    except (ValueError, RecursionError):
        return 0
    _, out = run(sys.argv[1] if len(sys.argv) > 1 else "", payload)
    if out:
        print(out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
