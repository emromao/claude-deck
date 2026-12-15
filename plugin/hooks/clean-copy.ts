// The clean copy of a mouse selection (0.35.0): the engine's copy-on-select (Ctrl+C too) writes
// the selected screen cells as drawn — the prompt bubble's margin, its padding spaces and the dim
// sent time included. This module polls the selection and, when it is new, overwrites the copy
// with a clean text: a recorded prompt row's own source text, else the selection stripped the
// structural way. With the engine's copy-on-select Off deck writes nothing: the person copies
// with their own key then. The poll starts from deck's session.start (one hook per event without
// a matcher), and register's UserMessage drawing records the prompt sources.
import { atom, read } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { DeckConfigValues } from '../types'
import { DEFAULT_CONFIG, watchConfig } from './config'
import { logError } from './health-log'

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)

// The poll's period while a selection is live, and while none is (nearly always: a slower poll costs less idle CPU).
export const TICK_MS = 50
export const IDLE_MS = 250
const MEMO_CAP = 500

// A prompt's source text by its row's requestId (UserMessage composer rows only): a reply's
// source is markdown and its screen text is not, so a reply's selection takes the structural
// clean. Bounded like register's own memos: an entry keeps its row's whole text.
const sources = new Map<string, string>()

/** Records a prompt row's source text, newest last and past the cap the oldest gone. */
export function noteSource(requestId: string, text: string): void {
  sources.delete(requestId)
  sources.set(requestId, text)
  for (const [old] of sources) {
    if (sources.size <= MEMO_CAP) break
    sources.delete(old)
  }
}

/** The prompt's source the clean maps a selection back to; none outside a recorded prompt row. */
export function sourceOf(requestId: string | undefined): string | undefined {
  return requestId === undefined ? undefined : sources.get(requestId)
}

