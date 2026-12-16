#!/usr/bin/env python3
"""Finish line check: a Stop hook that blocks a turn's end once while the session left its own git work open.

A task ends shipped and clean; this hook is the backstop. It looks only at work this session
itself opened - a worktree or branch it created that is dirty, not pushed, pushed and not
merged, or merged and still present - and never touches anything: it only reports.

The session's work is the cwd when it is a linked worktree, plus what the transcript shows: a
Bash `git worktree add` (the path after the options, resolved against `cd`, `-C` or the cwd) with its
`-b` branch, the `Created worktree at ...` and `on branch ...` of an EnterWorktree result, and
`checkout -b` / `switch -c` branches. The transcript is read line by line and only lines naming
worktree, branch or background task markers are parsed as JSON, so a many-MB transcript costs
one pass.

Each worktree is judged as the clone's origin refs have it (never a fetch: the hook
reaches no network): dirty, HEAD merged into base (`refs/remotes/origin/HEAD`'s target, else
origin/main, else origin/master; none: the path is skipped), no upstream, ahead of upstream,
pushed and not merged. A clean worktree whose HEAD never moved (its reflog holds one commit) and
whose base moved ahead has no commits of its own: it is reported as open, never as merged. A
detached HEAD reports `detached` for its branch. A session branch left
with no worktree that is merged is reported for deletion, local and remote.

A question or a numbered FOR YOU hand-off in the last assistant message skips the check.
A recent background task skips it too, until its task notification arrives or two hours pass.

One block per worktree: the worktree paths and branches the reasons name are stamped in
`<deck dir>/finish-line/<session id>`, and a check whose items are all stamped is silence (the
agent saw that work already, say while a design doc waits for the operator's approval; a new
state of the same worktree, such as commit then push, says nothing new). A new item blocks again;
the stamp keeps only the current items, so an item that goes and returns blocks again. A worktree sitting clean at the base tip is no work and is
skipped. A worktree whose only change is untracked files, with no commits of its own, gets the
scratch text in place of "Ship it now": the files can be a probe the agent wrote. Each block
appends `{"ts", "session", "reasons"}` to `blocks.jsonl` beside the stamp; a failed log write is
not fatal. Fails open: any exception, a bad payload or no git - exit 0,
no output; git calls past DEADLINE_S (under the hook's 15 s timeout) - exit 0 and a one-line
note. Standard library only.
"""
# Version: 14
# Last Changed: 2026-12-16 UTC

import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime

import git_calls  # beside this file: the script's own folder is on sys.path

GIT_TIMEOUT_S = 5  # seconds per git call
# seconds for all the git calls of one check: under hooks.json's 15 s, so the hook says it gave up
# before Claude Code kills it and drops its block unsaid.
DEADLINE_S = 12.0
SKIPPED = "deck: the finish line check skipped: its git calls ran past {:g} s."
_deadline = [float("inf")]  # time.monotonic() at which the running check gives up


class Late(Exception):
    """The check ran past DEADLINE_S."""

# shortcut: a task that never notifies (a dev server, a crash) holds the check for 2 h; read live tasks if that bites.
WAIT_MAX_S = 7200
ASSISTANT_TAIL_BYTES = 256 * 1024
TASK_ID = r"([A-Za-z0-9_-]+)"
LAUNCH_PREFIXES = ("Command running in background with ID: ", "moved to the background (ID: ",
                   "Workflow launched in background. Task ID: ", "Monitor started (task ")
TASK_LAUNCH = re.compile("(?:" + "|".join(map(re.escape, LAUNCH_PREFIXES)) + ")" + TASK_ID)
AGENT_LAUNCH = re.compile(r"agentId: '?" + TASK_ID)
ASYNC_MARKERS = ("Async agent launched", "async_launched")
TASK_NOTIFICATION = re.compile(r"<task-notification>.*?<task-id>([^<\s]+)</task-id>", re.DOTALL)
# A transcript line is parsed as JSON only when it names one of these.
MARKERS = ("worktree", "checkout -b", "switch -c", "<task-notification>", "agentId:",
           *LAUNCH_PREFIXES, *ASYNC_MARKERS)
