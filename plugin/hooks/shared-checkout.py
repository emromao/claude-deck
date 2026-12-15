#!/usr/bin/env python3
"""Shared checkout guard: a second Claude Code session in one git checkout works in a worktree.

Two sessions in one checkout share its working tree and index, so their edits and commits
clash. The first session in a main checkout is its primary; one that starts while a primary
is live is a secondary: told at start to call EnterWorktree, and while its cwd is still the
main checkout its edits and tree-changing git commands are denied. A session whose cwd is in
a linked worktree is never blocked and never counts as the main checkout's user.

Modes (argv[1]), the hook's JSON (session_id, cwd) on stdin:
  start   SessionStart: take a role; a secondary gets the instruction on stdout.
  gate    PreToolUse: exit 2 + the reason on stderr for Edit/Write/NotebookEdit on a
          file inside the checkout (one outside it, a run dir or /tmp, or one in a linked
          worktree under it, passes) or
          a tree-changing git command of a secondary in the main checkout (one whose -C,
          --git-dir and --work-tree, or a `cd /abs &&` before it, aim outside the checkout
          passes); all else passes.
          Once no live primary is left in the main checkout (a registered session seen in a
          linked worktree no longer counts there), the secondary registered first takes it
          over; the later secondaries stay blocked.
  stop    Stop: the heartbeat (a session is live while it was seen under LIVE_S ago).
  end     SessionEnd: deregister (from the main checkout or a linked worktree alike).
  status  deck's own call at start: takes a role as start does (so the two agree whichever
          runs first) and prints it, `primary` or `secondary`; nothing outside a checkout.

State: ~/.claude/claude-deck/sessions/<sha1 of the git common dir>/: sessions.json (the
registry, written under a mkdir lock with stale-steal) and seen/<session> heartbeats.
Fails open: an error, a bad payload, no git, no repo or a run past BUDGET_S exits 0 with no output.
Opt-out: CC_NO_ISOLATION=1 makes the session a primary. Standard library only.
"""
# Version: 12
# Last Changed: 2026-12-08 UTC

import hashlib
import json
import os
import random
import re
import subprocess
import sys
import time

try:
    import git_calls  # beside this file: the script's own folder is on sys.path
except ImportError:  # an install moved the plugin dir away mid-run: run() fails open
    git_calls = None

# seconds: a heartbeat newer than this is a live session. The heartbeat moves only at Stop and
# PreToolUse, so an idle primary (its person reading) must keep its role for long; SessionEnd
# deregisters a clean exit at once.
LIVE_S = 7200.0
LOCK_WAIT_S = 5.0   # seconds to wait for the registry lock
LOCK_STALE_S = 30.0  # seconds: an older lock dir is a killed session's, taken over
GIT_TIMEOUT_S = 5   # seconds for one git call
BUDGET_S = 12.0  # seconds for one run, under the 15 s hook timeout in hooks.json
_deadline = float("inf")

EDIT_TOOLS = ("Edit", "Write", "NotebookEdit")
# git subcommands that change the index, the tree or the branch; `git stash list` and
# `git stash show` only read. `git worktree add` does not match (its verb is `worktree`), so
# the agent can still make its worktree by hand.
GIT_VERBS = frozenset(("add", "commit", "checkout", "switch", "merge", "rebase", "reset",
                       "restore", "rm", "mv", "cherry-pick", "am", "apply", "pull", "clean", "stash"))
STASH_READ_ONLY = frozenset(("list", "show"))
GIT_ENV = re.compile(r"\bGIT_[A-Z_]+")


def mutating_git(command, cwd=None, top=None):
    """True when the command runs a tree-changing git however it is written (quotes, global
    options before the verb, `bash -c`); text in a here-doc body or a quoted string is data.
    With the checkout's `top`, a call aimed only at paths outside it does not count."""
    # A GIT_* variable set anywhere (GIT_DIR, GIT_WORK_TREE, GIT_CONFIG_*) can aim git back in.
    top = None if GIT_ENV.search(command) else top
    return any(verb in GIT_VERBS and not (verb == "stash" and after and after[0] in STASH_READ_ONLY)
               and not (top and aimed_outside(opts, cd or cwd, top))
               for verb, after, opts, cd in git_calls.located(command))


