# Version: 5
# Last Changed: 2026-12-24 UTC
from __future__ import annotations

import datetime
import importlib.util
import pathlib
import re
from dataclasses import dataclass, replace

_sp = importlib.util.spec_from_file_location(
    "_transcripts",
    pathlib.Path(__file__).resolve().parent.parent / "claude-audit" / "_transcripts.py",
)
_transcripts = importlib.util.module_from_spec(_sp)
_sp.loader.exec_module(_transcripts)
ts_parse, result_text = _transcripts.ts_parse, _transcripts.result_text
claude_dir = _transcripts.claude_dir


@dataclass(frozen=True)
class Reply:
    style: str
    model: str
    text: str
    ts: datetime.datetime | None


def style_of(row: dict, line: str) -> str | None:
    attachment = row.get("attachment")
    if not isinstance(attachment, dict) or attachment.get("type") != "output_style":
        return None
    style = attachment.get("style")
    if isinstance(style, str) and style:
        return style
    match = re.search(r'([^"<>\n]+?) output style is active', line)
    return match.group(1).strip() if match else None


def replies(path: pathlib.Path, since: datetime.datetime | None = None) -> list[Reply]:
    found = []
    style = "default"
    turn_style = None
    last = None
    for line, row in _transcripts.transcript_lines(path):
        if row.get("isSidechain"):
            continue
        style = style_of(row, line) or style
        message = row.get("message")
        if not isinstance(message, dict):
            continue
        content = message.get("content")
        if row.get("type") == "user" and not row.get("isMeta") and (
            isinstance(content, str) or isinstance(content, list) and any(
                isinstance(item, dict) and item.get("type") == "text" for item in content
            )
        ):
            if last is not None:
                # A session writes its style row after its first prompt: a turn takes the last style seen before it ends.
                found.append(replace(last, style=style))
            turn_style, last = style, None
        elif row.get("type") == "assistant" and turn_style is not None:
            model = message.get("model", "")
            if model == "<synthetic>":
                continue
            text = result_text(content)
            if text.strip():
                timestamp = row.get("timestamp")
                ts = ts_parse(timestamp) if isinstance(timestamp, str) else None
                if ts is not None and ts.tzinfo is None:
                    ts = ts.replace(tzinfo=datetime.timezone.utc)
                last = Reply(
                    turn_style, model if isinstance(model, str) else "", text, ts,
                ) if since is None or ts is not None and ts >= since else None
    if last is not None:
        found.append(replace(last, style=style))
    return found


def scan(config: pathlib.Path, since: datetime.datetime) -> list[Reply]:
    found = []
    for path in sorted((config / "projects").glob("*/*.jsonl")):
        try:
            if path.stat().st_mtime >= since.timestamp():
                found += replies(path, since)
        except OSError:  # deleted since the glob
            continue
    return found
