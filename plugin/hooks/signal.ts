// Signal colour (layout.signalColour): the bold words and ↗ links of a reply in colour. The
// engine's Markdown takes no colour, theme key or renderer for its bold and link spans, and its
// text refuses escape codes, so a block that holds a signal is drawn by deck as Text runs:
// paragraphs and lists 2 levels deep at most. Every other block (a fence, a table, a heading, a
// quote, a deeper list, inline markup deck does not draw) stays the engine's Markdown, uncoloured; a
// reply a cut between blocks would change (an indented continuation, a reference link, an HTML
// block) stays one Markdown.

import { ID_FORM, splitCites, type CiteTest } from './cite'

/** One run of a drawn line: plain, a bold signal word, a ↗ link, a code span, a choice ID, or a plain link. */
export type SignalRun = { text: string; kind?: 'signal' | 'link' | 'code' | 'id' | 'cite'; href?: string }
/**
 * One row of a drawn block: a paragraph's lines, or a list item's marker and its lines. `lead`: the
 * marker is the item's own status mark or choice ID, in place of the dash, and this run starts it.
 * `indent`: a nested item's columns left of its marker, its parent item's marker width.
 */
export type SignalRow = { marker?: string; lead?: SignalRun; indent?: number; lines: SignalRun[][] }
/** A reply part: markdown the engine draws, or deck's rows. */
export type SignalPart = string | { rows: SignalRow[] }

const FENCE = /^ {0,3}(`{3,}|~{3,})/
const ITEM = /^([-*+]|(\d{1,9})[.)]) +(\S.*)$/
// A heading, quote, table row, html, setext underline or rule: the engine's to draw.
const BLOCKY = /^\s*([#>|<]|=+\s*$)|^ {0,3}([-*_])(\s*\2){2,}\s*$/
// A choice ID at a line's start (`A1.`, `B12)`): the letter of its list and the digit of its item.
const ID = new RegExp(`^(${ID_FORM})(?=[.)] )`)
// What a bullet's text starts with that is a marker already: a status mark (any 1 symbol, as code
// or bare, ↗ too) or a choice ID.
const LEAD = new RegExp(String.raw`^(?:(\x60?)([^\p{L}\p{N}\s\x00-\x7f])\1|(${ID_FORM}[.):])) +(?=\S)`, 'u')
const MARKER = /^\s*([-*+]|\d{1,9}[.)])(\s|$)/
// A link's destination: no spaces, parentheses balanced one level deep (`Foo_(bar)`).
const DEST = String.raw`\(((?:[^()\s]|\([^()\s]*\))+)\)`
const INLINE = new RegExp(
  String.raw`(?<!\`)(\`+)(?!\`)(.+?)(?<!\`)\1(?!\`)|(↗\s*)\[([^\]]+)\]${DEST}|\*\*((?:[^*\`[\]]|\`[^\`]+\`)+)\*\*|\[([^\]]+)\]${DEST}`,
  'g',
)
// Inline markup left over that deck does not draw: italic, strike, escapes, entities, a link it
// could not read. Inline html (`<host>`) the engine draws as written, so deck does too.
// An _ counts only as a pair that can be emphasis: one that opens (no word before it, no space
// after it), then one that closes (no space before it, no word after it); a lone _ (`Ctrl+_`,
// `snake_case`) is text.
// shortcut: a pair split over 2 lines of a paragraph draws as text, check the block if one shows up.
const UNDRAWN = /[*\\]|~~|(^|\W)_\S[^]*?(?<=\S)_(\W|$)|&#?\w+;|!\[|\]\(/
// An autolink (<https://x>, <a@b.c>) is the engine's; checked before BARE_URL strips the address.
const AUTOLINK = /<(?:[A-Za-z][\w+.-]{1,31}:[^\s<>]*|[^\s<>@]+@[^\s<>@]+)>/
// A bare web address, as GFM autolinks it: trailing punctuation stays text.
const BARE_URL = /https?:\/\/[^\s<>]*[^\s<>.,:;!?'")\]*_~]/g
// What a cut between blocks would change: a reference link or definition, an HTML block.
const REFERENCE = /\]\[|^ {0,3}\[[^\]]+\]:/
const HTML_BLOCK = /^ {0,3}<(\/?[A-Za-z][\w-]*([\s/>]|$)|!--|\?|![A-Z])/

/** Whether a line closes the fence opened by `fence`: the same character, as many or more, alone,
 *  indented 3 spaces at most (CommonMark: 4 make the line code). */
function closes(line: string, fence: string): boolean {
  return new RegExp(`^ {0,3}\\${fence[0]}{${fence.length},}[ \\t]*$`).test(line)
}

