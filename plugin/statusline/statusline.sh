#!/usr/bin/env bash
# Draws deck's status line under the prompt from the status line JSON on stdin,
# the layout file, the session's facts file, the CPU and token samples and the
# spend file; it keeps the session's cache state for deck's cold guard.
# Version: 18
# Last Changed: 2026-12-15 UTC
# No set -e: a failed git or an unreadable file must not end the line. The
# script always exits 0 and writes nothing to stderr.
# Bash 3.2 syntax only above this guard: stock macOS bash stops here. 4.3 for
# local -n (words), 4.2 for printf %()T.
if ((BASH_VERSINFO[0] < 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] < 3))); then
  echo "deck status line needs bash 4.3+ (found $BASH_VERSION)"
  exit 0
fi
shopt -s extglob
# ${#s} counts characters: the visible width. C.UTF-8 first, else en_US.UTF-8
# (macOS has no C.UTF-8); the braces send bash's setlocale warning to null.
{ LC_ALL=C.UTF-8; } 2>/dev/null
CH='◆'
((${#CH} == 1)) || { LC_ALL=en_US.UTF-8; } 2>/dev/null
unset CH

RST=$'\e[0m' BOLD=$'\e[1m' DIM=$'\e[90m' RED=$'\e[31m' GRN=$'\e[32m'
YEL=$'\e[33m' MAG=$'\e[35m' CYN=$'\e[36m' WHT=$'\e[37m'
SGR=$'\e''\[*([0-9;])m' # one ANSI color code, as a pattern

# JSON pieces for field(): the members of one object (a nested object is
# skipped whole), a string (escapes kept), a number, a boolean.
MEMBERS='([^{}]|\{[^{}]*\})*'
STR='"(([^"\\]|\\.)*)"'
NUM='([0-9]+(\.[0-9]+)?)[[:space:]]*[,}]'
BOOL='(true|false)'

declare -A WIDTH=([model]=11 [mode]=13 [effort]=10 [thinking]=12 [ctx]=8
  [cost]=8 [cache]=10 [cacheTtl]=8 [usage5h]=8
  [usage7d]=8 [up]=7 [down]=7 [delta]=13 [version]=9 [cpu]=8 [ram]=8
  [spendDay]=13 [spendMtd]=12 [tokDay]=14 [tokMtd]=12)
# the word that carries each item's leader key
declare -A WORD=([model]=model [mode]=mode [effort]=eff)
declare -A GROUP=([cache]=c [cacheTtl]=c [up]=t
  [down]=t [delta]=t [usage5h]=u [usage7d]=u [session]=s [branch]=s [cpu]=r
  [ram]=r [spendDay]=p [spendMtd]=p [tokDay]=k [tokMtd]=k)
declare -A ITEM=() VIS=() DROPPED=() HINT=()
LEFT_KEYS=(session branch)
RIGHT_KEYS=(model mode effort thinking ctx cost cache usage5h usage7d
  up down delta)
DROP_KEYS=(cache usage5h usage7d cost)
DIV='|' WARN=50 ALERT=80 CACHE_WARN=10
INPUT='' SID='' CTX='' USED='' COST='' NOW=0 PROC='' STATUS=''
F_MODE='' F_ULTRA='' F_NAME='' F_KEEP='' F_PMODEL='' F_PEFFORT='' KEEP5=0 KEEP1=0
V='' N='' C='' PC='' TOK='' CT=0 CI=0 SIDE='' SIDE_W=0
SHOWN=() LINES=()

# field OBJECT KEY VALUE_RE: the first group of VALUE_RE after "KEY": inside
# the object "OBJECT" (or anywhere, for a top-level KEY, when OBJECT is
# empty) into V; empty when absent.
function field() {
  local re="\"$2\":[[:space:]]*$3" i=1
  if [[ -n $1 ]]; then
    re="\"$1\":[[:space:]]*\{$MEMBERS$re"
    i=2
  fi
  V=''
  [[ $INPUT =~ $re ]] && V=${BASH_REMATCH[i]}
}

# shortcut: \uXXXX and control escapes stay as written; upgrade when a path needs them.
function decode_path() {
  local raw=$V i ch
  V=''
  for ((i = 0; i < ${#raw}; i++)); do
    ch=${raw:i:1}
    if [[ $ch == '\' ]]; then
      case ${raw:i+1:1} in
        '\' | '"' | '/')
          ((i++))
          ch=${raw:i:1}
          ;;
      esac
    fi
    V+=$ch
  done
}

# N = $1 when it is digits only, else empty. Only such values enter $(( )):
# bash evaluates arithmetic text, so anything else could run code.
function nat() {
  N=''
  [[ $1 =~ ^[0-9]{1,18}$ ]] && N=$((10#$1))
}

# C = $1 without control characters (no terminal codes from the input).
function clean() {
  C=${1//[[:cntrl:]]/}
}

# LINES = the lines of the file $1; empty when it cannot be read.
function read_lines() {
  LINES=()
  [[ -f $1 && -r $1 ]] || return 0
  { mapfile -t LINES <"$1"; } 2>/dev/null
}

# Writes the line $2 to the file $1 through a temp file and mv; quiet.
function save() {
  [[ ${DECK_PREVIEW-} == 1 ]] && return 0
  { printf '%s\n' "$2" >"$1.$$" && mv -f -- "$1.$$" "$1"; } 2>/dev/null
}

# put KEY TEXT: TEXT (with color codes) as the item KEY, VIS = its width. The
# item's word, with its leader key underlined, leads it and so is dropped with it.
function put() {
  local t=$2 plain w k
  if [[ -n ${HINT[$1]-} ]]; then
    w=${WORD[$1]} k=${HINT[$1]}
    t="${w%%"$k"*}"$'\e[1;4m'"$k${RST}${w#*"$k"} $t"
  fi
  plain=${t//$SGR/}
  ITEM[$1]=$t
  VIS[$1]=${#plain}
}

# PC = the color of the percent $1.
function pct_color() {
  if (($1 < WARN)); then
    PC=$DIM
  elif (($1 < ALERT)); then
    PC=$YEL
  else
    PC=$RED
  fi
}

# pct_put KEY PREFIX PERCENT [SUFFIX]: the item PREFIX + PERCENT% + SUFFIX in
# its color.
function pct_put() {
  pct_color "$3"
  put "$1" "${PC}$2$3%${4-}${RST}"
}

# pct_item KEY OBJECT PREFIX [SUFFIX]: the item from OBJECT's used_percentage;
# N = its integer part, empty when absent.
function pct_item() {
  field "$2" used_percentage "$NUM"
  nat "${V%%.*}"
  [[ -n $N ]] && pct_put "$1" "$3" "$N" "${4-}"
}

# DUR = the seconds $1 as Ns (under 60), Nm (whole minutes, rounded up, under
# 1 h) or Nh (whole hours).
function dur() {
  if (($1 < 60)); then
    DUR="${1}s"
  elif (($1 < 3600)); then
    DUR="$((($1 + 59) / 60))m"
  else
    DUR="$(($1 / 3600))h"
  fi
}

# TOK = the token count $1 as 999, 73.4k or 1.3M.
function tok() {
  local t
  t=$((($1 + 50) / 100))
  if (($1 < 1000)); then
    TOK=$1
  elif ((t < 10000)); then
    TOK="$((t / 10)).$((t % 10))k"
  else
    t=$((($1 + 50000) / 100000))
    TOK="$((t / 10)).$((t % 10))M"
  fi
}

# KM = the count $1 as 999, 1.2k, 15k, 1.2M or 98M: one decimal under 10 of
# the unit, as the CPU and RAM card's spend line.
function km() {
  local u=1000 s=k
  if (($1 < 1000)); then
    KM=$1
    return 0
  fi
  (($1 >= 1000000)) && u=1000000 s=M
  if (($1 < 10 * u)); then
    KM="$(($1 / u)).$(($1 * 10 / u % 10))$s"
  else
    KM="$(($1 / u))$s"
  fi
}

# Whether the item $1 is on either side of the layout.
function shown() {
  [[ " ${LEFT_KEYS[*]} ${RIGHT_KEYS[*]} " == *" $1 "* ]]
}

# words NAME TEXT: the words of TEXT shaped like an item key into array NAME.
function words() {
  local -n arr=$1
  local -a all=()
  local w
  read -r -a all <<<"$2"
  arr=()
  for w in "${all[@]}"; do
    [[ $w =~ ^[A-Za-z0-9]+$ ]] && arr+=("$w")
  done
}

# Reads the layout file's keys over the defaults; never sources it. The file
# sits in the claude dir: $CLAUDE_CONFIG_DIR, else ~/.claude.
function read_layout() {
  local line val k
  read_lines "${CLAUDE_CONFIG_DIR:-${HOME-}/.claude}/claude-deck/statusline.env"
  for line in "${LINES[@]}"; do
    [[ $line == *=* ]] || continue
    val=${line#*=}
    case ${line%%=*} in
      left) words LEFT_KEYS "$val" ;;
      right) words RIGHT_KEYS "$val" ;;
      drop) words DROP_KEYS "$val" ;;
      divider) clean "$val" && DIV=$C ;;
      warnPct) nat "$val" && WARN=$N ;;
      alertPct) nat "$val" && ALERT=$N ;;
      cacheWarnMin) nat "$val" && CACHE_WARN=$N ;;
      keepMid5m) nat "$val" && KEEP5=$N ;;
      keepMid1h) nat "$val" && KEEP1=$N ;;
      # the leader keys of the model, mode and effort items, in that order
      leader)
        if [[ $val =~ ^([a-z0-9]),([a-z0-9]),([a-z0-9])$ ]]; then
          HINT=([model]=${BASH_REMATCH[1]} [mode]=${BASH_REMATCH[2]}
            [effort]=${BASH_REMATCH[3]})
          for k in model mode effort; do
            # a key its word lacks gets no hint
            [[ ${WORD[$k]} == *"${HINT[$k]}"* ]] || unset "HINT[$k]"
          done
          # each word adds its length and a space; effort's `eff ` is new only on ultracode (13 columns)
          [[ -n ${HINT[model]-} ]] && WIDTH[model]=$((WIDTH[model] + 6))
          [[ -n ${HINT[mode]-} ]] && WIDTH[mode]=$((WIDTH[mode] + 5))
          [[ -n ${HINT[effort]-} ]] && WIDTH[effort]=$((WIDTH[effort] + 3))
        fi
        ;;
    esac
  done
}

# Reads this session's facts file: mode, ultracode, name, keepalive, the pin's model and effort.
function read_facts() {
  local line
  [[ -n $SID ]] || return 0
  read_lines "$STATUS/$SID.env"
  for line in "${LINES[@]}"; do
    case $line in
      mode=*) F_MODE=${line#mode=} ;;
      ultracode=*) F_ULTRA=${line#ultracode=} ;;
      name=*) clean "${line#name=}" && F_NAME=$C ;;
      keepalive=*) nat "${line#keepalive=}" && F_KEEP=$N ;;
      pin_model=*) clean "${line#pin_model=}" && F_PMODEL=$C ;;
      pin_effort=*) clean "${line#pin_effort=}" && F_PEFFORT=$C ;;
    esac
  done
}

