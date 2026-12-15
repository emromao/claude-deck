// The cache warmer stop (alt+a c), per session: the press ends the pings at the earliest of "nothing pending"
// (wake-sources.ts) and the cutoff, the planned end of the window in force at the press. It never moves that
// end, and while it is set no turn but the operator's own prompt opens a window (keepalive.ts asks `stopOf`).
// The stop lives in $.state per session id, so a reload keeps it.
import type { EngineInterface } from 'claude-code'

import type { DeckKeepaliveStop } from '../types'
import { planOf, pressed, stopNow, turnRunning, warmUntil } from './keepalive'
import { bump } from './redraw'
import { pendingAt, wakesOf } from './wake-sources'

export type StopState = DeckKeepaliveStop

const STOP = { plugin: 'deck', key: 'keepaliveStop' } as const

/** A stored value as a stop, none when it is cleared or unreadable. */
function asStop(v: unknown): StopState | undefined {
  if (typeof v !== 'object' || v === null) return undefined
  const s = v as Partial<StopState>
  return typeof s.cutoff === 'number' && (s.mode === 'off' || s.mode === 'after') ? { cutoff: s.cutoff, mode: s.mode } : undefined
}

/** Session `id`'s stop, none when the warmer runs. */
export async function stopOf($: EngineInterface, id: string): Promise<StopState | undefined> {
  return asStop((await $.state.get({ ...STOP, id })).value)
}

/** The operator's own prompt turns the warmer back on (E2). */
export async function clearStop($: EngineInterface, id: string): Promise<void> {
  if ((await stopOf($, id)) !== undefined) {
    await $.state.set({ ...STOP, id }, null)
    bump($, 'panel')
  }
}

/** What can still wake session `id` by the cutoff; `done` names an agent at its own end, whose list status may lag. */
async function pending($: EngineInterface, id: string, cutoff: number, done?: string) {
  const [wakes, agents, now] = await Promise.all([wakesOf($, id), $.agent.list().catch(() => []), $.clock.now()])
  return { now, ...pendingAt(wakes, agents.filter(a => a.id !== done), now, cutoff) }
}

/**
 * Runs the stop action once, when nothing is pending, the cutoff came, or no window is open; `version` is the stop's.
 * Never while a main turn runs: a compaction inside it is unsafe, and its end calls stopDue.
 */
async function due($: EngineInterface, id: string, stop: StopState, version: number, done?: string): Promise<void> {
  if (stop.mode === 'off' || turnRunning(id)) return
  const p = await pending($, id, stop.cutoff, done)
  if (planOf(id) !== undefined && p.now < stop.cutoff && p.count > 0) return
  // The one write that turns the mode off runs the stop action: two ticks never stop twice.
  if (!(await $.state.set({ ...STOP, id }, { ...stop, mode: 'off' }, { ifVersion: version })).isSet) return
  await stopNow($, id)
}

/** On each ping tick and each agent's turn end (`done`: that agent): the stop action, when it is due. */
export async function stopDue($: EngineInterface, done?: string): Promise<void> {
  const id = await $.session.id()
  const held = await $.state.get({ ...STOP, id })
  const stop = asStop(held.value)
  if (stop !== undefined) await due($, id, stop, held.version, done)
  // The band's label reads this state and the agent count, which redraw nothing by themselves.
  if (stop !== undefined) bump($, 'panel')
}

/** The press: off → set (the cutoff the window's planned end, or now with none), on → clear. */
export async function toggleStop($: EngineInterface): Promise<void> {
  const id = await $.session.id()
  const held = await $.state.get({ ...STOP, id })
  if (asStop(held.value) !== undefined) {
    await $.state.set({ ...STOP, id }, null, { ifVersion: held.version })
    return
  }
  pressed(id)
  const plan = planOf(id)
  const stop: StopState = { cutoff: plan !== undefined ? warmUntil(plan) : await $.clock.now(), mode: 'after' }
  const done = await $.state.set({ ...STOP, id }, stop, { ifVersion: held.version })
  // Again once the write landed: a turn end whose stop read ran before the write and whose press check ran after the first raise.
  pressed(id)
  // The stop just written: a get in this dispatch may still read the moment before it.
  if (done.isSet) await due($, id, stop, done.version)
}

/** `HH:MM` of `ms`, local time. */
function hhmm(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** The band's state words for this session's warmer, after `cache refresh: `. */
export async function stopLabel($: EngineInterface): Promise<string> {
  const id = await $.session.id()
  const stop = await stopOf($, id)
  if (stop === undefined) return 'on'
  const p = await pending($, id, stop.cutoff)
  if (stop.mode === 'after' && p.now < stop.cutoff && p.count > 0) return `off after ${p.count}`
  if (p.loop) return 'off · loop'
  if (p.farTimer !== undefined) return `off · timer ${hhmm(p.farTimer)}`
  return 'off'
}
