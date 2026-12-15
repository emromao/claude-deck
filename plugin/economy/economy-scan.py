#!/usr/bin/env python3
# Measures the economy features' week from ~/.claude/projects transcripts
# and prints the success-check lines. The one
# streaming pass, the cold-send timing and the re-read spotting come from the
# 2026-11-02 measurement scripts (pro-kit-ref/d_transcripts.py + d_tables.py);
# only what the lines need is kept — no /tmp paths, no command buckets.
# Version: 19
# Last Changed: 2026-12-14 UTC
import argparse
import collections
import glob
import importlib.util
import json
import os
import pathlib
import sys
import time

# Claude Code dedups unchanged Reads from this version on: a re-read whose
# result starts with this is a stub, not a full-content re-read.
DEDUP_VERSION = "2.1.316"
DEDUP_STUB = "File unchanged since last read"
# 2.1.317 dropped the stub: from it on, a re-read of an unchanged file comes back in full.
FULL_REREAD_VERSION = "2.1.317"
# The mid-size Bash results.
BASH_MIN_CHARS = 4_000
BASH_MAX_CHARS = 10_000

_sp = importlib.util.spec_from_file_location(
    "_transcripts",
    pathlib.Path(__file__).resolve().parents[1] / "skills" / "claude-audit" / "_transcripts.py",
)
_transcripts = importlib.util.module_from_spec(_sp)
_sp.loader.exec_module(_transcripts)
ts_parse, result_text, version_at_least, is_real_row, COLD_GAP_S, cache_missed, cache_ttl_s = (
    _transcripts.ts_parse, _transcripts.result_text, _transcripts.version_at_least,
    _transcripts.is_real_row, _transcripts.COLD_GAP_S, _transcripts.cache_missed, _transcripts.cache_ttl_s,
)


def _load(name: str, file: str):
    spec = importlib.util.spec_from_file_location(name, pathlib.Path(__file__).with_name(file))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_replay = _load("econ_replay_scan", "replay.py")


def read_key(inp: dict) -> tuple:
    # A Read's identity, without the agent: a transcript is one agent's.
    # A list or dict value (a malformed input) is unhashable: its repr keys it instead.
    return tuple(repr(v) if isinstance(v, (list, dict)) else v
                 for v in (inp.get(k) for k in ("file_path", "offset", "limit", "pages", "allow_large")))


def transcript_paths(projects: str, cutoff: float) -> list:
    """The transcripts changed since `cutoff`, one per session file: a resumed session copied into
    a second project folder keeps its newest copy (by mtime, as collect.find_transcript)."""
    newest = {}
    for path in glob.iglob(os.path.join(projects, "**", "*.jsonl"), recursive=True):
        try:
            mtime = os.path.getmtime(path)
        except OSError:
            continue
        if mtime < cutoff:
            continue
        parts = pathlib.Path(path).parts
        key = parts[-3:] if "/subagents/" in path else parts[-1]  # <session>/subagents/<agent>.jsonl or <session>.jsonl
        if key not in newest or mtime > newest[key][0]:
            newest[key] = (mtime, path)
    return [path for _, path in newest.values()]