# The session (user@host:workspace) and branch items.
function where_items() {
  local cur dir ws user=${USER:-} host=${HOSTNAME%%.*}
  field workspace current_dir "$STR"
  [[ $V == *'\'* ]] && decode_path
  cur=$V
  field workspace project_dir "$STR"
  [[ $V == *'\'* ]] && decode_path
  dir=${V:-$cur}
  if [[ -z $dir ]]; then
    field '' cwd "$STR"
    [[ $V == *'\'* ]] && decode_path
    dir=$V
  fi
  if [[ -n $dir ]]; then
    ws=${dir%/}
    ws=${ws##*/}
    clean "${ws:-/}"
    ws=$C
    # no fork per redraw: the env vars first, the commands only when empty
    [[ -n $user ]] || user=$(id -un 2>/dev/null)
    [[ -n $host ]] || {
      host=$(hostname 2>/dev/null)
      host=${host%%.*}
    }
    clean "$user@$host"
    put session "${GRN}$C${RST}:${YEL}$ws${RST}"
  fi
  shown branch && [[ -n $cur ]] || return 0
  clean "$(git -C "$cur" symbolic-ref --short HEAD 2>/dev/null \
    || git -C "$cur" rev-parse --short HEAD 2>/dev/null)"
  [[ -n $C ]] && put branch "${CYN}($C)${RST}"
}

# The model, mode, effort and thinking items.
function model_items() {
  local t c
  field model display_name "$STR"
  clean "$V"
  # the pin's model, set only while Claude Code's own differs from it
  [[ -n $F_PMODEL ]] && C=${F_PMODEL#claude-}
  if [[ -n $C ]]; then
    t="${BOLD}${WHT}${C/" (1M context)"/}${RST}"
    [[ $C == *1M* ]] && t+="${DIM} 1M${RST}"
    put model "$t"
  fi
  case $F_MODE in
    bypassPermissions) put mode "${RED}${BOLD}◆ bypass${RST}" ;;
    acceptEdits | auto) put mode "${YEL}▸ auto-accept${RST}" ;;
    plan) put mode "${CYN}◇ plan${RST}" ;;
    default) put mode "${DIM}○ normal${RST}" ;;
    dontAsk) put mode "${YEL}▸ dont-ask${RST}" ;;
  esac
  if [[ $F_ULTRA == 1 ]]; then
    put effort "${MAG}${BOLD}ultracode${RST}"
  else
    field effort level "$STR"
    clean "$V"
    [[ -n $F_PEFFORT ]] && C=$F_PEFFORT
    case $C in
      low) c=$DIM ;;
      medium) c=$CYN ;;
      high) c=$GRN ;;
      xhigh) c=$YEL ;;
      max) c=$MAG ;;
      *) c=$WHT ;;
    esac
    # with a hint, put writes the eff word
    if [[ -n ${HINT[effort]-} ]]; then
      [[ -n $C ]] && put effort "${c}$C${RST}"
    else
      [[ -n $C ]] && put effort "${DIM}eff ${RST}${c}$C${RST}"
    fi
  fi
  field thinking enabled "$BOOL"
  case $V in
    true) put thinking "${GRN}thinking on${RST}" ;;
    false) put thinking "${DIM}thinking off${RST}" ;;
  esac
}

