// The health tab's cards. Sessions: the Claude Code sessions `claude agents --json` reports, with
// the ones that need the user first (a `waiting` status or a `blocked` state). Errors: the API and
// gateway errors of the last 7 days of transcripts. Doctor: what `claude doctor` says about the
// invalid settings files, the last update attempt and Search, read from the newer of deck's cache
// and the newest audit run's doctor.txt; the doctor itself runs in the background only on a stale
// source or the Run button, never on a draw. Each read runs once per tab choice (tab-health.tsx keeps
// the last read); every failure becomes an error value the card shows as one row, never a throw
// out of the render.
import type { EngineInterface } from 'claude-code'

import { claudeDir, isObject } from './config'
import { firstLine } from './grid'
import { runAtRoot, writeWhole } from './run'
import { parseObject } from './settings-file'
import { runDirs } from './tools-tab'

/** One entry of `claude agents --json`; every field is optional, the JSON is outside data. */
export type SessionInfo = {
  pid?: number
  cwd?: string
  kind?: string
  startedAt?: number
  sessionId?: string
  name?: string
  status?: string
  id?: string
  state?: string
  waitingFor?: string
}

/** One tab-choice read: the sessions, or why the command could not be read. */
export type SessionsRead = { sessions: SessionInfo[] } | { error: string }

/** The session rows the card shows at most, then a `+<n> more` row. */
export const SESSION_ROWS_MAX = 12

/** One row the Sessions card draws: its key, grid label, control text and dim hint. */
export type SessionRow = { key: string; label: string; cell: string; hint: string }


/** A JSON field that must be a string to count. */
const str = (value: unknown): string => (typeof value === 'string' ? value : '')

/** True when the session needs the user: a `waiting` status or a `blocked` state. */
export function needsYou(one: SessionInfo): boolean {
  return one.status === 'waiting' || one.state === 'blocked'
}

/** Needs-you first, then active (busy or working), then the rest; inside a group newest `startedAt` first. */
export function orderSessions(sessions: readonly SessionInfo[]): SessionInfo[] {
  const groupOf = (one: SessionInfo): number => (needsYou(one) ? 0 : one.status === 'busy' || one.state === 'working' ? 1 : 2)
  return [...sessions].sort((a, b) => groupOf(a) - groupOf(b) || (b.startedAt ?? 0) - (a.startedAt ?? 0))
}

/** A `startedAt` (Unix ms) as an age: `5m`, `3h`, `2d`; under a minute `<1m`, no time `?`. */
export function startedAgeText(startedAt: number | undefined, now: number): string {
  if (typeof startedAt !== 'number') return '?'
  const minutes = Math.floor((now - startedAt) / 60_000)
  if (minutes < 1) return '<1m'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}

/** One session row: the label is the name, else the id, else 8 chars of the session id (this session
 *  marked); the cell is waitingFor, else state, else status; the hint is kind, folder and age. */
function sessionRow(one: SessionInfo, ownId: string | undefined, now: number, at: number): SessionRow {
  const own = one.sessionId !== undefined && one.sessionId === ownId
  const base = str(one.name) || str(one.id) || str(one.sessionId).slice(0, 8) || '?'
  const cell = str(one.waitingFor) || str(one.state) || str(one.status) || '?'
  const kind = one.kind === 'background' ? 'bg' : str(one.kind) === '' ? '?' : 'int'
  const hint = [kind, str(one.cwd).split('/').pop() || '?', startedAgeText(one.startedAt, now)].join(' · ')
  return { key: `health-session-${at}`, label: own ? `${base} (this)` : base, cell, hint }
}

/** The card's rows for one read: the Live count row, up to 12 session rows, then `+<n> more`; a
 *  failed read is one `not read` row with the reason in the hint. */
export function sessionRows(read: SessionsRead, ownId: string | undefined, now: number): SessionRow[] {
  if ('error' in read) return [{ key: 'health-live', label: 'Live', cell: 'not read', hint: read.error }]
  const sessions = orderSessions(read.sessions)
  const need = sessions.filter(needsYou).length
  const rows: SessionRow[] = [{ key: 'health-live', label: 'Live', cell: `${sessions.length} sessions`, hint: need > 0 ? `${need} need you` : '' }]
  for (const [at, one] of sessions.slice(0, SESSION_ROWS_MAX).entries()) rows.push(sessionRow(one, ownId, now, at))
  if (sessions.length > SESSION_ROWS_MAX) rows.push({ key: 'health-more', label: `+${sessions.length - SESSION_ROWS_MAX} more`, cell: '', hint: '' })
  return rows
}

