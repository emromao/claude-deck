// The [Image #n] rows under a person's prompt. Claude Code draws each with a ⎿ at column 2 and
// raises no hook for them; the first hooked row drawn under them lays deck's own
// connectors over those ⎿ (rows drawn later paint over the rows before them).
// Which row, and how many images: the transcript file, as $.session.messages carry no row ids and a Thinking group has nothing else to find it by.

import { idPrefix, promptKey } from './stop'

/**
 * The image rows above a row: how many; whether the prompt has no text (an image-only prompt's
 * first image row is drawn with a blank row above and no ⎿: the engine's addMargin, or
 * startsUserTurn under a stamp row); whether it was queued (typed during a turn: its first image
 * row loses the ⎿ only under a stamp row, the engine's `Ao`); its text's promptKey, '' when none.
 */
type ImageRows = { count: number; textless: boolean; queued: boolean; prompt: string }
/** The first drawn row under each prompt with images, by rowKey or `tool:<call id>`; `prompts` counts those prompts. */
export type ImageTargets = { rows: Map<string, ImageRows>; pending: boolean; prompts: number }

type FilterRow = {
  uuid?: unknown
  type?: unknown
  isMeta?: unknown
  attachment?: unknown
  prompt?: unknown
  queued?: unknown
  blocks?: unknown
  pasted?: unknown
  text?: unknown
  tool?: unknown
}

/** Whether Claude Code draws the row: a reply's, a notice, a tool result, a prompt, a queued one; not an attachment or a meta row. */
function drawn(row: FilterRow): boolean {
  return row.type === 'assistant' || row.type === 'system' || (row.type === 'user' && row.isMeta !== true) || (row.attachment === 'queued_command' && row.isMeta !== true)
}

/** The image rows a prompt row hangs under its text, or undefined when none. */
function imageRows(row: FilterRow): ImageRows | undefined {
  if (row.prompt !== true || !Array.isArray(row.blocks)) return undefined
  const blocks = row.blocks as unknown[]
  const text = typeof row.text === 'string' ? row.text.trim() : ''
  const prompt = text === '' ? '' : promptKey(text)
  if (row.queued === true) {
    // The queued renderer draws one image row a pasted id, all under its text row.
    const count = blocks.includes('image') && typeof row.pasted === 'number' ? row.pasted : 0
    return count > 0 ? { count, textless: text === '', queued: true, prompt } : undefined
  }
  // A sent prompt is one row a block: the images after its last other block sit right above the next row.
  const count = blocks.length - 1 - blocks.findLastIndex(type => type !== 'image')
  return count > 0 ? { count, textless: count === blocks.length, queued: false, prompt } : undefined
}

/**
 * The first drawn row under each prompt with images, from the window's rows (imageRowsFromGrep);
 * `pending` while the last such prompt has no drawn row under it yet.
 */
export function imageTargets(found: readonly FilterRow[]): ImageTargets {
  const rows = new Map<string, ImageRows>()
  let open: ImageRows | undefined
  let prompts = 0
  for (const row of found) {
    if (typeof row.uuid !== 'string') continue
    if (open !== undefined && drawn(row)) {
      rows.set(rowKey(row.uuid), open)
      if (typeof row.tool === 'string') rows.set(`tool:${row.tool}`, open)
      open = undefined
    }
    const above = imageRows(row)
    if (above !== undefined) {
      open = above
      prompts++
    }
  }
  return { rows, pending: open !== undefined, prompts }
}

/**
 * The key a drawing finds its row by: a group's `collapsed-<uuid>` (or `brief-…`) is its first
 * row's uuid, and a drawn id keeps the uuid's first four groups (idPrefix).
 */
export function rowKey(requestId: string): string {
  return idPrefix(requestId.slice(-36))
}

/**
 * The connector over each image row's ⎿, top to bottom: ├─, └─ on the last, '' on a first row
 * with no ⎿; `stamped`: the /config message timestamps are on.
 */
export function imageGlyphs({ count, textless, queued }: ImageRows, stamped: boolean): string[] {
  const bare = textless && (!queued || stamped)
  return Array.from({ length: count }, (_, i) => (bare && i === 0 ? '' : i === count - 1 ? '└─' : '├─'))
}