# Read the common cache facts, correcting the requested TTL for a GPT model.
function cache_facts() {
  local seconds
  field prompt_cache warm "$BOOL"
  CACHE_WARM=$V
  field prompt_cache expires_at "$NUM"
  nat "${V%%.*}"
  CACHE_EXP=$N
  field prompt_cache ttl "$STR"
  CACHE_TTL=$V
  field model id "$STR"
  [[ $V =~ ^(gw/)?gpt- && -n $CACHE_EXP ]] || return 0
  case $CACHE_TTL in
    5m) seconds=300 ;;
    1h) seconds=3600 ;;
    *) return 0 ;;
  esac
  CACHE_TTL=30m
  CACHE_EXP=$((CACHE_EXP - seconds + 1800))
  [[ $CACHE_WARM == true ]] && ((CACHE_EXP > NOW)) || CACHE_WARM=false
}

# The cache and cacheTtl items.
function cache_items() {
  local exp=$CACHE_EXP left c DUR t
  if [[ $CACHE_WARM == true && -n $exp ]] && ((exp > NOW)); then
    # The keepalive holds the cache past this expiry: colour and countdown use its warm-until.
    [[ -n $F_KEEP ]] && ((F_KEEP > exp)) && exp=$F_KEEP
    left=$((exp - NOW))
    c=$DIM
    ((left <= CACHE_WARN * 60)) && c=$YEL
    dur "$left"
    put cache "${c}cache $DUR${RST}"
  else
    left=-1
    [[ -n $exp ]] && left=$((NOW - exp))
    if ((left >= 0)); then
      dur "$left"
      put cache "${RED}cold(-$DUR)${RST}"
    else
      put cache "${RED}cold${RST}"
    fi
  fi
  field prompt_cache caching_observed "$BOOL"
  if [[ $V == false ]]; then
    put cacheTtl "${DIM}[none]${RST}"
  else
    clean "$CACHE_TTL"
    t=''
    case $C in
      5m) ((KEEP5 > 0)) && t="[5m]${KEEP5}m" || t='[5m]' ;;
      1h) ((KEEP1 > 0)) && t="[1h]+${KEEP1}" || t='[1h]' ;;
      *) [[ -n $C ]] && t="[$C]" ;;
    esac
    [[ -n $t ]] && put cacheTtl "${DIM}$t${RST}"
  fi
}

