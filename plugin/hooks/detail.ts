// The detail pane's data: one Detail (title, body, actions) per findings section of the health and
// tools tabs, the Investigate text, a row explanation, the script suggestions' net saving and its
// row shade, and the one shown detail the pane draws. Pure builders and module state: no $ call, no
// file read.
import { isObject } from './config'
import { errorBody } from './error-detail'
import type { ErrorGroupsRead } from './error-detail'
import type { HealthCheck } from './health-checks'
import type { DoctorRead } from './health-tab'
import { ROW_INFO } from './info'
import { renderReport, reportParts } from './report-text'
import { hint } from './script-suggest'
import type { Suggestion, Unused } from './script-suggest'
import { parseObject } from './settings-file'
import type { LastChangelog } from './tools-tab'

/** What a pane's buttons do beside Investigate and Close: Make or Reject a suggestion, Remove an unused
 *  script, Check again (a health run now), Ignore or Unignore a deck problem. */
export type DetailAction = 'make' | 'reject' | 'remove' | 'recheck' | 'ignore' | 'unignore'

/** One deck problem's actions: an ignored one only Unignore. */
const problemActions = (ignored: boolean): DetailAction[] => (ignored ? ['unignore'] : ['recheck', 'ignore'])

/** One detail pane: `id` is the suggestion, unused-script or health check id the actions act on; `files` the human
 *  report file it shows (or `not written (<reason>)`) and the JSON it came from; `plain` (a row
 *  explanation) hides Investigate and Investigate in new tab — Enter there would type it into the prompt box. */
export type Detail = { key: string; title: string; body: string; actions: DetailAction[]; id?: string; files?: DetailFiles; plain?: boolean }
type DetailFiles = { text: string; json?: string }

/** One Make's cost in tokens (skills/claude-audit/suggest_store.py MAKE_COST). */
export const MAKE_COST = 10_000

/** The shade's linear scale: black at a net saving of 0, full GREEN from SHADE_FULL tokens. */
const SHADE_FULL = 10_000
const GREEN = [0x2e, 0xa0, 0x43]

/** hint()'s token rule by size, the sign kept: `-8.0K`, `661`. */
function tokens(n: number): string {
  return Math.abs(n) < 1000 ? String(n) : `${(n / 1000).toFixed(1)}K`
}

/** A JSON field as body text: a string or number as is, anything else `?`. */
function field(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '?'
}

/** The Doctor card's parse: Search, the last update attempt, each invalid entry `where — message (fix)`. */
export function doctorDetail(read: DoctorRead): Detail {
  const detail = (body: string): Detail => ({ key: 'doctor', title: 'Doctor', body, actions: [] })
  if ('error' in read) return detail(`not read: ${read.error}`)
  const { parsed } = read
  const invalid = parsed.invalid.map(one => `${one.where === '' ? '' : `${one.where} — `}${one.message}${one.fix === undefined ? '' : ` (${one.fix})`}`)
  return detail([`Search: ${parsed.search ?? '?'}`, `Last update attempt: ${parsed.update ?? '?'}`, ...invalid].join('\n'))
}

/** The last scan's summary.json: one `id · title · target · ~gain tok` line per proposal; no object
 *  with a proposals array is `not read: summary.json`. */
export function scanDetail(name: string, summaryText: string): Detail {
  const proposals = parseObject(summaryText)?.proposals
  const body = !Array.isArray(proposals)
    ? 'not read: summary.json'
    : proposals.length === 0
      ? 'none'
      : proposals
          .map((one: unknown) => (isObject(one) ? one : {}))
          .map(one => `${field(one.id)} · ${field(one.title)} · ${field(one.target)} · ~${field(one.gain_tokens_est)} tok`)
          .join('\n')
  return { key: 'scan', title: `Last scan ${name}`, body, actions: [] }
}

/** The last audit's proposals.json: one `id · title · target · ~gain tok · action` line per proposal;
 *  anything but an array is `not read: proposals.json`. */
