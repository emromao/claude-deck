// The health and economy reports as a human reads them: a short digest of the report's data (the
// checks, versions, error and hook-exit counts, state folders; the economy report's to-do list, per-day costs, top
// sessions, feature savings, keepalive modes, cache rebuilds, start-context charts, settings and accuracy figures), never a JSON
// block, in tables that also align as plain text, the other keys named as in the JSON file; the parse of
// a written report (its title, summary lines and, in a file written before the .json sibling, its fenced
// JSON block); the newest report of a kind by its file name's time. Pure: no $ call.
import { isObject } from './config'
import type { ReportKind } from './reports'
import { textWidth } from './width'

const MARKS: Readonly<Record<string, string>> = { pass: '✓', problem: '✗' }
/** The top sessions by cost the digest shows. */
const TOP_SESSIONS = 5
/** The error areas and hooks a count line names; the rest are `+N more`. */
const TOP_NAMES = 5
/** Below this many clean pairs the economy report uses its fallback ratio (RATIO_MIN_PAIRS in economy-report.py). */
const RATIO_MIN_PAIRS = 50
/** The run time from which when-on.sh logs a passing hook (its SLOW_MS). */
const SLOW_HOOK_MS = 1000

type Scalar = string | number | boolean | null
type Data = Record<string, unknown>
const isScalar = (value: unknown): value is Scalar => value === null || ['string', 'number', 'boolean'].includes(typeof value)

/** A scalar on one line: null is `none`, a newline a space. */
const flat = (value: Scalar): string => (value === null ? 'none' : String(value).replace(/\s*\n\s*/g, ' '))
const text = (value: unknown): string => (isScalar(value) ? flat(value) : '?')

const rows = (value: unknown): Data[] => (Array.isArray(value) ? value.map(one => (isObject(one) ? one : {})) : [])
const object = (value: unknown): Data => (isObject(value) ? value : {})
const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
/** A number with thousands commas, `digits` decimals (2 at most: the comma rule would reach a longer fraction). */
const group = (n: number, digits = 0): string => n.toFixed(digits).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
/** `$1,543.00`, a negative `-$14.82`. */
function money(value: unknown): string {
  const whole = group(Math.abs(num(value)), 2)
  return `${num(value) < 0 && whole !== '0.00' ? '-' : ''}$${whole}`
}
/** A count in K, M or B with 1 decimal from 1000 up, a negative with its sign: `633.0M`, `-1.5M`. */
function short(n: number): string {
  const size = Math.abs(n)
  // The unit by the value as shown: 999,950 rounds to 1000.0K, so it is 1.0M.
  const shown = (by: number): number => Number((size / by).toFixed(by === 1 ? 0 : 1))
  const [unit, by] = size >= 1e9 || shown(1e6) >= 1000 ? ['B', 1e9] : size >= 1e6 || shown(1e3) >= 1000 ? ['M', 1e6] : size >= 1e3 || shown(1) >= 1000 ? ['K', 1e3] : ['', 1]
  return unit === '' ? String(Math.round(n)) : `${(n / by).toFixed(1)}${unit}`
}
const tokens = (row: Data): string => short(num(row.input) + num(row.output) + num(row.cache_read) + num(row.cache_write))
const count = (value: unknown): string => group(num(value))
/** A saving cell: `n/a` for a feature with no measurement, so it never reads as a measured 0. */
const measured = (value: unknown, show: (n: number) => string): string => (isNumber(value) ? show(value) : 'n/a')
/** Lines after a blank line, none for no lines: a list right under a table stays out of the table. */
const under = (lines: readonly string[]): string[] => (lines.length === 0 ? [] : ['', ...lines])

/** A markdown table that also aligns as plain text: each cell padded to its column's width in screen columns, the
 *  `right` columns (numbers) right-aligned; a | in a cell escaped, a newline a space. */