class Scan:
    """scan() one transcript at a time: economy-report feeds add() the rows it parsed already."""

    def __init__(self, days: int, cutoff: float):
        self.cutoff = cutoff
        self.agg: dict = {
            "days": days,
            "files": collections.Counter(),  # transcripts per kind
            "bash_mid": collections.Counter(),  # Bash results of BASH_MIN < chars <= BASH_MAX per kind
            "cc_main": 0,  # main cache_creation_input_tokens
            "cold_n": 0,
            "cold_tok": 0,  # cache_creation tokens at cold sends
            "tool_chars": 0,  # every tool_result's chars
            "reread_full_n": 0,
            "reread_full_chars": 0,
            "reread_stub_n": 0,
        }

    def add(self, path: str, rows) -> None:
        for _ in self.track(path, rows):
            pass

    def track(self, path: str, rows):
        """Count rows while forwarding them to the report's other consumers."""
        agg, cutoff = self.agg, self.cutoff
        kind = "subagent" if "/subagents/" in path else "main"
        agg["files"][kind] += 1
        calls = {}  # tool_use_id -> {'tool': name, 'path': ..., 'reread': bool}
        reads = {}  # read_key -> {'edited': bool}, set when a Read's result lands
        seen = set()
        last_asst_ts = None
        pending_cold = None
        prompt, ttl = 0, COLD_GAP_S  # the previous counted call's prompt and cache lifetime
        for r in rows:
            yield r
            row_ts = ts_parse(r.get("timestamp"))
            if row_ts is not None and row_ts.timestamp() < cutoff:
                continue
            row_type = r.get("type")
            if row_type == "assistant":
                m = r.get("message")
                if not isinstance(m, dict):
                    continue
                u = m.get("usage")
                usum = (
                    (u or {}).get("cache_creation_input_tokens") or 0
                ) + ((u or {}).get("cache_read_input_tokens") or 0) + (
                    (u or {}).get("input_tokens") or 0
                )
                real = is_real_row(m)
                ts = ts_parse(r.get("timestamp"))
                if ts and real:
                    last_asst_ts = ts
                mid = m.get("id")
                if mid and mid not in seen:
                    seen.add(mid)
                    if u:
                        if kind == "main":
                            agg["cc_main"] += u.get("cache_creation_input_tokens") or 0
                        if usum > 0:
                            # a cold send: a cache miss after a gap over the previous call's cache lifetime
                            if pending_cold is not None and pending_cold > ttl and cache_missed(prompt, u):
                                agg["cold_n"] += 1
                                agg["cold_tok"] += u.get("cache_creation_input_tokens") or 0
                            pending_cold, prompt, ttl = None, usum, cache_ttl_s(u, ttl)
                for b in m.get("content") or []:
                    # Placeholder rows ({"type":"tool_use"} with no name/id) are skipped.
                    if not isinstance(b, dict) or b.get("type") != "tool_use":
                        continue
                    if not b.get("name") or not b.get("id"):
                        continue
                    name = b.get("name")
                    inp = b["input"] if isinstance(b.get("input"), dict) else {}
                    rec: dict = {"tool": name}
                    if name == "Read":
                        rec["key"] = read_key(inp)
                        before = reads.get(rec["key"])
                        rec["reread"] = bool(before and not before["edited"])
                    elif name != "Bash":
                        if name in ("Edit", "Write", "MultiEdit", "NotebookEdit"):
                            ep = inp.get("file_path") or inp.get("notebook_path") or ""
                            for key, state in reads.items():
                                if key[0] == ep:
                                    state["edited"] = True
                    calls[b["id"]] = rec
            elif row_type == "user":
                m = r.get("message")
                if not isinstance(m, dict):
                    continue
                c = m.get("content")
                blocks = (
                    [{"type": "prompt_text", "text": c}]
                    if isinstance(c, str)
                    else (c if isinstance(c, list) else [])
                )
                for b in blocks:
                    if not isinstance(b, dict):
                        continue
                    if b.get("type") == "tool_result":
                        text = result_text(b.get("content"))
                        chars = len(text)
                        agg["tool_chars"] += chars
                        rec = calls.get(b.get("tool_use_id"))
                        # An error result (a refusal, a missing file) is neither a re-read nor a first read.
                        ok = not b.get("is_error")
                        if rec:
                            version = r.get("version")
                            if rec["tool"] == "Bash" and BASH_MIN_CHARS < chars <= BASH_MAX_CHARS:
                                agg["bash_mid"][kind] += 1
                            elif rec["tool"] == "Read" and rec.get("reread") and ok:
                                if version_at_least(version, DEDUP_VERSION) and text.startswith(DEDUP_STUB):
                                    agg["reread_stub_n"] += 1
                                elif version_at_least(version, FULL_REREAD_VERSION):
                                    agg["reread_full_n"] += 1
                                    agg["reread_full_chars"] += chars
                            if rec["tool"] == "Read" and ok:
                                # A Read after an edit is a first Read again.
                                reads[rec["key"]] = {"edited": False}
                    elif b.get("type") == "prompt_text":
                        if r.get("isMeta") or (b.get("text") or "").startswith("<"):
                            continue
                        ts = ts_parse(r.get("timestamp"))
                        if ts and last_asst_ts and kind == "main":
                            gap = (ts - last_asst_ts).total_seconds()
                            if gap > COLD_GAP_S:
                                pending_cold = gap

    def finish(self) -> dict:
        """The aggregate."""
        agg = self.agg
        out = dict(agg)
        out["files"] = {"main": agg["files"]["main"], "subagent": agg["files"]["subagent"]}
        out["bash_mid"] = {"main": agg["bash_mid"]["main"], "subagent": agg["bash_mid"]["subagent"]}
        return out


def scan(projects: str, days: int) -> dict:
    """The week's aggregate: transcripts changed in the last `days` days."""
    cutoff = time.time() - days * 86400
    one = Scan(days, cutoff)
    for path in transcript_paths(projects, cutoff):
        one.add(path, _replay.read_rows(path))
    return one.finish()


def report(result: dict) -> list:
    """The success-check lines, in the spec's words and bars."""
    cc = result["cc_main"]
    cold = result["cold_tok"] / cc * 100 if cc else 0.0
    per = []
    for kind in ("main", "subagent"):
        n = result["files"][kind]
        per.append(result["bash_mid"][kind] / n if n else 0.0)
    tool_chars = result["tool_chars"]
    reread = result["reread_full_chars"] / tool_chars * 100 if tool_chars else 0.0
    return [
        f"cold sends: {cold:.1f}% of main-session cache writes (28% before; goal below 15%)",
        f"Bash results of 4K-10K chars per session: main {per[0]:.1f}, subagent {per[1]:.1f}",
        f"Read re-reads with full content on {FULL_REREAD_VERSION}+: {reread:.1f}% of tool-result chars",
    ]


def main(argv: list) -> int:
    home = os.path.expanduser("~")
    ap = argparse.ArgumentParser(description="Measure the deck economy features' week.")
    ap.add_argument("--days", type=int, default=7, help="transcripts changed in the last N days")
    ap.add_argument("--projects", default=os.path.join(home, ".claude", "projects"), help="transcripts folder")
    ap.add_argument("--json", default=None, metavar="FILE", help="write the whole aggregate as JSON")
    args = ap.parse_args(argv)
    result = scan(args.projects, args.days)
    if args.json:
        with open(args.json, "w", encoding="utf-8") as f:
            json.dump(result, f, indent=1)
            f.write("\n")
    for line in report(result):
        print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
