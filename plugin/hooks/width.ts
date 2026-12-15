// A string's width in terminal columns, not its UTF-16 length: each grapheme (Intl.Segmenter) is
// 2 columns when East Asian Wide or Fullwidth or an emoji, 0 when only combining or zero-width
// marks or control bytes, else 1; a tab runs to the next multiple of TAB columns. Printable ASCII
// skips the segmenter: one column a character, no copy.

const PLAIN = /^[ -~]*$/
/** A tab stop every 8 columns, as a terminal sets them. */
const TAB = 8
// East Asian Wide and Fullwidth blocks (Hangul jamo, CJK, kana, Yi, Hangul syllables, fullwidth
// forms, the ideograph planes), an emoji drawn as one, an emoji asked for with VS16, a keycap.
const WIDE =
  /[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uA960-\uA97F\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6\u{16FE0}-\u{18AFF}\u{1B000}-\u{1B2FF}\u{1F200}-\u{1F2FF}\u{20000}-\u{3FFFD}\u20E3]|\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F/u
const ZERO = /^[\p{M}\p{Default_Ignorable_Code_Point}\p{Cc}]+$/u
const segmenter = new Intl.Segmenter()

/** Whether every character of `text` is one column (printable ASCII): the fast path. */
export function isPlain(text: string): boolean {
  return PLAIN.test(text)
}

/** One grapheme's columns: 0, 1 or 2. */
export function graphemeWidth(grapheme: string): number {
  return ZERO.test(grapheme) ? 0 : WIDE.test(grapheme) ? 2 : 1
}

/** The graphemes of `text`, read lazily: a loop that stops early segments no further. */
export function graphemes(text: string) {
  return segmenter.segment(text)
}

/** `text` with each tab as the spaces to the next tab stop, counted from its line's start. */
export function expandTabs(text: string): string {
  if (!text.includes('\t')) return text
  return text
    .split('\n')
    .map(line => {
      let out = ''
      let col = 0
      let from = 0
      for (let at = line.indexOf('\t'); at >= 0; at = line.indexOf('\t', from)) {
        const piece = line.slice(from, at)
        col += textWidth(piece)
        const pad = TAB - (col % TAB)
        out += piece + ' '.repeat(pad)
        col += pad
        from = at + 1
      }
      return out + line.slice(from)
    })
    .join('\n')
}

/** The columns a terminal draws `text` in (one line: a newline, as any control byte, counts none). */
export function textWidth(text: string): number {
  if (isPlain(text)) return text.length
  if (text.includes('\t')) return textWidth(expandTabs(text))
  let width = 0
  for (const { segment } of segmenter.segment(text)) width += graphemeWidth(segment)
  return width
}

/** The longest head of `text` at most `columns` wide (its tabs as spaces); a wide grapheme that would cross the edge is left out whole. */
export function takeColumns(text: string, columns: number): string {
  if (columns <= 0) return ''
  if (isPlain(text)) return text.length > columns ? text.slice(0, columns) : text
  if (text.includes('\t')) return takeColumns(expandTabs(text), columns)
  let used = 0
  for (const { segment, index } of segmenter.segment(text)) {
    used += graphemeWidth(segment)
    if (used > columns) return text.slice(0, index)
  }
  return text
}