# Writes this session's cache state for deck's cold guard (hooks/cache-guard.ts)
# to <claude dir>/claude-deck/cache/$SID.json (the dir: $CLAUDE_CONFIG_DIR, else
# ~/.claude): the time, the prompt_cache fields present and the context tokens. A session's first write sweeps the folder's
# files and the $STATUS facts and token samples older than 7 days. The preview writes none.
function cache_state() {
  local dir=${CLAUDE_CONFIG_DIR:-${HOME-}/.claude}/claude-deck/cache file json k sum=0
  [[ -n $SID && -n ${HOME-} && ${DECK_PREVIEW-} != 1 ]] || return 0
  file=$dir/$SID.json
  if [[ ! -e $file ]]; then
    { mkdir -p -- "$dir" \
      && find "$dir" -maxdepth 1 -type f -name '*.json' -mmin +10080 -delete \
      && find "$STATUS" -maxdepth 1 -type f \( -name '*.env' -o -name '*.tok' \) \
        -mmin +10080 -delete; } 2>/dev/null
  fi
  json="{\"time\":$NOW"
  [[ -n $CACHE_WARM ]] && json+=",\"warm\":$CACHE_WARM"
  field prompt_cache caching_observed "$BOOL"
  [[ -n $V ]] && json+=",\"caching_observed\":$V"
  [[ -n $CACHE_EXP ]] && json+=",\"expires_at\":$CACHE_EXP"
  [[ -n $CACHE_TTL ]] && json+=",\"ttl\":\"$CACHE_TTL\""
  for k in input_tokens cache_creation_input_tokens cache_read_input_tokens; do
    field current_usage "$k" "$NUM"
    nat "${V%%.*}"
    sum=$((sum + ${N:-0}))
  done
  save "$file" "$json,\"tokens\":$sum}"
}

