# Version: 1
# Last Changed: 2026-11-14 UTC
# API checks for the changelog check: the mod API types of the installed Claude Code and their
# exported names added, removed and changed since the last checked version, then deck's tsc and
# pytest legs as the CI runs them. Stdlib only; each check returns {"status", "detail", ...lists}.
from __future__ import annotations

import glob
import importlib.util
import json
import os
import re
import shutil
import sys

# Loaded by path (the tests) or as a script: either way its sibling module is found.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from checks_load import CAP, result, run

MODULE = re.compile(r"^declare module '([^']+)' \{")
EXPORT = re.compile(r"^  export (?:declare )?(?:interface|type|function|const|class|enum|namespace) ([A-Za-z_$][\w$]*)")
HEADER = re.compile(r"^// Written by Claude Code (\S+?)\.?$")
TSC_ERROR = re.compile(r"^\S.*\(\d+,\d+\): error ")
# The test paths of the repo's CI python leg; keep both lists the same.
PYTEST_PATHS = ("deck/hooks", "deck/worktree", "deck/skills/claude-audit/tests", "deck/skills/claude-changelog/tests",
                "deck/skills/prompt-audit/tests", "deck/economy", "deck/model-econ", "tools")


def bundled_types(version: str, tmp_root: str) -> str | None:
    # shortcut: undocumented unpack path, upgrade when Claude Code documents one
    found = sorted(glob.glob(os.path.join(glob.escape(tmp_root), "bundled-skills", glob.escape(version), "*",
                                          "plugin-authoring", "types", "claude-code.d.ts")))
    return found[0] if found else None


def find_types(version: str, repo: str, tmp_root: str) -> tuple[str | None, str]:
    """The installed version's types file and its source, or None and the skip reason."""
    bundled = bundled_types(version, tmp_root)
    if bundled:
        return bundled, "bundled"
    local = os.path.join(repo, "deck", ".claude-plugin", "types", "claude-code", "index.d.ts")
    try:
        with open(local, encoding="utf-8") as handle:
            first = handle.readline().strip()
    except OSError:
        return None, f"no types for {version}"
    hit = HEADER.match(first)
    if hit and hit.group(1) == version:
        return local, "repo"
    return None, f"repo types written by {hit.group(1) if hit else 'an unknown version'}"


def exports(text: str) -> dict[str, str]:
    """'<module>:<name>' -> its declaration text; a name declared twice in a module joins both texts."""
    out: dict[str, str] = {}
    module: str | None = None
    key: str | None = None
    lines: list[str] = []

    def close() -> None:
        if key is not None:
            out[key] = out[key] + "\n" + "\n".join(lines) if key in out else "\n".join(lines)

    for line in text.splitlines():
        if module is None:
            hit = MODULE.match(line)
            module = hit.group(1) if hit else None
            continue
        if line.startswith("}"):
            close()
            module, key, lines = None, None, []
            continue
        hit = EXPORT.match(line)
        if hit:
            close()
            key, lines = f"{module}:{hit.group(1)}", [line]
        elif key is not None:
            lines.append(line)
    close()
    return out


def read(path: str) -> str:
    with open(path, encoding="utf-8", errors="replace") as handle:
        return handle.read()


def types_check(new: str | None, reason: str, old: str | None, run_dir: str) -> dict:
    if new is None:
        return result("skip", reason)
    try:
        shutil.copyfile(new, os.path.join(run_dir, "claude-code.d.ts"))
        if old is None:
            return result("skip", f"types from {reason} copied; no older types to diff")
        now, before = exports(read(new)), exports(read(old))
    except OSError as err:
        return result("skip", f"types unreadable: {err}")
    added = sorted(set(now) - set(before))
    removed = sorted(set(before) - set(now))
    changed = sorted(key for key in set(now) & set(before) if now[key] != before[key])
    detail = f"types from {reason}: {len(added)} added, {len(removed)} removed, {len(changed)} changed"
    return result("pass", detail, added=added, removed=removed, changed=changed)


def tsc_check(types: str | None, repo: str, scratch: str, timeout_s: int = 300) -> dict:
    if types is None:
        return result("skip", "no types for tsc")
    tsc = shutil.which("tsc")
    if tsc is None:
        return result("skip", "no tsc on PATH")
    deck = os.path.join(os.path.abspath(repo), "deck")
    # The CI's typescript leg options; the types go under "files": an "include" skips dot folders.
    config = {
        "compilerOptions": {"target": "es2023", "lib": ["es2023"], "types": [], "module": "esnext",
                            "moduleResolution": "bundler", "strict": True, "noUncheckedIndexedAccess": True,
                            "noEmit": True, "skipLibCheck": True, "jsx": "react", "jsxFactory": "h",
                            "jsxFragmentFactory": "Fragment"},
        "files": [types],
        "include": [os.path.join(deck, "hooks"), os.path.join(deck, "types"), os.path.join(deck, "tests")],
    }
    path = os.path.join(scratch, "tsconfig.json")
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(config, handle, indent=2)
    code, out = run([tsc, "-p", path], timeout_s, cwd=repo)
    if code is None:
        return result("fail", f"timeout after {timeout_s} s")
    if code == 0:
        return result("pass", "tsc: 0 errors")
    errors = [line for line in out.splitlines() if TSC_ERROR.match(line)]
    if not errors:
        return result("fail", f"tsc exit {code}", output=out.splitlines()[-CAP:])
    return result("fail", f"tsc: {len(errors)} error(s)", errors=errors)


def pytest_check(repo: str, timeout_s: int = 600) -> dict:
    missing = [name for name in ("pytest", "yaml") if importlib.util.find_spec(name) is None]
    if missing:
        return result("skip", f"no {' or '.join(missing)} in {sys.executable}")
    paths = [one for one in PYTEST_PATHS if os.path.exists(os.path.join(repo, one))]
    if not paths:
        return result("skip", "no test path of the CI in the repo")
    code, out = run([sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider", *paths], timeout_s, cwd=repo)
    if code is None:
        return result("fail", f"timeout after {timeout_s} s")
    tail = out.strip().splitlines()[-1:] or [""]
    if code == 0:
        return result("pass", tail[0])
    failed = [line for line in out.splitlines() if line.startswith("FAILED ")]
    return result("fail", tail[0] or f"pytest exit {code}", failed=failed, output=[] if failed else out.splitlines()[-CAP:])
