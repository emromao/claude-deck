// The wake-source tracker: what can wake a main session later (a background task, a timer, a /loop), kept in
// $.state per session id from session start, so the keepalive stop knows what it still waits for. Agents are
// read live from $.agent.list(); the tracker records what no list gives: the tool calls that start the rest.
import type { EngineInterface, On } from 'claude-code'

import type { DeckWake } from '../types'
import { cronNext } from './cron-next'
import { logError } from './health-log'
import { bump } from './redraw'

export type Wake = DeckWake

const WAKES = { plugin: 'deck', key: 'wakes' } as const
const LIVE = new Set(['running', 'pending', 'waiting'])
// A /loop's ScheduleWakeup carries the /loop input, or this sentinel for an autonomous loop (the tool's schema).
const LOOP_PROMPT = /^\s*(\/loop\b|<<autonomous-loop-dynamic>>\s*$)/
// The runtime clamps a wakeup's delay to [60, 3600] s (the tool's wasClamped).
const clampS = (s: number) => Math.min(Math.max(s, 60), 3600)

/**
 * What is pending at the cutoff (ms): live agents, tasks and timers due by the cutoff count; a timer past it
 * sets `farTimer` (the earliest), one of unknown time neither counts nor sets it; a loop never counts and
 * sets `loop`. A timer already due at `now` still counts: its turn has not run yet.
 */
export function pendingAt(wakes: readonly Wake[], agents: readonly { id: string; status: string }[], now: number, cutoff: number): { count: number; loop: boolean; farTimer?: number } {
  let count = agents.filter(a => LIVE.has(a.status)).length
  let loop = false
  let farTimer: number | undefined
  for (const w of wakes) {
    if (w.kind === 'loop') loop = true
    else if (w.kind === 'task') count += 1
    else if (w.at === undefined) continue
    else if (w.at <= cutoff) count += 1
    else farTimer = Math.min(farTimer ?? w.at, w.at)
  }
  return farTimer === undefined ? { count, loop } : { count, loop, farTimer }
}

/** Session `sessionId`'s wakes from $.state; none when nothing is stored. */
export async function wakesOf($: EngineInterface, sessionId: string): Promise<Wake[]> {
  const held = await $.state.get({ ...WAKES, id: sessionId })
  return Array.isArray(held.value) ? held.value : []
}

/** Rewrites this session's wakes through `fn`, retried when another write beat it; a failure logs, never throws. */
async function change($: EngineInterface, fn: (wakes: Wake[]) => Wake[]): Promise<void> {
  try {
    const id = await $.session.id()
    for (let i = 0; i < 3; i += 1) {
      const held = await $.state.get({ ...WAKES, id })
      if ((await $.state.set({ ...WAKES, id }, fn(Array.isArray(held.value) ? held.value : []), { ifVersion: held.version })).isSet) {
        // The band's `off after N` counts these: a change redraws it.
        bump($, 'panel')
        return
      }
    }
    logError($, 'deck: the wake sources: 3 writes lost to others')
  } catch (err: unknown) {
    logError($, `deck: the wake sources: ${err}`)
  }
}

/** Adds `w`, replacing one of the same kind and id (a loop re-arms its one wakeup each tick). */
const add = ($: EngineInterface, w: Wake) => change($, wakes => [...wakes.filter(o => o.kind !== w.kind || o.id !== w.id), w])

/** Removes the first wake `pick` finds in `wakes`, if any. */
function without(wakes: Wake[], pick: (w: Wake) => boolean): Wake[] {
  const i = wakes.findIndex(pick)
  return i < 0 ? wakes : [...wakes.slice(0, i), ...wakes.slice(i + 1)]
}

/**
 * Registers the tracker's hooks. register.tsx holds its own unmatched prompt.submit, and an event takes one
 * unmatched hook per module, so each hook carries a matcher. A subagent's call wakes the subagent, not this
 * session: only main-loop calls count.
 */
export function registerWakeSources(on: On): void {
  // Background tasks, timers and crons die with their process: a start (a resume too) begins with none.
  // shortcut: a worker respawn or a module reload mid-session clears live ones too, so the stop comes early, never late; keep a per-process mark when that bites.
  on('session.start', { isInteractive: true }, async ($, e, next) => {
    await change($, () => [])
    return next(e)
  })
  // Background Bash, Monitor and Workflow end with no event: the next task-notification turn ends one (F1).
  on('tool.call', { tool: 'Bash', run_in_background: true }, async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined && result.deny === undefined) await add($, { kind: 'task', id: e.tool_use_id })
    return result
  })
  on('tool.call', { tool: ['Monitor', 'Workflow'] }, async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined && result.deny === undefined) await add($, { kind: 'task', id: e.tool_use_id })
    return result
  })
  // A /loop's wakeup is one loop (its input the id); any other is a one-shot timer. `stop` schedules none.
  on('tool.call', { tool: 'ScheduleWakeup' }, async ($, e, next) => {
    const result = await next(e)
    if (result.deny !== undefined || e.agentId !== undefined) return result
    // `stop` ends the session's /loop: its loop wake goes.
    if (e.stop === true) await change($, wakes => wakes.filter(w => !(w.kind === 'loop' && LOOP_PROMPT.test(w.id))))
    if (e.stop !== true) {
      if (typeof e.prompt === 'string' && LOOP_PROMPT.test(e.prompt)) await add($, { kind: 'loop', id: e.prompt.trim() })
      else if (typeof e.delaySeconds === 'number') await add($, { kind: 'timer', id: e.tool_use_id, at: (await $.clock.now()) + clampS(e.delaySeconds) * 1000 })
      else await add($, { kind: 'timer', id: e.tool_use_id })
    }
    return result
  })
  // recurring defaults to true: a recurring cron is a loop, a one-time one a timer at its next match.
  on('tool.call', { tool: 'CronCreate' }, async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined && result.deny === undefined) {
      if (e.recurring !== false) await add($, { kind: 'loop', id: e.tool_use_id })
      else {
        // Tool input is outside data: a missing or non-string cron is a timer with no known fire time.
        const at = typeof e.cron === 'string' ? cronNext(e.cron, await $.clock.now()) : undefined
        await add($, at === undefined ? { kind: 'timer', id: e.tool_use_id } : { kind: 'timer', id: e.tool_use_id, at })
      }
    }
    return result
  })
  // shortcut: a CronDelete names the job id, which the CronCreate call never saw, so it ends the oldest cron
  // loop; a loop that stops rescheduling on its own is not seen at all. Upgrade when the mod API shows tool results.
  on('tool.call', { tool: 'CronDelete' }, async ($, e, next) => {
    if (e.agentId === undefined) await change($, wakes => without(wakes, w => w.kind === 'loop' && !LOOP_PROMPT.test(w.id)))
    return next(e)
  })
  // A notification ends the oldest task; a scheduled turn (a cron or a wakeup firing) ends the earliest timer already due.
  on('prompt.submit', { origin: [{ kind: 'task-notification' }, { kind: 'scheduled-trigger' }] }, async ($, e, next) => {
    if (e.origin.kind === 'task-notification') await change($, wakes => without(wakes, w => w.kind === 'task'))
    else {
      const now = await $.clock.now()
      const due = (w: Wake) => w.kind === 'timer' && w.at !== undefined && w.at <= now
      await change($, wakes => {
        const first = wakes.filter(due).sort((a, b) => (a.at ?? 0) - (b.at ?? 0))[0]
        return without(wakes, w => w === first)
      })
    }
    return next(e)
  })
}
