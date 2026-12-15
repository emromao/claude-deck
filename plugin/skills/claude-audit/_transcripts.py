# Shared transcript-parsing helpers; shipped with the deck plugin; deck/economy/economy-scan.py loads this file by path.
# Version: 3
# Last Changed: 2026-11-17 UTC
import datetime
import json
import os


def claude_dir(home=None):
    return os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(home or os.path.expanduser("~"), ".claude")


def transcript_lines(path, includes=()):
    with open(path, encoding="utf-8", errors="replace") as stream:
        for line in stream:
            if includes and not any(text in line for text in includes):
                continue
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if isinstance(row, dict):
                yield line, row


def iter_rows(path, includes=()):
    try:
        for _, row in transcript_lines(path, includes):
            yield row
    except OSError:
        return

# A typed prompt after this idle is a cold send (the 5m prompt-cache TTL).
COLD_GAP_S = 300
MISS_SHARE = 0.5  # A call that reads under half of the previous prompt from the cache rebuilt it.


def cache_ttl_s(usage, previous=COLD_GAP_S):
    """The lifetime, in seconds, of the cache a call wrote; a call with no cache write keeps `previous`."""
    if not usage.get("cache_creation_input_tokens"):
        return previous
    split = usage.get("cache_creation")
    return 3600 if isinstance(split, dict) and (split.get("ephemeral_1h_input_tokens") or 0) > 0 else COLD_GAP_S


def cache_missed(previous_prompt, usage):
    """Whether a call rebuilt the cache: it read under half of the previous call's prompt from it."""
    return previous_prompt > 0 and (usage.get("cache_read_input_tokens") or 0) < MISS_SHARE * previous_prompt


def ts_parse(text: str) -> "datetime.datetime | None":
    if not isinstance(text, str) or not text:
        return None
    try:
        return datetime.datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None


def version_at_least(version, floor: str) -> bool:
    # A row without a version predates the field and counts nowhere.
    if not version:
        return False
    try:
        return tuple(int(p) for p in str(version).split(".")) >= tuple(int(p) for p in floor.split("."))
    except ValueError:
        return False


def result_text(content) -> str:
    # A tool_result's stored text; images count as chars nowhere.
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(
            b.get("text") or "" for b in content if isinstance(b, dict) and b.get("type") == "text"
        )
    return ""


def is_real_row(message: dict) -> bool:
    u = message.get("usage")
    usum = (
        (u or {}).get("cache_creation_input_tokens") or 0
    ) + ((u or {}).get("cache_read_input_tokens") or 0) + (
        (u or {}).get("input_tokens") or 0
    )
    return usum > 0 or any(
        isinstance(x, dict)
        and x.get("type") in ("text", "thinking")
        and (x.get("text") or x.get("thinking"))
        for x in (message.get("content") or [])
    )