// A sent time as stop.ts's clockText draws it (`6:12 PM`, `06:12`, `Fri 6:12 PM` on another day),
// after the row's padding columns, with the row's copy icon deck draws left of it (`⧉`, `#` with
// ASCII lines On; it can show with no time) and 1 space between the two. A line's own text can end
// like one (`meet at  10:30`), so with a known source the match first tries the selection with its
// times kept and only then stripped.
const SENT_TIME =
  /\s{2,}(?:[⧉#] )?(?:(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\s+)?\d{1,2}:\d{2}(?:\s?[AP]M)?\s*$|\s{2,}[⧉#]\s*$/

// A reply row's leading bullet plus its space (3 with the copy icon's grab column), on the
// selection's first line only: a later line's `* ` or `- ` is the reply's own markdown list. `* `
// is deck's only with ASCII lines On; Off, it is the reply's own markdown. shortcut: with ASCII On
// a reply's own leading `* ` still goes (the selection carries no column); upgrade when
// $.ui.selection() tells where it starts.
const BULLET = /^● {1,3}/
// The columns left of a reply's or a prompt's text on each of its rows.
const ROW_MARGIN = 2
// The timeline's gutter shapes (group.ts groupRows, resultRows), any indent before them: a result's
// connector with its first glyph (`├─┬`, `└──`), a later result row (`│ │`, `│ └`), the line, the end, a dot.
const TIMELINE_GUTTER = /^(\s*(?:[├└]─[┬─]|│ [│└]|[│└●►▼]))(?: |$)/
const ASCII_BULLET = /^[●*] {1,3}/

/** `text` with each whitespace run as one space, and where each of its characters sits in
 * `text`: the run's first and past-end offsets, a word character its own offsets. */
function collapse(text: string): { text: string; from: number[]; to: number[] } {
  const out: string[] = []
  const from: number[] = []
  const to: number[] = []
  let i = 0
  while (i < text.length) {
    if (/\s/.test(text[i]!)) {
      const start = i
      while (i < text.length && /\s/.test(text[i]!)) i++
      out.push(' ')
      from.push(start)
      to.push(i)
    } else {
      out.push(text[i]!)
      from.push(i)
      to.push(i + 1)
      i++
    }
  }
  return { text: out.join(''), from, to }
}

/** The selection stripped the structural way: trailing whitespace off every line, blank lines at
 * the edges dropped, the common indent off, a leading reply bullet off the first line and, with
 * it, the later lines' hanging indent. `times` keeps the trailing sent times (a first try for the
 * source match, whose line may really end like a time); false strips them first; `'first'` strips
 * them off the first line only — the row's own time and icon sit there, and no other line has
 * them. `bullet` keeps the first line's leading `* ` or `● ` (a source match's first try: a
 * prompt's own text can start with a markdown bullet). */
function bareOf(sel: string, times: boolean | 'first', bullet = false, ascii = false): string {
  const lines = sel
    .split('\n')
    .map((line, i) => (times === true || (times === 'first' && i > 0) ? line : line.replace(SENT_TIME, '')))
    .map(line => line.replace(/\s+$/, ''))
  // The timeline's gutter (group.ts): every non-blank line past the first carries it (the first can
  // start mid-row) and turns to spaces of its width, so a result's rows keep their columns. A table
  // row ends in `│`, a tree nests a box glyph under its `│`: either keeps the selection as it is.
  // shortcut: the ASCII gutter `| ` stays, it reads like a markdown table; upgrade when the selection tells its column.
  // shortcut: a flat tree (`├── a`, `└── b`, no nesting) loses its glyphs; upgrade when one is reported.
  const gutterOf = (line: string): number => {
    const m = TIMELINE_GUTTER.exec(line)
    if (m === null || /^\s+[├└│┬]/.test(line.slice(m[1]!.length))) return 0
    return line.trim() === '│' || !line.endsWith('│') ? m[1]!.length : 0
  }
  const rest = lines.slice(1).filter(line => line.trim() !== '')
  if (rest.length > 0 && rest.every(line => gutterOf(line) > 0)) {
    for (let i = 0; i < lines.length; i++) {
      const width = gutterOf(lines[i]!)
      lines[i] = (' '.repeat(width) + lines[i]!.slice(width)).replace(/\s+$/, '')
    }
  }
  while (lines.length > 0 && lines[0]!.trim() === '') lines.shift()
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop()
  let indent = Infinity
  for (const line of lines) {
    if (line.trim() === '') continue
    indent = Math.min(indent, line.length - line.trimStart().length)
  }
  if (!Number.isFinite(indent)) return ''
  let out = lines.map(line => line.slice(indent)).join('\n')
  // Under the 2-column row margin the selection started inside a row (mid-row, or 1 column into the
  // margin) while the later lines keep their own margin, or it started at a reply's bullet and they
  // keep its hang: their common indent goes from the later lines only.
  if (indent < ROW_MARGIN) {
    let hang = Infinity
    for (const line of out.split('\n').slice(1)) {
      if (line.trim() === '') continue
      hang = Math.min(hang, line.length - line.trimStart().length)
    }
    if (Number.isFinite(hang) && hang > 0) {
      const rest = out.split('\n')
      out = [rest[0]!, ...rest.slice(1).map(line => line.slice(hang))].join('\n')
    }
  }
  // `^` without the m flag: the bullet goes from the first line only.
  return bullet ? out : out.replace(ascii ? ASCII_BULLET : BULLET, '')
}

/** `text`'s cleaned form found in `source` with both texts' whitespace runs as one space, mapped
 * back to the source's own slice — its real line breaks; none when it does not lie in it. */
function inSource(text: string, source: string): string | undefined {
  if (text === '') return undefined
  const left = collapse(text)
  const right = collapse(source)
  const at = right.text.indexOf(left.text)
  return at < 0 || right.text.indexOf(left.text, at + 1) >= 0 ? undefined : source.slice(right.from[at], right.to[at + left.text.length - 1])
}

/**
 * A selection's clean text. The structural clean: the dim sent time off every line, trailing
 * whitespace trimmed, blank lines at the edges dropped, the lines' common indent off, a leading
 * reply bullet off the first line (`* ` only with `ascii`, ASCII lines On) and the later lines' hanging indent with it. With the prompt's
 * `source`, the cleaned selection is found in the source with both texts' whitespace runs as one
 * space, and the match comes back as the source's own slice — its real line breaks; the match
 * tries the selection with its times kept first (a source line can really end like a time), then
 * only the first line's time and icon stripped (the row's own time sits there, a pasted time can
 * sit deeper), then every line stripped; the three tries run first with the first line's leading
 * bullet kept (a prompt's own `* `), then without it; no match keeps the structural clean.
 */
export function clean(sel: string, source?: string, ascii = false): string {
  const stripped = bareOf(sel, false, false, ascii)
  if (source === undefined) return stripped
  return (
    inSource(bareOf(sel, true, true), source) ??
    inSource(bareOf(sel, 'first', true), source) ??
    inSource(bareOf(sel, false, true), source) ??
    inSource(bareOf(sel, true, false, ascii), source) ??
    inSource(bareOf(sel, 'first', false, ascii), source) ??
    inSource(stripped, source) ??
    stripped
  )
}

// The engine's copy-on-select row's live value, as stored.ts reads a /config row: what the menu
// would draw now. Unset (a successful list with no row) is its default, On; a failed read is Off
// for this tick, so a person's Off never gets a copy on a transient failure.
async function copyOnSelect($: EngineInterface): Promise<boolean> {
  const rows = await $.config.list().catch(() => undefined)
  if (rows === undefined) return false
  const row = rows.find(one => one.key === 'copyOnSelect')
  return row === undefined || row.value !== false
}

const REWRITE_MS = 3000

let lastRaw = ''
let lastRequestId: string | undefined
let lastSeenAt = 0
let timer: { cancel(): void } | undefined
// The running poll's number: a timer of a replaced poll arms no next one.
let polls = 0

async function tick($: EngineInterface): Promise<void> {
  // The selection first: an idle tick (no selection, nearly every tick) makes 1 engine call, not
  // 3. The 2 config reads cost an idle session about 4% CPU at 20 ticks a second.
  const s = await $.ui.selection()
  if (s === undefined || s.text === '') {
    lastRaw = ''
    return
  }
  const values = (await read($, CONFIG)).values
  if (values['layout.cleanCopy'] !== true) return
  if (!(await copyOnSelect($))) return
  const now = await $.clock.now()
  if (s.text === lastRaw && s.requestId === lastRequestId) {
    // shortcut: a drag paused >3 s before release still leaves the raw copy; upgrade when the API
    // exposes the drag state. The engine writes its raw copy at mouse-up, so while the text stays
    // the same the clean copy is rewritten every tick for 3 s from its first sight — the engine's
    // later write loses — and never after, so no later copy of the person's is overwritten.
    if (now - lastSeenAt >= REWRITE_MS) return
  } else {
    lastRaw = s.text
    lastRequestId = s.requestId
    lastSeenAt = now
  }
  const out = clean(s.text, sourceOf(s.requestId), values['layout.ascii'] === true)
  if (out !== s.text && out !== '') await $.ui.copy({ text: out })
}

/** Arms the poll, replacing a running one. Each tick arms the next: TICK_MS after one that saw a
 * live selection, else IDLE_MS. */
function start($: EngineInterface): void {
  timer?.cancel()
  const mine = ++polls
  const arm = (ms: number): void => {
    timer = $.clock.after(ms, () =>
      void tick($)
        .catch(err => logError($, `deck: the clean copy: ${err}`))
        .finally(() => {
          if (mine === polls) arm(lastRaw === '' ? IDLE_MS : TICK_MS)
        }),
    )
  }
  arm(IDLE_MS)
}

function stop(): void {
  timer?.cancel()
  timer = undefined
  polls++
  lastRaw = ''
}

function onConfig($: EngineInterface, values: DeckConfigValues): void {
  try {
    if (values['layout.cleanCopy'] === true) start($)
    else stop()
  } catch (err) {
    logError($, `deck: the clean copy: ${err}`)
  }
}

/** From deck's session.start: a timer started while drawing stops with that drawing, so like the
 * card's and thumbnails' this one arms here. The poll runs only while the row is On: session.start
 * reads the row once, and each config load or save starts or stops it, on this session.start's
 * `$` whichever hook loaded or saved. Never rejects; a failed read is logged and leaves the poll
 * stopped. */
export async function startCleanCopy($: EngineInterface): Promise<void> {
  watchConfig('clean-copy', values => onConfig($, values))
  try {
    onConfig($, (await read($, CONFIG)).values)
  } catch (err) {
    logError($, `deck: the clean copy: ${err}`)
  }
}