/** The run with `dest` as its href when it is a web address; another scheme (javascript:, file:, an app's) draws as text. */
function linked(run: SignalRun, dest: string): SignalRun {
  return /^https?:\/\//i.test(dest) ? { ...run, href: dest } : run
}

/** The runs of one line, or undefined when it holds markup deck does not draw; `arrow`: its first ↗ is the item's marker, so not a run. */
function runsOf(line: string, arrow = false, cite?: CiteTest): SignalRun[] | undefined {
  const runs: SignalRun[] = []
  // A segment after another run sits mid-line: its `A2.` is a cite, never an item start.
  const segment = (text: string) => cite ? runs.push(...splitCites(text, cite, runs.length === 0)) : runs.push({ text })
  const plain = (text: string): boolean => {
    let at = 0
    for (const m of text.matchAll(BARE_URL)) {
      if (m.index > at) segment(text.slice(at, m.index))
      runs.push({ text: m[0], href: m[0] })
      at = m.index + m[0].length
    }
    if (at < text.length) segment(text.slice(at))
    return !UNDRAWN.test(text.replace(BARE_URL, '')) && !AUTOLINK.test(text)
  }
  const id = ID.exec(line)?.[1]
  if (id) runs.push({ text: id, kind: cite?.(id, line.slice(id.length + 1).trimStart()) ? 'cite' : 'id' })
  let at = id ? id.length : 0
  for (const m of line.matchAll(INLINE)) {
    if (m.index < at) continue
    if (!plain(line.slice(at, m.index))) return undefined
    at = m.index + m[0].length
    // Each alternative's groups are all set when its first one is, so the '' defaults never draw.
    const [, ticks, code = '', mark, text = '', dest = '', bold, label = '', href = ''] = m
    if (arrow && mark === '↗' && m.index === 0) runs.push(linked({ text, kind: 'link' }, dest)) // the ↗ is the item's marker
    else if (ticks !== undefined) runs.push({ text: /^ .* $/.test(code) && code.trim() ? code.slice(1, -1) : code, kind: 'code' })
    else if (mark !== undefined) runs.push({ text: mark, kind: 'link' }, linked({ text, kind: 'link' }, dest))
    // A bold span can hold single-backtick code spans: odd pieces of the split are code.
    else if (bold !== undefined) bold.split('`').forEach((piece, i) => piece && runs.push({ text: piece, kind: i % 2 ? 'code' : 'signal' }))
    else runs.push(linked({ text: label }, href))
  }
  return plain(line.slice(at)) ? runs : undefined
}