function table(head: readonly string[], cells: readonly (readonly string[])[], right: readonly number[] = []): string[] {
  const all = [head, ...cells].map(one => head.map((_, at) => flat(one[at] ?? '').replace(/\|/g, '\\|')))
  const width = head.map((_, at) => Math.max(...all.map(one => textWidth(one[at]!))))
  const pad = (cell: string, at: number): string => {
    const gap = ' '.repeat(width[at]! - textWidth(cell))
    return right.includes(at) ? gap + cell : cell + gap
  }
  const line = (one: readonly string[]): string => `| ${one.map(pad).join(' | ')} |`
  const rule = `|${width.map((size, at) => (right.includes(at) ? `${'-'.repeat(size + 1)}:` : '-'.repeat(size + 2))).join('|')}|`
  return [line(all[0]!), rule, ...all.slice(1).map(line)]
}

/** `- N <what>: name ×n, …` by count, the most first; past TOP_NAMES `+N more`. */
function counts(names: readonly string[], what: string): string {
  const by = new Map<string, number>()
  for (const name of names) by.set(name, (by.get(name) ?? 0) + 1)
  const top = [...by].sort((a, b) => b[1] - a[1])
  const named = top.slice(0, TOP_NAMES).map(([name, n]) => `${name} ×${n}`)
  if (top.length > TOP_NAMES) named.push(`+${top.length - TOP_NAMES} more`)
  return `- ${names.length} ${what}${named.length === 0 ? '' : `: ${named.join(', ')}`}`
}

/** The health checks: `✓/✗/· id — fact`, a problem's cause and fix under it. */
function checkLines(checks: unknown): string[] {
  return rows(checks).flatMap(check => {
    const head = `- ${MARKS[text(check.status)] ?? '·'} ${text(check.id)} — ${text(check.fact)}`
    return check.status === 'problem' ? [head, `  - cause: ${text(check.cause)}`, `  - fix: ${text(check.fix)}`] : [head]
  })
}

/** The state folders (reports.ts stateOf), the biggest first. */
function stateLines(value: unknown): string[] {
  const list = rows(value).sort((a, b) => num(b.size) - num(a.size))
  const size = (n: number): string => `${short(n)}B`
  return [
    ...table(
      ['folder', 'owner', 'size', 'files', 'age limit (days)', 'sweep', 'would go'],
      list.map(one => [text(one.folder), text(one.owner), measured(one.size, size), measured(one.files, count), text(one.days), text(one.sweep), measured(one.expired, count)]),
      [2, 3, 6],
    ),
    ...under(list.some(one => num(one.expired) > 0) ? ['report rows delete nothing: "would go" counts the files over the age.'] : []),
  ]
}

function topSessions(value: unknown): string[] {
  const all = rows(value)
  const top = [...all].sort((a, b) => num(b.cost) - num(a.cost)).slice(0, TOP_SESSIONS)
  const when = (one: unknown): string => (typeof one === 'string' ? one.slice(5, 16).replace('T', ' ') : '?')
  const project = (one: unknown): string => (typeof one === 'string' ? one.split('/').pop() || one : '?')
  return [
    `- ${top.length} of ${all.length} sessions`,
    '',
    ...table(['start', 'project', 'model', 'cost', 'turns'], top.map(one => [when(one.start), project(one.project), text(one.model), money(one.cost), count(one.turns)]), [3, 4]),
  ]
}

/** The feature method order of the registry table: measured first, state-only last. */
const METHOD_ORDER: readonly string[] = ['measured', 'estimated', 'upper-bound', 'cost-only', 'state-only']

/** The old features value (an object keyed by feature name) as lines. */
function featureUses(value: unknown): string[] {
  return isObject(value) ? Object.entries(value).map(([name, one]) => `- ${name}: ${num(object(one).n)} uses, ~${short(num(object(one).est_tokens_saved))} tokens saved`) : []
}

