// The scrollbar's arithmetic. Claude Code tells a mod no scroll position and draws only the
// sites near the viewport, so the position is rebuilt from two sources: the transcript's
// messages ($.session.messages), each given an estimated height, and the sites on screen,
// which report which of their rows show (`onScreen`) and so measure their message.

import { textWidth } from './width'

export type OnScreen = { first: number; last: number; of: number }
/** Where the viewport stands: the top-most site's message `index`, the window of `visible` rows `offset` rows down a `total`-row transcript. */
export type Bar = { index: number; visible: number; offset: number; total: number }
/**
 * What ties a site to its message: a tool call's id, or the text it draws; `part` orders the
 * sites of one message as drawn (0 text, 1 a tool call's row, 2 its result).
 */
export type Key = { tool?: string; text?: string; part: number }
export type ToolUse = { tool_use_id: string; tool?: string; input?: unknown; text?: string }
export type Message = { role: 'user' | 'assistant'; text: string; toolUses: readonly ToolUse[] }

// How far before the newest report a site's own report may be and still count as on screen.
const FRAME_MS = 1000
// Calls the transcript folds into one group line ("Read 3 files, ran 2 shell commands").
const FOLDED = new Set(['Read', 'Grep', 'Glob', 'LS', 'Bash', 'ToolSearch', 'WebFetch', 'WebSearch'])
const COMPACTED = 'This session is being continued from a previous conversation'
/** The columns between each side of the transcript and the box a prompt is drawn in. */
const BUBBLE_INSET = 10
// The share of its width the prompt's box gives up at its right end.
const BUBBLE_CUT = 0.3
// Below this width the box keeps its text at least columns - 6 wide (and 10 where it fits).
const BUBBLE_WIDE = 60

/** The columns left and right of the prompt's box: the inset, and at the right the cut too. */
export function bubbleInsets(columns: number): { left: number; right: number } {
  if (columns >= BUBBLE_WIDE) return { left: BUBBLE_INSET, right: BUBBLE_INSET + Math.round(BUBBLE_CUT * (columns - 2 * BUBBLE_INSET)) }
  // Below BUBBLE_WIDE the text keeps the width it has at BUBBLE_WIDE (no jump at the edge), and a
  // pane too narrow for that gives the margins up first: the text keeps columns - 6.
  const atWide = BUBBLE_WIDE - 2 - 2 * BUBBLE_INSET - Math.round(BUBBLE_CUT * (BUBBLE_WIDE - 2 * BUBBLE_INSET))
  const text = Math.max(1, Math.min(columns - 6, atWide))
  const spare = Math.max(0, columns - 2 - text)
  const left = Math.min(BUBBLE_INSET, Math.ceil(spare / 2))
  return { left, right: spare - left }
}

/**
 * A message's rows as this mod draws it, estimated: one row a tool call (its result starts
 * folded) or one for a group of reads and commands; text wrapped at `columns` with a blank row
 * above and below; a prompt with the blank row above it.
 * shortcut: a Bash call drawn alone counts as part of a group; measures replace this.
 */
export function estimateRows(message: Message, columns: number): number {
  const width = Math.max(20, columns - 4)
  let rows = 0
  let folded = false
  for (const use of message.toolUses) {
    if (use.tool !== undefined && FOLDED.has(use.tool)) folded = true
    else rows += 1
  }
  if (folded) rows += 1
  if (message.text.trim() === '') return rows
  // Drawn as one line whatever their length: the compact summary, a notification or a
  // command's tags.
  if (message.role === 'user' && (message.text.startsWith('<') || message.text.startsWith(COMPACTED))) return rows + 1
  // A prompt wraps inside its box: the inset, the cut and the box's padding.
  const bubble = bubbleInsets(width + 4)
  const w = message.role === 'user' ? Math.max(10, width + 4 - bubble.left - bubble.right - 2) : width
  for (const line of message.text.split('\n')) rows += Math.max(1, Math.ceil(textWidth(line) / w))
  // A blank row above and below, a prompt's as a reply's.
  return rows + 2
}

// The latest Transcript's texts and its `index` memo: a read of the same messages again (a refetch
// for a key no message holds) keeps the memo, so that key is not scanned again.
let lastMemo: { texts: readonly string[]; found: Map<string, number | undefined> } | undefined

