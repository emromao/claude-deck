// An open tool group, drawn by the mod row by row. The engine's own drawing writes spaces over
// the column of the second line on each result's ⎿ row and gives its rows no onScreen, so a
// line under or over it breaks or slides; rows the mod lays out itself keep both lines whole.

import { cut } from './grid'
import { expandTabs, graphemes, graphemeWidth, isPlain, takeColumns, textWidth } from './width'

/** A message as `$.session.messages({ as: 'api' })` gives it: its blocks in order. */
export type ApiBlock = {
  type: string
  thinking?: string
  text?: string
  id?: string
  name?: string
  input?: unknown
  tool_use_id?: string
  content?: unknown
  is_error?: boolean
}
export type ApiMessage = { role: string; content: readonly ApiBlock[] }

export type GroupItem =
  | { kind: 'thinking'; text: string }
  | { kind: 'call'; id: string; tool: string; input: Record<string, unknown>; result?: string; isError: boolean }

/** One screen row of an open group: the second line's two columns, then the text. */
export type Row = {
  gutter: string
  text: string
  kind: GroupItem['kind'] | 'result'
  first: boolean
  id?: string
  /** A thinking row's item in its group: the rows of one thinking block light together. */
  item?: number
  isError?: boolean
}

const HEADER_LINES = 6
const RESULT_LINES = 40
// The columns of a question an AskUserQuestion row shows: a non-Bash row's Text does not
// truncate in its Button (the whole input wrapped over several rows).
const ASK_CHARS = 50

/** An AskUserQuestion's result as text: each question, then its answer; undefined with none. */
export function askedText(output: unknown): string | undefined {
  const { questions, answers } = (typeof output === 'object' && output !== null ? output : {}) as {
    questions?: { question?: unknown }[]
    answers?: Record<string, unknown>
  }
  if (!Array.isArray(questions) || questions.length === 0) return undefined
  return questions
    .map(({ question }) => {
      const answer = answers?.[String(question)]
      return `${question}\n→ ${typeof answer === 'string' && answer !== '' ? answer : '(no answer)'}`
    })
    .join('\n\n')
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return withoutReminders(content)
  if (!Array.isArray(content)) return ''
  return withoutReminders(content.map(block => (typeof block?.text === 'string' ? block.text : '')).join('\n'))
}

/** The text without the <system-reminder> blocks the harness appends to a result; a tag mid-output stays. */
function withoutReminders(text: string): string {
  let out = text
  while (out.trimEnd().endsWith('</system-reminder>')) {
    const at = out.lastIndexOf('<system-reminder>')
    if (at < 0) break
    out = out.slice(0, at).trimEnd()
  }
  return out
}

/**
 * A read's blocks in order, where each call's tool_use sits in them, each call's result and where
 * each trimmed assistant text sits (newest message, first in it): every row drawn reads these, so
 * they are built once per read (a read is a new array).
 */
type ApiIndex = { blocks: ApiBlock[]; uses: Map<string, number>; results: Map<string, ApiBlock>; texts: Map<string, { m: number; at: number }> }
const indexes = new WeakMap<readonly ApiMessage[], ApiIndex>()

function indexOf(api: readonly ApiMessage[]): ApiIndex {
  let index = indexes.get(api)
  if (index !== undefined) return index
  index = { blocks: [], uses: new Map(), results: new Map(), texts: new Map() }
  for (let m = 0; m < api.length; m++) {
    const message = api[m]!
    const found = new Set<string>()
    message.content.forEach((block, at) => {
      if (block.type === 'tool_use' && block.id !== undefined && !index!.uses.has(block.id)) index!.uses.set(block.id, index!.blocks.length)
      // The newest message with a result wins, its first such block.
      if (block.type === 'tool_result' && block.tool_use_id && !found.has(block.tool_use_id)) {
        found.add(block.tool_use_id)
        index!.results.set(block.tool_use_id, block)
      }
      const text = block.type === 'text' ? block.text?.trim() : undefined
      if (message.role === 'assistant' && text !== undefined && index!.texts.get(text)?.m !== m) index!.texts.set(text, { m, at })
      index!.blocks.push(block)
    })
  }
  indexes.set(api, index)
  return index
}