export function auditDetail(name: string, text: string): Detail {
  let proposals: unknown
  try {
    proposals = JSON.parse(text)
  } catch {
    proposals = undefined
  }
  const body = !Array.isArray(proposals)
    ? 'not read: proposals.json'
    : proposals.length === 0
      ? 'none'
      : proposals
          .map((one: unknown) => (isObject(one) ? one : {}))
          .map(one => `${field(one.id)} · ${field(one.title)} · ${field(one.target)} · ~${field(one.gain_tokens_est)} tok · ${field(one.action)}`)
          .join('\n')
  return { key: 'audit', title: `Last audit ${name}`, body, actions: [] }
}

/** The last changelog check: its range, the installed version, then the Affects and Can use lists. */
export function changelogDetail(last: LastChangelog): Detail {
  const f = last.findings
  const list = (head: string, lines: string[]): string[] => (lines.length === 0 ? [`${head} none`] : [head, ...lines.map(line => `  ${line}`)])
  const body = [
    `Range: ${f.from ?? 'first run'}→${f.to}`,
    `Installed: ${f.installed}`,
    ...list('Affects this setup:', f.affects.map(one => `${one.version} · ${one.item} · ${one.impact} · ${one.action}`)),
    ...list('Can use:', f.leverage.map(one => `${one.version} · ${one.item} · ${one.how}`)),
  ]
  return { key: 'changelog', title: `Last changelog ${last.name}`, body: body.join('\n'), actions: [] }
}

/** The errors detail's caps: distinct messages shown per area, and characters per message. */
const ERRORS_PER_AREA = 5
const ERROR_CHARS = 160

/** The Deck card's Errors row, short enough to read: per area (the area with the newest entry first)
 *  `<area> ×N`, then per distinct message, the most frequent first (ties: the newest), `  ×n  last
 *  HH:MM  <message>` (local time, one line, cut at ERROR_CHARS), ERRORS_PER_AREA at most, then how many more. */
export function recentErrorsDetail(entries: readonly { time: string; area: string; message: string }[], ignored = false): Detail {
  const areas = new Map<string, Map<string, { n: number; last: Date }>>()
  const two = (n: number): string => String(n).padStart(2, '0')
  // Newest first: an area's and a message's first sight is its newest entry.
  for (const one of [...entries].sort((a, b) => Date.parse(b.time) - Date.parse(a.time))) {
    const folded = one.message.replace(/\s+/g, ' ').trim()
    const message = folded.length > ERROR_CHARS ? `${folded.slice(0, ERROR_CHARS - 1)}…` : folded
    const messages = areas.get(one.area) ?? new Map<string, { n: number; last: Date }>()
    areas.set(one.area, messages)
    const seen = messages.get(message)
    if (seen === undefined) messages.set(message, { n: 1, last: new Date(one.time) })
    else seen.n += 1
  }
  const body = [...areas].flatMap(([area, messages]) => {
    // A stable sort keeps the newest first among equal counts.
    const ranked = [...messages].sort((a, b) => b[1].n - a[1].n)
    const total = ranked.reduce((sum, [, one]) => sum + one.n, 0)
    const more = ranked.length - ERRORS_PER_AREA
    return [
      `${area} ×${total}`,
      ...ranked.slice(0, ERRORS_PER_AREA).map(([message, one]) => `  ×${one.n}  last ${two(one.last.getHours())}:${two(one.last.getMinutes())}  ${message}`),
      ...(more > 0 ? [`  … ${more} more messages`] : []),
    ]
  })
  return { key: 'errors-recent', title: 'Errors (last interval)', body: body.join('\n') || 'none', actions: problemActions(ignored), id: 'errors.recent' }
}

/** One check's lines as a person reads them: Problem, Cause, Fix; an empty part has no line. */
function checkLines(check: HealthCheck): string[] {
  return [`Problem: ${check.fact}`, ...(check.cause === '' ? [] : [`Cause: ${check.cause}`]), ...(check.fix === '' ? [] : [`Fix: ${check.fix}`])]
}

/** A Deck row's problem, titled by the row's label. */
export function checkDetail(label: string, check: HealthCheck, ignored = false): Detail {
  return { key: `check-${check.id}`, title: label, body: checkLines(check).join('\n'), actions: problemActions(ignored), id: check.id }
}

