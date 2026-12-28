# Version: 2
# Last Changed: 2026-12-24 UTC
"""Make a changelog ledger, gate its evidence and report the findings."""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

VERSION = re.compile(r"^\d+(?:\.\d+)*$")
HEADING = re.compile(r"^## (\d+(?:\.\d+)*)(?: \(not installed yet\))?[^\S\n]*$", re.MULTILINE)


def version_arg(value: str) -> str:
    if not VERSION.match(value):
        raise argparse.ArgumentTypeError(f"not a dotted version: {value!r}")
    return value


def rows(text: str) -> list[dict]:
    parts = HEADING.split(text)
    out = []
    for version, body in zip(parts[1::2], parts[2::2]):
        bullets = []
        prose = []
        for line in body.splitlines():
            if line.startswith("- "):
                bullets.append([line[2:]])
            elif line.strip():
                (bullets[-1] if bullets else prose).append(line)
        for index, lines in enumerate(bullets or ([prose] if prose else []), 1):
            out.append({"id": f"{version}-{index:02}", "version": version, "text": "\n".join(lines)})
    return out


def targets(plugins_ts: str, installed_json: str | None, repo: str) -> tuple[dict[str, str], list[str]]:
    mods = re.search(r"\bexport\s+const\s+MODS\b[^=]*=\s*\[([^\]]*)\]", plugins_ts)
    if not mods:
        raise ValueError("no MODS in deck/hooks/plugins.ts")
    plugins = json.loads(installed_json).get("plugins", {}) if installed_json is not None else {}
    found = {"deck": os.path.abspath(os.path.join(repo, "deck"))}
    missing = []
    for entry in re.findall(r"\{([^{}]*)\}", mods[1]):
        fields = dict(re.findall(r"\b(key|label)\s*:\s*'([^']+)'", entry))
        installs = plugins.get(fields["key"])
        installs = [one for one in installs if isinstance(one, dict)] if isinstance(installs, list) else []
        # the user-scope install first, as installedPlugins in deck/hooks/plugins.ts
        best = next((one for one in installs if one.get("scope") == "user"), installs[0] if installs else {})
        path = best.get("installPath")
        if isinstance(path, str) and os.path.isdir(path):
            found[fields["label"]] = os.path.abspath(path)
        else:
            missing.append(fields["label"])
    return found, missing


def nonempty(value):
    return isinstance(value, str) and bool(value.strip())


def problems(value, root):
    if isinstance(value, list):
        kinds = [one.get("result") for one in value if isinstance(one, dict)]
        if len(value) != 2 or "breaks" not in kinds or "use" not in kinds:
            yield "list is not 1 breaks and 1 use"
        else:
            for one in value:
                yield from problems(one, root)
        return
    if value is None:
        yield "no result"
        return
    kind = value.get("result") if isinstance(value, dict) else value
    if not isinstance(value, dict) or kind not in ("none", "breaks", "use"):
        yield f"unknown result {kind}"
        return
    if kind == "none":
        searched = value.get("searched")
        if searched == [] and nonempty(value.get("reason")):
            return
        if not (isinstance(searched, list) and searched and all(
            isinstance(s, dict) and nonempty(s.get("term")) and type(s.get("hits")) is int for s in searched
        )):
            yield "none without a searched term or a reason"
        return

    where = value.get("where")
    if not isinstance(where, list) or not where:
        yield "where is empty"
    else:
        root = os.path.realpath(root)
        for item in where:
            if item == "new" and kind == "use":
                continue
            path = re.sub(r":\d+$", "", item) if isinstance(item, str) else ""
            if not nonempty(path) or "\0" in path or item == "new":  # "new:12" is line 12 of a file named new
                yield f"no such path {item}"
                continue
            real = os.path.realpath(os.path.join(root, path))
            if os.path.commonpath((root, real)) != root:
                yield f"path leaves the target {item}"
            elif not os.path.exists(real):
                yield f"no such path {item}"
    field = "impact" if kind == "breaks" else "how"
    if not nonempty(value.get(field)):
        yield f"missing {field}"
    if kind == "breaks":
        for field, allowed in (("action", ("remove", "change", "adapt")), ("when", ("before", "after"))):
            if field not in value:
                yield f"missing {field}"
            elif value[field] not in allowed:
                yield f"bad {field} {value[field]}"


