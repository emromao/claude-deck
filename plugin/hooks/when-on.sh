#!/bin/sh
# Starts a deck python3 hook when its panel switch is On or a server is selected,
# and python3 is installed. Otherwise, ends quietly with exit 0.
# A run that started python3 ends with its exit code; health/hook-exits.jsonl
# gets each non-zero exit, the first 0 after it, and each run of SLOW_MS or more,
# with the run time in ms. syntax-check.py starts only
# for an edit of a .json, .yaml or .yml file (the only files it parses), so
# python3 is not started for every other Edit/Write.
# Usage: when-on.sh <name> <script.py> [<arg>...]
# Version: 10
# Last Changed: 2026-12-24 UTC
[ $# -ge 2 ] || exit 0
# The headless claude of start-scan.py's plugin count: no deck hook runs in it.
[ -z "${DECK_PLUGIN_COUNT:-}" ] || exit 0
command -v python3 >/dev/null 2>&1 || exit 0
deck=${CLAUDE_CONFIG_DIR:-${HOME:-}/.claude}/claude-deck
key="\"hooks\\.$1\"[[:space:]]*:[[:space:]]*"
case $(grep -oE -- "$key"'(true([[:space:],}]|$)|"[^"]+")' "$deck/config.json" 2>/dev/null) in
  '' | *'"built-in"'*) exit 0 ;;
esac
name=$1
script=$2
shift 2
SLOW_MS=1000
# Sets $ms to a clock in ms, empty when none answers: /proc/uptime (10 ms steps)
# starts no process; else date, in whole seconds where it has no %N.
clock_ms() {
  ms=
  if [ -r /proc/uptime ]; then
    read -r ms _ </proc/uptime
    ms=${ms%.*}${ms#*.}0
  else
    ms=$(date +%s%N 2>/dev/null)
    case $ms in
      *N) ms=${ms%N}000 ;;
      *) ms=${ms%??????} ;;
    esac
  fi
  # A leading 0 would be octal in $((...)), an error that ends the hook.
  case $ms in '' | 0* | *[!0-9]*) ms= ;; esac
}
# No exec: the shell stays to record the exit code. The hook's stdin (the
# event's JSON; syntaxCheck's read whole first), stdout and stderr pass through.
# shortcut: a timeout signal that reaches only this sh can leave python3 running
# as an orphan and records nothing; forward signals once a hook needs it.
# An install swaps the plugin dir: a script missing for that moment is a pass, not exit 2 (a deny).
# hooks.json tests for this file itself before sh runs it, for the same reason.
[ -f "${0%/*}/$script" ] || exit 0
clock_ms
start=$ms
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
clock_ms
took=
[ -z "$start" ] || [ -z "$ms" ] || took=$((ms - start))
slow=
# start-scan.py runs in the background: no turn waits for it.
[ "${took:-0}" -lt "$SLOW_MS" ] || [ "$script" = start-scan.py ] || slow=1
# The marker file holds a 1 while the hook's last logged exit is non-zero.
failed=$deck/health/hook-failed.$name
mark=
[ "$rc" -eq 0 ] || mark=1
if [ -n "$mark" ] || [ -n "$slow" ] || [ -s "$failed" ]; then
  # 2>/dev/null comes first, so a missing health folder or a full disk is quiet.
  printf '{"time":"%s","hook":"%s","exit":%d%s}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null)" "$name" "$rc" "${took:+,\"ms\":$took}" \
    2>/dev/null >>"$deck/health/hook-exits.jsonl" \
    && printf '%s' "$mark" 2>/dev/null >"$failed"
fi
exit "$rc"