# EnterWorktree's result names the worktree and its branch in curly quotes; the straight forms
# cover a quoted copy. Each pattern's first alternative is the quoted path or name.
RE_CREATED = re.compile(r"Created worktree at [“\"']([^”\"']+)[”\"']|Created worktree at (\S+)")
RE_ON_BRANCH = re.compile(r"on branch [“\"']([^”\"']+)[”\"']|on branch (\S+)")
# The verb and the option before a branch the call creates: `git checkout -b x`, `git switch -c x`.
NEW_BRANCH = {"checkout": "-b", "switch": "-c"}

HEAD_LINE = "Finish line: open work from this session:"
# Short lines: Claude Code prints the reason as plain text, and a long line wraps under the bullet.
# Claude Code draws "⎿  " before the first line only: the indent lines the rest up under it.
INDENT = "   "
TAIL_LINES = (
    "Ship it now with the repo's ship steps.",
    "A step needs the user (an approval, a login, a decision): end the turn, name that step.",
    "This check then stays quiet for this work; new work blocks again.",
    'Fetch first: origin refs are local, so "not merged" may be stale.',
)
UNTRACKED = ": untracked files only, no commits"
# Reasons with nothing to ship end with one of these: they drop TAIL_LINES' first line.
IDLE = "continue the task here, or remove the worktree and its branch if unused"
LOST = "read `git reflog` there before you remove anything"
# The tail when every reason is UNTRACKED: they replace TAIL_LINES' first line.
SCRATCH_LINES = (
    "Scratch files: delete them, or keep them and name them in the reply.",
    "Real work: commit it and ship it with the repo's ship steps.",
)


def git(cwd, *args):
    """(returncode, stdout) of one read-only git call in `cwd`; (None, '') on no git or a timeout.
    Raises Late once the check's deadline has passed."""
    left = _deadline[0] - time.monotonic()
    if left <= 0:
        raise Late()
    try:
        done = subprocess.run(["git", "-C", cwd, *args], capture_output=True, text=True,
                              timeout=min(GIT_TIMEOUT_S, left), check=False)
    except subprocess.TimeoutExpired:
        if time.monotonic() >= _deadline[0]:
            raise Late() from None
        return None, ""
    except (OSError, subprocess.SubprocessError):
        return None, ""
    return done.returncode, done.stdout


def worktree_kind(cwd):
    """'worktree' when the cwd is a linked worktree (its git dir differs from the common one),
    'main' in a main checkout or a bare repo, None without a repo."""
    code, out = git(cwd, "rev-parse", "--git-dir", "--git-common-dir")
    lines = out.splitlines()
    if code != 0 or len(lines) != 2:
        return None
    # Either path may be relative to cwd.
    one, two = (os.path.realpath(os.path.join(cwd, line)) for line in lines)
    return "worktree" if one != two else "main"


def toplevel(cwd):
    """The worktree root of `cwd` (a subfolder of one counts as its cwd), or '' without a repo."""
    code, out = git(cwd, "rev-parse", "--show-toplevel")
    return os.path.realpath(out.strip()) if code == 0 and out.strip() else ""


def deck_dir():
    """<Claude config dir>/claude-deck, where the hook wrapper finds the config; None without a home."""
    root = os.environ.get("CLAUDE_CONFIG_DIR")
    if not root:
        home = os.environ.get("HOME")
        root = os.path.join(home, ".claude") if home else None
    return os.path.join(root, "claude-deck") if root else None


