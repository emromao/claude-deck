# Version: 2
# Last Changed: 2026-11-10 UTC
# Cuts the Claude Code CHANGELOG.md text on stdin to the version sections the changelog check
# reads: the ones newer than --after (no --after: the newest 5), newest first, each heading above
# --installed marked "(not installed yet)". Stdlib only; it reads stdin and writes stdout.
from __future__ import annotations

import argparse
import re
import sys

FIRST_RUN = 5
HEADING = re.compile(r"^## (\d+(?:\.\d+)*)\s*$")
VERSION = re.compile(r"^\d+(?:\.\d+)*$")


def parse(version: str) -> tuple[int, ...]:
    # Numeric per dotted part: 2.1.99 < 2.1.100.
    return tuple(int(part) for part in version.split("."))


def sections(text: str) -> list[tuple[str, list[str]]]:
    """Each version heading's version and its lines (the heading first), in file order."""
    out: list[tuple[str, list[str]]] = []
    for line in text.splitlines():
        hit = HEADING.match(line)
        if hit:
            out.append((hit.group(1), [line]))
        elif out:
            out[-1][1].append(line)
    return out


def sliced(text: str, after: str | None, installed: str | None) -> str:
    """The kept sections' text, newest first; '' when none is newer than `after`."""
    found = sorted(sections(text), key=lambda one: parse(one[0]), reverse=True)
    kept = found[:FIRST_RUN] if after is None else [one for one in found if parse(one[0]) > parse(after)]
    lines: list[str] = []
    for version, body in kept:
        mark = " (not installed yet)" if installed is not None and parse(version) > parse(installed) else ""
        lines.append(f"## {version}{mark}")
        lines.extend(body[1:])
    return "\n".join(lines) + "\n" if lines else ""


def version_arg(value: str) -> str:
    if not VERSION.match(value):
        raise argparse.ArgumentTypeError(f"not a dotted version: {value!r}")
    return value


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--after", type=version_arg, help="the last discussed version (none: the newest 5)")
    parser.add_argument("--installed", type=version_arg, help="the installed version")
    args = parser.parse_args(argv)
    text = sys.stdin.read()
    # No heading at all is a failed fetch or a changed format: fail, never report "nothing new".
    if not sections(text):
        print("slice: no version heading (## X.Y.Z) in stdin", file=sys.stderr)
        return 1
    sys.stdout.write(sliced(text, args.after, args.installed))
    return 0


if __name__ == "__main__":
    sys.exit(main())
