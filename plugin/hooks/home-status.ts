/**
 * Pure home tab status: the 7 rows' mark and note from raw sources, the overall word, the
 * version corner and the age text. No `$`, no I/O — the home tab feeds it what its readers
 * fetched; every `unknown` input is narrowed, a bad shape reads as missing.
 */
import { errorEntry } from './health-log'

export type Mark = '✓' | '✗' | '△' | '›'
export type HomeRow = { key: string; mark: Mark; label: string; note: string; jump?: string }

// The MCP failure window and the last-error warn window are the same 24 h.
const DAY_MS = 24 * 3_600e3

/** An object record's fields, or an empty record for any other shape. */
const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

/** A finite number field, else the fallback. */
const num = (value: unknown, fallback: number): number => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)

/** `5m`, `2h`, `3d`: whole minutes under an hour, whole hours under a day, then days. */
export function ageText(ms: number): string {
  const min = Math.max(0, Math.floor(ms / 60e3))
  if (min < 60) return `${min}m`
  const hours = Math.floor(min / 60)
  if (hours < 24) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}

/** `✗ FAIL` when any row is ✗, else `△ WARN` when any row is △, else `✓ OK`; a › row never warns. */
export function overall(rows: readonly HomeRow[]): '✓ OK' | '△ WARN' | '✗ FAIL' {
  if (rows.some(row => row.mark === '✗')) return '✗ FAIL'
  if (rows.some(row => row.mark === '△')) return '△ WARN'
  return '✓ OK'
}

/** The Deck row: the panel's own config load state. */
export function deckRow(warning: string): HomeRow {
  return { key: 'deck', mark: warning ? '✗' : '✓', label: 'Deck', note: warning || 'running', jump: 'health' }
}

/** The Health row: the same problem count the health tab band shows; undefined = not run yet. */
export function healthRow(problems: number | undefined): HomeRow {
  const note = problems === undefined ? 'not run yet' : problems === 0 ? 'no problems' : `${problems} ${problems === 1 ? 'problem' : 'problems'}`
  const mark: Mark = problems === undefined ? '›' : problems === 0 ? '✓' : '✗'
  return { key: 'health', mark, label: 'Health', note, jump: 'health' }
}

/** The record's servers: `{ok, time}` per name; an entry without a usable time or a boolean ok reads as missing. */
function recordServers(record: unknown): Map<string, { ok: boolean; timeMs: number }> {
  const servers = new Map<string, { ok: boolean; timeMs: number }>()
  for (const [name, entry] of Object.entries(asRecord(record))) {
    const timeMs = typeof entry === 'object' && entry !== null && !Array.isArray(entry) ? Date.parse(String((entry as Record<string, unknown>).time ?? '')) : NaN
    const ok = Number.isFinite(timeMs) ? (entry as Record<string, unknown>).ok : undefined
    if (typeof ok === 'boolean') servers.set(name, { ok, timeMs })
  }
  return servers
}

/**
 * The MCP row: configured names minus the disabled, plus every name the record has seen (plugin
 * servers appear only in the record); a server fails when its newest result inside 24 h failed.
 */
export function mcpRow(record: unknown, configured: readonly string[], disabled: readonly string[], nowMs: number): HomeRow {
  const servers = recordServers(record)
  const names = new Set(configured.filter(name => !disabled.includes(name)))
  for (const name of servers.keys()) if (!disabled.includes(name)) names.add(name)
  const count = names.size
  const countText = `${count} ${count === 1 ? 'server' : 'servers'}`
  if (![...servers.keys()].some(name => names.has(name))) return { key: 'mcp', mark: '›', label: 'MCP', note: `${countText}, none called yet`, jump: 'plugins' }
  const failing = [...names].filter(name => {
    const entry = servers.get(name)
    return entry !== undefined && !entry.ok && nowMs - entry.timeMs < DAY_MS
  })
  const note = failing.length === 0 ? `${countText}, no failures` : `${failing.length} of ${count} failing: ${failing.join(', ')}`
  return { key: 'mcp', mark: failing.length === 0 ? '✓' : '✗', label: 'MCP', note, jump: 'plugins' }
}