def worktree_add(command, cwd):
    """(path, branch) of the first worktree add, relative to its cd, -C or session cwd."""
    for verb, args, opts, cd in git_calls.located(command, cwd=cwd):
        if verb != "worktree" or args[:1] != ["add"]:
            continue
        base = cd or cwd  # git -C is relative to the shell's directory, and each -C to the one before
        for i, opt in enumerate(opts or []):
            if opt == "-C" and i + 1 < len(opts):
                base = os.path.join(base, opts[i + 1])
        path = branch = None
        rest = iter(args[1:])
        for token in rest:
            if token in ("-b", "-B"):
                branch = next(rest, None)
            elif not token.startswith("-") and path is None:
                path = os.path.realpath(os.path.join(base, token))
        return path, branch
    return None, None


def new_branches(command):
    """The branches `git checkout -b` and `git switch -c` create in `command`; quoted text and
    here-doc bodies name none (git_calls)."""
    found = []
    for verb, after in git_calls.calls(command):
        flag = NEW_BRANCH.get(verb)
        if flag in after and after.index(flag) + 1 < len(after):
            found.append(after[after.index(flag) + 1])
    return found


def result_text(content):
    """A tool_result's text: the string itself, or its text parts joined."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(part.get("text", "") for part in content if isinstance(part, dict))
    return ""


def recent_launch_ids(text, timestamp, cutoff):
    ids = TASK_LAUNCH.findall(text)
    if any(mark in text for mark in ASYNC_MARKERS):
        ids.extend(AGENT_LAUNCH.findall(text))
    if not ids or not isinstance(timestamp, str):
        return []
    try:
        launched = datetime.fromisoformat(timestamp[:-1] + "+00:00" if timestamp.endswith("Z") else timestamp)
    except ValueError:
        return []
    return ids if launched.tzinfo is not None and launched.timestamp() >= cutoff else []


def prompt_text(content):
    """The text of a user prompt: a string, or the text parts of a content list (a queued notification)."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(part["text"] for part in content
                         if isinstance(part, dict) and part.get("type") == "text" and isinstance(part.get("text"), str))
    return ""


def scan_transcript(path, cwd):
    """(worktree paths, branch names, pending task ids) from the session transcript.
    The `Created worktree at ...` wording counts only in the result of an EnterWorktree call:
    the same words pasted into a Bash result name nothing."""
    trees, branches, pending = set(), set(), set()
    cutoff = time.time() - WAIT_MAX_S
    enter_ids = set()  # the tool_use comes before its result in the JSONL
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            for line in fh:
                if not any(mark in line for mark in MARKERS):
                    continue  # the pass over a many-MB transcript
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(entry, dict):
                    continue
                kind = entry.get("type")
                timestamp = entry.get("timestamp")
                if kind == "attachment":
                    attachment = entry.get("attachment")
                    if isinstance(attachment, dict) and attachment.get("type") == "poll_events":
                        envelopes = attachment.get("envelopes")
                        if isinstance(envelopes, list):
                            text = "\n".join(part for part in envelopes if isinstance(part, str))
                            pending.update(recent_launch_ids(text, timestamp, cutoff))
                    elif isinstance(attachment, dict) and attachment.get("type") == "queued_command":
                        pending.difference_update(TASK_NOTIFICATION.findall(prompt_text(attachment.get("prompt"))))
                message = entry.get("message")
                content = message.get("content") if isinstance(message, dict) else None
                if kind == "user":
                    pending.difference_update(TASK_NOTIFICATION.findall(prompt_text(content)))
                    if isinstance(content, str):
                        continue
                if not isinstance(content, list):
                    continue
                for item in content:
                    if not isinstance(item, dict):
                        continue
                    if item.get("type") == "tool_use":
                        if item.get("name") == "EnterWorktree" and isinstance(item.get("id"), str):
                            enter_ids.add(item["id"])
                        if item.get("name") != "Bash":
                            continue
                        tool_input = item.get("input")
                        command = tool_input.get("command") if isinstance(tool_input, dict) else None
                        if isinstance(command, str):
                            tree, branch = worktree_add(command, cwd)
                            if tree:
                                trees.add(tree)
                            if branch:
                                branches.add(branch)
                            branches.update(new_branches(command))
                    elif item.get("type") == "tool_result":
                        is_enter = item.get("tool_use_id") in enter_ids
                        if kind != "user" and not is_enter:
                            continue
                        text = result_text(item.get("content"))
                        if kind == "user":
                            pending.update(recent_launch_ids(text, timestamp, cutoff))
                        if not is_enter:
                            continue
                        for found in RE_CREATED.finditer(text):
                            trees.add(os.path.realpath((found.group(1) or found.group(2)).strip()))
                        for found in RE_ON_BRANCH.finditer(text):
                            branches.add((found.group(1) or found.group(2)).strip())
    except OSError:
        return set(), set(), set()
    return trees, branches, pending