def aimed_outside(opts, base, top):
    """True when a git call's -C, --git-dir and --work-tree (`opts`, its global option words) put
    both its repository and its work tree outside `top`, resolved from `base`: the cwd, or the
    absolute dir of a `cd` before it. Unknown options (None) or a dir left at `base` decide by
    `base` itself. A word the shell expands (`$`, a backtick, a leading `~`, a glob, a brace) or a `-c` or
    `--config-env` of a core.* or include* key (core.worktree) is no known path: False."""
    if opts is None or base is None or not literal_path(base):
        return False
    named = {}
    i = 0
    while i < len(opts):
        word = opts[i]
        key, eq, value = word.partition("=")
        if key in ("-C", "-c", "--git-dir", "--work-tree", "--config-env") and not eq:
            value = opts[i + 1] if i + 1 < len(opts) else ""
            i += 1
        if not literal_path(value) or (key in ("-c", "--config-env") and value.lower().startswith(("core.", "include"))):
            return False
        if key == "-C":
            base = os.path.join(base, value)
        elif key in ("--git-dir", "--work-tree"):
            named[key] = os.path.join(base, value)
        i += 1
    # git finds the repository and the work tree from base for each one not named.
    paths = list(named.values()) + ([] if len(named) == 2 else [base])
    return all(not inside(path, top) for path in paths)


def literal_path(word):
    # The shell expands $, a backtick, a leading ~, a glob and a brace: the raw text is no known path.
    return not re.search(r"[$`*?\[\]{}]", word) and not word.startswith("~")


def inside(path, top):
    """True when `path` lies in the checkout at `top` and not in a linked worktree under it (that
    one has its own index and HEAD). A path not made yet is read from its nearest existing dir."""
    real = os.path.realpath(path)
    if not (real + os.sep).startswith(top + os.sep):
        return False
    probe = real
    while not os.path.isdir(probe):
        probe = os.path.dirname(probe)
    return not linked_worktree(probe, top)


def linked_worktree(probe, top):
    """True when `probe` lies in a worktree of the checkout at `top` that git lists, other than
    `top` itself: one of the same repository (common dir), never a planted `.git` file, a
    submodule, a nested repo or the admin dir under .git/worktrees. Any git failure: False."""
    common, kind = checkout(probe)
    if kind != "worktree" or common is None or common != checkout(top)[0]:
        return False
    tree = toplevel(probe)
    return tree is not None and tree != top and tree in listed_worktrees(top)


def git(args):
    """The finished `git` call with `args`, or None: an error, a timeout or no time left."""
    remaining = _deadline - time.monotonic()
    if remaining < 0.1:
        return None
    try:
        return subprocess.run(["git", *args], capture_output=True, text=True,
                              timeout=min(GIT_TIMEOUT_S, remaining), check=False)
    except (OSError, subprocess.SubprocessError):
        return None


def listed_worktrees(top):
    """The real paths of the worktrees `git worktree list` gives for `top`; empty on a failure."""
    done = git(["-C", top, "worktree", "list", "--porcelain"])
    if done is None or done.returncode != 0:
        return set()
    return {os.path.realpath(line[len("worktree "):]) for line in done.stdout.splitlines()
            if line.startswith("worktree ")}

SECONDARY_MSG = (
    "[Shared checkout] Another Claude Code session is already working in this git checkout.\n"
    "Its edits and commits would clash with yours, so before any edit or git command: call\n"
    "the EnterWorktree tool first, then do the user's task in that worktree.\n"
    "Until your working directory is a worktree, edits and git add/commit/checkout/switch/\n"
    "merge/rebase/reset/stash/restore/rm/mv/cherry-pick/am/apply/pull/clean are blocked here.\n"
    "(Opt-out: the user sets CC_NO_ISOLATION=1 and restarts the session.)\n"
)

DENY_MSG = (
    "[Shared checkout] Blocked: another session works in this checkout and yours is still in\n"
    "it. Call the EnterWorktree tool first, then retry there. (Opt-out: CC_NO_ISOLATION=1 and\n"
    "a restart.)\n"
)


def checkout(cwd):
    """(git common dir, 'main' | 'worktree') of `cwd`, or (None, None): no git, not a repo."""
    done = git(["-C", cwd, "rev-parse", "--git-dir", "--git-common-dir"])
    if done is None or done.returncode != 0:
        return None, None
    lines = done.stdout.splitlines()
    if len(lines) != 2:
        return None, None
    # Either path may be relative to cwd.
    git_dir, common = (os.path.realpath(os.path.join(cwd, line)) for line in lines)
    return common, ("main" if git_dir == common else "worktree")


def outside(cwd, tool_input):
    """True when an edit tool's file lies outside the checkout of `cwd` (a run dir under
    ~/.claude, /tmp): it cannot clash there. No path or a failed git read counts as inside."""
    path = tool_input.get("file_path") or tool_input.get("notebook_path") if isinstance(tool_input, dict) else None
    if not isinstance(path, str) or not path:
        return False
    top = toplevel(cwd)
    return top is not None and not inside(os.path.join(cwd, path), top)