# The token growth since this session's sample into DIN and DOUT (the kept
# growth while the totals are unchanged); updates the sample.
function token_growth() {
  local in=$1 out=$2 file=$STATUS/$SID.tok p
  local -a s=()
  read_lines "$file"
  read -r -a s <<<"${LINES[0]-}"
  nat "${s[0]-}" && p=$N
  nat "${s[1]-}"
  if [[ -n $p && -n $N ]] && ((in == p && out == N)); then
    nat "${s[2]-}" && DIN=${N:-0}
    nat "${s[3]-}" && DOUT=${N:-0}
    return 0
  fi
  if [[ -n $p && -n $N ]]; then
    DIN=$((in > p ? in - p : 0))
    DOUT=$((out > N ? out - N : 0))
  fi
  save "$file" "$in $out $DIN $DOUT"
}

# The up, down and delta items.
function token_items() {
  local in out t='' DIN=0 DOUT=0
  field context_window total_input_tokens "$NUM"
  nat "${V%%.*}"
  in=$N
  field context_window total_output_tokens "$NUM"
  nat "${V%%.*}"
  out=$N
  if [[ -n $in ]]; then
    tok "$in"
    printf -v t '%6s' "$TOK"
    put up "${GRN}↑$t${RST}"
  fi
  if [[ -n $out ]]; then
    tok "$out"
    printf -v t '%6s' "$TOK"
    put down "${CYN}↓$t${RST}"
  fi
  [[ -n $in && -n $out ]] || return 0
  # The preview reads no sample: its totals are not this session's.
  if [[ -n $SID && ${DECK_PREVIEW-} != 1 ]] && shown delta; then
    token_growth "$in" "$out"
  fi
  t=''
  if ((DIN > 0 || DOUT > 0)); then
    tok "$DIN"
    t="(+$TOK/"
    tok "$DOUT"
    t+="$TOK)"
  fi
  printf -v t '%-13s' "$t"
  put delta "${DIM}$t${RST}"
}

