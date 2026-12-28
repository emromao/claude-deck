# Version: 5
# Last Changed: 2026-12-24 UTC
"""Read-only checks on Claude Code worktrees (`<main checkout>/.claude/worktrees/<name>`).

Nothing here changes a repo: worktree_clean.py acts on these answers. A git error in a check
that decides "safe to delete" raises (status, unsafe_ignored, hidden_edits, has_submodules,
idle_s) or answers the keeping side (safe_head, merged -> False; reflog_lost -> True), so a
failure never looks like a clean, merged worktree.
"""
from __future__ import annotations

import os
import re
import subprocess
from dataclasses import dataclass

GIT_TIMEOUT_S = 10
REBUILDABLE = {".venv", "node_modules", "__pycache__", "dist", ".pytest_cache", ".ruff_cache"}
CLAUDE_LOCK = re.compile(r"^claude (session|agent) \S+ \(pid (\d+) start (\d+)\)$")
DEFAULT_REFS = ("refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master")


@dataclass
class Worktree:
    path: str
    head: str
    branch: str | None
    lock: str | None
    prunable: bool


def _git(path: str, *args: str, timeout: float = GIT_TIMEOUT_S,
         stdin: str | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(["git", "-C", path, *args], timeout=timeout, text=True,
                          capture_output=True, check=False, input=stdin)


def _git_out(path: str, *args: str) -> str:
    r = _git(path, *args)
    if r.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed in {path}: {r.stderr.strip()}")
    return r.stdout


def main_checkout(path: str) -> str | None:
    try:
        r = _git(path, "rev-parse", "--path-format=absolute", "--git-common-dir")
    except (OSError, subprocess.TimeoutExpired):
        return None
    common = r.stdout.strip()
    if r.returncode != 0 or not common.endswith("/.git"):
        return None
    return os.path.dirname(common)


def list_worktrees(main: str) -> list[Worktree]:
    # -z: a path with a newline stays whole; an empty field ends a record.
    out = _git_out(main, "worktree", "list", "--porcelain", "-z")
    scope = os.path.join(main, ".claude", "worktrees")
    found = []
    records, fields = [], {}
    for line in out.split("\0"):
        if line:
            key, _, value = line.partition(" ")
            fields[key] = value
        elif fields:
            records.append(fields)
            fields = {}
    if fields:
        records.append(fields)
    for fields in records:
        path = fields.get("worktree")
        if not path or os.path.dirname(path) != scope:
            continue
        branch = fields.get("branch")
        if branch is not None and branch.startswith("refs/heads/"):
            branch = branch[len("refs/heads/"):]
        found.append(Worktree(path=path, head=fields.get("HEAD", ""), branch=branch,
                              lock=fields.get("locked"), prunable="prunable" in fields))
    return found


def _start_time(pid: str, proc: str) -> str | None:
    try:
        with open(os.path.join(proc, pid, "stat"), encoding="utf-8") as f:
            stat = f.read()
    except OSError:
        return None
    rest = stat[stat.rfind(")") + 1:].split()  # comm may hold spaces and parens
    return rest[19] if len(rest) > 19 else None  # rest[0] is field 3, so field 22 is rest[19]


def lock_state(reason: str | None, proc: str = "/proc") -> str:
    if reason is None:
        return "none"
    m = CLAUDE_LOCK.match(reason)
    if not m:
        return "manual"
    return "live" if _start_time(m.group(2), proc) == m.group(3) else "stale"


def _at_or_below(path: str, root: str) -> bool:
    return path == root or path.startswith(root.rstrip(os.sep) + os.sep)


def in_use(wt: Worktree, proc: str = "/proc") -> bool:
    if lock_state(wt.lock, proc) == "live":
        return True
    root = os.path.realpath(wt.path)
    try:
        pids = os.listdir(proc)
    except OSError:
        return True  # cannot see the processes: assume an owner
    for pid in pids:
        if not pid.isdigit():
            continue
        try:
            cwd = os.path.realpath(os.readlink(os.path.join(proc, pid, "cwd")))
        except OSError:
            continue  # gone, or another user's process
        if _at_or_below(cwd, root):
            return True
    return False


def _porcelain(path: str, *extra: str) -> list[tuple[str, str]]:
    # -z: paths come raw (no quoting), a rename's source follows as its own field.
    out = _git_out(path, "--no-optional-locks", "status", "--porcelain", "-z",
                   "--untracked-files=all", *extra)
    entries, fields, i = [], out.split("\0"), 0
    while i < len(fields):
        f = fields[i]
        i += 1
        if len(f) < 4:
            continue
        entries.append((f[:2], f[3:]))
        if "R" in f[:2] or "C" in f[:2]:
            i += 1
    return entries


def status(path: str) -> list[str]:
    return [f"{code} {p}" for code, p in _porcelain(path)]


def unsafe_ignored(path: str) -> list[str]:
    return [p for code, p in _porcelain(path, "--ignored")
            if code == "!!" and not REBUILDABLE.intersection(p.rstrip("/").split("/"))]


def hidden_edits(path: str) -> bool:
    # git status skips a skip-worktree (S) or assume-unchanged (lower-case) file, edited or not.
    # A sparse checkout's S files are absent from the disk: nothing to lose there.
    return any((e[0] == "S" or e[0].islower()) and os.path.lexists(os.path.join(path, e[2:]))
               for e in _git_out(path, "ls-files", "-v", "-z").split("\0") if e)


def has_submodules(path: str) -> bool:
    # A forced remove deletes every submodule git dir in the worktree's git dir, with work that a
    # backup branch holds only as a gitlink (also a deinit'ed or `git rm`ed submodule's).
    modules = _git_out(path, "rev-parse", "--path-format=absolute", "--git-path", "modules")
    if os.path.lexists(modules[:-1] if modules.endswith("\n") else modules):
        return True
    entries = _git_out(path, "ls-files", "--stage", "-z") + _git_out(path, "ls-tree", "-r", "-z", "HEAD")
    return any(e.startswith("160000 ") for e in entries.split("\0"))


def safe_head(main: str, wt: Worktree) -> bool:
    if wt.branch:
        return True
    r = _git(main, "for-each-ref", "--contains", wt.head, "refs/heads", "refs/remotes")
    return r.returncode == 0 and bool(r.stdout.strip())


def _default_ref(main: str) -> str | None:
    for ref in DEFAULT_REFS:
        if _git(main, "rev-parse", "--verify", "--quiet", ref + "^{commit}").returncode == 0:
            return ref
    return None


def merged(main: str, wt: Worktree) -> bool:
    ref = _default_ref(main)
    return ref is not None and _git(main, "merge-base", "--is-ancestor", wt.head, ref).returncode == 0


def reflog_lost(main: str, wt: Worktree) -> bool:
    """True when HEAD's reflog names a commit that neither HEAD nor the default ref has (a reset)."""
    moves = _git_out(wt.path, "log", "-g", "--format=%H", "HEAD")
    if not moves:  # reflogs are off
        return False
    ref = _default_ref(main)
    # HEAD outlives the worktree: its branch, another ref or the backup commit holds it.
    kept = ["^" + r for r in (ref, wt.head) if r]
    # stdin: a long reflog passes the argv limit. "^ref": older gits apply --not to stdin too.
    r = _git(main, "rev-list", "-n", "1", "--stdin", *kept, stdin=moves)
    return r.returncode != 0 or bool(r.stdout.strip())  # it fails on a pruned commit


def _newest_mtime(path: str) -> float:
    try:
        newest = os.lstat(path).st_mtime
    except OSError:  # a deleted file: its folder's mtime moved with the delete
        try:
            return os.lstat(os.path.dirname(path)).st_mtime
        except OSError:
            return 0.0
    if os.path.isdir(path) and not os.path.islink(path):
        for d, _, files in os.walk(path):
            for f in files:
                try:
                    newest = max(newest, os.lstat(os.path.join(d, f)).st_mtime)
                except OSError:
                    pass
    return newest


def idle_s(wt: Worktree, now: float) -> float:
    gitdir = _git_out(wt.path, "rev-parse", "--absolute-git-dir").strip()
    paths = [os.path.join(gitdir, n) for n in ("HEAD", "index", os.path.join("logs", "HEAD"))]
    paths += [os.path.join(wt.path, line[3:]) for line in status(wt.path)]
    return now - max(_newest_mtime(p) for p in paths)
