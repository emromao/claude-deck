export type Size = { width: number; height: number }
type Cells = { columns: number; rows: number }

const TILE_ROWS = 6
// Columns per row of a tile box.
const TILE_ASPECT = 4
// A terminal cell is about twice as tall as it is wide.
const CELL_ASPECT = 2
// Each tile adds a border on every side and a label row under the picture.
export const TILE_CHROME_ROWS = 3
const TILE_CHROME_COLUMNS = 2
const GAP = 1

/** The distinct image numbers a draft references, in the order they first appear. */
export function imageNumbers(draft: string): number[] {
  const seen = new Set<number>()
  for (const match of draft.matchAll(/\[Image #(\d+)\]/g)) seen.add(Number(match[1]))
  return [...seen]
}

/** The part of a drawn row's id its transcript row shares: the uuid's first four groups. */
export function uuidPrefix(requestId: string): string {
  return requestId.slice(-36).slice(0, 23)
}

/**
 * The `imagePasteIds` of the transcript row a drawn row with this id stands for — the images the
 * message really carried, since its text may quote an older message's tag. A row of an image turn
 * is drawn under its uuid with another last group, so rows match by the first four groups, and of
 * those the one with pasted ids wins. `jsonl` holds the lines a grep for that prefix returned: each
 * line is parsed (bad ones skipped), the ids filtered to integers, `[]` when a row matches but
 * carries none, `undefined` when no row matches.
 */
export function pastedIds(jsonl: string, requestId: string): number[] | undefined {
  const prefix = uuidPrefix(requestId)
  let matched = false
  for (const line of jsonl.split('\n')) {
    let row: { uuid?: unknown; imagePasteIds?: unknown }
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (typeof row?.uuid !== 'string' || !row.uuid.startsWith(prefix)) continue
    matched = true
    if (Array.isArray(row.imagePasteIds)) return row.imagePasteIds.filter((id): id is number => Number.isInteger(id))
  }
  return matched ? [] : undefined
}

/**
 * `text` less its lines that hold nothing but image tags the message really carried (`ids`),
 * as the engine's "⎿ [Image #n]" rows show them. A line naming a tag the message didn't carry
 * — one quoted from an earlier message — keeps its text.
 */
export function withoutTagLines(text: string, ids: readonly number[]): string {
  const carried = new Set(ids)
  return text
    .split('\n')
    .filter(line => {
      if (!/^\s*(\[Image #\d+\]\s*)+$/.test(line)) return true
      return [...line.matchAll(/\[Image #(\d+)\]/g)].some(match => !carried.has(Number(match[1])))
    })
    .join('\n')
    .trimEnd()
}

/** Width and height from a PNG's IHDR chunk, or null when the bytes aren't a PNG. */
export function pngSize(base64: string): Size | null {
  // 24 bytes cover the signature and IHDR's width and height; 32 base64 chars decode to exactly 24.
  const head = Uint8Array.from(atob(base64.slice(0, 32)), char => char.charCodeAt(0))
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (head.length < 24 || signature.some((byte, i) => head[i] !== byte)) return null
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength)
  const width = view.getUint32(16)
  const height = view.getUint32(20)
  return width > 0 && height > 0 ? { width, height } : null
}

/** The largest picture box inside `columns` x `rows` cells that keeps the picture's aspect ratio; an Image takes 1 to 255 each way. */
export function fitBox(size: Size | null, columns: number, rows: number): Cells {
  const maxC = Math.min(255, Math.max(1, columns))
  const maxR = Math.min(255, Math.max(1, rows))
  if (size === null) return { columns: maxC, rows: maxR }
  const { width, height } = size
  const c = Math.min(maxC, Math.max(1, Math.round((maxR * CELL_ASPECT * width) / height)))
  const r = Math.min(maxR, Math.max(1, Math.round((c * height) / (CELL_ASPECT * width))))
  return { columns: c, rows: r }
}

/**
 * Picture boxes for one row of tiles that fits the band whole, so it never scrolls:
 * the tallest tiles whose chrome fits in `maxRows` and whose total width fits in `bodyColumns`.
 * When even one-row tiles are too wide, only the first ones that fit beside a `+N` label for
 * the rest; none when the band is too small for one tile.
 */
export function fitRow(sizes: readonly (Size | null)[], maxRows: number, bodyColumns: number): Cells[] {
  if (maxRows < TILE_CHROME_ROWS + 1) return []
  const tallest = Math.min(TILE_ROWS, maxRows - TILE_CHROME_ROWS)
  for (let tileRows = tallest; tileRows > 1; tileRows--) {
    const cells = sizes.map(() => ({ columns: tileRows * TILE_ASPECT, rows: tileRows }))
    if (rowWidth(cells, 0) <= bodyColumns) return cells
  }
  const cells = sizes.map(() => ({ columns: TILE_ASPECT, rows: 1 }))
  let count = cells.length
  while (count > 0 && rowWidth(cells.slice(0, count), cells.length - count) > bodyColumns) count--
  return cells.slice(0, count)
}

function rowWidth(cells: readonly Cells[], hidden: number): number {
  const tiles = cells.reduce((sum, c) => sum + c.columns + TILE_CHROME_COLUMNS, 0) + GAP * Math.max(0, cells.length - 1)
  return hidden > 0 ? tiles + GAP + `+${hidden}`.length : tiles
}

type Env = Readonly<Record<string, string | undefined>>

/**
 * Whether Claude Code will draw `Image` as a real picture. It decides that itself and doesn't tell
 * mods, so this mirrors its rule as far as the environment shows it: always when
 * CLAUDE_CODE_FORCE_TERMINAL_IMAGES is set; otherwise never inside tmux or screen or in a
 * background session, and only when the terminal is kitty or Ghostty (it goes by the terminal's
 * name, so other kitty-protocol terminals such as WezTerm still get the `alt` text).
 * `CLAUDE_IMAGE_VIEW_RENDERER` overrides the guess: `image` for the picture, `blocks` for colored half blocks.
 */
export function drawsPictures(env: Env): boolean {
  const forced = env.CLAUDE_IMAGE_VIEW_RENDERER
  if (forced === 'image' || forced === 'blocks') return forced === 'image'
  if (env.CLAUDE_CODE_FORCE_TERMINAL_IMAGES) return true
  if (env.TMUX || env.STY || env.CLAUDE_CODE_SESSION_KIND === 'bg') return false
  return (
    Boolean(env.KITTY_WINDOW_ID || env.GHOSTTY_RESOURCES_DIR) ||
    /kitty|ghostty/i.test(env.TERM ?? '') ||
    /^ghostty$/i.test(env.TERM_PROGRAM ?? '')
  )
}

// A chunk of bytes per String.fromCharCode call: far under any engine's argument limit.
const CHUNK = 0x8000
// The runtime's own base64 methods; an older one lacks them.
const FROM_BASE64 = (Uint8Array as unknown as { fromBase64?: (text: string) => Uint8Array }).fromBase64
const TO_BASE64 = (Uint8Array.prototype as unknown as { toBase64?: (this: Uint8Array) => string }).toBase64

/** `base64`'s bytes through atob: the fallback for a runtime without Uint8Array.fromBase64. */
export function atobBytes(base64: string): Uint8Array {
  return Uint8Array.from(atob(base64), char => char.charCodeAt(0))
}

/** `bytes` as base64 through btoa: the fallback for a runtime without Uint8Array's toBase64. */
export function btoaText(bytes: Uint8Array): string {
  let text = ''
  for (let at = 0; at < bytes.length; at += CHUNK) text += String.fromCharCode(...bytes.subarray(at, at + CHUNK))
  return btoa(text)
}

/** `base64`'s bytes: Uint8Array.fromBase64 where the runtime has it, else atob. */
export const fromBase64 = (base64: string): Uint8Array => (FROM_BASE64 !== undefined ? FROM_BASE64.call(Uint8Array, base64) : atobBytes(base64))

/** `bytes` as base64: Uint8Array's toBase64 where the runtime has it, else btoa. */
export const toBase64 = (bytes: Uint8Array): string => (TO_BASE64 !== undefined ? TO_BASE64.call(bytes) : btoaText(bytes))

/**
 * The cells of a `Raster` that draws `rgb` (a `width` x `height` thumbnail) in `columns` x `rows`
 * cells, base64. Each cell is an upper half block, so it holds two pixels: the top as its
 * foreground and the bottom as its background.
 */
export function blockCells(thumb: { width: number; height: number; rgb: Uint8Array }, columns: number, rows: number): string {
  const pixelRows = rows * 2
  const average = (px: number, py: number): number => {
    // The box of source pixels under output pixel (px, py), at least one pixel wide and tall.
    const x0 = Math.floor((px * thumb.width) / columns)
    const x1 = Math.max(x0 + 1, Math.floor(((px + 1) * thumb.width) / columns))
    const y0 = Math.floor((py * thumb.height) / pixelRows)
    const y1 = Math.max(y0 + 1, Math.floor(((py + 1) * thumb.height) / pixelRows))
    let r = 0
    let g = 0
    let b = 0
    let n = 0
    for (let y = y0; y < y1 && y < thumb.height; y++) {
      for (let x = x0; x < x1 && x < thumb.width; x++, n++) {
        const at = (y * thumb.width + x) * 3
        r += thumb.rgb[at]!
        g += thumb.rgb[at + 1]!
        b += thumb.rgb[at + 2]!
      }
    }
    n = n || 1
    return (Math.round(r / n) << 16) | (Math.round(g / n) << 8) | Math.round(b / n)
  }
  const words = new Uint32Array(columns * rows * 3)
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      const at = (row * columns + column) * 3
      words[at] = 0x2580
      words[at + 1] = average(column, row * 2)
      words[at + 2] = average(column, row * 2 + 1)
    }
  }
  return toBase64(new Uint8Array(words.buffer))
}

/**
 * The tile button's label: `open #n` centred and padded so the drawn `[ label ]` spans the
 * tile's `columns`, a bigger target under the picture; `#n` alone where that does not fit.
 */
export function tileLabel(n: number, columns: number): string {
  return centredLabel(`open #${n}`, columns, `#${n}`)
}

export function closeLabel(columns: number): string {
  return centredLabel('close', columns, 'close')
}

function centredLabel(text: string, columns: number, narrow: string): string {
  const room = columns - 4 // the "[ " and " ]" the terminal draws around a label
  if (room < text.length) return narrow
  const left = Math.ceil((room - text.length) / 2)
  return ' '.repeat(left) + text + ' '.repeat(room - text.length - left)
}
