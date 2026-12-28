# The hygiene collector: one CLI over a ~/.claude tree (scan, latest, propose, list, apply, undo, decline).
# Version: 41
# Last Changed: 2026-12-24 UTC
from __future__ import annotations

import argparse
import concurrent.futures
import fnmatch
import functools
import glob
import hashlib
import importlib.util
import json
import os
import re
import shlex
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
from datetime import datetime
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _transcripts import (
    COLD_GAP_S,
    cache_missed,
    cache_ttl_s,
    claude_dir,
    is_real_row,
    iter_rows,
    result_text,
    transcript_lines,
    ts_parse,
    version_at_least,
)
from suggest_owner import BUILTIN

SMALL_WINDOW = 200000
BIG_WINDOW = 1000000
CLAUDE_MAJOR_RE = re.compile(r"claude-[a-z]+-(\d+)")  # claude-<family>-<major>, any prefix

# Global Constraints sources under <home>/.claude, checked by presence.
SOURCES = ("projects", "agents", "skills", "stats-cache.json", "history.jsonl", "plugins/cache")
# Check ids whose data is gone with an absent source: dropped, never reported as
# zero use (a zero-fire count with no transcripts is a false "disable" proposal).
ABSENT_DROPS = {
    "projects": (
        "CMP-HABITS", "SKILL-FIRE", "SKILL-OFF", "SKILL-MANUAL", "PLUG-IDLE",
        "PLUG-INJECT", "CFG-MCP", "CFG-MCPSUB", "CFG-PERM", "CFG-AGENTS", "TOK-CACHE",
        "TOK-COLD", "TOK-SPIKE", "TOK-GW", "TOK-TOOLCAPS", "SUB-TYPE", "SUB-TTL", "SUB-HAIKU",
        "SUB-FORK",
    ),
    "agents": ("CFG-AGENTS", "CFG-AGENTCFG", "CFG-AGENTCLAUDEMD"),
    "skills": ("SKILL-OFF", "SKILL-MANUAL"),
    "stats-cache.json": ("TOK-SPEND", "TOK-STATS"),
}
DETAIL_FILES = ("candidates", "rules", "files", "skills", "plugins", "config", "tokens", "subagents", "proposals")
TOKEN_FIELDS = (
    ("input", "input_tokens"),
    ("cache_read", "cache_read_input_tokens"),
    ("cache_creation", "cache_creation_input_tokens"),
)
COMMAND_RE = re.compile(r"<command-name>/?([^<\s]+)</command-name>")

# The miner (step 1): candidates for the Haiku pass, at zero model tokens.
CANDIDATE_CAP = 200
SNIPPET_CAP = 160
# The assistant turn before a correction: text blocks whole, tool inputs cut, the tail kept.
EXCERPT_CAP = 600
TOOL_INPUT_CAP = 120
# Total rule text handed to the Haiku pass, in chars.
# shortcut: a file that would pass the cap is left out whole, user files first; raise it when proposals miss project rules
RULES_TEXT_CAP = 120000
REPEAT_MIN_CHARS = 160
# Count key -> the catalogue's mining id; a candidate's kind is the id.
MINE_IDS = {"repeated": "MIN-REP", "corrections": "MIN-COR", "frustration": "MIN-FRU"}
FRUSTRATION_WORDS = ("fuck", "fucking", "wtf", "damn", "ffs", "shit", "porra", "caralho", "merda",
                     "droga", "puta", "bosta")
FRUSTRATION_RE = re.compile(rf"\b(?:{'|'.join(FRUSTRATION_WORDS)})\b", re.IGNORECASE)
# The CLI's interrupt row: a user row whose text (a str, or a text block in a list) starts so.
INTERRUPT_MARK = "[Request interrupted by user"
CORRECTION_RE = re.compile(r"(?:don't|do not|i said|again|stop|não|pare|eu disse)\b", re.IGNORECASE)
# A slash command with arguments: its args make the template; a bare command already is one.
COMMAND_TEMPLATE_RE = re.compile(r"/\S+\s+\S")
# A prompt a plugin submits in the operator's place.
PLUGIN_MESSAGE_RE = re.compile(r"The \S+ plugin sent a message:")
# 1 prompt in 2 session files this close together is 1 prompt, not a repeat.
COPY_WINDOW_S = 2

# The file checks (catalogue stages 2-3).
MD_SIZE_LINES = 200
# The CLI's startup warning "Instruction files will impact performance" fires above
# max(120,000, the per-file limit) chars in total (CLI 2.1.316).
MD_TOTAL_CHARS = 120000
MD_CAP_CHARS = 40000
IMPORT_HOPS = 4
MEM_INDEX_LINES = 200
MEM_INDEX_BYTES = 25600
NESTED_DIR_CAP = 5000
DETAIL_ITEMS = 3
ADDDIR_VAR = "CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD"
TRUTHY = ("1", "true", "yes", "on")
COMMENT_RE = re.compile(r"<!--.*?-->", re.DOTALL)
FENCE_RE = re.compile(r"^[ \t]*(`{3,}|~{3,}).*?^[ \t]*\1", re.DOTALL | re.MULTILINE)
CODE_SPAN_RE = re.compile(r"`[^`\n]*`")
IMPORT_RE = re.compile(r"(?:^|\s)@((?:[^\s\\]|\\ )+)")
FRONTMATTER_RE = re.compile(r"---[ \t]*\n(.*?)^---[ \t]*$", re.DOTALL | re.MULTILINE)
BLOCK_SCALAR_RE = re.compile(r"[>|][+-]?$")
FM_ITEM_RE = re.compile(r"-(?:\s|$)")  # a block-list item with no indent, which belongs to the key above it

# The skill and plugin checks (catalogue stages 4-7); the listing limits are the CLI's
# (2.1.316): descriptions cut at 1,536 chars, a listing budget of window x 4 chars x fraction.
SKILL_DESC_WARN = 300
AGENT_DESC_WARN_CHARS = 400
PATH_RULES_WARN_CHARS = 8000
MEM_OPEN_WARN = 5
MEM_OPEN_RE = re.compile(r"\b(open|todo|pending|due|follow-?up|unresolved)\b", re.IGNORECASE)
TOOL_SCHEMA_WARN_TOKENS = 15000
HOOK_START_WARN_CHARS = 4000
SKILL_DESC_CAP = 1536
SKILL_BUDGET_FRACTION = 0.01
CHARS_PER_TOKEN = 4
SKILL_SIZE_LINES = 500
SKILL_LATE_TOKENS = 5000
IDLE_DAYS = 14
IDLE_SESSIONS = 10
# `claude plugin details` is a fixed ~30 s wait per call (2.1.316, 0.8 s CPU): the cap sits well above it.
PLUGIN_TIMEOUT_S = 90
INJECT_EVENTS = ("SessionStart", "UserPromptSubmit")
ALWAYS_ON_RE = re.compile(r"^[ \t]*Always-on:[ \t]+~?(\d[\d,]*)[ \t]+tok\b", re.MULTILINE)

# The config checks (step 8) and doctor; CLI defaults read from the 2.1.316 binary.
MCP_OUTPUT_DEFAULT = 25000  # MAX_MCP_OUTPUT_TOKENS when unset
OUTPUT_CAP_HIGH = 32000
AGENT_DESC_WARN_TOKENS = 15000
AGENT_DESC_NEAR = 0.8
DOCTOR_CLEAN = "No installation issues found."
DOCTOR_TIMEOUT_S = 30
CONTEXT_TIMEOUT_S = 60
START_DAYS = 7
CTX_GAP_MIN = 10000  # tokens
TOOL_EVENTS = ("PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest")
HOT_EVENTS = ("PreToolUse", "PostToolUse", "PostToolUseFailure", "UserPromptSubmit", "Stop", "SubagentStop")
MODEL_HOOK_TYPES = ("prompt", "agent")
SHELL_OPS = set("|&;<>()")
FALSY = ("0", "false", "no", "off")
GIT_RULE_RE = re.compile(r"\bgit (?:commit|push|rebase|merge|branch|checkout|stash)\b|^#+[^\n]*\bgit\b",
                         re.IGNORECASE | re.MULTILINE)
COSTLY_STYLES = ("explanatory", "learning")
# A Read or Edit rule covers every tool that reads or edits files; Task is Agent's old name.
PERM_ALIASES = {"Read": ("Grep", "Glob", "LS", "NotebookRead"),
                "Edit": ("Write", "MultiEdit", "NotebookEdit"), "Task": ("Agent",), "Agent": ("Task",)}
# (settings path, its off value): background model calls that run unless turned off.
BACKGROUND_FLAGS = ((["promptSuggestionEnabled"], False), (["awaySummaryEnabled"], False),
                    (["env", "CLAUDE_CODE_DISABLE_TERMINAL_TITLE"], "1"))

# The token and subagent checks (stages 4, 9, 10); CLI keys and defaults read from the 2.1.318 binary.
CMP_HABITS_PROMPTS = 300
CACHE_HEALTHY = 0.8
SPIKE_FACTOR = 10
TTL_LONG_S = 3600  # a cold send within the hour hits under the 1h TTL: the TTL proposals' gain
_spec = importlib.util.spec_from_file_location("econ_prices", os.path.join(os.path.dirname(__file__), "..", "..", "model-econ", "prices.py"))
_prices = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_prices)
_price = _prices.price_row("claude-opus-5-5")
TTL_WRITE_5M, TTL_WRITE_1H, TTL_READ = (_price[i] / _price[1] for i in (3, 4, 5))
TTL_NOTE = "1h cache writes bill 2x input, not 1.25x"
HAIKU_CLIFF = 100000
FORK_FIRST = 600000
SESSION_CHARS = 8  # a session id in a row: its first 8 chars; tokens.json keeps the whole id
# (settings path, CLI default) of the output caps; MAX_MCP_OUTPUT_TOKENS is a row item only (CFG-MCPOUT
# owns its edit).
OUTPUT_CAPS = ((["env", "CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS"], 25000), (["bashOutputMaxChars"], 30000),
               (["env", "MAX_MCP_OUTPUT_TOKENS"], MCP_OUTPUT_DEFAULT))
# The deck/economy/economy-scan.py values: mid-size Bash results, and the CLI
# version from which an unchanged re-read is a stub, not a full-content re-read.
BASH_MIN_CHARS = 4000
BASH_MAX_CHARS = 10000
DEDUP_VERSION = "2.1.316"
DEDUP_STUB = "File unchanged since last read"
EDIT_TOOLS = ("Edit", "Write", "MultiEdit", "NotebookEdit")

# The edits: propose, apply, undo.
SHAPE_KEYS = ("id", "check", "title", "gain_chars", "gain_tokens_est", "target", "action")
EDIT_FIELDS = {"json-set": ("file", "path", "value"), "frontmatter-set": ("file", "key", "value"),
               "replace": ("file", "find", "replace")}
PROPOSAL_ID_RE = re.compile(r"P-[A-Z][A-Z0-9-]*-\d+")  # fullmatch: a $ anchor lets a trailing newline in
BACKUP_TS_RE = re.compile(r"\d{8}-\d{6}(?:-\d+)?")
FM_KEY_RE = re.compile(r"[A-Za-z][\w-]*")
SOURCE_NOTE = "edit the source; reinstall to apply"
MANUAL_EDIT = "manual edit required"
NOT_TEXT = "the file does not read as UTF-8 text"


def window_for(model_id: str) -> int:
    # A missing or non-string model counts as the small window. Every Claude 5.x model has 1M
    # with no [1m] suffix (the transcript records a bare claude-opus-5-5); an older one needs it.
    if not isinstance(model_id, str):
        return SMALL_WINDOW
    major = CLAUDE_MAJOR_RE.search(model_id.lower())
    if "1m" in model_id.lower() or (major and int(major.group(1)) >= 5):
        return BIG_WINDOW
    return SMALL_WINDOW


def mtime(path):
    # 0 for a file deleted since it was listed: a scan runs for minutes beside live sessions.
    try:
        return os.path.getmtime(path)
    except OSError:
        return 0


def find_transcript(home, session_id):
    # The newest copy wins across project folders (resume duplicates).
    root = os.path.join(claude_dir(home), "projects")
    if not os.path.isdir(root):
        return None
    best, best_t = None, None
    for path in glob.glob(os.path.join(root, "**", glob.escape(session_id) + ".jsonl"), recursive=True):
        try:
            t = os.path.getmtime(path)
        except OSError:  # deleted or rotated since the glob
            continue
        if best is None or t > best_t:
            best, best_t = path, t
    return best


def usage_rows(path):
    # (model, used) per assistant row carrying a usage dict, in file order.
    out = []
    try:
        for _, row in transcript_lines(path):
            msg = row.get("message")
            u = msg.get("usage") if isinstance(msg, dict) else None
            if row.get("type") == "assistant" and isinstance(u, dict):
                used = (
                    (u.get("input_tokens") or 0)
                    + (u.get("cache_read_input_tokens") or 0)
                    + (u.get("cache_creation_input_tokens") or 0)
                )
                out.append((msg.get("model"), used))
    except OSError:
        return []
    return out


def settings_model(home):
    # The effective model setting: settings.local.json wins over settings.json
    # by presence; a missing or non-string model counts as none.
    for name in ("settings.local.json", "settings.json"):
        path = os.path.join(claude_dir(home), name)
        if os.path.exists(path):
            try:
                with open(path, encoding="utf-8") as f:
                    model = json.load(f).get("model")
            except (OSError, ValueError):
                return None
            return model if isinstance(model, str) else None
    return None


def gate_pct(home, session_id):
    usage = usage_rows(find_transcript(home, session_id) or "")
    if not usage:
        return {"pct": None, "absent": "transcript"}
    model, used = usage[-1]
    window = window_for(model)
    if window == SMALL_WINDOW and (
        "1m" in (settings_model(home) or "").lower()
        or any(window_for(m) == BIG_WINDOW or u > SMALL_WINDOW for m, u in usage)
    ):
        window = BIG_WINDOW
    return {"pct": round(used / window * 100, 1), "used": used, "window": window}


def walk_transcripts(home, days):
    # (path, kind) per transcript changed within `days`, sorted for a stable dedupe order.
    root = os.path.join(claude_dir(home), "projects")
    cutoff = time.time() - days * 86400
    for path in sorted(glob.glob(os.path.join(root, "**", "*.jsonl"), recursive=True)):
        try:
            if os.path.getmtime(path) < cutoff:
                continue
        except OSError:
            continue
        # Only the part below the root decides, so a home path naming "subagents" cannot.
        yield path, "subagent" if "/subagents/" in path[len(root):] else "main"


def _bump(counts, name):
    if isinstance(name, str) and name:
        counts[name] = counts.get(name, 0) + 1


def agent_type(path):
    # A subagent transcript's agentType, from the .meta.json the CLI writes beside it (2.1.316).
    meta = load_json(path[: -len(".jsonl")] + ".meta.json")
    kind = meta.get("agentType") if isinstance(meta, dict) else None
    return kind if isinstance(kind, str) and kind else "unknown"


def mcp_server(tool):
    # The server part of an mcp__<server>__<tool> name.
    return tool[len("mcp__"):].split("__", 1)[0]


def mcp_tool_name(server):
    # A configured server name as its tools carry it: the CLI maps [^a-zA-Z0-9_-] to _.
    return re.sub(r"[^A-Za-z0-9_-]", "_", server)


def injected_text(att):
    # What a hook row added to the context: plain stdout is the row's content; a JSON
    # reply's additionalContext (shown in a row of its own) is read from its stdout.
    content = str(att.get("content") or "")
    try:
        reply = json.loads(att.get("stdout") or "")
    except (TypeError, ValueError):
        return content
    out = reply.get("hookSpecificOutput") if isinstance(reply, dict) else None
    extra = out.get("additionalContext") if isinstance(out, dict) else None
    return content + (extra if isinstance(extra, str) else "")


def gap_s(start, end):
    # Seconds from start to end; 0 when either is missing or they do not compare (naive vs aware).
    try:
        return (end - start).total_seconds() if start and end else 0
    except TypeError:
        return 0


