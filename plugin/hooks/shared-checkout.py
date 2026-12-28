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
          over; the later secondaries stay blocked. A subagent (agent_id) in a linked worktree
          does not move its session there.
  stop    Stop: the heartbeat. A session is live while its claude process runs; one with no
          known process (no /proc), while it was seen under LIVE_S ago.
  end     SessionEnd: deregister (from the main checkout or a linked worktree alike).
  status  deck's own call at start: prints the session's role, `primary` or `secondary`, or
          the one it would get; a secondary gets a second line, the session that holds the
          checkout. Registers nothing; nothing outside a checkout.

State: ~/.claude/claude-deck/sessions/<sha1 of the git common dir>/: sessions.json (the
registry, written under a kernel lock on that folder) and seen/<session> heartbeats.
Fails open: an error, a bad payload, no git, no repo or a run past BUDGET_S exits 0 with no output.
Opt-out: CC_NO_ISOLATION=1 makes the session a primary. Standard library only.
"""
# Version: 15
# Last Changed: 2026-12-25 UTC

# The gate runs on every Bash and edit call: a module only some runs need is imported where it is used.
import json
import os
import re
import subprocess
import sys
import time

# seconds: a heartbeat newer than this is a live session, for an entry with no known process.
# The heartbeat moves only at Stop and PreToolUse, so an idle primary (its person reading) must
# keep its role for long; SessionEnd deregisters a clean exit at once.
LIVE_S = 7200.0
TOUCH_S = 60.0  # seconds: a younger heartbeat is not written again
LOCK_WAIT_S = 5.0   # seconds to wait for the registry lock
LOCK_STALE_S = 30.0  # seconds: an older deck's lock dir past this is a killed session's, taken over
LOCK_DIR_MODE = 0o1700  # the sticky bit marks a lock dir whose owner holds the kernel lock
NAME_MAX = 60  # characters of another session's title in a message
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
    # Beside this file: the script's own folder is on sys.path. When an install moved the plugin
    # dir away mid-run, the ImportError reaches run(), which fails open.
    import git_calls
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
    "[Shared checkout] Another Claude Code session{who} is already working in this git checkout.\n"
    "Its edits and commits would clash with yours, so before any edit or git command: call\n"
    "the EnterWorktree tool first, then do the user's task in that worktree.\n"
    "Until your working directory is a worktree, edits and git add/commit/checkout/switch/\n"
    "merge/rebase/reset/stash/restore/rm/mv/cherry-pick/am/apply/pull/clean are blocked here.\n"
    "(Opt-out: the user sets CC_NO_ISOLATION=1 and restarts the session.)\n"
)

DENY_MSG = (
    "[Shared checkout] Blocked: another session{who} works in this checkout and yours is still in\n"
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


def config_dir():
    return os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(os.environ.get("HOME", ""), ".claude")


def state_dir(common):
    import hashlib
    digest = hashlib.sha1(common.encode()).hexdigest()
    return os.path.join(config_dir(), "claude-deck", "sessions", digest)


def seen_path(state, sid):
    return os.path.join(state, "seen", re.sub(r"[^A-Za-z0-9._-]", "_", sid))


def touch(state, sid):
    try:
        if 0 <= time.time() - os.path.getmtime(seen_path(state, sid)) < TOUCH_S:
            return
    except OSError:
        pass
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


def pid_space():
    """The pid namespace of this run, or None without /proc: a pid says nothing in another one."""
    try:
        return os.readlink("/proc/self/ns/pid")
    except OSError:
        return None


def start_time(pid):
    """The /proc start time of the process `pid`, as text; None when there is none."""
    try:
        with open(f"/proc/{pid}/stat", encoding="utf-8", errors="replace") as fh:
            stat = fh.read()
    except OSError:
        return None
    rest = stat[stat.rfind(")") + 1:].split()  # comm may hold spaces and parens
    return rest[19] if len(rest) > 19 else None  # rest[0] is field 3, so field 22 is rest[19]


def claude_process(sid):
    """The registry fields of the running claude that holds session `sid`, as Claude Code's own
    <claude dir>/sessions/<pid>.json names it (this hook's parents are shells); {} when none does."""
    space = pid_space()
    folder = os.path.join(config_dir(), "sessions")
    try:
        names = os.listdir(folder) if space else []
    except OSError:
        return {}
    for name in names:
        pid, ext = os.path.splitext(name)
        if ext != ".json" or not pid.isdecimal():
            continue
        try:
            with open(os.path.join(folder, name), encoding="utf-8") as fh:
                data = json.load(fh)
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict) or data.get("sessionId") != sid:
            continue
        start = start_time(pid)
        # A crashed claude leaves its file: procStart tells its pid from a reused one.
        if start and str(data.get("procStart") or start) == start:
            return {"pid": int(pid), "pid_start": start, "pid_ns": space}
    return {}


def holder(data, sid):
    """The (session id, entry) that keeps `sid` a secondary: another primary, else the secondary
    registered first; None when there is none."""
    others = [(other, entry) for other, entry in data.items() if other != sid and isinstance(entry, dict)
              and entry.get("role") in ("primary", "secondary")]
    return min(others, key=lambda one: (one[1]["role"] != "primary", one[1].get("started_at", 0), one[0]), default=None)


