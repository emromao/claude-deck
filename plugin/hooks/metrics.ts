// The metrics line drawn on a turn's duration row, from the mod's own numbers: pure formatting with
// the claude-metrics hook's rules (its compact line, the agent name after it).

/** One turn's numbers, recorded when the turn completes. */
export type DeckMetricsFacts = {
  pct: number
  usedTokens: number
  maxTokens: number
  cost: number
  tools: number
  ends: number
  model: string
  version: string
  name: string
  /** The turn's 1-based number, one past the highest recorded before it; it keeps counting across a compaction (turn item). */
  turn?: number
}

// Items that join with a space when they stand side by side, as in the hook's line; every other
// pair of neighbours gets the divider.
const GROUPS: readonly (readonly string[])[] = [['bar', 'pct', 'tokens'], ['tools', 'ends'], ['model', 'version']]

/** Python's f"{x:.{digits}f}": an exact tie rounds to even, where toFixed rounds it up. */
function pyFixed(x: number, digits: number): string {
  // x lies exactly halfway between two `digits`-place decimals only when x * 2^(digits+1) is odd.
  const halves = x * 2 ** (digits + 1)
  if (!Number.isInteger(halves) || halves % 2 === 0) return x.toFixed(digits)
  const lower = Math.floor(x * 10 ** digits)
  return ((lower % 2 === 0 ? lower : lower + 1) / 10 ** digits).toFixed(digits)
}

/** Python's round(): half to even. */
function pyRound(x: number): number {
  return x - Math.floor(x) === 0.5 ? (Math.floor(x) % 2 === 0 ? Math.floor(x) : Math.ceil(x)) : Math.round(x)
}

/** "45K", "1M", "999": the hook's _format_tokens, zero decimals. */
function tokenText(n: number): string {
  if (n >= 1_000_000) return `${pyRound(n / 1_000_000)}M`
  if (n >= 1_000) return `${pyRound(n / 1_000)}K`
  return String(n)
}

/** Each item's text: the hook's _ctx_emoji, _progress_bar(pct, 10) and number formats. */
export function itemTexts(f: DeckMetricsFacts): Record<string, string> {
  const emoji = f.pct < 50 ? '🟢' : f.pct < 80 ? '🟡' : '🔴'
  const filled = Math.max(0, Math.min(10, pyRound((f.pct / 100) * 10)))
  return {
    bar: `${emoji}${'▓'.repeat(filled)}${'░'.repeat(10 - filled)}`,
    pct: `${pyFixed(f.pct, 1)}%`,
    tokens: `${tokenText(f.usedTokens)}/${tokenText(f.maxTokens)}`,
    cost: `$${pyFixed(f.cost, 2)}`,
    tools: `Tool:${f.tools}`,
    ends: `End:${f.ends}`,
    model: (f.model || 'unknown').replaceAll('claude-', ''),
    version: `v${f.version || '?'}`,
    name: f.name,
    turn: f.turn === undefined ? '' : `#${f.turn}`,
  }
}

/** The shown items' texts in order, the left-side ones first then the right-side ones (Plan 3 adds widths); an empty text is left out with its divider. */
export function metricsLine(texts: Record<string, string>, order: { key: string; shown: boolean; side?: 'left' | 'right' }[], divider: string): string {
  // A side-less item reads as left, the list's default.
  const lines = order.filter(item => (item.side ?? 'left') === 'left').concat(order.filter(item => item.side === 'right'))
  let line = ''
  let before = ''
  for (const { key, shown } of lines) {
    const text = texts[key] ?? ''
    if (!shown || text === '') continue
    const together = GROUPS.some(group => group.includes(before) && group.includes(key))
    line += line === '' ? text : `${together ? ' ' : ` ${divider} `}${text}`
    before = key
  }
  return line
}

/** This session's name in Claude Code's process registry: the newest updatedAt's for `id`, '' when none. */
export function sessionName(files: { sessionId?: string; name?: string; updatedAt?: number }[], id: string): string {
  let best = ''
  let bestAt = -1
  for (const file of files) {
    if (file.sessionId !== id) continue
    const at = typeof file.updatedAt === 'number' ? file.updatedAt : 0
    if (at > bestAt) {
      bestAt = at
      best = typeof file.name === 'string' ? file.name : ''
    }
  }
  return best
}

/**
 * awk args printing `<tools> <ends>` for a transcript, counted in the process:
 * a grep printing every row's stop reason and requestId passed the 4 MiB output cap at ~54k
 * responses. A row's last stop reason (tool_use or end_turn) and last requestId count; a row with
 * no stop reason, or a requestId seen before, is skipped. Run with LC_ALL=C (bytes, 4x faster).
 */
export const STOP_COUNT_AWK: readonly string[] = ["{r=\"\";q=\"\";h=0;s=$0;while(match(s,/\"stop_reason\":\"(tool_use|end_turn)\"|\"requestId\":\"[^\"]*\"/)){m=substr(s,RSTART,RLENGTH);s=substr(s,RSTART+RLENGTH);if(substr(m,2,1)==\"s\")r=substr(m,16,length(m)-16);else{q=substr(m,14,length(m)-14);h=1}}if(r==\"\"||(h&&(q in seen)))next;if(h)seen[q]=1;if(r==\"tool_use\")t++;else e++}END{print t+0,e+0}"]