def aggregate(files):
    # Usage counts once per message.id across every file (resume copies) and within
    # one file (parallel tool calls share an id). Input-side sums are exact; output
    # is the last row seen per id (rows carry a growing placeholder): a lower bound.
    # Per file also: each new usage row's [cache_creation, cause] (a cache miss's compaction, idle gap
    # over the cache lifetime or model switch before it, else None; "new content" for no miss), the
    # [gap, cache_creation] of each cold send (a cache miss after a gap over the previous call's cache
    # lifetime; main: a typed prompt's gap, as economy-scan; subagent: any turn's), the first row's input-side
    # sizes, the largest row used and the last model. toolcaps holds the economy-scan metrics.
    agg = {"files": {}, "input": 0, "cache_read": 0, "cache_creation": 0, "output": 0,
           "output_est": True, "sessions": 0, "prompts": 0,
           "skill_calls": {}, "slash_uses": {}, "agent_calls": {}, "tool_calls": {}, "hook_bytes": {},
           "start_hooks": {}, "mcp_agents": {}, "mcp_big": [],
           "toolcaps": {"bash_mid": {"main": 0, "subagent": 0}, "tool_chars": 0, "reread_full_n": 0,
                        "reread_full_chars": 0, "reread_stub_n": 0}}
    seen, calls, users, sessions, hooks, mcp_ids, results = set(), set(), set(), set(), set(), set(), set()
    out, owner, recs = {}, {}, {}
    caps = agg["toolcaps"]
    for path, kind in files:
        if kind == "main":
            sessions.add(os.path.basename(path))  # one id in two folders is one session
        who = "main" if kind == "main" else agent_type(path)
        per = agg["files"][path] = {"kind": kind, "input": 0, "cache_read": 0,
                                    "cache_creation": 0, "output": 0, "prompts": 0, "agent": who,
                                    "model": None, "first": None, "used_max": 0, "cc_rows": [], "cold": []}
        last, idle, pending, compacted, reads = None, 0, None, False, {}
        prompt, ttl = 0, COLD_GAP_S  # the previous counted call's prompt and cache lifetime
        for row in iter_rows(path):
            stamp = ts_parse(row["timestamp"]) if isinstance(row.get("timestamp"), str) else None
            if row.get("type") == "system" and row.get("subtype") == "compact_boundary":
                compacted = True
            if kind != "main" and isinstance(row.get("agentType"), str) and row["agentType"]:
                who = per["agent"] = row["agentType"]  # a row's own agentType beats the .meta.json
            gap = gap_s(last, stamp) if row.get("type") == "user" else 0
            idle = max(idle, gap)
            if kind != "main" and gap > COLD_GAP_S:
                pending = gap
            att, uid = row.get("attachment"), row.get("uuid")
            if (row.get("type") == "attachment" and isinstance(att, dict)
                    and att.get("type") == "hook_success" and att.get("hookEvent") in INJECT_EVENTS
                    and not (uid and uid in hooks)):
                if uid:
                    hooks.add(uid)  # a resume copy of the row counts once
                text = injected_text(att)
                n = len(text.encode("utf-8"))
                if text and att["hookEvent"] == "SessionStart":
                    session = agg["start_hooks"].setdefault(os.path.basename(path), {})
                    command = str(att.get("command"))
                    session[command] = max(session.get(command, 0), len(text))  # 1 event: a session can start many times
                if n:
                    slot = agg["hook_bytes"].setdefault(str(att.get("command")), [0, 0])
                    slot[0] += n
                    slot[1] += 1
                continue
            msg = row.get("message")
            if not isinstance(msg, dict):
                continue
            if row.get("type") == "assistant":
                mid, u, model = msg.get("id"), msg.get("usage"), msg.get("model")
                model = model if isinstance(model, str) and not model.startswith("<") else None  # <synthetic>
                if mid and isinstance(u, dict):
                    if mid not in seen:
                        seen.add(mid)
                        owner[mid] = path
                        sizes = []  # input, cache_read, cache_creation
                        for key, field in TOKEN_FIELDS:
                            n = u.get(field) or 0
                            sizes.append(n)
                            per[key] += n
                            agg[key] += n
                        if sum(sizes):
                            missed = cache_missed(prompt, u)
                            cause = ("new content" if not missed
                                     else "compaction" if compacted
                                     else f"idle {int(idle)} s" if idle > ttl
                                     else "model switch" if model and per["model"] and model != per["model"]
                                     else None)
                            per["cc_rows"].append([sizes[2], cause])
                            per["first"] = per["first"] or sizes
                            per["used_max"] = max(per["used_max"], sum(sizes))
                            if missed and pending is not None and pending > ttl:
                                per["cold"].append([int(pending), sizes[2]])
                            pending, compacted = None, False
                            prompt, ttl = sum(sizes), cache_ttl_s(u, ttl)
                    out[mid] = u.get("output_tokens") or 0
                per["model"] = model or per["model"]
                if stamp and is_real_row(msg):
                    last, idle = stamp, 0
                for b in msg.get("content") or []:
                    # A call counts once by its own tool_use id: parallel calls share
                    # the message id, resume copies keep the tool_use id.
                    if not isinstance(b, dict) or b.get("type") != "tool_use" or not b.get("id"):
                        continue
                    if b["id"] in calls:
                        continue
                    calls.add(b["id"])
                    inp = b.get("input") if isinstance(b.get("input"), dict) else {}
                    _bump(agg["tool_calls"], b.get("name"))
                    if str(b.get("name")).startswith("mcp__"):
                        mcp_ids.add(b["id"])
                        _bump(agg["mcp_agents"].setdefault(mcp_server(b["name"]), {}), who)
                    if b.get("name") == "Skill":
                        _bump(agg["skill_calls"], inp.get("skill"))
                    elif b.get("name") in ("Agent", "Task"):
                        _bump(agg["agent_calls"], inp.get("subagent_type") or "unknown")
                    elif b.get("name") == "Read":
                        # a re-read: the path was read in this file and not edited since (economy-scan)
                        target = inp.get("file_path") or ""
                        recs[b["id"]] = ("Read", target, target in reads and not reads[target])
                    elif b.get("name") == "Bash":
                        recs[b["id"]] = ("Bash", None, False)
                    elif b.get("name") in EDIT_TOOLS:
                        target = inp.get("file_path") or inp.get("notebook_path") or ""
                        if target in reads:
                            reads[target] = True
            elif row.get("type") == "user" and isinstance(msg.get("content"), list):
                for b in msg["content"]:
                    result = isinstance(b, dict) and b.get("type") == "tool_result"
                    tid = b.get("tool_use_id") if result else None
                    if tid in mcp_ids:
                        mcp_ids.discard(tid)  # a resume copy of the result counts once
                        n = len(result_text(b.get("content")))
                        if n > MCP_OUTPUT_DEFAULT * CHARS_PER_TOKEN:
                            agg["mcp_big"].append(n)
                    if not tid or tid in results:
                        continue
                    results.add(tid)
                    text = result_text(b.get("content"))
                    caps["tool_chars"] += len(text)
                    tool, target, reread = recs.pop(tid, (None, None, False))
                    if tool == "Bash" and BASH_MIN_CHARS < len(text) <= BASH_MAX_CHARS:
                        caps["bash_mid"][kind] += 1
                    elif tool == "Read" and not b.get("is_error"):
                        if reread and version_at_least(row.get("version"), DEDUP_VERSION):
                            stub = text.startswith(DEDUP_STUB)
                            caps["reread_stub_n" if stub else "reread_full_n"] += 1
                            caps["reread_full_chars"] += 0 if stub else len(text)
                        reads[target] = False
            elif row.get("type") == "user" and isinstance(msg.get("content"), str):
                uid = row.get("uuid")
                if uid in users:
                    continue
                if uid:
                    users.add(uid)
                text = msg["content"]
                command = COMMAND_RE.search(text)
                if command:
                    _bump(agg["slash_uses"], command.group(1))
                elif not row.get("isMeta") and not text.startswith("<"):
                    per["prompts"] += 1
                    agg["prompts"] += 1
                    if kind == "main" and gap > COLD_GAP_S:
                        pending = gap
    for mid, n in out.items():
        agg["files"][owner[mid]]["output"] += n
        agg["output"] += n
    agg["sessions"] = len(sessions)
    return agg


def normalize_template(text):
    # Path-like runs first (they hold digits): a token with a slash after its first
    # character, so a leading "/command" name survives.
    text = re.sub(r"\S+", lambda m: "P" if re.search(r"[/\\]", m.group()[1:]) else m.group(), text)
    return re.sub(r"\s+", " ", re.sub(r"\d+", "#", text)).strip()


def not_typed(text):
    # A built-in slash command or a plugin's message: text the operator did not write as a prompt.
    # A repeat of a built-in command is a setting, never a skill.
    command = re.match(r"/(\S+)", text)
    return bool(command and command.group(1) in BUILTIN or PLUGIN_MESSAGE_RE.match(text))


def typed_prompts(home, days):
    # (session, epoch, text, after_interrupt, cwd, excerpt) per typed prompt: main transcripts
    # filtered like economy-scan (isMeta rows and "<"-prefixed texts never count),
    # then the history.jsonl entries no transcript already holds. The excerpt is the
    # assistant rows since the previous typed prompt; a history row has none.
    out, uuids, held = [], set(), set()
    for path, kind in walk_transcripts(home, days):
        if kind != "main":
            continue  # a subagent's user rows are the dispatcher's words, not the operator's
        session = os.path.basename(path)[: -len(".jsonl")]
        interrupted, blocks = False, []
        for row in iter_rows(path):
            msg = row.get("message")
            if row.get("type") not in ("user", "assistant") or not isinstance(msg, dict):
                continue
            after, text = interrupted, msg.get("content")
            marker = row.get("type") == "user" and (
                isinstance(text, str) and text.startswith(INTERRUPT_MARK)
                or isinstance(text, list) and any(
                    isinstance(b, dict) and b.get("type") == "text"
                    and str(b.get("text", "")).startswith(INTERRUPT_MARK) for b in text))
            interrupted = marker or (row.get("type") == "assistant" and text == [])
            # The buffer an excerpt reads: text blocks whole, tool calls as name plus the
            # input cut at TOOL_INPUT_CAP, other block types nothing. An interrupt row
            # keeps it; only a typed prompt flushes it.
            if row.get("type") == "assistant":
                if isinstance(text, list):
                    for b in text:
                        if not isinstance(b, dict):
                            continue
                        if b.get("type") == "text" and isinstance(b.get("text"), str) and b["text"]:
                            blocks.append(b["text"])
                        elif b.get("type") == "tool_use":
                            blocks.append(f"{b.get('name')}: {json.dumps(b.get('input'))[:TOOL_INPUT_CAP]}")
                continue
            # A `claude -p` run (entrypoint sdk-*) and a compact summary hold tool text, not typed text.
            if (marker or not isinstance(text, str) or not text.strip()
                    or row.get("isMeta") or text.startswith("<") or row.get("isCompactSummary")
                    or str(row.get("entrypoint", "")).startswith("sdk")):
                continue
            # A typed prompt ends the turn, a resume copy too, so the buffer flushes first.
            excerpt, blocks = "\n".join(blocks)[-EXCERPT_CAP:], []
            if not_typed(text):
                continue  # a plugin's message ends a turn too
            uid = row.get("uuid")
            if uid in uuids:
                continue  # a resume copy of a row already seen
            if uid:
                uuids.add(uid)
            when = ts_parse(row.get("timestamp"))
            cwd = row.get("cwd")
            out.append((session, when.timestamp() if when else None, text, after,
                        cwd if isinstance(cwd, str) and cwd else None, excerpt))
            held.add((session, text.strip()))
    history = os.path.join(claude_dir(home), "history.jsonl")
    if os.path.exists(history):
        cutoff = time.time() - days * 86400
        for row in iter_rows(history):
            text, ms, session = row.get("display"), row.get("timestamp"), row.get("sessionId")
            if (not isinstance(text, str) or not text.strip() or text.startswith("<")
                    or not isinstance(ms, (int, float)) or ms / 1000 < cutoff or not_typed(text)
                    or (session, text.strip()) in held):
                continue
            project = row.get("project")
            out.append((session, ms / 1000, text, False,
                        project if isinstance(project, str) and project else None, ""))
    return out


def two_sessions_within(occurrences, span):
    # True when 2+ sessions fall inside one `span`-second window; occurrences are
    # (epoch, session) sorted by time.
    lo = 0
    counts = {}
    for at, session in occurrences:
        counts[session] = counts.get(session, 0) + 1
        while at - occurrences[lo][0] > span:
            left = occurrences[lo][1]
            counts[left] -= 1
            if not counts[left]:
                del counts[left]
            lo += 1
        if len(counts) >= 2:
            return True
    return False


def drop_copies(occurrences):
    # Occurrences (epoch, session, text) sorted by time, without the copies another session
    # file holds within COPY_WINDOW_S of the kept one.
    kept = []
    for o in occurrences:
        if not (kept and o[1] != kept[-1][1] and o[0] - kept[-1][0] <= COPY_WINDOW_S):
            kept.append(o)
    return kept


def mine(home, days, run_dir):
    # Counts by kind (whole, before the cap) and candidates.json in run_dir: repeated
    # templates first, then corrections, newest first in each kind. Frustration only counts:
    # the mining pass has no use for it, so it stays out of candidates.json and the floor.
    hits, groups = [], {}
    for session, at, text, after, cwd, excerpt in typed_prompts(home, days):
        text = text.strip()
        if at is not None and (len(text) >= REPEAT_MIN_CHARS or COMMAND_TEMPLATE_RE.match(text)):
            groups.setdefault(normalize_template(text), []).append((at, session, text))
        if after or CORRECTION_RE.match(text):
            hits.append(("MIN-COR", session, at, text, cwd, excerpt))
        letters = [c for c in text if c.isalpha()]
        if (FRUSTRATION_RE.search(text) or "!!!" in text
                or (len(letters) >= 20 and all(c.isupper() for c in letters))):
            hits.append(("MIN-FRU", session, at, text, None, ""))
    for occurrences in groups.values():
        occurrences.sort(key=lambda o: o[0])
        occurrences = drop_copies(occurrences)
        if two_sessions_within([(at, session) for at, session, _ in occurrences], days * 86400):
            at, session, text = occurrences[-1]
            hits.append(("MIN-REP", session, at, text, None, ""))
    order = list(MINE_IDS.values())
    hits.sort(key=lambda h: (order.index(h[0]), -(h[2] or 0)))
    counts = {key: sum(h[0] == kind for h in hits) for key, kind in MINE_IDS.items()}
    hits = [h for h in hits if h[0] != "MIN-FRU"]
    entries = []
    for kind, session, at, text, cwd, excerpt in hits[:CANDIDATE_CAP]:
        entry = {"kind": kind, "session": session,
                 "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(at)) if at is not None else None,
                 "snippet": text[:SNIPPET_CAP]}
        if kind == "MIN-COR":  # the excerpt and cwd feed the rule check; the other kinds keep their keys
            entry["cwd"], entry["excerpt"] = cwd, excerpt
        entries.append(entry)
    with open(os.path.join(run_dir, "candidates.json"), "w", encoding="utf-8") as f:
        os.fchmod(f.fileno(), 0o600)
        json.dump(entries, f)
    return {"candidates": len(hits), **counts}


def rule_files(home, run_dir):
    # One entry per rule file the rule check may cite or edit, {"path", "scope", "text"}:
    # the user set (the files.json paths, then the path-scoped user rules), then per distinct
    # cwd of the MIN-COR entries the project CLAUDE.md files. One realpath once, the first
    # scope wins; a file md_text cannot read is skipped. Written to <run_dir>/rules.json.
    seen, out = set(), []

    def add(path, scope):
        if not isinstance(path, str) or not os.path.isabs(path) or os.path.realpath(path) in seen:
            return
        text = md_text(path)
        if text is None:
            return
        seen.add(os.path.realpath(path))
        out.append({"path": path, "scope": scope, "text": text})

    files = load_json(os.path.join(run_dir, "files.json"))
    for e in (files if isinstance(files, list) else []):
        if isinstance(e, dict):
            add(e.get("path"), "user")
    for path in loaded_files(home)[2]:
        add(path, "user")
    cands = load_json(os.path.join(run_dir, "candidates.json"))
    cwds = []
    for c in (cands if isinstance(cands, list) else []):
        cwd = c.get("cwd") if isinstance(c, dict) else None
        if isinstance(cwd, str) and cwd and cwd not in cwds:
            cwds.append(cwd)
    for cwd in cwds:
        own = os.path.join(cwd, "CLAUDE.md")
        for path in ([own] if os.path.isfile(own) else []) + ancestor_mds(cwd):
            add(path, "project")
    # shortcut: a project's .claude/rules/ files are left out of v1; add them when a setup keeps rules there
    kept, total = [], 0
    for e in out:
        if total + len(e["text"]) > RULES_TEXT_CAP:
            continue  # left out whole, the user files' earlier place in `out` keeps them first
        kept.append(e)
        total += len(e["text"])
    with open(os.path.join(run_dir, "rules.json"), "w", encoding="utf-8") as f:
        json.dump(kept, f)
    return kept


def disp(home, path):
    # A path under the home as ~/..., the form targets and the source map use.
    rel = os.path.relpath(path, home)
    return path if rel == ".." or rel.startswith(".." + os.sep) else "~/" + rel


def md_text(path):
    # The text as loaded: <!-- --> blocks are stripped before injection, so they are free.
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return COMMENT_RE.sub("", f.read())
    except OSError:
        return None


def frontmatter(text):
    # Top-level `key: value` pairs (raw strings) of a leading --- block; {} without one. An
    # indented continuation (a folded or literal block, a list item) joins its key's value, and so
    # does a list item with no indent under a key with no inline value.
    m = FRONTMATTER_RE.match(text)
    out, key, bare = {}, None, False
    for line in m.group(1).splitlines() if m else ():
        kv = re.match(r"([A-Za-z][\w-]*)[ \t]*:[ \t]*(.*)$", line)
        if kv:
            key, value = kv.groups()
            bare = not value.strip()
            out[key] = "" if BLOCK_SCALAR_RE.match(value.strip()) else value
        elif key and line.strip() and (line[:1] in (" ", "\t") or bare and FM_ITEM_RE.match(line)):
            out[key] = f"{out[key]} {line.strip()}".strip()
    return out


def md_imports(text, base, home):
    # Existing files named by @path outside code blocks and spans; ~ is the --home.
    out = []
    for m in IMPORT_RE.finditer(CODE_SPAN_RE.sub("", FENCE_RE.sub("", text))):
        ref = m.group(1).replace("\\ ", " ")
        if ref.startswith("~/"):
            ref = os.path.join(home, ref[2:])
        path = os.path.normpath(os.path.join(base, ref))  # join keeps an absolute ref
        if os.path.isfile(path):
            out.append(path)
    return out


def loaded_files(home):
    # The always-loaded set: the user CLAUDE.md, CLAUDE.local.md, AGENTS.md and unscoped
    # rules, each @import followed up to IMPORT_HOPS hops and counted once (a loop ends at
    # the visited set). Returns (entries in load order, unscoped rules, scoped rules).
    claude = claude_dir(home)
    rules, scoped = [], []
    for path in sorted(glob.glob(os.path.join(glob.escape(claude), "rules", "**", "*.md"), recursive=True)):
        (scoped if "paths" in frontmatter(md_text(path) or "") else rules).append(path)
    entries, seen = [], set()

    def visit(path, depth, parent):
        key = os.path.realpath(path)
        text = None if key in seen else md_text(path)
        if text is None:
            return 0
        seen.add(key)
        entry = {"path": path, "lines": len(text.splitlines()), "chars": len(text), "imported_by": parent}
        entries.append(entry)
        cost = len(text)
        if depth < IMPORT_HOPS:
            for child in md_imports(text, os.path.dirname(path), home):
                cost += visit(child, depth + 1, path)
        entry["cost_chars"] = cost  # its own chars plus the imports it pulled in first
        return cost

    for path in [os.path.join(claude, n) for n in ("CLAUDE.md", "CLAUDE.local.md", "AGENTS.md")] + rules:
        if os.path.isfile(path):
            visit(path, 0, None)
    return entries, rules, scoped


def nested_mds(cwd):
    # CLAUDE.md files below the cwd (they load on demand); dot dirs and node_modules pruned.
    # shortcut: the walk stops after NESTED_DIR_CAP dirs; raise it if a big tree hides files.
    out = []
    for n, (d, dirs, names) in enumerate(os.walk(cwd)):
        if n >= NESTED_DIR_CAP:
            break
        dirs[:] = sorted(x for x in dirs if not x.startswith(".") and x != "node_modules")
        if n and "CLAUDE.md" in names:
            out.append(os.path.join(d, "CLAUDE.md"))
    return out