/** A `claude agents --json` text's sessions (the objects only), or why the body is not a list. */
export function parseSessions(text: string): SessionsRead {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { error: 'bad JSON' }
  }
  if (!Array.isArray(parsed)) return { error: 'not a list' }
  return { sessions: parsed.filter(isObject) }
}

/** The first non-empty line of a run's stderr, else its exit code. */
export function why(run: { exitCode: number; stderr: string }): string {
  return firstLine(run.stderr) || `exit ${run.exitCode}`
}

/** The Claude Code sessions, read once per tab choice: `claude agents --json` at root with a 10 s
 *  cap; every failure (no claude, a timeout, a non-zero exit, a bad body) is an error value. */
export async function readSessions($: EngineInterface): Promise<SessionsRead> {
  const run = await runAtRoot($, ['claude', 'agents', '--json'], { timeoutMs: 10_000 }).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))))
  if (run instanceof Error) return { error: run.message }
  if (run.exitCode !== 0) return { error: why(run) }
  return parseSessions(run.stdout)
}

// --- Errors card ---

/** One error kind the failed tool results' text is matched against, first hit wins. */
export type ErrorKind = { id: string; match: RegExp; cause: string; fix: string; anchor: string }

/** The error table: a text hits the first row whose match fits. Gateway's anchor is empty: its
 *  row's hint shows `gateway` instead. Case-sensitive on purpose (a quoted `529` in docs must not
 *  count, and the texts are the products' own wording). */
export const ERROR_KINDS: readonly ErrorKind[] = [
  { id: 'gateway', match: /^[\w-]*gateway:/, cause: 'a proxy gateway in front of the API refused the call or hit a limit', fix: 'dispatch the task again; a gateway with several accounts picks another', anchor: '' },
  { id: 'overloaded', match: /529|Overloaded|is experiencing high load/, cause: 'the API is at capacity', fix: 'wait, then retry; status.claude.com', anchor: 'errors#api-error-repeated-529-overloaded-errors' },
  { id: 'server', match: /API Error: 5\d\d/, cause: 'an API server error', fix: 'retry; status.claude.com', anchor: 'errors#api-error-500-internal-server-error' },
  { id: 'midstream', match: /mid-response|may be incomplete|Response stalled mid-stream/, cause: 'the stream broke after part of the answer', fix: 'check the answer, ask again for the rest', anchor: 'errors#the-response-above-may-be-incomplete' },
  { id: 'timeout', match: /Request timed out|No response from API|Stream idle timeout/, cause: 'no data from the API in time', fix: 'check the network or the proxy', anchor: 'errors#request-timed-out' },
  { id: 'disk', match: /ENOSPC|EDQUOT|disk is full/, cause: 'the disk or the temp filesystem is full', fix: 'free space or the quota', anchor: 'errors#disk-quota-or-temp-filesystem-is-full' },
  { id: 'context', match: /Prompt is too long|Context limit reached/, cause: 'the context is full', fix: '/compact or /clear', anchor: 'errors#prompt-is-too-long' },
  { id: 'limit', match: /You've hit your (session|weekly|Opus|Sonnet) limit/, cause: 'a plan usage limit', fix: 'wait for the reset', anchor: 'errors#youve-hit-your-session-limit' },
]

/** One transcript-row kind: a whole row shape, not a text match. */
export type RowKind = { id: 'retry' | 'ended'; label: string; cause: string; fix: string; anchor: string }

/** The two row kinds, in the card's row order: a turn that ended on an error and an api_error
 *  retry row (the ended line keeps its message text, the retry row none: error-detail.ts reads it). */
export const ERROR_ROW_KINDS: readonly RowKind[] = [
  { id: 'ended', label: 'Turn ended by error', cause: 'retries ran out or the request was refused', fix: 'press the count for the messages', anchor: 'errors#find-your-error' },
  { id: 'retry', label: 'API retries', cause: 'a request failed and Claude Code sent it again', fix: 'none if the turn went on; many = network or capacity', anchor: 'errors#automatic-retries' },
]

/** The scan's grep expression: the two row shapes and the two failed tool-result shapes (string
 *  and array content; up to 300 chars of text). Only `is_error:true` lines can match, so quoted
 *  error words in docs, code and prompts never count. */
export const ERROR_GREP =
  '"subtype":"api_error"|"isApiErrorMessage":true|"content":"([^"\\\\]|\\\\.){0,300}","is_error":true|"text":"([^"\\\\]|\\\\.){0,300}"\\}\\],"is_error":true'

/** A grep output line that is a failed tool result: the captured text and the closing of its
 *  string (`"` for a string content, `"}]` for an array content). */
export const TOOL_LINE = /^"(?:content|text)":"(.*)(?:"|"\}\]),"is_error":true$/

/** The kinds' counts over one scan's grep lines: a row-shape line counts its kind, a failed tool
 *  result has its text JSON-unescaped (a bad escape skips the line) and matched, first hit wins;
 *  anything else is not counted. */
export function countErrors(lines: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const line of lines) {
    let kind: string | undefined
    if (line === '"subtype":"api_error"') kind = 'retry'
    else if (line === '"isApiErrorMessage":true') kind = 'ended'
    else {
      const captured = TOOL_LINE.exec(line)?.[1]
      if (captured === undefined) continue
      let text: string
      try {
        text = JSON.parse(`"${captured}"`) as string
      } catch {
        continue
      }
      kind = ERROR_KINDS.find(one => one.match.test(text))?.id
      if (kind === undefined) continue
    }
    counts[kind] = (counts[kind] ?? 0) + 1
  }
  return counts
}

