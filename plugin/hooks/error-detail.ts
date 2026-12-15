import type { EngineInterface } from 'claude-code'

import { claudeDir, isObject } from './config'
import { cut } from './grid'
import { countErrors, ERROR_GREP, ERROR_KINDS, TOOL_LINE, why } from './health-tab'
import type { ErrorsRead } from './health-tab'
import { runAtRoot } from './run'

/** One distinct error message of the 7-day read: its kind, the newest line's full text (empty for
 *  a retry row), how often it came, the first and last ISO times (empty when no line had one), the
 *  sessions newest first, once each, and the newest line's cwd. */
export type ErrorGroup = { kind: string; text: string; count: number; first: string; last: string; sessions: string[]; cwd: string }

/** One grouping read: the groups (`capped`: the output was over the cap, so only the lines read
 *  are grouped), or why the read could not run. */
export type ErrorGroupsRead = { groups: ErrorGroup[]; capped: boolean } | { error: string }

/** A tool result's text: the string content, or its text items joined by newlines (other item
 *  types are left out); any wrong shape is undefined. */
function resultText(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  const texts: string[] = []
  for (const part of content) {
    if (!isObject(part)) return undefined
    if (part.type !== 'text') continue
    if (typeof part.text !== 'string') return undefined
    texts.push(part.text)
  }
  return texts.join('\n')
}

/** The errors one parsed line holds, classified as countErrors does: an ended line (its first
 *  content text), a retry row (no text), else each failed tool result whose text hits the table,
 *  first hit wins. A missing or wrong-typed field drops the item. */
function lineErrors(line: Record<string, unknown>): { kind: string; text: string }[] {
  const content = isObject(line.message) ? line.message.content : undefined
  if (line.isApiErrorMessage === true) {
    const first: unknown = Array.isArray(content) ? content[0] : undefined
    return isObject(first) && typeof first.text === 'string' ? [{ kind: 'ended', text: first.text }] : []
  }
  if (line.subtype === 'api_error') return [{ kind: 'retry', text: '' }]
  if (!Array.isArray(content)) return []
  const errors: { kind: string; text: string }[] = []
  for (const item of content) {
    if (!isObject(item) || item.type !== 'tool_result' || item.is_error !== true) continue
    const text = resultText(item.content)
    const kind = text === undefined ? undefined : ERROR_KINDS.find(one => one.match.test(text))?.id
    if (kind !== undefined && text !== undefined) errors.push({ kind, text })
  }
  return errors
}

/** The grep's whole lines grouped by kind and the text's first 300 chars, newest `last` first; a
 *  line that is no JSON object is skipped, a line without a timestamp counts but sorts last. */
export function groupErrors(lines: readonly string[]): ErrorGroup[] {
  const found: { kind: string; text: string; time: string; ms: number; session: string; cwd: string }[] = []
  for (const raw of lines) {
    let line: unknown
    try {
      line = JSON.parse(raw)
    } catch {
      continue
    }
    if (!isObject(line)) continue
    const ms = typeof line.timestamp === 'string' ? Date.parse(line.timestamp) : Number.NaN
    const time = Number.isNaN(ms) ? '' : (line.timestamp as string)
    const session = typeof line.sessionId === 'string' ? line.sessionId : ''
    const cwd = typeof line.cwd === 'string' ? line.cwd : ''
    for (const one of lineErrors(line)) found.push({ ...one, time, ms: Number.isNaN(ms) ? -Infinity : ms, session, cwd })
  }
  // Newest first, so a group's first item is its newest and the groups come out in `last` order.
  found.sort((a, b) => b.ms - a.ms || 0)
  const groups = new Map<string, ErrorGroup>()
  for (const one of found) {
    const key = `${one.kind}\n${one.text.slice(0, 300)}`
    const group = groups.get(key)
    if (group === undefined) {
      groups.set(key, { kind: one.kind, text: one.text, count: 1, first: one.time, last: one.time, sessions: one.session === '' ? [] : [one.session], cwd: one.cwd })
      continue
    }
    group.count += 1
    if (one.time !== '') group.first = one.time
    if (one.session !== '' && !group.sessions.includes(one.session)) group.sessions.push(one.session)
  }
  return [...groups.values()]
}

/** The second grep's pattern over the lines ERROR_GREP kept: its pieces, then the fields
 *  groupErrors reads besides them (an ended turn's text up to 2000 chars, the time, the session
 *  and the cwd). A whole line can be MBs (a tool result's output, twice); these pieces are not.
 *  Made on call, not at load: health-tab and this module import one another. */
export const pieceGrep = (): string => `${ERROR_GREP}|"text":"([^"\\\\]|\\\\.){0,2000}"|"timestamp":"[^"]*"|"sessionId":"[^"]*"|"cwd":"([^"\\\\]|\\\\.)*"`

/** The piece grep's `<line number>:<piece>` output rebuilt as one slim transcript line per input
 *  line, holding what groupErrors reads (a failed tool result's text as string content), and the
 *  bare pieces countErrors reads. An ended text over 2000 chars has no piece: it groups as ''
 *  so the card's count and the groups agree. `capped`: the last line number's pieces go, its last piece cut. */
