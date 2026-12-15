# Version: 3
# Last Changed: 2026-12-09 UTC
# Runs the changelog check's fixed checks on the installed Claude Code, or on the binary of --claude (load, engine, health,
# errors, types diff, tsc, pytest) and prints 1 JSON object; exit 0 when it could run, 2 on a bad
# argument. Stdlib only; no check uses the network.
from __future__ import annotations

import argparse
import json
import os
import pathlib
import shutil
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import checks_api
import checks_load
from checks_load import result


def version_arg(value: str) -> str:
    if not all(part.isdigit() and part.isascii() for part in value.split(".")):
        raise argparse.ArgumentTypeError(f"not a dotted version: {value!r}")
    return value


def after_arg(value: str) -> str | None:
    return None if value == "none" else version_arg(value)


def dir_arg(value: str) -> str:
    if not os.path.isdir(value):
        raise argparse.ArgumentTypeError(f"no such dir: {value!r}")
    return value


def file_arg(value: str) -> str:
    if not os.path.isfile(value):
        raise argparse.ArgumentTypeError(f"no such file: {value!r}")
    return os.path.abspath(value)  # the checks run with cwd=repo: a relative name would resolve there, or on PATH


def older_types(after: str | None, run_dir: str, tmp_root: str) -> str | None:
    """The bundled types of `after`, else claude-code.d.ts in the newest other run dir beside run_dir."""
    if after is not None:
        bundled = checks_api.bundled_types(after, tmp_root)
        if bundled:
            return bundled
    here = pathlib.Path(run_dir).resolve()
    # Run dirs are named <YYYYMMDD-HHMMSS>: the name order is the time order.
    for sibling in sorted(here.parent.iterdir(), key=lambda p: p.name, reverse=True):
        copy = sibling / "claude-code.d.ts"
        if sibling != here and copy.is_file():
            return str(copy)
    return None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run the changelog check's fixed checks and print 1 JSON object.")
    parser.add_argument("--repo", required=True, type=dir_arg, help="the claude-deck checkout")
    parser.add_argument("--installed", required=True, type=version_arg, help="the installed version (2.1.325), or with --claude the version of that binary")
    parser.add_argument("--after", type=after_arg, default=None, help="the last discussed version, or none")
    parser.add_argument("--run-dir", required=True, type=dir_arg, help="this run's record dir")
    target = parser.add_mutually_exclusive_group()
    target.add_argument("--claude", type=file_arg, help="run on this Claude Code binary, never the one on PATH")
    target.add_argument("--no-target", metavar="REASON",
                        help="the target binary is not on disk: skip plugin test, types and tsc")
    args = parser.parse_args(argv)

    home = os.path.expanduser("~")
    claude_dir = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(home, ".claude")
    deck_dir = os.path.join(claude_dir, "claude-deck")
    tmp_root = os.path.join(os.environ.get("TMPDIR") or "/tmp", f"claude-{os.getuid()}")

    claude = args.claude or checks_load.real_claude(os.environ.get("PATH", ""))
    out: dict = {"installed": args.installed, "claude": claude}
    no_target = None if args.no_target is None else result("skip", f"target not on disk: {args.no_target}")
    out["plugin_test"] = no_target or checks_load.plugin_test_check(claude, args.repo)
    frame_hold = checks_load.frame_hold_on(os.path.join(deck_dir, "config.json"))
    if args.claude:
        wrapper = os.path.join(args.repo, "deck", "bin", "claude")
        out["engine"] = checks_load.target_engine_check(wrapper, claude, frame_hold)
    else:
        out["engine"] = checks_load.engine_check(
            os.environ.get("CLAUDE_DECK_FRAMEHOLD"), frame_hold, os.path.join(home, ".cache", "claude-deck", "engine"))
    if args.claude:
        out["health"] = out["errors"] = result("skip", "not installed yet")
    elif claude is None:
        out["health"] = out["errors"] = result("skip", "no real claude")
    else:
        since_s = os.path.getmtime(claude)
        out["health"] = checks_load.health_check(os.path.join(deck_dir, "health", "health.json"), since_s)
        out["errors"] = checks_load.errors_check(os.path.join(deck_dir, "health", "errors.jsonl"), since_s)
    if no_target:
        out["types"] = out["tsc"] = no_target
    else:
        types, reason = checks_api.find_types(args.installed, args.repo, tmp_root)
        out["types"] = checks_api.types_check(types, reason, older_types(args.after, args.run_dir, tmp_root), args.run_dir)
        scratch = tempfile.mkdtemp(prefix="deck-tsc-")
        try:
            out["tsc"] = checks_api.tsc_check(types, args.repo, scratch)
        finally:
            shutil.rmtree(scratch, ignore_errors=True)
    out["pytest"] = checks_api.pytest_check(args.repo)
    print(json.dumps(out))
    return 0


if __name__ == "__main__":
    sys.exit(main())