def toplevel(cwd):
    """The real path of the checkout's top folder, or None on a failed git read."""
    done = git(["-C", cwd, "rev-parse", "--show-toplevel"])
    if done is None or done.returncode != 0:
        return None
    top = done.stdout.strip()
    return os.path.realpath(top) if top else None


def state_dir(common):
    digest = hashlib.sha1(common.encode()).hexdigest()
    config = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(os.environ.get("HOME", ""), ".claude")
    return os.path.join(config, "claude-deck", "sessions", digest)


def seen_path(state, sid):
    return os.path.join(state, "seen", re.sub(r"[^A-Za-z0-9._-]", "_", sid))


def touch(state, sid):
    try:
        os.makedirs(os.path.join(state, "seen"), exist_ok=True)
        with open(seen_path(state, sid), "w") as fh:
            fh.write(str(int(time.time())))
    except OSError:
        pass


def live(path):
    try:
        return time.time() - os.path.getmtime(path) < LIVE_S
    except OSError:
        return False


def acquire(lock):
    until = min(time.monotonic() + LOCK_WAIT_S, _deadline)
    while time.monotonic() < until:
        try:
            os.mkdir(lock)
            return True
        except FileExistsError:
            try:
                seen = os.stat(lock)
                if time.time() - seen.st_mtime > LOCK_STALE_S:
                    # Steal by rename, then check that the dir moved is the stale one: another
                    # session may have stolen it and taken a fresh lock between the check and
                    # the rename. Then its lock goes back (when the name is still free) and
                    # this round takes nothing.
                    stolen = f"{lock}.{os.getpid()}.{random.randrange(1 << 30)}"
                    now = os.stat(lock)  # re-stat just before the rename: a changed lock is not the stale one
                    if (now.st_ino, now.st_mtime_ns) == (seen.st_ino, seen.st_mtime_ns):
                        os.rename(lock, stolen)
                        moved = os.stat(stolen)
                        if moved.st_ino == seen.st_ino and time.time() - moved.st_mtime > LOCK_STALE_S:
                            os.rmdir(stolen)
                            continue
                        if not os.path.lexists(lock):
                            os.rename(stolen, lock)
            except OSError:
                pass
            time.sleep(max(0, min(0.05, until - time.monotonic())))
        except OSError:
            return False
    return False


def load(state):
    try:
        with open(os.path.join(state, "sessions.json")) as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save(state, data):
    path = os.path.join(state, "sessions.json")
    tmp = f"{path}.{os.getpid()}.{random.randrange(1 << 30)}.tmp"  # a writer of its own, never a shared name
    try:
        with open(tmp, "w") as fh:
            json.dump(data, fh, indent=2)
        os.replace(tmp, path)
        return True
    except OSError as err:
        print(f"shared-checkout: cannot save {path}: {err}", file=sys.stderr)
        return False


def prune(state, data):
    """Drops the registry's entries without a live heartbeat, and the stale heartbeat files."""
    for sid in list(data):
        if not live(seen_path(state, sid)):
            data.pop(sid)
    seen = os.path.join(state, "seen")
    try:
        names = os.listdir(seen)
    except OSError:
        return
    for name in names:
        if not live(os.path.join(seen, name)):
            try:
                os.remove(os.path.join(seen, name))
            except OSError:
                pass


def locked(state, change):
    """Runs change(data) on the pruned registry under the lock, saves it, returns its result.
    A lock wait that runs out decides nothing: the registry is left as it is and None comes
    back, which every caller reads as allow with no output."""
    lock = os.path.join(state, "sessions.lock")
    if not acquire(lock):
        print(f"[Shared checkout] registry lock not taken (a {LOCK_WAIT_S:g} s wait ran out, or the state dir is not usable); no decision",
              file=sys.stderr)
        return None
    try:
        data = load(state)
        prune(state, data)
        result = change(data)
        if not save(state, data):
            return None
        return result
    finally:
        try:
            os.rmdir(lock)
        except OSError:
            pass


def assign(state, sid):
    """The session's role: the one it holds, else secondary while another primary is live."""
    def change(data):
        held = data.get(sid)
        if isinstance(held, dict) and held.get("role") in ("primary", "secondary") \
                and os.environ.get("CC_NO_ISOLATION") != "1":
            return held["role"]
        occupied = os.environ.get("CC_NO_ISOLATION") != "1" and any(
            isinstance(entry, dict) and entry.get("role") == "primary" and other != sid
            for other, entry in data.items())
        role = "secondary" if occupied else "primary"
        data[sid] = {"role": role, "started_at": int(time.time())}
        return role
    touch(state, sid)
    return locked(state, change)