/** `- names: note`, 1 line per distinct non-empty note; the rows that share a note are named together. */
function noteLines(list: readonly Data[]): string[] {
  const labels = new Map<string, string[]>()
  for (const one of list) {
    const why = typeof one.note === 'string' ? flat(one.note.trim()) : ''
    if (why !== '') labels.set(why, [...(labels.get(why) ?? []), text(one.label)])
  }
  return [...labels].map(([why, names]) => `- ${names.join(', ')}: ${why}`)
}

const settingRows = (value: unknown): Data[] => rows(value).filter(one => one.method === 'state-only')

/** The registry rows to act on: an advice other than `keep…` or `no measurement…` (the full advice). */
function toDo(value: unknown): string[] {
  const act = (advice: unknown): boolean => typeof advice === 'string' && !advice.startsWith('keep') && !advice.startsWith('no measurement')
  return rows(value).filter(one => act(one.advice)).map(one => `- ${text(one.label)}: ${text(one.advice)}`)
}

/** The registry rows with a measurement method: a table by USD saved, null last, then the method
 *  order; the advice cell its verdict word (To do holds the full advice); the notes under it. */
function featureSavings(value: unknown): string[] {
  const rank = (one: Data): number => {
    const at = METHOD_ORDER.indexOf(text(one.method))
    return at < 0 ? METHOD_ORDER.length : at
  }
  const usd = (one: Data): number | null => (isNumber(one.usd_saved) ? one.usd_saved : null)
  const saved = rows(value).filter(one => one.method !== 'state-only').sort((a, b) => {
    const ua = usd(a)
    const ub = usd(b)
    if (ua === null && ub === null) return rank(a) - rank(b)
    if (ua === null) return 1
    if (ub === null) return -1
    return ub - ua || rank(a) - rank(b)
  })
  const verdict = (advice: unknown): string => text(advice).split(':')[0]!
  return [
    ...table(
      ['feature', 'state', 'method', 'events', 'tokens saved', 'USD saved', 'advice'],
      saved.map(one => [text(one.label), text(one.state), text(one.method), count(one.n), measured(one.tokens_saved, short), measured(one.usd_saved, money), verdict(one.advice)]),
      [3, 4, 5],
    ),
    ...under(noteLines(saved)),
  ]
}

/** The state-only registry rows: setting, state, events; the note of a setting with events under it. */
function settingLines(value: unknown): string[] {
  const list = settingRows(value)
  return [...table(['setting', 'state', 'events'], list.map(one => [text(one.label), text(one.state), count(one.n)]), [2]), ...under(noteLines(list.filter(one => num(one.n) > 0)))]
}

/** What each keepalive mode name means (replay.py keepalive_mode). */
const MODE_LEGEND: readonly string[] = [
  'A: 1h cache, no pings. B0: 5m cache, no pings. B: 5m cache, pings paid from a savings ledger.',
  'n4: balanced+compact, no pings in mid-turn gaps. short, balanced, aggressive, max: 5m cache, pings inside the profile window.',
  '1h:<profile>: 1h cache with pings. +compact: compact at stop on a cold return.',
]

function keepaliveLines(value: unknown): string[] {
  if (!isObject(value)) return []
  const ran = text(value.ran)
  const modes = rows(value.modes)
  const current = isObject(value.current) ? [value.current] : []
  const suggest = isObject(value.suggest) && typeof value.suggest.mode === 'string' ? value.suggest : undefined
  return [
    `- ${text(value.verdict)}`,
    ...(suggest === undefined ? [] : [`- suggestion: ${suggest.mode}, ${num(suggest.saving_pct).toFixed(1)}% below ${ran}`]),
    ...(modes.length === 0
      ? []
      : [
          '',
          ...table(
            ['mode', 'USD', 'pings', 'cold sends', 'compactions'],
            [...current, ...modes].map(one => [text(one.mode) === ran ? `${ran} (ran)` : text(one.mode), money(one.usd), count(one.pings), count(one.cold), count(one.compactions)]),
            [1, 2, 3, 4],
          ),
          '',
          ...MODE_LEGEND,
        ]),
  ]
}

