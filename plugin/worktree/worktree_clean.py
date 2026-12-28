#!/usr/bin/env python3
# Version: 7
# Last Changed: 2026-12-24 UTC
"""Remove Claude Code worktrees that outlived their session (rules: worktree_rules.py).

  worktree_clean.py sweep --repo <path> --merged <age> --leftover <age> [--dry-run]

Ages: no, 48h, 7d, 14d, 1m (30 days). Every unsure path keeps the worktree; an error on one
worktree ends the work on that worktree only. The CLI always exits 0.
"""
from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import worktree_rules as wr

DAY_S = 86400
AGES_S = {"48h": 48 * 3600, "7d": 7 * DAY_S, "14d": 14 * DAY_S, "1m": 30 * DAY_S}
BACKUP_TIMEOUT_S = 120  # add -A hashes every file into the fresh index; a remove deletes every file


def parse_age(value: str) -> float | None:
    if value == "no":
        return None
    if value not in AGES_S:
        raise ValueError(f"unknown age {value!r}: one of no, {', '.join(AGES_S)}")
    return float(AGES_S[value])


def _log(repo: str, path: str, action: str, branch: str = "-") -> None:
    claude = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude")
    folder = os.path.join(claude, "claude-deck")
    line = "\t".join([datetime.now(timezone.utc).isoformat(timespec="seconds"), repo, path,
                      action, branch])
    try:
        os.makedirs(folder, exist_ok=True)
        with open(os.path.join(folder, "worktree-clean.log"), "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError as e:  # a failed log write never stops a cleanup
        print(f"worktree_clean: log write failed: {e}", file=sys.stderr)


def _last_actions() -> dict[str, str]:
    """The newest logged action of each worktree."""
    claude = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude")
    last = {}
    try:
        with open(os.path.join(claude, "claude-deck", "worktree-clean.log"), encoding="utf-8",
                  errors="replace") as f:
            for line in f:
                fields = line.rstrip("\n").split("\t")
                if len(fields) == 5:
                    last[fields[2]] = fields[3]
    except OSError:  # no log yet: every reason is new
        pass
    return last


def remove(main: str, wt: wr.Worktree, force: bool = False, proc: str = "/proc") -> bool:
    if wr.lock_state(wt.lock, proc) == "stale":
        # A failure here is fine: the owner may have unlocked it, and git refuses a locked remove.
        wr._git(main, "worktree", "unlock", "--", wt.path)
    args = ["worktree", "remove"] + (["--force"] if force else []) + ["--", wt.path]
    if wr._git(main, *args, timeout=BACKUP_TIMEOUT_S).returncode != 0 or os.path.lexists(wt.path):
        return False
    _log(main, wt.path, "removed --force" if force else "removed")
    if wt.branch:
        wr._git(main, "branch", "-d", "--", wt.branch)  # git refuses an unmerged branch: it stays
    return True


def _git_index(path: str, index: str | None, *args: str) -> str:
    env = dict(os.environ)
    if index is None:
        env.pop("GIT_INDEX_FILE", None)
    else:
        env["GIT_INDEX_FILE"] = index
    # hooksPath: no hook of the user's runs on the temporary index (post-index-change).
    r = subprocess.run(["git", "-C", path, "-c", "core.hooksPath=/dev/null", *args], timeout=BACKUP_TIMEOUT_S, text=True,
                       check=False, capture_output=True, env=env)
    if r.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed in {path}: {r.stderr.strip()}")
    return r.stdout.strip()


def _gitlinks(path: str, index: str, tree: str) -> set:
    out = _git_index(path, index, "ls-tree", "-r", "-z", tree)
    return {e.split("\t", 1)[1] for e in out.split("\0") if e.startswith("160000 ")}


def backup(main: str, wt: wr.Worktree, day: str) -> str:
    # A temporary index: the worktree's own index, files and every existing branch stay put.
    branch = f"deck-leftover/{os.path.basename(wt.path)}-{day}"
    head = _git_index(wt.path, None, "rev-parse", "--verify", "HEAD^{commit}")
    real_index = _git_index(wt.path, None, "rev-parse", "--git-path", "index")
    real_index = os.path.join(wt.path, real_index)
    with tempfile.TemporaryDirectory(prefix="deck-leftover-") as tmp:
        index = os.path.join(tmp, "index")
        # write-tree updates its index cache: a copy keeps the real index's idle timestamp.
        try:
            shutil.copyfile(real_index, index)
        except FileNotFoundError as err:
            raise RuntimeError(f"missing index in {wt.path}") from err
        staged_tree = _git_index(wt.path, index, "write-tree")
        parents = ["-p", head]
        if staged_tree != _git_index(wt.path, index, "rev-parse", f"{head}^{{tree}}"):
            staged_commit = _git_index(wt.path, index, "-c", "commit.gpgsign=false", "commit-tree",
                                       "-p", head, "-m", f"deck leftover: staged index of {wt.path}",
                                       staged_tree)
            parents += ["-p", staged_commit]
        _git_index(wt.path, index, "read-tree", head)
        _git_index(wt.path, index, "add", "-A")
        tree = _git_index(wt.path, index, "write-tree")
        # A nested repo goes in as a bare pointer: its own changes and commits would be lost.
        if _gitlinks(wt.path, index, tree) - _gitlinks(wt.path, index, head):
            raise RuntimeError(f"a nested git repo in {wt.path}: no backup")
        commit = _git_index(wt.path, index, "-c", "commit.gpgsign=false", "commit-tree",
                            *parents, "-m", f"deck leftover backup of {wt.path}", tree)
    wr._git_out(main, "branch", "--", branch, commit)  # no -f: an existing backup stays, so does the worktree
    _log(main, wt.path, "backup", branch)
    return branch


def _sweep_one(main: str, wt: wr.Worktree, merged_age: float | None,
               leftover_age: float | None, now: float, day: str, dry_run: bool,
               proc: str) -> str:
    if wt.prunable:
        return "kept: prunable"
    if wr.lock_state(wt.lock, proc) == "manual":
        return "kept: manual lock"
    if wr.in_use(wt, proc):
        return "kept: in use"
    idle = wr.idle_s(wt, now)
    st = wr.status(wt.path)
    reason = "not idle"
    if merged_age is not None and idle > merged_age:
        if st:
            reason = "uncommitted changes"
        elif ignored := wr.unsafe_ignored(wt.path):
            reason = f"ignored files: {ignored[0]}"
        elif not wr.merged(main, wt):
            reason = "not merged"
        elif wr.hidden_edits(wt.path):
            return "kept: hidden local edits"
        elif wr.reflog_lost(main, wt):
            return "kept: reflog has unmerged commits"
        elif dry_run or remove(main, wt, proc=proc):
            return "removed: merged"
        else:
            return "kept: remove failed"
    if leftover_age is None or idle <= leftover_age:
        return f"kept: {reason}"
    if ignored := wr.unsafe_ignored(wt.path):
        return f"kept: ignored files: {ignored[0]}"
    if wr.has_submodules(wt.path):
        return "kept: submodules"  # git refuses the plain remove too: no deck path removes one
    if wr.hidden_edits(wt.path):
        return "kept: hidden local edits"
    if wr.reflog_lost(main, wt):
        return "kept: reflog has unmerged commits"
    if not st and wr.safe_head(main, wt):
        if dry_run or remove(main, wt, proc=proc):
            return "removed: leftover"
        return "kept: remove failed"
    if dry_run:
        return f"removed: leftover, backup deck-leftover/{os.path.basename(wt.path)}-{day}"
    branch = backup(main, wt, day)
    if wr.status(wt.path) != st or wr.idle_s(wt, now) != idle or wr.in_use(wt, proc):
        return f"kept: changed after backup {branch}"
    if remove(main, wt, force=True, proc=proc):
        return f"removed: leftover, backup {branch}"
    return f"kept: remove failed, backup {branch}"


def sweep(main: str, merged_age: float | None, leftover_age: float | None, now: float,
          dry_run: bool = False, proc: str = "/proc") -> list[tuple[str, str]]:
    try:
        if not dry_run:
            wr._git(main, "worktree", "prune")  # a hand-deleted folder leaves a prunable entry
        wts = wr.list_worktrees(main)
    except Exception as e:  # noqa: BLE001 - a sweep that cannot list just reports and sweeps nothing
        print(f"worktree_clean: cannot list worktrees of {main}: {e}", file=sys.stderr)
        return []
    day = time.strftime("%Y%m%d", time.gmtime(now))
    out = []
    for wt in wts:
        try:
            action = _sweep_one(main, wt, merged_age, leftover_age, now, day, dry_run, proc)
        except Exception as e:  # noqa: BLE001 - a git error keeps this worktree, the sweep goes on
            action = f"kept: error: {e}"
        out.append((wt.path, action))
    return out


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="worktree_clean.py")
    sub = p.add_subparsers(dest="cmd")
    s = sub.add_parser("sweep")
    s.add_argument("--repo", required=True)
    s.add_argument("--merged", required=True)
    s.add_argument("--leftover", required=True)
    s.add_argument("--dry-run", action="store_true")
    try:
        a = p.parse_args(argv)
    except SystemExit:  # fail open: a bad call exits 0 too
        return 0
    try:
        if a.cmd == "sweep":
            merged_age, leftover_age = parse_age(a.merged), parse_age(a.leftover)
            repo = wr.main_checkout(os.path.abspath(a.repo))
            if repo is None:
                return 0
            last = {} if a.dry_run else _last_actions()
            for path, action in sweep(repo, merged_age, leftover_age, time.time(), a.dry_run):
                action = " ".join(action.split())  # git's error text can hold newlines
                if a.dry_run:
                    print(f"{path}\t{action}")
                # Only a new reason: the daily run would repeat the same line for months.
                elif action.startswith("kept: ") and action not in ("kept: not idle", last.get(path)):
                    _log(repo, path, action)
    except Exception as e:  # noqa: BLE001 - the tool fails open: a bad run still exits 0
        print(f"worktree_clean: {e}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
