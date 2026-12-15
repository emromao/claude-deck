// Selection core for deck's prompt selection: pure functions over the prompt text.
// Positions are JS string indices; char moves step over whole code points.

export type Sel = { anchor: number; focus: number }

export type Move =
  | 'char-left'
  | 'char-right'
  | 'word-left'
  | 'word-right'
  | 'line-start'
  | 'line-end'
  | 'line-up'
  | 'line-down'
  | 'text-start'
  | 'text-end'

// The fixed palette: the 6 selection backgrounds a WezTerm config can know, so its
// Ctrl+C copy check matches only a cell deck highlighted. The panel offers these alone.
export const SELECTION_COLORS: readonly { name: string; hex: string }[] = [
  { name: 'blue', hex: '#3a5fcd' },
  { name: 'green', hex: '#2e7d4f' },
  { name: 'purple', hex: '#6a3fb5' },
  { name: 'orange', hex: '#a8562a' },
  { name: 'red', hex: '#a33a4e' },
  { name: 'teal', hex: '#2a7a85' },
]

export const DEFAULT_SELECTION = '#3a5fcd'

const WORD = /[\p{L}\p{N}_]/u

const isWord = (ch: string | undefined): boolean => ch !== undefined && WORD.test(ch)

// True when text[i] is the second half of a surrogate pair.
const isLowSurrogate = (t: string, i: number): boolean => (t.charCodeAt(i) & 0xfc00) === 0xdc00

// Start of the logical line holding index i; lastIndexOf reads a negative fromIndex as 0, hence the guard.
const lineStart = (t: string, i: number): number => (i > 0 ? t.lastIndexOf('\n', i - 1) + 1 : 0)

// A column landing on the second half of a surrogate pair steps back onto the whole code point.
const snap = (t: string, i: number): number => (isLowSurrogate(t, i) ? i - 1 : i)

export function moveFocus(text: string, at: number, move: Move): number {
  const n = text.length
  switch (move) {
    case 'char-left': {
      if (at <= 0) return 0
      let i = at - 1
      if (i > 0 && isLowSurrogate(text, i)) i--
      return i
    }
    case 'char-right': {
      if (at >= n) return n
      let i = at + 1
      if (i < n && isLowSurrogate(text, i)) i++
      return i
    }
    case 'word-left': {
      let i = at
      while (i > 0 && !isWord(text[i - 1])) i--
      while (i > 0 && isWord(text[i - 1])) i--
      return i
    }
    case 'word-right': {
      let i = at
      while (i < n && !isWord(text[i])) i++
      while (i < n && isWord(text[i])) i++
      return i
    }
    case 'line-start':
      return lineStart(text, at)
    case 'line-end': {
      const nl = text.indexOf('\n', at)
      return nl === -1 ? n : nl
    }
    // Logical lines split at \n, same column clamped to the target line; no line there -> the text edge.
    case 'line-up': {
      const start = lineStart(text, at)
      if (start === 0) return 0
      return snap(text, Math.min(lineStart(text, start - 1) + at - start, start - 1))
    }
    case 'line-down': {
      const nl = text.indexOf('\n', at)
      if (nl === -1) return n
      const below = text.indexOf('\n', nl + 1)
      return snap(text, Math.min(nl + 1 + at - lineStart(text, at), below === -1 ? n : below))
    }
    case 'text-start':
      return 0
    case 'text-end':
      return n
  }
}

export function extend(text: string, sel: Sel | null, cursor: number, move: Move): Sel | null {
  const anchor = sel ? sel.anchor : cursor
  const focus = moveFocus(text, sel ? sel.focus : cursor, move)
  if (focus === anchor) return null
  return { anchor, focus }
}

export function selectAll(text: string): Sel | null {
  return text === '' ? null : { anchor: 0, focus: text.length }
}

export function bounds(sel: Sel): [number, number] {
  return sel.anchor <= sel.focus ? [sel.anchor, sel.focus] : [sel.focus, sel.anchor]
}

export function replaceSel(text: string, sel: Sel, input: string): { text: string; cursor: number } {
  const [start, end] = bounds(sel)
  return { text: text.slice(0, start) + input + text.slice(end), cursor: start + input.length }
}

// Claude's real cursor: always the right end. Claude paints its caret over the cell at the
// cursor, and that cell loses the selection colour: a caret on the first selected cell hid
// a one-cell selection and kept WezTerm (which reads the cell before the caret) from seeing
// a left-made one. At the right end Backspace also always reaches the hook.
export function realCursor(sel: Sel): number {
  return bounds(sel)[1]
}

export function decorate(sel: Sel, color: string): { start: number; end: number; backgroundColor: string } {
  const [start, end] = bounds(sel)
  return { start, end, backgroundColor: color }
}