def who(data, sid):
    """The session that holds the checkout as `"<name>", started <local time>`, for a person to find
    its tab; the name only when Claude Code's own file of its process has one."""
    held = holder(data, sid)
    if held is None:
        return ""
    other, entry = held
    record = {}
    if running(entry):
        try:
            with open(os.path.join(config_dir(), "sessions", f"{entry['pid']}.json"), encoding="utf-8") as fh:
                read = json.load(fh)
            record = read if isinstance(read, dict) and read.get("sessionId") == other else {}
        except (OSError, ValueError):
            pass
    # A title is free text from another session: one short line, no quote that ends it early.
    name = record.get("name")
    name = " ".join(re.sub(r'[^\w\s.,:;/()#+&\'-]', " ", name).split())[:NAME_MAX].strip() if isinstance(name, str) else ""
    began_ms = record.get("startedAt")
    began = began_ms / 1000 if isinstance(began_ms, (int, float)) else entry.get("started_at")
    try:
        then = time.localtime(began)
        when = "started " + time.strftime("%H:%M" if then[:3] == time.localtime()[:3] else "%Y-%m-%d %H:%M", then)
    except (TypeError, ValueError, OverflowError, OSError):
        when = ""
    return ", ".join(part for part in (f'"{name}"' if name else "", when) if part)


def named(message, data, sid):
    """`message` with the session that holds the checkout in its {who}."""
    text = who(data, sid)
    return message.replace("{who}", f" ({text})" if text else "")


def running(entry):
    """True or False for the claude process an entry names; None when it names none that can be
    checked here (an older deck's entry, no /proc, another pid namespace)."""
    if not isinstance(entry, dict) or not entry.get("pid") or entry.get("pid_ns") != pid_space():
        return None
    return start_time(entry["pid"]) == entry.get("pid_start")


def acquire(lock):
    """An open fd that holds the registry lock, or None when the wait ran out or the state dir is
    not usable. The lock is the kernel's, on the state dir: it ends with its process, so nothing is
    ever stolen from a live one. The dir `lock` is taken too, for a deck before 0.190.1 that still
    runs in another session and knows only that one."""
    import fcntl
    until = min(time.monotonic() + LOCK_WAIT_S, _deadline)
    try:
        fd = os.open(os.path.dirname(lock), os.O_RDONLY)
    except OSError:
        return None
    try:
        while time.monotonic() < until:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                if take_dir(lock):
                    return fd
            except BlockingIOError:
                pass
            time.sleep(max(0, min(0.05, until - time.monotonic())))
    except OSError:
        pass
    os.close(fd)
    return None


def take_dir(lock):
    """True when the lock dir is this run's, which holds the kernel lock. A dir with the sticky bit
    is from a run that held the kernel lock too, so its owner is gone; one without it is an older
    deck's, gone once it is stale. Such a dir is taken over through its own fd, never by its name:
    another session's fresh dir can have the name by then."""
    try:
        os.mkdir(lock, LOCK_DIR_MODE)
        return True
    except FileExistsError:
        pass
    try:
        held = os.open(lock, os.O_RDONLY | os.O_DIRECTORY)
    except FileNotFoundError:
        return False
    try:
        was = os.fstat(held)
        if not was.st_mode & 0o1000 and time.time() - was.st_mtime <= LOCK_STALE_S:
            return False
        os.fchmod(held, LOCK_DIR_MODE)
        os.utime(held)  # fresh again: an older deck waits for it
        return os.stat(lock).st_ino == was.st_ino
    except FileNotFoundError:
        return False
    finally:
        os.close(held)


def load(state):
    try:
        with open(os.path.join(state, "sessions.json")) as fh:
            data = json.load(fh)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save(state, data):
    import random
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


def drop_gone(state, data):
    """Drops the entries whose process is gone; one with no known process, without a live heartbeat."""
    for sid in list(data):
        alive = running(data[sid])
        if not (live(seen_path(state, sid)) if alive is None else alive):
            data.pop(sid)


def prune(state, data):
    """Drops the registry's gone entries, and the stale heartbeat files."""
    drop_gone(state, data)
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
    fd = acquire(lock)
    if fd is None:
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
        os.close(fd)


def role_of(data, sid):
    """The role `sid` holds in the main checkout, else the one it would get: secondary while
    another primary is live."""
    if os.environ.get("CC_NO_ISOLATION") == "1":
        return "primary"
    held = data.get(sid)
    if isinstance(held, dict) and held.get("role") in ("primary", "secondary"):
        return held["role"]
    occupied = any(isinstance(entry, dict) and entry.get("role") == "primary" and other != sid
                   for other, entry in data.items())
    return "secondary" if occupied else "primary"


def assign(state, sid):
    """Registers the session with its role and its claude process, and returns the role."""
    process = claude_process(sid)

    def change(data):
        for other, entry in list(data.items()):
            # A claude holds 1 session: the id it had before (a /clear with no SessionEnd) is over.
            if process and other != sid and isinstance(entry, dict) and process.items() <= entry.items():
                data.pop(other)
        role = role_of(data, sid)
        held = data.get(sid)
        if not isinstance(held, dict) or held.get("role") != role:
            held = {"role": role, "started_at": int(time.time())}
        data[sid] = {**held, **process}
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
        data[sid] = {**(mine if isinstance(mine, dict) else {}), "role": "primary", "started_at": int(time.time())}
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
        # A subagent has its session's id: its own worktree says nothing about where that one works.
        if mode == "gate" and not payload.get("agent_id"):
            mark(state, sid, ("primary", "secondary"), "worktree")
        return 0, "", ""
    if mode == "status":
        data = load(state)
        drop_gone(state, data)
        role = role_of(data, sid)
        return 0, f"{role}\n{who(data, sid)}" if role == "secondary" else role, ""
    if mode == "start":
        return 0, named(SECONDARY_MSG, load(state), sid) if assign(state, sid) == "secondary" else "", ""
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
            return 2, "", named(DENY_MSG, load(state), sid)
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