def promote(state, sid):
    """True when the secondary `sid` became the primary: no live primary is left in the main
    checkout (an entry marked `worktree` has moved out of it) and, among the secondaries left,
    the one registered first takes over - a tie on registration time goes to the lowest
    session id."""
    def change(data):
        mine = data.get(sid)
        started = mine.get("started_at", 0) if isinstance(mine, dict) else 0
        for other, entry in data.items():
            if other == sid or not isinstance(entry, dict):
                continue
            if entry.get("role") == "primary":
                return False
            if entry.get("role") == "secondary" and (entry.get("started_at", 0), other) < (started, sid):
                return False
        data[sid] = {"role": "primary", "started_at": int(time.time())}
        return True
    return locked(state, change)


def mark(state, sid, old, new):
    """Sets a registered session's role `old` to `new`: `worktree` while it works in a linked
    worktree (it no longer holds the main checkout), `secondary` again once it is back.
    The unlocked read only skips the lock when there is nothing to change (the gate marks on
    every call); the read inside the locked change decides."""
    def change(data):
        held = data.get(sid)
        if isinstance(held, dict) and held.get("role") in old:
            held["role"] = new
    held = load(state).get(sid)
    if isinstance(held, dict) and held.get("role") in old:
        locked(state, change)


def run(mode, payload):
    """(exit code, stdout, stderr) of one mode; any error fails open."""
    global _deadline
    _deadline = time.monotonic() + BUDGET_S
    try:
        return modes(mode, payload)
    except Exception:  # noqa: BLE001 - fail open: never break the session on a bug here
        return 0, "", ""
    finally:
        _deadline = float("inf")


def modes(mode, payload):
    sid = payload.get("session_id") if isinstance(payload, dict) else None
    cwd = payload.get("cwd") if isinstance(payload, dict) else None
    if not isinstance(sid, str) or not sid or not isinstance(cwd, str) or not cwd:
        return 0, "", ""
    if not os.path.isabs(os.environ.get("CLAUDE_CONFIG_DIR") or os.environ.get("HOME") or ""):
        return 0, "", ""  # the state dir would be relative: the files would land in the repo
    common, kind = checkout(cwd)
    if kind is None:
        return 0, "", ""
    state = state_dir(common)
    # A linked worktree shares the main checkout's common dir, so its registry: end deregisters
    # from there too, and a registered session seen there has moved out of the main checkout.
    if mode == "end":
        locked(state, lambda data: data.pop(sid, None))
        try:
            os.remove(seen_path(state, sid))
        except OSError:
            pass
        return 0, "", ""
    if kind != "main":
        if mode in ("gate", "stop"):
            # The heartbeat keeps a registered session's entry until it is back or ends.
            touch(state, sid)
        if mode == "gate":
            mark(state, sid, ("primary", "secondary"), "worktree")
        return 0, "", ""
    if mode in ("start", "status"):
        role = assign(state, sid)
        if mode == "status":
            return 0, role or "", ""  # no decision from a timed-out lock prints nothing
        return 0, SECONDARY_MSG if role == "secondary" else "", ""
    if mode == "stop":
        touch(state, sid)
    elif mode == "gate":
        touch(state, sid)
        mark(state, sid, ("worktree",), "secondary")
        held = load(state).get(sid)
        if not isinstance(held, dict) or held.get("role") != "secondary":
            return 0, "", ""
        tool = payload.get("tool_name")
        tool_input = payload.get("tool_input")
        command = tool_input.get("command") if isinstance(tool_input, dict) else None
        # Its primary may be gone (ended or stale): then this session takes the checkout.
        # A timed-out lock is no decision: allow, only a real "still held" denies.
        edit = tool in EDIT_TOOLS and not outside(cwd, tool_input)
        if (edit or (tool == "Bash" and isinstance(command, str)
                     and mutating_git(command) and mutating_git(command, cwd, toplevel(cwd)))) \
                and promote(state, sid) is False:
            return 2, "", DENY_MSG
    return 0, "", ""


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    try:
        payload = json.load(sys.stdin)
    except Exception:  # noqa: BLE001 - fail open
        return 0
    code, out, err = run(mode, payload)
    sys.stdout.write(out)
    sys.stderr.write(err)
    return code


if __name__ == "__main__":
    sys.exit(main())