# cpu_times LINE: CT = the total and CI = the idle time of a /proc/stat cpu
# line; fails when it is not one with eight number fields.
function cpu_times() {
  local -a v=() n=()
  local i
  read -r -a v <<<"$1"
  [[ ${v[0]-} == cpu ]] || return 1
  CT=0
  for i in 1 2 3 4 5 6 7 8; do
    nat "${v[i]-}"
    [[ -n $N ]] || return 1
    n[i]=$N
    CT=$((CT + N))
  done
  CI=$((n[4] + n[5]))
}

# The cpu (busy share since the last run's sample) and ram items.
function load_items() {
  local line='' t i busy total='' avail=''
  if shown cpu; then
    { IFS= read -r line <"$PROC/stat"; } 2>/dev/null
    if cpu_times "$line"; then
      t=$CT i=$CI
      read_lines "$STATUS/cpu.stat"
      if cpu_times "${LINES[0]-}" && ((t > CT)); then
        busy=$(((t - CT - (i - CI)) * 100 / (t - CT)))
        ((busy < 0)) && busy=0
        ((busy > 100)) && busy=100
        pct_put cpu 'cpu ' "$busy"
      fi
      save "$STATUS/cpu.stat" "$line"
    fi
  fi
  shown ram || return 0
  read_lines "$PROC/meminfo"
  for line in "${LINES[@]}"; do
    case $line in
      MemTotal:*) read -r _ total _ <<<"$line" ;;
      MemAvailable:*) read -r _ avail _ <<<"$line" ;;
    esac
  done
  nat "$total"
  total=$N
  nat "$avail"
  if [[ -n $total && -n $N ]] && ((total > 0 && N <= total)); then
    pct_put ram 'ram ' "$(((total - N) * 100 / total))"
  fi
}

