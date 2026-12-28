#!/usr/bin/env python3
"""PostToolUse hook (Edit, Write): an edited JSON or YAML file must still parse.

A `.json` file is read with json.load; a `.yml`/`.yaml` one with yaml.compose_all (so a file
of several `---` documents passes, and an application's own tags, such as `!Ref`, do too), only
when PyYAML is installed, else it is skipped.
A YAML file over 1 MiB is skipped too: its parse can cost more than the hook may take.
A file that does not parse goes back to the agent: exit 2, the error on stderr. A
JSON-with-comments file (tsconfig*.json, jsconfig*.json, devcontainer.json, .devcontainer.json,
a .json under .vscode/) is skipped, known by its name; any other .json that fails and holds a
`//` or `/*` comment is parsed again as JSONC (comments and trailing commas dropped) and passes if it parses.

Fails open: a bad payload, another file type or a file that cannot be read exits 0 quietly.
Runs only while the deck panel's hooks switch is On (when-on.sh). Standard library only.
"""
# Version: 5
# Last Changed: 2026-12-24 UTC

import fnmatch
import json
import os
import re
import sys

# JSON-with-comments files, known by name: json.load would refuse their comments.
JSONC_NAMES = ("tsconfig*.json", "jsconfig*.json", "devcontainer.json", ".devcontainer.json")
# A JSON string (kept whole), else a comment; then a string, else a comma before a closing bracket.
JSONC_COMMENT = re.compile(r'("(?:[^"\\\n]|\\.)*")|//[^\n]*|/\*.*?\*/', re.DOTALL)
JSONC_COMMA = re.compile(r'("(?:[^"\\\n]|\\.)*")|,(?=\s*[}\]])')
YAML_MAX = 1 << 20  # bytes: a bigger YAML is never parsed (it burns CPU)


def jsonc(path: str) -> bool:
    """True for a JSON-with-comments file by its name, or any .json under a .vscode folder."""
    name = os.path.basename(path)
    return any(fnmatch.fnmatchcase(name, one) for one in JSONC_NAMES) or ".vscode" in path.split(os.sep)[:-1]


def jsonc_parses(text: str) -> bool:
    """True when `text` holds a comment outside its strings and parses as JSON once its comments
    and trailing commas are gone."""
    keep = lambda m: m.group(1) or ""
    bare = JSONC_COMMENT.sub(keep, text)
    if bare == text:
        return False
    try:
        json.loads(JSONC_COMMA.sub(keep, bare))
    except ValueError:
        return False
    return True


def problem(path: str):
    """The parse error of `path` as text, or None when it parses, is skipped or cannot be read."""
    if path.endswith(".json"):
        if jsonc(path):
            return None
        try:
            with open(path, encoding="utf-8") as fh:
                text = fh.read()
        except OSError:
            return None
        except ValueError as exc:  # a decode error
            return f"JSON syntax error in {path}: {exc}"
        try:
            json.loads(text)
        except ValueError as exc:
            # A commented .json the name list misses (a .babelrc.json) is JSONC: parse it as such.
            if jsonc_parses(text):
                return None
            return f"JSON syntax error in {path}: {exc}"
        return None
    if path.endswith((".yaml", ".yml")):
        try:
            if os.path.getsize(path) > YAML_MAX:
                return None
        except OSError:
            return None
        try:
            import yaml
        except ImportError:
            return None
        try:
            with open(path, encoding="utf-8") as fh:
                for _ in yaml.compose_all(fh, Loader=yaml.SafeLoader):  # syntax only: builds no value
                    pass
        except OSError:
            return None
        except Exception as exc:  # noqa: BLE001 - yaml.YAMLError or a decode error
            return f"YAML syntax error in {path}: {exc}"
    return None


def main() -> int:
    try:
        payload = json.load(sys.stdin)
        path = payload.get("tool_input", {}).get("file_path", "")
        text = problem(path) if isinstance(path, str) else None
    except Exception:  # noqa: BLE001 - fail open
        return 0
    if text is None:
        return 0
    sys.stderr.write(text)
    return 2


if __name__ == "__main__":
    sys.exit(main())
