#!/usr/bin/env python3
"""SessionStart and PostModelSwitch hook: the notes file of the session's model, as context for Claude.

The model id is `to_model` (PostModelSwitch), else `model` (SessionStart; absent after /clear
or a recovery), else the last assistant `message.model` in the transcript, else the settings
`model` key when it starts with `claude-`; a `[...]` suffix such as `[1m]` is stripped, and a gateway
id `<route>/<id>@<account>` gives its `<id>`. The
notes are <plugin>/model-notes/<id>.md; a family id with no version (`claude-haiku` or `gpt-astra`, as a
gateway or env var can name it) takes the newest file of that family. A model with no file gets a warning for the operator
(systemMessage) and one line for Claude, so a new id never goes unnoticed. A second SessionStart
of the same session and source within a minute adds nothing (start_context.first_start).

Never fails the hook: no id or any error exits 0 with no stdout. Runs only while the deck
panel's hooks switch is On (when-on.sh). Standard library only.
"""
# Version: 8
# Last Changed: 2026-12-29 UTC

import importlib.util
import json
import os
import pathlib
import re
import sys

EVENTS = ("SessionStart", "PostModelSwitch")
NOTES = pathlib.Path(__file__).parent.parent / "model-notes"
# The id names a file in NOTES: no path separator, no leading dot.
SAFE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
# A gateway id: 1 route segment, the model id, an optional account.
GATEWAY_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*/([^/@]+)(?:@[A-Za-z0-9._-]+)?")


def clean(value):
    """`value` without a `[...]` suffix, or None when it is no safe id."""
    if not isinstance(value, str):
        return None
    value = re.sub(r"\[[^\]]*\]$", "", value)
    gateway = GATEWAY_ID.fullmatch(value)
    if gateway:
        value = gateway.group(1)
    return value if SAFE_ID.fullmatch(value) else None


BLOCK = 64 * 1024       # bytes read at a time, backwards from the end
MAX_READ = 8 * 1024 * 1024  # bytes the search may read before it gives up


def row_model(line):
    """The safe model id of one transcript JSONL row, or None."""
    if b'"assistant"' not in line:
        return None
    try:
        entry = json.loads(line.decode("utf-8", errors="replace"))
    except ValueError:
        return None
    message = entry.get("message") if isinstance(entry, dict) and entry.get("type") == "assistant" else None
    # A "<synthetic>" entry (an API error) names no model: the search goes on.
    return clean(message.get("model")) if isinstance(message, dict) else None


def from_transcript(path):
    """The model of the last assistant entry with a safe id in the transcript JSONL, or None.

    Reads backwards from the end in 64 KiB blocks, at most 8 MiB: a resume of a huge
    transcript must not be slurped whole. A line split across blocks is completed by the
    block read before it."""
    if not isinstance(path, str) or not path:
        return None
    try:
        end = os.path.getsize(path)
    except OSError:
        return None
    tail = b""  # the first line of the last block read, still missing its head
    read = 0
    try:
        with open(path, "rb") as f:
            while end > 0 and read < MAX_READ:
                span = min(BLOCK, MAX_READ - read, end)
                start = end - span
                f.seek(start)
                block = f.read(span)
                if not block:
                    break
                read += len(block)
                lines = (block + tail).split(b"\n")
                if start == 0:
                    candidates, tail = lines, b""
                else:
                    candidates, tail = lines[1:], lines[0]
                for line in reversed(candidates):
                    model = row_model(line)
                    if model:
                        return model
                end = start
    except OSError:
        return None
    return None


def from_settings():
    """The settings `model` key when it is a `claude-` id, or None; the file when-on.sh reads sits beside it."""
    config = os.environ.get("CLAUDE_CONFIG_DIR") or f"{os.environ.get('HOME', '')}/.claude"
    try:
        with open(os.path.join(config, "settings.json"), encoding="utf-8") as f:
            settings = json.load(f)
    except (OSError, ValueError):
        return None
    model = settings.get("model") if isinstance(settings, dict) else None
    return clean(model) if isinstance(model, str) and model.startswith("claude-") else None


def notes_path(model):
    """The notes file of `model`: the exact file, else for a bare family id the newest version's file."""
    path = NOTES / f"{model}.md"
    family = re.fullmatch(r"(claude|gpt)-([a-z]+)", model)
    if path.is_file() or not family:
        return path
    # The version sits after a Claude family and before a GPT family.
    pattern = f"{model}-*.md" if family[1] == "claude" else f"gpt-*-{family[2]}.md"
    # Numbers compare as numbers, so 5-10 sorts after 5-9.
    newest = max(NOTES.glob(pattern), default=None,
                 key=lambda p: [int(part) if part.isdigit() else part for part in re.split(r"(\d+)", p.stem)])
    return newest or path


def first_start(payload) -> bool:
    # A helper that does not load still gives the notes.
    try:
        spec = importlib.util.spec_from_file_location("start_context", pathlib.Path(__file__).with_name("start_context.py"))
        ctx = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(ctx)
        return ctx.first_start("modelNotes", payload)
    except (OSError, ImportError, AttributeError, SyntaxError):
        return True


def model_id(payload):
    for key in ("to_model", "model"):
        value = clean(payload.get(key))
        if value:
            return value
    return from_transcript(payload.get("transcript_path")) or from_settings()


def main() -> int:
    try:
        payload = json.loads(sys.stdin.read())
        if not isinstance(payload, dict) or payload.get("hook_event_name") not in EVENTS:
            return 0
        event = payload["hook_event_name"]
        if not first_start(payload):
            return 0
        model = model_id(payload)
        if not model:
            return 0
        path = notes_path(model)
        if path.is_file():
            out = {"hookSpecificOutput": {"hookEventName": event, "additionalContext": path.read_text(encoding="utf-8")}}
        else:
            out = {"systemMessage": f"deck: no model notes for {model}: add deck/model-notes/{model}.md",
                   "hookSpecificOutput": {"hookEventName": event,
                                          "additionalContext": f"No deck model notes exist for {model}."}}
        print(json.dumps(out))
    except Exception:  # noqa: BLE001, S110 - a hook must never block a session or speak
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