def gate(ledger: dict) -> list[str]:
    failures = [] if "deck" in ledger["targets"] else ["ledger: no deck target"]
    for row in ledger["rows"]:
        for target, root in ledger["targets"].items():
            row_id = row.get("id")
            if not nonempty(row_id):
                failures.append(f"? {target}: missing id")
            results = row.get("targets")
            value = results.get(target) if isinstance(results, dict) else None
            failures.extend(f"{row_id} {target}: {reason}" for reason in problems(value, root))
    return failures


def findings(ledger: dict, checks: dict) -> dict:
    installed = ledger["installed"]
    to = max((row["version"] for row in ledger["rows"]), key=lambda v: tuple(map(int, v.split("."))),
             default=ledger["from"] or installed)
    affects, leverage, skipped = [], [], []
    statuses = {"checks": {"status": "fail", "detail": checks["error"]}} if "error" in checks else checks
    for name, check in statuses.items():
        if not isinstance(check, dict):
            continue
        if check.get("status") == "fail":
            affects.append({"version": installed, "item": f"{name}: {check['detail']}", "target": "deck",
                           "impact": "the check fails on the target", "action": "change", "when": "before"})
        elif check.get("status") == "skip":
            skipped.append(name)
    for row in ledger["rows"]:
        for target in ledger["targets"]:
            result = row["targets"][target]
            for one in result if isinstance(result, list) else [result]:
                if one["result"] == "none":
                    continue
                item = {"id": row["id"], "version": row["version"], "item": row["text"], "target": target, "where": one["where"]}
                if one["result"] == "breaks":
                    affects.append(dict(item, impact=one["impact"], action=one["action"], when=one["when"]))
                else:
                    leverage.append(dict(item, how=one["how"]))
    if any(item["when"] == "before" for item in affects):
        verdict = "change first"
    elif affects:
        verdict = f"update to {to}, then fix {len(affects)} items: they break until their fix ships"
    else:
        verdict = f"safe to update to {to}"
    if skipped:
        verdict += f" (did not run: {', '.join(skipped)})"
    if ledger["missing"]:
        verdict += f" (not installed, not read: {', '.join(ledger['missing'])})"
    return {"from": ledger["from"], "to": to, "installed": installed, "checks": checks, "missing": ledger["missing"],
            "verdict": verdict, "affects": affects, "leverage": leverage}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    subs = parser.add_subparsers(dest="command", required=True)
    make = subs.add_parser("make")
    check = subs.add_parser("gate")
    report = subs.add_parser("findings")
    for sub in (make, check, report):
        sub.add_argument("--run-dir", type=Path, required=True)
    make.add_argument("--repo", type=Path, required=True)
    make.add_argument("--plugins", type=Path, required=True)
    make.add_argument("--installed", type=version_arg, required=True)
    make.add_argument("--after", type=version_arg)
    report.add_argument("--checks", type=Path, required=True)
    args = parser.parse_args(argv)
    path = args.run_dir / "ledger.json"
    try:
        if args.command == "make":
            mods = (args.repo / "deck/hooks/plugins.ts").read_text(encoding="utf-8")
            try:
                plugins = args.plugins.read_text(encoding="utf-8")
            except FileNotFoundError:
                plugins = None
            dirs, missing = targets(mods, plugins, str(args.repo))
            entries = rows(sys.stdin.read())
            for row in entries:
                row["targets"] = dict.fromkeys(dirs)
            data = {"from": args.after, "installed": args.installed, "targets": dirs, "missing": missing, "rows": entries}
            message = f"{len(entries)} rows, targets: {', '.join(dirs)}"
        else:
            ledger = json.loads(path.read_text(encoding="utf-8"))
            failures = gate(ledger)
            if failures:
                print(*failures, sep="\n")
                return 1
            if args.command == "gate":
                print(f"gate: pass, {len(ledger['rows'])} rows")
                return 0
            data = findings(ledger, json.loads(args.checks.read_text(encoding="utf-8")))
            path = args.run_dir / "findings.json"
            message = data["verdict"]
        path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    except (ValueError, OSError, KeyError, TypeError, AttributeError) as error:
        print(f"ledger: {error}", file=sys.stderr)
        return 2
    print(message)
    return 0


if __name__ == "__main__":
    sys.exit(main())
