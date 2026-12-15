// The Models tab's scatter as braille text: 2×4 dots per cell, a log X axis (cost, time or output tokens per
// task) and Y 0–70 (the AA Intelligence Index, 70 on the top row). A point is a 2×2 dot block in its family's
// colour; the points, by x then by higher y, get the letters A–Z then a–z, each drawn in its point's cell (or
// the nearest free cell on that row, right first) and listed in the returned key, which the panel prints as
// letter, model, effort and values. The Pareto line and the most attractive quadrant's edges are dotted lines
// under the points. A 4-cell gutter on the left holds the Y axis, its 0/20/40/60 rows marked. The X axis runs
// from the 1-2-5 value at or below the lowest point to the one at or above the highest, and the last line
// holds its ticks, formatted as on the page.

export type ChartPoint = { id: string; family: string; name: string; label: string; n: number; x: number; y: number }
export type ChartMetric = 'cost' | 'time' | 'tokens'

/** One colour per model family: its dots, its labels and the legend. */
export const FAMILY_COLORS: Readonly<Record<string, string>> = {
  opus: '#d97757',
  sonnet: '#6a9bcc',
  haiku: '#c9a227',
  fable: '#b07cc6',
  glm: '#4fb3a9',
}
/** The Pareto line's and the quadrant edges' dots, and their legend items. */
export const PARETO_COLOR = 'gray'
export const QUADRANT_COLOR = 'green'
/** The Y axis' top: every AA index score sits below it. */
const Y_MAX = 70
/** The one line drawn when no point can go on the chart. */
export const NO_DATA = 'no data in this range'
/** The braille bit of the dot at [column][row] inside a cell: the cell's char is U+2800 plus its bits. */
const BIT = [
  [0x01, 0x02, 0x04, 0x40],
  [0x08, 0x10, 0x20, 0x80],
]

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v))

/** A tick's text: `$0.04`, `12 s`, `40K`. */
export function tickText(value: number, metric: ChartMetric): string {
  const short = value >= 1e6 ? `${+(value / 1e6).toPrecision(3)}M` : value >= 1e3 ? `${+(value / 1e3).toPrecision(3)}K` : `${+value.toPrecision(3)}`
  return metric === 'cost' ? `$${short}` : metric === 'time' ? `${short} s` : short
}

/** Two columns read down: the left column holds the first ceil(n/2) items, the right the rest (undefined: none). */
export function columnMajor<T>(items: readonly T[]): [T, T | undefined][] {
  const rows = Math.ceil(items.length / 2)
  return items.slice(0, rows).map((left, at) => [left, items[rows + at]])
}

/** The point letters, in key order. */
// shortcut: 52 letters, a point past the 52nd gets none; upgrade to two-letter marks if a range ever shows more.
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
/** The Y axis' gutter: 3 cells of value, then the axis line. */
const GUTTER = 4

/** The 1-2-5 values from the last one at or below `lo` to the first one at or above `hi`, two at least. */
function steps(lo: number, hi: number): number[] {
  const all: number[] = []
  for (let k = Math.floor(Math.log10(lo)) - 1; k <= Math.ceil(Math.log10(hi)) + 1; k++) {
    for (const m of [1, 2, 5]) all.push(+(m * 10 ** k).toPrecision(1))
  }
  const first = all.filter((v) => v <= lo).length - 1
  return all.slice(first, Math.max(first + 1, all.findIndex((v) => v >= hi)) + 1)
}

/**
 * The chart as `rows` braille lines `cols` cells wide (the Y gutter included) plus the X axis line, one colour per
 * cell (undefined: the default text colour), and the key: each lettered point's letter and id, in letter order.
 * A point with no positive x never goes on the log axis; none left gives NO_DATA.
 */
