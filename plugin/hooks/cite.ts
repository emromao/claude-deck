import type { SignalRow, SignalRun } from './signal'

export type CiteItem = { id: string; head: string; lines: string[] }
export type CiteTarget = { requestId: string; block: string; item: CiteItem }
export type CiteTest = (id: string, lead?: string) => boolean
export const ID_FORM = String.raw`[A-Z]{1,2}\d{1,2}`
export const CITE = new RegExp(String.raw`(?<![\p{L}\p{N}])${ID_FORM}(?![\p{L}\p{N}])`, 'gu')
// `A2. x`, `A2) x`, and a bullet line `- A2: x` (models often write the colon form in a list).
const ITEM = new RegExp(String.raw`^(?: *[-*+] +(?=${ID_FORM}:)|(?: *[-*+] +)?(?=${ID_FORM}[.)]))(${ID_FORM})[.):] +(.*)$`)

export function blockKey(requestId: string, text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193)
  return `${requestId}-${(hash >>> 0).toString(36)}`
}

function* sourceLines(text: string) {
  let fence = ''
  for (const line of text.split(/\r\n?|\n/)) {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    const inside = fence !== ''
    if (mark && !inside && !(mark[1]![0] === '`' && mark[2]!.includes('`'))) fence = mark[1]!
    else if (mark && mark[1]!.startsWith(fence) && !mark[2]!.trim()) fence = ''
    yield { line, fenced: inside || fence !== '' }
  }
}

export function listItems(text: string): CiteItem[] {
  const items: CiteItem[] = []
  let current: CiteItem | undefined
  let blanks: string[] = []
  for (const { line, fenced } of sourceLines(text)) {
    const m = fenced ? null : ITEM.exec(line)
    if (m) {
      current = { id: m[1]!, head: m[2]!, lines: [line] }
      items.push(current)
      blanks = []
    } else if (current) {
      if (!line.trim()) blanks.push(line)
      else {
        if (blanks.length && !/^\s/.test(line)) current = undefined
        else current.lines.push(...blanks, line)
        blanks = []
      }
    }
  }
  return items
}

export function sameHead(a: string, b: string): boolean {
  const first = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.slice(0, 2).join(' ')
  return first(a) === first(b) && first(a) !== undefined
}

type Entry = CiteTarget & { order: number; seq: number }
export class CiteMap {
  version = 0
  private byId = new Map<string, Entry[]>()
  private blocks = new Map<string, { ids: string[]; signature: string }>()

  note(block: string, requestId: string, order: number, items: readonly CiteItem[]): boolean {
    const old = this.blocks.get(block)
    const signature = JSON.stringify([requestId, order, items])
    if (old?.signature === signature || (!old && !items.length)) return false
    for (const id of old?.ids ?? []) {
      const kept = this.byId.get(id)!.filter(entry => entry.block !== block)
      if (kept.length) this.byId.set(id, kept)
      else this.byId.delete(id)
    }
    this.version++
    if (items.length) this.blocks.set(block, { ids: [...new Set(items.map(item => item.id))], signature })
    else this.blocks.delete(block)
    for (const item of items) {
      const entries = this.byId.get(item.id) ?? []
      entries.push({ block, requestId, order, item, seq: this.version })
      this.byId.set(item.id, entries)
    }
    return true
  }

  /** Forgets every block: a /clear or a resume starts another conversation. */
  clear(): void {
    this.byId.clear()
    this.blocks.clear()
    this.version++
  }

  target(id: string, before: number, self: string): CiteTarget | undefined {
    let best: Entry | undefined
    for (const e of this.byId.get(id) ?? []) {
      if (e.block !== self && e.order < before && (!best || e.order > best.order || (e.order === best.order && e.seq > best.seq))) best = e
    }
    return best && { requestId: best.requestId, block: best.block, item: best.item }
  }

  test(before: number, self: string, reply: boolean): CiteTest {
    return (id, lead) => {
      const target = this.target(id, before, self)
      return target !== undefined && (!reply || lead === undefined || sameHead(lead, target.item.head))
    }
  }
}

export function cardText(item: CiteItem): string {
  return [`${item.id}. ${item.head}`, ...item.lines.slice(1, 6)].join('\n') + (item.lines.length > 6 ? ' …' : '')
}

// Consume protected spans before looking for IDs, leaving their original markup in the plain runs.
const PROTECTED = /(?<!`)(`+)(?!`).+?(?<!`)\1(?!`)|\*\*.+?\*\*|__.+?__|\[[^\]]*\](?:\((?:[^()\n]|\([^()]*\))*\)|\[[^\]]*\])|https?:\/\/[^\s<>]+/g
/** `lineStart`: the text starts a line, so a leading `A2.` is a list item whose heading the test reads. */
export function splitCites(text: string, test: CiteTest, lineStart = true): SignalRun[] {
  const spans = text.matchAll(PROTECTED)
  let span = spans.next().value
  const lead = lineStart ? ITEM.exec(text) : null
  const runs: SignalRun[] = []
  let at = 0
  for (const m of text.matchAll(CITE)) {
    while (span && span.index + span[0].length <= m.index) span = spans.next().value
    if (span && m.index >= span.index) continue
    if (!test(m[0], lead && m.index === lead[0].indexOf(lead[1]!) ? lead[2] : undefined)) continue
    if (m.index > at) runs.push({ text: text.slice(at, m.index) })
    runs.push({ text: m[0], kind: 'cite' })
    at = m.index + m[0].length
  }
  if (at < text.length) runs.push({ text: text.slice(at) })
  return runs
}

// shortcut: one line at a time, so an inline code span that runs over a line break shows its IDs as cites; rare in a prompt, upgrade if seen.
export function citeLines(text: string, test: CiteTest): (SignalRun[] | undefined)[] {
  return Array.from(sourceLines(text), ({ line, fenced }) => {
    if (fenced) return undefined
    const runs = splitCites(line, test)
    return runs.some(run => run.kind === 'cite') ? runs : undefined
  })
}

export function itemLines(rows: readonly SignalRow[], id: string): [number, number][] {
  const result: [number, number][] = []
  let itemRow: number | undefined
  for (const [r, row] of rows.entries()) {
    if (itemRow !== undefined && (row.indent ?? 0) <= (rows[itemRow]!.indent ?? 0)) break
    for (const [l, line] of row.lines.entries()) {
      const first = l === 0 && row.lead?.kind === 'id' ? row.lead : line[0]
      if (first?.kind === 'id') {
        if (r === itemRow) return result
        if (itemRow === undefined && first.text === id) itemRow = r
      }
      if (itemRow !== undefined) result.push([r, l])
    }
  }
  return result
}

export function wordsOf(runs: readonly SignalRun[]): SignalRun[][] {
  const words: SignalRun[][] = []
  let word: SignalRun[] = []
  for (const run of runs) {
    const pieces = run.kind === 'cite' ? [run.text] : run.text.match(/[^ ]+ *| +/g) ?? []
    for (const text of pieces) {
      word.push({ ...run, text })
      if (text.endsWith(' ')) {
        words.push(word)
        word = []
      }
    }
  }
  if (word.length) words.push(word)
  return words
}