/**
 * The text of call `id`'s result in the messages: undefined while they do not hold it, null when it
 * holds a block that is not text (an image).
 */
function resultOf(api: readonly ApiMessage[], id: string): string | null | undefined {
  const block = indexOf(api).results.get(id)
  if (block === undefined) return undefined
  if (Array.isArray(block.content) && block.content.some(item => item?.type !== 'text')) return null
  return resultText(block.content)
}

/** A created file as the engine shows it: "Wrote <n> lines to <path>", then its lines numbered. */
export function createdText(filePath: string, content: string): string {
  const lines = content.replace(/\n$/, '').split('\n')
  const pad = String(lines.length).length
  return [`Wrote ${lines.length} lines to ${filePath}`, ...lines.map((line, i) => `${String(i + 1).padStart(pad)} ${line}`)].join('\n')
}

/**
 * The text the mod draws for a standalone result, null where the engine draws it (a diff keeps
 * its colours, an image its own row) and undefined while the messages do not hold it yet.
 */
export function ownResult(tool: string, output: unknown, api: readonly ApiMessage[], id: string): string | null | undefined {
  const out = (typeof output === 'object' && output !== null ? output : {}) as Record<string, unknown>
  switch (tool) {
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return null
    case 'Write':
      return out.type === 'create' && typeof out.filePath === 'string' && typeof out.content === 'string' ? createdText(out.filePath, out.content) : null
    case 'Bash':
      if (out.isImage === true) return null
      if (typeof out.stdout === 'string') {
        return [out.stdout, out.stderr]
          .filter((text): text is string => typeof text === 'string' && text.trim() !== '')
          .map(text => text.trimEnd())
          .join('\n')
      }
  }
  return resultOf(api, id)
}

export type GroupCall = { id: string; tool: string; input: unknown; isErrored: boolean }

/**
 * The items of a group of `calls`: the thinking right before its first call (back to the text,
 * call or prompt before it), then its calls and the thinking between them, in order. The calls
 * after the last one the messages hold (a read behind a running group) follow from the props,
 * with no result; with none held, only while the group is `active`. Undefined for no calls, a
 * missing call before a held one, or an inactive group the messages lack (an older one after
 * /compact): the engine's drawing has its results.
 */
export function groupItems(api: readonly ApiMessage[], calls: readonly GroupCall[], active: boolean): GroupItem[] | undefined {
  if (calls.length === 0) return undefined
  const { blocks, uses, results } = indexOf(api)
  const found = calls.map(call => uses.get(call.id) ?? -1)
  const tail = found.findIndex(at => at < 0)
  if (tail >= 0 && found.slice(tail).some(at => at >= 0)) return undefined
  if (tail === 0 && !active) return undefined
  const held = found.filter(at => at >= 0)
  let start = held.length > 0 ? Math.min(...held) : 0
  const end = held.length > 0 ? Math.max(...held) : -1
  while (start > 0 && blocks[start - 1]!.type === 'thinking') start--
  const wanted = new Set(calls.map(call => call.id))
  const items: GroupItem[] = []
  for (const block of blocks.slice(start, end + 1)) {
    const text = block.thinking?.trim()
    if (block.type === 'thinking' && text) items.push({ kind: 'thinking', text })
    if (block.type !== 'tool_use' || !wanted.has(block.id!)) continue
    wanted.delete(block.id!)
    const answer = results.get(block.id!)
    items.push({
      kind: 'call',
      id: block.id!,
      tool: block.name ?? '',
      input: (block.input ?? {}) as Record<string, unknown>,
      result: answer && resultText(answer.content),
      isError: answer?.is_error === true,
    })
  }
  for (const call of calls) {
    if (wanted.delete(call.id)) items.push({ kind: 'call', id: call.id, tool: call.tool, input: (call.input ?? {}) as Record<string, unknown>, isError: call.isErrored })
  }
  return items
}