/** A block's rows as deck draws them, or undefined when the block is the engine's; `all`: a block with no signal too. */
function drawn(block: string[], all: boolean, kinds: readonly string[], cite?: CiteTest): SignalRow[] | undefined {
  const rows: SignalRow[] = []
  let item: SignalRow | undefined
  let para: SignalRow | undefined
  let arrow = false
  // The source columns left of the open top-level item's text, and of the open nested item's text
  // (0: none open): a bullet indented to the first nests in that item, one indented to the second
  // nests 2 levels deep, the engine's.
  let parent = 0
  let child = 0
  // The marker column of the open top-level item: a list under a paragraph can sit 1 to 3 columns in.
  let base = 0
  // A list item's row and its text, its marker gone: the engine draws every bullet as "-", an
  // ordered marker stays as written, and a bullet that starts with a mark or a choice ID loses its
  // dash (1 marker on a line).
  const open = (m: RegExpExecArray, indent?: number): string => {
    const itemBody = m[3]!
    const lead = m[2] === undefined ? LEAD.exec(itemBody) : null
    const body = itemBody.slice(lead ? lead[0].length : 0)
    if (lead?.[2] !== undefined) item = { marker: `${lead[2]} `, lead: { text: lead[2], kind: lead[2] === '↗' ? 'link' : 'code' }, lines: [] }
    else if (lead?.[3] !== undefined) {
      const id = lead[3].slice(0, -1)
      item = { marker: `${lead[3]} `, lead: { text: id, kind: cite?.(id, body) ? 'cite' : 'id' }, lines: [] }
    } else item = { marker: `${m[2] === undefined ? '-' : m[1]} `, lines: [] }
    if (indent !== undefined) item.indent = indent
    rows.push(item)
    // The ↗ is the marker now: its link keeps the ↗ colour.
    arrow = lead?.[2] === '↗'
    return arrow ? body.replace(/^\[[^\]]+\]\(/, '↗$&') : body
  }
  // The line before was blank: within a block this only follows a fold (signalParts), which puts a
  // blank line between a list item and an indented block that continues it.
  let gap = false
  // An item's continuation paragraph, after that blank: its own row, at its indent (the open item
  // closes, so the lines after it take the paragraph's paths). 4 columns past the item's text is
  // the engine's indented code, not deck's to draw.
  const continued = (line: string): string | undefined => {
    const text = line.trimStart()
    const indent = line.length - text.length
    if (indent >= parent + 4) return undefined
    item = undefined
    rows.push((para = { indent, lines: [] }))
    return text
  }
  for (const line of block) {
    if (FENCE.test(line) || BLOCKY.test(line)) return undefined
    if (line.trim() === '') {
      ;(item ?? para)?.lines.push([])
      gap = true
      arrow = false
      continue
    }
    const behind = gap
    gap = false
    // A bullet 1 to 3 columns in opens a list under a plain paragraph, as the engine reads it, and a
    // bullet at that list's marker column is its next item.
    const pad = line.length - line.trimStart().length
    const m = ITEM.exec(line) ?? (pad <= 3 && (item ? pad === base : para?.indent === undefined) ? ITEM.exec(line.slice(pad)) : null)
    // An ordered item interrupts a paragraph only from 1, as CommonMark has it; after a blank line
    // any item opens, and so does one at indent 0 when the open paragraph is an item's continuation
    // (it continues that item's list).
    const opens =
      m !== null &&
      (item !== undefined ||
        para === undefined ||
        behind ||
        m[2] === undefined ||
        m[2] === '1' ||
        (para !== undefined && para.indent !== undefined && !/^\s/.test(line)))
    let body: string
    if (m && opens) {
      body = open(m)
      parent = line.length - m[3]!.length
      child = 0
      base = pad
    } else if (item) {
      const text = line.trimStart()
      const indent = line.length - text.length
      const sub = ITEM.exec(text)
      if (sub && indent >= parent && (child === 0 || indent < child)) {
        body = open(sub, parent)
        child = indent + text.length - sub[3]!.length
      } else if (MARKER.test(line)) return undefined // a bullet deeper still, or one the engine reads another way
      else if (behind) {
        const joined = continued(line)
        if (joined === undefined) return undefined
        body = joined
      } else body = text
    } else {
      const sub = para?.indent === undefined ? null : ITEM.exec(line.trimStart())
      const subIndent = line.length - line.trimStart().length
      if (sub && subIndent >= parent && subIndent < parent + 4 && (behind || sub[2] === undefined || sub[2] === '1')) {
        // A bullet 0 to 3 columns past the item's text, under its continuation paragraph, is a list
        // nested in that item, as the engine reads it (an ordered one interrupts the paragraph from 1).
        body = open(sub, parent)
        child = line.length - sub[3]!.length
      } else if (/^\s/.test(line)) {
        // A line of the item's continuation paragraph, blank before it or not (a wrapped one keeps
        // its own indent beside the row's padding), or a plain paragraph's indented line. A bullet
        // there is the engine's to draw.
        if (para === undefined || MARKER.test(line) || (para.indent === undefined && behind)) return undefined
        // A plain paragraph's indented line continues it: the engine keeps the line and its indent.
        if (para.indent === undefined) body = line
        else if (behind) {
          const joined = continued(line)
          if (joined === undefined) return undefined
          body = joined
        } else {
          const text = line.trimStart()
          body = ' '.repeat(Math.max(0, line.length - text.length - para.indent)) + text
        }
      } else {
        if (!para) rows.push((para = { lines: [] }))
        body = line
      }
    }
    const runs = runsOf(body, arrow, cite)
    arrow = false
    if (runs === undefined) return undefined
    ;(item ?? para!).lines.push(runs)
  }
  return all || rows.some(row => row.lead !== undefined || row.lines.some(runs => runs.some(run => kinds.includes(run.kind!)))) ? rows : undefined
}

/**
 * The reply split into the engine's Markdown and deck's coloured blocks; undefined when nothing is
 * deck's. `all` (a Text colour of the reply's): every block deck can draw is deck's, signal or not.
 * `kinds`: the run kinds that make a block deck's; a bullet that loses its dash always does.
 */
