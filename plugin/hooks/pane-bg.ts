// The Pane background and Pane text rows (pane.background, pane.text): OSC 11 and OSC 10 to a
// terminal device set that pane's default background and text colour, which any terminal paints
// under and as text with no colour of its own; OSC 111 and 110 give the terminal's own back.
import { atom, read } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import { DEFAULT_CONFIG } from './config'
import { logError } from './health-log'
import { runAtRoot } from './run'

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)

// Per OSC code and device: the process that held it and the colour last written ('' = the terminal's own).
// shortcut: a pane that resets itself (`reset`, a TUI exit) keeps the terminal's own colour until the row changes; repaint on a timer if that bites.
const written = new Map<string, { colour: string }>()
const said = new Set<string>()
const TTY = /^\/dev\/(pts\/\d+|tty\w*)$/

/** The OSC bytes for a stored colour (code 11 background, 10 text): '' resets, #rrggbb sets, anything else is none. */
export function oscFor(colour: string, code: 10 | 11 = 11): string | undefined {
  if (colour === '') return `\x1b]1${code}\x07`
  return /^#[0-9a-fA-F]{6}$/.test(colour) ? `\x1b]${code};${colour}\x07` : undefined
}

let fallback: Promise<string | undefined> | undefined

/** The terminal device on Claude's stdout, else on its stdin; none when both are a pipe, a file or /dev/null. */
export async function paneDevice($: EngineInterface): Promise<string | undefined> {
  // stdout first: a launch wrapper (deck's key filter) puts stdin on a pty of its own, which shows nothing.
  for (const fd of [1, 0]) {
    const path = await $.fs.stat(`/proc/self/fd/${fd}`, { resolve: true }).then(
      stat => stat.realPath,
      () => undefined,
    )
    if (path !== undefined && TTY.test(path)) return path
  }
  if (await $.fs.exists('/proc/self/fd').catch(() => true)) return undefined
  return fallback ??= runAtRoot($, ['sh', '-c', 'ps -o tty= -p "$PPID"'], { timeoutMs: 5000 }).then(ran => {
    const path = '/dev/' + ran.stdout.trim()
    return ran.exitCode === 0 && TTY.test(path) ? path : undefined
  }, () => undefined)
}

/** Writes `colour` as OSC `code` to this session's pane when its last colour differs; true when it wrote. */
export async function syncPaneBg($: EngineInterface, colour: string, code: 10 | 11 = 11): Promise<boolean> {
  const bytes = oscFor(colour, code)
  if (bytes === undefined) return false
  // A clear with no pane holding a colour of this code has nothing to reset: no /proc walk (each 2 s tick).
  if (colour === '' && ![...written].some(([key, one]) => key.startsWith(`${code} `) && one.colour !== '')) return false
  const device = await paneDevice($)
  for (const key of written.keys()) if (key.startsWith(`${code} `) && key.slice(3) !== device) written.delete(key)
  if (device === undefined) return false
  const key = `${code} ${device}`
  if ((written.get(key)?.colour ?? '') === colour) return false
  try {
    // A child shell opens the device: the engine refuses a $.fs.write to its own terminal (UNHELD).
    const done = await $.process.run(['sh', '-c', 'printf %s "$1" > "$2"', 'sh', bytes, device], { timeoutMs: 5000 })
    if (done.exitCode !== 0) throw new Error(done.stderr.trim() || `exit ${done.exitCode}`)
  } catch (err) {
    const text = `deck: the pane background: ${err}`
    if (!said.has(text)) {
      said.add(text)
      logError($, text)
    }
    return false
  }
  written.set(key, { colour })
  return true
}

/** One config-watch step: the stored pane.background and pane.text to this session's pane. Never redraws the panel. */
export async function paneBgTick($: EngineInterface): Promise<boolean> {
  const values = (await read($, CONFIG)).values
  const text = (key: string): string => (typeof values[key] === 'string' ? (values[key] as string) : '')
  await syncPaneBg($, text('pane.background'), 11)
  await syncPaneBg($, text('pane.text'), 10)
  return false
}