/** STOP_COUNT_AWK's output as counts; undefined when it is not two numbers. */
export function stopCountsFromAwk(out: string): { tools: number; ends: number } | undefined {
  const match = /^(\d+) (\d+)\n?$/.exec(out)
  return match === null ? undefined : { tools: Number(match[1]), ends: Number(match[2]) }
}

/**
 * grep args printing one piece per user prompt row of a transcript, its row's number first: a row
 * whose content is a string prints `"role":"user","content":"`, plus `Another Claude session sent
 * a message:` when the row is a peer's message (another session's SendMessage; the group is
 * greedy, where GNU grep -E picks the longest at a position); one whose first block is a text
 * prints the block's opening. A tool result (an array opening on tool_result) and an assistant
 * row print nothing. Run with LC_ALL=C (bytes; rows hold no newline).
 */
export const PEER_PROMPT_GREP: readonly string[] = ["-n", "-o", "-a", "-E", "-e", "\"role\":\"user\",\"content\":\"(Another Claude session sent a message:)?|\"role\":\"user\",\"content\":\\[\\{\"type\":\"text\",\"text\":\""]

/**
 * Whether a transcript's last user prompt row is a peer's message — the row the turn just ended
 * began at: PEER_PROMPT_GREP's output, the pieces in the file's order, so the last one names the
 * last prompt row.
 */
export function peerPromptFromGrep(out: string): boolean {
  return (out.trimEnd().split('\n').pop() ?? '').includes('Another Claude session sent a message')
}

/** One kept turn: its facts and its end, by its duration, as the duration row draws it. */
export type DeckTurn = { facts: DeckMetricsFacts; endedAt: number }

/** Kept turns by duration: each duration's turns, one per end, in the order kept. */
export type DeckTurns = Map<number, DeckTurn[]>

/** Keeps `turn` under `durationMs`; a turn of that duration with the same end is the same turn, replaced. */
export function putTurn(turns: DeckTurns, durationMs: number, turn: DeckTurn): void {
  turns.set(durationMs, [...(turns.get(durationMs) ?? []).filter(one => one.endedAt !== turn.endedAt), turn])
}

// shortcut: 2 turns of the same ms both draw the last one's facts (a duration row knows no time); match by row order if a session shows it.
/** The kept turn of `durationMs` whose end is nearest `at`; with no `at` (a duration row knows no time), the last to end. */
export function findTurn(turns: ReadonlyMap<number, readonly DeckTurn[]>, durationMs: number, at?: number): DeckTurn | undefined {
  let best: DeckTurn | undefined
  for (const one of turns.get(durationMs) ?? []) {
    if (best === undefined || (at === undefined ? one.endedAt > best.endedAt : Math.abs(one.endedAt - at) < Math.abs(best.endedAt - at))) best = one
  }
  return best
}

/** The turns file's `{ durationMs, endedAt, facts }` lines by duration and end; a line that does not parse, or lacks one, is skipped. */
export function turnsFromLines(text: string): DeckTurns {
  const turns: DeckTurns = new Map()
  for (const line of text.split('\n')) {
    try {
      const { durationMs, endedAt, facts } = JSON.parse(line) as { durationMs?: unknown; endedAt?: unknown; facts?: unknown }
      if (typeof durationMs === 'number' && typeof endedAt === 'number' && typeof facts === 'object' && facts !== null) {
        putTurn(turns, durationMs, { facts: facts as DeckMetricsFacts, endedAt })
      }
    } catch {
      // Not JSON (a cut last line): skipped.
    }
  }
  return turns
}

/** How far a kept turn's end may stand from a transcript turn_duration row's time to be that row's turn. */
export const WOKEN_MATCH_MS = 3000

/**
 * The kept turn a transcript row of `durationMs` closes: the one whose end is nearest the row's time,
 * within `windowMs`; undefined when no row has that duration or no end is that near. A turn kept under
 * a duration some row has is that row's turn already, and is left out.
 */
export function wokenTurn(turns: ReadonlyMap<number, readonly DeckTurn[]>, durationMs: number, rows: readonly { durationMs: number; at: number }[], windowMs = WOKEN_MATCH_MS): DeckTurn | undefined {
  let best: DeckTurn | undefined
  let gap = windowMs
  const taken = new Set(rows.map(one => one.durationMs))
  const free = [...turns].filter(([key]) => !taken.has(key)).flatMap(([, kept]) => kept)
  for (const { at } of rows.filter(one => one.durationMs === durationMs)) {
    for (const turn of free) {
      const off = Math.abs(turn.endedAt - at)
      if (off <= gap) [best, gap] = [turn, off]
    }
  }
  return best
}

/** The files with a listed suffix in a folder listing last changed more than `days` days before `now`. */
export function staleTurnFiles(entries: readonly { name: string; kind: string; mtimeMs: number }[], now: number, days = 30, suffixes: readonly string[] = ['.jsonl']): string[] {
  return entries.filter(entry => entry.kind === 'file' && suffixes.some(suffix => entry.name.endsWith(suffix)) && now - entry.mtimeMs > days * 86_400_000).map(entry => entry.name)
}
