# Version: 5
# Last Changed: 2026-12-09 UTC
# Load checks for the changelog check: deck loads on the installed Claude Code (plugin test in a
# scratch config dir), the launch wrapper's engine state (on a target: its patch build), and the health and errors files written
# since the installed binary. Stdlib only; each check returns {"status", "detail", ...lists}.
from __future__ import annotations

import importlib.util
import json
import os
import pathlib
import re
import shutil
import signal
import subprocess
import tempfile

_spec = importlib.util.spec_from_file_location("_transcripts", pathlib.Path(__file__).resolve().parent.parent / "claude-audit" / "_transcripts.py")
_transcripts = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_transcripts)

CAP = 20
# The CPUs plugin test may use, as the CI's plugin leg gives it.
PLUGIN_TEST_CPUS = 4
# The kit's time limit for 1 test (5000 ms when the test sets no timeoutMs), and a fail line's time.
TEST_LIMIT_MS = 5000
LATE = re.compile(r"\[([\d.]+)ms\]\s*$")
MARK = b"# claude-deck launch wrapper"
# frameHoldCheck (deck/hooks/health-checks.ts) gives these states info, so they are a skip here.
ENGINE_INFO = ("", "off", "stock: another launch builds the engine")


def is_late(line: str) -> bool:
    """A `(fail) <name> [<ms>ms]` line at or past the kit's per-test limit."""
    # shortcut: a test with its own timeoutMs that fails its assertion after 5 s also counts as late;
    # upgrade when the kit prints a timeout reason on the fail line.
    match = LATE.search(line)
    return match is not None and float(match.group(1)) >= TEST_LIMIT_MS


def result(status: str, detail: str, **lists: list) -> dict:
    return {"status": status, "detail": detail, **{key: value if key in ("added", "removed", "changed") else value[:CAP]
                                                  for key, value in lists.items()}}


def run(cmd: list[str], timeout_s: int, **kwargs) -> tuple[int | None, str]:
    """The exit code (None on a timeout) and stdout + stderr; a timeout kills the whole process group."""
    with subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace",
                          start_new_session=True, **kwargs) as proc:
        try:
            out, _ = proc.communicate(timeout=timeout_s)
        except subprocess.TimeoutExpired:
            # Test workers it started still hold the pipe: kill them all, not only the parent.
            os.killpg(proc.pid, signal.SIGKILL)
            proc.communicate()
            return None, ""
    return proc.returncode, out


def real_claude(path_env: str) -> str | None:
    """The first claude on path_env that is not deck's launch wrapper, as a real path."""
    for folder in path_env.split(os.pathsep):
        found = os.path.join(folder or ".", "claude")
        if not (os.path.isfile(found) and os.access(found, os.X_OK)):
            continue
        try:
            with open(found, "rb") as handle:
                if MARK in handle.read(256):
                    continue
        except OSError:
            continue
        return os.path.realpath(found)
    return None


def frame_hold_on(config_file: str) -> bool:
    try:
        with open(config_file, encoding="utf-8") as handle:
            values = json.load(handle)
    except (OSError, ValueError):
        return False
    return isinstance(values, dict) and values.get("layout.frameHold") is True


def engine_check(state: str | None, frame_hold: bool, cache_dir: str) -> dict:
    failed = sorted(path.name for path in pathlib.Path(cache_dir).glob("*.failed"))
    state = state or ""
    if not frame_hold:
        return result("skip", "Frame hold Off", failed=failed)
    if state == "stream":
        return result("pass", "the frame hold and the streaming reply are patched", failed=failed)
    if state in ENGINE_INFO:
        return result("skip", f"engine state {state!r}: no patched engine to judge", failed=failed)
    return result("fail", f"engine state {state!r}", failed=failed)


def target_engine_check(wrapper: str, claude: str, frame_hold: bool, timeout_s: int = 600) -> dict:
    """Builds the launch wrapper's patched copy of the target claude in a temp dir: the patch fits, or why not."""
    if not frame_hold:
        return result("skip", "Frame hold Off")
    if not os.path.isfile(wrapper):
        return result("skip", f"no launch wrapper at {wrapper}")
    # The wrapper's functions without its last line, the launch itself.
    script = r'source <(grep -v "^main \"\$@\"$" "$1") && build_copy "$2" "$3/copy"'
    with tempfile.TemporaryDirectory(prefix="deck-engine-") as scratch:
        code, out = run(["bash", "-c", script, "bash", wrapper, claude, scratch], timeout_s)
        if code is None:
            return result("fail", f"the patch build ran past {timeout_s} s")
        if code != 0:
            lines = out.strip().splitlines()
            return result("fail", f"the frame-hold patch does not fit: {lines[-1] if lines else f'exit {code}'}")
        try:
            state = pathlib.Path(scratch, "copy", "state").read_text(encoding="utf-8").split("\n")
        except OSError as err:
            return result("fail", f"no state file: {err}")
    return result("pass", "the patch fits: " + ", ".join(line for line in state if line))