# The spendDay, spendMtd, tokDay and tokMtd items from the spend file,
# <claude dir>/claude-deck/spend.txt (`<day> <usd> <mtd usd> <tokens> <mtd
# tokens>`), only for today's day. A file missing or older than 60 s starts
# economy/spend-scan.py in the background (its lock keeps one scan at a time);
# the line never waits for it. The preview starts none.
function spend_items() {
  local file=${CLAUDE_CONFIG_DIR:-${HOME-}/.claude}/claude-deck/spend.txt
  local scan=${BASH_SOURCE[0]%/*} today KM
  local -a f=()
  shown spendDay || shown spendMtd || shown tokDay || shown tokMtd || return 0
  [[ $scan == "${BASH_SOURCE[0]}" ]] && scan=.
  scan=$scan/../economy/spend-scan.py
  if [[ ${DECK_PREVIEW-} != 1 && -x $scan ]] \
    && [[ -z $(find "$file" -mmin -1 2>/dev/null) ]]; then
    ("$scan" </dev/null >/dev/null 2>&1 &)
  fi
  read_lines "$file"
  read -r -a f <<<"${LINES[0]-}"
  printf -v today '%(%Y-%m-%d)T' -1
  ((${#f[@]} == 5)) && [[ ${f[0]} == "$today" ]] || return 0
  # Only digits enter $(( )) and the line: the file is outside data.
  [[ ${f[1]} =~ ^[0-9]{1,12}\.[0-9]{2}$ && ${f[2]} =~ ^[0-9]{1,12}\.[0-9]{2}$ ]] || return 0
  [[ ${f[3]} =~ ^[0-9]{1,15}$ && ${f[4]} =~ ^[0-9]{1,15}$ ]] || return 0
  put spendDay "${GRN}today \$${f[1]}${RST}"
  put spendMtd "${GRN}mtd \$${f[2]}${RST}"
  km "$((10#${f[3]}))"
  put tokDay "${DIM}today $KM tok${RST}"
  km "$((10#${f[4]}))"
  put tokMtd "${DIM}mtd $KM tok${RST}"
}

# The ctx, cost, usage, version and name items.
function other_items() {
  local t k sum=0 have=''
  # The context size in tokens, '' when no count reads: the sum the cache
  # state writes (total_input_tokens is the session's cumulative count).
  for k in input_tokens cache_creation_input_tokens cache_read_input_tokens; do
    field current_usage "$k" "$NUM"
    nat "${V%%.*}"
    [[ -n $N ]] && { sum=$((sum + N)); have=1; }
  done
  t=''
  if [[ -n $have ]]; then
    if ((sum < 1000)); then
      t=" $sum"
    elif ((sum < 999500)); then # 999.5k and up rounds to 1M, never 1000k
      t=" $(((sum + 500) / 1000))k"
    else
      t=" $(((sum + 500000) / 1000000))M"
    fi
  fi
  [[ -n $t ]] && put ctx "${DIM}ctx$t${RST}"
  # CTX = the percent of the full window (used_percentage counts against the
  # auto-compact window since Claude Code 2.1.337), '' with no sum or size.
  CTX=''
  field context_window context_window_size "$NUM"
  nat "${V%%.*}"
  [[ -n $have && -n $N ]] && ((N > 0)) && CTX=$(((sum * 100 + N / 2) / N))
  # USED = the auto-compact percent: the engine's own notice keys on it.
  field context_window used_percentage "$NUM"
  nat "${V%%.*}"
  USED=$N
  field cost total_cost_usd "$NUM"
  COST=''
  if [[ -n $V ]]; then
    printf -v COST '%.2f' "$V"
    t=\$$COST
    put cost "${GRN}$t${RST}"
  fi
  pct_item usage5h five_hour 5h:
  pct_item usage7d seven_day 7d:
  field '' version "$STR"
  clean "$V"
  [[ -n $C ]] && put version "${DIM}v$C${RST}"
  if [[ -z $F_NAME ]]; then
    field '' session_name "$STR"
    clean "$V"
    F_NAME=$C
  fi
  [[ -n $F_NAME ]] && put name "${WHT}$F_NAME${RST}"
}

# In a Herdr terminal (HC_TERMINAL_ID set, hc on PATH): writes CTX, COST and
# the session name as the labels deck.ctx, deck.cost and deck.name on it, for
# a terminal list that shows them; an empty deck.name removes that label. The last set written is kept
# per terminal, so an unchanged pair calls hc no more; a failed call keeps
# nothing and the next run retries.
function herdr_labels() {
  local id=${HC_TERMINAL_ID-} file
  local -a args=()
  [[ $id =~ ^[A-Za-z0-9/_-]+$ ]] || return 0
  [[ -n $CTX || -n $COST || -n $F_NAME ]] || return 0
  command -v hc >/dev/null || return 0
  file=$STATUS/herdr-${id//\//_}
  [[ -f $file && $(<"$file") == "$CTX $COST $F_NAME" ]] && return 0
  [[ -n $CTX ]] && args+=("deck.ctx=$CTX")
  [[ -n $COST ]] && args+=("deck.cost=$COST")
  # Always sent: an empty value clears the name a former session left on this terminal.
  args+=("deck.name=$F_NAME")
  # shortcut: stock macOS has no timeout, so no labels there; add a fallback when a macOS Herdr user needs them.
  timeout 1 hc label "$id" "${args[@]}" </dev/null >/dev/null 2>&1 || return 0
  mkdir -p -- "$STATUS" 2>/dev/null && printf '%s\n' "$CTX $COST $F_NAME" >"$file" 2>/dev/null
}

# build_side SIDE KEY...: one side (left or right) from these item keys
# (layout order) into SIDE, its visible width into SIDE_W and its shown keys
# into SHOWN. Neighbours of one group join with a space, others with the
# divider; each segment but the last is centered in its fixed width, except
# the right side's first, which takes no padding (that side is anchored at
# the right edge, so the padding would only push the whole side left).
function build_side() {
  local side=$1
  shift
  local -a keys=()
  local k i prev next g pg='' seg='' segw=0 fix=0 sp lp
  for k in "$@"; do
    [[ -n ${ITEM[$k]-} && -z ${DROPPED[$k]-} ]] && keys+=("$k")
  done
  SHOWN=() SIDE='' SIDE_W=0
  for i in "${!keys[@]}"; do
    k=${keys[i]}
    if [[ $k == delta ]]; then # the slot belongs to the token counts
      prev='' next=${keys[i + 1]-}
      ((i > 0)) && prev=${keys[i - 1]}
      [[ $prev == @(up|down) || $next == @(up|down) ]] || continue
    fi
    g=${GROUP[$k]-}
    if ((${#SHOWN[@]} > 0)) && [[ -n $g && $g == "$pg" ]]; then
      seg+=" ${ITEM[$k]}"
      segw=$((segw + 1 + ${VIS[$k]}))
      fix=$((fix + 1 + ${WIDTH[$k]:-0}))
    else
      if ((${#SHOWN[@]} > 0)); then
        if ((fix > segw)) && [[ $side == left || -n $SIDE ]]; then
          lp=$(((fix - segw) / 2))
          printf -v sp '%*s' "$lp" ''
          seg=$sp$seg
          printf -v sp '%*s' "$((fix - segw - lp))" ''
          seg+=$sp
          segw=$fix
        fi
        SIDE+="$seg ${DIM}$DIV${RST} "
        SIDE_W=$((SIDE_W + segw + 2 + ${#DIV}))
      fi
      seg=${ITEM[$k]} segw=${VIS[$k]} fix=${WIDTH[$k]:-0}
    fi
    pg=$g
    SHOWN+=("$k")
  done
  SIDE+=$seg
  SIDE_W=$((SIDE_W + segw))
}

# Fits both sides into COLUMNS - margin (the drop order, then the left side
# from its end; the right side is never cut) and prints the line.
function draw() {
  local cols target margin=6 k pad left lw right right_w
  local -a lshown=()
  nat "${COLUMNS-}"
  cols=${N:-160}
  [[ -n $USED ]] && ((USED >= 60)) && margin=40
  target=$((cols - margin))
  build_side left "${LEFT_KEYS[@]}"
  left=$SIDE lw=$SIDE_W lshown=("${SHOWN[@]}")
  build_side right "${RIGHT_KEYS[@]}"
  for k in "${DROP_KEYS[@]}"; do
    ((lw + 1 + SIDE_W > target)) || break
    DROPPED[$k]=1
    build_side left "${LEFT_KEYS[@]}"
    left=$SIDE lw=$SIDE_W lshown=("${SHOWN[@]}")
    build_side right "${RIGHT_KEYS[@]}"
  done
  while ((lw + 1 + SIDE_W > target && ${#lshown[@]} > 0)); do
    DROPPED[${lshown[-1]}]=1
    right=$SIDE right_w=$SIDE_W
    build_side left "${LEFT_KEYS[@]}"
    left=$SIDE lw=$SIDE_W lshown=("${SHOWN[@]}")
    SIDE=$right SIDE_W=$right_w
  done
  pad=$((target - lw - SIDE_W))
  ((pad < 1)) && pad=1
  printf '%s%s%*s%s\n' "$RST" "$left" "$pad" '' "$SIDE"
}

function main() {
  INPUT=''
  IFS= read -rd '' INPUT || true # no delimiter: read keeps every stdin byte
  printf -v NOW '%(%s)T' -1
  PROC=${DECK_PROC:-/proc}
  STATUS=${HOME-}/.cache/claude-deck/status
  read_layout
  field '' session_id "$STR"
  SID=${V//[!A-Za-z0-9_-]/_}
  read_facts
  where_items
  model_items
  other_items
  if [[ $INPUT =~ \"prompt_cache\":[[:space:]]*\{ ]]; then
    cache_facts
    cache_items
    cache_state
  fi
  token_items
  load_items
  spend_items
  herdr_labels
  draw
}

main "$@"
exit 0