/**
 * Whether nothing drawn comes before the read's `end`: walking back, an assistant message with
 * content says no, a user message without a tool result is the turn's prompt, a system message
 * (a mid-conversation reminder) is skipped, and nothing left says yes.
 */
export function followsPrompt(api: readonly ApiMessage[], end: number): boolean {
  for (let j = end - 1; j >= 0; j--) {
    const before = api[j]!
    if (before.role === 'assistant') {
      if (before.content.length > 0) return false
    } else if (before.role === 'user' && !before.content.some(block => block.type === 'tool_result')) {
      return true
    }
  }
  return true
}

/**
 * Whether the assistant text `text` is the first thing drawn in its turn: no thinking, call or
 * text before it since the person's prompt (a user message without a tool result). Undefined
 * when no text block is that text.
 */
export function startsTurn(api: readonly ApiMessage[], text: string): boolean | undefined {
  const found = indexOf(api).texts.get(text.trim())
  if (found === undefined) return undefined
  return found.at === 0 && followsPrompt(api, found.m)
}

/** "Bash(ls -l)": the tool and the input that names what the call did. */
export function callHeader(tool: string, input: Record<string, unknown>): string {
  const str = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : '')
  switch (tool) {
    case 'Bash':
      return `Bash(${str('command')})`
    case 'Read':
      return `Read(${str('file_path')})`
    case 'Grep':
    case 'Glob':
      return `Search(pattern: "${str('pattern')}"${str('path') ? `, path: "${str('path')}"` : ''})`
    case 'WebFetch':
      return `Fetch(${str('url')})`
    case 'WebSearch':
      return `Web Search("${str('query')}")`
    case 'Write':
      return `Write(${str('file_path')})`
    case 'Edit':
    case 'MultiEdit':
      return `Update(${str('file_path')})`
    case 'Workflow':
      return `Workflow(${str('scriptPath').split('/').pop() || str('name')})`
    case 'Agent':
      return `Agent(${str('description')})`
    case 'Skill':
      return `Skill(${str('skill')})`
    case 'SendMessage': {
      // The summary is the model's label for this row; the message opens under it.
      const what = str('summary') || str('message').split('\n')[0]
      return `SendMessage → ${str('to')}${what ? `: ${what}` : ''}`
    }
    case 'AskUserQuestion': {
      // The first question's first line, cut so the row stays one line; the answers open under it.
      const questions = Array.isArray(input.questions) ? (input.questions as { question?: unknown }[]) : []
      const first = typeof questions[0]?.question === 'string' ? questions[0].question.split('\n')[0]! : ''
      if (first === '') return 'AskUserQuestion'
      return `AskUserQuestion │ ${textWidth(first) > ASK_CHARS ? `${takeColumns(first, ASK_CHARS)}…` : first}`
    }
    default:
      // An MCP call as the engine names it: "gitea - issue_read (MCP)(<its first text argument>)".
      if (tool.startsWith('mcp__')) {
        const [server = '', ...name] = tool.slice(5).split('__')
        const first = Object.values(input).find(value => typeof value === 'string') as string | undefined
        return `${server} - ${name.join('__')} (MCP)(${first ?? ''})`
      }
      return `${tool}(${JSON.stringify(input)})`
  }
}

// Breaks at the last space that fits, else mid-word, counting terminal columns (width.ts). By
// index: no rest-of-line copy, so a huge line costs its length once, not once per row.
// At most `cap` rows a source line: only cap * (width + 1) columns of it are taken (a break at a
// space uses one up), so a long line costs no more than its shown rows (a 400 KB line of MCP JSON
// took 1.6 s). `cut` says the line did not fit.
function wrapLine(line: string, width: number, cap: number): { rows: string[]; cut: boolean } {
  return isPlain(line) ? wrapPlain(line, width, cap) : wrapWide(line, width, cap)
}

