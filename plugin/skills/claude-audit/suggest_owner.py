# Version: 4
# Last Changed: 2026-12-24 UTC
# Owner guess for script_suggest.py: the skill a person typed, the parent session's owner of a
# subagent file, or the workflow step of a workflow agent file. Stdlib only, no network.
from __future__ import annotations

import json
import os
import re

COMMAND_NAME = re.compile(r"<command-name>/?([^<>\s]+)</command-name>")
# Typed names with no SKILL.md (Claude Code's built-in commands and the deck's own): they leave the
# owner as it was, and collect.py never counts one as a prompt.
# shortcut: a command missing here counts as a skill; add it when one shows up, and raise
# transcript_index.VERSION, as for any change here that gives a line another skill.
BUILTIN = frozenset({
    "add-dir", "agents", "bashes", "btw", "bug", "cd", "chat-layout", "chrome", "clear", "color", "compact", "config",
    "context", "copy", "cost", "deck", "deck-debug", "desktop", "doctor", "effort",
    "exit", "export", "extra-usage", "fast", "feedback", "fork", "help", "hooks", "ide", "init",
    "insights", "install-github-app", "install-slack-app", "keybindings", "login", "logout", "mcp",
    "memory", "migrate-installer", "mobile", "model", "output-style", "permissions", "plan",
    "plugin", "pr-comments", "privacy-settings", "quit", "release-notes", "reload-plugins",
    "reload-skills", "remote-env", "rename", "resume", "review", "rewind", "sandbox",
    "scroll-speed", "security-review", "skills", "stats", "status", "statusline", "tasks",
    "teleport", "terminal-setup", "theme", "todos", "toast", "tui", "upgrade", "usage", "vim",
})


class Owners:
    def __init__(self) -> None:
        # Agent/Task tool_use id -> the owner at that row; workflow runId -> its scriptPath.
        self.spawn: dict[str, str | None] = {}
        self.workflows: dict[str, str] = {}


def command_name(text: str) -> str | None:
    m = COMMAND_NAME.search(text)
    return m.group(1) if m else None


def typed_skill(row: dict) -> str | None:
    # Only a user row a person typed (content a string or text blocks, not isMeta): an assistant
    # row or a tool_result (grep output) can quote the tag.
    if row.get("type") != "user" or row.get("isMeta"):
        return None
    msg = row.get("message")
    content = msg.get("content") if isinstance(msg, dict) else None
    if isinstance(content, list):
        if not all(isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str) for b in content):
            return None
        content = "\n".join(b["text"] for b in content)
    name = command_name(content) if isinstance(content, str) else None
    return None if name in BUILTIN else name


def _meta(path: str) -> dict | None:
    try:
        with open(path[: -len(".jsonl")] + ".meta.json", encoding="utf-8") as f:
            meta = json.load(f)
    except (OSError, ValueError):
        return None
    return meta if isinstance(meta, dict) else None


def start_owner(path: str, root: str, owners: Owners) -> str | None:
    # <proj>/<session>/subagents/agent-<id>.jsonl: the parent's owner at the spawning Agent call;
    # <proj>/<session>/subagents/workflows/<runId>/agent-<id>.jsonl: workflow:<script>#<step>.
    parts = os.path.relpath(path, root).split(os.sep)
    if "subagents" not in parts[1:]:
        return None
    rest = parts[parts.index("subagents", 1) + 1:]
    meta = _meta(path)
    if meta is None:
        return None
    if len(rest) == 1:
        tid = meta.get("toolUseId")
        return owners.spawn.get(tid) if isinstance(tid, str) else None
    if len(rest) == 3 and rest[0] == "workflows":
        script, step = owners.workflows.get(rest[1]), meta.get("description")
        if isinstance(script, str) and isinstance(step, str):
            return "workflow:" + script + "#" + step.split(":", 1)[0]
    return None
