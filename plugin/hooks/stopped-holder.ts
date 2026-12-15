// The stopped-holder warning: Claude Code refuses idle auto-compaction (`held_elsewhere`) while another live
// process holds the same session in <claude dir>/sessions/<pid>.json, and a process stopped by Ctrl+Z counts
// as live. At an interactive start deck warns about such a holder or ends it when configured to do so.
import { atom, read } from 'claude-code'
import type { EngineInterface, On } from 'claude-code'

import { claudeDir, DEFAULT_CONFIG } from './config'
import { logError } from './health-log'
import { readSessions } from './peer-guard'

const CONFIG = atom({ plugin: 'deck', key: 'config' } as const, DEFAULT_CONFIG)

/** One `ps -o pid=,ppid=,stat=,args=` line: the process details when its state is stopped (T), else undefined. */
export function stoppedHolder(psLine: string): { pid: number; ppid: number; args: string } | undefined {
  const [pid, ppid, stat, ...args] = psLine.trim().split(/\s+/)
  if (!/^\d+$/.test(pid ?? '') || !/^\d+$/.test(ppid ?? '') || !stat?.startsWith('T')) return undefined
  return { pid: Number(pid), ppid: Number(ppid), args: args.join(' ') }
}

async function check($: EngineInterface): Promise<void> {
  const [id, claude, config] = await Promise.all([$.session.id(), claudeDir($), read($, CONFIG)])
  const end = config.values['cleanup.stoppedHolder'] === 'end'
  const pids = (await readSessions($, claude))
    .filter(file => file.sessionId === id)
    .map(file => file.pid)
    .filter((pid): pid is number => Number.isInteger(pid) && (pid as number) > 0)
  for (const pid of pids) {
    // A machine, or a session PATH, with no ps: the check is only a hint, so it ends with a debug line, no deck error.
    const ps = await $.process.run(['ps', '-o', 'pid=,ppid=,stat=,args=', '-p', String(pid)]).catch((err: unknown) => {
      $.ui.log(`deck: the stopped-holder check skipped: ${err}`, { to: 'debug' })
      return undefined
    })
    if (ps === undefined) return
    if (ps.exitCode !== 0 || ps.stdout.trim() === '') continue
    const holder = stoppedHolder(ps.stdout)
    if (holder === undefined) continue
    const parent = await $.process.run(['ps', '-o', 'args=', '-p', String(holder.ppid)])
    const keyFilter = parent.exitCode === 0 && parent.stdout.includes('key-filter.py')
    const pids = keyFilter ? [holder.pid, holder.ppid] : [holder.pid]
    // A stale registry record can name a reused PID: only a stopped process whose command names claude ends.
    if (end && /claude/.test(holder.args)) {
      const kill = await $.process.run(['kill', '-KILL', ...pids.map(String)])
      if (kill.exitCode === 0) {
        $.ui.toast(`deck: ended a stopped copy of this session (PID ${holder.pid}, Ctrl+Z), so idle compaction can run.`, { timeoutMs: 15000 })
        continue
      }
    }
    // Short, command first: the toast box shows about 4 lines of 40 characters.
    $.ui.toast(`deck: stopped PID ${holder.pid} (Ctrl+Z) blocks idle compact. End it: kill -KILL ${pids.join(' ')}`, { timeoutMs: 30000 })
  }
}

export function registerStoppedHolder(on: On): void {
  on('session.start', { isInteractive: true }, async ($, e, next) => {
    void check($).catch(err => logError($, `deck: the stopped-holder check: ${err}`))
    return next(e)
  })
}