// shortcut: $.session.messages() returns the newest 4096 messages, so in a longer session the
// estimate and the prompt list start there; page the call if that shows.
export class Transcript {
  readonly estimates: number[]
  /** Each message's tool call ids, which are also the requestIds of their transcript rows. */
  readonly toolIds: string[][]
  private readonly tools = new Map<string, number>()
  private readonly texts: string[]
  private readonly prompts: boolean[]
  // The newest message for each whole trimmed text, what an equal probe reads at once.
  private readonly heads = new Map<string, number>()
  // Memo of `index` for the text probes, which the sites and endsTurn repeat every render.
  private readonly found: Map<string, number | undefined>

  constructor(messages: readonly Message[], columns: number) {
    this.texts = messages.map(message => message.text)
    // A text probe's answer depends on the texts alone.
    const same = lastMemo !== undefined && lastMemo.texts.length === this.texts.length && lastMemo.texts.every((text, i) => text === this.texts[i])
    this.found = same ? lastMemo!.found : new Map()
    if (!same) lastMemo = { texts: this.texts, found: this.found }
    this.estimates = messages.map(message => estimateRows(message, columns))
    this.toolIds = messages.map(message => message.toolUses.map(use => use.tool_use_id))
    this.prompts = messages.map(message => message.role === 'user' && message.text.trim() !== '')
    messages.forEach((message, i) => {
      this.heads.set(message.text.trim(), i)
      for (const use of message.toolUses) this.tools.set(use.tool_use_id, i)
    })
  }

  /** The person's prompts, in order, with their message indexes: no notification, command or summary. */
  promptList(): { index: number; text: string }[] {
    const list: { index: number; text: string }[] = []
    this.prompts.forEach((prompt, index) => {
      const text = this.texts[index]!.trim()
      // Cut by code points: a slice through a surrogate pair dies in the prompt list's JSON write.
      if (prompt && !text.startsWith('<') && !text.startsWith(COMPACTED)) list.push({ index, text: [...text].slice(0, 120).join('') })
    })
    return list
  }

  /** Whether message `i` is the last of its turn with anything drawn: a prompt or nothing follows. */
  endsTurn(i: number): boolean {
    for (let j = i + 1; j < this.texts.length; j++) {
      if (this.prompts[j]) return true
      if (this.texts[j]!.trim() !== '' || this.toolIds[j]!.length > 0) return false
    }
    return true
  }

  /** The index of the message `key` names, or undefined. */
  index(key: Key): number | undefined {
    if (key.tool !== undefined) return this.tools.get(key.tool)
    const probe = key.text?.trim()
    if (!probe) return undefined
    if (this.found.has(probe)) return this.found.get(probe)
    // The map holds each message's whole text: an equal probe finds its newest copy at once;
    // otherwise the newest message that starts with the probe, newest first.
    let at = this.heads.get(probe)
    if (at === undefined) {
      for (let i = this.texts.length - 1; i >= 0; i--) {
        if (this.texts[i]!.trim().startsWith(probe)) {
          at = i
          break
        }
      }
    }
    // shortcut: a text repeated in several messages ("continue.") maps to its latest copy; a
    // block inside a message (a reply's later text) only matches here.
    if (at === undefined) {
      for (let i = this.texts.length - 1; i >= 0; i--) {
        if (this.texts[i]!.includes(probe)) {
          at = i
          break
        }
      }
    }
    this.found.set(probe, at)
    return at
  }
}

/**
 * The sites on screen and the rows each has measured. A site the viewport leaves in a jump
 * (ctrl+Home, a page) can miss its `null`, so a site cut at the viewport's top drops every
 * site above it, and one cut at the bottom every site below it.
 */
export class Sites {
  private readonly shown = new Map<string, { at: OnScreen; key: Key; when: number }>()
  private readonly measured = new Map<string, { of: number; key: Key }>()

  /** Records a site's report; `null` is off screen, `undefined` a surface that does not say. */
  see(id: string, key: Key, onScreen: OnScreen | null | undefined, now = Date.now()): void {
    if (onScreen === null) this.shown.delete(id)
    else if (onScreen !== undefined) {
      this.shown.set(id, { at: onScreen, key, when: now })
      this.measured.set(id, { of: onScreen.of, key })
    }
  }

  /** When the site last reported on screen; undefined while it is off screen or unknown. */
  when(id: string): number | undefined {
    return this.shown.get(id)?.when
  }

  /** The site on screen that reported last. */
  newest(): string | undefined {
    let best: string | undefined
    let at = -1
    for (const [id, site] of this.shown) if (site.when > at) [best, at] = [id, site.when]
    return best
  }

