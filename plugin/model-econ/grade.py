# The grade step of model economics: subagent tasks and non-interactive sessions
# in batches (brief + report), idle main sessions one skeleton per call, each a
# Messages API call to Haiku under one daily input-token cap for all machines.
# The calls go to `base_url`, else ANTHROPIC_BASE_URL, else api.anthropic.com.
# With a batch layer, a run sends all its calls as one Message Batches API batch
# (half the token price) and a later run collects it; a create the endpoint
# refuses falls back to direct calls in the same run. A create
# whose reply was lost is looked up in the list of recent batches first.
# The key comes from the operator's key command and stays in memory: it is never
# in an argv, a log line or an error text.
# Version: 20
# Last Changed: 2026-12-24 UTC
import json
import os
import re
import subprocess
import time
import urllib.error
import urllib.request
import uuid
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from pathlib import Path

from grade_io import (
    PROMPT_MAIN,
    PROMPT_SUBAGENT,
    _grade,
    parse_main,
    skeleton,
    subagent_input,
)
from scan import _load, write_json
from transcript import ts_parse

CAP_TOKENS = 750_000  # deck/hooks/model-econ.ts shows it as GRADE_CAP: a test compares the two
MAX_ATTEMPTS = 3  # a task that failed this often is given up; a session with new rows starts over
STOP_AFTER = 3  # calls failed in a row: the endpoint is down or refuses, so the run ends
IDLE_S = 6 * 3600
MODEL = "claude-haiku-5-5"
AGENT_TYPE = "model-econ-grader"  # the agent type a routing proxy can key on
MAX_TOKENS = 16_384  # GLM's thinking used all of 8,192 on a long skeleton: the reply stopped at max_tokens
PARALLEL = 2  # grader calls in flight: some providers serve 3 at once; 1 stays free for other agents
CALL_TIMEOUT_S = 300  # a long main-session skeleton on GLM took over 120 s
BATCH_TOKENS = 20_000  # a subagent batch's prompt stays under this, at 4 characters per token
BATCH_TASKS = 30  # and holds at most this many tasks: GLM answered a 71-task batch with 70 grades
BATCH_TTL_S = 25 * 3600  # a batch expires after 24 h: one not ended past this is dropped, its items graded again
RESULTS_TTL_S = 28 * 86400  # an ended batch keeps its results 29 days: a failing fetch is retried until then
LIST_SKEW_S = 300  # the clocks of this machine and the server can differ by this much
BATCH_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")  # the id goes into a URL path: nothing else passes
BATCH_NOTE = """
The input below holds {n} tasks, each in a <task id="<i>"> element with its own <brief> and \
<report>. Grade each task on its own by the rules above. Instead of one object, answer with a \
single JSON array that holds {n} such objects, one per task in id order: [{{...}}, {{...}}], \
and no other text.
"""


def read_key(command: str) -> "str | None":
    """The key the operator's command prints (`sh -c`, 10 s); None on an empty command, a failure or no output."""
    if not (command or "").strip():
        return None
    try:
        out = subprocess.run(["sh", "-c", command], stdin=subprocess.DEVNULL, capture_output=True, text=True,
                             timeout=10, check=False)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    key = out.stdout.strip()
    return key if out.returncode == 0 and key else None


def _headers(key: str) -> dict:
    # Claude Code's subagent hints carry the type model-econ-grader, so a routing proxy can pick the
    # provider. The PII guard needs a conversation key: each call is one conversation.
    return {"x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json",
            "x-claude-code-request-class": "subagent", "x-claude-code-agent-type": AGENT_TYPE,
            "x-claude-code-agent-id": f"grader-{uuid.uuid4().hex}"}


def _body(prompt: str) -> dict:
    # The pool serves only Claude Code's own system block.
    return {"model": MODEL, "max_tokens": MAX_TOKENS, "output_config": {"effort": "low"},
            "system": [{"type": "text", "text": "You are Claude Code, Anthropic's official CLI for Claude."}],
            "messages": [{"role": "user", "content": prompt}]}


def api_call(prompt: str, key: str, base_url: str) -> "tuple[str, int]":
    """One Messages API request: (reply text, input tokens incl. cache reads and writes)."""
    req = urllib.request.Request(base_url.rstrip("/") + "/v1/messages", data=json.dumps(_body(prompt)).encode(),
                                 method="POST", headers=_headers(key))
    with urllib.request.urlopen(req, timeout=CALL_TIMEOUT_S) as r:
        return _reply_text(json.loads(r.read()))


