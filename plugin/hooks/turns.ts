import type { EngineInterface } from 'claude-code'

import { fileId } from './economy'
import { appendLine, logError } from './health-log'
import { putTurn, turnsFromLines } from './metrics'
import type { DeckTurn, DeckTurns } from './metrics'
import { bump } from './redraw'

// Each main-loop turn's metrics facts and end, by its duration (the duration row's only key) and its
// end: two turns of one duration both stay. Kept in the session's turns file too (recordTurn), which
// a reload or a resume reads back (loadTurns).
export const turnFacts: DeckTurns = new Map()
// The highest turn number in turnFacts (metrics.items "turn"), so no metrics row scans them all.
export let topTurnNo = 0

/** Keeps a turn's facts under its duration and end, and the highest turn number. */
export function setTurn(durationMs: number, turn: DeckTurn): void {
  putTurn(turnFacts, durationMs, turn)
  topTurnNo = Math.max(topTurnNo, turn.facts.turn ?? 0)
}
// The duration rows that missed turnFacts and were looked up in the transcript (wokenTurnRead), so a
// redraw looks no more, and the one transcript read they share (a resume draws many such rows); a
// recorded turn clears both, as its end may be the one a row waits for.
export const durationReads = { asked: new Set<number>(), rows: undefined as Promise<{ durationMs: number; at: number }[]> | undefined }

/** Starts another session's ledger before its kept turns load. */
export function resetTurns(): void {
  turnFacts.clear()
  topTurnNo = 0
  durationReads.asked.clear()
  durationReads.rows = undefined
}

/** Where a session's turns are kept, one `{ durationMs, endedAt, facts }` line each. */
function turnsDir(home: string | undefined): string {
  return `${home}/.cache/claude-deck/turns`
}

/**
 * Puts this session's kept turns back on their duration rows: a reload or a restart empties
 * turnFacts, so every earlier reply lost its metrics line until a new turn ended.
 */
export async function loadTurns($: EngineInterface): Promise<void> {
  const [home, id] = await Promise.all([$.env.get('HOME'), $.session.id()])
  const file = `${turnsDir(home)}/${fileId(id)}.jsonl`
  if (!(await $.fs.exists(file))) return
  // shortcut: past 4 MiB (some 10,000 turns) the read rejects and no kept turn loads, said in the log.
  for (const [durationMs, turns] of turnsFromLines(await $.fs.read(file))) for (const turn of turns) setTurn(durationMs, turn)
  bump($, 'turns')
}

// The turns file's appends, one after another in this process (a woken row's and a turn's end).
let turnsWrite: Promise<void> = Promise.resolve()

/**
 * Appends a turn to the session's turns file, under the duration its row draws by, after any append
 * under way: one `sh` append of its line, so a crash mid-write never empties the lines before it.
 */
export function keepTurn($: EngineInterface, home: string | undefined, id: string, durationMs: number, turn: DeckTurn): Promise<void> {
  const turns = `${turnsDir(home)}/${fileId(id)}.jsonl`
  const line = `${JSON.stringify({ durationMs, ...turn })}\n`
  turnsWrite = turnsWrite.then(() => appendLine($, turns, line).catch(err => logError($, `deck: the turns file: ${err}`)))
  return turnsWrite
}