  private prune(id: string, transcript: Transcript): void {
    const me = this.shown.get(id)!
    const mine = transcript.index(me.key)
    if (mine === undefined) return
    const above = me.at.first > 0
    const below = me.at.last < me.at.of - 1
    for (const [other, site] of this.shown) {
      const i = transcript.index(site.key)
      if (i === undefined || other === id) continue
      const before = i < mine || (i === mine && site.key.part < me.key.part)
      if ((above && before) || (below && !before)) this.shown.delete(other)
    }
  }

  /** Forgets the sites whose id holds `fragment`: a fold or an open changes their height. */
  forget(fragment: string): void {
    for (const id of [...this.measured.keys()]) if (id.includes(fragment)) this.measured.delete(id)
    for (const id of [...this.shown.keys()]) if (id.includes(fragment)) this.shown.delete(id)
  }

  /** The site that draws the bar: the earliest on screen, by message, then by part. */
  drawer(transcript: Transcript): string | undefined {
    // A scroll makes the top-most site report (its first row changed, or it is new), so a site
    // silent since well before the newest report was left behind by a jump without its null.
    let newest = 0
    for (const site of this.shown.values()) newest = Math.max(newest, site.when)
    let best: string | undefined
    let rank = [Infinity, Infinity]
    for (const [id, site] of this.shown) {
      const i = transcript.index(site.key)
      if (i === undefined || site.when < newest - FRAME_MS) continue
      if (i < rank[0]! || (i === rank[0] && site.key.part < rank[1]!)) [best, rank] = [id, [i, site.key.part]]
    }
    return best
  }

  /**
   * Each message's rows: what its sites measured on screen, else the estimate scaled by how far
   * the measured messages ran from theirs, so the thumb jumps less as messages get measured.
   */
  rows(transcript: Transcript): number[] {
    const sums = new Map<number, number>()
    for (const [id, site] of this.measured) {
      const i = transcript.index(site.key)
      // A message out of the read window counts nothing; its site measures again if it is drawn.
      if (i === undefined) this.measured.delete(id)
      else sums.set(i, (sums.get(i) ?? 0) + site.of)
    }
    let measured = 0
    let estimated = 0
    for (const [i, sum] of sums) {
      measured += sum
      estimated += transcript.estimates[i] ?? 0
    }
    const scale = estimated > 0 ? Math.min(2, Math.max(0.5, measured / estimated)) : 1
    return transcript.estimates.map((rows, i) => sums.get(i) ?? Math.round(rows * scale))
  }

  /**
   * The bar `id` draws on a viewport `height` rows tall, or null: the top-most site draws the
   * whole bar from its row `top` (the viewport's first row) down.
   * shortcut: rows of components a mod cannot draw (agent notices, the compact lines) stay
   * estimates, and the sites of one message other than the first count in no offset; exact
   * only if Claude Code ever reports a scroll position.
   */
  bar(id: string, transcript: Transcript, height: number): Bar | null {
    const me = this.shown.get(id)
    if (me === undefined) return null
    this.prune(id, transcript)
    if (this.drawer(transcript) !== id) return null
    const mine = transcript.index(me.key)!
    let before = 0
    let total = 0
    this.rows(transcript).forEach((rows, i) => {
      total += rows
      if (i < mine) before += rows
    })
    const offset = before + me.at.first
    total = Math.max(total, offset + height)
    return { index: mine, visible: height, offset, total }
  }

  /** The sites on screen and the transcript's size, for the debug command. */
  report(transcript?: Transcript): string {
    if (transcript === undefined) return `${this.shown.size} on screen, transcript not read yet`
    const sum = (rows: number[]) => rows.reduce((a, b) => a + b, 0)
    const lines = [...this.shown].map(([id, site]) => {
      const i = transcript.index(site.key)
      return `msg ${i ?? '?'}.${site.key.part} (est ${i === undefined ? '?' : transcript.estimates[i]}) ${id.slice(0, 24)} rows ${site.at.first}-${site.at.last} of ${site.at.of}`
    })
    const head = `${this.shown.size} on screen, ${this.measured.size} measured; ${transcript.estimates.length} messages, ${sum(transcript.estimates)} rows estimated, ${sum(this.rows(transcript))} with measures; drawer ${this.drawer(transcript) ?? 'none'}`
    return [head, ...lines].join('\n')
  }
}