/** One row the Errors card draws: its key, grid label, count and dim hint. */
export type ErrorRow = { key: string; label: string; cell: string; hint: string }

/** One errors read: the kinds' counts (`capped`: of the lines read before the output cap or, with `since`, the time limit, which counted all errors from that ISO time on), or why the scan could not run. */
export type ErrorsRead = { counts: Record<string, number>; capped?: boolean; since?: string } | { error: string }

/** What a read stopped at the time limit covers. */
export const coveredText = (since: string): string => `stopped at 15 s: covers ${since.slice(0, 10)} ${since.slice(11, 16)} UTC to now`

/** The card's rows for one read: one row per kind with a count (ended, retry, then the table; the
 *  gateway kind draws last under its `gw:` prefix, its hint ends `gateway` where the others end
 *  their anchor), then a `capped` row for a capped read; nothing found is one `none` row; a failed
 *  scan is one `not read` row. */
export function errorRows(read: ErrorsRead): ErrorRow[] {
  if ('error' in read) return [{ key: 'health-errors', label: 'Errors', cell: 'not read', hint: read.error }]
  const capped = read.capped === true ? [{ key: 'health-errors-capped', label: 'Errors', cell: 'capped', hint: read.since === undefined ? 'output over the cap: the counts cover the lines read' : coveredText(read.since) }] : []
  const rows: ErrorRow[] = []
  for (const kind of [...ERROR_ROW_KINDS, ...ERROR_KINDS]) {
    const count = read.counts[kind.id]
    if (count === undefined) continue
    const label = 'label' in kind ? kind.label : kind.id
    rows.push({
      key: `health-error-${kind.id}`,
      label: kind.id === 'gateway' ? `gw:${label}` : label,
      cell: `${count}`,
      hint: `${kind.cause} · ${kind.fix} · ${kind.anchor === '' ? 'gateway' : kind.anchor}`,
    })
  }
  if (rows.length === 0) return capped.length > 0 ? capped : [{ key: 'health-errors', label: 'Errors', cell: 'none', hint: '' }]
  // The gateway rows read as their own kind: after the API ones.
  const gateway = rows.filter(row => row.key === 'health-error-gateway')
  return [...rows.filter(row => !gateway.includes(row)), ...gateway, ...capped]
}

// --- Doctor card ---

/** One invalid settings entry the doctor prints: where it is (`<file> › <path>`, either part
 *  optional), what is wrong, and the suggested fix when the doctor knows one. */
export type DoctorInvalid = { where: string; message: string; fix?: string }

/** A doctor text as the card reads it: the Search line and whether it is OK, the last update
 *  attempt and whether it failed, the invalid entries, and whether no issue was found. */
export type DoctorParse = {
  search?: string
  searchOk: boolean
  update?: string
  updateFailed: boolean
  invalid: DoctorInvalid[]
  clean: boolean
}

/** Where a shown result came from: the newest audit run's doctor.txt, or deck's own cache. */
export type DoctorSource = 'audit' | 'deck'

/** One doctor read: the parse with its source time (Unix ms), or why no source reads. */
export type DoctorRead = { parsed: DoctorParse; at: number; source: DoctorSource } | { error: string }

/** What the card holds for one tab choice: the read, plus why the refresh's own run failed (the
 *  old read is kept then). */
export type DoctorState = { read: DoctorRead; fail?: string }

/** One row the Doctor card draws; `run` marks the Checked row, whose control is the Run button. */
export type DoctorRow = { key: string; label: string; cell: string; hint: string; run?: boolean }

