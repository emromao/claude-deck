// Times from the transcript: each prompt's and row's time, and the texts the duration row and the
// message rows draw them as.

/**
 * Each typed prompt's sent time from a transcript's prompt rows (`promptSource` set), by its text
 * as `text:<trimmed text>`, the latest of equal texts: the row of a just-sent prompt (one with an
 * image, at least) is drawn under the id `placeholder`, not its uuid. A row without a promptSource
 * or a valid time is left out.
 */
export function promptTimes(rows: readonly { timestamp?: unknown; promptSource?: unknown; message?: { content?: unknown } }[]): Map<string, number> {
  const times = new Map<string, number>()
  for (const row of rows) {
    if (typeof row.promptSource !== 'string' || typeof row.timestamp !== 'string') continue
    const content = row.message?.content
    const said = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.flatMap(block => (block?.type === 'text' && typeof block.text === 'string' ? [block.text] : [])).join('\n')
        : ''
    const at = Date.parse(row.timestamp)
    if (said.trim() !== '' && !Number.isNaN(at)) times.set(promptKey(said), at)
  }
  return times
}

/** A prompt's key by its text: its first 500 characters, trimmed (the transcript read keeps 2000). */
export function promptKey(text: string): string {
  // Lines of bare image tags left out: the image-view mod drops them from the drawn row, the
  // transcript keeps them. A prompt of tags alone keeps them, as image-view does.
  // shortcut: image-view keeps a line of tags quoted from an older prompt; such a prompt misses.
  const body = text.split('\n').filter(line => !/^\s*(\[Image #\d+\]\s*)+$/.test(line)).join('\n').trim()
  return `text:${(body || text.trim()).slice(0, 500)}`
}

/**
 * Every transcript row's time by its uuid, from grep -o of `"uuid":"…","timestamp":"…"`, and by
 * idPrefix: a message's requestId is its row's uuid, but a row of a turn with an image was drawn
 * under the same uuid with another last group (`…-b201-000000000000` for `…-b201-e4362e6ecdf7`).
 */
export function rowTimes(text: string): Map<string, number> {
  const times = new Map<string, number>()
  for (const match of text.matchAll(/"uuid":"([^"]+)","timestamp":"([^"]+)"/g)) {
    const at = Date.parse(match[2]!)
    // A time that does not parse is left out, as turnDurationsFromGrep leaves one out.
    if (Number.isNaN(at)) continue
    times.set(match[1]!, at)
    times.set(idPrefix(match[1]!), at)
  }
  return times
}

/** A uuid's first four groups (23 characters), the part a drawn id keeps. */
export function idPrefix(id: string): string {
  return `id:${id.slice(0, 23)}`
}

/** "3s", "1m 4s", "1h 2m 3s": the engine's duration text, whole seconds. */
export function durationText(ms: number): string {
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  return `${Math.floor(m / 60)}h ${m % 60}m ${s % 60}s`
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/** "12:29 AM" (or "00:29", `hour24`) on the local clock; "Fri 11:37 PM" when not on `now`'s day. */
export function clockText(at: number, now: number, hour24 = false): string {
  const d = new Date(at)
  const mm = String(d.getMinutes()).padStart(2, '0')
  const time = hour24
    ? `${String(d.getHours()).padStart(2, '0')}:${mm}`
    : `${d.getHours() % 12 || 12}:${mm} ${d.getHours() < 12 ? 'AM' : 'PM'}`
  return d.toDateString() === new Date(now).toDateString() ? time : `${WEEKDAYS[d.getDay()]} ${time}`
}
