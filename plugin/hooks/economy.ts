// The economy section's runtime gate and its per-session log, <claude dir>/claude-deck/economy/<session>.jsonl:
// one JSON line per action a feature takes (never the tool output), appended one by one so two sessions
// cannot drop one another's lines; the newest LOG_LINES kept per session.
// registerEconomy registers the features' matched hooks; each reads its row on every call.
import { atom, read } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'

import type { DeckConfigValues, DeckEconomyLog } from '../types'
import { rejected, rewrite } from './cmd-diet'
import { claudeDir, DEFAULT_CONFIG, fileId } from './config'
import { logError } from './health-log'
import { heldOut } from './holdout'
import { runAtRoot } from './run'

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)

// The log's appends, one after another in this process: each runs one `sh` append of its line.
let logQueue: Promise<void> = Promise.resolve()
// The command diet's rules a tool rejected a flag of: off for the rest of this process.
const cmdOff = new Set<string>()
// The permission mode each loop ('main' or a subagent's id) last ran under, as its classic events carry it.
const modes = new Map<string, string>()

/** The files with a listed suffix in a folder listing last changed more than `days` days before `now`. */
export function staleTurnFiles(entries: readonly { name: string; kind: string; mtimeMs: number }[], now: number, days = 30, suffixes: readonly string[] = ['.jsonl']): string[] {
  return entries.filter(entry => entry.kind === 'file' && suffixes.some(suffix => entry.name.endsWith(suffix)) && now - entry.mtimeMs > days * 86_400_000).map(entry => entry.name)
}

/** Whether the economy switch `name` is On: only a stored true is, so a fresh install runs none. */
export function economyOn(values: DeckConfigValues, name: string): boolean {
  return values['economy.' + name] === true
}

export { fileId } from './config'

/** The economy log folder, <claude dir>/claude-deck/economy. */
async function logDir($: EngineInterface): Promise<string> {
  return `${await claudeDir($)}/claude-deck/economy`
}

/**
 * Appends one action, timed now, to this session's log after every earlier append of this process,
 * through one `sh` append (a read plus a whole write would drop another session's lines). Never
 * rejects: a failed append goes to the log, so a caller need not await it.
 */
export async function logAction($: EngineInterface, entry: Omit<DeckEconomyLog, 'time'>): Promise<void> {
  const line = `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`
  const run = logQueue
    .then(async () => {
      const [dir, id] = await Promise.all([logDir($), $.session.id()])
      // $.fs.write used to make the folder as a side effect; an append does not, so it is made here.
      if (!(await $.fs.exists(dir))) {
        const made = await runAtRoot($, ['mkdir', '-p', dir])
        if (made.exitCode !== 0) throw new Error(made.stderr.trim() || `mkdir: exit code ${made.exitCode}`)
      }
      const file = `${dir}/${fileId(id)}.jsonl`
      const ran = await runAtRoot($, ['sh', '-c', 'printf "%s" "$1" >> "$2"', 'sh', line, file])
      if (ran.exitCode !== 0) throw new Error(ran.stderr.trim() || `append: exit code ${ran.exitCode}`)
    })
    .catch((err: unknown) => logError($, `deck: the economy log: ${err}`))
  logQueue = run
  return run
}

/** The lines a session's log keeps: the newest, trimmed at session start (trimLog). */
export const LOG_LINES = 5000
// sh args: file $1 cut to its newest $2 lines through a temp file beside it, renamed over it; a
// missing or short file is left alone. Nothing of the file passes through the mod.
export const TRIM_SH: readonly string[] = [
  '-c',
  'f=$1; n=$2; [ -f "$f" ] || exit 0; [ "$(wc -l < "$f")" -gt "$n" ] || exit 0; t="$f.trim.$$"; ' +
    'if tail -n "$n" -- "$f" > "$t" && mv -f -- "$t" "$f"; then exit 0; fi; rm -f -- "$t"; exit 1',
  'sh',
]

/**
 * Cuts this session's log to its newest LOG_LINES lines, at session start: a resumed session's
 * appends go on there, so it would grow for good. shortcut: an append from another process of the
 * same session between the tail and the mv is lost; only a session resumed twice at once does that.
 */
export async function trimLog($: EngineInterface): Promise<void> {
  const [dir, id] = await Promise.all([logDir($), $.session.id()])
  const ran = await runAtRoot($, ['sh', ...TRIM_SH, `${dir}/${fileId(id)}.jsonl`, String(LOG_LINES)])
  if (ran.exitCode !== 0) throw new Error(ran.stderr.trim() || `trim: exit code ${ran.exitCode}`)
}

/** Removes the economy logs of other sessions last changed more than 30 days ago; no folder, nothing to do. */
export async function dropOldLogs($: EngineInterface): Promise<void> {
  const [dir, id] = await Promise.all([logDir($), $.session.id()])
  const old = staleTurnFiles(await $.fs.list(dir).catch(() => []), Date.now(), 30).filter(name => name !== `${fileId(id)}.jsonl`)
  if (old.length === 0) return
  const rm = await runAtRoot($, ['rm', '-f', '--', ...old.map(name => `${dir}/${name}`)])
  if (rm.exitCode !== 0) throw new Error(`rm exit ${rm.exitCode}: ${rm.stderr.trim()}`)
}

/** The economy features' matched hooks; register.tsx calls it after registerHooksTab. */
export function registerEconomy(on: On): void {
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const values = (await read($, CONFIG)).values
    // Under auto, Claude Code refuses a call whose input changed after its classifier read it: the
    // model would send it again, which costs more than the quiet flags save. A subagent without a mode of its own has main's.
    const auto = (modes.get(e.agentId ?? 'main') ?? modes.get('main')) === 'auto'
    if (!economyOn(values, 'cmdDiet') || auto) return next(e)
    const slim = rewrite(e.command, 'Bash', cmdOff)
    if (slim.rules.length === 0) return next(e)
    // The tool_use_id lets the report find each arm's own result; the rules name what was (or would be) added.
    const line: Omit<DeckEconomyLog, 'time'> = { agent: e.agentId ?? 'main', feature: 'cmdDiet', tool: 'Bash', before_chars: e.command.length, after_chars: slim.command.length, tool_use_id: e.tool_use_id, rules: slim.rules }
    // Held out: the command runs as typed, and the log keeps the rewrite it would have made. A refused
    // call logs nothing in either arm, so both arms hold the calls that ran.
    if (heldOut(values, 'cmdDiet')) {
      const ran = await next(e)
      if (ran.deny === undefined) void logAction($, { ...line, holdout: true })
      return ran
    }
    const ran = await next({ ...e, command: slim.command })
    if (ran.deny !== undefined) return ran
    // A tool too old for a flag says so; stop that rule so the retry runs as typed.
    if (ran.isError === true && rejected(ran.text ?? '', e.command, slim.command)) {
      for (const rule of slim.rules) cmdOff.add(rule)
      return ran
    }
    void logAction($, line)
    return ran
  }).catch(($, e, next) => {
    logError($, `deck: the economy Bash hook: ${next.error.kind} ${next.error.message ?? ''}`)
    return next(e)
  })
  // The permission mode, for the command diet: the prompt's and each tool result's mode (Shift+Tab moves it mid-turn).
  on('classic.UserPromptSubmit', async (_$, e, next) => {
    if (typeof e.permission_mode === 'string') modes.set(e.agent_id ?? 'main', e.permission_mode)
    return next(e)
  })
  on('classic.PostToolUse', async (_$, e, next) => {
    if (typeof e.permission_mode === 'string') modes.set(e.agent_id ?? 'main', e.permission_mode)
    return next(e)
  })
}