export function signalParts(text: string, all = false, kinds: readonly string[] = ['signal', 'link'], cite?: CiteTest): SignalPart[] | undefined {
  // Blocks between blank lines; a fence is one block, blank lines and all.
  const blocks: string[][] = []
  // The blocks whose first line is indented: under a list, each can continue the block above it (a
  // list item's paragraph), so both stay the engine's, in one Markdown; a cut would change their meaning.
  const joins = new Set<number>()
  let block: string[] = []
  let fence = ''
  // A fence interrupts a paragraph: it is its own block, so the text around it stays deck's.
  let cut = false
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (fence) {
      block.push(line)
      if (closes(line, fence)) {
        fence = ''
        if (cut) {
          blocks.push(block)
          block = []
        }
      }
      continue
    }
    const open = FENCE.exec(line)?.[1]
    if (open) {
      fence = open
      cut = true
      if (cut && block.length) {
        blocks.push(block)
        block = []
      }
    } else if (line.trim() === '') {
      if (block.length) blocks.push(block)
      block = []
      continue
    }
    if (block.length === 0 && /^\s/.test(line)) joins.add(blocks.length)
    if (!open && (HTML_BLOCK.test(line) || REFERENCE.test(line.replace(/`+[^`]*`+/g, '')))) return undefined
    block.push(line)
  }
  if (block.length) blocks.push(block)
  const outdented = (each: string[]): string[] => {
    const pad = /^ {1,3}(?=\S)/.exec(each[0]!)?.[0]
    return pad !== undefined && each.every(line => line === '' || line.startsWith(pad)) ? each.map(line => line.slice(pad.length)) : each
  }
  // An indented block whose block above it ends in a list item folds into that block, a blank line
  // between: drawn lays the paragraph out as the item's own continuation (a cut would draw the list
  // white). Chains of them fold into the same block; every other indented block under a list stays
  // the engine's, with the block above it, in one Markdown. A fence or a table (any BLOCKY block) in
  // a chain is its own part, its indent gone (the engine draws an item's fence and table at column 0
  // too), so the Code box takes a fence and the item's text stays deck's; the indented block after
  // it starts a new chain, drawn at its indent (`resumed`).
  const folded = new Set<number>()
  const extended = new Set<number>()
  const fences = new Set<number>()
  const resumed = new Map<number, number>()
  for (const i of [...joins]) {
    let into = i - 1
    while (into >= 0 && folded.has(into)) into -= 1
    const above = blocks[into]!
    const chained = into >= 0 && (extended.has(into) || MARKER.test(above[above.length - 1]!))
    if (chained && (FENCE.test(blocks[i]![0]!) || BLOCKY.test(blocks[i]![0]!)) && outdented(blocks[i]!) !== blocks[i]) {
      fences.add(i)
      joins.delete(i)
    } else if (fences.has(into) && into === i - 1 && !FENCE.test(blocks[i]![0]!)) {
      resumed.set(i, blocks[i]![0]!.length - blocks[i]![0]!.trimStart().length)
      extended.add(i)
      joins.delete(i)
    } else if (chained) {
      blocks[into] = [...above, '', ...blocks[i]!]
      folded.add(i)
      extended.add(into)
      joins.delete(i)
    }
  }
  // An indented block left over binds the block above it only when that block can hold a list (a
  // marker line, or bound itself). Under a plain paragraph a cut changes nothing: the paragraph is
  // deck's, and so is the block, drawn without its indent of 1 to 3 columns, as the engine reads it.
  const bound = new Set<number>()
  for (const i of joins) if (i > 0 && (bound.has(i - 1) || blocks[i - 1]!.some(line => MARKER.test(line)))) bound.add(i)
  const parts: SignalPart[] = []
  for (const [i, each] of blocks.entries()) {
    if (folded.has(i)) continue
    const pad = resumed.get(i)
    const rows = fences.has(i) || bound.has(i) || bound.has(i + 1) ? undefined : drawn(joins.has(i) || pad !== undefined ? outdented(each) : each, all || pad !== undefined, kinds, cite)
    if (rows && pad !== undefined) for (const row of rows) row.indent = (row.indent ?? 0) + pad
    const text = (fences.has(i) ? outdented(each) : each).join('\n')
    const last = parts[parts.length - 1]
    if (rows) parts.push({ rows })
    else if (typeof last === 'string') parts[parts.length - 1] = `${last}\n\n${text}`
    else parts.push(text)
  }
  return parts.some(part => typeof part !== 'string') ? parts : undefined
}

/** A fenced code block of a reply, fences and all: deck draws it in a box (Code box). */
export type CodePart = { code: string }

/**
 * Markdown with each fence at column 0 cut out as its own part (layout.codeBox), the rest between
 * them kept whole, with no blank line at either end. One string when it holds no fence, or when a
 * cut would change its meaning (a reference link, an HTML block). An indented fence (in a list
 * item) stays in its block: cut, it would leave the list. The Skim Reader output style's Conflict
 * block (a `diff` fence whose first line is `- Conflict:`) is no code: it stays in the prose.
 */
export function codeParts(text: string): (string | CodePart)[] {
  const parts: (string | CodePart)[] = []
  let prose: string[] = []
  let code: string[] | undefined
  let fence = ''
  // The fence of a Conflict block, kept in the prose while open.
  let plain = ''
  const flush = () => {
    while (prose.length && prose[0]!.trim() === '') prose.shift()
    while (prose.length && prose[prose.length - 1]!.trim() === '') prose.pop()
    if (prose.length) parts.push(prose.join('\n'))
    prose = []
  }
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  for (const [i, line] of lines.entries()) {
    if (plain) {
      prose.push(line)
      if (closes(line, plain)) plain = ''
      continue
    }
    if (code) {
      code.push(line)
      if (closes(line, fence)) {
        parts.push({ code: code.join('\n') })
        code = undefined
      }
      continue
    }
    if (HTML_BLOCK.test(line) || REFERENCE.test(line.replace(/`+[^`]*`+/g, ''))) return [text]
    const open = /^(`{3,}|~{3,})(.*)$/.exec(line)
    // A backtick fence's info string holds no backtick: ```a``` is a code span.
    if (open && !(open[1]![0] === '`' && open[2]!.includes('`'))) {
      if (open[2]!.trim() === 'diff' && lines[i + 1] === '- Conflict:') {
        plain = open[1]!
        prose.push(line)
        continue
      }
      flush()
      fence = open[1]!
      code = [line]
    } else prose.push(line)
  }
  // A fence left open runs to the reply's end, as the engine draws it.
  if (code) parts.push({ code: code.join('\n') })
  flush()
  return parts.some(part => typeof part !== 'string') ? parts : [text]
}

/** A CodePart's opening fence line, its code lines and its closing fence line (none for a fence left open). */
export function fenceParts(code: string): { open: string; lines: string[]; close: string | undefined } {
  const lines = code.split('\n')
  const fence = /^(`{3,}|~{3,})/.exec(lines[0]!)?.[1] ?? ''
  const closed = lines.length > 1 && closes(lines[lines.length - 1]!, fence)
  return { open: lines[0]!, lines: lines.slice(1, closed ? -1 : undefined), close: closed ? lines[lines.length - 1] : undefined }
}

/** Where a streaming reply stands between two batches of its lines: the open fence, and whether it is a Conflict block's. */
export type StreamState = { fence: string; diff?: boolean; plain?: boolean }

/**
 * A batch of a streaming reply's whole lines with deck's colours as escape codes around the
 * unchanged markdown (classic.MessageDisplay): the engine draws its live preview from this text,
 * so the preview shows the Signal colour and the Code box fill before the reply ends. The codes
 * stripped, the text is the reply as written, so the finished row draws as before. `sgr`: the SGR
 * parameters of a bold word, a ↗ link and a fence's lines; an absent one draws nothing.
 * shortcut: a fence with a language tag gets no engine syntax colours while it streams; the price of the fill.
 * shortcut: the fill covers a code line's text, not the box's width; pad it once the hook knows the columns.
 */
export function streamStyle(delta: string, state: StreamState, sgr: { signal?: string; link?: string; box?: string }): string {
  const wrap = (code: string | undefined, text: string, off: string) => (code === undefined ? text : `\u001b[${code}m${text}\u001b[${off}m`)
  return delta
    .split('\n')
    .map(line => {
      if (state.fence) {
        if (closes(line, state.fence)) {
          state.fence = ''
          state.plain = false
          return line
        }
        // The Skim Reader Conflict block is prose (codeParts): no fill.
        if (state.diff) state.plain = line === '- Conflict:'
        state.diff = false
        return state.plain || line === '' ? line : wrap(sgr.box, line, '49')
      }
      const open = FENCE.exec(line)
      if (open) {
        state.fence = open[1]!
        const tag = line.slice(open[0].length)
        state.diff = tag.trim() === 'diff'
        // The engine's highlighter drops the ESC byte of a fill in a fence whose language it knows, and draws the rest as text: a code before the tag makes the language unknown to it.
        return sgr.box === undefined || tag.trim() === '' ? line : `${open[0]}\u001b[49m${tag}`
      }
      if (BLOCKY.test(line)) return line
      return line.replace(INLINE, (m: string, ...g: (string | undefined)[]) => (g[5] !== undefined ? wrap(sgr.signal, m, '39') : g[2] !== undefined ? wrap(sgr.link, m, '39') : m))
    })
    .join('\n')
}
