// The chat's scrollbar (the patched engine's scroll set, CLAUDE_DECK_SCROLL=1): a Client 1 column wide, as
// tall as the transcript's viewport, in the column the engine keeps at the transcript's right. It draws on
// the drawing thread: ▲, the track with its thumb, ▼. A press on an arrow moves 3 rows, one on the track
// jumps there, and a held thumb follows the pointer at once; each move posts { row } or { by } to the hooks
// module (scrollbar.tsx), which moves the transcript. The props are the engine's own numbers.
import type { ClientModule, ClientPointerEvent } from 'claude-code'

/** The transcript's rows: the first one shown (`top`), all of them (`height`), the ones the viewport shows. */
export type ScrollState = { top: number; height: number; viewport: number }
/** The bar over `rows` cells: arrows or none, the track's cells, the thumb's size and first cell, the last top. */
export type Bar = { arrows: boolean; track: number; size: number; start: number; last: number }

// The rows an arrow press moves.
export const ARROW_ROWS = 3
const TRACK = '#2b2b2b'
const THUMB = '#7a7a7a'
const HELD = '#b0b0b0'
const GREY = '#9a9a9a'

const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n))

/** Where the thumb stands for `at` over `rows` cells; the thumb keeps 1 cell at least, the whole track when all fits. */
export function barOf(at: ScrollState, rows: number): Bar {
  const arrows = rows >= 3
  const track = Math.max(0, rows - (arrows ? 2 : 0))
  const last = Math.max(0, at.height - at.viewport)
  const size = last === 0 ? track : clamp(Math.round((track * at.viewport) / Math.max(1, at.height)), 1, track)
  const start = track === size ? 0 : Math.round(((track - size) * clamp(at.top, 0, last)) / last)
  return { arrows, track, size, start, last }
}

/** The top row that puts the thumb's first cell at `start` (any cell, clamped to the track). */
export function rowAt(bar: Bar, start: number): number {
  const span = bar.track - bar.size
  return span <= 0 ? 0 : Math.round((clamp(start, 0, span) * bar.last) / span)
}

/** The thumb's first cell while held: the pointer's track cell less where the thumb was taken. */
export const heldStart = (bar: Bar, y: number, grab: number) => clamp(y - (bar.arrows ? 1 : 0) - grab, 0, bar.track - bar.size)

/** What a pointer event asks: a move by rows, a top row, the thumb taken at `grab`, let go, or nothing. */
export function pointerAsk(bar: Bar, e: ClientPointerEvent, grab: number | undefined): { by?: number; row?: number; grab?: number; drop?: true } {
  if (e.type === 'up') return grab === undefined ? {} : { drop: true }
  // A thumb that fills the track has no room to move: rowAt's 0 would jump to the top.
  if (e.type === 'move') return grab === undefined || e.button === undefined || bar.size >= bar.track ? {} : { row: rowAt(bar, heldStart(bar, e.y, grab)) }
  if (e.type !== 'down' || e.button !== 'left') return {}
  if (bar.arrows && e.y === 0) return { by: -ARROW_ROWS }
  if (bar.arrows && e.y === bar.track + 1) return { by: ARROW_ROWS }
  const cell = e.y - (bar.arrows ? 1 : 0)
  if (cell < 0 || cell >= bar.track) return {}
  if (cell >= bar.start && cell < bar.start + bar.size) return { grab: cell - bar.start }
  // A press beside the thumb centres it there, and holds it: the press may go on as a drag.
  const centre = Math.floor(bar.size / 2)
  return { row: rowAt(bar, cell - centre), grab: centre }
}

// Where the thumb was taken and the pointer's row since; empty while no thumb is held.
type Held = { grab?: number; y?: number }

const Scrollbar: ClientModule<ScrollState, Held> = (at, surface) => {
  const { Box, Text } = surface.elements
  const bar = barOf(at, at.viewport)
  const held = surface.state ?? {}
  // Set on every drawing (a later call replaces it), so the listener reads these props.
  surface.onPointer(e => {
    const ask = pointerAsk(bar, e, held.grab)
    if (ask.by !== undefined) surface.post({ by: ask.by })
    if (ask.row !== undefined) surface.post({ row: ask.row })
    if (ask.drop) surface.setState({})
    else if (ask.grab !== undefined || ask.row !== undefined) surface.setState({ grab: ask.grab ?? held.grab, y: e.y })
  })
  // A held thumb draws where the pointer holds it; the engine's numbers catch up a frame later.
  const start = held.grab !== undefined && held.y !== undefined ? heldStart(bar, held.y, held.grab) : bar.start
  const cells = []
  if (bar.arrows) cells.push(<Text key="up" color={GREY}>▲</Text>)
  for (let i = 0; i < bar.track; i++) {
    const thumb = i >= start && i < start + bar.size
    cells.push(<Text key={`t${i}`} backgroundColor={thumb ? (held.grab === undefined ? THUMB : HELD) : TRACK}> </Text>)
  }
  if (bar.arrows) cells.push(<Text key="down" color={GREY}>▼</Text>)
  return <Box flexDirection="column" width={1}>{cells}</Box>
}

export default Scrollbar