/** The main sessions' cache rebuilds (replay.py cache_rebuilds): 1 row per cause with a rebuild, its
 *  extra USD the rewrite over the same tokens read from the cache, its share of the main sessions' cost. */
function rebuildLines(value: unknown): string[] {
  const block = object(value)
  const main = num(block.main_usd)
  const causes = Object.entries(object(block.causes))
    .map(([cause, one]) => [cause, object(one)] as const)
    .filter(([, one]) => num(one.n) > 0)
  if (causes.length === 0) return ['- no cache rebuild in the window']
  const cells = causes.map(([cause, one]) => {
    const extra = num(one.usd) - num(one.usd_warm)
    return [cause, count(one.n), short(num(one.tokens)), money(extra), main > 0 ? `${((extra / main) * 100).toFixed(1)}%` : 'n/a']
  })
  return table(['cause', 'rebuilds', 'tokens rewritten', 'extra USD', 'share of main spend'], cells, [1, 2, 3, 4])
}

/** The start-context charts as the banner hook draws them, fenced so they keep their columns, then its alerts. */
function startLines(value: unknown): string[] {
  const strings = (one: unknown): string[] => (Array.isArray(one) ? one.filter((line): line is string => typeof line === 'string') : [])
  const chart = isObject(value) ? strings(value.lines) : []
  return [...(chart.length === 0 ? [] : ['```text', ...chart, '```']), ...(isObject(value) ? strings(value.alerts) : [])]
}

/** The data keys the Report accuracy table reads. */
const ACCURACY_KEYS: readonly string[] = ['reconciliation', 'replay_fidelity', 'actual_replay', 'chars_per_token', 'ratio_pairs', 'logs_at_cap', 'unplaced_lines', 'fast_unpriced']

/** How far the USD figures hold: Claude Code's own cost beside the report's, the replay fidelity, the
 *  tool-result ratio and the log gaps; the cost-state note under it. */
function accuracyLines(data: Data): string[] {
  const recon = object(data.reconciliation)
  const fidelity = object(data.replay_fidelity)
  const replay = object(data.actual_replay)
  const gap = isNumber(recon.gap_pct) ? `${recon.gap_pct.toFixed(1)}% apart` : 'gap undefined'
  const pairs = num(data.ratio_pairs)
  const capped = num(data.logs_at_cap)
  const cells = [
    ["Claude Code's own cost", isNumber(recon.claude_cost) ? `${money(recon.claude_cost)}, report ${money(recon.report_cost)}, ${gap}` : 'unavailable'],
    ['sessions with cost-state', `${count(recon.sessions_with_cost_state)} of ${count(recon.sessions)}, ${count(recon.sessions_before_window)} that start before the window left out`],
    ...['main', 'subagent'].map(kind => {
      const one = object(fidelity[kind])
      return [`replay fidelity, ${kind}`, `${isNumber(one.share) ? `${(one.share * 100).toFixed(1)}%` : 'unknown'} hit/miss matches, ${count(one.calls)} calls in ${count(one.files)} files`]
    }),
    ['replay over 2% from actual', `${count(replay.outside_2pct)} of ${count(replay.priced_files)} files`],
    ['tool-result ratio', `${num(data.chars_per_token).toFixed(3)} chars/token, ${count(pairs)} clean pairs${pairs < RATIO_MIN_PAIRS ? ` (fallback below ${RATIO_MIN_PAIRS} pairs)` : ''}`],
    ['economy logs at the line cap', `${count(capped)}${capped > 0 ? ' (their features are a sample)' : ''}`],
    ['unplaced saving lines', `${count(data.unplaced_lines)} (tokens kept, no USD)`],
    ['fast calls with no fast price', count(data.fast_unpriced)],
  ]
  return [...table(['measure', 'value'], cells), ...under(typeof recon.note === 'string' ? [`- cost-state: ${flat(recon.note)}`] : [])]
}