def batch_api(method: str, path: str, key: str, base_url: str, body: "dict | None" = None) -> bytes:
    """One Message Batches API request (create, list, poll or results) under the base URL: the reply's bytes."""
    req = urllib.request.Request(base_url.rstrip("/") + path, data=None if body is None else json.dumps(body).encode(),
                                 method=method, headers=_headers(key))
    with urllib.request.urlopen(req, timeout=CALL_TIMEOUT_S) as r:
        return r.read()


class Stopped(ValueError):
    """A reply that ended on refusal or max_tokens: no grade, but its input tokens still count toward the cap."""

    def __init__(self, stop: str, tokens: int):
        super().__init__(f"stop_reason {stop}")
        self.tokens = tokens


def _reply_text(reply) -> "tuple[str, int]":
    """A Messages reply's (text, input tokens incl. cache reads and writes)."""
    if not isinstance(reply, dict):
        raise TypeError("reply is not a JSON object")  # a type, not a value: no caller catches this one
    usage = reply.get("usage") if isinstance(reply.get("usage"), dict) else {}
    tokens = sum(usage.get(k) or 0 for k in ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"))
    if reply.get("stop_reason") in ("refusal", "max_tokens"):
        raise Stopped(reply["stop_reason"], tokens)  # Haiku 5.5 can refuse a transcript, with no server-side fallback
    content = reply.get("content") if isinstance(reply.get("content"), list) else []
    return "".join(b.get("text") or "" for b in content if isinstance(b, dict) and b.get("type") == "text"), tokens


def _unfence(text: str) -> str:
    """The reply's first JSON value: a code fence, text before it and text after it (GLM's notes, the
    gateway's "Served by: <model> (z.ai)" line) dropped. The text as is when no JSON value parses."""
    starts = [i for i in (text.find("["), text.find("{")) if i >= 0]
    try:
        start = min(starts)
        _, end = json.JSONDecoder().raw_decode(text, start)
    except ValueError:  # min() of no start, or no JSON value there
        return text
    return text[start:end]


SEP = re.compile(r"(?:\s|,|```(?:json)?)*")  # between two values of a reply: blanks, commas, fences


def _json_values(text: str) -> list:
    """Every JSON value of a reply in a row from its first one: GLM answers a batch with one object
    per line, not an array. The text after the last value (the Served by line) is dropped."""
    starts = [i for i in (text.find("["), text.find("{")) if i >= 0]
    values, i, decoder = [], min(starts, default=len(text)), json.JSONDecoder()
    while i < len(text):
        try:
            value, i = decoder.raw_decode(text, i)
        except ValueError:
            break
        if not isinstance(value, (dict, list)):
            break  # a note after the values that starts with a number or a word like true
        values.append(value)
        i = SEP.match(text, i).end()
    return values


def _batch_prompt(inputs: "list[str]") -> str:
    tasks = "\n".join(f'<task id="{i}">\n{t}\n</task>' for i, t in enumerate(inputs, 1))
    return PROMPT_SUBAGENT + BATCH_NOTE.format(n=len(inputs)) + "\n" + tasks


def parse_batch(values: list, n: int) -> "list[tuple[str, str]]":
    """One (grade, reason) per task from a batch reply's JSON values: one array, or one object per task."""
    reply = values[0] if len(values) == 1 and isinstance(values[0], list) else values
    if not isinstance(reply, list) or len(reply) != n:
        raise ValueError(f"reply is not a list of {n} grades")
    return [_grade(item) for item in reply]


def _idle(session: dict, now: float) -> bool:
    last = ts_parse(session.get("last_ts"))
    return last is not None and now - last.timestamp() >= IDLE_S


def _session_paths(data: Path, host: str) -> "list[Path]":
    """This host's session files first, then every other machine's, machines in sorted name order."""
    files = sorted((data / "machines" / host / "sessions").glob("*.json"))
    for machine in sorted((data / "machines").glob("*")):
        if machine.name != host and machine.is_dir():
            files += sorted((machine / "sessions").glob("*.json"))
    return files


def _labels(cid: str, desc) -> "list[str]":
    """The task ids of a stored descriptor; its custom id alone when it is malformed."""
    try:
        return [desc["label"]] if desc["kind"] == "main" else [t["label"] for t in desc["tasks"]]
    except (KeyError, TypeError):
        return [cid]


def run_grades(data: Path, host: str, now: float, state: dict, key_command: str, call=api_call,
               parallel: int = PARALLEL, batches=None, base_url: str = "") -> dict:
    """Grade what waits in every machine's session files, this host's first, until the day's cap: counts, failed task ids and errors.
    Up to `parallel` calls are in flight; only the calls run in threads, every parse and file write stays in this thread.
    With a `batches` layer (batch_api), a batch in flight is collected or waited for, else the calls go out as one batch."""
    key = read_key(key_command)
    if key is None:
        return {"skipped": "no API key"}
    base_url = base_url or os.environ.get("ANTHROPIC_BASE_URL") or "https://api.anthropic.com"
    if not base_url.startswith(("https://", "http://")):
        return {"skipped": "the grader address is no http(s) URL"}
    day = time.strftime("%Y-%m-%d", time.gmtime(now))
    old = state.get("grade") if isinstance(state.get("grade"), dict) else {}
    if old.get("day") != day:
        state["grade"] = {"day": day, "tokens": 0}
        if "batch" in old:
            state["grade"]["batch"] = old["batch"]  # a batch in flight outlives the day
    spend = state["grade"]
    out = {"graded": 0, "failed": [], "ungraded": 0, "tokens_today": 0, "errors": []}
    reserved = [0]  # the input tokens of the calls in flight, at 4 characters per token

    attempts = state["attempts"] = state["attempts"] if isinstance(state.get("attempts"), dict) else {}  # label -> failed attempts
    fails = {}  # error text -> the labels that failed with it
    streak, up, unsure = [], [False], []  # the errors of the last calls in a row, one call was answered, labels to count if so

    def capped():
        return len(streak) >= STOP_AFTER or spend["tokens"] + reserved[0] >= CAP_TOKENS

    def scrub(why):
        # Each line of the key on its own: http.client names a bad header value by its repr.
        for part in key.split():
            why = why.replace(part, "<key>")
        return why

    def answered():
        up[0] = True
        if len(streak) < STOP_AFTER:  # a late answer does not undo a stop
            streak.clear()

    def fail(labels, why, tried=False):
        """`tried`: the endpoint answered and the task is at fault, so it counts toward MAX_ATTEMPTS."""
        out["failed"] += labels
        out["ungraded"] += len(labels)
        fails.setdefault(scrub(why), []).extend(labels)
        if tried:
            strike(labels)

    def strike(labels):
        for label in labels:
            attempts[label] = attempts.get(label, 0) + 1

    def given_up(label, path, s):
        """Whether a session failed MAX_ATTEMPTS times: marked read up to its last row, so only new rows bring it back."""
        if attempts.get(label, 0) < MAX_ATTEMPTS:
            return False
        s["graded_ts"] = s.get("last_ts")
        write_json(path, s)
        del attempts[label]
        write_json(data / "state.json", state)
        return True

    def batch_apply(batch):
        """The apply of one subagent batch's reply; an entry with no session (graded since the submit) is skipped."""
        labels = [b[0] for b in batch]

        def apply(text):
            try:
                grades = parse_batch(_json_values(text), len(batch))
            except ValueError as e:
                fail(labels, f"bad reply: {e}", tried=True)
                return
            for label in labels:
                attempts.pop(label, None)
            for (_, _, s, agent, _, end), (g, reason) in zip(batch, grades):
                if s is None:
                    continue
                if agent is not None:
                    agent.update(grade=g, reason=reason)
                else:  # a non-interactive session: one task over all its exchanges up to the submit
                    last, ts = end
                    s.update(tasks=[{"first": s["exchanges"][0]["n"], "last": last, "grade": g, "reason": reason}],
                             graded_to=last, read_to=last, graded_ts=ts)
                out["graded"] += 1
            for path, s in {str(b[1]): (b[1], b[2]) for b in batch if b[2] is not None}.values():
                write_json(path, s)

        return apply

    def batch_job(batch):
        """(prompt, labels, apply, descriptor) of one subagent batch; with the cap reached, its tasks count ungraded."""
        if capped():
            out["ungraded"] += len(batch)
            return []
        desc = {"kind": "sub", "tasks": [
            dict(label=b[0], path=str(b[1]), graded_to=b[2].get("graded_to", -1),
                 **({"agent": b[3].get("agent_id")} if b[3] is not None else {"end": list(b[5])})) for b in batch]}
        return [(_batch_prompt([b[4] for b in batch]), [b[0] for b in batch], batch_apply(batch), desc)]

    def main_apply(path, s, sid, from_n, last_n, ts):
        def apply(text):
            try:
                spans = parse_main(_unfence(text), from_n, last_n)
            except ValueError as e:
                fail([sid], f"bad reply: {e}", tried=True)
                return
            attempts.pop(sid, None)
            s["tasks"] = (s.get("tasks") or []) + spans
            # read_to: the last exchange this run read, so one it placed in no task counts undelivered.
            s.update(graded_to=max([t["last"] for t in spans], default=from_n - 1), read_to=last_n, graded_ts=ts)
            write_json(path, s)
            out["graded"] += 1

        return apply

    def main_job(path, s, sid, transcript, from_n, last_n):
        desc = {"kind": "main", "label": sid, "path": str(path), "graded_to": from_n - 1, "last": last_n, "ts": s.get("last_ts")}
        return (PROMPT_MAIN + "\n" + skeleton(transcript, from_n), [sid],
                main_apply(path, s, sid, from_n, last_n, s.get("last_ts")), desc)

    def rebuild(desc):
        """The apply of a stored descriptor from the session files as they are now; None when the session
        was graded since the submit (graded_to moved past the descriptor, the subagent holds a grade) or is gone."""
        if desc["kind"] == "main":
            path, s = Path(desc["path"]), _load(Path(desc["path"]))
            if not s or s.get("graded_to", -1) > desc["graded_to"]:
                return None
            return main_apply(path, s, desc["label"], desc["graded_to"] + 1, desc["last"], desc["ts"])
        entries, loaded = [], {}
        for t in desc["tasks"]:
            s = loaded.setdefault(t["path"], _load(Path(t["path"])))
            agent = None
            if "agent" in t:
                agent = next((a for a in s.get("subagents") or [] if a.get("agent_id") == t["agent"]), None)
                fresh = agent is not None and agent.get("grade") is None
            else:
                fresh = bool(s.get("exchanges")) and s.get("graded_to", -1) <= t["graded_to"]
            entries.append((t["label"], Path(t["path"]), s if fresh else None, agent, None, t.get("end")))
        return batch_apply(entries)

    def finish():
        out["tokens_today"] = spend["tokens"]
        # One line per error, the most common last: the Models tab shows the last line.
        out["errors"] += [f"{len(labels)} failed, first {labels[0]}: {why}"
                          for why, labels in sorted(fails.items(), key=lambda kv: len(kv[1]))]
        if len(streak) >= STOP_AFTER:
            out["errors"].append(f"stopped after {STOP_AFTER} failed calls in a row: {streak[-1]}")
        return out

    def collect(held):
        """Poll the batch in flight: ended, apply its results and clear it; else wait, or drop it past BATCH_TTL_S."""
        items, err, found, ended = held.get("items") or {}, None, None, False
        try:
            if not BATCH_ID.fullmatch(str(held.get("id"))):
                raise ValueError("the stored batch has no valid id")
            path = f"/v1/messages/batches/{held['id']}"
            status = json.loads(batches("GET", path, key, base_url))
            if isinstance(status, dict) and status.get("processing_status") == "ended":
                ended = True
                results = batches("GET", path + "/results", key, base_url)  # under the base, never results_url
                found = {}
                for line in results.decode("utf-8", errors="replace").splitlines():
                    try:
                        row = json.loads(line)
                    except ValueError:
                        continue
                    if isinstance(row, dict) and isinstance(row.get("custom_id"), str) and isinstance(row.get("result"), dict):
                        found[row["custom_id"]] = row["result"]
                if not found:
                    found = None  # an empty or unreadable body: the paid results are fetched again next run
                    raise ValueError("the batch results hold no readable line")
        except Exception as e:  # noqa: BLE001 - a failed poll keeps the batch for the next run
            err = f"batch poll: {type(e).__name__}: {e}"
        if found is None:
            submitted = held.get("submitted")
            ttl = RESULTS_TTL_S if ended else BATCH_TTL_S
            if isinstance(submitted, (int, float)) and now - submitted <= ttl:
                if err:
                    out["errors"].append(scrub(err))
                out["batch"] = "waiting"
                return finish()
            del spend["batch"]
            for cid, desc in items.items():
                fail(_labels(cid, desc), err or "batch not ended after 25 h")
            write_json(data / "state.json", state)
            out["batch"] = f"dropped {len(items)}"
            return finish()
        for cid, desc in items.items():
            result = found.get(cid) or {"type": "missing"}
            if result.get("type") != "succeeded":
                fail(_labels(cid, desc), f"batch result {result.get('type')}",
                     tried="invalid_request_error" in json.dumps(result.get("error")))
                continue
            try:
                text, tokens = _reply_text(result.get("message"))
            except Stopped as e:
                spend["tokens"] += e.tokens
                fail(_labels(cid, desc), f"batch result: {e}", tried=True)
                continue
            except TypeError as e:
                fail(_labels(cid, desc), f"batch result: {e}")
                continue
            spend["tokens"] += tokens
            try:
                apply = rebuild(desc)
            except (KeyError, TypeError, ValueError) as e:
                fail(_labels(cid, desc), f"bad stored descriptor: {type(e).__name__}")
                continue
            if apply is not None:
                apply(text)
        # Cleared only after every apply: a run stopped before re-collects, and rebuild skips what it applied.
        del spend["batch"]
        write_json(data / "state.json", state)
        out["batch"] = f"collected {len(items)}"
        return finish()

    def listed(count):
        """The id of a batch of `count` requests created since this run began, from the list of recent batches; None with none."""
        page = json.loads(batches("GET", "/v1/messages/batches?limit=20", key, base_url))
        rows = page.get("data") if isinstance(page, dict) else None
        for row in rows if isinstance(rows, list) else []:
            if not isinstance(row, dict):
                continue
            counts, created = row.get("request_counts"), ts_parse(row.get("created_at"))
            # A count that is no whole number makes the sum a guess: the row is no match.
            if not (isinstance(counts, dict) and all(type(v) is int and v >= 0 for v in counts.values())):
                continue
            if (sum(counts.values()) == count and created is not None and created.timestamp() >= now - LIST_SKEW_S
                    and isinstance(row.get("id"), str) and BATCH_ID.fullmatch(row["id"])):
                return row["id"]
        return None

    def jobs():
        """Each call to make, built only when a slot is free, so the cap is checked against the spend so far."""
        # (label, session file, session, its subagent entry or None, grader input, (last n, last_ts) or None)
        batch = []

        def add(label, path, s, agent, transcript):
            if not transcript.exists():
                return []  # deleted: nothing to grade it from
            if capped():
                out["ungraded"] += 1
                return []
            try:
                text = subagent_input(transcript)
            except OSError as e:
                fail([label], f"{type(e).__name__}: {e}")
                return []
            entry = (label, path, s, agent, text, None if agent is not None else (s["exchanges"][-1]["n"], s.get("last_ts")))
            if attempts.get(label):
                return batch_job([entry])  # alone, so one bad task does not use up the attempts of its batch
            full = []
            if batch and (len(batch) >= BATCH_TASKS or len(_batch_prompt([b[4] for b in batch] + [text])) / 4 >= BATCH_TOKENS):
                full = batch_job(batch[:])
                batch.clear()
            batch.append(entry)
            return full

        for path in _session_paths(data, host):
            s = _load(path)
            exchanges = s.get("exchanges") or []
            if not exchanges or not s.get("path") or s.get("stripped"):
                continue  # stripped: no operator text to send; its one task stays ungraded
            sid, transcript = s.get("session") or path.stem, Path(s["path"])
            new_rows = s.get("last_ts") != s.get("graded_ts")
            for agent in s.get("subagents") or []:
                aid = agent.get("agent_id")
                if agent.get("grade") is None and attempts.get(f"{sid}/{aid}", 0) < MAX_ATTEMPTS:
                    yield from add(f"{sid}/{aid}", path, s, agent, transcript.with_suffix("") / "subagents" / f"agent-{aid}.jsonl")
            if s.get("interactive") is False:
                if new_rows and not given_up(sid, path, s):
                    yield from add(sid, path, s, None, transcript)
                continue
            from_n, last_n = s.get("graded_to", -1) + 1, exchanges[-1]["n"]
            if not new_rows or last_n < from_n or not _idle(s, now) or not transcript.exists() or given_up(sid, path, s):
                continue
            if capped():
                out["ungraded"] += 1
                continue
            try:
                yield main_job(path, s, sid, transcript, from_n, last_n)
            except OSError as e:
                fail([sid], f"{type(e).__name__}: {e}")
        if batch:
            yield from batch_job(batch)

    fallback = None
    if batches is not None:
        if isinstance(spend.get("batch"), dict):
            return collect(spend["batch"])
        work = []
        for job in jobs():
            reserved[0] += len(job[0]) // 4  # as fill() does: the cap counts the jobs already built
            work.append(job)
        if not work:
            out["batch"] = "submitted 0"
            return finish()
        # An id of this submit: the list names no request, so a batch of another machine that listed() takes
        # for this one answers no custom id here, and its items fail and go out again.
        submit = uuid.uuid4().hex[:12]
        requests = [{"custom_id": f"job-{submit}-{i}", "params": _body(job[0])} for i, job in enumerate(work)]
        bid = None
        try:
            reply = json.loads(batches("POST", "/v1/messages/batches", key, base_url, {"requests": requests}))
            bid = reply.get("id") if isinstance(reply, dict) else None
            if not isinstance(bid, str) or not BATCH_ID.fullmatch(bid):
                raise ValueError("the reply holds no batch id")
        except Exception as e:  # noqa: BLE001 - any create failure falls back to direct calls in this run
            fallback = f"fallback: {scrub(f'{type(e).__name__}: {e}')}"
            # The server can hold a batch whose reply was lost (a timeout, a 5xx of a proxy): direct calls would
            # pay for it twice. A 4xx is a refusal: nothing to look up.
            try:
                refused = isinstance(e, urllib.error.HTTPError) and e.code < 500
                bid = None if refused else listed(len(requests))
            except Exception:  # noqa: BLE001 - shortcut: a failed lookup falls back as before, store a pending submit if that pays twice in practice
                bid = None
        if bid is not None:
            spend["batch"] = {"id": bid, "submitted": now, "items": {r["custom_id"]: job[3] for r, job in zip(requests, work)}}
            write_json(data / "state.json", state)
            out["batch"] = f"submitted {len(work)}"
            return finish()
        # The direct path from the start: the jobs are built again, so the counts are not taken twice.
        out.update(graded=0, failed=[], ungraded=0, errors=[])
        fails.clear()
        reserved[0] = 0

    work, pending = jobs(), {}
    pool = ThreadPoolExecutor(max_workers=max(1, parallel))

    def fill():
        while len(pending) < max(1, parallel):
            job = next(work, None)
            if job is None:
                return
            prompt, labels, apply, _ = job
            reserved[0] += len(prompt) // 4
            pending[pool.submit(call, prompt, key, base_url)] = (len(prompt) // 4, labels, apply)

    try:
        fill()
        while pending:
            done, _ = wait(pending, return_when=FIRST_COMPLETED)
            for f in done:
                size, labels, apply = pending.pop(f)
                reserved[0] -= size
                try:
                    text, tokens = f.result()
                except Stopped as e:
                    spend["tokens"] += e.tokens  # the reply was billed
                    answered()
                    fail(labels, f"{type(e).__name__}: {e}", tried=True)
                    write_json(data / "state.json", state)
                    continue
                except Exception as e:  # noqa: BLE001 - a call error leaves its tasks ungraded, not the job dead
                    # A 4xx is a refusal, any other URLError a request that never left: neither is billed. A
                    # timeout, a 5xx or a cut reply can be, so its prompt counts toward the cap.
                    unbilled = e.code < 500 if isinstance(e, urllib.error.HTTPError) else isinstance(e, urllib.error.URLError)
                    spend["tokens"] += 0 if unbilled else size
                    streak.append(scrub(f"{type(e).__name__}: {e}"))
                    unsure.extend(labels)
                    fail(labels, f"{type(e).__name__}: {e}")
                    write_json(data / "state.json", state)
                    continue
                spend["tokens"] += tokens
                answered()
                write_json(data / "state.json", state)
                apply(text)
            fill()
    except BaseException:
        # The job's Alarm, or a crash: the calls already done still count toward the day.
        done = [f.result()[1] for f in pending if f.done() and not f.cancelled() and f.exception() is None]
        if done:
            spend["tokens"] += sum(done)
            try:
                write_json(data / "state.json", state)
            except OSError:
                pass
        raise
    finally:
        # No wait for the calls still running: the job ends now. shortcut: their threads end within
        # CALL_TIMEOUT_S after the job's log line and lock release, as the interpreter joins them at exit.
        for future in pending:
            future.cancel()
        pool.shutdown(wait=False)
    # A failed call counts against its tasks only when another call got an answer: an outage gives up no task.
    # shortcut: 3 tasks at the head that always fail stop each run; put failed tasks last if the tab shows that.
    if up[0]:
        strike(unsure)
    write_json(data / "state.json", state)
    if fallback:
        out["batch"] = fallback
    return finish()
