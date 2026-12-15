#!/bin/sh
# Starts a deck python3 hook when its panel switch is On or a server is selected,
# and python3 is installed. Otherwise, ends quietly with exit 0.
# A run that started python3 appends its exit code to health/hook-exits.jsonl
# and ends with that code. syntax-check.py starts only for an edit of a .json,
# .yaml or .yml file (the only files it parses), so python3 is not started for
# every other Edit/Write.
# Usage: when-on.sh <name> <script.py> [<arg>...]
# Version: 8
# Last Changed: 2026-11-28 UTC
[ $# -ge 2 ] || exit 0
# The headless claude of start-scan.py's plugin count: no deck hook runs in it.
[ -z "${DECK_PLUGIN_COUNT:-}" ] || exit 0
command -v python3 >/dev/null 2>&1 || exit 0
deck=${CLAUDE_CONFIG_DIR:-${HOME:-}/.claude}/claude-deck
key="\"hooks\\.$1\"[[:space:]]*:[[:space:]]*"
grep -qE -- "$key"'(true([[:space:],}]|$)|"[^"])' "$deck/config.json" 2>/dev/null || exit 0
if grep -qE -- "$key"'"built-in"' "$deck/config.json" 2>/dev/null; then
  exit 0
fi
name=$1
script=$2
shift 2
# No exec: the shell stays to record the exit code. The hook's stdin (the
# event's JSON; syntaxCheck's read whole first), stdout and stderr pass through.
# shortcut: a timeout signal that reaches only this sh can leave python3 running
# as an orphan and records nothing; forward signals once a hook needs it.
# An install swaps the plugin dir: a script missing for that moment is a pass, not exit 2 (a deny).
# hooks.json tests for this file itself before sh runs it, for the same reason.
[ -f "${0%/*}/$script" ] || exit 0
if [ "$name" = syntaxCheck ]; then
  # A quote inside a JSON value is \", so '.json"' is a string that ends in .json.
  payload=$(cat)
  case $payload in
    *'.json"'* | *'.yaml"'* | *'.yml"'*) ;;
    *) exit 0 ;;
  esac
  printf '%s\n' "$payload" | python3 "${0%/*}/$script" "$@"
else
  python3 "${0%/*}/$script" "$@"
fi
rc=$?
# 2>/dev/null comes first, so a missing health folder or a full disk is quiet.
printf '{"time":"%s","hook":"%s","exit":%d}\n' \
  "$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null)" "$name" "$rc" \
  2>/dev/null >>"$deck/health/hook-exits.jsonl"
exit "$rc"