/** One section: its heading, the data keys it shows (it shows when the first is present and `when`
 *  holds for that value), and its lines from the whole data. */
type Section = { head: string; keys: readonly string[]; when?: (value: unknown) => boolean; lines: (data: Data) => string[] }

/** The sections in report order: the health report's, then the economy report's. A key no section
 *  shows is named in the closing `More in the JSON file` line. */
const SECTIONS: readonly Section[] = [
  { head: 'Checks', keys: ['checks'], lines: data => checkLines(data.checks) },
  { head: 'Versions', keys: ['versions'], lines: data => Object.entries(object(data.versions)).map(([name, one]) => `- ${name}: ${text(one)}`) },
  { head: 'Errors (last 200 log lines)', keys: ['errors'], lines: data => [counts(rows(data.errors).map(one => text(one.area)), 'errors')] },
  {
    head: 'Hook exits (last 200 log lines)',
    keys: ['hookExits'],
    lines: data => {
      const exits = rows(data.hookExits)
      const slow = exits.filter(one => num(one.ms) >= SLOW_HOOK_MS)
      return [
        `- ${exits.length} exits`,
        counts(exits.filter(one => one.exit !== 0).map(one => text(one.hook)), 'non-zero'),
        ...(slow.length === 0 ? [] : [`${counts(slow.map(one => text(one.hook)), 'took 1 s or more')}; the longest ${(Math.max(...slow.map(one => num(one.ms))) / 1000).toFixed(1)} s`]),
      ]
    },
  },
  { head: 'Unread commands (last 200 log lines)', keys: ['unreadCommands'], lines: data => [counts(rows(data.unreadCommands).map(one => text(one.reason)), 'unread')] },
  { head: 'State folders', keys: ['state'], lines: data => stateLines(data.state) },
  { head: 'To do', keys: ['features'], when: Array.isArray, lines: data => toDo(data.features) },
  { head: 'Checks', keys: ['success_checks'], lines: data => (Array.isArray(data.success_checks) ? data.success_checks.map(one => `- ${text(one)}`) : []) },
  {
    head: 'Per day',
    keys: ['per_day'],
    lines: data => table(['day', 'cost', 'tokens', 'turns', 'API errors'], rows(data.per_day).map(one => [text(one.day), money(one.cost), tokens(one), count(one.turns), count(one.api_errors)]), [1, 2, 3, 4]),
  },
  { head: 'Top sessions by cost', keys: ['sessions'], lines: data => topSessions(data.sessions) },
  { head: 'Savings by feature (API list price)', keys: ['features'], when: value => rows(value).some(one => one.method !== 'state-only'), lines: data => featureSavings(data.features) },
  { head: 'Features', keys: ['features'], when: value => !Array.isArray(value), lines: data => featureUses(data.features) },
  { head: 'Keepalive', keys: ['keepalive'], lines: data => keepaliveLines(data.keepalive) },
  { head: 'Cache rebuilds (main sessions)', keys: ['cache_rebuilds'], lines: data => rebuildLines(data.cache_rebuilds) },
  { head: 'Start context', keys: ['start_context'], lines: data => startLines(data.start_context) },
  { head: 'Settings with no measurement', keys: ['features'], when: value => settingRows(value).length > 0, lines: data => settingLines(data.features) },
  { head: 'Report accuracy', keys: ACCURACY_KEYS, lines: accuracyLines },
]

/** The keys the economy summary lines already show. */
const IN_SUMMARY: readonly string[] = ['savings', 'tokens_total', 'savings_tokens']
/** The keys the Window line shows. */
const WINDOW_KEYS: readonly string[] = ['days', 'generated', 'tz', 'usd_basis', 'elapsed_s']