// Printable ASCII: one column a character, so string indexes are columns.
function wrapPlain(line: string, width: number, cap: number): { rows: string[]; cut: boolean } {
  const room = cap * (width + 1)
  let cut = line.length > room
  const text = cut ? line.slice(0, room) : line
  const rows: string[] = []
  if (text.length === 0) rows.push('')
  let at = 0
  while (at < text.length) {
    if (rows.length === cap) {
      cut = true
      break
    }
    if (text.length - at <= width) {
      rows.push(text.slice(at))
      break
    }
    const space = text.lastIndexOf(' ', at + width)
    const end = space > at ? space : at + width
    rows.push(text.slice(at, end))
    at = space > at ? space + 1 : end
  }
  return { rows, cut }
}

// Any other text by grapheme (a cut never splits a cluster or a surrogate pair), each its columns.
function wrapWide(line: string, width: number, cap: number): { rows: string[]; cut: boolean } {
  const room = cap * (width + 1)
  const parts: string[] = []
  const cols: number[] = []
  let used = 0
  let cut = false
  for (const { segment } of graphemes(line)) {
    const w = graphemeWidth(segment)
    // The count cap too: a run of zero-width graphemes takes no columns.
    if (used + w > room || parts.length === room) {
      cut = true
      break
    }
    parts.push(segment)
    cols.push(w)
    used += w
  }
  const rows: string[] = []
  if (parts.length === 0) rows.push('')
  let at = 0
  while (at < parts.length) {
    if (rows.length === cap) {
      cut = true
      break
    }
    let end = at
    let fill = 0
    let space = -1
    while (end < parts.length && fill + cols[end]! <= width) {
      if (parts[end] === ' ') space = end
      fill += cols[end]!
      end++
    }
    if (end === parts.length) {
      rows.push(parts.slice(at).join(''))
      break
    }
    if (parts[end] === ' ') space = end
    // A grapheme wider than the row still takes one.
    if (end === at) end = at + 1
    const stop = space > at ? space : end
    rows.push(parts.slice(at, stop).join(''))
    at = space > at ? space + 1 : stop
  }
  return { rows, cut }
}

// A terminal escape whole (OSC, CSI, a two-byte one), then any other C0 or C1 control byte but
// \t and \n: the engine refuses a Text or Markdown that holds one, so the whole drawing is lost.
const CONTROL = /\u001b\][^\u0007\u001b\n]*(?:\u0007|\u001b\\)?|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-_]?|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g

/** `text` without control bytes or terminal escapes; \t and \n stay. */
export function stripControl(text: string): string {
  return text.replace(CONTROL, '')
}

/**
 * `text` wrapped at `width`, at most `cap` rows, then "… +N lines" for the source lines not shown
 * whole. Stripped first, so a cut never splits an escape.
 */
function wrap(text: string, width: number, cap = RESULT_LINES): string[] {
  const lines = expandTabs(stripControl(text)).split('\n')
  const rows: string[] = []
  // The source lines shown whole; the cap counts rows, so a long line can end the text mid-way.
  let whole = 0
  for (const line of lines) {
    const room = cap - rows.length
    if (room <= 0) break
    const one = wrapLine(line, width, room)
    rows.push(...one.rows)
    if (one.cut) break
    whole++
  }
  if (whole < lines.length) rows.push(`… +${lines.length - whole} lines`)
  return rows
}

/**
 * A call's own row text: one row; a Bash call only its name when folded (its command can fill
 * the screen) and its command, wrapped at `width` to at most 40 rows, when open.
 */
