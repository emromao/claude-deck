# The model-economics job: scan, grade, extract (with the page), or one --step,
# at nice 19 and idle IO. A kernel flock on job.lock guards it: taken, the job
# exits 0 at once; the kernel frees it when the process dies for any reason, so
# nothing tests or deletes the file. A 30-minute alarm ends a hung run; the work
# before it is saved. A full run that ends stamps its hour in state.json, and a second one
# that hour is skipped unless --force. job.log's first line is
# `ok <time> scanned=N graded=N ungraded=N tokens_today=N` or `error <time> <text>`;
# a `grade batch: <state>` line follows it when the grader tried the Batches API.
# A full run that ends also stamps success.json, the last successes deck's health check reads.
# Version: 9
# Last Changed: 2026-12-24 UTC
import argparse
import fcntl
import os
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path

from extract import build_extract, write_extract
from grade import batch_api, run_grades
from page import write_page
from scan import _load, scan, write_json

ALARM_S = 1800  # the hard limit; tests set it lower
clock = time.time  # tests fix it
STEPS = ("scan", "grade", "extract")


class Alarm(BaseException):
    """The hard limit fired. Not an Exception, so a step's `except Exception` cannot swallow it."""


def _alarm(signum, frame):
    raise Alarm(f"job ran past {ALARM_S} s")


def lower_priority() -> None:
    """nice 19, and the idle IO class where ionice exists (skipped silently where it does not)."""
    os.nice(19)
    try:
        subprocess.run(["ionice", "-c3", "-p", str(os.getpid())], stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
    except OSError:
        pass


def _time(t: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(t))


def _write_log(data: Path, lines: list) -> None:
    """job.log atomically; a failed write does not fail the job."""
    path = data / "job.log"
    tmp = path.with_name(path.name + ".tmp")
    try:
        tmp.write_text("\n".join(lines) + "\n", encoding="utf-8")
        os.replace(tmp, path)
    except OSError:
        pass


def grade_healthy(grades: dict) -> bool:
    """Whether a grade step counts as a success. With the day's cap reached or nothing to grade it does: it ran.
    An open or dropped batch has graded nothing yet, and a run where every call failed is the outage to report."""
    batch = grades.get("batch", "")
    unfinished = batch == "waiting" or batch.startswith("dropped ") or (batch.startswith("submitted ") and batch != "submitted 0")
    all_failed = grades.get("graded", 0) == 0 and bool(grades.get("errors"))
    return "skipped" not in grades and not unfinished and not all_failed


def _stamp_success(data: Path, now: float, grades: dict) -> None:
    """success.json: the last successful run and grade step in epoch ms; a failed write does not fail the job."""
    path, ms = data / "success.json", int(now * 1000)
    try:
        write_json(path, {**_load(path), "job": ms, **({"grade": ms} if grade_healthy(grades) else {})})
    except OSError:
        pass


def _run(args, now: float) -> "list | None":
    """The job.log lines of one run, or None when this hour's full run already ran."""
    state = _load(args.data / "state.json")
    if args.step is None:
        hour = time.strftime("%Y-%m-%dT%H", time.gmtime(now))
        if state.get("hour") == hour and not args.force:
            return None
    host, scanned, grades = socket.gethostname(), 0, {}
    if args.step in (None, "scan"):
        scanned = scan(args.projects, args.data, host, state)["sessions_written"]
        # Other machines' full copies: ~/.claude/pc-projects/ is machine pc.
        for copy in sorted(args.projects.parent.glob("*-projects")):
            if copy.is_dir():
                scanned += scan(copy, args.data, copy.name[:-len("-projects")], state)["sessions_written"]
    if args.step in (None, "grade"):
        grades = run_grades(args.data, host, now, state, args.key_command, batches=batch_api, base_url=args.base_url)
    if args.step in (None, "extract"):
        extract = build_extract(args.data, now)
        write_extract(args.data, extract)
        write_page(args.data, extract)
    lines = [(f"ok {_time(now)} scanned={scanned} graded={grades.get('graded', 0)} "
              f"ungraded={grades.get('ungraded', 0)} tokens_today={grades.get('tokens_today', 0)}")]
    if args.step is None:  # stamped only once the run ends: a run that throws is rerun this hour
        state["hour"] = hour
        write_json(args.data / "state.json", state)
        _stamp_success(args.data, now, grades)
    if "skipped" in grades:
        lines.append(f"grade skipped: {grades['skipped']}")
    if "batch" in grades:
        lines.append(f"grade batch: {grades['batch']}".replace("\n", " "))
    return lines + grades.get("errors", [])


def main(argv: "list[str]") -> int:
    p = argparse.ArgumentParser(description="Model economics job: scan, grade, extract.")
    p.add_argument("--data", type=Path, required=True, help="the model-econ data folder")
    p.add_argument("--projects", type=Path, required=True, help="Claude Code's projects folder")
    p.add_argument("--step", choices=STEPS, help="run one step (default: all three)")
    p.add_argument("--force", action="store_true", help="run even when this hour's full run already ran")
    p.add_argument("--key-command", default="", help="a shell command that prints the grader's API key")
    p.add_argument("--base-url", default="", help="the grader's API address (default: ANTHROPIC_BASE_URL, else api.anthropic.com)")
    args = p.parse_args(argv)
    args.data.mkdir(parents=True, exist_ok=True)
    with open(args.data / "job.lock", "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 0  # another run holds it
        old = signal.signal(signal.SIGALRM, _alarm)
        signal.alarm(ALARM_S)
        try:
            lower_priority()
            lines = _run(args, clock())
        except (Exception, Alarm) as e:  # noqa: BLE001 - a job error becomes its log line and exit 1
            lines = [f"error {_time(clock())} {type(e).__name__}: {e}".replace("\n", " ")]
        finally:
            signal.alarm(0)
            signal.signal(signal.SIGALRM, old)
        if lines is None:
            return 0
        _write_log(args.data, lines)
        return 1 if lines[0].startswith("error") else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
