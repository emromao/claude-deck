// The settings panel's grid: every row of a tab is one line, the label, the control and a dim hint.
// The label column and so every control start at one x on every row of a tab; each control is as
// wide as its own text (ownWidth), and its hint follows it, cut to what is left of the pane. The
// panel asks the surface for PANEL_COLUMNS (the pane's `columns`); a terminal too narrow for that
// gives less (Claude Code 2.1.316: 53 columns in a 121-column terminal), and there the label and
// control columns keep their x and the hint and the notes are cut at the pane's edge, so a row still
// never wraps.

import { expandTabs, isPlain, takeColumns, textWidth } from './width'

/** The panel's width, asked for when it opens; every grid row and note fits it. */
export const PANEL_COLUMNS = 92
/** The label column's cap: a longer label is cut with … */
export const LABEL_MAX = 24
/** The Layout tab's theme rows' label cap: their labels are Claude's theme key names, kept exact (the longest, diffRemovedDimmed, is 17). */
export const THEME_LABEL_MAX = 26
/** A control's least width, its label without the `[ ` and ` ]`: a short one (On, Run) still reads as a button. */
export const CONTROL_MIN = 8
/** A settings list hint's cap, and a row note's (claude.ts, forced.ts): 40 of the 92. */
export const HINT_MAX = 40
/** A note line's cap (a part note, a tab note, a red problem row, the models chart): 24 + 1 + (20 + 4) + 1 + 40 = 90. */
export const NOTE_MAX = 90

/** The text cut to `width` columns with a trailing … when wider, padded to `width` when narrower: one line, never wrapped, its tabs as spaces. */
export function fit(raw: string, width: number): string {
  if (width <= 0) return ''
  const text = expandTabs(raw)
  if (isPlain(text)) return text.length > width ? `${text.slice(0, width - 1)}…` : text.padEnd(width)
  const own = textWidth(text)
  if (own <= width) return text + ' '.repeat(width - own)
  // A wide character that would cross the … leaves a space: the row keeps its width.
  const head = takeColumns(text, width - 1)
  return `${head}…${' '.repeat(width - 1 - textWidth(head))}`
}

/** The first non-empty line of `text`, trimmed ('' for none): a failed run's one-line why. */
export function firstLine(text: string): string {
  return text.split('\n').find(one => one.trim() !== '')?.trim() ?? ''
}

/** The text cut to `width` columns with a trailing … when wider, not padded: a hint, a note or a red row. */
export function cut(text: string, width: number): string {
  return fit(text, Math.min(width, textWidth(text)))
}

/** The widest label's columns, at most `max` (0 for none): the column a tab's controls align at, after one space. */
export function labelWidth(labels: readonly string[], max: number = LABEL_MAX): number {
  return Math.min(max, labels.reduce((width, label) => Math.max(width, textWidth(label)), 0))
}

/** One shared column for a table's controls: its widest control label, at most PANEL_COLUMNS. */
export function controlWidth(labels: readonly string[]): number {
  return labelWidth(labels, PANEL_COLUMNS)
}

/** One control's own width, its label without the `[ ` and ` ]`: the shown text plus its mark (a space and ▾ or ✎), at least CONTROL_MIN, at most `room`. */
export function ownWidth(shown: string, mark: '' | '▾' | '✎', room: number): number {
  return Math.min(room, Math.max(CONTROL_MIN, textWidth(shown) + (mark ? 2 : 0)))
}