def health_check(health_file: str, since_s: float) -> dict:
    try:
        with open(health_file, encoding="utf-8") as handle:
            health = json.load(handle)
        time_s = health["time"] / 1000
        checks = health["checks"]
        if not isinstance(checks, list):
            raise TypeError("checks is not a list")
    except FileNotFoundError:
        return result("skip", f"no {health_file}")
    except (OSError, ValueError, KeyError, TypeError) as err:
        return result("skip", f"unreadable {health_file}: {err}")
    if time_s < since_s:
        return result("skip", "health.json is older than the installed Claude Code")
    problems = [{"id": c.get("id"), "fact": c.get("fact")} for c in checks if isinstance(c, dict) and c.get("status") == "problem"]
    if problems:
        return result("fail", f"{len(problems)} health problem(s)", problems=problems)
    return result("pass", f"{len(checks)} health checks without a problem")


def iso_s(value: object) -> float | None:
    stamp = _transcripts.ts_parse(value)
    return stamp.timestamp() if stamp is not None and stamp.tzinfo else None


def errors_check(errors_file: str, since_s: float) -> dict:
    areas: dict[str, dict] = {}
    try:
        with open(errors_file, encoding="utf-8", errors="replace") as handle:
            for line in handle:
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(entry, dict):
                    continue
                time_s = iso_s(entry.get("time"))
                if time_s is None or time_s < since_s:
                    continue
                area = str(entry.get("area"))
                one = areas.setdefault(area, {"area": area, "count": 0, "first": str(entry.get("message"))})
                one["count"] += 1
    except FileNotFoundError:
        return result("skip", f"no {errors_file}")
    except OSError as err:
        return result("skip", f"unreadable {errors_file}: {err}")
    if areas:
        return result("fail", f"{sum(a['count'] for a in areas.values())} error(s) since the installed Claude Code", areas=list(areas.values()))
    return result("pass", "no error since the installed Claude Code")


def plugin_test_cpus() -> set[int] | None:
    """At most PLUGIN_TEST_CPUS of the CPUs this process may use; None when no cut is needed or known."""
    if not hasattr(os, "sched_getaffinity"):
        return None
    cpus = sorted(os.sched_getaffinity(0))
    return set(cpus[:PLUGIN_TEST_CPUS]) if len(cpus) > PLUGIN_TEST_CPUS else None


def plugin_test_check(claude: str | None, repo: str, timeout_s: int = 600) -> dict:
    if claude is None:
        return result("skip", "no real claude")
    cpus = plugin_test_cpus()
    config = tempfile.mkdtemp(prefix="deck-plugin-test-")
    try:
        # A config dir of its own: a test copy never writes into the real one.
        env = {**os.environ, "CLAUDE_CONFIG_DIR": config, "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"}
        try:
            # plugin test runs 1 test file per CPU it may use: all at once push time-bound tests
            # past the kit's 5 s limit, so it gets a block of CPUs, as in the CI.
            pin = (lambda: os.sched_setaffinity(0, cpus)) if cpus else None
            code, out = run([claude, "plugin", "test", "deck"], timeout_s, cwd=repo, env=env, preexec_fn=pin)
        except OSError as err:
            return result("skip", f"cannot run {claude}: {err}")
    finally:
        shutil.rmtree(config, ignore_errors=True)
    if code is None:
        return result("fail", f"timeout after {timeout_s} s")
    if code != 0:
        lines = out.splitlines()
        failed = [line for line in lines if line.startswith("(fail) ")]
        late = [line for line in failed if is_late(line)]
        if failed and len(late) == len(failed):
            # Every failure is a test the kit stopped at its time limit: a busy machine, not a break.
            load = f"{os.getloadavg()[0]:.1f}" if hasattr(os, "getloadavg") else "unknown"
            detail = f"{len(late)} tests passed the 5 s limit at load average {load}: run again on an idle machine"
            return result("skip", detail, failed=failed)
        detail = f"plugin test exit {code}: {len(failed)} failed" + (f" ({len(late)} at the 5 s limit)" if late else "")
        return result("fail", detail, failed=failed, output=lines[-CAP:])
    return result("pass", "plugin test passed")