def ancestor_mds(cwd):
    # CLAUDE.md files in the dirs above the cwd, nearest first (each loads every session).
    out, d = [], os.path.dirname(os.path.normpath(cwd))
    while True:
        if os.path.isfile(os.path.join(d, "CLAUDE.md")):
            out.append(os.path.join(d, "CLAUDE.md"))
        if os.path.dirname(d) == d:
            return out
        d = os.path.dirname(d)


def truthy(value):
    return value is not None and str(value).strip().lower() in TRUTHY


def join_detail(items):
    # A summary row names at most DETAIL_ITEMS entries; the proposals carry each one.
    extra = len(items) - DETAIL_ITEMS
    return "; ".join(items[:DETAIL_ITEMS]) + (f"; +{extra} more" if extra > 0 else "")


def proposal(check, n, title, gain_chars, target, action, edit=None, loads=None):
    # The Global Constraints proposal shape; `edit` only when a mechanical kind fits, `loads` only
    # when the gain sums that many loads (spawns, cold sends) in the window, so `list` ranks per load.
    p = {"id": f"P-{check}-{n}", "check": check, "title": title, "gain_chars": gain_chars,
         "gain_tokens_est": gain_chars // 4, "target": target, "action": action}
    if edit:
        p["edit"] = edit
    if loads is not None:
        p["loads"] = loads
    return p


def check_files(ctx):
    # MD-*, MEM-INDEX, ADDDIR-MD and AGENTS-MD rows and proposals in catalogue order;
    # files.json lists the always-loaded set for the Explore pass. Only MD-EXCLUDE has a
    # mechanical edit; the other proposals are manual edits.
    home, settings = ctx["home"], ctx["settings"]
    claude = claude_dir(home)
    entries, rules, scoped = loaded_files(home)
    rows, props = [], []

    def rel(path):
        return disp(home, path)

    def found(check, items, count=None):
        rows.append({"id": check, "found": len(items) if count is None else count,
                     "detail": join_detail(items)})

    big = [e for e in entries if e["lines"] > MD_SIZE_LINES]
    if big:
        found("MD-SIZE", [f"{rel(e['path'])}: {e['lines']} lines" for e in big])
    for n, e in enumerate(big, 1):
        tail = "".join((md_text(e["path"]) or "").splitlines(True)[MD_SIZE_LINES:])
        props.append(proposal("MD-SIZE", n, f"trim {rel(e['path'])} below {MD_SIZE_LINES} lines",
                              len(tail), rel(e["path"]), "trim"))
    total = sum(e["chars"] for e in entries)
    if entries:
        found("MD-TOTAL", [f"{len(entries)} files, {total} chars, ~{total // 4} tokens"], len(entries))
    if total > MD_TOTAL_CHARS:
        top = max(entries, key=lambda e: e["chars"])
        props.append(proposal("MD-TOTAL", 1, f"move {total - MD_TOTAL_CHARS} chars out of the always-loaded "
                              "files", total - MD_TOTAL_CHARS, rel(top["path"]), "split"))
    # Imports load with their parent and save nothing: a row, never a proposal.
    imported = [e for e in entries if e["imported_by"]]
    if imported:
        found("MD-IMPORT", [f"{rel(e['path'])}: +{e['cost_chars'] - e['chars']} chars imported"
                            for e in entries if not e["imported_by"] and e["cost_chars"] > e["chars"]],
              len(imported))
    unscoped = [e for e in entries if e["path"] in rules and not deck_rule(home, e["path"])]
    scoped_sizes = [(p, len(md_text(p) or "")) for p in scoped]
    scoped_total = sum(size for _, size in scoped_sizes)
    if unscoped or scoped_sizes:
        details = [rel(e["path"]) for e in unscoped]
        if scoped_sizes:
            details.append(f"path-scoped total: {scoped_total} chars")
            details.extend(f"{rel(p)}: {size} chars" for p, size in scoped_sizes)
        rows.append(check_row("MD-PATHS", ["; ".join(details)], len(unscoped) + len(scoped_sizes)))
    for n, e in enumerate(unscoped, 1):
        props.append(proposal("MD-PATHS", n, f"scope {rel(e['path'])} with a paths: key",
                              e["cost_chars"], rel(e["path"]), "add paths"))
    if scoped_total > PATH_RULES_WARN_CHARS:
        props.append(proposal("MD-PATHS", len(unscoped) + 1, "shorten path-scoped rules: after the first matching "
                              "file read they stay in context until /compact", scoped_total - PATH_RULES_WARN_CHARS,
                              rel(max(scoped_sizes, key=lambda item: item[1])[0]), "shorten rules"))
    capped = [(p, len(t)) for p, t in ((p, md_text(p)) for p in scoped + nested_mds(ctx["cwd"]))
              if t is not None and len(t) > MD_CAP_CHARS]
    if capped:
        found("MD-CAP", [f"{rel(p)}: {chars} chars" for p, chars in capped])
    for n, (path, chars) in enumerate(capped, 1):
        props.append(proposal("MD-CAP", n, f"split {rel(path)}: the {chars - MD_CAP_CHARS} chars past the "
                              f"{MD_CAP_CHARS}-char cap never load", 0, rel(path), "split"))

    def globs(conf):
        v = conf.get("claudeMdExcludes") if isinstance(conf, dict) else None
        return v if isinstance(v, list) and all(isinstance(g, str) for g in v) else None

    names = ("settings.json", "settings.local.json")
    # The project's own settings are only read here: an edit never targets them.
    confs = [settings.get(n) for n in names] + [load_json(os.path.join(d, ".claude", n)) for n in names
                                                for d in {str(ctx["cwd"]), str(project_root(ctx["cwd"]))}]
    known = [g for conf in confs for g in globs(conf) or []]
    above = [p for p in ancestor_mds(ctx["cwd"])
             if not any(p == g or fnmatch.fnmatchcase(p, g) for g in known)]
    if above:
        found("MD-EXCLUDE", [rel(p) for p in above])
        target = os.path.join(claude, "settings.json")
        old = settings.get("settings.json", {}).get("claudeMdExcludes")
        edit = None
        # shortcut: the absolute path is the glob; a path holding glob metacharacters needs escaping.
        if "settings.json" not in ctx["absent"] and (old is None or globs(settings["settings.json"]) is not None):
            edit = {"kind": "json-set", "file": target, "path": ["claudeMdExcludes"],
                    "value": list(dict.fromkeys((old or []) + above)), "old": old}
        props.append(proposal("MD-EXCLUDE", 1, f"exclude {len(above)} CLAUDE.md file(s) above the cwd",
                              sum(len(md_text(p) or "") for p in above), rel(target),
                              "set claudeMdExcludes", edit))
    mem, open_items = [], []
    for path in sorted(glob.glob(os.path.join(glob.escape(claude), "projects", "*", "memory", "MEMORY.md"))):
        try:
            with open(path, "rb") as f:
                raw = f.read()
        except OSError:
            continue
        index = raw.decode("utf-8", "replace").splitlines()
        lines = len(index)
        matches = [str(i) for i, line in enumerate(index, 1) if MEM_OPEN_RE.search(line)]
        if len(matches) > MEM_OPEN_WARN:
            open_items.append((path, matches))
        if lines > MEM_INDEX_LINES or len(raw) > MEM_INDEX_BYTES:
            mem.append((path, lines, len(raw)))
    if mem:
        found("MEM-INDEX", [f"{rel(p)}: {lines} lines, {size} bytes" for p, lines, size in mem])
    for n, (path, _, _) in enumerate(mem, 1):
        props.append(proposal("MEM-INDEX", n, f"shrink {rel(path)} below {MEM_INDEX_LINES} lines and "
                              f"{MEM_INDEX_BYTES} bytes: the rest never loads", 0, rel(path), "shrink rows"))
    if open_items:
        rows.append(check_row("MEM-OPEN", ["; ".join(f"{rel(p)}: lines {', '.join(matches)}" for p, matches in open_items)],
                              sum(len(matches) for _, matches in open_items)))
        for n, (p, _) in enumerate(open_items, 1):
            props.append(proposal("MEM-OPEN", n, "move open items to the issue tracker or backlog; keep the index "
                                  "for rules", 0, rel(p), "move open items"))
    where = []
    for name in ("settings.json", "settings.local.json"):
        env = settings.get(name, {}).get("env")
        if isinstance(env, dict) and truthy(env.get(ADDDIR_VAR)):
            where.append(rel(os.path.join(claude, name)))
    if truthy(ctx["env"].get(ADDDIR_VAR)):
        where.append("the environment")
    if where:
        found("ADDDIR-MD", [f"{ADDDIR_VAR} set in {w}" for w in where], 1)
        props.append(proposal("ADDDIR-MD", 1, f"unset {ADDDIR_VAR}", 0, where[0], "unset"))
    main_md, agents_md = os.path.join(claude, "CLAUDE.md"), os.path.join(claude, "AGENTS.md")
    if os.path.isfile(main_md) and os.path.isfile(agents_md):
        found("AGENTS-MD", [f"{rel(main_md)} and {rel(agents_md)} both load"])
        gain = next((e["chars"] for e in entries if e["path"] == agents_md), 0)
        props.append(proposal("AGENTS-MD", 1, f"keep one: fold {rel(agents_md)} into {rel(main_md)}",
                              gain, rel(agents_md), "merge"))
    with open(os.path.join(ctx["run_dir"], "files.json"), "w", encoding="utf-8") as f:
        json.dump(entries, f)
    return rows, props


def clean(value):
    # A frontmatter scalar without its quotes.
    return (value or "").strip().strip("\"'")


def check_row(check, items, count=None):
    return {"id": check, "found": len(items) if count is None else count, "detail": join_detail(items)}


def load_json(path):
    # The parsed file, or None when it is missing or does not parse.
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def json_strings(node):
    # Every string inside a parsed JSON value.
    if isinstance(node, str):
        yield node
    elif isinstance(node, (dict, list)):
        for value in node.values() if isinstance(node, dict) else node:
            yield from json_strings(value)


def setting(settings, key):
    # A top-level settings key; settings.local.json wins over settings.json by presence.
    for name in ("settings.local.json", "settings.json"):
        if key in settings.get(name, {}):
            return settings[name][key]
    return None


def settings_edit(ctx, name, path, value):
    # A json-set edit of the settings file `name` with the scan-time value as old; None when the
    # file did not parse or a key on the way holds no object (the edit would clobber it).
    if name in ctx["absent"]:
        return None
    node = ctx["settings"].get(name, {})
    for key in path[:-1]:
        node = node.get(key, {})
        if not isinstance(node, dict):
            return None
    return {"kind": "json-set", "file": settings_paths(ctx["home"], ctx["cwd"])[name], "path": path,
            "value": value, "old": node.get(path[-1])}


def plugin_state(ctx):
    # (installed plugin id -> install path or None, enabled installed plugin id -> the settings
    # file whose enabledPlugins wins). installed_plugins.json is read by presence; one that does
    # not parse is an absent row. Kept in ctx: the skill and plugin checks share it.
    if "plugins" not in ctx:
        path = os.path.join(claude_dir(ctx["home"]), "plugins", "installed_plugins.json")
        installed, enabled = {}, {}
        if os.path.exists(path):
            data = load_json(path)
            plugins = data.get("plugins") if isinstance(data, dict) else None
            if isinstance(plugins, dict):
                for pid, entries in plugins.items():
                    paths = [e.get("installPath") for e in entries if isinstance(e, dict)] \
                        if isinstance(entries, list) else []
                    installed[pid] = next((p for p in paths if isinstance(p, str)), None)
            else:
                ctx["absent"].append("plugins/installed_plugins.json")
        for name in ("settings.json", "settings.local.json"):
            value = ctx["settings"].get(name, {}).get("enabledPlugins")
            if isinstance(value, dict):
                enabled.update({pid: name if on is True else None for pid, on in value.items()})
        ctx["plugins"] = (installed, {pid: name for pid, name in enabled.items()
                                      if name and pid in installed})
    return ctx["plugins"]


def project_root(cwd):
    here = Path(cwd)
    return next((p for p in (here, *here.parents) if (p / ".git").exists()), here)


def skill_entries(ctx):
    # The skills that load: <home>/.claude/skills/*/SKILL.md, then the plugin skills under an
    # enabled plugin's install path, in the plugin cache or elsewhere (an older version never loads).
    claude = claude_dir(ctx["home"])
    installed, enabled = plugin_state(ctx)
    roots = {os.path.normpath(installed[pid]) + os.sep: pid for pid in enabled if installed[pid]}
    user = sorted(glob.glob(os.path.join(glob.escape(claude), "skills", "*", "SKILL.md")))
    paths = [(p, None, "user") for p in user]
    project = project_root(ctx["cwd"]) / ".claude" / "skills"
    paths.extend((str(p), None, "project") for p in sorted(project.glob("*/SKILL.md")) if str(p) not in user)
    found = {path: pid for root, pid in roots.items() if os.path.isabs(root)
             for path in glob.glob(os.path.join(glob.escape(root), "**", "skills", "*", "SKILL.md"), recursive=True)}
    paths.extend((path, found[path], "plugin") for path in sorted(found))
    calls, slash = ctx["agg"]["skill_calls"], ctx["agg"]["slash_uses"]
    out = []
    for path, pid, source in paths:
        text = md_text(path)
        if text is None:
            continue
        fm, m = frontmatter(text), FRONTMATTER_RE.match(text)
        body = text[m.end() + 1:] if m else text  # past the newline that ends the closing ---
        name = clean(fm.get("name")) or os.path.basename(os.path.dirname(path))
        if pid:
            name = f"{pid.split('@')[0]}:{name}"  # a plugin skill runs as /plugin:skill
        when = clean(fm.get("when_to_use"))
        listing = clean(fm.get("description")) + (f" - {when}" if when else "")  # the CLI's listing text
        out.append({"name": name, "path": path, "plugin": pid, "source": source,
                    "description_chars": len(clean(fm.get("description"))), "listing_chars": len(listing),
                    "body_lines": len(body.splitlines()), "body_chars": len(body),
                    "tail_chars": len("".join(body.splitlines(True)[SKILL_SIZE_LINES:])),
                    "model": clean(fm.get("model")), "fork": clean(fm.get("context")) == "fork",
                    "manual_raw": fm.get("disable-model-invocation"),
                    "manual": truthy(clean(fm.get("disable-model-invocation"))),
                    "fires": calls.get(name, 0), "slash": slash.get(name, 0)})
    return out


def session_model(agg):
    # The model id of the newest main transcript's last assistant usage row.
    mains = [p for p, f in agg["files"].items() if f["kind"] == "main" and os.path.exists(p)]
    if not mains:
        return None
    models = [m for m, _ in usage_rows(max(mains, key=mtime))
              if isinstance(m, str) and not m.startswith("<")]  # <synthetic> rows ran no model
    return models[-1] if models else None


def model_base(model):
    # A model name lowercased, without a [1m]-style window suffix.
    return re.sub(r"\[[^\]]*\]$", "", model.strip().lower())


def check_skills(ctx):
    # CMP-SKILLLATE and SKILL-* rows in catalogue order. Proposals name only the operator's
    # own skills (a plugin skill is the plugin's file); SKILL-OFF and SKILL-MANUAL carry an
    # edit, the others are manual edits. skills.json lists every loaded skill.
    home, settings = ctx["home"], ctx["settings"]
    skills = skill_entries(ctx)
    rows, props = [], []

    def rel(s):
        return disp(home, s["path"])

    def own(items):
        return [s for s in items if s["source"] == "user"]

    late = [s for s in skills if s["body_chars"] // CHARS_PER_TOKEN > SKILL_LATE_TOKENS]
    if late:
        rows.append(check_row("CMP-SKILLLATE", [f"{rel(s)}: ~{s['body_chars'] // CHARS_PER_TOKEN} tokens"
                                                for s in late]))
    for n, s in enumerate(own(late), 1):
        props.append(proposal("CMP-SKILLLATE", n, f"front-load the rules of {rel(s)}: compaction keeps only "
                              f"its first {SKILL_LATE_TOKENS} tokens", 0, rel(s), "front-load"))
    fired = sorted((s for s in skills if s["fires"] + s["slash"]),
                   key=lambda s: (-s["fires"] - s["slash"], s["name"]))
    if skills:
        rows.append(check_row("SKILL-FIRE", [f"{s['name']}: {s['fires'] + s['slash']}" for s in fired]
                              or [f"none of {len(skills)} skills fired"], len(fired)))
    fraction = setting(settings, "skillListingBudgetFraction")
    if isinstance(fraction, bool) or not isinstance(fraction, (int, float)) or not 0 < fraction <= 1:
        fraction = SKILL_BUDGET_FRACTION
    budget = int(SMALL_WINDOW * CHARS_PER_TOKEN * fraction)
    over = [s for s in skills if s["listing_chars"] > SKILL_DESC_CAP]
    if skills:
        total = sum(s["listing_chars"] for s in skills)
        head = f"{len(skills)} skills, {total} listing chars of a {budget}-char budget"
        cut = [f"{rel(s)}: {s['listing_chars']} chars (cap {SKILL_DESC_CAP})" for s in over]
        ranked = sorted(skills, key=lambda s: -s["description_chars"])
        longest = [f"{s['name']} ({s['source']}): {s['description_chars']} chars" for s in ranked[:10]]
        warned = [s for s in ranked if s["description_chars"] > SKILL_DESC_WARN]
        rows.append(check_row("SKILL-LIST", [head, "; ".join(cut + longest)], len(warned)))
        for n, s in enumerate(warned, 1):
            action = "shorten description or set disable-model-invocation: true for user-only use"
            if s["source"] == "plugin":
                action = "report only: plugin description"
            elif s["source"] == "user":
                action += f'; or set skillOverrides {{"{s["name"]}": "name-only"}}'
            if n == 1:
                action += '; for long built-in descriptions (length unavailable), use skillOverrides "name-only"'
            props.append(proposal("SKILL-LIST", n, f"{s['name']} description: {s['description_chars']} chars",
                                  0, rel(s), action))
    root = project_root(ctx["cwd"])
    sizes = []
    for directory, dirs, _ in os.walk(root):
        folder = Path(directory)
        depth = len(folder.relative_to(root).parts)
        if depth and folder.name == "skills" and folder.parent.name == ".claude":
            if folder != root / ".claude" / "skills":
                for path in folder.glob("*/SKILL.md"):
                    text = md_text(path)
                    if text is not None:
                        sizes.append(len(clean(frontmatter(text).get("description"))))
            dirs.clear()
        else:
            dirs[:] = [d for d in dirs if d not in (".git", "node_modules")] if depth < 5 else []
    if sizes:
        rows.append(check_row("SKILL-NESTED", [f"{len(sizes)} nested skills, {sum(sizes)} chars of descriptions"], len(sizes)))
        props.append(proposal("SKILL-NESTED", 1, "remove stale worktrees (git worktree list, then git worktree remove) "
                              "or create worktrees outside the project tree", sum(sizes), str(root), "review worktrees"))
    big = [s for s in skills if s["body_lines"] > SKILL_SIZE_LINES]
    if big:
        rows.append(check_row("SKILL-SIZE", [f"{rel(s)}: {s['body_lines']} lines" for s in big]))
    for n, s in enumerate(own(big), 1):
        props.append(proposal("SKILL-SIZE", n, f"move the reference past line {SKILL_SIZE_LINES} of {rel(s)} "
                              "into supporting files", s["tail_chars"], rel(s), "move reference"))
    session = session_model(ctx["agg"])
    odd = [s for s in skills if session and s["model"] and s["model"].lower() != "inherit" and not s["fork"]
           and model_base(s["model"]) not in model_base(session)]  # an alias names its family: opus
    if odd:
        rows.append(check_row("SKILL-MODEL", [f"{rel(s)}: {s['model']}, session {session}" for s in odd]))
    for n, s in enumerate(own(odd), 1):
        props.append(proposal("SKILL-MODEL", n, f"align the model of {rel(s)} with the session's or add "
                              "context: fork: each activation misses the cache", 0, rel(s),
                              "align model or fork"))
    overrides = {}
    for name in ("settings.json", "settings.local.json"):
        value = settings.get(name, {}).get("skillOverrides")
        if isinstance(value, dict):
            overrides.update(value)
    # Overrides do not reach plugin skills; a skill the model never sees already costs nothing.
    off = [s for s in own(skills)
           if not s["fires"] + s["slash"] and not s["manual"] and s["name"] not in overrides]
    if off:
        rows.append(check_row("SKILL-OFF", [s["name"] for s in off]))
    target = disp(home, os.path.join(claude_dir(home), "settings.json"))
    for n, s in enumerate(off, 1):
        edit = settings_edit(ctx, "settings.json", ["skillOverrides", s["name"]], "name-only")
        props.append(proposal("SKILL-OFF", n, f"list {s['name']} by name only (skillOverrides \"name-only\", "
                              f"or \"off\"): no use in {ctx['days']} days", s["listing_chars"], target,
                              'set skillOverrides "name-only"', edit))
    manual = [s for s in own(skills) if s["slash"] and not s["fires"] and not s["manual"]]
    if manual:
        rows.append(check_row("SKILL-MANUAL", [s["name"] for s in manual]))
    for n, s in enumerate(manual, 1):
        edit = {"kind": "frontmatter-set", "file": s["path"], "key": "disable-model-invocation",
                "value": True, "old": s["manual_raw"]}
        props.append(proposal("SKILL-MANUAL", n, f"set disable-model-invocation on {rel(s)}: only "
                              f"/{s['name']} ever runs it", s["listing_chars"], rel(s),
                              "set disable-model-invocation", edit))
    with open(os.path.join(ctx["run_dir"], "skills.json"), "w", encoding="utf-8") as f:
        json.dump(skills, f)
    return rows, props


def plugin_hooks(path):
    # (every string of the plugin's hook config, whether it has parts no transcript shows:
    # hooks or LSP servers). A hook row names its command or status message, both strings
    # there. An unknown or missing install path counts as unseen parts (never idle).
    if not path or not os.path.isdir(path):
        return set(), True
    manifest = load_json(os.path.join(path, ".claude-plugin", "plugin.json"))
    manifest = manifest if isinstance(manifest, dict) else {}
    files = glob.glob(os.path.join(glob.escape(path), "hooks", "*.json"))
    strings = set(json_strings([load_json(f) for f in files] + [manifest.get("hooks")]))
    unseen = (bool(files) or "hooks" in manifest or "lspServers" in manifest
              or os.path.exists(os.path.join(path, ".lsp.json")))
    return strings, unseen


def check_plugins(ctx):
    # PLUG-* rows for the enabled installed plugins; PLUG-IDLE and PLUG-SYNC proposals carry a
    # json-set edit. A plugin whose cost is unknown is one absent row. plugins.json lists them.
    home, agg = ctx["home"], ctx["agg"]
    claude = claude_dir(home)
    installed, enabled = plugin_state(ctx)
    hooks = {pid: plugin_hooks(installed[pid]) for pid in sorted(enabled)}
    # A hook row counts for a plugin only when no other enabled plugin has the same command.
    owners = {c: [pid for pid in hooks if c in hooks[pid][0]] for c in agg["hook_bytes"]}
    # The cost calls run up to 8 at once, so the scan waits about one CLI call, not one per plugin.
    with concurrent.futures.ThreadPoolExecutor(max_workers=min(len(hooks), 8) or 1) as pool:
        costs = dict(zip(hooks, pool.map(lambda pid: plugin_cost(home, pid), hooks)))
    rows, props, entries = [], [], []
    for pid in hooks:
        name = pid.split("@")[0]
        cost = costs[pid]
        if cost is None:
            ctx["absent"].append(f"claude plugin details {pid}")
        uses = sum(n for k in ("skill_calls", "slash_uses", "agent_calls")
                   for c, n in agg[k].items() if c.startswith(name + ":"))
        uses += sum(n for t, n in agg["tool_calls"].items() if t.startswith(f"mcp__plugin_{name}_"))
        inject = [agg["hook_bytes"][c] for c, o in owners.items() if o == [pid]]
        entries.append({"id": pid, "always_on_tok": cost["always_on_tok"] if cost else None, "uses": uses,
                        "unseen_parts": hooks[pid][1], "inject_bytes": sum(v[0] for v in inject),
                        "injections": sum(v[1] for v in inject)})
    costed = sorted((e for e in entries if e["always_on_tok"] is not None),
                    key=lambda e: (-e["always_on_tok"], e["id"]))
    if costed:
        rows.append(check_row("PLUG-COST", [f"{e['id']}: ~{e['always_on_tok']} tok" for e in costed]))
    now = time.time()
    oldest = min((t for t in map(mtime, agg["files"]) if t), default=now)
    days = int((now - oldest) // 86400)
    # The /plugin "not used recently" bar: an idle verdict needs 14 days and 10 sessions of data.
    observed = days >= IDLE_DAYS and agg["sessions"] >= IDLE_SESSIONS
    idle = [e for e in entries if observed and not e["uses"] and not e["unseen_parts"]]
    if idle:
        rows.append(check_row("PLUG-IDLE", [e["id"] for e in idle]))
    for n, e in enumerate(idle, 1):
        source = enabled[e["id"]]
        props.append(proposal("PLUG-IDLE", n, f"disable {e['id']}: no use in {agg['sessions']} sessions over "
                              f"{days} days", (e["always_on_tok"] or 0) * CHARS_PER_TOKEN,
                              disp(home, os.path.join(claude, source)), "disable",
                              settings_edit(ctx, source, ["enabledPlugins", e["id"]], False)))
    injecting = sorted((e for e in entries if e["inject_bytes"]), key=lambda e: (-e["inject_bytes"], e["id"]))
    if injecting:
        rows.append(check_row("PLUG-INJECT", [f"{e['id']}: {e['inject_bytes']} bytes in {e['injections']} "
                                              "injections" for e in injecting]))
    peak = max(agg["start_hooks"].values(), key=lambda hooks: sum(hooks.values()), default={})
    if sum(peak.values()) > HOOK_START_WARN_CHARS:
        details = []
        for command, size in sorted(peak.items(), key=lambda pair: -pair[1]):
            # Commands can contain secrets; show the plugin owner and a stable identifier instead.
            label = ", ".join(owners.get(command, [])) or "hook"
            details.append(f"{label} {hashlib.sha256(command.encode()).hexdigest()[:8]}: {size} chars")
        rows.append(check_row("HOOK-START", ["; ".join(details)], len(details)))
        props.append(proposal("HOOK-START", 1, "shorten SessionStart hook output", 0, "SessionStart hooks",
                              "review injected output"))
    synced = os.path.join(claude, "plugins", "synced")
    try:
        names = os.listdir(synced)
    except OSError:
        names = []
    if names:
        detail = f"{len(names)} synced claude.ai plugin(s) in {disp(home, synced)}"
        rows.append(check_row("PLUG-SYNC", [detail], len(names)))
        if setting(ctx["settings"], "syncClaudeAiPlugins") is not False:
            props.append(proposal("PLUG-SYNC", 1, "turn off the claude.ai plugin sync", 0,
                                  disp(home, os.path.join(claude, "settings.json")),
                                  "set syncClaudeAiPlugins false",
                                  settings_edit(ctx, "settings.json", ["syncClaudeAiPlugins"], False)))
    with open(os.path.join(ctx["run_dir"], "plugins.json"), "w", encoding="utf-8") as f:
        json.dump(entries, f)
    return rows, props


def dig(node, path):
    # The value at a key path of parsed JSON; None when a key is missing or a step holds no object.
    for key in path:
        node = node.get(key) if isinstance(node, dict) else None
    return node


def flagged(ctx, path, test):
    # (the user settings files, local first, whose value at path passes test; whether the process
    # environment alone sets an env path so). The environment counts only when no file holds the key.
    files, held = [], False
    for name in ("settings.local.json", "settings.json"):
        value = dig(ctx["settings"].get(name), path)
        if value is not None:
            held = True
            if test(value):
                files.append(name)
    value = ctx["env"].get(path[-1]) if path[0] == "env" and not held else None
    return files, value is not None and test(value)


def effective(ctx, path):
    # (the value that wins at path, its settings file): settings.local.json, then settings.json,
    # then for an env path the process environment (file None).
    for name in ("settings.local.json", "settings.json"):
        value = dig(ctx["settings"].get(name), path)
        if value is not None:
            return value, name
    return (ctx["env"].get(path[-1]) if path[0] == "env" else None), None


def number(value):
    try:
        return int(str(value).strip())
    except ValueError:
        return None


def missing_paths(command, home):
    # The absolute or ~/ paths a hook command names before its first shell operator that do not
    # exist (a redirect target is no script; a $VAR path is never judged). ~ is the --home.
    lex = shlex.shlex(command, posix=True, punctuation_chars=True)
    lex.whitespace_split = True
    out = []
    try:
        for word in lex:
            if set(word) <= SHELL_OPS:
                break
            pre = next((p for p in ("~/", "$HOME/", "${HOME}/") if word.startswith(p)), None)
            path = os.path.join(home, word[len(pre):]) if pre else word
            if path.startswith("/") and "$" not in path and not os.path.exists(path):
                out.append(path)
    except ValueError:  # an unclosed quote: the command is not judged
        return []
    return out


def matcher_hits(matcher, names):
    # Whether a tool-event matcher matches an observed tool name: a plain name or a |-list names
    # whole tools, anything else is a regex; empty or * matches all, and one that does not compile
    # is never judged. Task is Agent's old name.
    if not isinstance(matcher, str) or matcher in ("", "*"):
        return True
    if re.fullmatch(r"[\w|]+", matcher):
        wanted = set(matcher.split("|"))
        return any(n in wanted or n == "Agent" and "Task" in wanted for n in names)
    try:
        rx = re.compile(matcher)
    except re.error:
        return True
    return any(rx.search(n) for n in names)


def mcp_servers(ctx):
    # Configured MCP servers in load order: ~/.claude.json user scope, its cwd project scope, then the
    # cwd's .mcp.json. Only names, places and flags: a server's config can hold a secret.
    settings, cwd = ctx["settings"], ctx["cwd"]
    disabled = set()
    for value in (dig(settings.get(".claude.json"), ["projects", cwd, "disabledMcpServers"]),
                  dig(settings.get("settings.json"), ["disabledMcpjsonServers"]),
                  dig(settings.get("settings.local.json"), ["disabledMcpjsonServers"])):
        if isinstance(value, list):
            disabled.update(v for v in value if isinstance(v, str))
    out = []
    for name, path in ((".claude.json", ["mcpServers"]), (".claude.json", ["projects", cwd, "mcpServers"]),
                       (".mcp.json", ["mcpServers"])):
        servers = dig(settings.get(name), path)
        for server, conf in servers.items() if isinstance(servers, dict) else ():
            if isinstance(conf, dict):
                out.append({"name": server, "file": name, "path": path + [server],
                            "always_load": conf.get("alwaysLoad") is True, "disabled": server in disabled,
                            "calls": ctx["agg"]["mcp_agents"].get(mcp_tool_name(server), {})})
    return out


def agent_entries(home, agg, root=None):
    # The user agent files with their frontmatter facts and dispatch counts (config.json's agents).
    agents = []
    claude = claude_dir(home)
    # A Workflow agent() dispatch writes no Agent tool_use, only its own subagent transcript.
    subs = {}
    for f in agg["files"].values():
        if f["kind"] != "main":
            _bump(subs, f["agent"])
    for path in sorted(glob.glob(os.path.join(glob.escape(root or claude), "agents", "**", "*.md"), recursive=True)):
        text = md_text(path)
        if text is None:
            continue
        fm = frontmatter(text)
        name = clean(fm.get("name"))
        if not name:
            continue
        agents.append({"name": name, "path": path, "description_chars": len(clean(fm.get("description"))),
                       "spawns": max(agg["agent_calls"].get(name, 0), subs.get(name, 0)),
                       "missing": [k for k in ("model", "effort", "maxTurns", "tools")
                                   if not clean(fm.get(k))],
                       "omit_raw": fm.get("omitClaudeMd"),
                       "omit_claude_md": truthy(clean(fm.get("omitClaudeMd")))})
    return agents


def check_agent_descriptions(ctx):
    home, agg = ctx["home"], ctx["agg"]
    agents = [(a, "user", a["name"]) for a in agent_entries(home, agg)]
    installed, enabled = plugin_state(ctx)
    for pid in sorted(enabled):
        if installed[pid]:
            agents.extend((a, "plugin", f"{pid.split('@')[0]}:{a['name']}")
                          for a in agent_entries(home, agg, installed[pid]))
    if not agents:
        return [], []
    agents.sort(key=lambda item: -item[0]["description_chars"])
    details = [f"{name} ({source}): {a['description_chars']} chars" for a, source, name in agents[:5]]
    total = sum(a["description_chars"] for a, _, _ in agents)
    props = [proposal("AGENT-DESC", n, f"shorten the description of {name}", 0, disp(home, a["path"]),
                      "report only: plugin agent" if source == "plugin" else "shorten description")
             for n, (a, source, name) in enumerate(agents, 1) if a["description_chars"] > AGENT_DESC_WARN_CHARS]
    return [check_row("AGENT-DESC", [f"{total} chars total", "; ".join(details)], len(props))], props


def check_config(ctx):
    # CFG-* and DR-INSTALL rows in catalogue order. An edit only where a mechanical kind fits: a
    # json-set of a user settings or .mcp.json key, a frontmatter-set of an agent file. ~/.claude.json
    # stays manual (the running CLI rewrites it). No detail quotes a server config, a hook command
    # or a rule specifier: each can hold a secret. config.json lists the servers, hooks and agents.
    home, settings, agg, days = ctx["home"], ctx["settings"], ctx["agg"], ctx["days"]
    claude = claude_dir(home)
    paths = settings_paths(home, ctx["cwd"])
    rows, props, seq = [], [], {}

    def where(name):
        return disp(home, paths[name])

    def found(check, items):
        if items:
            rows.append(check_row(check, items))

    def add(check, title, gain, target, action, edit=None, loads=None):
        seq[check] = seq.get(check, 0) + 1
        props.append(proposal(check, seq[check], title, gain, target, action, edit, loads))

    def unset(check, flags):
        # flags: (settings path, test, why, gain): a row item per hit, a delete edit per settings file.
        items = []
        for path, test, why, gain in flags:
            files, env_only = flagged(ctx, path, test)
            items += [f"{path[-1]} {why} in {where(n)}" for n in files]
            items += [f"{path[-1]} {why} in the environment"] if env_only else []
            for n in files:
                add(check, f"unset {path[-1]} in {where(n)} ({why})", gain, where(n), "unset",
                    settings_edit(ctx, n, path, None))
        found(check, items)

    servers = mcp_servers(ctx)
    active = [s for s in servers if not s["disabled"]]
    unused = [s for s in active if not s["calls"]]
    found("CFG-MCP", [f"{s['name']} in {where(s['file'])}" for s in unused])
    for s in unused:
        add("CFG-MCP", f"disable the MCP server {s['name']}: no call in {days} days", 0, where(s["file"]),
            "disable server")
    always = [s for s in active if s["always_load"]]
    found("CFG-MCP-ALWAYS", [f"{s['name']} in {where(s['file'])}" for s in always])
    for s in always:
        edit = settings_edit(ctx, s["file"], s["path"] + ["alwaysLoad"], None) \
            if s["file"] == ".mcp.json" else None
        add("CFG-MCP-ALWAYS", f"drop alwaysLoad from the MCP server {s['name']}: its tools skip tool-search "
            "deferral", 0, where(s["file"]), "drop alwaysLoad", edit)
    unset("CFG-TOOLSEARCH", [
        (["env", "ENABLE_TOOL_SEARCH"], lambda v: str(v).strip().lower() in FALSY,
         "turns tool search off", 0),
        (["env", "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS"], truthy, "turns tool search off", 0)])
    big = agg["mcp_big"]
    unset("CFG-MCPOUT", [(["env", "MAX_MCP_OUTPUT_TOKENS"],
                          lambda v: bool(big) and (number(v) or 0) > MCP_OUTPUT_DEFAULT,
                          f"is above {MCP_OUTPUT_DEFAULT} (MCP results over it: {len(big)})",
                          sum(n - MCP_OUTPUT_DEFAULT * CHARS_PER_TOKEN for n in big))])
    clis = [(s, ctx["which"](s["name"])) for s in active]
    clis = [(s, cli) for s, cli in clis if cli]
    found("CFG-MCPCLI", [f"{s['name']} in {where(s['file'])}: {cli}" for s, cli in clis])
    for s, _ in clis:
        add("CFG-MCPCLI", f"prefer the {s['name']} CLI over its MCP server", 0, where(s["file"]),
            "prefer the CLI")
    solo = [(s, next(iter(s["calls"]))) for s in active if len(s["calls"]) == 1]
    # a plugin agent (plugin:name) is the plugin's file: an install overwrites an edit to it
    solo = [(s, kind) for s, kind in solo if kind not in ("main", "unknown") and ":" not in kind]
    found("CFG-MCPSUB", [f"{s['name']}: only {kind}" for s, kind in solo])
    for s, kind in solo:
        add("CFG-MCPSUB", f"move the MCP server {s['name']} into the mcpServers of agent {kind}: no other "
            "caller", 0, where(s["file"]), "inline in the agent")

    hooks = []
    for name in ("settings.json", "settings.local.json"):
        conf = dig(settings.get(name), ["hooks"])
        for event, groups in conf.items() if isinstance(conf, dict) else ():
            for group in groups if isinstance(groups, list) else ():
                if not isinstance(group, dict):
                    continue
                matcher, items = group.get("matcher"), group.get("hooks")
                for hook in items if isinstance(items, list) else ():
                    if not isinstance(hook, dict):
                        continue
                    command, kind = hook.get("command"), hook.get("type")
                    issues = [f"missing {disp(home, p)}" for p in missing_paths(command, home)] \
                        if isinstance(command, str) else []
                    if agg["tool_calls"] and event in TOOL_EVENTS \
                            and not matcher_hits(matcher, agg["tool_calls"]):
                        issues.append("matcher never matched")
                    if kind in MODEL_HOOK_TYPES and event in HOT_EVENTS:
                        issues.append(f"a {kind} hook spends model tokens on every {event}")
                    # the label names the program only (no VAR=value word): a command line can hold a secret
                    words = [w for w in command.split() if "=" not in w] if isinstance(command, str) else []
                    label = f"{event}[{matcher or '*'}] {os.path.basename(words[0]) if words else kind}"
                    hooks.append({"file": name, "event": event, "matcher": matcher, "type": kind,
                                  "label": label, "issues": issues})
    bad = [h for h in hooks if h["issues"]]
    found("CFG-HOOKS", [f"{h['label']}: {', '.join(h['issues'])}" for h in bad])
    for h in bad:
        add("CFG-HOOKS", f"remove or fix the {h['label']} hook: {', '.join(h['issues'])}", 0,
            where(h["file"]), "remove or demote")

    agents = agent_entries(home, agg)
    idle = [a for a in agents if not a["spawns"]]
    desc_tok = sum(a["description_chars"] for a in agents) // CHARS_PER_TOKEN
    near = [f"agent descriptions ~{desc_tok} tokens, the startup warning is at {AGENT_DESC_WARN_TOKENS}"] \
        if desc_tok >= AGENT_DESC_WARN_TOKENS * AGENT_DESC_NEAR else []
    found("CFG-AGENTS", [f"{a['name']}: no dispatch" for a in idle] + near)
    for a in idle:
        add("CFG-AGENTS", f"remove or trim {disp(home, a['path'])}: no dispatch in {days} days",
            a["description_chars"], disp(home, a["path"]), "remove agent")
    bare = [a for a in agents if {"model", "effort"} & set(a["missing"])]
    found("CFG-AGENTCFG", [f"{disp(home, a['path'])}: no {', '.join(a['missing'])}" for a in bare])
    for a in bare:
        # tools and maxTurns limit the agent: the row names them, the advice never sets them
        unset_keys = [k for k in a["missing"] if k in ("model", "effort")]
        add("CFG-AGENTCFG", f"set {', '.join(unset_keys)} in {disp(home, a['path'])} if its work is "
            "mechanical: it inherits the session model", 0, disp(home, a["path"]), "set frontmatter")
    entries = loaded_files(home)[0]
    md_chars = sum(e["chars"] for e in entries)
    heavy = [a for a in agents if a["spawns"] and not a["omit_claude_md"]]
    found("CFG-AGENTCLAUDEMD", [f"{a['name']}: {a['spawns']} spawns" for a in heavy])
    for a in heavy:
        add("CFG-AGENTCLAUDEMD", f"set omitClaudeMd on {disp(home, a['path'])} if it needs no house rules: "
            "each spawn re-pays CLAUDE.md", md_chars * a["spawns"], disp(home, a["path"]), "set omitClaudeMd",
            {"kind": "frontmatter-set", "file": a["path"], "key": "omitClaudeMd", "value": True, "old": a["omit_raw"]}, a["spawns"])

    names = list(agg["tool_calls"])

    def used(rule):
        # shortcut: a rule matches by its tool name only, so Bash(git push:*) counts as used once any Bash
        # call ran (never a false "unused"); keep tool inputs in aggregate to judge specifiers.
        tool = rule.split("(", 1)[0].strip()
        return any(fnmatch.fnmatchcase(n, t) or n.startswith(t + "__")
                   for t in (tool, *PERM_ALIASES.get(tool, ())) for n in names)

    stale = []
    for name in ("settings.json", "settings.local.json"):
        allow = dig(settings.get(name), ["permissions", "allow"])
        if isinstance(allow, list):
            stale += [(r, name) for r in allow if isinstance(r, str) and not used(r)]
    found("CFG-PERM", [f"{r.split('(', 1)[0] + '(...)' if '(' in r else r} in {where(n)}" for r, n in stale])
    for name in dict.fromkeys(n for _, n in stale):
        # manual: a json-set of the whole allow list prints it twice (value and old) in proposals.json
        add("CFG-PERM", f"remove the {sum(n == name for _, n in stale)} allow rule(s) of {where(name)} no "
            f"tool call matched in {days} days", 0, where(name), "remove rules")

    env_keys = set(ctx["env"])
    for name in ("settings.local.json", "settings.json"):
        env = dig(settings.get(name), ["env"])
        env_keys.update(env if isinstance(env, dict) else ())
    unset("CFG-ENV", [(["env", "MAX_THINKING_TOKENS"], lambda v: str(v).strip() != "",
                       "is set on an effort model", 0)]
          + [(["env", k], truthy, "turns prompt caching off", 0)
             for k in sorted(env_keys) if k.startswith("DISABLE_PROMPT_CACHING")]
          + [(["env", "CLAUDE_CODE_MAX_OUTPUT_TOKENS"], lambda v: (number(v) or 0) > OUTPUT_CAP_HIGH,
              f"is above {OUTPUT_CAP_HIGH}", 0),
             (["fastMode"], lambda v: v is True, "is on", 0),
             (["fallbackModel"], lambda v: str(v).strip() != "", "is set", 0)])
    background = []
    for path, off in BACKGROUND_FLAGS:
        value, name = effective(ctx, path)
        if (value is False) if off is False else truthy(value):  # already off
            continue
        background.append(f"{path[-1]} not off")
        name = name or "settings.json"
        add("CFG-BACKGROUND", f"set {path[-1]} to {json.dumps(off)}: it runs background model calls", 0,
            where(name), f"set {path[-1]}", settings_edit(ctx, name, path, off))
    found("CFG-BACKGROUND", background)
    if setting(settings, "includeGitInstructions") is None \
            and not truthy(effective(ctx, ["env", "CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS"])[0]):
        git = [e for e in entries if GIT_RULE_RE.search(md_text(e["path"]) or "")]
        found("CFG-GITINSTR", [f"{disp(home, e['path'])} has git rules" for e in git])
        if git:
            add("CFG-GITINSTR", "set includeGitInstructions false: your git rules load beside the built-in "
                "ones", 0, where("settings.json"), "set includeGitInstructions false",
                settings_edit(ctx, "settings.json", ["includeGitInstructions"], False))
    style, name = effective(ctx, ["outputStyle"])
    if isinstance(style, str) and style.lower() in COSTLY_STYLES:
        found("CFG-STYLE", [f"outputStyle {style} in {where(name)} raises output tokens"])
        add("CFG-STYLE", f"unset outputStyle {style}: it raises output tokens", 0, where(name),
            "unset outputStyle", settings_edit(ctx, name, ["outputStyle"], None))
    elif isinstance(style, str) and style.lower() != "default":
        for path in sorted(glob.glob(os.path.join(glob.escape(claude), "output-styles", "*.md"))):
            text = md_text(path)
            if text is not None and style in (clean(frontmatter(text).get("name")),
                                              os.path.splitext(os.path.basename(path))[0]):
                found("CFG-STYLE", [f"{disp(home, path)}: {len(text)} chars, the custom style {style}"])
                break
    rc, text = ctx["doctor"]
    if rc is not None and rc != 0:
        found("DR-INSTALL", [f"claude doctor exit {rc}: see doctor.txt"])
    elif rc is not None and DOCTOR_CLEAN not in text:
        found("DR-INSTALL", [f'claude doctor exit 0 without "{DOCTOR_CLEAN}": see doctor.txt'])
    with open(os.path.join(ctx["run_dir"], "config.json"), "w", encoding="utf-8") as f:
        json.dump({"mcp": servers, "hooks": hooks, "agents": agents}, f)
    return rows, props


def short(n):
    # A token count as a row shows it: 1234567 -> "1.2M".
    for size, mark in ((10 ** 9, "G"), (10 ** 6, "M"), (10 ** 3, "K")):
        if n >= size:
            return f"{n / size:.1f}{mark}"
    return str(int(n))


def session_name(path):
    return os.path.basename(path)[: -len(".jsonl")][:SESSION_CHARS]


def ttl_proposal(ctx, check, key, env_key, title, gain, writes, loads):
    # A json-set of the TTL to "1h" where it is set (the env var wins over the setting, CLI 2.1.318),
    # else in settings.json, with the write-premium note; [] when it is already 1h, only the process
    # environment sets it (no file to edit), or the net is <= 0: the cold sends the hour keeps warm
    # bill reads (TTL_READ) instead of 5m writes (TTL_WRITE_5M), but every write the setting covers
    # bills the 1h premium (TTL_WRITE_1H). `gain` and `writes` are raw tokens; the proposal's gain
    # is the net, in chars.
    for path in (["env", env_key], [key]):
        value, name = effective(ctx, path)
        if value is not None:
            break
    else:
        path, name = [key], "settings.json"
    if str(value).strip().lower() == "1h" or not name:
        return []
    net = round(gain * (TTL_WRITE_5M - TTL_READ) - writes * (TTL_WRITE_1H - TTL_WRITE_5M))
    if net <= 0:
        return []
    target = disp(ctx["home"], settings_paths(ctx["home"], ctx["cwd"])[name])
    return [proposal(check, 1, title, net * CHARS_PER_TOKEN, target,
                     f'set {path[-1]} "1h" ({TTL_NOTE})', settings_edit(ctx, name, path, "1h"), loads)]


def num(value):
    # A JSON number, else None (a bool is no number).
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def stats_rows(ctx):
    # TOK-SPEND and TOK-STATS from stats-cache.json, each known key read by presence and type; unknown
    # keys are optional. Missing: no rows (scan lists it absent); one that does not parse is absent.
    # Returns (rows, the file's keys or None).
    path = os.path.join(claude_dir(ctx["home"]), "stats-cache.json")
    if not os.path.exists(path):
        return [], None
    data = load_json(path)
    if not isinstance(data, dict):
        if "stats-cache.json" not in ctx["absent"]:
            ctx["absent"].append("stats-cache.json")
        return [], None
    rows, days = [], ctx["days"]
    activity, daily, usage = data.get("dailyActivity"), data.get("dailyModelTokens"), data.get("modelUsage")
    if isinstance(usage, dict) and usage:
        items, models = [], []
        if isinstance(daily, list):
            cutoff = time.strftime("%Y-%m-%d", time.gmtime(time.time() - days * 86400))
            recent = sum(num(n) or 0 for d in daily if isinstance(d, dict) and isinstance(d.get("date"), str)
                         and d["date"] >= cutoff and isinstance(d.get("tokensByModel"), dict)
                         for n in d["tokensByModel"].values())
            items.append(f"last {days} days: {short(recent)} tok")
        for model, u in usage.items():
            if not isinstance(u, dict):
                continue
            inp, out, cr, cc = (num(u.get(k)) or 0 for k in (
                "inputTokens", "outputTokens", "cacheReadInputTokens", "cacheCreationInputTokens"))
            side, cost, total = inp + cr + cc, num(u.get("costUSD")) or 0, inp + out + cr + cc
            models.append((total, f"{model}: {short(total)} tok, {cr / side if side else 0:.0%} cache reads, "
                           f"{cc / side if side else 0:.0%} cache writes"
                           + (f", ${cost:.2f}" if cost > 0 else "")))
        models.sort(key=lambda m: -m[0])
        rows.append(check_row("TOK-SPEND", items + [text for _, text in models], len(models)))
    parts = []
    if isinstance(activity, list):
        parts.append(f"{len(activity)} active days")
    if isinstance(daily, list):
        parts.append(f"{len(daily)} days of model tokens")
    if isinstance(usage, dict):
        parts.append(f"{len(usage)} models")
    if num(data.get("totalSessions")) is not None:
        parts.append(f"{data['totalSessions']} sessions")
    longest = data.get("longestSession")
    if isinstance(longest, dict) and num(longest.get("duration")) is not None:
        parts.append(f"longest session {longest['duration'] / 3600000:.1f} h")
    hours = data.get("hourCounts")
    if isinstance(hours, dict) and hours:
        parts.append(f"peak hour {max(hours, key=lambda h: num(hours[h]) or 0)}")
    if parts:
        rows.append(check_row("TOK-STATS", [", ".join(parts)], len(parts)))
    return rows, sorted(data)


def check_tokens(ctx):
    # CMP-HABITS, CMP-CAPS and TOK-* rows in catalogue order over the main sessions (a
    # resume copy with no new usage row is none) and stats-cache.json. CMP-CAPS and TOK-COLD
    # propose a json-set; the other ids are advice rows. No row proposes a lower auto-compact
    # window: the summary call and the cache rewrite after it can cost more than the reads it
    # saves. tokens.json holds the per-session numbers.
    home, agg, settings = ctx["home"], ctx["agg"], ctx["settings"]
    paths = settings_paths(home, ctx["cwd"])
    sessions = sorted((p, f) for p, f in agg["files"].items() if f["kind"] == "main" and f["first"])
    rows, props = [], []

    def where(name):
        return disp(home, paths[name])

    long = sorted(((p, f["prompts"]) for p, f in sessions if f["prompts"] > CMP_HABITS_PROMPTS),
                  key=lambda s: -s[1])
    if long:
        rows.append(check_row("CMP-HABITS", [f"{session_name(p)}: {n} prompts" for p, n in long]))
    items, seq = [], 0
    for path, default in OUTPUT_CAPS:
        files, env_only = flagged(ctx, path, lambda v, d=default: (number(v) or 0) > d)
        items += [f"{path[-1]} {dig(settings[n], path)} in {where(n)} (default {default})" for n in files]
        if env_only:
            items.append(f"{path[-1]} {ctx['env'][path[-1]]} in the environment (default {default})")
        for n in files if path[-1] != "MAX_MCP_OUTPUT_TOKENS" else ():
            seq += 1
            props.append(proposal("CMP-CAPS", seq, f"unset {path[-1]} in {where(n)}: it raises a tool output "
                                  f"cap above {default}", 0, where(n), "unset",
                                  settings_edit(ctx, n, path, None)))
    if items:
        rows.append(check_row("CMP-CAPS", items))

    low = []
    for p, f in sessions:
        # the first row writes the whole prefix: the share counts from the second row on
        inp, cr, cc = (f[key] - f["first"][i] for i, (key, _) in enumerate(TOKEN_FIELDS))
        if inp + cr + cc and cr / (inp + cr + cc) <= CACHE_HEALTHY:
            low.append((p, cr / (inp + cr + cc)))
    if low:
        rows.append(check_row("TOK-CACHE", [f"{session_name(p)}: {share:.0%} cache reads"
                                            for p, share in sorted(low, key=lambda s: s[1])]))
    cold = [c for _, f in sessions for c in f["cold"]]
    writes = sum(f["cache_creation"] for _, f in sessions)
    cold_tok = sum(cc for _, cc in cold)
    share = cold_tok / writes if writes else 0
    if cold:
        text = (f"{len(cold)} cache rebuilds after the cache expired rewrote {short(cold_tok)} tok: "
                f"{share:.0%} of main-session cache writes")
        rows.append(check_row("TOK-COLD", [text], len(cold)))
        props += ttl_proposal(ctx, "TOK-COLD", "promptCacheTtl", "CLAUDE_CODE_PROMPT_CACHE_TTL",
                              f"keep the main cache warm for 1h: {len(cold)} rebuilds after it expired "
                              f"rewrote {share:.0%} of its writes",
                              sum(cc for gap, cc in cold if gap <= TTL_LONG_S), writes, len(cold))
    spikes = []
    for p, f in sessions:
        middle = statistics.median(cc for cc, _ in f["cc_rows"])
        spikes += [(p, cc, middle, cause) for cc, cause in f["cc_rows"][1:]
                   if middle and cc > SPIKE_FACTOR * middle]
    if spikes:
        rows.append(check_row("TOK-SPIKE", [f"{session_name(p)}: {short(cc)} vs median {short(m)} "
                                            f"({cause or 'cause unknown'})"
                                            for p, cc, m, cause in sorted(spikes, key=lambda s: -s[1])]))
    # The gateway check: no URL is printed (a base URL can name a private host).
    if effective(ctx, ["env", "ANTHROPIC_BASE_URL"])[0] and sessions \
            and not any(f["cache_read"] for _, f in sessions):
        rows.append(check_row("TOK-GW", [("ANTHROPIC_BASE_URL is set and no session read the prompt cache: "
                                          "the gateway may strip cache_control")], len(sessions)))
    stats, keys = stats_rows(ctx)
    rows += stats
    caps = agg["toolcaps"]
    mid = caps["bash_mid"]
    found = mid["main"] + mid["subagent"] + caps["reread_full_n"]
    if found:
        files = {k: sum(f["kind"] == k for f in agg["files"].values()) for k in mid}
        rate = ", ".join(f"{k} {mid[k] / files[k] if files[k] else 0:.1f}" for k in mid)
        reread = caps["reread_full_chars"] / caps["tool_chars"] if caps["tool_chars"] else 0
        rows.append(check_row("TOK-TOOLCAPS", [
            f"Bash results of {BASH_MIN_CHARS // 1000}K-{BASH_MAX_CHARS // 1000}K chars per session: {rate}",
            f"full-content Read re-reads: {caps['reread_full_n']}, {reread:.1%} of tool-result chars"],
            found))
    detail = {"sessions": [{"session": os.path.basename(p)[: -len(".jsonl")], "used_max": f["used_max"],
                            "prompts": f["prompts"], "cold_sends": len(f["cold"]),
                            **{key: f[key] for key in ("input", "cache_read", "cache_creation", "output")}}
                           for p, f in sessions],
              "cold": {"sends": len(cold), "tokens": cold_tok, "main_cache_writes": writes,
                       "share": round(share, 4)},
              "spikes": [{"session": os.path.basename(p)[: -len(".jsonl")], "cache_creation": cc, "median": m,
                          "cause": cause} for p, cc, m, cause in spikes],
              "toolcaps": caps, "stats_keys": keys}
    with open(os.path.join(ctx["run_dir"], "tokens.json"), "w", encoding="utf-8") as f:
        json.dump(detail, f)
    return rows, props


def check_subagents(ctx):
    # SUB-* rows over the subagent transcripts grouped by agent type: a row's agentType, else the
    # .meta.json's, else "unknown". SUB-TTL alone proposes (a json-set); SUB-CLAUDEMD's edit is
    # CFG-AGENTCLAUDEMD's, and the other ids are advice rows. subagents.json lists the groups.
    home, agg = ctx["home"], ctx["agg"]
    groups = {}
    for _, f in sorted(agg["files"].items()):
        if f["kind"] == "main" or not f["first"]:
            continue  # a spawn that sent no request cost nothing
        g = groups.setdefault(f["agent"], {"agent": f["agent"], "spawns": 0, "tokens": 0, "gaps": 0,
                                           "gap_tokens": 0, "gain_tokens": 0, "haiku_over": 0, "forks": 0})
        g["spawns"] += 1
        g["tokens"] += sum(f[key] for key in ("input", "cache_read", "cache_creation", "output"))
        g["gaps"] += len(f["cold"])
        g["gap_tokens"] += sum(cc for _, cc in f["cold"])
        g["gain_tokens"] += sum(cc for gap, cc in f["cold"] if gap <= TTL_LONG_S)
        g["haiku_over"] += int("haiku" in (f["model"] or "").lower() and f["used_max"] > HAIKU_CLIFF)
        g["forks"] += int(sum(f["first"]) > FORK_FIRST)  # a fresh spawn never starts that large
    md_tok = sum(e["chars"] for e in loaded_files(home)[0]) // CHARS_PER_TOKEN
    pays = {a["name"] for a in agent_entries(home, agg) if not a["omit_claude_md"]}
    ordered = sorted(groups.values(), key=lambda g: (-g["tokens"], g["agent"]))
    for g in ordered:
        g["claude_md_tokens_est"] = g["spawns"] * md_tok if g["agent"] in pays else 0
    rows, props = [], []

    def found(check, items, count=None):
        if items:
            rows.append(check_row(check, items, count))

    found("SUB-TYPE", [f"{g['agent']}: {g['spawns']} spawns, {short(g['tokens'])} tok" for g in ordered])
    found("SUB-CLAUDEMD", [f"{g['agent']}: {g['spawns']} spawns x ~{md_tok} tok of CLAUDE.md"
                           for g in ordered if g["claude_md_tokens_est"]])
    ttl = [g for g in ordered if g["gaps"]]
    gaps = sum(g["gaps"] for g in ttl)
    found("SUB-TTL", [f"{g['agent']}: {g['gaps']} turns after the cache expired, "
                      f"{short(g['gap_tokens'])} tok rewritten" for g in ttl], gaps)
    if ttl:
        # the 1h setting is global: every subagent write reprices, not only the cold ones'
        sub_writes = sum(f["cache_creation"] for f in agg["files"].values()
                         if f["kind"] != "main" and f["first"])
        props += ttl_proposal(ctx, "SUB-TTL", "subagentPromptCacheTtl",
                              "CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL",
                              f"keep subagent caches warm for 1h: {gaps} turns found the cache expired",
                              sum(g["gain_tokens"] for g in ttl), sub_writes, gaps)
    found("SUB-HAIKU", [f"{g['agent']}: {g['haiku_over']} spawns over {short(HAIKU_CLIFF)} tokens on Haiku"
                        for g in ordered if g["haiku_over"]])
    found("SUB-FORK", [f"{g['agent']}: {g['forks']} spawns started over {short(FORK_FIRST)} tokens"
                       for g in ordered if g["forks"]])
    with open(os.path.join(ctx["run_dir"], "subagents.json"), "w", encoding="utf-8") as f:
        json.dump(ordered, f)
    return rows, props


def settings_paths(home, cwd):
    # Each settings file's ctx["settings"] name -> its path.
    return {
        "settings.json": os.path.join(claude_dir(home), "settings.json"),
        "settings.local.json": os.path.join(claude_dir(home), "settings.local.json"),
        # Managed settings live in the system dirs (/etc/claude-code, ...), not under ~/.claude,
        # and admin policy is never scanned or edited.
        # The CLI keeps .claude.json in CLAUDE_CONFIG_DIR when that is set, else in home.
        ".claude.json": os.path.join(os.environ.get("CLAUDE_CONFIG_DIR") or home, ".claude.json"),
        ".mcp.json": os.path.join(cwd, ".mcp.json"),
    }


def read_settings(home, cwd, absent):
    # Parsed settings files by presence; one that exists but does not parse to an
    # object lands in absent.
    out = {}
    for name, path in settings_paths(home, cwd).items():
        if not os.path.exists(path):
            continue
        try:
            with open(path, encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, ValueError):
            data = None
        if isinstance(data, dict):
            out[name] = data
        else:
            absent.append(name)
    return out


def host_env():
    # The only reads of the real process environment; checks use ctx["cwd"],
    # ctx["env"] and ctx["which"], and tests patch this function.
    return os.getcwd(), dict(os.environ), shutil.which


def run_doctor(home):
    # (exit code, stdout) of `claude doctor` with stdin closed; (None, "") when the CLI is missing,
    # refused or times out (an absent source). The CLI reads its own HOME, not --home.
    try:
        out = subprocess.run(["claude", "doctor"], stdin=subprocess.DEVNULL, capture_output=True, text=True,
                             errors="replace", timeout=DOCTOR_TIMEOUT_S, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return None, ""
    return out.returncode, out.stdout or ""


def run_context(cwd):
    # (exit code, stdout) of a headless /context in cwd; (None, "") like run_doctor.
    # No flag fetch: a headless start writes its own flag values to the cache the next session reads.
    env = dict(os.environ, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1")
    try:
        out = subprocess.run(["claude", "-p", "/context", "--no-session-persistence", "--output-format", "text"],
                             cwd=cwd, env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True,
                             errors="replace", timeout=CONTEXT_TIMEOUT_S, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return None, ""
    return out.returncode, out.stdout or ""


def context_tokens(cell):
    # A /context token cell ("2.4k", "< 20", "~120", "1.2M") as an int; None when it does not parse.
    text = cell.replace(" ", "").replace("~", "").replace("<", "")
    scale = {"k": 1000, "M": 1_000_000}.get(text[-1:], 1)
    try:
        return int(round(float(text[:-1] if scale > 1 else text) * scale))
    except ValueError:
        return None


def context_tables(text):
    # {### title: [row cells, ...]}: the data rows after each table's header and separator rows,
    # up to a blank line or the next # line.
    tables, rows = {}, None
    for line in text.splitlines():
        line = line.strip()
        if line.startswith("#"):
            rows = tables.setdefault(line[4:].strip(), []) if line.startswith("### ") else None
        elif not line:
            rows = None if rows else rows  # a blank line before the table keeps it open
        elif rows is not None and line.startswith("|"):
            rows.append([c.strip() for c in line.strip("|").split("|")])
    return {title: r[2:] for title, r in tables.items()}


def parse_context(text):
    # The headless /context Markdown as a dict; None without its **Tokens:** line.
    tokens = re.search(r"^\*\*Tokens:\*\*\s*(\S+)\s*/\s*(\S+)", text, re.MULTILINE)
    if not tokens:
        return None
    model = re.search(r"^\*\*Model:\*\*\s*(\S+)", text, re.MULTILINE)
    tables = context_tables(text)

    def rows(title):
        return [r for r in tables.get(title, []) if len(r) == 3]

    servers = {}
    # Full schema size, deferred tools included: the on-demand cost, not the start cost.
    for _tool, server, cell in rows("MCP Tools"):
        servers[server] = servers.get(server, 0) + (context_tokens(cell) or 0)
    return {
        "model": model.group(1) if model else None,
        "total": context_tokens(tokens.group(1)),
        "window": context_tokens(tokens.group(2)),
        "categories": {name: context_tokens(cell) for name, cell, _pct in rows("Estimated usage by category")},
        "mcp_servers": servers,
        "agents": [{"name": n, "source": s, "tokens": context_tokens(c)} for n, s, c in rows("Custom Agents")],
        "memory_files": [{"type": t, "path": p, "tokens": context_tokens(c)} for t, p, c in rows("Memory Files")],
        "skills": [{"name": n, "source": s, "tokens": context_tokens(c)} for n, s, c in rows("Skills")],
    }


def load_by_path(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def start_median(cwd, now):
    # The median first-call input of this workspace's new sessions in the last START_DAYS days
    # (deck's start-context cache); None without rows or on any error.
    try:
        sc = load_by_path("start_context", Path(__file__).resolve().parents[2] / "hooks" / "start_context.py")
        ws, values = sc.workspace_of(cwd), []
        for row in sc.read_rows():
            start = row.get("start")
            if row.get("ws") != ws or not isinstance(start, int) or isinstance(start, bool):
                continue
            at = datetime.fromisoformat(str(row.get("ts")).replace("Z", "+00:00")).timestamp()
            if now - START_DAYS * 86400 <= at <= now:
                values.append(start)
        return int(statistics.median(values)) if values else None
    except Exception as e:  # a broken cache or hook module never stops the scan
        print(f"collect: start median: {e!r}", file=sys.stderr)
        return None


def prompt_scope(home, cwd):
    # The prompt-audit scope of cwd's checkout (scope.py's snapshot plus root and config); None on error.
    try:
        try:
            git = subprocess.run(["git", "-C", cwd, "rev-parse", "--show-toplevel"], capture_output=True,
                                 text=True, timeout=10, check=False)
            root = git.stdout.strip() if git.returncode == 0 and git.stdout.strip() else cwd
        except (OSError, subprocess.TimeoutExpired):
            root = cwd
        config = claude_dir(home)
        scope = load_by_path("prompt_scope", Path(__file__).resolve().parents[1] / "prompt-audit" / "scope.py")
        return {"root": root, "config": config, **scope.snapshot(Path(root), Path(config))}
    except Exception as e:  # the scope is one optional input of the scan
        print(f"collect: prompt scope: {e!r}", file=sys.stderr)
        return None


def plugin_cost(home, plugin_id):
    # {"always_on_tok": n} from `claude plugin details <name>@<marketplace>`; None when the CLI
    # is missing, fails, times out, says "not found" (exit 0) or prints another shape. The CLI
    # reads its own HOME, not --home (like run_doctor).
    try:
        out = subprocess.run(["claude", "plugin", "details", plugin_id], stdin=subprocess.DEVNULL,
                             capture_output=True, text=True, errors="replace", timeout=PLUGIN_TIMEOUT_S,
                             check=False)
    except (OSError, subprocess.TimeoutExpired):
        return None
    m = ALWAYS_ON_RE.search(out.stdout or "") if out.returncode == 0 else None
    return {"always_on_tok": int(m.group(1).replace(",", ""))} if m else None


def source_map(home):
    # hygieneSourceMap in the deck config: installed path -> source path; missing -> {}.
    path = os.path.join(claude_dir(home), "claude-deck", "config.json")
    if not os.path.exists(path):
        return {}
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return {}
    m = data.get("hygieneSourceMap") if isinstance(data, dict) else None
    if not isinstance(m, dict):
        return {}
    return {k: v for k, v in m.items() if isinstance(k, str) and isinstance(v, str)}


def home_path(home, path):
    # A ~/... path (the targets' and the source map's form) under the home; normalized.
    return os.path.normpath(os.path.join(home, path[2:]) if path.startswith("~/") else path)


def route_sources(home, rows, proposals):
    # CFG-SOURCE: a proposal whose target is an installed copy shows its source path as
    # the target; its edit keeps the installed file, which apply routes to the source.
    mapping = {home_path(home, k): v for k, v in source_map(home).items()}
    routed = 0
    for p in proposals:
        target = p.get("target")
        if isinstance(target, str) and home_path(home, target) in mapping:
            p["target"] = mapping[home_path(home, target)]
            routed += 1
    if routed:
        rows.append({"id": "CFG-SOURCE", "found": routed,
                     "detail": f"{routed} proposal targets are installed copies of a source file"})


def check_context(ctx):
    # CTX-START: the measured /context categories and the workspace's start median; CTX-GAP when
    # the start holds CTX_GAP_MIN tokens or more that /context does not list.
    parsed = ctx.get("context")
    if parsed is None:
        return [], []
    total, median = parsed["total"], ctx.get("start_median")
    items = [f"/context total {short(total or 0)} tok of {short(parsed['window'] or 0)}"]
    items += [f"{name}: {short(tokens)} tok" for name, tokens in parsed["categories"].items()
              if tokens and tokens > 0 and name not in ("Free space", "Autocompact buffer")]
    props = []
    if median is not None and total is not None:
        gap = median - total
        items.append(f"start median ({START_DAYS} days, this workspace): {short(median)} tok, gap {short(gap)} tok")
        if gap >= CTX_GAP_MIN:
            props.append(proposal(
                "CTX-GAP", 1, f"{short(gap)} tok of the start context have no /context category", 0,
                "SessionStart hook output, the output style, system reminders",
                "Check the PLUG-INJECT rows for hook output and the size of the active output style. The gap is "
                "the median first-call input of new sessions in this workspace (last 7 days) minus the /context total."))
    rows = [check_row("CTX-START", items)]
    schemas = sum(parsed["categories"].get(k, 0) for k in ("System tools", "MCP tools"))
    if schemas > TOOL_SCHEMA_WARN_TOKENS:
        rows.append(check_row("TOOL-SCHEMA", [f"{schemas} loaded tool schema tokens"]))
        props.append(proposal("TOOL-SCHEMA", 1, "deny unused built-in tools by bare name in permissions.deny "
                              "to remove their schemas; keep MCP tool search on (ENABLE_TOOL_SEARCH unset)",
                              0, "permissions.deny", "review loaded tools"))
    return rows, props


# The check registry, in report order: each takes ctx and returns (check rows, proposals).
CHECKS = [check_files, check_skills, check_plugins, check_config, check_tokens, check_subagents, check_agent_descriptions, check_context]


def run_checks(ctx):
    # Every registered check, then the ids of absent sources dropped (checks may
    # append to ctx["absent"] while they run), then mapped targets routed to their source.
    rows, proposals = [], []
    for check in CHECKS:
        r, p = check(ctx)
        rows += r
        proposals += p
    dropped = {i for name in ctx["absent"] for i in ABSENT_DROPS.get(name, ())}
    rows = [r for r in rows if r.get("id") not in dropped]
    proposals = [p for p in proposals if p.get("check") not in dropped]
    route_sources(ctx["home"], rows, proposals)
    return rows, proposals


def new_dir(parent, name):
    # A fresh dir, never an existing one: a second run in the same second gets
    # name-2, name-3, ... (mkdir is the atomic claim).
    os.makedirs(parent, mode=0o700, exist_ok=True)
    os.chmod(parent, 0o700)
    path, n = os.path.join(parent, name), 1
    while True:
        try:
            os.mkdir(path, mode=0o700)
            return path
        except FileExistsError:
            n += 1
            path = os.path.join(parent, f"{name}-{n}")


def hygiene_dir(home):
    return os.path.join(claude_dir(home), "claude-deck", "hygiene")


def deck_rule(home, path):
    # deck writes <claude>/rules/deck-*.md from its settings and rewrites them: never a target.
    if not isinstance(path, str):
        return False
    real = os.path.abspath(os.path.join(home, path[2:]) if path.startswith("~/") else path)
    return os.path.dirname(real) == os.path.abspath(os.path.join(claude_dir(home), "rules")) \
        and os.path.basename(real).startswith("deck-")


def declined_path(home):
    return os.path.join(hygiene_dir(home), "declined.json")


def decline_keys(p):
    # (the key of the same advice in a later run, the key an older declined.json holds). The key: the
    # check, the target, and the find text, else what the edit sets, else the title with its counts
    # masked. A count stands alone between spaces, so a digit in a name or a path stays.
    # shortcut: 2 advice titles that differ only in a lone number share a key; add the number's
    # meaning to the basis when a real pair shows up.
    edit, title = p.get("edit") if isinstance(p.get("edit"), dict) else {}, str(p.get("title"))
    old = basis = title
    if isinstance(edit.get("find"), str):
        old = basis = edit["find"]
    elif edit_ok(edit):
        basis = json.dumps([edit["kind"], edit.get("path", edit.get("key")), edit["value"]], sort_keys=True)
    else:
        basis = re.sub(r"(?<![^\s(])\d[\d.,]*[KMG]?%?(?=[\s,)]|$)", "#", title)
    return tuple(f"{p.get('check')}|{p.get('target')}|{hashlib.sha256(b.encode('utf-8')).hexdigest()[:12]}"
                 for b in (basis, old))


def load_declined(home):
    # {key: "<id> · <title>"}; a missing or broken file declines nothing.
    data = load_json(declined_path(home))
    return {k: v for k, v in data.items() if isinstance(k, str)} if isinstance(data, dict) else {}


def decline(home, run_dir, ids):
    # The named proposals' keys into declined.json, so list hides them in this and later runs.
    if not is_run_dir(home, run_dir):
        return [f"rejected: {run_dir} is not a scan run dir"]
    current = load_json(os.path.join(run_dir, "proposals.json"))
    props = {p["id"]: p for p in current if isinstance(p, dict) and isinstance(p.get("id"), str)}
    keys, lines, added = load_declined(home), [], False
    for pid in dict.fromkeys(ids):
        p = props.get(pid)
        if p is None:
            lines.append(f"{pid}: not in proposals.json")
            continue
        keys[decline_keys(p)[0]], added = f"{pid} · {p.get('title')}", True
        lines.append(f"{pid}: declined")
    if added:
        write_atomic(declined_path(home), (json.dumps(keys, indent=1, ensure_ascii=False) + "\n").encode("utf-8"))
    return lines


def stamp():
    return time.strftime("%Y%m%d-%H%M%S", time.gmtime())


def new_run_dir(home):
    return new_dir(hygiene_dir(home), stamp())


def latest(home, max_age_s):
    # The newest scan run dir of this cwd with a summary.json under max_age_s old, or None: a scan
    # reads the cwd's files and settings, so another project's run is never reused.
    cwd, root = host_env()[0], hygiene_dir(home)
    for name in sorted(os.listdir(root) if os.path.isdir(root) else (), reverse=True):
        path = os.path.join(root, name)
        summary = os.path.join(path, "summary.json")
        if BACKUP_TS_RE.fullmatch(name) and time.time() - mtime(summary) < max_age_s \
                and dig(load_json(summary), ["cwd"]) == cwd and is_run_dir(home, path):
            return path
    return None


def write_run_dir(home, summary, details, run_dir=None):
    # The run dir's file list; a detail file a check already wrote is kept unless
    # details carries it. scan passes the dir it made before the checks ran.
    run_dir = run_dir or new_run_dir(home)
    texts = {"summary.json": json.dumps(summary), "doctor.txt": details.get("doctor", ""),
             "context.md": details.get("context_md", ""), "context.json": json.dumps(details.get("context"))}
    if details.get("prompt_scope") is not None:
        texts["prompt-scope.json"] = json.dumps(details["prompt_scope"])
    for name in DETAIL_FILES:
        if name in details or not os.path.exists(os.path.join(run_dir, name + ".json")):
            texts[name + ".json"] = json.dumps(details.get(name, []))
    for name, text in texts.items():
        with open(os.path.join(run_dir, name), "w", encoding="utf-8") as f:
            f.write(text)
    return run_dir


def scan(home, days):
    cwd, env, which = host_env()
    claude = claude_dir(home)
    absent = [name for name in SOURCES if not os.path.exists(os.path.join(claude, name))]
    files = list(walk_transcripts(home, days))
    settings = read_settings(home, cwd, absent)
    run_dir = new_run_dir(home)
    rc, text = run_doctor(home)
    if rc is None:
        absent.append("claude doctor")
    crc, ctext = run_context(cwd)
    parsed = parse_context(ctext) if crc == 0 else None
    if parsed is None:
        absent.append("claude /context")
    median = start_median(cwd, time.time())
    scope = prompt_scope(home, cwd)
    if scope is None:
        absent.append("prompt-scope")
    ctx = {"home": home, "days": days, "run_dir": run_dir, "absent": absent,
           "agg": aggregate(files), "settings": settings, "doctor": (rc, text),
           "cwd": cwd, "env": env, "which": which, "context": parsed, "start_median": median}
    rows, proposals = run_checks(ctx)
    mains = [path for path, kind in files if kind == "main"]
    gate = {"pct": None}
    if mains:
        newest = max(mains, key=mtime)
        gate = {"pct": gate_pct(home, os.path.basename(newest)[: -len(".jsonl")])["pct"]}
    counts = mine(home, days, run_dir)
    rule_files(home, run_dir)
    summary = {
        "ts": os.path.basename(run_dir),
        "cwd": cwd,
        "host_files_scanned": len(files) + len(settings),
        "gate": gate,
        "absent": absent,
        "doctor": {"exit": rc, "clean": rc == 0 and DOCTOR_CLEAN in text},
        "context": None if parsed is None else {
            "total": parsed["total"], "start_median": median,
            "gap": None if median is None or parsed["total"] is None else median - parsed["total"]},
        "checks": rows,
        # proposals.json keeps each edit; its old/value lists would unbound the summary.
        "proposals": [{k: v for k, v in p.items() if k != "edit"} for p in proposals],
        "mine": counts,
    }
    write_run_dir(home, summary, {"doctor": text, "proposals": proposals, "context_md": ctext,
                                  "context": parsed, "prompt_scope": scope}, run_dir)
    return summary


def is_run_dir(home, run_dir):
    # A scan run dir: a direct child of the hygiene dir with a proposals.json list.
    return os.path.dirname(os.path.realpath(run_dir)) == os.path.realpath(hygiene_dir(home)) \
        and isinstance(load_json(os.path.join(run_dir, "proposals.json")), list)


def edit_ok(edit):
    # One of the three mechanical kinds with every field it needs, well typed; anything else
    # is a manual edit and never applied.
    kind = edit.get("kind") if isinstance(edit, dict) else None
    fields = EDIT_FIELDS.get(kind) if isinstance(kind, str) else None
    if not fields or not all(f in edit for f in fields) or not isinstance(edit["file"], str):
        return False
    if kind == "json-set":  # a key list, never a dotted string: plugin ids carry '@' and dots
        return isinstance(edit["path"], list) and bool(edit["path"]) and all(isinstance(k, str) for k in edit["path"])
    if kind == "frontmatter-set":
        return isinstance(edit["key"], str) and FM_KEY_RE.fullmatch(edit["key"]) is not None
    return isinstance(edit["find"], str) and bool(edit["find"]) and isinstance(edit["replace"], str)


def edit_scope(home, run_dir):
    # (the files an edit may name, installed path -> source path). The files are those the scan
    # read: the run dir's files.json, skills.json, rules.json and config.json agents, the
    # settings files, and the mapped sources of all of them. Model output never names any other file.
    mapping = {home_path(home, k): home_path(home, v) for k, v in source_map(home).items()}
    summary = load_json(os.path.join(run_dir, "summary.json"))
    cwd = summary.get("cwd") if isinstance(summary, dict) else None
    if not isinstance(cwd, str) or not os.path.isabs(cwd):
        cwd = host_env()[0]
    paths = list(settings_paths(home, cwd).values())
    config = load_json(os.path.join(run_dir, "config.json"))
    for data in (load_json(os.path.join(run_dir, "files.json")), load_json(os.path.join(run_dir, "skills.json")),
                 load_json(os.path.join(run_dir, "rules.json")),
                 config.get("agents") if isinstance(config, dict) else None):
        # a skill of a plugin is the plugin's file, wherever it is installed
        paths += [e.get("path") for e in data if isinstance(e, dict) and not e.get("plugin")] \
            if isinstance(data, list) else []
    read = {os.path.normpath(p) for p in paths if isinstance(p, str) and os.path.isabs(p)}
    return read | {mapping[p] for p in read if p in mapping and os.path.isabs(mapping[p])}, mapping


def under_plugins(home, path):
    # An installed plugin's file (deck's own included) is never a target: the path or its real
    # path under <home>/.claude/plugins.
    root = os.path.join(claude_dir(home), "plugins")
    return any((p + os.sep).startswith(r + os.sep) for p, r in ((os.path.normpath(path), os.path.normpath(root)),
                                                               (os.path.realpath(path), os.path.realpath(root))))


def edit_target(home, edit, scope):
    # (the real path the edit writes, whether that is a mapped source, None) or (None, False, why).
    # The real path keeps a symlinked file a symlink.
    allowed, mapping = scope
    path = home_path(home, edit["file"])
    if path not in allowed:
        return None, False, "not a file the scan read"
    dest = mapping.get(path, path)
    if not os.path.isabs(dest):
        return None, False, "its hygieneSourceMap path is not absolute"
    if under_plugins(home, path) or under_plugins(home, dest):
        return None, False, "under ~/.claude/plugins (an installed plugin's files are never edited)"
    real = os.path.realpath(dest)
    if not os.path.isfile(real):
        return None, False, f"{disp(home, dest)} is missing"
    return real, dest in mapping.values(), None


def same(a, b):
    # JSON equality: 1 and true differ, unlike in Python.
    return json.dumps(a, sort_keys=True) == json.dumps(b, sort_keys=True)


def json_set(text, path, value, old):
    # The JSON text with path set to value (None deletes the key), indent 2. Refused when the
    # current value is not the scan-time old; an edit without old expects the key unset.
    try:
        data = json.loads(text)
    except ValueError:
        return None, "the file is not JSON"
    if not isinstance(data, dict):
        return None, "the file holds no JSON object"
    parent = dig(data, path[:-1])
    held = isinstance(parent, dict) and path[-1] in parent
    current = parent[path[-1]] if held else None
    if (not held) if value is None else (held and same(current, value)):
        return text, None
    if not same(current, old):
        return None, f"the value at {json.dumps(path)} changed since the scan"
    node = data
    for key in path[:-1]:
        node = node.setdefault(key, {})
        if not isinstance(node, dict):
            return None, f"{json.dumps(key)} holds no object"
    if value is None:
        node.pop(path[-1], None)
    else:
        node[path[-1]] = value
    return json.dumps(data, indent=2, ensure_ascii=False) + "\n", None


def frontmatter_set(text, key, value, old=...):
    # `key: <value as JSON>` in the leading --- block: the first top-level line of key (with its
    # indented continuation, or its list items with no indent) replaced, any later one dropped, else
    # the line appended to the block. Refused when the new block no longer parses.
    m = FRONTMATTER_RE.match(text)
    if not m:
        return None, "the file has no frontmatter"
    if old is not ... and frontmatter(text).get(key) not in (old, json.dumps(value)):
        return None, f"the value at {json.dumps(key)} changed since the scan"
    line, out, placed, skip = f"{key}: {json.dumps(value)}\n", [], False, False
    block = bare = False
    for row in m.group(1).splitlines(True):
        if skip and (row[:1] in (" ", "\t") or block and not row.strip() or bare and FM_ITEM_RE.match(row)):
            continue
        skip = re.match(rf"{re.escape(key)}[ \t]*:", row) is not None
        block = skip and row.split(":", 1)[1].lstrip().startswith(("|", ">"))
        bare = skip and not row.split(":", 1)[1].strip()
        if not skip:
            out.append(row)
        elif not placed:
            out.append(line)
            placed = True
    new = text[:m.start(1)] + "".join(out) + ("" if placed else line) + text[m.end(1):]
    if not frontmatter_holds(new, key, value):
        return None, "the frontmatter would not parse after the edit"
    return new, None


def frontmatter_holds(text, key, value):
    # Whether the block reads back: key holds exactly value, and each top-level row is a key, a
    # comment or a list item under a key with no inline value.
    bare = False
    for row in FRONTMATTER_RE.match(text).group(1).splitlines():
        if not row.strip() or row[0] in " \t#":
            continue
        if FM_ITEM_RE.match(row):
            if not bare:
                return False
        elif ":" in row:
            tail = row.split(":", 1)[1].strip()
            bare = not tail or tail[0] in "#&!"  # a comment, an anchor or a tag before the list
        else:
            return False
    return frontmatter(text).get(key) == json.dumps(value)


def edited(text, edit, rerun=True):
    # (the text after the edit, None) or (None, why), checked against the file's current text.
    # The text unchanged means the edit is already in place (a rerun); propose passes
    # rerun=False, so a replace's find text must be there.
    if edit["kind"] == "frontmatter-set":
        return frontmatter_set(text, edit["key"], edit["value"], edit.get("old", ...))
    if edit["kind"] == "json-set":
        return json_set(text, edit["path"], edit["value"], edit.get("old"))
    find, new = edit["find"], edit["replace"]
    if rerun and text.count(find) == new.count(find) and (not new or text.count(new) == 1):
        return text, None
    n = text.count(find)
    return (text.replace(find, new, 1), None) if n == 1 else (None, f"the find text occurs {n} times, not once")


GUARD_NOTE = "replacement overlaps the text next to the find"


def overlap_why(text, find, replace):
    # GUARD_NOTE when replace holds one of the 12-character windows that end or start 0..3
    # characters off the find: the replacement would repeat text that stays next to it.
    s = text.find(find)
    if not replace or s < 0:
        return None
    e = s + len(find)
    for j in range(4):
        for a in (s - j - 12, e + j):
            if a >= 0 and a + 12 <= len(text) and text[a:a + 12] in replace:
                return GUARD_NOTE
    return None


def backup_texts(home):
    # {original path: [its text in each backup]} over every past apply.
    texts = {}
    for m in glob.glob(os.path.join(glob.escape(hygiene_dir(home)), "backup-*", "manifest.json")):
        data = load_json(m)
        for e in data if isinstance(data, list) else []:
            if isinstance(e, dict) and isinstance(e.get("original"), str) and isinstance(e.get("copy"), str):
                text = read_utf8(os.path.join(os.path.dirname(m), os.path.basename(e["copy"])))[1]
                if text is not None:
                    texts.setdefault(e["original"], []).append(text)
    return texts


def read_utf8(path):
    # (bytes, text) of a file; (None, None) when it does not read or is not UTF-8 (a rewrite
    # from a lossy decode would corrupt it).
    try:
        with open(path, "rb") as f:
            raw = f.read()
        return raw, raw.decode("utf-8")
    except (OSError, UnicodeDecodeError):
        return None, None


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def write_atomic(path, data):
    # bytes to path through a temp file in its directory + os.replace, keeping the file's mode.
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".hygiene-")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        if os.path.exists(path):
            shutil.copymode(path, tmp)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def judge(home, edit, scope, raw, texts, backups):
    # (the real path the edit writes, whether that is a mapped source, the text after the edit, None)
    # or (.., None, why); a text equal to texts[real] means the edit is already in place. A file is read
    # into raw and texts once; backups() gives backup_texts.
    real, mapped, why = edit_target(home, edit, scope)
    if why:
        return real, mapped, None, why
    if real not in texts:
        raw[real], texts[real] = read_utf8(real)
    new, why = edited(texts[real], edit) if texts[real] is not None else (None, NOT_TEXT)
    if why:
        return real, mapped, None, why
    try:
        new.encode("utf-8")
    except UnicodeEncodeError:  # a lone surrogate, valid as a JSON escape only
        return real, mapped, None, "the edited text does not encode as UTF-8"
    # The find text gone is a rerun of this replace only when a past apply backed the file up
    # while it held that text; else the find is stale.
    find = edit.get("find")
    if new == texts[real] and isinstance(find, str) and find not in new \
            and not any(find in text for text in backups().get(real, [])):
        return real, mapped, None, "the find text occurs 0 times, not once"
    return real, mapped, new, None


def apply_proposals(home, run_dir, ids):
    # The approved proposals' edits, one line per id. Every check runs on the current text of
    # the file the edit writes (the mapped source when mapped) before any write; then every
    # file an edit passed for is backed up to backup-<ts>/ with manifest.json, then written.
    data = load_json(os.path.join(run_dir, "proposals.json"))
    props = {p["id"]: p for p in data if isinstance(p, dict) and isinstance(p.get("id"), str)} \
        if isinstance(data, list) else {}
    scope, lines, raw, texts, touched, done = edit_scope(home, run_dir), [], {}, {}, {}, {}
    backups = functools.lru_cache(maxsize=None)(lambda: backup_texts(home))
    for pid in dict.fromkeys(ids):
        p = props.get(pid)
        if p is None:
            lines.append(f"{pid}: not in proposals.json")
            continue
        if not edit_ok(p.get("edit")):
            lines.append(f"{pid}: skipped: {MANUAL_EDIT}")
            continue
        real, mapped, new, why = judge(home, p["edit"], scope, raw, texts, backups)
        if why:
            lines.append(f"{pid}: refused: {why}")
            continue
        find = p["edit"].get("find")
        verb = "already applied to" if new == texts[real] else "applied to"
        shown = []
        if verb == "applied to" and isinstance(find, str):
            old = texts[real]
            ls = old.rfind("\n", 0, old.find(find)) + 1
            shown = [f"  - {old[ls:].split(chr(10), 1)[0][:160]}", f"  + {new[ls:].split(chr(10), 1)[0][:160]}"]
        lines.append((pid, f"{verb} {disp(home, real)}" + (f"; {SOURCE_NOTE}" if mapped else ""), real, shown))
        if verb == "applied to":  # what undo reverts on a file the operator changed after the apply
            kind = p["edit"].get("kind")
            done.setdefault(real, []).append({"id": pid, "kind": kind, "find": find, "replace": p["edit"]["replace"]}
                                             if kind == "replace" else {"id": pid, "kind": kind})
        texts[real] = new
        touched[real] = True
    if not touched:
        return lines
    backup = None
    try:
        backup = new_dir(hygiene_dir(home), "backup-" + stamp())
        manifest = []
        for n, path in enumerate(touched):
            copy = f"{n}-{os.path.basename(path)}"
            write_atomic(os.path.join(backup, copy), raw[path])
            manifest.append({"original": path, "sha256": sha256(raw[path]),
                             "applied_sha256": sha256(texts[path].encode("utf-8")), "copy": copy,
                             "edits": done.get(path, [])})
        write_atomic(os.path.join(backup, "manifest.json"), json.dumps(manifest, indent=2).encode("utf-8"))
    except OSError as e:
        if backup is not None:
            shutil.rmtree(backup, ignore_errors=True)  # partial copies without a manifest no undo can use
        return [x if isinstance(x, str) else f"{x[0]}: refused: the backup failed ({e})" for x in lines]
    failed, written, changed = {}, set(), set()
    for path in touched:
        if texts[path] != raw[path].decode("utf-8"):
            if read_utf8(path)[0] != raw[path]:
                changed.add(path)
                continue
            try:
                write_atomic(path, texts[path].encode("utf-8"))
                written.add(path)
            except OSError as e:
                failed[path] = str(e)
    stale = ""
    if changed:  # a refused file got no write: undo must not revert the other writer's text
        try:
            write_atomic(os.path.join(backup, "manifest.json"),
                         json.dumps([m for m in manifest if m["original"] not in changed], indent=2).encode("utf-8"))
        except OSError as e:
            stale = f"; its manifest still lists the refused files ({e})"
    ts = os.path.basename(backup)[len("backup-"):]
    out = []
    for x in lines:
        if isinstance(x, str):
            out.append(x)
        elif x[2] in changed:
            out.append(f"{x[0]}: refused: file changed during apply")
        elif x[2] in failed:
            out.append(f"{x[0]}: write failed ({failed[x[2]]})")
        else:
            out += [f"{x[0]}: {x[1]}"] + (x[3] if x[2] in written else [])  # no preview for a file left as it was
    return out + [f"backup {ts}: undo with collect.py undo {ts}{stale}"]


def current_sha256(path):
    # The file's sha256, or None when it is missing or unreadable: either way it is no
    # longer the content an apply wrote.
    try:
        with open(path, "rb") as f:
            return sha256(f.read())
    except OSError:
        return None


def undo_backup(home, ts):
    # The files of backup-<ts> restored from its manifest. Every copy's sha256 is checked first:
    # one bad entry or mismatch restores nothing. A manifest entry that also holds the applied
    # content's sha256 (applied_sha256, written since the first manifests) restores only a file
    # still holding it. A file changed after the apply gets its recorded edits reverted on its
    # current text (revert_edits); with no edits recorded it is refused by name. The other files
    # still restore, and any refusal makes the undo exit non-zero.
    root = os.path.join(hygiene_dir(home), "backup-" + ts)
    manifest = load_json(os.path.join(root, "manifest.json")) if BACKUP_TS_RE.fullmatch(ts) else None
    if not isinstance(manifest, list) or not manifest:
        return [f"no backup {ts}"], 0
    restore, bad = [], []
    for e in manifest:
        ok = isinstance(e, dict) and all(isinstance(e.get(k), str) for k in ("original", "sha256", "copy"))
        data = None
        if ok and os.path.isabs(e["original"]):
            try:
                with open(os.path.join(root, os.path.basename(e["copy"])), "rb") as f:
                    data = f.read()
            except OSError:
                pass
        if data is None or sha256(data) != e["sha256"]:
            name = e.get("original") if isinstance(e, dict) else None
            bad.append(f"refused {name if isinstance(name, str) else 'a manifest entry'}: the backup copy is "
                       "missing or does not match its sha256")
        else:
            restore.append((e["original"], data, e.get("applied_sha256"), e.get("edits")))
    if bad:
        return bad + ["nothing restored"], 0
    lines, refused = [], 0
    for path, data, applied, edits in restore:
        # A file that still holds the original (its apply write failed) restores as a no-op, not refused.
        if applied is not None and current_sha256(path) not in (applied, sha256(data)):
            if isinstance(edits, list) and edits:
                out, n = revert_edits(home, path, edits)
                lines += out
                refused += n
                continue
            lines.append(f"refused {disp(home, path)}: changed since apply; not restored")
            refused += 1
            continue
        try:
            write_atomic(path, data)
            lines.append(f"restored {disp(home, path)}")
        except OSError as e:
            refused += 1
            lines.append(f"refused {disp(home, path)}: restore failed ({e})")
    return lines, (1 if refused else 0)


def revert_edits(home, path, edits):
    # A file changed since apply: each recorded replace edit, newest first, reversed on the
    # current text when its replace text is there once, so the operator's own changes stay.
    # Returns (lines, refused count); the file is written once when any edit reverted.
    text = read_utf8(path)[1]
    if text is None:
        return [f"refused {disp(home, path)}: changed since apply and not UTF-8 text; not restored"], 1
    lines, refused, reverted = [], 0, False
    for e in reversed(edits):
        e = e if isinstance(e, dict) else {}
        pid = e["id"] if isinstance(e.get("id"), str) else "an edit"
        find, new = e.get("find"), e.get("replace")
        if e.get("kind") != "replace" or not isinstance(find, str) or not isinstance(new, str):
            why = f"a {e.get('kind')} edit reverts only on a file unchanged since apply"
        elif not new:
            why = "the edit deleted text, so its place in the changed file is unknown"
        elif text.count(new) != 1:
            why = f"replace text not found once in {disp(home, path)}"
        else:
            text, reverted = text.replace(new, find, 1), True
            lines.append(f"reverted {pid} in {disp(home, path)}")
            continue
        lines.append(f"refused {pid}: {why}")
        refused += 1
    if reverted:
        try:
            write_atomic(path, text.encode("utf-8"))
        except OSError as e:
            return [f"refused {disp(home, path)}: restore failed ({e})"], refused + 1
    return lines, refused


def propose(home, run_dir, items, source="model"):
    # Model-derived proposals appended to the scan run's proposals.json, one line per item: the
    # seven shape keys (any other key dropped), an id P-<CHECK>-<n> not yet taken, and no edit
    # or one apply would make now (edit_ok, edit_target, edited). Rejected items are never stored.
    # Each call in a scan run dir appends its lines to propose.jsonl, so a dropped item stays traceable.
    if not is_run_dir(home, run_dir):
        return [f"rejected: {run_dir} is not a scan run dir"]
    lines = propose_items(home, run_dir, items)
    entry = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "source": source, "lines": lines}
    try:
        with open(os.path.join(run_dir, "propose.jsonl"), "a", encoding="utf-8") as log:
            log.write(json.dumps(entry) + "\n")
    except OSError as e:
        print(f"propose.jsonl not written: {e}", file=sys.stderr)
    return lines


def propose_items(home, run_dir, items):
    path = os.path.join(run_dir, "proposals.json")
    current = load_json(path)
    if not isinstance(items, list):
        return ["rejected: stdin is not a JSON list"]
    ids = {p["id"] for p in current if isinstance(p, dict) and isinstance(p.get("id"), str)}
    scope, lines, added = edit_scope(home, run_dir), [], []
    for n, item in enumerate(items):
        pid = item.get("id") if isinstance(item, dict) else None
        good_id = isinstance(pid, str) and PROPOSAL_ID_RE.fullmatch(pid) is not None
        edit, why = item.get("edit") if isinstance(item, dict) else None, None
        if not isinstance(item, dict):
            why = "not an object"
        elif any(k not in item for k in SHAPE_KEYS):
            why = "missing " + ", ".join(k for k in SHAPE_KEYS if k not in item)
        elif not good_id:
            why = "the id is not P-<CHECK>-<n>"
        elif pid in ids:
            why = "the id is taken"
        elif deck_rule(home, item.get("target")):
            why = f"deck rewrites {disp(home, item['target'])}"
        elif isinstance(edit, dict) and deck_rule(home, edit.get("file")):
            why = f"deck rewrites {disp(home, edit['file'])}"
        elif edit is not None and not edit_ok(edit):
            why = "the edit is not a json-set, frontmatter-set or replace with its fields"
        elif edit is not None:
            real, _, why = edit_target(home, edit, scope)
            if not why:
                text = read_utf8(real)[1]
                why = NOT_TEXT if text is None else edited(text, edit, rerun=False)[1]
        if why:
            lines.append(f"{pid if good_id else f'item {n}'}: rejected: {why}")
            continue
        note = overlap_why(text, edit["find"], edit["replace"]) if edit is not None \
            and edit["kind"] == "replace" else None
        ids.add(pid)
        added.append({**{k: item[k] for k in SHAPE_KEYS},
                      **({"edit": edit} if edit is not None and not note else {})})
        lines.append(f"{pid}: accepted" + (f" (edit dropped: {note})" if note else ""))
    if added:
        write_atomic(path, json.dumps(current + added).encode("utf-8"))
    return lines


# Checks whose proposal fixes a rule that is wrong, stale or missing: the report lists them first.
FIX_CHECKS = {"RULE-BROKEN", "RULE-ADD", "MD-STALE", "PROMPT", "PROMPTGAP", "CFG-HOOKS"}


def applied_ids(home, run_dir, props):
    # The ids of the proposals whose edit the files hold now: judged from the files, so an undo or an
    # edit made by hand needs no bookkeeping.
    scope, raw, texts, out = edit_scope(home, run_dir), {}, {}, set()
    backups = functools.lru_cache(maxsize=None)(lambda: backup_texts(home))
    for p in props:
        if edit_ok(p.get("edit")):
            real, _, new, why = judge(home, p["edit"], scope, raw, texts, backups)
            if not why and new == texts[real]:
                out.add(p["id"])
    return out


def list_lines(home: str, run_dir: str) -> list[str]:
    # Every proposal of the run as a report: the fixes, then the token savings by the gain of 1
    # load, then the other advice; in a section an edit ranks before a manual one, then file order.
    # The ones already applied come last, outside the head line's count.
    previews = preview_lines(home, run_dir)
    current = load_json(os.path.join(run_dir, "proposals.json"))
    props = [p for p in current if isinstance(p, dict) and isinstance(p.get("id"), str)]
    declined = load_declined(home)
    shown = [p for p in props if not any(k in declined for k in decline_keys(p))]
    in_place = applied_ids(home, run_dir, shown)
    hidden, props = len(props) - len(shown), [p for p in shown if p["id"] not in in_place]
    applied = [p for p in shown if p["id"] in in_place]

    def num(value, low):
        return value if isinstance(value, int) and not isinstance(value, bool) and value >= low else None

    def per_load(p):
        return (num(p.get("gain_tokens_est"), 0) or 0) // (num(p.get("loads"), 1) or 1)

    sections = (("Fixes: a rule that is wrong, stale or missing", lambda p: p.get("check") in FIX_CHECKS),
                ("Token savings, the largest gain per load first", lambda p: per_load(p) > 0),
                ("Other advice", lambda p: True))
    head = f"{len(props)} proposals in this run."
    if applied:
        head += f" {len(applied)} already applied, listed last."
    if hidden:
        head += f" {hidden} declined earlier, hidden ({declined_path(home)})."
    lines, n, left = [head], 0, list(enumerate(props))
    for label, keep in sections:
        rows = sorted((ip for ip in left if keep(ip[1])),
                      key=lambda ip: (-per_load(ip[1]), previews[ip[1]["id"]] == "manual edit", ip[0]))
        left = [ip for ip in left if ip not in rows]
        if rows:
            lines.append(f"{label} ({len(rows)}):")
        for _, p in rows:
            n += 1
            loads = num(p.get("loads"), 2)
            gain = f" · ~{short(per_load(p))} tok per load" if per_load(p) else ""
            times = f" × {loads} loads" if gain and loads else ""
            lines.append(f"{n}. {p['id']}{gain}{times} · {p.get('title')} · {p.get('target')} · "
                         f"{previews[p['id']]}")
    if applied:
        lines.append(f"Already applied ({len(applied)}):")
    lines += [f"{i}. {p['id']} · {p.get('title')} · {p.get('target')} · applied" for i, p in enumerate(applied, n + 1)]
    return lines


def preview_lines(home: str, run_dir: str) -> dict[str, str]:
    if not is_run_dir(home, run_dir):
        raise ValueError(f"{run_dir} is not a scan run dir")
    current = load_json(os.path.join(run_dir, "proposals.json"))
    proposals = {p["id"]: p for p in (current if isinstance(current, list) else [])
                 if isinstance(p, dict) and isinstance(p.get("id"), str)}

    def clip(text, max_chars):
        text = re.sub(r"\s+", " ", text)
        return text if len(text) <= max_chars else text[:max_chars - 1] + "…"

    out = {}
    for pid in proposals:
        edit = proposals[pid].get("edit")
        if not edit_ok(edit):
            out[pid] = "manual edit"
        elif edit["kind"] == "replace":
            find, new = edit["find"], edit["replace"]
            out[pid] = f'"{clip(find, 45)}" → "{clip(new, 45)}"' if new else f'remove "{clip(find, 90)}"'
        else:
            name = os.path.basename(edit["file"])
            value = json.dumps(edit["value"])
            text = f"{name}: {'.'.join(edit['path'])} = {value}" if edit["kind"] == "json-set" \
                else f"{name} frontmatter {edit['key']}: {value}"
            out[pid] = clip(text, 100)
    return out


def prompt_proposals(home, run_dir, findings_path):
    # (propose's lines, exit code): each prompt-audit finding as a P-PROMPT-<n> proposal; a replace
    # edit only for a remove or rewrite in a non-plugin file that holds the evidence exactly once.
    if not is_run_dir(home, run_dir):
        print(f"collect: {run_dir} is not a scan run dir", file=sys.stderr)
        return None, 2
    scope, data = load_json(os.path.join(run_dir, "prompt-scope.json")), load_json(findings_path)
    if not isinstance(scope, dict) or not all(isinstance(scope.get(k), str) for k in ("root", "config")) \
            or not isinstance(data, dict) or not isinstance(data.get("findings"), list):
        print("collect: prompt-scope.json or the findings file is unreadable or has the wrong shape",
              file=sys.stderr)
        return None, 1
    items = []
    for f in data["findings"]:
        if not isinstance(f, dict) or not all(isinstance(f.get(k), str) for k in ("id", "file", "evidence", "action")):
            print(f"collect: skipped a malformed finding: {str(f)[:80]}", file=sys.stderr)
            continue
        key, evidence, action = f["file"], f["evidence"], f["action"]
        replacement = f["replacement"] if isinstance(f.get("replacement"), str) else ""
        path = scope["config"] + "/" + key[len("~config/"):] if key.startswith("~config/") \
            else os.path.join(scope["root"], key)
        gain = len(evidence) if action == "remove" \
            else max(0, len(evidence) - len(replacement)) if action == "rewrite" else 0
        find = f["find"] if isinstance(f.get("find"), str) and f["find"] else evidence
        edit = None
        if action in ("remove", "rewrite") and f.get("plugin") is not True and find \
                and (read_utf8(path)[1] or "").count(find) == 1:
            edit = {"kind": "replace", "file": path, "find": find,
                    "replace": replacement if action == "rewrite" else ""}
            if edit_target(home, edit, edit_scope(home, run_dir))[2]:
                edit = None  # a file outside the scan's edit scope: keep the finding as a manual edit
        n = int("".join(c for c in f["id"] if c.isdecimal()) or 0)  # isdigit() takes "²", which int() rejects
        items.append(proposal("PROMPT", n, f"{key}:{f.get('line')} {f.get('pattern')}"[:80], gain, path,
                              f"{action}: {f.get('why')}", edit))
    if data.get("complete") is False:
        gaps = [g for g in data.get("gaps") or [] if isinstance(g, str)] if isinstance(data.get("gaps"), list) else []
        items.append(proposal("PROMPTGAP", 1, ("prompt audit partial: " + "; ".join(gaps))[:80], 0, findings_path,
                              "rerun the scout: the prompt audit did not finish"))
    return propose(home, run_dir, items, "prompt-audit"), 0


def main(argv=None):
    # --home reaches every subcommand through the shared parent parser.
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--home", default=os.path.expanduser("~"))
    parser = argparse.ArgumentParser(prog="collect.py", description="Claude hygiene collector.")
    sub = parser.add_subparsers(dest="cmd", required=True)
    gate = sub.add_parser("gate", parents=[common], help="context-window usage of one session")
    gate.add_argument("--session", required=True)
    scan_p = sub.add_parser("scan", parents=[common])
    scan_p.add_argument("--days", type=int, default=30)
    latest_p = sub.add_parser("latest", parents=[common], help="the newest scan run dir of this directory")
    latest_p.add_argument("--max-age", type=int, required=True, metavar="SECONDS")
    apply_p = sub.add_parser("apply", parents=[common])
    apply_p.add_argument("--run", required=True, help="the scan run dir whose proposals were presented")
    apply_p.add_argument("ids", nargs="+")
    undo_p = sub.add_parser("undo", parents=[common])
    undo_p.add_argument("ts")
    propose_p = sub.add_parser("propose", parents=[common], help="append model proposals (a JSON list on stdin)")
    propose_p.add_argument("run_dir")
    propose_p.add_argument("--source", default="model", help="the pass that made the items, for propose.jsonl")
    list_p = sub.add_parser("list", parents=[common], help="every proposal of a run, ranked")
    list_p.add_argument("run_dir")
    decline_p = sub.add_parser("decline", parents=[common], help="hide proposals from later reports")
    decline_p.add_argument("run_dir")
    decline_p.add_argument("ids", nargs="+")
    prompt_p = sub.add_parser("prompt-proposals", parents=[common], help="prompt-audit findings as proposals")
    prompt_p.add_argument("run_dir")
    prompt_p.add_argument("findings")
    prompt_run_p = sub.add_parser("prompt-run", parents=[common], help="run the prompt audit headless")
    prompt_run_p.add_argument("run_dir")
    prompt_run_p.add_argument("--model", required=True)
    prompt_run_p.add_argument("--effort", required=True)
    args = parser.parse_args(argv)
    rc = 0
    if args.cmd == "gate":
        out = gate_pct(args.home, args.session)
    elif args.cmd == "scan":
        out = scan(args.home, args.days)
    elif args.cmd == "latest":
        out = {"run_dir": latest(args.home, args.max_age)}
    elif args.cmd == "apply":
        out = apply_proposals(args.home, args.run, args.ids) if is_run_dir(args.home, args.run) \
            else [f"rejected: {args.run} is not a scan run dir"]
    elif args.cmd == "undo":
        out, rc = undo_backup(args.home, args.ts)
    elif args.cmd == "decline":
        out = decline(args.home, args.run_dir, args.ids)
    elif args.cmd == "list":
        try:
            print("\n".join(list_lines(args.home, args.run_dir)))
        except ValueError as exc:
            print(f"collect: {exc}", file=sys.stderr)
            return 2
        return 0
    elif args.cmd == "prompt-proposals":
        out, rc = prompt_proposals(args.home, args.run_dir, args.findings)
        if out is None:
            return rc
    elif args.cmd == "prompt-run":
        from prompt_run import run

        line, rc = run(args.home, args.run_dir, args.model, args.effort)
        print(line)
        return rc
    else:
        # a model reply may come fenced: drop a leading ```json or ``` line and a trailing ``` line
        body = re.sub(r"\A\s*```(?:json)?[ \t]*\r?\n", "", sys.stdin.read())
        body = re.sub(r"\r?\n```\s*\Z", "", body)
        try:
            items = json.loads(body)
        except ValueError:
            items = None
        out = propose(args.home, args.run_dir, items, args.source)
    print(json.dumps(out))
    return rc


if __name__ == "__main__":
    sys.exit(main())