/** The Wrapper row: off is ›, on but not active this session is the only warning of the 7 rows. */
export function wrapperRow(switchOn: boolean, active: boolean): HomeRow {
  if (!switchOn) return { key: 'wrapper', mark: '›', label: 'Wrapper', note: 'off', jump: 'plugins' }
  return {
    key: 'wrapper',
    mark: active ? '✓' : '△',
    label: 'Wrapper',
    note: active ? 'active' : 'on, not active this session',
    jump: 'plugins',
  }
}

/** The two sums of a savings entry (`{measured, estimated}`); a bad or missing shape sums to 0. */
function sumSavings(value: unknown): number {
  const entry = asRecord(value)
  return num(entry.measured, 0) + num(entry.estimated, 0)
}

/** The Economy row: `−N% tokens, $X saved · <age>` from the newest report; no tokens totals leaves the $ part. */
export function economyRow(report: unknown, nowMs: number): HomeRow {
  const empty: HomeRow = { key: 'economy', mark: '›', label: 'Economy', note: 'no report yet', jump: 'tools' }
  const data = asRecord(report)
  if (Object.keys(data).length === 0) return empty
  const parts: string[] = []
  const savedTokens = sumSavings(data.savings_tokens)
  const totalTokens = num(data.tokens_total, NaN)
  if (Number.isFinite(totalTokens) && savedTokens > 0) {
    const pct = Math.round((100 * savedTokens) / (totalTokens + savedTokens))
    parts.push(pct === 0 ? '−<1% tokens' : `−${pct}% tokens`)
  }
  parts.push(`$${sumSavings(data.savings).toFixed(2)} saved`)
  let note = parts.join(', ')
  const generated = Date.parse(String(data.generated ?? ''))
  if (Number.isFinite(generated)) note += ` · ${ageText(nowMs - generated)}`
  return { key: 'economy', mark: '›', label: 'Economy', note, jump: 'tools' }
}

/** The newest errors.jsonl line: `{time, area, message}` JSON, or a raw `deck: <area>: <message>` text. */
function parseErrorLine(line: string): { timeMs: number; area: string } | undefined {
  let area = 'deck'
  let time: unknown
  try {
    const entry = asRecord(JSON.parse(line))
    time = entry.time
    if (typeof entry.area === 'string' && entry.area !== '') area = entry.area
  } catch {
    area = errorEntry(line, '').area
  }
  const timeMs = typeof time === 'string' ? Date.parse(time) : NaN
  return Number.isFinite(timeMs) ? { timeMs, area } : undefined
}

/** The Last error row: △ with its area and age inside 24 h, ✓ once older, ✓ none when there is no entry. */
export function lastErrorRow(line: string | undefined, nowMs: number): HomeRow {
  const entry = line === undefined ? undefined : parseErrorLine(line)
  if (entry === undefined) return { key: 'error', mark: '✓', label: 'Last error', note: 'none', jump: 'health' }
  const age = nowMs - entry.timeMs
  return { key: 'error', mark: age < DAY_MS ? '△' : '✓', label: 'Last error', note: `${entry.area} · ${ageText(age)}`, jump: 'health' }
}

/** Whether version `a` is above `b`: their number runs compared one by one, the longer one above on an equal prefix. */
function newerVersion(a: string, b: string): boolean {
  const [x, y] = [a, b].map(v => (v.match(/\d+/g) ?? []).map(Number))
  for (let i = 0; i < Math.min(x!.length, y!.length); i++) if (x![i] !== y![i]) return x![i]! > y![i]!
  return x!.length > y!.length
}

/**
 * `deck <version>`, plus `· update <version>` when the check is On and update-check.py's cache
 * (`{plugins: {"deck@<market>": {available, kind}}}`) holds a newer deck version than this one.
 * shortcut: a `sha` entry (a plugin with no version) shows nothing; deck always has a version, read
 * installed_plugins.json's commit sha as updates() does if that ever changes.
 */
export function versionText(version: string, updates: unknown, updateCheckOn: boolean): string {
  const text = `deck ${version}`
  if (!updateCheckOn) return text
  const plugins = asRecord(asRecord(updates).plugins)
  const key = Object.keys(plugins).find(name => name.startsWith('deck@'))
  const entry = key === undefined ? {} : asRecord(plugins[key])
  const ahead = entry.kind === 'version' && typeof entry.available === 'string' && newerVersion(entry.available, version)
  return ahead ? `${text} · update ${entry.available}` : text
}