/** `Window: 7 days to 2026-11-13 14:31 UTC (local -03). USD at API list price. Built in 121 s.`; undefined with no `generated`. */
function windowLine(data: Data): string | undefined {
  if (typeof data.generated !== 'string') return undefined
  const local = typeof data.tz === 'string' ? ` (local ${data.tz})` : ''
  const basis = typeof data.usd_basis === 'string' ? ` USD at ${data.usd_basis}.` : ''
  const took = isNumber(data.elapsed_s) ? ` Built in ${Math.round(data.elapsed_s)} s.` : ''
  // economy-report.py writes `generated` in UTC.
  return `Window: ${num(data.days)} days to ${data.generated.slice(0, 16).replace('T', ' ')} UTC${local}.${basis}${took}`
}

/** A report as markdown: `# title`, the summary as a list, the Window line, one `## heading` per
 *  shown section, then the keys no section shows, named as in the JSON file. */
export function renderReport(title: string, summary: readonly string[], data: unknown): string {
  const all: Data = isObject(data) ? data : { data }
  const shown = new Set<string>(IN_SUMMARY)
  const sections = SECTIONS.flatMap(section => {
    const value = all[section.keys[0]!]
    if (value === undefined || !(section.when?.(value) ?? true)) return []
    for (const key of section.keys) shown.add(key)
    const lines = section.lines(all)
    return [`## ${section.head}`, '', ...(lines.length === 0 ? ['- none'] : lines), '']
  })
  const window = windowLine(all)
  if (window !== undefined) for (const key of WINDOW_KEYS) shown.add(key)
  const rest = Object.keys(all).filter(key => !shown.has(key))
  const more = rest.length === 0 ? [] : [`More in the JSON file: ${rest.join(', ')}.`, '']
  return [`# ${title}`, '', ...summary.map(line => `- ${flat(line)}`), '', ...(window === undefined ? [] : [window, '']), ...sections, ...more].join('\n')
}

/** A written report's title, its summary lines (the `- ` list under the title), and the data of a
 *  fenced ```json block when it has one (a report written before the .json sibling). */
export function reportParts(text: string): { title: string; summary: string[]; data?: unknown } {
  const lines = text.split('\n')
  const title = lines[0]?.startsWith('# ') ? lines[0].slice(2) : ''
  const start = lines.findIndex((line, at) => at > 0 && line.startsWith('- '))
  const end = start < 0 ? start : lines.findIndex((line, at) => at > start && !line.startsWith('- '))
  const summary = start < 0 ? [] : lines.slice(start, end < 0 ? undefined : end).map(line => line.slice(2))
  const open = text.indexOf('```json\n')
  const close = text.lastIndexOf('\n```')
  if (open < 0 || close <= open) return { title, summary }
  try {
    return { title, summary, data: JSON.parse(text.slice(open + 8, close)) as unknown }
  } catch {
    return { title, summary }
  }
}

/** A report row's short result: health its problem count (`2 problems`, `no problem`), economy its headline. */
export function reportShort(kind: ReportKind, text: string): string {
  const { summary } = reportParts(text)
  return kind === 'health' ? (summary[1] ?? '').split(':')[0]! : (summary[0] ?? '')
}

/** The newest `<kind>-<host>-YYYYMMDD-HHMM.md` or `…-YYYYMMDD-HHMMSS-<n>.md` among `names` by the time in
 *  its name, then `n` (any host); undefined for none. */
export function newestReport(names: readonly string[], kind: ReportKind): string | undefined {
  const pattern = new RegExp(`^${kind}-.+-(\\d{8}-\\d{4})(?:(\\d{2})-(\\d+))?\\.md$`)
  // A name without seconds sorts first in its minute: its `-` is below any digit.
  const stamp = (name: string): string => {
    const m = pattern.exec(name)
    return m === null ? '' : `${m[1]}${m[2] ?? ''}-${(m[3] ?? '').padStart(9, '0')}`
  }
  return names.filter(name => stamp(name) !== '').reduce<string | undefined>((best, name) => (best === undefined || stamp(name) > stamp(best) ? name : best), undefined)
}