export function callRows(tool: string, input: Record<string, unknown>, open: boolean, width: number): string[] {
  const header = callHeader(tool, input)
  if (tool !== 'Bash') return [stripControl(header.split('\n')[0]!)]
  return open ? wrap(header, Math.max(1, width)) : ['Bash']
}

/**
 * A result's rows, each its glyph on the level below the call, a space and text `width` columns
 * wide: ┬ on the first (─ when it is the only one), │ between, └ on the last; `cap` rows of
 * text, then "… +N lines" for the source lines not shown whole. With `more`, a block the engine draws follows, so the line runs on.
 */
export function resultRows(text: string, width: number, cap = RESULT_LINES, more = false): string[] {
  const shown = stripControl(text)
  const rows = wrap(shown.trim() === '' ? '(no output)' : shown.trimEnd(), Math.max(1, width), cap)
  const end = more ? rows.length : rows.length - 1
  return rows.map((row, i) => `${i === 0 ? (end === 0 ? '─' : '┬') : i === end ? '└' : '│'} ${row}`)
}

/**
 * The rows of an open group `width` columns wide after the gutter: each item a dot on the second
 * line (● thinking, ►/▼ a call with a result to fold), an open result hanging from it on ├─, or
 * └─ under the last item, where the line ends, its rows on a third line (resultRows).
 */
export function groupRows(items: readonly GroupItem[], isOpen: (id: string) => boolean, width: number): Row[] {
  const rows: Row[] = []
  const w = Math.max(1, width)
  // A blank row on the second line (one between 2 thinking blocks): the model's words stand apart from the calls.
  let blank: Row | undefined
  const gap = (gutter: string, k: number) => {
    if (rows.length > 0 && rows.at(-1) === blank) return
    blank = { gutter, text: '', kind: 'thinking', first: false, item: k }
    rows.push(blank)
  }
  items.forEach((item, k) => {
    const last = k === items.length - 1
    if (item.kind === 'thinking') {
      gap(rows.length === 0 ? '  ' : '│ ', k)
      wrap(item.text, w).forEach((text, i) => rows.push({ gutter: i === 0 ? '● ' : last ? '  ' : '│ ', text, kind: 'thinking', first: i === 0, item: k }))
      gap(last ? '  ' : '│ ', k)
      return
    }
    const open = item.result !== undefined && isOpen(item.id)
    const mark = item.result === undefined ? '● ' : open ? '▼ ' : '► '
    const lines = callHeader(item.tool, item.input).split('\n')
    const header = lines.slice(0, HEADER_LINES).join('\n') + (lines.length > HEADER_LINES ? '…' : '')
    const call = { kind: 'call' as const, id: item.id, isError: item.isError }
    wrap(header, w).forEach((text, i) => rows.push({ ...call, gutter: i === 0 ? mark : last && !open ? '  ' : '│ ', text, first: i === 0 }))
    if (!open) return
    resultRows(item.result!, w - 2).forEach((text, i) =>
      rows.push({
        kind: 'result',
        id: item.id,
        isError: item.isError,
        gutter: i === 0 ? (last ? '└─' : '├─') : last ? '  ' : '│ ',
        text,
        first: i === 0,
      }),
    )
  })
  return rows
}

// The lines a failure's last line skips: an exit code, a stack frame, Node's version line.
const NOISE = /^((Error:\s*)?Exit code \d+|at\s+(\S+\s+\()?\S+:\d+(:\d+)?\)?|Node\.js v\d.*|exit status \d+|\.\.\. \d+ more)$/i
// A hook's refusal as the transcript stores a refused call: "Error: PreToolUse:Bash hook error: <reason>".
const HOOK_REFUSAL = /^(?:Error:\s*)?(\S+ hook error:[\s\S]*)$/
// The columns a failed call's command or target takes on its row.
const TARGET_MAX = 40
// The failed calls a closed group lists, then `… +N more`; the rows one hook reason wraps to.
const FAILED_MAX = 5
const REASON_ROWS = 6