export function brailleChart(
  points: ChartPoint[],
  pareto: string[],
  quadrant: { x: number; y: number },
  columns: number,
  rows: number,
  metric: ChartMetric,
): { lines: string[]; colors: (string | undefined)[][]; key: { letter: string; id: string }[] } {
  const shown = points.filter((p) => p.x > 0 && Number.isFinite(p.x) && Number.isFinite(p.y)).sort((a, b) => a.x - b.x || b.y - a.y)
  if (shown.length === 0) return { lines: [NO_DATA], colors: [new Array<undefined>(NO_DATA.length).fill(undefined)], key: [] }
  const cols = columns - GUTTER
  const ticks = steps(Math.min(...shown.map((p) => p.x)), Math.max(...shown.map((p) => p.x)))
  const lo = Math.log10(ticks[0]!)
  const span = Math.log10(ticks[ticks.length - 1]!) - lo
  const width = cols * 2
  const height = rows * 4
  const grid = <T>(fill: T): T[][] => Array.from({ length: rows }, () => new Array<T>(cols).fill(fill))
  const bits = grid(0)
  const colors = grid<string | undefined>(undefined)
  const label = grid<string | undefined>(undefined)

  // The top-left dot of a value's 2×2 block, so the block always fits the grid.
  const at = (x: number, y: number): [number, number] => [
    Math.round(clamp01((Math.log10(x) - lo) / span) * (width - 2)),
    Math.round((1 - clamp01(y / Y_MAX)) * (height - 2)),
  ]
  const dot = (dx: number, dy: number, color: string | undefined): void => {
    const c = dx >> 1
    const r = dy >> 2
    if (c < 0 || c >= cols || r < 0 || r >= rows) return
    bits[r]![c]! |= BIT[dx & 1]![dy & 3]!
    colors[r]![c] = color
  }
  const dotted = ([x0, y0]: [number, number], [x1, y1]: [number, number], color: string): void => {
    const n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1)
    for (let i = 0; i <= n; i += 2) dot(Math.round(x0 + ((x1 - x0) * i) / n), Math.round(y0 + ((y1 - y0) * i) / n), color)
  }

  if (quadrant.x > 0 && Number.isFinite(quadrant.x) && Number.isFinite(quadrant.y)) {
    const [qx, qy] = at(quadrant.x, quadrant.y)
    dotted([0, qy], [qx, qy], QUADRANT_COLOR)
    dotted([qx, 0], [qx, qy], QUADRANT_COLOR)
  }
  const front = shown.filter((p) => pareto.includes(p.id)).sort((a, b) => a.x - b.x)
  for (let i = 1; i < front.length; i++) dotted(at(front[i - 1]!.x, front[i - 1]!.y), at(front[i]!.x, front[i]!.y), PARETO_COLOR)

  const blocks = shown.map((p) => at(p.x, p.y))
  shown.forEach((p, i) => {
    const [px, py] = blocks[i]!
    for (const dx of [0, 1]) for (const dy of [0, 1]) dot(px + dx, py + dy, FAMILY_COLORS[p.family])
  })
  // Letters after every dot is down; one with no free cell on its row is dropped, its dot stays.
  const key: { letter: string; id: string }[] = []
  shown.slice(0, LETTERS.length).forEach((p, i) => {
    const [px, py] = blocks[i]!
    const r = py >> 2
    const c0 = px >> 1
    const free = (c: number): boolean => label[r]![c] === undefined
    let c = c0
    while (c < cols && !free(c)) c++
    if (c >= cols) for (c = c0 - 1; c >= 0 && !free(c); c--);
    if (c < 0) return
    const letter = LETTERS[key.length]!
    label[r]![c] = letter
    colors[r]![c] = FAMILY_COLORS[p.family]
    key.push({ letter, id: p.id })
  })

  const ylabel = new Array<string>(rows).fill('   │')
  for (const v of [0, 20, 40, 60]) {
    const r = at(1, v)[1] >> 2
    if (r < rows) ylabel[r] = `${String(v).padStart(3)}┤`
  }
  const lines = bits.map((row, r) => ylabel[r] + row.map((b, c) => label[r]![c] ?? (b ? String.fromCharCode(0x2800 + b) : ' ')).join(''))
  const axis = new Array<string>(cols).fill(' ')
  // Decades first, then 5s, then 2s: the ticks that read best get the room.
  const rank = (v: number): number => [1, 5, 2].indexOf(Number(v.toExponential(0)[0]))
  for (const v of [...ticks].sort((a, b) => rank(a) - rank(b))) {
    const text = tickText(v, metric)
    if (text.length > cols) continue
    const start = Math.max(0, Math.min(cols - text.length, ((at(v, 0)[0] + 1) >> 1) - (text.length >> 1)))
    if (axis.slice(Math.max(0, start - 1), start + text.length + 1).some((ch) => ch !== ' ')) continue
    for (let i = 0; i < text.length; i++) axis[start + i] = text[i]!
  }
  const gutter = new Array<undefined>(GUTTER).fill(undefined)
  return {
    lines: [...lines, `   └${axis.join('')}`],
    colors: [...colors.map((row) => [...gutter, ...row]), new Array<undefined>(columns).fill(undefined)],
    key,
  }
}