/** Every problem row of the Deck card in one detail: a block per row, a blank line apart. */
export function problemsDetail(rows: readonly { label: string; check: HealthCheck }[]): Detail {
  const body = rows.map(row => [row.label, ...checkLines(row.check).map(line => `  ${line}`)].join('\n')).join('\n\n')
  return { key: 'health-problems', title: `Deck problems (${rows.length})`, body, actions: ['recheck'] }
}

/** A written report's human .md as written, with its .json sibling; a report written before the
 *  sibling (its data in a fenced block) rendered from that block, its JSON `inside` the .md; a file
 *  that did not read is `not read: <path>`. */
export function reportDetail(label: string, path: string, text: string | undefined): Detail {
  const detail = (body: string, json?: string): Detail => ({ key: `report-${label}`, title: label, body, actions: [], files: json === undefined ? { text: path } : { text: path, json } })
  if (text === undefined) return detail(`not read: ${path}`)
  const parts = reportParts(text)
  // The pane's heading already shows the title: the .md's own `# ` line is dropped.
  if (parts.data === undefined) return detail(text.replace(/^# [^\n]*\n+/, ''), path.replace(/\.md$/, '.json'))
  return detail(renderReport(parts.title, parts.summary, parts.data), `inside ${path}`)
}

/** A script suggestion: the head, hint()'s numbers, last seen and the net saving, then the sample when there is one. */
export function suggestionDetail(s: Suggestion, sample: string | undefined): Detail {
  const body = [s.head, hint(s), `last seen ${s.last_seen}`, `net saving ~${tokens(netSaving(s))} tok`].join('\n')
  return { key: `suggestion-${s.id}`, title: 'Script suggestion', body: sample === undefined ? body : `${body}\n\n${sample}`, actions: ['make', 'reject'], id: s.id }
}

/** An unused made script: its path, uses and last use. */
export function unusedDetail(u: Unused): Detail {
  const body = `${u.path}\n${u.uses} use${u.uses === 1 ? '' : 's'} · last used ${u.last_used ?? 'never'}`
  return { key: `unused-${u.id}`, title: 'Unused script', body, actions: ['remove'], id: u.id }
}

/** One Errors row's groups (errorBody), titled by the row's label. */
export function errorsDetail(read: ErrorGroupsRead, kind: string, label: string): Detail {
  return { key: `errors-${kind}`, title: label, body: errorBody(read, kind), actions: [] }
}

/** A row's explanation (ROW_INFO, settings/info/*.md) as its detail: plain, so the pane draws only Back. */
export function infoDetail(key: string, label: string): Detail {
  return { key: `info-${key}`, title: label, body: ROW_INFO[key]!.text, actions: [], plain: true }
}

/** The draft Investigate types into the prompt box. */
export function investigateText(d: Detail): string {
  const files = d.files === undefined ? '' : `Report: ${d.files.text}${d.files.json === undefined ? '' : `\nJSON: ${d.files.json}`}\n\n`
  return `${d.title}\n\n${d.body}\n\n${files}Explain this and say what to fix; change nothing until I agree.`
}

/** A suggestion's 30-day tokens minus one Make. */
export function netSaving(s: Suggestion): number {
  return s.tokens - MAKE_COST
}

/** A row's shade by net saving: black to GREEN, linear (t = net / SHADE_FULL, clamped 0..1); net ≤ 0,
 *  NaN and Infinity are black. Black text from mid-green (t ≥ 0.5) up. */
export function savingShade(net: number): { bg: string; fg: 'white' | 'black' } {
  const t = net > 0 && Number.isFinite(net) ? Math.min(1, net / SHADE_FULL) : 0
  const bg = `#${GREEN.map(c => Math.round(c * t).toString(16).padStart(2, '0')).join('')}`
  return { bg, fg: t >= 0.5 ? 'black' : 'white' }
}

/** The detail the pane draws; undefined while none is open. */
let shown: Detail | undefined

export function openDetailState(d: Detail): void {
  shown = d
}

export function shownDetail(): Detail | undefined {
  return shown
}

export function clearDetail(): void {
  shown = undefined
}