/** The doctor's clean line (collect.py's DOCTOR_CLEAN); anything else is an issue. */
const DOCTOR_CLEAN = 'No installation issues found.'

/** A source older than this (or none) makes the refresh run the doctor once. */
const DOCTOR_MAX_AGE_MS = 24 * 3_600_000

/** A doctor text's rows: the Search and Last update lines, then the invalid entries of the
 *  `Invalid settings` block (each `- …` line, a following indented `Suggested fix:` belongs to
 *  the entry before it; any other line ends the block), and the clean line. The heading's ANSI
 *  color codes are stripped first. Never throws: a text without the lines parses to defaults. */
export function parseDoctor(text: string): DoctorParse {
  const parsed: DoctorParse = { searchOk: false, updateFailed: false, invalid: [], clean: text.includes(DOCTOR_CLEAN) }
  let inInvalid = false
  for (const line of text.replace(/\x1b\[[0-9;]*m/g, '').split('\n')) {
    const search = /^Search: (.*)$/.exec(line)
    if (search !== null) {
      parsed.search = search[1]!
      parsed.searchOk = search[1]!.startsWith('OK')
      continue
    }
    const update = /^Last update attempt: (.*)$/.exec(line)
    if (update !== null) {
      parsed.update = update[1]!
      parsed.updateFailed = update[1]!.startsWith('failed')
      continue
    }
    if (line.trim() === 'Invalid settings') {
      inInvalid = true
      continue
    }
    if (!inInvalid) continue
    const fix = /^\s*Suggested fix: (.*)$/.exec(line)
    if (fix !== null) {
      const last = parsed.invalid.at(-1)
      if (last !== undefined) last.fix = fix[1]!
      continue
    }
    const entry = /^- (.+)$/.exec(line)
    if (entry === null) {
      inInvalid = false
      continue
    }
    // The locator (file and key path, joined by ` › `) ends at the first `: `; it holds no other
    // space unless it is a path (macOS `Application Support`); a text with no locator is all message.
    const at = entry[1]!.indexOf(': ')
    const where = at === -1 ? '' : entry[1]!.slice(0, at)
    if (where === '' || (/\s/.test(where.replaceAll(' › ', '')) && !where.includes('/'))) parsed.invalid.push({ where: '', message: entry[1]! })
    else parsed.invalid.push({ where, message: entry[1]!.slice(at + 2) })
  }
  return parsed
}

/** A Unix ms as the card's source time `YYYY-MM-DD HH:MM` (the machine's clock). */
export function doctorTime(at: number): string {
  const two = (n: number) => String(n).padStart(2, '0')
  const d = new Date(at)
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
}

/** A run dir's name `YYYYMMDD-HHMMSS` as a Unix ms; collect.py's stamp() writes it in UTC (time.gmtime). */
export function runTimeMs(name: string): number {
  const num = (from: number, to: number) => Number(name.slice(from, to))
  return Date.UTC(num(0, 4), num(4, 6) - 1, num(6, 8), num(9, 11), num(11, 13), num(13, 15))
}

/** An entry's row label: the file part of the locator as a basename (a path-only locator is its own label). */
function whereLabel(where: string): string {
  return where.split(' › ')[0]!.split('/').pop() || where || 'settings'
}

/** The card's rows for one state: `Checked` (the source time, where it came from, a run's
 *  failure, `running…` while a run is on) with its Run control, then `Settings` (one row per
 *  invalid entry), `Update`, `Search` and `Install`, each with its fix hint only where it
 *  applies; an unread state draws placeholders, a failed read one `not read` row. */
export function doctorRows(state: DoctorState | undefined, running: boolean): DoctorRow[] {
  const checked = (cell: string, hint: string): DoctorRow => ({ key: 'health-doctor-checked', label: 'Checked', cell, hint, run: true })
  const waiting = (label: string): DoctorRow => ({ key: `health-doctor-${label.toLowerCase()}`, label, cell: '…', hint: '' })
  if (state === undefined) return [checked('…', running ? 'running…' : ''), waiting('Settings'), waiting('Update'), waiting('Search'), waiting('Install')]
  if ('error' in state.read) return [checked('not read', state.fail ?? state.read.error), waiting('Settings'), waiting('Update'), waiting('Search'), waiting('Install')]
  const { parsed, at, source } = state.read
  const checkedHint = [source === 'audit' ? 'audit run' : 'deck run', state.fail, running ? 'running…' : ''].filter(Boolean).join(' · ')
  const rows: DoctorRow[] = [checked(doctorTime(at), checkedHint), { key: 'health-doctor-settings', label: 'Settings', cell: parsed.invalid.length === 0 ? 'valid' : `${parsed.invalid.length} invalid`, hint: '' }]
  for (const [at2, one] of parsed.invalid.entries()) {
    rows.push({
      key: `health-doctor-invalid-${at2}`,
      label: whereLabel(one.where),
      cell: one.message,
      hint: one.fix !== undefined ? `Suggested fix: ${one.fix}` : 'fix the key in that file',
    })
  }
  rows.push({ key: 'health-doctor-update', label: 'Update', cell: parsed.update ?? '?', hint: parsed.updateFailed ? 'run claude update, then claude doctor' : '' })
  rows.push({ key: 'health-doctor-search', label: 'Search', cell: parsed.search ?? '?', hint: parsed.search !== undefined && !parsed.searchOk ? 'install ripgrep, or reinstall Claude Code' : '' })
  rows.push({ key: 'health-doctor-install', label: 'Install', cell: parsed.clean ? 'ok' : 'issues', hint: parsed.clean ? '' : 'run claude doctor in a terminal' })
  return rows
}

/** Deck's cache file, `<claude dir>/claude-deck/doctor.json`: `{"at": <ms>, "exit": <n>, "text": "<stdout>"}`. */
function cacheText(dir: string, $: EngineInterface): Promise<{ at: number; text: string } | undefined> {
  return $.fs
    .read(`${dir}/claude-deck/doctor.json`)
    .catch(() => undefined)
    .then(text => {
      const one = parseObject(text)
      return typeof one?.at === 'number' && typeof one.text === 'string' ? { at: one.at, text: one.text } : undefined
    })
}

/** The newest audit run's doctor.txt (a run without one falls to the next older); undefined when no run holds one. */
async function auditText(dir: string, $: EngineInterface): Promise<{ at: number; text: string } | undefined> {
  const names = await $.fs.list(`${dir}/claude-deck/hygiene`).catch(() => [])
  for (const name of [...runDirs(names.map(one => one.name))].reverse()) {
    const text = await $.fs.read(`${dir}/claude-deck/hygiene/${name}/doctor.txt`).catch(() => undefined)
    if (text !== undefined) return { at: runTimeMs(name), text }
  }
  return undefined
}

/** The two sources, the newer one wins; neither reads is an error value. */
export async function readDoctor($: EngineInterface): Promise<DoctorRead> {
  const dir = await claudeDir($).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))))
  if (dir instanceof Error) return { error: dir.message }
  const [deck, audit] = await Promise.all([cacheText(dir, $), auditText(dir, $)])
  if (deck === undefined && audit === undefined) return { error: 'no doctor result yet' }
  if (audit === undefined || (deck !== undefined && deck.at >= audit.at)) return { parsed: parseDoctor(deck!.text), at: deck!.at, source: 'deck' }
  return { parsed: parseDoctor(audit.text), at: audit.at, source: 'audit' }
}

