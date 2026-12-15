// The Claude Code version this process runs on, read at session start, and the deck features that
// rely on a behaviour first seen in a given Claude Code: below its floor a feature turns off, with
// one log line, instead of drawing or acting wrong. An unreadable version keeps every feature on.
import type { EngineInterface } from 'claude-code'

/** Each gated feature: its log label and the lowest Claude Code version it was seen working on. */
export const FLOORS: Readonly<Record<string, { label: string; floor: string }>> = {
  // A hover's inverse: false undoing the engine's inverse Button (register.tsx lit).
  'layout.hover': { label: 'Hover', floor: '2.1.316' },
  // The settings keys and env names read only at start, taken from that binary (applied.ts START_ONLY_*).
  restart: { label: 'the restart mark', floor: '2.1.316' },
  // Another process's ~/.claude.json write seen within DEFER_MS (stored.ts adoptTick).
  adopt: { label: '/config adoption', floor: '2.1.318' },
}

// The features the last read turned off. Before it only Hover: a row drawn before session.start's
// read draws none, and session.start redraws the rows once Hover is on.
let off = new Set<string>(['layout.hover'])

/** Whether `version` (`2.1.318`, or a dev build `2.1.318-dev.…`) is at least `floor`, numeric per part; undefined when it does not start with three dotted numbers. */
export function versionAtLeast(version: string, floor: string): boolean | undefined {
  const have = /^(\d+)\.(\d+)\.(\d+)(?![\d.])/.exec(version)
  if (have === null) return undefined
  const want = floor.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    const diff = Number(have[i + 1]) - (want[i] ?? 0)
    if (diff !== 0) return diff > 0
  }
  return true
}

/** Whether the version gate turned `feature` (a FLOORS key) off for this process. */
export function gatedOff(feature: string): boolean {
  return off.has(feature)
}

/** Reads the running version and sets the gated features; one log line names those it turned off, or why it could not tell. Never rejects. */
export async function readVersionGate($: EngineInterface): Promise<void> {
  let read: { version: string } | { error: string }
  try {
    const one: unknown = await $.session.version()
    const version = typeof one === 'object' && one !== null ? (one as { version?: unknown }).version : undefined
    read = { version: typeof version === 'string' ? version : String(version) }
  } catch (err) {
    read = { error: `${err}` }
  }
  if ('error' in read) {
    off = new Set()
    $.ui.log(`deck: the Claude Code version did not read, every deck feature stays on: ${read.error}`)
    return
  }
  const below = Object.entries(FLOORS).map(([key, need]) => ({ key, ...need, ok: versionAtLeast(read.version, need.floor) }))
  if (below.some(one => one.ok === undefined)) {
    off = new Set()
    $.ui.log(`deck: the Claude Code version ${JSON.stringify(read.version)} is not a version number, every deck feature stays on`)
    return
  }
  const older = below.filter(one => one.ok === false)
  off = new Set(older.map(one => one.key))
  if (older.length > 0) $.ui.log(`deck: Claude Code ${read.version} is older than these deck features need, so they are off: ${older.map(one => `${one.label} (${one.floor})`).join(', ')}`)
}