/** A failed call's error text: its output as text, or a Bash record's stderr (its stdout when that is blank). */
function errorText(output: unknown): string {
  if (typeof output === 'string') return output
  const out = (typeof output === 'object' && output !== null ? output : {}) as Record<string, unknown>
  const text = typeof out.stderr === 'string' && out.stderr.trim() !== '' ? out.stderr : out.stdout
  return typeof text === 'string' ? text : ''
}

/**
 * The rows under a closed group's ` · N failed`, each at most `width` columns: one a failed call,
 * its command or target, then its last meaningful error line; a hook's refusal wrapped, at most
 * REASON_ROWS rows. At most FAILED_MAX calls, then `… +N more`.
 */
export function failedRows(calls: readonly { tool: string; input: unknown; isErrored?: boolean; output?: unknown }[], width: number): string[] {
  const w = Math.max(1, width)
  const failed = calls.filter(call => call.isErrored === true)
  const rows = failed.slice(0, FAILED_MAX).flatMap(call => {
    const input = (typeof call.input === 'object' && call.input !== null ? call.input : {}) as Record<string, unknown>
    const target = cut(stripControl(callHeader(call.tool, input).split('\n')[0]!), TARGET_MAX)
    const text = stripControl(errorText(call.output))
    const refusal = HOOK_REFUSAL.exec(text.trim())?.[1]
    if (refusal !== undefined) {
      const reason = wrap(`${target} · ${refusal.replace(/\s+/g, ' ')}`, w, REASON_ROWS)
      // Past REASON_ROWS wrap adds "… +1 lines" (one source line): the last row takes a … instead.
      if (reason.length > REASON_ROWS) reason.splice(REASON_ROWS - 1, 2, `${takeColumns(reason[REASON_ROWS - 1]!, w - 1)}…`)
      return reason
    }
    const last = text
      .split('\n')
      .map(line => line.trim())
      .filter(line => line !== '' && !NOISE.test(line))
      .at(-1)
    return [cut(last === undefined ? target : `${target} · ${last}`, w)]
  })
  if (failed.length > FAILED_MAX) rows.push(cut(`… +${failed.length - FAILED_MAX} more`, w))
  return rows
}

/** A closed group head's count of its failed calls, ` · N failed`; '' when none failed. */
export function failedNote(calls: readonly { isErrored?: boolean }[]): string {
  const failed = calls.filter(call => call.isErrored === true).length
  return failed === 0 ? '' : ` · ${failed} failed`
}

// The timeline, fold and copy icons, and the deck panel's marks (▾ … ⓘ ↑ ↓ █ ⋯ · △ ▀ ▄), as one-cell ASCII, for
// terminals that draw them double-width (East Asian Ambiguous); one cell each, so no width moves. The code
// box's 📋 is two cells wide, so it maps to `# ` and keeps its column's 2 either way.
const ASCII: Readonly<Record<string, string>> = {
  '│': '|', '├': '+', '└': '`', '┬': '+', '─': '-', '▼': 'v', '►': '>', '●': '*', '┆': ':', '⧉': '#',
  '▾': 'v', '…': '~', 'ⓘ': 'i', '↑': '^', '↓': 'v', '█': '#', '⋯': '+', '·': '.', '△': '^', '▀': '-', '▄': '_',
  '📋': '# ',
}

/** `text` with each timeline, fold, copy and panel glyph (│ ├ └ ┬ ─ ▼ ► ● ┆ ⧉ 📋 ▾ … ⓘ ↑ ↓ █ ⋯ · △ ▀ ▄) as its ASCII character; other text stays. */
export function asciiGlyphs(text: string): string {
  return text.replace(/[│├└┬─▼►●┆⧉📋▾…ⓘ↑↓█⋯·△▀▄]/gu, glyph => ASCII[glyph]!)
}