/** `claude doctor` at root with a 30 s cap; on exit 0 the cache is written and the parse
 *  returned. A failed run (a non-zero exit, a timeout) is an error value and keeps the old cache. */
export async function runDoctor($: EngineInterface): Promise<DoctorRead> {
  const dir = await claudeDir($).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))))
  if (dir instanceof Error) return { error: dir.message }
  const run = await runAtRoot($, ['claude', 'doctor'], { timeoutMs: 30_000 }).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))))
  if (run instanceof Error) return { error: run.message }
  if (run.exitCode !== 0) return { error: why(run) }
  const at = Date.now()
  // A failed cache write keeps the read: the card still shows the fresh parse.
  await writeWhole($, `${dir}/claude-deck/doctor.json`, JSON.stringify({ at, exit: run.exitCode, text: run.stdout })).catch(() => undefined)
  return { parsed: parseDoctor(run.stdout), at, source: 'deck' }
}

/** One tab choice's read: the newer source, and a run in the background when it is older than a
 *  day (or none) — never on a draw. A failed run keeps the old read and reports why in `fail`;
 *  `onRun` says the doctor command started (the panel shows `running…`). */
export async function refreshDoctor($: EngineInterface, onRun?: () => void): Promise<DoctorState> {
  const old = await readDoctor($)
  if (!('error' in old) && Date.now() - old.at <= DOCTOR_MAX_AGE_MS) return { read: old }
  onRun?.()
  const fresh = await runDoctor($)
  if (!('error' in fresh)) return { read: fresh }
  return { read: old, fail: fresh.error }
}
