// The health error log, <claude dir>/claude-deck/health/errors.jsonl: each deck error also goes there as
// one JSON line {time, area, message}, appended one by one so two sessions cannot drop one another's lines.
import type { EngineInterface } from 'claude-code'

import { claudeDir } from './config'
import { ensureDir, runAtRoot } from './run'

// The error log's appends, one after another in this process.
let queue: Promise<void> = Promise.resolve()

/** The health folder, <claude dir>/claude-deck/health. */
export async function healthDir($: EngineInterface): Promise<string> {
  return `${await claudeDir($)}/claude-deck/health`
}

/** Appends `line` to `file` through one `sh` append, its folder made first when missing; rejects on a non-zero exit. */
export async function appendLine($: EngineInterface, file: string, line: string): Promise<void> {
  const dir = file.slice(0, file.lastIndexOf('/'))
  if (!(await $.fs.exists(dir))) await ensureDir($, dir)
  const ran = await runAtRoot($, ['sh', '-c', 'cat >> "$1"', 'sh', file], { stdin: line })
  if (ran.exitCode !== 0) throw new Error(ran.stderr.trim() || `append: exit code ${ran.exitCode}`)
}

/** A deck error line as a log entry: `deck: <area>: <message>`; `deck: <message>` or no prefix is area `deck`. */
export function errorEntry(text: string, time: string): { time: string; area: string; message: string } {
  const rest = text.startsWith('deck: ') ? text.slice('deck: '.length) : undefined
  const cut = rest === undefined ? -1 : rest.indexOf(': ')
  if (rest === undefined || cut < 0) return { time, area: 'deck', message: rest ?? text }
  return { time, area: rest.slice(0, cut), message: rest.slice(cut + 2) }
}

// Teardown noise: a short process (a `claude -p` run) unbinds its session, or aborts its runs, while deck
// work still runs. The engine's texts: `$.config.list is not available in this mode: no session is bound
// in this process (...)` and `$.process.run(mkdir) aborted`.
const TEARDOWN = /is not available in this mode: no session is bound|\$\.\w+(?:\.\w+)+\([^()]*\) aborted\b/

/**
 * Logs `text` to the transcript at once, then appends it to errors.jsonl after every earlier append of
 * this process; teardown noise goes to the debug log only. Never throws or rejects: a failed append is
 * dropped, since a debug line would land in the error log's own loop.
 */
export function logError($: EngineInterface, text: string): void {
  if (TEARDOWN.test(text)) {
    $.ui.log(text, { to: 'debug' })
    return
  }
  $.ui.log(text)
  const line = `${JSON.stringify(errorEntry(text, new Date().toISOString()))}\n`
  queue = queue.then(async () => appendLine($, `${await healthDir($)}/errors.jsonl`, line)).catch(() => undefined)
}
