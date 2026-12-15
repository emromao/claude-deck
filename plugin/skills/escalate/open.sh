#!/usr/bin/env bash
# Version: 2
# Last Changed: 2026-12-01 UTC
set -euo pipefail

function new_uuid() {
  if [[ -r /proc/sys/kernel/random/uuid ]]; then
    cat /proc/sys/kernel/random/uuid
  else
    python3 -c 'import uuid; print(uuid.uuid4())'
  fi
}

function write_pin() (
  local dir="${XDG_CACHE_HOME:-$HOME/.cache}/claude-deck/pin" tmp
  mkdir -p -- "$dir"
  tmp=$(mktemp "$dir/.pin.XXXXXX")
  trap 'rm -f -- "${tmp:?}"' EXIT
  python3 -c 'import json, sys; print(json.dumps(dict(model=sys.argv[1], effort=sys.argv[2])))' \
    "$model" "$effort" >"$tmp"
  mv -- "$tmp" "$dir/$session.json"
)

function label() {
  local get=(hc get "$1" --json)
  # shortcut: unbounded without timeout, add a portable watchdog if needed.
  if command -v timeout >/dev/null; then
    get=(timeout 2 "${get[@]}")
  fi
  "${get[@]}" | python3 -c '
import json, sys
value = json.load(sys.stdin)["labels"][sys.argv[1]]
if not isinstance(value, str):
    sys.exit(1)
print(value)
' "$2"
}

function open_herdr() {
  [[ -n ${HC_TERMINAL_ID:-} ]] && command -v hc >/dev/null || return 1
  local space tab limit=${ESCALATE_SEEN_S:-10} start
  space=$(label "$HC_TERMINAL_ID" herdr.space 2>/dev/null) && [[ -n $space ]] || return 1
  [[ $limit =~ ^[0-9]+$ ]] || return 1
  tab=$(new_uuid) || return 1
  hc run --bg --keep --no-parent --name "$name" --cwd "$cwd" \
    --label "herdr.space=$space" --label "herdr.tab=tb${tab//-/}" -- "${cmd[@]}" || return 1
  started=1

  start=$SECONDS
  # The window writes `where` once it shows the terminal; a live tab got `where` and no herdr.seen.
  until label "$name" where >/dev/null 2>&1; do
    if ((SECONDS - start >= 10#$limit)); then
      hc kill "$name" || true
      hc rm "$name" || true
      return 1
    fi
    sleep 1
  done
}

function log_session() {
  local dir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/claude-deck/escalate" ts
  mkdir -p -- "$dir" && ts=$(date +%s) \
    && printf '{"ts": %s, "session": "%s"}\n' "$ts" "$session" >>"$dir/sessions.jsonl"
}

if (($# != 4)); then
  printf 'Usage: open.sh <brief file> <model> <effort> <cwd>\n' >&2
  exit 2
fi

brief=$1 model=$2 effort=$3 cwd=$4
started=0

# A new session id, its terminal name, its command and its pin file.
function prepare() {
  session=$(new_uuid)
  name=esc-${session:0:8}
  cmd=(claude --session-id "$session" --model "$model" --effort "$effort" "Read the brief at $brief and follow it.")
  if [[ ${CLAUDE_CONFIG_DIR+x} || ${XDG_CACHE_HOME+x} ]]; then
    env_args=(env)
    if [[ ${CLAUDE_CONFIG_DIR+x} ]]; then
      env_args+=("CLAUDE_CONFIG_DIR=$CLAUDE_CONFIG_DIR")
    fi
    if [[ ${XDG_CACHE_HOME+x} ]]; then
      env_args+=("XDG_CACHE_HOME=$XDG_CACHE_HOME")
    fi
    cmd=("${env_args[@]}" "${cmd[@]}")
  fi
  # The start hook uses a saved pin in preference to the command-line model.
  write_pin
}

prepare
if open_herdr >&2; then
  printf 'opened %s %s\n' "$name" "$session"
else
  # A killed herdr terminal can have started claude on this id already: the paste line takes a new one.
  if ((started)); then
    prepare
  fi
  printf 'paste: cd %q &&' "$cwd"
  printf ' %q' "${cmd[@]}"
  printf '\n'
fi
log_session || true