export function slimLines(out: readonly string[], capped: boolean): { lines: string[]; pieces: string[] } {
  const rows: [string, string][] = []
  for (const raw of out) {
    const m = /^(\d+):(.*)$/.exec(raw)
    if (m !== null) rows.push([m[1]!, m[2]!])
  }
  const lastId = rows[rows.length - 1]?.[0]
  const kept = capped ? rows.filter(([id]) => id !== lastId) : rows
  const byLine = new Map<string, Record<string, unknown> & { tools: unknown[] }>()
  for (const [id, piece] of kept) {
    let one = byLine.get(id)
    if (one === undefined) byLine.set(id, (one = { tools: [] }))
    if (piece === '"subtype":"api_error"') one.subtype = 'api_error'
    else if (piece === '"isApiErrorMessage":true') one.isApiErrorMessage = true
    else {
      const captured = TOOL_LINE.exec(piece)?.[1]
      try {
        if (captured !== undefined) one.tools.push({ type: 'tool_result', is_error: true, content: JSON.parse(`"${captured}"`) })
        else for (const [key, value] of Object.entries(JSON.parse(`{${piece}}`) as Record<string, unknown>)) if (!(key in one)) one[key] = value
      } catch {
        continue
      }
    }
  }
  const lines = [...byLine.values()].map(({ tools, text, ...rest }) =>
    JSON.stringify({ ...rest, message: { content: rest.isApiErrorMessage === true ? [{ type: 'text', text: text ?? '' }] : tools } }),
  )
  return { lines, pieces: kept.map(([, piece]) => piece) }
}

/** The 7-day errors read, once per tab choice: one find+grep (ERROR_GREP) piped to a grep -no of
 *  pieceGrep() at root with a 20 s cap, for the groups (slimLines) and for the Errors card's counts
 *  (countErrors over the pieces). The pipe's exit is the last grep's (1: no match); stderr tells
 *  an unreadable file apart. Output over the cap keeps the groups and the counts of the lines
 *  read, both marked capped. Every failure is an error value of both. */
export async function readErrors($: EngineInterface): Promise<{ counts: ErrorsRead; groups: ErrorGroupsRead }> {
  const both = (error: string) => ({ counts: { error }, groups: { error } })
  const dir = await claudeDir($).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))))
  if (dir instanceof Error) return both(dir.message)
  // A fresh install has no projects folder yet: nothing to scan, and no error.
  if (!(await $.fs.exists(`${dir}/projects`))) return { counts: { counts: {} }, groups: { groups: [], capped: false } }
  const run = await runAtRoot(
    $,
    ['sh', '-c', 'find "$1" -name "*.jsonl" -mtime -7 -exec grep -h -E "$2" {} + | grep -no -E "$3"', 'sh', `${dir}/projects`, ERROR_GREP, pieceGrep()],
    { timeoutMs: 20_000 },
  ).catch((err: unknown) => (err instanceof Error ? err : new Error(String(err))))
  if (run instanceof Error) return both(run.message)
  if (run.exitCode > 1 || run.stderr.trim() !== '') return both(why(run))
  const capped = run.isStdoutTruncated === true
  const { lines, pieces } = slimLines(run.stdout.split('\n'), capped)
  const counts = countErrors(pieces)
  return { counts: capped ? { counts, capped } : { counts }, groups: { groups: groupErrors(lines), capped } }
}

/** A group's span in UTC, as slices of its ISO times: `<date> <hh:mm> → <hh:mm>`, both dates when
 *  they differ; `?` when no line had a time. */
function span(first: string, last: string): string {
  if (first === '') return '?'
  const end = first.slice(0, 10) === last.slice(0, 10) ? last.slice(11, 16) : `${last.slice(0, 10)} ${last.slice(11, 16)}`
  return `${first.slice(0, 10)} ${first.slice(11, 16)} → ${end}`
}

/** One group's block: `×<count> · <span> · <session> · <cwd>`, then its text when it has one. */
function block(group: ErrorGroup): string {
  const [newest, ...more] = group.sessions
  const session = newest === undefined ? '?' : `${newest.slice(0, 8)}${more.length > 0 ? ` +${more.length}` : ''}`
  const head = `×${group.count} · ${span(group.first, group.last)} · ${session} · ${group.cwd === '' ? '?' : group.cwd}`
  return group.text === '' ? head : `${head}\n${group.text}`
}

/** The detail body for one kind: a block per group, newest first, blank-line apart; a capped read
 *  starts with `output over the cap`; no group is `none`; a failed read is `not read: <why>`. */
export function errorBody(read: ErrorGroupsRead, kind: string): string {
  if ('error' in read) return `not read: ${read.error}`
  const blocks = read.groups.filter(group => group.kind === kind).map(block)
  return [...(read.capped ? ['output over the cap'] : []), ...(blocks.length > 0 ? blocks : ['none'])].join('\n\n')
}

/** The ended row's hint: the newest ended text cut at 80; undefined with no read or no ended group. */
export function endedHint(read: ErrorGroupsRead | undefined): string | undefined {
  if (read === undefined || 'error' in read) return undefined
  const newest = read.groups.find(group => group.kind === 'ended')
  return newest === undefined ? undefined : cut(newest.text, 80)
}
