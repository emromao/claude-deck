# Version: 3
# Last Changed: 2026-11-12 UTC
# Lists the prompt-audit scope of one checkout: the project's CLAUDE.md / CLAUDE.local.md /
# AGENTS.md (root, ancestors, nested dirs) and the files they import, plus rules, skills, commands,
# agents and output styles under the project's .claude/ and the config dir, each with its sha256;
# the model from the user settings.json and the installed plugin versions. Settings files,
# .mcp.json and ~/.claude.json are never listed. Stdlib only; one JSON object on stdout.
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
from pathlib import Path

MEMORY_NAMES = ("CLAUDE.md", "CLAUDE.local.md", "AGENTS.md")
SKIP_DIRS = {".git", "node_modules", ".venv", "venv", "__pycache__", "dist", "build", "vendor"}
TREES = ("rules", "commands", "agents", "output-styles")  # every *.md below each
NEVER = re.compile(r"^(settings.*\.json|\.mcp\.json|\.claude\.json)$")


def slug(root: Path) -> str:
    return re.sub(r"[^A-Za-z0-9]", "-", str(root))


def _inside(path: str, base: str) -> bool:
    return path == base or path.startswith(base.rstrip(os.sep) + os.sep)


class _Scope:
    def __init__(self, root: Path, config: Path):
        # The user picked both dirs, so a symlink there (dotfiles ~/.claude) is resolved, never
        # skipped; the symlink skip applies only below them.
        self.root = os.path.realpath(root)
        self.config = os.path.realpath(config)
        self.real = (self.root, self.config)
        self.files: dict[str, str] = {}

    def key(self, path: str) -> str:
        # The more specific base wins when one dir holds the other.
        bases = [(self.root, ""), (self.config, "~config/")]
        bases.sort(key=lambda b: len(b[0]), reverse=True)
        for base, prefix in bases:
            if _inside(path, base) and path != base:
                return prefix + os.path.relpath(path, base).replace(os.sep, "/")
        return path

    def add(self, path: str, ancestor: bool = False) -> bool:
        # True when the file is (now or already) listed; imports then read it.
        path = os.path.abspath(path)
        if NEVER.match(os.path.basename(path)):
            return False
        key = self.key(path)
        if key in self.files:
            return True
        # Real path inside root or config, so no symlink (file or parent dir) leads out of
        # them; an ancestor memory file of the root is the one exception.
        target = os.path.realpath(path)
        if not ancestor and not any(_inside(target, b) for b in self.real):
            return False
        if not os.path.isfile(target):
            return False
        try:
            with open(target, "rb") as f:
                self.files[key] = hashlib.sha256(f.read()).hexdigest()
        except OSError:
            return False
        return True

    def add_with_imports(self, path: str, seen: set[str], ancestor: bool = False) -> None:
        path = os.path.abspath(path)
        if path in seen or not self.add(path, ancestor):
            return
        seen.add(path)
        try:
            with open(path, encoding="utf-8", errors="replace") as f:
                lines = f.read().splitlines()
        except OSError:
            return
        for line in lines:
            if not line.startswith("@") or len(line.strip()) < 2:
                continue
            ref = os.path.expanduser(line[1:].split()[0])
            self.add_with_imports(os.path.join(os.path.dirname(path), ref), seen)

    def ancestor_files(self) -> list[str]:
        return [str(anc / n) for anc in Path(self.root).parents for n in MEMORY_NAMES
                if (anc / n).exists()]

    def memory_files(self) -> list[str]:
        found = []
        for dirpath, dirnames, filenames in os.walk(self.root, followlinks=False):
            dirnames[:] = sorted(
                d for d in dirnames
                if d not in SKIP_DIRS and (d == ".claude" or not d.startswith("."))
                and not (d == "worktrees" and os.path.basename(dirpath) == ".claude")
            )
            found += [os.path.join(dirpath, n) for n in MEMORY_NAMES if n in filenames]
        return found

    def config_side(self, base: str) -> None:
        # os.walk and os.scandir still enter a top dir that is itself a symlink: skip it.
        if os.path.islink(base):
            return
        for tree in TREES:
            if os.path.islink(os.path.join(base, tree)):
                continue
            for dirpath, dirnames, filenames in os.walk(os.path.join(base, tree), followlinks=False):
                for n in filenames:
                    if n.endswith(".md"):
                        self.add(os.path.join(dirpath, n))
        skills = os.path.join(base, "skills")
        if os.path.islink(skills):
            return
        try:
            entries = sorted(os.scandir(skills), key=lambda e: e.name)
        except OSError:
            entries = []
        for e in entries:
            if e.is_dir(follow_symlinks=False):
                self.add(os.path.join(e.path, "SKILL.md"))


def _model(config: Path) -> str | None:
    try:
        with open(config / "settings.json", encoding="utf-8") as f:
            model = json.load(f).get("model")
    except (OSError, ValueError, AttributeError):
        return None
    return model if isinstance(model, str) else None


def _plugins(config: Path) -> dict[str, str]:
    try:
        with open(config / "plugins" / "installed_plugins.json", encoding="utf-8") as f:
            plugins = json.load(f)["plugins"]
        out = {}
        for name, entries in plugins.items():
            version = entries[0]["version"]
            if isinstance(version, str):
                out[str(name)] = version
        return out
    except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError):
        return {}


def snapshot(root: Path, config: Path) -> dict:
    s = _Scope(root, config)
    seen: set[str] = set()
    for path in s.ancestor_files():
        s.add_with_imports(path, seen, ancestor=True)
    for path in s.memory_files():
        s.add_with_imports(path, seen)
    s.add_with_imports(os.path.join(s.config, "CLAUDE.md"), seen)
    s.config_side(os.path.join(s.root, ".claude"))
    s.config_side(s.config)
    return {"model": _model(Path(config)), "files": dict(sorted(s.files.items())),
            "plugins": dict(sorted(_plugins(Path(config)).items()))}


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--root", required=True)
    ap.add_argument("--config", required=True)
    args = ap.parse_args(argv)
    for name in ("root", "config"):
        if not os.path.isdir(getattr(args, name)):
            print(f"scope.py: --{name} is not a directory: {getattr(args, name)}", file=sys.stderr)
            return 2
    print(json.dumps(snapshot(Path(args.root), Path(args.config)), sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
