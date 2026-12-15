#!/usr/bin/env python3
"""Subagent jobs check: a SubagentStop hook that blocks a subagent's end once while a background job of its own still runs.

Claude Code keeps a subagent open as waiting on its own background work, so its row
stays in the footer forever when the job never ends. This hook reads the agent's
transcript for the jobs it started - a `run_in_background` call, or a foreground
command Claude Code moved to the background - and counts one as ended when a task
notification names it, a TaskStop (or the older KillShell) stops it, or its output
file's tail shows the exit. Jobs still running: the end is blocked once with their
ids; the next end goes, so an agent waiting for a job on purpose can leave.

The transcript is read line by line and only lines naming a background marker are
parsed as JSON, so a many-MB transcript costs one pass; an `api-request-blob` entry
copies the whole conversation and counts for nothing. Each block appends
`{"ts", "session", "reasons", "agent"}` to `blocks.jsonl` beside finish-line.py's.
Fails open: any exception, a bad payload or an unreadable transcript - exit 0, no
output. Standard library only; reuses finish-line.py for `deck_dir` and `result_text`.
"""
# Version: 1
# Last Changed: 2026-11-15 UTC

import importlib.util
import json
import os
import re
import sys
import time

_spec = importlib.util.spec_from_file_location("finish_line", os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "finish-line.py"))
fl = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(fl)  # gives deck_dir() and result_text(); its git side stays unused

# A transcript line is parsed as JSON only when it names one of these (the pass over a
# many-MB transcript); `run_in_background` is there so the Bash tool_use line gives the
# description the block text shows, `KillShell` so the older stop name is seen at all.
MARKERS = ("in background with ID", "moved to the background", "<task-notification>",
           "TaskStop", "KillShell", "run_in_background")
# A job's start text, after lstrip(): the id ends at the dot or the closing paren.
STARTED = (re.compile(r"Command running in background with ID: (\S+?)\."),
           re.compile(r"Command was moved to the background \(ID: (\S+?)\)"))
# The output file path runs to the .output suffix; a sentence dot after it is not the path.
OUTPUT = re.compile(r"Output is being written to: (\S+?\.output)\.?")
NOTICE = re.compile(r"<task-id>([^<\s]+)</task-id>")
# The tail marks a job's end: the exit code line, or `[killed]` after a stop.
EXITED = "[exited with code"
KILLED = "[killed]"

# shortcut: Monitor tasks are not tracked; add them if a Monitor row is seen stuck.


def bash_label(tool_input):
    """The Bash call's description, else the first 60 chars of its command, else ''."""
    if isinstance(tool_input, dict):
        if isinstance(tool_input.get("description"), str) and tool_input["description"]:
            return tool_input["description"]
        if isinstance(tool_input.get("command"), str) and tool_input["command"]:
            return tool_input["command"][:60]
    return ""


def notice(text, ended):
    """Records every task id the notification text names as ended, whatever its status."""
    if isinstance(text, str) and "<task-notification>" in text:
        ended.update(NOTICE.findall(text))


def scan_assistant(message, labels, ended):
    content = message.get("content") if isinstance(message, dict) else None
    if not isinstance(content, list):
        return
    for item in content:
        if not isinstance(item, dict) or item.get("type") != "tool_use":
            continue
        tool_input = item.get("input")
        if item.get("name") in ("TaskStop", "KillShell") and isinstance(tool_input, dict):
            stopped = tool_input.get("task_id" if item["name"] == "TaskStop" else "shell_id")
            if isinstance(stopped, str):
                ended.add(stopped)
        elif item.get("name") == "Bash":
            labels[item.get("id")] = bash_label(tool_input)


def scan_user(message, started, labels, ended):
    content = message.get("content") if isinstance(message, dict) else None
    if isinstance(content, str):
        notice(content, ended)
        return
    if not isinstance(content, list):
        return
    for item in content:
        if not isinstance(item, dict):
            continue
        if item.get("type") == "tool_result":
            text = fl.result_text(item.get("content")).lstrip()
            for pattern in STARTED:
                found = pattern.match(text)
                if found:
                    out = OUTPUT.search(text)
                    # The text's middle naming a start never counts: match() anchors it.
                    started[found.group(1)] = (labels.get(item.get("tool_use_id")) or found.group(1),
                                               out.group(1) if out else "")
                    break
        else:
            notice(item.get("text"), ended)


def scan_transcript(path):
    """({id: (label, output path)}, {ids ended}) of the agent transcript; ({}, set()) when
    it cannot be read."""
    started, labels, ended = {}, {}, set()
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            for line in fh:
                if not any(mark in line for mark in MARKERS):
                    continue
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(entry, dict):
                    continue
                kind = entry.get("type")
                if kind == "assistant":
                    scan_assistant(entry.get("message"), labels, ended)
                elif kind == "user":
                    scan_user(entry.get("message"), started, labels, ended)
                elif kind == "attachment":
                    att = entry.get("attachment")
                    if isinstance(att, dict) and att.get("type") == "queued_command":
                        notice(att.get("prompt"), ended)
    except OSError:
        return {}, set()
    return started, ended


def exited(path):
    """True when the output file's tail shows the job ended; an unreadable file: False."""
    try:
        with open(path, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            fh.seek(max(0, fh.tell() - 200))
            tail = fh.read().decode("utf-8", "replace")
        return EXITED in tail or KILLED in tail
    except OSError:
        return False


def block_text(running):
    """The reason text; short lines, as Claude Code prints the reason as plain text."""
    lines = ["Background jobs you started still run:"]
    # A moved foreground call's line holds no marker, so its label is the id: show it once.
    lines += [f"- {ident}" if label == ident else f"- {ident}: {label}" for ident, label in running]
    lines += ["Task done: stop each with TaskStop, then end your turn.",
              "Waiting for one on purpose: end your turn again; its notice resumes you."]
    return "\n".join(lines)


def log_block(payload, count):
    """Appends the row beside finish-line.py's; a failed log write is not fatal."""
    deck = fl.deck_dir()
    if not deck:
        return
    try:
        os.makedirs(os.path.join(deck, "finish-line"), exist_ok=True)
        row = {"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
               "session": payload.get("session_id"), "reasons": count,
               "agent": payload.get("agent_id")}
        with open(os.path.join(deck, "finish-line", "blocks.jsonl"), "a", encoding="utf-8") as fh:
            fh.write(json.dumps(row) + "\n")
    except OSError:
        pass  # a failed log write is not fatal


def run(payload):
    """(exit code, stdout) of the SubagentStop check; any error fails open."""
    try:
        return stop(payload)
    except Exception:  # noqa: BLE001 - fail open: never break the session on a bug here
        return 0, ""


def stop(payload):
    if not isinstance(payload, dict) or payload.get("stop_hook_active") is True:
        return 0, ""  # the end already continued once for this hook
    transcript = payload.get("agent_transcript_path")
    if not isinstance(transcript, str) or not transcript:
        return 0, ""
    started, ended = scan_transcript(transcript)
    running = [(ident, label) for ident, (label, out) in sorted(started.items())
               if ident not in ended and not (out and exited(out))]
    if not running:
        return 0, ""
    log_block(payload, len(running))
    return 0, json.dumps({"decision": "block", "reason": block_text(running)})


def main():
    try:
        payload = json.load(sys.stdin)
    except Exception:  # noqa: BLE001 - fail open
        return 0
    _code, out = run(payload)
    sys.stdout.write(out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