def base_ref(tree):
    """The repo's base ref, as the clone has it: origin/HEAD's target, else origin/main, else
    origin/master; None when the clone has none (the tree is then skipped)."""
    code, out = git(tree, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD")
    candidates = [out.strip()] if code == 0 and out.strip() else []
    candidates += ["refs/remotes/origin/main", "refs/remotes/origin/master"]
    for candidate in candidates:
        if git(tree, "rev-parse", "--verify", "--quiet", candidate + "^{commit}")[0] == 0:
            return candidate
    return None


def short(ref):
    """A ref a person reads: origin/main, not refs/remotes/origin/main."""
    prefix = "refs/remotes/"
    return ref[len(prefix):] if ref.startswith(prefix) else ref


def worktrees_of(out):
    """({path}, {branch}) of a `git worktree list --porcelain` text: the worktree paths and the
    branches checked out in them."""
    paths, checked = set(), set()
    for line in out.splitlines():
        if line.startswith("worktree "):
            paths.add(os.path.realpath(line[len("worktree "):]))
        elif line.startswith("branch "):
            name = line[len("branch "):]
            checked.add(name[len("refs/heads/"):] if name.startswith("refs/heads/") else name)
    return paths, checked


def tree_reasons(tree, is_cwd):
    """The one reason `tree` is still open, judged against the clone's origin refs; none without a base."""
    base = base_ref(tree)
    if base is None:
        return []
    shown = short(base)
    _, status = git(tree, "status", "--porcelain")
    if status.strip():
        untracked = all(line.startswith("?? ") for line in status.splitlines() if line)
        if untracked and git(tree, "merge-base", "--is-ancestor", "HEAD", base)[0] == 0:
            return [f"{tree}{UNTRACKED}"]
        return [f"{tree}: uncommitted changes"]
    _, head = git(tree, "rev-parse", "HEAD")
    _, tip = git(tree, "rev-parse", "--verify", "--quiet", base)
    if head.strip() and head.strip() == tip.strip():
        return []  # a fresh worktree at the base tip: no work happened here
    _, name = git(tree, "rev-parse", "--abbrev-ref", "HEAD")
    branch = name.strip()
    label = "detached" if not branch or branch == "HEAD" else branch
    if git(tree, "merge-base", "--is-ancestor", "HEAD", base)[0] == 0:
        # HEAD never moved here: the base only moved ahead, so nothing was merged from this tree.
        moves = set(git(tree, "log", "-g", "--format=%H", "HEAD")[1].split())
        if not moves:  # reflogs are off in this clone
            return [f"{tree} ({label}): HEAD is in {shown}, no reflog to tell merged from unused; {IDLE}"]
        if moves == {head.strip()}:
            return [f"{tree} ({label}): no commits yet, {shown} moved ahead; {IDLE}"]
        # A commit that was reset away, or a pruned one (the call fails), is not in the base.
        code, lost = git(tree, "rev-list", "-n", "1", *sorted(moves), "--not", base)
        if code != 0 or lost.strip():
            return [f"{tree} ({label}): HEAD is in {shown}, but its reflog has commits that are not; {LOST}"]
        how = ("ExitWorktree with remove and delete the branch, local and remote" if is_cwd
               else "remove the worktree and its branch, local and remote")
        return [f"{tree}: merged into {shown}; {how}"]
    if label == "detached":  # a detached HEAD has no branch and no upstream
        return [f"{tree} (detached): not pushed; push and open a PR"]
    code, out = git(tree, "rev-parse", "--abbrev-ref", "--quiet", branch + "@{upstream}")
    upstream = out.strip() if code == 0 else ""
    if not upstream:
        return [f"{tree} ({branch}): not pushed; push and open a PR"]
    _, count = git(tree, "rev-list", "--count", upstream + "..HEAD")
    if count.strip() not in ("", "0"):
        return [f"{tree} ({branch}): commits not pushed"]
    return [f"{tree} ({branch}): pushed, not merged into {shown}; merge, publish, install"]


def branch_reasons(repo, branches, checked):
    """Reasons for the session's branches that still exist in `repo`, sit in no worktree and are
    merged into the base: what is left once the worktree went."""
    base = base_ref(repo)
    if base is None:
        return []
    reasons = []
    for name in sorted(branches):
        if name in checked:
            continue
        ref = "refs/heads/" + name
        if git(repo, "rev-parse", "--verify", "--quiet", ref)[0] != 0:
            continue
        if git(repo, "merge-base", "--is-ancestor", ref, base)[0] == 0:
            reasons.append(f"branch {name}: merged; delete it, local and remote")
    return reasons


def find(transcript, cwd):
    """Open-work reasons, or None to skip the check while a task is pending."""
    trees, branches, pending = scan_transcript(transcript, cwd) if transcript else (set(), set(), set())
    if pending:
        return None
    kind = worktree_kind(cwd)
    top = toplevel(cwd)
    if kind == "worktree" and top:
        trees.add(top)
    reasons, seen, handled = [], set(), set()

    def add(found):
        for reason in found:
            if reason not in seen:
                seen.add(reason)
                reasons.append(reason)

    for tree in sorted(trees):
        if tree in handled or not os.path.isdir(tree):
            continue
        code, out = git(tree, "worktree", "list", "--porcelain")
        if code != 0:
            continue
        listed, checked = worktrees_of(out)
        if tree not in listed:
            continue  # not a worktree of a real repo
        for one in sorted((listed & trees) - handled):
            handled.add(one)
            add(tree_reasons(one, one == top))
        add(branch_reasons(tree, branches, checked))
    # A session in a main checkout leaves its branches in that repo, which no transcript
    # worktree covers when it created none of the repo's worktrees.
    if kind == "main":
        code, out = git(cwd, "worktree", "list", "--porcelain")
        if code == 0:
            add(branch_reasons(cwd, branches, worktrees_of(out)[1]))
    return reasons


def stamp_path(deck, sid):
    return os.path.join(deck, "finish-line", re.sub(r"[^A-Za-z0-9._-]", "_", sid))


def forget(deck, sid):
    """Drops the stamp once no reasons remain: the same work returning blocks again."""
    try:
        os.remove(stamp_path(deck, sid))
    except OSError:
        pass


def item_of(reason):
    """The worktree path or `branch <name>` a reason is about: the same for every state of it."""
    return re.split(r" \(|: ", reason, maxsplit=1)[0]


def stamp(deck, sid, reasons):
    """True when every item of `reasons` was already reported: the agent saw that work. The
    stamp keeps only the current items and lands via a temp file in the same folder, so a crash
    leaves the old one."""
    items = sorted({item_of(reason) for reason in reasons})
    folder = os.path.join(deck, "finish-line")
    path = stamp_path(deck, sid)
    try:
        with open(path, encoding="utf-8") as fh:
            old = set(fh.read().splitlines())
    except OSError:
        old = set()
    seen = old.issuperset(items)
    tmp = f"{path}.{os.getpid()}.tmp"
    try:
        os.makedirs(folder, exist_ok=True)
        with open(tmp, "w", encoding="utf-8") as fh:
            fh.write("".join(item + "\n" for item in items))
        os.replace(tmp, path)
    except OSError:
        try:
            os.remove(tmp)
        except OSError:
            pass
    if seen:
        return True
    try:
        row = {"ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "session": sid, "reasons": len(reasons)}
        with open(os.path.join(folder, "blocks.jsonl"), "a", encoding="utf-8") as fh:
            fh.write(json.dumps(row) + "\n")
    except OSError:
        pass  # a failed log write is not fatal
    return False


def block_text(reasons):
    home = os.path.expanduser("~").rstrip("/") + "/"
    shown = ["~/" + reason[len(home):] if home != "/" and reason.startswith(home) else reason for reason in reasons]
    scratch = [r for r in reasons if r.endswith(UNTRACKED)]
    if len(scratch) + sum(r.endswith((IDLE, LOST)) for r in reasons) == len(reasons):
        tail = (SCRATCH_LINES if scratch else ()) + TAIL_LINES[1:]
    else:
        tail = TAIL_LINES
    return f"\n{INDENT}".join([HEAD_LINE] + [f"- {reason}" for reason in shown] + list(tail))


def run(payload):
    """(exit code, stdout) of the Stop check; any error fails open."""
    try:
        return stop(payload)
    except Exception:  # noqa: BLE001 - fail open: never break the session on a bug here
        return 0, ""


def last_assistant_text(path):
    try:
        with open(path, "rb") as fh:
            size = fh.seek(0, os.SEEK_END)
            fh.seek(max(0, size - ASSISTANT_TAIL_BYTES))
            tail = fh.read(ASSISTANT_TAIL_BYTES)
    except OSError:
        return ""
    for line in reversed(tail.split(b"\n")):
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if not isinstance(entry, dict) or entry.get("type") != "assistant":
            continue
        message = entry.get("message")
        content = message.get("content") if isinstance(message, dict) else None
        if isinstance(content, list):
            parts = [part["text"] for part in content if isinstance(part, dict)
                     and part.get("type") == "text" and isinstance(part.get("text"), str)]
            if parts:
                return "\n".join(parts)
    return ""


def is_handoff(text):
    return text.rstrip(" \t\n*_~#>`").endswith("?") or bool(
        re.search(r"^── FOR YOU ──[ \t]*\n\s*1\.", text, re.MULTILINE))


def stop(payload):
    if not isinstance(payload, dict) or payload.get("stop_hook_active") is True:
        return 0, ""  # the turn already continued once for a Stop hook
    sid, cwd, transcript = payload.get("session_id"), payload.get("cwd"), payload.get("transcript_path")
    if not isinstance(sid, str) or not sid or not isinstance(cwd, str) or not cwd:
        return 0, ""
    transcript = transcript if isinstance(transcript, str) else ""
    text = payload.get("last_assistant_message")
    if not isinstance(text, str):
        text = last_assistant_text(transcript) if transcript else ""
    if is_handoff(text):
        return 0, ""
    _deadline[0] = time.monotonic() + DEADLINE_S
    try:
        reasons = find(transcript, cwd)
    except Late:
        return 0, json.dumps({"systemMessage": SKIPPED.format(DEADLINE_S)})
    finally:
        _deadline[0] = float("inf")
    if reasons is None:
        return 0, ""
    deck = deck_dir()
    if not reasons:
        if deck:
            forget(deck, sid)  # the work went: the same work may return and block again
        return 0, ""
    if deck and stamp(deck, sid, reasons):
        return 0, ""
    return 0, json.dumps({"decision": "block", "reason": block_text(reasons)})


def main():
    try:
        payload = json.load(sys.stdin)
    except Exception:  # noqa: BLE001 - fail open
        return 0
    code, out = run(payload)
    sys.stdout.write(out)
    return code


if __name__ == "__main__":
    sys.exit(main())
